import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { col, findById, insert, update, remove, slugify, code, getSettings } from '../lib/db.js';
import { optionalUser, requireStaff, readTokenFromReq, staffForToken } from '../lib/auth.js';
import { isTokenRevoked } from '../lib/infra/redisClient.js';
import { withMeta } from './catalog.js';
import { UPLOAD_DIR } from './uploads.js';
import { unitPrice, round2 } from '../lib/pricing.js';

const mockupMemUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function saveSafeMockupBuffer(buf, originalName = 'mockup.png') {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const hex = buf.subarray(0, 12).toString('hex');
  let ext = null;
  if (hex.startsWith('89504e470d0a1a0a')) ext = '.png';
  else if (hex.startsWith('ffd8ff')) ext = '.jpg';
  else if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') ext = '.webp';
  if (!ext) return null;
  const base = path.basename(String(originalName || 'mockup'), path.extname(String(originalName || ''))).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) || 'mockup';
  const filename = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}${ext}`;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
  return `/uploads/${filename}`;
}

const r = Router();
r.use(optionalUser);
const s = (v, n = 300) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

export function hydrateShowcase(sc, user) {
  const allProducts = col('products').filter((p) => p.active);
  const byId = Object.fromEntries(allProducts.map((p) => [p.id, withMeta(p, user)]));
  const products = (sc.productIds || [])
    .map((id) => byId[id])
    .filter(Boolean)
    .map((p) => {
      const customPrice = sc.customPrices?.[p.id];
      return customPrice != null ? { ...p, customUnit: Number(customPrice) } : p;
    });

  const shortlist = (sc.shortlist || []).map((item) => {
    const prod = byId[item.productId];
    if (!prod) return null;
    const qty = Math.max(prod.minQty || 1, Math.floor(Number(item.qty) || prod.minQty || 1));
    const custom = sc.customPrices?.[prod.id];
    const unit = custom != null ? Number(custom) : unitPrice(prod, qty, item.selections || {});
    return {
      ...item,
      qty,
      unit,
      total: round2(unit * qty),
      productName: prod.name,
      productImage: prod.images?.[0] || '',
      unitLabel: prod.unitLabel || 'pcs',
      minQty: prod.minQty || 1,
    };
  }).filter(Boolean);

  const subtotal = round2(shortlist.reduce((a, x) => a + x.total, 0));
  const discountPct = Math.max(0, Math.min(50, Number(sc.discountPct) || 0));
  const discount = round2((subtotal * discountPct) / 100);
  const taxable = Math.max(0, subtotal - discount);
  const gstRate = Number(getSettings().gstRate ?? 18);
  const gst = round2((taxable * gstRate) / 100);
  const total = Math.round(taxable + gst);

  return {
    ...sc,
    products,
    shortlist,
    quoteSummary: {
      subtotal,
      discountPct,
      discount,
      gstRate,
      gst,
      total,
      itemCount: shortlist.length,
      totalUnits: shortlist.reduce((a, x) => a + x.qty, 0),
    },
  };
}

r.get('/', requireStaff, (req, res) => {
  res.json(col('showcases').map((sc) => hydrateShowcase(sc, req.user)));
});

r.get('/:slug', (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'Showcase not found' });
  if (req.query.track === '1') {
    update('showcases', sc.id, { views: (sc.views || 0) + 1, lastViewedAt: new Date().toISOString() });
  }
  res.json(hydrateShowcase(sc, req.user));
});

r.post('/', requireStaff, (req, res) => {
  const b = req.body || {};
  const clientName = s(b.clientName, 120);
  const company = s(b.company, 140) || clientName;
  if (!clientName && !company) return res.status(400).json({ error: 'Client or company name is required.' });
  const title = s(b.title, 160) || `Hand-picked for ${company}`;
  const baseSlug = slugify(`${company}-${title}`.slice(0, 48)) || 'showcase';
  const slug = col('showcases').some((x) => x.slug === baseSlug) ? `${baseSlug}-${Date.now().toString(36).slice(-4)}` : baseSlug;
  const productIds = Array.isArray(b.productIds) && b.productIds.length
    ? b.productIds.map((x) => s(x, 60)).filter(Boolean)
    : col('products').filter((p) => p.active && p.featured).slice(0, 8).map((p) => p.id);

  const shortlist = Array.isArray(b.shortlist) ? b.shortlist.map((i) => ({
    productId: s(i.productId, 60),
    qty: Math.max(1, Math.floor(Number(i.qty) || 1)),
    selections: i.selections && typeof i.selections === 'object' ? i.selections : {},
    brandingNote: s(i.brandingNote, 300),
    mockupUrl: s(i.mockupUrl, 500),
    mockupStatus: ['pending', 'approved', 'changes'].includes(i.mockupStatus) ? i.mockupStatus : 'pending',
    mockupFeedback: s(i.mockupFeedback, 300),
    mockupPlacement: i.mockupPlacement && typeof i.mockupPlacement === 'object' ? i.mockupPlacement : null,
  })).filter((i) => i.productId) : [];

  const sc = insert('showcases', {
    number: code('SK'),
    slug,
    title,
    clientName: clientName || company,
    company,
    phone: s(b.phone, 40),
    email: s(b.email, 120).toLowerCase(),
    budgetLabel: s(b.budgetLabel, 60),
    notes: s(b.notes, 1000),
    discountPct: Math.max(0, Math.min(50, Number(b.discountPct) || 0)),
    validityDays: Math.max(1, Math.min(90, Number(b.validityDays) || 14)),
    productIds,
    customPrices: b.customPrices && typeof b.customPrices === 'object' ? b.customPrices : {},
    shortlist,
    quoteStatus: shortlist.length ? 'sent' : 'draft',
    quoteVersion: 1,
    poNumber: '',
    approvedBy: '',
    views: 0,
    userId: req.user?.id || null,
  });
  res.json(hydrateShowcase(sc, req.user));
});

r.patch('/:slug', async (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'Showcase not found' });
  // Clients (no team login) may only shortlist, approve / ask for changes and give a PO number.
  const t = readTokenFromReq(req);
  const staff = t && !(await isTokenRevoked(t.jti)) ? staffForToken(t) : null;
  const raw = req.body || {};
  const b = staff ? raw : Object.fromEntries(Object.entries(raw).filter(([k]) => ['shortlist', 'quoteStatus', 'approvedBy', 'poNumber'].includes(k)));
  if (!staff && b.quoteStatus && !['approved', 'changes_requested'].includes(b.quoteStatus)) delete b.quoteStatus;
  const patch = {};
  for (const k of ['title', 'clientName', 'company', 'phone', 'email', 'budgetLabel', 'notes', 'poNumber', 'approvedBy']) {
    if (k in b) patch[k] = s(b[k], 1000);
  }
  if ('discountPct' in b) patch.discountPct = Math.max(0, Math.min(50, Number(b.discountPct) || 0));
  if (Array.isArray(b.productIds)) patch.productIds = b.productIds.map((x) => s(x, 60)).filter(Boolean);
  if (b.customPrices && typeof b.customPrices === 'object') patch.customPrices = b.customPrices;
  if (['draft', 'sent', 'approved', 'changes_requested'].includes(b.quoteStatus)) {
    patch.quoteStatus = b.quoteStatus;
    if (b.quoteStatus === 'sent') patch.quoteVersion = (sc.quoteVersion || 1) + 1;
  }
  if (Array.isArray(b.shortlist)) {
    patch.shortlist = b.shortlist.slice(0, 40).map((i) => ({
      productId: s(i.productId, 60),
      qty: Math.max(1, Math.floor(Number(i.qty) || 1)),
      selections: i.selections && typeof i.selections === 'object' ? i.selections : {},
      brandingNote: s(i.brandingNote, 300),
      mockupUrl: s(i.mockupUrl, 500),
      mockupStatus: ['pending', 'approved', 'changes'].includes(i.mockupStatus) ? i.mockupStatus : 'pending',
      mockupFeedback: s(i.mockupFeedback, 300),
      mockupPlacement: i.mockupPlacement && typeof i.mockupPlacement === 'object' ? i.mockupPlacement : null,
    })).filter((i) => i.productId);
  }
  const updated = update('showcases', sc.id, patch);
  if (patch.quoteStatus === 'approved') {
    const hydrated = hydrateShowcase(updated, req.user);
    if (!col('leads').some((l) => l.showcaseId === sc.id)) {
      insert('leads', {
        name: updated.approvedBy || updated.clientName,
        company: updated.company,
        email: updated.email,
        phone: updated.phone,
        source: 'Showcase approval (App)',
        stage: 'won',
        value: hydrated.quoteSummary.total,
        showcaseId: sc.id,
        tags: ['showcase', 'approved'],
        message: `Approved ${updated.number} (${hydrated.shortlist.length} items)${updated.poNumber ? ` · PO: ${updated.poNumber}` : ''}`,
      });
    }
  }
  res.json(hydrateShowcase(updated, req.user));
});

r.post('/:slug/mockup', (req, res) => {
  mockupMemUpload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) return res.status(400).json({ error: uploadErr.message || 'Mockup upload failed.' });
    const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
    if (!sc) return res.status(404).json({ error: 'Showcase not found' });

    const t = readTokenFromReq(req);
    const staff = t && !(await isTokenRevoked(t.jti)) ? staffForToken(t) : null;
    const settings = getSettings();
    if (!staff && settings.clientMockups === false) {
      return res.status(403).json({ error: 'Client logo uploads are currently disabled by studio settings.' });
    }

    const b = req.body || {};
    const productId = s(b.productId, 80);
    if (!productId) return res.status(400).json({ error: 'Select a product for the mockup.' });
    const prod = findById('products', productId);
    if (!prod) return res.status(404).json({ error: 'Product not found' });

    let mockupUrl = '';
    if (req.file?.buffer) {
      const saved = saveSafeMockupBuffer(req.file.buffer, req.file.originalname);
      if (!saved) return res.status(400).json({ error: 'Only valid PNG, JPG, or WEBP mockup images are allowed.' });
      mockupUrl = saved;
    } else if (typeof b.mockupUrl === 'string' && b.mockupUrl.trim()) {
      mockupUrl = s(b.mockupUrl, 500);
    } else {
      return res.status(400).json({ error: 'Render and attach a PNG/JPG/WEBP mockup image.' });
    }

    let placement = null;
    if (b.placement && typeof b.placement === 'object') placement = b.placement;
    else if (typeof b.placement === 'string' && b.placement.trim()) {
      try {
        const parsed = JSON.parse(b.placement);
        if (parsed && typeof parsed === 'object') placement = parsed;
      } catch {}
    }

    const brandingNote = s(b.brandingNote, 300);
    const clientActor = s(b.clientName, 120) || sc.approvedBy || sc.clientName || 'Client';
    const currentList = Array.isArray(sc.shortlist) ? [...sc.shortlist] : [];
    const idx = currentList.findIndex((x) => x.productId === productId);
    if (idx >= 0) {
      currentList[idx] = {
        ...currentList[idx],
        mockupUrl,
        mockupStatus: 'pending',
        mockupPlacement: placement,
        ...(brandingNote ? { brandingNote } : {}),
      };
    } else {
      currentList.push({
        productId,
        qty: Math.max(1, Number(prod.minQty || prod.tiers?.[0]?.min || 1)),
        selections: {},
        brandingNote,
        mockupUrl,
        mockupStatus: 'pending',
        mockupFeedback: '',
        mockupPlacement: placement,
      });
    }

    const updated = update('showcases', sc.id, { shortlist: currentList });
    const existingCount = col('mockups').filter((m) => m.showcaseSlug === sc.slug && m.productId === productId).length;
    const mockupRow = insert('mockups', {
      title: `${prod.name} · ${clientActor} logo`,
      clientName: sc.company || sc.clientName || clientActor,
      productName: prod.name,
      productId,
      showcaseSlug: sc.slug,
      status: 'pending',
      version: `v${existingCount + 1}`,
      imageUrl: mockupUrl,
      note: brandingNote || `Placed via ${staff ? 'Studio canvas' : 'Client board'}`,
      placement,
      clientSubmitted: !staff,
    });

    res.status(201).json({
      ok: true,
      mockupUrl,
      mockup: mockupRow,
      showcase: hydrateShowcase(updated, req.user),
    });
  });
});

r.delete('/:slug', requireStaff, (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'Showcase not found' });
  res.json({ ok: remove('showcases', sc.id) });
});

export default r;

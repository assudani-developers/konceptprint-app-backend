import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { col, findById, insert, update, remove, slugify, code, getSettings } from '../lib/db.js';
import { optionalUser, requireStaff } from '../lib/auth.js';
import { staffOf, publicShowcase, linkSlug } from '../lib/showcaseAccess.js';
import { moneyText, currencySymbol, numberLocale } from '../lib/money.js';
import { variantById, variantUnit, publicVariants, slabQty } from '../lib/variants.js';
import { clientPhoto, clientPhotos } from '../lib/media.js';
import { hideFor, isLimited } from '../lib/roles.js';
import { stockOn } from '../lib/stock.js';
import { noteLinkToken, checkNoteToken } from '../lib/notePages.js';
import { withMeta, isHiddenWhenOut } from './catalog.js';
import { UPLOAD_DIR } from './uploads.js';
import { unitPrice, round2, sizePriceOf, sizedUnit, parseSize, sizeText, sizeProblem, rateLabel, SIZE_KEY } from '../lib/pricing.js';
import { withPriceList, isPriceList, priceListFor, cleanTiers } from '../lib/productCats.js';
import { withDeals, dealsFor } from '../lib/deals.js';
import { quoteTotals, gstMode, quoteExpired, amountInWords, DEFAULT_QUOTE_TERMS, last10, giftBuild } from '../lib/showkaseLogic.js';
import { rateLimit } from '../lib/rateLimit.js';
import { emitRealtime } from '../lib/infra/realtime.js';
import { invoiceHtml } from '../lib/invoicePage.js';
import { renderProductsPdfHtml } from '../lib/productsPdfPage.js';
import { orderPay, qrPng, pendingClaim, orderMoney } from '../lib/orderPay.js';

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

// Every mock-up a line had stays as a version: what it was, how the client answered, when it was replaced.
export function keepMockupHistory(oldList = [], newList = []) {
  const key = (l) => `${l.productId}|${l.lineLabel || ''}`;
  const prev = new Map((oldList || []).map((l) => [key(l), l]));
  return newList.map((l) => {
    const o = prev.get(key(l));
    if (!o) return l;
    const history = Array.isArray(o.mockupHistory) ? o.mockupHistory : [];
    if (o.mockupUrl && o.mockupUrl !== l.mockupUrl) {
      return { ...l, mockupHistory: [{ url: o.mockupUrl, status: o.mockupStatus || 'pending', feedback: o.mockupFeedback || '', at: new Date().toISOString() }, ...history].slice(0, 10) };
    }
    return history.length ? { ...l, mockupHistory: history } : l;
  });
}

// Once a quote is out, the client's prices are fixed: later changes to discounts or client rates don't touch it.
const quoteOut = (status) => ['sent', 'approved'].includes(status);
const dealsOf = (sc) => (quoteOut(sc.quoteStatus) ? sc.pricing || { rates: {}, rules: [] } : dealsFor(sc.customerId));

// Quantity prices set for this one order: { productId: [{ min, price }] }.
function cleanCustomTiers(raw) {
  const out = {};
  for (const [id, tiers] of Object.entries(raw && typeof raw === 'object' ? raw : {}).slice(0, 500)) {
    const t = cleanTiers(tiers);
    if (t.length) out[s(id, 60)] = t;
  }
  return out;
}

export function hydrateShowcase(sc, user) {
  const deals = dealsOf(sc);
  const { pricing, ...order } = sc;
  // Lines already on the order stay even when the product is switched off later.
  const picked = new Set((sc.shortlist || []).map((i) => i.productId));
  const onOrder = new Set([...(sc.productIds || []), ...picked]);
  const live = new Set();
  const byId = Object.fromEntries(col('products').filter((p) => onOrder.has(p.id) && (p.active !== false || picked.has(p.id))).map((p) => {
    if (p.active !== false) live.add(p.id);
    const view = withMeta(withDeals(withPriceList(p, sc.priceList), deals, sc.customTiers?.[p.id]), user);
    return [p.id, { ...view, variants: publicVariants(p, view, stockOn(p)) }];
  }));
  const products = (sc.productIds || [])
    .map((id) => (live.has(id) ? byId[id] : null))
    .filter(Boolean)
    // Out of stock and set to "hide": the client stops seeing it unless it's already on their list.
    .filter((p) => user || picked.has(p.id) || !isHiddenWhenOut(p))
    .map((p) => {
      const customPrice = sc.customPrices?.[p.id];
      return customPrice != null ? { ...p, customUnit: Number(customPrice) } : p;
    });

  const shortlist = (sc.shortlist || []).map((item, lineIndex) => {
    const prod = byId[item.productId];
    if (!prod) return null;
    // The team can edit a quote line: exact qty (even below MOQ), own rate, name, GST % and HSN.
    const raw = findById('products', prod.id);
    const variant = variantById(raw, item.variantId);
    const slab = slabQty(item, sc.shortlist || []);
    // Sizes and colours are ordered in small numbers; the minimum counts for all of them together.
    const together = !!variant && slab !== Math.floor(Number(item.qty) || 1);
    const qty = item.exactQty || together ? Math.max(1, Math.floor(Number(item.qty) || 1)) : Math.max(prod.minQty || 1, Math.floor(Number(item.qty) || prod.minQty || 1));
    const custom = sc.customPrices?.[prod.id];
    // A special price on a product sold by size is a rate per inch, like its list price.
    // A ready size with its own price (A4) keeps that price.
    const ready = sizePriceOf(raw) && Number(variant?.price) > 0;
    const sized = sizePriceOf(raw) && !ready;
    const unit = item.unitOverride != null ? Number(item.unitOverride) : custom != null && !ready ? (sized ? sizedUnit(raw, custom, item.selections || {}) : Number(custom)) : variant ? variantUnit(raw, prod, variant, Math.max(slab, qty), item.selections || {}) : unitPrice(prod, qty, item.selections || {});
    return {
      ...item,
      lineIndex,
      qty,
      unit,
      total: round2(unit * qty),
      productName: item.nameOverride || (item.lineLabel ? `${prod.name} — ${item.lineLabel}` : prod.name),
      baseProductName: prod.name,
      gstRate: item.gstOverride != null ? Number(item.gstOverride) : (prod.gstRate ?? null),
      hsn: item.hsnOverride || prod.hsn || '',
      edited: item.unitOverride != null || !!item.nameOverride || item.gstOverride != null || !!item.hsnOverride || !!item.exactQty,
      productImage: variant?.image || prod.images?.[0] || '',
      ...(variant ? { variantName: variant.name, variantSku: variant.sku || '', belowMin: Math.max(slab, qty) < (prod.minQty || 1) } : {}),
      unitLabel: prod.unitLabel || 'pcs',
      minQty: prod.minQty || 1,
      ...(sized ? { sizePrice: sizePriceOf(raw), printSize: sizeText(parseSize(item.selections?.[SIZE_KEY])), rateLabel: rateLabel(raw), sizeProblem: item.unitOverride != null ? '' : sizeProblem(raw, item.selections || {}) } : {}),
    };
  }).filter(Boolean);

  const subtotal = round2(shortlist.reduce((a, x) => a + x.total, 0));
  const discountPct = Math.max(0, Math.min(50, Number(sc.discountPct) || 0));
  const settings = getSettings();
  const gstRate = Number(settings.gstRate ?? 18);
  const indian = (settings.country || 'India') === 'India';
  // Split CGST + SGST / IGST when the setting is on (or the quote overrides it).
  const split = sc.taxMode ? sc.taxMode !== 'single' : settings.cgstSgst !== false;
  const mode = !split ? 'single' : (sc.taxMode && sc.taxMode !== 'auto' ? sc.taxMode : gstMode(indian, settings.gstin, sc.clientGstin));
  const nonGst = sc.billType === 'non_gst'; // a bill without GST: no tax is added
  const totals = quoteTotals(
    shortlist.map((x) => ({ amount: x.total, tax_rate: nonGst ? 0 : x.gstRate ?? null })),
    {
      discount: round2((subtotal * discountPct) / 100) + Math.max(0, Number(sc.discountAmount) || 0),
      charges: Math.max(0, Number(sc.charges) || 0),
      defaultRate: nonGst ? 0 : gstRate,
      mode,
      taxLabel: settings.taxName || 'GST',
      roundOff: settings.roundOff !== false,
    },
  );
  if (nonGst) totals.taxes = [];
  const { discount, gst, total } = totals;

  return {
    ...order,
    products,
    shortlist,
    quoteSummary: {
      subtotal,
      discountPct,
      discount,
      gstRate: nonGst ? 0 : gstRate,
      nonGst,
      gst,
      total,
      itemCount: shortlist.length,
      totalUnits: shortlist.reduce((a, x) => a + x.qty, 0),
      taxable: totals.taxable,
      charges: totals.charges,
      chargesLabel: sc.chargesLabel || 'Delivery',
      taxes: totals.taxes,
      taxMode: totals.mode,
      roundOff: totals.round_off,
      inWords: indian ? amountInWords(total) : '',
      zeroPriced: shortlist.filter((x) => !(x.unit > 0)).map((x) => x.productName),
    },
    quoteTerms: sc.quoteTerms || settings.quoteTerms || DEFAULT_QUOTE_TERMS,
    // Shipments the client can see on their link ("where is my order?").
    deliveries: col('dispatches').filter((d) => d.orderRef === `sc-${sc.id}` && d.showToClient !== false && d.status !== 'cancelled').map((d) => ({
      id: d.id, number: d.challanNumber, status: d.status, courier: d.courier, awb: d.awb, trackingUrl: d.trackingUrl,
      qty: d.qtyDispatched, shippedAt: d.shippedAt || (d.status !== 'packed' ? d.createdAt : null), deliveredAt: d.deliveredAt || null, expectedBy: d.expectedBy || '',
      packedAt: d.createdAt, boxes: d.boxes || 1, items: (d.items || []).map((i) => ({ name: i.name || findById('products', i.productId)?.name || '', qty: i.qty })),
    })),
    // The client's own details for the quotation ("Prepared for").
    client: (() => {
      const c = sc.customerId ? col('customers').find((x) => x.id === sc.customerId) : null;
      return { address: c?.address || sc.address || '', state: c?.state || '', gstin: sc.clientGstin || c?.gstin || '' };
    })(),
    quoteExpired: quoteExpired(sc.quoteValidUntil),
    pay: orderPay(sc, total),
  };
}

/** The price list a client buys at, an old retired one included. */
const clientList = (id) => { const had = findById('customers', id)?.priceList || ''; return priceListFor(had, had); };

// The size / colour picked on a line. Its name labels the line, so two sizes of one product stay two lines.
function variantOf(i) {
  const p = findById('products', s(i.productId, 60));
  const v = variantById(p, s(i.variantId, 60));
  // Priced by size: the size names the line, so two sizes of one print stay two lines.
  if (!v && sizePriceOf(p)) {
    const size = sizeText(parseSize(i.selections?.[SIZE_KEY]));
    return { ...(i.variantId === undefined ? {} : { variantId: '' }), ...(size ? { lineLabel: size, selections: { ...i.selections, [SIZE_KEY]: size } } : {}) };
  }
  if (i.variantId === undefined) return {};
  return v ? { variantId: v.id, lineLabel: s(i.lineLabel, 80) || v.name } : { variantId: '' };
}
const LINE_FORM = new Set(['productId', 'qty', 'selections', 'brandingNote', 'mockupUrl', 'mockupStatus', 'mockupFeedback', 'mockupPlacement', 'mockupNotNeeded', 'lineLabel', 'mockupApprovedVia', 'mockupApprovedBy', 'clientUnit', 'unitOverride', 'nameOverride', 'gstOverride', 'hsnOverride', 'exactQty', 'mockupHistory']);
const LINE_MOCKUP = ['pending', 'approved', 'changes', 'client_design'];
const dayIso = (d) => new Date(Date.now() + 5.5 * 36e5 + d * 864e5).toISOString().slice(0, 10);
function quoteSentFields(validityDays) {
  return { quoteSentAt: new Date().toISOString(), quoteValidUntil: dayIso(Math.max(1, Number(validityDays) || 14)) };
}

// When a client approves, their open lead (same mobile) turns Won by itself.
function markLeadWon(sc, total) {
  const phone = last10(sc.phone);
  const lead = phone && col('leads').find((l) => last10(l.phone) === phone && !['won', 'lost'].includes(l.stage));
  if (!lead) return false;
  const now = new Date().toISOString();
  update('leads', lead.id, {
    stage: 'won', wonAt: now, lastContactAt: now, showcaseId: sc.id,
    history: [{ at: now, by: 'FlowKase', note: `Won — order approved (${sc.number})` }, ...(lead.history || [])].slice(0, 200),
    activities: [{ id: `${Date.now().toString(36)}`, kind: 'won', body: `order ${sc.number} approved · ${moneyText(Math.round(total))}`, at: now }, ...(lead.activities || [])].slice(0, 300),
  });
  return true;
}

r.get('/', requireStaff, (req, res) => {
  res.json(col('showcases').map((sc) => hydrateShowcase(sc, req.staff || null)));
});

function showcaseInvoices(sc) {
  return col('payments')
    .filter((p) => p.payStatus !== 'cancelled' && (p.showcaseId === sc.id || p.showcaseSlug === sc.slug || (sc.number && p.orderNumber === sc.number)))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

function broadcastShowcaseUpdate(sc, hydrated) {
  if (!sc) return;
  // Everyone holding the link listens to this room, so only what a client may see goes out.
  const payload = publicShowcase(hydrated || hydrateShowcase(sc, null));
  emitRealtime(`showcase:${sc.slug}`, 'showcase:updated', { showcase: payload, invoices: showcaseInvoices(sc).map((i) => ({ id: i.id, invoiceNumber: i.invoiceNumber, kind: i.kind, billingMode: i.billingMode, amount: i.amount, payStatus: i.payStatus })) });
  emitRealtime('workspace', 'showcase:updated', { id: sc.id, slug: sc.slug, number: sc.number, quoteStatus: sc.quoteStatus, updatedAt: sc.updatedAt });
}

const findShowcase = (req) => col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
const CLOSED = { error: 'This FlowKase has been closed.' };
const viewFor = (staff, h) => (isLimited(staff) ? hideFor(staff, h) : staff ? {
  ...h,
  ...(h.pay?.qr ? { pay: { ...h.pay, qr: `${h.pay.qr}&k=${encodeURIComponent(noteLinkToken('pay-qr', h.id))}` } } : {}),
  invoiceUrl: `/api/showcases/${encodeURIComponent(h.slug)}/invoice?t=${encodeURIComponent(noteLinkToken('order-invoice', h.id))}`,
  productsPdfWithPriceUrl: `/api/showcases/${encodeURIComponent(h.slug)}/products-pdf?prices=1&t=${encodeURIComponent(noteLinkToken('order-products-pdf', h.id))}`,
  productsPdfWithoutPriceUrl: `/api/showcases/${encodeURIComponent(h.slug)}/products-pdf?prices=0&t=${encodeURIComponent(noteLinkToken('order-products-pdf', h.id))}`,
} : publicShowcase(h));

r.get('/:slug/live', async (req, res) => {
  const sc = findShowcase(req);
  if (!sc) return res.status(404).json({ error: 'FlowKase not found' });
  const staff = await staffOf(req);
  if (sc.linkClosed && !staff) return res.status(410).json(CLOSED);
  const hydrated = viewFor(staff, hydrateShowcase(sc, staff));
  const invoices = showcaseInvoices(sc).map((i) => ({
    id: i.id,
    invoiceNumber: i.invoiceNumber,
    kind: i.kind,
    billingMode: i.billingMode,
    amount: i.amount,
    payStatus: i.payStatus,
    invoiceDate: i.invoiceDate,
    url: `/api/showcases/${encodeURIComponent(sc.slug)}/invoice?id=${encodeURIComponent(i.id)}`,
  }));
  res.json({ showcase: hydrated, invoices });
});

r.get('/:slug/invoice', async (req, res) => {
  const sc = findShowcase(req);
  if (!sc) return res.status(404).send('FlowKase not found');
  if (sc.linkClosed && !checkNoteToken(req.query.t, 'order-invoice', sc.id) && !(await staffOf(req))) return res.status(410).send(CLOSED.error);
  const invoices = showcaseInvoices(sc);
  const picked = req.query.id ? invoices.find((i) => i.id === req.query.id) : invoices[0];
  if (picked) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(invoiceHtml(picked, getSettings()));
  }
  const hydrated = hydrateShowcase(sc, req.staff || null);
  const s = hydrated.quoteSummary || {};
  const fallbackInv = {
    id: sc.id,
    invoiceNumber: sc.number || 'QUOTE',
    kind: 'proforma',
    billingMode: sc.billType === 'non_gst' || sc.taxMode === 'non_gst' ? 'non_gst' : 'gst',
    clientName: sc.company || sc.clientName,
    clientGstin: sc.clientGstin || '',
    orderNumber: sc.number || '',
    invoiceDate: sc.quoteSentAt || sc.createdAt || new Date().toISOString(),
    items: (hydrated.shortlist || []).map((l) => ({ name: l.productName, qty: l.qty, unitPrice: l.unit, total: l.total })),
    subtotal: s.subtotal || 0,
    discount: s.discount || 0,
    charges: s.charges || 0,
    chargesLabel: s.chargesLabel || 'Delivery',
    taxes: s.taxes || [],
    taxAmount: s.gst || 0,
    gstPct: s.gstRate ?? 18,
    amount: s.total || 0,
    inWords: s.inWords || '',
    receipts: [],
    balance: s.total || 0,
    payStatus: 'unpaid',
  };
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(invoiceHtml(fallbackInv, getSettings()));
});

// Product catalogue PDF for this FlowKase link: with prices (?prices=1) or without prices (?prices=0).
r.get('/:slug/products-pdf', async (req, res) => {
  const scRaw = findShowcase(req);
  if (!scRaw) return res.status(404).type('text').send('FlowKase not found');
  if (scRaw.linkClosed && !checkNoteToken(req.query.t, 'order-products-pdf', scRaw.id) && !(await staffOf(req))) {
    return res.status(410).type('text').send(CLOSED.error);
  }
  const sc = publicShowcase(hydrateShowcase(scRaw, null));
  const s = getSettings();
  const rawBrand = String(s.workspaceName || s.storeName || '').trim();
  const brandName = !rawBrand || /koncept\s*print/i.test(rawBrand) ? 'FlowKase' : rawBrand;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const origin = `${proto}://${host}`;
  const showPrice = req.query.prices !== '0';
  const basePdf = `/api/showcases/${encodeURIComponent(sc.slug)}/products-pdf`;
  const products = (sc.products || []).map((p) => ({
    name: p.name,
    sku: p.sku,
    model: p.model,
    category: p.category?.name || '',
    short: p.short || '',
    description: p.description || '',
    images: p.images || [],
    minQty: p.minQty || 1,
    unitLabel: p.unitLabel || 'pcs',
    size: p.size || (Array.isArray(p.sizes) ? p.sizes.join(', ') : ''),
    material: p.material || '',
    weight: p.weight || '',
    ready: p.readyNote || '',
    customUnit: p.customUnit,
    startingAt: p.startingAt,
    lowestUnit: p.lowestUnit,
    rateLabel: p.rateLabel || '',
    tiers: p.tiers || [],
    gstRate: p.gstRate ?? s.gstRate ?? 18,
    variants: p.variants || [],
  }));
  const tok = req.query.t ? `&t=${encodeURIComponent(String(req.query.t))}` : '';
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: http: data:");
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(renderProductsPdfHtml({
    title: sc.title || `Selection for ${sc.company || sc.clientName || 'Client'}`,
    subtitle: [sc.number, sc.company || sc.clientName].filter(Boolean).join(' · '),
    brand: {
      name: brandName,
      logo: s.logoUrl || '',
      color: s.brandColor || '#6B1D2F',
      phone: s.whatsapp || s.phone || '',
      email: s.email || '',
      gstin: s.gstin || '',
      currency: currencySymbol(s),
      locale: numberLocale(s),
    },
    products,
    showPrice,
    allowPriceToggle: true,
    withPriceUrl: `${basePdf}?prices=1${tok}`,
    withoutPriceUrl: `${basePdf}?prices=0${tok}`,
    taxName: s.taxName || 'GST',
    showGst: !(sc.quoteSummary?.nonGst),
    origin,
  }));
});

// The QR for exactly what is still to pay on a confirmed order.
r.get('/:slug/pay-qr.png', async (req, res, next) => {
  try {
    const sc = findShowcase(req);
    if (!sc || (sc.linkClosed && !checkNoteToken(req.query.k, 'pay-qr', sc.id))) return res.status(sc ? 410 : 404).end();
    const pay = hydrateShowcase(sc, null).pay;
    if (!pay?.link) return res.status(404).end();
    res.set('Cache-Control', 'no-store').type('png').send(await qrPng(pay.link));
  } catch (err) { next(err); }
});

r.get('/:slug', async (req, res) => {
  const sc = findShowcase(req);
  if (!sc) return res.status(404).json({ error: 'FlowKase not found' });
  const staff = await staffOf(req);
  if (sc.linkClosed && !staff) return res.status(410).json(CLOSED);
  // The team opening the link isn't counted as the client opening it.
  if (req.query.track === '1' && !staff) {
    const now = new Date().toISOString();
    const upd = update('showcases', sc.id, { views: (sc.views || 0) + 1, lastViewedAt: now, ...(sc.firstViewedAt ? {} : { firstViewedAt: now }) });
    broadcastShowcaseUpdate(upd);
  }
  res.json(viewFor(staff, hydrateShowcase(sc, staff)));
});

r.post('/', requireStaff, (req, res) => {
  const b = req.body || {};
  const clientName = s(b.clientName, 120);
  const company = s(b.company, 140) || clientName;
  if (!clientName && !company) return res.status(400).json({ error: 'Client or company name is required.' });
  const title = s(b.title, 160) || `Hand-picked for ${company}`;
  const slug = linkSlug(`${company}-${title}`);
  // Only what the team picked. Nothing picked means an empty order, never products chosen for them.
  const productIds = (Array.isArray(b.productIds) ? b.productIds : []).map((x) => s(x, 60)).filter(Boolean);

  const shortlist = Array.isArray(b.shortlist) ? b.shortlist.map((i) => ({
    productId: s(i.productId, 60),
    qty: Math.max(1, Math.floor(Number(i.qty) || 1)),
    selections: i.selections && typeof i.selections === 'object' ? i.selections : {},
    brandingNote: s(i.brandingNote, 300),
    mockupUrl: s(i.mockupUrl, 500),
    mockupStatus: LINE_MOCKUP.includes(i.mockupStatus) ? i.mockupStatus : 'pending',
    mockupFeedback: s(i.mockupFeedback, 300),
    mockupPlacement: i.mockupPlacement && typeof i.mockupPlacement === 'object' ? i.mockupPlacement : null,
    ...variantOf(i),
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
    validityDays: Math.max(1, Math.min(90, Number(b.validityDays) || Number(getSettings().quoteValidityDays) || 14)),
    customerId: s(b.customerId, 60),
    priceList: isPriceList(b.priceList) ? b.priceList : clientList(s(b.customerId, 60)),
    clientGstin: s(b.clientGstin, 20).toUpperCase(),
    ...(['gst', 'non_gst'].includes(b.billType) ? { billType: b.billType } : {}),
    source: ['whatsapp', 'website', 'team'].includes(b.source) ? b.source : 'team',
    createdBy: req.staff?.id || req.user?.id || '',
    productIds,
    customPrices: b.customPrices && typeof b.customPrices === 'object' ? b.customPrices : {},
    customTiers: cleanCustomTiers(b.customTiers),
    ...(shortlist.length ? { pricing: dealsFor(s(b.customerId, 60)) } : {}),
    shortlist,
    quoteStatus: shortlist.length ? 'sent' : 'draft',
    quoteVersion: 1,
    ...(shortlist.length ? quoteSentFields(Number(b.validityDays) || Number(getSettings().quoteValidityDays) || 14) : {}),
    poNumber: '',
    approvedBy: '',
    views: 0,
    userId: req.user?.id || null,
  });
  res.json(hydrateShowcase(sc, req.staff || null));
});

// Duplicate an order: same products for this or another customer; keep its prices or use today's.
r.post('/:slug/duplicate', requireStaff, (req, res) => {
  const src = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!src) return res.status(404).json({ error: 'FlowKase not found' });
  const b = req.body || {};
  const cust = b.customerId ? findById('customers', s(b.customerId, 60)) : null;
  if (b.customerId && !cust) return res.status(400).json({ error: 'Customer not found' });
  const company = cust ? (cust.company || cust.name) : src.company;
  const clientName = cust ? (cust.name || cust.company) : src.clientName;
  const title = s(b.title, 160) || `${src.title} (copy)`;
  const slug = linkSlug(`${company}-${title}`);
  const live = new Set(col('products').filter((p) => p.active !== false).map((p) => p.id));
  const productIds = (src.productIds || []).filter((id) => live.has(id));
  const skipped = (src.productIds || []).filter((id) => !live.has(id)).map((id) => findById('products', id)?.name || id);
  const keepPrices = b.prices !== 'today';
  const sameCustomer = !cust || cust.id === src.customerId;
  const copyArt = b.copyArtwork === true || (b.copyArtwork == null && sameCustomer);
  const shortlist = (src.shortlist || []).filter((l) => live.has(l.productId)).map((l) => ({
    productId: l.productId, qty: l.qty, selections: l.selections || {}, brandingNote: l.brandingNote || '',
    ...(l.variantId ? { variantId: l.variantId } : {}), ...(l.lineLabel ? { lineLabel: l.lineLabel } : {}),
    mockupUrl: copyArt && l.mockupStatus === 'approved' ? l.mockupUrl || '' : '', mockupStatus: copyArt && l.mockupStatus === 'approved' ? 'approved' : 'pending',
    mockupFeedback: '', mockupPlacement: copyArt ? l.mockupPlacement || null : null,
  }));
  const sc = insert('showcases', {
    number: code('SK'), slug, title, clientName, company,
    phone: cust ? cust.mobile || cust.phone || '' : src.phone || '', email: cust ? cust.email || '' : src.email || '',
    customerId: cust ? cust.id : src.customerId || '', clientGstin: cust ? cust.gstin || '' : src.clientGstin || '',
    budgetLabel: src.budgetLabel || '', notes: src.notes || '', discountPct: keepPrices ? src.discountPct || 0 : 0,
    validityDays: src.validityDays || 14, source: 'team', createdBy: req.staff?.id || '',
    productIds, customPrices: keepPrices ? { ...(src.customPrices || {}) } : {}, customTiers: keepPrices ? { ...(src.customTiers || {}) } : {}, shortlist,
    quoteStatus: 'draft', quoteVersion: 1, poNumber: '', approvedBy: '', views: 0, duplicatedFrom: src.id, userId: req.user?.id || null,
  });
  res.json({ ...hydrateShowcase(sc, req.staff || null), skipped, products: productIds.length });
});

function lineEdits(i) {
  const n = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const out = {};
  if (n(i.unitOverride) != null && n(i.unitOverride) >= 0) out.unitOverride = Math.round(n(i.unitOverride) * 100) / 100;
  if (n(i.gstOverride) != null && n(i.gstOverride) >= 0 && n(i.gstOverride) <= 28) out.gstOverride = n(i.gstOverride);
  if (s(i.nameOverride, 160)) out.nameOverride = s(i.nameOverride, 160);
  if (s(i.hsnOverride, 12)) out.hsnOverride = s(i.hsnOverride, 12);
  if (i.exactQty === true) out.exactQty = true;
  return out;
}

r.patch('/:slug', async (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'FlowKase not found' });
  // Clients (no team login) may only shortlist, approve / ask for changes and give a PO number.
  const staff = await staffOf(req);
  const raw = req.body || {};
  if (staff?.role === 'Production') return res.status(403).json({ error: 'The production floor can only update the production checklist.' });
  // A designer works on the artwork: mockups and branding notes of the lines already there.
  if (isLimited(staff)) {
    const mock = ['mockupUrl', 'mockupStatus', 'mockupFeedback', 'mockupPlacement', 'mockupNotNeeded', 'brandingNote'];
    const byKey = new Map((Array.isArray(raw.shortlist) ? raw.shortlist : []).map((l) => [`${l?.productId}|${l?.lineLabel || ''}`, l]));
    const list = (sc.shortlist || []).map((l) => ({ ...l, ...Object.fromEntries(Object.entries(byKey.get(`${l.productId}|${l.lineLabel || ''}`) || {}).filter(([k]) => mock.includes(k))) }));
    const upd = byKey.size ? update('showcases', sc.id, { shortlist: keepMockupHistory(sc.shortlist, list), mockupUpdatedAt: new Date().toISOString() }) : sc;
    const out = hydrateShowcase(upd, staff);
    if (byKey.size) broadcastShowcaseUpdate(upd, out);
    return res.json(viewFor(staff, out));
  }
  const b = staff ? raw : Object.fromEntries(Object.entries(raw).filter(([k]) => ['shortlist', 'quoteStatus', 'approvedBy', 'poNumber', 'submitShortlist', 'clientMessage', 'approvalNote', 'approvalFiles', 'notForUs', 'seenIds', 'mockupDecision', 'clientRequest', 'clientLogoUpload', 'addSeconds', 'paymentClaim'].includes(k)));
  if (!staff && sc.linkClosed) return res.status(410).json({ error: 'This FlowKase has been closed.' });
  // While a quote is open the client's shortlist is locked.
  if (!staff && Array.isArray(b.shortlist) && ['sent', 'approved'].includes(sc.quoteStatus)) delete b.shortlist;
  if (!staff && b.quoteStatus && !['approved', 'changes_requested'].includes(b.quoteStatus)) delete b.quoteStatus;
  // A client can only accept a quote we have sent and that still stands, and can't undo a confirmed order.
  if (!staff && b.quoteStatus) {
    const no = (error) => res.status(409).json({ error });
    if (sc.cancelled) return no('This order has been cancelled. Please contact us.');
    if (sc.quoteStatus === 'approved') {
      if (b.quoteStatus === 'changes_requested') return no('This order is already confirmed. Send us a message for any change.');
      delete b.quoteStatus; // approved twice: nothing more to do
      delete b.approvedBy;
    } else if (b.quoteStatus === 'approved') {
      const q = hydrateShowcase(sc, null);
      if (sc.quoteStatus !== 'sent') return no('This quote is not final yet. We will send you the final quote to approve.');
      if (q.quoteExpired) return no('This quote has expired. Please ask us for a fresh one.');
      if (!q.shortlist.length) return no('There is nothing in this quote yet.');
      if (q.quoteSummary.zeroPriced.length) return no(`The price of ${q.quoteSummary.zeroPriced[0]} is not set yet. Please contact us.`);
    }
  }
  // The client asks for a quote: sizes and colours together still have to reach the product's minimum.
  if (!staff && b.submitShortlist === true) {
    const mine = hydrateShowcase(sc, null).shortlist;
    const noSize = mine.find((l) => l.sizeProblem);
    if (noSize) return res.status(409).json({ error: `${noSize.baseProductName}: ${noSize.sizeProblem}` });
    const low = mine.find((l) => l.belowMin);
    if (low) return res.status(409).json({ error: `Minimum for ${low.baseProductName} is ${low.minQty} ${low.unitLabel}. Please add more.` });
  }
  const patch = {};
  for (const k of ['title', 'clientName', 'company', 'phone', 'email', 'budgetLabel', 'notes', 'poNumber', 'approvedBy', 'clientMessage', 'approvalNote', 'chargesLabel', 'quoteTerms', 'customerId', 'deadline']) {
    if (k in b) patch[k] = s(b[k], k === 'quoteTerms' ? 2000 : 1000);
  }
  if ('clientGstin' in b) patch.clientGstin = s(b.clientGstin, 20).toUpperCase();
  // Client reactions on their link: "Not for us" and which products they have looked at (for "X of Y reviewed").
  const inBoard = new Set((sc.productIds || []).map(String));
  if (Array.isArray(b.notForUs)) {
    patch.notForUs = [...new Set(b.notForUs.map((x) => s(x, 60)).filter((x) => inBoard.has(x)))].slice(0, 500);
    if (!staff && patch.notForUs.length && !['sent', 'approved'].includes(sc.quoteStatus)) {
      const drop = new Set(patch.notForUs);
      if (!Array.isArray(b.shortlist) && (sc.shortlist || []).some((i) => drop.has(i.productId))) b.shortlist = (sc.shortlist || []).filter((i) => !drop.has(i.productId));
    }
  }
  if (Array.isArray(b.seenIds)) patch.seenIds = [...new Set([...(sc.seenIds || []), ...b.seenIds.map((x) => s(x, 60))].filter((x) => inBoard.has(x)))].slice(0, 500);
  // Time the client spent on the link, sent in small steps (at most a minute each).
  if (b.addSeconds != null) patch.secondsSpent = (Number(sc.secondsSpent) || 0) + Math.max(0, Math.min(60, Math.round(Number(b.addSeconds) || 0)));
  // Approve a mockup or ask for changes — works even after the order is confirmed.
  if (b.mockupDecision && typeof b.mockupDecision === 'object' && ['approved', 'changes'].includes(b.mockupDecision.status)) {
    const pid = s(b.mockupDecision.productId, 60);
    const now = new Date().toISOString();
    // Each size or colour has its own mock-up, so only the lines showing this picture are decided. Old pages send no picture.
    const seen = b.mockupDecision.mockupUrl === undefined ? null : s(b.mockupDecision.mockupUrl, 1000);
    const mine = (i) => i.productId === pid && i.mockupUrl && (seen === null || String(i.mockupUrl) === seen);
    if ((sc.shortlist || []).some(mine)) {
      patch.shortlist = (sc.shortlist || []).map((i) => (mine(i) ? {
        ...i, mockupStatus: b.mockupDecision.status, mockupFeedback: s(b.mockupDecision.note, 300), mockupDecidedAt: now,
      } : i));
      patch.mockupUpdatedAt = now;
      delete b.shortlist;
    }
  }
  if (staff && b.phoneApproval && typeof b.phoneApproval === 'object') {
    const pid = s(b.phoneApproval.productId, 60);
    const who = s(b.phoneApproval.name, 120);
    if (!who) return res.status(400).json({ error: 'Who approved it? Enter their name.' });
    const now = new Date().toISOString();
    if ((sc.shortlist || []).some((i) => i.productId === pid)) {
      patch.shortlist = (sc.shortlist || []).map((i) => (i.productId === pid && (b.phoneApproval.lineLabel === undefined || String(i.lineLabel || '') === String(b.phoneApproval.lineLabel || '')) ? {
        ...i, mockupStatus: 'approved', mockupDecidedAt: now, mockupApprovedVia: 'phone', mockupApprovedBy: who, mockupFeedback: s(b.phoneApproval.note, 300),
      } : i));
      patch.mockupUpdatedAt = now;
      delete b.shortlist;
    }
  }
  // "Send your PO or logo" after approval: a note and/or files for the team.
  if (b.clientRequest && typeof b.clientRequest === 'object') {
    const files = (Array.isArray(b.clientRequest.files) ? b.clientRequest.files : [])
      .filter((f) => f && typeof f.url === 'string' && /^\/uploads\/[\w.-]+$/.test(f.url)).slice(0, 5)
      .map((f) => ({ url: f.url, name: s(f.name || f.url.split('/').pop(), 120) }));
    const message = s(b.clientRequest.message, 1000);
    if (files.length || message) {
      const at = new Date().toISOString();
      patch.clientRequests = [{ at, message, files, by: s(b.clientRequest.name, 120) || sc.approvedBy || sc.clientName || 'Client' }, ...(sc.clientRequests || [])].slice(0, 50);
      if (files.length) patch.approvalFiles = [...(sc.approvalFiles || []), ...files.map((f) => ({ ...f, at }))].slice(-20);
    }
  }
  // "I have paid": the team checks their account and records it. Nothing is marked paid on the client's word.
  if (!staff && b.paymentClaim && typeof b.paymentClaim === 'object') {
    const pay = hydrateShowcase(sc, null).pay;
    if (!pay?.link) return res.status(409).json({ error: 'There is nothing to pay on this order right now.' });
    const old = pendingClaim(sc);
    const claim = { id: old?.id || code('PC'), amount: pay.balance, ref: s(b.paymentClaim.ref, 40).replace(/[^\w-]/g, ''), nonGst: pay.nonGst, at: new Date().toISOString(), status: 'pending' };
    patch.paymentClaims = [claim, ...(sc.paymentClaims || []).filter((c) => c.id !== claim.id)].slice(0, 20);
    if (!old) insert('activities', { action: 'Client says they have paid', item: moneyText(claim.amount), ref: sc.number, customer: sc.company || sc.clientName, by: sc.approvedBy || sc.clientName || 'Client', at: claim.at });
  }
  // Files the client attaches when approving (their PO, final artwork…): only our own uploads.
  if (Array.isArray(b.approvalFiles)) {
    const given = b.approvalFiles
      .filter((f) => f && typeof f.url === 'string' && /^\/uploads\/[\w.-]+$/.test(f.url))
      .slice(0, 25)
      .map((f) => ({ url: f.url, name: s(f.name || f.url.split('/').pop(), 120), at: new Date().toISOString() }));
    // A client adds files; what they sent before stays.
    const old = patch.approvalFiles || sc.approvalFiles || [];
    const had = new Set(old.map((f) => f.url));
    patch.approvalFiles = staff ? given : [...old, ...given.filter((f) => !had.has(f.url))].slice(-20);
  }
  // Direct client logo / artwork upload before or after approval, with explicit Owner final flag
  if (b.clientLogoUpload && typeof b.clientLogoUpload === 'object') {
    const uFiles = (Array.isArray(b.clientLogoUpload.files) ? b.clientLogoUpload.files : [])
      .filter((f) => f && typeof f.url === 'string' && (/^\/uploads\/[\w.-]+$/.test(f.url) || (staff && /^https?:\/\//i.test(f.url))))
      .slice(0, 6)
      .map((f) => ({
        url: f.url,
        name: s(f.name || f.url.split('/').pop(), 120),
        finalForOwner: b.clientLogoUpload.finalForOwner === true,
        at: new Date().toISOString(),
        by: s(b.clientLogoUpload.name, 120) || sc.approvedBy || sc.clientName || 'Client',
        note: s(b.clientLogoUpload.note, 300),
      }));
    if (uFiles.length) {
      patch.clientLogos = [...uFiles, ...(sc.clientLogos || [])].slice(0, 20);
      patch.approvalFiles = [...(patch.approvalFiles || sc.approvalFiles || []), ...uFiles].slice(-20);
      patch.logoFinalForOwner = b.clientLogoUpload.finalForOwner === true;
      patch.logoUpdatedAt = new Date().toISOString();
      insert('activities', {
        action: b.clientLogoUpload.finalForOwner ? 'Final logo confirmed for Owner' : 'Logo/files uploaded (Draft · in process)',
        item: uFiles.map((f) => f.name).join(', '),
        ref: sc.number,
        customer: sc.company || sc.clientName,
        by: uFiles[0].by,
        at: new Date().toISOString(),
      });
    }
  }
  if ('charges' in b) patch.charges = Math.max(0, Number(b.charges) || 0);
  if ('discountAmount' in b) patch.discountAmount = Math.max(0, Number(b.discountAmount) || 0);
  if (staff && ['gst', 'non_gst'].includes(b.billType) && b.billType !== (sc.billType || 'gst')) {
    // Once money or a bill exists, switching would mix the two accounts.
    const money = orderMoney(sc, 0);
    if (money.received > 0 || money.invoiced > 0 || pendingClaim(sc)) return res.status(409).json({ error: "GST can't be changed now: this order already has a payment or an invoice." });
    patch.billType = b.billType;
  }
  if (['auto', 'single', 'cgst_sgst', 'igst'].includes(b.taxMode)) patch.taxMode = b.taxMode === 'auto' ? '' : b.taxMode;
  if (staff && typeof b.cancelled === 'boolean') patch.cancelled = b.cancelled;
  if (staff && typeof b.mockupsOff === 'boolean') patch.mockupsOff = b.mockupsOff;
  if (staff && typeof b.linkClosed === 'boolean') { patch.linkClosed = b.linkClosed; patch.linkClosedAt = b.linkClosed ? new Date().toISOString() : ''; }
  if (b.submitShortlist === true) patch.shortlistSubmittedAt = new Date().toISOString();
  if (staff && 'priceList' in b) patch.priceList = priceListFor(b.priceList, sc.priceList);
  if ('discountPct' in b) patch.discountPct = Math.max(0, Math.min(50, Number(b.discountPct) || 0));
  if (Array.isArray(b.productIds)) patch.productIds = b.productIds.map((x) => s(x, 60)).filter(Boolean);
  if (Array.isArray(b.giftBoxIds)) patch.giftBoxIds = b.giftBoxIds.map((x) => s(x, 60)).filter(Boolean);
  if (b.customPrices && typeof b.customPrices === 'object') patch.customPrices = b.customPrices;
  if (b.customTiers && typeof b.customTiers === 'object') patch.customTiers = cleanCustomTiers(b.customTiers);
  if (['draft', 'sent', 'approved', 'changes_requested'].includes(b.quoteStatus)) {
    patch.quoteStatus = b.quoteStatus;
    if (b.quoteStatus === 'sent' || (b.quoteStatus === 'approved' && !quoteOut(sc.quoteStatus))) patch.pricing = dealsFor(patch.customerId ?? sc.customerId);
    const now = new Date().toISOString();
    if (b.quoteStatus === 'sent') {
      patch.quoteVersion = (sc.quoteVersion || 1) + 1;
      Object.assign(patch, quoteSentFields(sc.validityDays));
    }
    if (b.quoteStatus === 'changes_requested') patch.changesRequestedAt = now;
    if (b.quoteStatus === 'approved' && sc.quoteStatus !== 'approved') {
      patch.approvedAt = now;
      // Team approving on the client's behalf (e.g. approved by phone).
      if (staff) patch.approvedOnBehalf = true;
    }
    if (b.quoteStatus === 'draft' && sc.quoteStatus === 'sent') patch.quoteWithdrawnAt = now;
  }
  if (Array.isArray(b.shortlist)) {
    patch.shortlist = b.shortlist.slice(0, 40).map((i) => ({
      productId: s(i.productId, 60),
      qty: Math.max(1, Math.floor(Number(i.qty) || 1)),
      selections: i.selections && typeof i.selections === 'object' ? i.selections : {},
      brandingNote: s(i.brandingNote, 300),
      mockupUrl: s(i.mockupUrl, 500),
      mockupStatus: LINE_MOCKUP.includes(i.mockupStatus) ? i.mockupStatus : 'pending',
      mockupFeedback: s(i.mockupFeedback, 300),
      mockupPlacement: i.mockupPlacement && typeof i.mockupPlacement === 'object' ? i.mockupPlacement : null,
      mockupNotNeeded: i.mockupNotNeeded === true,
      // Same product again as its own line (another colour, logo or branding), told apart by a label.
      ...(s(i.lineLabel, 80) ? { lineLabel: s(i.lineLabel, 80) } : {}),
      ...variantOf(i),
      ...(i.mockupApprovedVia ? { mockupApprovedVia: s(i.mockupApprovedVia, 20), mockupApprovedBy: s(i.mockupApprovedBy, 120) } : {}),
      clientUnit: i.clientUnit != null && Number.isFinite(Number(i.clientUnit)) ? Number(i.clientUnit) : undefined,
      ...lineEdits(i),
    })).filter((i) => i.productId);
    const before = new Map((sc.shortlist || []).map((l) => [`${l.productId}|${l.lineLabel || ''}`, l]));
    const was = (l) => before.get(`${l.productId}|${l.lineLabel || ''}`);
    if (staff) {
      // What this form doesn't know about (production steps, who prints it, final-logo flag) stays on the line.
      patch.shortlist = patch.shortlist.map((l) => {
        const keep = Object.fromEntries(Object.entries(was(l) || {}).filter(([k]) => !LINE_FORM.has(k)));
        if (keep.mockupDecidedAt && was(l).mockupUrl !== l.mockupUrl) delete keep.mockupDecidedAt;
        return { ...keep, ...l };
      });
    } else {
      // Prices, line edits and artwork status are the team's: a client's save only changes qty, options and notes.
      patch.shortlist = patch.shortlist.filter((l) => was(l) || inBoard.has(l.productId)).map((l) => {
        const o = was(l);
        const mine = { qty: l.qty, selections: l.selections, brandingNote: l.brandingNote };
        return o ? { ...o, ...mine } : { productId: l.productId, ...(l.variantId ? { variantId: l.variantId } : {}), ...mine, mockupUrl: '', mockupStatus: 'pending', mockupFeedback: '', mockupPlacement: null, ...(l.lineLabel ? { lineLabel: l.lineLabel } : {}) };
      });
    }
    const changed = patch.shortlist.some((i) => i.mockupStatus === 'changes' || i.mockupStatus === 'approved');
    if (changed) patch.mockupUpdatedAt = new Date().toISOString();
  }
  if (patch.shortlist) patch.shortlist = keepMockupHistory(sc.shortlist, patch.shortlist);
  const prevStatus = sc.quoteStatus; // update() changes the stored object in place
  const updated = update('showcases', sc.id, patch);
  if (patch.quoteStatus === 'approved' && prevStatus !== 'approved') {
    const hydrated = hydrateShowcase(updated, staff);
    if (!col('leads').some((l) => l.showcaseId === sc.id) && !markLeadWon(updated, hydrated.quoteSummary.total)) {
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
  const hydratedOut = hydrateShowcase(updated, staff);
  broadcastShowcaseUpdate(updated, hydratedOut);
  res.json(viewFor(staff, hydratedOut));
});

r.post('/:slug/mockup', (req, res) => {
  mockupMemUpload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) return res.status(400).json({ error: uploadErr.message || 'Mockup upload failed.' });
    const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
    if (!sc) return res.status(404).json({ error: 'FlowKase not found' });

    const staff = await staffOf(req);
    if (sc.linkClosed && !staff) return res.status(410).json(CLOSED);
    if (staff?.role === 'Production') return res.status(403).json({ error: 'The production floor can view mockups but not change them.' });
    const settings = getSettings();
    if (!staff && settings.clientMockups === false) {
      return res.status(403).json({ error: 'Client logo uploads are currently disabled by studio settings.' });
    }

    const b = req.body || {};
    const productId = s(b.productId, 80);
    if (!productId) return res.status(400).json({ error: 'Select a product for the mockup.' });
    const prod = findById('products', productId);
    if (!prod || (!staff && !(sc.productIds || []).includes(productId) && !(sc.shortlist || []).some((l) => l.productId === productId))) return res.status(404).json({ error: 'Product not found' });

    let mockupUrl = '';
    if (req.file?.buffer) {
      const saved = saveSafeMockupBuffer(req.file.buffer, req.file.originalname);
      if (!saved) return res.status(400).json({ error: 'Only valid PNG, JPG, or WEBP mockup images are allowed.' });
      mockupUrl = saved;
    } else if (typeof b.mockupUrl === 'string' && (staff ? b.mockupUrl.trim() : /^\/uploads\/[\w.-]+$/.test(b.mockupUrl))) {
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
    const finalForOwner = b.finalForOwner === true || b.finalForOwner === 'true';
    const mockupFinalStatus = finalForOwner ? 'final_for_owner' : 'in_process_draft';
    const currentList = Array.isArray(sc.shortlist) ? [...sc.shortlist] : [];
    if (currentList.some((x) => x.productId === productId)) {
      for (const [idx, line] of currentList.entries()) if (line.productId === productId) currentList[idx] = {
        ...line,
        mockupUrl,
        mockupStatus: staff ? 'pending' : 'client_design',
        mockupPlacement: placement,
        finalForOwner,
        mockupFinalStatus,
        ...(brandingNote ? { brandingNote } : {}),
      };
    } else {
      currentList.push({
        productId,
        qty: Math.max(1, Number(prod.minQty || prod.tiers?.[0]?.min || 1)),
        selections: {},
        brandingNote,
        mockupUrl,
        mockupStatus: staff ? 'pending' : 'client_design',
        mockupFeedback: '',
        mockupPlacement: placement,
        finalForOwner,
        mockupFinalStatus,
      });
    }

    const updated = update('showcases', sc.id, { shortlist: keepMockupHistory(sc.shortlist, currentList), mockupUpdatedAt: new Date().toISOString() });
    const existingCount = col('mockups').filter((m) => m.showcaseSlug === sc.slug && m.productId === productId).length;
    const mockupRow = insert('mockups', {
      title: `${prod.name} · ${clientActor} logo`,
      clientName: sc.company || sc.clientName || clientActor,
      productName: prod.name,
      productId,
      showcaseSlug: sc.slug,
      status: 'pending',
      finalForOwner,
      mockupFinalStatus,
      version: `v${existingCount + 1}`,
      imageUrl: mockupUrl,
      note: brandingNote || `Placed via ${staff ? 'Studio canvas' : 'Client board'}`,
      placement,
      clientSubmitted: !staff,
    });
    insert('activities', {
      action: finalForOwner ? 'Client mockup marked FINAL for Owner' : 'Client mockup saved (In-process draft)',
      item: prod.name,
      ref: sc.number,
      customer: sc.company || sc.clientName,
      by: clientActor,
      at: new Date().toISOString(),
    });
    const hydratedMock = hydrateShowcase(updated, staff);
    broadcastShowcaseUpdate(updated, hydratedMock);

    res.status(201).json({
      ok: true,
      mockupUrl,
      mockup: mockupRow,
      showcase: viewFor(staff, hydratedMock),
    });
  });
});

r.delete('/:slug', requireStaff, (req, res) => {
  const sc = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!sc) return res.status(404).json({ error: 'FlowKase not found' });
  res.json({ ok: remove('showcases', sc.id) });
});

// ---- Gift box a client builds themselves (public link /gift/:id) ----
const giftInvite = (box, token) => (token ? col('giftInvites').find((x) => x.token === String(token).slice(0, 40) && x.boxId === box.id) : null);
const giftProduct = (id) => { const p = findById('products', id); return p && p.active !== false ? p : null; };
function giftBoxPublic(box) {
  return {
    id: box.id, name: box.name, tag: box.tag || '', description: box.description || '', minQty: Math.max(1, Number(box.minQty) || 1),
    basePackaging: Number(box.basePackaging) || 0, photos: clientPhotos(box.photos),
    budgetPerBox: Math.max(0, Number(box.budgetPerBox) || 0), maxItems: Math.max(0, Math.floor(Number(box.maxItems) || 0)),
    slots: (box.slots || []).map((s, i) => ({
      index: i, label: s.label || `Item ${i + 1}`, required: s.required !== false, maxPick: Math.max(1, Number(s.maxPick) || 1),
      products: (s.productIds || []).map(giftProduct).filter(Boolean).map((p) => ({ id: p.id, name: p.name, image: clientPhoto((p.images || [])[0] || ''), price: unitPrice(p, Math.max(1, Number(box.minQty) || 1)) })),
    })),
  };
}
r.get('/gift-box/:id', (req, res) => {
  const box = findById('giftBoxes', req.params.id);
  if (!box || box.active === false) return res.status(404).json({ error: 'This gift box is not available.' });
  const inv = giftInvite(box, req.query.i);
  if (inv) update('giftInvites', inv.id, { opened: (Number(inv.opened) || 0) + 1, lastOpenedAt: new Date().toISOString() });
  res.json({ ...giftBoxPublic(box), ...(inv ? { name: inv.title || box.name, invite: { clientName: inv.clientName, company: inv.company, qty: inv.qty || 0 } } : {}) });
});
r.post('/gift-box/:id/build', rateLimit({ tier: 'giftBuild', windowMs: 10 * 60e3, max: 20 }), (req, res) => {
  const box = findById('giftBoxes', req.params.id);
  if (!box || box.active === false) return res.status(404).json({ error: 'This gift box is not available.' });
  const b = req.body || {};
  // A personal link sent by the team already knows the client: no details needed from them.
  const inv = giftInvite(box, b.invite);
  const name = inv ? (inv.clientName || inv.company) : s(b.name, 120);
  const phone = inv ? inv.phone : s(b.phone, 20);
  const email = inv ? inv.email : s(b.email, 120);
  if (inv) b.company = inv.company;
  if (!name) return res.status(400).json({ error: 'Please add your name.' });
  if (!inv && last10(phone).length < 10 && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please add a mobile number or email.' });
  const calc = giftBuild(box, Array.isArray(b.picks) ? b.picks : [], b.qty, (id, q) => { const p = giftProduct(id); return p ? unitPrice(p, q) : null; });
  if (calc.problems.length) return res.status(400).json({ error: calc.problems[0], problems: calc.problems });
  const lines = calc.lines.map((l) => ({ ...l, name: giftProduct(l.productId)?.name || '' }));
  const summary = lines.map((l) => `${l.slotLabel}: ${l.name}`).join('; ');
  const build = insert('giftBuilds', {
    number: code('GB'), boxId: box.id, boxName: inv?.title || box.name, inviteId: inv?.id || '', customerId: inv?.customerId || '', name, phone, email, company: s(b.company, 120), note: s(b.note, 600),
    qty: calc.qty, perBox: calc.perBox, total: calc.total, packaging: calc.packaging, lines, status: 'new',
  });
  if (inv?.leadId && findById('leads', inv.leadId)) update('leads', inv.leadId, { stage: 'new', value: calc.total, requirement: `${calc.qty} × ${build.boxName} (${summary})`, giftBuildId: build.id });
  else insert('leads', {
    name, contactName: name, company: build.company, phone, email, source: 'Gift box builder', stage: 'new', temperature: 'hot', value: calc.total,
    requirement: `${calc.qty} × ${box.name} (${summary})`, tags: ['gift box'], giftBuildId: build.id,
    message: `Built ${box.name}: ${summary}. ${calc.qty} boxes at ${moneyText(calc.perBox)} each.${build.note ? ` Note: ${build.note}` : ''}`,
  });
  res.json({ ok: true, number: build.number, perBox: calc.perBox, total: calc.total });
});

export default r;

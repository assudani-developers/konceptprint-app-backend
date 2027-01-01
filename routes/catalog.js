import { Router } from 'express';
import { col, getSettings, insert, findById, update } from '../lib/db.js';
import { optionalUser } from '../lib/auth.js';
import { unitPrice, listUnit, priceView, round2, rateLabel, sizePriceOf } from '../lib/pricing.js';
import { categoryTree, underCategory, isUnlimited } from '../lib/productCats.js';
import { publicVariants } from '../lib/variants.js';
import { stockOn } from '../lib/stock.js';
import { findCoupon, checkCoupon, priceLines } from '../lib/commerce.js';
import { getOrLoadWithStampedeGuard } from '../lib/infra/redisClient.js';
import { fillSettingsPlaceholders, policyUrlsMap, resolvePolicySlug } from '../lib/policyPage.js';

const r = Router();
r.use(optionalUser);

export function ratingFor(productId) {
  const rs = col('reviews').filter((x) => x.productId === productId && x.status === 'approved');
  return { rating: rs.length ? Math.round((rs.reduce((a, x) => a + x.rating, 0) / rs.length) * 10) / 10 : 0, reviews: rs.length };
}

// Out of stock and set to "hide from clients" — or how many days until it's ready.
export const outOfStock = (p) => getSettings().trackStock !== false && p.unlimitedStock !== true && p.trackStock === true && Math.floor(Number(p.stock) || 0) <= 0;
export const isHiddenWhenOut = (p) => p.whenOut === 'hide' && outOfStock(p);
export const readyNote = (p) => (outOfStock(p) && p.whenOut === 'ready' && Number(p.readyInDays) > 0 ? `Ready in ${Math.floor(Number(p.readyInDays))} days` : '');
export const withMeta = (p, user) => {
  const settings = getSettings();
  const view = priceView(p, user, settings);
  const priced = { ...p, ...view };
  const sorted = [...view.tiers].sort((a, b) => a.min - b.min);
  // Team-only details never leave the workspace.
  const { resellerTiers, priceLists, recipe, clientRef, supplierId, supplierPrice, vendors, internalNotes, driveFolder, sourceFileId, rackShelf, sampleLocation, sampleCodes, costPrice, openingStock, ...pub } = priced;
  const blankSorted = [...(view.blankTiers || [])].sort((a, b) => a.min - b.min);
  const blank = blankSorted.length
    ? { blankMinQty: blankSorted[0].min, blankFrom: unitPrice(priced, blankSorted.at(-1).min, {}, 'blank'), blankStartingAt: unitPrice(priced, blankSorted[0].min, {}, 'blank') }
    : {};
  const cat = col('categories').find((c) => c.id === p.categoryId);
  return {
    ...pub,
    readyNote: readyNote(p),
    ...ratingFor(p.id),
    category: cat ? { id: cat.id, slug: cat.slug, name: cat.name } : null,
    // Sold by size (DTF): these are rates per inch, and rateLabel says so.
    ...(sizePriceOf(p) ? { sizePrice: sizePriceOf(p), rateLabel: rateLabel(p) } : {}),
    startingAt: listUnit(priced, sorted[0]?.min || 1),
    lowestUnit: listUnit(priced, sorted.at(-1)?.min || 1),
    retailLowestUnit: view.retailTiers ? listUnit(p, [...p.tiers].sort((a, b) => b.min - a.min)[0]?.min || 1) : undefined,
    minQty: sorted[0]?.min || 1,
    ...(pub.variants ? { variants: publicVariants(p, priced, stockOn(p)) } : {}),
    inStock: isUnlimited(p) || !stockOn(p) || p.stock >= (sorted[0]?.min || 1),
    stock: stockOn(p) ? p.stock : null,
    gstStock: p.trackStock ? (p.gstStock ?? p.stock ?? 0) : 0,
    nonGstStock: p.trackStock ? (p.nonGstStock ?? 0) : 0,
    blankEnabled: !!blankSorted.length,
    ...blank,
  };
};

r.get('/settings', async (_req, res) => {
  const out = await getOrLoadWithStampedeGuard('api:settings', 60, async () => {
    const s = getSettings();
    const keys = ['storeName', 'workspaceName', 'workspaceInitials', 'brandColor', 'logoUrl', 'tagline', 'phone', 'whatsapp', 'email', 'address', 'gstRate', 'currency', 'numberStyle', 'taxName', 'taxLabel', 'freeShippingAbove', 'shippingFee', 'businessDiscount', 'bulkQuoteMin', 'retailEnabled', 'publicWebUrl', 'announcement', 'announcementCode', 'instagram', 'facebook', 'linkedin', 'gstin', 'stats', 'testimonials', 'upiId', 'bankDetails', 'storeState', 'codEnabled', 'codFee', 'codMaxOrder', 'shippingZones', 'prepaidDiscountPct', 'home', 'legalName', 'grievanceName', 'grievanceEmail', 'grievancePhone', 'policyUpdated'];
    return Object.fromEntries(keys.map((k) => [k, s[k]]));
  });
  // Newest / oldest supported Play Store build. 0 means "do not ask anyone to update".
  res.json({ ...out, appUpdate: { latestBuild: Number(process.env.ANDROID_LATEST_BUILD) || 0, minBuild: Number(process.env.ANDROID_MIN_BUILD) || 0 } });
});

r.get('/categories', async (_req, res) => {
  const out = await getOrLoadWithStampedeGuard('api:categories', 60, async () => {
    const products = col('products').filter((p) => p.active);
    // Switching a main category off also hides what is under it.
    return categoryTree().filter((c) => c.shown).map(({ shown, ...c }) => ({ ...c, count: products.filter(underCategory(c.id)).length }));
  });
  res.json(out);
});

r.get('/products', async (req, res) => {
  const buildList = () => {
    const { category, q, featured, corporate, sort, ids } = req.query;
    let list = col('products').filter((p) => p.active && (req.user ? true : !isHiddenWhenOut(p)));
    if (category) {
      const cat = col('categories').find((c) => c.slug === category || c.id === category);
      list = list.filter(underCategory(cat?.id));
    }
    if (ids) {
      const set = new Set(String(ids).split(','));
      list = list.filter((p) => set.has(p.id));
    }
    if (req.query.blank === '1') list = list.filter((p) => p.blankEnabled && p.blankTiers?.length);
    if (featured === '1') list = list.filter((p) => p.featured);
    if (corporate === '1') list = list.filter((p) => p.corporate);
    if (q) {
      const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
      list = list.filter((p) => {
        const hay = [p.name, p.short, p.description, p.sku, col('categories').find((c) => c.id === p.categoryId)?.name].join(' ').toLowerCase();
        return terms.every((t) => hay.includes(t) || hay.includes(t.replace(/s$/, '')));
      });
    }
    const out = list.map((p) => withMeta(p, req.user));
    if (sort === 'price-asc') out.sort((a, b) => a.lowestUnit - b.lowestUnit);
    if (sort === 'price-desc') out.sort((a, b) => b.lowestUnit - a.lowestUnit);
    if (sort === 'popular') out.sort((a, b) => b.reviews - a.reviews || Number(b.featured) - Number(a.featured));
    if (sort === 'new') out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return out;
  };

  if (!req.user) {
    const cacheKey = `api:products:${JSON.stringify(req.query)}`;
    const cachedOut = await getOrLoadWithStampedeGuard(cacheKey, 60, async () => buildList());
    return res.json(cachedOut);
  }
  res.json(buildList());
});

r.get('/products/:slug', (req, res) => {
  const p = col('products').find((x) => (x.slug === req.params.slug || x.id === req.params.slug) && x.active);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  const related = col('products').filter((x) => x.active && x.categoryId === p.categoryId && x.id !== p.id).slice(0, 4);
  const reviews = col('reviews').filter((x) => x.productId === p.id && x.status === 'approved').slice(0, 30)
    .map(({ id, name, rating, title, text, verified, createdAt }) => ({ id, name, rating, title, text, verified, createdAt }));
  res.json({ product: withMeta(p, req.user), related: related.map((x) => withMeta(x, req.user)), reviews });
});

r.get('/reviews', (_req, res) => {
  const list = col('reviews').filter((x) => x.status === 'approved').slice(0, 40)
    .map(({ id, productId, productName, name, role, rating, title, text, verified, createdAt }) => ({
      id, productId, productName: productName || 'FlowKase Studio', name, role, rating, title, text, verified, createdAt,
    }));
  const count = list.length;
  const average = count ? Math.round((list.reduce((a, x) => a + x.rating, 0) / count) * 10) / 10 : 0;
  res.json({ reviews: list, count, average });
});

r.post('/reviews', (req, res) => {
  const rating = Math.round(Number(req.body.rating));
  const text = String(req.body.text || '').trim().slice(0, 1500);
  const name = req.user?.name || String(req.body.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Please add your name.' });
  if (!(rating >= 1 && rating <= 5) || text.length < 5) return res.status(400).json({ error: 'Please select a star rating and write a short review.' });
  const prod = req.body.productId ? findById('products', req.body.productId) : null;
  const status = getSettings().autoApproveReviews ? 'approved' : 'pending';
  const review = insert('reviews', {
    productId: prod?.id || null,
    productName: prod?.name || 'FlowKase Studio',
    userId: req.user?.id || null,
    name,
    role: String(req.body.role || req.user?.company || '').trim().slice(0, 80),
    rating,
    title: String(req.body.title || '').trim().slice(0, 120),
    text,
    verified: !!req.user,
    status,
  });
  res.json({ review, message: status === 'approved' ? 'Thanks! Your review is live.' : 'Thanks! Your review will appear after approval.' });
});

r.post('/coupons/validate', (req, res) => {
  const c = findCoupon(req.body.code);
  const priced = Array.isArray(req.body.items) && req.body.items.length ? priceLines(req.body.items, req.user) : { lines: [] };
  const lines = priced.lines || [];
  const subtotal = lines.length ? round2(lines.reduce((a, l) => a + l.total, 0)) : Number(req.body.subtotal) || 0;
  const chk = checkCoupon(c, { user: req.user, email: String(req.body.email || '').toLowerCase(), lines: lines.length ? lines : [{ total: subtotal }], subtotal });
  if (chk.error) return res.status(400).json({ error: chk.error });
  res.json({ code: c.code, type: c.type, value: c.value, minOrder: c.minOrder, maxDiscount: c.maxDiscount || null, description: c.description || '' });
});

r.get('/pages', (_req, res) => {
  res.json(col('pages').filter((p) => p.published).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map(({ slug, title, group, summary, showInFooter, updatedAt }) => ({ slug, title, group, summary, showInFooter, updatedAt })));
});

r.get('/pages/:slug', (req, res) => {
  const p = col('pages').find((x) => x.slug === req.params.slug && x.published);
  p ? res.json(p) : res.status(404).json({ error: 'Page not found' });
});

r.get('/policies', (req, res) => {
  const s = getSettings();
  const urls = policyUrlsMap(req);
  const policies = col('pages')
    .filter((p) => p.published && p.group === 'legal')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((p) => ({
      slug: p.slug,
      title: p.title,
      summary: p.summary || '',
      updatedAt: s.policyUpdated || (p.updatedAt ? String(p.updatedAt).slice(0, 10) : ''),
      url: `${urls.base}/policies/${p.slug}`,
    }));
  res.json({
    policyUpdated: s.policyUpdated || '2026-12-14',
    urls,
    seller: {
      legalName: s.legalName && !/koncept\s*print/i.test(s.legalName) ? s.legalName : 'FlowKase',
      storeName: (s.storeName || s.workspaceName) && !/koncept\s*print/i.test(s.storeName || s.workspaceName || '') ? (s.storeName || s.workspaceName) : 'FlowKase',
      email: s.email || '',
      phone: s.phone || '',
      address: s.address || '',
      gstin: s.gstin || '',
      grievanceName: s.grievanceName || '',
      grievanceEmail: s.grievanceEmail || s.email || '',
      grievancePhone: s.grievancePhone || s.phone || '',
    },
    policies,
  });
});

r.get('/policies/:slug', (req, res) => {
  const slug = resolvePolicySlug(req.params.slug);
  const s = getSettings();
  const p = col('pages').find((x) => x.slug === slug && x.published);
  if (!p) return res.status(404).json({ error: 'Policy not found' });
  const urls = policyUrlsMap(req);
  res.json({
    ...p,
    renderedBody: fillSettingsPlaceholders(p.body, s),
    updatedAt: s.policyUpdated || (p.updatedAt ? String(p.updatedAt).slice(0, 10) : ''),
    url: `${urls.base}/policies/${p.slug}`,
  });
});

r.post('/contact', (req, res) => {
  const s = (v, n = 300) => String(v || '').trim().slice(0, n);
  const b = req.body || {};
  const lead = { name: s(b.name), email: s(b.email).toLowerCase(), phone: s(b.phone), company: s(b.company), message: s(b.message, 3000) };
  if (!lead.name || (!lead.email && !lead.phone)) return res.status(400).json({ error: 'Please add your name and a phone number or email.' });
  insert('leads', { ...lead, city: s(b.city), source: 'App inquiry', stage: 'new', value: 0, tags: ['app'] });
  res.json({ ok: true });
});

export default r;

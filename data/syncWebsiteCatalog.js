/**
 * Category-wise sync of 100–150 photographed products from the live Koncept website
 * into app-backend's database, plus cleanup of zero-photo / HTML-entity-corrupted items.
 *
 * Usage:
 *   node --env-file-if-exists=.env data/syncWebsiteCatalog.js
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadDb, col, insert, update, remove, flush, close, slugify } from '../lib/db.js';

const WEBSITE_BASE = (process.env.WEBSITE_API_URL || 'https://konceptwebsite.piyushassudani.in').replace(/\/$/, '');
const TARGET_TOTAL = Math.max(100, Math.min(200, Number(process.env.SYNC_TARGET_COUNT) || 140));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');

const decodeEntities = (s = '') =>
  String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/\s+/g, ' ')
    .trim();

const absImg = (u) => {
  const s = String(u || '').trim();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  if (s.startsWith('/')) return `${WEBSITE_BASE}${s}`;
  return `${WEBSITE_BASE}/${s}`;
};

function hasUsableLocalOrRemotePhoto(p) {
  const imgs = Array.isArray(p.images) ? p.images.filter(Boolean) : [];
  if (!imgs.length) return false;
  return imgs.some((u) => {
    if (String(u).startsWith('http://') || String(u).startsWith('https://')) return true;
    if (String(u).startsWith('/uploads/')) {
      const rel = String(u).replace(/^\/uploads\//, '');
      return fs.existsSync(path.join(UPLOADS_DIR, rel));
    }
    return false;
  });
}

await loadDb();

// 1. Clean existing zero-photo products & decode HTML entities in existing names/SKUs
const referenced = new Set();
for (const sc of col('showcases')) {
  for (const id of sc.productIds || []) referenced.add(id);
  for (const l of sc.shortlist || []) referenced.add(l.productId);
}
for (const o of col('orders')) {
  for (const it of o.items || []) referenced.add(it.productId);
}

let removedNoPhoto = 0;
let fixedEntities = 0;
for (const p of [...col('products')]) {
  const cleanName = decodeEntities(p.name || '');
  const cleanSku = decodeEntities(p.sku || '');
  const cleanShort = decodeEntities(p.short || '');
  if (cleanName !== p.name || cleanSku !== p.sku || cleanShort !== p.short) {
    update('products', p.id, { name: cleanName, sku: cleanSku, short: cleanShort });
    fixedEntities += 1;
  }
  if (!hasUsableLocalOrRemotePhoto(p) && !referenced.has(p.id)) {
    remove('products', p.id);
    removedNoPhoto += 1;
  }
}

// 2. Fetch live categories and products from website-backend
const [catsRes, prodsRes] = await Promise.all([
  fetch(`${WEBSITE_BASE}/api/categories`),
  fetch(`${WEBSITE_BASE}/api/products?limit=1200`),
]);
if (!catsRes.ok || !prodsRes.ok) {
  throw new Error(`Website API failed: categories=${catsRes.status} products=${prodsRes.status}`);
}
const webCats = await catsRes.json();
const webProdRaw = await prodsRes.json();
const webProds = Array.isArray(webProdRaw) ? webProdRaw : (webProdRaw.products || webProdRaw.items || []);

// Keep photographed website products only
const validWebProds = webProds
  .map((p) => ({
    ...p,
    name: decodeEntities(p.name || ''),
    sku: decodeEntities(p.sku || p.model || ''),
    short: decodeEntities(p.short || p.shortDescription || ''),
    description: decodeEntities(p.description || ''),
    images: [...new Set([
      ...(Array.isArray(p.images) ? p.images : []),
      ...(p.image ? [p.image] : []),
    ].map(absImg).filter(Boolean))].slice(0, 8),
  }))
  .filter((p) => p.name && p.images.length > 0 && p.active !== false);

// Ensure key categories exist cleanly
const catByWebId = {};
const existingCats = col('categories');
const bySlug = new Map(existingCats.map((c) => [String(c.slug || '').toLowerCase(), c]));
const byName = new Map(existingCats.map((c) => [String(c.name || '').trim().toLowerCase(), c]));

for (const wc of Array.isArray(webCats) ? webCats : []) {
  const cleanCatName = decodeEntities(wc.name || '');
  const slug = slugify(wc.slug || cleanCatName);
  let match = existingCats.find((c) => c.websiteId === wc.id) || bySlug.get(slug) || byName.get(cleanCatName.toLowerCase());
  if (!match && validWebProds.some((p) => p.categoryId === wc.id || p.categorySlug === wc.slug)) {
    match = insert('categories', {
      slug: bySlug.has(slug) ? `${slug}-${Date.now().toString(36).slice(-3)}` : slug,
      name: cleanCatName,
      art: wc.art || 'kit',
      tint: wc.tint || '#EDE7DD',
      blurb: decodeEntities(wc.blurb || ''),
      image: absImg(wc.image || ''),
      order: col('categories').length,
      active: true,
      websiteId: wc.id,
      source: 'website',
    });
    bySlug.set(match.slug, match);
    byName.set(match.name.toLowerCase(), match);
  }
  if (match) catByWebId[wc.id] = match;
}

// Group website products by category so we pick evenly across every category
const grouped = new Map();
for (const wp of validWebProds) {
  const cid = wp.categoryId || wp.categorySlug || 'misc';
  if (!grouped.has(cid)) grouped.set(cid, []);
  grouped.get(cid).push(wp);
}

const existingByWebId = new Map(col('products').filter((p) => p.websiteId).map((p) => [p.websiteId, p]));
const existingByName = new Map(col('products').map((p) => [String(p.name || '').trim().toLowerCase(), p]));

// Round-robin pick across categories until TARGET_TOTAL photographed products are in catalog
const chosen = [];
const buckets = [...grouped.values()];
let idx = 0;
while (chosen.length < TARGET_TOTAL && buckets.some((b) => idx < b.length)) {
  for (const b of buckets) {
    if (chosen.length >= TARGET_TOTAL) break;
    if (idx < b.length) chosen.push(b[idx]);
  }
  idx += 1;
}

let added = 0;
let updated = 0;
const defaultCat = col('categories')[0];

for (const wp of chosen) {
  const cat = catByWebId[wp.categoryId] || (wp.categorySlug ? bySlug.get(wp.categorySlug) : null) || defaultCat;
  if (!cat) continue;

  const rawTiers = Array.isArray(wp.tiers) && wp.tiers.length
    ? wp.tiers
    : [{ min: Math.max(1, Number(wp.minQty || wp.moq || 1)), price: Math.max(10, Number(wp.price || wp.startingAt || 199)) }];
  const tiers = rawTiers
    .map((t) => ({ min: Math.max(1, Math.floor(Number(t.min) || 1)), price: Math.max(0, Number(t.price) || 0) }))
    .sort((a, b) => a.min - b.min)
    .filter((t, i, arr) => i === 0 || t.min !== arr[i - 1].min);

  const existing = existingByWebId.get(wp.id) || existingByName.get(wp.name.toLowerCase());
  if (existing) {
    update('products', existing.id, {
      name: wp.name,
      images: wp.images,
      websiteId: wp.id,
      ...(existing.categoryId ? {} : { categoryId: cat.id }),
      active: true,
    });
    updated += 1;
    continue;
  }

  let slug = slugify(wp.slug || wp.name) || `prod-${Date.now().toString(36)}`;
  if (col('products').some((x) => x.slug === slug)) slug = `${slug}-${String(wp.id || Math.random().toString(36).slice(2, 6)).slice(-5)}`;
  let sku = wp.sku || `KP-${Math.floor(100000 + Math.random() * 900000)}`;
  if (col('products').some((x) => String(x.sku || '').toLowerCase() === sku.toLowerCase())) {
    sku = `${sku}-${Math.floor(100 + Math.random() * 900)}`;
  }

  const gstStock = Math.max(0, Math.floor(Number(wp.gstStock ?? wp.stock ?? 50)));
  const nonGstStock = Math.max(0, Math.floor(Number(wp.nonGstStock ?? 0)));
  insert('products', {
    name: wp.name.slice(0, 160),
    slug,
    sku: sku.slice(0, 60),
    brand: decodeEntities(wp.brand || ''),
    categoryId: cat.id,
    short: (wp.short || `${wp.name} · Custom corporate & personalised gifting`).slice(0, 240),
    description: (wp.description || wp.short || `${wp.name} available with custom logo branding and bulk slabs.`).slice(0, 3000),
    unitLabel: wp.unitLabel || 'pcs',
    turnaround: wp.turnaround || '3–5 business days',
    images: wp.images,
    highlights: Array.isArray(wp.highlights) ? wp.highlights.map(decodeEntities).filter(Boolean).slice(0, 12) : [],
    options: Array.isArray(wp.options) ? wp.options.slice(0, 12) : [],
    sizes: Array.isArray(wp.sizes) ? wp.sizes : [],
    quantities: tiers.map((t) => t.min),
    tiers,
    mrp: wp.mrp ?? null,
    gstRate: wp.gstRate ?? 18,
    tags: Array.isArray(wp.tags) ? wp.tags : [],
    art: 'card',
    tint: cat.tint || '#EDE7DD',
    active: true,
    featured: Boolean(wp.featured),
    corporate: true,
    publicCatalogue: true,
    trackStock: gstStock + nonGstStock > 0,
    gstStock,
    nonGstStock,
    stock: gstStock + nonGstStock,
    lowStock: 10,
    websiteId: wp.id,
    source: 'website',
  });
  added += 1;
}

await flush();
console.log(JSON.stringify({
  removedNoPhoto,
  fixedEntities,
  added,
  updated,
  totalProductsNow: col('products').length,
  photographedNow: col('products').filter(hasUsableLocalOrRemotePhoto).length,
}));
await close();
process.exit(0);

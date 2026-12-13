// Adds a set of real products from the Koncept website (data/websiteProducts.json) to this
// backend's database, for testing showcases, quotes and gift boxes with real photos and prices.
//
//   node --env-file-if-exists=.env data/importWebsiteProducts.js          add them
//   node --env-file-if-exists=.env data/importWebsiteProducts.js --dry    only show what would be added
//
// Safe to run again: products already added (same website id, SKU or slug) are skipped, and a
// category with the same name is reused. Nothing else in the database is changed.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadDb, col, insert, flush, close, slugify } from '../lib/db.js';

// Same product shape the workspace "New product" form saves (kept here so the script also runs on an older backend).
function buildProduct(p, slug, sku, categoryId) {
  const cut = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const tiers = (p.tiers || []).map((t) => ({ min: Math.max(1, Math.floor(Number(t.min) || 1)), price: Math.max(0, Number(t.price) || 0) })).sort((a, b) => a.min - b.min);
  if (!tiers.length) return { error: 'no price' };
  return { product: {
    name: cut(p.name, 160), slug, sku: sku || `KP-${Math.floor(100000 + Math.random() * 900000)}`, categoryId,
    short: cut(p.short, 240), description: cut(p.description, 3000), unitLabel: cut(p.unitLabel, 20) || 'pcs',
    turnaround: cut(p.turnaround, 80) || '3–5 business days', images: (p.images || []).slice(0, 12),
    highlights: (p.highlights || []).filter((x) => typeof x === 'string').slice(0, 20), options: (p.options || []).slice(0, 20), sizes: [],
    quantities: tiers.map((t) => t.min), tiers, art: 'card', tint: '#EDE7DD', active: true, featured: false, corporate: true,
    trackStock: false, gstStock: 0, nonGstStock: 0, stock: 0, lowStock: 0, blankEnabled: false, blankTiers: [],
  } };
}

const dry = process.argv.includes('--dry');
const here = path.dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(fs.readFileSync(path.join(here, 'websiteProducts.json'), 'utf8'));

await loadDb();

const catBySlug = {};
let newCats = 0;
for (const c of data.categories) {
  const existing = col('categories').find((x) => x.websiteId === c.websiteId)
    || col('categories').find((x) => String(x.name).trim().toLowerCase() === c.name.trim().toLowerCase() && x.active !== false);
  if (existing) { catBySlug[c.slug] = existing; continue; }
  let slug = slugify(c.name);
  if (col('categories').some((x) => x.slug === slug)) slug = `${slug}-gifts`;
  const row = { slug, name: c.name, art: c.art, tint: c.tint, blurb: c.blurb, image: c.image, order: col('categories').length, active: true, websiteId: c.websiteId, source: 'website' };
  catBySlug[c.slug] = dry ? { ...row, id: `(new) ${slug}` } : insert('categories', row);
  if (dry) col('categories').push(catBySlug[c.slug]);
  newCats++;
}

let added = 0;
const skipped = [];
for (const p of data.products) {
  const cat = catBySlug[p.categorySlug];
  const products = col('products');
  if (products.some((x) => x.websiteId === p.websiteId)) { skipped.push(`${p.name} (already added)`); continue; }
  const sku = p.sku && !products.some((x) => String(x.sku || '').toLowerCase() === p.sku.toLowerCase()) ? p.sku : '';
  let slug = slugify(p.name);
  if (products.some((x) => x.slug === slug)) slug = `${slug}-${p.websiteId}`;
  const built = buildProduct(p, slug, sku, cat.id);
  if (built.error) { skipped.push(`${p.name}: ${built.error}`); continue; }
  const row = { ...built.product, mrp: p.mrp ?? undefined, tags: p.tags || [], taxInclusive: p.taxInclusive !== false, websiteId: p.websiteId, source: 'website' };
  if (dry) { console.log(`+ ${cat.name} · ${p.name} · ₹${p.tiers[0].price}`); col('products').push({ ...row }); } else insert('products', row);
  added++;
}

await flush();
console.log(`${dry ? '[dry run] would add' : 'Added'} ${newCats} categories and ${added} products.`);
if (skipped.length) console.log(`Skipped ${skipped.length}:\n  ${skipped.join('\n  ')}`);
await close();
process.exit(0);

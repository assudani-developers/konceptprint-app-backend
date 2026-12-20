// A product can sit in more than one category. `categoryIds` holds all of them; `categoryId`
// stays as the first (main) one so every older screen and report keeps working.
export function catIdsOf(p) {
  const ids = [];
  if (p?.categoryId) ids.push(String(p.categoryId));
  for (const id of Array.isArray(p?.categoryIds) ? p.categoryIds : []) {
    const s = String(id || '').trim();
    if (s && !ids.includes(s)) ids.push(s);
  }
  return ids;
}

export const inCategory = (p, catId) => !!catId && catIdsOf(p).includes(String(catId));

// Clean a list of category ids against the categories that exist. Main category first.
export function normCatIds(raw, main, categories) {
  const known = new Set((categories || []).map((c) => String(c.id)));
  const out = [];
  for (const id of [main, ...(Array.isArray(raw) ? raw : [])]) {
    const s = String(id || '').trim().slice(0, 80);
    if (s && known.has(s) && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 20);
}

// Price lists: the same product sold at different prices to different kinds of buyers.
export const PRICE_LISTS = [
  { id: 'wholesale', label: 'Wholesale' },
  { id: 'reseller', label: 'Reseller' },
  { id: 'corporate', label: 'Corporate' },
];
export const PRICE_LIST_IDS = PRICE_LISTS.map((x) => x.id);

export function cleanTiers(raw) {
  if (!Array.isArray(raw)) return [];
  const tiers = raw
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({ min: Math.floor(Number(t.min)), price: Math.round(Number(t.price) * 100) / 100 }))
    .filter((t) => Number.isInteger(t.min) && t.min >= 1 && Number.isFinite(t.price) && t.price >= 0)
    .sort((a, b) => a.min - b.min);
  return tiers.filter((t, i) => i === 0 || t.min !== tiers[i - 1].min).slice(0, 12);
}

// { wholesale: [tiers], reseller: [tiers], corporate: [tiers] } with empty lists dropped.
export function cleanPriceLists(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const id of PRICE_LIST_IDS) {
    const tiers = cleanTiers(raw[id]);
    if (tiers.length) out[id] = tiers;
  }
  return out;
}

// The product as a given price list sees it: that list's slabs replace the normal ones.
export function withPriceList(p, list) {
  const tiers = list && p?.priceLists?.[list];
  return Array.isArray(tiers) && tiers.length ? { ...p, tiers } : p;
}

// "Made by us": never runs out, so it never blocks an order and never shows as out of stock.
export const isUnlimited = (p) => p?.unlimitedStock === true;

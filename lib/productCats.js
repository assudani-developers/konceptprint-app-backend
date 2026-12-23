import { getSettings } from './db.js';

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

// Lists the owner makes in Settings: "Event +20%, prices end in 9", "Reseller −15%".
// One with the id of a built-in list gives that list a percentage for products without their own slabs.
export const ROUNDINGS = { none: 'As it is', 1: 'Whole number', 5: 'Nearest 5', 10: 'Nearest 10', 9: 'Ends in 9' };
export function cleanCustomLists(raw) {
  const out = [];
  for (const x of (Array.isArray(raw) ? raw : []).slice(0, 30)) {
    const label = String(x?.label || '').trim().slice(0, 40);
    if (!label) continue;
    let id = String(x.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || `pl-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${Math.random().toString(36).slice(2, 6)}`;
    while (out.some((o) => o.id === id)) id += '2';
    out.push({ id, label, pct: Math.max(-90, Math.min(500, Math.round((Number(x.pct) || 0) * 100) / 100)), rounding: ROUNDINGS[x.rounding] ? String(x.rounding) : 'none' });
  }
  return out;
}
const customLists = () => (Array.isArray(getSettings().customPriceLists) ? getSettings().customPriceLists : []);
/** Every price list in use: the three built-in ones, then the owner's own. */
export function allPriceLists() {
  const mine = customLists();
  return [...PRICE_LISTS.map((l) => ({ ...l, builtIn: true, ...(mine.find((m) => m.id === l.id) || {}) })), ...mine.filter((m) => !PRICE_LIST_IDS.includes(m.id))];
}
export const isPriceList = (id) => !!id && allPriceLists().some((l) => l.id === id);
export function roundTo(v, how) {
  const n = Math.max(0, Number(v) || 0);
  if (how === '1') return Math.round(n);
  if (how === '5' || how === '10') return Math.max(Number(how), Math.round(n / Number(how)) * Number(how));
  if (how === '9') return n < 5 ? Math.round(n * 100) / 100 : Math.max(9, Math.round((n + 1) / 10) * 10 - 1);
  return Math.round(n * 100) / 100;
}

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
  for (const { id } of allPriceLists()) {
    const tiers = cleanTiers(raw[id]);
    if (tiers.length) out[id] = tiers;
  }
  return out;
}

// The product as a given price list sees it: that list's slabs replace the normal ones.
export function withPriceList(p, list) {
  const tiers = list && p?.priceLists?.[list];
  if (Array.isArray(tiers) && tiers.length) return { ...p, tiers };
  const rule = list && p?.tiers?.length ? customLists().find((l) => l.id === list) : null;
  if (!rule || (!rule.pct && rule.rounding === 'none')) return p;
  return { ...p, tiers: p.tiers.map((t) => ({ ...t, price: Number(t.price) > 0 ? roundTo(t.price * (1 + rule.pct / 100), rule.rounding) : t.price })) };
}

// "Made by us": never runs out, so it never blocks an order and never shows as out of stock.
export const isUnlimited = (p) => p?.unlimitedStock === true;

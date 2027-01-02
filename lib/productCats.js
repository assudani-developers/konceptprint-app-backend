import { col, getSettings } from './db.js';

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

// ---- Sub-categories: a category may sit under another one (`parentId`) ----
/** Categories in reading order, each followed by its sub-categories, with `depth` and `path` ("Drinkware › Mugs"). */
export function categoryTree(cats = col('categories')) {
  const known = new Set(cats.map((c) => c.id));
  const kids = new Map();
  for (const c of cats) {
    const p = known.has(c.parentId) ? c.parentId : '';
    kids.set(p, [...(kids.get(p) || []), c]);
  }
  const out = [];
  const walk = (pid, depth, path, shown) => {
    for (const c of [...(kids.get(pid) || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
      const row = { ...c, parentId: pid, depth, path: path ? `${path} › ${c.name}` : c.name, shown: shown && c.active !== false };
      out.push(row);
      walk(c.id, depth + 1, row.path, row.shown);
    }
  };
  walk('', 0, '', true);
  return out;
}
/** These categories and everything under them. */
export function withSubs(ids, cats = col('categories')) {
  const set = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String));
  for (let grew = set.size > 0; grew;) {
    grew = false;
    for (const c of cats) if (c.parentId && set.has(c.parentId) && !set.has(c.id)) { set.add(c.id); grew = true; }
  }
  return set;
}
/** Test for "is this product in the category or one of its sub-categories". */
export function underCategory(ids) {
  const set = withSubs(ids);
  return (p) => catIdsOf(p).some((id) => set.has(id));
}
/** A category can't sit under itself or under one of its own sub-categories. */
export const cleanParent = (parentId, selfId = '') => {
  const pid = String(parentId || '');
  if (!pid) return { parentId: '' };
  if (!col('categories').some((c) => c.id === pid)) return { error: 'Pick a main category that exists.' };
  if (selfId && withSubs(selfId).has(pid)) return { error: "A category can't go under itself or its own sub-category." };
  return { parentId: pid };
};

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

// Price lists: normal/original price plus Customer price list.
export const PRICE_LISTS = [
  { id: 'wholesale', label: 'Customer' },
];
export const PRICE_LIST_IDS = PRICE_LISTS.map((x) => x.id);
// No longer offered. What was saved under them stays, and clients and orders already on them keep their price.
export const RETIRED_LIST = 'reseller';
export const RETIRED_LISTS = ['reseller', 'corporate'];
export const isRetiredList = (id) => RETIRED_LISTS.includes(id);

// Lists the owner makes in Settings: "Event +20%, prices end in 9".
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
/** Every price list in use: the built-in ones, then the owner's own. */
export function allPriceLists() {
  const mine = customLists().filter((m) => !isRetiredList(m.id));
  return [...PRICE_LISTS.map((l) => ({ ...l, builtIn: true, ...(mine.find((m) => m.id === l.id) || {}) })), ...mine.filter((m) => !PRICE_LIST_IDS.includes(m.id))];
}
export const isPriceList = (id) => !!id && allPriceLists().some((l) => l.id === id);
/** The list to save: a list in use, or the one already on the record (`current`) even if it is retired. */
export const priceListFor = (id, current = '') => (isPriceList(id) || (isRetiredList(id) && current === id) ? id : '');
/** Settings are saved without the retired lists; their percentages stay for clients still on them. */
export const keepRetiredList = (next) => [...next.filter((l) => !isRetiredList(l.id)), ...customLists().filter((l) => isRetiredList(l.id))];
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

// { wholesale: [tiers] } with empty lists dropped. `old`: what the product has now (keeps retired lists).
export function cleanPriceLists(raw, old = null) {
  const out = {};
  for (const r of RETIRED_LISTS) {
    if (old?.[r]?.length) out[r] = old[r];
  }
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

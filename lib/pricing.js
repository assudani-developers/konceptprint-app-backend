export const round2 = (n) => Math.round(n * 100) / 100;

// ---- Priced by size (DTF print): the product's price is a rate per inch, the client gives the size ----
// product.sizePrice = { basis: 'sqin' | 'inch', rollWidth }. 'sqin': width × height × rate.
// 'inch': running length off the roll × rate. The size travels as a normal selection, so the cart,
// the order, the quote and the bill all go through unitPrice() below and can't disagree.
export const SIZE_KEY = 'Print size';
export const DEFAULT_ROLL_WIDTH = 22;
const MAX_SIDE = 2000;
const short = (n) => String(round2(n));

export function sizePriceOf(p) {
  const sp = p?.sizePrice;
  if (!sp || !['sqin', 'inch'].includes(sp.basis)) return null;
  return { basis: sp.basis, rollWidth: Number(sp.rollWidth) > 0 ? Number(sp.rollWidth) : DEFAULT_ROLL_WIDTH };
}
export function cleanSizePrice(raw) {
  if (!raw || typeof raw !== 'object' || !['sqin', 'inch'].includes(raw.basis)) return null;
  const w = Number(raw.rollWidth);
  return { basis: raw.basis, rollWidth: w > 0 && w <= 200 ? round2(w) : DEFAULT_ROLL_WIDTH };
}
/** "10 x 12", "10×12 in", "10.5 * 12 inch" → { w, h } in inches, or null. */
export function parseSize(v) {
  const m = /^\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:in|inch|inches|")?\s*[x×*]\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:in|inch|inches|")?\s*$/i.exec(String(v ?? ''));
  const [w, h] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  return w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE ? { w, h } : null;
}
export const sizeText = (s) => (s ? `${short(s.w)} × ${short(s.h)} in` : '');
/** Why this size can't be priced, or '' when it can. */
export function sizeProblem(p, selections = {}) {
  const sp = sizePriceOf(p);
  if (!sp) return '';
  const s = parseSize(selections?.[SIZE_KEY]);
  if (!s) return 'Enter the print width and height in inches.';
  if (Math.min(s.w, s.h) > sp.rollWidth) return `One side must be ${short(sp.rollWidth)} inches or less (roll width).`;
  return '';
}
/** Inches that are charged for one piece of this size. */
export function chargedInches(p, selections = {}) {
  if (!sizePriceOf(p) || sizeProblem(p, selections)) return 0;
  const { basis, rollWidth } = sizePriceOf(p);
  const { w, h } = parseSize(selections[SIZE_KEY]);
  if (basis === 'sqin') return w * h;
  // Off the roll: the print is turned so that the least length is used.
  if (Math.max(w, h) <= rollWidth) return Math.min(w, h);
  return Math.max(w, h);
}
export const rateLabel = (p) => (sizePriceOf(p)?.basis === 'inch' ? 'inch' : sizePriceOf(p) ? 'sq inch' : '');
/** Price of one piece at a given rate per inch. */
export const sizedUnit = (p, rate, selections = {}) => round2((Number(rate) || 0) * chargedInches(p, selections));
/** The price to show in a list: the rate per inch for sized products, else the price of a piece. */
export const listUnit = (p, qty, mode = 'print') => (sizePriceOf(p) && mode !== 'blank' ? tierAt(p.tiers, qty) : unitPrice(p, qty, {}, mode));

const tierAt = (list, qty) => {
  const tiers = [...(list || [])].sort((a, b) => b.min - a.min);
  return Number((tiers.find((t) => qty >= t.min) || tiers[tiers.length - 1] || { price: 0 }).price) || 0;
};

export function unitPrice(product, qty, selections = {}, mode = 'print') {
  const blank = mode === 'blank' && product.blankTiers?.length;
  const list = blank ? product.blankTiers : product.tiers || [];
  let unit = tierAt(list, qty);
  if (!blank && sizePriceOf(product)) {
    // No usable size, no price: 0 is stopped before an order or an approval, never charged.
    if (sizeProblem(product, selections)) return 0;
    unit = sizedUnit(product, unit, selections);
  }
  for (const opt of product.options || []) {
    if (blank && opt.printOnly) continue;
    const v = opt.values.find((x) => x.label === selections[opt.name]) || opt.values[0];
    if (v) unit += Number(v.add) || 0;
  }
  return round2(Math.max(0, unit));
}

export const minQtyFor = (product, mode = 'print') => {
  const list = mode === 'blank' && product.blankTiers?.length ? product.blankTiers : product.tiers || [];
  return list.length ? Math.min(...list.map((t) => t.min)) : 1;
};

export function normaliseSelections(product, selections = {}, mode = 'print') {
  const out = {};
  for (const opt of product.options || []) {
    if (mode === 'blank' && opt.printOnly) continue;
    const v = opt.values.find((x) => x.label === selections[opt.name]) || opt.values[0];
    if (v) out[opt.name] = v.label;
  }
  if (mode !== 'blank' && sizePriceOf(product)) out[SIZE_KEY] = sizeText(parseSize(selections?.[SIZE_KEY]));
  return out;
}

// Trade accounts can't be made any more. Accounts and prices saved before keep working as they were.
export const OLD_TRADE = 'reseller';
export function priceView(product, user, settings) {
  const blank = product.blankEnabled && product.blankTiers?.length ? product.blankTiers : [];
  if (user?.accountType !== OLD_TRADE) return { tiers: product.tiers, blankTiers: blank, options: product.options, priceMode: 'retail' };
  const f = 1 - (Number(settings.resellerDiscount) || 0) / 100;
  const cut = (list) => list.map((t) => ({ min: t.min, price: round2(t.price * f) }));
  if (product.resellerTiers?.length) {
    return { tiers: product.resellerTiers, blankTiers: cut(blank), retailBlankTiers: blank, options: product.options, retailTiers: product.tiers, priceMode: 'trade' };
  }
  return {
    tiers: cut(product.tiers),
    blankTiers: cut(blank),
    retailBlankTiers: blank,
    options: (product.options || []).map((o) => ({ ...o, values: o.values.map((v) => ({ ...v, add: round2(v.add * f) })) })),
    retailTiers: product.tiers,
    priceMode: 'trade',
  };
}

export function accountDiscount(user, settings) {
  if (user?.accountType === 'business') return { pct: Number(settings.businessDiscount) || 0, label: 'Business discount' };
  if (user?.accountType === OLD_TRADE) return { pct: Number(user.resellerDiscount) || 0, label: 'Account discount' };
  return { pct: 0, label: '' };
}

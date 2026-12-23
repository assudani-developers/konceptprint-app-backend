// Who pays what: a client's own quantity prices, and discount rules by quantity, category, tag,
// product, price range and client. Rules never add up; the biggest one that fits is used.
import { findById, getSettings } from './db.js';
import { round2 } from './pricing.js';
import { underCategory, cleanTiers } from './productCats.js';

const str = (v, n) => String(v ?? '').trim().slice(0, n);
const int = (v) => Math.max(0, Math.floor(Number(v) || 0));
const list = (v, n, max) => [...new Set((Array.isArray(v) ? v : []).map((x) => str(x, n)).filter(Boolean))].slice(0, max);
const today = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10); // IST day

export function cleanRule(b = {}) {
  const r = {
    name: str(b.name, 80),
    pct: Math.round((Number(b.pct) || 0) * 100) / 100,
    minQty: int(b.minQty), maxQty: int(b.maxQty),
    minPrice: Math.max(0, Number(b.minPrice) || 0), maxPrice: Math.max(0, Number(b.maxPrice) || 0),
    categoryIds: list(b.categoryIds, 80, 200), tags: list(b.tags, 40, 50), productIds: list(b.productIds, 80, 500),
    customerIds: list(b.customerIds, 60, 500),
    until: /^\d{4}-\d{2}-\d{2}$/.test(b.until || '') ? b.until : '',
    active: b.active !== false,
  };
  if (!r.name) return { error: 'Give the discount a name, e.g. Diwali bulk.' };
  if (!(r.pct > 0 && r.pct <= 90)) return { error: 'The discount must be between 0 and 90%.' };
  if (r.maxQty && r.maxQty < Math.max(1, r.minQty)) return { error: 'The "to" quantity is below the "from" quantity.' };
  if (r.maxPrice && r.maxPrice < r.minPrice) return { error: 'The highest price is below the lowest price.' };
  return { rule: r };
}

export const discountRules = () => (Array.isArray(getSettings().discountRules) ? getSettings().discountRules : []);
export const ruleFitsClient = (rule, customerId) => !rule.customerIds?.length || (!!customerId && rule.customerIds.includes(customerId));

/** Prices that hold for this client right now: { rates: { productId: tiers }, rules }. */
export function dealsFor(customerId = '') {
  const c = customerId ? findById('customers', customerId) : null;
  return {
    rates: c?.rates || {},
    rules: discountRules().filter((r) => r.active !== false && (!r.until || r.until >= today()) && ruleFitsClient(r, c?.id)),
  };
}

function ruleFitsProduct(rule, p, listPrice) {
  if (rule.minPrice && listPrice < rule.minPrice) return false;
  if (rule.maxPrice && listPrice > rule.maxPrice) return false;
  const { categoryIds = [], tags = [], productIds = [] } = rule;
  if (!categoryIds.length && !tags.length && !productIds.length) return true;
  if (productIds.includes(p.id) || (categoryIds.length && underCategory(categoryIds)(p))) return true;
  const own = (p.tags || []).map((t) => String(t).toLowerCase());
  return tags.some((t) => own.includes(t.toLowerCase()));
}

/** The product with this client's quantity prices in place of the list ones. */
export function withDeals(p, deals, ownTiers) {
  const own = cleanTiers(ownTiers?.length ? ownTiers : deals?.rates?.[p.id]);
  if (own.length) return { ...p, tiers: own, priceSource: 'client' };
  const base = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
  if (!base.length || !deals?.rules?.length) return p;
  const rules = deals.rules.filter((r) => ruleFitsProduct(r, p, Number(base[0].price) || 0));
  if (!rules.length) return p;
  const first = base[0].min;
  // A new step starts wherever a list slab or a rule starts or stops.
  const steps = [...new Set([...base.map((t) => t.min), ...rules.flatMap((r) => [r.minQty, r.maxQty ? r.maxQty + 1 : 0])])]
    .filter((m) => m >= first).sort((a, b) => a - b);
  let top = 0;
  const tiers = [];
  for (const min of steps) {
    const at = base.filter((t) => t.min <= min).at(-1);
    const pct = Math.max(0, ...rules.filter((r) => min >= (r.minQty || 0) && (!r.maxQty || min <= r.maxQty)).map((r) => r.pct));
    top = Math.max(top, pct);
    const price = round2((Number(at.price) || 0) * (1 - pct / 100));
    if (tiers.at(-1)?.price !== price) tiers.push({ min, price });
  }
  return top ? { ...p, tiers, priceSource: 'discount', discountUpTo: top } : p;
}

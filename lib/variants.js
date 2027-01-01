// Sizes, colours or finishes of one product, each with its own SKU, price and stock.
import { getSettings } from './db.js';
import { unitPrice, round2, sizePriceOf } from './pricing.js';

export const variantsOf = (p) => (Array.isArray(p?.variants) ? p.variants : []).filter((v) => v?.id && v?.name);
export const variantById = (p, id) => (id ? variantsOf(p).find((v) => v.id === id) || null : null);
const listStart = (p) => Number([...(p?.tiers || [])].sort((a, b) => a.min - b.min)[0]?.price) || 0;

/**
 * Price per piece of a variant. Its own price stands against the product's first list price, so the
 * same slabs, price list and client discount that hold for the product hold for the variant too.
 * raw: the product as saved. view: the product at this buyer's prices.
 */
export function variantUnit(raw, view, v, qty, selections = {}) {
  const unit = unitPrice(view, qty, selections);
  const own = Number(v?.price) || 0;
  if (!(own > 0)) return unit;
  if (sizePriceOf(raw)) return round2(own); // a ready size (A4, A3) with its own price for the piece
  const start = listStart(raw);
  const extras = unit - unitPrice({ ...view, options: [] }, qty);
  return start > 0 ? round2((unit - extras) * (own / start) + extras) : round2(own + extras);
}

/** What a client may see of the variants: name, price at the smallest quantity, photo, in stock or not. */
export function publicVariants(raw, view, tracked) {
  const min = [...(view.tiers || [])].sort((a, b) => a.min - b.min)[0]?.min || 1;
  return variantsOf(raw).map((v) => ({ id: v.id, name: v.name, sku: v.sku || '', image: v.image || '', unit: variantUnit(raw, view, v, min), inStock: !tracked || Number(v.stock) > 0 }));
}

/** Pieces of the product that count for its price slab: all its variants together when Settings says so. */
export function slabQty(line, lines, s = getSettings()) {
  const own = Math.max(1, Math.floor(Number(line.qty) || 1));
  if (!line.variantId || s.combineVariantsForSlabs === false) return own;
  return lines.filter((l) => l.productId === line.productId && l.variantId).reduce((a, l) => a + Math.max(1, Math.floor(Number(l.qty) || 1)), 0);
}

// One product, many vendors. `product.vendors` holds every vendor with their own price and terms.
// `supplierId` / `supplierPrice` always mirror the main vendor, so orders, margins and older
// app versions that only know one supplier keep working.
import { col, findById } from './db.js';

const MAX_VENDORS = 15;
const AVAIL = ['yes', 'limited', 'no'];
const text = (v, n) => String(v ?? '').trim().slice(0, n);
const empty = (v) => v == null || v === '';
const money = (v) => { const n = Number(v); return empty(v) || !Number.isFinite(n) ? null : Math.round(Math.max(0, n) * 100) / 100; };
const whole = (v) => Math.floor(money(v) ?? 0);

/** Saved rows of a product, main vendor first. Products saved before this feature get one row. */
export function vendorsOf(p) {
  const rows = Array.isArray(p?.vendors) ? p.vendors.filter((v) => v?.supplierId) : [];
  if (!p?.supplierId) return rows;
  const main = rows.find((v) => v.supplierId === p.supplierId) || { supplierId: p.supplierId };
  return [{ ...main, price: money(p.supplierPrice) }, ...rows.filter((v) => v !== main)];
}

function clean(v, old) {
  const price = money(v.price);
  const priceAt = !old || money(old.price) !== price ? new Date().toISOString() : old.priceAt || '';
  return {
    supplierId: text(v.supplierId, 60),
    price,
    priceAt: price == null ? '' : priceAt,
    moq: whole(v.moq),
    leadDays: empty(v.leadDays) ? null : Math.min(365, whole(v.leadDays)),
    code: text(v.code, 60),
    available: AVAIL.includes(v.available) ? v.available : 'yes',
    notes: text(v.notes, 300),
  };
}

/** Rows (main first) -> the fields to save on the product. */
const toPatch = (rows) => ({ vendors: rows, supplierId: rows[0]?.supplierId || '', supplierPrice: rows[0]?.price ?? null });

/** Turns a request body into product fields. Returns {} when it says nothing about vendors. */
export function vendorPatch(b, cur = {}) {
  const now = vendorsOf(cur);
  if (Array.isArray(b.vendors)) {
    const seen = new Set();
    const rows = [];
    let main = '';
    for (const v of b.vendors) {
      const id = text(v?.supplierId, 60);
      if (!id || seen.has(id) || !findById('suppliers', id) || rows.length >= MAX_VENDORS) continue;
      seen.add(id);
      rows.push(clean(v, now.find((x) => x.supplierId === id)));
      if (v.main === true && !main) main = id;
    }
    if (main) rows.sort((x, y) => (y.supplierId === main) - (x.supplierId === main));
    const out = toPatch(rows);
    // A buying price can still be kept without naming a vendor.
    if (!rows.length) out.supplierPrice = b.supplierPrice != null ? money(b.supplierPrice) : now.length ? null : money(cur.supplierPrice);
    return out;
  }
  if (b.supplierId == null && b.supplierPrice == null) return {};
  // Older app versions and the quick "supplier & cost" box: they only touch the main vendor.
  let rows = now;
  if (b.supplierId != null) {
    const id = text(b.supplierId, 60);
    if (!id) rows = now.slice(cur.supplierId ? 1 : 0);
    else if (id !== rows[0]?.supplierId) {
      const mine = now.find((v) => v.supplierId === id) || clean({ supplierId: id, price: now.length ? null : cur.supplierPrice });
      rows = [mine, ...now.filter((v) => v.supplierId !== id)];
    }
    if (!id) {
      if (rows.length) return toPatch(rows);
      return { vendors: [], supplierId: '', supplierPrice: b.supplierPrice != null ? money(b.supplierPrice) : money(cur.supplierPrice) };
    }
  }
  if (!rows.length || !(b.supplierId || cur.supplierId)) return { supplierPrice: money(b.supplierPrice) };
  if (b.supplierPrice != null) rows = [clean({ ...rows[0], price: b.supplierPrice }, rows[0]), ...rows.slice(1)];
  return toPatch(rows);
}

export const linkVendor = (p, id) => (vendorsOf(p).some((v) => v.supplierId === id) ? null
  : p.supplierId || vendorsOf(p).length ? toPatch([...vendorsOf(p), clean({ supplierId: id })]) : vendorPatch({ supplierId: id }, p));
export const unlinkVendor = (p, id) => {
  const rows = vendorsOf(p);
  return rows.some((v) => v.supplierId === id) ? toPatch(rows.filter((v) => v.supplierId !== id)) : null;
};

/** The lowest price among vendors who can supply it now. */
const bestPrice = (rows) => {
  const prices = rows.filter((v) => v.available !== 'no' && v.price > 0).map((v) => v.price);
  return prices.length ? Math.min(...prices) : null;
};

/** Rows for managers, with the vendor's name and contact. */
export function vendorsOut(p, { full = false } = {}) {
  const rows = vendorsOf(p);
  const best = rows.length > 1 ? bestPrice(rows) : null;
  return rows.map((v) => {
    const s = findById('suppliers', v.supplierId);
    if (!s) return null;
    const keys = full ? ['contactPerson', 'phone', 'altPhone', 'email', 'city', 'address', 'mapLink', 'gstin', 'supplies', 'paymentTerms'] : ['phone', 'city'];
    return {
      ...clean(v, v),
      ...Object.fromEntries(keys.map((k) => [k, s[k] ?? ''])),
      name: s.name,
      main: v.supplierId === p.supplierId,
      cheapest: best != null && v.available !== 'no' && v.price === best,
      ...(full ? { vendorNotes: s.notes ?? '', usualDays: s.leadDays ?? 0 } : {}),
    };
  }).filter(Boolean);
}

/** Price and terms one vendor has for a product, with how it compares to the others. */
export function vendorLine(p, supplierId) {
  const rows = vendorsOf(p);
  const v = rows.find((x) => x.supplierId === supplierId);
  if (!v) return null;
  const others = bestPrice(rows.filter((x) => x !== v && findById('suppliers', x.supplierId)));
  return { price: v.price ?? null, moq: v.moq || 0, leadDays: v.leadDays ?? null, code: v.code || '', available: v.available || 'yes', notes: v.notes || '', vendorCount: rows.length, otherBest: others };
}

/** Purchase orders name the supplier; link the record too so a later rename does not lose the history. */
export const supplierByName = (name) => {
  const n = text(name, 140).toLowerCase();
  const hits = n ? col('suppliers').filter((s) => String(s.name || '').trim().toLowerCase() === n) : [];
  return hits.length === 1 ? hits[0] : null;
};

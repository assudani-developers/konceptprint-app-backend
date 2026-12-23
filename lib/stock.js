// Stock rules in one place. The "Track stock" switch in Settings turns counting off for the whole workspace.
import { col, findById, getSettings, insert, update } from './db.js';
import { variantsOf } from './variants.js';

const int = (v) => Math.max(0, Math.floor(Number(v) || 0));
export const stockOn = (p) => !!p && getSettings().trackStock !== false && p.trackStock === true && p.unlimitedStock !== true;
export const stockSplit = (p) => ({ gst: p.gstStock != null ? int(p.gstStock) : int(p.stock), nonGst: int(p.nonGstStock) });

/** Take (or give back, dir = 1) pieces of the chosen variants. */
export function moveVariants(lines, dir = -1) {
  for (const l of lines || []) {
    const p = l.variantId && findById('products', l.productId);
    if (!p || !variantsOf(p).some((v) => v.id === l.variantId)) continue;
    update('products', p.id, { variants: p.variants.map((v) => (v.id === l.variantId ? { ...v, stock: int(int(v.stock) + dir * int(l.qty)) } : v)) });
  }
}

/** Pieces already sent for each line of an order, in the order of the lines. */
export function sentPerLine(orderId, lines, dispatches = col('dispatches')) {
  const pool = {};
  for (const d of dispatches) {
    if (d.orderRef !== `sc-${orderId}` || d.status === 'cancelled') continue;
    for (const it of d.items || []) { const k = `${it.productId}|${it.variantId || ''}`; pool[k] = (pool[k] || 0) + int(it.qty); }
  }
  const take = (k, want) => { const n = Math.min(pool[k] || 0, want); if (n) pool[k] -= n; return n; };
  const sent = lines.map((l) => take(`${l.productId}|${l.variantId || ''}`, int(l.qty)));
  // Sent by an older app that didn't say which size: fill the lines of that product in order.
  lines.forEach((l, i) => { if (l.variantId) sent[i] += take(`${l.productId}|`, int(l.qty) - sent[i]); });
  return sent;
}

/** Goods leaving with a dispatch. Returns what really came off the shelf, so a cancelled dispatch can put it back. */
export function takeForDispatch(lines, { ref = '', customer = '', by = '' } = {}) {
  const taken = [];
  for (const l of lines || []) {
    const p = l.productId && findById('products', l.productId);
    if (!stockOn(p)) continue;
    const { gst, nonGst } = stockSplit(p);
    const fromGst = Math.min(gst, int(l.qty));
    const fromNon = Math.min(nonGst, int(l.qty) - fromGst);
    if (!(fromGst + fromNon)) continue;
    move(p, -fromGst, -fromNon, { ref, customer, by, reason: 'Dispatched to client' });
    taken.push({ productId: p.id, variantId: l.variantId || '', qty: int(l.qty), gst: fromGst, nonGst: fromNon });
  }
  moveVariants(taken, -1);
  return taken;
}
export function putBack(taken, meta = {}) {
  for (const t of taken || []) {
    const p = findById('products', t.productId);
    if (p) move(p, int(t.gst), int(t.nonGst), { ...meta, reason: 'Dispatch cancelled — stock restored' });
  }
  moveVariants(taken, 1);
}
function move(p, dg, dn, { ref, customer, by, reason }) {
  const cur = stockSplit(p);
  const g = int(cur.gst + dg);
  const n = int(cur.nonGst + dn);
  update('products', p.id, { gstStock: g, nonGstStock: n, stock: g + n });
  for (const [d, taxType] of [[dg, 'gst'], [dn, 'non_gst']]) {
    if (d) insert('stockMoves', { item: p.name, productId: p.id, type: d > 0 ? 'in' : 'out', taxType, delta: d, qty: Math.abs(d), gstBalance: g, nonGstBalance: n, balance: g + n, ref, customer, by, reason, at: new Date().toISOString() });
  }
}

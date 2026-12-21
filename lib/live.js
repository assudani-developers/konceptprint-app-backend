// Turns database writes into live updates. Writes are gathered for a moment, so one action
// (or a 500-row import) becomes one message per room. Messages carry ids, not private data.
import { findById, listenToWrites } from './db.js';
import { emitRealtime } from './infra/realtime.js';

const QUIET = new Set(['audit', 'errorLogs', 'resets', 'idempotencyKeys', 'outbox']);
const GATHER_MS = 80;
const MAX_IDS = 100;
let pending = new Map();
let timer = null;

function flush() {
  timer = null;
  const batch = pending;
  pending = new Map();
  const cols = {};
  for (const [name, rows] of batch) cols[name] = rows.size > MAX_IDS ? [] : [...rows.keys()];
  emitRealtime('workspace', 'data:changed', { cols });

  for (const [id, op] of batch.get('orders') || []) {
    const o = op !== 'remove' && findById('orders', id);
    if (!o) continue;
    const msg = { id, number: o.number, status: o.status, paymentStatus: o.paymentStatus, timeline: o.timeline };
    emitRealtime(`order:${id}`, 'order:updated', msg);
    if (o.userId) emitRealtime(`user:${o.userId}`, 'order:updated', msg);
  }
  for (const id of (batch.get('users') || new Map()).keys()) emitRealtime(`user:${id}`, 'account:updated', { id });
  const products = batch.get('products');
  if (products || batch.has('categories') || batch.has('settings')) {
    emitRealtime('store', 'store:changed', { products: products && products.size <= MAX_IDS ? [...products.keys()] : [], many: (products?.size || 0) > MAX_IDS, categories: batch.has('categories'), settings: batch.has('settings') });
  }
}

export function startLiveUpdates() {
  listenToWrites((name, row, op) => {
    if (QUIET.has(name)) return;
    // Taking the next bill number is stored in settings on every invoice; that is not a settings change.
    if (name === 'settings' && row.keys.every((k) => /Seq$|NextNumber$|^migrations$/.test(k))) return;
    if (!pending.has(name)) pending.set(name, new Map());
    pending.get(name).set(row.id, op);
    if (!timer) { timer = setTimeout(flush, GATHER_MS); timer.unref?.(); }
  });
}

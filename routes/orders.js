import { Router } from 'express';
import { orderInvoicePath } from '../lib/invoicePage.js';
import {
  col, insert, findById, getSettings, setSettings, code, update,
  withTransaction, atomicStockDelta, runIdempotent, upsertRowDirect,
} from '../lib/db.js';
import { optionalUser, requireUser } from '../lib/auth.js';
import { buildQuote, financialYear } from '../lib/commerce.js';
import { OLD_TRADE } from '../lib/pricing.js';
import { rateLimit } from '../lib/rateLimit.js';
import { emitRealtime } from '../lib/infra/realtime.js';
import { runWithSerializedLock } from '../lib/infra/redisClient.js';

const r = Router();
const s = (v) => (typeof v === 'string' ? v.trim() : '');
const PAY_METHODS = ['phonepe', 'upi', 'cod', 'credit'];

function checkRetailAccess(user) {
  const settings = getSettings();
  if (settings.retailEnabled === false && !['business', OLD_TRADE].includes(user?.accountType)) {
    return 'Direct retail orders are currently paused. Please use a Business account, or create a FlowKase / Bulk Quote.';
  }
  return null;
}

function nextInvoiceNo() {
  const st = getSettings();
  const fy = financialYear();
  const seq = { ...(st.invoiceSeq || {}) };
  seq[fy] = (seq[fy] || 0) + 1;
  setSettings({ invoiceSeq: seq });
  return `${st.invoicePrefix || 'KP'}/${fy}/${String(seq[fy]).padStart(4, '0')}`;
}

r.post('/quote', optionalUser, rateLimit({ tier: 'quote', windowMs: 60e3, max: 120 }), (req, res) => {
  const blocked = checkRetailAccess(req.user);
  if (blocked) return res.status(403).json({ error: blocked });
  const q = buildQuote({
    items: req.body.items, user: req.user, email: s(req.body.email).toLowerCase(), couponCode: req.body.couponCode,
    paymentMethod: req.body.paymentMethod, state: req.body.state,
  });
  if (q.error) return res.status(400).json({ error: q.error });
  res.json({ ...q, lines: q.lines.map(({ productId, mode, qty, unit, total, gstRate }) => ({ productId, mode, qty, unit, total, gstRate })) });
});

r.post('/', optionalUser, rateLimit({ tier: 'order', windowMs: 10 * 60e3, max: 40 }), async (req, res, next) => {
  try {
    const blocked = checkRetailAccess(req.user);
    if (blocked) return res.status(403).json({ error: blocked });

    const addr = {
      name: s(req.body.address?.name), phone: s(req.body.address?.phone), email: s(req.body.address?.email).toLowerCase(),
      line1: s(req.body.address?.line1), line2: s(req.body.address?.line2), city: s(req.body.address?.city), state: s(req.body.address?.state), pincode: s(req.body.address?.pincode),
    };
    for (const k of ['name', 'phone', 'email', 'line1', 'city', 'state', 'pincode']) {
      if (!addr[k]) return res.status(400).json({ error: `Please fill in ${k === 'line1' ? 'address' : k}.` });
    }
    if (!/^\d{6}$/.test(addr.pincode)) return res.status(400).json({ error: 'Please enter a valid 6-digit pincode.' });
    if (!Array.isArray(req.body.items) || !req.body.items.length || req.body.items.length > 50) {
      return res.status(400).json({ error: 'Order must contain 1 to 50 line items.' });
    }
    for (const it of req.body.items) {
      const qty = Number(it.qty);
      if (!Number.isFinite(qty) || qty < 1 || qty > 1000000) return res.status(400).json({ error: 'Invalid item quantity.' });
    }

    const key = s(req.headers['idempotency-key'] || req.body.idempotencyKey).slice(0, 128);
    const method = PAY_METHODS.includes(req.body.paymentMethod) ? req.body.paymentMethod : 'cod';
    const q = buildQuote({ items: req.body.items, user: req.user, email: addr.email, couponCode: req.body.couponCode, paymentMethod: method, state: addr.state });
    if (q.error) return res.status(400).json({ error: q.error });

    const execCreate = async () => {
      try {
        await withTransaction(async (client) => {
          await atomicStockDelta(client, q.lines);
        });
      } catch (err) {
        return { statusCode: err.status || 409, body: { error: err.message } };
      }

      const isOrg = ['business', OLD_TRADE].includes(req.user?.accountType);
      const now = new Date().toISOString();
      const order = await runWithSerializedLock('app-order-invoice-seq', async () => insert('orders', {
        number: code('KP'),
        invoiceNo: nextInvoiceNo(),
        idempotencyKey: key || undefined,
        userId: req.user?.id || null,
        customerType: req.user?.accountType || 'guest',
        company: isOrg ? req.user.company || s(req.body.company) : s(req.body.company),
        gstin: (isOrg && req.user.gstin ? req.user.gstin : s(req.body.gstin)).toUpperCase(),
        items: q.lines,
        address: addr,
        notes: s(req.body.notes).slice(0, 1000),
        couponCode: q.coupon?.code || null,
        ...q.totals,
        shippingZone: q.shippingZone.name,
        paymentMethod: method,
        paymentStatus: 'pending',
        amountPaid: 0,
        amountDue: q.totals.total,
        status: 'placed',
        source: 'app',
        timeline: [{ status: 'placed', at: now, note: 'Order placed via FlowKase App' }],
      }));
      await upsertRowDirect('orders', order).catch(() => {});
      emitRealtime('workspace', 'order:created', { id: order.id, number: order.number, total: order.total });
      return { statusCode: 200, body: { order } };
    };

    if (key) {
      const out = await runIdempotent({
        key,
        scope: 'app-orders:create',
        payload: { items: req.body.items, address: addr, couponCode: req.body.couponCode || '', paymentMethod: method },
        fn: execCreate,
      });
      return res.status(out.statusCode || 200).json(out.body);
    }

    const out = await execCreate();
    return res.status(out.statusCode || 200).json(out.body);
  } catch (err) {
    next(err);
  }
});

r.get('/mine', requireUser, (req, res) => {
  res.json(col('orders').filter((o) => o.userId === req.user.id || (req.user.emailVerified !== false && o.address?.email === req.user.email)));
});

r.get('/:id', (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  const { internalNote, idempotencyKey, ...pub } = o;
  res.json({ order: { ...pub, invoiceUrl: orderInvoicePath(o.id) } });
});

r.post('/:id/cancel', requireUser, (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o || o.userId !== req.user.id) return res.status(404).json({ error: 'Order not found' });
  if (!['placed', 'confirmed'].includes(o.status)) return res.status(400).json({ error: 'This order is already in production and cannot be cancelled online.' });
  const out = update('orders', o.id, { status: 'cancelled', timeline: [...o.timeline, { status: 'cancelled', at: new Date().toISOString(), note: 'Cancelled in app' }] });
  emitRealtime('workspace', 'order:updated', { id: o.id, status: 'cancelled' });
  res.json({ order: out });
});

export default r;

// "Order approved → pay by QR". Works out what is still to pay on an order and the UPI QR for exactly
// that amount. Orders with GST and orders without GST are paid to different UPI IDs (Settings).
import QRCode from 'qrcode';
import { col, getSettings } from './db.js';
import { currencyCode } from './money.js';
import { invoiceOut } from '../routes/workspace.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const text = (v) => String(v || '').trim();
export const isUpiId = (v) => /^[a-z0-9][a-z0-9._-]{1,255}@[a-z][a-z0-9.]{1,63}$/i.test(text(v));

/** The UPI ID money goes to. A missing one is never replaced by the other: that would mix the two accounts. */
export function upiFor(nonGst, s = getSettings()) {
  const id = text(nonGst ? s.upiIdNonGst : s.upiId);
  const name = text(nonGst ? s.upiNameNonGst : s.upiName) || text(s.workspaceName) || text(s.storeName) || 'FlowKase';
  return isUpiId(id) && currencyCode(s) === 'INR' ? { id, name } : null;
}

/** What a UPI app reads from the QR: who to pay, how much, and the order or bill number. */
export function upiLink({ id, name }, amount, note = '') {
  const plain = (v) => encodeURIComponent(text(v).replace(/[^\p{L}\p{N} .-]/gu, ' ').replace(/\s+/g, ' ').trim());
  return `upi://pay?pa=${id}&pn=${plain(name)}&am=${r2(amount).toFixed(2)}&cu=INR${note ? `&tn=${plain(note)}` : ''}`;
}

export const qrPng = (link) => QRCode.toBuffer(link, { type: 'png', width: 640, margin: 2, errorCorrectionLevel: 'M' });
/** The same QR as an inline picture, for pages built in one go (invoices). */
export function qrSvg(link, size = 150) {
  const { modules } = QRCode.create(link, { errorCorrectionLevel: 'M' });
  const n = modules.size;
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (modules.get(y, x)) d += `M${x + 2} ${y + 2}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${n + 4} ${n + 4}" shape-rendering="crispEdges" role="img" aria-label="UPI QR"><path fill="#fff" d="M0 0h${n + 4}v${n + 4}H0z"/><path d="${d}"/></svg>`;
}

/** Money on an order: the quote or its tax invoices (whichever is more), less everything received. */
export function orderMoney(sc, quoteTotal) {
  const refs = new Set([sc.number, sc.poNumber, sc.id].filter(Boolean));
  const tax = col('payments').filter((p) => p.showcaseId === sc.id || refs.has(p.orderNumber)).map(invoiceOut)
    .filter((i) => i.kind === 'tax' && i.payStatus !== 'cancelled');
  const invoiced = r2(tax.reduce((a, i) => a + i.amount, 0));
  const direct = tax.reduce((a, i) => a + i.receipts.filter((x) => !x.fromOrder).reduce((t, x) => t + r2(x.amount), 0), 0);
  const received = r2((sc.payments || []).reduce((a, x) => a + r2(x.amount), 0) + direct);
  return { invoiced, received, balance: r2(Math.max(0, Math.max(r2(quoteTotal), invoiced) - received)) };
}

export const pendingClaim = (sc) => (sc.paymentClaims || []).find((c) => c.status === 'pending') || null;

/** The payment box of a confirmed order, or null while there is nothing to pay for. */
export function orderPay(sc, quoteTotal) {
  if (sc.quoteStatus !== 'approved' || sc.cancelled) return null;
  const nonGst = sc.billType === 'non_gst';
  const { received, balance } = orderMoney(sc, quoteTotal);
  const to = upiFor(nonGst);
  const claim = pendingClaim(sc);
  const out = { nonGst, received, balance, ready: !!to, claim: claim && { id: claim.id, amount: claim.amount, ref: claim.ref, at: claim.at } };
  if (!to || !(balance > 0)) return out;
  const link = upiLink(to, balance, `Order ${sc.number || ''}`);
  return { ...out, upiId: to.id, payee: to.name, link, qr: `/api/showcases/${encodeURIComponent(sc.slug)}/pay-qr.png?a=${balance}&t=${nonGst ? 'n' : 'g'}` };
}

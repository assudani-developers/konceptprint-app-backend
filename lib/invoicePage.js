// A printable invoice page (browser "Save as PDF" makes the PDF). Opened with a
// signed link so it can be sent to the client without a login.
import { findById, getSettings } from './db.js';
import { signToken, verifyJwt } from './auth.js';
import { GST_STATES, amountInWords } from './showkaseLogic.js';
import { moneyText, currencyCode } from './money.js';
import { invoiceOut } from '../routes/workspace.js';
import { upiFor, upiLink, qrSvg } from './orderPay.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => moneyText(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');

export const invoiceLinkToken = (id) => signToken({ k: 'invoice', inv: id }, '60d');

export function invoiceHtml(raw, s = getSettings()) {
  const inv = invoiceOut(raw);
  const items = inv.items.length ? inv.items : [{ name: inv.description || inv.type || 'Amount', qty: 1, unitPrice: inv.amount - (inv.taxAmount || 0), total: inv.amount - (inv.taxAmount || 0) }];
  const taxes = Array.isArray(inv.taxes) && inv.taxes.length ? inv.taxes : (inv.taxAmount ? [{ label: `${s.taxName || 'GST'} @ ${inv.gstPct ?? 18}%`, amount: inv.taxAmount }] : []);
  const subtotal = inv.subtotal ?? items.reduce((a, x) => a + (Number(x.total) || 0), 0);
  const title = inv.kind === 'proforma' ? 'Proforma invoice' : inv.billingMode === 'non_gst' ? 'Bill of supply' : 'Tax invoice';
  const pos = inv.placeOfSupply ? `${GST_STATES[inv.placeOfSupply] || ''} (${inv.placeOfSupply})` : '';
  const words = inv.inWords || (currencyCode(s) === 'INR' ? amountInWords(inv.amount) : '');
  const taxed = inv.billingMode !== 'non_gst' && taxes.length > 0;
  const rateOf = (x) => x.gstRate ?? inv.gstPct ?? s.gstRate ?? 18;
  const taxId = s.taxLabel || 'GSTIN';
  // Bills with GST and without GST are paid to their own UPI ID; the QR carries the balance.
  const upiId = inv.billingMode === 'non_gst' ? s.upiIdNonGst : s.upiId;
  const payTo = upiFor(inv.billingMode === 'non_gst', s);
  const payQr = payTo && inv.balance > 0 && inv.payStatus !== 'cancelled' ? qrSvg(upiLink(payTo, inv.balance, inv.invoiceNumber || inv.orderNumber)) : '';
  const contact = [...new Set([s.phone, s.whatsapp].filter(Boolean))];
  const brand = /^#[0-9a-f]{6}$/i.test(s.brandColor || '') ? s.brandColor : '#6B1D2F';
  const row = (l, v, strong = false) => `<tr${strong ? ' class="total"' : ''}><td>${esc(l)}</td><td class="num">${v}</td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="/favicon.png" />
<title>${esc(title)} ${esc(inv.invoiceNumber)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#efeee9;font:14px/1.45 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18171a}
.page{max-width:820px;margin:24px auto;background:#fff;padding:40px 44px;border-radius:14px}
.top{display:flex;justify-content:space-between;gap:24px;align-items:flex-start;border-bottom:2px solid ${brand};padding-bottom:18px}
h1{margin:0;font-size:22px;letter-spacing:-.4px}.muted{color:#6b6870}.small{font-size:12.5px}
.doc{text-align:right}.doc .kind{font-size:12px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;color:${brand}}
.doc .no{font-size:20px;font-weight:700;margin-top:2px}
.parties{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin:22px 0}
.label{font-size:11px;font-weight:700;letter-spacing:.7px;text-transform:uppercase;color:#6b6870;margin-bottom:4px}
table{width:100%;border-collapse:collapse}th{font-size:11.5px;text-align:left;color:#6b6870;font-weight:700;text-transform:uppercase;letter-spacing:.5px;border-bottom:1px solid #e3e1db;padding:8px 6px}
td{padding:9px 6px;border-bottom:1px solid #f0efeb;vertical-align:top}.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.sum{width:330px;margin-left:auto;margin-top:12px}.sum td{border:0;padding:4px 6px}.sum .total td{font-size:17px;font-weight:700;border-top:2px solid #18171a;padding-top:9px}
.words{margin-top:10px;font-style:italic}.foot{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:28px;font-size:12.5px}
.sign{text-align:right;margin-top:40px}.bar{max-width:820px;margin:18px auto 0;display:flex;gap:10px;justify-content:flex-end}
.bar button{font:600 14px system-ui;padding:10px 16px;border-radius:10px;border:1px solid #d3d0c8;background:#fff;cursor:pointer}.bar .p{background:${brand};color:#fff;border-color:${brand}}
.stamp{display:inline-block;margin-top:6px;padding:3px 8px;border-radius:6px;font-size:12px;font-weight:700}
@media (max-width:640px){.page{padding:22px 18px;margin:0;border-radius:0}.parties,.foot{grid-template-columns:1fr}.top{flex-direction:column}.doc{text-align:left}.sum{width:100%}table:not(.sum){display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}table.sum{display:table}}
@media print{body{background:#fff}.page{margin:0;padding:0;max-width:none;border-radius:0}.bar{display:none}}
</style></head><body>
<div class="bar"><button onclick="navigator.clipboard&&navigator.clipboard.writeText(location.href).then(()=>this.textContent='Link copied')">Copy link</button><button class="p" onclick="window.print()">Print / Save PDF</button></div>
<div class="page">
<div class="top"><div>
${s.logoUrl ? `<img src="${esc(s.logoUrl)}" alt="" style="height:44px;margin-bottom:8px">` : ''}
<h1>${esc(/koncept\s*print/i.test(s.workspaceName || s.storeName || '') || !(s.workspaceName || s.storeName) ? 'FlowKase' : (s.workspaceName || s.storeName))}</h1>
<div class="muted small">${esc(s.address || '')}</div>
<div class="muted small">${[...contact, s.email].filter(Boolean).map(esc).join(' · ')}</div>
${s.gstin ? `<div class="small"><b>${esc(taxId)}</b> ${esc(s.gstin)}</div>` : ''}
</div><div class="doc"><div class="kind">${esc(title)}</div><div class="no">${esc(inv.invoiceNumber || '')}</div>
<div class="small muted">Date ${esc(day(inv.invoiceDate))}${inv.dueDate ? ` · Due ${esc(day(inv.dueDate))}` : ''}</div>
${inv.payStatus === 'paid' ? '<span class="stamp" style="background:#e7f3ec;color:#0f6b45">PAID</span>' : inv.payStatus === 'part' ? '<span class="stamp" style="background:#fbf1e2;color:#8f5208">PART PAID</span>' : inv.payStatus === 'cancelled' ? '<span class="stamp" style="background:#fdf0ee;color:#b42318">CANCELLED</span>' : ''}
</div></div>
<div class="parties"><div><div class="label">Bill to</div><b>${esc(inv.clientName)}</b>${inv.attn && inv.attn !== inv.clientName ? `<div>Attn: ${esc(inv.attn)}</div>` : ''}
${inv.clientAddress ? `<div class="muted small">${esc(inv.clientAddress)}</div>` : ''}${inv.clientGstin ? `<div class="small"><b>GSTIN</b> ${esc(inv.clientGstin)}</div>` : ''}</div>
<div><div class="label">Details</div>${pos ? `<div class="small">Place of supply: ${esc(pos)}</div>` : ''}${inv.orderNumber ? `<div class="small">Order: ${esc(inv.orderNumber)}</div>` : ''}${inv.clientPo ? `<div class="small">Client PO: ${esc(inv.clientPo)}</div>` : ''}</div></div>
<table><thead><tr><th>#</th><th>Item</th><th>HSN</th><th class="num">Qty</th><th class="num">Rate</th>${taxed ? `<th class="num">${esc(s.taxName || 'GST')}</th>` : ''}<th class="num">Amount</th></tr></thead><tbody>
${items.map((x, i) => `<tr><td>${i + 1}</td><td><b>${esc(x.name)}</b>${x.model ? `<div class="muted small">${esc(x.model)}</div>` : ''}${x.brandingNote ? `<div class="muted small">${esc(x.brandingNote)}</div>` : ''}</td><td>${esc(x.hsn || '')}</td><td class="num">${esc(x.qty)}</td><td class="num">${money(x.unitPrice)}</td>${taxed ? `<td class="num">${esc(rateOf(x))}%</td>` : ''}<td class="num">${money(x.total ?? (x.qty * x.unitPrice))}</td></tr>`).join('')}
</tbody></table>
<table class="sum">
${row('Subtotal', money(subtotal))}
${inv.discount ? row('Discount', `− ${money(inv.discount)}`) : ''}
${inv.charges ? row(inv.chargesLabel || 'Charges', money(inv.charges)) : ''}
${inv.taxable != null && (inv.discount || inv.charges) ? row('Taxable value', money(inv.taxable)) : ''}
${taxes.map((t) => row(t.label, money(t.amount))).join('')}
${inv.roundOff ? row('Round off', `${inv.roundOff > 0 ? '+' : '−'} ${money(Math.abs(inv.roundOff))}`) : ''}
${row('Total', money(inv.amount), true)}
${inv.received ? row('Received', money(inv.received)) + row('Balance due', money(inv.balance)) : ''}
</table>
${words ? `<div class="words muted small">${esc(words)}</div>` : ''}
<div class="foot"><div>${s.bankDetails ? `<div class="label">Bank details</div><div style="white-space:pre-line">${esc(s.bankDetails)}</div>` : ''}${upiId ? `<div style="margin-top:${s.bankDetails ? 8 : 0}px"><b>UPI</b> ${esc(upiId)}</div>` : ''}${payQr ? `<div style="margin-top:8px">${payQr}<div>Scan to pay <b>${money(inv.balance)}</b></div></div>` : ''}${s.invoiceTerms ? `<div class="label" style="margin-top:10px">Terms</div><div style="white-space:pre-line">${esc(s.invoiceTerms)}</div>` : ''}${inv.notes ? `<div class="label" style="margin-top:10px">Note</div><div>${esc(inv.notes)}</div>` : ''}</div>
<div class="sign">For <b>${esc(s.workspaceName || s.storeName || '')}</b><br><br><br><span class="muted">Authorised signatory</span></div></div>
</div></body></html>`;
}

// Invoice of an app order (My orders). Orders are a different record from the
// workspace's own bills, so map one onto the same page.
export const orderInvoicePath = (id) => `/order-invoice/${encodeURIComponent(id)}?t=${signToken({ k: 'order-invoice', ord: id }, '60d')}`;

export function orderAsInvoice(o, s = getSettings()) {
  const n = (v) => Number(v) || 0;
  const discount = n(o.accountDiscount ?? o.businessDiscount) + n(o.couponDiscount) + n(o.prepaidDiscount);
  const charges = n(o.shipping) + n(o.codFee);
  const taxable = n(o.subtotal) - discount + charges;
  const gst = n(o.gst);
  const half = Math.round(gst * 50) / 100;
  const sameState = String(o.address?.state || '').trim().toLowerCase() === String(s.storeState || '').trim().toLowerCase();
  const a = o.address || {};
  return {
    type: o.invoiceNo ? 'Tax invoice' : 'Proforma invoice',
    invoiceNumber: o.invoiceNo || o.number,
    orderNumber: o.number,
    createdAt: o.createdAt,
    amount: n(o.total),
    subtotal: n(o.subtotal),
    discount,
    charges,
    chargesLabel: n(o.codFee) ? 'Shipping and COD fee' : 'Shipping',
    taxable,
    taxAmount: gst,
    taxes: !gst ? [] : sameState ? [{ label: 'CGST', amount: half }, { label: 'SGST', amount: Math.round((gst - half) * 100) / 100 }] : [{ label: 'IGST', amount: gst }],
    roundOff: Math.round((n(o.total) - taxable - gst) * 100) / 100,
    receipts: n(o.amountPaid) > 0 ? [{ amount: n(o.amountPaid) }] : [],
    status: o.status === 'cancelled' ? 'cancelled' : '',
    clientName: o.company || a.name || '',
    attn: a.name || '',
    clientAddress: [a.line1, a.line2, a.city, a.state, a.pincode].filter(Boolean).join(', '),
    clientGstin: o.gstin || '',
    items: (o.items || []).map((i) => ({ name: i.name, model: i.sku, hsn: i.hsn, qty: i.qty, unitPrice: i.unit, total: i.total, brandingNote: Object.values(i.selections || {}).join(', ') })),
  };
}

export function renderOrderInvoicePage(req, res) {
  const t = verifyJwt(String(req.query.t || ''));
  const page = (code, text) => res.status(code).type('html').send(`<p style="font-family:sans-serif;padding:24px">${text}</p>`);
  if (!t || t.k !== 'order-invoice' || t.ord !== req.params.id) return page(403, 'This invoice link has expired. Open the order in the app again.');
  const o = findById('orders', req.params.id);
  if (!o) return page(404, 'Invoice not found.');
  res.set('Cache-Control', 'private, no-store').type('html').send(invoiceHtml(orderAsInvoice(o)));
}

export function renderInvoicePage(req, res) {
  const t = verifyJwt(String(req.query.t || ''));
  if (!t || t.k !== 'invoice' || t.inv !== req.params.id) return res.status(403).type('html').send('<p style="font-family:sans-serif;padding:24px">This invoice link has expired. Ask for a new one.</p>');
  const inv = findById('payments', req.params.id);
  if (!inv) return res.status(404).type('html').send('<p style="font-family:sans-serif;padding:24px">Invoice not found.</p>');
  res.set('Cache-Control', 'private, no-store').type('html').send(invoiceHtml(inv));
}

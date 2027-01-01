// Printable notes opened from the app with a signed link (Print / Save PDF in the browser):
// dispatch note, box address labels, returnable sample note, purchase order, job-work challan.
import { col, findById, getSettings } from './db.js';
import { signToken, verifyJwt } from './auth.js';
import { moneyText } from './money.js';
import { rateLabel } from './pricing.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');
const money = (n) => moneyText(n);
const lines = (v) => esc(v).replace(/\n/g, '<br>');

const COLL = { dispatch: 'dispatches', labels: 'dispatches', sample: 'samples', po: 'purchaseOrders', jobwork: 'jobWork', catalogue: 'products' };
export const noteLinkToken = (kind, id) => signToken({ k: 'note', kind, id }, '60d');
export const checkNoteToken = (token, kind, id) => { const t = verifyJwt(String(token || '')); return !!t && t.k === 'note' && t.kind === kind && t.id === id; };

function vendor(s = getSettings()) {
  const raw = String(s.workspaceName || s.storeName || '').trim();
  return {
    name: !raw || /koncept\s*print/i.test(raw) ? 'FlowKase' : raw,
    address: s.address || '',
    phone: s.whatsapp || s.phone || '',
    email: s.email || '',
    gstin: s.gstin || '',
    brand: /^#[0-9a-f]{6}$/i.test(s.brandColor || '') ? s.brandColor : '#6B1D2F',
  };
}

function shell(title, body, brand, extraCss = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="/favicon.png" /><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#efeee9;font:14px/1.45 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18171a}
.page{max-width:820px;margin:24px auto;background:#fff;padding:36px 40px;border-radius:14px}
.top{display:flex;justify-content:space-between;gap:24px;border-bottom:2px solid ${brand};padding-bottom:16px}
h1{margin:0;font-size:21px}.muted{color:#6b6870}.small{font-size:12.5px}.kind{font-size:12px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;color:${brand}}
.no{font-size:19px;font-weight:700}.doc{text-align:right}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:22px;margin:20px 0}
.label{font-size:11px;font-weight:700;letter-spacing:.7px;text-transform:uppercase;color:#6b6870;margin-bottom:4px}
table{width:100%;border-collapse:collapse}th{font-size:11.5px;text-align:left;color:#6b6870;text-transform:uppercase;letter-spacing:.5px;border-bottom:1px solid #e3e1db;padding:8px 6px}
td{padding:9px 6px;border-bottom:1px solid #f0efeb;vertical-align:top}.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.sign{display:flex;justify-content:space-between;margin-top:48px;font-size:12.5px}.sign div{border-top:1px solid #18171a;padding-top:6px;min-width:200px}
.bar{max-width:820px;margin:18px auto 0;display:flex;justify-content:flex-end}.bar button{font:600 14px system-ui;padding:10px 16px;border-radius:10px;border:0;background:${brand};color:#fff;cursor:pointer}
@media (max-width:640px){.page{padding:20px 16px;margin:0;border-radius:0}.top,.parties{flex-direction:column;grid-template-columns:1fr;gap:12px}table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}}
@media print{body{background:#fff}.page{margin:0;border-radius:0;max-width:none}.bar{display:none}}
${extraCss}</style></head><body><div class="bar"><button onclick="print()">Print / Save PDF</button></div>${body}</body></html>`;
}

function head(v, kind, no, meta) {
  return `<div class="top"><div><h1>${esc(v.name)}</h1><div class="muted small">${lines(v.address)}${v.phone ? `<br>${esc(v.phone)}` : ''}${v.email ? ` · ${esc(v.email)}` : ''}${v.gstin ? `<br>GSTIN ${esc(v.gstin)}` : ''}</div></div>
<div class="doc"><div class="kind">${esc(kind)}</div><div class="no">${esc(no)}</div><div class="muted small">${meta}</div></div></div>`;
}

function dispatchNote(d, v) {
  const items = d.items || [];
  const total = items.reduce((a, i) => a + (Number(i.qty) || 0), 0) || Number(d.qtyDispatched) || 0;
  const status = d.status === 'delivered' ? `Delivered ${day(d.deliveredAt)}${d.receivedBy ? ` · received by ${esc(d.receivedBy)}` : ''}` : d.shippedAt ? `Shipped ${day(d.shippedAt)}` : `Packed ${day(d.createdAt)} — not handed over yet`;
  const row = (k, val) => (val ? `<div><span class="muted">${k}</span> ${esc(val)}</div>` : '');
  return shell(`Dispatch note ${d.challanNumber}`, `<div class="page">${head(v, 'Dispatch note', d.challanNumber, `${day(d.createdAt)}${d.orderNumber ? `<br>Order ${esc(d.orderNumber)}` : ''}`)}
<div class="grid"><div><div class="label">Deliver to</div><b>${esc(d.clientName)}</b>${d.contactName || d.contactPhone ? `<div>${esc([d.contactName, d.contactPhone].filter(Boolean).join(' · '))}</div>` : ''}<div class="small">${lines(d.address)}</div></div>
<div><div class="label">Shipment</div>${row('Courier', d.courier)}${row('AWB / LR', d.awb)}${row('Vehicle', d.vehicleNumber)}${row('E-way bill', d.ewayBill)}${row('Reference', d.reference)}${row('Packages', String(d.boxes || 1))}${row('Weight', d.weight || (d.weightKg ? `${d.weightKg} kg` : ''))}${row('Expected by', day(d.expectedBy))}<div class="small muted">${status}</div></div></div>
<table><thead><tr><th>#</th><th>Item</th><th class="num">Qty</th></tr></thead><tbody>
${items.length ? items.map((i, n) => `<tr><td>${n + 1}</td><td>${esc(i.name || 'Item')}</td><td class="num">${Number(i.qty) || 0}</td></tr>`).join('') : `<tr><td>1</td><td>Goods</td><td class="num">${total}</td></tr>`}
<tr><td></td><td><b>Total</b></td><td class="num"><b>${total} pcs · ${d.boxes || 1} package${(d.boxes || 1) === 1 ? '' : 's'}</b></td></tr></tbody></table>
${d.notes ? `<p class="small"><b>Note:</b> ${esc(d.notes)}</p>` : ''}
<div class="sign"><div>Received by (name, sign, date)</div><div>For ${esc(v.name)}</div></div></div>`, v.brand);
}

// One label per box: From, To, order, what's inside, "Box N of M".
function labels(d, v, size, contents) {
  const n = Math.max(1, Math.min(200, Number(d.boxes) || 1));
  const items = d.items || [];
  const split = contents === 'box' && n <= 50 ? Array.from({ length: n }, (_, b) => items.map((i) => {
    const q = Number(i.qty) || 0;
    const per = Math.floor(q / n) + (b < q % n ? 1 : 0);
    return { name: i.name, qty: per };
  }).filter((i) => i.qty > 0)) : null;
  const label = (b) => {
    const list = contents === 'none' ? [] : split ? split[b] : items;
    const shown = list.slice(0, 8);
    return `<section class="lab"><div class="lbl">Deliver to</div><div class="to">${esc(d.clientName)}</div>
${d.contactName ? `<div>Attn: ${esc(d.contactName)}</div>` : ''}${d.address ? `<div class="small">${lines(d.address)}</div>` : ''}${d.contactPhone ? `<div>Ph: ${esc(d.contactPhone)}</div>` : ''}
${d.orderNumber || shown.length ? `<div class="inside">${d.orderNumber ? `<div><b>Order ${esc(d.orderNumber)}</b></div>` : ''}${shown.length ? `<div class="lbl">${split ? 'In this box' : 'Contents'}</div><table>${shown.map((i) => `<tr><td>${esc(i.name || 'Item')}</td><td class="num">× ${i.qty}</td></tr>`).join('')}${list.length > shown.length ? `<tr><td colspan="2">+${list.length - shown.length} more</td></tr>` : ''}</table>` : ''}</div>` : ''}
<div class="boxno">Box <b>${b + 1}</b> of <b>${n}</b></div><div class="meta">${esc([d.courier, d.awb && `AWB ${d.awb}`].filter(Boolean).join(' · '))}</div>
<div class="from"><div class="lbl">From</div><b>${esc(v.name)}</b><div class="small">${lines(v.address)}${v.phone ? ` · ${esc(v.phone)}` : ''}</div></div></section>`;
  };
  const css = size === 'a4'
    ? `.sheet{display:grid;grid-template-columns:1fr 1fr;gap:8mm;max-width:820px;margin:20px auto}.lab{height:130mm}@page{size:A4;margin:10mm}`
    : `.sheet{display:grid;gap:12px;justify-content:center;margin:20px auto}.lab{width:4in;height:6in}@page{size:4in 6in;margin:0}@media print{.sheet{gap:0}.lab{page-break-after:always;border:0;border-radius:0}}`;
  return shell(`Labels ${d.challanNumber}`, `<div class="sheet">${Array.from({ length: n }, (_, b) => label(b)).join('')}</div>`, v.brand,
    `.lab{background:#fff;border:1px dashed #bbb;border-radius:8px;padding:14px;display:flex;flex-direction:column;gap:4px;overflow:hidden;font-size:13px}
.lbl{font-size:10px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#6b6870}.to{font-size:20px;font-weight:800;line-height:1.2}
.inside{border-top:1px solid #ddd;margin-top:6px;padding-top:6px}.inside td{padding:2px 0;border:0;font-size:12px}
.boxno{margin-top:auto;font-size:18px}.meta{font-size:12px;color:#6b6870}.from{border-top:1px solid #ddd;padding-top:6px}${css}`);
}

function sampleNote(x, v) {
  const returnable = x.kind === 'returnable' || !x.kind;
  const how = { we_collect: 'We collect', client_sends: 'Client sends back', courier: 'By courier' }[x.returnHow] || '';
  return shell(`Sample note`, `<div class="page">${head(v, returnable ? 'Returnable sample note' : 'Sample note', x.code || x.id.slice(-6).toUpperCase(), day(x.lentAt || x.createdAt))}
<div class="grid"><div><div class="label">For</div><b>${esc(x.company || x.clientName)}</b>${x.company ? `<div>${esc(x.clientName)}</div>` : ''}${x.phone ? `<div>${esc(x.phone)}</div>` : ''}</div>
<div>${returnable ? `<div class="label">To be returned by</div><b>${day(x.returnDue)}</b>${how ? `<div class="small muted">${how}</div>` : ''}` : '<div class="label">Theirs to keep</div>'}<div class="small muted">Given by ${esc(x.givenBy || v.name)}</div></div></div>
<table><thead><tr><th>Item</th><th>Piece codes</th><th class="num">Qty</th></tr></thead><tbody><tr><td>${esc(x.productName)}</td><td>${esc((x.pieceCodes || []).join(', '))}</td><td class="num">${x.qty || 1}</td></tr></tbody></table>
${returnable ? '<p class="small">These are samples lent for approval. Please keep them safe and return them by the date above.</p>' : ''}
<div class="sign"><div>Received by (name, sign, date)</div><div>For ${esc(v.name)}</div></div></div>`, v.brand);
}

function poNote(po, v) {
  const items = po.items || [];
  const sub = items.reduce((a, i) => a + (Number(i.qty) || 0) * (Number(i.rate) || 0), 0);
  const tax = items.reduce((a, i) => a + (Number(i.qty) || 0) * (Number(i.rate) || 0) * (Number(i.gstPct) || 0) / 100, 0);
  return shell(`Purchase order ${po.number}`, `<div class="page">${head(v, 'Purchase order', po.number, `${day(po.poDate || po.createdAt)}${po.deliverBy ? `<br>Deliver by ${day(po.deliverBy)}` : ''}`)}
<div class="grid"><div><div class="label">Supplier</div><b>${esc(po.supplierName)}</b></div><div>${po.clientOrderNumber ? `<div class="label">For order</div>${esc(po.clientOrderNumber)}` : ''}</div></div>
<table><thead><tr><th>#</th><th>Item</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">GST</th><th class="num">Amount</th></tr></thead><tbody>
${items.map((i, n) => `<tr><td>${n + 1}</td><td>${esc(i.itemName)}${i.spec ? `<div class="small muted">${esc(i.spec)}</div>` : ''}</td><td class="num">${i.qty} ${esc(i.unit || '')}</td><td class="num">${i.rate ? money(i.rate) : ''}</td><td class="num">${i.gstPct ?? ''}%</td><td class="num">${i.rate ? money((Number(i.qty) || 0) * (Number(i.rate) || 0)) : ''}</td></tr>`).join('')}
<tr><td colspan="5" class="num">Subtotal</td><td class="num">${money(sub)}</td></tr><tr><td colspan="5" class="num">GST</td><td class="num">${money(tax)}</td></tr><tr><td colspan="5" class="num"><b>Total</b></td><td class="num"><b>${money(po.amount || sub + tax)}</b></td></tr></tbody></table>
${po.notes ? `<p class="small"><b>Notes:</b> ${lines(po.notes)}</p>` : ''}${po.terms ? `<p class="small"><b>Terms:</b> ${lines(po.terms)}</p>` : ''}
<div class="sign"><div>Supplier acceptance</div><div>For ${esc(v.name)}</div></div></div>`, v.brand);
}

function jobNote(j, v) {
  const ls = j.lines || [];
  return shell(`Job-work challan ${j.challanNumber}`, `<div class="page">${head(v, 'Job-work challan', j.challanNumber, `Sent ${day(j.sentOn)}${j.expectedBack ? `<br>Back by ${day(j.expectedBack)}` : ''}${j.vehicleNumber ? `<br>Vehicle ${esc(j.vehicleNumber)}` : ''}`)}
<div class="grid"><div><div class="label">Job worker</div><b>${esc(j.supplierName)}</b>${j.supplierContact || j.supplierPhone ? `<div>${esc([j.supplierContact, j.supplierPhone].filter(Boolean).join(' · '))}</div>` : ''}</div>
<div>${j.purpose ? `<div class="label">Purpose</div>${esc(j.purpose)}` : ''}${j.orderNumber ? `<div class="small muted">For order ${esc(j.orderNumber)}${j.clientName ? ` · ${esc(j.clientName)}` : ''}</div>` : ''}</div></div>
<table><thead><tr><th>#</th><th>Item</th><th>HSN</th><th class="num">Qty</th><th class="num">Value</th></tr></thead><tbody>
${ls.map((l, n) => `<tr><td>${n + 1}</td><td>${esc(l.name)}${l.spec ? `<div class="small muted">${esc(l.spec)}</div>` : ''}</td><td>${esc(l.hsn || '')}</td><td class="num">${l.qty} ${esc(l.unit || '')}</td><td class="num">${l.value ? money(l.qty * l.value) : ''}</td></tr>`).join('')}</tbody></table>
<p class="small muted">Goods sent for job work and to be returned after processing. Not a sale.</p>${j.notes ? `<p class="small"><b>Notes:</b> ${lines(j.notes)}</p>` : ''}
<div class="sign"><div>Received by job worker</div><div>For ${esc(v.name)}</div></div></div>`, v.brand);
}

function catalogueNote(v, showPrice = true) {
  const cats = Object.fromEntries(col('categories').map((c) => [c.id, c.name]));
  const items = col('products')
    .filter((p) => p.active !== false)
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const rows = items.map((p, i) => {
    const tiers = Array.isArray(p.tiers) ? [...p.tiers].sort((a, b) => a.min - b.min) : [];
    const moq = tiers[0]?.min || p.minQty || 1;
    const startPrice = tiers[0]?.price ?? 0;
    const bestPrice = tiers.length ? tiers[tiers.length - 1].price : startPrice;
    const gst = Number(p.gstStock ?? p.stock ?? 0);
    const nonGst = Number(p.nonGstStock ?? 0);
    const img = p.images?.[0] || '';
    const thumb = img
      ? `<img src="${esc(img)}" alt="" style="width:42px;height:42px;object-fit:cover;border-radius:8px;border:1px solid #e3e1db" />`
      : `<div style="width:42px;height:42px;border-radius:8px;background:#f4f2ed;border:1px solid #e3e1db"></div>`;
    const priceLabel = bestPrice !== startPrice && bestPrice > 0
      ? `${money(startPrice)} <div class="small muted">from ${money(bestPrice)}</div>`
      : money(startPrice);
    const per = rateLabel(p) ? `<div class="small muted">per ${rateLabel(p)}</div>` : '';
    return `<tr>
      <td>${i + 1}</td>
      <td>${thumb}</td>
      <td><b>${esc(p.name)}</b><div class="small muted">${esc(p.sku || '')}${p.short ? ` · ${esc(p.short)}` : ''}</div></td>
      <td>${esc(cats[p.categoryId] || 'General')}</td>
      <td class="num">${moq} ${esc(p.unitLabel || 'pcs')}</td>
      ${showPrice ? `<td class="num">${priceLabel}${per}</td><td class="num">${p.trackStock === false ? 'Made to order' : `${gst + nonGst}<div class="small muted">GST ${gst} · Cash ${nonGst}</div>`}</td>` : ''}
    </tr>`;
  }).join('');
  const cols = showPrice ? 7 : 5;
  return shell(
    `${v.name} — Product Catalogue`,
    `<div class="page" style="max-width:1040px">${head(v, showPrice ? 'Product Catalogue · With price' : 'Product Catalogue · Without price', `${items.length} products`, day(new Date().toISOString()))}
    <p class="small muted" style="margin:12px 0 16px">${showPrice ? `Full wholesale & gifting catalogue export (${items.length} active SKUs). Prices exclude GST unless stated.` : `Full product catalogue without prices (${items.length} active SKUs).`}</p>
    <table><thead><tr><th>#</th><th>Photo</th><th>Product</th><th>Category</th><th class="num">MOQ</th>${showPrice ? '<th class="num">Rate</th><th class="num">Stock</th>' : ''}</tr></thead>
    <tbody>${rows || `<tr><td colspan="${cols}" class="muted">No active products.</td></tr>`}</tbody></table></div>`,
    v.brand,
    '.page{max-width:1040px} .bar{max-width:1040px}',
  );
}

export function renderNotePage(req, res) {
  const kind = String(req.params.kind || '');
  const coll = COLL[kind];
  let ok = false;
  try {
    const t = verifyJwt(String(req.query.t || ''));
    ok = !!coll && t?.k === 'note' && t.kind === kind && t.id === req.params.id;
  } catch { ok = false; }
  if (!ok) return res.status(404).type('html').send('<!doctype html><p style="font-family:sans-serif;padding:40px">This link has expired or is not valid.</p>');
  const v = vendor();
  let html = '';
  if (kind === 'catalogue') {
    html = catalogueNote(v, req.query.prices !== '0');
  } else {
    const row = findById(coll, req.params.id);
    if (!row) return res.status(404).type('html').send('<!doctype html><p style="font-family:sans-serif;padding:40px">This link has expired or is not valid.</p>');
    html = kind === 'dispatch' ? dispatchNote(row, v)
      : kind === 'labels' ? labels(row, v, req.query.size === 'a4' ? 'a4' : '4x6', ['all', 'box', 'none'].includes(req.query.contents) ? req.query.contents : 'all')
        : kind === 'sample' ? sampleNote(row, v) : kind === 'po' ? poNote(row, v) : jobNote(row, v);
  }
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: http: data:");
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(html);
}

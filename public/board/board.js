// Client proposal board (the link a client gets). Data comes from #sk-data; everything else talks to /api/showcases/:slug.
const BOOT = JSON.parse(document.getElementById('sk-data').textContent);
const ORIGIN = BOOT.origin;
const ALLOW_CLIENT_LOGO = BOOT.allowClientLogo;
const V = BOOT.vendor;
let sc = BOOT.showcase;
let liveInvoices = [];
const invoiceDownloadUrl = (invId) => ORIGIN + '/api/showcases/' + encodeURIComponent(sc.slug) + '/invoice' + (invId ? '?id=' + encodeURIComponent(invId) : '');

const ui = { q: '', filter: 'all', cat: 'all', open: null, img: 0, sheet: false, quote: false, mockups: false };
const $ = (id) => document.getElementById(id);
const dec = (v) => String(v == null ? '' : v).replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&(amp|quot|#39|apos);/g, (m) => ({ '&amp;': '&', '&quot;': '"', '&#39;': "'", '&apos;': "'" })[m]);
const esc = (v) => dec(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const inr = (n, dec) => (V.currency || '₹') + (Number(n) || 0).toLocaleString(V.locale || 'en-IN', { minimumFractionDigits: dec ? 2 : 0, maximumFractionDigits: dec ? 2 : 0 });
const money = (n) => inr(n, Math.round(Number(n) * 100) % 100 !== 0);
const img = (u) => (!u ? '' : u.startsWith('http') || u.startsWith('data:') ? u : ORIGIN + u);
const day = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const dayShort = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '');
const toast = (m) => { const t = $('toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(window._tt); window._tt = setTimeout(() => { t.style.display = 'none'; }, 2800); };
const taxName = V.taxName || 'GST';
const who = V.contactName || V.name;

const I = {
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>',
  heartF: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.1 10 14H4.2a2 2 0 0 1-1.9-2.5l2.3-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.8a2 2 0 0 0-1.8 1.1L12 22a3.1 3.1 0 0 1-3-3.9Z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  ccheck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 13H8M16 17H8M16 13h-2"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.4 3.6a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  palette: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2a10 10 0 1 0 0 20c.9 0 1.7-.8 1.7-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1a1.6 1.6 0 0 1 1.6-1.7h2A5.6 5.6 0 0 0 22 11c0-5-4.5-9-10-9Z"/></svg>',
  truck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.7a1 1 0 0 0-.2-.6l-3.5-4.3A1 1 0 0 0 17.5 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7Z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  clip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.4 11-8.6 8.6a6 6 0 0 1-8.5-8.5l8.6-8.6a4 4 0 0 1 5.7 5.7l-8.6 8.6a2 2 0 0 1-2.8-2.8l8-8"/></svg>',
  print: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 14h12v8H6z"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
  wa: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17.5 14.4c-.3-.1-1.8-.9-2-1-.3-.1-.5-.1-.7.1-.2.3-.8 1-.9 1.2-.2.2-.3.2-.6.1-.3-.1-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.4-.5c.2-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.9-2.2c-.2-.6-.5-.5-.7-.5h-.6c-.2 0-.5.1-.8.4-.3.3-1 1-1 2.5s1.1 2.9 1.2 3.1c.1.2 2.1 3.2 5.1 4.5 2.5 1 3 .8 3.6.7.6-.1 1.8-.7 2-1.5.3-.7.3-1.3.2-1.5-.1-.1-.3-.2-.6-.3ZM12 21.8c-1.8 0-3.5-.5-5-1.4l-.4-.2-3.7 1 1-3.6-.2-.4A9.8 9.8 0 1 1 12 21.8Zm0-21.6A11.8 11.8 0 0 0 1.8 17.9L.2 24l6.3-1.6A11.8 11.8 0 1 0 12 .2Z"/></svg>',
};

// ---------- derived state ----------
const products = () => sc.products || [];
const lineOf = (pid) => (sc.shortlist || []).find((l) => l.productId === pid);
// A product with sizes or colours has one line for each one picked. A line's key names both.
const linesOf = (pid) => (sc.shortlist || []).filter((l) => l.productId === pid);
const sizeOfLine = (l) => (l.variantId ? '' : (l.selections || {})[FK.KEY] || '');
const keyOf = (l) => (l.variantId ? l.productId + '~' + l.variantId : sizeOfLine(l) ? l.productId + '~s:' + sizeOfLine(l) : l.productId);
const byKey = (k) => (sc.shortlist || []).find((l) => keyOf(l) === k);
const hasVariants = (p) => (p.variants || []).length > 0;
// Options or a print size are filled in on the product itself, not with one tap.
const needsDetail = (p) => hasVariants(p) || !!p.sizePrice;
const pcsOf = (pid) => linesOf(pid).reduce((a, l) => a + (Number(l.qty) || 0), 0);
const lineName = (l) => (l.productName || '');
const nope = () => new Set(sc.notForUs || []);
const seen = () => new Set(sc.seenIds || []);
const status = () => sc.quoteStatus || 'draft';
const approved = () => status() === 'approved';
const quoteOpen = () => status() === 'sent';
const locked = () => approved() || quoteOpen();
const unitOf = (p) => (p.customUnit != null ? Number(p.customUnit) : Number(p.startingAt ?? p.lowestUnit ?? 0));
function priceInfo(p) {
  const unit = unitOf(p);
  const list = Number(p.startingAt ?? unit);
  const mrp = Number(p.mrp) || 0;
  if (p.customUnit != null && unit < list) return { unit, was: list, label: 'Special price' };
  if (mrp > unit) return { unit, was: mrp, label: '' };
  const tiers = p.tiers || [];
  if (p.customUnit == null && tiers.length > 1) return { unit, was: 0, label: 'Bulk price', from: Number(p.lowestUnit) };
  return { unit, was: 0, label: '' };
}
const isTeamMockup = (l) => l.mockupUrl && l.mockupStatus !== 'client_design';
const sizeLabel = (p) => (p.size || (Array.isArray(p.sizes) && p.sizes.length ? p.sizes.join(', ') : ''));
const reviewedCount = () => { const n = nope(); const s = seen(); return products().filter((p) => lineOf(p.id) || n.has(p.id) || s.has(p.id)).length; };

// ---------- saving ----------
let busy = false;
async function patch(body, msg) {
  if (busy) return false;
  busy = true;
  try {
    const r = await fetch('/api/showcases/' + encodeURIComponent(sc.slug), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || "Couldn't save — please try again.");
    sc = d; render(); if (msg) toast(msg);
    return true;
  } catch (e) { toast(e.message || "Couldn't save — please try again."); return false; } finally { busy = false; }
}
async function upload(file) {
  if (file.size > 10 * 1024 * 1024) throw new Error(file.name + ' is over 10 MB.');
  const fd = new FormData(); fd.append('file', file);
  const r = await fetch('/api/uploads', { method: 'POST', body: fd });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "Couldn't attach the file — please try again.");
  return { url: d.url, name: d.name || file.name };
}

// Shortlist changes are saved a moment after the last tap so +/− can be pressed quickly.
let qtyTimer = null;
function shortlistWith(fn) { return fn((sc.shortlist || []).map((l) => ({ ...l }))); }
function toggle(pid) {
  if (locked()) return;
  const p = products().find((x) => x.id === pid);
  const has = !!lineOf(pid);
  if (!has && needsDetail(p)) { openProduct(pid); toast(p.sizePrice ? 'Enter your print size' : 'Enter how many you need of each'); return; }
  const next = shortlistWith((list) => (has ? list.filter((l) => l.productId !== pid) : [...list, { productId: pid, qty: p.minQty || 1, selections: {}, brandingNote: '', mockupUrl: '', mockupStatus: 'pending' }]));
  const nf = (sc.notForUs || []).filter((x) => x !== pid);
  patch({ shortlist: next, notForUs: nf, seenIds: [pid] }, has ? 'Removed from shortlist' : 'Added to shortlist');
}
function notForUs(pid, on) {
  if (locked()) return;
  const nf = new Set(sc.notForUs || []);
  if (on) nf.add(pid); else nf.delete(pid);
  patch({ notForUs: [...nf], seenIds: [pid] });
}
function removeLine(key) {
  if (locked()) return;
  patch({ shortlist: (sc.shortlist || []).filter((l) => keyOf(l) !== key) }, 'Removed from shortlist');
}
const variantWants = {};
function setVariantQty(pid, vid, qty) {
  if (locked()) return;
  variantWants[pid + '~' + vid] = Math.max(0, Math.min(1000000, Math.floor(Number(qty) || 0)));
  clearTimeout(qtyTimer);
  qtyTimer = setTimeout(async () => {
    let list = (sc.shortlist || []).map((l) => ({ ...l }));
    const wants = { ...variantWants };
    for (const [k, q] of Object.entries(wants)) {
      const [pp, v] = k.split('~');
      const at = list.findIndex((l) => keyOf(l) === k);
      if (q > 0) list = list.filter((l) => l.productId !== pp || l.variantId || sizeOfLine(l));
      const i = list.findIndex((l) => keyOf(l) === k);
      if (q <= 0) { if (at >= 0) list = list.filter((l) => keyOf(l) !== k); }
      else if (i >= 0) list[i].qty = q;
      else list.push({ productId: pp, variantId: v, qty: q, selections: {}, brandingNote: '', mockupUrl: '', mockupStatus: 'pending' });
    }
    if (await patch({ shortlist: list, notForUs: (sc.notForUs || []).filter((x) => x !== pid), seenIds: [pid] })) {
      for (const [k, q] of Object.entries(wants)) if (variantWants[k] === q) delete variantWants[k];
    }
  }, 700);
}
function addSize(pid) {
  const p = products().find((x) => x.id === pid);
  if (!p || locked()) return;
  const w = $('szW').value; const h = $('szH').value;
  const why = FK.problem(p.sizePrice, w, h);
  if (why) { $('szWarn').textContent = why; return; }
  const size = FK.text(w, h);
  const qty = Math.max(p.minQty || 1, Math.floor(Number($('szQ').value) || 1));
  const key = pid + '~s:' + size;
  const list = (sc.shortlist || []).map((l) => ({ ...l })).filter((l) => l.productId !== pid || l.variantId || sizeOfLine(l));
  const old = list.find((l) => keyOf(l) === key);
  if (old) old.qty = qty;
  else list.push({ productId: pid, qty, selections: { [FK.KEY]: size }, brandingNote: '', mockupUrl: '', mockupStatus: 'pending' });
  patch({ shortlist: list, notForUs: (sc.notForUs || []).filter((x) => x !== pid), seenIds: [pid] }, size + ' added');
}
// The price of the size being typed, before it is added.
function sizeHint(pid) {
  const p = products().find((x) => x.id === pid);
  const w = $('szW').value; const h = $('szH').value;
  const q = Math.max(p.minQty || 1, Math.floor(Number($('szQ').value) || 1));
  const tiers = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
  const rate = p.customUnit != null ? Number(p.customUnit) : Number((tiers.filter((t) => t.min <= q).pop() || tiers[0] || {}).price) || 0;
  const u = FK.unit(p.sizePrice, rate, w, h);
  $('szWarn').textContent = w && h ? FK.problem(p.sizePrice, w, h) || money(u) + ' each · ' + money(u * q) + ' for ' + q : '';
}
function sizeBox(p) {
  if (!p.sizePrice) return '';
  const lines = linesOf(p.id).filter(sizeOfLine);
  return '<div class="box"><small>Your print sizes</small>'
    + (lines.length ? '<table class="slabs num">' + lines.map((l) => '<tr><td>' + esc(sizeOfLine(l)) + '<div class="muted" style="font-size:12.5px">' + money(l.unit) + ' each</div></td><td style="text-align:right">' + (locked() ? l.qty : l.qty + ' pcs <button class="ghost" onclick="removeLine(\'' + esc(keyOf(l)) + '\')">Remove</button>') + '</td></tr>').join('') + '</table>' : '')
    + (locked() ? '' : '<div oninput="sizeHint(\'' + p.id + '\')">' + FK.fields('sz', '', '') + '<div style="display:flex;gap:8px;align-items:center"><input class="in" id="szQ" type="number" min="1" inputmode="numeric" aria-label="Pieces" style="width:92px" value="' + (p.minQty || 1) + '"><button class="b pri grow" onclick="addSize(\'' + p.id + '\')">Add this size</button></div><div class="fk-warn" id="szWarn"></div></div>')
    + '</div>';
}
function setQty(key, qty) {
  const l = byKey(key); if (!l || locked()) return;
  const q = Math.max(l.variantId ? 1 : l.minQty || 1, Math.floor(Number(qty) || 0));
  l.qty = q;
  document.querySelectorAll('[data-qty="' + key + '"]').forEach((el) => { if (el !== document.activeElement) el.value = q; });
  clearTimeout(qtyTimer);
  qtyTimer = setTimeout(() => patch({ shortlist: (sc.shortlist || []).map((x) => (keyOf(x) === key ? { ...x, qty: q } : x)) }), 600);
}
// + and − move by one pack (the product's minimum); any number above the minimum can still be typed.
function bump(key, d) { const l = byKey(key); if (l) setQty(key, (Number(l.qty) || 0) + d * (l.variantId ? 1 : Math.max(1, l.minQty || 1))); }
function setVariant(pid, name, value) {
  const l = lineOf(pid); if (!l || locked()) return;
  patch({ shortlist: (sc.shortlist || []).map((x) => (x.productId === pid ? { ...x, selections: { ...(x.selections || {}), [name]: value } } : x)) });
}
let seenQueue = new Set(); let seenTimer = null;
function markSeen(pid) {
  if (seen().has(pid)) return;
  seenQueue.add(pid); clearTimeout(seenTimer);
  seenTimer = setTimeout(() => { const ids = [...seenQueue]; seenQueue = new Set(); fetch('/api/showcases/' + encodeURIComponent(sc.slug), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seenIds: ids }) }).then((r) => (r.ok ? r.json() : null)).then((d) => { if (d) { sc.seenIds = d.seenIds; renderHead(); renderTools(); } }).catch(() => {}); }, 900);
}

// ---------- header, banners, delivery ----------
function renderHead() {
  const n = products().length;
  const picked = new Set((sc.shortlist || []).map((l) => l.productId)).size;
  const rev = reviewedCount();
  const pct = n ? rev / n : 0;
  const C = 2 * Math.PI * 18;
  const intro = !n ? ''
    : locked() ? n + (n === 1 ? ' piece' : ' pieces') + ' curated by ' + esc(V.name) + '.'
      : n + (n === 1 ? ' piece' : ' pieces') + ' curated by ' + esc(V.name) + '. Tap ♡ to shortlist and set quantities — ' + esc(V.contactName || 'we') + ' will see your picks instantly.';
  const pdfBase = ORIGIN + '/api/showcases/' + encodeURIComponent(sc.slug) + '/products-pdf';
  const pdfBar = n
    ? '<div class="pdf-bar"><span class="pdf-lbl">' + I.file.replace('<svg', '<svg width="15" height="15"') + ' Product PDF</span>'
      + '<a class="pdf-btn" href="' + esc(pdfBase + '?prices=1') + '" target="_blank" rel="noopener">With price</a>'
      + '<a class="pdf-btn alt" href="' + esc(pdfBase + '?prices=0') + '" target="_blank" rel="noopener">Without price</a></div>'
    : '';
  $('head').innerHTML = '<div class="hero"><div><span class="chip">✦ Private selection</span><h1>' + esc(sc.title || ('Hand-picked for ' + (sc.company || sc.clientName || 'you'))) + '</h1><p class="lede">' + intro + '</p>' + pdfBar + '</div>'
    + (n ? '<div class="ring"><svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="18" fill="none" stroke="#E7E4DE" stroke-width="5"/><circle cx="22" cy="22" r="18" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-dasharray="' + C + '" stroke-dashoffset="' + (C * (1 - pct)) + '"/></svg><div><b>' + picked + ' shortlisted</b><span>' + rev + ' of ' + n + ' reviewed</span></div></div>' : '')
    + '</div>';
}
function banner(tone, icon, title, text, action, fn) {
  return '<div class="banner ' + tone + '"><span class="ic">' + icon + '</span><div class="tx"><b>' + title + '</b><p>' + text + '</p></div>' + (action ? '<button class="act" onclick="' + fn + '">' + action + '</button>' : '') + '</div>';
}
const taxNote = (sep) => ((sc.quoteSummary || {}).nonGst ? '' : sep + 'incl. ' + esc(taxName));
const toPay = () => approved() && !!(sc.pay && sc.pay.qr);
function renderBanners() {
  const s = sc.quoteSummary || {};
  const out = [];
  if (quoteOpen()) {
    out.push(banner('brand', I.file, 'Your quote is ready · ' + money(s.total) + taxNote(' '),
      sc.quoteExpired ? 'This quote has expired — open it to ask for a fresh one.' : 'Review and approve it here' + (sc.quoteValidUntil ? ' · valid till ' + day(sc.quoteValidUntil) : '') + '. Your shortlist is locked while the quote is open.',
      sc.quoteExpired ? 'Open quote' : 'Review & approve', 'openQuote()'));
  }
  if (approved()) {
    const invBtn = liveInvoices.length
      ? ' · <a href="' + esc(invoiceDownloadUrl(liveInvoices[0].id)) + '" target="_blank" rel="noopener" style="color:inherit;font-weight:700;text-decoration:underline">Download Invoice PDF</a>'
      : ' · <a href="' + esc(invoiceDownloadUrl()) + '" target="_blank" rel="noopener" style="color:inherit;font-weight:700;text-decoration:underline">Download PDF</a>';
    out.push(banner('green', I.ccheck, 'Order confirmed · ' + money(s.total),
      'Approved' + (sc.approvedBy ? ' by ' + esc(sc.approvedBy) : '') + (sc.approvedAt ? ' on ' + day(sc.approvedAt) : '') + '. ' + esc(V.name) + ' will keep you posted on production and delivery.' + invBtn,
      'View order', 'openQuote()'));
  }
  if (toPay()) {
    out.push(sc.pay.claim
      ? banner('plain', I.ccheck, 'Payment sent · we are checking it', 'You told us you paid ' + money(sc.pay.claim.amount) + '. ' + esc(V.name) + ' will confirm it here.', 'View', 'openPay()')
      : banner('brand', I.file, 'Pay ' + money(sc.pay.balance), 'Scan the QR with any UPI app. The amount is filled in for you.', 'Show QR', 'openPay()'));
  } else if (approved() && sc.pay && !sc.pay.balance && sc.pay.received > 0) out.push(banner('green', I.ccheck, 'Payment received · ' + money(sc.pay.received), 'Thank you! Nothing is left to pay.', '', ''));
  if (ALLOW_CLIENT_LOGO) {
    const uploadedLogos = (sc.clientLogos || []).length;
    const logoSub = uploadedLogos
      ? (sc.logoFinalForOwner ? 'Final logo confirmed for Owner review (' + uploadedLogos + ' file' + (uploadedLogos === 1 ? '' : 's') + '). You can still upload updated artwork anytime.' : 'Draft artwork uploaded (' + uploadedLogos + ' file' + (uploadedLogos === 1 ? '' : 's') + ') — sent into process. Confirm final with Owner when ready.')
      : 'Upload your brand logo, PO or artwork directly from here and tell us if it is final for Owner review.';
    out.push(banner('plain', I.clip, 'Brand logo & reference files', logoSub, uploadedLogos ? 'Upload / update files' : 'Upload logo / files', 'openUploadSheet()'));
  }
  if (approved() && (sc.deliveries || []).length) out.push(renderDelivery());
  if (status() === 'changes_requested') {
    out.push(banner('amber', I.edit, 'Changes requested', esc(V.name) + ' is revising your quote. You can adjust your shortlist in the meantime.', '', ''));
  }
  const mk = (sc.shortlist || []).filter(isTeamMockup);
  if (mk.length) {
    const wait = mk.filter((l) => l.mockupStatus === 'pending').length;
    const all = mk.every((l) => l.mockupStatus === 'approved');
    const ok = mk.filter((l) => l.mockupStatus === 'approved').length;
    out.push(banner(wait ? 'amber' : 'plain', I.palette,
      wait ? wait + ' mockup' + (wait === 1 ? '' : 's') + ' waiting for your approval' : all ? 'All designs approved' : 'Mockups',
      wait ? 'See how your branding will look and approve or ask for changes.' : all ? mk.length + ' approved design' + (mk.length === 1 ? '' : 's') + " — thank you! We'll take it from here." : ok + ' of ' + mk.length + ' approved',
      wait ? 'Review mockups' : all ? 'View approved designs' : 'View mockups', 'openMockups()'));
  }
  $('banners').innerHTML = out.join('');
  $('banners').style.display = out.length ? '' : 'none';
}
function renderDelivery() {
  const ds = sc.deliveries || [];
  return '<div class="ship"><div class="ship-h">' + I.truck.replace('<svg', '<svg width="18" height="18"') + ' Delivery<span>' + ds.length + ' shipment' + (ds.length === 1 ? '' : 's') + '</span></div>'
    + ds.map((d) => {
      const shipped = d.status === 'shipped' || d.status === 'delivered';
      const done = d.status === 'delivered';
      const st = (on, label) => '<div class="' + (on ? 'on' : '') + '"><i></i><small>' + label + '</small></div>';
      const items = (d.items || []).map((i) => esc(i.name) + ' × ' + i.qty).join(' · ');
      const awb = d.awb ? esc(d.courier || 'Courier') + ' · ' + esc(d.awb) : esc(d.courier || '');
      return '<div class="ship-r"><b>' + esc(d.number) + '</b> <span class="muted">· ' + (d.qty || 0) + ' pcs · ' + (d.boxes || 1) + ' package' + ((d.boxes || 1) === 1 ? '' : 's') + '</span>'
        + '<div class="steps">' + st(true, 'Packed ' + dayShort(d.packedAt)) + st(shipped, shipped ? 'Shipped ' + dayShort(d.shippedAt) : 'Shipped') + st(done, done ? 'Delivered ' + dayShort(d.deliveredAt) : (d.expectedBy ? 'Expected ' + dayShort(d.expectedBy) : 'Delivered')) + '</div>'
        + (items ? '<div class="muted" style="font-size:13.5px">' + items + '</div>' : '')
        + (awb ? '<div class="awb"><span class="pill">' + awb + '</span>' + (d.awb ? '<button class="ghost" onclick="copyText(\'' + esc(d.awb) + '\',\'Tracking number copied\')">Copy</button>' : '') + (d.trackingUrl ? '<a class="ghost" style="text-decoration:none" href="' + esc(d.trackingUrl) + '" target="_blank" rel="noopener">Track</a>' : '') + '</div>' : '')
        + '</div>';
    }).join('') + '</div>';
}
function copyText(t, msg) {
  const done = () => toast(msg || 'Copied');
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t).then(done, () => fallbackCopy(t, done));
  else fallbackCopy(t, done);
}
function fallbackCopy(t, done) { const a = document.createElement('textarea'); a.value = t; document.body.appendChild(a); a.select(); try { document.execCommand('copy'); done(); } catch { toast(t); } a.remove(); }

// ---------- toolbar + grid ----------
function categories() { return [...new Set(products().map((p) => p.category?.name).filter(Boolean))]; }
function filtered() {
  const q = ui.q.trim().toLowerCase();
  const n = nope(); const s = seen();
  return products().filter((p) => {
    if (ui.cat !== 'all' && p.category?.name !== ui.cat) return false;
    if (q && !((p.name || '') + ' ' + (p.sku || '') + ' ' + (p.model || '')).toLowerCase().includes(q)) return false;
    if (ui.filter === 'shortlisted') return !!lineOf(p.id);
    if (ui.filter === 'unseen') return !lineOf(p.id) && !n.has(p.id) && !s.has(p.id);
    if (ui.filter === 'nope') return n.has(p.id);
    return true;
  });
}
function renderTools() {
  const n = nope(); const s = seen();
  const all = products();
  if (!all.length) { $('tools').innerHTML = ''; return; }
  const counts = { all: all.length, shortlisted: new Set((sc.shortlist || []).map((l) => l.productId)).size, unseen: all.filter((p) => !lineOf(p.id) && !n.has(p.id) && !s.has(p.id)).length, nope: all.filter((p) => n.has(p.id)).length };
  const seg = [['all', 'All'], ['shortlisted', 'Shortlisted'], ['unseen', 'Not seen'], ['nope', 'Not for us']]
    .map(([k, l]) => '<button class="' + (ui.filter === k ? 'on' : '') + '" onclick="setFilter(\'' + k + '\')">' + l + '<em>' + counts[k] + '</em></button>').join('');
  const cats = categories();
  const active = document.activeElement && document.activeElement.id === 'q';
  $('tools').innerHTML = '<label class="search">' + I.search + '<input id="q" placeholder="Search by name or model…" value="' + esc(ui.q) + '" oninput="ui.q=this.value;renderGrid()" autocomplete="off"></label><div class="seg">' + seg + '</div>'
    + (cats.length > 1 ? '<div class="cats">' + ['all', ...cats].map((c) => '<button class="' + (ui.cat === c ? 'on' : '') + '" onclick="setCat(' + esc(JSON.stringify(c)) + ')">' + (c === 'all' ? 'All categories' : esc(c.toLowerCase())) + '</button>').join('') + '</div>' : '');
  if (active) { const el = $('q'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
}
function setFilter(k) { ui.filter = k; renderTools(); renderGrid(); }
function setCat(c) { ui.cat = c; renderTools(); renderGrid(); }
function actions(p, inDetail) {
  const l = lineOf(p.id);
  if (approved()) return l ? '<div class="inorder">' + I.check.replace('<svg', '<svg width="15" height="15"') + ' In your order · ' + pcsOf(p.id) + ' ' + esc(l.unitLabel || 'pcs') + '</div>' : '';
  if (quoteOpen()) return l ? '<div class="inorder">' + I.lock.replace('<svg', '<svg width="14" height="14"') + ' In your quote · ' + pcsOf(p.id) + ' ' + esc(l.unitLabel || 'pcs') + '</div>' : '';
  if (nope().has(p.id)) return '<div class="undo">Marked not for us · <button onclick="event.stopPropagation();notForUs(\'' + p.id + '\',false)">Undo</button></div>';
  if (l && (l.variantId || needsDetail(p))) {
    const n = linesOf(p.id).filter((x) => x.variantId || sizeOfLine(x)).length;
    return (inDetail ? '<div class="inorder" style="flex:1">' : '<button class="b grow" onclick="openProduct(\'' + p.id + '\')">') + (n ? n + (n === 1 ? ' option · ' : ' options · ') : '') + pcsOf(p.id) + ' ' + esc(p.unitLabel || 'pcs') + (inDetail ? '</div>' : '</button>')
      + '<button class="b ic pri" title="Remove from shortlist" aria-label="Remove from shortlist" onclick="toggle(\'' + p.id + '\')">' + I.heartF + '</button>';
  }
  if (l) {
    return '<div class="step"><button aria-label="Decrease quantity" onclick="bump(\'' + p.id + '\',-1)">−</button><input type="number" inputmode="numeric" data-qty="' + p.id + '" value="' + l.qty + '" min="' + (l.minQty || 1) + '" onchange="setQty(\'' + p.id + '\',this.value)"><button aria-label="Increase quantity" onclick="bump(\'' + p.id + '\',1)">+</button></div>'
      + '<button class="b ic pri" title="Remove from shortlist" aria-label="Remove from shortlist" onclick="toggle(\'' + p.id + '\')">' + I.heartF + '</button>';
  }
  if (inDetail && needsDetail(p)) return '<div class="note" style="flex:1">' + (p.sizePrice ? 'Add your print size above.' : 'Enter how many you need of each option above.') + '</div>';
  return '<button class="b grow pri" onclick="toggle(\'' + p.id + '\')">' + I.heart + ' Shortlist</button><button class="b ic" title="Not for us" aria-label="Not for us" onclick="notForUs(\'' + p.id + '\',true)">' + I.down + '</button>' + (inDetail ? '' : '');
}
function card(p) {
  const l = lineOf(p.id);
  const pi = priceInfo(p);
  const photo = (l && l.mockupUrl && l.mockupStatus === 'approved') ? l.mockupUrl : (p.images || [])[0];
  const nImg = (p.images || []).length;
  return '<article class="card' + (l ? ' sel' : '') + (nope().has(p.id) ? ' nope' : '') + '">'
    + '<button class="ph" onclick="openProduct(\'' + p.id + '\')" aria-label="View ' + esc(p.name) + '">' + (photo ? '<img loading="lazy" src="' + esc(img(photo)) + '" alt="">' : '<span class="none">' + I.box + '</span>')
    + (l ? '<span class="tag">' + I.check.replace('<svg', '<svg width="12" height="12"') + ' Shortlisted</span>' : '')
    + (nImg > 1 ? '<span class="tag lt br">' + nImg + ' photos</span>' : '')
    + ((p.videos || []).length || p.videoUrl ? '<span class="tag lt br rt">' + I.play.replace('<svg', '<svg width="11" height="11"') + ' Video</span>' : '') + '</button>'
    + '<div class="cb">' + (p.category ? '<div class="cat">' + esc(p.category.name) + '</div>' : '')
    + '<button class="nm" onclick="openProduct(\'' + p.id + '\')">' + esc(p.name) + '</button>'
    + '<div class="pr num"><b>' + money(pi.unit) + '</b>' + (p.sizePrice ? '<span class="muted" style="font-size:12.5px">/ ' + esc(p.rateLabel) + '</span>' : '') + (pi.was ? '<s>' + money(pi.was) + '</s>' : '') + (pi.label ? '<span class="lab">' + pi.label + '</span>' : '') + '</div>'
    + '<div class="moq">MOQ ' + (p.minQty || 1) + (sizeLabel(p) ? ' · Size ' + esc(sizeLabel(p)) : '') + (pi.from && pi.from < pi.unit ? ' · from ' + money(pi.from) + ' in bulk' : '') + '</div>'
    + (p.readyNote ? '<div class="moq">' + esc(p.readyNote) + '</div>' : '')
    + '<div class="acts">' + actions(p) + '</div></div></article>';
}
const PAGE = 24; let shown = PAGE;
function renderGrid() {
  const list = filtered();
  if (!products().length) { $('grid').innerHTML = '<div class="empty">Your collection is being prepared. Please check back soon.</div>'; return; }
  if (!list.length) { $('grid').innerHTML = '<div class="empty">Nothing matches. <button onclick="ui.q=\'\';ui.filter=\'all\';ui.cat=\'all\';renderTools();renderGrid()">Show everything</button></div>'; return; }
  $('grid').innerHTML = '<div class="grid">' + list.slice(0, shown).map(card).join('') + '</div>' + (list.length > shown ? '<div class="empty" id="more">Loading more…</div>' : '');
  const more = $('more');
  if (more && 'IntersectionObserver' in window) new IntersectionObserver((e, o) => { if (e[0].isIntersecting) { o.disconnect(); shown += PAGE; renderGrid(); } }).observe(more);
}

// ---------- bottom bar ----------
function renderBar() {
  const s = sc.quoteSummary || {};
  const lines = sc.shortlist || [];
  let html = '';
  if (locked()) {
    html = '<div class="tx"><b class="num">' + (approved() ? 'Order confirmed' : 'Quote ready') + ' · ' + money(s.total) + '</b><span>' + lines.length + ' line' + (lines.length === 1 ? '' : 's') + taxNote(' · ') + '</span></div>' + (toPay() && !sc.pay.claim ? '<button onclick="openPay()">Pay ' + money(sc.pay.balance) + '</button>' : '<button onclick="openQuote()">' + (approved() ? 'View order' : 'Review quote') + '</button>');
  } else if (lines.length) {
    const pcs = lines.reduce((a, l) => a + (Number(l.qty) || 0), 0);
    html = '<div class="tx"><b>' + lines.length + ' shortlisted · ' + pcs.toLocaleString('en-IN') + ' pcs</b><span class="num">' + money(s.subtotal) + ' + ' + esc(taxName) + ' · ' + money(s.total) + '</span></div><button onclick="openSheet()">Review & send</button>';
  }
  $('bar').innerHTML = html;
  $('bar').style.display = html ? '' : 'none';
}

// ---------- product detail ----------
function openProduct(pid) { ui.open = pid; ui.img = 0; markSeen(pid); renderProduct(); $('productBack').classList.add('open'); history.replaceState(null, '', '#p=' + pid); }
function closeProduct() { ui.open = null; $('productBack').classList.remove('open'); history.replaceState(null, '', location.pathname + location.search); }
function variantTable(p) {
  if (!hasVariants(p)) return '';
  const plain = linesOf(p.id).find((l) => !l.variantId && !sizeOfLine(l));
  const total = pcsOf(p.id);
  return '<div class="box"><small>Options</small><table class="slabs num">' + p.variants.map((v) => {
    const l = byKey(p.id + '~' + v.id);
    const q = variantWants[p.id + '~' + v.id] ?? (l ? l.qty : '');
    return '<tr><td>' + (v.image ? '<img src="' + esc(img(v.image)) + '" alt="" style="width:34px;height:34px;object-fit:cover;border-radius:6px;vertical-align:middle;margin-right:8px">' : '') + esc(v.name) + (v.inStock === false ? ' <span class="muted">· made to order</span>' : '') + '<div class="muted" style="font-size:12.5px">' + money(l ? l.unit : v.unit) + ' each</div></td><td style="text-align:right">'
      + (locked() ? (l ? l.qty : '–') : '<input class="in" style="width:92px;text-align:right" type="number" min="0" inputmode="numeric" placeholder="0" aria-label="Quantity for ' + esc(v.name) + '" value="' + q + '" oninput="setVariantQty(\'' + p.id + '\',\'' + esc(v.id) + '\',this.value)">') + '</td></tr>';
  }).join('') + '</table>' + (plain ? '<div class="muted" style="font-size:12.5px">' + plain.qty + ' ' + esc(p.unitLabel || 'pcs') + ' without an option chosen yet.</div>' : '')
    + (total && total < (p.minQty || 1) ? '<div class="muted" style="font-size:12.5px;color:var(--bad)">Minimum ' + p.minQty + ' in total. You have ' + total + '.</div>' : '') + '</div>';
}
function renderProduct() {
  const p = products().find((x) => x.id === ui.open); if (!p) return;
  const l = lineOf(p.id);
  const pi = priceInfo(p);
  const pics = [...(l && l.mockupUrl ? [l.mockupUrl] : []), ...(p.images || [])];
  const main = pics[Math.min(ui.img, pics.length - 1)];
  const tiers = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
  const link = location.origin + location.pathname + '#p=' + p.id;
  const waText = 'Hi ' + (V.contactName || V.name) + ', I have a question about ' + p.name + (p.sku ? ' (' + p.sku + ')' : '') + ': ' + link;
  const opts = (p.options || []).filter((o) => (o.values || []).length > 1);
  $('productBody').innerHTML = '<div class="pd"><div class="gal"><div class="main">' + (main ? '<img src="' + esc(img(main)) + '" alt=""><a class="ghost" style="position:absolute;right:10px;bottom:10px;text-decoration:none;background:#fff" download target="_blank" rel="noopener" href="' + esc(img(main)) + '">Save photo</a>' : '<span class="none" style="position:static;color:#b9b4ab">' + I.box.replace('<svg', '<svg width="60" height="60"') + '</span>') + '</div>'
    + (pics.length > 1 ? '<div class="thumbs">' + pics.map((u, i) => '<button class="' + (i === ui.img ? 'on' : '') + '" onclick="ui.img=' + i + ';renderProduct()"><img src="' + esc(img(u)) + '" alt=""></button>').join('') + '</div>' : '')
    + (p.videos || []).map((v) => '<div style="margin:0 10px 12px;aspect-ratio:16/10;border-radius:12px;overflow:hidden">' + FK.video(v, img) + '</div>').join('')
    + (p.videoUrl ? '<div style="padding:0 10px 12px"><a class="b" style="text-decoration:none" href="' + esc(p.videoUrl) + '" target="_blank" rel="noopener">' + I.play + ' Play video</a></div>' : '') + '</div>'
    + '<div class="pi">' + (p.category ? '<div class="cat">' + esc(p.category.name) + '</div>' : '') + '<h2>' + esc(p.name) + '</h2>' + (p.sku ? '<div class="muted" style="font-size:13px;margin-top:-6px">Model ' + esc(p.model || p.sku) + '</div>' : '')
    + '<div><div class="big num"><b>' + money(pi.unit) + '</b>' + (pi.was ? '<s>' + money(pi.was) + '</s>' : '') + '<span class="muted" style="font-size:13px">per ' + esc(p.sizePrice ? p.rateLabel : (p.unitLabel || 'piece').replace(/s$/, '')) + ', excl. ' + esc(taxName) + '</span></div>' + (p.customUnit != null ? '<span class="lab">Special price for you</span>' : '') + '</div>'
    + (p.customUnit == null && tiers.length > 1 ? '<div class="box"><small>Bulk prices' + (p.sizePrice ? ' per ' + esc(p.rateLabel) : '') + '</small><table class="slabs num">' + tiers.map((t) => '<tr><td>' + t.min.toLocaleString('en-IN') + '+ ' + esc(p.unitLabel || 'pcs') + '</td><td>' + money(t.price) + '</td></tr>').join('') + '</table></div>' : '')
    + '<div class="box" style="max-width:220px"><small>Minimum order</small>' + (p.minQty || 1) + ' ' + esc((p.minQty || 1) === 1 ? (p.unitLabel || 'pcs').replace(/s$/, '') : (p.unitLabel || 'pcs')) + '</div>'
    + (function(){const sp=[['Size',sizeLabel(p)],['Material',p.material],['Weight',p.weight],['Packaging',p.packaging],['Pieces per carton',p.piecesPerCarton?String(p.piecesPerCarton):'']].filter(x=>x[1]);return sp.length?'<div class="box"><small>Specifications</small><table class="slabs">'+sp.map(x=>'<tr><td class="muted">'+esc(x[0])+'</td><td style="text-align:right;font-weight:600">'+esc(x[1])+'</td></tr>').join('')+'</table></div>':'';})()
    + variantTable(p)
    + sizeBox(p)
    + (opts.length && l && !locked() ? opts.map((o) => '<div><div class="cat" style="margin-bottom:6px">' + esc(o.name) + '</div><div class="vchips">' + o.values.map((v) => '<button class="' + (((l.selections || {})[o.name] || o.values[0].label) === v.label ? 'on' : '') + '" onclick="setVariant(\'' + p.id + '\',' + esc(JSON.stringify(o.name)) + ',' + esc(JSON.stringify(v.label)) + ')">' + esc(v.label) + (Number(v.add) ? ' <span class="muted">+' + money(v.add) + '</span>' : '') + '</button>').join('') + '</div></div>').join('')
      : opts.length ? opts.map((o) => '<div><div class="cat" style="margin-bottom:6px">' + esc(o.name) + '</div><div class="muted" style="font-size:13.5px">' + o.values.map((v) => esc(v.label)).join(' · ') + '</div></div>').join('') : '')
    + (p.short || p.description ? '<div class="desc">' + esc(p.description || p.short) + '</div>' : '')
    + ((p.highlights || []).length ? '<ul class="desc" style="margin:0;padding-left:18px">' + p.highlights.map((h) => '<li>' + esc(h) + '</li>').join('') + '</ul>' : '')
    + '<div class="ask"><b>Questions about this product?</b><p>Chat with us on WhatsApp — the product comes along, so we know exactly what you mean.</p><div style="display:flex;gap:8px;flex-wrap:wrap">'
    + (V.whatsapp ? '<a class="b ok" style="text-decoration:none" target="_blank" rel="noopener" href="https://wa.me/' + esc(V.whatsapp) + '?text=' + encodeURIComponent(waText) + '">' + I.wa + ' Ask on WhatsApp</a>' : '')
    + '<button class="b" onclick="copyText(\'' + esc(link) + '\',\'Product link copied\')">Copy product link</button></div></div>'
    + '</div></div>';
  const foot = [];
  const act = actions(p, true);
  if (act) foot.push('<div class="acts" style="padding:0">' + act + '</div>');
  if (ALLOW_CLIENT_LOGO && !approved()) foot.push('<button class="b grow" style="width:100%;margin-top:8px" onclick="openEditor(\'' + p.id + '\')">' + I.palette + ' ' + (l && l.mockupStatus === 'client_design' ? 'Edit my design' : 'Try your logo') + '</button>');
  if (l && l.mockupStatus === 'client_design') foot.push('<div class="note" style="margin-top:8px">Design sent — our team is checking it.</div>');
  if (l && l.brandingNote) foot.push('<div class="note" style="margin-top:8px">' + I.edit.replace('<svg', '<svg width="13" height="13"') + ' “' + esc(l.brandingNote) + '”</div>');
  $('productFoot').innerHTML = foot.join('');
  $('productFoot').style.display = foot.length ? '' : 'none';
}

// ---------- shortlist sheet & direct logo upload ----------
function openSheet() { ui.sheetMode = 'shortlist'; renderSheet(); $('sheetBack').classList.add('open'); }
function openUploadSheet() { ui.sheetMode = 'upload'; renderUploadSheet(); $('sheetBack').classList.add('open'); }
function closeSheet() { ui.sheetMode = null; $('sheetBack').classList.remove('open'); }
function renderUploadSheet() {
  const logos = sc.clientLogos || [];
  $('sheetHead').innerHTML = '<span>Upload brand logo & reference files</span>';
  $('sheetBody').innerHTML = '<div style="padding:4px 0 12px"><div class="muted" style="font-size:13px;margin-bottom:10px">Upload your PNG/SVG/PDF logo, PO, or artwork directly. Every file reaches ' + esc(V.name) + ' right away.</div>'
    + '<label class="b" style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;margin-bottom:10px">' + I.clip + ' <span id="upLogoLbl">Choose files (max 10 MB each)</span><input id="upLogoFiles" type="file" multiple hidden accept=".pdf,.png,.jpg,.jpeg,.webp,.zip,.ai,.cdr,.eps,.psd,.svg" onchange="$(\'upLogoLbl\').textContent=[...this.files].map(f=>f.name).join(\', \')||\'Choose files\'"></label>'
    + '<div style="margin:8px 0"><div style="font-weight:600;font-size:13px;margin-bottom:6px">Is this final for Owner confirmation?</div>'
    + '<label style="display:flex;align-items:center;gap:8px;font-size:13px;margin-bottom:4px;cursor:pointer"><input type="radio" name="upFinalOwner" value="true" checked> <span><b>Yes, final for Owner</b> — confirm & lock logo</span></label>'
    + '<label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer"><input type="radio" name="upFinalOwner" value="false"> <span><b>Draft / proceed ahead</b> — continue production without final lock</span></label></div>'
    + '<textarea id="upLogoNote" rows="2" placeholder="Note about print size, placement, Pantone colour… (optional)"></textarea>'
    + (logos.length ? '<div style="margin-top:12px"><small class="cat">Previously uploaded files</small><div class="files" style="margin-top:6px">' + logos.map((f) => '<a href="' + esc(img(f.url)) + '" target="_blank" rel="noopener">' + I.clip.replace('<svg', '<svg width="13" height="13"') + esc(f.name) + (f.finalForOwner ? ' · FINAL' : ' · Draft') + '</a>').join('') + '</div></div>' : '')
    + '</div>';
  $('sheetFoot').innerHTML = '<div class="fbtns" style="margin-top:0"><button class="b" onclick="closeSheet()">Cancel</button><button class="b brand grow" id="btnUploadLogoNow" onclick="submitLogoUpload()">Upload & Notify ' + esc(V.name) + '</button></div>';
}
async function submitLogoUpload() {
  const input = $('upLogoFiles');
  const picked = [...(input?.files || [])].slice(0, 6);
  if (!picked.length) { toast('Please select at least one file.'); return; }
  const btn = $('btnUploadLogoNow');
  btn.disabled = true; btn.textContent = 'Uploading…';
  try {
    const files = [];
    for (const f of picked) files.push(await upload(f));
    const finalVal = document.querySelector('input[name="upFinalOwner"]:checked')?.value === 'true';
    const note = ($('upLogoNote')?.value || '').trim();
    const ok = await patch({ clientLogoUpload: { files, finalForOwner: finalVal, note, name: sc.approvedBy || sc.clientName || 'Client' } }, finalVal ? 'Final logo sent to Owner!' : 'Draft files uploaded & sent into process!');
    if (ok) closeSheet();
  } catch (e) { toast(e.message || 'Upload failed'); } finally { if ($('btnUploadLogoNow')) btn.disabled = false; }
}
function waLink(text) { return V.whatsapp ? 'https://wa.me/' + V.whatsapp + '?text=' + encodeURIComponent(text) : ''; }
function shortlistText() {
  const s = sc.quoteSummary || {};
  const lines = (sc.shortlist || []).map((l, i) => (i + 1) + '. ' + l.productName + ' × ' + l.qty + ' @ ' + money(l.unit));
  const pcs = (sc.shortlist || []).reduce((a, l) => a + (Number(l.qty) || 0), 0);
  return 'Hi ' + (V.contactName || V.name) + ', here is our shortlist' + (sc.company ? ' for ' + sc.company : '') + ' (' + (sc.shortlist || []).length + ' products):\n\n' + lines.join('\n')
    + '\n\nTotal: ' + pcs + ' pcs · ' + money(s.subtotal) + ' + ' + taxName + ' (' + money(s.total) + ')\n\nPlease share the final quote.\n' + location.origin + location.pathname;
}
function renderSheet() {
  const s = sc.quoteSummary || {};
  const lines = sc.shortlist || [];
  const pcs = lines.reduce((a, l) => a + (Number(l.qty) || 0), 0);
  const nProducts = new Set(lines.map((l) => l.productId)).size;
  $('sheetHead').innerHTML = 'Your shortlist <span class="muted" style="font-weight:500;font-size:13.5px">· ' + nProducts + ' product' + (nProducts === 1 ? '' : 's') + ' · ' + pcs.toLocaleString('en-IN') + ' pcs</span>';
  $('sheetBody').innerHTML = lines.map((l) => '<div class="li">' + (l.productImage ? '<img src="' + esc(img(l.productImage)) + '" alt="">' : '<span class="thumb"></span>') + '<div class="tx"><b>' + esc(l.productName) + '</b><span class="num">' + money(l.unit) + ' each · ' + money(l.total) + '</span></div>'
    + '<div class="step"><button aria-label="Decrease quantity" onclick="bump(\'' + esc(keyOf(l)) + '\',-1)">−</button><input type="number" data-qty="' + esc(keyOf(l)) + '" value="' + l.qty + '" onchange="setQty(\'' + esc(keyOf(l)) + '\',this.value)"><button aria-label="Increase quantity" onclick="bump(\'' + esc(keyOf(l)) + '\',1)">+</button></div>'
    + '<button class="x" title="Remove" aria-label="Remove ' + esc(l.productName) + '" onclick="removeLine(\'' + esc(keyOf(l)) + '\')">' + I.x + '</button></div>').join('')
    + '<div class="sum num"><div><span>Subtotal</span><span>' + money(s.subtotal) + '</span></div>' + (s.discount ? '<div><span>Discount</span><span>− ' + money(s.discount) + '</span></div>' : '') + (s.charges ? '<div><span>' + esc(s.chargesLabel || 'Delivery') + '</span><span>' + money(s.charges) + '</span></div>' : '')
    + (s.taxes || []).map((t) => '<div><span>' + esc(t.label) + '</span><span>' + money(t.amount) + '</span></div>').join('') + '<div class="tot"><span>Estimated total</span><span>' + money(s.total) + '</span></div><div class="muted" style="font-size:12.5px">Final prices come in your quote.</div></div>'
    + '<div style="padding:0 18px 16px"><textarea id="sheetMsg" rows="2" placeholder="Anything we should know? Delivery date, logo, budget… (optional)">' + esc(sc.clientMessage || '') + '</textarea></div>';
  const sent = sc.shortlistSubmittedAt;
  $('sheetFoot').innerHTML = (sent ? '<div class="muted" style="font-size:13px;margin-bottom:8px">' + I.check.replace('<svg', '<svg width="13" height="13"') + ' Request sent on ' + day(sent) + '. Changes you make are seen right away.</div>' : '')
    + '<div class="fbtns" style="margin-top:0"><button class="b brand grow" onclick="sendShortlist()">' + (sent ? 'Send again' : 'Send to ' + esc(V.name)) + '</button>'
    + (V.whatsapp ? '<a class="b grow" style="text-decoration:none" target="_blank" rel="noopener" href="' + esc(waLink(shortlistText())) + '">' + I.wa + ' Send on WhatsApp</a>' : '') + '</div>';
}
async function sendShortlist() {
  const msg = ($('sheetMsg') || {}).value || '';
  if (await patch({ submitShortlist: true, clientMessage: msg.trim() }, 'Sent! ' + V.name + ' has been notified and will share your quote.')) renderSheet();
}

// ---------- quote / order ----------
function openQuote() { renderQuote(); $('quoteBack').classList.add('open'); }
function closeQuote() { $('quoteBack').classList.remove('open'); }
function printQuote() { document.body.classList.add('printing'); window.print(); setTimeout(() => document.body.classList.remove('printing'), 400); }
function renderQuote() {
  const s = sc.quoteSummary || {};
  const c = sc.client || {};
  const head = approved() ? 'Your order' : 'Your quote';
  const invUrl = invoiceDownloadUrl(liveInvoices[0]?.id);
  $('quoteHead').innerHTML = '<span>' + head + '</span><span class="sp"></span>'
    + '<a class="ghost" style="text-decoration:none" href="' + esc(invUrl) + '" target="_blank" rel="noopener">' + I.file.replace('<svg', '<svg width="14" height="14" style="vertical-align:-2px"') + (liveInvoices.length ? ' Invoice PDF' : ' Print / Invoice') + '</a>'
    + '<button class="ghost" onclick="printQuote()">' + I.print.replace('<svg', '<svg width="14" height="14" style="vertical-align:-2px"') + ' Quote PDF</button>';
  const logo = V.logo ? '<span class="mark"><img src="' + esc(img(V.logo)) + '" alt=""></span>' : '<span class="mark">' + esc(V.initials) + '</span>';
  $('quoteBody').innerHTML = '<div class="doc"><div class="doc-h"><div class="doc-v">' + logo + '<div><b>' + esc(V.name) + '</b><div class="muted" style="font-size:12.5px">' + [V.phone, V.email].filter(Boolean).map(esc).join(' · ') + '</div>' + (V.gstin ? '<div class="muted" style="font-size:12.5px">GSTIN ' + esc(V.gstin) + '</div>' : '') + '</div></div>'
    + '<div class="doc-t"><b>Quotation</b><div>' + esc(sc.number || '') + ' · v' + (sc.quoteVersion || 1) + '</div><div>Date ' + day(sc.quoteSentAt || sc.updatedAt || sc.createdAt) + '</div>' + (sc.quoteValidUntil ? '<div' + (sc.quoteExpired && !approved() ? ' style="color:var(--bad)"' : '') + '>Valid till ' + day(sc.quoteValidUntil) + '</div>' : '') + '</div></div>'
    + '<div class="doc-p"><div><small>Prepared for</small><div><b>' + esc(sc.company || sc.clientName) + '</b></div>' + (sc.company && sc.clientName ? '<div>Attn: ' + esc(sc.clientName) + '</div>' : '') + (c.address ? '<div>' + esc(c.address) + '</div>' : '') + (c.contact ? '<div>Ph: ' + esc(c.contact) + '</div>' : '') + (c.gstin ? '<div><b>GSTIN: ' + esc(c.gstin) + '</b></div>' : '') + (c.state ? '<div>State: ' + esc(c.state) + '</div>' : '') + '</div>'
    + (approved() ? '<span class="stamp">' + I.ccheck.replace('<svg', '<svg width="15" height="15"') + ' Approved' + (sc.approvedBy ? ' by ' + esc(sc.approvedBy) : '') + (sc.approvedAt ? ' on ' + day(sc.approvedAt) : '') + (sc.poNumber ? ' · PO ' + esc(sc.poNumber) : '') + '</span>' : '') + '</div>'
    + '<table class="qt num"><thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead><tbody>'
    + (sc.shortlist || []).map((l, i) => { const p = products().find((x) => x.id === l.productId) || {}; const sel = Object.entries(l.selections || {}).map(([k, v]) => k + ': ' + v).join(' · '); return '<tr><td>' + (i + 1) + '</td><td><div class="it">' + (l.productImage ? '<img src="' + esc(img(l.productImage)) + '" alt="">' : '<span class="thumb"></span>') + '<div><b>' + esc(l.productName) + '</b>' + (p.sku ? '<small>' + esc(p.sku) + '</small>' : '') + (sel ? '<small>' + esc(sel) + '</small>' : '') + (l.brandingNote ? '<small><i>“' + esc(l.brandingNote) + '”</i></small>' : '') + '</div></div></td><td class="r">' + l.qty + '</td><td class="r">' + money(l.unit) + '</td><td class="r">' + money(l.total) + '</td></tr>'; }).join('')
    + '</tbody></table><div class="tots num"><div><span>Subtotal</span><span>' + money(s.subtotal) + '</span></div>' + (s.discount ? '<div><span>Discount</span><span>− ' + money(s.discount) + '</span></div>' : '') + (s.charges ? '<div><span>' + esc(s.chargesLabel || 'Delivery') + '</span><span>' + money(s.charges) + '</span></div>' : '')
    + (s.taxes || []).map((t) => '<div><span>' + esc(t.label) + '</span><span>' + money(t.amount) + '</span></div>').join('') + (s.roundOff ? '<div><span>Round off</span><span>' + (s.roundOff > 0 ? '+ ' : '− ') + money(Math.abs(s.roundOff)) + '</span></div>' : '')
    + '<div class="g"><span>Total</span><span>' + money(s.total) + '</span></div></div>' + (s.inWords ? '<div class="words">' + esc(s.inWords) + '</div>' : '')
    + (sc.quoteTerms ? '<div class="terms"><small class="cat">Terms</small>\n' + esc(sc.quoteTerms) + '</div>' : '')
    + ((sc.approvalFiles || []).length ? '<div class="terms no-print"><small class="cat">Your files</small><div class="files">' + sc.approvalFiles.map((f) => '<a href="' + esc(img(f.url)) + '" target="_blank" rel="noopener">' + I.clip.replace('<svg', '<svg width="13" height="13"') + esc(f.name) + '</a>').join('') + '</div></div>' : '')
    + '</div>';
  renderQuoteFoot();
}
let quoteMode = '';
function renderQuoteFoot() {
  const f = $('quoteFoot');
  if (approved()) {
    f.innerHTML = (toPay() && !sc.pay.claim ? '<button class="b ok" style="width:100%;margin-bottom:12px" onclick="openPay()">Pay ' + money(sc.pay.balance) + ' by UPI</button>' : '') + '<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:200px"><b>Send your PO or logo</b><div class="muted" style="font-size:12.5px">PO, logo or artwork · PDF, JPG, PNG, AI, CDR, EPS, SVG or ZIP · up to 10 MB each</div></div>'
      + '<label class="b" style="cursor:pointer">' + I.clip + ' Attach files<input type="file" multiple hidden accept=".pdf,.png,.jpg,.jpeg,.webp,.zip,.ai,.cdr,.eps,.psd,.svg" onchange="sendFiles(this)"></label></div>';
    return;
  }
  if (!quoteOpen()) { f.innerHTML = '<div class="muted" style="font-size:13px">This is a draft. ' + esc(V.name) + ' will send you the final quote.</div>'; return; }
  if (sc.quoteExpired || quoteMode === 'changes') {
    f.innerHTML = '<b>' + (sc.quoteExpired ? 'This quote has expired' : 'What should we change?') + '</b><textarea id="chgMsg" rows="2" style="margin-top:8px" placeholder="' + (sc.quoteExpired ? 'Ask for a fresh quote — any changes?' : 'Quantities, products, delivery date…') + '"></textarea><div class="fbtns"><button class="b brand grow" onclick="askChanges()">' + (sc.quoteExpired ? 'Ask for a fresh quote' : 'Send request') + '</button>' + (sc.quoteExpired ? '' : '<button class="b" onclick="quoteMode=\'\';renderQuoteFoot()">Back</button>') + '</div>';
    return;
  }
  f.innerHTML = '<div class="row2"><input class="in" id="cname" placeholder="Your name" value="' + esc(sc.approvedBy || sc.clientName || '') + '"><input class="in" id="po" placeholder="PO number (optional)" value="' + esc(sc.poNumber || '') + '"></div>'
    + '<textarea id="apNote" rows="1" style="margin-top:10px" placeholder="Note for us — delivery address, timing… (optional)">' + esc(sc.approvalNote || '') + '</textarea>'
    + '<label class="muted" style="display:flex;gap:8px;align-items:center;font-size:13px;margin-top:8px;cursor:pointer">' + I.clip.replace('<svg', '<svg width="15" height="15"') + ' <span id="apFilesLbl">Attach PO / logo (optional)</span><input id="apfiles" type="file" multiple hidden accept=".pdf,.png,.jpg,.jpeg,.webp,.zip,.ai,.cdr,.eps,.psd,.svg" onchange="$(\'apFilesLbl\').textContent=[...this.files].map(f=>f.name).join(\', \')||\'Attach PO / logo (optional)\'"></label>'
    + '<div class="fbtns"><button class="b ok grow" id="apBtn" onclick="approveQuote()">' + I.check + ' Approve quote · ' + money((sc.quoteSummary || {}).total) + '</button><button class="b" onclick="quoteMode=\'changes\';renderQuoteFoot()">Ask for changes</button></div>';
}
async function approveQuote() {
  // We already know who the client is: they don't have to type their name again.
  const name = ($('cname').value || '').trim() || sc.clientName || sc.company || '';
  if (!name) { toast('Please add your name to approve.'); $('cname').focus(); return; }
  const btn = $('apBtn'); btn.disabled = true; btn.textContent = 'Approving…';
  try {
    const files = [...(sc.approvalFiles || [])];
    for (const f of [...($('apfiles').files || [])].slice(0, 5)) files.push(await upload(f));
    const ok = await patch({ quoteStatus: 'approved', poNumber: $('po').value.trim(), approvedBy: name, approvalNote: $('apNote').value.trim(), approvalFiles: files }, 'Quote approved — thank you!');
    if (ok) { renderQuote(); if (toPay()) openPay(); }
  } catch (e) { toast(e.message); } finally { if ($('apBtn')) { btn.disabled = false; } }
}
// ---------- pay by UPI QR ----------
let payAgain = false; // show the QR again after "I have paid"
function openPay() { payAgain = false; renderPay(); $('payBack').classList.add('open'); }
function closePay() { $('payBack').classList.remove('open'); }
let paySig = '';
function renderPay() {
  const p = sc.pay || {};
  // Redraw only when something changed, so a half-typed reference isn't lost.
  const sig = JSON.stringify([p.balance, p.link, p.claim, payAgain]);
  if (sig === paySig && $('payBody').innerHTML) return;
  paySig = sig;
  if (!toPay()) { $('payBody').innerHTML = '<div class="pay"><h3>' + (p.balance ? 'Payment is not open right now' : 'Payment received') + '</h3><p class="muted">' + (p.balance ? 'Please contact ' + esc(V.name) + '.' : 'Thank you! Nothing is left to pay.') + '</p></div>'; return; }
  if (p.claim && !payAgain) {
    $('payBody').innerHTML = '<div class="pay"><h3>We are checking your payment</h3><p class="muted">You told us you paid <b>' + money(p.claim.amount) + '</b>' + (p.claim.ref ? ' (ref ' + esc(p.claim.ref) + ')' : '') + '. ' + esc(V.name) + ' will confirm it here.</p><button class="b" onclick="payAgain=true;renderPay()">Show the QR again</button></div>';
    return;
  }
  $('payBody').innerHTML = '<div class="pay"><small class="muted">Order ' + esc(sc.number || '') + '</small><div class="amt num">' + money(p.balance) + '</div>'
    + (p.received ? '<div class="muted">' + money(p.received) + ' already received</div>' : '')
    + '<img class="qr" src="' + esc(ORIGIN + p.qr) + '" alt="UPI QR to pay ' + esc(money(p.balance)) + '">'
    + '<p>Scan with any UPI app. The amount is filled in for you.</p>'
    + '<a class="b brand upi" href="' + esc(p.link) + '">Pay with a UPI app on this phone</a>'
    + '<div class="muted" style="font-size:12.5px">Paying to <b>' + esc(p.payee) + '</b> · ' + esc(p.upiId) + ' <button class="link" onclick="copyText(\'' + esc(p.upiId) + '\',\'UPI ID copied\')">Copy</button></div>'
    + '<div class="done"><input class="in" id="payRef" inputmode="numeric" maxlength="40" placeholder="UPI reference number (optional)"><button class="b ok" id="paidBtn" onclick="sayPaid()">I have paid</button></div>'
    + '<p class="muted" style="font-size:12.5px">Tap “I have paid” only after your UPI app shows success.</p></div>';
}
async function sayPaid() {
  const btn = $('paidBtn'); btn.disabled = true;
  if (await patch({ paymentClaim: { ref: ($('payRef').value || '').trim() } }, 'Thank you! We will confirm your payment.')) { payAgain = false; renderPay(); } else if ($('paidBtn')) $('paidBtn').disabled = false;
}
async function askChanges() {
  const m = ($('chgMsg').value || '').trim();
  if (!m) { toast('Please tell us what to change.'); return; }
  if (await patch({ quoteStatus: 'changes_requested', clientMessage: m }, 'Request sent — we will update your quote.')) { quoteMode = ''; closeQuote(); }
}
async function sendFiles(input) {
  const list = [...(input.files || [])].slice(0, 5); if (!list.length) return;
  toast('Uploading…');
  try {
    const files = []; for (const f of list) files.push(await upload(f));
    if (await patch({ clientRequest: { files, name: sc.approvedBy || sc.clientName } }, 'Sent — ' + V.name + ' has your files.')) renderQuote();
  } catch (e) { toast(e.message); }
  input.value = '';
}

// ---------- mockups ----------
function openMockups() { renderMockups(); $('mockBack').classList.add('open'); }
function closeMockups() { $('mockBack').classList.remove('open'); }
function renderMockups() {
  const mk = (sc.shortlist || []).filter((l, i, all) => l.mockupUrl && all.findIndex((x) => x.productId === l.productId && x.mockupUrl === l.mockupUrl) === i);
  const chip = (l) => (l.mockupStatus === 'approved' ? '<span class="mstat ok">Approved</span>' : l.mockupStatus === 'changes' ? '<span class="mstat chg">Changes requested</span>' : l.mockupStatus === 'client_design' ? '<span class="mstat mine">Your design · our team is checking it</span>' : '<span class="mstat wait">Waiting for your approval</span>');
  $('mockBody').innerHTML = '<div class="mk">' + mk.map((l) => '<div class="card"><a class="ph" href="' + esc(img(l.mockupUrl)) + '" target="_blank" rel="noopener" title="See the mockup bigger"><img src="' + esc(img(l.mockupUrl)) + '" alt=""></a><div class="cb"><b style="font-size:14.5px">' + esc(l.productName) + '</b>' + chip(l)
    + (l.brandingNote ? '<div class="note">“' + esc(l.brandingNote) + '”</div>' : '') + (l.mockupFeedback ? '<div class="note">Your note: ' + esc(l.mockupFeedback) + '</div>' : '')
    + (l.mockupStatus === 'pending' ? '<div id="mkc-' + l.lineIndex + '"></div><div class="acts"><button class="b ok grow" onclick="decideMockup(\'' + l.lineIndex + '\',\'approved\')">' + I.check + ' Approve</button><button class="b" onclick="askMockupChange(\'' + l.lineIndex + '\')">Ask for changes</button></div>' : '')
    + '</div></div>').join('') + '</div>';
}
function askMockupChange(pid) {
  $('mkc-' + pid).innerHTML = '<textarea id="mkn-' + pid + '" rows="2" placeholder="What should we change?"></textarea><button class="b brand" style="width:100%;margin-top:6px" onclick="decideMockup(\'' + pid + '\',\'changes\')">Send</button>';
  $('mkn-' + pid).focus();
}
async function decideMockup(pid, st) {
  const line = (sc.shortlist || []).find((l) => l.lineIndex === Number(pid)) || {};
  const note = st === 'changes' ? (($('mkn-' + pid) || {}).value || '').trim() : '';
  if (st === 'changes' && !note) { toast('Please tell us what to change.'); return; }
  if (await patch({ mockupDecision: { productId: line.productId, mockupUrl: line.mockupUrl, status: st, note } }, st === 'approved' ? 'Mockup approved — thank you!' : "Thanks — we'll update the mockup.")) renderMockups();
}

// ---------- page ----------
function render() {
  renderHead(); renderBanners(); renderTools(); renderGrid(); renderBar();
  if (ui.open && $('productBack').classList.contains('open')) renderProduct();
  if ($('quoteBack').classList.contains('open')) renderQuote();
  if ($('payBack').classList.contains('open')) renderPay();
  if ($('mockBack').classList.contains('open')) renderMockups();
  if ($('sheetBack').classList.contains('open')) {
    if (ui.sheetMode === 'upload') renderUploadSheet();
    else if ((sc.shortlist || []).length && !locked()) renderSheet();
    else closeSheet();
  }
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeProduct(); closeSheet(); closeQuote(); closePay(); closeMockups(); if (typeof closeEditor === 'function') closeEditor(); } });
document.querySelectorAll('.back').forEach((b) => b.addEventListener('click', (e) => { if (e.target === b) { b.classList.remove('open'); if (b.id === 'productBack') closeProduct(); } }));
render();
const m = location.hash.match(/^#p=([\w-]+)/);
if (m && products().some((p) => p.id === m[1])) openProduct(m[1]);

// Time spent on the link (sent every 20 s while the tab is visible; the team's own visits are not counted).
if (!BOOT.team) {
  let t0 = document.visibilityState === 'visible' ? Date.now() : 0; let acc = 0;
  const tick = () => { if (t0) { acc += (Date.now() - t0) / 1000; t0 = Date.now(); } };
  const flush = () => { tick(); const s = Math.min(60, Math.round(acc)); if (s >= 1) { acc = 0; const body = JSON.stringify({ addSeconds: s }); if (navigator.sendBeacon && document.visibilityState === 'hidden') { fetch('/api/showcases/' + encodeURIComponent(sc.slug), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {}); } else { fetch('/api/showcases/' + encodeURIComponent(sc.slug), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body }).catch(() => {}); } } };
  setInterval(flush, 20000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') t0 = Date.now(); else { flush(); t0 = 0; } });
}

// ---------- logo mockup editor (unchanged from the old page) ----------
function openEditor(pid) {
  const p = (sc.products||[]).find(x=>x.id===pid);
  if (!p) return;
  const existing = (sc.shortlist||[]).find(x=>x.productId===pid) || {};
  ed.product = p;
  ed.bgImg = null;
  const pl = existing.mockupPlacement || {};
  ed.x = typeof pl.x === 'number' ? pl.x : 0.5;
  ed.y = typeof pl.y === 'number' ? pl.y : 0.5;
  ed.scale = typeof pl.scale === 'number' ? pl.scale : 0.28;
  ed.rot = typeof pl.rotation === 'number' ? pl.rotation : 0;
  ed.alpha = typeof pl.opacity === 'number' ? pl.opacity : 0.95;
  ed.blend = pl.blend || 'source-over';
  document.getElementById('mTitle').textContent = p.name;
  document.getElementById('rngScale').value = Math.round(ed.scale * 100);
  document.getElementById('rngRot').value = Math.round(ed.rot);
  document.getElementById('rngAlpha').value = Math.round(ed.alpha * 100);
  document.getElementById('selBlend').value = ed.blend;
  document.getElementById('txtBrandNote').value = existing.brandingNote || '';
  document.getElementById('mockupModal').classList.add('open');

  const rawImg = (p.images && p.images[0]) ? p.images[0] : '';
  if (rawImg) {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => { ed.bgImg = im; redrawCanvas(); };
    im.onerror = () => redrawCanvas();
    im.src = rawImg.startsWith('http') ? rawImg : ORIGIN + rawImg;
  } else {
    redrawCanvas();
  }
  updateLabels();
}
function closeEditor() {
  document.getElementById('mockupModal').classList.remove('open');
}
function handleLogoFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const im = new Image();
    im.onload = () => {
      ed.logoImg = im;
      buildCleanLogo();
      redrawCanvas();
    };
    im.src = reader.result;
  };
  reader.readAsDataURL(file);
}
function buildCleanLogo() {
  if (!ed.logoImg) { ed.cleanLogoCanvas = null; return; }
  const c = document.createElement('canvas');
  c.width = ed.logoImg.naturalWidth || 400;
  c.height = ed.logoImg.naturalHeight || 400;
  const x = c.getContext('2d');
  x.drawImage(ed.logoImg, 0, 0);
  if (document.getElementById('chkStripWhite').checked) {
    const imgData = x.getImageData(0, 0, c.width, c.height);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] > 235 && d[i+1] > 235 && d[i+2] > 235) d[i+3] = 0;
    }
    x.putImageData(imgData, 0, 0);
  }
  ed.cleanLogoCanvas = c;
}
function updateLabels() {
  document.getElementById('lblScale').textContent = Math.round(ed.scale * 100) + '%';
  document.getElementById('lblRot').textContent = Math.round(ed.rot) + '°';
  document.getElementById('lblAlpha').textContent = Math.round(ed.alpha * 100) + '%';
}
function updateLogoCtrl() {
  ed.scale = Number(document.getElementById('rngScale').value) / 100;
  ed.rot = Number(document.getElementById('rngRot').value);
  ed.alpha = Number(document.getElementById('rngAlpha').value) / 100;
  ed.blend = document.getElementById('selBlend').value;
  updateLabels();
  redrawCanvas();
}
function resetLogoPos() {
  ed.x = 0.5; ed.y = 0.5; ed.rot = 0;
  document.getElementById('rngRot').value = 0;
  updateLabels();
  redrawCanvas();
}
function redrawCanvas(forExport = false) {
  if (ed.logoImg && document.getElementById('chkStripWhite').checked !== !!ed._lastStrip) {
    ed._lastStrip = document.getElementById('chkStripWhite').checked;
    buildCleanLogo();
  }
  const c = document.getElementById('mockCanvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#f3eef0';
  ctx.fillRect(0, 0, c.width, c.height);
  if (ed.bgImg) {
    const ratio = Math.min(c.width / ed.bgImg.width, c.height / ed.bgImg.height);
    const dw = ed.bgImg.width * ratio;
    const dh = ed.bgImg.height * ratio;
    ctx.drawImage(ed.bgImg, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
  }
  const src = ed.cleanLogoCanvas || ed.logoImg;
  const cx = ed.x * c.width;
  const cy = ed.y * c.height;
  const targetW = c.width * ed.scale;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((ed.rot * Math.PI) / 180);
  ctx.globalAlpha = ed.alpha;
  ctx.globalCompositeOperation = ed.blend;
  if (src) {
    const ar = (src.height || 1) / (src.width || 1);
    const lw = targetW;
    const lh = targetW * ar;
    ctx.drawImage(src, -lw / 2, -lh / 2, lw, lh);
    if (!forExport) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 0.85;
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = '#6b1d2f';
      ctx.lineWidth = 2;
      ctx.strokeRect(-lw / 2, -lh / 2, lw, lh);
    }
  } else if (!forExport) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = 'rgba(107,29,47,0.12)';
    ctx.strokeStyle = '#6b1d2f';
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 2;
    ctx.fillRect(-targetW / 2, -55, targetW, 110);
    ctx.strokeRect(-targetW / 2, -55, targetW, 110);
    ctx.fillStyle = '#6b1d2f';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('YOUR LOGO HERE', 0, 7);
  }
  ctx.restore();
}

const canvasEl = document.getElementById('mockCanvas');
function canvasPt(ev) {
  const r = canvasEl.getBoundingClientRect();
  const pt = ev.touches ? ev.touches[0] : ev;
  return { x: (pt.clientX - r.left) / r.width, y: (pt.clientY - r.top) / r.height };
}
canvasEl.addEventListener('pointerdown', (e) => {
  const p = canvasPt(e);
  ed.dragging = true; ed.dx = p.x - ed.x; ed.dy = p.y - ed.y;
  canvasEl.setPointerCapture(e.pointerId);
});
canvasEl.addEventListener('pointermove', (e) => {
  if (!ed.dragging) return;
  const p = canvasPt(e);
  ed.x = Math.max(0.05, Math.min(0.95, p.x - ed.dx));
  ed.y = Math.max(0.05, Math.min(0.95, p.y - ed.dy));
  redrawCanvas();
});
canvasEl.addEventListener('pointerup', () => { ed.dragging = false; });

async function saveClientMockup() {
  if (!ed.logoImg) { toast('Please upload your logo image first.'); return; }
  const btn = document.getElementById('btnSaveMockup');
  btn.disabled = true; btn.textContent = 'Saving mockup…';
  try {
    redrawCanvas(true);
    const blob = await new Promise((res) => canvasEl.toBlob(res, 'image/png'));
    redrawCanvas(false);
    if (!blob) throw new Error('Could not export canvas image.');
    const method = document.getElementById('selMethod')?.value || '';
    const noteText = document.getElementById('txtBrandNote').value.trim();
    const finalForOwner = document.getElementById('selFinalOwner')?.value !== 'false';
    const combinedNote = [method, noteText].filter(Boolean).join(' · ');
    const fd = new FormData();
    fd.append('file', blob, 'client-mockup.png');
    fd.append('productId', ed.product.id);
    fd.append('brandingNote', combinedNote);
    fd.append('finalForOwner', String(finalForOwner));
    fd.append('clientName', sc.approvedBy || sc.clientName || 'Client');
    fd.append('placement', JSON.stringify({ x: ed.x, y: ed.y, scale: ed.scale, rotation: ed.rot, opacity: ed.alpha, blend: ed.blend }));
    const r = await fetch('/api/showcases/' + encodeURIComponent(sc.slug) + '/mockup', { method: 'POST', body: fd });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Failed to save mockup');
    sc = data.showcase;
    closeEditor();
    render();
    toast(finalForOwner ? 'Final mockup sent for Owner confirmation!' : 'Mockup saved in draft — sent ahead into process!');
  } catch (err) {
    toast(err.message || 'Could not save mockup');
  } finally {
    btn.disabled = false; btn.textContent = 'Save Mockup to Proposal';
  }
}

// ---------- real-time two-way sync (Socket.io + 4s lightweight fallback) ----------
let _lastSyncSig = '';
async function refreshLiveShowcase() {
  if (busy || document.visibilityState === 'hidden') return;
  try {
    const r = await fetch('/api/showcases/' + encodeURIComponent(sc.slug) + '/live');
    if (!r.ok) return;
    const d = await r.json();
    if (!d?.showcase) return;
    const sig = JSON.stringify([d.showcase.updatedAt, d.showcase.quoteStatus, d.showcase.quoteVersion, d.showcase.discountPct, d.showcase.discountAmount, d.showcase.charges, d.showcase.productIds, d.showcase.customPrices, d.showcase.pay, d.invoices]);
    if (sig !== _lastSyncSig) {
      _lastSyncSig = sig;
      sc = d.showcase;
      liveInvoices = d.invoices || [];
      render();
    }
  } catch {}
}
refreshLiveShowcase();
try {
  if (typeof io === 'function') {
    const sock = io(ORIGIN, { transports: ['websocket', 'polling'] });
    sock.on('connect', () => sock.emit('watch:showcase', sc.slug));
    sock.on('showcase:updated', (payload) => {
      if (payload?.showcase && payload.showcase.slug === sc.slug) {
        sc = payload.showcase;
        if (Array.isArray(payload.invoices)) liveInvoices = payload.invoices;
        render();
      } else {
        refreshLiveShowcase();
      }
    });
  }
} catch {}
setInterval(() => { refreshLiveShowcase(); }, 4000);


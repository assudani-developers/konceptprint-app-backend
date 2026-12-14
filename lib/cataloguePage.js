// Public catalogue links (/c/:slug): a branded product list a client can browse and send an enquiry from.
import { Router } from 'express';
import { col, getSettings, insert, update, code, slugify } from './db.js';
import { withMeta, isHiddenWhenOut, readyNote } from '../routes/catalog.js';
import { rateLimit } from './rateLimit.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const str = (v, n = 300) => String(v ?? '').trim().slice(0, n);

export function linkProductsFor(l) {
  return col('products').filter((p) => p.active !== false && p.publicCatalogue !== false && !isHiddenWhenOut(p) && (
    (!l.categoryIds?.length && !l.tags?.length && !l.productIds?.length)
    || (l.categoryIds || []).includes(p.categoryId)
    || (l.tags || []).some((t) => (p.tags || []).map((x) => String(x).toLowerCase()).includes(String(t).toLowerCase()))
    || (l.productIds || []).includes(p.id)));
}
// "full" is the whole public catalogue; every other slug is a link made in the workspace.
function findLink(slug) {
  if (slug === 'full') return { id: 'full', slug: 'full', name: 'Full catalogue', intro: '', showPrices: true, active: true, categoryIds: [], tags: [], productIds: [] };
  return col('catalogueLinks').find((l) => l.slug === slug && l.active !== false) || null;
}
function payload(l) {
  const s = getSettings();
  const products = linkProductsFor(l).map((p) => withMeta(p, null)).map((p) => ({
    id: p.id, name: p.name, short: p.short, image: p.images?.[0] || '', category: p.category?.name || '', minQty: p.minQty, unitLabel: p.unitLabel || 'pcs',
    price: l.showPrices === false ? null : p.lowestUnit, startingAt: l.showPrices === false ? null : p.startingAt, branding: p.brandingMethods || [], ready: readyNote(p),
  }));
  return {
    name: l.name,
    intro: l.intro || '',
    brand: {
      name: s.workspaceName || s.storeName || 'Koncept Print',
      initials: s.workspaceInitials || 'KP',
      color: s.brandColor || '#6B1D2F',
      logo: s.logoUrl || '',
      whatsapp: s.whatsapp || '',
      taxName: s.taxName || 'GST',
    },
    products,
  };
}

export function createCatalogueRouter() {
  const r = Router();
  r.get('/api/catalogue/:slug', (req, res) => {
    const l = findLink(req.params.slug);
    if (!l) return res.status(404).json({ error: 'This catalogue link is no longer active.' });
    res.json(payload(l));
  });
  // A client picks products and sends an enquiry: becomes a lead plus a draft showcase for the team.
  r.post('/api/catalogue/:slug/enquiry', rateLimit({ tier: 'catalogue-enquiry', windowMs: 10 * 60e3, max: 10 }), (req, res) => {
    const l = findLink(req.params.slug);
    if (!l) return res.status(404).json({ error: 'This catalogue link is no longer active.' });
    const b = req.body || {};
    const name = str(b.name, 120);
    const phone = str(b.phone, 30);
    if (!name || !/^[+\d\s-]{8,16}$/.test(phone)) return res.status(400).json({ error: 'Please add your name and a valid mobile number.' });
    const allowed = new Set(linkProductsFor(l).map((p) => p.id));
    const picks = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map((i) => ({ productId: str(i.productId, 60), qty: Math.max(1, Math.floor(Number(i.qty) || 1)) })).filter((i) => allowed.has(i.productId));
    if (!picks.length) return res.status(400).json({ error: 'Pick at least one product.' });
    const company = str(b.company, 140) || name;
    const base = slugify(`${company}-enquiry`).slice(0, 48) || 'enquiry';
    const slug = col('showcases').some((x) => x.slug === base) ? `${base}-${Date.now().toString(36).slice(-4)}` : base;
    const sc = insert('showcases', {
      number: code('SK'), slug, title: `Enquiry from ${company}`, clientName: name, company, phone, email: str(b.email, 120).toLowerCase(),
      budgetLabel: '', notes: str(b.note, 1000), discountPct: 0, validityDays: 14, productIds: picks.map((x) => x.productId), customPrices: {},
      shortlist: picks.map((x) => ({ ...x, selections: {}, brandingNote: '', mockupUrl: '', mockupStatus: 'pending', mockupFeedback: '' })),
      quoteStatus: 'draft', quoteVersion: 1, poNumber: '', approvedBy: '', views: 0, source: 'catalogue_link', catalogueLink: l.slug,
    });
    const names = picks.map((x) => `${x.qty} × ${col('products').find((p) => p.id === x.productId)?.name || 'item'}`).join(', ');
    insert('leads', {
      name, company, phone, email: sc.email, city: str(b.city, 80), requirement: names.slice(0, 600), notes: sc.notes, value: 0, tags: ['catalogue-link'],
      stage: 'new', source: 'website', temperature: 'hot', nextFollowUp: new Date().toISOString(), followUpNote: 'Reply to catalogue enquiry', ownerId: '',
      showcaseId: sc.id, lastContactAt: new Date().toISOString(), history: [{ at: new Date().toISOString(), by: 'Catalogue link', text: `Enquiry from ${l.name}` }],
    });
    if (l.id !== 'full') update('catalogueLinks', l.id, { enquiries: (l.enquiries || 0) + 1 });
    insert('activities', { action: 'Catalogue enquiry', item: names.slice(0, 200), ref: sc.number, customer: company, by: 'Client', at: new Date().toISOString() });
    res.json({ ok: true, reference: sc.number });
  });
  r.get('/c/:slug', (req, res) => {
    const l = findLink(req.params.slug);
    if (!l) return res.status(404).send('<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:48px">This catalogue link is no longer active.</body>');
    if (l.id !== 'full') update('catalogueLinks', l.id, { views: (l.views || 0) + 1 });
    const data = payload(l);
    const color = /^#[0-9a-f]{6}$/i.test(data.brand.color) ? data.brand.color : '#6B1D2F';
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https: http:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(data.name)} · ${esc(data.brand.name)}</title><meta name="description" content="${esc(data.intro || `${data.products.length} products from ${data.brand.name}`)}">
<style>
@font-face{font-family:'Inter';src:url('/fonts/Inter-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-Medium.ttf') format('truetype');font-weight:500;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-SemiBold.ttf') format('truetype');font-weight:600;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-Bold.ttf') format('truetype');font-weight:700;font-display:swap}
@font-face{font-family:'Instrument Serif';src:url('/fonts/InstrumentSerif-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
:root{--c:${color};--ink:#161415;--muted:#716b6e;--line:#e6e3dc;--bg:#f8f7f4}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:'Inter',system-ui,sans-serif;line-height:1.5}
.topbar{background:#fff;border-bottom:1px solid var(--line);padding:12px 16px}
.topbar-in{max-width:1120px;margin:0 auto;display:flex;align-items:center;gap:10px}
.logo-mark{width:32px;height:32px;border-radius:8px;background:var(--c);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:12.5px;flex-shrink:0}
.logo-img{height:32px;width:32px;object-fit:contain;border-radius:7px;flex-shrink:0}
.brand-name{font-family:'Instrument Serif',Georgia,serif;font-size:23px;line-height:1.1;letter-spacing:-.015em;color:var(--ink)}
.wrap{max-width:1120px;margin:0 auto;padding:22px 16px 120px}
h1{font-family:'Instrument Serif',Georgia,serif;font-weight:400;font-size:clamp(28px,4.5vw,40px);line-height:1.1;margin:0 0 8px;letter-spacing:-.02em}
.sub{color:var(--muted);margin:0 0 20px;font-size:14.5px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(215px,1fr));gap:14px}
.card{background:#fff;border:1px solid var(--line);border-radius:11px;overflow:hidden;display:flex;flex-direction:column;transition:transform .16s cubic-bezier(.23,1,.32,1)}
.card.on{outline:2px solid var(--c)}
.img{aspect-ratio:1;background:#f0eee9}.img img{width:100%;height:100%;object-fit:cover}.b{padding:12px;display:flex;flex-direction:column;gap:6px;flex:1}.t{font-weight:600;font-size:14.5px}.m{color:var(--muted);font-size:12.5px}.p{font-weight:700;color:var(--c)}
button{font:inherit;cursor:pointer}.pick{margin-top:auto;border:1px solid var(--line);background:#fff;border-radius:8px;padding:8px;font-weight:600;font-size:13px}.card.on .pick{background:var(--c);color:#fff;border-color:var(--c)}
.bar{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid var(--line);padding:12px 16px;display:none}.bar.show{display:block}.bar .in{max-width:1120px;margin:0 auto;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.go{background:var(--c);color:#fff;border:0;border-radius:9px;padding:10px 18px;font-weight:600;font-size:13.5px}
dialog{border:1px solid var(--line);border-radius:14px;max-width:420px;width:92vw;padding:22px}
dialog h3{font-family:'Instrument Serif',Georgia,serif;font-weight:400;font-size:25px;margin:0 0 12px}
dialog input,dialog textarea{width:100%;padding:10px 12px;border:1px solid #d5d1c8;background:#faf9f7;border-radius:8px;font:inherit;margin:4px 0 10px}
.q{width:64px;padding:6px;border:1px solid var(--line);border-radius:8px}.err{color:#b42318;font-size:13px;min-height:18px}</style></head><body>
<header class="topbar"><div class="topbar-in">${data.brand.logo ? `<img class="logo-img" src="${esc(data.brand.logo)}" alt="${esc(data.brand.name)}">` : `<span class="logo-mark">${esc(data.brand.initials)}</span>`}<span class="brand-name">${esc(data.brand.name)}</span></div></header>
<div class="wrap">
<h1>${esc(data.name)}</h1><p class="sub">${esc(data.intro || 'Tap the products you like, set the quantity and send us an enquiry.')}</p>
<div class="grid">${data.products.map((p) => `<div class="card" data-id="${esc(p.id)}"><div class="img">${p.image ? `<img loading="lazy" src="${esc(p.image)}" alt="${esc(p.name)}">` : ''}</div><div class="b"><div class="t">${esc(p.name)}</div><div class="m">${esc(p.category)} · MOQ ${p.minQty} ${esc(p.unitLabel)}</div>${p.ready ? `<div class="m">${esc(p.ready)}</div>` : ''}${p.price != null ? `<div class="p">From ₹${p.price} <span class="m">+ ${esc(data.brand.taxName)}</span></div>` : ''}<label class="m">Qty <input class="q" type="number" min="1" value="${p.minQty}"></label><button class="pick" type="button">Add to enquiry</button></div></div>`).join('')}</div>
${data.products.length ? '' : '<p class="sub">No products on this link yet.</p>'}</div>
<div class="bar" id="bar"><div class="in"><b id="count"></b><button class="go" id="go" type="button">Send enquiry</button></div></div>
<dialog id="dlg"><form method="dialog" id="f"><h3 style="margin-top:0">Your details</h3><input name="name" placeholder="Your name" required><input name="company" placeholder="Company"><input name="phone" placeholder="Mobile / WhatsApp" required inputmode="tel"><input name="email" placeholder="Email (optional)" type="email"><input name="city" placeholder="City"><textarea name="note" rows="3" placeholder="Branding, delivery date, budget…"></textarea><div class="err" id="err"></div><button class="go" style="width:100%">Send</button></form></dialog>
<script>const picked=new Map();const bar=document.getElementById('bar');const count=document.getElementById('count');
document.querySelectorAll('.card').forEach(c=>{c.querySelector('.pick').onclick=()=>{const id=c.dataset.id;if(picked.has(id)){picked.delete(id);c.classList.remove('on');c.querySelector('.pick').textContent='Add to enquiry'}else{picked.set(id,c);c.classList.add('on');c.querySelector('.pick').textContent='Added ✓'}bar.classList.toggle('show',picked.size>0);count.textContent=picked.size+' product'+(picked.size===1?'':'s')+' picked'}});
document.getElementById('go').onclick=()=>document.getElementById('dlg').showModal();
document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const fd=Object.fromEntries(new FormData(e.target));fd.items=[...picked].map(([id,c])=>({productId:id,qty:Number(c.querySelector('.q').value)||1}));const err=document.getElementById('err');err.textContent='';
try{const r=await fetch('/api/catalogue/${encodeURIComponent(l.slug)}/enquiry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(fd)});const d=await r.json();if(!r.ok)throw new Error(d.error||'Could not send');document.querySelector('.wrap').innerHTML='<h1>Thank you!</h1><p class="sub">Your enquiry '+d.reference+' has reached us. We will reply on WhatsApp shortly.</p>';bar.remove();document.getElementById('dlg').close()}catch(x){err.textContent=x.message}};</script></body></html>`);
  });
  return r;
}

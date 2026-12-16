// Public catalogue links (/c/:slug): a branded product list a client can browse and send an enquiry from.
import { Router } from 'express';
import { col, getSettings, insert, update, code, slugify } from './db.js';
import { withMeta, isHiddenWhenOut, readyNote } from '../routes/catalog.js';
import { rateLimit } from './rateLimit.js';
import { unitPrice, round2 } from './pricing.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const str = (v, n = 300) => String(v ?? '').trim().slice(0, n);

// Price a client sees on this link: list price, or list price with the link's markup / discount.
export function linkPrice(l, price) {
  const v = Number(price) || 0;
  const pct = Math.max(0, Math.min(l?.priceMode === 'discount' ? 90 : 300, Number(l?.pricePct) || 0));
  if (l?.priceMode === 'markup') return round2(v * (1 + pct / 100));
  if (l?.priceMode === 'discount') return round2(v * (1 - pct / 100));
  return round2(v);
}
const inRange = (l, p) => {
  const lo = Number(l.minPrice) || 0;
  const hi = Number(l.maxPrice) || 0;
  if (!lo && !hi) return true;
  // The bulk (lowest) price is what a client compares with their budget per piece.
  const best = linkPrice(l, withMeta(p, null).lowestUnit);
  return best >= lo && (!hi || best <= hi);
};
export function linkProductsFor(l) {
  const picked = (l.productIds || []);
  return col('products').filter((p) => p.active !== false && p.publicCatalogue !== false && !isHiddenWhenOut(p) && (
    (!l.categoryIds?.length && !l.tags?.length && !picked.length)
    || (l.categoryIds || []).includes(p.categoryId)
    || (l.tags || []).some((t) => (p.tags || []).map((x) => String(x).toLowerCase()).includes(String(t).toLowerCase()))
    || picked.includes(p.id))
    && (picked.includes(p.id) || inRange(l, p)));
}
// "full" is the whole public catalogue (the master link); every other slug is a link made in the workspace.
function findLink(slug) {
  if (slug === 'full') return { id: 'full', slug: 'full', name: getSettings().masterLinkName || 'Full catalogue', intro: '', showPrices: true, active: true, categoryIds: [], tags: [], productIds: [] };
  return col('catalogueLinks').find((l) => l.slug === slug && l.active !== false) || null;
}
function payload(l) {
  const s = getSettings();
  const prices = l.showPrices !== false;
  const products = linkProductsFor(l).map((raw) => {
    const p = withMeta(raw, null);
    const tiers = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
    return {
      id: p.id, name: p.name, short: p.short || '', description: String(p.description || '').slice(0, 1200), model: p.model || '',
      image: p.images?.[0] || '', images: (p.images || []).slice(0, 6), category: p.category?.name || '', minQty: p.minQty, unitLabel: p.unitLabel || 'pcs',
      price: prices ? linkPrice(l, p.lowestUnit) : null, startingAt: prices ? linkPrice(l, p.startingAt) : null,
      slabs: prices ? tiers.map((t) => ({ min: t.min, price: linkPrice(l, unitPrice(p, t.min)) })) : [],
      gstRate: raw.gstRate ?? s.gstRate ?? 18, hsn: raw.hsn || '', size: raw.size || '', material: raw.material || '', weight: raw.weight || '',
      branding: p.brandingMethods || [], ready: readyNote(p), inStock: p.inStock,
    };
  });
  return {
    name: l.name,
    intro: l.intro || '',
    showGst: l.showGst !== false,
    brand: {
      name: (!s.workspaceName && !s.storeName) || /koncept\s*print/i.test(s.workspaceName || s.storeName || '') ? 'FlowKase' : (s.workspaceName || s.storeName),
      initials: s.workspaceInitials && !/kp/i.test(s.workspaceInitials) ? s.workspaceInitials : 'FK',
      color: s.brandColor || '#6B1D2F',
      logo: s.logoUrl || '',
      whatsapp: s.whatsapp || '',
      taxName: s.taxName || 'GST',
    },
    categories: [...new Set(products.map((p) => p.category).filter(Boolean))].sort(),
    products,
  };
}
// Unit price at a quantity on this link (slab for that qty, then the link's markup / discount).
export function linkUnitAt(l, product, qty) { return linkPrice(l, unitPrice(withMeta(product, null), qty)); }

function linkCustomPrices(l, picks) {
  if (!['markup', 'discount'].includes(l.priceMode) || !Number(l.pricePct)) return {};
  const out = {};
  for (const x of picks) { const p = col('products').find((y) => y.id === x.productId); if (p) out[x.productId] = linkUnitAt(l, p, x.qty); }
  return out;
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
      budgetLabel: '', notes: str(b.note, 1000), discountPct: 0, validityDays: 14, productIds: picks.map((x) => x.productId), customPrices: linkCustomPrices(l, picks),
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
    const json = JSON.stringify({ ...data, slug: l.slug }).replace(/</g, '\\u003c');
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="/favicon.png" />
<title>${esc(data.name)} · ${esc(data.brand.name)}</title><meta name="description" content="${esc(data.intro || `${data.products.length} products from ${data.brand.name}`)}">
<style>
@font-face{font-family:'Inter';src:url('/fonts/Inter-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-Medium.ttf') format('truetype');font-weight:500;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-SemiBold.ttf') format('truetype');font-weight:600;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-Bold.ttf') format('truetype');font-weight:700;font-display:swap}
@font-face{font-family:'Instrument Serif';src:url('/fonts/InstrumentSerif-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
:root{--c:${color};--ink:#161415;--muted:#716b6e;--line:#e6e3dc;--bg:#f8f7f4;--soft:#f0eee9}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:'Inter',system-ui,sans-serif;line-height:1.5;-webkit-font-smoothing:antialiased}
button,input,select,textarea{font:inherit;color:inherit}button{cursor:pointer}
.topbar{background:#fff;border-bottom:1px solid var(--line);padding:12px 16px;position:sticky;top:0;z-index:5}
.topbar-in{max-width:1120px;margin:0 auto;display:flex;align-items:center;gap:10px}
.logo-mark{width:32px;height:32px;border-radius:8px;background:var(--c);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:12.5px;flex-shrink:0}
.logo-img{height:32px;width:32px;object-fit:contain;border-radius:7px;flex-shrink:0}
.brand-name{font-family:'Instrument Serif',Georgia,serif;font-size:23px;line-height:1.1;letter-spacing:-.015em;flex:1}
.wa{border:1px solid var(--line);background:#fff;border-radius:999px;padding:7px 14px;font-size:13px;font-weight:600;text-decoration:none;color:var(--ink)}
.wrap{max-width:1120px;margin:0 auto;padding:22px 16px 130px}
h1{font-family:'Instrument Serif',Georgia,serif;font-weight:400;font-size:clamp(30px,4.5vw,44px);line-height:1.05;margin:0 0 8px;letter-spacing:-.02em}
.sub{color:var(--muted);margin:0 0 18px;font-size:14.5px;max-width:640px}
.tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}
.search{flex:1;min-width:200px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:#fff}
select{padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:#fff}
.chips{display:flex;gap:6px;overflow-x:auto;padding:2px 0 14px;scrollbar-width:none}
.chip{border:1px solid var(--line);background:#fff;border-radius:999px;padding:6px 13px;font-size:13px;white-space:nowrap}
.chip.on{background:var(--ink);border-color:var(--ink);color:#fff}
.count{color:var(--muted);font-size:13px;margin:0 0 12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column;transition:box-shadow .18s,transform .18s}
.card:hover{box-shadow:0 6px 22px rgba(22,20,21,.07)}
.card.on{outline:2px solid var(--c);outline-offset:-1px}
.img{aspect-ratio:1;background:var(--soft);position:relative;border:0;padding:0;width:100%}.img img{width:100%;height:100%;object-fit:cover;display:block}
.tag{position:absolute;left:8px;top:8px;background:#fff;border-radius:999px;padding:3px 9px;font-size:11.5px;font-weight:600}
.b{padding:12px 12px 14px;display:flex;flex-direction:column;gap:5px;flex:1}
.t{font-weight:600;font-size:14.5px;line-height:1.3;background:none;border:0;padding:0;text-align:left}
.m{color:var(--muted);font-size:12.5px}.p{font-weight:700;font-size:15px}.p small{font-weight:500;color:var(--muted);font-size:12px}
.row{display:flex;gap:8px;align-items:center;margin-top:auto;padding-top:6px}
.q{width:76px;padding:8px;border:1px solid var(--line);border-radius:8px}
.pick{flex:1;border:1px solid var(--line);background:#fff;border-radius:8px;padding:8px;font-weight:600;font-size:13px}
.card.on .pick{background:var(--c);color:#fff;border-color:var(--c)}
.bar{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid var(--line);padding:12px 16px;transform:translateY(110%);transition:transform .25s cubic-bezier(.23,1,.32,1)}.bar.show{transform:none}
.bar .in{max-width:1120px;margin:0 auto;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.go{background:var(--c);color:#fff;border:0;border-radius:10px;padding:11px 20px;font-weight:600;font-size:14px}
dialog{border:0;border-radius:16px;max-width:760px;width:94vw;padding:0;box-shadow:0 30px 80px rgba(0,0,0,.25)}
dialog::backdrop{background:rgba(22,20,21,.45)}
.dlg{padding:22px}.x{float:right;border:0;background:var(--soft);border-radius:999px;width:32px;height:32px;font-size:18px}
dialog h3{font-family:'Instrument Serif',Georgia,serif;font-weight:400;font-size:28px;margin:0 0 10px;line-height:1.1}
dialog input,dialog textarea{width:100%;padding:10px 12px;border:1px solid #d5d1c8;background:#faf9f7;border-radius:8px;margin:4px 0 10px}
.pd{display:grid;grid-template-columns:1fr 1fr;gap:20px}@media(max-width:640px){.pd{grid-template-columns:1fr}}
.main{aspect-ratio:1;background:var(--soft);border-radius:12px;overflow:hidden}.main img{width:100%;height:100%;object-fit:cover}
.thumbs{display:flex;gap:6px;margin-top:8px;overflow-x:auto}.thumbs img{width:54px;height:54px;object-fit:cover;border-radius:8px;border:2px solid transparent;cursor:pointer}.thumbs img.on{border-color:var(--c)}
table{width:100%;border-collapse:collapse;font-size:13.5px;margin:8px 0}td,th{padding:7px 0;border-bottom:1px solid var(--line);text-align:left}th{color:var(--muted);font-weight:500;font-size:12px}td:last-child,th:last-child{text-align:right}
.facts{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;font-size:13.5px;margin:10px 0}.facts span:nth-child(odd){color:var(--muted)}
.err{color:#b42318;font-size:13px;min-height:18px}.empty{padding:40px;text-align:center;color:var(--muted);background:#fff;border:1px dashed var(--line);border-radius:12px}
.lines{font-size:13px;margin:0 0 10px;color:var(--muted)}
.ph{width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-family:'Instrument Serif',Georgia,serif;font-size:56px;color:#c9c4ba}
@media(max-width:560px){.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.b{padding:10px}.t{font-size:13.5px}.p{font-size:14px}.row{flex-direction:column;align-items:stretch;gap:6px}.q{width:100%}.tools select{flex:1}.wrap{padding-top:16px}}</style></head><body>
<header class="topbar"><div class="topbar-in">${data.brand.logo ? `<img class="logo-img" src="${esc(data.brand.logo)}" alt="${esc(data.brand.name)}">` : `<span class="logo-mark">${esc(data.brand.initials)}</span>`}<span class="brand-name">${esc(data.brand.name)}</span>${data.brand.whatsapp ? `<a class="wa" href="https://wa.me/${esc(String(data.brand.whatsapp).replace(/\D/g, ''))}" target="_blank" rel="noopener">WhatsApp us</a>` : ''}</div></header>
<div class="wrap">
<h1>${esc(data.name)}</h1><p class="sub">${esc(data.intro || 'Tap a product for photos, price slabs and details. Add what you like, set the quantity and send us an enquiry.')}</p>
<div class="tools"><input class="search" id="q" placeholder="Search products…" type="search"><select id="sort"><option value="">Sort: featured</option><option value="lo">Price: low to high</option><option value="hi">Price: high to low</option><option value="az">Name A–Z</option></select></div>
<div class="chips" id="chips"></div><p class="count" id="cnt"></p>
<div class="grid" id="grid"></div></div>
<div class="bar" id="bar"><div class="in"><div><b id="count"></b><div class="m" id="est"></div></div><button class="go" id="go" type="button">Send enquiry</button></div></div>
<dialog id="pd"><div class="dlg" id="pdIn"></div></dialog>
<dialog id="dlg"><form method="dialog" id="f" class="dlg"><button class="x" type="button" onclick="this.closest('dialog').close()">×</button><h3>Your details</h3><div class="lines" id="lines"></div><input name="name" placeholder="Your name" required autocomplete="name"><input name="company" placeholder="Company" autocomplete="organization"><input name="phone" placeholder="Mobile / WhatsApp" required inputmode="tel" autocomplete="tel"><input name="email" placeholder="Email (optional)" type="email" autocomplete="email"><input name="city" placeholder="City"><textarea name="note" rows="3" placeholder="Branding, delivery date, budget…"></textarea><div class="err" id="err"></div><button class="go" style="width:100%">Send enquiry</button></form></dialog>
<script>const D=${json};
const $=(i)=>document.getElementById(i);const e=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const inr=(n)=>'₹'+Number(n).toLocaleString('en-IN',{maximumFractionDigits:2});
const picked=new Map();let cat='';
const unitAt=(p,q)=>{if(!p.slabs.length)return p.price;let u=p.slabs[0].price;for(const s of p.slabs)if(q>=s.min)u=s.price;return u};
const tax=(p)=>D.showGst?' <small>+ '+e(D.brand.taxName)+' '+p.gstRate+'%</small>':'';
const priceLine=(p)=>p.price==null?'<div class="m">Price on request</div>':'<div class="p">'+(p.startingAt!==p.price?inr(p.price)+' – '+inr(p.startingAt):inr(p.price))+tax(p)+'</div>';
function chips(){const cs=['',...D.categories];$('chips').innerHTML=cs.length>2?cs.map(c=>'<button class="chip'+(c===cat?' on':'')+'" data-c="'+e(c)+'">'+(c?e(c):'All')+'</button>').join(''):'';$('chips').querySelectorAll('.chip').forEach(b=>b.onclick=()=>{cat=b.dataset.c;chips();draw()})}
function draw(){const q=$('q').value.trim().toLowerCase();let list=D.products.filter(p=>(!cat||p.category===cat)&&(!q||(p.name+' '+p.category+' '+p.model+' '+p.short).toLowerCase().includes(q)));
const s=$('sort').value;if(s==='lo')list.sort((a,b)=>(a.price??1e9)-(b.price??1e9));if(s==='hi')list.sort((a,b)=>(b.price??0)-(a.price??0));if(s==='az')list.sort((a,b)=>a.name.localeCompare(b.name));
$('cnt').textContent=list.length+' of '+D.products.length+' products';
$('grid').innerHTML=list.length?list.map(p=>{const on=picked.has(p.id);return '<div class="card'+(on?' on':'')+'" data-id="'+e(p.id)+'"><button class="img" data-open>'+(p.image?'<img loading="lazy" src="'+e(p.image)+'" alt="'+e(p.name)+'">':'<span class="ph">'+e(p.name.slice(0,1))+'</span>')+(p.ready?'<span class="tag">'+e(p.ready)+'</span>':'')+'</button><div class="b"><button class="t" data-open>'+e(p.name)+'</button><div class="m">'+e([p.category,'MOQ '+p.minQty+' '+p.unitLabel].filter(Boolean).join(' · '))+'</div>'+priceLine(p)+'<div class="row"><input class="q" type="number" min="1" value="'+(on?picked.get(p.id):p.minQty)+'" aria-label="Quantity"><button class="pick" type="button">'+(on?'Added ✓':'Add')+'</button></div></div></div>'}).join(''):'<div class="empty">Nothing matches. <button class="chip" id="clr">Show everything</button></div>';
if($('clr'))$('clr').onclick=()=>{cat='';$('q').value='';chips();draw()};
$('grid').querySelectorAll('.card').forEach(c=>{const id=c.dataset.id;c.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>open(id));const qi=c.querySelector('.q');qi.onchange=()=>{if(picked.has(id)){picked.set(id,Math.max(1,Number(qi.value)||1));bar()}};c.querySelector('.pick').onclick=()=>{toggle(id,Number(qi.value)||1);draw()}})}
function toggle(id,q){if(picked.has(id))picked.delete(id);else picked.set(id,Math.max(1,q));bar()}
function bar(){const n=picked.size;$('bar').classList.toggle('show',n>0);$('count').textContent=n+' product'+(n===1?'':'s')+' picked';let t=0,pcs=0,known=true;for(const[id,q]of picked){const p=D.products.find(x=>x.id===id);pcs+=q;if(p.price==null)known=false;else t+=unitAt(p,q)*q}$('est').textContent=pcs+' pcs'+(known&&t?' · about '+inr(t)+(D.showGst?' + '+D.brand.taxName:''):'')}
function open(id){const p=D.products.find(x=>x.id===id);const imgs=p.images.length?p.images:(p.image?[p.image]:[]);const q=picked.get(id)||p.minQty;
const facts=[['Category',p.category],['Model',p.model],['Minimum order',p.minQty+' '+p.unitLabel],['Size',p.size],['Material',p.material],['Weight',p.weight],[D.brand.taxName,D.showGst?p.gstRate+'%':''],['HSN',p.hsn],['Branding',p.branding.join(', ')],['Availability',p.ready||(p.inStock===false?'Made to order':'')]].filter(f=>f[1]);
$('pdIn').innerHTML='<button class="x" onclick="this.closest(\\'dialog\\').close()">×</button><div class="pd"><div><div class="main">'+(imgs[0]?'<img id="mainImg" src="'+e(imgs[0])+'" alt="">':'<span class="ph">'+e(p.name.slice(0,1))+'</span>')+'</div>'+(imgs.length>1?'<div class="thumbs">'+imgs.map((u,i)=>'<img src="'+e(u)+'" class="'+(i?'':'on')+'" alt="">').join('')+'</div>':'')+'</div><div><h3>'+e(p.name)+'</h3>'+priceLine(p)+(p.slabs.length>1?'<table><tr><th>Quantity</th><th>Price per piece</th></tr>'+p.slabs.map((s,i)=>'<tr><td>'+s.min+(p.slabs[i+1]?' – '+(p.slabs[i+1].min-1):'+')+' '+e(p.unitLabel)+'</td><td>'+inr(s.price)+'</td></tr>').join('')+'</table>':'')+'<div class="facts">'+facts.map(f=>'<span>'+e(f[0])+'</span><span>'+e(f[1])+'</span>').join('')+'</div>'+(p.description||p.short?'<p class="m" style="white-space:pre-line">'+e(p.description||p.short)+'</p>':'')+'<div class="row"><input class="q" id="pq" type="number" min="1" value="'+q+'"><button class="go" id="padd" style="flex:1">'+(picked.has(id)?'Remove from enquiry':'Add to enquiry')+'</button></div><div class="m" id="pat"></div></div></div>';
const pq=$('pq');const at=()=>{if(p.price!=null){const u=unitAt(p,Number(pq.value)||1);$('pat').textContent=inr(u)+' each · '+inr(u*(Number(pq.value)||1))+' for '+(Number(pq.value)||1)+(D.showGst?' + '+D.brand.taxName:'')}};pq.oninput=at;at();
$('pdIn').querySelectorAll('.thumbs img').forEach(t=>t.onclick=()=>{$('mainImg').src=t.src;$('pdIn').querySelectorAll('.thumbs img').forEach(x=>x.classList.toggle('on',x===t))});
$('padd').onclick=()=>{if(picked.has(id))picked.delete(id);else picked.set(id,Math.max(1,Number(pq.value)||1));bar();draw();$('pd').close()};$('pd').showModal()}
$('q').oninput=draw;$('sort').onchange=draw;chips();draw();
$('go').onclick=()=>{$('lines').innerHTML=[...picked].map(([id,q])=>e(q+' × '+D.products.find(x=>x.id===id).name)).join('<br>');$('dlg').showModal()};
$('f').onsubmit=async(ev)=>{ev.preventDefault();const fd=Object.fromEntries(new FormData(ev.target));fd.items=[...picked].map(([id,q])=>({productId:id,qty:q}));const err=$('err');err.textContent='';
try{const r=await fetch('/api/catalogue/'+encodeURIComponent(D.slug)+'/enquiry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(fd)});const d=await r.json();if(!r.ok)throw new Error(d.error||'Could not send');document.querySelector('.wrap').innerHTML='<h1>Thank you!</h1><p class="sub">Your enquiry '+e(d.reference)+' has reached us. We will reply on WhatsApp shortly.</p>';$('bar').remove();$('dlg').close()}catch(x){err.textContent=x.message}};</script></body></html>`);
  });
  return r;
}

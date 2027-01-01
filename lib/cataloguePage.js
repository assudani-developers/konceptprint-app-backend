// Public catalogue links (/c/:slug): a branded product list a client can browse and send an enquiry from.
import { Router } from 'express';
import { col, findById, getSettings, insert, update, code } from './db.js';
import { withMeta, isHiddenWhenOut, readyNote } from '../routes/catalog.js';
import { rateLimit } from './rateLimit.js';
import { listUnit, round2, sizePriceOf, rateLabel, parseSize, sizeText, sizeProblem, SIZE_KEY } from './pricing.js';
import { checkNoteToken } from './notePages.js';
import { underCategory, withPriceList } from './productCats.js';
import { dealsFor, withDeals } from './deals.js';
import { clientPhoto, clientPhotos } from './media.js';
import { currencySymbol, numberLocale, moneyText } from './money.js';
import { publicVariants, variantById, variantUnit } from './variants.js';
import { stockOn } from './stock.js';
import { linkSlug } from './showcaseAccess.js';
import { renderProductsPdfHtml } from './productsPdfPage.js';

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
// The product at the prices of whoever this link is for (a client's own rates and discounts, or everyone's).
const onLink = (l, p, deals = dealsFor(l.customerId)) => withMeta(withDeals(withPriceList(p, l.priceList), deals), null);
const inRange = (l, p, deals) => {
  const lo = Number(l.minPrice) || 0;
  const hi = Number(l.maxPrice) || 0;
  if (!lo && !hi) return true;
  // The bulk (lowest) price is what a client compares with their budget per piece.
  const best = linkPrice(l, onLink(l, p, deals).lowestUnit);
  return best >= lo && (!hi || best <= hi);
};
export function linkProductsFor(l) {
  const picked = (l.productIds || []);
  const deals = dealsFor(l.customerId);
  const inCats = underCategory(l.categoryIds || []);
  return col('products').filter((p) => p.active !== false && p.publicCatalogue !== false && !isHiddenWhenOut(p) && (
    (!l.categoryIds?.length && !l.tags?.length && !picked.length)
    || inCats(p)
    || (l.tags || []).some((t) => (p.tags || []).map((x) => String(x).toLowerCase()).includes(String(t).toLowerCase()))
    || picked.includes(p.id))
    && (picked.includes(p.id) || inRange(l, p, deals)));
}
// "full" is the whole public catalogue (the master link); every other slug is a link made in the workspace.
function findLink(slug) {
  if (slug === 'full') return { id: 'full', slug: 'full', name: getSettings().masterLinkName || 'Full catalogue', intro: '', showPrices: true, active: true, categoryIds: [], tags: [], productIds: [] };
  return col('catalogueLinks').find((l) => l.slug === slug && l.active !== false) || null;
}
function payload(l) {
  const s = getSettings();
  const prices = l.showPrices !== false;
  const deals = dealsFor(l.customerId);
  const products = linkProductsFor(l).map((raw) => {
    const p = onLink(l, raw, deals);
    const tiers = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
    return {
      id: p.id, name: p.name, short: p.short || '', description: String(p.description || '').slice(0, 1200), model: p.model || '',
      image: clientPhoto(p.images?.[0] || ''), images: clientPhotos((p.images || []).slice(0, 6)), category: p.category?.name || '', minQty: p.minQty, unitLabel: p.unitLabel || 'pcs',
      price: prices ? linkPrice(l, p.lowestUnit) : null, startingAt: prices ? linkPrice(l, p.startingAt) : null,
      slabs: prices ? tiers.map((t) => ({ min: t.min, price: linkPrice(l, listUnit(p, t.min)) })) : [],
      ...(sizePriceOf(raw) ? { sizePrice: sizePriceOf(raw), rateLabel: rateLabel(raw) } : {}), videos: raw.videos || [],
      gstRate: raw.gstRate ?? s.gstRate ?? 18, hsn: raw.hsn || '', size: raw.size || '', material: raw.material || '', weight: raw.weight || '', packaging: raw.packaging || '',
      sizes: raw.sizes || [],
      variants: publicVariants(raw, p, stockOn(raw)).map((v) => ({ id: v.id, name: v.name, image: clientPhoto(v.image), inStock: v.inStock, ...(prices ? { unit: linkPrice(l, v.unit), slabs: tiers.map((t) => ({ min: t.min, price: linkPrice(l, variantUnit(raw, p, variantById(raw, v.id), t.min)) })) } : {}) })),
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
export function linkUnitAt(l, product, qty) { return linkPrice(l, listUnit(onLink(l, product), qty)); }

// The option picked, or for a print priced by size the size itself. Both name the line.
const lineVariant = (i) => {
  const p = col('products').find((x) => x.id === i.productId);
  const v = variantById(p, str(i.variantId, 60));
  if (v) return { variantId: v.id, lineLabel: v.name };
  const size = sizePriceOf(p) ? sizeText(parseSize(i.size)) : '';
  return size ? { lineLabel: size, selections: { [SIZE_KEY]: size } } : {};
};
/** A print priced by size needs one before it can be asked for. */
const missingSize = (i) => {
  const p = col('products').find((x) => x.id === i.productId);
  if (!p || variantById(p, str(i.variantId, 60))) return '';
  const why = sizeProblem(p, { [SIZE_KEY]: str(i.size, 40) });
  return why ? `${p.name}: ${why}` : '';
};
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
  r.get('/api/catalogue/:slug/products-pdf', (req, res) => {
    const l = findLink(req.params.slug);
    if (!l) return res.status(404).type('text').send('This catalogue link is no longer active.');
    const allowPrice = l.showPrices !== false;
    const showPrice = allowPrice && req.query.prices !== '0';
    const data = payload(l);
    const s = getSettings();
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const origin = `${proto}://${host}`;
    const basePdf = `/api/catalogue/${encodeURIComponent(l.slug)}/products-pdf`;
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: http: data:");
    res.setHeader('X-Robots-Tag', 'noindex');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderProductsPdfHtml({
      title: data.name,
      subtitle: data.intro || '',
      brand: {
        name: data.brand.name,
        logo: data.brand.logo,
        color: data.brand.color,
        phone: data.brand.whatsapp || s.phone || '',
        email: s.email || '',
        gstin: s.gstin || '',
        currency: currencySymbol(s),
        locale: numberLocale(s),
      },
      products: data.products.map((p) => ({
        name: p.name,
        sku: p.model || '',
        model: p.model || '',
        category: p.category,
        short: p.short,
        description: p.description,
        images: p.images?.length ? p.images : (p.image ? [p.image] : []),
        minQty: p.minQty,
        unitLabel: p.unitLabel,
        size: p.size || (Array.isArray(p.sizes) ? p.sizes.join(', ') : ''),
        material: p.material,
        weight: p.weight,
        ready: p.ready,
        startingAt: p.startingAt,
        lowestUnit: p.price,
        rateLabel: p.rateLabel || '',
        tiers: p.slabs || [],
        gstRate: p.gstRate,
        variants: p.variants || [],
      })),
      showPrice,
      allowPriceToggle: allowPrice,
      withPriceUrl: allowPrice ? `${basePdf}?prices=1` : '',
      withoutPriceUrl: `${basePdf}?prices=0`,
      taxName: data.brand.taxName || 'GST',
      showGst: data.showGst,
      origin,
    }));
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
    const noSize = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map((i) => missingSize({ ...i, productId: str(i.productId, 60) })).find(Boolean);
    if (noSize) return res.status(400).json({ error: noSize });
    const picks = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map((i) => ({ productId: str(i.productId, 60), qty: Math.max(1, Math.floor(Number(i.qty) || 1)), ...lineVariant(i) })).filter((i) => allowed.has(i.productId));
    if (!picks.length) return res.status(400).json({ error: 'Pick at least one product.' });
    const company = str(b.company, 140) || name;
    // This draft can hold one client's own prices, so its address must not be guessable from the company name.
    const slug = linkSlug(`${company}-enquiry`, 'enquiry');
    const sc = insert('showcases', {
      number: code('SK'), slug, title: `Enquiry from ${company}`, clientName: name, company, phone, email: str(b.email, 120).toLowerCase(),
      budgetLabel: '', notes: str(b.note, 1000), discountPct: 0, validityDays: 14, productIds: [...new Set(picks.map((x) => x.productId))], customPrices: linkCustomPrices(l, picks),
      shortlist: picks.map((x) => ({ selections: {}, ...x, brandingNote: '', mockupUrl: '', mockupStatus: 'pending', mockupFeedback: '' })),
      quoteStatus: 'draft', quoteVersion: 1, poNumber: '', approvedBy: '', views: 0, source: 'catalogue_link', catalogueLink: l.slug,
      priceList: l.priceList || '', ...(l.customerId && findById('customers', l.customerId) ? { customerId: l.customerId } : {}),
    });
    const names = picks.map((x) => `${x.qty} × ${col('products').find((p) => p.id === x.productId)?.name || 'item'}${x.lineLabel ? ` (${x.lineLabel})` : ''}`).join(', ');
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
    res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self'; img-src 'self' data: https: http:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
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
.brand-name{font-family:'Instrument Serif',Georgia,serif;font-size:23px;line-height:1.1;flex:1}
.wa{border:1px solid var(--line);background:#fff;border-radius:999px;padding:7px 14px;font-size:13px;font-weight:600;text-decoration:none;color:var(--ink)}
.wrap{max-width:1120px;margin:0 auto;padding:22px 16px 130px}
h1{font-family:'Instrument Serif',Georgia,serif;font-weight:400;font-size:clamp(30px,4.5vw,44px);line-height:1.05;margin:0 0 8px}
.sub{color:var(--muted);margin:0 0 18px;font-size:14.5px;max-width:640px}
.tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}
.search{flex:1;min-width:200px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:#fff}
select{padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:#fff}
.chips{display:flex;gap:6px;overflow-x:auto;padding:2px 0 14px;scrollbar-width:none}
.chip{border:1px solid var(--line);background:#fff;border-radius:999px;padding:6px 13px;font-size:13px;white-space:nowrap}
.chip.on{background:var(--ink);border-color:var(--ink);color:#fff}
.count{color:var(--muted);font-size:13px;margin:0 0 12px}
.pdf-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 16px}
.pdf-lbl{font-size:12.5px;font-weight:600;color:var(--muted)}
.pdf-btn{display:inline-flex;align-items:center;gap:5px;padding:7px 13px;border-radius:999px;background:var(--ink);color:#fff;font-size:12.5px;font-weight:600;text-decoration:none;border:1px solid var(--ink);white-space:nowrap}
.pdf-btn.alt{background:#fff;color:var(--ink);border-color:var(--line)}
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
.main{aspect-ratio:1;background:var(--soft);border-radius:12px;overflow:hidden}.main img{width:100%;height:100%;object-fit:contain;background:#fff}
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
<div class="pdf-bar"><span class="pdf-lbl">Product PDF:</span>${l.showPrices !== false ? `<a class="pdf-btn" href="/api/catalogue/${esc(encodeURIComponent(l.slug))}/products-pdf?prices=1" target="_blank" rel="noopener">With price</a>` : ''}<a class="pdf-btn${l.showPrices !== false ? ' alt' : ''}" href="/api/catalogue/${esc(encodeURIComponent(l.slug))}/products-pdf?prices=0" target="_blank" rel="noopener">Without price</a></div>
<div class="tools"><input class="search" id="q" placeholder="Search products…" type="search"><select id="sort"><option value="">Sort: featured</option><option value="lo">Price: low to high</option><option value="hi">Price: high to low</option><option value="az">Name A–Z</option></select></div>
<div class="tools" id="filters"></div>
<div class="chips" id="chips"></div><p class="count" id="cnt"></p>
<div class="grid" id="grid"></div></div>
<div class="bar" id="bar"><div class="in"><div><b id="count"></b><div class="m" id="est"></div></div><button class="go" id="go" type="button">Send enquiry</button></div></div>
<dialog id="pd"><div class="dlg" id="pdIn"></div></dialog>
<dialog id="dlg"><form method="dialog" id="f" class="dlg"><button class="x" type="button" onclick="this.closest('dialog').close()">×</button><h3>Your details</h3><div class="lines" id="lines"></div><input name="name" placeholder="Your name" required autocomplete="name"><input name="company" placeholder="Company" autocomplete="organization"><input name="phone" placeholder="Mobile / WhatsApp" required inputmode="tel" autocomplete="tel"><input name="email" placeholder="Email (optional)" type="email" autocomplete="email"><input name="city" placeholder="City"><textarea name="note" rows="3" placeholder="Branding, delivery date, budget…"></textarea><div class="err" id="err"></div><button class="go" style="width:100%">Send enquiry</button></form></dialog>
<script src="/board-assets/shared.js?v=1"></script><script>const D=${json};
const $=(i)=>document.getElementById(i);const e=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const inr=(n)=>${JSON.stringify(currencySymbol()).replace(/</g, '\\u003c')}+Number(n).toLocaleString('${numberLocale()}',{minimumFractionDigits:Number(n)%1?2:0,maximumFractionDigits:2});
const picked=new Map();let cat='';const F={lo:'',hi:'',size:'',mat:''};
const keyP=(k)=>k.split('~')[0];const sizeOf=(k)=>{const b=k.split('~')[1]||'';return b.startsWith('s:')?b.slice(2):''};const abs=(u)=>u;const vOf=(k)=>{const[a,b]=k.split('~');return b&&!b.startsWith('s:')?(D.products.find(x=>x.id===a).variants||[]).find(v=>v.id===b):null};
const sizesOf=(p)=>[...new Set([p.size,...(p.sizes||[]),...(p.variants||[]).map(v=>v.name)].filter(Boolean))];
function filters(){const uniq=(f)=>[...new Set(D.products.flatMap(f).filter(Boolean))].sort((a,b)=>String(a).localeCompare(String(b),undefined,{numeric:true}));const sz=uniq(sizesOf),mt=uniq(p=>[p.material]);const sel=(k,l,o)=>o.length>1?'<select data-f="'+k+'" aria-label="'+l+'"><option value="">'+l+': any</option>'+o.slice(0,80).map(x=>'<option'+(F[k]===x?' selected':'')+'>'+e(x)+'</option>').join('')+'</select>':'';
const priced=D.products.some(p=>p.price!=null);$('filters').innerHTML=(priced?'<input class="q" style="width:104px" type="number" min="0" data-f="lo" placeholder="Min price" aria-label="Lowest price" value="'+e(F.lo)+'"><input class="q" style="width:104px" type="number" min="0" data-f="hi" placeholder="Max price" aria-label="Highest price" value="'+e(F.hi)+'">':'')+sel('size','Size',sz)+sel('mat','Material',mt);
$('filters').querySelectorAll('[data-f]').forEach(x=>x.oninput=()=>{F[x.dataset.f]=x.value;draw()})}
const unitAt=(p,q)=>{if(!p.slabs.length)return p.price;let u=p.slabs[0].price;for(const s of p.slabs)if(q>=s.min)u=s.price;return u};
const per=(p)=>p.sizePrice?' <small>/ '+p.rateLabel+'</small>':'';const tax=(p)=>D.showGst?' <small>+ '+e(D.brand.taxName)+' '+p.gstRate+'%</small>':'';
const priceLine=(p)=>p.price==null?'<div class="m">Price on request</div>':'<div class="p">'+(p.startingAt!==p.price?inr(p.price)+' – '+inr(p.startingAt):inr(p.price))+per(p)+tax(p)+'</div>';
function chips(){const cs=['',...D.categories];$('chips').innerHTML=cs.length>2?cs.map(c=>'<button class="chip'+(c===cat?' on':'')+'" data-c="'+e(c)+'">'+(c?e(c):'All')+'</button>').join(''):'';$('chips').querySelectorAll('.chip').forEach(b=>b.onclick=()=>{cat=b.dataset.c;chips();draw()})}
function draw(){const q=$('q').value.trim().toLowerCase();let list=D.products.filter(p=>(!cat||p.category===cat)&&(!q||(p.name+' '+p.category+' '+p.model+' '+p.short).toLowerCase().includes(q))&&(!F.lo||p.price==null||p.startingAt>=+F.lo)&&(!F.hi||p.price==null||p.price<=+F.hi)&&(!F.size||sizesOf(p).includes(F.size))&&(!F.mat||p.material===F.mat));
const s=$('sort').value;if(s==='lo')list.sort((a,b)=>(a.price??1e9)-(b.price??1e9));if(s==='hi')list.sort((a,b)=>(b.price??0)-(a.price??0));if(s==='az')list.sort((a,b)=>a.name.localeCompare(b.name));
$('cnt').textContent=list.length+' of '+D.products.length+' products';
$('grid').innerHTML=list.length?list.map(p=>{const vs=p.variants||[];const many=vs.length||p.sizePrice;const on=many?[...picked.keys()].some(k=>keyP(k)===p.id):picked.has(p.id);return '<div class="card'+(on?' on':'')+'" data-id="'+e(p.id)+'"><button class="img" data-open>'+(p.image?'<img loading="lazy" src="'+e(p.image)+'" alt="'+e(p.name)+'">':'<span class="ph">'+e(p.name.slice(0,1))+'</span>')+(p.ready?'<span class="tag">'+e(p.ready)+'</span>':'')+'</button><div class="b"><button class="t" data-open>'+e(p.name)+'</button><div class="m">'+e([p.category,'MOQ '+p.minQty+' '+p.unitLabel].filter(Boolean).join(' · '))+'</div>'+priceLine(p)+(many?'<div class="row"><button class="pick" type="button" data-open>'+(on?'Added ✓':p.sizePrice?'Enter size':'Choose option')+'</button></div></div></div>':'<div class="row"><input class="q" type="number" min="1" value="'+(on?picked.get(p.id):p.minQty)+'" aria-label="Quantity"><button class="pick" type="button">'+(on?'Added ✓':'Add')+'</button></div></div></div>')}).join(''):'<div class="empty">Nothing matches. <button class="chip" id="clr">Show everything</button></div>';
if($('clr'))$('clr').onclick=()=>{cat='';$('q').value='';Object.assign(F,{lo:'',hi:'',size:'',mat:''});filters();chips();draw()};
$('grid').querySelectorAll('.card').forEach(c=>{const id=c.dataset.id;c.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>open(id));const qi=c.querySelector('.q');if(!qi)return;qi.onchange=()=>{if(picked.has(id)){picked.set(id,Math.max(1,Number(qi.value)||1));bar()}};c.querySelector('.pick').onclick=()=>{toggle(id,Number(qi.value)||1);draw()}})}
function toggle(id,q){if(picked.has(id))picked.delete(id);else picked.set(id,Math.max(1,q));bar()}
function bar(){const n=new Set([...picked.keys()].map(keyP)).size;$('bar').classList.toggle('show',n>0);$('count').textContent=n+' product'+(n===1?'':'s')+' picked';let t=0,pcs=0,known=true;for(const[id,q]of picked){const p=D.products.find(x=>x.id===keyP(id));const v=vOf(id);pcs+=q;const z=sizeOf(id);if(p.price==null)known=false;else if(z){const a=FK.parse(z);t+=FK.unit(p.sizePrice,unitAt(p,q),a.w,a.h)*q}else t+=unitAt(v&&v.slabs&&v.slabs.length?v:p,q)*q}$('est').textContent=pcs+' pcs'+(known&&t?' · about '+inr(t)+(D.showGst?' + '+D.brand.taxName:''):'')}
function open(id){const p=D.products.find(x=>x.id===id);const imgs=p.images.length?p.images:(p.image?[p.image]:[]);const q=picked.get(id)||p.minQty;
const facts=[['Category',p.category],['Model',p.model],['Minimum order',p.minQty+' '+p.unitLabel],['Size',p.size||(p.sizes||[]).join(', ')],['Material',p.material],['Weight',p.weight],['Packaging',p.packaging],[D.brand.taxName,D.showGst?p.gstRate+'%':''],['HSN',p.hsn],['Availability',p.ready||(p.inStock===false?'Made to order':'')]].filter(f=>f[1]);
$('pdIn').innerHTML='<button class="x" onclick="this.closest(\\'dialog\\').close()">×</button><div class="pd"><div><div class="main">'+(imgs[0]?'<img id="mainImg" src="'+e(imgs[0])+'" alt="">':'<span class="ph">'+e(p.name.slice(0,1))+'</span>')+'</div>'+(imgs.length>1?'<div class="thumbs">'+imgs.map((u,i)=>'<img src="'+e(u)+'" class="'+(i?'':'on')+'" alt="">').join('')+'</div>':'')+(p.videos||[]).map(v=>'<div class="main" style="margin-top:8px;aspect-ratio:16/10">'+FK.video(v,abs)+'</div>').join('')+'</div><div><h3>'+e(p.name)+'</h3>'+priceLine(p)+(p.slabs.length>1?'<table><tr><th>Quantity</th><th>'+(p.sizePrice?'Price per '+p.rateLabel:'Price per piece')+'</th></tr>'+p.slabs.map((s,i)=>'<tr><td>'+s.min+(p.slabs[i+1]?' – '+(p.slabs[i+1].min-1):'+')+' '+e(p.unitLabel)+'</td><td>'+inr(s.price)+'</td></tr>').join('')+'</table>':'')+'<div class="facts">'+facts.map(f=>'<span>'+e(f[0])+'</span><span>'+e(f[1])+'</span>').join('')+'</div>'+(p.description||p.short?'<p class="m" style="white-space:pre-line">'+e(p.description||p.short)+'</p>':'')+((p.variants||[]).length?'<table><tr><th>Option</th><th>How many</th></tr>'+p.variants.map(v=>'<tr><td>'+e(v.name)+(v.unit!=null?' <span class="m">'+inr(v.unit)+'</span>':'')+(v.inStock===false?' <span class="m">· made to order</span>':'')+'</td><td><input class="q" data-v="'+e(v.id)+'" type="number" min="0" placeholder="0" aria-label="Quantity for '+e(v.name)+'" value="'+(picked.get(id+'~'+v.id)||'')+'"></td></tr>').join('')+'</table>'+(p.sizePrice?'<div class="m" style="margin-top:12px;font-weight:600">Or your own size</div>'+FK.fields('z','','')+'<div class="row"><input class="q" id="zq" type="number" min="1" aria-label="Pieces of this size" value="'+p.minQty+'"><span class="m" id="zp" style="flex:1"></span></div><div class="fk-warn" id="zw"></div>':'')+'<button class="go" id="vdone" style="width:100%">Save choice</button></div></div>':(p.sizePrice?FK.fields('z','','')+'<div class="fk-warn" id="zw"></div>':'')+'<div class="row"><input class="q" id="pq" type="number" min="1" value="'+q+'"><button class="go" id="padd" style="flex:1">'+(picked.has(id)?'Remove from enquiry':'Add to enquiry')+'</button></div><div class="m" id="pat"></div>'+(p.sizePrice?'<div class="m" id="zl"></div>':'')+'</div></div>');
$('pdIn').querySelectorAll('.thumbs img').forEach(t=>t.onclick=()=>{$('mainImg').src=t.src;$('pdIn').querySelectorAll('.thumbs img').forEach(x=>x.classList.toggle('on',x===t))});
if($('vdone')){const own=()=>p.sizePrice&&($('zW').value||$('zH').value);if(p.sizePrice){const had=[...picked].find(([k])=>keyP(k)===id&&sizeOf(k));if(had){const a=FK.parse(sizeOf(had[0]));$('zW').value=a.w;$('zH').value=a.h;$('zq').value=had[1]}const tell=()=>{const why=own()?FK.problem(p.sizePrice,$('zW').value,$('zH').value):'';$('zw').textContent=$('zW').value&&$('zH').value?why:'';const n=Math.max(1,Number($('zq').value)||1);const u=own()&&!why&&p.price!=null?FK.unit(p.sizePrice,unitAt(p,n),$('zW').value,$('zH').value):0;$('zp').textContent=u?inr(u)+' each · '+inr(u*n)+' for '+n:''};['zW','zH','zq'].forEach(x=>$(x).oninput=tell);tell()}$('vdone').onclick=()=>{if(p.sizePrice){const why=own()?FK.problem(p.sizePrice,$('zW').value,$('zH').value):'';if(why){$('zw').textContent=why;return}for(const k of [...picked.keys()])if(keyP(k)===id&&sizeOf(k))picked.delete(k);if(own())picked.set(id+'~s:'+FK.text($('zW').value,$('zH').value),Math.max(1,Number($('zq').value)||1))}$('pdIn').querySelectorAll('[data-v]').forEach(x=>{const k=id+'~'+x.dataset.v;const n=Math.floor(Number(x.value)||0);if(n>0)picked.set(k,n);else picked.delete(k)});bar();draw();$('pd').close()};$('pd').showModal();return}
const pq=$('pq');const zs=()=>FK.text($('zW').value,$('zH').value);const at=()=>{if(p.sizePrice){const w=$('zW').value,h=$('zH').value;$('zw').textContent=w&&h?FK.problem(p.sizePrice,w,h):'';if(FK.problem(p.sizePrice,w,h)){$('pat').textContent='';return}}if(p.price!=null){const r=unitAt(p,Number(pq.value)||1);const u=p.sizePrice?FK.unit(p.sizePrice,r,$('zW').value,$('zH').value):r;$('pat').textContent=inr(u)+' each · '+inr(u*(Number(pq.value)||1))+' for '+(Number(pq.value)||1)+(D.showGst?' + '+D.brand.taxName:'')}};pq.oninput=at;if(p.sizePrice){$('zW').oninput=at;$('zH').oninput=at;const list=()=>{$('zl').innerHTML=[...picked].filter(([k])=>keyP(k)===id&&sizeOf(k)).map(([k,q])=>'<div>'+e(q+' × '+sizeOf(k))+' <button type="button" class="chip" data-rm="'+e(k)+'">Remove</button></div>').join('');$('zl').querySelectorAll('[data-rm]').forEach(b=>b.onclick=()=>{picked.delete(b.dataset.rm);bar();draw();list()})};list();$('padd').onclick=()=>{const why=FK.problem(p.sizePrice,$('zW').value,$('zH').value);if(why){$('zw').textContent=why;return}picked.set(id+'~s:'+zs(),Math.max(1,Number(pq.value)||1));bar();draw();$('pd').close()};$('pd').showModal();return}at();
$('pdIn').querySelectorAll('.thumbs img').forEach(t=>t.onclick=()=>{$('mainImg').src=t.src;$('pdIn').querySelectorAll('.thumbs img').forEach(x=>x.classList.toggle('on',x===t))});
$('padd').onclick=()=>{if(picked.has(id))picked.delete(id);else picked.set(id,Math.max(1,Number(pq.value)||1));bar();draw();$('pd').close()};$('pd').showModal()}
$('q').oninput=draw;$('sort').onchange=draw;filters();chips();draw();
$('go').onclick=()=>{$('lines').innerHTML=[...picked].map(([id,q])=>{const v=vOf(id);return e(q+' × '+D.products.find(x=>x.id===keyP(id)).name+(v?' — '+v.name:sizeOf(id)?' — '+sizeOf(id):''))}).join('<br>');$('dlg').showModal()};
$('f').onsubmit=async(ev)=>{ev.preventDefault();const fd=Object.fromEntries(new FormData(ev.target));fd.items=[...picked].map(([id,q])=>({productId:keyP(id),qty:q,variantId:sizeOf(id)?'':id.split('~')[1]||'',size:sizeOf(id)}));const err=$('err');err.textContent='';
try{const r=await fetch('/api/catalogue/'+encodeURIComponent(D.slug)+'/enquiry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(fd)});const d=await r.json();if(!r.ok)throw new Error(d.error||'Could not send');document.querySelector('.wrap').innerHTML='<h1>Thank you!</h1><p class="sub">Your enquiry '+e(d.reference)+' has reached us. We will reply on WhatsApp shortly.</p>';$('bar').remove();$('dlg').close()}catch(x){err.textContent=x.message}};</script></body></html>`);
  });

  // Personal shareable page for any single product: /p/:slug (also /product/:slug)
  const renderSingleProduct = (req, res) => {
    const raw = col('products').find((x) => (x.slug === req.params.slug || x.id === req.params.slug) && (x.active !== false || checkNoteToken(req.query.view, 'product-view', x.id)));
    if (!raw) {
      return res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><link rel="icon" type="image/png" href="/favicon.png" /><body style="font-family:sans-serif;padding:48px"><h2>Product not found</h2><p>This product link may have expired or been deactivated.</p></body></html>');
    }
    // The team looking at its own product: the same page, with a note on top and nothing that sends an enquiry.
    const teamView = checkNoteToken(req.query.view, 'product-view', raw.id);
    const p = withMeta(raw, null);
    const s = getSettings();
    const rawBrand = String(s.workspaceName || s.storeName || '').trim();
    const brandName = !rawBrand || /koncept\s*print/i.test(rawBrand) ? 'FlowKase' : rawBrand;
    const brandColor = /^#[0-9a-f]{6}$/i.test(s.brandColor || '') ? s.brandColor : '#6B1D2F';
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const origin = `${proto}://${host}`;
    const digits = (v) => String(v || '').replace(/\D/g, '');
    const waRaw = digits(s.whatsapp || s.phone);
    const wa = waRaw ? (waRaw.length === 10 ? `91${waRaw}` : waRaw) : '';
    const imgs = clientPhotos(p.images).filter(Boolean).map((u) => (u.startsWith('http') ? u : `${origin}${u}`));
    const ogImg = imgs[0] || `${origin}/board-assets/flowkase-logo.png`;
    const slabs = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
    const moq = slabs[0]?.min || p.minQty || 1;
    const startPrice = slabs[0]?.price ?? p.startingAt ?? 0;
    const bestPrice = slabs.length ? slabs[slabs.length - 1].price : startPrice;
    const showPrice = req.query.prices !== '0';
    const taxName = s.taxName || 'GST';
    const gstRate = raw.gstRate ?? s.gstRate ?? 18;
    const pageUrl = `${origin}/p/${encodeURIComponent(p.slug || p.id)}`;
    const desc = p.short || p.description || `${p.name} — MOQ ${moq} ${p.unitLabel || 'pcs'}${showPrice && startPrice ? ` from ${moneyText(startPrice)}` : ''} by ${brandName}`;
    const boot = JSON.stringify({
      id: p.id, slug: p.slug, name: p.name, category: p.category?.name || '', sku: p.sku || '', model: p.model || '',
      size: p.size || (Array.isArray(p.sizes) ? p.sizes.join(', ') : ''),
      short: p.short || '', description: p.description || '', unitLabel: p.unitLabel || 'pcs', minQty: moq,
      showPrice, startPrice, bestPrice, slabs, variants: publicVariants(raw, p, stockOn(raw)).map((v) => ({ id: v.id, name: v.name, inStock: v.inStock, slabs: showPrice ? slabs.map((t) => ({ min: t.min, price: variantUnit(raw, p, variantById(raw, v.id), t.min) })) : [] })), gstRate, taxName, imgs,
      facts: [
        ['Category', p.category?.name || ''],
        ['SKU / Model', [p.sku, p.model].filter(Boolean).join(' · ')],
        ['MOQ', `${moq} ${p.unitLabel || 'pcs'}`],
        ['Roll width', sizePriceOf(raw) ? `${sizePriceOf(raw).rollWidth} in` : ''],
        ['Size', p.size || (Array.isArray(p.sizes) ? p.sizes.join(', ') : '')],
        ['Weight', p.weight || ''],
        ['Material', p.material || ''],
        ['Packaging', p.packaging || ''],
        ['Turnaround', p.turnaround || ''],
      ].filter((x) => x[1]),
      brand: { name: brandName, color: brandColor, logo: s.logoUrl || `${origin}/board-assets/flowkase-logo.png`, wa },
      pageUrl, teamView, sizePrice: sizePriceOf(raw), rateLabel: rateLabel(raw), videos: raw.videos || [],
      videoUrl: /^https:\/\//i.test(raw.videoUrl || '') ? raw.videoUrl : '',
    }).replace(/</g, '\\u003c');

    res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self'; img-src 'self' data: blob: https: http:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" type="image/png" href="/favicon.png" />
<title>${esc(p.name)} — ${esc(brandName)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="product"><meta property="og:title" content="${esc(p.name)} — ${esc(brandName)}">
<meta property="og:description" content="${esc(desc)}"><meta property="og:image" content="${esc(ogImg)}"><meta property="og:url" content="${esc(pageUrl)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(ogImg)}">
<style>
@font-face{font-family:'Inter';src:url('/fonts/Inter-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-SemiBold.ttf') format('truetype');font-weight:600;font-display:swap}
@font-face{font-family:'Inter';src:url('/fonts/Inter-Bold.ttf') format('truetype');font-weight:700;font-display:swap}
:root{--c:${brandColor};--ink:#18171A;--muted:#6f6b72;--line:#e7e4de;--bg:#f6f5f2;--soft:#f1efea}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 'Inter',system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.top{background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:10}
.top-in{max-width:1240px;margin:0 auto;padding:12px clamp(14px,2.5vw,28px);display:flex;align-items:center;gap:10px}
.mark{width:34px;height:34px;border-radius:9px;border:1px solid var(--line);overflow:hidden;flex-shrink:0}.mark img{width:100%;height:100%;object-fit:cover}
.fk{font-weight:800;font-size:18px;flex:1}.fk em{font-family:Georgia,serif;font-style:italic;color:var(--c);margin-left:1px}
.wa{display:inline-flex;align-items:center;gap:6px;background:#eef9f2;border:1px solid #bfe5cf;color:#0e7a43;padding:7px 14px;border-radius:999px;font-weight:600;font-size:13.5px;text-decoration:none}
.wrap{max-width:1240px;margin:0 auto;padding:clamp(16px,2.5vw,28px) clamp(14px,2.5vw,28px) 60px}
.grid{display:grid;grid-template-columns:1.05fr 1fr;gap:28px;align-items:start}
@media(max-width:860px){.grid{grid-template-columns:1fr;gap:18px}}
.card{background:#fff;border:1px solid var(--line);border-radius:16px;padding:clamp(16px,2.2vw,24px)}
.main-img{aspect-ratio:1;background:var(--soft);border-radius:14px;overflow:hidden;border:1px solid var(--line);display:flex;align-items:center;justify-content:center}
.main-img img{width:100%;height:100%;object-fit:contain;background:#fff}
.thumbs{display:flex;gap:8px;margin-top:10px;overflow-x:auto}.thumbs img{width:62px;height:62px;object-fit:cover;border-radius:9px;border:2px solid transparent;cursor:pointer;background:#fff}.thumbs img.on{border-color:var(--c)}
.cat{display:inline-block;background:var(--soft);color:var(--ink);font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;margin-bottom:8px}
h1{font-size:clamp(22px,3vw,32px);line-height:1.15;margin:0 0 8px}
.price{font-size:26px;font-weight:800;margin:10px 0 4px}.price small{font-size:13px;font-weight:500;color:var(--muted)}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13.5px}th,td{padding:8px 4px;border-bottom:1px solid var(--line);text-align:left}th{color:var(--muted);font-size:12px}td:last-child,th:last-child{text-align:right;font-weight:600}
.facts{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;font-size:13.5px;margin:14px 0}.facts span:nth-child(odd){color:var(--muted)}
.cta-row{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
.qbox{width:100px;padding:11px 12px;border:1px solid var(--line);border-radius:10px;font:600 15px inherit}
.btn{flex:1;min-width:160px;background:var(--c);color:#fff;border:0;border-radius:10px;padding:12px 18px;font:600 14.5px inherit;cursor:pointer}
.btn-wa{background:#128c7e}
.pdf-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
.pdf-lbl{font-size:12.5px;font-weight:600;color:var(--muted)}
.pdf-btn{display:inline-flex;align-items:center;gap:5px;padding:7px 13px;border-radius:999px;background:var(--ink);color:#fff;font-size:12.5px;font-weight:600;text-decoration:none;border:1px solid var(--ink);white-space:nowrap}
.pdf-btn.alt{background:#fff;color:var(--ink);border-color:var(--line)}
dialog{border:0;border-radius:16px;max-width:460px;width:94vw;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,.22)}dialog::backdrop{background:rgba(24,23,26,.45)}
dialog input,dialog textarea{width:100%;padding:10px 12px;border:1px solid #d5d1c8;border-radius:9px;margin:6px 0 10px;font:inherit}
</style></head><body>
<header class="top"><div class="top-in"><span class="mark"><img src="${esc(s.logoUrl || `${origin}/board-assets/flowkase-logo.png`)}" alt="${esc(brandName)}" /></span><div class="fk">${brandName.toLowerCase() === 'flowkase' ? 'Flow<em>Kase</em>' : esc(brandName)}</div>${wa ? `<a class="wa" href="https://wa.me/${wa}?text=${encodeURIComponent(`Hi, I want details & quote for ${p.name}: ${pageUrl}`)}" target="_blank" rel="noopener">WhatsApp</a>` : ''}</div></header>
${teamView ? '<div style="background:#fbf1e2;color:#8f5208;font-weight:600;font-size:13.5px;text-align:center;padding:9px 14px">Customer view, only for your team. Nothing can be ordered from here.</div>' : ''}<main class="wrap"><div id="app"></div></main>
<dialog id="dlg"><form method="dialog" id="ef"><h3 style="margin:0 0 6px">Request quote for ${esc(p.name)}</h3><div id="eLine" style="color:#6f6b72;font-size:13px;margin-bottom:10px"></div><input name="name" placeholder="Your name *" required><input name="company" placeholder="Company / Brand"><input name="phone" placeholder="Mobile / WhatsApp *" required inputmode="tel"><input name="email" placeholder="Email (optional)" type="email"><textarea name="note" rows="3" placeholder="Branding requirements, delivery city & target date..."></textarea><div id="err" style="color:#b42318;font-size:13px;margin-bottom:8px"></div><div style="display:flex;gap:8px"><button type="button" onclick="dlg.close()" style="padding:11px 16px;border-radius:10px;border:1px solid #d5d1c8;background:#fff;cursor:pointer">Cancel</button><button class="btn" style="flex:1">Submit enquiry</button></div></form></dialog>
<script src="/board-assets/shared.js?v=1"></script><script>const P=${boot};const abs=(u)=>u;const per=P.sizePrice?P.rateLabel:P.unitLabel;
const $=(id)=>document.getElementById(id);const e=(s)=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const inr=(n)=>${JSON.stringify(currencySymbol()).replace(/</g, '\\u003c')}+Number(n).toLocaleString('${numberLocale()}',{minimumFractionDigits:Number(n)%1?2:0,maximumFractionDigits:2});
const pickV=()=>{const x=$('vsel');return x?P.variants.find(v=>v.id===x.value):null};
const wh=()=>[$('szW')?$('szW').value:'',$('szH')?$('szH').value:''];const sized=()=>!!P.sizePrice&&!pickV();const rateAt=(q)=>{const S=(pickV()||{}).slabs||P.slabs;if(!S.length)return P.startPrice;let u=S[0].price;for(const s of S)if(q>=s.min)u=s.price;return u};
const unitAt=(q)=>sized()?FK.unit(P.sizePrice,rateAt(q),...wh()):rateAt(q);
const showV=(i)=>{document.querySelector('.main-img').innerHTML=FK.video(P.videos[i],abs);document.querySelectorAll('.thumbs>*').forEach(x=>x.classList.toggle('on',x.dataset.v===String(i)));document.querySelector('.fk-video').play().catch(()=>{})};
const showI=(el)=>{document.querySelector('.main-img').innerHTML='<img id="mimg" src="'+e(el.src)+'" alt="">';document.querySelectorAll('.thumbs>*').forEach(x=>x.classList.toggle('on',x===el))};
const gallery=(P.imgs.length?'<div class="main-img"><img id="mimg" src="'+e(P.imgs[0])+'" alt="'+e(P.name)+'"></div>':P.videos.length?'<div class="main-img">'+FK.video(P.videos[0],abs)+'</div>':'<div class="main-img" style="color:#6f6b72">No photo</div>')+(P.imgs.length+P.videos.length>1?'<div class="thumbs">'+P.imgs.map((u,i)=>'<img src="'+e(u)+'" class="'+(i?'':'on')+'" onclick="showI(this)">').join('')+P.videos.map((v,i)=>FK.videoThumb(v,abs,'data-v="'+i+'" onclick="showV('+i+')"')).join('')+'</div>':'')+(P.videoUrl?'<p style="margin:10px 0 0"><a href="'+e(P.videoUrl)+'" target="_blank" rel="noopener" style="color:var(--c);font-weight:600">Watch the video</a></p>':'');
const slabHtml=P.showPrice&&P.slabs.length>1?'<table><tr><th>Quantity</th><th>Rate per '+e(per)+'</th></tr>'+P.slabs.map((s,i)=>'<tr><td>'+s.min+(P.slabs[i+1]?' – '+(P.slabs[i+1].min-1):'+')+' '+e(P.unitLabel)+'</td><td>'+inr(s.price)+'</td></tr>').join('')+'</table>':'';
const priceHtml=P.showPrice&&P.startPrice?'<div class="price" id="pPrice">'+inr(P.startPrice)+(P.sizePrice?' <small>per '+e(per)+'</small>':'')+(P.bestPrice!==P.startPrice?' <small>from '+inr(P.bestPrice)+' in bulk</small>':'')+' <small>+ '+P.gstRate+'% '+e(P.taxName)+'</small></div>':'<div class="price" id="pPrice"><small>Price on request</small></div>';
const optHtml=P.variants.length?'<label style="display:block;font-size:13px;color:var(--muted);margin-top:8px">Option / Size<select id="vsel" class="qbox" style="display:block;width:100%;margin-top:4px">'+(P.sizePrice?'<option value="">My own size</option>':P.showPrice&&P.startPrice?'<option value="">Standard'+(P.size?' ('+e(P.size)+')':'')+' — '+inr(P.startPrice)+'</option>':'<option value="">Standard'+(P.size?' ('+e(P.size)+')':'')+'</option>')+P.variants.map(v=>{const vp=P.showPrice&&v.slabs&&v.slabs.length?' — '+inr(v.slabs[0].price):'';return '<option value="'+e(v.id)+'">'+e(v.name)+vp+(v.inStock===false?' (made to order)':'')+'</option>'}).join('')+'</select></label>':'';
$('app').innerHTML='<div class="grid"><div>'+gallery+'</div><div class="card">'+(P.category?'<span class="cat">'+e(P.category)+'</span>':'')+'<h1>'+e(P.name)+'</h1>'+(P.short?'<p style="color:var(--muted);margin:0 0 8px">'+e(P.short)+'</p>':'')+priceHtml+slabHtml+'<div class="facts">'+P.facts.map(f=>'<span>'+e(f[0])+'</span><span>'+e(f[1])+'</span>').join('')+'</div>'+(P.description?'<p style="white-space:pre-line;font-size:14px;color:#3d3a40;border-top:1px solid var(--line);padding-top:12px">'+e(P.description)+'</p>':'')+optHtml+(P.sizePrice?'<div id="szBox"><div style="font-size:13.5px;font-weight:600;margin-top:12px">Your print size</div>'+FK.fields('sz','','')+'<div class="fk-warn" id="szWarn"></div></div>':'')+'<div class="cta-row"><input class="qbox" id="qty" type="number" min="1" value="'+P.minQty+'" aria-label="Quantity"><button class="btn" id="enqBtn">Request Quote</button>'+(P.brand.wa?'<a class="btn btn-wa" style="text-align:center;text-decoration:none" id="waBtn" target="_blank" rel="noopener">WhatsApp</a>':'')+'</div><div class="pdf-bar"><span class="pdf-lbl">Product PDF:</span>'+(P.showPrice?'<a class="pdf-btn" target="_blank" rel="noopener" href="/api/p/'+encodeURIComponent(P.slug||P.id)+'/products-pdf?prices=1">With price</a>':'')+'<a class="pdf-btn'+(P.showPrice?' alt':'')+'" target="_blank" rel="noopener" href="/api/p/'+encodeURIComponent(P.slug||P.id)+'/products-pdf?prices=0">Without price</a></div><div id="est" style="margin-top:8px;font-size:13px;color:var(--muted)"></div></div></div>';
const upd=()=>{const q=Math.max(1,Number($('qty').value)||1);const v=pickV();if($('szBox'))$('szBox').style.display=sized()?'':'none';const why=sized()?FK.problem(P.sizePrice,...wh()):'';if($('szWarn'))$('szWarn').textContent=wh()[0]&&wh()[1]?why:'';if(why){if($('pPrice')&&P.showPrice&&P.startPrice)$('pPrice').innerHTML=inr(rateAt(q))+' <small>per '+e(per)+' + '+P.gstRate+'% '+e(P.taxName)+'</small>';$('est').textContent=''}else if(P.showPrice&&P.startPrice){const u=unitAt(q);const pp=$('pPrice');if(pp)pp.innerHTML=inr(u)+(sized()?' <small>per piece ('+inr(rateAt(q))+' / '+e(per)+')</small>':'')+' <small>+ '+P.gstRate+'% '+e(P.taxName)+'</small>';const lbl=v?'pcs':P.unitLabel;$('est').textContent=q+' '+lbl+' × '+inr(u)+' = '+inr(u*q)+' (+ '+P.gstRate+'% '+P.taxName+')'}if($('waBtn'))$('waBtn').href='https://wa.me/'+P.brand.wa+'?text='+encodeURIComponent('Hi, interested in '+P.name+(v?' — '+v.name:sized()&&FK.text(...wh())?' — '+FK.text(...wh()):'')+' (Qty: '+q+' '+(v?'pcs':P.unitLabel)+') — '+P.pageUrl)};
$('qty').oninput=upd;if($('szW')){$('szW').oninput=upd;$('szH').oninput=upd}if($('vsel'))$('vsel').onchange=upd;upd();
$('enqBtn').onclick=()=>{const v=pickV();if(P.teamView){$('est').textContent='This is only a preview.';return}if(sized()){const why=FK.problem(P.sizePrice,...wh());if(why){$('szWarn').textContent=why;$('szW').focus();return}}$('eLine').textContent=(Math.max(1,Number($('qty').value)||1))+' '+(v?'pcs':P.unitLabel)+' · '+P.name+(v?' — '+v.name:sized()?' — '+FK.text(...wh()):'');$('dlg').showModal()};
$('ef').onsubmit=async(ev)=>{ev.preventDefault();const fd=Object.fromEntries(new FormData(ev.target));fd.qty=Math.max(1,Number($('qty').value)||1);fd.variantId=(pickV()||{}).id||'';fd.size=sized()?FK.text(...wh()):'';$('err').textContent='';try{const r=await fetch('/api/p/'+encodeURIComponent(P.slug||P.id)+'/enquiry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(fd)});const d=await r.json();if(!r.ok)throw new Error(d.error||'Failed');$('app').innerHTML='<div class="card"><h1>Quote Request Received!</h1><p style="color:var(--muted)">Reference '+e(d.reference)+' created. Our team will message you on WhatsApp shortly.</p></div>';$('dlg').close()}catch(x){$('err').textContent=x.message}};
</script></body></html>`);
  };

  r.get('/p/:slug', renderSingleProduct);
  r.get('/product/:slug', renderSingleProduct);

  r.get('/api/p/:slug/products-pdf', (req, res) => {
    const raw = col('products').find((x) => (x.slug === req.params.slug || x.id === req.params.slug) && x.active !== false);
    if (!raw) return res.status(404).type('text').send('Product not found');
    const p = withMeta(raw, null);
    const s = getSettings();
    const rawBrand = String(s.workspaceName || s.storeName || '').trim();
    const brandName = !rawBrand || /koncept\s*print/i.test(rawBrand) ? 'FlowKase' : rawBrand;
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const origin = `${proto}://${host}`;
    const showPrice = req.query.prices !== '0';
    const tiers = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
    const basePdf = `/api/p/${encodeURIComponent(p.slug || p.id)}/products-pdf`;
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: http: data:");
    res.setHeader('X-Robots-Tag', 'noindex');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderProductsPdfHtml({
      title: p.name,
      subtitle: p.category?.name || '',
      brand: {
        name: brandName,
        logo: s.logoUrl || '',
        color: s.brandColor || '#6B1D2F',
        phone: s.whatsapp || s.phone || '',
        email: s.email || '',
        gstin: s.gstin || '',
        currency: currencySymbol(s),
        locale: numberLocale(s),
      },
      products: [{
        name: p.name,
        sku: p.sku || '',
        model: p.model || '',
        category: p.category?.name || '',
        short: p.short || '',
        description: p.description || '',
        images: clientPhotos(p.images || []).filter(Boolean),
        minQty: tiers[0]?.min || p.minQty || 1,
        unitLabel: p.unitLabel || 'pcs',
        size: p.size || (Array.isArray(p.sizes) ? p.sizes.join(', ') : ''),
        material: p.material || '',
        weight: p.weight || '',
        ready: readyNote(p),
        startingAt: tiers[0]?.price ?? p.startingAt ?? 0,
        lowestUnit: tiers.length ? tiers[tiers.length - 1].price : (p.startingAt ?? 0),
        tiers,
        gstRate: raw.gstRate ?? s.gstRate ?? 18,
        rateLabel: rateLabel(raw),
        variants: publicVariants(raw, p, stockOn(raw)).map((v) => ({ id: v.id, name: v.name, unit: showPrice ? v.unit : null })),
      }],
      showPrice,
      allowPriceToggle: true,
      withPriceUrl: `${basePdf}?prices=1`,
      withoutPriceUrl: `${basePdf}?prices=0`,
      taxName: s.taxName || 'GST',
      showGst: true,
      origin,
    }));
  });

  r.post('/api/p/:slug/enquiry', rateLimit({ tier: 'catalogue-enquiry', windowMs: 10 * 60e3, max: 12 }), (req, res) => {
    const p = col('products').find((x) => (x.slug === req.params.slug || x.id === req.params.slug) && x.active !== false);
    if (!p) return res.status(404).json({ error: 'Product not found' });
    const b = req.body || {};
    const name = str(b.name, 120);
    const phone = str(b.phone, 30);
    if (!name || !/^[+\d\s-]{8,16}$/.test(phone)) return res.status(400).json({ error: 'Please add your name and a valid mobile number.' });
    const noSize = missingSize({ productId: p.id, variantId: b.variantId, size: b.size });
    if (noSize) return res.status(400).json({ error: noSize });
    // Never under the product's minimum (a size or colour may be, as they add up together).
    const moq = p.tiers?.length ? Math.max(1, Math.min(...p.tiers.map((x) => Number(x.min) || 1))) : 1;
    const asked = Math.floor(Number(b.qty) || moq);
    const qty = b.variantId ? Math.max(1, asked) : Math.max(moq, asked);
    const company = str(b.company, 140) || name;
    const slug = linkSlug(`${company}-${p.name}`, 'product-enquiry');
    const sc = insert('showcases', {
      number: code('SK'), slug, title: `${p.name} enquiry`, clientName: name, company, phone, email: str(b.email, 120).toLowerCase(),
      budgetLabel: '', notes: str(b.note, 1000), discountPct: 0, validityDays: 14, productIds: [p.id],
      shortlist: [{ productId: p.id, qty, selections: {}, ...lineVariant({ productId: p.id, variantId: b.variantId, size: b.size }), brandingNote: '', mockupUrl: '', mockupStatus: 'pending', mockupFeedback: '' }],
      quoteStatus: 'draft', quoteVersion: 1, poNumber: '', approvedBy: '', views: 0, source: 'product_link',
    });
    insert('leads', {
      name, company, phone, email: sc.email, city: '', requirement: `${qty} × ${p.name}`, notes: sc.notes, value: 0, tags: ['product-link'],
      stage: 'new', source: 'website', temperature: 'hot', nextFollowUp: new Date().toISOString(), followUpNote: 'Reply to product share enquiry',
      ownerId: '', showcaseId: sc.id, lastContactAt: new Date().toISOString(), history: [{ at: new Date().toISOString(), by: 'Product link', text: `Enquiry from /p/${p.slug}` }],
    });
    insert('activities', { action: 'Product link enquiry', item: `${qty} × ${p.name}`, ref: sc.number, customer: company, by: 'Client', at: new Date().toISOString() });
    res.json({ ok: true, reference: sc.number });
  });
  return r;
}

// Public page where a client builds their own gift box from the slots the team set up.
import { col, findById, getSettings } from './db.js';
import { currencySymbol, numberLocale, moneyText } from './money.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderGiftPage(req, res) {
  const box = findById('giftBoxes', req.params.id);
  const inv = req.query.i ? col('giftInvites').find((x) => x.token === String(req.query.i).slice(0, 40) && x.boxId === req.params.id) : null;
  const shown = inv?.title || box?.name || '';
  const s = getSettings();
  const brand = /^#[0-9a-f]{6}$/i.test(s.brandColor || '') ? s.brandColor : '#6B1D2F';
  if (!box || box.active === false) return res.status(404).type('html').send('<p style="font-family:sans-serif;padding:24px">This gift box is not available.</p>');
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Build your ${esc(shown)} · ${esc(s.workspaceName || s.storeName || '')}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f2ef;color:#18171a;font:15px/1.45 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:20px 16px 140px}h1{font-size:24px;letter-spacing:-.5px;margin:6px 0 4px}.muted{color:#6b6870}
.brand{font-weight:700;color:${brand};font-size:13px;letter-spacing:.6px;text-transform:uppercase}
.slot{background:#fff;border:1px solid #e3e1db;border-radius:14px;padding:14px;margin-top:14px}
.slot h2{font-size:16px;margin:0 0 2px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-top:10px}
.p{border:1.5px solid #e3e1db;border-radius:12px;padding:8px;cursor:pointer;background:#fff;text-align:left;font:inherit;display:flex;flex-direction:column;justify-content:flex-start;gap:4px}
.p img,.p .ph{width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;background:#eae8e3;display:block}
.p b{display:block;font-size:13.5px;margin-top:6px}.p span{font-size:13px;color:#6b6870}.p.on{border-color:${brand};box-shadow:0 0 0 2px ${brand}22}
.form{background:#fff;border:1px solid #e3e1db;border-radius:14px;padding:14px;margin-top:14px;display:grid;gap:10px}
input,textarea{font:inherit;padding:11px 12px;border:1px solid #d3d0c8;border-radius:10px;width:100%}
.bar{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #e3e1db;padding:12px 16px}
.bar .in{max-width:760px;margin:0 auto;display:flex;gap:12px;align-items:center}.bar .sum{flex:1}.big{font-size:19px;font-weight:700}
button.go{background:${brand};color:#fff;border:0;border-radius:10px;padding:13px 18px;font:600 15px system-ui;cursor:pointer}
.err{color:#b42318;font-size:13.5px;margin-top:6px}.done{background:#e7f3ec;border-radius:14px;padding:18px;margin-top:18px}
</style></head><body><div class="wrap">
<div class="brand">${esc(s.workspaceName || s.storeName || '')}</div>
${inv ? `<div class="muted" style="font-weight:600">For ${esc(inv.company || inv.clientName)}</div>` : ''}<h1>Build your ${esc(shown)}</h1><div class="muted">${esc(box.description || 'Pick an item for each part of the box. The price updates as you choose.')}</div>${Number(box.budgetPerBox) > 0 || Number(box.maxItems) > 0 ? `<div class="muted" style="margin-top:6px;font-weight:600">${[Number(box.budgetPerBox) > 0 ? `Budget ${moneyText(box.budgetPerBox)} per box` : '', Number(box.maxItems) > 0 ? `Up to ${Math.floor(Number(box.maxItems))} items` : ''].filter(Boolean).join(' · ')}</div>` : ''}
<div id="slots"></div>
<div class="form"><b>${inv ? 'How many boxes?' : 'Your details'}</b>
<input id="qty" type="number" min="1" inputmode="numeric" placeholder="How many boxes?">
${inv ? '' : `<input id="name" placeholder="Your name"><input id="company" placeholder="Company (optional)">
<input id="phone" inputmode="tel" placeholder="Mobile number"><input id="email" type="email" placeholder="Email (optional)">`}
<textarea id="note" rows="2" placeholder="Anything else? Logo, delivery date… (optional)"></textarea></div>
<div id="msg"></div></div>
<div class="bar"><div class="in"><div class="sum"><div class="muted" style="font-size:12.5px">Per box</div><div class="big" id="per">${esc(currencySymbol(s))}0</div><div class="muted" style="font-size:12.5px" id="tot"></div></div><button class="go" id="send">Send my box</button></div></div>
<script>
const id = ${JSON.stringify(box.id)};
const invite = ${JSON.stringify(inv ? inv.token : '')};
const val = (k) => { const el = document.getElementById(k); return el ? el.value : ''; };
let box = null; const picks = {};
const rs = (n) => ${JSON.stringify(currencySymbol(s))} + (Math.round(n * 100) / 100).toLocaleString('${numberLocale(s)}');
const t = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function price() {
  let per = box.basePackaging || 0;
  for (const sl of box.slots) for (const pid of (picks[sl.index] || [])) { const p = sl.products.find((x) => x.id === pid); if (p) per += p.price; }
  const q = Math.max(Number(document.getElementById('qty').value) || box.minQty, 1);
  document.getElementById('per').textContent = rs(per);
  const items = Object.values(picks).reduce((a, x) => a + x.length, 0);
  const rules = [];
  if (box.budgetPerBox) rules.push(per > box.budgetPerBox ? 'Over budget by ' + rs(per - box.budgetPerBox) : rs(box.budgetPerBox - per) + ' left of ' + rs(box.budgetPerBox) + ' budget');
  if (box.maxItems) rules.push(items + ' of ' + box.maxItems + ' items');
  document.getElementById('tot').textContent = q + ' boxes · ' + rs(per * q) + (rules.length ? ' · ' + rules.join(' · ') : '') + ' (final price confirmed by us)';
  document.getElementById('tot').style.color = (box.budgetPerBox && per > box.budgetPerBox) || (box.maxItems && items > box.maxItems) ? '#b42318' : '';
  document.getElementById('send').disabled = !!((box.budgetPerBox && per > box.budgetPerBox) || (box.maxItems && items > box.maxItems));
}
function perNow() { let per = box.basePackaging || 0; for (const sl of box.slots) for (const pid of (picks[sl.index] || [])) { const p = sl.products.find((x) => x.id === pid); if (p) per += p.price; } return per; }
function draw() {
  document.getElementById('slots').innerHTML = box.slots.map((sl) => '<div class="slot"><h2>' + t(sl.label) + (sl.required ? '' : ' <span class="muted" style="font-weight:400;font-size:13px">(optional)</span>') + '</h2><div class="muted" style="font-size:13px">Pick ' + (sl.maxPick > 1 ? 'up to ' + sl.maxPick : 'one') + '</div><div class="grid">' +
    sl.products.map((p) => '<button class="p' + ((picks[sl.index] || []).includes(p.id) ? ' on' : '') + '" data-s="' + sl.index + '" data-p="' + t(p.id) + '">' + (p.image ? '<img loading="lazy" src="' + t(p.image) + '" alt="">' : '<div class="ph"></div>') + '<b>' + t(p.name) + '</b><span>' + rs(p.price) + (box.budgetPerBox && !(picks[sl.index] || []).includes(p.id) && perNow() + p.price - (sl.maxPick > 1 ? 0 : ((sl.products.find((x) => x.id === (picks[sl.index] || [])[0]) || {}).price || 0)) > box.budgetPerBox ? ' · over budget' : '') + '</span></button>').join('') + '</div></div>').join('');
  document.querySelectorAll('.p').forEach((el) => el.onclick = () => {
    const si = Number(el.dataset.s); const sl = box.slots[si]; const cur = picks[si] || [];
    if (cur.includes(el.dataset.p)) picks[si] = cur.filter((x) => x !== el.dataset.p);
    else {
      const items = Object.values(picks).reduce((a, x) => a + x.length, 0);
      const adds = sl.maxPick > 1 && cur.length < sl.maxPick || !cur.length;
      if (box.maxItems && adds && items >= box.maxItems) { document.getElementById('msg').innerHTML = '<div class="err">Only ' + box.maxItems + ' items fit in this box. Remove one first.</div>'; return; }
      document.getElementById('msg').innerHTML = '';
      picks[si] = sl.maxPick > 1 ? [...cur, el.dataset.p].slice(-sl.maxPick) : [el.dataset.p];
    }
    draw();
  });
  price();
}
fetch('/api/showcases/gift-box/' + encodeURIComponent(id) + (invite ? '?i=' + encodeURIComponent(invite) : '')).then((r) => r.json()).then((d) => { if (d.error) throw new Error(d.error); box = d; document.getElementById('qty').value = Math.max(d.minQty, (d.invite && d.invite.qty) || 0); document.getElementById('qty').min = d.minQty; draw(); })
  .catch((e) => { document.getElementById('msg').innerHTML = '<div class="err">' + t(e.message) + '</div>'; });
document.getElementById('qty').oninput = () => box && price();
document.getElementById('send').onclick = async () => {
  const btn = document.getElementById('send'); const msg = document.getElementById('msg');
  btn.disabled = true; msg.innerHTML = '';
  try {
    const body = { invite, qty: Number(document.getElementById('qty').value), name: val('name'), company: val('company'),
      phone: val('phone'), email: val('email'), note: val('note'),
      picks: Object.entries(picks).map(([slot, productIds]) => ({ slot: Number(slot), productIds })) };
    const r = await fetch('/api/showcases/gift-box/' + encodeURIComponent(id) + '/build', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Could not send');
    document.querySelector('.wrap').innerHTML = '<div class="done"><h1 style="margin-top:0">Thank you!</h1><p>We got your box <b>' + t(d.number) + '</b>: ' + body.qty + ' boxes at about ' + rs(d.perBox) + ' each. We will call you shortly with the final quote and mockup.</p></div>';
    document.querySelector('.bar').remove();
  } catch (e) { msg.innerHTML = '<div class="err">' + t(e.message) + '</div>'; btn.disabled = false; }
};
</script></body></html>`);
}

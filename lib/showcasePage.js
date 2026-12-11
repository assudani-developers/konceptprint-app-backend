import { col, update } from './db.js';
import { hydrateShowcase } from '../routes/showcases.js';

const esc = (s) => String(s || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

export function renderShowcasePage(req, res) {
  const scRaw = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!scRaw) {
    return res.status(404).send(`<!doctype html><html><body style="font-family:sans-serif;padding:48px;background:#faf8f8;color:#171214"><h2>Proposal board not found</h2><p>Ask your Koncept Print representative for an updated link.</p></body></html>`);
  }
  update('showcases', scRaw.id, { views: (scRaw.views || 0) + 1, lastViewedAt: new Date().toISOString() });
  const sc = hydrateShowcase(scRaw, req.user);
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const origin = `${proto}://${host}`;
  const stateJson = JSON.stringify(sc).replace(/<\//g, '<\\/');

  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https: http:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
  );
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${esc(sc.title)} · Koncept Print Proposal Board</title>
  <meta name="robots" content="noindex,nofollow" />
  <style>
    :root{--bg:#faf7f4;--card:#fff;--ink:#171214;--muted:#6f6468;--line:#e9dfe3;--maroon:#6b1d2f;--maroon2:#4e1220;--gold:#9a7038;--ok:#1b6e4a;--soft:#f8ecef}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,'Plus Jakarta Sans',system-ui,sans-serif;line-height:1.5}
    .wrap{max-width:1120px;margin:0 auto;padding:20px 18px 64px}
    .hero{background:linear-gradient(135deg,#fff 0%,#f7edf0 100%);border:1px solid var(--line);border-radius:20px;padding:24px;display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap;align-items:center}
    .eyebrow{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--maroon);background:var(--soft);padding:5px 10px;border-radius:999px}
    h1{font-size:clamp(24px,4vw,36px);margin:10px 0 6px;letter-spacing:-.02em}
    .sub{color:var(--muted);margin:0;font-size:14.5px}
    .summary{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 20px;min-width:250px}
    .total{font-size:30px;font-weight:800;color:var(--maroon);margin:4px 0}
    .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px;margin-top:22px}
    .card{background:var(--card);border:1px solid var(--line);border-radius:16px;overflow:hidden;display:flex;flex-direction:column}
    .imgbox{aspect-ratio:4/3;background:#f3eef0;position:relative;overflow:hidden}
    .imgbox img{width:100%;height:100%;object-fit:cover;transition:transform .35s ease}
    .card:hover .imgbox img{transform:scale(1.06)}
    .body{padding:14px;display:flex;flex-direction:column;gap:8px;flex:1}
    .title{font-weight:700;font-size:15.5px}
    .price{font-weight:700;color:var(--maroon);font-size:15px}
    .btn{border:0;border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer;font-size:13.5px;transition:.15s}
    .btn-m{background:var(--maroon);color:#fff}
    .btn-m:hover{background:var(--maroon2)}
    .btn-o{background:#fff;border:1px solid var(--line);color:var(--ink)}
    .btn-o.on{background:var(--soft);border-color:var(--maroon);color:var(--maroon)}
    .shortlist{margin-top:28px;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px}
    .row{display:flex;gap:12px;align-items:center;flex-wrap:wrap;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--line)}
    .row:last-child{border-bottom:0}
    input{padding:9px 11px;border:1px solid var(--line);border-radius:9px;font:inherit}
    .toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#171214;color:#fff;padding:10px 16px;border-radius:999px;font-size:13.5px;display:none;z-index:20}
  </style>
</head>
<body>
  <div class="wrap" id="app"></div>
  <div class="toast" id="toast"></div>
  <script>
    const ORIGIN = ${JSON.stringify(origin)};
    let sc = ${stateJson};
    const inr = (n) => '₹' + Math.round(Number(n)||0).toLocaleString('en-IN');
    const toast = (m) => { const t=document.getElementById('toast'); t.textContent=m; t.style.display='block'; clearTimeout(window._tt); window._tt=setTimeout(()=>t.style.display='none',2400); };
    async function patch(body, msg) {
      const r = await fetch('/api/showcases/' + encodeURIComponent(sc.slug), { method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
      if (r.ok) { sc = await r.json(); render(); if (msg) toast(msg); }
    }
    function toggle(pid, minQ) {
      const has = (sc.shortlist||[]).some(x=>x.productId===pid);
      const next = has ? sc.shortlist.filter(x=>x.productId!==pid) : [...(sc.shortlist||[]), { productId: pid, qty: minQ||1, selections:{}, brandingNote:'', mockupUrl:'', mockupStatus:'pending' }];
      patch({ shortlist: next }, has ? 'Removed from shortlist' : 'Added to shortlist');
    }
    function setQty(pid, qty) {
      const q = Math.max(1, Number(qty)||1);
      const next = (sc.shortlist||[]).map(x=>x.productId===pid ? {...x, qty: q} : x);
      patch({ shortlist: next }, 'Quantity updated');
    }
    function approveQuote() {
      const po = document.getElementById('po')?.value || '';
      const name = document.getElementById('cname')?.value || sc.clientName || '';
      patch({ quoteStatus: 'approved', poNumber: po, approvedBy: name }, 'Quote approved!');
    }
    function render() {
      const map = Object.fromEntries((sc.shortlist||[]).map(x=>[x.productId,x]));
      const sum = sc.quoteSummary || {};
      const prods = (sc.products||[]).map(p => {
        const img = (p.images&&p.images[0]) ? (p.images[0].startsWith('http') ? p.images[0] : ORIGIN + p.images[0]) : '';
        const on = !!map[p.id];
        return '<div class="card"><div class="imgbox">' + (img ? '<img src="'+img+'" alt=""/>' : '') + '</div><div class="body"><div class="title">'+p.name+'</div><div class="sub">'+(p.short||'')+'</div><div class="price">From '+inr(p.customUnit ?? p.lowestUnit)+' / '+(p.unitLabel||'pc')+'</div><button class="btn btn-o '+(on?'on':'')+'" onclick="toggle(\\''+p.id+'\\','+(p.minQty||1)+')">'+(on?'✓ Shortlisted':'+ Shortlist item')+'</button></div></div>';
      }).join('');
      const shortRows = (sc.shortlist||[]).map(it => '<div class="row"><div><b>'+it.productName+'</b><div class="sub">Unit '+inr(it.unit)+'</div></div><div style="display:flex;gap:8px;align-items:center"><input type="number" min="'+(it.minQty||1)+'" value="'+it.qty+'" style="width:90px" onchange="setQty(\\''+it.productId+'\\', this.value)" /><b>'+inr(it.total)+'</b></div></div>').join('') || '<p class="sub">Tap "+ Shortlist item" on any product above to build your live quote.</p>';
      document.getElementById('app').innerHTML =
        '<div class="hero"><div><span class="eyebrow">Koncept Print · Client Proposal '+sc.number+'</span><h1>'+sc.title+'</h1><p class="sub">Prepared for <b>'+sc.clientName+'</b>'+(sc.company?' · '+sc.company:'')+(sc.budgetLabel?' · '+sc.budgetLabel:'')+'</p></div>' +
        '<div class="summary"><div class="sub">Estimated Quote (incl. '+(sum.gstRate||18)+'% GST)</div><div class="total">'+inr(sum.total)+'</div><div class="sub">'+(sum.itemCount||0)+' items · '+(sum.totalUnits||0)+' units · Status: <b>'+sc.quoteStatus+'</b></div></div></div>' +
        '<div class="grid">'+prods+'</div>' +
        '<div class="shortlist"><h2 style="margin-top:0">Shortlist & Live Quote</h2>'+shortRows+
        ((sc.shortlist||[]).length ? '<div style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap"><input id="cname" placeholder="Your name" value="'+(sc.approvedBy||sc.clientName||'')+'" /><input id="po" placeholder="PO number (optional)" value="'+(sc.poNumber||'')+'" /><button class="btn btn-m" onclick="approveQuote()">'+(sc.quoteStatus==='approved'?'✓ Approved':'Approve Quote')+'</button></div>' : '') +
        '</div>';
    }
    render();
  </script>
</body>
</html>`);
}

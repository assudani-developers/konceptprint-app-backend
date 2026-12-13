import { col, update, getSettings } from './db.js';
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
  const settings = getSettings();
  const allowClientLogo = settings.clientMockups !== false;
  const brandName = settings.workspaceName || settings.storeName || 'Koncept Print';
  const brandInitials = settings.workspaceInitials || 'KP';
  const brandLogo = settings.logoUrl || '';
  const brandColor = /^#[0-9a-f]{6}$/i.test(settings.brandColor || '') ? settings.brandColor : '#6B1D2F';
  const brandingMethods = Array.isArray(settings.brandingMethods) && settings.brandingMethods.length
    ? settings.brandingMethods
    : ['Laser engraving', 'UV print', 'Screen print', 'Embroidery'];
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const origin = `${proto}://${host}`;
  const stateJson = JSON.stringify(sc).replace(/<\//g, '<\\/');

  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob: https: http:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
  );
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${esc(sc.title)} · ${esc(brandName)}</title>
  <meta name="robots" content="noindex,nofollow" />
  <style>
    @font-face{font-family:'Inter';src:url('/fonts/Inter-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
    @font-face{font-family:'Inter';src:url('/fonts/Inter-Medium.ttf') format('truetype');font-weight:500;font-display:swap}
    @font-face{font-family:'Inter';src:url('/fonts/Inter-SemiBold.ttf') format('truetype');font-weight:600;font-display:swap}
    @font-face{font-family:'Inter';src:url('/fonts/Inter-Bold.ttf') format('truetype');font-weight:700;font-display:swap}
    @font-face{font-family:'Instrument Serif';src:url('/fonts/InstrumentSerif-Regular.ttf') format('truetype');font-weight:400;font-display:swap}
    :root{--bg:#f8f7f4;--card:#fff;--ink:#161415;--muted:#716b6e;--line:#e6e3dc;--maroon:${brandColor};--maroon2:#490e1d;--gold:#8a6238;--ok:#146543;--soft:#f6ecef}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--ink);font-family:'Inter',system-ui,sans-serif;line-height:1.5}
    .topbar{background:#fff;border-bottom:1px solid var(--line);padding:12px 18px}
    .topbar-in{max-width:1120px;margin:0 auto;display:flex;align-items:center;gap:10px}
    .logo-mark{width:32px;height:32px;border-radius:8px;background:var(--maroon);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:12.5px;flex-shrink:0}
    .logo-img{height:32px;width:32px;object-fit:contain;border-radius:7px;flex-shrink:0}
    .brand-name{font-family:'Instrument Serif',Georgia,serif;font-size:23px;line-height:1.1;letter-spacing:-.015em;color:var(--ink)}
    .wrap{max-width:1120px;margin:0 auto;padding:20px 18px 64px}
    .hero{background:#fff;border:1px solid var(--line);border-top:3px solid var(--maroon);border-radius:14px;padding:24px;display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap;align-items:center}
    .eyebrow{display:inline-block;font-size:10.5px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--maroon);background:var(--soft);padding:4px 10px;border-radius:6px}
    h1,h2{font-family:'Instrument Serif',Georgia,serif;font-weight:400;letter-spacing:-.02em}
    h1{font-size:clamp(28px,4.5vw,42px);margin:10px 0 6px;line-height:1.08}
    .sub{color:var(--muted);margin:0;font-size:14px}
    .summary{background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:16px 18px;min-width:250px}
    .total{font-size:28px;font-weight:700;color:var(--maroon);margin:4px 0;font-variant-numeric:tabular-nums}
    .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:16px;margin-top:22px}
    .card{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
    .imgbox{aspect-ratio:4/3;background:#f0eee9;position:relative;overflow:hidden}
    .imgbox img{width:100%;height:100%;object-fit:cover;transition:transform .35s cubic-bezier(.23,1,.32,1)}
    .card:hover .imgbox img{transform:scale(1.05)}
    .badge{position:absolute;top:10px;left:10px;background:rgba(22,20,21,.84);color:#fff;font-size:11px;font-weight:600;padding:3px 9px;border-radius:6px}
    .body{padding:14px;display:flex;flex-direction:column;gap:8px;flex:1}
    .title{font-weight:600;font-size:15px}
    .price{font-weight:700;color:var(--maroon);font-size:14.5px;font-variant-numeric:tabular-nums}
    .btn{border:0;border-radius:8px;padding:9px 14px;font-weight:600;cursor:pointer;font-size:13.5px;transition:.14s cubic-bezier(.23,1,.32,1)}
    .btn:disabled{opacity:.55;cursor:not-allowed}
    .btn-m{background:var(--maroon);color:#fff}
    .btn-m:hover:not(:disabled){background:var(--maroon2)}
    .btn-o{background:#fff;border:1px solid #d5d1c8;color:var(--ink)}
    .btn-o.on{background:var(--soft);border-color:var(--maroon);color:var(--maroon)}
    .shortlist{margin-top:28px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px}
    .row{display:flex;gap:12px;align-items:center;flex-wrap:wrap;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--line)}
    .row:last-child{border-bottom:0}
    input,select{padding:9px 11px;border:1px solid #d5d1c8;border-radius:8px;font:inherit;background:#faf9f7}
    .toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#161415;color:#fff;padding:10px 16px;border-radius:9px;font-size:13.5px;display:none;z-index:50}
    .modal-back{position:fixed;inset:0;background:rgba(22,20,21,.62);display:none;align-items:center;justify-content:center;padding:16px;z-index:40}
    .modal-back.open{display:flex}
    .modal{background:#fff;border-radius:16px;max-width:920px;width:100%;max-height:94vh;overflow:auto;padding:22px;border:1px solid var(--line)}
    .editor-grid{display:grid;grid-template-columns:1.25fr 1fr;gap:18px;align-items:start}
    @media(max-width:760px){.editor-grid{grid-template-columns:1fr}}
    .stage-wrap{background:#f0eee9;border:1px solid var(--line);border-radius:12px;overflow:hidden;touch-action:none;cursor:grab;user-select:none}
    .stage-wrap canvas{display:block;width:100%;height:auto}
    .ctrl{display:flex;flex-direction:column;gap:10px}
    .ctrl label{font-size:12.5px;font-weight:600;color:var(--ink);display:flex;justify-content:space-between;gap:8px}
    .ctrl input[type=range]{width:100%;padding:0;accent-color:var(--maroon)}
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-in">
      ${brandLogo ? `<img class="logo-img" src="${esc(brandLogo.startsWith('http') ? brandLogo : origin + brandLogo)}" alt="${esc(brandName)}" />` : `<span class="logo-mark">${esc(brandInitials)}</span>`}
      <span class="brand-name">${esc(brandName)}</span>
    </div>
  </header>
  <div class="wrap" id="app"></div>
  <div class="modal-back" id="mockupModal">
    <div class="modal">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:14px">
        <div>
          <span class="eyebrow">Interactive Logo Mockup Studio</span>
          <h2 id="mTitle" style="margin:6px 0 0;font-size:20px">Place your logo</h2>
        </div>
        <button class="btn btn-o" onclick="closeEditor()">Close</button>
      </div>
      <div class="editor-grid">
        <div>
          <div class="stage-wrap">
            <canvas id="mockCanvas" width="800" height="600"></canvas>
          </div>
          <p class="sub" style="margin-top:8px;font-size:12px">Drag directly on the preview to position your logo. Use sliders to resize, rotate, or match surface blend.</p>
        </div>
        <div class="ctrl">
          <div>
            <label>1. Upload your logo (PNG / SVG / JPG)</label>
            <input type="file" id="logoUpload" accept="image/*" style="width:100%;margin-top:4px" onchange="handleLogoFile(this.files[0])" />
          </div>
          <div>
            <label><span>Logo size</span><span id="lblScale">28%</span></label>
            <input type="range" id="rngScale" min="8" max="90" value="28" oninput="updateLogoCtrl()" />
          </div>
          <div>
            <label><span>Rotation</span><span id="lblRot">0°</span></label>
            <input type="range" id="rngRot" min="-180" max="180" value="0" oninput="updateLogoCtrl()" />
          </div>
          <div>
            <label><span>Opacity</span><span id="lblAlpha">95%</span></label>
            <input type="range" id="rngAlpha" min="25" max="100" value="95" oninput="updateLogoCtrl()" />
          </div>
          <div>
            <label>Surface finish blend</label>
            <select id="selBlend" style="width:100%;margin-top:4px" onchange="updateLogoCtrl()">
              <option value="source-over">Normal (Full colour UV / DTF)</option>
              <option value="multiply">Multiply (Laser / Deboss print)</option>
              <option value="screen">Light ink / White screen</option>
            </select>
          </div>
          <label style="justify-content:flex-start;align-items:center;font-weight:600;cursor:pointer">
            <input type="checkbox" id="chkStripWhite" onchange="redrawCanvas()" />
            Remove white background from JPG logo
          </label>
          <div>
            <label>Branding method</label>
            <select id="selMethod" style="width:100%;margin-top:4px">
              ${brandingMethods.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}
            </select>
          </div>
          <div>
            <label>Placement note</label>
            <input type="text" id="txtBrandNote" placeholder="e.g. Center front 2.5 inch logo" style="width:100%;margin-top:4px" />
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">
            <button class="btn btn-o" onclick="resetLogoPos()">Center logo</button>
            <button class="btn btn-m" id="btnSaveMockup" style="flex:1" onclick="saveClientMockup()">Save Mockup to Proposal</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div class="toast" id="toast"></div>
  <script>
    const ORIGIN = ${JSON.stringify(origin)};
    const ALLOW_CLIENT_LOGO = ${JSON.stringify(allowClientLogo)};
    let sc = ${stateJson};
    const inr = (n) => '₹' + Math.round(Number(n)||0).toLocaleString('en-IN');
    const toast = (m) => { const t=document.getElementById('toast'); t.textContent=m; t.style.display='block'; clearTimeout(window._tt); window._tt=setTimeout(()=>t.style.display='none',2600); };

    const ed = { product: null, bgImg: null, logoImg: null, cleanLogoCanvas: null, x: 0.5, y: 0.5, scale: 0.28, rot: 0, alpha: 0.95, blend: 'source-over', dragging: false, dx: 0, dy: 0 };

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
    async function approveQuote() {
      const po = document.getElementById('po')?.value || '';
      const name = document.getElementById('cname')?.value || sc.clientName || '';
      const input = document.getElementById('apfiles');
      const files = [...(sc.approvalFiles || [])];
      try {
        for (const f of (input && input.files ? [...input.files] : []).slice(0, 5 - files.length)) {
          const fd = new FormData(); fd.append('file', f);
          const r = await fetch('/api/uploads', { method: 'POST', body: fd });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || 'Could not upload ' + f.name);
          files.push({ url: d.url, name: d.name || f.name });
        }
      } catch (e) { toast(e.message || 'Upload failed'); return; }
      patch({ quoteStatus: 'approved', poNumber: po, approvedBy: name, approvalFiles: files }, 'Quote approved!');
    }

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
        const method = document.getElementById('selMethod').value;
        const noteText = document.getElementById('txtBrandNote').value.trim();
        const combinedNote = [method, noteText].filter(Boolean).join(' · ');
        const fd = new FormData();
        fd.append('file', blob, 'client-mockup.png');
        fd.append('productId', ed.product.id);
        fd.append('brandingNote', combinedNote);
        fd.append('clientName', sc.approvedBy || sc.clientName || 'Client');
        fd.append('placement', JSON.stringify({ x: ed.x, y: ed.y, scale: ed.scale, rotation: ed.rot, opacity: ed.alpha, blend: ed.blend }));
        const r = await fetch('/api/showcases/' + encodeURIComponent(sc.slug) + '/mockup', { method: 'POST', body: fd });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Failed to save mockup');
        sc = data.showcase;
        closeEditor();
        render();
        toast('Logo mockup saved to proposal!');
      } catch (err) {
        toast(err.message || 'Could not save mockup');
      } finally {
        btn.disabled = false; btn.textContent = 'Save Mockup to Proposal';
      }
    }

    function render() {
      const map = Object.fromEntries((sc.shortlist||[]).map(x=>[x.productId,x]));
      const sum = sc.quoteSummary || {};
      const prods = (sc.products||[]).map(p => {
        const shortItem = map[p.id];
        const rawImg = (shortItem && shortItem.mockupUrl) ? shortItem.mockupUrl : ((p.images&&p.images[0]) ? p.images[0] : '');
        const img = rawImg ? (rawImg.startsWith('http') ? rawImg : ORIGIN + rawImg) : '';
        const on = !!shortItem;
        const mockBtn = ALLOW_CLIENT_LOGO ? '<button class="btn btn-o" style="margin-top:6px" onclick="openEditor(\\''+p.id+'\\')">'+(shortItem?.mockupUrl ? 'Edit Logo Mockup' : 'Place Your Logo')+'</button>' : '';
        return '<div class="card"><div class="imgbox">' + (img ? '<img src="'+img+'" alt=""/>' : '') + (shortItem?.mockupUrl ? '<span class="badge">Logo placed</span>' : '') + '</div><div class="body"><div class="title">'+p.name+'</div><div class="sub">'+(p.short||'')+'</div><div class="price">From '+inr(p.customUnit ?? p.lowestUnit)+' / '+(p.unitLabel||'pc')+'</div><button class="btn btn-o '+(on?'on':'')+'" onclick="toggle(\\''+p.id+'\\','+(p.minQty||1)+')">'+(on?'✓ Shortlisted':'+ Shortlist item')+'</button>'+mockBtn+'</div></div>';
      }).join('');
      const shortRows = (sc.shortlist||[]).map(it => {
        const mockBtn = ALLOW_CLIENT_LOGO ? '<button class="btn btn-o" onclick="openEditor(\\''+it.productId+'\\')">'+(it.mockupUrl ? 'Edit Mockup' : 'Place Logo')+'</button>' : '';
        return '<div class="row"><div><b>'+it.productName+'</b><div class="sub">Unit '+inr(it.unit)+(it.brandingNote ? ' · '+it.brandingNote : '')+'</div></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'+mockBtn+'<input type="number" min="'+(it.minQty||1)+'" value="'+it.qty+'" style="width:86px" onchange="setQty(\\''+it.productId+'\\', this.value)" /><b>'+inr(it.total)+'</b></div></div>';
      }).join('') || '<p class="sub">Tap "+ Shortlist item" or "Place Your Logo" on any product above to build your live quote & mockup.</p>';
      document.getElementById('app').innerHTML =
        '<div class="hero"><div><span class="eyebrow">Koncept Print · Client Proposal '+sc.number+'</span><h1>'+sc.title+'</h1><p class="sub">Prepared for <b>'+sc.clientName+'</b>'+(sc.company?' · '+sc.company:'')+(sc.budgetLabel?' · '+sc.budgetLabel:'')+'</p></div>' +
        '<div class="summary"><div class="sub">Estimated Quote (incl. '+(sum.gstRate||18)+'% GST)</div><div class="total">'+inr(sum.total)+'</div><div class="sub">'+(sum.itemCount||0)+' items · '+(sum.totalUnits||0)+' units · Status: <b>'+sc.quoteStatus+'</b></div></div></div>' +
        '<div class="grid">'+prods+'</div>' +
        '<div class="shortlist"><h2 style="margin-top:0">Shortlist, Logo Mockups & Live Quote</h2>'+shortRows+
        ((sc.shortlist||[]).length ? '<div style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap"><input id="cname" placeholder="Your name" value="'+(sc.approvedBy||sc.clientName||'')+'" /><input id="po" placeholder="PO number (optional)" value="'+(sc.poNumber||'')+'" /><label style="display:flex;align-items:center;gap:6px;font-size:13px;color:#555">Attach PO / files <input id="apfiles" type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.webp,.zip,.ai,.cdr,.eps,.psd,.svg" style="max-width:210px" /></label>'+((sc.approvalFiles||[]).length ? '<div style="width:100%;font-size:13px;color:#555">Attached: '+(sc.approvalFiles||[]).map(f=>'<a href="'+f.url+'" target="_blank" rel="noopener">'+String(f.name).replace(/[<>&"]/g,'')+'</a>').join(', ')+'</div>' : '')+'<button class="btn btn-m" onclick="approveQuote()">'+(sc.quoteStatus==='approved'?'✓ Approved':'Approve Quote')+'</button></div>' : '') +
        '</div>';
    }
    render();
  </script>
</body>
</html>`);
}

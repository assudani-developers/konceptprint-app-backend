import { col, update, getSettings } from './db.js';
import { hydrateShowcase } from '../routes/showcases.js';
import { publicShowcase } from './showcaseAccess.js';
import { currencySymbol, numberLocale } from './money.js';

// Bump when public/board/* changes so browsers fetch the new files.
const BOARD_VERSION = '9';

// Link previews (WhatsApp, Facebook, search engines) open the page too; that isn't the client.
export const isBot = (req) => /bot|crawl|spider|preview|facebookexternalhit|whatsapp\/|telegram|slack|curl|wget|headless/i.test(String(req.headers['user-agent'] || ''));

const esc = (s) => String(s || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function flowBrand(settings = {}) {
  const raw = String(settings.workspaceName || settings.storeName || '').trim();
  if (!raw || /koncept\s*print/i.test(raw)) return 'FlowKase';
  return raw;
}

export function renderShowcasePage(req, res) {
  const scRaw = col('showcases').find((x) => x.slug === req.params.slug || x.id === req.params.slug);
  if (!scRaw) {
    return res.status(404).send(`<!doctype html><html><head><link rel="icon" type="image/png" href="/favicon.png" /></head><body style="font-family:sans-serif;padding:48px;background:#faf8f8;color:#171214"><h2>Proposal board not found</h2><p>Ask your FlowKase representative for an updated link.</p></body></html>`);
  }
  // A closed link (Showkase "Close link"): the client sees a short note; the team can still open it.
  if (scRaw.linkClosed) {
    const st = getSettings();
    const who = esc(flowBrand(st));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(410).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="/favicon.png" /><meta name="robots" content="noindex"><title>This FlowKase has been closed</title></head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#F6F5F2;font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#18171A"><div style="max-width:420px;padding:32px;text-align:center"><h1 style="font-size:22px;margin:0 0 8px">This FlowKase has been closed</h1><p style="color:#6b6870;margin:0">Please contact ${who} for an updated link.</p></div></body></html>`);
  }
  // "Preview as client" (?preview=1) shows the client's page without counting a view.
  const preview = req.query.preview === '1';
  if (!preview && !isBot(req)) {
    const now = new Date().toISOString();
    update('showcases', scRaw.id, { views: (scRaw.views || 0) + 1, lastViewedAt: now, ...(scRaw.firstViewedAt ? {} : { firstViewedAt: now }) });
  }
  const sc = publicShowcase(hydrateShowcase(scRaw, null));
  const settings = getSettings();
  const allowClientLogo = settings.clientMockups !== false;
  const brandName = flowBrand(settings);
  const brandInitials = settings.workspaceInitials && !/kp/i.test(settings.workspaceInitials) ? settings.workspaceInitials : 'FK';
  const brandLogo = settings.logoUrl || '';
  const brandColor = /^#[0-9a-f]{6}$/i.test(settings.brandColor || '') ? settings.brandColor : '#6B1D2F';
  const brandingMethods = Array.isArray(settings.brandingMethods) && settings.brandingMethods.length
    ? settings.brandingMethods
    : ['Laser engraving', 'UV print', 'Screen print', 'Embroidery'];
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const origin = `${proto}://${host}`;
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const wa = digits(settings.whatsapp || settings.phone);
  const vendor = {
    name: brandName, initials: brandInitials, logo: brandLogo, contactName: settings.contactPerson || '',
    whatsapp: wa ? (wa.length === 10 ? `91${wa}` : wa) : '', phone: settings.whatsapp || settings.phone || '', email: settings.email || '',
    gstin: settings.gstin || '', taxName: settings.taxName || 'GST', currency: currencySymbol(settings), locale: numberLocale(settings),
  };
  const boot = JSON.stringify({ showcase: sc, vendor, origin, allowClientLogo, team: preview }).replace(/</g, '\\u003c');
  const ver = BOARD_VERSION;
  const markSrc = brandLogo
    ? esc(brandLogo.startsWith('http') ? brandLogo : origin + brandLogo)
    : `${origin}/board-assets/flowkase-logo.png`;
  const titleHtml = brandName.toLowerCase() === 'flowkase'
    ? '<span class="vname fk-wordmark"><span>Flow</span><em>Kase</em></span>'
    : `<span class="vname">${esc(brandName)}</span>`;

  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; media-src 'self'; img-src 'self' data: blob: https: http:; font-src 'self' data: https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self' 'unsafe-inline'; connect-src 'self'",
  );
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>${esc(sc.title)} — ${esc(brandName)}</title>
  <meta name="robots" content="noindex,nofollow" />
  <meta name="theme-color" content="#ffffff" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <link rel="apple-touch-icon" href="/board-assets/flowkase-logo.png" />
  <link rel="stylesheet" href="/board-assets/board.css?v=${ver}" />
  <style>:root{--brand:${brandColor}}</style>
</head>
<body>
  <header class="top"><div class="top-in">
    <span class="mark"><img src="${markSrc}" alt="${esc(brandName)}" /></span>
    ${titleHtml}
    ${vendor.whatsapp ? `<a class="wa" href="https://wa.me/${vendor.whatsapp}?text=${encodeURIComponent(`Hi, about my selection: ${origin}/showcase/${sc.slug}`)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .2A11.8 11.8 0 0 0 1.8 17.9L.2 24l6.3-1.6A11.8 11.8 0 1 0 12 .2Zm0 21.6c-1.8 0-3.5-.5-5-1.4l-.4-.2-3.7 1 1-3.6-.2-.4A9.8 9.8 0 1 1 12 21.8Z"/></svg>Chat on WhatsApp</a>` : ''}
  </div></header>
  <main class="wrap">
    <div id="head"></div>
    <div class="banners" id="banners"></div>
    <div class="tools" id="tools"></div>
    <section id="grid"></section>
    <footer>Presented by ${esc(brandName)}${sc.quoteSummary?.nonGst ? '' : ` · Prices exclude ${esc(vendor.taxName)}`}</footer>
  </main>
  <div class="bar" id="bar" style="display:none"></div>

  <div class="back" id="productBack"><div class="dlg" role="dialog" aria-modal="true">
    <div class="dlg-b" id="productBody"></div>
    <div class="dlg-f" id="productFoot"></div>
    <button class="x" style="position:absolute;top:12px;right:12px;z-index:2" aria-label="Close" onclick="closeProduct()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
  </div></div>
  <div class="back" id="sheetBack"><div class="dlg sm" role="dialog" aria-modal="true">
    <div class="dlg-h"><span id="sheetHead"></span><span class="sp"></span><button class="x" aria-label="Close" onclick="closeSheet()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
    <div class="dlg-b" id="sheetBody"></div>
    <div class="dlg-f" id="sheetFoot"></div>
  </div></div>
  <div class="back" id="quoteBack"><div class="dlg" role="dialog" aria-modal="true">
    <div class="dlg-h"><span id="quoteHead" style="display:flex;align-items:center;gap:10px;flex:1"></span><button class="x" aria-label="Close" onclick="closeQuote()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
    <div class="dlg-b" id="quoteBody"></div>
    <div class="dlg-f" id="quoteFoot"></div>
  </div></div>
  <div class="back" id="mockBack"><div class="dlg" role="dialog" aria-modal="true">
    <div class="dlg-h"><span>Your mockups</span><span class="sp"></span><button class="x" aria-label="Close" onclick="closeMockups()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
    <div class="dlg-b" id="mockBody"></div>
  </div></div>
  <div class="back" id="payBack"><div class="dlg sm" role="dialog" aria-modal="true">
    <div class="dlg-h"><span>Pay by UPI</span><span class="sp"></span><button class="x" aria-label="Close" onclick="closePay()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
    <div class="dlg-b" id="payBody"></div>
  </div></div>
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
            <label>Placement note</label>
            <input type="text" id="txtBrandNote" placeholder="e.g. Center front 2.5 inch logo" style="width:100%;margin-top:4px" />
          </div>
          <div>
            <label>Submission status for Owner</label>
            <select id="selFinalOwner" style="width:100%;margin-top:4px">
              <option value="true">Final logo for Owner confirmation</option>
              <option value="false">Draft only — send ahead into process</option>
            </select>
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
  <script id="sk-data" type="application/json">${boot}</script>
  <script src="/socket.io/socket.io.js"></script>
  <script src="/board-assets/shared.js?v=${ver}"></script>
  <script src="/board-assets/board.js?v=${ver}"></script>
</body>
</html>`);
}

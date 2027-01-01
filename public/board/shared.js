// Shared by every client page (/p, /c and /board): price by size, and product videos.
// The sums mirror lib/pricing.js; the server works the price out again before any order.
(function () {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const r2 = (n) => Math.round(n * 100) / 100;
  const num = (v) => { const n = Number(String(v == null ? '' : v).replace(',', '.')); return n > 0 && n <= 2000 ? r2(n) : 0; };
  const FK = {
    KEY: 'Print size',
    text: (w, h) => (num(w) && num(h) ? num(w) + ' × ' + num(h) + ' in' : ''),
    parse(t) { const m = /^\s*([\d.]+)\s*×\s*([\d.]+) in\s*$/.exec(t || ''); return m ? { w: m[1], h: m[2] } : { w: '', h: '' }; },
    problem(sp, w, h) {
      if (!num(w) || !num(h)) return 'Enter the print width and height in inches.';
      if (Math.min(num(w), num(h)) > sp.rollWidth) return 'One side must be ' + sp.rollWidth + ' inches or less (roll width).';
      return '';
    },
    unit(sp, rate, w, h) {
      if (FK.problem(sp, w, h)) return 0;
      const a = num(w), b = num(h);
      const inches = sp.basis === 'sqin' ? a * b : Math.max(a, b) <= sp.rollWidth ? Math.min(a, b) : Math.max(a, b);
      return r2(rate * inches);
    },
    // Two small boxes: width × height.
    fields: (id, w, h) => '<div class="fk-size"><label>Width (in)<input id="' + id + 'W" type="number" inputmode="decimal" min="0.5" step="0.1" placeholder="10" value="' + esc(w || '') + '"></label><span>×</span><label>Height (in)<input id="' + id + 'H" type="number" inputmode="decimal" min="0.5" step="0.1" placeholder="12" value="' + esc(h || '') + '"></label></div>',
    clock: (s) => Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0'),
    // Only the poster loads with the page. The video itself starts loading when someone taps play.
    video: (v, abs) => '<video class="fk-video" controls playsinline preload="none" poster="' + esc(abs(v.poster)) + '" src="' + esc(abs(v.url)) + '"></video>',
    videoThumb: (v, abs, attrs) => '<button type="button" class="fk-vthumb" aria-label="Play video, ' + v.seconds + ' seconds" ' + attrs + '><img src="' + esc(abs(v.poster)) + '" alt=""><i><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg></i><b>' + FK.clock(v.seconds) + '</b></button>',
  };
  window.FK = FK;
  const css = document.createElement('style');
  css.textContent = '.fk-video{width:100%;height:100%;display:block;background:#161415;object-fit:contain;border-radius:inherit}'
    + '.fk-vthumb{position:relative;width:62px;height:62px;flex:none;padding:0;border:2px solid transparent;border-radius:9px;overflow:hidden;background:#161415;cursor:pointer}'
    + '.fk-vthumb.on{border-color:var(--c,var(--brand,#6B1D2F))}.fk-vthumb img{width:100%!important;height:100%!important;object-fit:cover;opacity:.8;border:0!important;border-radius:0!important;display:block}'
    + '.fk-vthumb i{position:absolute;inset:0;display:grid;place-items:center;color:#fff}.fk-vthumb b{position:absolute;right:3px;bottom:2px;font-size:10px;font-weight:600;color:#fff}'
    + '.fk-size{display:flex;align-items:flex-end;gap:8px;margin:8px 0}.fk-size label{flex:1;font-size:12.5px;color:#6f6b72}.fk-size input{display:block;width:100%;margin-top:4px;padding:11px 12px;border:1px solid #dcd8d0;border-radius:10px;font:600 16px inherit;color:#18171a;background:#fff}.fk-size span{padding-bottom:12px;color:#6f6b72}'
    + '.fk-warn{font-size:12.5px;color:#8f5208;margin:2px 0 0;min-height:18px}';
  document.head.appendChild(css);
})();

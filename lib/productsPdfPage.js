// Printable product catalogue PDF page (browser / phone "Print / Save PDF").
// Supports two modes: with prices (prices=1) and without prices (prices=0).
// Never includes internal costs, suppliers, team notes, or stock quantities.

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const day = (v) => (v
  ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
  : '');

const absUrl = (u, origin) => {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || /^data:/i.test(s)) return s;
  return origin ? `${origin}${s.startsWith('/') ? '' : '/'}${s}` : s;
};

const fmtMoney = (n, currency = '₹', locale = 'en-IN') => {
  const v = Number(n) || 0;
  const hasDec = Math.round(v * 100) % 100 !== 0;
  return `${currency}${v.toLocaleString(locale, { minimumFractionDigits: hasDec ? 2 : 0, maximumFractionDigits: hasDec ? 2 : 0 })}`;
};

export function renderProductsPdfHtml({
  title = 'Product Catalogue',
  subtitle = '',
  brand = {},
  products = [],
  showPrice = true,
  allowPriceToggle = true,
  withPriceUrl = '',
  withoutPriceUrl = '',
  taxName = 'GST',
  showGst = true,
  origin = '',
}) {
  const color = /^#[0-9a-f]{6}$/i.test(brand.color || '') ? brand.color : '#6B1D2F';
  const brandName = String(brand.name || 'FlowKase').trim() || 'FlowKase';
  const currency = brand.currency || '₹';
  const locale = brand.locale || 'en-IN';
  const logoSrc = absUrl(brand.logo, origin);
  const priceLabel = showPrice ? 'With prices' : 'Without prices';

  const cards = products.map((p, idx) => {
    const imgs = Array.isArray(p.images) ? p.images.filter(Boolean) : (p.image ? [p.image] : []);
    const photo = absUrl(imgs[0], origin);
    const unitLabel = p.unitLabel || 'pcs';
    const minQty = Math.max(1, Number(p.minQty) || 1);
    const tiers = Array.isArray(p.tiers) ? [...p.tiers].sort((a, b) => (Number(a.min) || 0) - (Number(b.min) || 0)) : [];
    const customUnit = p.customUnit != null ? Number(p.customUnit) : null;
    const unit = customUnit != null ? customUnit : Number(p.startingAt ?? tiers[0]?.price ?? p.price ?? p.lowestUnit ?? 0);
    const lowest = Number(p.lowestUnit ?? (tiers.length ? tiers[tiers.length - 1].price : unit));
    const specs = [
      p.category ? ['Category', p.category] : null,
      p.sku || p.model ? ['Model / SKU', p.model || p.sku] : null,
      ['MOQ', `${minQty} ${unitLabel}`],
      p.size ? ['Size', p.size] : null,
      p.material ? ['Material', p.material] : null,
      p.weight ? ['Weight', p.weight] : null,
      p.ready ? ['Availability', p.ready] : null,
    ].filter(Boolean);

    const variants = Array.isArray(p.variants) ? p.variants.filter((v) => v && v.name) : [];
    let priceHtml = '';
    if (showPrice) {
      const gstSuffix = showGst && p.gstRate != null ? ` + ${p.gstRate}% ${esc(taxName)}` : (showGst ? ` excl. ${esc(taxName)}` : '');
      const hasRange = customUnit == null && lowest > 0 && lowest !== unit;
      const slabRows = customUnit == null && tiers.length > 1
        ? `<table class="slabs">${tiers.map((t, i) => `<tr><td>${Number(t.min).toLocaleString(locale)}${tiers[i + 1] ? ` – ${(Number(tiers[i + 1].min) - 1).toLocaleString(locale)}` : '+'} ${esc(unitLabel)}</td><td class="num">${esc(fmtMoney(t.price, currency, locale))}</td></tr>`).join('')}</table>`
        : '';
      priceHtml = `<div class="price-box">
        <div class="price-main">${unit > 0 ? esc(fmtMoney(unit, currency, locale)) : 'Price on request'}${unit > 0 && p.rateLabel ? `<small> / ${esc(p.rateLabel)}</small>` : ''}${hasRange ? ` <span class="muted">– ${esc(fmtMoney(lowest, currency, locale))}</span>` : ''}${unit > 0 ? `<small>${gstSuffix}</small>` : ''}</div>
        ${customUnit != null ? '<div class="tag">Special price</div>' : ''}
        ${slabRows}
      </div>`;
    }

    const varHtml = variants.length
      ? `<div class="variants"><span class="vlbl">Options:</span> ${variants.map((v) => {
        const vp = showPrice && v.unit != null ? ` (${esc(fmtMoney(v.unit, currency, locale))})` : '';
        return `<span class="vpill">${esc(v.name)}${vp}</span>`;
      }).join(' ')}</div>`
      : '';

    return `<article class="item">
      <div class="num-badge">${idx + 1}</div>
      <div class="pic">${photo ? `<img src="${esc(photo)}" alt="${esc(p.name)}" />` : `<div class="ph">${esc(String(p.name || '?').slice(0, 1).toUpperCase())}</div>`}</div>
      <div class="body">
        <div class="top-row">
          <div>
            <h2>${esc(p.name)}</h2>
            ${p.short ? `<p class="short">${esc(p.short)}</p>` : ''}
          </div>
          ${priceHtml}
        </div>
        <div class="specs">${specs.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
        ${p.description && p.description !== p.short ? `<p class="desc">${esc(String(p.description).slice(0, 360))}</p>` : ''}
        ${varHtml}
      </div>
    </article>`;
  }).join('');

  const toggleHtml = allowPriceToggle && withPriceUrl && withoutPriceUrl
    ? `<div class="modes">
        <a class="mbtn${showPrice ? ' on' : ''}" href="${esc(withPriceUrl)}">With price</a>
        <a class="mbtn${!showPrice ? ' on' : ''}" href="${esc(withoutPriceUrl)}">Without price</a>
      </div>`
    : '';

  const contact = [brand.phone, brand.email].filter(Boolean).map(esc).join(' · ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <title>${esc(title)} (${priceLabel}) — ${esc(brandName)}</title>
  <style>
    :root{--c:${color};--ink:#18171a;--muted:#68646b;--line:#e4e1da;--soft:#f5f3ef;--bg:#eeece7}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--ink);font:13.5px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased}
    .bar{max-width:920px;margin:14px auto 0;padding:0 12px;display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
    .modes{display:inline-flex;background:#fff;border:1px solid var(--line);border-radius:10px;padding:3px;gap:3px}
    .mbtn{padding:7px 12px;border-radius:7px;text-decoration:none;color:var(--ink);font-weight:600;font-size:13px}
    .mbtn.on{background:var(--ink);color:#fff}
    .pbtn{border:0;background:var(--c);color:#fff;padding:9px 16px;border-radius:10px;font:600 13.5px inherit;cursor:pointer}
    .page{max-width:920px;margin:12px auto 32px;background:#fff;border-radius:14px;padding:28px 32px;box-shadow:0 4px 18px rgba(0,0,0,.05)}
    .head{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;border-bottom:2px solid var(--c);padding-bottom:14px;margin-bottom:18px}
    .brand{display:flex;gap:12px;align-items:center}
    .brand img{width:44px;height:44px;border-radius:10px;object-fit:cover;border:1px solid var(--line)}
    .brand h1{margin:0;font-size:21px;line-height:1.15;}
    .meta{text-align:right;font-size:12px;color:var(--muted)}
    .meta b{color:var(--c);text-transform:uppercase;letter-spacing:.06em;font-size:11px;display:block}
    .sub{color:var(--muted);margin:2px 0 0;font-size:12.5px}
    .list{display:grid;gap:14px}
    .item{position:relative;display:grid;grid-template-columns:132px 1fr;gap:16px;border:1px solid var(--line);border-radius:12px;padding:12px;break-inside:avoid;page-break-inside:avoid}
    .num-badge{position:absolute;top:8px;left:8px;background:rgba(24,23,26,.78);color:#fff;font-size:11px;font-weight:700;border-radius:999px;min-width:22px;height:22px;padding:0 6px;display:flex;align-items:center;justify-content:center;z-index:1}
    .pic{width:132px;height:132px;border-radius:10px;background:var(--soft);overflow:hidden;border:1px solid var(--line)}
    .pic img{width:100%;height:100%;object-fit:cover;display:block}
    .ph{width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:38px;font-weight:700;color:#b8b3aa}
    .body{min-width:0;display:flex;flex-direction:column;gap:8px}
    .top-row{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}
    .body h2{margin:0;font-size:15.5px;line-height:1.25}
    .short{margin:3px 0 0;color:var(--muted);font-size:12.5px}
    .price-box{text-align:right;flex-shrink:0;min-width:130px;background:var(--soft);border-radius:9px;padding:7px 10px}
    .price-main{font-weight:800;font-size:15px;white-space:nowrap}
    .price-main small{display:block;font-weight:500;font-size:11px;color:var(--muted)}
    .tag{display:inline-block;margin-top:2px;font-size:10.5px;font-weight:700;color:var(--c)}
    .slabs{width:100%;border-collapse:collapse;margin-top:5px;font-size:11.5px;text-align:left}
    .slabs td{border-top:1px solid #e1ded7;padding:2px 0}.slabs td.num{text-align:right;font-weight:700;padding-left:8px;white-space:nowrap}
    .specs{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;color:var(--muted)}
    .specs span{margin-right:4px}
    .specs b{color:var(--ink);font-weight:600}
    .desc{margin:0;font-size:12px;color:#3d3a40;white-space:pre-line}
    .variants{font-size:11.5px;display:flex;flex-wrap:wrap;gap:5px;align-items:center}
    .vlbl{color:var(--muted);font-weight:600}
    .vpill{background:var(--soft);border:1px solid var(--line);border-radius:999px;padding:2px 8px;font-weight:500}
    .foot{margin-top:18px;padding-top:12px;border-top:1px solid var(--line);font-size:11.5px;color:var(--muted);display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px}
    .muted{color:var(--muted);font-weight:500;font-size:12.5px}
    .empty{padding:36px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:12px}
    @media(max-width:640px){
      .page{margin:8px 0 24px;border-radius:0;padding:18px 14px}
      .head{flex-direction:column;gap:8px}.meta{text-align:left}
      .item{grid-template-columns:1fr}.pic{width:100%;height:190px}
      .top-row{flex-direction:column}.price-box{text-align:left;width:100%}
    }
    @media print{
      body{background:#fff}
      .bar{display:none}
      .page{margin:0;padding:0;box-shadow:none;max-width:none;border-radius:0}
      .item{border-color:#d8d5ce}
      @page{size:A4;margin:12mm}
    }
  </style>
</head>
<body>
  <div class="bar">
    ${toggleHtml || '<div></div>'}
    <button class="pbtn" type="button" onclick="window.print()">Print / Save PDF</button>
  </div>
  <div class="page">
    <div class="head">
      <div class="brand">
        ${logoSrc ? `<img src="${esc(logoSrc)}" alt="${esc(brandName)}" />` : ''}
        <div>
          <h1>${esc(title)}</h1>
          <div class="sub">${esc(brandName)}${subtitle ? ` · ${esc(subtitle)}` : ''}</div>
          ${contact ? `<div class="sub">${contact}</div>` : ''}
        </div>
      </div>
      <div class="meta">
        <b>Product PDF · ${esc(priceLabel)}</b>
        <div>${products.length} product${products.length === 1 ? '' : 's'}</div>
        <div>${esc(day(new Date().toISOString()))}</div>
        ${brand.gstin ? `<div>GSTIN ${esc(brand.gstin)}</div>` : ''}
      </div>
    </div>
    ${cards ? `<section class="list">${cards}</section>` : '<div class="empty">No products in this selection.</div>'}
    <div class="foot">
      <span>Prepared by ${esc(brandName)}</span>
      <span>${showPrice ? (showGst ? `Prices exclude ${esc(taxName)} unless stated` : 'Prices as shared') : 'Catalogue without prices'}</span>
    </div>
  </div>
</body>
</html>`;
}

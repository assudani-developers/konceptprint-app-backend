import { col, getSettings } from './db.js';

const esc = (s) => String(s || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const SLUG_ALIASES = {
  privacy: 'privacy-policy',
  'privacy-policy': 'privacy-policy',
  terms: 'terms-and-conditions',
  'terms-and-conditions': 'terms-and-conditions',
  refund: 'refund-cancellation-policy',
  'refund-policy': 'refund-cancellation-policy',
  'refund-cancellation': 'refund-cancellation-policy',
  'refund-cancellation-policy': 'refund-cancellation-policy',
  shipping: 'shipping-policy',
  'shipping-policy': 'shipping-policy',
  'cookie-policy': 'cookie-policy',
  cookies: 'cookie-policy',
  disclaimer: 'disclaimer',
  'artwork-ip-policy': 'artwork-ip-policy',
  'grievance-redressal': 'grievance-redressal',
  'data-safety': 'data-safety',
  'account-deletion': 'account-deletion',
  support: 'grievance-redressal',
  'contact-support': 'grievance-redressal',
};

export function resolvePolicySlug(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  return SLUG_ALIASES[key] || key || 'privacy-policy';
}

export function fillSettingsPlaceholders(raw, settings) {
  const s = settings || getSettings() || {};
  const rawName = String(s.storeName || s.workspaceName || '').trim();
  const brand = !rawName || /koncept\s*print/i.test(rawName) ? 'FlowKase' : rawName;
  const rawLegal = String(s.legalName || brand).trim();
  const map = {
    storeName: brand,
    legalName: /koncept\s*print/i.test(rawLegal) ? 'FlowKase' : rawLegal,
    email: s.email || 'konceptprinters@gmail.com',
    phone: s.phone || '',
    address: s.address || 'India',
    gstin: s.gstin || 'Available on issued tax invoices',
    grievanceName: s.grievanceName || `Grievance Officer — ${brand}`,
    grievanceEmail: s.grievanceEmail || s.email || 'konceptprinters@gmail.com',
    grievancePhone: s.grievancePhone || s.phone || '',
    updated: s.policyUpdated || '2026-12-14',
  };
  return String(raw || '').replace(/\{\{(\w+)\}\}/g, (_, k) => map[k] ?? '');
}

function inlineFormat(escapedLine) {
  let out = escapedLine.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const cleanHref = href.trim();
    const safeHref = /^(https?:\/\/|\/|mailto:|tel:)/i.test(cleanHref) ? cleanHref : '#';
    const mapped = safeHref.startsWith('/policies/') ? safeHref : safeHref;
    return `<a href="${esc(mapped)}">${label}</a>`;
  });
  return out;
}

function markdownToHtml(rawText, settings) {
  const filled = fillSettingsPlaceholders(rawText, settings);
  const lines = filled.split(/\r?\n/);
  const blocks = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      blocks.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    if (line.startsWith('## ')) {
      closeList();
      blocks.push(`<h2>${inlineFormat(esc(line.slice(3).trim()))}</h2>`);
      continue;
    }
    if (line.startsWith('- ')) {
      if (!inList) {
        blocks.push('<ul>');
        inList = true;
      }
      blocks.push(`<li>${inlineFormat(esc(line.slice(2).trim()))}</li>`);
      continue;
    }
    closeList();
    blocks.push(`<p>${inlineFormat(esc(line))}</p>`);
  }
  closeList();
  return blocks.join('\n');
}

function baseOrigin(req) {
  const pub = (process.env.PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
  if (pub) return pub;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'konceptapp.piyushassudani.in').split(',')[0].trim();
  return `${proto}://${host}`;
}

export function policyUrlsMap(req) {
  const base = baseOrigin(req);
  return {
    base,
    policiesIndexUrl: `${base}/policies`,
    privacyPolicyUrl: `${base}/privacy-policy`,
    termsUrl: `${base}/terms`,
    refundPolicyUrl: `${base}/refund-policy`,
    shippingPolicyUrl: `${base}/shipping-policy`,
    dataSafetyUrl: `${base}/data-safety`,
    accountDeletionUrl: `${base}/account-deletion`,
    grievanceUrl: `${base}/grievance-redressal`,
    supportUrl: `${base}/support`,
  };
}

export function renderPolicyPage(req, res, forcedSlug = null) {
  const slug = resolvePolicySlug(forcedSlug || req.params.slug);
  const settings = getSettings() || {};
  const pages = col('pages').filter((p) => p.published !== false).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const legalPages = pages.filter((p) => p.group === 'legal');
  const pg = pages.find((p) => p.slug === slug) || legalPages[0] || pages[0];

  if (!pg) {
    res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send('<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h1>Policy not found</h1></body></html>');
  }

  const rawBrand = String(settings.storeName || settings.workspaceName || '').trim();
  const brand = !rawBrand || /koncept\s*print/i.test(rawBrand) ? 'FlowKase' : rawBrand;
  const appBrand = 'FlowKase';
  const developerName = 'Assudani Developers';
  const accent = /^#[0-9a-f]{6}$/i.test(settings.brandColor || '') ? settings.brandColor : '#6B1D2F';
  const updated = settings.policyUpdated || (pg.updatedAt ? String(pg.updatedAt).slice(0, 10) : '2026-12-14');
  const showDeletionForm = pg.slug === 'account-deletion';

  const navItems = legalPages.map((p) =>
    `<a href="/policies/${esc(p.slug)}" class="nav-item${p.slug === pg.slug ? ' active' : ''}">${esc(p.title)}</a>`
  ).join('');

  const deletionWidget = showDeletionForm ? `
    <section class="deletion-card" id="delete-form">
      <h2>Request Account &amp; Data Deletion — FlowKase</h2>
      <p>If you created an account or submitted personal data on the <strong>FlowKase</strong> (<code>com.konceptflow.assudani</code>) Android app or web studio by ${esc(developerName)} / ${esc(brand)}, enter your account email or Login ID below. Providing your password deletes and anonymizes the account immediately; to delete only specific personal data (such as uploaded logos or enquiry details) without removing your account, mention it in the reason field and our privacy team completes it within 7 working days.</p>
      <form id="delForm">
        <label>
          <span>Registered Email or Login ID *</span>
          <input type="text" name="identifier" required placeholder="you@company.com or login ID" />
        </label>
        <label>
          <span>Account Password (optional — for instant deletion)</span>
          <input type="password" name="password" placeholder="Leave blank if you signed in via OTP or forgot password" />
        </label>
        <label>
          <span>Reason (optional)</span>
          <input type="text" name="reason" maxlength="300" placeholder="Optional note" />
        </label>
        <button type="submit" id="delBtn">Submit Deletion Request</button>
        <div id="delStatus" aria-live="polite"></div>
      </form>
    </section>
    <script>
      document.getElementById('delForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        var btn = document.getElementById('delBtn');
        var st = document.getElementById('delStatus');
        btn.disabled = true;
        st.className = '';
        st.textContent = 'Submitting request...';
        try {
          var fd = new FormData(e.target);
          var res = await fetch('/api/auth/account-deletion-request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              identifier: fd.get('identifier'),
              password: fd.get('password'),
              reason: fd.get('reason')
            })
          });
          var data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Unable to process request');
          st.className = 'status-ok';
          st.textContent = data.message || 'Your account deletion request has been recorded.';
          e.target.reset();
        } catch (err) {
          st.className = 'status-err';
          st.textContent = err.message || 'Request failed. Please email the Grievance Officer directly.';
        } finally {
          btn.disabled = false;
        }
      });
    </script>
  ` : '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(pg.title)} · ${esc(appBrand)} (${esc(brand)})</title>
  <meta name="robots" content="index, follow" />
  <meta name="description" content="${esc(pg.summary || `${pg.title} — ${appBrand} (${brand})`)}" />
  <style>
    :root {
      --bg: #FAF8F8;
      --surface: #FFFFFF;
      --ink: #171214;
      --ink2: #4A3F43;
      --muted: #75686D;
      --line: #E8DFDF;
      --brand: ${esc(accent)};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Plus Jakarta Sans", Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    header {
      background: var(--brand);
      color: #fff;
      padding: 22px 20px;
    }
    .wrap { max-width: 1020px; margin: 0 auto; }
    .brand-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .brand-title { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    .brand-sub { font-size: 13px; opacity: 0.86; }
    main { padding: 28px 20px 56px; }
    .layout { display: grid; grid-template-columns: 240px 1fr; gap: 24px; align-items: start; }
    aside {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 12px;
      position: sticky;
      top: 16px;
    }
    aside .nav-title { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); font-weight: 700; padding: 6px 10px 8px; }
    .nav-item {
      display: block;
      padding: 9px 10px;
      border-radius: 9px;
      color: var(--ink2);
      text-decoration: none;
      font-size: 13.5px;
      font-weight: 500;
    }
    .nav-item:hover { background: #F4EFEF; color: var(--ink); }
    .nav-item.active { background: #F7EBEE; color: var(--brand); font-weight: 700; }
    article {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 16px;
      padding: 28px 30px;
      min-width: 0;
    }
    h1 { margin: 0 0 8px; font-size: 28px; line-height: 1.2; letter-spacing: -0.02em; }
    .summary { color: var(--ink2); margin: 0 0 8px; font-size: 15.5px; }
    .meta { color: var(--muted); font-size: 13px; margin: 0 0 22px; padding-bottom: 16px; border-bottom: 1px solid var(--line); }
    h2 { margin: 26px 0 8px; font-size: 18px; color: var(--ink); }
    p { margin: 0 0 12px; color: var(--ink2); }
    ul { margin: 0 0 14px; padding-left: 20px; color: var(--ink2); }
    li { margin: 6px 0; }
    a { color: var(--brand); }
    .deletion-card {
      margin-top: 28px;
      padding: 22px;
      border-radius: 14px;
      background: #FAF8F8;
      border: 1px solid var(--line);
    }
    .deletion-card h2 { margin-top: 0; }
    #delForm { display: grid; gap: 14px; margin-top: 14px; }
    #delForm label { display: grid; gap: 6px; font-size: 13.5px; font-weight: 600; color: var(--ink); }
    #delForm input {
      width: 100%;
      padding: 11px 12px;
      border: 1px solid #D9CECE;
      border-radius: 9px;
      font: inherit;
      font-weight: 400;
      background: #fff;
    }
    #delForm button {
      justify-self: start;
      background: var(--brand);
      color: #fff;
      border: 0;
      border-radius: 9px;
      padding: 11px 18px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    #delForm button:disabled { opacity: 0.6; cursor: wait; }
    .status-ok { padding: 11px 13px; border-radius: 9px; background: #E9F6EF; color: #166534; font-size: 13.5px; font-weight: 500; }
    .status-err { padding: 11px 13px; border-radius: 9px; background: #FDECEC; color: #9F1239; font-size: 13.5px; font-weight: 500; }
    footer { text-align: center; color: var(--muted); font-size: 12.5px; margin-top: 32px; }
    @media (max-width: 780px) {
      .layout { grid-template-columns: 1fr; }
      aside { position: static; display: flex; flex-wrap: wrap; gap: 6px; }
      aside .nav-title { width: 100%; padding-bottom: 2px; }
      article { padding: 20px 18px; }
      h1 { font-size: 24px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="wrap brand-row">
      <div class="brand-title">${esc(appBrand)} · ${esc(brand)}</div>
      <div class="brand-sub">Official Policies &amp; Play Compliance Center</div>
    </div>
  </header>
  <main>
    <div class="wrap layout">
      <aside aria-label="Legal navigation">
        <div class="nav-title">Legal &amp; Policies</div>
        ${navItems}
      </aside>
      <article>
        <h1>${esc(pg.title)}</h1>
        ${pg.summary ? `<p class="summary">${esc(pg.summary)}</p>` : ''}
        <p class="meta">Last updated: ${esc(updated)} · App: ${esc(appBrand)} (com.konceptflow.assudani) · Developer: ${esc(developerName)} / ${esc(settings.legalName || brand)}</p>
        ${markdownToHtml(pg.body, settings)}
        ${deletionWidget}
      </article>
    </div>
    <footer class="wrap">
      ${esc(appBrand)} (com.konceptflow.assudani) · ${esc(developerName)} / ${esc(settings.legalName || brand)} · ${esc(settings.address || 'India')} · Support: <a href="mailto:${esc(settings.grievanceEmail || settings.email || 'konceptprinters@gmail.com')}">${esc(settings.grievanceEmail || settings.email || 'konceptprinters@gmail.com')}</a>
    </footer>
  </main>
</body>
</html>`);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'zlib';
import { fileURLToPath } from 'node:url';

const APP_BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5074;
const BASE = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(url) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.json();
    } catch {}
    await wait(200);
  }
  throw new Error(`Health timeout for ${url}`);
}

// This suite TRUNCATES and reseeds the database. It only runs against a local database,
// never a hosted one (for example Supabase in .env): set TEST_DATABASE_URL to override on purpose.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const DB_IS_LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const SKIP_REASON = DB_IS_LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it (set TEST_DATABASE_URL to a throwaway DB)';

test('Koncept App Backend Security, RBAC, Concurrency & Reliability Suite', { skip: SKIP_REASON }, async (t) => {
  const backupDir = path.join(APP_BACKEND_DIR, 'backups', 'test-run');
  const testRunId = Date.now();
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_EMAIL ||= 'admin@konceptprint.in';
  process.env.ADMIN_LOGIN_ID ||= 'konceptstudio';
  process.env.ADMIN_PASSWORD ||= 'Admin@123';
  process.env.DEV_ADMIN_NAME ||= 'Secondary Test Owner';
  process.env.DEV_ADMIN_LOGIN_ID ||= 'piyushassudani';
  process.env.DEV_ADMIN_EMAIL ||= 'piyushassudani96@gmail.com';
  process.env.DEV_ADMIN_PASSWORD ||= '9413879444';
  process.env.EXTRA_ADMIN_NAME ||= 'Workspace Admin';
  process.env.EXTRA_ADMIN_EMAIL ||= 'extra.admin@example.com';
  process.env.EXTRA_ADMIN_PASSWORD ||= 'ExtraAdmin@123';

  const dbMod = await import('../lib/db.js');
  const seedMod = await import('../lib/seedData.js');
  const redisMod = await import('../lib/infra/redisClient.js');

  try {
    await dbMod.loadDb();
    await dbMod.resetWithSeed(seedMod.buildSeed());
  } finally {
    await dbMod.close().catch(() => {});
    await redisMod.closeRedis().catch(() => {});
  }

  const proc = spawn(process.execPath, ['server.js'], {
    cwd: APP_BACKEND_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(PORT),
      JWT_SECRET: 'app-backend-e2e-secret-key',
      CORS_ORIGINS: 'http://localhost:3000,http://localhost:3001',
      REDIS_PREFIX: `kp:app-test:${testRunId}:`,
      BACKUP_DIR: backupDir,
      BYPASS_RATE_LIMIT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    proc.kill('SIGKILL');
    await wait(250);
    fs.rmSync(backupDir, { recursive: true, force: true });
  });

  const health = await waitHealth(`${BASE}/api/health`);
  assert.equal(health.ok, true);
  assert.equal(health.postgres, true);

  // Workspace APIs are team-only: sign in once with the seeded owner account.
  const ownerLogin = await (await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL || 'admin@konceptprint.in', password: process.env.ADMIN_PASSWORD || 'Admin@123' }),
  })).json();
  assert.ok(ownerLogin.token, 'owner can log in');
  assert.equal(ownerLogin.user.workspaceRole, 'Owner');
  const AUTH = { Authorization: `Bearer ${ownerLogin.token}` };

  await t.test('0. Workspace, WhatsApp and showcase admin APIs refuse visitors without a team login', async () => {
    for (const path of ['/api/workspace', '/api/workspace/suppliers', '/api/wa/contacts', '/api/showcases']) {
      const res = await fetch(`${BASE}${path}`);
      assert.equal(res.status, 401, path);
    }
    const customer = await (await fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Shopper', email: `shopper${testRunId}@example.com`, password: 'secret12' }),
    })).json();
    assert.equal(customer.user.workspaceRole, null);
    const asCustomer = await fetch(`${BASE}/api/workspace`, { headers: { Authorization: `Bearer ${customer.token}` } });
    assert.equal(asCustomer.status, 403);
    const ws = await (await fetch(`${BASE}/api/workspace`, { headers: AUTH })).json();
    assert.equal(ws.me.role, 'Owner');
    assert.equal(ws.me.canSeeCosts, true);
  });

  await t.test('0b. Team members can export their own data; visitors cannot; passwords are never included', async () => {
    assert.equal((await fetch(`${BASE}/api/auth/export-data`)).status, 401);
    const res = await fetch(`${BASE}/api/auth/export-data`, { headers: AUTH });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(JSON.parse(text).profile.workspaceRole, 'Owner');
    assert.equal(/passwordHash/i.test(text), false);
  });

  await t.test('1. CORS allowlist & Helmet headers work for mobile app and allowed web origins', async () => {
    const mobile = await fetch(`${BASE}/api/settings`);
    assert.equal(mobile.status, 200);
    assert.equal(mobile.headers.get('x-content-type-options'), 'nosniff');

    const blocked = await fetch(`${BASE}/api/settings`, { headers: { Origin: 'https://malicious.example' } });
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  });

  await t.test('2. PostgreSQL RBAC tables & WebP stock image assets served standalone', async () => {
    const rolesRes = await fetch(`${BASE}/api/workspace/roles`, { headers: AUTH });
    assert.equal(rolesRes.status, 200);
    const rolesJson = await rolesRes.json();
    assert.equal(rolesJson.roles.length, 6);

    const imgRes = await fetch(`${BASE}/uploads/stock/p-tshirt.webp`);
    assert.equal(imgRes.status, 200);
  });

  await t.test('3. Dictator bad-input rejection & prototype pollution protection', async () => {
    const bad = [
      { address: { name: 'A', phone: '9876543210', email: 'u@x.in', line1: 'Road', city: 'Jaipur', state: 'Rajasthan', pincode: '123' }, items: [{ productId: 'p-std-cards', qty: 100 }] },
      { __proto__: { polluted: true }, address: { name: '<script>1</script>', phone: '9876543210', email: 'u@x.in', line1: 'Road', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' }, items: [{ productId: 'p-std-cards', qty: -10 }] },
    ];
    for (const body of bad) {
      const r = await fetch(`${BASE}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(r.status, 400);
    }
    assert.equal(({}).polluted, undefined);
  });

  await t.test('4. Concurrency storm: Idempotency-Key deduplication on mobile checkout', async () => {
    const payload = {
      address: { name: 'Mobile Buyer', phone: '9876500002', email: 'mobile@company.in', line1: 'Street 4', city: 'Jodhpur', state: 'Rajasthan', pincode: '342001' },
      paymentMethod: 'cod',
      items: [{ productId: 'p-tshirt', qty: 10, selections: { Colour: 'White', 'Print area': 'Front only' } }],
    };
    const key = `app-idem-${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        fetch(`${BASE}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
          body: JSON.stringify(payload),
        }).then((r) => r.json())
      )
    );
    assert.ok(results[0]?.order?.id);
    const ids = new Set(results.map((x) => x.order?.id).filter(Boolean));
    assert.equal(ids.size, 1);
  });

  await t.test('5. PO atomic FOR UPDATE lock prevents duplicate stockMoves on concurrent double-taps', async () => {
    const sup = await (await fetch(`${BASE}/api/workspace/suppliers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ name: 'Test Mill', city: 'Jaipur' }),
    })).json();
    const po = await (await fetch(`${BASE}/api/workspace/purchase-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({
        supplierId: sup.id,
        items: [{ itemName: 'Kraft Box', qty: 40, unit: 'pcs', rate: 25, gstPct: 18 }],
      }),
    })).json();

    const hits = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${BASE}/api/workspace/purchase-orders/${po.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...AUTH },
          body: JSON.stringify({ status: 'received' }),
        }).then((r) => r.status)
      )
    );
    assert.ok(hits.every((s) => s === 200));
    const ledger = await (await fetch(`${BASE}/api/workspace/reports/ledger`, { headers: AUTH })).json();
    const poMoves = (ledger.stockMoves || []).filter((m) => m.ref === po.number);
    assert.equal(poMoves.length, 1);
  });

  await t.test('5b. Email 2FA toggle, OTP challenge/verification, WhatsApp Web QR status & Bulk Sheet + Free OCR parser', async () => {
    // 1. Register user, enable 2FA manually, verify OTP challenge -> verified JWT, then disable 2FA
    const reg = await (await fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '2FA Tester', email: `twofa${testRunId}@example.com`, password: 'Password@123' }),
    })).json();
    assert.ok(reg.token);

    const enabled = await (await fetch(`${BASE}/api/auth/2fa`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
      body: JSON.stringify({ enabled: true }),
    })).json();
    assert.equal(enabled.twoFactorEnabled, true);

    const loginChallenge = await (await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `twofa${testRunId}@example.com`, password: 'Password@123' }),
    })).json();
    assert.equal(loginChallenge.requires2fa, true);
    assert.ok(loginChallenge.challengeToken);
    assert.match(String(loginChallenge.testOtp || ''), /^\d{6}$/);

    const verified = await (await fetch(`${BASE}/api/auth/verify-2fa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeToken: loginChallenge.challengeToken, code: loginChallenge.testOtp }),
    })).json();
    assert.ok(verified.token);
    assert.equal(verified.user.twoFactorEnabled, true);

    const disabled = await (await fetch(`${BASE}/api/auth/2fa`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verified.token}` },
      body: JSON.stringify({ enabled: false }),
    })).json();
    assert.equal(disabled.twoFactorEnabled, false);

    // 2. WhatsApp Web Puppeteer status & Quick Templates
    const waStatus = await (await fetch(`${BASE}/api/wa/web/status`, { headers: AUTH })).json();
    assert.equal(typeof waStatus.hasChrome, 'boolean');
    assert.equal(typeof waStatus.status, 'string');

    const tpl = await (await fetch(`${BASE}/api/wa/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ name: 'test_promo', category: 'MARKETING', body: 'Hello {{name}}, new kits arrived!' }),
    })).json();
    assert.equal(tpl.name, 'test_promo');

    // 3. Sheet view bulk update (PUT /api/workspace/products/bulk)
    const cats = await (await fetch(`${BASE}/api/categories`)).json();
    const catId = cats[0].id;
    const bulkRes = await (await fetch(`${BASE}/api/workspace/products/bulk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({
        rows: [
          { sku: `SHEET-${testRunId}`, name: 'Sheet Created Tumbler', categoryId: catId, minQty: 50, basePrice: 275, stock: 120, lowStock: 20, active: true },
        ],
      }),
    })).json();
    assert.equal(bulkRes.ok, true);
    assert.equal(bulkRes.createdCount, 1);

    const createdSheetProd = bulkRes.products[0];
    const bulkEditRes = await (await fetch(`${BASE}/api/workspace/products/bulk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({
        rows: [
          { id: createdSheetProd.id, name: 'Sheet Updated Tumbler', basePrice: 299, stock: 140 },
        ],
      }),
    })).json();
    assert.equal(bulkEditRes.ok, true);
    assert.equal(bulkEditRes.updatedCount, 1);
    assert.equal(bulkEditRes.products[0].name, 'Sheet Updated Tumbler');

    // 4. Free local OCR catalogue extraction heuristic check
    const { extractCatalogItems } = await import('../lib/catalogueOcr.js');
    const parsed = extractCatalogItems(
      'KP-201 Matte Vacuum Bottle 500ml MOQ 50 Rs. 340\nCeramic Printed Mug 11oz | Qty 100 | ₹95\nPage 1\n',
      cats,
      catId
    );
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].sku, 'KP-201');
    assert.equal(parsed[0].minQty, 50);
    assert.equal(parsed[0].unitPrice, 340);
    assert.equal(parsed[1].minQty, 100);
    assert.equal(parsed[1].unitPrice, 95);
  });

  await t.test('5c. Client logo mockup studio API & public proposal canvas board', async () => {
    const prods = await (await fetch(`${BASE}/api/products`)).json();
    const prod = prods[0];
    const scRes = await (await fetch(`${BASE}/api/showcases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ clientName: 'Riya Gupta', company: 'Lotus Labs', productIds: [prod.id] }),
    })).json();
    assert.ok(scRes.slug);

    // Public proposal board & catalogue serve local Instrument Serif + Inter fonts and left-aligned top branding
    const html = await (await fetch(`${BASE}/board/${scRes.slug}`)).text();
    assert.ok(html.includes('id="mockCanvas"'));
    assert.ok(html.includes('saveClientMockup'));
    assert.ok(html.includes('class="top"'));
    assert.ok(html.includes('/board-assets/board.css'));
    const css = await (await fetch(`${BASE}/board-assets/board.css`)).text();
    assert.ok(css.includes("font-family:'Inter'"));
    const catHtml = await (await fetch(`${BASE}/c/full`)).text();
    assert.ok(catHtml.includes('Instrument Serif'));
    assert.ok(catHtml.includes('class="topbar"'));
    const fontRes = await fetch(`${BASE}/fonts/InstrumentSerif-Regular.ttf`);
    assert.equal(fontRes.status, 200);

    // Minimal valid 1x1 PNG binary
    const png1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const fd = new FormData();
    fd.append('file', new Blob([png1x1], { type: 'image/png' }), 'client-logo.png');
    fd.append('productId', prod.id);
    fd.append('brandingNote', 'Laser engraving · Center chest');
    fd.append('clientName', 'Riya Gupta');
    fd.append('placement', JSON.stringify({ x: 0.45, y: 0.52, scale: 0.3, rotation: -5, opacity: 0.95, blend: 'multiply' }));

    const uploadRes = await fetch(`${BASE}/api/showcases/${scRes.slug}/mockup`, { method: 'POST', body: fd });
    assert.equal(uploadRes.status, 201);
    const saved = await uploadRes.json();
    assert.equal(saved.ok, true);
    assert.ok(saved.mockupUrl.startsWith('/uploads/'));
    assert.equal(saved.mockup.clientSubmitted, true);
    assert.equal(saved.showcase.shortlist[0].mockupUrl, saved.mockupUrl);
    assert.equal(saved.showcase.shortlist[0].mockupPlacement.scale, 0.3);

    // Respects studio setting disabling client logo uploads
    await fetch(`${BASE}/api/workspace/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ clientMockups: false }),
    });
    const blockedRes = await fetch(`${BASE}/api/showcases/${scRes.slug}/mockup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ productId: prod.id, mockupUrl: saved.mockupUrl }),
    });
    assert.equal(blockedRes.status, 403);

    await fetch(`${BASE}/api/workspace/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ clientMockups: true }),
    });
  });

  await t.test('5d. Dual owner Login IDs & in-app editable credentials', async () => {
    const kRes = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId: 'konceptstudio', password: 'Admin@123' }),
    });
    assert.equal(kRes.status, 200);
    const kBody = await kRes.json();
    assert.equal(kBody.user.loginId, 'konceptstudio');
    assert.equal(kBody.user.workspaceRole, 'Owner');

    const pRes = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'piyushassudani', password: '9413879444' }),
    });
    assert.equal(pRes.status, 200);
    const pBody = await pRes.json();
    assert.equal(pBody.user.loginId, 'piyushassudani');
    assert.equal(pBody.user.workspaceRole, 'Owner');
    assert.equal(pBody.user.twoFactorEnabled, false);

    // Even when workspace-wide requireTwoFactor is true, piyushassudani (twoFactorEnabled: false) logs in without 2FA OTP
    await fetch(`${BASE}/api/workspace/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ requireTwoFactor: true }),
    });
    const pBypass = await (await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId: 'piyushassudani', password: '9413879444' }),
    })).json();
    assert.ok(pBypass.token);
    assert.equal(pBypass.requires2fa, undefined);

    // Seeded EXTRA_ADMIN_* also logs in directly with 2FA disabled even when requireTwoFactor is true
    const extraLogin = await (await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'extra.admin@example.com', password: 'ExtraAdmin@123' }),
    })).json();
    assert.ok(extraLogin.token);
    assert.equal(extraLogin.requires2fa, undefined);
    assert.equal(extraLogin.user.twoFactorEnabled, false);
    assert.equal(extraLogin.user.workspaceRole, 'Owner');

    await fetch(`${BASE}/api/workspace/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...AUTH },
      body: JSON.stringify({ requireTwoFactor: false }),
    });

    const pAuth = { 'Content-Type': 'application/json', Authorization: `Bearer ${pBody.token}` };

    const wrongCur = await fetch(`${BASE}/api/auth/credentials`, {
      method: 'PUT',
      headers: pAuth,
      body: JSON.stringify({ loginId: 'piyush_new', currentPassword: 'wrongpass', newPassword: 'NewPass@99' }),
    });
    assert.equal(wrongCur.status, 401);

    const dupId = await fetch(`${BASE}/api/auth/credentials`, {
      method: 'PUT',
      headers: pAuth,
      body: JSON.stringify({ loginId: 'konceptstudio', currentPassword: '9413879444' }),
    });
    assert.equal(dupId.status, 409);

    const upd = await fetch(`${BASE}/api/auth/credentials`, {
      method: 'PUT',
      headers: pAuth,
      body: JSON.stringify({
        name: 'Piyush Owner',
        loginId: 'piyush_new',
        email: 'piyush.updated@konceptprint.in',
        currentPassword: '9413879444',
        newPassword: 'Updated@9413',
      }),
    });
    assert.equal(upd.status, 200);
    const updBody = await upd.json();
    assert.equal(updBody.user.loginId, 'piyush_new');
    assert.equal(updBody.user.email, 'piyush.updated@konceptprint.in');

    const oldLogin = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId: 'piyushassudani', password: '9413879444' }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId: 'piyush_new', password: 'Updated@9413' }),
    });
    assert.equal(newLogin.status, 200);
    const newBody = await newLogin.json();
    assert.equal(newBody.user.loginId, 'piyush_new');

    const restore = await fetch(`${BASE}/api/auth/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${newBody.token}` },
      body: JSON.stringify({
        name: 'Piyush Assudani',
        loginId: 'piyushassudani',
        email: 'piyushassudani96@gmail.com',
        currentPassword: 'Updated@9413',
        newPassword: '9413879444',
      }),
    });
    assert.equal(restore.status, 200);
  });

  await t.test('5e. Dual inventory (With GST vs Without GST), separate bill series & matching stock deduction', async () => {
    const JSON_AUTH = { ...AUTH, 'Content-Type': 'application/json' };
    const prod = await (await fetch(`${BASE}/api/workspace/products`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({
        name: 'Dual Pool Flask',
        categoryId: 'cat-drinkware',
        tiers: [{ min: 1, price: 500 }],
        trackStock: true,
        gstStock: 0,
        nonGstStock: 0,
      }),
    })).json();
    assert.equal(prod.gstStock, 0);
    assert.equal(prod.nonGstStock, 0);

    // Add 30 With-GST stock & 20 Without-GST stock
    const addGst = await fetch(`${BASE}/api/workspace/stock-moves`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({ productId: prod.id, taxType: 'gst', mode: 'in', qty: 30, billNo: 'PUR-GST-1' }),
    });
    assert.equal(addGst.status, 201);
    const addNonGst = await fetch(`${BASE}/api/workspace/stock-moves`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({ productId: prod.id, taxType: 'non_gst', mode: 'in', qty: 20, billNo: 'CASH-1' }),
    });
    assert.equal(addNonGst.status, 201);
    const afterAdd = await addNonGst.json();
    assert.equal(afterAdd.product.gstStock, 30);
    assert.equal(afterAdd.product.nonGstStock, 20);
    assert.equal(afterAdd.product.stock, 50);

    // Configure independent series starts
    const serRes = await fetch(`${BASE}/api/workspace/invoice-series`, {
      method: 'PUT',
      headers: JSON_AUTH,
      body: JSON.stringify({
        gstBillPrefix: 'KPG-',
        gstBillNextNumber: 101,
        nonGstBillPrefix: 'EST-',
        nonGstBillNextNumber: 501,
      }),
    });
    assert.equal(serRes.status, 200);
    const serBody = await serRes.json();
    assert.equal(serBody.nextGstBillNumber, 'KPG-0101');
    assert.equal(serBody.nextNonGstBillNumber, 'EST-0501');

    // Create With-GST bill for 8 pcs -> KPG-0101, deducts ONLY gstStock (30 -> 22, nonGst stays 20)
    const gstBill = await (await fetch(`${BASE}/api/workspace/payments`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({
        clientName: 'Tax Buyer Pvt Ltd',
        billingMode: 'gst',
        gstPct: 18,
        items: [{ productId: prod.id, name: prod.name, qty: 8, unitPrice: 500 }],
      }),
    })).json();
    assert.equal(gstBill.invoiceNumber, 'KPG-0101');
    assert.equal(gstBill.billingMode, 'gst');
    assert.equal(gstBill.taxAmount, 720);
    assert.equal(gstBill.amount, 4720);

    // Create Without-GST bill for 5 pcs -> EST-0501, GST = 0, deducts ONLY nonGstStock (20 -> 15, gst stays 22)
    const nonGstBill = await (await fetch(`${BASE}/api/workspace/payments`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({
        clientName: 'Cash Buyer',
        billingMode: 'non_gst',
        items: [{ productId: prod.id, name: prod.name, qty: 5, unitPrice: 500 }],
      }),
    })).json();
    assert.equal(nonGstBill.invoiceNumber, 'EST-0501');
    assert.equal(nonGstBill.billingMode, 'non_gst');
    assert.equal(nonGstBill.taxAmount, 0);
    assert.equal(nonGstBill.amount, 2500);

    // Overselling Without-GST bucket (asking 18 > 15 left in nonGstStock even though 22 left in gstStock) must fail with 409!
    const overNonGst = await fetch(`${BASE}/api/workspace/payments`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({
        clientName: 'Cash Buyer Too Much',
        billingMode: 'non_gst',
        items: [{ productId: prod.id, name: prod.name, qty: 18, unitPrice: 500 }],
      }),
    });
    assert.equal(overNonGst.status, 409);

    const pList = await (await fetch(`${BASE}/api/workspace/products?q=Dual%20Pool%20Flask`, { headers: JSON_AUTH })).json();
    assert.equal(pList[0].gstStock, 22);
    assert.equal(pList[0].nonGstStock, 15);
    assert.equal(pList[0].stock, 37);

    // Next GST bill should auto-advance to KPG-0102
    const gstBill2 = await (await fetch(`${BASE}/api/workspace/payments`, {
      method: 'POST',
      headers: JSON_AUTH,
      body: JSON.stringify({ clientName: 'Second Tax Buyer', billingMode: 'gst', amount: 1180, taxAmount: 180 }),
    })).json();
    assert.equal(gstBill2.invoiceNumber, 'KPG-0102');

    // Cancelling EST-0501 restores 5 pcs back to nonGstStock (15 -> 20)
    const cancelRes = await fetch(`${BASE}/api/workspace/payments/${nonGstBill.id}`, {
      method: 'PATCH',
      headers: JSON_AUTH,
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancelRes.status, 200);
    const pAfterCancel = await (await fetch(`${BASE}/api/workspace/products?q=Dual%20Pool%20Flask`, { headers: JSON_AUTH })).json();
    assert.equal(pAfterCancel[0].gstStock, 22);
    assert.equal(pAfterCancel[0].nonGstStock, 20);
  });

  await t.test('5f. Password reset replaces stale OTP rows, enforces cooldown & validates only newest OTP', async () => {
    const email = `resetcheck${testRunId}@example.com`;
    const reg = await (await fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Reset Tester', email, password: 'OldPassword@1' }),
    })).json();
    assert.ok(reg.token);

    // 1. First reset request succeeds and issues OTP #1
    const r1Res = await fetch(`${BASE}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    assert.equal(r1Res.status, 200);
    const r1 = await r1Res.json();
    assert.match(String(r1.testOtp || ''), /^\d{6}$/);

    // 2. Immediate repeat within cooldown is throttled (429) so automated crawlers cannot blast inbox
    const cdRes = await fetch(`${BASE}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    assert.equal(cdRes.status, 429);
    const cdBody = await cdRes.json();
    assert.ok(Number(cdBody.retryAfterSec) >= 1);

    // 3. After test cooldown elapses, second request replaces OTP #1 with OTP #2
    await wait(1150);
    const r2Res = await fetch(`${BASE}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    assert.equal(r2Res.status, 200);
    const r2 = await r2Res.json();
    assert.match(String(r2.testOtp || ''), /^\d{6}$/);

    // 4. Stale OTP #1 (if distinct) must be rejected instead of matching oldest row
    if (r1.testOtp !== r2.testOtp) {
      const staleRes = await fetch(`${BASE}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code: r1.testOtp, password: 'NewPassword@2' }),
      });
      assert.equal(staleRes.status, 401);
    }

    // 5. Latest OTP #2 succeeds and updates the password
    const okRes = await fetch(`${BASE}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code: r2.testOtp, password: 'NewPassword@2' }),
    });
    assert.equal(okRes.status, 200);

    const loginRes = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'NewPassword@2' }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.ok(loginBody.token);
  });

  await t.test('6. Auth rate limiting & gzip backup verification', async () => {
    let saw429 = false;
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
      });
      if (r.status === 429) { saw429 = true; break; }
    }
    assert.equal(saw429, true);

    const bk = await (await fetch(`${BASE}/api/workspace/backup`, { method: 'POST', headers: AUTH })).json();
    assert.equal(bk.ok, true);
    const full = path.join(backupDir, bk.file);
    assert.equal(fs.existsSync(full), true);
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(full)).toString('utf8'));
    assert.equal(parsed.service, 'app-backend');
  });

  await t.test('7. Cache stampede guard collapses 150 concurrent misses into 1 loader call & /observability tracks latency', async () => {
    let loaderCalls = 0;
    const key = `stampede-${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 150 }, () =>
        redisMod.getOrLoadWithStampedeGuard(key, 30, async () => {
          loaderCalls += 1;
          await wait(25);
          return { ok: true, count: 150 };
        })
      )
    );
    assert.equal(loaderCalls, 1);
    assert.equal(results.every((r) => r?.ok === true && r?.count === 150), true);

    const obsRes = await fetch(`${BASE}/api/workspace/observability`, { headers: AUTH });
    assert.equal(obsRes.status, 200);
    const obs = await obsRes.json();
    assert.ok(obs.latency && typeof obs.latency.overall.p95 === 'number');
    assert.ok(obs.cache && typeof obs.cache.hits === 'number');
    assert.ok(obs.queue);
  });

  await t.test('8. Concurrent GST bill burst issues strictly unique sequential invoice numbers', async () => {
    const JSON_AUTH = { ...AUTH, 'Content-Type': 'application/json' };
    const bills = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        fetch(`${BASE}/api/workspace/payments`, {
          method: 'POST',
          headers: JSON_AUTH,
          body: JSON.stringify({
            clientName: `Burst Buyer ${idx + 1}`,
            billingMode: 'gst',
            amount: 1180,
            taxAmount: 180,
          }),
        }).then((r) => r.json())
      )
    );
    const numbers = bills.map((b) => b.invoiceNumber).filter(Boolean);
    assert.equal(numbers.length, 12);
    assert.equal(new Set(numbers).size, 12);
  });

  await t.test('9. Personal product link /p/:slug, CSV/PDF exports & image proxy allowlist work cleanly', async () => {
    const prodsRes = await fetch(`${BASE}/api/products`);
    assert.equal(prodsRes.status, 200);
    const prods = await prodsRes.json();
    assert.ok(Array.isArray(prods) && prods.length > 0);
    const first = prods[0];

    const pPage = await fetch(`${BASE}/p/${encodeURIComponent(first.slug)}`);
    assert.equal(pPage.status, 200);
    const html = await pPage.text();
    assert.ok(html.includes('Flow'));
    assert.ok(html.includes('og:image'));
    assert.ok(html.includes('/favicon.png'));

    const csvRes = await fetch(`${BASE}/api/workspace/products/export-csv`, { headers: AUTH });
    assert.equal(csvRes.status, 200);
    const csvBody = await csvRes.json();
    assert.ok(csvBody.csv.startsWith('name,category,minQty,price'));

    const pdfLinkRes = await fetch(`${BASE}/api/workspace/products/pdf-link`, { headers: AUTH });
    assert.equal(pdfLinkRes.status, 200);
    const { url } = await pdfLinkRes.json();
    assert.ok(url.includes('/note/catalogue/all?t='));
    const pdfRes = await fetch(url);
    assert.equal(pdfRes.status, 200);
    const pdfHtml = await pdfRes.text();
    assert.ok(pdfHtml.includes('Product Catalogue'));
    assert.ok(pdfHtml.includes('Print / Save PDF'));

    const blockedImg = await fetch(`${BASE}/api/img?u=${encodeURIComponent('https://evil.example.com/a.png')}`);
    assert.equal(blockedImg.status, 403);
  });

  await t.test('10. WhatsApp Assistant NLP skips filler words like "it to" & normalizes Auto-Reply brand', async () => {
    const { parseAssistantCommand } = await import('../lib/waAssistant.js');
    const cats = [
      { id: 'c1', name: 'Packaging For Gift Sets', slug: 'packaging-for-gift-sets' },
      { id: 'c2', name: 'A5 Notebooks', slug: 'a5-notebooks' },
    ];
    const parsed = parseAssistantCommand('make a link for custom diary and range for 100 to 200 and send it to 9413879444 directly', cats);
    assert.equal(parsed.clientName, '');
    assert.equal(parsed.phone, '919413879444');
    assert.equal(parsed.minPrice, 100);
    assert.equal(parsed.maxPrice, 200);
    assert.equal(parsed.category?.id, 'c2');

    const bootRes = await fetch(`${BASE}/api/wa/bootstrap`, { headers: AUTH });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.ok(!/Koncept Print/i.test(boot.settings?.welcomeReply || ''));
  });
});

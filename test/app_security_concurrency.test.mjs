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
  const dbMod = await import('../lib/db.js');
  const seedMod = await import('../lib/seedData.js');
  const redisMod = await import('../lib/infra/redisClient.js');

  await dbMod.loadDb();
  await dbMod.resetWithSeed(seedMod.buildSeed());
  await dbMod.close();
  await redisMod.closeRedis();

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
});

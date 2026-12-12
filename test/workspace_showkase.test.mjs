import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Showkase-style workspace features: leads CRM, follow-ups, invoices with part payments,
// part deliveries on purchase orders, part dispatch, samples, catalogue links and team roles.
const APP_BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5076;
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

// Like the main suite, this TRUNCATES and reseeds the database, so it only runs on a local one.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const DB_IS_LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const SKIP_REASON = DB_IS_LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';

test('Showkase-style workspace features', { skip: SKIP_REASON }, async (t) => {
  const runId = Date.now();
  const dbMod = await import('../lib/db.js');
  const seedMod = await import('../lib/seedData.js');
  const redisMod = await import('../lib/infra/redisClient.js');
  await dbMod.loadDb();
  await dbMod.resetWithSeed(seedMod.buildSeed());
  await dbMod.close();
  await redisMod.closeRedis();

  const proc = spawn(process.execPath, ['server.js'], {
    cwd: APP_BACKEND_DIR,
    env: { ...process.env, NODE_ENV: 'test', PORT: String(PORT), JWT_SECRET: 'app-backend-e2e-secret-key', REDIS_PREFIX: `kp:app-sk-test:${runId}:`, BYPASS_RATE_LIMIT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { proc.kill('SIGKILL'); await wait(250); });
  await waitHealth(`${BASE}/api/health`);

  const call = async (method, url, body, token) => {
    const res = await fetch(`${BASE}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const owner = (await call('POST', '/api/auth/login', { email: process.env.ADMIN_EMAIL || 'admin@konceptprint.in', password: process.env.ADMIN_PASSWORD || 'Admin@123' })).body.token;
  assert.ok(owner);

  await t.test('leads: stages, filters data, follow-ups, import and team overview', async () => {
    const lead = (await call('POST', '/api/workspace/leads', { name: 'Rahul', company: 'Infosys', phone: '98765 43210', city: 'Pune', requirement: '50 steel bottles', source: 'indiamart', temperature: 'hot', value: 25000, nextFollowUp: new Date(Date.now() - 86400e3).toISOString() }, owner)).body;
    assert.equal(lead.stage, 'new');
    assert.equal(lead.source, 'indiamart');
    assert.equal(lead.temperature, 'hot');
    const moved = (await call('PATCH', `/api/workspace/leads/${lead.id}`, { stage: 'negotiation' }, owner)).body;
    assert.equal(moved.stage, 'negotiation');
    assert.match(moved.history[0].text, /negotiation/);
    const fu = (await call('GET', '/api/workspace/follow-ups?scope=everyone', null, owner)).body;
    assert.ok(fu.overdue.some((l) => l.id === lead.id));
    const done = (await call('POST', `/api/workspace/leads/${lead.id}/follow-up-done`, { note: 'Called, sending showcase', nextFollowUp: new Date(Date.now() + 2 * 86400e3).toISOString() }, owner)).body;
    assert.ok(done.nextFollowUp > new Date().toISOString());
    const after = (await call('GET', '/api/workspace/follow-ups?scope=everyone', null, owner)).body;
    assert.equal(after.doneToday, 1);
    const imp = (await call('POST', '/api/workspace/leads/import', { leads: [{ name: 'Anita', company: 'TCS', phone: '9000000001' }, { name: 'Dup', phone: '+91 98765 43210' }, { city: 'no name' }] }, owner)).body;
    assert.deepEqual(imp, { added: 1, skipped: 2 });
    const overview = (await call('GET', '/api/workspace/leads/overview', null, owner)).body;
    assert.ok(Array.isArray(overview) && overview.length >= 1);
  });

  await t.test('invoices: part payments, overdue, period report and Tally/Zoho export', async () => {
    const inv = (await call('POST', '/api/workspace/payments', { clientName: 'Infosys', amount: 11800, taxAmount: 1800, type: 'Tax Invoice', invoiceDate: new Date(Date.now() - 40 * 86400e3).toISOString() }, owner)).body;
    assert.equal(inv.payStatus, 'unpaid');
    assert.equal(inv.overdue, true);
    const part = (await call('POST', `/api/workspace/payments/${inv.id}/receive`, { amount: 5000, method: 'UPI' }, owner)).body;
    assert.equal(part.payStatus, 'part');
    assert.equal(part.balance, 6800);
    const tooMuch = await call('POST', `/api/workspace/payments/${inv.id}/receive`, { amount: 99999 }, owner);
    assert.equal(tooMuch.status, 400);
    const rep = (await call('GET', '/api/workspace/payments/report?period=all', null, owner)).body;
    assert.equal(rep.summary.outstanding, 6800);
    assert.equal(rep.summary.overdueCount, 1);
    const ex = (await call('GET', '/api/workspace/payments/export?period=all', null, owner)).body;
    assert.deepEqual(ex.files.map((f) => f.name), ['invoices.csv', 'zoho-books-invoices.csv', 'tally-sales-vouchers.csv', 'payments-received.csv']);
    assert.match(ex.files[2].csv, /Sales,/);
  });

  await t.test('purchase orders: part deliveries add stock, supplier payments, statuses', async () => {
    const product = (await call('GET', '/api/workspace/products', null, owner)).body[0];
    const before = Number(product.stock || 0);
    const sup = (await call('POST', '/api/workspace/suppliers', { name: 'Steel Works', city: 'Delhi' }, owner)).body;
    const po = (await call('POST', '/api/workspace/purchase-orders', { supplierId: sup.id, items: [{ productId: product.id, itemName: product.name, qty: 500, rate: 10, gstPct: 0 }] }, owner)).body;
    const first = (await call('POST', `/api/workspace/purchase-orders/${po.id}/receive`, { lines: [{ index: 0, qty: 300 }] }, owner)).body;
    assert.equal(first.status, 'part_received');
    const over = await call('POST', `/api/workspace/purchase-orders/${po.id}/receive`, { lines: [{ index: 0, qty: 300 }] }, owner);
    assert.equal(over.status, 400);
    const second = (await call('POST', `/api/workspace/purchase-orders/${po.id}/receive`, { lines: [{ index: 0, qty: 200 }] }, owner)).body;
    assert.equal(second.status, 'received');
    const p2 = (await call('GET', '/api/workspace/products', null, owner)).body.find((x) => x.id === product.id);
    assert.equal(Number(p2.stock), before + 500);
    const paid = (await call('POST', `/api/workspace/purchase-orders/${po.id}/pay`, { amount: 2000 }, owner)).body;
    assert.equal(paid.balanceToPay, 3000);
  });

  await t.test('dispatch in parts and samples with codes', async () => {
    const d = (await call('POST', '/api/workspace/dispatches', { clientName: 'Infosys', courier: 'Delhivery', awb: 'AWB1', items: [{ name: 'Bottle', qty: 30 }], status: 'packed' }, owner)).body;
    assert.equal(d.status, 'packed');
    assert.equal(d.qtyDispatched, 30);
    const shipped = (await call('PATCH', `/api/workspace/dispatches/${d.id}`, { status: 'shipped' }, owner)).body;
    assert.equal(shipped.status, 'shipped');
    assert.ok(shipped.shippedAt);
    const sm = (await call('POST', '/api/workspace/samples', { clientName: 'Infosys', productName: 'Bottle', pieceCodes: ['S1', 'S2'], returnDue: new Date(Date.now() - 5 * 86400e3).toISOString() }, owner)).body;
    assert.equal(sm.qty, 2);
    assert.ok(sm.overdueDays >= 5);
    assert.ok(sm.givenBy);
    const kept = (await call('PATCH', `/api/workspace/samples/${sm.id}`, { status: 'kept' }, owner)).body;
    assert.equal(kept.status, 'kept');
  });

  await t.test('catalogue links: public page, enquiry becomes a lead and a draft showcase', async () => {
    const link = (await call('POST', '/api/workspace/catalogue-links', { name: 'Diwali gifts', intro: 'Hand-picked' }, owner)).body;
    assert.ok(link.productCount > 0);
    const pub = (await call('GET', `/api/catalogue/${link.slug}`)).body;
    assert.equal(pub.name, 'Diwali gifts');
    assert.ok(!('supplierPrice' in pub.products[0]));
    const page = await fetch(`${BASE}/c/${link.slug}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Diwali gifts/);
    const enq = await call('POST', `/api/catalogue/${link.slug}/enquiry`, { name: 'Meera', phone: '9811122233', items: [{ productId: pub.products[0].id, qty: 25 }] });
    assert.equal(enq.status, 200);
    const leads = (await call('GET', '/api/workspace/leads', null, owner)).body;
    assert.ok(leads.some((l) => l.name === 'Meera' && l.temperature === 'hot'));
  });

  await t.test('roles: sales staff cannot see suppliers or costs; clients can only shortlist/approve', async () => {
    const add = await call('POST', '/api/workspace/team', { name: 'Sam Sales', email: `sam${runId}@example.com`, role: 'Sales' }, owner);
    assert.equal(add.status, 200);
    const reg = (await call('POST', '/api/auth/register', { name: 'Sam Sales', email: `sam${runId}@example.com`, password: 'secret12' })).body;
    assert.equal(reg.user.workspaceRole, 'Sales');
    const ws = (await call('GET', '/api/workspace', null, reg.token)).body;
    assert.equal(ws.me.canSeeCosts, false);
    assert.deepEqual(ws.suppliers, []);
    assert.ok(ws.products.every((p) => !('supplierPrice' in p)));
    assert.equal((await call('GET', '/api/workspace/suppliers', null, reg.token)).status, 403);
    assert.equal((await call('PUT', '/api/workspace/settings', { storeName: 'Hacked' }, reg.token)).status, 403);

    const sc = (await call('POST', '/api/showcases', { clientName: 'Neha', company: 'Wipro' }, owner)).body;
    const client = (await call('PATCH', `/api/showcases/${sc.slug}`, { discountPct: 50, title: 'free', quoteStatus: 'approved', approvedBy: 'Neha' })).body;
    assert.equal(client.discountPct, 0);
    assert.notEqual(client.title, 'free');
    assert.equal(client.quoteStatus, 'approved');
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Pay by QR on approval (GST and without GST to their own UPI ID), minimum quantities, sub-categories.
// TRUNCATES and reseeds the database, so it only runs on a local one.
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5081;
const BASE = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));

test('Pay by QR, minimums and sub-categories', { skip: LOCAL || process.env.TEST_DATABASE_URL ? false : 'not a local database' }, async (t) => {
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_EMAIL ||= 'admin@konceptprint.in';
  process.env.ADMIN_LOGIN_ID ||= 'konceptstudio';
  process.env.ADMIN_PASSWORD ||= 'Admin@123';
  const db = await import('../lib/db.js');
  const { buildSeed } = await import('../lib/seedData.js');
  const redis = await import('../lib/infra/redisClient.js');
  await db.loadDb();
  await db.resetWithSeed(buildSeed());
  await db.close().catch(() => {});
  await redis.closeRedis().catch(() => {});
  const proc = spawn(process.execPath, ['server.js'], { cwd: DIR, env: { ...process.env, PORT: String(PORT), JWT_SECRET: 'pay-secret', REDIS_PREFIX: `kp:pay:${Date.now()}:`, BYPASS_RATE_LIMIT: '1' }, stdio: 'ignore' });
  t.after(async () => { proc.kill('SIGKILL'); await wait(200); });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await wait(200); }
  const call = async (method, url, body, token) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json, type: res.headers.get('content-type') || '' };
  };
  const owner = (await call('POST', '/api/auth/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).body.token;
  assert.ok(owner);
  const W = '/api/workspace';
  const cats = (await call('GET', `${W}/categories`, null, owner)).body;
  const make = async (x) => { const r = await call('POST', `${W}/products`, { categoryId: cats[0].id, stock: 500, ...x }, owner); assert.ok(r.status < 300, JSON.stringify(r.body)); return r.body.product || r.body; };
  const card = await make({ name: 'Pay Visiting Card', tiers: [{ min: 500, price: 1 }] });
  const order = async (x = {}) => {
    const sc = (await call('POST', '/api/showcases', { clientName: 'Asha', company: 'Pay Co', phone: '9000000009', productIds: [card.id], shortlist: [{ productId: card.id, qty: 500 }] }, owner)).body;
    const r = await call('PATCH', `/api/showcases/${sc.slug}`, { ...x, quoteStatus: 'sent' }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const approve = async (sc) => (await call('PATCH', `/api/showcases/${sc.slug}`, { quoteStatus: 'approved', approvedBy: 'Asha' })).body;

  await t.test('a wrong UPI ID is refused; no QR until one is saved, and never the other account', async () => {
    assert.equal((await call('PUT', `${W}/settings`, { upiId: 'not a upi' }, owner)).status, 400);
    assert.equal((await call('PUT', `${W}/settings`, { upiId: 'gst.shop@okbank', upiName: 'Shop & Co' }, owner)).status, 200);
    const plain = await approve(await order({ billType: 'non_gst' }));
    assert.equal(plain.pay.ready, false);
    assert.equal(plain.pay.qr, undefined);
    assert.equal((await call('PUT', `${W}/settings`, { upiIdNonGst: 'cash.shop@okbank' }, owner)).status, 200);
  });

  let gst;
  await t.test('approving gives the QR with the exact amount, GST and without GST to their own UPI ID', async () => {
    const sent = await order();
    assert.equal(sent.pay, null, 'nothing to pay before approval');
    gst = await approve(sent);
    assert.equal(gst.quoteSummary.total, 590);
    assert.match(gst.pay.link, /^upi:\/\/pay\?pa=gst\.shop@okbank&pn=Shop%20Co&am=590\.00&cu=INR&tn=Order/);
    const plain = await approve(await order({ billType: 'non_gst' }));
    assert.equal(plain.quoteSummary.total, 500);
    assert.deepEqual(plain.quoteSummary.taxes, []);
    assert.match(plain.pay.link, /pa=cash\.shop@okbank&.*am=500\.00/);
    const png = await call('GET', gst.pay.qr);
    assert.deepEqual([png.status, png.type], [200, 'image/png']);
    // The client can't turn GST off or change where the money goes.
    const tried = await call('PATCH', `/api/showcases/${gst.slug}`, { billType: 'non_gst' });
    assert.equal(tried.body.quoteSummary.total, 590);
    // Invoice made from a without-GST order follows it.
    const inv = (await call('POST', `${W}/customers/order/${plain.id}/invoices`, { kind: 'tax' }, owner)).body.invoice;
    assert.deepEqual([inv.billingMode, inv.amount, inv.taxAmount], ['non_gst', 500, 0]);
    const page = (await call('GET', `/api/showcases/${plain.slug}/invoice?id=${inv.id}`)).body;
    assert.match(page, /cash\.shop@okbank/);
    assert.match(page, /Scan to pay/);
    assert.doesNotMatch(page, /gst\.shop@okbank/);
  });

  await t.test('"I have paid" waits for the team, and is recorded once', async () => {
    const said = (await call('PATCH', `/api/showcases/${gst.slug}`, { paymentClaim: { ref: '4123<b>', amount: 1 } })).body;
    assert.deepEqual([said.pay.balance, said.pay.claim.amount, said.pay.claim.ref], [590, 590, '4123b']);
    assert.equal(said.paymentClaims, undefined, 'team-only list stays out of the client page');
    await call('PATCH', `/api/showcases/${gst.slug}`, { paymentClaim: { ref: '999' } });
    assert.equal((await call('PATCH', `/api/showcases/${gst.slug}`, { billType: 'non_gst' }, owner)).status, 409, 'the account can\'t change once a payment is reported');
    assert.equal((await call('PATCH', `/api/showcases/${gst.slug}`, { billType: 'gst' }, owner)).status, 200);
    const bill = (await call('GET', `${W}/customers/order/${gst.id}/billing`, null, owner)).body;
    assert.equal(bill.balance, 590, 'not paid on the client\'s word');
    const body = { amount: 200, mode: 'UPI', claimId: bill.pay.claim.id };
    const both = await Promise.all([call('POST', `${W}/customers/order/${gst.id}/payments`, body, owner), call('POST', `${W}/customers/order/${gst.id}/payments`, body, owner)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
    const part = (await call('GET', `/api/showcases/${gst.slug}`)).body.pay;
    assert.deepEqual([part.balance, part.claim], [390, null]);
    assert.match(part.link, /am=390\.00/);
    await call('POST', `${W}/customers/order/${gst.id}/payments`, { mode: 'UPI' }, owner);
    const done = (await call('GET', `/api/showcases/${gst.slug}`)).body.pay;
    assert.deepEqual([done.balance, done.link], [0, undefined]);
    assert.equal((await call('PATCH', `/api/showcases/${gst.slug}`, { paymentClaim: { ref: '1' } })).status, 409);
    // Order payments count as collected once, also after they are set off against an invoice.
    const collected = async () => (await call('GET', `${W}/reports`, null, owner)).body.collectedPayments;
    const had = await collected();
    assert.ok(had >= 590, `collected ${had}`);
    await call('POST', `${W}/customers/order/${gst.id}/invoices`, { kind: 'tax' }, owner);
    assert.equal(await collected(), had);
    // Not received: the QR opens again.
    const other = await approve(await order());
    await call('PATCH', `/api/showcases/${other.slug}`, { paymentClaim: {} });
    const cid = (await call('GET', `${W}/customers/order/${other.id}/billing`, null, owner)).body.pay.claim.id;
    assert.equal((await call('POST', `${W}/customers/order/${other.id}/payment-claims/${cid}/not-received`, {})).status, 401);
    const back = (await call('POST', `${W}/customers/order/${other.id}/payment-claims/${cid}/not-received`, {}, owner)).body;
    assert.deepEqual([back.balance, back.pay.claim], [590, null]);
  });

  await t.test('a client never gets less than the minimum', async () => {
    const mug = await make({ name: 'Pay Mug', tiers: [{ min: 10, price: 50 }], variants: [{ id: 'red', name: 'Red', price: 50, stock: 90 }, { id: 'blue', name: 'Blue', price: 50, stock: 90 }] });
    const sc = (await call('POST', '/api/showcases', { clientName: 'Min', company: 'Min Co', productIds: [card.id, mug.id] }, owner)).body;
    const put = (shortlist, x = {}) => call('PATCH', `/api/showcases/${sc.slug}`, { shortlist, ...x });
    assert.equal((await put([{ productId: card.id, qty: 1 }])).body.shortlist[0].qty, 500);
    assert.equal((await put([{ productId: card.id, qty: 750 }])).body.shortlist[0].qty, 750);
    await put([{ productId: mug.id, variantId: 'red', qty: 4 }, { productId: mug.id, variantId: 'blue', qty: 3 }]);
    const low = await call('PATCH', `/api/showcases/${sc.slug}`, { submitShortlist: true });
    assert.equal(low.status, 409);
    assert.match(low.body.error, /Minimum for Pay Mug is 10/);
    await put([{ productId: mug.id, variantId: 'red', qty: 4 }, { productId: mug.id, variantId: 'blue', qty: 6 }]);
    assert.equal((await call('PATCH', `/api/showcases/${sc.slug}`, { submitShortlist: true })).status, 200);
  });

  await t.test('sub-categories: optional, nested, and the main category shows everything under it', async () => {
    const add = (b) => call('POST', `${W}/categories`, b, owner);
    const main = (await add({ name: 'Drink Test' })).body;
    const sub = (await add({ name: 'Steel', parentId: main.id })).body;
    const other = (await add({ name: 'Mug Test' })).body;
    assert.equal((await add({ name: 'Steel', parentId: other.id })).status, 200, 'same name under another main category');
    assert.equal((await add({ name: 'steel', parentId: main.id })).status, 409);
    assert.equal((await add({ name: 'Lost', parentId: 'nope' })).status, 400);
    assert.equal((await call('PATCH', `${W}/categories/${main.id}`, { parentId: sub.id }, owner)).status, 400, 'no loops');
    const p = await make({ name: 'Steel Sipper', categoryId: sub.id, tiers: [{ min: 1, price: 9 }] });
    const names = async (c) => (await call('GET', `/api/products?category=${c}`)).body.map((x) => x.id);
    assert.deepEqual([await names(main.slug), await names(sub.slug)], [[p.id], [p.id]]);
    const tree = (await call('GET', `${W}/categories`, null, owner)).body;
    const at = tree.findIndex((c) => c.id === main.id);
    assert.deepEqual([tree[at + 1].path, tree[at + 1].depth, tree[at].itemCount, tree[at].totalCount], ['Drink Test › Steel', 1, 0, 1]);
    await call('DELETE', `${W}/categories/${main.id}`, null, owner);
    const left = (await call('GET', `${W}/categories`, null, owner)).body.find((c) => c.id === sub.id);
    assert.deepEqual([left.parentId, left.itemCount], ['', 1]);
  });
});

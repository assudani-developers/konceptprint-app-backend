import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Quantity prices, discount rules, client-only rates and links, and the PIN-protected vendor popup.
const APP_BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5079;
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

test('Pricing for clients and vendor popup', { skip: SKIP_REASON }, async (t) => {
  const runId = Date.now();
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_EMAIL ||= 'admin@konceptprint.in';
  process.env.ADMIN_LOGIN_ID ||= 'konceptstudio';
  process.env.ADMIN_PASSWORD ||= 'Admin@123';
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
    env: { ...process.env, NODE_ENV: 'test', PORT: String(PORT), JWT_SECRET: 'app-backend-e2e-secret-key', REDIS_PREFIX: `kp:app-deals-test:${runId}:`, BYPASS_RATE_LIMIT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { proc.kill('SIGKILL'); await wait(250); });
  await waitHealth(`${BASE}/api/health`);
  const call = async (method, url, body, token) => {
    const res = await fetch(`${BASE}${url}`, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const signIn = async (email, password) => (await call('POST', '/api/auth/login', { email, identifier: email, password })).body.token;
  const owner = await signIn(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD);
  assert.ok(owner, 'owner login');
  const W = '/api/workspace';
  const [p, q] = (await call('GET', `${W}/products`, null, owner)).body.filter((x) => x.active !== false && x.publicCatalogue !== false);
  assert.ok(p && q);
  const slabs = [{ min: 1, price: 100 }, { min: 10, price: 90 }, { min: 50, price: 80 }];
  for (const x of [p, q]) assert.equal((await call('PATCH', `${W}/products/${x.id}`, { tiers: slabs, priceLists: {} }, owner)).status, 200);
  const a = (await call('POST', `${W}/customers`, { name: 'Client A', mobile: '9811100001' }, owner)).body;
  const b = (await call('POST', `${W}/customers`, { name: 'Client B', mobile: '9811100002' }, owner)).body;
  const unit = async (customerId, qty, productId = p.id) => (await call('POST', `${W}/price-check`, { customerId, items: [{ productId, qty }] }, owner)).body.items[0].unit;
  const board = async (customerId, qty) => (await call('POST', '/api/showcases', { clientName: 'X', customerId, title: `T${Math.random()}`, productIds: [p.id], shortlist: [{ productId: p.id, qty }] }, owner)).body;
  const reopen = (sc) => call('PATCH', `/api/showcases/${sc.slug}`, { quoteStatus: 'draft' }, owner);

  await t.test('quantity slabs decide the price', async () => {
    assert.deepEqual([await unit('', 9), await unit('', 10), await unit('', 49), await unit('', 50)], [100, 90, 90, 80]);
  });

  await t.test('discount rules: quantity, client, biggest wins, filters', async () => {
    assert.equal((await call('POST', `${W}/discounts`, { name: 'Bad', pct: 95 }, owner)).status, 400);
    assert.equal((await call('POST', `${W}/discounts`, { name: 'Bad', pct: 5, minQty: 20, maxQty: 10 }, owner)).status, 400);
    const bulk = (await call('POST', `${W}/discounts`, { name: 'Bulk', pct: 10, minQty: 20, maxQty: 60, productIds: [p.id] }, owner)).body;
    assert.deepEqual([await unit(b.id, 19), await unit(b.id, 20), await unit(b.id, 50), await unit(b.id, 60), await unit(b.id, 61)], [90, 81, 72, 72, 80]);
    assert.equal(await unit(b.id, 20, q.id), 90, 'another product is untouched');
    const own = (await call('POST', `${W}/discounts`, { name: 'Only A', pct: 25, customerIds: [a.id] }, owner)).body;
    assert.equal(await unit(a.id, 20), 67.5, 'the bigger one, not both');
    assert.equal(await unit(b.id, 20), 81);
    assert.equal(await unit('', 1), 100);
    const range = (await call('POST', `${W}/discounts`, { name: 'Costly', pct: 50, minPrice: 500 }, owner)).body;
    assert.equal(await unit(b.id, 1), 100, 'outside the price range');
    const old = (await call('POST', `${W}/discounts`, { name: 'Old', pct: 60, until: '2020-01-01' }, owner)).body;
    assert.equal(await unit(b.id, 1), 100, 'ended');
    for (const x of [bulk, range, old]) assert.equal((await call('DELETE', `${W}/discounts/${x.id}`, null, owner)).status, 200);
    await call('PATCH', `${W}/discounts/${own.id}`, { active: false }, owner);
    assert.equal(await unit(a.id, 1), 100);
    await call('PATCH', `${W}/discounts/${own.id}`, { active: true }, owner);
    assert.equal(await unit(a.id, 1), 75);
  });

  await t.test("a client's own rates, and a sent quote keeps its price", async () => {
    const sent = await board(a.id, 10);
    assert.equal(sent.quoteStatus, 'sent');
    assert.equal(sent.shortlist[0].unit, 67.5);
    assert.equal(sent.pricing, undefined, 'the rules never reach the client');
    const set = await call('PUT', `${W}/customers/${a.id}/rates`, { productId: p.id, tiers: [{ min: 1, price: 60 }, { min: 10, price: 55 }] }, owner);
    assert.equal(set.body.rateList.length, 1);
    assert.equal(await unit(a.id, 10), 55, 'own rate is final, no discount on top');
    assert.equal(await unit(b.id, 10), 90, 'other clients do not get it');
    const same = (await call('GET', `/api/showcases/${sent.slug}`)).body;
    assert.equal(same.shortlist[0].unit, 67.5, 'already sent, so unchanged');
    assert.equal((await reopen(sent)).body.shortlist[0].unit, 55, 'back to draft takes the new price');
    const special = (await call('PATCH', `/api/showcases/${sent.slug}`, { customTiers: { [p.id]: [{ min: 1, price: 50 }, { min: 10, price: 40 }] } }, owner)).body;
    assert.equal(special.shortlist[0].unit, 40, 'prices for this one order');
    // A client may not set prices.
    const hack = (await call('PATCH', `/api/showcases/${sent.slug}`, { customTiers: { [p.id]: [{ min: 1, price: 1 }] } })).body;
    assert.equal(hack.shortlist[0].unit, 40);
  });

  await t.test('client links stay with the client and carry their prices', async () => {
    const mine = (await call('POST', `${W}/catalogue-links`, { name: 'Diwali gifts', customerId: a.id, productIds: [p.id] }, owner)).body;
    assert.equal(mine.customerId, a.id);
    assert.match(mine.slug, /^diwali-gifts-[0-9a-f]{10}$/);
    const open = (await call('POST', `${W}/catalogue-links`, { name: 'For all', productIds: [p.id] }, owner)).body;
    const slabsOf = async (l) => (await call('GET', `/api/catalogue/${l.slug}`)).body.products[0].slabs.map((x) => x.price);
    assert.deepEqual(await slabsOf(mine), [60, 55]);
    assert.deepEqual(await slabsOf(open), [100, 90, 80]);
    const page = (await call('GET', `${W}/customers/${a.id}`, null, owner)).body;
    assert.deepEqual(page.links.map((l) => l.id), [mine.id]);
    assert.equal(page.discounts.length, 1);
    assert.equal((await call('GET', `${W}/customers/${b.id}`, null, owner)).body.links.length, 0);
    const enq = (await call('POST', `/api/catalogue/${mine.slug}/enquiry`, { name: 'Client A', phone: '9811100001', items: [{ productId: p.id, qty: 10 }] })).body;
    const sc = (await call('GET', '/api/showcases', null, owner)).body.find((x) => x.number === enq.reference);
    assert.equal(sc.customerId, a.id);
    assert.equal(sc.shortlist[0].unit, 55, 'the enquiry keeps the price they saw');
    await call('DELETE', `${W}/customers/${a.id}`, null, owner);
    const all = (await call('GET', W, null, owner)).body;
    assert.equal(all.catalogueLinks.find((l) => l.id === mine.id).clientGone, true);
    assert.equal(all.catalogueLinks.find((l) => l.id === open.id).clientGone, undefined);
    assert.equal(await unit(b.id, 1), 100, "a deleted client's discount does not open up for everyone");
  });

  await t.test('vendor popup needs its password', async () => {
    const sup = (await call('POST', `${W}/suppliers`, { name: 'Secret Vendor', phone: '9800000009' }, owner)).body;
    await call('PATCH', `${W}/products/${p.id}`, { supplierId: sup.id, supplierPrice: 50 }, owner);
    const see = (pin, token = owner) => call('POST', `${W}/products/${p.id}/vendor`, { pin }, token);
    const setPin = (pin, loginPassword, token = owner) => call('PUT', `${W}/vendor-pin`, { pin, loginPassword }, token);
    assert.equal((await see('x')).status, 409, 'not set yet');
    const mail = `asha${runId}@example.com`;
    await call('POST', `${W}/team`, { name: 'Asha Admin', email: mail, role: 'Admin' }, owner);
    await call('POST', '/api/auth/register', { name: 'Asha Admin', email: mail, password: 'secret12' });
    const step = (await call('POST', '/api/auth/login', { email: mail, password: 'secret12' })).body;
    const admin = (await call('POST', '/api/auth/verify-2fa', { challengeToken: step.challengeToken, code: step.testOtp })).body;
    assert.equal(admin.user.workspaceRole, 'Admin');
    assert.equal((await setPin('111222', 'secret12', admin.token)).status, 403, 'only the owner makes the PIN');
    assert.equal((await setPin('12ab')).status, 400, 'digits only');
    assert.equal((await setPin('111222')).status, 200, 'the first PIN needs no password');
    assert.equal((await setPin('482913')).status, 403, 'a reset needs the account password');
    assert.equal((await setPin('482913', 'nope')).status, 403);
    assert.equal((await see('111222')).status, 200, 'a failed reset keeps the old PIN');
    assert.equal((await setPin('482913', process.env.ADMIN_PASSWORD)).status, 200);
    assert.equal((await see('111222')).status, 403, 'the old PIN stops working');
    assert.equal((await see('482913', null)).status, 401, 'team only');
    const ok = (await see('482913')).body;
    assert.equal(ok.vendor.name, 'Secret Vendor');
    assert.equal(ok.cost, 50);
    assert.deepEqual(ok.selling.map((x) => x.profit), [50, 40, 30]);
    const all = JSON.stringify((await call('GET', W, null, owner)).body.settings) + JSON.stringify((await call('GET', '/api/settings')).body);
    assert.ok(all.includes('"vendorPinSet":true') && !all.includes('vendorPinHash') && !all.includes('$2'), 'the hash stays on the server');
    assert.equal(ok.vendors.length, 1, 'an old single supplier shows as one vendor');

    // The same product from three places.
    const mk = async (name) => (await call('POST', `${W}/suppliers`, { name, phone: '98111', city: 'Delhi', bankDetails: 'SECRET-BANK', paymentTerms: '30 days' }, owner)).body;
    const [b2, b3] = [await mk('Second Vendor'), await mk('Third Vendor')];
    const save = (body, token = owner) => call('PATCH', `${W}/products/${p.id}`, body, token);
    const three = [{ supplierId: sup.id, price: 50, main: true }, { supplierId: b2.id, price: 44, moq: 100, leadDays: 3, code: 'S-9' }, { supplierId: b3.id, price: 40, available: 'no' }];
    let got = (await save({ vendors: [...three, three[1], { supplierId: 'nobody', price: 1 }] })).body;
    assert.deepEqual(got.vendors.map((v) => [v.name, v.main, v.cheapest]), [['Secret Vendor', true, false], ['Second Vendor', false, true], ['Third Vendor', false, false]], 'no doubles or unknown vendors; one with no stock is not the cheapest');
    const multi = (await see('482913')).body;
    assert.deepEqual(multi.vendors.map((v) => v.price), [50, 44, 40]);
    assert.equal(multi.vendors[1].paymentTerms, '30 days');
    assert.ok(!JSON.stringify(multi).includes('SECRET-BANK'), 'bank details stay on the vendors page');

    // Older app versions send one supplier and must not wipe the others.
    got = (await save({ name: 'Renamed', supplierId: sup.id, supplierPrice: '52' })).body;
    assert.deepEqual(got.vendors.map((v) => v.price), [52, 44, 40]);
    await call('PATCH', `${W}/suppliers/${b2.id}`, { productIds: [] }, owner);
    assert.equal((await save({ short: 'x' })).body.vendors.length, 3);
    got = (await save({ supplierId: b2.id })).body;
    assert.deepEqual([got.supplierId, got.supplierPrice, got.vendors.length], [b2.id, 44, 3], 'making another vendor main uses their price');

    // The vendors page: products, comparison and orders per vendor.
    const other = (await call('GET', `${W}/products`, null, owner)).body.find((x) => x.id !== p.id && !x.supplierId);
    await call('PATCH', `${W}/suppliers/${b3.id}`, { linkProducts: [other.id, p.id] }, owner);
    const po = (await call('POST', `${W}/purchase-orders`, { supplierName: 'second vendor', items: [{ productId: p.id, itemName: 'x', qty: 10, rate: 44, gstPct: 0, nonGstQty: 10 }] }, owner)).body;
    assert.equal(po.supplierId, b2.id);
    assert.deepEqual((await save({ short: 'v' })).body.boughtFrom.map((x) => [x.name, x.times]), [['Second Vendor', 1]], 'only the main vendor and real purchases');
    await call('PATCH', `${W}/suppliers/${b2.id}`, { name: 'Second Renamed' }, owner);
    const list = (await call('GET', `${W}/suppliers`, null, owner)).body;
    const second = list.find((x) => x.id === b2.id);
    assert.deepEqual([second.poCount, second.poOpen, second.poTotal, second.poToPay], [1, 1, 440, 440], 'orders stay after a rename');
    const line = second.products.find((x) => x.id === p.id);
    assert.deepEqual([line.linked, line.main, line.price, line.vendorCount, line.otherBest], [true, true, 44, 3, 52]);
    assert.equal(list.find((x) => x.id === b3.id).products.length, 2);

    // Clients and sales staff never see any of it.
    const clean = (o) => ['"vendors"', 'Secret Vendor', 'Third Vendor', 'supplierId'].every((w) => !JSON.stringify(o).includes(w));
    assert.ok(clean((await call('GET', `/api/products/${p.id}`)).body) && clean((await call('GET', '/api/products')).body));
    const smail = `sales${runId}@example.com`;
    await call('POST', `${W}/team`, { name: 'Sam', email: smail, role: 'Sales' }, owner);
    await call('POST', '/api/auth/register', { name: 'Sam', email: smail, password: 'secret12' });
    const st = (await call('POST', '/api/auth/login', { email: smail, password: 'secret12' })).body;
    const sales = (await call('POST', '/api/auth/verify-2fa', { challengeToken: st.challengeToken, code: st.testOtp })).body;
    assert.equal(sales.user.workspaceRole, 'Sales');
    assert.ok(clean((await call('GET', `${W}/products`, null, sales.token)).body));
    assert.ok(clean((await save({ short: 'y', vendors: [] }, sales.token)).body));
    assert.equal((await save({ short: 'z' })).body.vendors.length, 3, 'sales staff cannot change vendors');

    // Deleting the main vendor hands over to the next one.
    assert.equal((await call('DELETE', `${W}/suppliers/${b2.id}`, null, owner)).body.unlinked, 1);
    got = (await save({ short: 'w' })).body;
    assert.deepEqual([got.supplierId, got.supplierPrice, got.vendors.length], [sup.id, 52, 2]);
    got = (await save({ vendors: [] })).body;
    assert.deepEqual([got.supplierId, got.supplierPrice, got.vendors.length], ['', null, 0]);
    for (let i = 0; i < 5; i++) assert.equal((await see('wrong')).status, 403);
    assert.equal((await see('482913')).status, 429, 'locked after five wrong tries');
  });
});

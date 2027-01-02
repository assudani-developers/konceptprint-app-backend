import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Client link rights, team roles, WhatsApp assistant and outbox, variants, price lists, stock on
// dispatch, files and downloads. TRUNCATES and reseeds the database, so it only runs on a local one.
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5078;
const BASE = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');

test('Showkase parity', { skip: LOCAL || process.env.TEST_DATABASE_URL ? false : 'not a local database' }, async (t) => {
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_EMAIL ||= 'admin@konceptprint.in';
  process.env.ADMIN_LOGIN_ID ||= 'konceptstudio';
  process.env.ADMIN_PASSWORD ||= 'Admin@123';
  const db = await import('../lib/db.js');
  const { buildSeed } = await import('../lib/seedData.js');
  const redis = await import('../lib/infra/redisClient.js');
  await db.loadDb();
  await db.resetWithSeed(buildSeed());

  await t.test('outbox: waiting messages go out once, old ones never', async () => {
    const { flushOutbox } = await import('../routes/wa.js');
    const c = db.insert('waContacts', { name: 'Out', phone: '919811100011' });
    const ago = (h) => new Date(Date.now() - h * 36e5).toISOString();
    const q = (body, h, x = {}) => db.insert('waMessages', { contactId: c.id, direction: 'outbound', type: 'text', body, status: 'queued', outbox: true, timestamp: ago(h), ...x });
    const rows = [q('first', 3), q('second', 2), q('stale', 60), q('old bot', 2, { autoReply: true }), q('before the update', 1, { outbox: undefined })];
    const sent = [];
    const wa = { getStatus: () => ({ status: 'connected' }), sendText: async (_p, b) => { sent.push(b); return { success: true, messageId: `id-${b}` }; } };
    assert.equal(await flushOutbox({ gapMs: 0, wa }), 2);
    assert.equal(await flushOutbox({ gapMs: 0, wa }), 0);
    assert.deepEqual(sent, ['first', 'second']);
    assert.deepEqual(rows.map((m) => db.findById('waMessages', m.id).status), ['sent', 'sent', 'expired', 'expired', 'queued']);
  });

  await t.test('team on WhatsApp: stock, sample, client link', async () => {
    const { staffMessage, isTeamCommand } = await import('../lib/clientAssistant.js');
    const p = db.col('products').find((x) => x.active !== false);
    db.update('products', p.id, { trackStock: true, gstStock: 42, nonGstStock: 0, stock: 42 });
    const m = db.insert('team', { name: 'Sonu', role: 'Sales', email: 'sonu@example.com', phone: '9811100012', active: true });
    assert.match(await staffMessage(m, `stock ${p.name}`), /42/);
    assert.match(await staffMessage(m, `sample ${p.name} 2 for Rahul Verma`), /Saved: 2/);
    assert.equal(db.col('samples').find((s) => s.clientName === 'Rahul Verma').givenBy, 'Sonu');
    assert.equal(isTeamCommand('kal milte hain', m), false);
    const cat = db.col('categories').find((c) => db.col('products').some((x) => x.categoryId === c.id));
    assert.match(await staffMessage(m, `${cat.name} link for Rahul 9811100013`, { baseUrl: 'https://app.example' }), /https:\/\/app\.example\/board\//);
    assert.equal(db.col('waAssistantMessages').filter((x) => !x.thread).length, 0, 'kept out of the chat inside the app');
  });

  await db.close().catch(() => {});
  await redis.closeRedis().catch(() => {});

  const proc = spawn(process.execPath, ['server.js'], { cwd: DIR, env: { ...process.env, PORT: String(PORT), JWT_SECRET: 'parity-secret', REDIS_PREFIX: `kp:parity:${Date.now()}:`, BYPASS_RATE_LIMIT: '1' }, stdio: ['ignore', 'ignore', 'inherit'] });
  t.after(async () => { proc.kill('SIGKILL'); await wait(200); });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await wait(200); }
  const call = async (method, url, body, token) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  const owner = (await call('POST', '/api/auth/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).body.token;
  assert.ok(owner);
  const W = '/api/workspace';
  const cats = (await call('GET', `${W}/categories`, null, owner)).body;
  const make = async (x) => { const r = await call('POST', `${W}/products`, { categoryId: cats[0].id, tiers: [{ min: 10, price: 100 }, { min: 100, price: 80 }], stock: 50, ...x }, owner); assert.ok(r.status < 300, JSON.stringify(r.body)); return r.body; };
  const bottle = await make({ name: 'Parity Bottle', material: 'Steel', replyCodes: ['PB12'], variants: [{ id: 'v-s', name: '500 ml', price: 100, stock: 30 }, { id: 'v-l', name: '1 litre', price: 150, stock: 20 }] });
  const board = async (x = {}) => (await call('POST', '/api/showcases', { clientName: 'Rohit', company: 'Zeta', phone: '9000000002', notes: 'can go 20% lower', productIds: [bottle.id], ...x }, owner)).body;

  await t.test('client link: private address, no team notes, only a sent quote can be approved', async () => {
    const sc = await board();
    assert.match(sc.slug, /-[0-9a-f]{12}$/);
    const u = `/api/showcases/${sc.slug}`;
    const pub = (await call('GET', u)).body;
    for (const k of ['notes', 'phone', 'customerId', 'createdBy']) assert.equal(pub[k], undefined, k);
    assert.equal(JSON.stringify(pub).includes('20% lower'), false);
    assert.equal((await call('PATCH', u, { quoteStatus: 'approved', approvedBy: 'R' })).status, 409);
    await call('PATCH', u, { shortlist: [{ productId: bottle.id, qty: 20 }] });
    assert.equal((await call('PATCH', u, { quoteStatus: 'approved', approvedBy: 'R' })).status, 409);
    await call('PATCH', u, { quoteStatus: 'sent' }, owner);
    assert.equal((await call('GET', u)).body.client.contact.includes('9000000002'), true);
    const ok = await call('PATCH', u, { quoteStatus: 'approved', approvedBy: 'Rohit' });
    assert.equal(ok.body.quoteStatus, 'approved');
    assert.equal((await call('PATCH', u, { quoteStatus: 'changes_requested' })).status, 409);
    const files = (n) => Array.from({ length: n }, (_, i) => ({ url: `/uploads/f${i}.pdf`, name: `f${i}.pdf` }));
    await call('PATCH', u, { approvalFiles: files(5) });
    assert.equal((await call('PATCH', u, { approvalFiles: files(7) })).body.approvalFiles.length, 7);
    // Switched off later: the product stays on the confirmed order.
    await call('PATCH', `${W}/products/${bottle.id}`, { active: false }, owner);
    assert.equal((await call('GET', u, null, owner)).body.shortlist.length, 1);
    await call('PATCH', `${W}/products/${bottle.id}`, { active: true }, owner);
  });

  await t.test('a new order holds only the products picked, and its bill type', async () => {
    await call('PATCH', `${W}/products/${bottle.id}`, { featured: true }, owner);
    for (const productIds of [[], undefined]) assert.deepEqual((await board({ title: 'Empty', productIds })).productIds, []);
    assert.deepEqual((await board({ title: 'One' })).productIds, [bottle.id]);
    assert.equal((await board({ title: 'Cash', billType: 'non_gst' })).billType, 'non_gst');
    await call('PATCH', `${W}/products/${bottle.id}`, { featured: false }, owner);
  });

  await t.test('buyer types: own price and MOQ each, own customers, GST and non-GST counted apart', async () => {
    const mug = await make({ name: 'Typed Mug', tiers: [{ min: 50, price: 100 }], priceLists: { wholesale: [{ min: 100, price: 70 }] } });
    const before = Object.fromEntries((await call('GET', `${W}/customers/segments`, null, owner)).body.segments.map((x) => [x.id, x]));
    const want = { wholesale: [100, 70] };
    for (const [i, list] of Object.keys(want).entries()) {
      const c = (await call('POST', `${W}/customers`, { name: `Type ${list}`, mobile: `900000010${i}`, priceList: list }, owner)).body;
      for (const billType of ['gst', 'non_gst']) {
        const sc = (await call('POST', '/api/showcases', { clientName: c.name, phone: c.mobile, customerId: c.id, productIds: [mug.id], shortlist: [{ productId: mug.id, qty: 1 }], billType }, owner)).body;
        assert.deepEqual([sc.shortlist[0].qty, sc.shortlist[0].unit], want[list], list);
      }
      const r = (await call('GET', `${W}/customers?list=${list}`, null, owner)).body;
      assert.ok(r.customers.some((x) => x.id === c.id));
      assert.ok(r.customers.every((x) => x.priceList === list));
      assert.equal(r.total, r.customers.length);
      assert.ok((await call('GET', `${W}/customers`, null, owner)).body.customers.some((x) => x.id === c.id), 'also in the common list');
    }
    const inv = await call('POST', `${W}/payments`, { clientName: 'Type wholesale', amount: 500, billingMode: 'non_gst', type: 'Without GST Bill' }, owner);
    assert.ok(inv.status < 300, JSON.stringify(inv.body));
    const seg = (await call('GET', `${W}/customers/segments?list=wholesale`, null, owner)).body;
    const now = Object.fromEntries(seg.segments.map((x) => [x.id, x]));
    for (const list of Object.keys(want)) {
      assert.equal(now[list].customers - before[list].customers, 1);
      assert.equal(now[list].gst.orders - before[list].gst.orders, 1);
      assert.equal(now[list].nonGst.orders - before[list].nonGst.orders, 1);
    }
    assert.equal(now.wholesale.nonGst.bills - before.wholesale.nonGst.bills, 1);
    assert.equal(now.wholesale.gst.bills, before.wholesale.gst.bills);
    assert.ok(seg.bills.some((b) => b.clientName === 'Type wholesale' && b.billingMode === 'non_gst'));
    // Made from a link sheet for a brand new client: the customer gets the type picked there.
    await call('POST', '/api/showcases', { clientName: 'Fresh Trader', phone: '9000000177', priceList: 'wholesale' }, owner);
    assert.equal((await call('GET', `${W}/customers?q=Fresh Trader`, null, owner)).body.customers[0].priceList, 'wholesale');
  });

  await t.test('two sizes, two mock-ups: approving one leaves the other', async () => {
    const sc = await board({ title: 'Mockups' });
    const u = `/api/showcases/${sc.slug}`;
    await call('PATCH', u, { shortlist: [{ productId: bottle.id, qty: 20, variantId: 'v-s', mockupUrl: '/uploads/a.png' }, { productId: bottle.id, qty: 20, variantId: 'v-l', mockupUrl: '/uploads/b.png' }] }, owner);
    const state = async () => (await call('GET', u, null, owner)).body.shortlist.map((l) => l.mockupStatus);
    await call('PATCH', u, { mockupDecision: { productId: bottle.id, mockupUrl: '/uploads/a.png', status: 'approved' } });
    assert.deepEqual(await state(), ['approved', 'pending']);
    await call('PATCH', u, { phoneApproval: { productId: bottle.id, lineLabel: '1 litre', name: 'Rohit' } }, owner);
    assert.deepEqual(await state(), ['approved', 'approved']);
  });

  await t.test('opened count: previews and bots do not count', async () => {
    const sc = await board({ title: 'Views' });
    const hit = (q = '', ua = 'Mozilla/5.0 Chrome/131') => fetch(`${BASE}/board/${sc.slug}${q}`, { headers: { 'User-Agent': ua } });
    await hit('?preview=1'); await hit('', 'WhatsApp/2.24');
    assert.equal((await call('GET', `/api/showcases/${sc.slug}`, null, owner)).body.views, 0);
    await hit();
    const x = (await call('GET', `/api/showcases/${sc.slug}`, null, owner)).body;
    assert.equal(x.views, 1); assert.ok(x.firstViewedAt);
    await call('PATCH', `/api/showcases/${sc.slug}`, { linkClosed: true }, owner);
    assert.equal((await call('GET', `/api/showcases/${sc.slug}`)).status, 410);
    assert.equal((await call('GET', `/api/showcases/${sc.slug}`, null, owner)).status, 200);
  });

  await t.test('variants: own price, one line each, slab by total, stock leaves on dispatch and returns on cancel', async () => {
    const sc = await board({ title: 'Sizes' });
    const u = `/api/showcases/${sc.slug}`;
    let x = (await call('PATCH', u, { shortlist: [{ productId: bottle.id, variantId: 'v-s', qty: 60 }, { productId: bottle.id, variantId: 'v-l', qty: 40 }] })).body;
    assert.deepEqual(x.shortlist.map((l) => [l.variantId, l.qty, l.unit]), [['v-s', 60, 80], ['v-l', 40, 120]]);
    assert.match(x.shortlist[1].productName, /1 litre/);
    await call('PUT', `${W}/settings`, { combineVariantsForSlabs: false }, owner);
    x = (await call('GET', u)).body;
    assert.deepEqual(x.shortlist.map((l) => l.unit), [100, 150]);
    await call('PUT', `${W}/settings`, { combineVariantsForSlabs: true }, owner);
    // An older app saves the lines without the variant: it stays.
    x = (await call('PATCH', u, { shortlist: x.shortlist.map((l) => ({ productId: l.productId, lineLabel: l.lineLabel, qty: 10 })) }, owner)).body;
    assert.deepEqual(x.shortlist.map((l) => l.variantId), ['v-s', 'v-l']);
    await call('PATCH', u, { quoteStatus: 'sent' }, owner);
    await call('PATCH', u, { quoteStatus: 'approved', approvedBy: 'Rohit' });
    const d = (await call('POST', `${W}/dispatches`, { clientName: 'Zeta', orderRef: `sc-${sc.id}` }, owner)).body;
    assert.equal(d.qtyDispatched, 20);
    const now = async () => { const p = (await call('GET', `${W}/products`, null, owner)).body.find((p) => p.id === bottle.id); return [p.stock, ...p.variants.map((v) => v.stock)]; };
    assert.deepEqual(await now(), [30, 20, 10]);
    const prod = (await call('GET', `${W}/customers/order/${sc.id}/production`, null, owner)).body;
    assert.deepEqual(prod.lines.map((l) => l.sent), [10, 10]);
    await call('PATCH', `${W}/dispatches/${d.id}`, { status: 'cancelled' }, owner);
    assert.deepEqual(await now(), [50, 30, 20]);
    await call('PATCH', `${W}/dispatches/${d.id}`, { status: 'cancelled' }, owner);
    assert.deepEqual(await now(), [50, 30, 20], 'cancelled twice adds nothing');
  });

  await t.test('track stock off: nothing is blocked or taken', async () => {
    await call('PUT', `${W}/settings`, { trackStock: false }, owner);
    const bill = await call('POST', `${W}/payments`, { clientName: 'Bulk', items: [{ productId: bottle.id, qty: 500, unitPrice: 80 }] }, owner);
    assert.equal(bill.status, 200); assert.equal(bill.body.stockDeducted, false);
    await call('PUT', `${W}/settings`, { trackStock: true }, owner);
    assert.equal((await call('POST', `${W}/payments`, { clientName: 'Bulk', items: [{ productId: bottle.id, qty: 500, unitPrice: 80 }] }, owner)).status, 409);
  });

  await t.test('own price lists: percentage and rounding, on a client board', async () => {
    const s = (await call('PUT', `${W}/settings`, { customPriceLists: [{ label: 'Event', pct: 20, rounding: '9' }, { label: 'Reseller', id: 'reseller', pct: -15, rounding: 'none' }, { label: 'Corporate', id: 'corporate', pct: -10, rounding: 'none' }] }, owner)).body;
    const event = s.customPriceLists[0].id;
    const lists = (await call('GET', W, null, owner)).body.priceLists;
    assert.deepEqual(lists.map((l) => l.id), ['wholesale', event], 'the retired reseller and corporate lists are not offered again');
    const sc = await board({ title: 'Event', priceList: event });
    await call('PATCH', `/api/showcases/${sc.slug}`, { shortlist: [{ productId: bottle.id, qty: 10 }] });
    assert.equal((await call('GET', `/api/showcases/${sc.slug}`)).body.shortlist[0].unit, 119);
    const c = (await call('POST', `${W}/customers`, { name: 'R', mobile: '9000000044', priceList: event }, owner)).body;
    assert.equal(c.priceList, event);
  });

  await t.test('roles: production floor and designer see their work, no prices, no contacts', async () => {
    const join = async (role) => {
      const email = `${role.toLowerCase()}${Date.now()}@example.com`;
      const m = (await call('POST', `${W}/team`, { name: role, email, role }, owner)).body;
      assert.equal(m.role, role);
      await call('POST', '/api/auth/register', { name: role, email, password: 'secret12' });
      await call('PATCH', `${W}/team/${m.id}`, { approveLogin: true }, owner);
      return (await call('POST', '/api/auth/login', { email, password: 'secret12' })).body.token;
    };
    const floor = await join('Production');
    const designer = await join('Designer');
    for (const tk of [floor, designer]) {
      for (const u of ['/payments', '/reports', '/suppliers', '/customers', '/backup']) assert.equal((await call(u === '/backup' ? 'POST' : 'GET', W + u, null, tk)).status, 403, u);
      assert.equal((await call('PUT', `${W}/invoice-series`, { gstBillNextNumber: 9 }, tk)).status, 403);
      assert.equal((await call('GET', '/api/wa/bootstrap', null, tk)).status, 403);
      const boot = (await call('GET', W, null, tk)).body;
      assert.ok(boot.products.length && boot.me.role);
      assert.equal(boot.payments.length, 0);
      const text = JSON.stringify({ ...boot, me: null, team: null });
      assert.equal(/9000000002/.test(text), false, 'client phone');
      assert.ok(boot.products.every((p) => p.tiers.every((x) => !x.price)));
      assert.ok(boot.confirmedOrders.every((o) => !o.total));
    }
    // A client's order paper has prices on it, so it is in Files for the owner only.
    const paper = await board({ title: 'Paper' });
    await call('PATCH', `/api/showcases/${paper.slug}`, { approvalFiles: [{ url: '/uploads/client-po.pdf', name: 'client-po.pdf' }, { url: '/uploads/client-po-photo.jpg', name: 'client-po-photo.jpg' }] }, owner);
    const seen = async (tk) => (await call('GET', `${W}/files?q=client-po`, null, tk)).body.files.map((f) => f.name).sort();
    assert.deepEqual(await seen(owner), ['client-po-photo.jpg', 'client-po.pdf']);
    for (const tk of [floor, designer]) { assert.deepEqual(await seen(tk), []); assert.ok((await call('GET', `${W}/files`, null, tk)).body.files.length); }
    const order = (await call('GET', `${W}/customers/orders/confirmed`, null, floor)).body.groups[0].orders[0];
    const step = await call('PATCH', `${W}/customers/order/${order.id}/lines/0`, { printing: 'printed' }, floor);
    assert.equal(step.status, 200); assert.equal(step.body.value, 0);
    assert.equal((await call('PATCH', `${W}/customers/order/${order.id}/lines/0`, { printing: 'printed' }, designer)).status, 403);
    const slug = order.slug;
    assert.equal((await call('PATCH', `/api/showcases/${slug}`, { discountPct: 90 }, floor)).status, 403);
    const before = (await call('GET', `/api/showcases/${slug}`, null, owner)).body;
    const l = before.shortlist[0];
    const art = await call('PATCH', `/api/showcases/${slug}`, { discountPct: 90, shortlist: [{ productId: l.productId, lineLabel: l.lineLabel, qty: 1, mockupUrl: '/uploads/m.png', mockupStatus: 'pending' }] }, designer);
    assert.equal(art.status, 200);
    const after = (await call('GET', `/api/showcases/${slug}`, null, owner)).body;
    assert.equal(after.shortlist[0].mockupUrl, '/uploads/m.png');
    assert.deepEqual([after.shortlist[0].qty, after.shortlist.length, after.quoteSummary.total], [l.qty, before.shortlist.length, before.quoteSummary.total]);
  });

  await t.test('WhatsApp: a new client gets questions, then a board; the owner writing stops it; codes answer', async () => {
    const cat = cats.find((c) => c.id === cats[0].id);
    const say = async (phone, text) => (await call('POST', '/api/wa/messages/simulate-inbound', { phone, name: 'New', text }, owner)).body.autoReply?.body || '';
    const p1 = '9811122201';
    assert.match(await say(p1, 'Hello'), /What are you looking for/);
    assert.match(await say(p1, cat.name), /budget/i);
    assert.match(await say(p1, '95'), /How many/);
    assert.match(await say(p1, '200 pcs'), /name and company/i);
    const done = await say(p1, 'Amit Shah, Acme Traders');
    assert.match(done, /\/board\/acme-traders/); assert.match(done, /WA-1/);
    assert.equal(await say(p1, 'ok thanks'), '');
    const scs = (await call('GET', '/api/showcases', null, owner)).body;
    const made = scs.find((s) => s.number === 'WA-1');
    assert.equal(made.company, 'Acme Traders'); assert.equal(made.source, 'whatsapp');
    // Everything in one message.
    assert.match(await say('9811122202', `need 50 pcs ${cat.name} under 120`), /name and company/i);
    assert.match(await say('9811122202', 'Neha'), /WA-2/);
    // Owner replies by hand: the assistant goes quiet.
    await say('9811122203', 'hi');
    const c3 = (await call('GET', '/api/wa/contacts?q=9811122203', null, owner)).body[0];
    await call('POST', '/api/wa/messages/send', { contactId: c3.id, text: 'Hello, this is the owner' }, owner);
    assert.equal(await say('9811122203', cat.name), '');
    // Reply code, and a contact that already existed stays untouched.
    assert.match(await say('9811122204', 'PB12'), /Parity Bottle/);
    const old = (await call('POST', '/api/wa/contacts', { name: 'Mummy', phone: '9811122205' }, owner)).body;
    await call('POST', '/api/wa/messages/send', { contactId: old.id, text: 'hi' }, owner);
    assert.equal(await say('9811122205', 'beta ghar kab aaoge'), '');
    await call('PUT', '/api/wa/settings', { clientAssistant: false }, owner);
    assert.doesNotMatch(await say('9811122206', 'Hello'), /What are you looking for/);
  });

  await t.test('files: every upload is listed and downloads with its own name; watermark on client photos', async () => {
    const up = async (name, buf, token) => { const fd = new FormData(); fd.append('file', new Blob([buf]), name); return (await fetch(`${BASE}/api/uploads`, { method: 'POST', body: fd, headers: token ? { Authorization: `Bearer ${token}` } : {} })).json(); };
    const pdf = await up('Rate list 2026.pdf', '%PDF-1.4 test');
    const png = await up('bottle.png', PNG, owner);
    let f = (await call('GET', `${W}/files?q=rate list`, null, owner)).body;
    assert.equal(f.files[0].name, 'Rate list 2026.pdf'); assert.equal(f.files[0].kind, 'pdf'); assert.equal(f.files[0].by, 'Client');
    const d = await fetch(`${BASE}/api/download?u=${encodeURIComponent(pdf.url)}`);
    assert.equal(d.status, 200); assert.match(d.headers.get('content-disposition'), /attachment; filename="Rate list 2026\.pdf"/);
    for (const bad of ['/uploads/../server.js', '/etc/passwd', 'https://example.com/a.png', 'http://127.0.0.1/x.png']) assert.equal((await fetch(`${BASE}/api/download?u=${encodeURIComponent(bad)}`)).status, 404, bad);
    await call('PATCH', `${W}/products/${bottle.id}`, { images: [png.url] }, owner);
    f = (await call('GET', `${W}/files?q=parity bottle`, null, owner)).body;
    assert.equal(f.files[0].url, png.url);
    const sc = await board({ title: 'Photo' });
    assert.equal((await call('GET', `/api/showcases/${sc.slug}`)).body.products[0].images[0], png.url);
    await call('PUT', `${W}/settings`, { watermarkPhotos: true }, owner);
    const shown = (await call('GET', `/api/showcases/${sc.slug}`)).body.products[0].images[0];
    assert.match(shown, /^\/photo\//);
    const img = await fetch(BASE + shown);
    assert.equal(img.status, 200); assert.match(img.headers.get('content-type'), /^image\//);
    assert.equal((await call('GET', `/api/showcases/${sc.slug}`, null, owner)).body.products[0].images[0], png.url, 'the team keeps the clean photo');
    await call('PUT', `${W}/settings`, { watermarkPhotos: false }, owner);
  });

  await t.test('bill shows UPI, terms and GST per line; currency setting reaches client pages', async () => {
    await call('PUT', `${W}/settings`, { upiId: 'shop@upi', invoiceTerms: 'Goods once sold', whatsapp: '9000011111', currency: 'AED — AED', numberStyle: 'International · 100,000' }, owner);
    const inv = (await call('POST', `${W}/payments`, { clientName: 'Bill Co', items: [{ name: 'Mug', qty: 2, unitPrice: 100 }], gstPct: 12 }, owner)).body;
    const link = (await call('POST', `${W}/payments/${inv.id}/print-link`, null, owner)).body.url;
    const html = await (await fetch(link.replace(/^https?:\/\/[^/]+/, BASE))).text();
    for (const x of ['shop@upi', 'Goods once sold', '12%', '9000011111', 'AED 224.00']) assert.ok(html.includes(x), x);
    assert.equal(html.includes('₹'), false);
    for (const u of ['/c/full', `/p/${bottle.slug}`]) { const r = await fetch(BASE + u); assert.equal(r.status, 200); assert.ok((await r.text()).includes("\"AED \"+Number"), u); }
    await call('PUT', `${W}/settings`, { currency: 'INR — ₹', numberStyle: 'Indian · 1,00,000' }, owner);
  });

  await t.test('sizes: stock comes in on the size bought, and a bill uses the size price', async () => {
    const size = async (id) => { const p = (await call('GET', `${W}/products`, null, owner)).body.find((x) => x.id === bottle.id); return [p.stock, p.variants.find((v) => v.id === id).stock]; };
    const [all, big] = await size('v-l');
    assert.equal((await call('POST', `${W}/stock-moves`, { productId: bottle.id, variantId: 'v-l', qty: 5, mode: 'in' }, owner)).status, 201);
    assert.deepEqual(await size('v-l'), [all + 5, big + 5]);
    const po = (await call('POST', `${W}/purchase-orders`, { supplierName: 'S', items: [{ productId: bottle.id, variantId: 'v-l', itemName: 'Parity Bottle', qty: 10, gstQty: 10, rate: 50 }] }, owner)).body;
    const got = await call('POST', `${W}/purchase-orders/${po.id}/receive`, { billUrl: '/uploads/bill.pdf', lines: [{ index: 0, gstQty: 10 }] }, owner);
    assert.equal(got.status, 200); assert.equal(got.body.deliveries[0].billUrl, '/uploads/bill.pdf');
    assert.deepEqual(await size('v-l'), [all + 15, big + 15]);
    const rate = (await call('POST', `${W}/price-check`, { items: [{ productId: bottle.id, variantId: 'v-l', qty: 10 }, { productId: bottle.id, qty: 10 }] }, owner)).body.items.map((i) => i.unit);
    assert.deepEqual(rate, [150, 100]);
  });

  await t.test('sample limit, supplier stock answers, GSTIN, insights, product filters', async () => {
    await call('PUT', `${W}/settings`, { sampleLimit: 2 }, owner);
    const give = (qty, x = {}) => call('POST', `${W}/samples`, { clientName: 'Limit Co', productName: 'Pen', qty, ...x }, owner);
    assert.equal((await give(2)).status, 200);
    const over = await give(1); assert.equal(over.status, 409); assert.equal(over.body.overLimit, true);
    assert.equal((await give(1, { allowOverLimit: true })).status, 200);
    const sup = (await call('POST', `${W}/suppliers`, { name: 'Asker', phone: '9000000077' }, owner)).body;
    const ask = (await call('POST', `${W}/suppliers/${sup.id}/ask-stock`, { items: [{ productId: bottle.id, qty: 300 }] }, owner)).body;
    assert.equal(ask.sent, false); assert.match(ask.fallbackUrl, /^https:\/\/wa\.me\/919000000077/); assert.match(ask.text, /need 300/);
    assert.equal((await call('POST', `${W}/suppliers/${sup.id}/stock-answer`, { productId: bottle.id, pieces: -1 }, owner)).status, 400);
    const ans = (await call('POST', `${W}/suppliers/${sup.id}/stock-answer`, { productId: bottle.id, pieces: 250, note: 'by Friday' }, owner)).body;
    assert.equal(ans.supplier.stockAnswers[0].pieces, 250);
    assert.equal((await call('GET', `${W}/gstin/27AAPFU0939F1ZV`, null, owner)).body.state, 'Maharashtra');
    assert.equal((await call('GET', `${W}/gstin/27AAPFU0939F1ZX`, null, owner)).body.ok, false);
    const ins = (await call('GET', `${W}/reports/insights?days=30`, null, owner)).body;
    assert.ok(ins.bestSellers.some((p) => p.productId === bottle.id)); assert.equal(ins.clientTiers[0].tier, 'A');
    const top = ins.bestSellers.find((p) => p.productId === bottle.id);
    assert.equal(top.name, 'Parity Bottle'); assert.ok(top.orders <= ins.clientTiers.reduce((a, c) => a + c.orders, 0), 'two sizes in one order are one order');
    const names = async (q) => (await call('GET', `${W}/products?${q}`, null, owner)).body.map((p) => p.name);
    assert.deepEqual(await names('material=steel&q=parity&minPrice=90&maxPrice=110'), ['Parity Bottle']);
    assert.deepEqual(await names('q=parity&minPrice=200'), []);
    assert.equal((await call('POST', `${W}/products/drive-photos`, { url: 'https://evil.example/file/d/abcdefghijkl' }, owner)).status, 400);
  });

  await t.test('product PDF on customer links: with price, without price, and locked links', async () => {
    const p = await make({ name: 'PDF Thermo Mug', tiers: [{ min: 10, price: 345 }, { min: 100, price: 299 }] });
    const sc = (await call('POST', '/api/showcases', { title: 'PDF Test Board', clientName: 'Meera', company: 'Meera Co', phone: '9000011223', productIds: [p.id] }, owner)).body;

    // Customer board page loads the current script
    const boardHtml = await (await fetch(`${BASE}/showcase/${sc.slug}`)).text();
    assert.ok(boardHtml.includes('board.js?v=9'));

    // With price PDF shows product and both rates
    const wp = await fetch(`${BASE}/api/showcases/${sc.slug}/products-pdf?prices=1`);
    assert.equal(wp.status, 200);
    const wpHtml = await wp.text();
    assert.ok(wpHtml.includes('PDF Thermo Mug') && wpHtml.includes('345') && wpHtml.includes('299') && wpHtml.includes('With prices'));

    // Without price PDF shows product and hides prices completely
    const np = await fetch(`${BASE}/api/showcases/${sc.slug}/products-pdf?prices=0`);
    assert.equal(np.status, 200);
    const npHtml = await np.text();
    assert.ok(npHtml.includes('PDF Thermo Mug') && npHtml.includes('Without prices'));
    assert.ok(!npHtml.includes('345') && !npHtml.includes('299'), 'without-price PDF must not leak product rates');

    // Closed link blocks anonymous PDF download (410), staff signed token still works
    await call('PATCH', `/api/showcases/${sc.slug}`, { linkClosed: true }, owner);
    assert.equal((await fetch(`${BASE}/api/showcases/${sc.slug}/products-pdf?prices=1`)).status, 410);
    const staffView = (await call('GET', `/api/showcases/${sc.slug}`, null, owner)).body;
    assert.ok(staffView.productsPdfWithPriceUrl && staffView.productsPdfWithoutPriceUrl);
    assert.equal((await fetch(`${BASE}${staffView.productsPdfWithoutPriceUrl}`)).status, 200);

    // Catalogue link: public page shows both buttons; showPrices=false never leaks prices even with ?prices=1
    const fullHtml = await (await fetch(`${BASE}/c/full`)).text();
    assert.ok(fullHtml.includes('products-pdf?prices=1') && fullHtml.includes('products-pdf?prices=0'));
    const hidden = (await call('POST', `${W}/catalogue-links`, { name: 'No Price Link', showPrices: false, productIds: [p.id] }, owner)).body;
    const hPage = await (await fetch(`${BASE}/c/${hidden.slug}`)).text();
    assert.ok(!hPage.includes('products-pdf?prices=1') && hPage.includes('products-pdf?prices=0'));
    const hPdf = await (await fetch(`${BASE}/api/catalogue/${hidden.slug}/products-pdf?prices=1`)).text();
    assert.ok(hPdf.includes('PDF Thermo Mug') && !hPdf.includes('345') && !hPdf.includes('299'));

    // Staff full catalogue pdf-link supports ?prices=0
    const pdfLink = (await call('GET', `${W}/products/pdf-link?prices=0`, null, owner)).body;
    assert.ok(pdfLink.url.includes('prices=0') && pdfLink.urlWithPrice.includes('prices=1') && pdfLink.urlWithoutPrice.includes('prices=0'));
    const noPriceCat = await (await fetch(pdfLink.url)).text();
    assert.ok(noPriceCat.includes('Without price') && !noPriceCat.includes('>Rate</th>'));

    // Single product share PDF respects ?prices=0 and ?prices=1
    const sp0 = await (await fetch(`${BASE}/api/p/${p.slug}/products-pdf?prices=0`)).text();
    assert.ok(sp0.includes('PDF Thermo Mug') && !sp0.includes('345'));
    const sp1 = await (await fetch(`${BASE}/api/p/${p.slug}/products-pdf?prices=1`)).text();
    assert.ok(sp1.includes('PDF Thermo Mug') && sp1.includes('345'));
  });
});

test('Google Drive links are read, other addresses are not', async () => {
  const { readDriveLink, filesInFolderPage } = await import('../lib/drivePhotos.js');
  assert.deepEqual(readDriveLink('https://drive.google.com/drive/folders/1AbCdEfGhIjKl?usp=sharing'), { folder: '1AbCdEfGhIjKl' });
  assert.deepEqual(readDriveLink('https://drive.google.com/file/d/1AbCdEfGhIjKl/view'), { file: '1AbCdEfGhIjKl' });
  assert.equal(readDriveLink('http://169.254.169.254/file/d/1AbCdEfGhIjKl'), null);
  assert.deepEqual(filesInFolderPage('<div class="flip-entry" id="entry-1AbCdEfGhIjKl"><a href="https://drive.google.com/file/d/1AbCdEfGhIjKl/view"><div class="flip-entry-title">Mug &amp; pen.jpg</div></a></div>'), [{ id: '1AbCdEfGhIjKl', name: 'Mug & pen.jpg' }]);
});

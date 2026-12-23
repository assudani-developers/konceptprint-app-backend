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
    // Signing up with a team member's email is not enough: the emailed code must be entered first.
    const signup = (await call('POST', '/api/auth/register', { name: 'Sam Sales', email: `sam${runId}@example.com`, password: 'secret12' })).body;
    assert.equal(signup.user.workspaceRole, null);
    const blocked = await call('GET', '/api/workspace', null, signup.token);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.needsEmailCheck, true);
    assert.equal(signup.requires2fa, true);
    const again = (await call('POST', '/api/auth/login', { email: `sam${runId}@example.com`, password: 'secret12' })).body;
    assert.equal(again.requires2fa, true);
    assert.equal(again.token, undefined);
    const reg = (await call('POST', '/api/auth/verify-2fa', { challengeToken: again.challengeToken, code: again.testOtp })).body;
    assert.equal(reg.user.workspaceRole, 'Sales');
    const ws = (await call('GET', '/api/workspace', null, reg.token)).body;
    assert.equal(ws.me.canSeeCosts, false);
    assert.deepEqual(ws.suppliers, []);
    assert.ok(ws.products.every((p) => !('supplierPrice' in p)));
    assert.equal((await call('GET', '/api/workspace/suppliers', null, reg.token)).status, 403);
    assert.equal((await call('PUT', '/api/workspace/settings', { storeName: 'Hacked' }, reg.token)).status, 403);

    const sc = (await call('POST', '/api/showcases', { clientName: 'Neha', company: 'Wipro' }, owner)).body;
    const tried = await call('PATCH', `/api/showcases/${sc.slug}`, { discountPct: 50, title: 'free', quoteStatus: 'approved', approvedBy: 'Neha' });
    assert.equal(tried.status, 409);
    const client = (await call('GET', `/api/showcases/${sc.slug}`)).body;
    assert.equal(client.discountPct, 0);
    assert.notEqual(client.title, 'free');
    assert.equal(client.quoteStatus, 'draft', 'a client cannot approve a quote that was never sent');
  });

  await t.test('team access: nobody gets in by typing a team or owner email; the owner can approve; a new password ends old logins', async () => {
    const email = `ravi${runId}@example.com`;
    const outsider = (await call('POST', '/api/auth/register', { name: 'Stranger', email: `x${runId}@example.com`, password: 'secret12' })).body;
    const member = (await call('POST', '/api/workspace/team', { name: 'Ravi', email, role: 'Admin' }, owner)).body;
    assert.equal(member.loginPending, false);
    // Changing an existing account's email to the member's must not open the workspace either.
    const moved = (await call('PUT', '/api/auth/credentials', { currentPassword: 'secret12', email }, outsider.token)).body;
    assert.equal(moved.user.workspaceRole, null);
    assert.equal((await call('GET', '/api/workspace', null, moved.token)).status, 403);
    const ownerEmail = process.env.ADMIN_EMAIL || 'admin@konceptprint.in';
    assert.equal((await call('POST', '/api/auth/register', { name: 'Fake owner', email: ownerEmail, password: 'secret12' })).status, 409);

    assert.equal((await call('GET', '/api/workspace/team', null, owner)).body.find((m) => m.id === member.id).loginPending, true);
    assert.equal((await call('PATCH', `/api/workspace/team/${member.id}`, { approveLogin: true }, owner)).body.loginPending, false);
    assert.equal((await call('GET', '/api/workspace', null, moved.token)).status, 200);

    const changed = (await call('PUT', '/api/auth/credentials', { currentPassword: 'secret12', newPassword: 'another12' }, moved.token)).body;
    assert.equal((await call('GET', '/api/workspace', null, moved.token)).status, 401);
    assert.equal((await call('GET', '/api/workspace', null, changed.token)).status, 200);
  });

  await t.test('leads: mobile or email required, duplicates, call log, lost reason, follow-up kind', async () => {
    assert.equal((await call('POST', '/api/workspace/leads', { name: 'No contact' }, owner)).status, 400);
    const lead = (await call('POST', '/api/workspace/leads', { name: 'Kiran', phone: '+91 99887 76655', expectedDate: '2026-12-31', followUpKind: 'meeting', nextFollowUp: new Date().toISOString() }, owner)).body;
    assert.equal(lead.expectedDate, '2026-12-31');
    assert.equal(lead.followUpKind, 'meeting');
    const dup = (await call('GET', '/api/workspace/leads/check-mobile?mobile=9988776655', null, owner)).body;
    assert.equal(dup.lead.id, lead.id);
    assert.equal((await call('GET', `/api/workspace/leads/check-mobile?mobile=9988776655&exclude=${lead.id}`, null, owner)).body.lead, null);
    assert.equal((await call('POST', `/api/workspace/leads/${lead.id}/activity`, { kind: 'note' }, owner)).status, 400);
    const called = (await call('POST', `/api/workspace/leads/${lead.id}/activity`, { kind: 'call', outcome: 'no_answer' }, owner)).body;
    assert.equal(called.attempts, 1);
    assert.equal(called.activities[0].outcome, 'no_answer');
    assert.equal(called.stage, 'new');
    const lost = (await call('PATCH', `/api/workspace/leads/${lead.id}`, { stage: 'lost', lostReason: 'price', lostNote: 'Went with local vendor' }, owner)).body;
    assert.equal(lost.lostReason, 'price');
    assert.match(lost.notes, /Lost: Went with local vendor/);
    assert.equal(lost.nextFollowUp, '');
    assert.equal(lost.activities[0].kind, 'stage');
    // Import: read a CSV, guess columns, check rows, then add.
    const fd = new FormData();
    fd.append('file', new Blob(['Contact,Mobile No,Firm,Next call\nAmit,9811100001,Acme,15/01/2027\nNo Phone,,,\nDup,9988776655,X,\n']), 'leads.csv');
    const read = await (await fetch(`${BASE}/api/workspace/leads/import/read`, { method: 'POST', headers: { Authorization: `Bearer ${owner}` }, body: fd })).json();
    assert.deepEqual([read.mapping.name, read.mapping.phone, read.mapping.company, read.mapping.nextFollowUp], [0, 1, 2, 3]);
    const mapped = read.rows.map((r) => ({ name: r[0], phone: r[1], company: r[2], nextFollowUp: r[3] }));
    const chk = (await call('POST', '/api/workspace/leads/import/check', { leads: mapped }, owner)).body;
    assert.deepEqual(chk.problems, [null, 'Needs a mobile or an email', 'Already a lead with this mobile']);
    const imp = (await call('POST', '/api/workspace/leads/import', { leads: [mapped[0]] }, owner)).body;
    assert.equal(imp.added, 1);
    const amit = (await call('GET', '/api/workspace', null, owner)).body.leads.find((l) => l.name === 'Amit');
    assert.equal(String(amit.nextFollowUp).slice(0, 10), '2027-01-15');

    const meta = (await call('GET', '/api/workspace/leads/meta', null, owner)).body;
    assert.equal(meta.lostReasons.length, 7);
    const fu = (await call('GET', '/api/workspace/follow-ups?scope=everyone', null, owner)).body;
    assert.deepEqual(fu.buckets.map((b) => b.key), ['overdue', 'today', 'tomorrow', 'week', 'later']);
  });

  await t.test('customers & showcases: stages, next step, GST split quote, lead turns won', async () => {
    const products = (await call('GET', '/api/workspace/products', null, owner)).body;
    const p = products.find((x) => Number(x.price || x.tiers?.[0]?.price) > 0) || products[0];
    const cust = (await call('POST', '/api/workspace/customers', { name: 'Rohit', company: 'Zeta Corp', mobile: '9123456780', gstin: '29AAPFU0939F1ZV' }, owner)).body;
    assert.equal(cust.gstState, 'Karnataka');
    assert.equal((await call('POST', '/api/workspace/customers', { name: 'Bad', gstin: '123' }, owner)).status, 400);
    await call('POST', '/api/workspace/leads', { name: 'Rohit', phone: '91234 56780', stage: 'negotiation' }, owner);
    const sc = (await call('POST', '/api/showcases', { clientName: 'Rohit', company: 'Zeta Corp', phone: '9123456780', customerId: cust.id, clientGstin: '29AAPFU0939F1ZV', productIds: [p.id] }, owner)).body;
    const list = async (q = '') => (await call('GET', `/api/workspace/customers${q}`, null, owner)).body;
    let c = (await list('?q=zeta')).customers.find((x) => x.id === cust.id);
    assert.equal(c.latest.stage, 'not_opened');
    assert.equal(c.latest.next, "Client hasn't opened the link yet");
    await call('GET', `/api/showcases/${sc.slug}?track=1`);
    c = (await list('?q=zeta')).customers.find((x) => x.id === cust.id);
    assert.equal(c.latest.stage, 'opened');
    await call('PATCH', `/api/showcases/${sc.slug}`, { shortlist: [{ productId: p.id, qty: 100 }], submitShortlist: true });
    c = (await list('?stage=attention')).customers.find((x) => x.id === cust.id);
    assert.ok(c, 'shortlist sent needs the team');
    assert.equal(c.latest.cta.label, 'Make quote');
    const quoted = (await call('PATCH', `/api/showcases/${sc.slug}`, { quoteStatus: 'sent', charges: 500, chargesLabel: 'Delivery' }, owner)).body;
    assert.ok(quoted.quoteValidUntil);
    // Our GSTIN state differs from the client's -> IGST (or CGST+SGST when ours is not set).
    assert.ok(quoted.quoteSummary.taxes.length >= 1);
    assert.equal(quoted.quoteSummary.charges, 500);
    assert.equal(quoted.quoteSummary.taxable, quoted.quoteSummary.subtotal - quoted.quoteSummary.discount + 500);
    c = (await list('?stage=quoted')).customers.find((x) => x.id === cust.id);
    assert.equal(c.latest.next, 'Waiting for the client to approve the quote');
    // Client can't change the shortlist while the quote is open.
    const locked = (await call('PATCH', `/api/showcases/${sc.slug}`, { shortlist: [] })).body;
    assert.equal(locked.shortlist.length, 1);
    const appr = await call('PATCH', `/api/showcases/${sc.slug}`, { quoteStatus: 'approved', approvedBy: 'Rohit' });
    assert.equal(appr.status, 200, JSON.stringify(appr.body).slice(0, 300));
    c = (await list()).customers.find((x) => x.id === cust.id);
    assert.equal(c.latest.status, 'confirmed');
    assert.equal(c.latest.next, 'Approved — make mockups for 1 product');
    const leads = (await call('GET', '/api/workspace/leads', null, owner)).body;
    assert.equal(leads.find((l) => l.name === 'Rohit').stage, 'won');
    const checks = (await call('GET', `/api/workspace/customers/order/${sc.id}/checks`, null, owner)).body;
    assert.equal(checks.pipeline.stage, 'approved');
    const detail = (await call('GET', `/api/workspace/customers/${cust.id}`, null, owner)).body;
    assert.equal(detail.orders.length, 1);
  });

  // Same steps and numbers as a real run on Showkase (13 Dec 2026): ₹500 bottle at 12% GST,
  // client price ₹450 x 60, ₹1,000 off, ₹555 delivery, IGST quote = ₹29,775.
  await t.test('order end to end: quote, payment set-off, tax invoice, production, dispatch, sourcing', async () => {
    await call('PUT', '/api/workspace/settings', { gstin: '27AAACT1234A1Z5', cgstSgst: true, roundOff: true, gstRate: 18 }, owner);
    const cats = (await call('GET', '/api/workspace/categories', null, owner)).body;
    const sup = (await call('POST', '/api/workspace/suppliers', { name: 'Metalworks Test', phone: '9000000001' }, owner)).body;
    const made = await call('POST', '/api/workspace/products', {
      name: `Steel Bottle ${runId}`, categoryId: cats[0].id, tiers: [{ min: 10, price: 500 }, { min: 50, price: 465 }],
      stock: 200, gstRate: 12, hsn: '7323', model: 'TST-B750', supplierId: sup.id, supplierPrice: 320,
    }, owner);
    assert.ok(made.status < 300, JSON.stringify(made.body).slice(0, 200));
    const p = made.body;
    const cust = (await call('POST', '/api/workspace/customers', { name: 'Rohit Kumar', company: 'Zeta Test', mobile: '9000000002', gstin: '27AAPFU0939F1ZV', address: 'Andheri East, Mumbai' }, owner)).body;
    const sc = (await call('POST', '/api/showcases', { clientName: 'Rohit Kumar', company: 'Zeta Test', phone: '9000000002', customerId: cust.id, clientGstin: '27AAPFU0939F1ZV', productIds: [p.id], customPrices: { [p.id]: 450 } }, owner)).body;
    // The team opening the link doesn't count as the client opening it.
    await call('GET', `/api/showcases/${sc.slug}?track=1`, null, owner);
    assert.equal((await call('GET', `/api/workspace/customers/order/${sc.id}/checks`, null, owner)).body.pipeline.stage, 'not_opened');
    await call('PATCH', `/api/showcases/${sc.slug}`, { shortlist: [{ productId: p.id, qty: 60, brandingNote: 'Logo on front' }], submitShortlist: true });
    let q = (await call('PATCH', `/api/showcases/${sc.slug}`, { customPrices: { [p.id]: 450 }, discountAmount: 1000, charges: 555, taxMode: 'igst', quoteStatus: 'sent' }, owner)).body;
    // A special price beats the quantity slab (60 pcs stays at ₹450, not ₹465).
    assert.equal(q.shortlist[0].unit, 450);
    assert.deepEqual(q.quoteSummary.taxes.map((x) => [x.label, x.amount]), [['IGST @ 12%', 3120], ['IGST @ 18%', 99.9]]);
    assert.equal(q.quoteSummary.roundOff, 0.1);
    assert.equal(q.quoteSummary.total, 29775);
    q = (await call('PATCH', `/api/showcases/${sc.slug}`, { quoteStatus: 'approved', approvedBy: 'Rohit Kumar', poNumber: 'PO-77', approvalNote: 'Deliver to reception', approvalFiles: [{ url: '/uploads/abc-po.pdf', name: 'PO.pdf' }, { url: 'https://evil.example/x.pdf', name: 'bad' }] })).body;
    assert.deepEqual((q.approvalFiles || q.showcase?.approvalFiles || []).map((f) => f.name), ['PO.pdf']);
    assert.equal(q.approvalNote, 'Deliver to reception');
    // After approval the client can still send files / a note, approve mockups, and their time on the link is counted.
    q = (await call('PATCH', `/api/showcases/${sc.slug}`, { clientRequest: { message: 'Logo attached', files: [{ url: '/uploads/logo-x.png', name: 'logo.png' }, { url: '/etc/passwd', name: 'x' }] } })).body;
    assert.equal(q.clientRequests, undefined, 'team notes stay out of the client JSON');
    q = (await call('GET', `/api/showcases/${sc.slug}`, null, owner)).body;
    assert.equal(q.clientRequests[0].message, 'Logo attached');
    assert.deepEqual(q.clientRequests[0].files.map((f) => f.name), ['logo.png']);
    assert.ok(q.approvalFiles.some((f) => f.name === 'logo.png'));
    q = (await call('PATCH', `/api/showcases/${sc.slug}`, { addSeconds: 500 })).body;
    q = (await call('GET', `/api/showcases/${sc.slug}`, null, owner)).body;
    assert.equal(q.secondsSpent, 60);
    q = (await call('PATCH', `/api/showcases/${sc.slug}`, { seenIds: [q.products[0].id, 'not-on-board'] })).body;
    assert.deepEqual(q.seenIds, [q.products[0].id]);
    q = (await call('PATCH', `/api/showcases/${sc.slug}`, { mockupDecision: { productId: q.shortlist[0].productId, status: 'approved' } })).body;
    assert.ok(['approved', 'pending', 'client_design', 'changes'].includes(q.shortlist[0].mockupStatus));
    q = (await call('PATCH', `/api/showcases/${sc.slug}`, { quoteStatus: 'draft' })).body;
    assert.equal(q.quoteStatus, 'approved', 'a client cannot reopen an approved order');

    const base = `/api/workspace/customers/order/${sc.id}`;
    let b = (await call('GET', `${base}/billing`, null, owner)).body;
    assert.equal(b.quote, 29775);
    assert.equal(b.balance, 29775);
    assert.equal(b.placeOfSupply, '27');
    b = (await call('POST', `${base}/payments`, { amount: 15000, mode: 'UPI', ref: 'UTR001', note: 'advance' }, owner)).body;
    assert.equal(b.received, 15000);
    assert.equal(b.balance, 14775);
    assert.equal(b.advance, 15000);
    // Tax invoice: place of supply = our state -> CGST + SGST, advance set off against it.
    const inv = (await call('POST', `${base}/invoices`, { kind: 'tax' }, owner)).body;
    assert.deepEqual(inv.invoice.taxes.map((x) => x.amount), [1560, 1560, 49.95, 49.95]);
    assert.equal(inv.invoice.amount, 29775);
    assert.equal(inv.invoice.clientPo, 'PO-77');
    assert.equal(inv.invoice.items[0].hsn, '7323');
    assert.equal(inv.invoice.received, 15000);
    assert.equal(inv.invoice.payStatus, 'part');
    assert.equal(inv.billing.balance, 14775);
    assert.equal(inv.billing.advance, 0);
    assert.equal(inv.invoice.inWords, 'Rupees Twenty Nine Thousand Seven Hundred Seventy Five Only');
    const due = Math.round((new Date(inv.invoice.dueDate) - new Date(inv.invoice.invoiceDate)) / 864e5);
    assert.equal(due, 15);
    // Payments & invoices agrees, and the customer list doesn't count the money twice.
    const report = (await call('GET', '/api/workspace/payments/report', null, owner)).body;
    assert.equal(report.invoices.find((x) => x.id === inv.invoice.id).balance, 14775);
    const card = (await call('GET', `${base}/checks`, null, owner)).body.pipeline;
    assert.equal(card.received, 15000);
    // A second payment clears the invoice.
    b = (await call('POST', `${base}/payments`, { mode: 'Bank transfer' }, owner)).body;
    assert.equal(b.balance, 0);
    assert.equal(b.invoices[0].payStatus, 'paid');

    // Printable invoice: a signed link opens the page without a login; a bad token does not.
    const link = (await call('POST', `/api/workspace/payments/${inv.invoice.id}/print-link`, null, owner)).body.url;
    assert.match(link, /\/invoice\/.+\?t=/);
    const page = await (await fetch(link.replace(/^https?:\/\/[^/]+/, BASE))).text();
    assert.ok(page.includes(inv.invoice.invoiceNumber) && page.includes('CGST @ 6%') && page.includes('Print / Save PDF'));
    assert.equal((await fetch(`${BASE}/invoice/${inv.invoice.id}?t=bad`)).status, 403);

    // Deleting a payment puts the balance back (the app's delete button).
    const extra = (await call('POST', `${base}/payments`, { amount: 100, mode: 'Cash' }, owner)).body;
    const extraId = extra.payments.find((x) => x.amount === 100).id;
    b = (await call('DELETE', `${base}/payments/${extraId}`, null, owner)).body;
    assert.equal(b.payments.some((x) => x.id === extraId), false);
    assert.equal(b.balance, 0);
    // Production: Printed fills the ready count; then ready is set to 40.
    let prod = (await call('PATCH', `${base}/lines/0`, { printing: 'printed' }, owner)).body;
    assert.equal(prod.lines[0].ready, 60);
    prod = (await call('PATCH', `${base}/lines/0`, { ready: 40 }, owner)).body;
    assert.equal(prod.lines[0].ready, 40);
    assert.ok(prod.lines[0].readyBy);
    let conf = (await call('GET', '/api/workspace/customers/orders/confirmed?tab=to_dispatch', null, owner)).body;
    assert.ok(conf.groups.some((g) => g.orders.some((o) => o.id === sc.id)));
    // Production schedule: steps from settings, done counts per line, last step feeds Ready.
    const steps = (await call('GET', '/api/workspace/customers/production/steps', null, owner)).body.steps;
    assert.deepEqual(steps.map((s) => s.key), ['artwork', 'sourcing', 'branding', 'qc']);
    await call('PATCH', `${base}/deadline`, { deadline: '2020-01-10' }, owner);
    let sched = (await call('GET', '/api/workspace/customers/production/schedule', null, owner)).body;
    let o = sched.orders.find((x) => x.id === sc.id);
    assert.equal(o.bucket, 'late');
    assert.ok(o.lateDays > 0);
    assert.equal(o.lines[0].steps.length, 4);
    let line = (await call('PATCH', `${base}/lines/0/steps`, { step: 'artwork', skipped: true, source: 'supplier' }, owner)).body.lines[0];
    assert.equal(line.source, 'supplier');
    assert.equal(line.current, 'sourcing');
    line = (await call('PATCH', `${base}/lines/0/steps`, { step: 'qc', done: 40 }, owner)).body.lines[0];
    assert.equal(line.ready, 40);
    assert.equal((await call('PATCH', `${base}/lines/0/steps`, { step: 'nope', done: 1 }, owner)).status, 400);
    await call('PATCH', `${base}/deadline`, { deadline: '' }, owner);

    // Client board: "Not for us" takes a product off the shortlist; reviewed counts only products on the board.
    {
      const ps = (await call('GET', '/api/workspace/products', null, owner)).body.slice(0, 3).map((p) => p.id);
      const b = (await call('POST', '/api/showcases', { title: 'TEST board', clientName: 'Asha', productIds: ps }, owner)).body;
      let x = (await call('PATCH', `/api/showcases/${b.slug}`, { shortlist: [{ productId: ps[0], qty: 5 }, { productId: ps[1], qty: 5 }] })).body;
      assert.equal(x.shortlist.length, 2);
      x = (await call('PATCH', `/api/showcases/${b.slug}`, { notForUs: [ps[1], 'elsewhere'] })).body;
      assert.deepEqual(x.notForUs, [ps[1]]);
      assert.deepEqual(x.shortlist.map((l) => l.productId), [ps[0]]);
      // Mockup decisions are ignored for a line without a mockup.
      x = (await call('PATCH', `/api/showcases/${b.slug}`, { mockupDecision: { productId: ps[0], status: 'approved' } })).body;
      assert.equal(x.shortlist[0].mockupStatus, 'pending');
      // The board page is served with its own script and the client's state.
      const html = await (await fetch(`${BASE}/board/${b.slug}`)).text();
      assert.match(html, /board-assets\/board\.js/);
      assert.match(html, /"notForUs":\[/);
      assert.equal((await fetch(`${BASE}/board-assets/board.js`)).status, 200);
    }

    // Admin ops copied from Showkase: PO reject / close short / reopen, dispatch delivered / cancel / print,
    // sample collection and date move, job-work challans, stock overview, close link, duplicate order.
    {
      const prods = (await call('GET', '/api/workspace/products', null, owner)).body;
      const p0 = prods[0];
      const sup = (await call('POST', '/api/workspace/suppliers', { name: 'TEST Job Worker', phone: '9000000001' }, owner)).body;
      const po = (await call('POST', '/api/workspace/purchase-orders', { supplierId: sup.id, items: [{ productId: p0.id, itemName: p0.name, qty: 100, rate: 10, gstPct: 0 }] }, owner)).body;
      let x = (await call('POST', `/api/workspace/purchase-orders/${po.id}/receive`, { lines: [{ index: 0, qty: 60, rejected: 5 }], billNumber: 'B-77' }, owner)).body;
      assert.equal(x.receivedQty, 60); assert.equal(x.rejectedQty, 5); assert.equal(x.pendingQty, 35); assert.equal(x.deliveries[0].billNumber, 'B-77');
      assert.equal((await call('PATCH', `/api/workspace/purchase-orders/${po.id}`, { status: 'cancelled' }, owner)).status, 400);
      x = (await call('PATCH', `/api/workspace/purchase-orders/${po.id}`, { status: 'closed', reason: 'Supplier out of stock' }, owner)).body;
      assert.equal(x.status, 'closed'); assert.equal(x.closeReason, 'Supplier out of stock');
      x = (await call('PATCH', `/api/workspace/purchase-orders/${po.id}`, { status: 'open' }, owner)).body;
      assert.equal(x.status, 'part_received');

      const d = (await call('POST', '/api/workspace/dispatches', { clientName: 'TEST Co', items: [{ name: 'Mug', qty: 10 }, { name: 'Pen', qty: 3 }], boxes: 2, status: 'shipped' }, owner)).body;
      x = (await call('PATCH', `/api/workspace/dispatches/${d.id}`, { status: 'delivered', receivedBy: 'Reception', deliveredOn: '2026-12-12' }, owner)).body;
      assert.equal(x.receivedBy, 'Reception'); assert.ok(x.deliveredAt.startsWith('2026-12-12'));
      assert.equal((await call('PATCH', `/api/workspace/dispatches/${d.id}`, { status: 'cancelled' }, owner)).status, 400);
      const link = (await call('POST', '/api/workspace/print-link', { kind: 'labels', id: d.id, size: '4x6', contents: 'box' }, owner)).body.url;
      const labelsHtml = await (await fetch(link.replace(/^https?:\/\/[^/]+/, BASE))).text();
      assert.match(labelsHtml, /Box <b>2<\/b> of <b>2<\/b>/);
      assert.match(labelsHtml, /Mug<\/td><td class="num">× 5/);
      assert.equal((await fetch(`${BASE}/note/dispatch/${d.id}?t=bad`)).status, 404);

      const sm = (await call('POST', '/api/workspace/samples', { clientName: 'TEST Co', productName: 'Diary', qty: 3 }, owner)).body;
      assert.equal((await call('PATCH', `/api/workspace/samples/${sm.id}`, { returnDue: '2027-01-30' }, owner)).status, 400);
      x = (await call('PATCH', `/api/workspace/samples/${sm.id}`, { returnDue: '2027-01-30', reason: 'Client travelling' }, owner)).body;
      assert.equal(x.dateChanges[0].reason, 'Client travelling');
      assert.equal((await call('PATCH', `/api/workspace/samples/${sm.id}`, { collect: { back: 1, lost: 1, kept: 0 } }, owner)).status, 400);
      x = (await call('PATCH', `/api/workspace/samples/${sm.id}`, { collect: { back: 2, lost: 0, kept: 1, damaged: 1, note: 'CEO kept one' } }, owner)).body;
      assert.equal(x.status, 'back'); assert.deepEqual([x.collection.back, x.collection.kept, x.collection.damaged], [2, 1, 1]);

      const jw = (await call('POST', '/api/workspace/job-work', { supplierId: sup.id, purpose: 'Laser engraving', lines: [{ name: 'Steel bottle', qty: 50, value: 120, hsn: '7323' }] }, owner)).body;
      assert.match(jw.challanNumber, /^JW/); assert.equal(jw.qtyOut, 50); assert.equal(jw.value, 6000);
      assert.equal((await call('POST', `/api/workspace/job-work/${jw.id}/return`, { lines: [{ index: 0, good: 51 }] }, owner)).status, 400);
      x = (await call('POST', `/api/workspace/job-work/${jw.id}/return`, { lines: [{ index: 0, good: 45, rejected: 2 }], theirChallan: 'T-9' }, owner)).body;
      assert.deepEqual([x.qtyBack, x.qtyRejected, x.qtyOut, x.status], [45, 2, 3, 'open']);
      assert.equal((await call('PATCH', `/api/workspace/job-work/${jw.id}`, { status: 'cancelled' }, owner)).status, 400);
      x = (await call('DELETE', `/api/workspace/job-work/${jw.id}/return/${x.returns[0].id}`, null, owner)).body;
      assert.equal(x.qtyOut, 50);
      x = (await call('POST', `/api/workspace/job-work/${jw.id}/return`, { lines: [{ index: 0, good: 50 }] }, owner)).body;
      assert.equal(x.status, 'back');
      const jwNote = await (await fetch((await call('POST', '/api/workspace/print-link', { kind: 'jobwork', id: jw.id }, owner)).body.url.replace(/^https?:\/\/[^/]+/, BASE))).text();
      assert.match(jwNote, /Job-work challan/); assert.match(jwNote, /7323/);

      const st = (await call('GET', '/api/workspace/stock', null, owner)).body;
      assert.ok(st.rows.length > 0 && st.totals && Array.isArray(st.moves));
      assert.ok(st.rows.every((r) => r.available === (st.deductOnConfirm ? r.stock : r.stock - r.onOrders)));

      const b = (await call('POST', '/api/showcases', { clientName: 'TEST Dup', productIds: [p0.id, prods[1].id], customPrices: { [p0.id]: 99 } }, owner)).body;
      const dup = (await call('POST', `/api/showcases/${b.slug}/duplicate`, { prices: 'today', title: 'Repeat order' }, owner)).body;
      assert.equal(dup.title, 'Repeat order'); assert.equal(dup.products, 2); assert.deepEqual(dup.customPrices, {}); assert.notEqual(dup.slug, b.slug);
      const keep = (await call('POST', `/api/showcases/${b.slug}/duplicate`, {}, owner)).body;
      assert.equal(keep.customPrices[p0.id], 99);
      await call('PATCH', `/api/showcases/${b.slug}`, { linkClosed: true }, owner);
      const closed = await fetch(`${BASE}/board/${b.slug}`);
      assert.equal(closed.status, 410); assert.match(await closed.text(), /This showcase has been closed/);
      assert.equal((await call('PATCH', `/api/showcases/${b.slug}`, { shortlist: [{ productId: p0.id, qty: 1 }] })).status, 410);
      x = (await call('PATCH', `/api/showcases/${b.slug}`, { linkClosed: false }, owner)).body;
      assert.equal(x.linkClosed, false);

      // Same product again as its own labelled line.
      x = (await call('PATCH', `/api/showcases/${b.slug}`, { shortlist: [{ productId: p0.id, qty: 10 }, { productId: p0.id, qty: 20, lineLabel: 'Black · back logo' }] }, owner)).body;
      assert.equal(x.shortlist.length, 2);
      assert.equal(x.shortlist[1].lineLabel, 'Black · back logo');
      assert.match(x.shortlist[1].productName, /— Black · back logo$/);
      assert.equal(x.shortlist[0].productName, p0.name);

      // When out of stock: hide from clients (unless already picked), or "Ready in N days".
      const p1 = prods[1];
      await call('PATCH', `/api/workspace/products/${p1.id}`, { gstStock: 0, nonGstStock: 0, whenOut: 'hide' }, owner);
      const anonList = (await call('GET', '/api/products')).body;
      assert.ok(!anonList.some((p) => p.id === p1.id));
      const clientView = (await call('GET', `/api/showcases/${b.slug}`)).body;
      assert.ok(!clientView.products.some((p) => p.id === p1.id));
      await call('PATCH', `/api/workspace/products/${p1.id}`, { whenOut: 'ready', readyInDays: 6 }, owner);
      const back = (await call('GET', '/api/products')).body.find((p) => p.id === p1.id);
      assert.equal(back.readyNote, 'Ready in 6 days');

      // Mock-up versions are kept when a new one replaces the old.
      await call('PATCH', `/api/showcases/${b.slug}`, { shortlist: [{ productId: p0.id, qty: 10, mockupUrl: '/uploads/v1.png', mockupStatus: 'changes', mockupFeedback: 'Logo bigger' }] }, owner);
      x = (await call('PATCH', `/api/showcases/${b.slug}`, { shortlist: [{ productId: p0.id, qty: 10, mockupUrl: '/uploads/v2.png' }] }, owner)).body;
      assert.equal(x.shortlist[0].mockupHistory[0].url, '/uploads/v1.png');
      assert.equal(x.shortlist[0].mockupHistory[0].feedback, 'Logo bigger');

      // Preview as client does not count a view.
      const before = (await call('GET', `/api/showcases/${b.slug}`, null, owner)).body.views || 0;
      await fetch(`${BASE}/board/${b.slug}?preview=1`);
      assert.equal((await call('GET', `/api/showcases/${b.slug}`, null, owner)).body.views || 0, before);

      // Team overview: won / lost in 30 days and win %.
      const ov = (await call('GET', '/api/workspace/leads/overview', null, owner)).body;
      assert.ok(ov.every((r) => 'won30' in r && 'lost30' in r && 'winPct' in r));

      // Daily WhatsApp summary.
      await call('PUT', '/api/workspace/settings', { dailySummary: true, dailySummaryTo: '+91 90000 00009' }, owner);
      const sum = (await call('GET', '/api/workspace/daily-summary', null, owner)).body;
      assert.equal(sum.enabled, true); assert.equal(sum.to, '+919000000009');
      assert.match(sum.text, /Yesterday:/); assert.match(sum.text, /Needs you today:/);
    }

    // Gift box builder: a client picks per slot from the public link; it becomes a build and a lead.
    const gbProducts = (await call('GET', '/api/workspace/products', null, owner)).body.slice(0, 3);
    const gb = (await call('POST', '/api/workspace/gift-boxes', { name: 'TEST Diwali box', minQty: 10, basePackaging: 100, slots: [
      { label: 'Bottle', required: true, maxPick: 1, productIds: [gbProducts[0].id, gbProducts[1].id] },
      { label: 'Extra', required: false, maxPick: 2, productIds: [gbProducts[2].id] },
    ] }, owner)).body;
    const gbPub = (await call("GET", `/api/showcases/gift-box/${gb.id}`)).body;
    assert.equal(gbPub.slots[0].products.length, 2);
    const badBuild = await call("POST", `/api/showcases/gift-box/${gb.id}/build`, { name: 'Asha', phone: '9000000003', qty: 5, picks: [] });
    assert.equal(badBuild.status, 400);
    assert.match(badBuild.body.error, /Minimum 10 boxes/);
    const built = (await call('POST', `/api/showcases/gift-box/${gb.id}/build`, { name: 'Asha', phone: '9000000003', qty: 10, picks: [{ slot: 0, productIds: [gbProducts[0].id] }] })).body;
    assert.equal(built.perBox, 100 + gbPub.slots[0].products[0].price);
    const builds = (await call('GET', '/api/workspace/gift-builds', null, owner)).body;
    assert.equal(builds[0].name, 'Asha');
    assert.ok((await call('GET', '/api/workspace', null, owner)).body.leads.some((l) => l.giftBuildId === builds[0].id));
    assert.equal((await fetch(`${BASE}/gift/${gb.id}`)).status, 200);

    // The Confirmed orders screen reads the same data from the workspace payload.
    const ws = (await call('GET', '/api/workspace', null, owner)).body;
    const row = ws.confirmedOrders.find((o) => o.showcaseId === sc.id);
    // Home "Confirmed revenue" counts the approved quote total.
    assert.ok(ws.reports.confirmedRevenue >= 29775, `revenue ${ws.reports.confirmedRevenue}`);
    assert.deepEqual([row.items[0].printing, row.items[0].readyQty, row.items[0].index, row.number, row.orderNumber], ['printed', 40, 0, 'PO-77', sc.number]);
    // Part dispatch, then "send everything left".
    await call('POST', '/api/workspace/dispatches', { clientName: 'Zeta Test', orderRef: `sc-${sc.id}`, items: [{ productId: p.id, name: p.name, qty: 40 }], status: 'shipped', weight: '18 kg', expectedBy: '2026-12-20' }, owner);
    prod = (await call('GET', `${base}/production`, null, owner)).body;
    assert.deepEqual([prod.tab, prod.sent, prod.pending, prod.lines[0].readyToSend], ['partly', 40, 20, 0]);
    const rest = (await call('POST', '/api/workspace/dispatches', { clientName: 'Zeta Test', orderRef: `sc-${sc.id}` }, owner)).body;
    assert.equal(rest.qtyDispatched, 20);
    prod = (await call('GET', `${base}/production`, null, owner)).body;
    assert.equal(prod.tab, 'dispatched');
    assert.equal((await call('POST', '/api/workspace/dispatches', { clientName: 'Zeta Test', orderRef: `sc-${sc.id}` }, owner)).status, 400);
    // The client sees the shipments on their link.
    const pub = (await call('GET', `/api/showcases/${sc.slug}`)).body;
    assert.equal(pub.deliveries.length, 2);
    // Sourcing: ₹27,000 order, ₹19,200 to buy, ₹7,800 margin (29%).
    const src = (await call('GET', `${base}/sourcing`, null, owner)).body;
    assert.deepEqual([src.value, src.buy, src.margin, src.marginPct], [27000, 19200, 7800, 29]);
    assert.equal(src.lines[0].supplierName, 'Metalworks Test');
    // Samples: complimentary is theirs to keep, returnable comes back.
    const comp = (await call('POST', '/api/workspace/samples', { clientName: 'Zeta Test', productName: p.name, kind: 'complimentary' }, owner)).body;
    assert.deepEqual([comp.status, comp.returnDue], ['kept', '']);
    const ret = (await call('POST', '/api/workspace/samples', { clientName: 'Zeta Test', productName: p.name, kind: 'returnable', returnHow: 'courier', days: 7 }, owner)).body;
    assert.equal(ret.returnHow, 'courier');
    assert.equal(Math.round((new Date(ret.returnDue) - Date.now()) / 864e5), 7);
  });

  await t.test('dispatch: contact, vehicle, e-way bill and stock warning', async () => {
    await call('PUT', '/api/workspace/settings', { trackStock: true }, owner);
    const product = (await call('GET', '/api/workspace/products', null, owner)).body.find((x) => x.trackStock);
    const d = (await call('POST', '/api/workspace/dispatches', { clientName: 'Zeta Corp', contactName: 'Rohit', contactPhone: '9123456780', vehicleNumber: 'mh12ab1234', ewayBill: '1234 5678 9012', items: [{ productId: product.id, name: product.name, qty: Number(product.stock || 0) + 5 }] }, owner)).body;
    assert.equal(d.vehicleNumber, 'MH12AB1234');
    assert.equal(d.ewayBill, '1234 5678 9012');
    assert.equal(d.warnings.length, 1);
  });

  await t.test('play store compliance: hosted policies, data safety & account deletion', async () => {
    const idx = await call('GET', '/api/policies');
    assert.equal(idx.status, 200);
    assert.ok(idx.body.urls?.privacyPolicyUrl?.endsWith('/privacy-policy'));
    assert.ok(idx.body.urls?.accountDeletionUrl?.endsWith('/account-deletion'));
    assert.ok(idx.body.policies.some((p) => p.slug === 'privacy-policy'));
    assert.ok(idx.body.policies.some((p) => p.slug === 'account-deletion'));
    assert.ok(idx.body.policies.some((p) => p.slug === 'data-safety'));

    const privJson = await call('GET', '/api/policies/privacy');
    assert.equal(privJson.status, 200);
    assert.equal(privJson.body.slug, 'privacy-policy');
    assert.ok(privJson.body.renderedBody.includes('Data we collect'));

    const privHtml = await fetch(`${BASE}/privacy-policy`);
    assert.equal(privHtml.status, 200);
    assert.match(await privHtml.text(), /Privacy policy/i);

    const delHtml = await fetch(`${BASE}/account-deletion`);
    assert.equal(delHtml.status, 200);
    assert.match(await delHtml.text(), /Request Account/i);

    // Register a customer, export data, verify wrong password deletion fails, then delete with right password
    const email = `play-del-${Date.now()}@example.com`;
    const reg = await call('POST', '/api/auth/register', { name: 'Play User', email, phone: '9829012345', password: 'PlayUser@123' });
    assert.equal(reg.status, 200);
    const tok = reg.body.token;

    const exp = await call('GET', '/api/auth/export-data', null, tok);
    assert.equal(exp.status, 200);
    assert.equal(exp.body.profile.email, email);

    const badDel = await call('POST', '/api/auth/delete-account', { password: 'wrong' }, tok);
    assert.equal(badDel.status, 401);

    const okDel = await call('POST', '/api/auth/delete-account', { password: 'PlayUser@123' }, tok);
    assert.equal(okDel.status, 200);
    assert.equal(okDel.body.deleted, true);

    // Revoked/deleted user token can no longer access /api/auth/me or log back in
    assert.equal((await call('GET', '/api/auth/me', null, tok)).status, 401);
    assert.equal((await call('POST', '/api/auth/login', { email, password: 'PlayUser@123' })).status, 401);

    // Web deletion request form works
    const webReq = await call('POST', '/api/auth/account-deletion-request', { identifier: 'delete-me@example.com', reason: 'Testing Play Store web deletion' });
    assert.equal(webReq.status, 200);
    assert.equal(webReq.body.ok, true);
  });

  await t.test('catalogue links: markup / discount, price range, per category, enquiry keeps link price', async () => {
    const full = (await call('GET', '/api/catalogue/full')).body;
    const priced = full.products.filter((p) => p.price > 0);
    assert.ok(priced.length >= 2);
    const a = priced[0];
    assert.ok(Array.isArray(a.slabs) && a.slabs.length >= 1, 'slabs on the link');
    assert.ok(a.gstRate >= 0, 'GST % on the link');
    const up = (await call('POST', '/api/workspace/catalogue-links', { name: `Markup ${runId}`, productIds: [a.id], priceMode: 'markup', pricePct: 10 }, owner)).body;
    const upData = (await call('GET', `/api/catalogue/${up.slug}`)).body;
    assert.equal(upData.products.length, 1);
    assert.equal(upData.products[0].price, Math.round(a.price * 1.1 * 100) / 100);
    const down = (await call('POST', '/api/workspace/catalogue-links', { name: `Less ${runId}`, productIds: [a.id], priceMode: 'discount', pricePct: 20 }, owner)).body;
    assert.equal((await call('GET', `/api/catalogue/${down.slug}`)).body.products[0].price, Math.round(a.price * 0.8 * 100) / 100);
    // Range: only products whose bulk price is within it.
    const cheap = Math.min(...priced.map((p) => p.price));
    const ranged = (await call('POST', '/api/workspace/catalogue-links', { name: `Range ${runId}`, maxPrice: cheap }, owner)).body;
    const rangedData = (await call('GET', `/api/catalogue/${ranged.slug}`)).body;
    assert.ok(rangedData.products.length >= 1);
    assert.ok(rangedData.products.every((p) => p.price <= cheap));
    assert.equal((await call('POST', '/api/workspace/catalogue-links', { name: `Bad ${runId}`, minPrice: 500, maxPrice: 100 }, owner)).status, 400);
    // One link per category, and a second run makes none.
    const per = (await call('POST', '/api/workspace/catalogue-links/per-category', {}, owner)).body;
    assert.ok(per.made >= 1);
    assert.equal((await call('POST', '/api/workspace/catalogue-links/per-category', {}, owner)).body.made, 0);
    // The enquiry's showcase carries the marked-up price.
    const enq = await call('POST', `/api/catalogue/${up.slug}/enquiry`, { name: 'Link Client', phone: '9811122233', items: [{ productId: a.id, qty: a.minQty }] });
    assert.equal(enq.status, 200);
    const list = (await call('GET', '/api/showcases', null, owner)).body;
    const sc = (Array.isArray(list) ? list : list.showcases || []).find((x) => x.number === enq.body.reference);
    assert.ok(sc, 'enquiry showcase');
    assert.ok(Number(sc.customPrices?.[a.id]) > 0);
    const page = await fetch(`${BASE}/c/${up.slug}`);
    assert.match(await page.text(), /const D=\{/);
  });

  await t.test('gift box budget and item limit; samples where-is-it trail; category edit', async () => {
    const prods = (await call('GET', '/api/catalogue/full')).body.products.filter((p) => p.price > 0).slice(0, 3);
    const box = (await call('POST', '/api/workspace/gift-boxes', { name: `Budget box ${runId}`, minQty: 1, basePackaging: 0, budgetPerBox: Math.min(...prods.map((p) => p.startingAt)) + 1, maxItems: 1,
      slots: [{ label: 'Pick', required: true, maxPick: 3, productIds: prods.map((p) => p.id) }] }, owner)).body;
    const pub = (await call('GET', `/api/showcases/gift-box/${box.id}`)).body;
    assert.equal(pub.maxItems, 1);
    assert.ok(pub.budgetPerBox > 0);
    const two = await call('POST', `/api/showcases/gift-box/${box.id}/build`, { name: 'Box Client', phone: '9811100000', qty: 1, picks: [{ slot: 0, productIds: prods.slice(0, 2).map((p) => p.id) }] });
    assert.equal(two.status, 400);
    assert.ok(two.body.problems.some((x) => /Only 1 items|over the/.test(x)));
    const cheapest = [...prods].sort((x, y) => x.startingAt - y.startingAt)[0];
    const one = await call('POST', `/api/showcases/gift-box/${box.id}/build`, { name: 'Box Client', phone: '9811100000', qty: 1, picks: [{ slot: 0, productIds: [cheapest.id] }] });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    const patched = (await call('PATCH', `/api/workspace/gift-boxes/${box.id}`, { budgetPerBox: 0, maxItems: 0 }, owner)).body;
    assert.equal(patched.budgetPerBox, 0);

    const sm = (await call('POST', '/api/workspace/samples', { clientName: 'Trail Client', productName: 'Steel bottle', qty: 2 }, owner)).body;
    assert.equal(sm.pieceCodes.length, 2);
    assert.match(sm.pieceCodes[0], /^SMP-\d{4}-1$/);
    assert.equal(sm.where, 'with_client');
    const moved = (await call('PATCH', `/api/workspace/samples/${sm.id}`, { move: { where: 'in_transit', note: 'Delhivery 12345' } }, owner)).body;
    assert.equal(moved.where, 'in_transit');
    assert.equal(moved.moves.length, 2);
    assert.equal((await call('PATCH', `/api/workspace/samples/${sm.id}`, { move: { where: 'moon' } }, owner)).status, 400);
    const byCode = (await call('GET', `/api/workspace/samples/by-code/${sm.pieceCodes[1].toLowerCase()}`, null, owner)).body;
    assert.equal(byCode.id, sm.id);
    const back = (await call('PATCH', `/api/workspace/samples/${sm.id}`, { status: 'back' }, owner)).body;
    assert.equal(back.where, 'office');

    const cat = (await call('POST', '/api/workspace/categories', { name: `Cat ${runId}` }, owner)).body;
    const renamed = (await call('PATCH', `/api/workspace/categories/${cat.id}`, { name: `Renamed ${runId}`, blurb: 'Hello' }, owner)).body;
    assert.equal(renamed.name, `Renamed ${runId}`);
    const used = prods[0];
    const anyCat = (await call('GET', '/api/catalogue/full')).body.products.find((p) => p.id === used.id);
    assert.ok(anyCat);
    assert.equal((await call('DELETE', `/api/workspace/categories/${cat.id}`, null, owner)).status, 200);
  });

  await t.test('whatsapp web-only assistant chat automation, activity feed & bulk/meta disabled', async () => {
    const cats = (await call('GET', '/api/categories')).body;
    const cat = cats[0];
    assert.ok(cat?.name);

    const bulk1 = await call('POST', '/api/wa/campaigns', { name: 'Blast', templateName: 'client_board_invite' }, owner);
    assert.equal(bulk1.status, 410);
    const bulk2 = await call('POST', '/api/wa/lists', { name: 'Bulk List' }, owner);
    assert.equal(bulk2.status, 410);

    const cmd = `merko ${cat.name} category ka link bana kar de naam Rahul Sharma no 9876543210 aur send krde`;
    const res = await call('POST', '/api/wa/assistant/command', { text: cmd }, owner);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.created.contact.name, 'Rahul Sharma');
    assert.equal(res.body.created.contact.phone, '919876543210');
    assert.ok(res.body.created.link.slug);
    // "Send the link" to a client number makes a new order (client board) that shows in Client boards.
    assert.match(res.body.created.linkUrl, /\/board\//);
    assert.equal(res.body.created.link.board, true);
    const boards = (await call('GET', '/api/showcases', null, owner)).body;
    const board = (Array.isArray(boards) ? boards : boards.showcases || []).find((b) => b.slug === res.body.created.link.slug);
    assert.ok(board, 'board is listed');
    assert.equal(board.phone, '919876543210');
    assert.equal(board.source, 'whatsapp');
    assert.ok(board.productIds.length > 0);

    // A catalogue link made for a client mobile is saved on that client (new client added).
    const cl = await call('POST', '/api/workspace/catalogue-links', { name: 'Pens for Neha', categoryIds: [cat.id], clientName: 'Neha Gupta', clientPhone: '9812345670' }, owner);
    assert.equal(cl.status, 200, JSON.stringify(cl.body));
    assert.equal(cl.body.clientPhone, '9812345670');
    const cust = (await call('GET', `/api/workspace/customers/${cl.body.customer.id}`, null, owner)).body;
    assert.equal(cust.name, 'Neha Gupta');
    assert.equal(cust.catalogueLinks.at(-1).slug, cl.body.slug);

    // A gift box made inside a client board belongs to that client.
    const gb = await call('POST', '/api/workspace/gift-boxes', { name: 'Rahul Diwali kit', showcaseId: board.id }, owner);
    assert.equal(gb.status, 200, JSON.stringify(gb.body));
    assert.equal(gb.body.showcaseId, board.id);
    assert.ok(res.body.created.lead.id);
    assert.ok(res.body.created.whatsappMessage.body.includes(res.body.created.link.slug));

    const hist = (await call('GET', '/api/wa/assistant/history', null, owner)).body;
    assert.ok(hist.messages.length >= 2);

    const act = (await call('GET', '/api/wa/web/activity', null, owner)).body;
    assert.ok(Array.isArray(act.activity) && act.activity.some((e) => e.kind === 'assistant_action' && e.phone === '919876543210'));

    const dash = (await call('GET', '/api/wa/dashboard', null, owner)).body;
    assert.equal(dash.mode, 'whatsapp-web-only');
    assert.ok(Array.isArray(dash.recentActivity));
  });
});

// Customers & showcases: every customer with their orders (showcases), each order's stage,
// progress steps and "what's next", matched to Showkase's rules in lib/showkaseLogic.js.
import { variantById } from '../lib/variants.js';
import { vendorsOut } from '../lib/vendors.js';
import { Router } from 'express';
import { col, findById, insert, update, remove, getSettings, setSettings, code } from '../lib/db.js';
import { runWithSerializedLock } from '../lib/infra/redisClient.js';
import { allocateInvoiceNumber, invoiceOut, linkOut } from './workspace.js';
import { canSeeCosts } from '../lib/auth.js';
import { discountRules } from '../lib/deals.js';
import { cleanTiers, isPriceList, priceListFor, allPriceLists } from '../lib/productCats.js';
import { sentPerLine } from '../lib/stock.js';
import { moneyText } from '../lib/money.js';
import { hydrateShowcase } from './showcases.js';
import { noteLinkToken } from '../lib/notePages.js';
import { orderMoney, pendingClaim } from '../lib/orderPay.js';
import {
  orderPipeline, latestOrder, defaultOrderTab, ORDER_STAGES, STAGE_STEPS, last10, isGstin, gstinState, r2,
  allocateOrderPayments, PAYMENT_MODES, invoiceTaxMode, quoteTotals, amountInWords, GST_STATES,
  PRINTING, lineProgress, stateCode, confirmedTab, dueSoon, productionBucket, sourcingSummary,
  cleanProductionSteps, lineSchedule, PRODUCTION_SOURCES, STEP_STATUS,
} from '../lib/showkaseLogic.js';

const r = Router();
const str = (v, n = 300) => String(v ?? '').trim().slice(0, n);
const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const ms = (d) => (d ? new Date(d).getTime() || 0 : 0);

const keyOf = (sc) => (last10(sc.phone) ? `p:${last10(sc.phone)}` : `c:${str(sc.company || sc.clientName).toLowerCase()}`);

// Older showcases were made without a customer record; give each group of them one.
function ensureCustomers() {
  const customers = col('customers');
  const byKey = new Map();
  for (const c of customers) {
    if (last10(c.mobile)) byKey.set(`p:${last10(c.mobile)}`, c);
    byKey.set(`c:${str(c.company || c.name).toLowerCase()}`, byKey.get(`c:${str(c.company || c.name).toLowerCase()}`) || c);
  }
  for (const sc of col('showcases')) {
    if (sc.customerId && findById('customers', sc.customerId)) continue;
    const k = keyOf(sc);
    let c = byKey.get(k) || (last10(sc.phone) ? null : byKey.get(`c:${str(sc.company || sc.clientName).toLowerCase()}`));
    if (!c) {
      c = insert('customers', {
        name: sc.clientName || sc.company || 'Customer', company: sc.company || '', mobile: sc.phone || '', email: sc.email || '',
        gstin: sc.clientGstin || '', address: '', notes: '',
        ...(priceListFor(sc.priceList, sc.priceList) ? { priceList: sc.priceList } : {}),
        source: sc.source === 'whatsapp' || sc.source === 'website' ? sc.source : sc.source === 'catalogue_link' ? 'website' : 'team',
        createdBy: sc.createdBy || '', createdAt: sc.createdAt,
      });
      byKey.set(k, c);
    }
    update('showcases', sc.id, { customerId: c.id });
  }
}

function invoicesFor(sc) {
  const refs = new Set([sc.number, sc.poNumber, sc.id].filter(Boolean));
  return col('payments').filter((p) => p.showcaseId === sc.id || refs.has(p.orderNumber));
}

// Order-level facts the pipeline needs.
export function orderFacts(sc, hydrated = hydrateShowcase(sc)) {
  const lines = (sc.shortlist || []);
  const named = (l) => findById('products', l.productId)?.name || l.productName || 'a product';
  const mockLines = sc.mockupsOff ? [] : lines.filter((l) => !l.mockupNotNeeded);
  const invoices = invoicesFor(sc).filter((i) => i.status !== 'cancelled');
  const receiptsOf = (i) => (Array.isArray(i.receipts) ? i.receipts : i.status === 'paid' ? [{ amount: i.amount }] : []);
  const invoiceReceived = invoices.reduce((a, i) => a + receiptsOf(i).filter((x) => !x.fromOrder).reduce((s, x) => s + num(x.amount), 0), 0);
  const orderPaid = (sc.payments || []).reduce((a, x) => a + num(x.amount), 0);
  const received = r2(invoiceReceived + orderPaid);
  const total = num(hydrated.quoteSummary?.total);
  const now = Date.now();
  const overdue = r2(invoices
    .filter((i) => !/proforma/i.test(i.type || '') && i.dueDate && ms(i.dueDate) < now - 432e5)
    .reduce((a, i) => a + Math.max(0, num(i.amount) - receiptsOf(i).reduce((s, x) => s + num(x.amount), 0)), 0));
  const ds = col('dispatches').filter((d) => d.orderRef === `sc-${sc.id}` && d.status !== 'cancelled');
  return {
    picked: lines.length,
    box_builds: (sc.boxBuilds || []).length,
    mockups_needed: mockLines.length,
    mockups_approved: mockLines.filter((l) => l.mockupStatus === 'approved').length,
    mockups_missing: mockLines.filter((l) => !l.mockupUrl && l.mockupStatus !== 'approved').length,
    mockups_waiting: mockLines.filter((l) => l.mockupUrl && l.mockupStatus === 'pending').length,
    mockup_changes: mockLines.filter((l) => l.mockupStatus === 'changes').map(named),
    client_designs: mockLines.filter((l) => l.mockupStatus === 'client_design').map(named),
    mockup_updated_at: sc.mockupUpdatedAt || null,
    overdue,
    total,
    received,
    balance: ['approved'].includes(sc.quoteStatus) ? r2(Math.max(0, total - received)) : 0,
    shipped_at: ds.map((d) => d.shippedAt).filter(Boolean).sort()[0] || null,
    delivered_at: ds.length && ds.every((d) => d.status === 'delivered') ? ds.map((d) => d.deliveredAt).filter(Boolean).sort().pop() || null : null,
  };
}

export function orderStatus(sc) {
  if (sc.cancelled) return 'cancelled';
  if (['dispatched', 'delivered'].includes(sc.dispatchStatus)) return 'dispatched';
  if (sc.quoteStatus === 'approved') return 'confirmed';
  if (sc.quoteStatus === 'sent') return 'quoted';
  if (sc.quoteStatus === 'changes_requested') return sc.quoteSentAt ? 'quoted' : 'shared';
  return 'shared';
}

export function orderCard(sc) {
  const hydrated = hydrateShowcase(sc);
  const f = orderFacts(sc, hydrated);
  const o = {
    status: orderStatus(sc), created_at: sc.createdAt, updated_at: sc.updatedAt,
    first_viewed_at: sc.firstViewedAt || (sc.views ? sc.lastViewedAt || sc.updatedAt : null), last_viewed_at: sc.lastViewedAt,
    view_count: sc.views || 0, quote_sent_at: sc.quoteSentAt, quote_valid_until: sc.quoteValidUntil,
    changes_requested_at: sc.changesRequestedAt, shortlist_submitted_at: sc.shortlistSubmittedAt,
    approved_at: sc.approvedAt, confirmed_at: sc.approvedAt, mockups_off: sc.mockupsOff,
  };
  const p = orderPipeline(o, f);
  return {
    id: sc.id, slug: sc.slug, number: sc.number, title: sc.title, status: o.status, createdAt: sc.createdAt,
    createdBy: sc.createdBy || '', source: sc.source || 'team', linkClosed: !!sc.linkClosed,
    stage: p.stage, steps: p.steps, next: p.next, tone: p.tone, attention: p.attention, at: p.at, cta: p.cta,
    tab: defaultOrderTab(o, f.picked + f.box_builds, f.mockups_needed),
    value: f.total, received: f.received, balance: f.balance, overdue: f.overdue,
    billType: sc.billType === 'non_gst' ? 'non_gst' : 'gst',
    items: f.picked, views: sc.views || 0, quoteExpired: hydrated.quoteExpired,
    created_at: sc.createdAt,
  };
}

function customerOut(c, orders) {
  const latest = latestOrder(orders);
  const lastAt = Math.max(ms(c.updatedAt), ms(c.createdAt), ...orders.map((o) => Math.max(ms(o.at), ms(o.createdAt))));
  return {
    ...c,
    gstState: gstinState(c.gstin),
    orders,
    latest,
    others: orders.filter((o) => o !== latest),
    attention: orders.some((o) => o.attention),
    value: r2(orders.filter((o) => o.status !== 'cancelled').reduce((a, o) => a + num(o.value), 0)),
    lastActivityAt: lastAt ? new Date(lastAt).toISOString() : null,
  };
}

const matchStage = (c, stage) => (!stage ? true : stage === 'attention' ? c.attention : stage === 'none' ? !c.latest : c.latest?.stage === stage);

const SORTS = {
  needs: (a, b) => Number(b.attention) - Number(a.attention) || ms(b.lastActivityAt) - ms(a.lastActivityAt),
  recent: (a, b) => ms(b.lastActivityAt) - ms(a.lastActivityAt),
  value: (a, b) => b.value - a.value,
  name: (a, b) => String(a.name).localeCompare(String(b.name)),
};

function allCustomers() {
  ensureCustomers();
  const byCustomer = new Map();
  for (const sc of col('showcases')) {
    const list = byCustomer.get(sc.customerId) || [];
    list.push(orderCard(sc));
    byCustomer.set(sc.customerId, list);
  }
  return col('customers').map((c) => customerOut(c, byCustomer.get(c.id) || []));
}

// Buyer type = the price list the customer buys at. 'normal' stands for customers with none set.
const buyerType = (c) => (isPriceList(c?.priceList) ? c.priceList : 'normal');

// Wholesale, corporate (and the owner's own lists) at a glance: customers, orders and
// bills, each split into with GST and without GST. ?list=corporate adds that type's bills.
r.get('/segments', (req, res) => {
  const customers = allCustomers();
  const split = () => ({ orders: 0, orderValue: 0, bills: 0, billed: 0 });
  const out = new Map([...allPriceLists(), { id: 'normal', label: 'Type not set' }]
    .map((l) => [l.id, { id: l.id, label: l.label, builtIn: !!l.builtIn, customers: 0, orders: 0, running: 0, value: 0, gst: split(), nonGst: split() }]));
  const byOrder = new Map();
  const byKey = new Map();
  const nameKey = (v) => str(v).toLowerCase();
  for (const c of customers) {
    const g = out.get(buyerType(c));
    g.customers += 1;
    for (const k of [last10(c.mobile), c.gstin, nameKey(c.company), nameKey(c.name)]) if (k && !byKey.has(k)) byKey.set(k, c);
    for (const o of c.orders) {
      byOrder.set(o.id, c);
      byOrder.set(o.number, c);
      if (o.status === 'cancelled') continue;
      const part = o.billType === 'non_gst' ? g.nonGst : g.gst;
      g.orders += 1;
      if (o.status !== 'dispatched') g.running += 1;
      g.value = r2(g.value + num(o.value));
      part.orders += 1;
      part.orderValue = r2(part.orderValue + num(o.value));
    }
  }
  const want = str(req.query.list, 40);
  const bills = [];
  for (const inv of col('payments').map(invoiceOut)) {
    if (inv.kind !== 'tax' || inv.payStatus === 'cancelled') continue;
    const c = byOrder.get(inv.showcaseId) || byOrder.get(inv.orderNumber) || byKey.get(last10(inv.clientPhone))
      || byKey.get(inv.clientGstin) || byKey.get(nameKey(inv.clientName));
    const g = out.get(buyerType(c));
    const part = inv.billingMode === 'non_gst' ? g.nonGst : g.gst;
    part.bills += 1;
    part.billed = r2(part.billed + num(inv.amount));
    if (want && g.id === want) {
      bills.push({ id: inv.id, invoiceNumber: inv.invoiceNumber, clientName: inv.clientName || c?.name || '', customerId: c?.id || '',
        billingMode: inv.billingMode, amount: inv.amount, balance: inv.balance, payStatus: inv.payStatus, invoiceDate: inv.invoiceDate });
    }
  }
  res.json({ segments: [...out.values()], ...(want ? { bills: bills.sort((a, b) => ms(b.invoiceDate) - ms(a.invoiceDate)) } : {}) });
});

r.get('/', (req, res) => {
  const q = str(req.query.q, 120).toLowerCase();
  const list = str(req.query.list, 40);
  const bill = ['gst', 'non_gst'].includes(req.query.bill) ? req.query.bill : '';
  const by = str(req.query.by, 60);
  const source = str(req.query.source, 20);
  const stage = str(req.query.stage, 20);
  const sort = SORTS[req.query.sort] ? req.query.sort : 'needs';
  const everyone = allCustomers();
  const found = everyone
    .filter((c) => !q || [c.name, c.company, c.email, c.mobile, ...c.orders.flatMap((o) => [o.number, o.title])].some((x) => String(x ?? '').toLowerCase().includes(q)))
    .filter((c) => !by || c.createdBy === by || c.orders.some((o) => o.createdBy === by))
    .filter((c) => !source || (source === 'whatsapp' ? c.source === 'whatsapp' || !!c.lastWhatsappAt : c.source === source))
    .filter((c) => !bill || c.orders.some((o) => o.status !== 'cancelled' && o.billType === bill));
  const base = found.filter((c) => !list || buyerType(c) === list);
  const typeCounts = { '': found.length };
  for (const c of found) typeCounts[buyerType(c)] = (typeCounts[buyerType(c)] || 0) + 1;
  const counts = { '': base.length, attention: base.filter((c) => c.attention).length, none: base.filter((c) => !c.latest).length };
  for (const s of ORDER_STAGES) counts[s.key] = base.filter((c) => matchStage(c, s.key)).length;
  // In one buyer type's own tab, the totals are of that type.
  const all = everyone.filter((c) => !list || buyerType(c) === list);
  res.json({
    customers: base.filter((c) => matchStage(c, stage)).sort(SORTS[sort]),
    counts,
    typeCounts,
    stages: ORDER_STAGES,
    steps: STAGE_STEPS,
    total: all.length,
    running: all.filter((c) => c.orders.some((o) => !['dispatched', 'cancelled'].includes(o.status))).length,
  });
});

function customerFields(b, cur = {}) {
  const out = {};
  for (const [k, n] of [['name', 120], ['company', 140], ['email', 120], ['mobile', 30], ['address', 600], ['notes', 2000]]) {
    if (b[k] != null) out[k] = str(b[k], n);
  }
  if (b.gstin != null) out.gstin = str(b.gstin, 20).toUpperCase();
  // Which price list this customer buys at: wholesale, corporate, the owner's own, or normal ('').
  if (b.priceList != null) out.priceList = priceListFor(b.priceList, cur.priceList);
  if (out.email) out.email = out.email.toLowerCase();
  return out;
}

r.post('/', (req, res) => {
  const f = customerFields(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Customer name is required.' });
  if (f.gstin && !isGstin(f.gstin)) return res.status(400).json({ error: "That GSTIN doesn't look right." });
  const c = insert('customers', {
    company: '', email: '', mobile: '', gstin: '', address: '', notes: '', ...f,
    source: 'team', createdBy: req.staff?.id || '',
  });
  res.json(customerOut(c, []));
});

r.get('/:id', (req, res) => {
  ensureCustomers();
  const c = findById('customers', req.params.id);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  const orders = col('showcases').filter((s) => s.customerId === c.id).map(orderCard)
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  const phone = last10(c.mobile);
  const samples = col('samples').filter((s) => s.customerId === c.id || (phone && last10(s.clientPhone) === phone)
    || (!phone && str(s.clientName).toLowerCase() === str(c.company || c.name).toLowerCase()));
  res.json({ ...customerOut(c, orders), samples, ...clientDeals(c) });
});

// Everything made for this client alone: their links, their quantity prices and their discounts.
function clientDeals(c) {
  return {
    links: col('catalogueLinks').filter((l) => l.customerId === c.id).map(linkOut).sort((a, b) => ms(b.createdAt) - ms(a.createdAt)),
    rateList: Object.entries(c.rates || {}).map(([id, tiers]) => { const p = findById('products', id); return p ? { productId: id, name: p.name, unitLabel: p.unitLabel || 'pcs', tiers, listTiers: p.tiers || [] } : null; }).filter(Boolean),
    discounts: discountRules().filter((x) => x.customerIds?.includes(c.id)),
  };
}

// A product's quantity prices for this client. An empty list goes back to the normal prices.
r.put('/:id/rates', (req, res) => {
  const c = findById('customers', req.params.id);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  const p = findById('products', str(req.body?.productId, 80));
  if (!p) return res.status(404).json({ error: 'Product not found' });
  const tiers = cleanTiers(req.body?.tiers);
  const rates = { ...(c.rates || {}) };
  if (tiers.length) rates[p.id] = tiers; else delete rates[p.id];
  res.json(clientDeals(update('customers', c.id, { rates })));
});

r.patch('/:id', (req, res) => {
  const c = findById('customers', req.params.id);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  const f = customerFields(req.body || {}, c);
  if (f.gstin && !isGstin(f.gstin)) return res.status(400).json({ error: "That GSTIN doesn't look right." });
  if (f.name === '') return res.status(400).json({ error: 'Customer name is required.' });
  const updated = update('customers', c.id, f);
  // Keep the client's details on their showcases in step.
  for (const sc of col('showcases').filter((s) => s.customerId === c.id)) {
    update('showcases', sc.id, {
      ...(f.name ? { clientName: f.name } : {}), ...(f.company != null ? { company: f.company || f.name || sc.company } : {}),
      ...(f.mobile != null ? { phone: f.mobile } : {}), ...(f.email != null ? { email: f.email } : {}),
      ...(f.gstin != null ? { clientGstin: f.gstin } : {}),
    });
  }
  res.json(customerOut(updated, col('showcases').filter((s) => s.customerId === c.id).map(orderCard)));
});

// The customer and all their orders are permanently deleted.
r.delete('/:id', (req, res) => {
  const c = findById('customers', req.params.id);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  for (const sc of col('showcases').filter((s) => s.customerId === c.id)) remove('showcases', sc.id);
  res.json({ ok: remove('customers', c.id) });
});

// Checks before sending a quote. Prices below the buying price only for owners, admins and managers.
r.get('/order/:showcaseId/checks', (req, res) => {
  const sc = findById('showcases', req.params.showcaseId) || col('showcases').find((s) => s.slug === req.params.showcaseId);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  const h = hydrateShowcase(sc);
  const costs = canSeeCosts(req.staff);
  const belowCost = costs ? h.shortlist.filter((l) => {
    const cost = num(findById('products', l.productId)?.supplierPrice, 0);
    return cost > 0 && l.unit < cost;
  }).map((l) => ({ productId: l.productId, name: l.productName, unit: l.unit, cost: num(findById('products', l.productId)?.supplierPrice) })) : [];
  const zero = h.quoteSummary.zeroPriced || [];
  res.json({
    canSend: zero.length === 0 && h.shortlist.length > 0,
    problem: zero.length ? `Can't send: ${zero.length === 1 ? 'an item is' : `${zero.length} items are`} at ${moneyText(0)}` : h.shortlist.length ? '' : 'Nothing in the quote yet',
    belowCost,
    pipeline: orderCard(sc),
  });
});

// ======================================================================
// One order, end to end (Showkase order page tabs): Billing & payments,
// production per line, confirmed orders list, sourcing.
// ======================================================================
const staffName = (req) => req.staff?.name || req.user?.name || 'Team';
const todayIso = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
const dayMs = 864e5;
const findOrder = (id) => findById('showcases', id) || col('showcases').find((s) => s.slug === id);
const orderInvoices = (sc) => invoicesFor(sc).map(invoiceOut);

// Order payments are set off against the order's tax invoices, oldest first. The share each
// invoice gets is written into its receipts (marked fromOrder) so Payments & invoices agrees.
export function settleOrder(sc) {
  const paid = r2((sc.payments || []).reduce((a, x) => a + num(x.amount), 0));
  const tax = orderInvoices(sc).filter((i) => i.kind === 'tax' && i.payStatus !== 'cancelled');
  const own = (i) => i.receipts.filter((x) => !x.fromOrder);
  const dueOf = (i) => r2(Math.max(0, i.amount - own(i).reduce((a, x) => a + num(x.amount), 0)));
  const { alloc, advance } = allocateOrderPayments(paid, tax.map((i) => ({ id: i.id, invoiceDate: i.invoiceDate, invoiceNumber: i.invoiceNumber, due: dueOf(i) })));
  for (const i of tax) {
    const share = alloc[i.id] || 0;
    const mirrored = share > 0 ? [{ id: `ord-${i.id}`, amount: share, method: 'Order payments', at: new Date().toISOString(), ref: sc.number || '', fromOrder: true }] : [];
    update('payments', i.id, { receipts: [...own(i), ...mirrored] });
  }
  return advance;
}

function billingOut(sc) {
  const h = hydrateShowcase(sc);
  const quote = ['sent', 'approved'].includes(sc.quoteStatus) || sc.quoteSentAt ? num(h.quoteSummary.total) : 0;
  const invoices = orderInvoices(sc).sort((a, b) => ms(a.invoiceDate) - ms(b.invoiceDate));
  const { invoiced, received, balance } = orderMoney(sc, quote);
  const payments = [...(sc.payments || [])].sort((a, b) => ms(b.date) - ms(a.date));
  return {
    quote,
    invoiced,
    notInvoiced: r2(Math.max(0, quote - invoiced)),
    received,
    balance,
    nonGst: sc.billType === 'non_gst',
    pay: h.pay && { ...h.pay, ...(h.pay.qr ? { qr: `${h.pay.qr}&k=${encodeURIComponent(noteLinkToken('pay-qr', sc.id))}` } : {}) },
    advance: r2(Math.max(0, received - invoiced)),
    invoices,
    payments,
    modes: PAYMENT_MODES,
    placeOfSupply: stateCode(sc.clientGstin) || stateCode(getSettings().gstin) || '',
    states: GST_STATES,
    clientPo: sc.poNumber || '',
    // The quote's lines, so a new invoice can be edited before it is made.
    lines: h.shortlist.map((l) => {
      const p = findById('products', l.productId) || {};
      return { productId: l.productId, name: l.productName, hsn: l.hsn || p.hsn || '', qty: l.qty, unitPrice: l.unit, gstRate: l.gstRate ?? p.gstRate ?? null, unitLabel: l.unitLabel || 'pcs' };
    }),
    discount: num(h.quoteSummary.discount),
    charges: num(h.quoteSummary.charges),
    chargesLabel: sc.chargesLabel || 'Delivery',
  };
}

// Lines edited in the "new invoice" box: change name / qty / rate / GST / HSN, drop a line or add one.
function editedInvoiceItems(raw, fallback) {
  if (!Array.isArray(raw) || !raw.length) return fallback;
  const out = [];
  for (const x of raw.slice(0, 80)) {
    if (!x || x.include === false) continue;
    const name = str(x.name, 200);
    const qty = num(x.qty, 0);
    const unitPrice = r2(num(x.unitPrice, 0));
    if (!name || !(qty > 0) || unitPrice < 0) continue;
    const g = x.gstRate === '' || x.gstRate == null ? null : num(x.gstRate, NaN);
    const p = x.productId ? findById('products', str(x.productId, 60)) || {} : {};
    out.push({
      productId: str(x.productId, 60), name, model: p.model || p.sku || '', hsn: str(x.hsn, 12),
      qty, unitPrice, total: r2(qty * unitPrice), gstRate: Number.isFinite(g) && g >= 0 && g <= 40 ? g : null,
      brandingNote: str(x.brandingNote, 300),
    });
  }
  return out.length ? out : fallback;
}

r.get('/order/:id/billing', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  res.json(billingOut(sc));
});

// Record a payment against the order (advance or part payment). Amount defaults to the balance.
r.post('/order/:id/payments', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  // Two people (or two taps) confirming the client's "I have paid" must not record the money twice.
  const claim = pendingClaim(sc);
  if (req.body.claimId && claim?.id !== req.body.claimId) return res.status(409).json({ error: 'This payment was already checked.' });
  const before = billingOut(sc);
  const amount = r2(req.body.amount == null || req.body.amount === '' ? before.balance : num(req.body.amount));
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
  const mode = PAYMENT_MODES.includes(req.body.mode) ? req.body.mode : 'Bank transfer';
  const pay = {
    id: code('PAY'), amount, mode, date: str(req.body.date, 10) || todayIso(),
    ref: str(req.body.ref, 80), note: str(req.body.note, 200), by: staffName(req), at: new Date().toISOString(),
  };
  const updated = update('showcases', sc.id, { payments: [...(sc.payments || []), pay], ...(claim ? { paymentClaims: closeClaim(sc, claim, 'received', req) } : {}) });
  settleOrder(updated);
  res.json(billingOut(updated));
});

const closeClaim = (sc, claim, status, req) => (sc.paymentClaims || []).map((c) => (c.id === claim.id ? { ...c, status, by: staffName(req), closedAt: new Date().toISOString() } : c));
// The money the client says they sent has not come in.
r.post('/order/:id/payment-claims/:cid/not-received', (req, res) => {
  const sc = findOrder(req.params.id);
  const claim = sc && pendingClaim(sc);
  if (!claim || claim.id !== req.params.cid) return res.status(404).json({ error: 'This payment was already checked.' });
  res.json(billingOut(update('showcases', sc.id, { paymentClaims: closeClaim(sc, claim, 'not_received', req) })));
});

r.delete('/order/:id/payments/:pid', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  const updated = update('showcases', sc.id, { payments: (sc.payments || []).filter((p) => p.id !== req.params.pid) });
  settleOrder(updated);
  res.json(billingOut(updated));
});

// Make a proforma or tax invoice from the approved quote: items, prices and taxes are copied;
// the GST type follows the place of supply.
r.post('/order/:id/invoices', async (req, res, next) => {
  try {
    const sc = findOrder(req.params.id);
    if (!sc) return res.status(404).json({ error: 'Order not found' });
    const h = hydrateShowcase(sc);
    if (!h.shortlist.length) return res.status(400).json({ error: 'Nothing in the quote to invoice yet.' });
    const kind = req.body.kind === 'proforma' ? 'proforma' : 'tax';
    const s = getSettings();
    const indian = (s.country || 'India') === 'India';
    const pos = str(req.body.placeOfSupply, 2) || stateCode(sc.clientGstin) || stateCode(s.gstin) || '';
    const split = s.cgstSgst !== false;
    const mode = !split ? 'single' : invoiceTaxMode(s.gstin, pos, indian);
    const quoteItems = h.shortlist.map((l) => {
      const p = findById('products', l.productId) || {};
      return {
        productId: l.productId, ...(l.variantId ? { variantId: l.variantId } : {}), name: l.productName, model: p.model || p.sku || '', hsn: l.hsn || p.hsn || '', qty: l.qty,
        unitPrice: l.unit, total: l.total, gstRate: l.gstRate ?? p.gstRate ?? null, brandingNote: l.brandingNote || '',
      };
    });
    const nonGst = req.body.billType ? req.body.billType === 'non_gst' : sc.billType === 'non_gst';
    const items = editedInvoiceItems(req.body.items, quoteItems).map((x) => (nonGst ? { ...x, gstRate: 0 } : x));
    const subtotal = r2(items.reduce((a, x) => a + x.total, 0));
    const pick = (k, d) => (req.body[k] === '' || req.body[k] == null ? d : Math.max(0, num(req.body[k], d)));
    const totals = quoteTotals(items.map((x) => ({ amount: x.total, tax_rate: x.gstRate })), {
      discount: pick('discount', num(h.quoteSummary.discount)), charges: pick('charges', num(h.quoteSummary.charges)),
      defaultRate: nonGst ? 0 : num(s.gstRate, 18), mode, taxLabel: s.taxName || 'GST', roundOff: s.roundOff !== false,
    });
    if (nonGst) totals.taxes = [];
    const invoiceDate = str(req.body.invoiceDate, 10) || todayIso();
    const dueDays = num(s.paymentDueDays, 15);
    const dueDate = str(req.body.dueDate, 10) || new Date(new Date(`${invoiceDate}T00:00:00+05:30`).getTime() + dueDays * dayMs + 5.5 * 36e5).toISOString().slice(0, 10);
    const row = await runWithSerializedLock('invoice-seq', async () => insert('payments', {
      invoiceNumber: allocateInvoiceNumber(kind === 'proforma' ? 'proforma' : nonGst ? 'non_gst' : 'gst'),
      type: kind === 'proforma' ? 'Proforma' : nonGst ? 'Bill (Without GST)' : 'Tax Invoice',
      billingMode: nonGst ? 'non_gst' : 'gst',
      showcaseId: sc.id,
      orderNumber: sc.number || '',
      clientName: sc.company || sc.clientName,
      attn: sc.clientName || '',
      clientGstin: sc.clientGstin || '',
      clientPo: sc.poNumber || '',
      placeOfSupply: pos,
      taxMode: totals.mode,
      items,
      subtotal,
      discount: totals.discount,
      charges: totals.charges,
      chargesLabel: str(req.body.chargesLabel, 60) || sc.chargesLabel || 'Delivery',
      taxable: totals.taxable,
      taxes: totals.taxes,
      taxAmount: totals.gst,
      roundOff: totals.round_off,
      amount: totals.total,
      inWords: indian ? amountInWords(totals.total) : '',
      gstPct: nonGst ? 0 : num(s.gstRate, 18),
      invoiceDate: new Date(`${invoiceDate}T12:00:00+05:30`).toISOString(),
      dueDate: new Date(`${dueDate}T12:00:00+05:30`).toISOString(),
      status: 'active',
      stockDeducted: false, // stock moves when the goods are dispatched
      receipts: [],
      notes: str(req.body.note, 400),
      method: '',
      createdBy: staffName(req),
    }));
    settleOrder(findById('showcases', sc.id));
    res.json({ invoice: invoiceOut(findById('payments', row.id)), billing: billingOut(findById('showcases', sc.id)) });
  } catch (err) {
    next(err);
  }
});

// ---- Production per line ----
function sentByProduct(sc) {
  const sent = {};
  let delivered = true;
  let any = false;
  for (const d of col('dispatches').filter((x) => x.orderRef === `sc-${sc.id}` && x.status !== 'cancelled')) {
    any = true;
    if (d.status !== 'delivered') delivered = false;
    for (const it of d.items || []) sent[it.productId] = num(sent[it.productId]) + num(it.qty);
  }
  return { sent, delivered: any && delivered };
}

export function productionOut(sc) {
  const h = hydrateShowcase(sc);
  const { delivered } = sentByProduct(sc);
  const gone = sentPerLine(sc.id, h.shortlist);
  const lines = h.shortlist.map((l, i) => {
    const raw = (sc.shortlist || [])[l.lineIndex ?? i] || {};
    const take = gone[i];
    const p = findById('products', l.productId) || {};
    const prog = lineProgress(l.qty, raw.ready, take);
    const needsMockup = !sc.mockupsOff && !raw.mockupNotNeeded;
    return {
      index: l.lineIndex ?? i, productId: l.productId, variantId: l.variantId || '', name: l.productName, model: p.model || p.sku || '', image: l.productImage,
      unit: l.unit, stock: num(l.variantId ? variantById(p, l.variantId)?.stock ?? p.stock : p.stock, 0),
      mockup: !needsMockup ? 'not_needed' : raw.mockupStatus === 'approved' ? 'approved' : raw.mockupUrl ? 'waiting' : 'needed',
      printing: PRINTING[raw.printing] ? raw.printing : 'not_started',
      printingBy: raw.printingBy || '', printingAt: raw.printingAt || null,
      readyBy: raw.readyBy || '', readyAt: raw.readyAt || null,
      ...prog,
    };
  });
  const ordered = lines.reduce((a, l) => a + l.ordered, 0);
  const sentTotal = lines.reduce((a, l) => a + l.sent, 0);
  const tab = confirmedTab({ ordered, sent: sentTotal, delivered });
  return {
    id: sc.id, slug: sc.slug, number: sc.number, title: sc.title, customerId: sc.customerId,
    clientName: sc.clientName, company: sc.company, phone: sc.phone, address: (findById('customers', sc.customerId) || {}).address || '',
    confirmedAt: sc.approvedAt, createdBy: sc.createdBy || '', deadline: sc.deadline || '', clientPo: sc.poNumber || '',
    value: num(h.quoteSummary.total), lines,
    ordered, ready: lines.reduce((a, l) => a + l.ready, 0), sent: sentTotal, pending: ordered - sentTotal,
    tab, dueSoon: dueSoon(sc.deadline, tab), production: lines.length ? productionBucket(lines) : 'all_sent',
  };
}

r.get('/orders/confirmed', (req, res) => {
  const all = col('showcases').filter((sc) => sc.quoteStatus === 'approved' && !sc.cancelled).map(productionOut);
  const q = str(req.query.q, 80).toLowerCase();
  const from = str(req.query.from, 10);
  const to = str(req.query.to, 10);
  const scoped = all.filter((o) => (!q || [o.number, o.title, o.clientName, o.company, ...o.lines.map((l) => l.name)].join(' ').toLowerCase().includes(q))
    && (!req.query.by || o.createdBy === req.query.by)
    && (!from || String(o.confirmedAt || '').slice(0, 10) >= from) && (!to || String(o.confirmedAt || '').slice(0, 10) <= to));
  const counts = {
    all: scoped.length, due_soon: scoped.filter((o) => o.dueSoon).length,
    to_dispatch: scoped.filter((o) => o.tab === 'to_dispatch').length, partly: scoped.filter((o) => o.tab === 'partly').length,
    dispatched: scoped.filter((o) => o.tab === 'dispatched').length, delivered: scoped.filter((o) => o.tab === 'delivered').length,
  };
  const production = {
    all: scoped.length, to_work_on: scoped.filter((o) => o.production === 'to_work_on').length,
    ready: scoped.filter((o) => o.production === 'ready').length, all_sent: scoped.filter((o) => o.production === 'all_sent').length,
  };
  const tab = str(req.query.tab, 20);
  const prod = str(req.query.production, 20);
  const orders = scoped
    .filter((o) => (!tab || tab === 'all' ? true : tab === 'due_soon' ? o.dueSoon : o.tab === tab))
    .filter((o) => (!prod || prod === 'all' ? true : o.production === prod))
    .sort((a, b) => ms(b.confirmedAt) - ms(a.confirmedAt));
  // Grouped by client, like Showkase.
  const groups = new Map();
  for (const o of orders) {
    const k = o.customerId || o.company || o.clientName;
    const g = groups.get(k) || { key: k, company: o.company || o.clientName, clientName: o.clientName, orders: [], value: 0, ordered: 0, sent: 0, lastConfirmed: null };
    g.orders.push(o); g.value = r2(g.value + o.value); g.ordered += o.ordered; g.sent += o.sent;
    if (!g.lastConfirmed || ms(o.confirmedAt) > ms(g.lastConfirmed)) g.lastConfirmed = o.confirmedAt;
    groups.set(k, g);
  }
  res.json({ counts, production, groups: [...groups.values()], printing: PRINTING });
});

r.get('/order/:id/production', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  res.json(productionOut(sc));
});

// Printing status and ready count of one line. "Printed" fills the ready count with the ordered quantity.
r.patch('/order/:id/lines/:index', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  const i = Math.floor(num(req.params.index, -1));
  const list = [...(sc.shortlist || [])];
  if (!list[i]) return res.status(404).json({ error: 'Line not found' });
  const line = { ...list[i] };
  const now = new Date().toISOString();
  const by = staffName(req);
  const qty = Math.max(1, Math.floor(num(line.qty, 1)));
  if (req.body.printing != null && PRINTING[req.body.printing]) {
    line.printing = req.body.printing; line.printingBy = by; line.printingAt = now;
    if (req.body.printing === 'printed' && num(line.ready) < qty && req.body.ready == null) { line.ready = qty; line.readyBy = by; line.readyAt = now; }
  }
  if (req.body.ready != null) {
    line.ready = Math.max(0, Math.min(qty, Math.floor(num(req.body.ready)))); line.readyBy = by; line.readyAt = now;
  }
  list[i] = line;
  const updated = update('showcases', sc.id, { shortlist: list });
  res.json(productionOut(updated));
});

// ---- Production schedule: every open line through the workspace's steps ----
const productionSteps = () => cleanProductionSteps(getSettings().productionSteps);
function scheduleOut(sc, today = new Date()) {
  const po = productionOut(sc);
  const defs = productionSteps();
  const lines = po.lines.map((l) => {
    const raw = (sc.shortlist || [])[l.index] || {};
    const sch = lineSchedule(defs, raw.steps || {}, l.ordered, sc.deadline, { artworkOk: l.mockup === 'approved' || l.mockup === 'not_needed', today });
    return { ...l, source: PRODUCTION_SOURCES[raw.source] ? raw.source : 'in_house', ...sch };
  });
  const lateDays = Math.max(0, ...lines.filter((l) => l.pending > 0).map((l) => l.lateDays));
  return { ...po, lines, lateDays };
}

r.get('/production/steps', (_req, res) => res.json({ steps: productionSteps(), sources: PRODUCTION_SOURCES, statuses: STEP_STATUS }));
r.put('/production/steps', (req, res) => {
  if (!canSeeCosts(req.staff)) return res.status(403).json({ error: 'Only owners, admins and managers can change production steps.' });
  const steps = cleanProductionSteps(req.body?.steps);
  if (new Set(steps.map((s) => s.key)).size !== steps.length) return res.status(400).json({ error: 'Two steps have the same key.' });
  setSettings({ ...getSettings(), productionSteps: steps });
  res.json({ steps });
});

r.get('/production/schedule', (req, res) => {
  const q = str(req.query.q, 80).toLowerCase();
  const weekEnd = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const orders = col('showcases')
    .filter((sc) => sc.quoteStatus === 'approved' && !sc.cancelled)
    .map((sc) => scheduleOut(sc))
    .filter((o) => o.pending > 0)
    .filter((o) => !q || [o.number, o.title, o.clientName, o.company, ...o.lines.map((l) => l.name)].join(' ').toLowerCase().includes(q));
  const bucket = (o) => (o.lateDays > 0 ? 'late' : !o.deadline ? 'no_deadline' : o.deadline <= weekEnd ? 'this_week' : 'on_track');
  const counts = { all: orders.length, late: 0, this_week: 0, on_track: 0, no_deadline: 0 };
  for (const o of orders) counts[bucket(o)] += 1;
  const show = req.query.view && req.query.view !== 'all' ? orders.filter((o) => bucket(o) === req.query.view) : orders;
  show.sort((a, b) => b.lateDays - a.lateDays || String(a.deadline || '9999').localeCompare(String(b.deadline || '9999')));
  res.json({ counts, orders: show.map((o) => ({ ...o, bucket: bucket(o) })), steps: productionSteps(), sources: PRODUCTION_SOURCES, statuses: STEP_STATUS });
});

// Update one step of one line: how many are done, skip it, or where the line is made.
r.patch('/order/:id/lines/:index/steps', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  const i = Math.floor(num(req.params.index, -1));
  const list = [...(sc.shortlist || [])];
  if (!list[i]) return res.status(404).json({ error: 'Line not found' });
  const line = { ...list[i], steps: { ...(list[i].steps || {}) } };
  const qty = Math.max(1, Math.floor(num(line.qty, 1)));
  const by = staffName(req);
  const now = new Date().toISOString();
  if (req.body.source != null) {
    if (!PRODUCTION_SOURCES[req.body.source]) return res.status(400).json({ error: 'Unknown source.' });
    line.source = req.body.source;
  }
  const key = str(req.body.step, 30);
  if (key) {
    const defs = productionSteps();
    if (!defs.some((d) => d.key === key)) return res.status(400).json({ error: 'Unknown step.' });
    const cur = { ...(line.steps[key] || {}) };
    if (req.body.done != null) cur.done = Math.max(0, Math.min(qty, Math.floor(num(req.body.done))));
    if (req.body.skipped != null) cur.skipped = !!req.body.skipped;
    cur.by = by; cur.at = now;
    line.steps[key] = cur;
    // The last enabled step feeds the line's Ready count used by dispatch.
    const last = defs.filter((d) => d.enabled).sort((a, b) => a.ord - b.ord).at(-1);
    if (last && last.key === key && req.body.done != null) { line.ready = cur.done; line.readyBy = by; line.readyAt = now; }
  }
  list[i] = line;
  res.json(scheduleOut(update('showcases', sc.id, { shortlist: list })));
});

r.patch('/order/:id/deadline', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  res.json(productionOut(update('showcases', sc.id, { deadline: str(req.body.deadline, 10) })));
});

// ---- Sourcing: who makes each product, buying price and margin (owners, admins, managers) ----
// What suppliers said about their stock of this product, newest first.
const supplierAnswers = (productId) => col('suppliers').flatMap((s) => (s.stockAnswers || []).filter((a) => a.productId === productId).map((a) => ({ ...a, supplierId: s.id, supplierName: s.name })))
  .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 5);
r.get('/order/:id/sourcing', (req, res) => {
  const sc = findOrder(req.params.id);
  if (!sc) return res.status(404).json({ error: 'Order not found' });
  if (!canSeeCosts(req.staff)) return res.status(403).json({ error: 'Only owners, admins and managers see suppliers and their prices.' });
  const h = hydrateShowcase(sc);
  const lines = h.shortlist.map((l) => {
    const p = findById('products', l.productId) || {};
    const sup = p.supplierId ? findById('suppliers', p.supplierId) : null;
    const cost = p.supplierPrice != null ? num(p.supplierPrice) : null;
    const vendors = vendorsOut(p);
    const moq = num(vendors.find((v) => v.main)?.moq || p.supplierMoq || sup?.moq, 0);
    return {
      productId: l.productId, name: l.productName, model: p.model || p.sku || '', qty: l.qty, unit: l.unit, gstRate: l.gstRate ?? p.gstRate ?? null,
      supplierId: sup?.id || '', supplierName: sup?.name || '', supplierPhone: sup?.phone || sup?.whatsapp || '',
      vendors, answers: supplierAnswers(p.id), cost, buy: cost != null ? r2(cost * l.qty) : null, marginEach: cost != null ? r2(l.unit - cost) : null,
      margin: cost != null ? r2((l.unit - cost) * l.qty) : null,
      belowMoq: moq > 0 && l.qty < moq ? `Below their MOQ of ${moq}.` : '',
    };
  });
  res.json({ ...sourcingSummary(lines), lines, deadline: sc.deadline || '', number: sc.number });
});

export default r;

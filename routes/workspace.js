import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  col, findById, insert, update, remove, code, slugify,
  getSettings, setSettings, getRoot, patchRoot, withTransaction, upsertRowDirect,
  getPool, getSnapshot,
} from '../lib/db.js';
import { withMeta } from './catalog.js';
import { optionalUser } from '../lib/auth.js';
import { emitRealtime } from '../lib/infra/realtime.js';
import { runJsonBackup } from '../lib/infra/backup.js';

const r = Router();
const str = (v, n = 400) => String(v ?? '').trim().slice(0, n);
const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);

function confirmedOrdersList(user) {
  const orders = col('orders').map((o) => ({
    ...o,
    source: 'order',
    productionStage: o.productionStage || (o.status === 'delivered' ? 'delivered' : o.status === 'shipped' ? 'dispatched' : 'to_dispatch'),
    dispatchedQty: num(o.dispatchedQty, 0),
    totalUnits: (o.items || []).reduce((a, x) => a + num(x.qty, 0), 0),
    addedBy: o.addedBy || 'Store Owner',
  }));
  const approvedShowcases = col('showcases')
    .filter((s) => s.quoteStatus === 'approved')
    .map((s) => {
      const items = (s.shortlist || []).map((line) => {
        const p = findById('products', line.productId);
        return {
          productId: line.productId,
          name: p?.name || line.productName || 'Custom item',
          qty: num(line.qty, 1),
          mockupStatus: line.mockupStatus || s.quoteStatus || 'approved',
          printingDone: num(line.printingDone, 0),
          readyQty: num(line.readyQty, 0),
        };
      });
      const totalUnits = items.reduce((a, x) => a + x.qty, 0);
      return {
        id: `sc-${s.id}`,
        showcaseId: s.id,
        showcaseSlug: s.slug,
        number: s.poNumber || s.number,
        source: 'showcase',
        createdAt: s.updatedAt || s.createdAt,
        status: s.dispatchStatus || 'confirmed',
        productionStage: s.productionStage || 'to_dispatch',
        dispatchedQty: num(s.dispatchedQty, 0),
        totalUnits,
        addedBy: s.addedBy || 'Store Owner',
        customer: { name: s.clientName, company: s.company, email: s.email, phone: s.phone },
        items,
        total: s.quoteSummary?.total || 0,
      };
    });

  const combined = [...approvedShowcases, ...orders];
  return combined.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

function buildReports() {
  const orders = col('orders');
  const showcases = col('showcases');
  const approvedShowcases = showcases.filter((s) => s.quoteStatus === 'approved');
  const leads = col('leads');
  const quotes = col('quotes');
  const pos = col('purchaseOrders');
  const payments = col('payments');

  const orderRev = orders.reduce((s, o) => s + num(o.total, 0), 0);
  const showcaseRev = approvedShowcases.reduce((s, x) => s + num(x.quoteSummary?.total, 0), 0);
  const pipelineVal = showcases.filter((s) => s.quoteStatus !== 'approved').reduce((s, x) => s + num(x.quoteSummary?.total, 0), 0)
    + leads.filter((l) => l.stage !== 'lost').reduce((s, l) => s + num(l.value, 0), 0);
  const poSpend = pos.reduce((s, p) => s + num(p.amount, 0), 0);
  const collected = payments.filter((p) => p.status === 'paid').reduce((s, p) => s + num(p.amount, 0), 0)
    + orders.filter((o) => o.paymentStatus === 'paid').reduce((s, o) => s + num(o.total, 0), 0);

  return {
    confirmedRevenue: Math.round(orderRev + showcaseRev),
    pipelineValue: Math.round(pipelineVal),
    collectedPayments: Math.round(collected),
    poSpend: Math.round(poSpend),
    estimatedMarginPct: (orderRev + showcaseRev) > 0 ? Math.max(12, Math.round(((orderRev + showcaseRev - poSpend) / (orderRev + showcaseRev)) * 100)) : 26,
    showcasesCount: showcases.length,
    approvedShowcasesCount: approvedShowcases.length,
    leadsCount: leads.length,
    quotesCount: quotes.length,
    confirmedOrdersCount: orders.length + approvedShowcases.length,
    samplesOutCount: col('samples').filter((s) => s.status === 'out').length,
    openPoCount: pos.filter((p) => p.status !== 'received').length,
  };
}

function logActivity(action, item = '', ref = '', customer = '', by = 'Owner') {
  insert('activities', { action, item, ref, customer, by, at: new Date().toISOString() });
}

export function buildNewProduct(body, categories = col('categories'), products = col('products')) {
  const name = str(body.name, 160);
  const categoryId = str(body.categoryId, 80);
  const category = categories.find((c) => c.id === categoryId && c.active !== false);
  if (!name || !category) return { error: 'Product name and an active category are required.' };
  if (!Array.isArray(body.tiers) || body.tiers.length === 0) return { error: 'Add at least one quantity price tier.' };

  if (body.tiers.some((tier) => !tier || typeof tier !== 'object')) {
    return { error: 'Price tiers must contain a minimum quantity and unit price.' };
  }
  const tiers = body.tiers.map((tier) => ({
    min: Number(tier.min),
    price: tier.price == null || tier.price === '' ? Number.NaN : Number(tier.price),
  }));
  if (tiers.some((tier) => !Number.isInteger(tier.min) || tier.min < 1 || !Number.isFinite(tier.price) || tier.price < 0)) {
    return { error: 'Each price tier needs a quantity of 1 or more and a non-negative price.' };
  }
  tiers.sort((a, b) => a.min - b.min);
  if (tiers.some((tier, i) => i > 0 && tier.min === tiers[i - 1].min)) {
    return { error: 'Quantity tiers must use different minimum quantities.' };
  }

  const slug = slugify(str(body.slug, 120) || name) || `product-${Date.now().toString(36)}`;
  if (products.some((product) => product.slug === slug)) return { error: 'Another product already uses this URL slug.' };
  const sku = str(body.sku, 60) || code('KP');
  if (products.some((product) => product.sku?.toLowerCase() === sku.toLowerCase())) return { error: 'That SKU is already in use.' };

  const stock = body.stock == null || body.stock === '' ? 0 : Number(body.stock);
  const lowStock = body.lowStock == null || body.lowStock === '' ? 0 : Number(body.lowStock);
  if (!Number.isInteger(stock) || stock < 0 || !Number.isInteger(lowStock) || lowStock < 0) {
    return { error: 'Stock and low-stock alert quantities must be whole numbers of zero or more.' };
  }
  const images = Array.isArray(body.images)
    ? body.images.filter((image) => typeof image === 'string' && image.trim()).slice(0, 12).map((image) => str(image, 500))
    : [];
  return {
    product: {
      name,
      slug,
      sku,
      categoryId,
      short: str(body.short, 240),
      description: str(body.description, 3000),
      unitLabel: str(body.unitLabel, 20) || 'pcs',
      turnaround: str(body.turnaround, 80) || '3–5 business days',
      images,
      highlights: Array.isArray(body.highlights) ? body.highlights.filter((x) => typeof x === 'string').map((x) => str(x, 160)).filter(Boolean).slice(0, 20) : [],
      options: Array.isArray(body.options) ? body.options.slice(0, 20) : [],
      sizes: Array.isArray(body.sizes) ? body.sizes.map((x) => str(x, 30)).filter(Boolean).slice(0, 30) : [],
      quantities: tiers.map((tier) => tier.min),
      tiers,
      art: 'card',
      tint: '#EDE7DD',
      active: body.active !== false,
      featured: body.featured === true,
      corporate: body.corporate === true,
      trackStock: body.trackStock === true,
      stock,
      lowStock,
      blankEnabled: false,
      blankTiers: [],
    },
  };
}

export function buildProductBatch(rows, categories = col('categories'), products = col('products')) {
  if (!Array.isArray(rows) || rows.length === 0) return { error: 'Choose a CSV with at least one product row.' };
  if (rows.length > 200) return { error: 'A single import can contain at most 200 products.' };

  const additions = [];
  for (let i = 0; i < rows.length; i++) {
    const result = buildNewProduct(rows[i] || {}, categories, [...products, ...additions]);
    if (result.error) return { error: `Row ${i + 2}: ${result.error}` };
    additions.push(result.product);
  }
  return { products: additions };
}

function settingsPayload(s) {
  return {
    storeName: s.storeName,
    workspaceName: s.workspaceName || s.storeName,
    workspaceInitials: s.workspaceInitials || 'KP',
    brandColor: s.brandColor || '#6B1D2F',
    logoUrl: s.logoUrl || '',
    retailEnabled: s.retailEnabled !== false,
    publicWebUrl: s.publicWebUrl || '',
    businessDiscount: s.businessDiscount ?? 10,
    resellerDiscount: s.resellerDiscount ?? 20,
    contactPerson: s.contactPerson || '',
    whatsapp: s.whatsapp || '',
    phone: s.phone || s.whatsapp || '',
    email: s.email || '',
    gstin: s.gstin || '',
    address: s.address || '',
    country: s.country || 'India',
    currency: s.currency || 'INR — ₹',
    numberStyle: s.numberStyle || 'Indian · 1,00,000',
    taxLabel: s.taxLabel || 'GSTIN',
    taxName: s.taxName || 'GST',
    gstRate: s.gstRate ?? 18,
    cgstSgst: s.cgstSgst !== false,
    quoteValidityDays: s.quoteValidityDays ?? 7,
    quoteTerms: s.quoteTerms || '',
    roundOff: s.roundOff !== false,
    trackStock: !!s.trackStock,
    productionTracking: !!s.productionTracking,
    samplePickupDays: s.samplePickupDays ?? 15,
    sampleOverdueDays: s.sampleOverdueDays ?? 3,
    combineVariantsForSlabs: s.combineVariantsForSlabs !== false,
    variantOptions: Array.isArray(s.variantOptions) ? s.variantOptions : [],
    brandingMethods: Array.isArray(s.brandingMethods) ? s.brandingMethods : [],
    bankDetails: s.bankDetails || '',
    upiId: s.upiId || '',
    paymentDueDays: s.paymentDueDays ?? 15,
    invoiceTerms: s.invoiceTerms || '',
  };
}

function categoriesWithCounts() {
  const products = col('products');
  return col('categories').map((c) => ({
    ...c,
    itemCount: products.filter((p) => p.categoryId === c.id).length,
  }));
}

function ledgerPayload() {
  const moves = col('stockMoves');
  const totalIn = moves.filter((m) => num(m.delta, m.qty) > 0 && m.type !== 'out').reduce((a, m) => a + Math.abs(num(m.delta ?? m.qty, 0)), 0);
  const totalOut = moves.filter((m) => num(m.delta, 0) < 0 || m.type === 'out').reduce((a, m) => a + Math.abs(num(m.delta ?? m.qty, 0)), 0);
  return { stockMoves: moves, activities: col('activities'), totalIn, totalOut };
}

r.get('/', optionalUser, (req, res) => {
  const s = getSettings();
  const orders = confirmedOrdersList(req.user);
  res.json({
    settings: settingsPayload(s),
    confirmedOrders: orders,
    leads: col('leads'),
    whatsapp: getRoot('whatsapp'),
    mockups: col('mockups'),
    payments: col('payments'),
    dispatches: col('dispatches'),
    samples: col('samples'),
    suppliers: col('suppliers'),
    purchaseOrders: col('purchaseOrders'),
    giftBoxes: col('giftBoxes'),
    categories: categoriesWithCounts(),
    team: col('team'),
    ledger: ledgerPayload(),
    reports: buildReports(),
  });
});

r.get('/reports/ledger', (_req, res) => res.json(ledgerPayload()));

// ---- Confirmed Orders ----
r.get('/orders', optionalUser, (req, res) => res.json(confirmedOrdersList(req.user)));

r.patch('/orders/:id', (req, res) => {
  const { id } = req.params;
  if (id.startsWith('sc-')) {
    const sc = findById('showcases', id.slice(3));
    if (!sc) return res.status(404).json({ error: 'Confirmed showcase order not found' });
    const patch = {};
    if (req.body.productionStage) patch.productionStage = str(req.body.productionStage, 40);
    if (req.body.dispatchStatus) patch.dispatchStatus = str(req.body.dispatchStatus, 40);
    if (req.body.dispatchedQty != null) patch.dispatchedQty = num(req.body.dispatchedQty, 0);
    update('showcases', sc.id, patch);
    return res.json({ ok: true });
  }
  const order = findById('orders', id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const patch = {};
  if (req.body.productionStage) patch.productionStage = str(req.body.productionStage, 40);
  if (req.body.status) patch.status = str(req.body.status, 40);
  if (req.body.dispatchedQty != null) patch.dispatchedQty = num(req.body.dispatchedQty, 0);
  return res.json(update('orders', id, patch));
});

// ---- Leads ----
r.get('/leads', (_req, res) => res.json(col('leads')));
r.post('/leads', (req, res) => {
  const name = str(req.body.name, 120);
  if (!name) return res.status(400).json({ error: 'Lead contact name is required' });
  const row = insert('leads', {
    name,
    company: str(req.body.company, 120),
    phone: str(req.body.phone, 30),
    email: str(req.body.email, 120),
    source: str(req.body.source || 'WhatsApp / Direct', 60),
    stage: str(req.body.stage || 'new', 30),
    value: num(req.body.value, 0),
    notes: str(req.body.notes, 400),
  });
  res.json(row);
});
r.patch('/leads/:id', (req, res) => {
  const updated = update('leads', req.params.id, {
    ...(req.body.stage ? { stage: str(req.body.stage, 30) } : {}),
    ...(req.body.value != null ? { value: num(req.body.value, 0) } : {}),
    ...(req.body.notes != null ? { notes: str(req.body.notes, 400) } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Lead not found' });
  res.json(updated);
});

// ---- WhatsApp Assistant ----
r.put('/whatsapp', (req, res) => {
  const cur = getRoot('whatsapp') || {};
  const next = patchRoot('whatsapp', {
    ...(req.body.enabled != null ? { enabled: !!req.body.enabled } : {}),
    ...(req.body.businessNumber != null ? { businessNumber: str(req.body.businessNumber, 40) } : {}),
    ...(req.body.welcomeReply != null ? { welcomeReply: str(req.body.welcomeReply, 400) } : {}),
    ...(Array.isArray(req.body.triggers) ? { triggers: req.body.triggers.slice(0, 20) } : {}),
  });
  res.json({ ...cur, ...next });
});

// ---- Mockups ----
r.get('/mockups', (_req, res) => res.json(col('mockups')));
r.post('/mockups', (req, res) => {
  const title = str(req.body.title, 160);
  if (!title) return res.status(400).json({ error: 'Mockup title is required' });
  const row = insert('mockups', {
    title,
    clientName: str(req.body.clientName, 120),
    productName: str(req.body.productName, 120),
    showcaseSlug: str(req.body.showcaseSlug, 120),
    status: str(req.body.status || 'pending', 30),
    version: str(req.body.version || 'v1', 20),
    imageUrl: str(req.body.imageUrl || '/uploads/stock/p-diary.jpg', 300),
    note: str(req.body.note, 300),
  });
  res.json(row);
});
r.patch('/mockups/:id', (req, res) => {
  const updated = update('mockups', req.params.id, {
    ...(req.body.status ? { status: str(req.body.status, 30) } : {}),
    ...(req.body.note != null ? { note: str(req.body.note, 300) } : {}),
    ...(req.body.version ? { version: str(req.body.version, 20) } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Mockup not found' });
  res.json(updated);
});

// ---- Payments & Invoices ----
r.get('/payments', (_req, res) => res.json(col('payments')));
r.post('/payments', (req, res) => {
  const clientName = str(req.body.clientName, 120);
  if (!clientName) return res.status(400).json({ error: 'Client name is required' });
  const row = insert('payments', {
    invoiceNumber: str(req.body.invoiceNumber || code('INV'), 40),
    clientName,
    orderNumber: str(req.body.orderNumber, 40),
    amount: num(req.body.amount, 0),
    method: str(req.body.method || 'UPI / Bank Transfer', 40),
    type: str(req.body.type || 'Tax Invoice', 40),
    status: str(req.body.status || 'pending', 20),
  });
  res.json(row);
});
r.patch('/payments/:id', (req, res) => {
  const updated = update('payments', req.params.id, {
    ...(req.body.status ? { status: str(req.body.status, 20) } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Payment not found' });
  res.json(updated);
});

// ---- Dispatch ----
r.get('/dispatches', (_req, res) => res.json(col('dispatches')));
r.post('/dispatches', (req, res) => {
  const clientName = str(req.body.clientName, 120);
  if (!clientName) return res.status(400).json({ error: 'Client name is required' });
  const row = insert('dispatches', {
    challanNumber: str(req.body.challanNumber || code('DC'), 40),
    orderNumber: str(req.body.orderNumber, 40),
    clientName,
    courier: str(req.body.courier || 'BlueDart Surface', 60),
    awb: str(req.body.awb, 60),
    boxes: num(req.body.boxes, 1),
    qtyDispatched: num(req.body.qtyDispatched, 0),
    status: str(req.body.status || 'dispatched', 30),
  });
  res.json(row);
});
r.patch('/dispatches/:id', (req, res) => {
  const updated = update('dispatches', req.params.id, {
    ...(req.body.status ? { status: str(req.body.status, 30) } : {}),
    ...(req.body.awb != null ? { awb: str(req.body.awb, 60) } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Dispatch not found' });
  res.json(updated);
});

// ---- Samples ----
r.get('/samples', (_req, res) => res.json(col('samples')));
r.post('/samples', (req, res) => {
  const clientName = str(req.body.clientName, 120);
  const productName = str(req.body.productName, 120);
  if (!clientName || !productName) return res.status(400).json({ error: 'Client and product name are required' });
  const row = insert('samples', {
    clientName,
    company: str(req.body.company, 120),
    productId: str(req.body.productId, 60),
    productName,
    qty: num(req.body.qty, 1),
    status: 'out',
    lentAt: new Date().toISOString(),
    returnDue: str(req.body.returnDue || new Date(Date.now() + 7 * 86400e3).toISOString(), 60),
    notes: str(req.body.notes, 300),
  });
  res.json(row);
});
r.patch('/samples/:id', (req, res) => {
  const updated = update('samples', req.params.id, {
    ...(req.body.status ? { status: str(req.body.status, 30) } : {}),
    ...(req.body.notes != null ? { notes: str(req.body.notes, 300) } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Sample record not found' });
  res.json(updated);
});

// ---- Categories ----
r.get('/categories', (_req, res) => res.json(categoriesWithCounts()));
r.post('/categories', (req, res) => {
  const name = str(req.body.name, 100);
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  const slug = str(req.body.slug || slugify(name), 100);
  if (col('categories').some((c) => c.slug === slug)) return res.status(409).json({ error: 'Category already exists' });
  const row = insert('categories', {
    name,
    slug,
    blurb: str(req.body.blurb, 200),
    image: str(req.body.image, 300),
    active: true,
    order: col('categories').length,
  });
  logActivity('Category created', name, slug);
  res.json({ ...row, itemCount: 0 });
});
r.delete('/categories/:id', (req, res) => res.json({ ok: remove('categories', req.params.id) }));

// ---- Products ----
r.post('/products', optionalUser, (req, res) => {
  const result = buildNewProduct(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });

  const product = insert('products', result.product);
  if (product.trackStock && product.stock > 0) {
    insert('stockMoves', {
      item: product.name,
      productId: product.id,
      type: 'in',
      delta: product.stock,
      qty: product.stock,
      balance: product.stock,
      reason: 'Opening stock',
      ref: product.sku,
      by: req.user?.name || 'Workspace owner',
      at: new Date().toISOString(),
    });
  }
  logActivity('Product created', product.name, product.sku, '', req.user?.name || 'Workspace owner');
  res.status(201).json(withMeta(product, req.user));
});
r.post('/products/import', optionalUser, (req, res) => {
  const result = buildProductBatch(req.body?.products);
  if (result.error) return res.status(400).json({ error: result.error });

  const created = result.products.map((product) => insert('products', product));
  for (const product of created) {
    if (product.trackStock && product.stock > 0) {
      insert('stockMoves', {
        item: product.name,
        productId: product.id,
        type: 'in',
        delta: product.stock,
        qty: product.stock,
        balance: product.stock,
        reason: 'Opening stock',
        ref: product.sku,
        by: req.user?.name || 'Workspace owner',
        at: new Date().toISOString(),
      });
    }
  }
  logActivity('Products imported', `${created.length} products`, '', '', req.user?.name || 'Workspace owner');
  res.status(201).json({ products: created.map((product) => withMeta(product, req.user)), count: created.length });
});

// ---- Gift Boxes ----
r.get('/gift-boxes', (_req, res) => res.json(col('giftBoxes')));
r.post('/gift-boxes', (req, res) => {
  const name = str(req.body.name, 140);
  if (!name) return res.status(400).json({ error: 'Gift box name is required' });
  const row = insert('giftBoxes', {
    name,
    tag: str(req.body.tag || 'Corporate Kit', 40),
    minQty: num(req.body.minQty, 1),
    basePackaging: num(req.body.basePackaging, 0),
    packagingProductId: str(req.body.packagingProductId, 80),
    photos: Array.isArray(req.body.photos) ? req.body.photos.slice(0, 12) : [],
    description: str(req.body.description, 500),
    active: req.body.active !== false,
    slots: Array.isArray(req.body.slots) ? req.body.slots : [],
  });
  logActivity('Gift box created', name, `MOQ ${row.minQty}`);
  res.json(row);
});
r.patch('/gift-boxes/:id', (req, res) => {
  const updated = update('giftBoxes', req.params.id, {
    ...(req.body.active != null ? { active: !!req.body.active } : {}),
    ...(req.body.name ? { name: str(req.body.name, 140) } : {}),
    ...(Array.isArray(req.body.slots) ? { slots: req.body.slots } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Gift box not found' });
  res.json(updated);
});
r.delete('/gift-boxes/:id', (req, res) => res.json({ ok: remove('giftBoxes', req.params.id) }));

// ---- Search by Photo (visual hint & catalogue matching) ----
r.post('/photo-search', optionalUser, (req, res) => {
  const hint = str(req.body.query, 120).toLowerCase();
  const categoryId = str(req.body.categoryId, 60);
  const maxPrice = num(req.body.maxPrice, 0);
  let products = col('products').filter((p) => p.active !== false).map((p) => withMeta(p, req.user));
  if (categoryId) {
    products = products.filter((p) => p.categoryId === categoryId);
  }
  if (maxPrice > 0) {
    products = products.filter((p) => num(p.lowestUnit, 0) <= maxPrice);
  }
  if (hint) {
    const tokens = hint.split(/\s+/).filter(Boolean);
    products = products
      .map((p) => {
        const hay = `${p.name} ${p.short} ${p.description} ${p.category?.name || ''} ${(p.highlights || []).join(' ')}`.toLowerCase();
        const score = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
        return { p, score };
      })
      .sort((a, b) => b.score - a.score)
      .map((x) => x.p);
  }
  res.json(products.slice(0, 12));
});

// ---- Suppliers ----
r.get('/suppliers', (_req, res) => res.json(col('suppliers')));
r.post('/suppliers', (req, res) => {
  const name = str(req.body.name, 140);
  if (!name) return res.status(400).json({ error: 'Supplier name is required' });
  const row = insert('suppliers', {
    name,
    gstin: str(req.body.gstin, 20).toUpperCase(),
    contactPerson: str(req.body.contactPerson, 100),
    phone: str(req.body.phone, 30),
    supplies: str(req.body.supplies, 240),
    city: str(req.body.city, 80),
    email: str(req.body.email, 120),
    address: str(req.body.address, 300),
    notes: str(req.body.notes, 400),
    leadDays: num(req.body.leadDays, 4),
    categories: Array.isArray(req.body.categories) ? req.body.categories : [],
    marginPct: num(req.body.marginPct, 25),
  });
  logActivity('Supplier added', name, row.city);
  res.json(row);
});

// ---- Purchase Orders ----
r.get('/purchase-orders', (_req, res) => res.json(col('purchaseOrders')));
r.post('/purchase-orders', async (req, res, next) => {
  try {
    const supplier = req.body.supplierId ? findById('suppliers', str(req.body.supplierId, 60)) : null;
    const supplierName = str(req.body.supplierName || supplier?.name, 140);
    if (!supplierName) return res.status(400).json({ error: 'Supplier is required' });
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  let subtotal = 0;
  let gstAmount = 0;
  const cleanItems = items.map((it) => {
    const qty = num(it.qty, 0);
    const rate = num(it.rate, 0);
    const gstPct = num(it.gstPct, 18);
    const lineSub = qty * rate;
    const lineGst = lineSub * (gstPct / 100);
    subtotal += lineSub;
    gstAmount += lineGst;
    return {
      productId: str(it.productId, 60),
      itemName: str(it.itemName, 160),
      spec: str(it.spec, 160),
      qty,
      unit: str(it.unit || 'pcs', 20),
      rate,
      gstPct,
      total: Math.round(lineSub + lineGst),
    };
  });
  const total = cleanItems.length ? Math.round(subtotal + gstAmount) : num(req.body.amount, 0);
  const summary = cleanItems.length
    ? cleanItems.map((x) => `${x.itemName || 'Item'} · ${x.qty} ${x.unit}`).join(', ')
    : str(req.body.itemsSummary, 240);

  const row = insert('purchaseOrders', {
    number: str(req.body.number || code('PO'), 40),
    supplierId: str(req.body.supplierId, 60),
    supplierName,
    clientOrderNumber: str(req.body.clientOrderNumber, 40),
    poDate: str(req.body.poDate || new Date().toISOString(), 60),
    deliverBy: str(req.body.deliverBy || req.body.expectedDate || new Date(Date.now() + 5 * 86400e3).toISOString(), 60),
    expectedDate: str(req.body.deliverBy || req.body.expectedDate || new Date(Date.now() + 5 * 86400e3).toISOString(), 60),
    items: cleanItems,
    itemsSummary: summary,
    subtotal: Math.round(subtotal),
    gstAmount: Math.round(gstAmount),
    amount: total,
    balanceToPay: total,
    notes: str(req.body.notes, 400),
    terms: str(req.body.terms, 400),
    status: str(req.body.status || 'open', 30),
  });
    logActivity('PO created', summary || row.number, row.number, supplierName);
    await upsertRowDirect('purchaseOrders', row).catch(() => {});
    res.json(row);
  } catch (err) {
    next(err);
  }
});
r.patch('/purchase-orders/:id', async (req, res, next) => {
  try {
    const po = findById('purchaseOrders', req.params.id);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const nextStatus = req.body.status ? str(req.body.status, 30) : po.status;
    let shouldCreditStock = false;

    await withTransaction(async (client) => {
      const locked = await client.query(
        `SELECT data, status FROM collections WHERE col_name = 'purchaseOrders' AND id = $1 FOR UPDATE`,
        [req.params.id]
      );
      const currentStatus = locked.rows[0]?.status || locked.rows[0]?.data?.status || po.status;
      shouldCreditStock = nextStatus === 'received' && currentStatus !== 'received';
      const nextDoc = {
        ...po,
        status: nextStatus,
        ...(req.body.balanceToPay != null ? { balanceToPay: num(req.body.balanceToPay, 0) } : {}),
        updatedAt: new Date().toISOString(),
      };
      await client.query(
        `UPDATE collections SET status = $1, data = $2, updated_at = NOW() WHERE col_name = 'purchaseOrders' AND id = $3`,
        [nextStatus, JSON.stringify(nextDoc), req.params.id]
      );
    });

    const updated = update('purchaseOrders', req.params.id, {
      status: nextStatus,
      ...(req.body.balanceToPay != null ? { balanceToPay: num(req.body.balanceToPay, 0) } : {}),
    });

    if (shouldCreditStock) {
      for (const it of po.items || []) {
        if (it.qty > 0) {
          const mv = insert('stockMoves', {
            item: it.itemName || po.itemsSummary,
            type: 'in',
            delta: it.qty,
            qty: it.qty,
            balance: it.qty,
            ref: po.number,
            customer: po.supplierName,
            by: req.user?.name || 'Owner',
            at: new Date().toISOString(),
          });
          await upsertRowDirect('stockMoves', mv).catch(() => {});
        }
      }
      logActivity('PO received', po.itemsSummary || po.number, po.number, po.supplierName);
    }

    emitRealtime('workspace', 'po:updated', { id: updated.id, status: updated.status });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// ---- Team ----
r.get('/team', (_req, res) => res.json(col('team')));
r.post('/team', (req, res) => {
  const name = str(req.body.name, 100);
  const email = str(req.body.email, 120).toLowerCase();
  if (!name || !email) return res.status(400).json({ error: 'Name and email are required' });
  const role = str(req.body.role || 'Sales', 40);
  const row = insert('team', {
    name,
    email,
    phone: str(req.body.phone, 30),
    role,
    canSeeSupplierCost: role === 'Designer' ? false : req.body.canSeeSupplierCost !== false,
    active: true,
  });
  logActivity('Team member added', name, role);
  res.json(row);
});
r.patch('/team/:id', (req, res) => {
  const updated = update('team', req.params.id, {
    ...(req.body.role ? { role: str(req.body.role, 40) } : {}),
    ...(req.body.phone != null ? { phone: str(req.body.phone, 30) } : {}),
    ...(req.body.name != null ? { name: str(req.body.name, 100) } : {}),
    ...(req.body.active != null ? { active: !!req.body.active } : {}),
    ...(req.body.canSeeSupplierCost != null ? { canSeeSupplierCost: !!req.body.canSeeSupplierCost } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Team member not found' });
  res.json(updated);
});

// ---- Workspace Settings (all 11 Showkase tabs + Retail ON/OFF) ----
r.put('/settings', (req, res) => {
  const patch = {};
  const strKeys = ['workspaceName', 'workspaceInitials', 'brandColor', 'logoUrl', 'publicWebUrl', 'storeName', 'contactPerson', 'whatsapp', 'email', 'gstin', 'address', 'country', 'currency', 'numberStyle', 'taxLabel', 'taxName', 'quoteTerms', 'bankDetails', 'upiId', 'invoiceTerms'];
  for (const k of strKeys) {
    if (req.body[k] != null) patch[k] = str(req.body[k], k === 'quoteTerms' || k === 'bankDetails' || k === 'invoiceTerms' ? 1200 : 200);
  }
  if (patch.workspaceInitials) patch.workspaceInitials = patch.workspaceInitials.toUpperCase().slice(0, 4);
  if (patch.gstin) patch.gstin = patch.gstin.toUpperCase();

  for (const k of ['retailEnabled', 'cgstSgst', 'roundOff', 'trackStock', 'productionTracking', 'combineVariantsForSlabs']) {
    if (typeof req.body[k] === 'boolean') patch[k] = req.body[k];
  }
  for (const k of ['businessDiscount', 'resellerDiscount', 'gstRate', 'quoteValidityDays', 'samplePickupDays', 'sampleOverdueDays', 'paymentDueDays']) {
    if (req.body[k] != null) patch[k] = num(req.body[k], 0);
  }
  if (Array.isArray(req.body.variantOptions)) patch.variantOptions = req.body.variantOptions.slice(0, 20);
  if (Array.isArray(req.body.brandingMethods)) patch.brandingMethods = req.body.brandingMethods.map((x) => str(x, 60)).filter(Boolean).slice(0, 30);

  const s = setSettings(patch);
  res.json(settingsPayload(s));
});

// ---- RBAC Matrix, Error Tracker & Backup ----
r.get('/roles', async (_req, res, next) => {
  try {
    const p = getPool();
    const [{ rows: roles }, { rows: permissions }, { rows: mappings }] = await Promise.all([
      p.query('SELECT id, name, description FROM roles ORDER BY id'),
      p.query('SELECT id, key, description, module FROM permissions ORDER BY module, key'),
      p.query('SELECT rp.role_id, pm.key FROM role_permissions rp JOIN permissions pm ON pm.id = rp.permission_id'),
    ]);
    res.json({ roles, permissions, mappings });
  } catch (err) {
    next(err);
  }
});

r.get('/errors', async (_req, res, next) => {
  try {
    const { rows } = await getPool().query('SELECT id, service, level, method, path, status_code, message, request_id, user_id, ip, created_at FROM error_logs ORDER BY created_at DESC LIMIT 200');
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

r.post('/backup', async (_req, res, next) => {
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const backupDir = process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups');
    const info = await runJsonBackup({ backupDir, serviceName: 'app-backend', getSnapshot });
    res.json({ ok: true, ...info, file: path.basename(info.file) });
  } catch (err) {
    next(err);
  }
});

export default r;

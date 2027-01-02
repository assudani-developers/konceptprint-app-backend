import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  col, findById, insert, update, remove, code, slugify,
  getSettings, setSettings, getRoot, patchRoot, withTransaction, atomicStockDelta, atomicPoTransition, upsertRowDirect,
  getRolesMatrix, getErrorLogs, getSnapshot,
} from '../lib/db.js';
import { withMeta, isHiddenWhenOut } from './catalog.js';
import { linkProductsFor } from '../lib/cataloguePage.js';
import { parseCatalogueUpload, cataloguePage, catalogueCrop } from '../lib/catalogueOcr.js';
import { localFile } from '../lib/media.js';
import { optionalUser, requireManager, canSeeCosts, WORKSPACE_ROLES } from '../lib/auth.js';
import { emitRealtime } from '../lib/infra/realtime.js';
import { runJsonBackup } from '../lib/infra/backup.js';
import { cacheDelPrefix, getCacheStats, getCircuitState, getQueueStats, isRedisReady, runWithSerializedLock } from '../lib/infra/redisClient.js';
import { getLatencySummary } from '../lib/infra/observability.js';
import { productionOut } from './customers.js';
import { hydrateShowcase } from './showcases.js';
import { LEAD_LOST_REASONS, CALL_OUTCOMES, ACTIVITY_KINDS, FOLLOW_UP_KINDS, followUpBucket, last10, LEAD_IMPORT_FIELDS, guessLeadColumns, leadRowProblem, parseSheetDate } from '../lib/showkaseLogic.js';
import { readSheet } from '../lib/sheetRead.js';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import { UPLOAD_DIR } from './uploads.js';
import { ocrImageBuffer } from '../lib/catalogueOcr.js';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { unitPrice, listUnit, cleanSizePrice, sizePriceOf, sizeProblem, rateLabel } from '../lib/pricing.js';
import { productLimits, PRODUCT_PHOTO } from '../lib/limits.js';
import { cleanVideos, videosProblem, videoUpload, shrinkVideo } from '../lib/productVideo.js';
import { startJob, jobFor, waitingIn } from '../lib/jobs.js';
import { noteLinkToken } from '../lib/notePages.js';
import { cleanRule, dealsFor, discountRules, withDeals } from '../lib/deals.js';
import { vendorsOf, vendorsOut, vendorPatch, vendorLine, linkVendor, unlinkVendor, supplierByName } from '../lib/vendors.js';
import { withPriceList, catIdsOf, inCategory, categoryTree, underCategory, cleanParent, normCatIds, cleanPriceLists, isUnlimited, allPriceLists, cleanCustomLists, keepRetiredList, priceListFor, isRetiredList } from '../lib/productCats.js';
import { publicShowcase } from '../lib/showcaseAccess.js';
import { stockOn, moveVariants, takeForDispatch, putBack, sentPerLine } from '../lib/stock.js';
import { variantById, variantUnit } from '../lib/variants.js';
import { isLimited } from '../lib/roles.js';
import { isUpiId } from '../lib/orderPay.js';
import { allFiles, keepBuffer, linkProducts } from '../lib/files.js';
import { drivePhotos } from '../lib/drivePhotos.js';
import { insights } from '../lib/insights.js';
import { readGstin } from '../lib/gstin.js';
import { moneyText } from '../lib/money.js';
import { waWeb, cleanPhone } from '../services/waWebClient.js';

const ocrUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 60 * 1024 * 1024 },
});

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
  // Showcase orders: production, ready and sent come from the order itself (printing status,
  // ready count per line and the dispatches made against it), like Showkase.
  const STAGE_OF = { to_dispatch: 'to_dispatch', partly: 'partly_dispatched', dispatched: 'dispatched', delivered: 'delivered' };
  const approvedShowcases = col('showcases')
    .filter((s) => s.quoteStatus === 'approved' && !s.cancelled)
    .map((s) => {
      const po = productionOut(s);
      // A stage set by hand (Advance stage) still counts; whichever is further along wins.
      const ORDER = ['to_dispatch', 'due_soon', 'partly_dispatched', 'dispatched', 'delivered'];
      const auto = po.dueSoon ? 'due_soon' : STAGE_OF[po.tab];
      const manual = ORDER.includes(s.productionStage) ? s.productionStage : '';
      const stage = manual && ORDER.indexOf(manual) > ORDER.indexOf(auto) ? manual : auto;
      return {
        id: `sc-${s.id}`,
        showcaseId: s.id,
        showcaseSlug: s.slug,
        number: s.poNumber || s.number,
        orderNumber: s.number,
        clientPo: s.poNumber || '',
        source: 'showcase',
        createdAt: s.approvedAt || s.updatedAt || s.createdAt,
        status: s.dispatchStatus || 'confirmed',
        productionStage: stage,
        production: po.production,
        deadline: po.deadline,
        dispatchedQty: po.sent,
        readyQty: po.ready,
        totalUnits: po.ordered,
        addedBy: s.createdBy || s.addedBy || 'Store Owner',
        customer: { name: s.clientName, company: s.company, email: s.email, phone: s.phone, address: po.address },
        items: po.lines.map((l) => ({
          index: l.index, productId: l.productId, name: l.name, model: l.model, qty: l.ordered, mockupStatus: l.mockup,
          printing: l.printing, printingBy: l.printingBy, printingAt: l.printingAt, readyQty: l.ready, readyBy: l.readyBy, readyAt: l.readyAt,
          sent: l.sent, pending: l.pending, stock: l.stock,
        })),
        total: po.value,
      };
    });

  const combined = [...approvedShowcases, ...orders];
  return combined.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

function fyBounds(fy = '') {
  if (!fy || fy === 'all') return null;
  const now = new Date();
  const yr = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const startYr = /^\d{4}/.test(fy) ? Number(fy.slice(0, 4)) : (fy === 'last_fy' ? yr - 1 : yr);
  return { from: new Date(Date.UTC(startYr, 3, 1)), to: new Date(Date.UTC(startYr + 1, 2, 31, 23, 59, 59, 999)) };
}

function inFyRange(dt, b) {
  if (!b) return true;
  if (!dt) return false;
  const d = new Date(dt);
  return Number.isFinite(d.getTime()) && d >= b.from && d <= b.to;
}

function buildReports(fy = '') {
  const bounds = fyBounds(fy);
  const orders = col('orders').filter((o) => inFyRange(o.createdAt, bounds));
  const showcases = col('showcases').filter((s) => !s.cancelled && inFyRange(s.createdAt, bounds));
  const approvedShowcases = showcases.filter((s) => s.quoteStatus === 'approved');
  const quoteTotal = (s) => { try { return num(hydrateShowcase(s).quoteSummary?.total, 0); } catch { return 0; } };
  const leads = col('leads');
  const quotes = col('quotes');
  const pos = col('purchaseOrders').filter((p) => inFyRange(p.poDate || p.createdAt, bounds));
  const payments = col('payments').filter((p) => inFyRange(p.invoiceDate || p.createdAt, bounds));
  const products = col('products').filter((p) => p.active !== false);
  const categories = Object.fromEntries(col('categories').map((c) => [c.id, c.name]));

  const orderRev = orders.reduce((s, o) => s + num(o.total, 0), 0);
  const showcaseRev = approvedShowcases.reduce((s, x) => s + quoteTotal(x), 0);
  const pipelineVal = showcases.filter((s) => s.quoteStatus !== 'approved').reduce((s, x) => s + quoteTotal(x), 0)
    + leads.filter((l) => l.stage !== 'lost').reduce((s, l) => s + num(l.value, 0), 0);
  const poSpend = pos.reduce((s, p) => s + num(p.amount, 0), 0);
  // Money in: what each invoice received itself, plus payments taken on the order (advances and QR
  // payments). Order payments are mirrored into invoices as `fromOrder`, so those copies are skipped.
  const sumOf = (rows) => rows.reduce((s, x) => s + num(x.amount, 0), 0);
  const collected = payments.filter((p) => p.status !== 'cancelled').reduce((s, p) => {
    const got = Array.isArray(p.receipts) ? p.receipts : [];
    const mirrored = sumOf(got.filter((x) => x.fromOrder));
    const own = sumOf(got.filter((x) => !x.fromOrder));
    const paid = p.status === 'paid' || p.payStatus === 'paid';
    return s + (paid ? Math.max(own, num(p.amount, 0) - mirrored) : own);
  }, 0)
    + col('showcases').reduce((s, x) => s + sumOf((x.payments || []).filter((y) => inFyRange(y.date || y.at || x.createdAt, bounds))), 0)
    + orders.filter((o) => o.paymentStatus === 'paid').reduce((s, o) => s + num(o.total, 0), 0);

  // Aggregation by Client, Product, Brand for Reports tabs (Sales, Brands, Products & stock, Clients, Samples lost)
  const clientAgg = {};
  const prodAgg = {};
  const brandAgg = {};
  const addSaleLine = ({ client, company, prodId, name, qty, amount }) => {
    const cKey = (company || client || 'Walk-in Client').trim();
    if (!clientAgg[cKey]) clientAgg[cKey] = { client: cKey, company: company || '', orders: 0, qty: 0, sales: 0, paid: 0, pending: 0 };
    clientAgg[cKey].sales += amount;
    clientAgg[cKey].qty += qty;
    const prod = prodId ? products.find((p) => p.id === prodId) : null;
    const pName = name || prod?.name || 'Custom Item';
    if (!prodAgg[pName]) prodAgg[pName] = { product: pName, sku: prod?.sku || '', category: categories[prod?.categoryId] || '', qty: 0, clientsSet: new Set(), sales: 0 };
    prodAgg[pName].qty += qty;
    prodAgg[pName].clientsSet.add(cKey);
    prodAgg[pName].sales += amount;
    const brandName = (prod?.brand || prod?.category || categories[prod?.categoryId] || 'Koncept Studio').trim();
    if (!brandAgg[brandName]) brandAgg[brandName] = { brand: brandName, qty: 0, orders: 0, sales: 0 };
    brandAgg[brandName].qty += qty;
    brandAgg[brandName].orders += 1;
    brandAgg[brandName].sales += amount;
  };

  for (const s of approvedShowcases) {
    const h = hydrateShowcase(s);
    const cKey = (s.company || s.clientName || 'Client').trim();
    if (!clientAgg[cKey]) clientAgg[cKey] = { client: cKey, company: s.company || '', orders: 0, qty: 0, sales: 0, paid: 0, pending: 0 };
    clientAgg[cKey].orders += 1;
    for (const l of h.shortlist || []) {
      addSaleLine({ client: s.clientName, company: s.company, prodId: l.productId, name: l.productName, qty: num(l.qty, 0), amount: num(l.total, 0) });
    }
  }
  for (const o of orders) {
    const cKey = (o.company || o.clientName || o.customerName || 'Order Client').trim();
    if (!clientAgg[cKey]) clientAgg[cKey] = { client: cKey, company: o.company || '', orders: 0, qty: 0, sales: 0, paid: 0, pending: 0 };
    clientAgg[cKey].orders += 1;
    for (const it of o.items || []) {
      addSaleLine({ client: cKey, company: o.company, prodId: it.productId, name: it.name || it.productName, qty: num(it.qty, 0), amount: num(it.total, num(it.price, 0) * num(it.qty, 0)) });
    }
  }
  for (const p of payments) {
    if (p.payStatus === 'cancelled') continue;
    const inv = invoiceOut(p);
    const cKey = (inv.clientName || 'Client').trim();
    if (clientAgg[cKey]) {
      clientAgg[cKey].paid += num(inv.paid, 0);
      clientAgg[cKey].pending += num(inv.balance, 0);
    }
  }

  const byClient = Object.values(clientAgg).sort((a, b) => b.sales - a.sales).map((c) => ({ ...c, sales: Math.round(c.sales), paid: Math.round(c.paid), pending: Math.round(c.pending) }));
  const byProduct = Object.values(prodAgg).sort((a, b) => b.sales - a.sales).map(({ clientsSet, ...rest }) => ({ ...rest, clients: clientsSet.size, sales: Math.round(rest.sales) }));
  const byBrand = Object.values(brandAgg).sort((a, b) => b.sales - a.sales).map((b) => ({ ...b, sales: Math.round(b.sales) }));

  // Products & Stock (with GST vs Without GST split)
  let totalStockValue = 0;
  let gstStockUnits = 0;
  let nonGstStockUnits = 0;
  let lowStockCount = 0;
  let outOfStockCount = 0;
  const stockRows = products.map((p) => {
    const g = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const ng = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    const total = g + ng;
    const price = num(p.tiers?.[0]?.price, 0);
    const val = Math.round(total * price);
    gstStockUnits += g;
    nonGstStockUnits += ng;
    totalStockValue += val;
    if (total <= 0) outOfStockCount += 1;
    else if (total <= Math.max(0, num(p.lowStock, 0))) lowStockCount += 1;
    return {
      id: p.id, name: p.name, sku: p.sku || '', brand: p.brand || '', category: categories[p.categoryId] || '',
      gstStock: g, nonGstStock: ng, stock: total, lowStock: num(p.lowStock, 0), unitPrice: price, stockValue: val, trackStock: !!p.trackStock,
    };
  });

  // Samples overdue / lost
  const samples = col('samples').map(sampleOut);
  const samplesLostRows = samples.filter((s) => s.status === 'lost' || s.overdue || s.status === 'out').map((s) => ({
    id: s.id, code: s.sampleCode || s.number || s.id, productName: s.productName, clientName: s.clientName,
    status: s.status, overdue: !!s.overdue, daysOut: s.daysOut || 0, givenAt: s.givenAt, dueAt: s.dueAt, givenBy: s.by || '',
  }));

  // Purchase GST vs Non-GST totals
  let gstPurchasedQty = 0;
  let nonGstPurchasedQty = 0;
  let gstSpend = 0;
  let nonGstSpend = 0;
  for (const po of pos) {
    for (const it of po.items || []) {
      const gq = it.gstQty != null ? num(it.gstQty, 0) : (po.taxType === 'non_gst' ? 0 : num(it.qty, 0));
      const ngq = it.nonGstQty != null ? num(it.nonGstQty, 0) : (po.taxType === 'non_gst' ? num(it.qty, 0) : 0);
      gstPurchasedQty += gq;
      nonGstPurchasedQty += ngq;
      gstSpend += gq * num(it.rate, 0);
      nonGstSpend += ngq * num(it.rate, 0);
    }
  }

  return {
    confirmedRevenue: Math.round(orderRev + showcaseRev),
    pipelineValue: Math.round(pipelineVal),
    collectedPayments: Math.round(collected),
    poSpend: Math.round(poSpend),
    estimatedMarginPct: (orderRev + showcaseRev) > 0 ? Math.max(12, Math.round(((orderRev + showcaseRev - poSpend) / (orderRev + showcaseRev)) * 100)) : 26,
    showcasesCount: showcases.length,
    approvedShowcasesCount: approvedShowcases.length,
    confirmedOrdersCount: orders.length + approvedShowcases.length,
    leadsCount: leads.length,
    quotesCount: quotes.length,
    samplesOutCount: samples.filter((s) => s.status === 'out').length,
    openPoCount: pos.filter((p) => p.status !== 'received').length,
    avgOrderValue: (orders.length + approvedShowcases.length) > 0 ? Math.round((orderRev + showcaseRev) / (orders.length + approvedShowcases.length)) : 0,
    byClient,
    byProduct,
    byBrand,
    productsStock: { totalStockValue, gstStockUnits, nonGstStockUnits, lowStockCount, outOfStockCount, rows: stockRows },
    samplesLost: { overdueCount: samples.filter((s) => s.overdue).length, lostCount: samples.filter((s) => s.status === 'lost').length, rows: samplesLostRows },
    purchaseTaxSummary: { gstPurchasedQty, nonGstPurchasedQty, gstSpend: Math.round(gstSpend), nonGstSpend: Math.round(nonGstSpend) },
  };
}

function logActivity(action, item = '', ref = '', customer = '', by = 'Owner') {
  insert('activities', { action, item, ref, customer, by, at: new Date().toISOString() });
}

// "1,200", "₹ 1,200.50" and 1200.5 are all fine to type. Anything else is not a number.
const typed = (v) => (typeof v === 'string' ? (v.replace(/[₹,\s]/g, '') === '' ? Number.NaN : Number(v.replace(/[₹,\s]/g, ''))) : v == null ? Number.NaN : Number(v));

/** { product } or { error, field }: `field` tells the form where to show the message. */
export function buildNewProduct(body, categories = col('categories'), products = col('products')) {
  const name = str(body.name, 160);
  const categoryId = str(body.categoryId, 80) || (Array.isArray(body.categoryIds) ? str(body.categoryIds[0], 80) : '');
  const category = categories.find((c) => c.id === categoryId && c.active !== false);
  if (!name) return { error: 'Enter a product name.', field: 'name' };
  if (!category) return { error: 'Choose an active category.', field: 'category' };
  if (!Array.isArray(body.tiers) || body.tiers.length === 0) return { error: 'Enter a price.', field: 'price' };

  if (body.tiers.some((tier) => !tier || typeof tier !== 'object')) {
    return { error: 'Price tiers must contain a minimum quantity and unit price.', field: 'slabs' };
  }
  const tiers = body.tiers.map((tier) => ({
    min: typed(tier.min),
    price: typed(tier.price),
  }));
  if (tiers.some((tier) => !Number.isInteger(tier.min) || tier.min < 1 || !Number.isFinite(tier.price) || tier.price < 0)) {
    return { error: 'Each price tier needs a quantity of 1 or more and a non-negative price.', field: body.tiers.length > 1 ? 'slabs' : 'price' };
  }
  tiers.sort((a, b) => a.min - b.min);
  if (tiers.some((tier, i) => i > 0 && tier.min === tiers[i - 1].min)) {
    return { error: 'Quantity tiers must use different minimum quantities.', field: 'slabs' };
  }
  const badVideos = videosProblem(body.videos);
  if (badVideos) return { error: badVideos, field: 'videos' };

  // Two products may share a name ("Steel Bottle" from two vendors): the link address gets a number instead.
  const base = slugify(str(body.slug, 120) || name) || `product-${Date.now().toString(36)}`;
  const taken = new Set(products.map((product) => product.slug));
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  const sku = str(body.sku, 60) || code('KP');
  if (products.some((product) => product.sku?.toLowerCase() === sku.toLowerCase())) return { error: 'That SKU is already in use.', field: 'sku' };

  const rawGst = body.gstStock == null || body.gstStock === '' ? null : typed(body.gstStock);
  const rawNonGst = body.nonGstStock == null || body.nonGstStock === '' ? null : typed(body.nonGstStock);
  const rawStock = body.stock == null || body.stock === '' ? 0 : typed(body.stock);
  const lowStock = body.lowStock == null || body.lowStock === '' ? 0 : typed(body.lowStock);
  const gstStock = rawGst != null ? rawGst : (rawNonGst != null ? 0 : rawStock);
  const nonGstStock = rawNonGst != null ? rawNonGst : 0;
  const stock = gstStock + nonGstStock;
  if (!Number.isInteger(gstStock) || gstStock < 0 || !Number.isInteger(nonGstStock) || nonGstStock < 0 || !Number.isInteger(lowStock) || lowStock < 0) {
    return { error: 'Stock and low-stock alert quantities must be whole numbers of zero or more.', field: 'stock' };
  }
  const images = Array.isArray(body.images)
    ? body.images.filter((image) => typeof image === 'string' && image.trim()).slice(0, PRODUCT_PHOTO.maxCount).map((image) => str(image, 500))
    : [];
  return {
    product: {
      name,
      slug,
      sku,
      categoryId,
      categoryIds: normCatIds(body.categoryIds, categoryId, categories),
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
      trackStock: body.unlimitedStock === true ? false : body.trackStock === true || stock > 0,
      gstStock,
      nonGstStock,
      stock,
      lowStock,
      blankEnabled: false,
      blankTiers: [],
      ...productExtras(body),
    },
  };
}

// Extended product specifications: tax, packing, branding, samples, sourcing, internal notes, visibility.
const BRANDING_DEFAULT = ['Laser engraving', 'UV print', 'Screen print', 'Pad print', 'Embroidery', 'Sublimation', 'DTF print', 'Digital print', 'Embossing', 'Debossing'];
export function productExtras(b = {}, { canSeeCosts: managers = true, cur } = {}) {
  const out = {};
  const list = (v, n, max) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => str(x, n)).filter(Boolean).slice(0, max);
  if (b.tags != null) out.tags = list(b.tags, 40, 20);
  if (b.replyCodes != null) out.replyCodes = list(b.replyCodes, 20, 10).map((x) => x.toUpperCase().replace(/\s+/g, ''));
  if (b.brandingMethods != null) out.brandingMethods = list(b.brandingMethods, 60, 20);
  for (const [k, n] of [['brand', 80], ['model', 60], ['hsn', 12], ['rackShelf', 60], ['size', 80], ['weight', 40], ['material', 80], ['cartonWeight', 40], ['packaging', 120], ['sampleLocation', 120], ['internalNotes', 1500], ['videoUrl', 500], ['mockupImage', 500]]) {
    if (b[k] != null) out[k] = str(b[k], n);
  }
  if (Array.isArray(b.sampleParts)) out.sampleParts = b.sampleParts.map((x) => str(x, 60)).filter(Boolean).slice(0, 30);
  if (Array.isArray(b.variants)) {
    out.variants = b.variants.slice(0, 40).map((v) => ({
      id: str(v?.id, 60) || code('VAR'),
      name: str(v?.name, 80),
      sku: str(v?.sku, 60),
      price: Number.isFinite(typed(v?.price)) ? Math.max(0, typed(v.price)) : null,
      stock: Math.max(0, Math.floor(typed(v?.stock) || 0)),
      image: str(v?.image, 500),
    })).filter((v) => v.name);
  }
  if (b.mrp != null) out.mrp = Number.isFinite(typed(b.mrp)) ? Math.max(0, typed(b.mrp)) : null;
  if (b.gstRate != null) out.gstRate = b.gstRate === '' ? null : Math.max(0, Math.min(40, num(b.gstRate, 0)));
  for (const k of ['piecesPerCarton', 'samplePieces', 'openingStock']) if (b[k] != null) out[k] = Math.max(0, Math.floor(num(b[k], 0)));
  for (const k of ['publicCatalogue', 'packagingDone', 'clientMockups']) if (b[k] != null) out[k] = !!b[k];
  // Showkase "When out of stock": keep showing, hide from clients, or show "Ready in N days".
  if (b.whenOut != null) out.whenOut = ['show', 'hide', 'ready'].includes(b.whenOut) ? b.whenOut : 'show';
  if (b.readyInDays != null) out.readyInDays = Math.max(0, Math.min(365, Math.floor(num(b.readyInDays, 0))));
  if (Array.isArray(b.sampleCodes)) out.sampleCodes = b.sampleCodes.map((x) => str(x, 40)).filter(Boolean).slice(0, 60);
  if (Array.isArray(b.videos)) out.videos = cleanVideos(b.videos);
  // Priced by size (DTF print): the price is a rate per inch. null goes back to a price per piece.
  if (b.sizePrice !== undefined) out.sizePrice = cleanSizePrice(b.sizePrice);
  // Same product, different prices for wholesale / corporate buyers.
  if (b.priceLists != null) out.priceLists = cleanPriceLists(b.priceLists, cur?.priceLists);
  // "Made by us": no stock limit, it never runs out. Raw material: bought in, used to make products.
  if (b.unlimitedStock != null) out.unlimitedStock = !!b.unlimitedStock;
  if (b.kind != null) out.kind = b.kind === 'raw' ? 'raw' : 'product';
  if (Array.isArray(b.recipe)) {
    out.recipe = b.recipe.slice(0, 20).map((x) => ({ productId: str(x?.productId, 80), qty: Math.max(0, num(x?.qty, 0)) }))
      .filter((x) => x.productId && x.qty > 0);
  }
  if (managers) Object.assign(out, vendorPatch(b, cur));
  return out;
}
// What the team sees. Supplier and purchase price only for owners, admins and managers.
export function workspaceProduct(p, managers) {
  const { supplierId, supplierPrice, vendors, ...rest } = p;
  const sup = managers && supplierId ? findById('suppliers', supplierId) : null;
  const gstStock = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
  const nonGstStock = p.nonGstStock != null ? Math.max(0, Math.floor(num(p.nonGstStock, 0))) : 0;
  return {
    ...rest,
    gstStock,
    nonGstStock,
    stock: gstStock + nonGstStock,
    tags: p.tags || [], replyCodes: p.replyCodes || [], brandingMethods: p.brandingMethods || [],
    categoryIds: catIdsOf(p),
    unlimitedStock: isUnlimited(p),
    kind: p.kind === 'raw' ? 'raw' : 'product',
    priceLists: Object.fromEntries(Object.entries(p.priceLists || {}).filter(([k]) => !isRetiredList(k))),
    videos: p.videos || [],
    ...(sizePriceOf(p) ? { rateLabel: rateLabel(p) } : {}),
    publicCatalogue: p.publicCatalogue !== false,
    minQty: [...(p.tiers || [])].sort((a, b) => a.min - b.min)[0]?.min || 1,
    ...(managers ? { supplierId: supplierId || '', supplierPrice: supplierPrice ?? null, supplierName: sup?.name || '', supplierPhone: sup?.phone || '', vendors: vendorsOut(p), boughtFrom: boughtFrom(p) } : {}),
  };
}
// Every supplier this product came from: the main one, purchase orders and stock-in entries.
function boughtFrom(p) {
  const seen = new Map();
  const add = (name, via, at, extra = {}) => {
    const n = String(name || '').trim();
    if (!n) return;
    const k = n.toLowerCase();
    const cur = seen.get(k);
    if (!cur) seen.set(k, { name: n, via, lastAt: at || '', times: 1, ...extra });
    else { cur.times += 1; if (String(at || '') > String(cur.lastAt || '')) { cur.lastAt = at; Object.assign(cur, extra); } }
  };
  const main = vendorsOut(p).find((v) => v.main);
  if (main) add(main.name, 'main', '', { supplierId: main.supplierId, price: main.price, times: 0 });
  for (const po of col('purchaseOrders')) {
    const line = (po.lines || po.items || []).find((l) => l.productId === p.id);
    if (line) add(po.supplierName || findById('suppliers', po.supplierId)?.name, 'purchase order', po.poDate || po.createdAt, { supplierId: po.supplierId || '', price: line.rate ?? line.unitPrice ?? line.price ?? null, ref: po.number || '' });
  }
  for (const m of col('stockMoves')) if (m.productId === p.id && m.type === 'in' && m.customer) add(m.customer, 'stock in', m.at, { price: m.unitCost ?? null, ref: m.ref || '' });
  return [...seen.values()].slice(0, 12);
}
export { BRANDING_DEFAULT };

export function buildProductBatch(rows, categories = col('categories'), products = col('products'), { partial = false } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return { error: 'Choose a CSV with at least one product row.' };
  if (rows.length > 200) return { error: 'A single import can contain at most 200 products.' };

  const additions = [];
  const failed = [];
  for (let i = 0; i < rows.length; i++) {
    const result = buildNewProduct(rows[i] || {}, categories, [...products, ...additions]);
    if (result.error && partial) { failed.push({ index: i, error: result.error, field: result.field || '' }); continue; }
    if (result.error) return { error: `Row ${i + 2}: ${result.error}` };
    additions.push(result.product);
  }
  return partial ? { products: additions, failed } : { products: additions };
}

function settingsPayload(s) {
  return {
    vendorPinSet: !!s.vendorPinHash,
    storeName: s.storeName,
    workspaceName: s.workspaceName || s.storeName,
    workspaceInitials: s.workspaceInitials || 'KP',
    brandColor: s.brandColor || '#6B1D2F',
    logoUrl: s.logoUrl || '',
    retailEnabled: s.retailEnabled !== false,
    publicWebUrl: s.publicWebUrl || '',
    businessDiscount: s.businessDiscount ?? 10,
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
    trackStock: s.trackStock !== false,
    productionTracking: s.productionTracking !== false,
    samplePickupDays: s.samplePickupDays ?? 15,
    sampleOverdueDays: s.sampleOverdueDays ?? 3,
    sampleLimit: Math.max(0, Math.floor(num(s.sampleLimit, 0))),
    customPriceLists: (Array.isArray(s.customPriceLists) ? s.customPriceLists : []).filter((l) => !isRetiredList(l.id)),
    dailySummary: !!s.dailySummary,
    dailySummaryTo: s.dailySummaryTo || '',
    combineVariantsForSlabs: s.combineVariantsForSlabs !== false,
    variantOptions: Array.isArray(s.variantOptions) ? s.variantOptions : [],
    brandingMethods: Array.isArray(s.brandingMethods) ? s.brandingMethods : [],
    bankDetails: s.bankDetails || '',
    upiId: s.upiId || '',
    upiName: s.upiName || '',
    upiIdNonGst: s.upiIdNonGst || '',
    upiNameNonGst: s.upiNameNonGst || '',
    paymentDueDays: s.paymentDueDays ?? 15,
    invoiceTerms: s.invoiceTerms || '',
    gstBillPrefix: s.gstBillPrefix || 'GST-',
    gstBillNextNumber: Math.max(1, Math.floor(num(s.gstBillNextNumber, 1))),
    nonGstBillPrefix: s.nonGstBillPrefix || 'BILL-',
    nonGstBillNextNumber: Math.max(1, Math.floor(num(s.nonGstBillNextNumber, 1))),
    watermarkPhotos: !!s.watermarkPhotos,
    clientMockups: !!s.clientMockups,
    designersSeeContact: !!s.designersSeeContact,
    requireTwoFactor: !!s.requireTwoFactor,
    smtpHost: s.smtpHost || '',
    smtpPort: s.smtpPort ?? 587,
    smtpUser: s.smtpUser || '',
    smtpFrom: s.smtpFrom || '',
    hasSmtpPass: Boolean(s.smtpPass),
  };
}

function categoriesWithCounts() {
  const products = col('products');
  return categoryTree().map(({ shown, ...c }) => ({
    ...c,
    itemCount: products.filter((p) => inCategory(p, c.id)).length,
    totalCount: products.filter(underCategory(c.id)).length, // with its sub-categories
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
  const managers = canSeeCosts(req.staff);
  res.json({
    me: { ...req.staff, canSeeCosts: managers },
    settings: settingsPayload(s),
    confirmedOrders: orders,
    leads: leadsFor(req),
    whatsapp: getRoot('whatsapp'),
    mockups: col('mockups'),
    payments: col('payments').map(invoiceOut),
    dispatches: col('dispatches').map(dispatchOut),
    samples: col('samples').map(sampleOut),
    suppliers: managers ? col('suppliers').map(supplierOut) : [],
    priceLists: allPriceLists(),
    purchaseOrders: managers ? col('purchaseOrders').map(poOut) : [],
    jobWork: managers ? col('jobWork').map(jobOut) : [],
    catalogueLinks: col('catalogueLinks').map(linkOut),
    discountRules: discountRules(),
    products: col('products').map((p) => workspaceProduct(p, managers)),
    giftBoxes: col('giftBoxes'),
    categories: categoriesWithCounts(),
    team: col('team').map(teamOut),
    ledger: ledgerPayload(),
    reports: managers ? buildReports() : { ...buildReports(), poSpend: null, estimatedMarginPct: null },
    leadOptions: { stages: LEAD_STAGES, sources: LEAD_SOURCES },
    roles: WORKSPACE_ROLES,
    limits: productLimits(),
  });
});

r.get('/reports/ledger', (_req, res) => res.json(ledgerPayload()));
r.get('/reports', (req, res) => {
  const managers = canSeeCosts(req.staff);
  const rep = buildReports(str(req.query.fy || '', 20));
  res.json(managers ? rep : { ...rep, poSpend: null, estimatedMarginPct: null, purchaseTaxSummary: null });
});

// ---- Confirmed Orders ----
r.get('/orders', optionalUser, (req, res) => res.json(confirmedOrdersList(req.user)));

r.patch('/orders/:id', (req, res) => {
  const { id } = req.params;
  if (id.startsWith('sc-')) {
    const sc = findById('showcases', id.slice(3));
    if (!sc) return res.status(404).json({ error: 'Confirmed FlowKase order not found' });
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
export const LEAD_STAGES = ['new', 'contacted', 'requirement', 'showcase', 'negotiation', 'won', 'lost'];
export const LEAD_SOURCES = ['whatsapp', 'website', 'indiamart', 'justdial', 'referral', 'exhibition', 'social', 'cold_call', 'import', 'other'];
const LEAD_TEMPS = ['hot', 'warm', 'cold'];
const LEGACY_STAGE = { quoted: 'showcase' };
const leadStage = (v, fb = 'new') => { const x = LEGACY_STAGE[v] || v; return LEAD_STAGES.includes(x) ? x : fb; };
const leadSource = (v) => {
  const x = String(v || '').toLowerCase();
  if (LEAD_SOURCES.includes(x)) return x;
  if (x.includes('whatsapp')) return 'whatsapp';
  if (x.includes('web') || x.includes('signup') || x.includes('showcase')) return 'website';
  if (x.includes('india')) return 'indiamart';
  if (x.includes('just')) return 'justdial';
  if (x.includes('insta') || x.includes('face')) return 'social';
  return x ? 'other' : 'other';
};
const isoOrEmpty = (v) => { if (!v) return ''; const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toISOString(); };
const staffName = (req) => req.staff?.name || req.user?.name || 'Team';
const staffId = (req) => req.staff?.teamId || req.staff?.id || '';
const leadNote = (lead, req, text) => [{ at: new Date().toISOString(), by: staffName(req), text: str(text, 400) }, ...(lead?.history || [])].slice(0, 60);

function leadFields(b, cur = {}) {
  const out = {};
  for (const [k, n] of [['name', 120], ['company', 120], ['phone', 30], ['email', 120], ['city', 80], ['requirement', 600], ['notes', 1000], ['followUpNote', 300], ['budget', 80]]) {
    if (b[k] != null) out[k] = str(b[k], n);
  }
  if (out.email) out.email = out.email.toLowerCase();
  if (b.stage != null) out.stage = leadStage(b.stage, cur.stage || 'new');
  if (b.source != null) out.source = leadSource(b.source);
  if (b.temperature != null) out.temperature = LEAD_TEMPS.includes(b.temperature) ? b.temperature : 'warm';
  if (b.value != null) out.value = Math.max(0, num(b.value, 0));
  if (b.qty != null) out.qty = Math.max(0, Math.floor(num(b.qty, 0)));
  if (b.ownerId != null) out.ownerId = str(b.ownerId, 60);
  if (b.nextFollowUp != null) out.nextFollowUp = isoOrEmpty(b.nextFollowUp);
  if (b.followUpKind != null) out.followUpKind = FOLLOW_UP_KINDS.includes(b.followUpKind) ? b.followUpKind : 'call';
  if (b.expectedDate != null) out.expectedDate = isoOrEmpty(b.expectedDate).slice(0, 10);
  if (b.lostReason != null) out.lostReason = LEAD_LOST_REASONS.some((x) => x.key === b.lostReason) ? b.lostReason : '';
  if (Array.isArray(b.tags)) out.tags = b.tags.map((x) => str(x, 40)).filter(Boolean).slice(0, 12);
  return out;
}

// Old leads used free-text sources and a 'quoted' stage; normalise them on the way out.
const leadOut = (l) => ({
  ...l,
  stage: leadStage(l.stage),
  source: leadSource(l.source),
  temperature: LEAD_TEMPS.includes(l.temperature) ? l.temperature : 'warm',
  sourceLabel: l.source,
});

const leadAct = (lead, req, a) => [{ id: code('LA'), at: new Date().toISOString(), by: staffName(req), byId: staffId(req), ...a }, ...(lead?.activities || [])].slice(0, 300);
const lostLabel = (k) => LEAD_LOST_REASONS.find((x) => x.key === k)?.label || '';

// A mobile already used by another lead or a customer (last 10 digits).
function mobileClash(mobile, excludeId = '') {
  const d = last10(mobile);
  if (d.length < 10) return { lead: null, customer: null };
  const lead = col('leads').find((l) => l.id !== excludeId && last10(l.phone) === d);
  const customer = col('customers').find((c) => last10(c.mobile) === d) || null;
  return { lead: lead ? { id: lead.id, name: lead.name } : null, customer: customer ? { id: customer.id, name: customer.name } : null };
}

// Designers see client contact details only when the owner allows it in settings.
const hideContact = (req) => req.staff?.role === 'Designer' && !getSettings().designersSeeContact;
const leadsFor = (req) => col('leads').map(leadOut).map((l) => (hideContact(req) ? { ...l, phone: '', email: '' } : l));
r.get('/leads', (req, res) => res.json(leadsFor(req)));
r.post('/leads', (req, res) => {
  const f = leadFields(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Lead contact name is required' });
  if (!f.phone && !f.email) return res.status(400).json({ error: 'Add a mobile or an email' });
  const row = insert('leads', {
    company: '', phone: '', email: '', city: '', requirement: '', notes: '', followUpNote: '', value: 0, tags: [],
    stage: 'new', source: 'other', temperature: 'warm', nextFollowUp: '',
    ownerId: staffId(req),
    ...f,
    lastContactAt: new Date().toISOString(),
    history: leadNote(null, req, 'Lead added'),
    activities: leadAct(null, req, { kind: 'created', body: '' }),
    attempts: 0,
  });
  logActivity('Lead added', row.name, row.company, row.company, staffName(req));
  res.json(leadOut(row));
});
r.patch('/leads/:id', (req, res) => {
  const cur = findById('leads', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Lead not found' });
  const f = leadFields(req.body || {}, cur);
  const notes = [];
  if (f.stage && f.stage !== leadStage(cur.stage)) notes.push(`Stage → ${f.stage}`);
  if (f.nextFollowUp !== undefined && f.nextFollowUp !== cur.nextFollowUp) notes.push(f.nextFollowUp ? `Follow-up set for ${f.nextFollowUp.slice(0, 10)}` : 'Follow-up cleared');
  if (req.body?.log) notes.push(str(req.body.log, 400));
  const patch = { ...f };
  let acts = cur.activities || [];
  if (f.stage && f.stage !== leadStage(cur.stage)) acts = leadAct({ activities: acts }, req, { kind: 'stage', from_stage: leadStage(cur.stage), to_stage: f.stage });
  if (f.ownerId !== undefined && f.ownerId !== (cur.ownerId || '')) {
    const who = col('team').find((m) => m.id === f.ownerId)?.name || 'nobody';
    acts = leadAct({ activities: acts }, req, { kind: 'assign', body: who });
  }
  if (f.stage === 'lost') {
    const note = str(req.body?.lostNote, 400);
    if (note) patch.notes = [cur.notes, `Lost: ${note}`].filter(Boolean).join('\n');
    if (f.lostReason) notes.push(`Lost — ${lostLabel(f.lostReason)}`);
    patch.nextFollowUp = '';
  }
  if (acts !== (cur.activities || [])) patch.activities = acts;
  if (notes.length) {
    patch.history = leadNote(cur, req, notes.join(' · '));
    patch.lastContactAt = new Date().toISOString();
  }
  if (f.stage === 'won' && !cur.wonAt) patch.wonAt = new Date().toISOString();
  if (f.stage === 'lost' && !cur.lostAt) patch.lostAt = new Date().toISOString();
  res.json(leadOut(update('leads', cur.id, patch)));
});
// Done with today's call: logs it, clears or moves the follow-up.
r.post('/leads/:id/follow-up-done', (req, res) => {
  const cur = findById('leads', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Lead not found' });
  const next = isoOrEmpty(req.body?.nextFollowUp);
  const note = str(req.body?.note, 400) || 'Follow-up done';
  const now = new Date().toISOString();
  const updated = update('leads', cur.id, {
    nextFollowUp: next,
    followUpKind: next ? (FOLLOW_UP_KINDS.includes(req.body?.nextKind) ? req.body.nextKind : 'call') : '',
    activities: leadAct(cur, req, { kind: 'followup', body: `${cur.followUpKind || 'call'} done — ${note}` }),
    followUpNote: next ? str(req.body?.nextNote, 300) : '',
    lastContactAt: now,
    followUpsDone: [{ at: now, by: staffId(req) }, ...(cur.followUpsDone || [])].slice(0, 100),
    history: leadNote(cur, req, `${note}${next ? ` · next ${next.slice(0, 10)}` : ''}`),
  });
  res.json(leadOut(updated));
});
r.get('/leads/meta', (_req, res) => res.json({ lostReasons: LEAD_LOST_REASONS, callOutcomes: CALL_OUTCOMES, activityKinds: ACTIVITY_KINDS, followUpKinds: FOLLOW_UP_KINDS }));
r.get('/leads/check-mobile', (req, res) => res.json(mobileClash(req.query.mobile, str(req.query.exclude, 60))));
// "Log what happened": a call (with its outcome), WhatsApp, email, meeting, visit or a note.
r.post('/leads/:id/activity', (req, res) => {
  const cur = findById('leads', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Lead not found' });
  const kind = ACTIVITY_KINDS.includes(req.body?.kind) ? req.body.kind : 'call';
  const body = str(req.body?.body, 1000);
  if (kind === 'note' && !body) return res.status(400).json({ error: 'Write the note' });
  const outcome = kind === 'call' ? (CALL_OUTCOMES.some((o) => o.key === req.body?.outcome) ? req.body.outcome : 'connected') : '';
  const now = new Date().toISOString();
  const patch = { activities: leadAct(cur, req, { kind, outcome, body }) };
  if (kind !== 'note') patch.lastContactAt = now;
  if (kind === 'call') patch.attempts = num(cur.attempts, 0) + 1;
  res.json(leadOut(update('leads', cur.id, patch)));
});
r.delete('/leads/:id', (req, res) => res.json({ ok: remove('leads', req.params.id) }));
// Step 1 of an import: read an .xlsx / .csv and guess which column is which.
r.post('/leads/import/read', (req, res) => {
  ocrUpload.single('file')(req, res, (uploadErr) => {
    if (uploadErr) return res.status(400).json({ error: uploadErr.code === 'LIMIT_FILE_SIZE' ? 'This file is over 60 MB. Please split the PDF or send a smaller one.' : uploadErr.message || 'File upload failed.' });
    if (!req.file?.buffer) return res.status(400).json({ error: 'Choose an Excel (.xlsx) or CSV file.' });
    keepBuffer(req.file.buffer, req.file.originalname || 'enquiries.xlsx', { by: staffName(req), source: 'lead_import' });
    let rows;
    try { rows = readSheet(req.file.buffer, req.file.originalname || ''); } catch (e) { return res.status(400).json({ error: e.message || 'Could not read that file.' }); }
    rows = rows.filter((r) => r.some((c) => String(c).trim()));
    if (rows.length < 2) return res.status(400).json({ error: 'The sheet has no rows under the header.' });
    const headers = rows[0].map((h, i) => String(h).trim() || `Column ${i + 1}`);
    const body = rows.slice(1, 1001).map((r) => headers.map((_, i) => String(r[i] ?? '').trim()));
    res.json({ headers, rows: body, total: rows.length - 1, fields: LEAD_IMPORT_FIELDS.map(({ key, label }) => ({ key, label })), mapping: guessLeadColumns(headers) });
  });
});

// Step 2 (optional): check mapped rows before adding; each row's problem, duplicates included.
r.post('/leads/import/check', (req, res) => {
  const rows = Array.isArray(req.body?.leads) ? req.body.leads.slice(0, 1000) : [];
  const known = new Set(col('leads').map((l) => last10(l.phone)).filter(Boolean));
  const seen = new Set();
  const problems = rows.map((row) => {
    const p = leadRowProblem({ name: row.name || row.company, mobile: row.phone, email: row.email });
    if (p) return p;
    const d = last10(row.phone);
    if (d && known.has(d)) return 'Already a lead with this mobile';
    if (d && seen.has(d)) return 'Same mobile twice in this file';
    if (d) seen.add(d);
    return null;
  });
  res.json({ ok: problems.filter((p) => !p).length, problems });
});

r.post('/leads/import', (req, res) => {
  const rows = Array.isArray(req.body?.leads) ? req.body.leads : [];
  if (!rows.length) return res.status(400).json({ error: 'No rows to import.' });
  if (rows.length > 1000) return res.status(400).json({ error: 'Import at most 1,000 leads at a time.' });
  const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  const known = new Set(col('leads').map((l) => digits(l.phone)).filter(Boolean));
  let added = 0; let skipped = 0;
  for (const raw of rows) {
    const row = { ...raw };
    if (row.nextFollowUp != null) row.nextFollowUp = parseSheetDate(row.nextFollowUp) || '';
    if (row.value != null) row.value = Number(String(row.value).replace(/[^\d.]/g, '')) || 0;
    const f = leadFields({ source: 'import', ...row });
    if (!f.name && !f.company) { skipped += 1; continue; }
    const d = digits(f.phone);
    if (d && known.has(d)) { skipped += 1; continue; }
    if (d) known.add(d);
    insert('leads', {
      company: '', phone: '', email: '', city: '', requirement: '', notes: '', followUpNote: '', value: 0, tags: [],
      stage: 'new', temperature: 'warm', nextFollowUp: '', ownerId: '',
      ...f, name: f.name || f.company,
      lastContactAt: '', history: leadNote(null, req, 'Imported'),
    });
    added += 1;
  }
  logActivity('Leads imported', `${added} leads`, '', '', staffName(req));
  res.json({ added, skipped });
});
// Per team member: open leads, follow-ups due today / overdue, won this month.
r.get('/leads/overview', (_req, res) => {
  const now = new Date();
  const dayEnd = new Date(now); dayEnd.setHours(23, 59, 59, 999);
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const d30 = new Date(now.getTime() - 30 * dayMs);
  const leads = col('leads').map(leadOut);
  const people = [...col('team').map((m) => ({ id: m.id, name: m.name, role: m.role })), { id: '', name: 'Not assigned', role: '' }];
  res.json(people.map((p) => {
    const mine = leads.filter((l) => (l.ownerId || '') === p.id);
    const open = mine.filter((l) => !['won', 'lost'].includes(l.stage));
    const fu = open.filter((l) => l.nextFollowUp);
    return {
      ...p,
      open: open.length,
      openValue: open.reduce((a, l) => a + num(l.value, 0), 0),
      dueToday: fu.filter((l) => new Date(l.nextFollowUp) >= dayStart && new Date(l.nextFollowUp) <= dayEnd).length,
      overdue: fu.filter((l) => new Date(l.nextFollowUp) < dayStart).length,
      wonThisMonth: mine.filter((l) => l.stage === 'won' && new Date(l.wonAt || l.updatedAt || 0) >= monthStart).length,
      doneToday: mine.reduce((a, l) => a + (l.followUpsDone || []).filter((x) => new Date(x.at) >= dayStart).length, 0),
      newLeads: open.filter((l) => l.stage === 'new').length,
      won30: mine.filter((l) => l.stage === 'won' && new Date(l.wonAt || l.updatedAt || 0) >= d30).length,
      lost30: mine.filter((l) => l.stage === 'lost' && new Date(l.lostAt || l.updatedAt || 0) >= d30).length,
      winPct: (() => { const w = mine.filter((l) => l.stage === 'won' && new Date(l.wonAt || l.updatedAt || 0) >= d30).length; const lo = mine.filter((l) => l.stage === 'lost' && new Date(l.lostAt || l.updatedAt || 0) >= d30).length; return w + lo ? Math.round((w / (w + lo)) * 100) : null; })(),
    };
  }).filter((p) => p.id || p.open));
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

// ---- Payments & Invoices (Dual Series: With GST vs Without GST + Matching Stock Sync) ----
const round2 = (n) => Math.round(num(n, 0) * 100) / 100;
const dayMs = 86400e3;
const normTaxType = (v) => (['non_gst', 'without_gst', 'no_gst', 'nongst'].includes(String(v || '').toLowerCase()) ? 'non_gst' : 'gst');

function formatBillNo(prefix, seqNo) {
  const p = String(prefix || '').trim();
  const n = Math.max(1, Math.floor(Number(seqNo) || 1));
  return `${p}${String(n).padStart(4, '0')}`;
}

export function allocateInvoiceNumber(mode = 'gst') {
  if (mode === 'proforma') return code('PRO');
  const s = getSettings();
  const isNonGst = mode === 'non_gst';
  const prefix = isNonGst ? (s.nonGstBillPrefix || 'BILL-') : (s.gstBillPrefix || 'GST-');
  let seq = Math.max(1, Math.floor(num(isNonGst ? s.nonGstBillNextNumber : s.gstBillNextNumber, 1)));
  const used = new Set(col('payments').map((p) => String(p.invoiceNumber || '').toUpperCase()));
  let candidate = formatBillNo(prefix, seq);
  while (used.has(candidate.toUpperCase())) {
    seq += 1;
    candidate = formatBillNo(prefix, seq);
  }
  setSettings(isNonGst ? { nonGstBillNextNumber: seq + 1 } : { gstBillNextNumber: seq + 1 });
  return candidate;
}

// Older rows had only a status; a 'paid' one counts as fully received.
export function invoiceOut(inv) {
  const amount = round2(inv.amount);
  const receipts = Array.isArray(inv.receipts) ? inv.receipts : (inv.status === 'paid' ? [{ id: 'legacy', amount, method: inv.method || '', at: inv.updatedAt || inv.createdAt, ref: '' }] : []);
  const received = round2(receipts.reduce((a, x) => a + num(x.amount, 0), 0));
  const balance = round2(Math.max(0, amount - received));
  const cancelled = inv.status === 'cancelled';
  const payStatus = cancelled ? 'cancelled' : balance <= 0.004 ? 'paid' : received > 0 ? 'part' : 'unpaid';
  const due = inv.dueDate ? new Date(inv.dueDate) : null;
  const overdue = !cancelled && balance > 0 && due && due.getTime() < Date.now() - dayMs / 2;
  const kind = /proforma/i.test(inv.type || '') ? 'proforma' : 'tax';
  const billingMode = inv.billingMode === 'non_gst' || (kind === 'tax' && num(inv.taxAmount, 0) === 0 && /without|non[_ -]?gst/i.test(inv.type || '')) ? 'non_gst' : 'gst';
  return {
    ...inv,
    amount,
    receipts,
    received,
    balance,
    payStatus,
    overdue: !!overdue,
    kind,
    billingMode,
    items: Array.isArray(inv.items) ? inv.items : [],
    invoiceDate: inv.invoiceDate || inv.createdAt,
  };
}
function periodRange(q) {
  const now = new Date();
  const fyStart = (y) => new Date(y, 3, 1); // Indian financial year starts 1 April
  const curFy = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  switch (q.period) {
    case 'this_month': return [new Date(now.getFullYear(), now.getMonth(), 1), new Date(now.getFullYear(), now.getMonth() + 1, 1)];
    case 'last_month': return [new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 1)];
    case 'this_fy': return [fyStart(curFy), fyStart(curFy + 1)];
    case 'last_fy': return [fyStart(curFy - 1), fyStart(curFy)];
    case 'custom': {
      const f = q.from ? new Date(q.from) : new Date(0);
      const t = q.to ? new Date(new Date(q.to).getTime() + dayMs) : new Date(8.64e15);
      return [Number.isNaN(f.getTime()) ? new Date(0) : f, Number.isNaN(t.getTime()) ? new Date(8.64e15) : t];
    }
    default: return [new Date(0), new Date(8.64e15)];
  }
}
const inRange = (d, [f, t]) => { const x = new Date(d || 0); return x >= f && x < t; };

function invoiceReport(q = {}) {
  const range = periodRange(q);
  let invoices = col('payments').map(invoiceOut).filter((i) => inRange(i.invoiceDate, range));
  if (q.kind === 'proforma') invoices = invoices.filter((i) => i.kind === 'proforma');
  else if (q.kind === 'gst') invoices = invoices.filter((i) => i.kind === 'tax' && i.billingMode !== 'non_gst');
  else if (q.kind === 'non_gst') invoices = invoices.filter((i) => i.kind === 'tax' && i.billingMode === 'non_gst');
  else if (q.kind === 'tax') invoices = invoices.filter((i) => i.kind === 'tax');
  const all = invoices;
  if (q.status === 'not_paid') invoices = invoices.filter((i) => ['unpaid', 'part'].includes(i.payStatus));
  else if (q.status === 'overdue') invoices = invoices.filter((i) => i.overdue);
  else if (['part', 'unpaid', 'paid', 'cancelled'].includes(q.status)) invoices = invoices.filter((i) => i.payStatus === q.status);
  const receipts = col('payments').map(invoiceOut).flatMap((i) => i.receipts.map((r) => ({ ...r, invoiceId: i.id, invoiceNumber: i.invoiceNumber, clientName: i.clientName })))
    .filter((r) => inRange(r.at, range));
  const live = all.filter((i) => i.payStatus !== 'cancelled');
  const tax = live.filter((i) => i.kind === 'tax');
  const s = getSettings();
  return {
    invoices: invoices.sort((x, y) => new Date(y.invoiceDate) - new Date(x.invoiceDate)),
    receipts: receipts.sort((x, y) => new Date(y.at) - new Date(x.at)),
    series: {
      gstBillPrefix: s.gstBillPrefix || 'GST-',
      gstBillNextNumber: Math.max(1, Math.floor(num(s.gstBillNextNumber, 1))),
      nextGstBillNumber: formatBillNo(s.gstBillPrefix || 'GST-', Math.max(1, Math.floor(num(s.gstBillNextNumber, 1)))),
      nonGstBillPrefix: s.nonGstBillPrefix || 'BILL-',
      nonGstBillNextNumber: Math.max(1, Math.floor(num(s.nonGstBillNextNumber, 1))),
      nextNonGstBillNumber: formatBillNo(s.nonGstBillPrefix || 'BILL-', Math.max(1, Math.floor(num(s.nonGstBillNextNumber, 1)))),
    },
    summary: {
      invoiced: round2(tax.reduce((a, i) => a + i.amount, 0)), invoicedCount: tax.length,
      received: round2(receipts.reduce((a, r) => a + num(r.amount, 0), 0)), receivedCount: receipts.length,
      outstanding: round2(live.reduce((a, i) => a + i.balance, 0)), outstandingCount: live.filter((i) => i.balance > 0).length,
      overdue: round2(live.filter((i) => i.overdue).reduce((a, i) => a + i.balance, 0)), overdueCount: live.filter((i) => i.overdue).length,
    },
  };
}

r.get('/payments', (req, res) => res.json(req.query.period || req.query.kind || req.query.status ? invoiceReport(req.query) : col('payments').map(invoiceOut)));
r.get('/payments/report', (req, res) => res.json(invoiceReport(req.query)));
r.put('/invoice-series', requireManager, (req, res) => {
  const patch = {};
  if (req.body.gstBillPrefix != null) patch.gstBillPrefix = str(req.body.gstBillPrefix, 20) || 'GST-';
  if (req.body.gstBillNextNumber != null) {
    const n = Math.floor(num(req.body.gstBillNextNumber, 0));
    if (n < 1) return res.status(400).json({ error: 'With-GST starting bill number must be 1 or more.' });
    patch.gstBillNextNumber = n;
  }
  if (req.body.nonGstBillPrefix != null) patch.nonGstBillPrefix = str(req.body.nonGstBillPrefix, 20) || 'BILL-';
  if (req.body.nonGstBillNextNumber != null) {
    const n = Math.floor(num(req.body.nonGstBillNextNumber, 0));
    if (n < 1) return res.status(400).json({ error: 'Without-GST starting bill number must be 1 or more.' });
    patch.nonGstBillNextNumber = n;
  }
  const s = setSettings(patch);
  res.json({
    ok: true,
    gstBillPrefix: s.gstBillPrefix || 'GST-',
    gstBillNextNumber: s.gstBillNextNumber ?? 1,
    nextGstBillNumber: formatBillNo(s.gstBillPrefix || 'GST-', s.gstBillNextNumber ?? 1),
    nonGstBillPrefix: s.nonGstBillPrefix || 'BILL-',
    nonGstBillNextNumber: s.nonGstBillNextNumber ?? 1,
    nextNonGstBillNumber: formatBillNo(s.nonGstBillPrefix || 'BILL-', s.nonGstBillNextNumber ?? 1),
  });
});

// A signed link to the printable invoice (Print / Save PDF), safe to send to the client.
r.post('/payments/:id/print-link', async (req, res) => {
  const inv = findById('payments', req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  const { invoiceLinkToken } = await import('../lib/invoicePage.js');
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
  res.json({ url: `${base}/invoice/${inv.id}?t=${invoiceLinkToken(inv.id)}` });
});

r.post('/payments', async (req, res, next) => {
  try {
    const clientName = str(req.body.clientName, 120);
    if (!clientName) return res.status(400).json({ error: 'Client name is required' });
    const isProforma = /proforma/i.test(req.body.type || '');
    const billingMode = normTaxType(req.body.billingMode || (/without|non[_ -]?gst/i.test(req.body.type || '') ? 'non_gst' : 'gst'));
    const s = getSettings();
    const gstPct = billingMode === 'non_gst' ? 0 : Math.max(0, Math.min(40, num(req.body.gstPct, s.gstRate ?? 18)));
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const cleanItems = [];
    for (const it of rawItems.slice(0, 50)) {
      const qty = Math.floor(num(it.qty, 0));
      const unitPrice = round2(Math.max(0, num(it.unitPrice, 0)));
      const productId = str(it.productId, 80);
      const p = productId ? findById('products', productId) : null;
      if (productId && !p) return res.status(400).json({ error: 'One of the selected products does not exist.' });
      if (qty <= 0) return res.status(400).json({ error: 'Item quantity must be at least 1.' });
      const v = p ? variantById(p, str(it.variantId, 60)) : null;
      cleanItems.push({
        productId: p?.id || '',
        ...(v ? { variantId: v.id } : {}),
        name: str(it.name || (v ? `${p.name} — ${v.name}` : p?.name) || 'Item', 160),
        qty,
        unitPrice,
        total: round2(qty * unitPrice),
      });
    }

    const subtotal = cleanItems.length ? round2(cleanItems.reduce((a, x) => a + x.total, 0)) : round2(Math.max(0, num(req.body.amount, 0)));
    const taxAmount = billingMode === 'non_gst'
      ? 0
      : (cleanItems.length && req.body.taxAmount == null ? round2(subtotal * (gstPct / 100)) : round2(Math.max(0, num(req.body.taxAmount, 0))));
    const amount = cleanItems.length ? round2(subtotal + taxAmount) : round2(Math.max(0, num(req.body.amount, subtotal + taxAmount)));

    // Atomic deduction from With-GST or Without-GST stock for final bills with tracked products
    const trackedLines = !isProforma
      ? cleanItems.filter((x) => {
          if (!x.productId) return false;
          const p = findById('products', x.productId);
          return stockOn(p);
        }).map((x) => ({ productId: x.productId, variantId: x.variantId || '', name: x.name, qty: x.qty, taxType: billingMode }))
      : [];

    if (trackedLines.length) {
      try {
        await withTransaction(async (client) => {
          await atomicStockDelta(client, trackedLines, { bucket: billingMode });
        });
      } catch (err) {
        return res.status(err.status || 409).json({ error: err.message });
      }
      moveVariants(trackedLines, -1);
    }

    const customNo = str(req.body.invoiceNumber, 40);
    const invoiceDate = isoOrEmpty(req.body.invoiceDate) || new Date().toISOString();
    const dueDays = num(s.paymentDueDays, 15);
    const receipts = [];
    if (req.body.status === 'paid' && amount > 0) {
      receipts.push({ id: code('RC'), amount, method: str(req.body.method || 'UPI / Bank Transfer', 40), at: new Date().toISOString(), ref: '', by: staffName(req) });
    }
    const billType = isProforma ? 'Proforma' : (billingMode === 'non_gst' ? 'Without GST Bill' : 'Tax Invoice');
    const row = await runWithSerializedLock('invoice-seq', async () => {
      const invoiceNumber = customNo || allocateInvoiceNumber(isProforma ? 'proforma' : billingMode);
      return insert('payments', {
        invoiceNumber,
        billingMode,
        gstPct,
        items: cleanItems,
        subtotal,
        clientName,
        clientGstin: billingMode === 'non_gst' ? '' : str(req.body.clientGstin, 20).toUpperCase(),
        orderNumber: str(req.body.orderNumber, 40),
        amount,
        taxAmount,
        method: str(req.body.method || 'UPI / Bank Transfer', 40),
        type: billType,
        invoiceDate,
        dueDate: isoOrEmpty(req.body.dueDate) || new Date(new Date(invoiceDate).getTime() + dueDays * dayMs).toISOString(),
        status: 'active',
        stockDeducted: trackedLines.length > 0,
        receipts,
        notes: str(req.body.notes, 400),
      });
    });

    for (const line of trackedLines) {
      const p = findById('products', line.productId);
      if (!p) continue;
      insert('stockMoves', {
        item: p.name,
        productId: p.id,
        type: 'out',
        taxType: billingMode,
        delta: -line.qty,
        qty: line.qty,
        gstBalance: num(p.gstStock, 0),
        nonGstBalance: num(p.nonGstStock, 0),
        balance: num(p.stock, 0),
        ref: row.invoiceNumber,
        customer: clientName,
        by: staffName(req),
        reason: billingMode === 'non_gst' ? 'Without-GST Bill sale' : 'GST Bill sale',
        at: new Date().toISOString(),
      });
    }

    await upsertRowDirect('payments', row).catch(() => {});
    logActivity('Invoice created', `${row.invoiceNumber} (${billType})`, row.orderNumber, clientName, staffName(req));
    emitRealtime('workspace', 'payment:created', { id: row.id, invoiceNumber: row.invoiceNumber });
    if (row.showcaseSlug || row.showcaseId) {
      const scMatch = col('showcases').find((s) => s.id === row.showcaseId || s.slug === row.showcaseSlug);
      if (scMatch) {
        emitRealtime(`showcase:${scMatch.slug}`, 'showcase:updated', { showcase: publicShowcase(hydrateShowcase(scMatch, null)) });
        emitRealtime('workspace', 'showcase:updated', { id: scMatch.id, slug: scMatch.slug });
      }
    }
    res.json(invoiceOut(row));
  } catch (err) {
    next(err);
  }
});

// Record money received against an invoice (part payments allowed).
r.post('/payments/:id/receive', (req, res) => {
  const inv = findById('payments', req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  const cur = invoiceOut(inv);
  if (cur.payStatus === 'cancelled') return res.status(400).json({ error: 'This invoice is cancelled.' });
  const amount = round2(num(req.body.amount, 0));
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
  if (amount > cur.balance + 0.01) return res.status(400).json({ error: `Only ${cur.balance} is left to receive on this invoice.` });
  const receipt = { id: code('RC'), amount, method: str(req.body.method || 'UPI / Bank Transfer', 40), at: isoOrEmpty(req.body.date) || new Date().toISOString(), ref: str(req.body.ref, 80), note: str(req.body.note, 200), by: staffName(req) };
  const updated = update('payments', inv.id, { receipts: [...cur.receipts, receipt], status: 'active' });
  upsertRowDirect('payments', updated).catch(() => {});
  logActivity('Payment received', `${amount}`, inv.invoiceNumber, inv.clientName, staffName(req));
  res.json(invoiceOut(updated));
});

// Record payment against an order number (set off against unpaid invoices oldest first).
r.post('/payments/record-against-order', (req, res) => {
  const orderNumber = str(req.body.orderNumber, 60);
  const amount = round2(num(req.body.amount, 0));
  if (!orderNumber) return res.status(400).json({ error: 'Choose an order.' });
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
  const method = str(req.body.method || 'Bank transfer', 40);
  const at = isoOrEmpty(req.body.date) || new Date().toISOString();
  const ref = str(req.body.ref, 80);
  const note = str(req.body.note, 200);
  const matches = col('payments')
    .map(invoiceOut)
    .filter((inv) => inv.orderNumber && inv.orderNumber.toLowerCase() === orderNumber.toLowerCase() && inv.payStatus !== 'cancelled' && inv.balance > 0)
    .sort((a, b) => new Date(a.invoiceDate || a.createdAt || 0) - new Date(b.invoiceDate || b.createdAt || 0));

  if (!matches.length) {
    return res.status(404).json({ error: `No unpaid invoices found for ${orderNumber}. Create an invoice for that order first.` });
  }

  let left = amount;
  const updatedList = [];
  for (const inv of matches) {
    if (left <= 0.009) break;
    const apply = round2(Math.min(left, inv.balance));
    if (apply <= 0) continue;
    const receipt = { id: code('RC'), amount: apply, method, at, ref, note, by: staffName(req) };
    const updated = update('payments', inv.id, { receipts: [...inv.receipts, receipt], status: 'active' });
    upsertRowDirect('payments', updated).catch(() => {});
    updatedList.push(invoiceOut(updated));
    left = round2(left - apply);
  }
  logActivity('Order payment recorded', `${amount - left} (${orderNumber})`, ref || method, matches[0]?.clientName || orderNumber, staffName(req));
  res.json({ applied: round2(amount - left), unapplied: left, updated: updatedList });
});

// Match pasted bank statement lines against unpaid invoices by amount / UTR / client name.
r.post('/payments/bank-match', (req, res) => {
  const raw = str(req.body.statementText || '', 12000);
  if (!raw) return res.status(400).json({ error: 'Paste bank statement rows (date, narration/UTR, credit amount) to match.' });
  const open = col('payments').map(invoiceOut).filter((inv) => inv.payStatus !== 'cancelled' && inv.balance > 0);
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 100);
  const suggestions = lines.map((line, idx) => {
    const nums = [...line.matchAll(/(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d{1,2})?)/gi)]
      .map((m) => Number(String(m[1]).replace(/,/g, '')))
      .filter((n) => Number.isFinite(n) && n >= 10);
    const amount = nums.length ? nums[nums.length - 1] : 0;
    const utrMatch = line.match(/\b([A-Z0-9]{10,22})\b/i);
    const ref = utrMatch ? utrMatch[1] : '';
    const lower = line.toLowerCase();
    const candidates = open.filter((inv) => {
      const exactBal = amount > 0 && Math.abs(inv.balance - amount) < 1;
      const exactTotal = amount > 0 && Math.abs(inv.amount - amount) < 1;
      const nameHit = inv.clientName && lower.includes(inv.clientName.toLowerCase().split(' ')[0]);
      const invHit = inv.invoiceNumber && lower.includes(inv.invoiceNumber.toLowerCase());
      return invHit || exactBal || exactTotal || (nameHit && amount > 0);
    }).slice(0, 3);
    return {
      lineNumber: idx + 1,
      raw: line,
      detectedAmount: amount,
      detectedRef: ref,
      matches: candidates.map((c) => ({ id: c.id, invoiceNumber: c.invoiceNumber, clientName: c.clientName, orderNumber: c.orderNumber, balance: c.balance, total: c.amount })),
    };
  });
  res.json({ rows: suggestions, openCount: open.length });
});
r.patch('/payments/:id', async (req, res, next) => {
  try {
    const inv = findById('payments', req.params.id);
    if (!inv) return res.status(404).json({ error: 'Payment not found' });
    const patch = {};
    if (req.body.status === 'cancelled') {
      patch.status = 'cancelled';
      if (inv.stockDeducted && !inv.stockRestored && Array.isArray(inv.items)) {
        const mode = inv.billingMode === 'non_gst' ? 'non_gst' : 'gst';
        for (const it of inv.items) {
          if (!it.productId || !(num(it.qty, 0) > 0)) continue;
          const p = findById('products', it.productId);
          if (!p || !p.trackStock) continue;
          const q = Math.floor(num(it.qty, 0));
          const curGst = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
          const curNonGst = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
          const nextGst = mode === 'gst' ? curGst + q : curGst;
          const nextNonGst = mode === 'non_gst' ? curNonGst + q : curNonGst;
          const nextStock = nextGst + nextNonGst;
          const updProd = update('products', p.id, { gstStock: nextGst, nonGstStock: nextNonGst, stock: nextStock });
          await upsertRowDirect('products', updProd).catch(() => {});
          insert('stockMoves', {
            item: p.name,
            productId: p.id,
            type: 'in',
            taxType: mode,
            delta: q,
            qty: q,
            gstBalance: nextGst,
            nonGstBalance: nextNonGst,
            balance: nextStock,
            ref: inv.invoiceNumber,
            customer: inv.clientName || '',
            by: staffName(req),
            reason: 'Bill cancelled — stock restored',
            at: new Date().toISOString(),
          });
        }
        moveVariants(inv.items, 1);
        patch.stockRestored = true;
      }
    } else if (req.body.status === 'active') patch.status = 'active';
    else if (req.body.status === 'paid') {
      // Mark fully paid: records the remaining balance as one receipt.
      const cur = invoiceOut(inv);
      if (cur.balance > 0) patch.receipts = [...cur.receipts, { id: code('RC'), amount: cur.balance, method: str(req.body.method || inv.method || 'UPI / Bank Transfer', 40), at: new Date().toISOString(), ref: '', by: staffName(req) }];
      patch.status = 'active';
    }
    if (req.body.dueDate != null) patch.dueDate = isoOrEmpty(req.body.dueDate);
    if (req.body.notes != null) patch.notes = str(req.body.notes, 400);
    const updated = update('payments', inv.id, patch);
    await upsertRowDirect('payments', updated).catch(() => {});
    res.json(invoiceOut(updated));
  } catch (err) {
    next(err);
  }
});
// Excel-friendly CSV files for Tally / Zoho: all invoices, Zoho import columns, Tally sales vouchers, payments.
r.get('/payments/export', (req, res) => {
  const rep = invoiceReport(req.query);
  const csv = (rows) => rows.map((r) => r.map((v) => {
    const t = String(v ?? '');
    return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t;
  }).join(',')).join('\n');
  const d = (x) => (x ? new Date(x).toISOString().slice(0, 10) : '');
  const tax = rep.invoices.filter((i) => i.kind === 'tax' && i.payStatus !== 'cancelled');
  const s = getSettings();
  res.json({ files: [
    { name: 'invoices.csv', csv: csv([['Invoice', 'Type', 'Date', 'Due', 'Client', 'GSTIN', 'Order', 'Amount', 'Received', 'Balance', 'Status'],
      ...rep.invoices.map((i) => [i.invoiceNumber, i.type, d(i.invoiceDate), d(i.dueDate), i.clientName, i.clientGstin || '', i.orderNumber, i.amount, i.received, i.balance, i.overdue ? 'overdue' : i.payStatus])]) },
    { name: 'zoho-books-invoices.csv', csv: csv([['Invoice Number', 'Invoice Date', 'Due Date', 'Customer Name', 'GST Identification Number (GSTIN)', 'Place of Supply', 'Item Name', 'Item Price', 'Quantity', 'Item Tax %', 'Invoice Status'],
      ...tax.map((i) => [i.invoiceNumber, d(i.invoiceDate), d(i.dueDate), i.clientName, i.clientGstin || '', '', `Order ${i.orderNumber || i.invoiceNumber}`, round2(i.amount - num(i.taxAmount, 0)), 1, s.gstRate ?? 18, i.payStatus === 'paid' ? 'Closed' : 'Open'])]) },
    { name: 'tally-sales-vouchers.csv', csv: csv([['Voucher Date', 'Voucher Type', 'Voucher Number', 'Party Ledger', 'Party GSTIN', 'Sales Ledger', 'Taxable Value', 'Tax Amount', 'Total', 'Narration'],
      ...tax.map((i) => [d(i.invoiceDate), 'Sales', i.invoiceNumber, i.clientName, i.clientGstin || '', 'Sales', round2(i.amount - num(i.taxAmount, 0)), round2(i.taxAmount), i.amount, i.orderNumber ? `Order ${i.orderNumber}` : ''])]) },
    { name: 'payments-received.csv', csv: csv([['Date', 'Invoice', 'Client', 'Amount', 'Method', 'Reference'],
      ...rep.receipts.map((r) => [d(r.at), r.invoiceNumber, r.clientName, r.amount, r.method, r.ref || ''])]) },
  ] });
});

// ---- Dispatch ----
const DISPATCH_STATUS = ['packed', 'shipped', 'delivered', 'cancelled'];
const dispatchStatus = (v) => (v === 'dispatched' ? 'shipped' : DISPATCH_STATUS.includes(v) ? v : 'packed');
const dispatchOut = (d) => ({ ...d, status: dispatchStatus(d.status) });
// Keeps the order's dispatched quantity in step with its (non-cancelled) dispatches.
function syncOrderDispatch(orderRef) {
  if (!orderRef) return;
  const ds = col('dispatches').filter((d) => d.orderRef === orderRef && dispatchStatus(d.status) !== 'cancelled');
  const qty = ds.reduce((a, d) => a + num(d.qtyDispatched, 0), 0);
  const allDelivered = ds.length > 0 && ds.every((d) => dispatchStatus(d.status) === 'delivered');
  if (orderRef.startsWith('sc-')) {
    const sc = findById('showcases', orderRef.slice(3));
    if (sc) {
      const total = (sc.shortlist || []).reduce((a, x) => a + num(x.qty, 0), 0);
      update('showcases', sc.id, { dispatchedQty: qty, dispatchStatus: qty <= 0 ? 'confirmed' : qty < total ? 'partly_dispatched' : allDelivered ? 'delivered' : 'dispatched' });
    }
  } else {
    const o = findById('orders', orderRef);
    if (o) {
      const total = (o.items || []).reduce((a, x) => a + num(x.qty, 0), 0);
      update('orders', o.id, { dispatchedQty: qty, ...(qty >= total && total > 0 ? { status: allDelivered ? 'delivered' : 'shipped' } : {}) });
    }
  }
}
r.get('/dispatches', (_req, res) => res.json(col('dispatches').map(dispatchOut)));
// Signed links to printable notes (dispatch note, box labels, sample note, PO, job-work challan).
r.post('/print-link', async (req, res) => {
  const kind = ['dispatch', 'labels', 'sample', 'po', 'jobwork'].includes(req.body.kind) ? req.body.kind : '';
  const coll = { dispatch: 'dispatches', labels: 'dispatches', sample: 'samples', po: 'purchaseOrders', jobwork: 'jobWork' }[kind];
  const id = str(req.body.id, 60);
  if (!coll || !findById(coll, id)) return res.status(404).json({ error: 'Not found' });
  const { noteLinkToken } = await import('../lib/notePages.js');
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
  const q = new URLSearchParams({ t: noteLinkToken(kind, id) });
  if (kind === 'labels') {
    q.set('size', ['4x6', 'a4'].includes(req.body.size) ? req.body.size : '4x6');
    q.set('contents', ['all', 'box', 'none'].includes(req.body.contents) ? req.body.contents : 'all');
  }
  res.json({ url: `${base}/note/${kind}/${id}?${q}` });
});
r.post('/dispatches', (req, res) => {
  const clientName = str(req.body.clientName, 120);
  if (!clientName) return res.status(400).json({ error: 'Client name is required' });
  let items = Array.isArray(req.body.items) ? req.body.items.slice(0, 60).map((i) => ({ productId: str(i.productId, 60), ...(str(i.variantId, 60) ? { variantId: str(i.variantId, 60) } : {}), name: str(i.name, 160), qty: Math.max(0, Math.floor(num(i.qty, 0))) })).filter((i) => i.qty > 0) : [];
  // Dispatch from a confirmed order with nothing picked: send everything left (Showkase default).
  const orderRef = str(req.body.orderRef, 60);
  if (orderRef.startsWith('sc-') && !items.length && req.body.qtyDispatched == null) {
    const sc = findById('showcases', orderRef.slice(3));
    if (sc) {
      const sent = sentPerLine(sc.id, sc.shortlist || []);
      items = (sc.shortlist || []).map((l, i) => {
        const p = findById('products', l.productId);
        const v = variantById(p, l.variantId);
        return { productId: l.productId, ...(v ? { variantId: v.id } : {}), name: `${p?.name || ''}${v ? ` — ${v.name}` : ''}`, qty: Math.max(0, Math.floor(num(l.qty, 0)) - sent[i]) };
      }).filter((i) => i.qty > 0);
      if (!items.length) return res.status(400).json({ error: 'Everything on this order has already been sent.' });
    }
  }
  const warnings = items.map((i) => ({ i, p: i.productId ? findById('products', i.productId) : null }))
    .filter(({ i, p }) => stockOn(p) && num(p.stock, 0) < i.qty)
    .map(({ i, p }) => `${p.name}: only ${num(p.stock, 0)} in stock, sending ${i.qty}. Stock will show 0.`);
  const challanNumber = str(req.body.challanNumber || code('DC'), 40);
  // Order goods leave the shelf here. A direct bill made for the same order has taken them already.
  const order = orderRef.startsWith('sc-') ? findById('showcases', orderRef.slice(3)) : null;
  const billed = !!order && col('payments').some((p) => p.stockDeducted && !p.stockRestored && p.orderNumber && p.orderNumber === order.number);
  const stockTaken = order && !billed ? takeForDispatch(items, { ref: challanNumber, customer: clientName, by: staffName(req) }) : [];
  const row = insert('dispatches', {
    challanNumber,
    stockTaken,
    orderNumber: str(req.body.orderNumber, 40),
    orderRef: str(req.body.orderRef, 60),
    clientName,
    address: str(req.body.address || req.body.deliveryAddress, 400),
    contactName: str(req.body.contactName, 120),
    contactPhone: str(req.body.contactPhone, 30),
    vehicleNumber: str(req.body.vehicleNumber, 30).toUpperCase(),
    ewayBill: str(req.body.ewayBill, 30),
    reference: str(req.body.reference, 80),
    courier: str(req.body.courier || 'BlueDart Surface', 60),
    awb: str(req.body.awb, 60),
    trackingUrl: str(req.body.trackingUrl, 300),
    boxes: Math.max(1, num(req.body.boxes, 1)),
    weightKg: Math.max(0, num(req.body.weightKg, 0)),
    weight: str(req.body.weight, 30),
    expectedBy: str(req.body.expectedBy, 10),
    showToClient: req.body.showToClient !== false,
    items,
    qtyDispatched: items.length ? items.reduce((a, i) => a + i.qty, 0) : num(req.body.qtyDispatched, 0),
    status: dispatchStatus(req.body.status === 'dispatched' ? 'shipped' : req.body.status),
    shippedAt: ['shipped', 'dispatched'].includes(req.body.status) ? new Date().toISOString() : '',
    notes: str(req.body.notes, 400),
    by: staffName(req),
  });
  syncOrderDispatch(row.orderRef);
  logActivity('Dispatch created', `${row.qtyDispatched} pcs`, row.challanNumber, clientName, staffName(req));
  res.json({ ...dispatchOut(row), warnings });
});
r.patch('/dispatches/:id', (req, res) => {
  const cur = findById('dispatches', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Dispatch not found' });
  const patch = {};
  if (req.body.status) {
    patch.status = dispatchStatus(req.body.status);
    if (patch.status === 'shipped' && !cur.shippedAt) patch.shippedAt = new Date().toISOString();
    if (patch.status === 'delivered') {
      patch.deliveredAt = isoOrEmpty(req.body.deliveredOn) || new Date().toISOString();
      patch.receivedBy = str(req.body.receivedBy, 120);
    }
    if (patch.status === 'cancelled' && dispatchStatus(cur.status) === 'delivered') return res.status(400).json({ error: 'A delivered dispatch can\'t be cancelled.' });
    if (cur.status === 'cancelled' && patch.status !== 'cancelled') return res.status(400).json({ error: 'This dispatch is cancelled. Make a new one.' });
    if (patch.status === 'cancelled' && cur.status !== 'cancelled') {
      patch.cancelledAt = new Date().toISOString();
      putBack(cur.stockTaken, { ref: cur.challanNumber, customer: cur.clientName, by: staffName(req) });
      patch.stockTaken = [];
    }
  }
  for (const [k, n] of [['awb', 60], ['courier', 60], ['trackingUrl', 300], ['notes', 400], ['contactName', 120], ['contactPhone', 30], ['address', 400], ['ewayBill', 30], ['reference', 80], ['weight', 30], ['expectedBy', 10], ['vehicleNumber', 20]]) if (req.body[k] != null) patch[k] = str(req.body[k], n);
  if (typeof req.body.showToClient === 'boolean') patch.showToClient = req.body.showToClient;
  if (req.body.vehicleNumber != null) patch.vehicleNumber = str(req.body.vehicleNumber, 30).toUpperCase();
  const updated = update('dispatches', cur.id, patch);
  syncOrderDispatch(updated.orderRef);
  res.json(dispatchOut(updated));
});

// ---- Samples ----
const SAMPLE_STATUS = ['out', 'back', 'lost', 'kept'];
// Where a sample piece is right now, with a log of every move (who moved it, when, why).
export const SAMPLE_WHERE = { office: 'In our office', with_staff: 'With our team member', in_transit: 'On the way (courier)', with_client: 'With the client', with_vendor: 'With a supplier / job worker', other: 'Somewhere else' };
const sampleWhereDefault = (status) => (status === 'out' ? 'with_client' : status === 'back' ? 'office' : '');
// Codes like SMP-0007-1, SMP-0007-2 when the team doesn't type its own.
function nextSampleCodes(qty) {
  const used = new Set(col('samples').flatMap((x) => x.pieceCodes || []));
  let n = col('samples').length + 1;
  while ([...used].some((c) => c.startsWith(`SMP-${String(n).padStart(4, '0')}-`))) n += 1;
  const base = `SMP-${String(n).padStart(4, '0')}`;
  return Array.from({ length: Math.min(50, Math.max(1, qty)) }, (_, i) => `${base}-${i + 1}`);
}
function sampleOut(x) {
  const status = SAMPLE_STATUS.includes(x.status) ? x.status : x.status === 'returned' ? 'back' : 'out';
  const due = x.returnDue ? new Date(x.returnDue) : null;
  const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
  const endToday = new Date(startToday.getTime() + dayMs);
  const overdueDays = status === 'out' && due && due < startToday ? Math.floor((startToday - due) / dayMs) + 1 : 0;
  const ownerAfter = num(getSettings().sampleOverdueDays, 3);
  const where = x.where || sampleWhereDefault(status);
  return { ...x, status, where, whereLabel: SAMPLE_WHERE[where] || '', moves: x.moves || [], overdueDays, dueToday: status === 'out' && !!due && due >= startToday && due < endToday, escalate: overdueDays > ownerAfter };
}
r.get('/samples', (_req, res) => res.json(col('samples').map(sampleOut)));
// Scan or type a piece code: which sample it is, where it is and its history.
r.get('/samples/by-code/:code', (req, res) => {
  const want = str(req.params.code, 40).toLowerCase();
  const hit = col('samples').find((x) => (x.pieceCodes || []).some((c) => String(c).toLowerCase() === want));
  if (!hit) return res.status(404).json({ error: `No sample with code ${req.params.code}` });
  res.json(sampleOut(hit));
});
r.post('/samples', (req, res) => {
  const clientName = str(req.body.clientName, 120);
  const rawItems = Array.isArray(req.body.items) && req.body.items.length
    ? req.body.items
    : [{ productId: req.body.productId, productName: req.body.productName, qty: req.body.qty, pieceCodes: req.body.pieceCodes }];
  if (!clientName || !rawItems.some((it) => str(it.productName, 120))) {
    return res.status(400).json({ error: 'Client and at least one product are required' });
  }
  const days = num(req.body.days, num(getSettings().samplePickupDays, 15));
  const SAMPLE_KINDS = ['returnable', 'deposit', 'paid', 'credit', 'complimentary', 'branded'];
  const kind = SAMPLE_KINDS.includes(req.body.kind) ? req.body.kind : 'returnable';
  const returnable = kind === 'returnable' || kind === 'deposit';
  const givenBy = str(req.body.givenBy, 80) || staffName(req);
  const limit = Math.floor(num(getSettings().sampleLimit, 0));
  if (limit > 0 && returnable) {
    const phone = last10(str(req.body.phone, 30));
    const same = (x) => (req.body.customerId && x.customerId === req.body.customerId) || (phone.length === 10 && last10(x.phone || x.clientPhone || '') === phone) || String(x.clientName || '').toLowerCase() === clientName.toLowerCase();
    const out = col('samples').filter((x) => sampleOut(x).status === 'out' && same(x)).reduce((a, x) => a + num(x.qty, 1), 0);
    const more = rawItems.filter((it) => str(it.productName, 120)).reduce((a, it) => a + Math.max(1, num(it.qty, 1)), 0);
    if (out + more > limit && !(req.body.allowOverLimit === true && canSeeCosts(req.staff))) {
      return res.status(409).json({ error: `${clientName} already has ${out} sample${out === 1 ? '' : 's'}. The limit is ${limit} per client.${canSeeCosts(req.staff) ? '' : ' Ask a manager to allow more.'}`, overLimit: true, canAllow: canSeeCosts(req.staff) });
    }
  }
  const returnHow = returnable && ['we_collect', 'client_sends', 'courier'].includes(req.body.returnHow) ? req.body.returnHow : returnable ? 'we_collect' : '';

  const created = [];
  for (const it of rawItems.slice(0, 30)) {
    const productName = str(it.productName, 120);
    if (!productName) continue;
    const qty = Math.max(1, num(it.qty, 1));
    const typed = Array.isArray(it.pieceCodes) ? it.pieceCodes.map((x) => str(x, 40)).filter(Boolean).slice(0, 50) : [];
    const codes = typed.length ? typed : req.body.autoCodes === false ? [] : nextSampleCodes(qty);
    const row = insert('samples', {
      clientName,
      company: str(req.body.company, 120),
      phone: str(req.body.phone, 30),
      productId: str(it.productId, 60),
      productName,
      qty: Math.max(1, num(it.qty, codes.length || 1)),
      pieceCodes: codes,
      kind,
      returnHow,
      showcaseId: str(req.body.showcaseId, 60),
      customerId: str(req.body.customerId, 60),
      status: returnable ? 'out' : (kind === 'paid' || kind === 'credit' ? 'kept' : 'kept'),
      lentAt: new Date().toISOString(),
      returnDue: returnable ? (isoOrEmpty(req.body.returnDue) || new Date(Date.now() + days * dayMs).toISOString()) : '',
      givenBy,
      givenById: staffId(req),
      notes: str(req.body.notes, 300),
      where: 'with_client',
      whereNote: str(req.body.company, 120) || clientName,
      moves: [{ at: new Date().toISOString(), where: 'with_client', note: `Given to ${clientName}`, by: givenBy }],
    });
    logActivity('Sample given', productName, codes.join(' ') || `${row.qty} pcs`, clientName, givenBy);
    created.push(sampleOut(row));
  }
  res.json(created.length === 1 ? created[0] : { ...created[0], items: created, count: created.length });
});
r.patch('/samples/:id', (req, res) => {
  const cur = findById('samples', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Sample record not found' });
  const patch = {};
  if (req.body.status) {
    patch.status = req.body.status === 'returned' ? 'back' : SAMPLE_STATUS.includes(req.body.status) ? req.body.status : cur.status;
    if (patch.status !== 'out') patch.closedAt = new Date().toISOString();
  }
  if (req.body.notes != null) patch.notes = str(req.body.notes, 300);
  if (req.body.move && typeof req.body.move === 'object') {
    const where = str(req.body.move.where, 20);
    if (!SAMPLE_WHERE[where]) return res.status(400).json({ error: 'Pick where the sample is now.' });
    const note = str(req.body.move.note, 200);
    patch.where = where;
    patch.whereNote = note;
    patch.moves = [{ at: new Date().toISOString(), where, note, by: staffName(req) }, ...(cur.moves || [])].slice(0, 40);
  }
  if (req.body.collect && typeof req.body.collect === 'object') {
    if (cur.status !== 'out') return res.status(400).json({ error: 'This sample is already closed.' });
    const c = req.body.collect;
    const qty = Math.max(1, Math.floor(num(cur.qty, 1)));
    const back = Math.max(0, Math.floor(num(c.back, 0)));
    const lost = Math.max(0, Math.floor(num(c.lost, 0)));
    const kept = Math.max(0, Math.floor(num(c.kept, 0)));
    const damaged = Math.max(0, Math.floor(num(c.damaged, 0)));
    if (back + lost + kept !== qty) return res.status(400).json({ error: `Back, lost and kept must add up to ${qty}.` });
    if (damaged > back) return res.status(400).json({ error: 'Damaged pieces are counted inside the ones that came back.' });
    patch.collection = { back, lost, kept, damaged, collectedBy: str(c.collectedBy, 120) || staffName(req), on: isoOrEmpty(c.on) || new Date().toISOString(), note: str(c.note, 300) };
    patch.status = back === qty ? 'back' : lost === qty ? 'lost' : kept === qty ? 'kept' : back > 0 ? 'back' : lost >= kept ? 'lost' : 'kept';
    patch.closedAt = new Date().toISOString();
  }
  if (req.body.returnDue != null) {
    const reason = str(req.body.reason, 200);
    if (cur.returnDue && !reason) return res.status(400).json({ error: 'Say why the pickup date is moving.' });
    patch.returnDue = isoOrEmpty(req.body.returnDue);
    if (cur.returnDue) patch.dateChanges = [{ from: cur.returnDue, to: patch.returnDue, reason, by: staffName(req), at: new Date().toISOString() }, ...(cur.dateChanges || [])].slice(0, 20);
  }
  // Coming back means it is in the office again (unless the team just said otherwise).
  if (patch.status === 'back' && cur.status !== 'back' && !patch.where) {
    patch.where = 'office';
    patch.whereNote = '';
    patch.moves = [{ at: new Date().toISOString(), where: 'office', note: 'Came back', by: staffName(req) }, ...(cur.moves || [])].slice(0, 40);
  }
  const updated = update('samples', cur.id, patch);
  if (patch.moves && patch.where !== cur.where) logActivity('Sample moved', cur.productName, `${(cur.pieceCodes || []).join(' ')} → ${SAMPLE_WHERE[patch.where]}`, cur.clientName, staffName(req));
  if (patch.status && patch.status !== cur.status) logActivity(`Sample ${patch.status}`, cur.productName, (cur.pieceCodes || []).join(' '), cur.clientName, staffName(req));
  res.json(sampleOut(updated));
});

// ---- Categories ----
r.get('/categories', (_req, res) => res.json(categoriesWithCounts()));
r.post('/categories', (req, res) => {
  const name = str(req.body.name, 100);
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  const cats = col('categories');
  const under = cleanParent(req.body.parentId);
  if (under.error) return res.status(400).json({ error: under.error });
  // The same name is fine under another main category ("Steel" in Bottles and in Mugs).
  const sameName = cats.find((c) => String(c.name || '').trim().toLowerCase() === name.toLowerCase() && (c.parentId || '') === under.parentId);
  if (sameName) {
    // A hidden (switched off) category with this name comes back instead of failing.
    if (sameName.active === false) {
      const back = update('categories', sameName.id, { active: true });
      logActivity('Category turned back on', back.name, back.slug, '', staffName(req));
      return res.json({ ...back, itemCount: col('products').filter((p) => inCategory(p, back.id)).length, revived: true });
    }
    return res.status(409).json({ error: `"${sameName.name}" is already a category.` });
  }
  // Same web address but a different name (e.g. "Pens" and "Pen's"): give it its own address.
  const base = str(req.body.slug || slugify(name), 100) || `cat-${Date.now().toString(36)}`;
  let slug = base;
  for (let i = 2; cats.some((c) => c.slug === slug); i++) slug = `${base}-${i}`;
  const row = insert('categories', {
    name,
    slug,
    parentId: under.parentId,
    blurb: str(req.body.blurb, 200),
    image: str(req.body.image, 300),
    active: true,
    order: cats.length,
  });
  const productIds = Array.isArray(req.body.productIds) ? req.body.productIds.map((x) => str(x, 80)) : [];
  for (const pid of productIds) {
    const p = findById('products', pid);
    if (p) update('products', p.id, { categoryIds: normCatIds([...catIdsOf(p), row.id], p.categoryId || row.id, col('categories')), ...(p.categoryId ? {} : { categoryId: row.id }) });
  }
  logActivity('Category created', name, slug, '', staffName(req));
  res.json({ ...row, itemCount: productIds.length });
});
r.patch('/categories/:id', (req, res) => {
  const cur = findById('categories', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Category not found' });
  const patch = {};
  if (req.body.name != null) {
    patch.name = str(req.body.name, 100);
    if (!patch.name) return res.status(400).json({ error: 'Category name is required' });
  }
  if (req.body.parentId != null) {
    const under = cleanParent(req.body.parentId, cur.id);
    if (under.error) return res.status(400).json({ error: under.error });
    patch.parentId = under.parentId;
  }
  if (patch.name != null || patch.parentId != null) {
    const [n, p] = [String(patch.name ?? cur.name).toLowerCase(), patch.parentId ?? (cur.parentId || '')];
    if (col('categories').some((c) => c.id !== cur.id && String(c.name || '').toLowerCase() === n && (c.parentId || '') === p)) return res.status(409).json({ error: 'Another category has this name' });
  }
  if (req.body.blurb != null) patch.blurb = str(req.body.blurb, 200);
  if (req.body.image != null) patch.image = str(req.body.image, 300);
  if (req.body.active != null) patch.active = !!req.body.active;
  if (req.body.order != null) patch.order = Math.max(0, Math.floor(num(req.body.order, cur.order || 0)));
  const updated = update('categories', cur.id, patch);
  logActivity('Category updated', updated.name, updated.slug, '', staffName(req));
  res.json({ ...updated, itemCount: col('products').filter((p) => inCategory(p, cur.id)).length });
});
// Put products in this category or take them out. A product can be in many categories;
// one taken out of its main category moves to its next one (it is never left with none).
r.post('/categories/:id/products', (req, res) => {
  const cat = findById('categories', req.params.id);
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  const ids = (v) => (Array.isArray(v) ? v.map((x) => str(x, 80)).filter(Boolean) : []);
  const add = ids(req.body.add);
  const drop = ids(req.body.remove);
  const cats = col('categories');
  const problems = [];
  let added = 0; let removed = 0;
  for (const pid of add) {
    const p = findById('products', pid);
    if (!p || inCategory(p, cat.id)) continue;
    const next = normCatIds([...catIdsOf(p), cat.id], p.categoryId || cat.id, cats);
    update('products', p.id, { categoryIds: next, categoryId: p.categoryId || cat.id });
    added++;
  }
  for (const pid of drop) {
    const p = findById('products', pid);
    if (!p || !inCategory(p, cat.id)) continue;
    const rest = catIdsOf(p).filter((x) => x !== cat.id);
    if (!rest.length) { problems.push(`${p.name} is only in this category — add it to another one first.`); continue; }
    update('products', p.id, { categoryIds: rest, categoryId: rest[0] });
    removed++;
  }
  if (added || removed) logActivity('Category products changed', cat.name, `${added} added, ${removed} removed`, '', staffName(req));
  res.json({ ok: true, added, removed, problems, itemCount: col('products').filter((p) => inCategory(p, cat.id)).length });
});
r.delete('/categories/:id', (req, res) => {
  const cat = findById('categories', req.params.id);
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  const inside = col('products').filter((p) => inCategory(p, cat.id));
  const onlyHere = inside.filter((p) => catIdsOf(p).length === 1);
  const moveTo = str(req.query.moveTo, 80);
  const target = moveTo ? findById('categories', moveTo) : null;
  if (onlyHere.length && !target && req.query.force !== '1') {
    return res.status(409).json({ error: `${onlyHere.length} product${onlyHere.length === 1 ? ' is' : 's are'} only in this category. Pick a category to move ${onlyHere.length === 1 ? 'it' : 'them'} to.`, onlyHere: onlyHere.length });
  }
  for (const p of inside) {
    let rest = catIdsOf(p).filter((x) => x !== cat.id);
    if (!rest.length && target) rest = [target.id];
    update('products', p.id, { categoryIds: rest, categoryId: rest[0] || '' });
  }
  // Its sub-categories stay, one step up.
  for (const c of col('categories').filter((x) => x.parentId === cat.id)) update('categories', c.id, { parentId: cat.parentId || '' });
  logActivity('Category deleted', cat.name, `${inside.length} products updated`, '', staffName(req));
  res.json({ ok: remove('categories', cat.id), moved: onlyHere.length });
});

// ---- Products ----
r.post('/products', optionalUser, (req, res) => {
  if (!canSeeCosts(req.staff) && req.body) { delete req.body.supplierId; delete req.body.supplierPrice; delete req.body.vendors; }
  const body = { ...(req.body || {}) };
  const newCatName = str(body.newCategoryName, 80);
  if (newCatName) {
    const existing = col('categories').find((c) => c.name.toLowerCase() === newCatName.toLowerCase());
    if (existing) {
      body.categoryId = existing.id;
    } else {
      const slug = slugify(newCatName) || `cat-${Date.now().toString(36)}`;
      const createdCat = insert('categories', { name: newCatName, slug, active: true, order: col('categories').length + 1 });
      body.categoryId = createdCat.id;
    }
  }
  // The same form sent twice on a slow line: answer with the product that was already saved.
  const ref = str(body.clientRef, 80);
  const sent = ref && col('products').find((p) => p.clientRef === ref);
  if (sent) return res.json({ ...withMeta(sent, req.user), ...workspaceProduct(sent, canSeeCosts(req.staff)) });
  const result = buildNewProduct(body);
  if (result.error) return res.status(400).json(result);

  const fileId = findById('files', str(body.sourceFileId, 60))?.id || '';
  const product = insert('products', { ...result.product, ...(ref ? { clientRef: ref } : {}), ...(fileId ? { sourceFileId: fileId } : {}) });
  linkProducts(fileId, [product.id]);
  if (product.trackStock && product.gstStock > 0) {
    insert('stockMoves', {
      item: product.name,
      productId: product.id,
      type: 'in',
      taxType: 'gst',
      delta: product.gstStock,
      qty: product.gstStock,
      gstBalance: product.gstStock,
      nonGstBalance: product.nonGstStock,
      balance: product.stock,
      reason: 'Opening With-GST stock',
      ref: product.sku,
      by: req.user?.name || 'Workspace owner',
      at: new Date().toISOString(),
    });
  }
  if (product.trackStock && product.nonGstStock > 0) {
    insert('stockMoves', {
      item: product.name,
      productId: product.id,
      type: 'in',
      taxType: 'non_gst',
      delta: product.nonGstStock,
      qty: product.nonGstStock,
      gstBalance: product.gstStock,
      nonGstBalance: product.nonGstStock,
      balance: product.stock,
      reason: 'Opening Without-GST stock',
      ref: product.sku,
      by: req.user?.name || 'Workspace owner',
      at: new Date().toISOString(),
    });
  }
  logActivity('Product created', product.name, product.sku, '', staffName(req));
  res.status(201).json({ ...withMeta(product, req.user), ...workspaceProduct(product, canSeeCosts(req.staff)) });
});
r.post('/products/import', optionalUser, (req, res) => {
  if (!canSeeCosts(req.staff) && Array.isArray(req.body?.products)) for (const x of req.body.products) if (x) { delete x.supplierId; delete x.supplierPrice; delete x.vendors; }
  // partial: good rows are saved, the others come back with what is wrong in each.
  const partial = req.body?.partial === true;
  const result = buildProductBatch(req.body?.products, undefined, undefined, { partial });
  if (result.error) return res.status(400).json({ error: result.error });

  const fileId = findById('files', str(req.body?.sourceFileId, 60))?.id || '';
  const created = result.products.map((product) => insert('products', { ...product, ...(fileId ? { sourceFileId: fileId } : {}) }));
  linkProducts(fileId, created.map((p) => p.id));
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
  res.status(201).json({ products: created.map((product) => withMeta(product, req.user)), count: created.length, ...(partial ? { failed: result.failed } : {}) });
});

r.put('/products/bulk', optionalUser, (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ error: 'Send at least one product row to save.' });
  if (rows.length > 250) return res.status(400).json({ error: 'A single sheet save can update at most 250 products.' });

  const managers = canSeeCosts(req.staff);
  const categories = col('categories');
  const existing = col('products');
  const updatedList = [];
  const createdList = [];
  const actor = req.staff?.name || req.user?.name || 'Workspace owner';

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const line = i + 1;
    const name = str(row.name, 160);
    if (!name) return res.status(400).json({ error: `Row ${line}: Product name is required.` });

    const id = str(row.id, 80);
    if (!id) {
      const catId = str(row.categoryId, 80) || categories.find((c) => c.active !== false)?.id || '';
      const minQty = Math.max(1, Math.floor(num(row.minQty, 1)));
      const price = Math.max(0, num(row.basePrice ?? row.price, 0));
      const newRes = buildNewProduct({
        name,
        categoryId: catId,
        sku: str(row.sku, 60),
        short: str(row.short, 240),
        unitLabel: str(row.unitLabel, 20) || 'pcs',
        stock: Math.max(0, Math.floor(num(row.stock, 0))),
        lowStock: Math.max(0, Math.floor(num(row.lowStock, 0))),
        trackStock: row.trackStock !== false && num(row.stock, 0) > 0,
        active: row.active !== false,
        tiers: [{ min: minQty, price }],
      }, categories, [...existing, ...createdList.map((x) => x)]);
      if (newRes.error) return res.status(400).json({ error: `Row ${line}: ${newRes.error}` });
      const created = insert('products', newRes.product);
      createdList.push(created);
      continue;
    }

    const current = findById('products', id);
    if (!current) return res.status(404).json({ error: `Row ${line}: Product "${id}" was not found.` });
    const patch = { name };
    if (row.sku != null) {
      const nextSku = str(row.sku, 60);
      if (nextSku && existing.some((x) => x.id !== id && String(x.sku || '').toLowerCase() === nextSku.toLowerCase())) {
        return res.status(409).json({ error: `Row ${line}: SKU "${nextSku}" is already in use.` });
      }
      if (nextSku) patch.sku = nextSku;
    }
    if (row.categoryId != null) {
      if (!categories.some((c) => c.id === row.categoryId)) {
        return res.status(400).json({ error: `Row ${line}: Pick a valid category.` });
      }
      patch.categoryId = row.categoryId;
    }
    if (row.unitLabel != null && str(row.unitLabel, 20)) patch.unitLabel = str(row.unitLabel, 20);
    if (row.active != null) patch.active = !!row.active;
    if (row.lowStock != null) patch.lowStock = Math.max(0, Math.floor(num(row.lowStock, 0)));

    const minQty = row.minQty != null ? Math.max(1, Math.floor(num(row.minQty, 1))) : null;
    const basePrice = row.basePrice != null ? Math.max(0, num(row.basePrice, 0)) : null;
    if (minQty != null || basePrice != null) {
      const existingTiers = [...(current.tiers || [])].sort((a, b) => a.min - b.min);
      const restTiers = existingTiers.slice(1).filter((t) => t.min > (minQty ?? existingTiers[0]?.min ?? 1));
      const firstTier = {
        min: minQty ?? existingTiers[0]?.min ?? 1,
        price: basePrice ?? existingTiers[0]?.price ?? 0,
      };
      patch.tiers = [firstTier, ...restTiers];
      patch.quantities = patch.tiers.map((t) => t.min);
    }

    if (row.stock != null) {
      const nextStock = Math.max(0, Math.floor(num(row.stock, 0)));
      if (nextStock !== num(current.stock, 0)) {
        patch.stock = nextStock;
        patch.trackStock = true;
        insert('stockMoves', {
          item: name,
          productId: current.id,
          type: nextStock > num(current.stock, 0) ? 'in' : 'out',
          delta: nextStock - num(current.stock, 0),
          qty: Math.abs(nextStock - num(current.stock, 0)),
          balance: nextStock,
          reason: 'Sheet view update',
          ref: patch.sku || current.sku,
          by: actor,
          at: new Date().toISOString(),
        });
      }
    }

    const updated = update('products', id, patch);
    updatedList.push(updated);
  }

  logActivity('Sheet updated', `${updatedList.length} updated, ${createdList.length} added`, '', '', actor);
  emitRealtime('workspace', 'products:updated', { count: updatedList.length + createdList.length });
  res.json({
    ok: true,
    updatedCount: updatedList.length,
    createdCount: createdList.length,
    products: [...createdList, ...updatedList].map((p) => workspaceProduct(p, managers)),
  });
});

// ---- Product videos: sent once, shrunk on the server, only the small copy is kept ----
const jobOwner = (req) => String(req.staff?.id || req.user?.id || '');
r.get('/jobs/:id', (req, res) => {
  const j = jobFor(req.params.id, jobOwner(req));
  if (!j) return res.status(404).json({ error: 'This work was interrupted. Please add the file again.' });
  res.json(j);
});
r.post('/products/videos', (req, res) => {
  if (waitingIn('video') >= 5) return res.status(429).json({ error: 'Other videos are being prepared. Please try again in a minute.' });
  req.setTimeout?.(12 * 60e3);
  videoUpload(req, res, (err) => {
    if (err) {
      return res.status(400).json({ field: 'videos', error: err.code === 'LIMIT_FILE_SIZE' ? `This video is over ${productLimits().video.maxUploadMb} MB. Please send a shorter one.` : err.friendly ? err.message : 'The video did not arrive fully. Please try again.' });
    }
    if (!req.file) return res.status(400).json({ error: 'Choose a video file.', field: 'videos' });
    const { path: file, originalname } = req.file;
    const by = staffName(req);
    const job = startJob('video', jobOwner(req), (progress) => shrinkVideo(file, str(originalname, 160), by, progress));
    res.status(202).json({ jobId: job.id });
  });
});

// The product exactly as a client gets it, a hidden or draft one included, with the reasons clients can't see it.
r.get('/products/:id/customer-view', (req, res) => {
  const p = findById('products', req.params.id) || col('products').find((x) => x.slug === req.params.id);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
  const why = [];
  if (p.active === false) why.push('This product is a draft. Clients cannot open it until you make it Active.');
  else if (p.publicCatalogue === false) why.push('Hidden from the public catalogue. Only someone with its own link can open it.');
  if (!(num([...(p.tiers || [])].sort((a, b) => a.min - b.min)[0]?.price, 0) > 0)) why.push('No price is set. Clients see "Price on request".');
  if (!p.images?.length) why.push('No photo yet.');
  if (isHiddenWhenOut(p)) why.push('Out of stock and set to hide, so it is not in your links right now.');
  res.json({ product: withMeta(p, null), notes: why, linkUrl: `${base}/p/${encodeURIComponent(p.slug || p.id)}?view=${encodeURIComponent(noteLinkToken('product-view', p.id))}` });
});

r.post('/products/ocr-parse', (req, res, next) => {
  ocrUpload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({ error: uploadErr.code === 'LIMIT_FILE_SIZE' ? 'This file is over 60 MB. Please split the PDF or send a smaller one.' : uploadErr.message || 'File upload failed.' });
    }
    if (!req.file?.buffer) return res.status(400).json({ error: 'Upload a PDF or catalogue image (PNG, JPG, WEBP).' });
    const { buffer, originalname } = req.file;
    const categoryId = str(req.body?.categoryId, 80);
    const supplier = canSeeCosts(req.staff) ? findById('suppliers', str(req.body?.supplierId, 60)) : null;
    const by = staffName(req);
    const read = async () => {
      const kept = keepBuffer(buffer, originalname || 'catalogue.pdf', { by, source: 'catalogue_import', note: supplier?.name || '' });
      const result = await parseCatalogueUpload({ buffer, filename: originalname, categories: col('categories'), fallbackCategoryId: categoryId });
      if (result.error) return { error: result.error, fileUrl: kept.url };
      const have = new Map(col('products').map((p) => [String(p.name || '').trim().toLowerCase(), p.id]));
      return {
        ok: true,
        fileId: kept.id,
        fileUrl: kept.url,
        method: result.method,
        rawText: result.rawText,
        // Importing the same catalogue twice: say which ones are already there.
        items: result.items.map((i) => (have.has(i.name.toLowerCase()) ? { ...i, existingId: have.get(i.name.toLowerCase()) } : i)),
        count: result.items.length,
        pages: result.pages || 0,
        emptyPages: result.emptyPages || [],
        title: result.title || '',
        warning: result.warning || '',
        suggestedCategory: result.suggestedCategory || '',
        suggestedCategoryId: result.suggestedCategoryId || '',
      };
    };
    // A big catalogue takes minutes; the newer app asks for a job and never sits on one long request.
    if (req.query.job === '1') return res.status(202).json({ jobId: startJob('catalogue', jobOwner(req), read).id });
    try {
      const out = await read();
      res.status(out.error ? 400 : 200).json(out);
    } catch (err) {
      next(err);
    }
  });
});

// A page of an imported PDF, and a product photo marked on it by hand.
const importedFile = (id) => { const f = findById('files', str(id, 60)); return f?.source === 'catalogue_import' ? localFile(f.url) : ''; };
r.get('/products/catalogue-page', async (req, res, next) => {
  try {
    const file = importedFile(req.query.fileId);
    const page = Math.max(1, Math.min(500, Math.floor(num(req.query.page, 1))));
    const pic = file ? await cataloguePage(file, page) : '';
    if (!pic) return res.status(404).json({ error: 'This page could not be opened.' });
    res.set('Cache-Control', 'private, max-age=600').type('jpg').send(await fs.promises.readFile(pic));
  } catch (err) { next(err); }
});
r.post('/products/catalogue-crop', async (req, res, next) => {
  try {
    const file = importedFile(req.body?.fileId);
    const box = (Array.isArray(req.body?.box) ? req.body.box : []).map(Number);
    if (!file) return res.status(404).json({ error: 'This PDF is not here any more. Please add it again.' });
    if (box.length !== 4 || box.some((v) => !(v >= 0 && v <= 1))) return res.status(400).json({ error: 'Mark the product on the page first.' });
    const out = await catalogueCrop(file, Math.max(1, Math.floor(num(req.body.page, 1))), box);
    res.status(out.error ? 400 : 200).json(out);
  } catch (err) { next(err); }
});

// Product photos from a shared Google Drive file or folder.
r.post('/products/drive-photos', async (req, res, next) => {
  try {
    const out = await drivePhotos(req.body?.url, staffName(req));
    if (out.error) return res.status(400).json(out);
    res.json(out);
  } catch (err) { if (err?.name === 'TimeoutError') return res.status(504).json({ error: 'Google Drive did not answer. Please try again.' }); next(err); }
});

// ---- Files: everything uploaded, imported or sent by a client ----
r.get('/files', (req, res) => {
  // Supplier bills and price catalogues stay with managers; papers with prices or contacts stay away from the two narrow roles.
  const buying = /^(Supplier|Purchase order|Stock bill):/;
  const priced = /^(Client PO|Bill|Dispatch|Job work|WhatsApp|Lead|Enquiry):/;
  const cost = canSeeCosts(req.staff);
  const narrow = isLimited(req.staff);
  const allow = (f) => cost || (f.source !== 'catalogue_import' && !(f.used.length && f.used.every((u) => buying.test(u)))
    && (!narrow || (['image', 'design'].includes(f.kind) && f.source !== 'lead_import' && !f.used.some((u) => buying.test(u) || priced.test(u)))));
  const out = allFiles({ q: str(req.query.q, 80), kind: str(req.query.kind, 12), allow });
  // Supplier names stay with managers.
  if (!canSeeCosts(req.staff)) out.files = out.files.map((f) => ({ ...f, used: f.used.filter((u) => !buying.test(u)) }));
  res.json(out);
});

r.get('/gstin/:gstin', (req, res) => res.json(readGstin(req.params.gstin)));
r.get('/reports/insights', (req, res) => res.json(insights({ days: [30, 60, 90, 180].includes(Number(req.query.days)) ? Number(req.query.days) : 90 })));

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
    budgetPerBox: Math.max(0, num(req.body.budgetPerBox, 0)),
    maxItems: Math.max(0, Math.floor(num(req.body.maxItems, 0))),
    // Made from inside a client board: belongs to that client.
    ...(() => {
      const sc = req.body.showcaseId ? findById('showcases', str(req.body.showcaseId, 80)) : null;
      return sc ? { showcaseId: sc.id, clientName: sc.company || sc.clientName || '', customerId: sc.customerId || '' } : {};
    })(),
  });
  logActivity('Gift box created', name, `MOQ ${row.minQty}`);
  res.json(row);
});
r.patch('/gift-boxes/:id', (req, res) => {
  const updated = update('giftBoxes', req.params.id, {
    ...(req.body.active != null ? { active: !!req.body.active } : {}),
    ...(req.body.name ? { name: str(req.body.name, 140) } : {}),
    ...(Array.isArray(req.body.slots) ? { slots: req.body.slots } : {}),
    ...(req.body.budgetPerBox != null ? { budgetPerBox: Math.max(0, num(req.body.budgetPerBox, 0)) } : {}),
    ...(req.body.maxItems != null ? { maxItems: Math.max(0, Math.floor(num(req.body.maxItems, 0))) } : {}),
    ...(req.body.minQty != null ? { minQty: Math.max(1, Math.floor(num(req.body.minQty, 1))) } : {}),
    ...(req.body.basePackaging != null ? { basePackaging: Math.max(0, num(req.body.basePackaging, 0)) } : {}),
    ...(req.body.description != null ? { description: str(req.body.description, 500) } : {}),
    ...(req.body.tag != null ? { tag: str(req.body.tag, 40) } : {}),
    ...(Array.isArray(req.body.photos) ? { photos: req.body.photos.slice(0, 12) } : {}),
    ...(req.body.packagingProductId != null ? { packagingProductId: str(req.body.packagingProductId, 80) } : {}),
  });
  if (!updated) return res.status(404).json({ error: 'Gift box not found' });
  res.json(updated);
});
r.delete('/gift-boxes/:id', (req, res) => res.json({ ok: remove('giftBoxes', req.params.id) }));
// Send a gift box to one client: a personal link that already knows who they are, so the
// client only picks items and quantity (no name / phone form). The box can carry a name
// just for this client, e.g. "Diwali kit for Infosys".
r.post('/gift-boxes/:id/invite', (req, res) => {
  const box = findById('giftBoxes', req.params.id);
  if (!box) return res.status(404).json({ error: 'Gift box not found' });
  const b = req.body || {};
  const cust = b.customerId ? findById('customers', str(b.customerId, 60)) : null;
  const lead = !cust && b.leadId ? findById('leads', str(b.leadId, 60)) : null;
  const name = str(b.clientName, 120) || cust?.name || lead?.contactName || lead?.name || '';
  const phone = str(b.phone, 30) || cust?.mobile || lead?.phone || lead?.mobile || '';
  const company = str(b.company, 140) || cust?.company || lead?.company || '';
  if (!name && !company) return res.status(400).json({ error: 'Pick the client or type their name.' });
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const inv = insert('giftInvites', {
    token, boxId: box.id, boxName: box.name, title: str(b.title, 140), clientName: name, company, phone,
    email: str(b.email, 120) || cust?.email || lead?.email || '', customerId: cust?.id || '', leadId: lead?.id || '',
    qty: Math.max(0, Math.floor(num(b.qty, 0))), by: staffName(req), opened: 0,
  });
  const s = getSettings();
  const base = String(s.publicWebUrl || '').trim().replace(/\/+$/, '') || `${String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0]}://${req.get('host')}`;
  const url = `${base}/gift/${box.id}?i=${token}`;
  const shown = inv.title || box.name;
  const message = [`Hi ${name || company},`, `Build your *${shown}* here — pick an item for each part and the price updates as you go:`, url, `— ${s.workspaceName || s.storeName || ''}`].join('\n');
  const digits = String(phone).replace(/\D/g, '');
  const wa = digits.length >= 10 ? `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}?text=${encodeURIComponent(message)}` : `https://wa.me/?text=${encodeURIComponent(message)}`;
  logActivity('Gift box link sent', shown, inv.token, company || name, staffName(req));
  res.json({ ok: true, invite: inv, url, message, whatsappUrl: wa });
});
r.get('/gift-boxes/:id/invites', (req, res) => res.json(col('giftInvites').filter((x) => x.boxId === req.params.id)));
// Boxes clients built themselves from the public /gift/:id link (each also became a lead).
r.get('/gift-builds', (_req, res) => res.json([...col('giftBuilds')].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))));
r.patch('/gift-builds/:id', (req, res) => {
  const st = ['new', 'contacted', 'quoted', 'won', 'lost'].includes(req.body?.status) ? req.body.status : null;
  if (!st) return res.status(400).json({ error: 'Unknown status.' });
  const row = update('giftBuilds', req.params.id, { status: st });
  if (!row) return res.status(404).json({ error: 'Build not found' });
  res.json(row);
});

// ---- Search by Photo (visual hint & catalogue matching) ----
r.post('/photo-search', optionalUser, (req, res) => {
  const hint = str(req.body.query, 120).toLowerCase();
  const categoryId = str(req.body.categoryId, 60);
  const maxPrice = num(req.body.maxPrice, 0);
  let products = col('products').filter((p) => p.active !== false).map((p) => withMeta(p, req.user));
  if (categoryId) {
    products = products.filter(underCategory(categoryId));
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

// Search by photo, for real: a Python helper (services/photo_match.py) compares the photo with every
// product photo by shape, colour and detail, and reads any text on it (model numbers) with OCR.
// If Python or Pillow is missing, only the OCR text is used to search.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PHOTO_SCRIPT = path.join(HERE, '..', 'services', 'photo_match.py');
const PHOTO_CACHE = process.env.PHOTO_INDEX_FILE || path.join(HERE, '..', 'data', 'photo-index.json');
const SHARED_UPLOADS_DIR = path.join(HERE, '..', '..', 'website-backend', 'uploads');
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
export function localImagePath(src) {
  const s = String(src || '');
  const websiteOrigin = (process.env.WEBSITE_API_URL || 'https://konceptwebsite.piyushassudani.in').replace(/\/$/, '');
  const stripped = s.startsWith(`${websiteOrigin}/uploads/`) ? s.slice(websiteOrigin.length) : s;
  const m = stripped.match(/^\/uploads\/([\w.\-/]+)$/);
  if (m && !m[1].includes('..')) {
    for (const dir of [UPLOAD_DIR, SHARED_UPLOADS_DIR]) {
      const f = path.join(dir, m[1]);
      if (f.startsWith(dir) && fs.existsSync(f)) return f;
    }
  }
  if (/^https?:\/\//i.test(s)) return s;
  return '';
}
function runPhotoMatch(queryFile, products) {
  return new Promise((resolve) => {
    const child = execFile(process.env.PYTHON_BIN || 'python3', [PHOTO_SCRIPT, queryFile, PHOTO_CACHE], { timeout: 120e3, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return resolve({ error: err.code === 'ENOENT' ? 'Python is not installed on the server' : 'Photo matcher failed' });
      try { resolve(JSON.parse(stdout)); } catch { resolve({ error: 'Photo matcher failed' }); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(products));
  });
}
export const textScore = (text, p) => {
  const words = [...new Set(String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) || [])].slice(0, 60);
  if (!words.length) return 0;
  const hay = `${p.name} ${p.model || ''} ${p.sku || ''} ${(p.tags || []).join(' ')} ${p.category?.name || ''}`.toLowerCase();
  const hits = words.filter((w) => hay.includes(w)).length;
  return Math.min(1, hits / 3);
};
r.post('/photo-search/image', optionalUser, (req, res) => {
  photoUpload.single('file')(req, res, async (upErr) => {
    if (upErr) return res.status(400).json({ error: upErr.code === 'LIMIT_FILE_SIZE' ? 'Photo is over 8 MB.' : 'Could not read the photo.' });
    if (!req.file || !/^image\//.test(req.file.mimetype || '') && !/\.(jpe?g|png|webp|heic)$/i.test(req.file.originalname || '')) return res.status(400).json({ error: 'Choose a photo (JPG, PNG or WebP).' });
    const categoryId = str(req.body?.categoryId ?? req.query.categoryId, 60);
    const maxPrice = num(req.body?.maxPrice ?? req.query.maxPrice, 0);
    let products = col('products').filter((p) => p.active !== false).map((p) => withMeta(p, req.user));
    if (categoryId) products = products.filter(underCategory(categoryId));
    if (maxPrice > 0) products = products.filter((p) => num(p.lowestUnit, 0) <= maxPrice);
    const ext = (path.extname(req.file.originalname || '').toLowerCase().match(/^\.(jpe?g|png|webp)$/) || ['.jpg'])[0];
    const tmp = path.join(os.tmpdir(), `kp-photo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    await fs.promises.writeFile(tmp, req.file.buffer);
    try {
      const list = products.flatMap((p) => (p.images || []).slice(0, 3).map((img) => ({ id: p.id, image: localImagePath(img) })).filter((x) => x.image));
      const out = await runPhotoMatch(tmp, list);
      let text = out.text || '';
      if (out.error && !text) text = (await ocrImageBuffer(req.file.buffer, ext).catch(() => '')) || '';
      const look = new Map((out.matches || []).map((m) => [m.id, num(m.score, 0)]));
      const ranked = products.map((p) => {
        const lookScore = look.get(p.id) || 0;
        const words = textScore(text, p);
        return { p, lookScore, words, score: (out.error ? 0 : 0.8 * lookScore) + (out.error ? 1 : 0.35) * words };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 12);
      res.json({
        method: out.error ? 'text' : 'photo',
        note: out.error || '',
        text: String(text).slice(0, 300),
        results: ranked.map((x) => ({ ...x.p, matchPct: Math.round(Math.min(1, x.score) * 100), matchedBy: x.words >= 0.34 && x.lookScore < 0.5 ? 'text' : 'look' })),
      });
    } finally {
      fs.promises.unlink(tmp).catch(() => {});
    }
  });
});

// ---- Suppliers (vendors) ----
const VENDOR_TEXT = [['altPhone', 30], ['mapLink', 500], ['paymentTerms', 200], ['bankDetails', 400]];
r.get('/suppliers', requireManager, (_req, res) => res.json(col('suppliers').map(supplierOut)));
r.post('/suppliers', requireManager, (req, res) => {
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
    ...Object.fromEntries(VENDOR_TEXT.map(([k, n]) => [k, str(req.body[k], n)])),
    leadDays: Math.max(0, num(req.body.leadDays, 4)),
    categories: Array.isArray(req.body.categories) ? req.body.categories : [],
    marginPct: num(req.body.marginPct, 25),
  });
  logActivity('Supplier added', name, row.city, '', staffName(req));
  res.json(supplierOut(row));
});
r.patch('/suppliers/:id', requireManager, (req, res) => {
  const cur = findById('suppliers', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Supplier not found' });
  const b = req.body || {};
  const patch = {};
  if (b.name != null) { patch.name = str(b.name, 140); if (!patch.name) return res.status(400).json({ error: 'Supplier name is required' }); }
  for (const [k, n] of [['contactPerson', 100], ['phone', 30], ['supplies', 240], ['city', 80], ['email', 120], ['address', 300], ['notes', 400], ...VENDOR_TEXT]) if (b[k] != null) patch[k] = str(b[k], n);
  if (b.gstin != null) patch.gstin = str(b.gstin, 20).toUpperCase();
  if (b.leadDays != null) patch.leadDays = Math.max(0, num(b.leadDays, 4));
  if (b.marginPct != null) patch.marginPct = num(b.marginPct, 25);
  if (b.active != null) patch.active = !!b.active;
  const row = update('suppliers', cur.id, patch);
  // Products linked to this supplier: set or clear the link in one go.
  if (Array.isArray(b.productIds)) {
    const want = new Set(b.productIds.map((x) => str(x, 80)));
    for (const prod of col('products')) {
      if (want.has(prod.id) && prod.supplierId !== cur.id) update('products', prod.id, vendorPatch({ supplierId: cur.id }, prod));
      else if (!want.has(prod.id) && prod.supplierId === cur.id) update('products', prod.id, vendorPatch({ supplierId: '' }, prod));
    }
  }
  // Newer apps say only what changed: products to add this vendor to, or take it off.
  for (const [key, fn] of [['linkProducts', linkVendor], ['unlinkProducts', unlinkVendor]]) {
    for (const id of new Set((Array.isArray(b[key]) ? b[key] : []).slice(0, 2000).map((x) => str(x, 80)))) {
      const prod = findById('products', id);
      const change = prod && fn(prod, cur.id);
      if (change) update('products', prod.id, change);
    }
  }
  logActivity('Supplier updated', row.name, '', '', staffName(req));
  res.json(supplierOut(row));
});
// Ask a supplier on WhatsApp what they have, and note the answer.
r.post('/suppliers/:id/ask-stock', requireManager, async (req, res, next) => {
  try {
    const sup = findById('suppliers', req.params.id);
    if (!sup) return res.status(404).json({ error: 'Vendor not found' });
    const lines = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 60).map((i) => ({ p: findById('products', str(i?.productId, 80)), qty: Math.floor(num(i?.qty, 0)) })).filter((x) => x.p);
    const text = str(req.body?.text, 3000) || [`Hello ${sup.contactName || sup.name},`, 'Please tell me what you have in stock today:', ...lines.map((x, i) => `${i + 1}. ${x.p.name}${x.p.model ? ` (${x.p.model})` : ''}${x.qty > 0 ? ` — need ${x.qty}` : ''}`), `— ${getSettings().workspaceName || getSettings().storeName || ''}`].join('\n');
    if (!lines.length && !req.body?.text) return res.status(400).json({ error: 'Pick at least one product.' });
    const phone = cleanPhone(sup.whatsapp || sup.phone || '');
    if (phone.length < 10) return res.status(400).json({ error: `Add a WhatsApp number for ${sup.name} first.` });
    if (req.body?.preview === true) return res.json({ text, phone });
    const live = waWeb.getStatus().status === 'connected';
    const sent = live ? await waWeb.sendText(phone, text) : { success: false };
    if (live && !sent.success) return res.status(400).json({ error: sent.error || 'The message could not be sent.' });
    update('suppliers', sup.id, { stockAskedAt: new Date().toISOString() });
    logActivity('Stock asked', `${lines.length} products`, '', sup.name, staffName(req));
    res.json({ sent: live, text, phone, ...(live ? {} : { fallbackUrl: `https://wa.me/${phone}?text=${encodeURIComponent(text)}` }) });
  } catch (err) { next(err); }
});
r.post('/suppliers/:id/stock-answer', requireManager, (req, res) => {
  const sup = findById('suppliers', req.params.id);
  const p = findById('products', str(req.body?.productId, 80));
  if (!sup || !p) return res.status(404).json({ error: 'Vendor or product not found' });
  const pieces = Number(req.body?.pieces);
  if (!Number.isInteger(pieces) || pieces < 0) return res.status(400).json({ error: 'Enter how many pieces they have (0 for none).' });
  const answer = { id: code('SA'), productId: p.id, productName: p.name, pieces, note: str(req.body?.note, 200), at: isoOrEmpty(req.body?.date) || new Date().toISOString(), by: staffName(req) };
  res.json({ supplier: supplierOut(update('suppliers', sup.id, { stockAnswers: [answer, ...(sup.stockAnswers || [])].slice(0, 300) })), answer });
});
r.delete('/suppliers/:id', requireManager, (req, res) => {
  const cur = findById('suppliers', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Supplier not found' });
  let unlinked = 0;
  for (const prod of col('products')) { const change = unlinkVendor(prod, cur.id); if (change) { update('products', prod.id, change); unlinked++; } }
  remove('suppliers', cur.id);
  logActivity('Supplier deleted', cur.name, `${unlinked} products unlinked`, '', staffName(req));
  res.json({ ok: true, unlinked });
});
// A supplier with the products bought from them (main supplier, purchase orders, stock-in).
function supplierOut(sup) {
  const name = String(sup.name || '').trim().toLowerCase();
  const ids = new Set(col('products').filter((p) => vendorsOf(p).some((v) => v.supplierId === sup.id)).map((p) => p.id));
  const pos = col('purchaseOrders').filter((po) => (findById('suppliers', po.supplierId) ? po.supplierId === sup.id : String(po.supplierName || '').trim().toLowerCase() === name));
  for (const po of pos) for (const it of po.items || []) if (it.productId) ids.add(it.productId);
  for (const m of col('stockMoves')) if (m.productId && m.type === 'in' && String(m.customer || '').trim().toLowerCase() === name) ids.add(m.productId);
  const products = [...ids].map((id) => findById('products', id)).filter(Boolean).map((p) => ({ id: p.id, name: p.name, sku: p.sku || '', main: p.supplierId === sup.id, linked: false, price: null, ...(vendorLine(p, sup.id) || {}), ...(vendorLine(p, sup.id) ? { linked: true } : {}) }));
  const live = pos.map(poOut).filter((po) => po.status !== 'cancelled');
  const lastAt = live.map((po) => String(po.poDate || po.createdAt || '')).sort().at(-1) || '';
  return {
    ...sup, products, productCount: products.length,
    poCount: live.length, poOpen: live.filter((po) => po.pendingQty > 0 && po.status !== 'closed').length,
    poTotal: round2(live.reduce((a, po) => a + num(po.amount, 0), 0)), poToPay: round2(live.reduce((a, po) => a + num(po.balanceToPay, 0), 0)), lastPoAt: lastAt,
  };
}

// ---- Purchase Orders ----
r.get('/purchase-orders', requireManager, (_req, res) => res.json(col('purchaseOrders').map(poOut)));
r.post('/purchase-orders', requireManager, async (req, res, next) => {
  try {
    const supplier = req.body.supplierId ? findById('suppliers', str(req.body.supplierId, 60)) : supplierByName(req.body.supplierName);
    const supplierName = str(req.body.supplierName || supplier?.name, 140);
    if (!supplierName) return res.status(400).json({ error: 'Supplier is required' });
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  let subtotal = 0;
  let gstAmount = 0;
  const fallbackTaxType = normTaxType(req.body.taxType || 'gst');
  const cleanItems = items.map((it) => {
    const rawQty = Math.max(0, Math.floor(num(it.qty, 0)));
    const hasSplit = it.gstQty != null || it.nonGstQty != null;
    const gstQty = hasSplit ? Math.max(0, Math.floor(num(it.gstQty, 0))) : (fallbackTaxType === 'gst' ? rawQty : 0);
    const nonGstQty = hasSplit ? Math.max(0, Math.floor(num(it.nonGstQty, 0))) : (fallbackTaxType === 'non_gst' ? rawQty : 0);
    const qty = hasSplit ? (gstQty + nonGstQty || rawQty) : rawQty;
    const rate = num(it.rate, 0);
    const gstPct = gstQty > 0 ? num(it.gstPct, 18) : 0;
    const lineSub = qty * rate;
    const lineGst = (gstQty * rate) * (gstPct / 100);
    subtotal += lineSub;
    gstAmount += lineGst;
    return {
      productId: str(it.productId, 60),
      ...(str(it.variantId, 60) ? { variantId: str(it.variantId, 60) } : {}),
      itemName: str(it.itemName, 160),
      spec: str(it.spec, 160),
      qty,
      gstQty,
      nonGstQty,
      unit: str(it.unit || 'pcs', 20),
      rate,
      gstPct,
      total: Math.round(lineSub + lineGst),
    };
  });
  const total = cleanItems.length ? Math.round(subtotal + gstAmount) : num(req.body.amount, 0);
  const summary = cleanItems.length
    ? cleanItems.map((x) => `${x.itemName || 'Item'} · ${x.qty} ${x.unit}${x.gstQty && x.nonGstQty ? ` (${x.gstQty} GST + ${x.nonGstQty} Non-GST)` : ''}`).join(', ')
    : str(req.body.itemsSummary, 240);

  const row = insert('purchaseOrders', {
    number: str(req.body.number || code('PO'), 40),
    taxType: cleanItems.some((x) => x.gstQty > 0) && cleanItems.some((x) => x.nonGstQty > 0) ? 'mixed' : normTaxType(req.body.taxType || (gstAmount > 0 ? 'gst' : 'non_gst')),
    supplierId: supplier?.id || str(req.body.supplierId, 60),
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
// Goods in: raises product stock in With-GST or Without-GST bucket and writes a ledger line.
function creditStock({ productId, variantId = '', itemName, qty, taxType = 'gst', ref, customer, by, unitCost = null, reason = 'Purchase received' }) {
  const mode = normTaxType(taxType);
  const p = productId ? findById('products', productId) : null;
  let nextGst = mode === 'gst' ? qty : 0;
  let nextNonGst = mode === 'non_gst' ? qty : 0;
  let balance = qty;
  if (p) {
    const curGst = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const curNonGst = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    nextGst = mode === 'gst' ? curGst + qty : curGst;
    nextNonGst = mode === 'non_gst' ? curNonGst + qty : curNonGst;
    balance = nextGst + nextNonGst;
    const upd = update('products', p.id, { gstStock: nextGst, nonGstStock: nextNonGst, stock: balance, trackStock: true });
    if (variantId) moveVariants([{ productId: p.id, variantId, qty }], 1);
    upsertRowDirect('products', variantId ? findById('products', p.id) : upd).catch(() => {});
  }
  return insert('stockMoves', {
    item: itemName || p?.name || 'Item',
    productId: p?.id || '',
    type: 'in',
    taxType: mode,
    delta: qty,
    qty,
    gstBalance: nextGst,
    nonGstBalance: nextNonGst,
    balance,
    ...(unitCost != null ? { unitCost: num(unitCost, 0) } : {}),
    ref,
    customer,
    by,
    reason,
    at: new Date().toISOString(),
  });
}
function poOut(po) {
  const items = (po.items || []).map((it) => ({ ...it, receivedQty: Math.min(num(it.qty, 0), num(it.receivedQty, po.status === 'received' ? it.qty : 0)) }));
  const paid = round2((po.supplierPayments || []).reduce((a, x) => a + num(x.amount, 0), 0));
  const total = num(po.amount, 0);
  const ordered = items.reduce((a, i) => a + num(i.qty, 0), 0);
  const received = items.reduce((a, i) => a + num(i.receivedQty, 0), 0);
  const rejected = items.reduce((a, i) => a + num(i.rejectedQty, 0), 0);
  let status = po.status || 'open';
  if (!['closed', 'cancelled'].includes(status)) status = ordered > 0 && received + rejected >= ordered ? 'received' : received > 0 ? 'part_received' : status === 'received' ? 'received' : 'open';
  return { ...po, items, status, paid, balanceToPay: po.supplierPayments ? round2(Math.max(0, total - paid)) : num(po.balanceToPay, total), orderedQty: ordered, receivedQty: received, rejectedQty: rejected, pendingQty: Math.max(0, ordered - received - rejected) };
}
// Enter a delivery: "300 now, 200 later". Each line can only receive what is still pending.
r.post('/purchase-orders/:id/receive', requireManager, (req, res) => {
  const po = findById('purchaseOrders', req.params.id);
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  const cur = poOut(po);
  if (['closed', 'cancelled'].includes(cur.status)) return res.status(400).json({ error: 'This purchase order is closed.' });
  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const defaultMode = normTaxType(req.body.taxType || (po.taxType === 'non_gst' ? 'non_gst' : 'gst'));
  const items = cur.items.map((it) => ({ ...it }));
  const got = [];
  for (const l of lines) {
    const i = Math.floor(num(l.index, -1));
    const hasSplit = l.gstQty != null || l.nonGstQty != null;
    const gstQty = hasSplit ? Math.max(0, Math.floor(num(l.gstQty, 0))) : 0;
    const nonGstQty = hasSplit ? Math.max(0, Math.floor(num(l.nonGstQty, 0))) : 0;
    const q = hasSplit ? (gstQty + nonGstQty) : Math.floor(num(l.qty, 0));
    const rej = Math.max(0, Math.floor(num(l.rejected, 0)));
    if (!items[i] || q + rej <= 0 || q < 0) continue;
    const left = num(items[i].qty, 0) - num(items[i].receivedQty, 0) - num(items[i].rejectedQty, 0);
    if (q + rej > left) return res.status(400).json({ error: `${items[i].itemName || 'Line ' + (i + 1)}: only ${left} left to receive.` });
    items[i].receivedQty = num(items[i].receivedQty, 0) + q;
    const lineGst = hasSplit ? gstQty : ((items[i].gstQty && !items[i].nonGstQty) ? q : (items[i].nonGstQty && !items[i].gstQty) ? 0 : (defaultMode === 'gst' ? q : 0));
    const lineNonGst = hasSplit ? nonGstQty : Math.max(0, q - lineGst);
    items[i].receivedGstQty = num(items[i].receivedGstQty, 0) + lineGst;
    items[i].receivedNonGstQty = num(items[i].receivedNonGstQty, 0) + lineNonGst;
    if (rej) items[i].rejectedQty = num(items[i].rejectedQty, 0) + rej;
    got.push({ index: i, qty: q, gstQty: lineGst, nonGstQty: lineNonGst, rejected: rej, itemName: items[i].itemName, productId: items[i].productId, variantId: items[i].variantId || '' });
  }
  if (!got.length) return res.status(400).json({ error: 'Enter how many pieces came in.' });
  const at = isoOrEmpty(req.body.date) || new Date().toISOString();
  for (const g of got.filter((x) => x.qty > 0)) {
    if (g.gstQty > 0) creditStock({ productId: g.productId, variantId: g.variantId, itemName: g.itemName, qty: g.gstQty, taxType: 'gst', ref: po.number, customer: po.supplierName, by: staffName(req), reason: 'Purchase received (With GST)' });
    if (g.nonGstQty > 0) creditStock({ productId: g.productId, variantId: g.variantId, itemName: g.itemName, qty: g.nonGstQty, taxType: 'non_gst', ref: po.number, customer: po.supplierName, by: staffName(req), reason: 'Purchase received (Without GST)' });
  }
  const hasBoth = got.some((x) => x.gstQty > 0) && got.some((x) => x.nonGstQty > 0);
  const mode = hasBoth ? 'mixed' : (got.every((x) => x.nonGstQty > 0 && x.gstQty === 0) ? 'non_gst' : defaultMode);
  const updated = update('purchaseOrders', po.id, { taxType: mode, items, deliveries: [{ id: code('GRN'), at, taxType: mode, lines: got, billNumber: str(req.body.billNumber, 60), ...(/^(\/?(uploads|api\/uploads)\/|https:\/\/)/.test(String(req.body.billUrl || '')) ? { billUrl: str(req.body.billUrl, 500) } : {}), note: str(req.body.note, 300), by: staffName(req) }, ...(po.deliveries || [])].slice(0, 100) });
  const out = poOut(updated);
  update('purchaseOrders', po.id, { status: out.status });
  logActivity('Goods received', got.map((g) => `${g.qty} × ${g.itemName}`).join(', '), po.number, po.supplierName, staffName(req));
  emitRealtime('workspace', 'po:updated', { id: po.id, status: out.status });
  res.json({ ...out, status: out.status });
});
r.post('/purchase-orders/:id/pay', requireManager, (req, res) => {
  const po = findById('purchaseOrders', req.params.id);
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  const cur = poOut(po);
  const amount = round2(num(req.body.amount, 0));
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount paid.' });
  if (amount > cur.balanceToPay + 0.01) return res.status(400).json({ error: `Only ${cur.balanceToPay} is left to pay on this order.` });
  const pay = { id: code('SP'), amount, method: str(req.body.method || 'Bank transfer', 40), at: isoOrEmpty(req.body.date) || new Date().toISOString(), ref: str(req.body.ref, 80), by: staffName(req) };
  // Older POs tracked only a balance; keep what was already paid as an opening entry.
  const opening = !po.supplierPayments && num(po.balanceToPay, num(po.amount, 0)) < num(po.amount, 0)
    ? [{ id: 'opening', amount: round2(num(po.amount, 0) - num(po.balanceToPay, 0)), method: '', at: po.updatedAt || po.createdAt, ref: 'Paid earlier', by: '' }] : [];
  const updated = update('purchaseOrders', po.id, { supplierPayments: [...opening, ...(po.supplierPayments || []), pay] });
  const out = poOut(updated);
  update('purchaseOrders', po.id, { balanceToPay: out.balanceToPay });
  logActivity('Supplier paid', `${amount}`, po.number, po.supplierName, staffName(req));
  res.json(out);
});
r.patch('/purchase-orders/:id', requireManager, async (req, res, next) => {
  try {
    const po = findById('purchaseOrders', req.params.id);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const allowed = ['open', 'part_received', 'received', 'closed', 'cancelled'];
    const nextStatus = allowed.includes(req.body.status) ? req.body.status : po.status;
    // Close short / cancel keep a reason; Reopen brings a closed PO back.
    if (['closed', 'cancelled'].includes(req.body.status) || (req.body.status === 'open' && ['closed', 'cancelled'].includes(po.status))) {
      if (req.body.status === 'cancelled' && poOut(po).receivedQty > 0) return res.status(400).json({ error: 'Goods have come in on this PO — close it short instead.' });
      const u = update('purchaseOrders', po.id, { status: req.body.status, closeReason: req.body.status === 'open' ? '' : str(req.body.reason, 200), closedAt: req.body.status === 'open' ? '' : new Date().toISOString() });
      logActivity(req.body.status === 'open' ? 'PO reopened' : req.body.status === 'closed' ? 'PO closed short' : 'PO cancelled', str(req.body.reason, 200), po.number, po.supplierName, staffName(req));
      return res.json(poOut(u));
    }
    const shouldCreditStock = await atomicPoTransition(
      req.params.id,
      nextStatus,
      req.body.balanceToPay != null ? num(req.body.balanceToPay, 0) : null,
      po
    );

    // "Mark received" receives whatever is still pending on each line.
    let items = po.items || [];
    if (shouldCreditStock) {
      const cur = poOut({ ...po, status: 'open' });
      items = cur.items.map((it) => {
        const left = num(it.qty, 0) - num(it.receivedQty, 0);
        if (left > 0) creditStock({ productId: it.productId, variantId: it.variantId, itemName: it.itemName || po.itemsSummary, qty: left, taxType: po.taxType || 'gst', ref: po.number, customer: po.supplierName, by: staffName(req) });
        return { ...it, receivedQty: num(it.qty, 0) };
      });
      logActivity('PO received', po.itemsSummary || po.number, po.number, po.supplierName, staffName(req));
    }
    const updated = update('purchaseOrders', req.params.id, {
      status: nextStatus,
      items,
      ...(req.body.balanceToPay != null ? { balanceToPay: num(req.body.balanceToPay, 0) } : {}),
    });

    emitRealtime('workspace', 'po:updated', { id: updated.id, status: updated.status });
    res.json(poOut(updated));
  } catch (err) {
    next(err);
  }
});

// ---- Team ----
const roleOf = (v) => (/^production/i.test(String(v || '')) ? 'Production' : WORKSPACE_ROLES.find((r) => r.toLowerCase() === String(v || '').toLowerCase()) || 'Sales');
function ownerOrAdmin(req, res, next) {
  if (!['Owner', 'Admin'].includes(req.staff?.role)) return res.status(403).json({ error: 'Only the owner or an admin can change this.' });
  next();
}
const loginOf = (m) => col('users').find((u) => String(u.email || '').toLowerCase() === String(m.email || '').toLowerCase());
const teamOut = (m) => ({ ...m, loginPending: loginOf(m)?.emailVerified === false, role: roleOf(m.role), canSeeSupplierCost: ['Owner', 'Admin', 'Manager'].includes(roleOf(m.role)) });
r.get('/team', (_req, res) => res.json(col('team').map(teamOut)));
r.post('/team', ownerOrAdmin, (req, res) => {
  const name = str(req.body.name, 100);
  const email = str(req.body.email, 120).toLowerCase();
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Name and a valid email are required' });
  if (col('team').some((m) => String(m.email).toLowerCase() === email)) return res.status(409).json({ error: 'This email is already on the team.' });
  const role = roleOf(req.body.role);
  if (role === 'Owner' && req.staff?.role !== 'Owner') return res.status(403).json({ error: 'Only the owner can add another owner.' });
  const row = insert('team', {
    name,
    email,
    phone: str(req.body.phone, 30),
    whatsapp: str(req.body.whatsapp || req.body.phone, 30),
    role,
    active: true,
  });
  logActivity('Team member added', name, role, '', staffName(req));
  res.json(teamOut(row));
});
r.patch('/team/:id', ownerOrAdmin, (req, res) => {
  const cur = findById('team', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Team member not found' });
  const patch = {
    ...(req.body.role ? { role: roleOf(req.body.role) } : {}),
    ...(req.body.phone != null ? { phone: str(req.body.phone, 30) } : {}),
    ...(req.body.whatsapp != null ? { whatsapp: str(req.body.whatsapp, 30) } : {}),
    ...(req.body.name != null ? { name: str(req.body.name, 100) } : {}),
    ...(req.body.active != null ? { active: !!req.body.active } : {}),
  };
  const owners = col('team').filter((m) => roleOf(m.role) === 'Owner' && m.active !== false);
  const losingOwner = roleOf(cur.role) === 'Owner' && ((patch.role && patch.role !== 'Owner') || patch.active === false);
  if (losingOwner && owners.length <= 1 && !col('admins').some((a) => a.role === 'owner' && a.active !== false)) return res.status(400).json({ error: 'Keep at least one active owner.' });
  if ((patch.role === 'Owner' || roleOf(cur.role) === 'Owner') && req.staff?.role !== 'Owner') return res.status(403).json({ error: 'Only the owner can change an owner.' });
  if (req.body.approveLogin === true) {
    const login = loginOf(cur);
    if (login) { update('users', login.id, { emailVerified: true }); logActivity('Team login approved', cur.name, cur.email, '', staffName(req)); }
  }
  res.json(teamOut(update('team', cur.id, patch)));
});

// ---- Workspace Settings (all tabs + Retail ON/OFF) ----
r.put('/settings', ownerOrAdmin, (req, res) => {
  const patch = {};
  const strKeys = ['workspaceName', 'workspaceInitials', 'brandColor', 'logoUrl', 'publicWebUrl', 'storeName', 'contactPerson', 'whatsapp', 'email', 'gstin', 'address', 'country', 'currency', 'numberStyle', 'taxLabel', 'taxName', 'quoteTerms', 'bankDetails', 'upiId', 'upiName', 'upiIdNonGst', 'upiNameNonGst', 'invoiceTerms', 'gstBillPrefix', 'nonGstBillPrefix', 'smtpHost', 'smtpUser', 'smtpFrom'];
  for (const k of strKeys) {
    if (req.body[k] != null) patch[k] = str(req.body[k], k === 'quoteTerms' || k === 'bankDetails' || k === 'invoiceTerms' ? 1200 : 200);
  }
  if (req.body.smtpPass != null && !String(req.body.smtpPass).includes('••••')) {
    patch.smtpPass = str(req.body.smtpPass, 200);
  }
  if (req.body.dailySummaryTo != null) patch.dailySummaryTo = str(req.body.dailySummaryTo, 20).replace(/[^\d+]/g, '');
  if (patch.workspaceInitials) patch.workspaceInitials = patch.workspaceInitials.toUpperCase().slice(0, 4);
  if (patch.gstin) patch.gstin = patch.gstin.toUpperCase();

  for (const k of ['retailEnabled', 'cgstSgst', 'roundOff', 'trackStock', 'productionTracking', 'combineVariantsForSlabs', 'watermarkPhotos', 'clientMockups', 'designersSeeContact', 'requireTwoFactor', 'dailySummary']) {
    if (typeof req.body[k] === 'boolean') patch[k] = req.body[k];
  }
  for (const k of ['businessDiscount', 'gstRate', 'quoteValidityDays', 'samplePickupDays', 'sampleOverdueDays', 'sampleLimit', 'paymentDueDays', 'gstBillNextNumber', 'nonGstBillNextNumber', 'smtpPort']) {
    if (req.body[k] != null) patch[k] = num(req.body[k], 0);
  }
  if (patch.gstBillNextNumber != null) patch.gstBillNextNumber = Math.max(1, Math.floor(patch.gstBillNextNumber));
  if (patch.nonGstBillNextNumber != null) patch.nonGstBillNextNumber = Math.max(1, Math.floor(patch.nonGstBillNextNumber));
  if (Array.isArray(req.body.customPriceLists)) patch.customPriceLists = keepRetiredList(cleanCustomLists(req.body.customPriceLists));
  if (Array.isArray(req.body.variantOptions)) patch.variantOptions = req.body.variantOptions.slice(0, 20);
  if (Array.isArray(req.body.brandingMethods)) patch.brandingMethods = req.body.brandingMethods.map((x) => str(x, 60)).filter(Boolean).slice(0, 30);

  // Client money goes to these, so a wrong one is refused and every change is written down.
  const had = getSettings();
  for (const [k, what] of [['upiId', 'GST'], ['upiIdNonGst', 'without GST']]) {
    if (patch[k] == null || patch[k] === (had[k] || '')) continue;
    if (patch[k] && !isUpiId(patch[k])) return res.status(400).json({ error: `The UPI ID (${what}) doesn't look right. It should be like name@bank.` });
    logActivity('UPI ID changed', `${what}: ${patch[k] || 'removed'}`, '', '', staffName(req));
  }

  const s = setSettings(patch);
  res.json(settingsPayload(s));
});

// ---- RBAC Matrix, Error Tracker & Backup ----
r.get('/roles', ownerOrAdmin, async (_req, res, next) => {
  try {
    res.json(await getRolesMatrix());
  } catch (err) {
    next(err);
  }
});

r.get('/errors', ownerOrAdmin, async (_req, res, next) => {
  try {
    res.json(await getErrorLogs());
  } catch (err) {
    next(err);
  }
});

r.post('/backup', ownerOrAdmin, async (_req, res, next) => {
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const backupDir = process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups');
    const info = await runJsonBackup({ backupDir, serviceName: 'app-backend', getSnapshot });
    res.json({ ok: true, ...info, file: path.basename(info.file) });
  } catch (err) {
    next(err);
  }
});

// ---- Direct Inventory Add / Adjust (With GST vs Without GST stock) ----
r.post('/stock-moves', async (req, res, next) => {
  try {
    const productId = str(req.body.productId, 80);
    const p = findById('products', productId);
    if (!p) return res.status(404).json({ error: 'Select a valid product.' });
    const mode = req.body.mode === 'out' ? 'out' : 'in';
    const taxType = normTaxType(req.body.taxType || 'gst');
    const qty = Math.floor(num(req.body.qty, 0));
    if (!(qty > 0)) return res.status(400).json({ error: 'Enter a whole quantity of 1 or more.' });

    const curGst = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const curNonGst = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    if (mode === 'out') {
      if (taxType === 'gst' && qty > curGst) {
        return res.status(409).json({ error: `Only ${curGst} pcs left in With-GST stock for ${p.name}.` });
      }
      if (taxType === 'non_gst' && qty > curNonGst) {
        return res.status(409).json({ error: `Only ${curNonGst} pcs left in Without-GST stock for ${p.name}.` });
      }
    }

    const delta = mode === 'in' ? qty : -qty;
    const nextGst = taxType === 'gst' ? curGst + delta : curGst;
    const nextNonGst = taxType === 'non_gst' ? curNonGst + delta : curNonGst;
    const nextTotal = nextGst + nextNonGst;
    let updatedProduct = update('products', p.id, {
      gstStock: nextGst,
      nonGstStock: nextNonGst,
      stock: nextTotal,
      trackStock: true,
    });
    if (str(req.body.variantId, 60)) {
      moveVariants([{ productId: p.id, variantId: str(req.body.variantId, 60), qty }], mode === 'in' ? 1 : -1);
      updatedProduct = findById('products', p.id);
    }
    await upsertRowDirect('products', updatedProduct).catch(() => {});

    const supplierName = str(req.body.supplierName, 140);
    const billNo = str(req.body.billNo, 60);
    const reason = str(req.body.reason, 160) || (mode === 'in'
      ? (taxType === 'gst' ? 'Inventory added (With GST)' : 'Inventory added (Without GST)')
      : (taxType === 'gst' ? 'Inventory deducted (With GST)' : 'Inventory deducted (Without GST)'));
    const move = insert('stockMoves', {
      item: p.name,
      productId: p.id,
      type: mode,
      taxType,
      delta,
      qty,
      gstBalance: nextGst,
      nonGstBalance: nextNonGst,
      balance: nextTotal,
      ...(req.body.unitCost != null && req.body.unitCost !== '' ? { unitCost: round2(num(req.body.unitCost, 0)) } : {}),
      ref: billNo || p.sku,
      customer: supplierName,
      note: str(req.body.note, 300),
      ...(/^\/?(uploads|api\/uploads)\//.test(String(req.body.billUrl || '')) || /^https:\/\//.test(String(req.body.billUrl || '')) ? { billUrl: str(req.body.billUrl, 500) } : {}),
      reason,
      by: staffName(req),
      at: new Date().toISOString(),
    });
    logActivity(
      mode === 'in' ? 'Inventory added' : 'Inventory adjusted',
      `${qty} × ${p.name} (${taxType === 'gst' ? 'With GST' : 'Without GST'})`,
      billNo || p.sku,
      supplierName,
      staffName(req)
    );
    emitRealtime('workspace', 'product:stock', { productId: p.id, gstStock: nextGst, nonGstStock: nextNonGst, stock: nextTotal });
    res.status(201).json({ move, product: workspaceProduct(updatedProduct, canSeeCosts(req.staff)) });
  } catch (err) {
    next(err);
  }
});

// ---- Products: list for the team, export CSV/PDF, edit ----
const csvCell = (v) => {
  const s = String(v ?? '').replace(/\r?\n/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
r.get('/products/export-csv', (_req, res) => {
  const cats = Object.fromEntries(col('categories').map((c) => [c.id, c.name]));
  const list = col('products').slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const header = ['name', 'category', 'minQty', 'price', 'sku', 'short', 'description', 'unit', 'stock', 'gstStock', 'nonGstStock', 'image', 'active'];
  const rows = [header.join(',')];
  for (const p of list) {
    const tiers = Array.isArray(p.tiers) ? [...p.tiers].sort((a, b) => a.min - b.min) : [];
    const moq = tiers[0]?.min || p.minQty || 1;
    const price = tiers[0]?.price ?? 0;
    const gst = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const nonGst = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    rows.push([
      p.name || '',
      cats[p.categoryId] || p.categoryId || 'General',
      moq,
      price,
      p.sku || '',
      p.short || '',
      p.description || '',
      p.unitLabel || 'pcs',
      gst + nonGst,
      gst,
      nonGst,
      p.images?.[0] || '',
      p.active !== false ? 'true' : 'false',
    ].map(csvCell).join(','));
  }
  res.json({ ok: true, count: list.length, filename: 'flowkase-products.csv', csv: rows.join('\n') });
});
r.get('/products/pdf-link', async (req, res) => {
  const { noteLinkToken } = await import('../lib/notePages.js');
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
  const tok = encodeURIComponent(noteLinkToken('catalogue', 'all'));
  const urlWithPrice = `${base}/note/catalogue/all?t=${tok}&prices=1`;
  const urlWithoutPrice = `${base}/note/catalogue/all?t=${tok}&prices=0`;
  const wantPrice = req.query.prices !== '0';
  res.json({ url: wantPrice ? urlWithPrice : urlWithoutPrice, urlWithPrice, urlWithoutPrice });
});
r.get('/products', (req, res) => {
  const managers = canSeeCosts(req.staff);
  let list = col('products').map((p) => workspaceProduct(p, managers));
  const q = str(req.query.q, 80).toLowerCase();
  if (q) list = list.filter((p) => `${p.name} ${p.sku} ${p.model || ''} ${(p.tags || []).join(' ')} ${(p.replyCodes || []).join(' ')}`.toLowerCase().includes(q));
  if (req.query.status === 'active') list = list.filter((p) => p.active !== false);
  if (req.query.status === 'inactive') list = list.filter((p) => p.active === false);
  if (req.query.categoryId) list = list.filter(underCategory(str(req.query.categoryId, 80)));
  for (const k of ['model', 'size', 'material', 'weight', 'packaging']) {
    const want = str(req.query[k], 80).toLowerCase();
    if (want) list = list.filter((p) => `${p[k] || ''} ${k === 'size' ? (p.sizes || []).join(' ') : ''}`.toLowerCase().includes(want));
  }
  if (managers && req.query.supplierId) list = list.filter((p) => vendorsOf(p).some((v) => v.supplierId === req.query.supplierId));
  if (req.query.fileId) list = list.filter((p) => p.sourceFileId === req.query.fileId);
  if (req.query.stock === 'in') list = list.filter((p) => p.unlimitedStock || num(p.stock, 0) > 0);
  if (req.query.stock === 'out') list = list.filter((p) => !p.unlimitedStock && num(p.stock, 0) <= 0);
  if (req.query.stock === 'low') list = list.filter((p) => !p.unlimitedStock && num(p.stock, 0) > 0 && num(p.stock, 0) <= num(p.lowStock, 0));
  const price = (p) => num([...(p.tiers || [])].sort((a, b) => a.min - b.min)[0]?.price, 0);
  const sorters = {
    newest: (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
    name: (a, b) => a.name.localeCompare(b.name), name_desc: (a, b) => b.name.localeCompare(a.name),
    price_asc: (a, b) => price(a) - price(b), price_desc: (a, b) => price(b) - price(a),
    stock_desc: (a, b) => num(b.stock, 0) - num(a.stock, 0), stock_asc: (a, b) => num(a.stock, 0) - num(b.stock, 0),
  };
  const [lo, hi] = [num(req.query.minPrice, 0), num(req.query.maxPrice, 0)];
  if (lo) list = list.filter((p) => price(p) >= lo);
  if (hi) list = list.filter((p) => price(p) <= hi);
  list.sort(sorters[req.query.sort] || sorters.newest);
  res.json(list);
});
r.patch('/products/:id', async (req, res) => {
  const p = findById('products', req.params.id);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  const b = req.body || {};
  const badVideos = videosProblem(b.videos);
  if (badVideos) return res.status(400).json({ error: badVideos, field: 'videos' });
  const patch = productExtras(b, { canSeeCosts: canSeeCosts(req.staff), cur: p });
  for (const [k, n] of [['name', 160], ['short', 240], ['description', 3000], ['unitLabel', 20], ['turnaround', 80]]) if (b[k] != null && (str(b[k], n) || ['short', 'description'].includes(k))) patch[k] = str(b[k], n);
  if (b.sku != null) {
    const sku = str(b.sku, 60);
    if (sku && col('products').some((x) => x.id !== p.id && String(x.sku || '').toLowerCase() === sku.toLowerCase())) return res.status(409).json({ error: 'That SKU is already in use.', field: 'sku' });
    if (sku) patch.sku = sku;
  }
  if (b.newCategoryName && str(b.newCategoryName, 80)) {
    const cn = str(b.newCategoryName, 80);
    const ex = col('categories').find((c) => c.name.toLowerCase() === cn.toLowerCase());
    patch.categoryId = ex ? ex.id : insert('categories', { name: cn, slug: slugify(cn) || `cat-${Date.now().toString(36)}`, active: true, order: col('categories').length + 1 }).id;
  } else if (b.categoryId != null) {
    if (!col('categories').some((c) => c.id === b.categoryId)) return res.status(400).json({ error: 'Choose an active category.', field: 'category' });
    patch.categoryId = b.categoryId;
  }
  if (Array.isArray(b.categoryIds)) {
    const main = patch.categoryId || str(b.categoryIds[0], 80) || p.categoryId;
    const ids = normCatIds(b.categoryIds, main, col('categories'));
    if (!ids.length) return res.status(400).json({ error: 'Keep the product in at least one category.' });
    patch.categoryIds = ids;
    patch.categoryId = ids[0];
  } else if (patch.categoryId) {
    patch.categoryIds = normCatIds(catIdsOf(p).filter((x) => x !== p.categoryId), patch.categoryId, col('categories'));
  }
  for (const k of ['active', 'featured', 'trackStock']) if (b[k] != null) patch[k] = !!b[k];
  if (patch.unlimitedStock === true) patch.trackStock = false;
  if (b.lowStock != null) patch.lowStock = Math.max(0, Math.floor(num(b.lowStock, 0)));
  if (Array.isArray(b.images)) patch.images = b.images.filter((x) => typeof x === 'string' && x.trim()).slice(0, PRODUCT_PHOTO.maxCount).map((x) => str(x, 500));
  if (Array.isArray(b.tiers) && b.tiers.length) {
    const tiers = b.tiers.map((t) => ({ min: Math.floor(num(typed(t?.min), 0)), price: num(typed(t?.price), -1) })).filter((t) => t.min >= 1 && t.price >= 0).sort((x, y) => x.min - y.min);
    if (!tiers.length || tiers.some((t, i) => i && t.min === tiers[i - 1].min)) return res.status(400).json({ error: 'Price slabs need different quantities of 1 or more and a price.', field: b.tiers.length > 1 ? 'slabs' : 'price' });
    patch.tiers = tiers; patch.quantities = tiers.map((t) => t.min);
  }
  // Stock correction is logged in the ledger, never set silently.
  if (b.gstStock != null || b.nonGstStock != null) {
    const curGst = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const curNonGst = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    const nextGst = b.gstStock != null && Number.isInteger(Number(b.gstStock)) && Number(b.gstStock) >= 0 ? Number(b.gstStock) : curGst;
    const nextNonGst = b.nonGstStock != null && Number.isInteger(Number(b.nonGstStock)) && Number(b.nonGstStock) >= 0 ? Number(b.nonGstStock) : curNonGst;
    patch.gstStock = nextGst;
    patch.nonGstStock = nextNonGst;
    patch.stock = nextGst + nextNonGst;
    patch.trackStock = true;
    if (nextGst !== curGst) {
      insert('stockMoves', {
        item: p.name, productId: p.id, type: nextGst > curGst ? 'in' : 'out', taxType: 'gst',
        delta: nextGst - curGst, qty: Math.abs(nextGst - curGst), gstBalance: nextGst, nonGstBalance: nextNonGst, balance: patch.stock,
        reason: str(b.stockReason, 120) || 'With-GST stock correction', ref: p.sku, by: staffName(req), at: new Date().toISOString(),
      });
    }
    if (nextNonGst !== curNonGst) {
      insert('stockMoves', {
        item: p.name, productId: p.id, type: nextNonGst > curNonGst ? 'in' : 'out', taxType: 'non_gst',
        delta: nextNonGst - curNonGst, qty: Math.abs(nextNonGst - curNonGst), gstBalance: nextGst, nonGstBalance: nextNonGst, balance: patch.stock,
        reason: str(b.stockReason, 120) || 'Without-GST stock correction', ref: p.sku, by: staffName(req), at: new Date().toISOString(),
      });
    }
  } else if (b.stock != null && Number.isInteger(Number(b.stock)) && Number(b.stock) >= 0 && Number(b.stock) !== num(p.stock, 0)) {
    const next = Number(b.stock);
    const curGst = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const curNonGst = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    const delta = next - num(p.stock, 0);
    const nextGst = Math.max(0, curGst + delta);
    const nextNonGst = curNonGst + delta < 0 ? Math.max(0, next - nextGst) : curNonGst;
    patch.gstStock = nextGst;
    patch.nonGstStock = nextNonGst;
    patch.stock = nextGst + nextNonGst;
    insert('stockMoves', { item: p.name, productId: p.id, type: delta > 0 ? 'in' : 'out', taxType: 'gst', delta, qty: Math.abs(delta), gstBalance: nextGst, nonGstBalance: nextNonGst, balance: patch.stock, reason: str(b.stockReason, 120) || 'Stock correction', ref: p.sku, by: staffName(req), at: new Date().toISOString() });
  }
  const updated = update('products', p.id, patch);
  await cacheDelPrefix('api:');
  logActivity('Product updated', updated.name, updated.sku, '', staffName(req));
  res.json(workspaceProduct(updated, canSeeCosts(req.staff)));
});

r.delete('/products/:id', async (req, res) => {
  if (!canSeeCosts(req.staff)) return res.status(403).json({ error: 'Only owners, admins and managers can delete products.' });
  const p = findById('products', req.params.id);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  remove('products', p.id);
  await cacheDelPrefix('api:');
  logActivity('Product deleted', p.name, p.sku || '', '', staffName(req));
  res.json({ ok: true });
});

// ---- Vendor popup: who we buy a product from and at what price, behind its own PIN ----
const VENDOR_TRIES = 5;
const VENDOR_WAIT_MS = 15 * 60e3;
const vendorMisses = new Map(); // staff id -> { n, until }
const missOf = (id) => { const m = vendorMisses.get(id); return m && m.until > Date.now() ? m : { n: 0, until: 0 }; };
const addMiss = (id) => vendorMisses.set(id, { n: missOf(id).n + 1, until: Date.now() + VENDOR_WAIT_MS });
const tooMany = (res) => res.status(429).json({ error: 'Too many wrong tries. Try again in 15 minutes.' });

// Only the owner makes the PIN, in Settings. Replacing one needs the owner's own login password,
// so an unlocked phone is not enough.
r.put('/vendor-pin', async (req, res, next) => {
  try {
    if (req.staff?.role !== 'Owner') return res.status(403).json({ error: 'Only the owner can make or reset the vendor PIN.' });
    const pin = String(req.body?.pin ?? '');
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'The PIN must be 4 to 8 digits.' });
    if (getSettings().vendorPinHash) {
      const key = `set:${req.staff.id}`;
      if (missOf(key).n >= VENDOR_TRIES) return tooMany(res);
      const me = findById(req.staff.kind === 'admin' ? 'admins' : 'users', req.staff.id);
      if (!me?.passwordHash) return res.status(400).json({ error: 'Your account has no password yet. Set one in Account first, then reset the PIN.' });
      // Counted before the check, so many tries sent at once are still limited.
      addMiss(key);
      if (!(await bcrypt.compare(String(req.body?.loginPassword ?? ''), me.passwordHash))) return res.status(403).json({ error: 'Your account password is not right.' });
    }
    const reset = !!getSettings().vendorPinHash;
    setSettings({ vendorPinHash: await bcrypt.hash(pin, 10) });
    vendorMisses.clear();
    logActivity(reset ? 'Vendor PIN reset' : 'Vendor PIN made', '', '', '', staffName(req));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.post('/products/:id/vendor', async (req, res, next) => {
  try {
    const hash = getSettings().vendorPinHash;
    if (!hash) return res.status(409).json({ error: 'The vendor PIN is not made yet. The owner can make it in Settings.' });
    if (missOf(req.staff.id).n >= VENDOR_TRIES) return tooMany(res);
    // Counted before the check, so many tries sent at once are still limited.
    addMiss(req.staff.id);
    if (!(await bcrypt.compare(String(req.body?.pin ?? ''), hash))) return res.status(403).json({ error: 'Wrong PIN.' });
    vendorMisses.delete(req.staff.id);
    const p = findById('products', req.params.id);
    if (!p) return res.status(404).json({ error: 'Product not found' });
    const sup = p.supplierId ? findById('suppliers', p.supplierId) : null;
    const cost = p.supplierPrice != null && p.supplierPrice !== '' ? num(p.supplierPrice, 0) : null;
    logActivity('Vendor details opened', p.name, p.sku || '', '', staffName(req));
    res.json({
      product: { id: p.id, name: p.name, sku: p.sku || '', unitLabel: p.unitLabel || 'pcs' },
      vendor: sup ? Object.fromEntries(['id', 'name', 'contactPerson', 'phone', 'email', 'city', 'address', 'gstin', 'supplies', 'leadDays', 'notes'].map((k) => [k, sup[k] ?? ''])) : null,
      cost,
      selling: [...(p.tiers || [])].sort((a, b) => a.min - b.min).map((t) => ({
        min: t.min, price: t.price,
        ...(cost != null ? { profit: Math.round((t.price - cost) * 100) / 100, profitPct: t.price > 0 ? Math.round(((t.price - cost) / t.price) * 1000) / 10 : 0 } : {}),
      })),
      vendors: vendorsOut(p, { full: true }),
      boughtFrom: boughtFrom(p),
    });
  } catch (e) { next(e); }
});

// ---- Discounts: by quantity, category, tag, product, price range and client ----
r.get('/discounts', (_req, res) => res.json(discountRules()));
r.post('/discounts', requireManager, (req, res) => {
  const { rule, error } = cleanRule(req.body);
  if (error) return res.status(400).json({ error });
  if (discountRules().length >= 300) return res.status(400).json({ error: 'Delete some old discounts first.' });
  const row = { id: code('DSC'), ...rule, createdAt: new Date().toISOString(), by: staffName(req) };
  setSettings({ discountRules: [row, ...discountRules()] });
  logActivity('Discount added', row.name, `${row.pct}%`, '', staffName(req));
  res.status(201).json(row);
});
r.patch('/discounts/:id', requireManager, (req, res) => {
  const old = discountRules().find((x) => x.id === req.params.id);
  if (!old) return res.status(404).json({ error: 'Discount not found' });
  const { rule, error } = cleanRule({ ...old, ...req.body });
  if (error) return res.status(400).json({ error });
  const row = { ...old, ...rule };
  setSettings({ discountRules: discountRules().map((x) => (x.id === old.id ? row : x)) });
  logActivity('Discount changed', row.name, `${row.pct}%${row.active ? '' : ' (off)'}`, '', staffName(req));
  res.json(row);
});
r.delete('/discounts/:id', requireManager, (req, res) => {
  const old = discountRules().find((x) => x.id === req.params.id);
  if (!old) return res.status(404).json({ error: 'Discount not found' });
  setSettings({ discountRules: discountRules().filter((x) => x.id !== old.id) });
  logActivity('Discount deleted', old.name, '', '', staffName(req));
  res.json({ ok: true });
});

// What a client pays for each product at a quantity. Used while making a bill.
r.post('/price-check', (req, res) => {
  const c = req.body?.customerId ? findById('customers', str(req.body.customerId, 60)) : null;
  const deals = dealsFor(c?.id);
  const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 100).map((i) => {
    const p = findById('products', str(i?.productId, 80));
    if (!p) return null;
    const qty = Math.max(1, Math.floor(num(i.qty, 1)));
    const mine = withDeals(withPriceList(p, c?.priceList), deals);
    const v = variantById(p, str(i.variantId, 60));
    const sel = i.selections && typeof i.selections === 'object' ? i.selections : {};
    const problem = v && Number(v.price) > 0 ? '' : sizeProblem(p, sel);
    return { productId: p.id, ...(v ? { variantId: v.id } : {}), qty, ...(sizePriceOf(p) ? { selections: sel, rate: listUnit(mine, qty), rateLabel: rateLabel(p), problem } : {}), unit: v ? variantUnit(p, mine, v, qty, sel) : unitPrice(mine, qty, sel), listUnit: v ? variantUnit(p, p, v, qty, sel) : unitPrice(p, qty, sel), source: mine.priceSource || (c?.priceList && p.priceLists?.[c.priceList]?.length ? 'price list' : '') };
  }).filter(Boolean);
  res.json({ items });
});

// ---- Catalogue links: public links per kind of product (Diaries, Pens, Diwali gifts…) ----
// clientGone: made for a client who was deleted since, so no client page shows it any more.
export const linkOut = (l) => ({ ...l, productCount: linkProductsFor(l).length, ...(l.customerId && !findById('customers', l.customerId) ? { clientGone: true } : {}) });
function linkFields(b, cur = {}) {
  const out = {};
  if (b.name != null) out.name = str(b.name, 80);
  if (b.intro != null) out.intro = str(b.intro, 400);
  for (const k of ['categoryIds', 'tags', 'productIds']) if (Array.isArray(b[k])) out[k] = b[k].map((x) => str(x, 60)).filter(Boolean).slice(0, 200);
  if (b.active != null) out.active = !!b.active;
  if (b.showPrices != null) out.showPrices = !!b.showPrices;
  if (b.showGst != null) out.showGst = !!b.showGst;
  if (b.priceMode != null) out.priceMode = ['list', 'markup', 'discount'].includes(b.priceMode) ? b.priceMode : 'list';
  if (b.pricePct != null) out.pricePct = Math.max(0, Math.min(out.priceMode === 'discount' || b.priceMode === 'discount' ? 90 : 300, num(b.pricePct, 0)));
  for (const k of ['minPrice', 'maxPrice']) if (b[k] != null) out[k] = Math.max(0, num(b[k], 0));
  if (b.priceList != null) out.priceList = priceListFor(b.priceList, cur.priceList);
  return out;
}
r.get('/catalogue-links', (_req, res) => res.json(col('catalogueLinks').map(linkOut)));
r.post('/catalogue-links', (req, res) => {
  const f = linkFields(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Give the link a name, e.g. Diwali gifts.' });
  if (f.maxPrice && f.minPrice > f.maxPrice) return res.status(400).json({ error: 'The lowest price is above the highest price.' });
  const base = slugify(f.name) || 'catalogue';
  // Made for one client: find them by mobile (or add them) and keep the link on their record.
  const b = req.body || {};
  const phone10 = last10(str(b.clientPhone, 30));
  let customer = b.customerId ? findById('customers', str(b.customerId, 60)) : null;
  if (b.customerId && !customer) return res.status(404).json({ error: 'Customer not found' });
  if (!customer && phone10.length === 10) {
    customer = col('customers').find((c) => last10(c.mobile || '') === phone10) || null;
    if (!customer) {
      const nm = str(b.clientName, 120) || `+91 ${phone10}`;
      customer = insert('customers', {
        name: nm, company: str(b.clientCompany, 140), mobile: phone10, email: '', gstin: '', address: '', notes: '',
        source: 'team', createdBy: req.staff?.id || '', ...(f.priceList ? { priceList: f.priceList } : {}),
      });
    }
  }
  // A client's link shows their own prices, so its address has a random ending nobody can guess.
  const slug = customer ? `${base}-${randomBytes(5).toString('hex')}`
    : col('catalogueLinks').some((l) => l.slug === base) ? `${base}-${Date.now().toString(36).slice(-4)}` : base;
  if (customer?.priceList && !f.priceList) f.priceList = customer.priceList;
  const row = insert('catalogueLinks', {
    categoryIds: [], tags: [], productIds: [], intro: '', showPrices: true, active: true, views: 0, enquiries: 0, ...f, slug,
    ...(customer ? { customerId: customer.id, clientName: str(b.clientName, 120) || customer.name, clientPhone: phone10 || last10(customer.mobile || '') } : {}),
  });
  if (customer) {
    const sent = { linkId: row.id, slug: row.slug, name: row.name, at: new Date().toISOString(), by: staffName(req) };
    update('customers', customer.id, { catalogueLinks: [...(customer.catalogueLinks || []), sent].slice(-50) });
  }
  logActivity('Catalogue link created', row.name, customer ? `${row.slug} · for ${customer.name}` : row.slug, '', staffName(req));
  res.json({ ...linkOut(row), ...(customer ? { customer: { id: customer.id, name: customer.name, mobile: customer.mobile } } : {}) });
});
// One link for every category that has products and no link of its own yet.
r.post('/catalogue-links/per-category', (req, res) => {
  const made = [];
  for (const c of col('categories')) {
    if (!col('products').some((p) => p.categoryId === c.id && p.active !== false)) continue;
    if (col('catalogueLinks').some((l) => (l.categoryIds || []).length === 1 && l.categoryIds[0] === c.id)) continue;
    const base = slugify(c.name) || 'catalogue';
    const slug = col('catalogueLinks').some((l) => l.slug === base) ? `${base}-${Date.now().toString(36).slice(-4)}` : base;
    made.push(linkOut(insert('catalogueLinks', { name: c.name, intro: c.blurb || '', categoryIds: [c.id], tags: [], productIds: [], showPrices: true, showGst: true, priceMode: 'list', pricePct: 0, active: true, views: 0, enquiries: 0, slug })));
  }
  if (made.length) logActivity('Catalogue links made per category', `${made.length} links`, '', '', staffName(req));
  res.json({ made: made.length, links: made });
});
r.patch('/catalogue-links/:id', (req, res) => {
  const updated = update('catalogueLinks', req.params.id, linkFields(req.body || {}, findById('catalogueLinks', req.params.id) || {}));
  if (!updated) return res.status(404).json({ error: 'Link not found' });
  res.json(linkOut(updated));
});
r.delete('/catalogue-links/:id', (req, res) => res.json({ ok: remove('catalogueLinks', req.params.id) }));

// ---- Follow-ups (from leads) ----
r.get('/follow-ups', (req, res) => {
  const mine = req.query.scope !== 'everyone';
  const me = staffId(req);
  const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
  const endToday = new Date(startToday.getTime() + dayMs);
  const leads = col('leads').map(leadOut).filter((l) => !['won', 'lost'].includes(l.stage) && (!mine || (l.ownerId || '') === me));
  const pending = leads.filter((l) => l.nextFollowUp).sort((a, b) => new Date(a.nextFollowUp) - new Date(b.nextFollowUp));
  const doneToday = col('leads').reduce((a, l) => a + (l.followUpsDone || []).filter((x) => new Date(x.at) >= startToday && (!mine || x.by === me)).length, 0);
  res.json({
    overdue: pending.filter((l) => new Date(l.nextFollowUp) < startToday),
    today: pending.filter((l) => new Date(l.nextFollowUp) >= startToday && new Date(l.nextFollowUp) < endToday),
    upcoming: pending.filter((l) => new Date(l.nextFollowUp) >= endToday),
    buckets: ['overdue', 'today', 'tomorrow', 'week', 'later'].map((key) => ({ key, leads: pending.filter((l) => followUpBucket(l.nextFollowUp) === key) })),
    doneToday,
  });
});

// ---- Reports: stock ledger + activity log with dates, search and CSV ----
r.get('/reports/filtered', (req, res) => {
  const range = periodRange({ period: 'custom', from: req.query.from, to: req.query.to });
  const q = str(req.query.q, 80).toLowerCase();
  const match = (o) => !q || Object.values(o).some((v) => typeof v === 'string' && v.toLowerCase().includes(q));
  const moves = col('stockMoves').filter((m) => inRange(m.at || m.createdAt, range) && match(m)).sort((a, b) => new Date(b.at || b.createdAt) - new Date(a.at || a.createdAt));
  const acts = col('activities').filter((a) => inRange(a.at || a.createdAt, range) && match(a)).sort((a, b) => new Date(b.at || b.createdAt) - new Date(a.at || a.createdAt));
  const totalIn = moves.filter((m) => num(m.delta, m.qty) > 0 && m.type !== 'out').reduce((a, m) => a + Math.abs(num(m.delta ?? m.qty, 0)), 0);
  const totalOut = moves.filter((m) => num(m.delta, 0) < 0 || m.type === 'out').reduce((a, m) => a + Math.abs(num(m.delta ?? m.qty, 0)), 0);
  const esc = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t; };
  const csv = (rows) => rows.map((r) => r.map(esc).join(',')).join('\n');
  res.json({
    stockMoves: moves.slice(0, 1000), activities: acts.slice(0, 1000), totalIn, totalOut,
    csv: req.query.csv === '1' ? {
      ledger: csv([['Date', 'Item', 'Type', 'Qty', 'Balance', 'Reference', 'Customer', 'By'], ...moves.map((m) => [m.at || m.createdAt, m.item, m.type, m.delta ?? m.qty, m.balance, m.ref, m.customer, m.by])]),
      activity: csv([['Date', 'Action', 'Item', 'Reference', 'Customer', 'By'], ...acts.map((a) => [a.at || a.createdAt, a.action, a.item, a.ref, a.customer, a.by])]),
    } : undefined,
  });
});


// ---- Job work (Showkase: send goods to a job worker on a challan, get them back OK / rejected) ----
function jobOut(j) {
  const lines = (j.lines || []).map((l) => ({ ...l, back: num(l.back, 0), rejected: num(l.rejected, 0), out: Math.max(0, num(l.qty, 0) - num(l.back, 0) - num(l.rejected, 0)) }));
  const sent = lines.reduce((a, l) => a + num(l.qty, 0), 0);
  const back = lines.reduce((a, l) => a + l.back, 0);
  const rejected = lines.reduce((a, l) => a + l.rejected, 0);
  const out = Math.max(0, sent - back - rejected);
  let status = j.status || 'open';
  if (!['closed', 'cancelled'].includes(status)) status = sent > 0 && out === 0 ? 'back' : 'open';
  const due = j.expectedBack ? new Date(j.expectedBack) : null;
  const lateDays = status === 'open' && due && due.getTime() < Date.now() - dayMs ? Math.floor((Date.now() - due.getTime()) / dayMs) : 0;
  const value = lines.reduce((a, l) => a + lineCharge(l), 0);
  return { ...j, lines: lines.map((l) => ({ ...l, ...lineArea(l), amount: round2(lineCharge(l)) })), status, qtySent: sent, qtyBack: back, qtyRejected: rejected, qtyOut: out, lateDays, value: round2(value) };
}
// Job work can be charged per piece or by area: per sq ft, sq metre or sq inch.
// Size is entered as length × width in inch, ft, cm, mm or m; area per piece is worked out from it.
const RATE_BASIS = ['piece', 'sqft', 'sqm', 'sqin'];
const SIZE_UNITS = { in: 0.0254, ft: 0.3048, cm: 0.01, mm: 0.001, m: 1 };
const AREA_IN_SQM = { sqm: 1, sqft: 0.09290304, sqin: 0.00064516 };
export function lineArea(l) {
  const basis = RATE_BASIS.includes(l.rateBasis) ? l.rateBasis : 'piece';
  if (basis === 'piece') return { rateBasis: 'piece', areaEach: 0, areaTotal: 0 };
  const f = SIZE_UNITS[l.sizeUnit] || SIZE_UNITS.in;
  const sqm = Math.max(0, num(l.length, 0)) * f * Math.max(0, num(l.width, 0)) * f;
  const each = Math.round((sqm / AREA_IN_SQM[basis]) * 10000) / 10000;
  return { rateBasis: basis, areaEach: each, areaTotal: Math.round(each * Math.max(0, num(l.qty, 0)) * 100) / 100 };
}
export function lineCharge(l) {
  const a = lineArea(l);
  return a.rateBasis === 'piece' ? num(l.qty, 0) * num(l.value, 0) : a.areaTotal * num(l.value, 0);
}
function jobLines(raw, old = []) {
  const lines = (Array.isArray(raw) ? raw : []).slice(0, 40).map((l, i) => ({
    productId: str(l.productId, 60), name: str(l.name, 160), spec: str(l.spec, 160), step: str(l.step, 40),
    qty: Math.max(0, Math.floor(num(l.qty, 0))), unit: str(l.unit || 'pcs', 20), value: Math.max(0, num(l.value, 0)), hsn: str(l.hsn, 12),
    rateBasis: RATE_BASIS.includes(l.rateBasis) ? l.rateBasis : 'piece',
    length: Math.max(0, num(l.length, 0)), width: Math.max(0, num(l.width, 0)), sizeUnit: SIZE_UNITS[l.sizeUnit] ? l.sizeUnit : 'in',
    back: num(old[i]?.back, 0), rejected: num(old[i]?.rejected, 0),
  }));
  for (const [i, l] of lines.entries()) {
    if (!l.name) return { error: `Line ${i + 1} needs a name` };
    if (!(l.qty > 0)) return { error: `Enter how many for ${l.name}` };
    if (l.qty < l.back + l.rejected) return { error: `${l.name}: ${l.back + l.rejected} are back already` };
    if (l.rateBasis !== 'piece' && !(l.length > 0 && l.width > 0)) return { error: `${l.name}: enter length and width to charge by area` };
  }
  if (!lines.length) return { error: 'Add at least one item' };
  return { lines };
}
r.get('/job-work', requireManager, (_req, res) => res.json(col('jobWork').map(jobOut).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))));
r.post('/job-work', requireManager, (req, res) => {
  const b = req.body || {};
  const sup = b.supplierId ? findById('suppliers', str(b.supplierId, 60)) : null;
  const supplierName = str(b.supplierName || sup?.name, 140);
  if (!supplierName) return res.status(400).json({ error: 'Choose the job worker' });
  const l = jobLines(b.lines);
  if (l.error) return res.status(400).json({ error: l.error });
  const sc = String(b.orderRef || '').startsWith('sc-') ? findById('showcases', String(b.orderRef).slice(3)) : null;
  const row = insert('jobWork', {
    challanNumber: code('JW'), supplierId: sup?.id || '', supplierName, supplierPhone: str(b.supplierPhone || sup?.phone, 30), supplierContact: str(b.supplierContact || sup?.contactPerson, 120),
    orderRef: sc ? `sc-${sc.id}` : '', orderNumber: sc ? sc.number || '' : '', clientName: sc ? sc.company || sc.clientName : '',
    sentOn: isoOrEmpty(b.sentOn) || new Date().toISOString(), expectedBack: isoOrEmpty(b.expectedBack), vehicleNumber: str(b.vehicleNumber, 30).toUpperCase(),
    purpose: str(b.purpose, 200), notes: str(b.notes, 600), lines: l.lines, returns: [], status: 'open', by: staffName(req),
  });
  logActivity('Job work sent', row.lines.map((x) => `${x.qty} × ${x.name}`).join(', '), row.challanNumber, supplierName, staffName(req));
  res.json(jobOut(row));
});
r.patch('/job-work/:id', requireManager, (req, res) => {
  const j = findById('jobWork', req.params.id);
  if (!j) return res.status(404).json({ error: 'Challan not found' });
  const b = req.body || {};
  const patch = {};
  if (['closed', 'cancelled', 'open'].includes(b.status)) {
    if (b.status === 'cancelled' && jobOut(j).qtyBack + jobOut(j).qtyRejected > 0) return res.status(400).json({ error: 'Goods have come back on this challan — close it instead.' });
    patch.status = b.status; patch.closeReason = b.status === 'open' ? '' : str(b.reason, 200);
  }
  for (const [k, n] of [['purpose', 200], ['notes', 600], ['supplierPhone', 30], ['supplierContact', 120]]) if (b[k] != null) patch[k] = str(b[k], n);
  if (b.expectedBack != null) patch.expectedBack = isoOrEmpty(b.expectedBack);
  if (b.vehicleNumber != null) patch.vehicleNumber = str(b.vehicleNumber, 30).toUpperCase();
  if (Array.isArray(b.lines)) {
    const l = jobLines(b.lines, j.lines || []);
    if (l.error) return res.status(400).json({ error: l.error });
    patch.lines = l.lines;
  }
  res.json(jobOut(update('jobWork', j.id, patch)));
});
// Goods came back: per line how many OK and how many rejected; can't exceed what is still out.
r.post('/job-work/:id/return', requireManager, (req, res) => {
  const j = findById('jobWork', req.params.id);
  if (!j) return res.status(404).json({ error: 'Challan not found' });
  const cur = jobOut(j);
  if (['closed', 'cancelled'].includes(cur.status)) return res.status(400).json({ error: 'This challan is closed.' });
  const lines = cur.lines.map((l) => ({ ...l }));
  const got = [];
  for (const x of Array.isArray(req.body.lines) ? req.body.lines : []) {
    const i = Math.floor(num(x.index, -1));
    const good = Math.max(0, Math.floor(num(x.good, 0)));
    const rej = Math.max(0, Math.floor(num(x.rejected, 0)));
    if (!lines[i] || good + rej === 0) continue;
    if (good + rej > lines[i].out) return res.status(400).json({ error: `${lines[i].name}: only ${lines[i].out} still out` });
    lines[i].back += good; lines[i].rejected += rej; lines[i].out -= good + rej;
    got.push({ index: i, name: lines[i].name, good, rejected: rej });
  }
  if (!got.length) return res.status(400).json({ error: 'Enter how many came back.' });
  const ret = { id: code('RT'), on: isoOrEmpty(req.body.on) || new Date().toISOString(), theirChallan: str(req.body.theirChallan, 60), note: str(req.body.note, 300), lines: got, by: staffName(req) };
  const u = update('jobWork', j.id, { lines: lines.map(({ out, ...l }) => l), returns: [ret, ...(j.returns || [])].slice(0, 100) });
  logActivity('Job work back', got.map((g) => `${g.good} OK${g.rejected ? `, ${g.rejected} rejected` : ''} × ${g.name}`).join('; '), j.challanNumber, j.supplierName, staffName(req));
  res.json(jobOut(u));
});
// Remove a wrongly entered return: its pieces go back to "still out".
r.delete('/job-work/:id/return/:rid', requireManager, (req, res) => {
  const j = findById('jobWork', req.params.id);
  const ret = (j?.returns || []).find((x) => x.id === req.params.rid);
  if (!j || !ret) return res.status(404).json({ error: 'Not found' });
  const lines = (j.lines || []).map((l) => ({ ...l }));
  for (const g of ret.lines) if (lines[g.index]) { lines[g.index].back = Math.max(0, num(lines[g.index].back) - g.good); lines[g.index].rejected = Math.max(0, num(lines[g.index].rejected) - g.rejected); }
  res.json(jobOut(update('jobWork', j.id, { lines, returns: j.returns.filter((x) => x.id !== ret.id), ...(j.status === 'back' ? { status: 'open' } : {}) })));
});

// ---- Make products from raw material ----
// Uses up raw material (never more than is in stock) and adds the finished pieces to stock.
// A "made by us" (unlimited) product only uses up the raw material; its own stock has no limit.
r.post('/production-runs', (req, res) => {
  const out = findById('products', str(req.body.productId, 80));
  if (!out) return res.status(404).json({ error: 'Pick the product you made.' });
  const qty = Math.floor(num(req.body.qty, 0));
  if (!(qty > 0)) return res.status(400).json({ error: 'Enter how many you made (1 or more).' });
  const raw = Array.isArray(req.body.inputs) && req.body.inputs.length ? req.body.inputs : (out.recipe || []).map((x) => ({ productId: x.productId, qty: num(x.qty, 0) * qty }));
  const inputs = [];
  for (const x of raw) {
    const p = findById('products', str(x?.productId, 80));
    const use = Math.ceil(num(x?.qty, 0));
    if (!p || !(use > 0)) continue;
    if (p.id === out.id) return res.status(400).json({ error: 'A product cannot use itself as raw material.' });
    if (!isUnlimited(p)) {
      const have = Math.max(0, Math.floor(num(p.stock, 0)));
      if (use > have) return res.status(409).json({ error: `Only ${have} ${p.unitLabel || 'pcs'} of ${p.name} in stock — need ${use}.` });
    }
    inputs.push({ p, use });
  }
  const at = new Date().toISOString();
  const by = staffName(req);
  const ref = code('MK');
  for (const { p, use } of inputs) {
    if (isUnlimited(p)) continue;
    const g = p.gstStock != null ? Math.max(0, Math.floor(num(p.gstStock, 0))) : Math.max(0, Math.floor(num(p.stock, 0)));
    const ng = Math.max(0, Math.floor(num(p.nonGstStock, 0)));
    const fromG = Math.min(g, use);
    const nextG = g - fromG; const nextNg = Math.max(0, ng - (use - fromG));
    update('products', p.id, { gstStock: nextG, nonGstStock: nextNg, stock: nextG + nextNg, trackStock: true });
    insert('stockMoves', { item: p.name, productId: p.id, type: 'out', delta: -use, qty: use, gstBalance: nextG, nonGstBalance: nextNg, balance: nextG + nextNg, reason: `Used to make ${qty} × ${out.name}`, ref, by, at });
  }
  if (!isUnlimited(out)) {
    const g = (out.gstStock != null ? Math.max(0, Math.floor(num(out.gstStock, 0))) : Math.max(0, Math.floor(num(out.stock, 0)))) + qty;
    const ng = Math.max(0, Math.floor(num(out.nonGstStock, 0)));
    update('products', out.id, { gstStock: g, nonGstStock: ng, stock: g + ng, trackStock: true });
    insert('stockMoves', { item: out.name, productId: out.id, type: 'in', delta: qty, qty, gstBalance: g, nonGstBalance: ng, balance: g + ng, reason: 'Made in-house', ref, by, at });
  }
  if (req.body.saveRecipe && inputs.length) update('products', out.id, { recipe: inputs.map(({ p, use }) => ({ productId: p.id, qty: round2(use / qty) })) });
  logActivity('Made in-house', `${qty} × ${out.name}`, inputs.map(({ p, use }) => `${use} ${p.name}`).join(', '), '', by);
  res.status(201).json({ ok: true, ref, made: qty, used: inputs.map(({ p, use }) => ({ productId: p.id, name: p.name, qty: use })) });
});

// ---- Stock overview (Showkase admin/stock): in stock, still to send on confirmed orders, available, value ----
r.get('/stock', (req, res) => {
  const s = getSettings();
  const deductOnConfirm = s.stockDeductOn === 'confirmed';
  const booked = {};
  for (const sc of col('showcases').filter((x) => x.quoteStatus === 'approved' && !x.cancelled)) {
    const sent = sentPerLine(sc.id, sc.shortlist || []);
    for (const [i, l] of (sc.shortlist || []).entries()) {
      const left = Math.max(0, Math.floor(num(l.qty, 0)) - sent[i]);
      if (left > 0) booked[l.productId] = num(booked[l.productId]) + left;
    }
  }
  const lastMove = {};
  for (const m of col('stockMoves')) if (m.productId && String(m.at || '') > String(lastMove[m.productId] || '')) lastMove[m.productId] = m.at;
  const cats = Object.fromEntries(col('categories').map((c) => [c.id, c.name]));
  const showOff = req.query.all === '1';
  const rows = col('products').filter((p) => showOff || p.active !== false).map((p) => {
    // Stock is never below zero. Free = in stock minus what orders still need, never below zero;
    // anything orders need beyond that is "short" (to make or buy).
    const stock = Math.max(0, Math.floor(num(p.stock, 0)));
    const onOrders = num(booked[p.id], 0);
    const unlimited = isUnlimited(p);
    const available = unlimited ? null : deductOnConfirm ? stock : Math.max(0, stock - onOrders);
    const short = unlimited || deductOnConfirm ? 0 : Math.max(0, onOrders - stock);
    const alertAt = Math.floor(num(p.lowStock, 0));
    const price = num(p.tiers?.[0]?.price ?? p.price, 0);
    const level = unlimited ? 'unlimited' : available <= 0 ? 'out' : alertAt > 0 && available <= alertAt ? 'low' : 'ok';
    return {
      id: p.id, name: p.name, sku: p.sku || '', category: catIdsOf(p).map((id) => cats[id]).filter(Boolean).join(', ') || p.category || 'Uncategorised',
      stock, onOrders, available, short, unlimited, kind: p.kind === 'raw' ? 'raw' : 'product', active: p.active !== false,
      recipe: p.recipe || [], alertAt, price, value: unlimited ? 0 : round2(stock * price), level, lastAt: lastMove[p.id] || '',
    };
  });
  const sum = (f) => rows.reduce((a, x) => a + f(x), 0);
  res.json({
    deductOnConfirm,
    totals: { products: rows.filter((x) => x.stock > 0).length, of: rows.length, units: sum((x) => Math.max(0, x.stock)), value: round2(sum((x) => x.value)), low: rows.filter((x) => x.level === 'low').length, out: rows.filter((x) => x.level === 'out').length, toSend: sum((x) => x.onOrders), bookedProducts: rows.filter((x) => x.onOrders > 0).length, short: sum((x) => x.short), unlimited: rows.filter((x) => x.unlimited).length, raw: rows.filter((x) => x.kind === 'raw').length },
    rows,
    moves: [...col('stockMoves')].sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 200),
  });
});

// Showkase "Daily WhatsApp summary": yesterday's movement and what needs a person today, as one message.
export function dailySummaryText(now = new Date()) {
  const s = getSettings();
  const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
  const since = new Date(day0.getTime() - dayMs).toISOString();
  const inr = (v) => moneyText(Math.round(num(v, 0)));
  const scs = col('showcases');
  const confirmed = scs.filter((x) => x.quoteStatus === 'approved' && String(x.approvedAt || x.updatedAt || '') >= since);
  const newLeads = col('leads').filter((l) => String(l.createdAt || '') >= since);
  const inv = col('payments').map(invoiceOut);
  const received = inv.flatMap((i) => i.receipts).filter((x) => String(x.at || '') >= since).reduce((a, x) => a + num(x.amount, 0), 0);
  const overdue = inv.filter((i) => i.overdue);
  const samplesLate = col('samples').map(sampleOut).filter((x) => x.overdueDays > 0);
  const followUps = col('leads').filter((l) => !['won', 'lost'].includes(l.stage) && l.nextFollowUp && new Date(l.nextFollowUp) < new Date(day0.getTime() + dayMs));
  const shortlists = scs.filter((x) => x.shortlistSubmittedAt && (!x.quoteStatus || x.quoteStatus === 'draft'));
  const changes = scs.filter((x) => x.quoteStatus === 'changes_requested' || (x.shortlist || []).some((l) => l.mockupStatus === 'changes'));
  const outStock = col('products').filter((p) => p.active !== false && p.trackStock && num(p.stock, 0) <= 0);
  const poLate = col('purchaseOrders').map(poOut).filter((po) => !['received', 'closed', 'cancelled'].includes(po.status) && po.deliverBy && new Date(po.deliverBy) < day0);
  const jwLate = col('jobWork').map(jobOut).filter((j) => j.status === 'open' && j.lateDays > 0);
  const lines = [
    `*${s.workspaceName || s.storeName || 'Your workspace'} — ${day0.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}*`,
    '',
    'Yesterday:',
    `• ${confirmed.length} order${confirmed.length === 1 ? '' : 's'} confirmed${confirmed.length ? ` (${confirmed.map((x) => x.company || x.clientName).slice(0, 3).join(', ')})` : ''}`,
    `• ${newLeads.length} new enquir${newLeads.length === 1 ? 'y' : 'ies'}`,
    `• ${inr(received)} received`,
    '',
    'Needs you today:',
  ];
  const todo = [
    shortlists.length && `• ${shortlists.length} shortlist${shortlists.length === 1 ? '' : 's'} waiting for a quote`,
    changes.length && `• ${changes.length} client${changes.length === 1 ? '' : 's'} asked for changes`,
    followUps.length && `• ${followUps.length} follow-up${followUps.length === 1 ? '' : 's'} due`,
    overdue.length && `• ${overdue.length} invoice${overdue.length === 1 ? '' : 's'} overdue — ${inr(overdue.reduce((a, i) => a + i.balance, 0))}`,
    samplesLate.length && `• ${samplesLate.length} sample${samplesLate.length === 1 ? '' : 's'} past pickup date`,
    outStock.length && `• ${outStock.length} product${outStock.length === 1 ? '' : 's'} out of stock`,
    poLate.length && `• ${poLate.length} purchase order${poLate.length === 1 ? '' : 's'} late`,
    jwLate.length && `• ${jwLate.length} job-work challan${jwLate.length === 1 ? '' : 's'} late`,
  ].filter(Boolean);
  return [...lines, ...(todo.length ? todo : ['• Nothing — all clear 🎉'])].join('\n');
}
r.get('/daily-summary', (req, res) => {
  const s = getSettings();
  res.json({ text: dailySummaryText(), to: s.dailySummaryTo || s.whatsapp || '', enabled: !!s.dailySummary });
});

r.get('/observability', ownerOrAdmin, async (req, res) => {
  const logs = await Promise.resolve(getErrorLogs()).catch(() => []);
  res.json({
    latency: getLatencySummary(),
    cache: getCacheStats(),
    queue: await getQueueStats(),
    redis: isRedisReady(),
    circuits: { smtp: getCircuitState('smtp') },
    recentErrors: Array.isArray(logs) ? logs.slice(0, 20) : [],
  });
});

export default r;

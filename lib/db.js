import bcrypt from 'bcryptjs';
import { DEFAULT_SETTINGS, buildSeed as buildAppSeed, workspaceDefaults } from './seedData.js';
import { PAGES } from './baseContent.js';
import { createPgStore, uid, code, slugify } from './infra/pgAdapter.js';
import { createMongoStore } from './infra/mongoAdapter.js';

function migrateState(state) {
  let changed = false;
  const defs = workspaceDefaults();
  for (const k of [
    'users', 'orders', 'quotes', 'showcases', 'coupons', 'leads', 'activities',
    'stockMoves', 'reviews', 'resets', 'payments', 'carts', 'traffic', 'audit',
    'suppliers', 'giftBoxes', 'giftBuilds', 'jobWork', 'samples', 'purchaseOrders', 'dispatches', 'mockups', 'team',
    'waContacts', 'waLists', 'waMessages', 'waCampaigns', 'waTemplates', 'waMedia', 'waWebhookLogs',
    'waWebLogs', 'waAssistantMessages',
    'deletionRequests', 'giftInvites', 'files',
  ]) {
    if (!state[k]) {
      state[k] = defs[k] || [];
    }
  }
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  if (!Array.isArray(state.pages)) {
    const now = new Date().toISOString();
    state.pages = PAGES.map((pg, i) => ({ ...pg, order: i, createdAt: now, updatedAt: now }));
    changed = true;
  } else if (!state.settings.playPoliciesSeeded || !state.settings.flowkasePoliciesV2) {
    const now = new Date().toISOString();
    let nextOrder = state.pages.reduce((m, p) => Math.max(m, Number(p.order) || 0), -1) + 1;
    const syncSlugs = new Set(['privacy-policy', 'data-safety', 'account-deletion']);
    for (const pg of PAGES) {
      const idx = state.pages.findIndex((x) => x.slug === pg.slug || x.id === pg.id);
      if (idx === -1) {
        state.pages.push({ ...pg, order: nextOrder++, createdAt: now, updatedAt: now });
      } else if (!state.settings.flowkasePoliciesV2 && syncSlugs.has(pg.slug)) {
        state.pages[idx] = { ...state.pages[idx], title: pg.title, summary: pg.summary, body: pg.body, updatedAt: now };
      }
    }
    state.settings.playPoliciesSeeded = true;
    state.settings.flowkasePoliciesV2 = true;
    changed = true;
  }
  // These two switches did nothing before and stood at "off" while stock and production both worked.
  // Now that they do what they say, start them where the workspace really was.
  if (!state.settings.switchesLive) {
    Object.assign(state.settings, { trackStock: true, productionTracking: true, switchesLive: true });
    changed = true;
  }
  if (!state.settings.gstBillPrefix) { state.settings.gstBillPrefix = 'GST-'; changed = true; }
  if (!(Number(state.settings.gstBillNextNumber) >= 1)) { state.settings.gstBillNextNumber = 1; changed = true; }
  if (!state.settings.nonGstBillPrefix) { state.settings.nonGstBillPrefix = 'BILL-'; changed = true; }
  if (!(Number(state.settings.nonGstBillNextNumber) >= 1)) { state.settings.nonGstBillNextNumber = 1; changed = true; }

  for (const p of state.products || []) {
    if (p.gstStock == null && p.nonGstStock == null) {
      p.gstStock = Math.max(0, Math.floor(Number(p.stock) || 0));
      p.nonGstStock = 0;
      p.stock = p.gstStock;
      changed = true;
    } else {
      const g = Math.max(0, Math.floor(Number(p.gstStock) || 0));
      const ng = Math.max(0, Math.floor(Number(p.nonGstStock) || 0));
      if (p.gstStock !== g || p.nonGstStock !== ng || p.stock !== g + ng) {
        p.gstStock = g;
        p.nonGstStock = ng;
        p.stock = g + ng;
        changed = true;
      }
    }
  }
  for (const pay of state.payments || []) {
    if (!pay.billingMode) {
      pay.billingMode = /proforma/i.test(pay.type || '') ? 'gst' : (Number(pay.taxAmount) === 0 && /non[_ -]?gst/i.test(pay.type || '') ? 'non_gst' : 'gst');
      changed = true;
    }
  }
  state.whatsapp = { ...defs.whatsapp, ...(state.whatsapp || {}) };
  if (typeof state.whatsapp.welcomeReply === 'string' && /showkase/i.test(state.whatsapp.welcomeReply)) {
    state.whatsapp.welcomeReply = state.whatsapp.welcomeReply.replace(/showkase/gi, 'proposal board');
    changed = true;
  }
  for (const a of state.admins || []) {
    if (!a.role) { a.role = 'owner'; changed = true; }
    if (a.id === 'admin-1' && !a.loginId && !a.credentialsEdited && process.env.ADMIN_LOGIN_ID) {
      a.loginId = process.env.ADMIN_LOGIN_ID.toLowerCase();
      changed = true;
    }
    if (a.id === 'admin-dev' && !a.loginId && !a.credentialsEdited && process.env.DEV_ADMIN_LOGIN_ID && process.env.DEV_ADMIN_PASSWORD) {
      a.loginId = process.env.DEV_ADMIN_LOGIN_ID.toLowerCase();
      a.passwordHash = bcrypt.hashSync(process.env.DEV_ADMIN_PASSWORD, 10);
      changed = true;
    }
    if ((a.id === 'admin-dev' || String(a.loginId || '').toLowerCase() === 'piyushassudani' || a.id === 'admin-2') && a.twoFactorEnabled === undefined) {
      a.twoFactorEnabled = false;
      changed = true;
    }
  }
  if (
    Array.isArray(state.admins) &&
    process.env.DEV_ADMIN_LOGIN_ID &&
    process.env.DEV_ADMIN_PASSWORD &&
    !state.admins.some((a) => a.id === 'admin-dev')
  ) {
    state.admins.push({
      id: 'admin-dev',
      name: process.env.DEV_ADMIN_NAME || 'Secondary Owner',
      loginId: process.env.DEV_ADMIN_LOGIN_ID.toLowerCase(),
      role: 'owner',
      active: true,
      twoFactorEnabled: false,
      email: (process.env.DEV_ADMIN_EMAIL || '').toLowerCase(),
      passwordHash: bcrypt.hashSync(process.env.DEV_ADMIN_PASSWORD, 10),
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }
  const extraEmail = (process.env.EXTRA_ADMIN_EMAIL || '').toLowerCase();
  const extraLoginId = (process.env.EXTRA_ADMIN_LOGIN_ID || '').toLowerCase();
  const extraPass = process.env.EXTRA_ADMIN_PASSWORD || '';
  if (
    Array.isArray(state.admins) &&
    (extraEmail || extraLoginId) &&
    extraPass &&
    !state.admins.some((a) => a.id === 'admin-2' || (extraEmail && String(a.email || '').toLowerCase() === extraEmail))
  ) {
    state.admins.push({
      id: 'admin-2',
      name: process.env.EXTRA_ADMIN_NAME || 'Workspace Admin',
      loginId: extraLoginId,
      role: 'owner',
      active: true,
      twoFactorEnabled: false,
      email: extraEmail,
      passwordHash: bcrypt.hashSync(extraPass, 10),
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }
  return changed;
}

const useMongo = process.env.DB_DRIVER === 'mongodb' || Boolean(process.env.MONGODB_URI);
export let dbDriver = useMongo ? 'mongodb' : 'postgres';

const storeOpts = {
  serviceName: 'app-backend',
  defaultDbName: 'koncept_app',
  buildInitialSeed: buildAppSeed,
  migrateState,
};

let activeStore = (useMongo ? createMongoStore : createPgStore)(storeOpts);

export async function loadDb() {
  try {
    return await activeStore.loadDb();
  } catch (err) {
    if (useMongo && process.env.NODE_ENV !== 'production' && dbDriver === 'mongodb') {
      console.warn(`[app-backend:db] MongoDB connection failed (${err.message}). Falling back to local PostgreSQL.`);
      try { await activeStore.close(); } catch {}
      dbDriver = 'postgres';
      activeStore = createPgStore(storeOpts);
      return activeStore.loadDb();
    }
    throw err;
  }
}

export const getPool = (...a) => activeStore.getPool(...a);
export const pingDb = (...a) => activeStore.pingDb(...a);
export const resetWithSeed = (...a) => activeStore.resetWithSeed(...a);
export const withTransaction = (...a) => activeStore.withTransaction(...a);
// Every write is announced here, so live updates cannot miss a screen or a route.
let onWrite = null;
export const listenToWrites = (fn) => { onWrite = fn; };
const announce = (name, row, op) => { try { if (row) onWrite?.(name, row, op); } catch {} };

export const atomicStockDelta = async (client, lines, ...rest) => {
  const out = await activeStore.atomicStockDelta(client, lines, ...rest);
  for (const l of lines || []) announce('products', { id: l.productId }, 'update');
  return out;
};
export const atomicPoTransition = (...a) => activeStore.atomicPoTransition(...a);
export const runIdempotent = (...a) => activeStore.runIdempotent(...a);
export const flush = (...a) => activeStore.flush(...a);
export const close = (...a) => activeStore.close(...a);
export const col = (...a) => activeStore.col(...a);
export const getSettings = (...a) => activeStore.getSettings(...a);
export const setSettings = (patch) => { const st = activeStore.setSettings(patch); announce('settings', { id: 'settings', keys: Object.keys(patch || {}) }, 'update'); return st; };
export const getRoot = (...a) => activeStore.getRoot(...a);
export const patchRoot = (...a) => activeStore.patchRoot(...a);
export const findById = (...a) => activeStore.findById(...a);
export const insert = (name, doc) => { const row = activeStore.insert(name, doc); announce(name, row, 'insert'); return row; };
export const update = (name, id, patch) => { const row = activeStore.update(name, id, patch); announce(name, row, 'update'); return row; };
export const remove = (name, id) => { const done = activeStore.remove(name, id); if (done) announce(name, { id }, 'remove'); return done; };
export const save = (...a) => activeStore.save(...a);
export const getRolesMatrix = (...a) => activeStore.getRolesMatrix(...a);
export const getErrorLogs = (...a) => activeStore.getErrorLogs(...a);
export const getSnapshot = (...a) => activeStore.getSnapshot(...a);
export const upsertRowDirect = (...a) => activeStore.upsertRowDirect(...a);

export { uid, code, slugify };

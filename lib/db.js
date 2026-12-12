import bcrypt from 'bcryptjs';
import { DEFAULT_SETTINGS, buildSeed as buildAppSeed, workspaceDefaults } from './seedData.js';
import { createPgStore, uid, code, slugify } from './infra/pgAdapter.js';
import { createMongoStore } from './infra/mongoAdapter.js';

function migrateState(state) {
  let changed = false;
  const defs = workspaceDefaults();
  for (const k of [
    'users', 'orders', 'quotes', 'showcases', 'coupons', 'leads', 'activities',
    'stockMoves', 'reviews', 'resets', 'payments', 'carts', 'traffic', 'audit',
    'suppliers', 'giftBoxes', 'samples', 'purchaseOrders', 'dispatches', 'mockups', 'team',
    'waContacts', 'waLists', 'waMessages', 'waCampaigns', 'waTemplates', 'waMedia', 'waWebhookLogs',
  ]) {
    if (!state[k]) {
      state[k] = defs[k] || [];
      changed = true;
    }
  }
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  state.whatsapp = { ...defs.whatsapp, ...(state.whatsapp || {}) };
  if (typeof state.whatsapp.welcomeReply === 'string' && /showkase/i.test(state.whatsapp.welcomeReply)) {
    state.whatsapp.welcomeReply = state.whatsapp.welcomeReply.replace(/showkase/gi, 'proposal board');
    changed = true;
  }
  for (const a of state.admins || []) {
    if (!a.role) { a.role = 'owner'; changed = true; }
    if (a.id === 'admin-1' && !a.loginId && !a.credentialsEdited) {
      a.loginId = (process.env.ADMIN_LOGIN_ID || 'konceptstudio').toLowerCase();
      changed = true;
    }
    if (a.id === 'admin-dev' && !a.loginId && !a.credentialsEdited) {
      a.loginId = (process.env.DEV_ADMIN_LOGIN_ID || 'piyushassudani').toLowerCase();
      a.passwordHash = bcrypt.hashSync(process.env.DEV_ADMIN_PASSWORD || '9413879444', 10);
      changed = true;
    }
  }
  if (Array.isArray(state.admins) && !state.admins.some((a) => a.id === 'admin-dev')) {
    state.admins.push({
      id: 'admin-dev',
      name: 'Piyush Assudani',
      loginId: (process.env.DEV_ADMIN_LOGIN_ID || 'piyushassudani').toLowerCase(),
      role: 'owner',
      active: true,
      email: (process.env.DEV_ADMIN_EMAIL || 'piyushassudani96@gmail.com').toLowerCase(),
      passwordHash: bcrypt.hashSync(process.env.DEV_ADMIN_PASSWORD || '9413879444', 10),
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
export const atomicStockDelta = (...a) => activeStore.atomicStockDelta(...a);
export const atomicPoTransition = (...a) => activeStore.atomicPoTransition(...a);
export const runIdempotent = (...a) => activeStore.runIdempotent(...a);
export const flush = (...a) => activeStore.flush(...a);
export const close = (...a) => activeStore.close(...a);
export const col = (...a) => activeStore.col(...a);
export const getSettings = (...a) => activeStore.getSettings(...a);
export const setSettings = (...a) => activeStore.setSettings(...a);
export const getRoot = (...a) => activeStore.getRoot(...a);
export const patchRoot = (...a) => activeStore.patchRoot(...a);
export const findById = (...a) => activeStore.findById(...a);
export const insert = (...a) => activeStore.insert(...a);
export const update = (...a) => activeStore.update(...a);
export const remove = (...a) => activeStore.remove(...a);
export const save = (...a) => activeStore.save(...a);
export const getRolesMatrix = (...a) => activeStore.getRolesMatrix(...a);
export const getErrorLogs = (...a) => activeStore.getErrorLogs(...a);
export const getSnapshot = (...a) => activeStore.getSnapshot(...a);
export const upsertRowDirect = (...a) => activeStore.upsertRowDirect(...a);

export { uid, code, slugify };

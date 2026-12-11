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
  for (const a of state.admins || []) if (!a.role) { a.role = 'owner'; changed = true; }
  return changed;
}

const useMongo = process.env.DB_DRIVER === 'mongodb' || Boolean(process.env.MONGODB_URI);
export const dbDriver = useMongo ? 'mongodb' : 'postgres';

const store = (useMongo ? createMongoStore : createPgStore)({
  serviceName: 'app-backend',
  defaultDbName: 'koncept_app',
  buildInitialSeed: buildAppSeed,
  migrateState,
});

export const {
  getPool,
  pingDb,
  loadDb,
  resetWithSeed,
  withTransaction,
  atomicStockDelta,
  atomicPoTransition,
  runIdempotent,
  flush,
  close,
  col,
  getSettings,
  setSettings,
  getRoot,
  patchRoot,
  findById,
  insert,
  update,
  remove,
  save,
  getRolesMatrix,
  getErrorLogs,
  getSnapshot,
  upsertRowDirect,
} = store;

export { uid, code, slugify };

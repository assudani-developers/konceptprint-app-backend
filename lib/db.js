import { DEFAULT_SETTINGS, buildSeed as buildAppSeed, workspaceDefaults } from './seedData.js';
import { createPgStore, uid, code, slugify } from './infra/pgAdapter.js';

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
  for (const a of state.admins || []) if (!a.role) { a.role = 'owner'; changed = true; }
  return changed;
}

const store = createPgStore({
  serviceName: 'app-backend',
  defaultDbName: 'koncept_app',
  buildInitialSeed: buildAppSeed,
  migrateState,
});

export const {
  getPool,
  loadDb,
  resetWithSeed,
  withTransaction,
  atomicStockDelta,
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
  getSnapshot,
  upsertRowDirect,
} = store;

export { uid, code, slugify };

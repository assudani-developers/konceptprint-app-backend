import crypto from 'crypto';
import { MongoClient } from 'mongodb';
import {
  acquireLock,
  releaseLock,
  cacheDelPrefix,
  connectRedis,
  createRedisSubscriber,
  getRedis,
  isRedisReady,
} from './redisClient.js';

const ROLES_SEED = [
  { id: 'owner', name: 'Owner', description: 'Full system access including billing, staff, and security settings' },
  { id: 'manager', name: 'Manager', description: 'Operations, storefront, catalogue, orders, quotes, and reporting' },
  { id: 'sales', name: 'Sales', description: 'Quotes, proposal board links, CRM leads, WhatsApp desk, and orders' },
  { id: 'production', name: 'Production', description: 'Mockup proofs, print queue, purchase orders, and inventory' },
  { id: 'dispatch', name: 'Dispatch', description: 'Packing, dispatches, tracking numbers, and sample pickups' },
  { id: 'viewer', name: 'Viewer', description: 'Read-only access to dashboards, analytics, and reports' },
];

const PERMISSIONS_SEED = [
  { id: 'perm_view_dashboard', key: 'view_dashboard', description: 'View dashboard overview', module: 'analytics' },
  { id: 'perm_view_analytics', key: 'view_analytics', description: 'View sales and conversion analytics', module: 'analytics' },
  { id: 'perm_view_reports', key: 'view_reports', description: 'View stock ledger and activity reports', module: 'reports' },
  { id: 'perm_view_audit', key: 'view_audit', description: 'View audit and error logs', module: 'security' },
  { id: 'perm_create_order', key: 'create_order', description: 'Create manual or showcase orders', module: 'orders' },
  { id: 'perm_manage_orders', key: 'manage_orders', description: 'Update order statuses and dispatch details', module: 'orders' },
  { id: 'perm_view_billing', key: 'view_billing', description: 'View invoices and payment ledger', module: 'billing' },
  { id: 'perm_record_payment', key: 'record_payment', description: 'Record manual payments and reconcile transactions', module: 'billing' },
  { id: 'perm_refund_payment', key: 'refund_payment', description: 'Issue customer refunds', module: 'billing' },
  { id: 'perm_manage_quotes', key: 'manage_quotes', description: 'Create and manage bulk quotes and RFQs', module: 'quotes' },
  { id: 'perm_manage_leads', key: 'manage_leads', description: 'Manage CRM leads pipeline and follow-ups', module: 'crm' },
  { id: 'perm_manage_showcases', key: 'manage_showcases', description: 'Create and share client proposal boards', module: 'showcases' },
  { id: 'perm_manage_customers', key: 'manage_customers', description: 'View and update customer/reseller profiles', module: 'crm' },
  { id: 'perm_manage_catalogue', key: 'manage_catalogue', description: 'Manage products, categories, coupons and gift boxes', module: 'catalogue' },
  { id: 'perm_manage_inventory', key: 'manage_inventory', description: 'Adjust inventory stock and sample loans', module: 'inventory' },
  { id: 'perm_manage_suppliers', key: 'manage_suppliers', description: 'Manage supplier directory', module: 'procurement' },
  { id: 'perm_manage_po', key: 'manage_po', description: 'Create and receive purchase orders', module: 'procurement' },
  { id: 'perm_manage_storefront', key: 'manage_storefront', description: 'Manage storefront hero and CMS pages', module: 'cms' },
  { id: 'perm_manage_settings', key: 'manage_settings', description: 'Modify store, tax, and channel settings', module: 'settings' },
  { id: 'perm_manage_whatsapp', key: 'manage_whatsapp', description: 'Use WhatsApp Web inbox and assistant', module: 'whatsapp' },
  { id: 'perm_manage_staff', key: 'manage_staff', description: 'Create, edit and deactivate staff accounts', module: 'rbac' },
  { id: 'perm_delete_user', key: 'delete_user', description: 'Delete staff or customer accounts', module: 'rbac' },
];

const ROLE_PERM_KEYS = {
  owner: PERMISSIONS_SEED.map((p) => p.key),
  manager: PERMISSIONS_SEED.map((p) => p.key).filter((k) => k !== 'manage_staff' && k !== 'delete_user'),
  sales: ['view_dashboard', 'view_billing', 'create_order', 'manage_orders', 'manage_quotes', 'manage_leads', 'manage_showcases', 'manage_customers', 'manage_whatsapp'],
  production: ['view_dashboard', 'manage_orders', 'manage_quotes', 'manage_catalogue', 'manage_inventory', 'manage_suppliers', 'manage_po'],
  dispatch: ['view_dashboard', 'manage_orders', 'manage_inventory', 'view_reports'],
  viewer: ['view_dashboard', 'view_analytics', 'view_reports', 'view_billing'],
};

const KNOWN_COLLECTIONS = [
  'users', 'admins', 'categories', 'products', 'orders', 'payments', 'stockMoves', 'audit', 'errorLogs',
  'quotes', 'showcases', 'coupons', 'leads', 'activities', 'reviews', 'resets', 'carts', 'traffic',
  'suppliers', 'giftBoxes', 'giftBuilds', 'jobWork', 'samples', 'purchaseOrders', 'dispatches', 'mockups', 'team',
  'waContacts', 'waLists', 'waMessages', 'waCampaigns', 'waTemplates', 'waMedia', 'waWebhookLogs',
  'waWebLogs', 'waAssistantMessages',
];

const stripInternalId = (doc) => {
  if (!doc || typeof doc !== 'object') return doc;
  const { _id, ...rest } = doc;
  return rest;
};

export function createMongoStore({ serviceName, defaultDbName, buildInitialSeed, migrateState }) {
  const INSTANCE_ID = crypto.randomUUID();
  const SYNC_CHANNEL = `${process.env.REDIS_PREFIX || 'kp:mongo:'}sync`;
  let client = null;
  let db = null;
  let state = null;
  let writeChain = Promise.resolve();
  let syncSub = null;
  let loaded = false;

  const getUri = () => process.env.MONGODB_URI;
  const getDbName = () => process.env.MONGODB_DB || defaultDbName;

  async function ensureClient() {
    if (!client) {
      const uri = getUri();
      if (!uri) throw new Error('MONGODB_URI is required when using the MongoDB adapter.');
      client = new MongoClient(uri, {
        maxPoolSize: Number(process.env.MONGO_POOL_MAX) || 12,
        minPoolSize: 1,
        serverSelectionTimeoutMS: 8000,
        socketTimeoutMS: 20000,
      });
      await client.connect();
      db = client.db(getDbName());
    }
    return db;
  }

  function queueWrite(fn) {
    const p = writeChain.then(fn).catch((err) => {
      console.error(`[${serviceName}:mongo] async write error:`, err.message);
    });
    writeChain = p;
    return p;
  }

  function publishSync(msg) {
    cacheDelPrefix('api:').catch(() => {});
    if (!isRedisReady()) return;
    try {
      getRedis().publish(SYNC_CHANNEL, JSON.stringify({ instanceId: INSTANCE_ID, ...msg })).catch(() => {});
    } catch {}
  }

  function applySyncMessage(raw) {
    try {
      const msg = JSON.parse(raw);
      if (!msg || msg.instanceId === INSTANCE_ID || !state) return;
      const { op, colName, id, doc } = msg;
      if (op === 'root') {
        state[colName] = doc;
        return;
      }
      if (!state[colName]) state[colName] = [];
      const list = state[colName];
      if (op === 'upsert' && doc) {
        const idx = list.findIndex((x) => x.id === id);
        if (idx === -1) list.unshift(doc);
        else list[idx] = doc;
      } else if (op === 'delete') {
        const idx = list.findIndex((x) => x.id === id);
        if (idx !== -1) list.splice(idx, 1);
      }
    } catch {}
  }

  async function ensureIndexesAndRbac(database) {
    await Promise.all([
      database.collection('idempotency_keys').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      database.collection('users').createIndex({ email: 1 }),
      database.collection('admins').createIndex({ email: 1 }),
      database.collection('categories').createIndex({ slug: 1 }),
      database.collection('products').createIndex({ slug: 1 }),
      database.collection('orders').createIndex({ number: 1 }),
      database.collection('stockMoves').createIndex({ createdAt: -1 }),
      database.collection('errorLogs').createIndex({ createdAt: -1 }),
      database.collection('audit').createIndex({ createdAt: -1 }),
    ]).catch(() => {});

    const rolesCount = await database.collection('roles').countDocuments();
    if (rolesCount === 0) {
      await database.collection('roles').bulkWrite(
        ROLES_SEED.map((r) => ({ replaceOne: { filter: { _id: r.id }, replacement: { _id: r.id, ...r }, upsert: true } }))
      );
      await database.collection('permissions').bulkWrite(
        PERMISSIONS_SEED.map((p) => ({ replaceOne: { filter: { _id: p.id }, replacement: { _id: p.id, ...p }, upsert: true } }))
      );
      const mappings = [];
      for (const [roleId, keys] of Object.entries(ROLE_PERM_KEYS)) {
        for (const k of keys) {
          mappings.push({ role_id: roleId, permission_id: `perm_${k}`, key: k });
        }
      }
      if (mappings.length) {
        await database.collection('role_permissions').deleteMany({});
        await database.collection('role_permissions').insertMany(mappings);
      }
    }
  }

  async function upsertRoot(database, key, value, session) {
    await database.collection('app_config').replaceOne(
      { _id: key },
      { _id: key, key, value: value || {}, updatedAt: new Date().toISOString() },
      { upsert: true, ...(session ? { session } : {}) }
    );
  }

  async function upsertRow(database, colName, doc, session) {
    const now = new Date().toISOString();
    const id = String(doc.id);
    const payload = { ...doc, id, createdAt: doc.createdAt || now, updatedAt: doc.updatedAt || now };
    await database.collection(colName).replaceOne(
      { _id: id },
      { _id: id, ...payload },
      { upsert: true, ...(session ? { session } : {}) }
    );
  }

  async function deleteRow(database, colName, id) {
    await database.collection(colName).deleteOne({ _id: String(id) });
  }

  async function seedFullState(database, seedData) {
    if (seedData.settings) await upsertRoot(database, 'settings', seedData.settings);
    if (seedData.whatsapp) await upsertRoot(database, 'whatsapp', seedData.whatsapp);
    for (const [key, val] of Object.entries(seedData)) {
      if (key === 'settings' || key === 'whatsapp' || !Array.isArray(val) || !val.length) continue;
      const ops = val.map((item) => {
        const id = String(item.id || `${key}-${Math.random().toString(36).slice(2, 8)}`);
        const doc = { ...item, id, createdAt: item.createdAt || new Date().toISOString() };
        return { replaceOne: { filter: { _id: id }, replacement: { _id: id, ...doc }, upsert: true } };
      });
      if (ops.length) await database.collection(key).bulkWrite(ops, { ordered: false });
    }
  }

  async function hydrateFromMongo(database) {
    const fresh = { settings: {}, whatsapp: {} };
    for (const c of KNOWN_COLLECTIONS) fresh[c] = [];

    const cfgDocs = await database.collection('app_config').find({}).toArray();
    for (const d of cfgDocs) fresh[d.key || d._id] = d.value || {};

    const colInfos = await database.listCollections().toArray();
    const existingNames = new Set(colInfos.map((c) => c.name));
    const loadList = [...new Set([...KNOWN_COLLECTIONS, ...existingNames])].filter(
      (n) => !['app_config', 'roles', 'permissions', 'role_permissions', 'idempotency_keys'].includes(n)
    );

    await Promise.all(
      loadList.map(async (colName) => {
        const cursor = database.collection(colName).find({}).sort({ createdAt: -1 });
        if (colName === 'stockMoves' || colName === 'audit' || colName === 'errorLogs') cursor.limit(2000);
        const docs = await cursor.toArray();
        fresh[colName] = docs.map(stripInternalId);
      })
    );
    return fresh;
  }

  async function loadDb() {
    if (loaded && state) return state;
    await connectRedis();
    const database = await ensureClient();
    await ensureIndexesAndRbac(database);

    const catCount = await database.collection('categories').countDocuments();
    if (catCount === 0) {
      await seedFullState(database, buildInitialSeed());
      console.log(`[${serviceName}] Seeded MongoDB Atlas (${getDbName()}) cleanly.`);
    }

    state = await hydrateFromMongo(database);
    if (migrateState) {
      const changed = migrateState(state);
      if (changed) await seedFullState(database, state);
    }

    if (isRedisReady() && !syncSub) {
      syncSub = createRedisSubscriber((_ch, msg) => applySyncMessage(msg));
      if (syncSub) {
        try {
          if (syncSub.status === 'wait') await syncSub.connect();
          await syncSub.subscribe(SYNC_CHANNEL);
        } catch {}
      }
    }
    loaded = true;
    return state;
  }

  async function resetWithSeed(seedData) {
    const database = await ensureClient();
    await ensureIndexesAndRbac(database);
    const colInfos = await database.listCollections().toArray();
    for (const c of colInfos) {
      if (['roles', 'permissions', 'role_permissions'].includes(c.name)) continue;
      await database.collection(c.name).deleteMany({});
    }
    await seedFullState(database, seedData);
    state = await hydrateFromMongo(database);
    cacheDelPrefix('api:').catch(() => {});
    return state;
  }

  async function withTransaction(fn) {
    await writeChain;
    await ensureClient();
    const session = client.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } finally {
      await session.endSession();
    }
  }

  async function atomicStockDelta(session, lines, { bucket = 'auto' } = {}) {
    const database = db || (await ensureClient());
    const ids = [...new Set(lines.map((l) => l.productId))].sort();
    if (!ids.length) return;
    const needGst = {};
    const needNonGst = {};
    const needAuto = {};
    for (const l of lines) {
      const q = Math.max(0, Math.floor(Number(l.qty || 0)));
      const t = l.taxType || bucket;
      if (t === 'gst') needGst[l.productId] = (needGst[l.productId] || 0) + q;
      else if (t === 'non_gst') needNonGst[l.productId] = (needNonGst[l.productId] || 0) + q;
      else needAuto[l.productId] = (needAuto[l.productId] || 0) + q;
    }

    for (const id of ids) {
      const existing = await database.collection('products').findOne({ _id: id }, { session });
      if (!existing) {
        const err = new Error('A product in your order is no longer available.');
        err.status = 400;
        throw err;
      }
      if (!existing.trackStock) continue;
      let curGst = existing.gstStock != null ? Math.max(0, Number(existing.gstStock) || 0) : Math.max(0, Number(existing.stock) || 0);
      let curNonGst = existing.nonGstStock != null ? Math.max(0, Number(existing.nonGstStock) || 0) : 0;
      const ng = needGst[id] || 0;
      const nng = needNonGst[id] || 0;
      let na = needAuto[id] || 0;
      if (ng > curGst) {
        const err = new Error(`Only ${curGst} pcs of ${existing.name} left in With-GST stock.`);
        err.status = 409;
        throw err;
      }
      if (nng > curNonGst) {
        const err = new Error(`Only ${curNonGst} pcs of ${existing.name} left in Without-GST stock.`);
        err.status = 409;
        throw err;
      }
      curGst -= ng;
      curNonGst -= nng;
      if (na > curGst + curNonGst) {
        const err = new Error(`Only ${curGst + curNonGst} pcs of ${existing.name} left in stock.`);
        err.status = 409;
        throw err;
      }
      if (na > 0) {
        const takeGst = Math.min(curGst, na);
        curGst -= takeGst;
        na -= takeGst;
        if (na > 0) curNonGst -= na;
      }
      const nextStock = curGst + curNonGst;
      const updated = await database.collection('products').findOneAndUpdate(
        { _id: id, trackStock: true, stock: { $gte: ng + nng + (needAuto[id] || 0) } },
        { $set: { gstStock: curGst, nonGstStock: curNonGst, stock: nextStock, updatedAt: new Date().toISOString() } },
        { session, returnDocument: 'after' }
      );
      if (!updated) {
        const err = new Error(`Insufficient stock for ${existing.name}.`);
        err.status = 409;
        throw err;
      }
      const memP = state.products.find((x) => x.id === id);
      if (memP) {
        memP.gstStock = updated.gstStock;
        memP.nonGstStock = updated.nonGstStock;
        memP.stock = updated.stock;
      }
    }
  }

  async function atomicPoTransition(id, nextStatus, balanceToPay, fallbackDoc) {
    await writeChain;
    const database = db || (await ensureClient());
    const session = client.startSession();
    let shouldCreditStock = false;
    try {
      await session.withTransaction(async () => {
        const cur = await database.collection('purchaseOrders').findOne({ _id: String(id) }, { session });
        const currentStatus = cur?.status || fallbackDoc?.status;
        shouldCreditStock = nextStatus === 'received' && currentStatus !== 'received';
        const nextDoc = {
          ...(cur ? stripInternalId(cur) : fallbackDoc),
          status: nextStatus,
          ...(balanceToPay != null ? { balanceToPay } : {}),
          updatedAt: new Date().toISOString(),
        };
        await database.collection('purchaseOrders').replaceOne(
          { _id: String(id) },
          { _id: String(id), ...nextDoc },
          { upsert: true, session }
        );
      });
    } finally {
      await session.endSession();
    }
    return shouldCreditStock;
  }

  const inProcLocks = new Map();
  async function withKeyMutex(lockKey, fn) {
    const prev = inProcLocks.get(lockKey) || Promise.resolve();
    let release;
    const next = new Promise((res) => { release = res; });
    const tail = prev.then(() => next, () => next);
    inProcLocks.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (inProcLocks.get(lockKey) === tail) inProcLocks.delete(lockKey);
    }
  }

  async function runIdempotent({ key, scope, payload, fn }) {
    if (!key) return fn();
    const cleanKey = String(key).trim().slice(0, 128);
    const reqHash = crypto.createHash('sha256').update(JSON.stringify(payload || {})).digest('hex');
    const lockName = `idem:${scope}:${cleanKey}`;
    const database = db || (await ensureClient());

    return withKeyMutex(lockName, async () => {
      let lockTok = null;
      for (let i = 0; i < 80; i++) {
        lockTok = await acquireLock(lockName, 10000);
        if (lockTok) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      try {
        const existing = await database.collection('idempotency_keys').findOne({
          _id: cleanKey,
          expiresAt: { $gt: new Date() },
        });
        if (existing) {
          if (existing.requestHash !== reqHash) {
            return { conflict: true, statusCode: 409, body: { error: 'Idempotency-Key already used with a different request payload.' } };
          }
          return { duplicate: true, statusCode: existing.statusCode, body: existing.responseBody };
        }

        const out = await fn();
        const statusCode = out.statusCode || 200;
        const body = out.body ?? out;
        if (statusCode < 500) {
          await database.collection('idempotency_keys').updateOne(
            { _id: cleanKey },
            {
              $setOnInsert: {
                _id: cleanKey,
                scope,
                requestHash: reqHash,
                statusCode,
                responseBody: body,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 24 * 3600e3),
              },
            },
            { upsert: true }
          );
        }
        return { duplicate: false, statusCode, body };
      } finally {
        if (lockTok) await releaseLock(lockName, lockTok);
      }
    });
  }

  const col = (name) => {
    if (!state) throw new Error('Database not loaded yet. Call await loadDb() first.');
    if (!state[name]) state[name] = [];
    return state[name];
  };

  const getSettings = () => state?.settings || {};
  const setSettings = (patch) => {
    state.settings = { ...(state.settings || {}), ...patch };
    queueWrite(async () => upsertRoot(await ensureClient(), 'settings', state.settings));
    publishSync({ op: 'root', colName: 'settings', doc: state.settings });
    return state.settings;
  };

  const getRoot = (key) => state[key];
  const patchRoot = (key, patch) => {
    state[key] = { ...(state[key] || {}), ...patch };
    queueWrite(async () => upsertRoot(await ensureClient(), key, state[key]));
    publishSync({ op: 'root', colName: key, doc: state[key] });
    return state[key];
  };

  const findById = (name, id) => col(name).find((x) => x.id === id);

  function insert(name, doc) {
    const now = new Date().toISOString();
    const row = { ...doc, id: doc.id || uid(), createdAt: doc.createdAt || now };
    col(name).unshift(row);
    queueWrite(async () => upsertRow(await ensureClient(), name, row));
    publishSync({ op: 'upsert', colName: name, id: row.id, doc: row });
    return row;
  }

  function update(name, id, patch) {
    const row = findById(name, id);
    if (!row) return null;
    Object.assign(row, patch, { updatedAt: new Date().toISOString() });
    queueWrite(async () => upsertRow(await ensureClient(), name, row));
    publishSync({ op: 'upsert', colName: name, id: row.id, doc: row });
    return row;
  }

  function remove(name, id) {
    const list = col(name);
    const i = list.findIndex((x) => x.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    queueWrite(async () => deleteRow(await ensureClient(), name, id));
    publishSync({ op: 'delete', colName: name, id });
    return true;
  }

  function save() {
    queueWrite(async () => {
      const database = await ensureClient();
      const ops = (state.products || []).map((p) => ({
        replaceOne: { filter: { _id: String(p.id) }, replacement: { _id: String(p.id), ...p }, upsert: true },
      }));
      if (ops.length) await database.collection('products').bulkWrite(ops, { ordered: false });
    });
    cacheDelPrefix('api:').catch(() => {});
  }

  async function pingDb() {
    const database = await ensureClient();
    const res = await database.command({ ping: 1 });
    return res?.ok === 1;
  }

  async function getRolesMatrix() {
    const database = await ensureClient();
    const [roles, permissions, mappings] = await Promise.all([
      database.collection('roles').find({}).sort({ _id: 1 }).toArray(),
      database.collection('permissions').find({}).sort({ module: 1, key: 1 }).toArray(),
      database.collection('role_permissions').find({}).toArray(),
    ]);
    return {
      roles: roles.map(stripInternalId),
      permissions: permissions.map(stripInternalId),
      mappings: mappings.map((m) => ({ role_id: m.role_id, key: m.key })),
    };
  }

  async function getErrorLogs() {
    const database = await ensureClient();
    const rows = await database.collection('errorLogs').find({}).sort({ createdAt: -1 }).limit(200).toArray();
    return rows.map(stripInternalId);
  }

  async function flush() {
    await writeChain;
  }

  async function close() {
    await flush();
    if (syncSub) try { await syncSub.quit(); } catch {}
    if (client) try { await client.close(); } catch {}
    client = null;
    db = null;
    loaded = false;
  }

  return {
    getPool: () => null,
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
    getSnapshot: async () => hydrateFromMongo(await ensureClient()),
    upsertRowDirect: async (colName, doc) => upsertRow(await ensureClient(), colName, doc),
    isDirectCollection: () => true,
  };
}

export const uid = () => crypto.randomBytes(8).toString('hex').slice(0, 12) + Date.now().toString(36).slice(-4);
export const code = (prefix) => `${prefix}-${Math.floor(100000 + Math.random() * 900000)}`;
export const slugify = (s = '') => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

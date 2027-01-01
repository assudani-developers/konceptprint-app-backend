import { createMediaRouter } from './lib/media.js';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { loadDb, close, insert, findById, getSnapshot, pingDb, dbDriver } from './lib/db.js';
import { identifyToken } from './lib/auth.js';
import {
  corsMiddleware,
  createErrorTracker,
  sanitizeRequestMiddleware,
  securityHeadersMiddleware,
} from './lib/infra/security.js';
import { closeRedis, createSmartRateLimiter, getQueueStats, isRedisReady } from './lib/infra/redisClient.js';
import { requestObservabilityMiddleware } from './lib/infra/observability.js';
import { startLiveUpdates } from './lib/live.js';
import { initRealtime } from './lib/infra/realtime.js';
import { runJsonBackup } from './lib/infra/backup.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import showcaseRoutes from './routes/showcases.js';
import quoteRoutes from './routes/quotes.js';
import orderRoutes from './routes/orders.js';
import customerRoutes from './routes/customers.js';
import workspaceRoutes from './routes/workspace.js';
import { requireStaff } from './lib/auth.js';
import { createWaRouter, createWaWebhookRouter } from './routes/wa.js';
import { waWeb } from './services/waWebClient.js';
import uploadRoutes, { UPLOAD_DIR } from './routes/uploads.js';
import { renderShowcasePage } from './lib/showcasePage.js';
import { renderInvoicePage, renderOrderInvoicePage } from './lib/invoicePage.js';
import { renderNotePage } from './lib/notePages.js';
import { renderGiftPage } from './lib/giftPage.js';
import { renderPolicyPage } from './lib/policyPage.js';
import { createCatalogueRouter } from './lib/cataloguePage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHARED_UPLOADS = path.join(__dirname, '..', 'website-backend', 'uploads');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');

await loadDb();

const app = express();
const server = http.createServer(app);
initRealtime(server, {
  identify: identifyToken,
  canWatchOrder: (id, { who }) => { const o = findById('orders', id); return !!o && (who?.staff || !o.userId || o.userId === who?.sub); },
});
startLiveUpdates();
// A 200 MB product video on a slow phone line needs longer than Node's 5 minutes.
server.requestTimeout = 15 * 60e3;

export const errorTracker = createErrorTracker({
  serviceName: 'app-backend',
  onRecord: async (entry) => {
    try { insert('errorLogs', entry); } catch {}
  },
});

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use(requestObservabilityMiddleware());
app.use(securityHeadersMiddleware());
app.use(corsMiddleware());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(sanitizeRequestMiddleware);

const staticOpts = {
  maxAge: '30d',
  setHeaders: (res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; media-src 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  },
};
app.use('/uploads', express.static(UPLOAD_DIR, staticOpts));

const ALLOWED_IMG_HOSTS = new Set(['konceptwebsite.piyushassudani.in', 'res.cloudinary.com', 'konceptapp.piyushassudani.in']);
app.get('/api/img', async (req, res) => {
  try {
    const raw = String(req.query.u || '').trim();
    if (!raw) return res.status(400).end();
    const u = new URL(raw);
    if (!['https:', 'http:'].includes(u.protocol) || !ALLOWED_IMG_HOSTS.has(u.hostname.toLowerCase())) {
      return res.status(403).end();
    }
    const upstream = await fetch(u.toString(), { signal: AbortSignal.timeout(8000) });
    if (!upstream.ok) return res.status(upstream.status).end();
    const ct = upstream.headers.get('content-type') || 'image/webp';
    if (!ct.toLowerCase().startsWith('image/')) return res.status(415).end();
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return res.status(413).end();
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.send(buf);
  } catch {
    return res.status(502).end();
  }
});
app.use('/board-assets', express.static(path.join(__dirname, 'public', 'board'), { maxAge: '1h' }));
app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), {
  maxAge: '30d',
  setHeaders: (res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  },
}));
app.get('/favicon.png', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'favicon.png')));
app.get('/favicon.ico', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'favicon.png')));
if (fs.existsSync(SHARED_UPLOADS)) {
  app.use('/uploads', express.static(SHARED_UPLOADS, staticOpts));
}

app.use(createMediaRouter());
app.get('/', (_req, res) => res.json({ service: 'FlowKase Studio API', health: '/api/health' }));
app.get('/showcase/:slug', renderShowcasePage);
app.get('/board/:slug', renderShowcasePage);
app.get('/invoice/:id', renderInvoicePage);
app.get('/order-invoice/:id', renderOrderInvoicePage);
app.get('/note/:kind/:id', renderNotePage);
app.get('/gift/:id', renderGiftPage);
app.get('/policies', (req, res) => renderPolicyPage(req, res, 'privacy-policy'));
app.get('/policies/:slug', (req, res) => renderPolicyPage(req, res));
app.get('/privacy-policy', (req, res) => renderPolicyPage(req, res, 'privacy-policy'));
app.get('/privacy', (req, res) => renderPolicyPage(req, res, 'privacy-policy'));
app.get('/terms', (req, res) => renderPolicyPage(req, res, 'terms-and-conditions'));
app.get('/terms-and-conditions', (req, res) => renderPolicyPage(req, res, 'terms-and-conditions'));
app.get('/refund-policy', (req, res) => renderPolicyPage(req, res, 'refund-cancellation-policy'));
app.get('/refund-cancellation-policy', (req, res) => renderPolicyPage(req, res, 'refund-cancellation-policy'));
app.get('/shipping-policy', (req, res) => renderPolicyPage(req, res, 'shipping-policy'));
app.get('/data-safety', (req, res) => renderPolicyPage(req, res, 'data-safety'));
app.get('/account-deletion', (req, res) => renderPolicyPage(req, res, 'account-deletion'));
app.get('/grievance-redressal', (req, res) => renderPolicyPage(req, res, 'grievance-redressal'));
app.get('/support', (req, res) => renderPolicyPage(req, res, 'grievance-redressal'));
app.use(createCatalogueRouter());
app.get('/api/health', async (_req, res) => {
  let dbOk = false;
  try {
    dbOk = await pingDb();
  } catch {}
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    service: 'koncept-app-backend',
    dbDriver,
    mongodb: dbDriver === 'mongodb' ? dbOk : false,
    postgres: dbDriver === 'postgres' ? dbOk : false,
    redis: isRedisReady(),
    queue: await getQueueStats(),
    uptimeSec: Math.round(process.uptime()),
  });
});

app.use('/api/workspace', createSmartRateLimiter({ tier: 'workspace', windowMs: 60e3, max: 400, banAfterHits: 1200, banSeconds: 600 }));
app.use('/api/auth', authRoutes);
app.use('/api', createSmartRateLimiter({ tier: 'public', windowMs: 60e3, max: 240, banAfterHits: 700, banSeconds: 600 }), catalogRoutes);
app.use('/api/showcases', showcaseRoutes);
app.use('/api/quotes', quoteRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/workspace/customers', requireStaff, customerRoutes);
app.use('/api/workspace', requireStaff, workspaceRoutes);
app.use('/api/wa', requireStaff, createWaRouter());
app.use('/api/webhook/whatsapp', createWaWebhookRouter());
app.use('/api/uploads', uploadRoutes);

app.use((req, res) => res.status(404).json({ error: `No route ${req.method} ${req.path}` }));
app.use(errorTracker.middleware);

const PORT = Number(process.env.PORT) || 5055;
server.listen(PORT, () => console.log(`Koncept App Backend (PG + Redis + Socket.io) -> http://localhost:${PORT}`));

const backupTimer = setInterval(() => {
  runJsonBackup({ backupDir: BACKUP_DIR, serviceName: 'app-backend', getSnapshot }).catch((e) => console.error('Backup failed:', e.message));
}, Math.max(60e3, Number(process.env.BACKUP_INTERVAL_MS) || 6 * 3600e3));
backupTimer.unref();

async function shutdown(sig) {
  console.log(`[app-backend] shutting down (${sig})...`);
  clearInterval(backupTimer);
  await waWeb.disconnect({ wipeAuth: false }).catch(() => {});
  server.closeAllConnections?.();
  server.close();
  await close();
  await closeRedis();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

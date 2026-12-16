import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pkg from 'whatsapp-web.js';
import QRCode from 'qrcode';

const { Client, LocalAuth, MessageMedia } = pkg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, '..', '.wwebjs_auth');
const CLIENT_ID = 'koncept-app';
const CHROME_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const STALE_INIT_MS = 95_000;

function clearStaleProfileLocks() {
  const sessionDir = path.join(AUTH_DIR, `session-${CLIENT_ID}`);
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
    try {
      fs.rmSync(path.join(sessionDir, name), { force: true });
    } catch {}
  }
}

function wipeSessionDir() {
  const sessionDir = path.join(AUTH_DIR, `session-${CLIENT_ID}`);
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  } catch {}
}

function detectChromeExecutable() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return undefined;
}

export function cleanPhone(raw = '') {
  const d = String(raw).replace(/\D/g, '');
  if (d.length === 10) return `91${d}`;
  return d;
}

class WaWebManager {
  constructor() {
    this.client = null;
    this.state = {
      status: 'disconnected', // disconnected | initializing | qr_ready | authenticated | connected | error
      qrDataUrl: null,
      phone: '',
      pushname: '',
      error: null,
      hasChrome: Boolean(detectChromeExecutable()),
      updatedAt: new Date().toISOString(),
    };
    this.events = [];
    this._onStatus = null;
    this._onInbound = null;
    this._onEvent = null;
  }

  getStatus() {
    return {
      ...this.state,
      hasChrome: Boolean(detectChromeExecutable()),
      recentEvents: this.events.slice(0, 30),
    };
  }

  _recordEvent(kind, title, detail = '', extra = {}) {
    const entry = {
      id: `wev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind,
      title,
      detail,
      at: new Date().toISOString(),
      ...extra,
    };
    this.events.unshift(entry);
    if (this.events.length > 60) this.events.length = 60;
    this._onEvent?.(entry);
    return entry;
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch, updatedAt: new Date().toISOString() };
    this._onStatus?.(this.getStatus());
  }

  async connect({ onStatus, onInbound, onEvent, _retriedFresh = false } = {}) {
    if (onStatus) this._onStatus = onStatus;
    if (onInbound) this._onInbound = onInbound;
    if (onEvent) this._onEvent = onEvent;

    if (this.client && ['initializing', 'qr_ready', 'authenticated', 'connected'].includes(this.state.status)) {
      const elapsed = Date.now() - new Date(this.state.updatedAt || 0).getTime();
      const staleInit = this.state.status === 'initializing' && elapsed > STALE_INIT_MS;
      if (!staleInit) return this.getStatus();
    }

    if (this.client) {
      const prev = this.client;
      this.client = null;
      await prev.destroy().catch(() => {});
    }
    clearStaleProfileLocks();

    const executablePath = detectChromeExecutable();
    this._setState({ status: 'initializing', qrDataUrl: null, error: null });
    this._recordEvent('browser_starting', 'WhatsApp Web browser starting', executablePath ? 'Headless Chrome launching for QR link' : 'Starting bundled browser', { status: 'initializing' });

    const client = new Client({
      authStrategy: new LocalAuth({ clientId: CLIENT_ID, dataPath: AUTH_DIR }),
      webVersionCache: { type: 'none' },
      userAgent: CHROME_USER_AGENT,
      authTimeoutMs: 45000,
      qrMaxRetries: 4,
      puppeteer: {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      },
    });
    this.client = client;
    let reachedAuth = false;

    client.on('qr', async (qr) => {
      if (this.client !== client) return;
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        this._setState({ status: 'qr_ready', qrDataUrl, error: null });
        this._recordEvent('qr_generated', 'QR code ready to scan', 'Scan from WhatsApp -> Linked Devices on your phone', { status: 'qr_ready' });
      } catch (err) {
        this._setState({ status: 'error', error: err.message });
        this._recordEvent('session_error', 'Failed to generate QR code', err.message, { status: 'error' });
      }
    });

    client.on('authenticated', () => {
      reachedAuth = true;
      if (this.client !== client) return;
      this._setState({ status: 'authenticated', qrDataUrl: null, error: null });
      this._recordEvent('authenticated', 'QR scanned, syncing WhatsApp chats', 'Phone linked with WhatsApp Web browser', { status: 'authenticated' });
    });

    client.on('ready', () => {
      reachedAuth = true;
      if (this.client !== client) return;
      const info = client.info || {};
      this._setState({
        status: 'connected',
        qrDataUrl: null,
        phone: info.wid?.user || '',
        pushname: info.pushname || 'WhatsApp Web',
        error: null,
      });
      this._recordEvent('session_ready', 'WhatsApp Web connected', `${info.pushname || 'Studio'} (+${info.wid?.user || ''})`, { status: 'connected', phone: info.wid?.user || '' });
    });

    client.on('auth_failure', (msg) => {
      if (this.client === client) this.client = null;
      client.destroy().catch(() => {});
      wipeSessionDir();
      this._setState({ status: 'error', qrDataUrl: null, error: String(msg || 'Authentication failed') });
      this._recordEvent('session_error', 'WhatsApp Web auth failed', String(msg || 'Authentication failed'), { status: 'error' });
    });

    client.on('disconnected', (reason) => {
      if (this.client === client) this.client = null;
      client.destroy().catch(() => {});
      clearStaleProfileLocks();
      this._setState({ status: 'disconnected', qrDataUrl: null, phone: '', pushname: '', error: String(reason || '') || null });
      this._recordEvent('session_disconnected', 'WhatsApp Web disconnected', String(reason || 'Session closed'), { status: 'disconnected' });
    });

    client.on('message', async (msg) => {
      try {
        if (!msg || msg.fromMe || msg.isStatus || String(msg.from || '').endsWith('@g.us')) return;
        const phone = String(msg.from || '').replace(/@.*$/, '');
        const contactInfo = await msg.getContact().catch(() => null);
        const pushname = contactInfo?.pushname || contactInfo?.name || '';
        const text = msg.body || (msg.hasMedia ? `[${msg.type || 'media'}]` : '');
        await this._onInbound?.({ phone, pushname, text, wamid: msg.id?._serialized || `ww.${Date.now()}` });
      } catch {}
    });

    client.initialize().catch(async (err) => {
      const wasActive = this.client === client;
      await client.destroy().catch(() => {});
      if (wasActive) this.client = null;
      const errMsg = err?.message || 'Could not launch WhatsApp Web browser';
      // Self-heal if an old/corrupted unauthenticated Chrome profile wedged WhatsApp Web startup
      if (wasActive && !reachedAuth && !_retriedFresh && /waiting failed|auth timeout|protocol|target closed/i.test(errMsg)) {
        wipeSessionDir();
        this._recordEvent('browser_reset', 'Resetting stale WhatsApp browser cache', 'Retrying with clean session profile', { status: 'initializing' });
        await this.connect({ _retriedFresh: true });
        return;
      }
      clearStaleProfileLocks();
      if (wasActive) {
        this._setState({ status: 'error', qrDataUrl: null, error: errMsg });
        this._recordEvent('session_error', 'WhatsApp Web browser failed', errMsg, { status: 'error' });
      }
    });

    return this.getStatus();
  }

  async disconnect({ wipeAuth = false } = {}) {
    const c = this.client;
    this.client = null;
    if (c) {
      try {
        if (wipeAuth) await c.logout().catch(() => {});
      } finally {
        try { await c.destroy(); } catch {}
      }
    }
    clearStaleProfileLocks();
    if (wipeAuth) {
      try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
    }
    this._setState({ status: 'disconnected', qrDataUrl: null, phone: '', pushname: '', error: null });
    this._recordEvent('session_disconnected', 'Device unlinked manually', wipeAuth ? 'Cleared saved browser session' : 'Paused session', { status: 'disconnected' });
    return this.getStatus();
  }

  async sendText(phoneRaw, body) {
    const phone = cleanPhone(phoneRaw);
    if (this.state.status !== 'connected' || !this.client) {
      return { success: true, simulated: true, messageId: `waweb.sim.${Date.now()}` };
    }
    try {
      const chatId = `${phone}@c.us`;
      const sent = await this.client.sendMessage(chatId, String(body || ''));
      return { success: true, simulated: false, messageId: sent?.id?._serialized || `waweb.${Date.now()}` };
    } catch (err) {
      return { success: false, error: err.message || 'Failed to send via WhatsApp Web' };
    }
  }

  async sendMedia(phoneRaw, { link, caption, localPath }) {
    const phone = cleanPhone(phoneRaw);
    if (this.state.status !== 'connected' || !this.client) {
      return { success: true, simulated: true, messageId: `waweb.sim.media.${Date.now()}` };
    }
    try {
      let media;
      if (localPath && fs.existsSync(localPath)) {
        media = MessageMedia.fromFilePath(localPath);
      } else if (/^https?:\/\//i.test(String(link || ''))) {
        media = await MessageMedia.fromUrl(link, { unsafeMime: true });
      } else {
        return await this.sendText(phoneRaw, caption || link);
      }
      const chatId = `${phone}@c.us`;
      const sent = await this.client.sendMessage(chatId, media, { caption: caption || '' });
      return { success: true, simulated: false, messageId: sent?.id?._serialized || `waweb.media.${Date.now()}` };
    } catch (err) {
      return { success: false, error: err.message || 'Failed to send media via WhatsApp Web' };
    }
  }
}

export const waWeb = new WaWebManager();

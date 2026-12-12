import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pkg from 'whatsapp-web.js';
import QRCode from 'qrcode';

const { Client, LocalAuth, MessageMedia } = pkg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, '..', '.wwebjs_auth');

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
    this._onStatus = null;
    this._onInbound = null;
  }

  getStatus() {
    return { ...this.state, hasChrome: Boolean(detectChromeExecutable()) };
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch, updatedAt: new Date().toISOString() };
    this._onStatus?.(this.getStatus());
  }

  async connect({ onStatus, onInbound } = {}) {
    if (onStatus) this._onStatus = onStatus;
    if (onInbound) this._onInbound = onInbound;

    if (this.client && ['initializing', 'qr_ready', 'authenticated', 'connected'].includes(this.state.status)) {
      return this.getStatus();
    }

    const executablePath = detectChromeExecutable();
    this._setState({ status: 'initializing', qrDataUrl: null, error: null });

    const client = new Client({
      authStrategy: new LocalAuth({ clientId: 'koncept-app', dataPath: AUTH_DIR }),
      puppeteer: {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      },
    });
    this.client = client;

    client.on('qr', async (qr) => {
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        this._setState({ status: 'qr_ready', qrDataUrl, error: null });
      } catch (err) {
        this._setState({ status: 'error', error: err.message });
      }
    });

    client.on('authenticated', () => {
      this._setState({ status: 'authenticated', qrDataUrl: null, error: null });
    });

    client.on('ready', () => {
      const info = client.info || {};
      this._setState({
        status: 'connected',
        qrDataUrl: null,
        phone: info.wid?.user || '',
        pushname: info.pushname || 'WhatsApp Web',
        error: null,
      });
    });

    client.on('auth_failure', (msg) => {
      this._setState({ status: 'error', qrDataUrl: null, error: String(msg || 'Authentication failed') });
    });

    client.on('disconnected', (reason) => {
      this.client = null;
      this._setState({ status: 'disconnected', qrDataUrl: null, phone: '', pushname: '', error: String(reason || '') || null });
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

    client.initialize().catch((err) => {
      this.client = null;
      this._setState({ status: 'error', qrDataUrl: null, error: err?.message || 'Could not launch WhatsApp Web browser' });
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
    if (wipeAuth) {
      try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
    }
    this._setState({ status: 'disconnected', qrDataUrl: null, phone: '', pushname: '', error: null });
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

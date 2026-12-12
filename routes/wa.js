import { Router } from 'express';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { col, findById, insert, update, remove, getRoot, patchRoot, getSettings } from '../lib/db.js';
import { waWeb, cleanPhone } from '../services/waWebClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_ROOT = path.join(__dirname, '..', 'uploads');
const sseClients = new Set();
const STATUS_PRIORITY = { failed: 0, sent: 1, delivered: 2, read: 3 };
const str = (v, n = 400) => String(v ?? '').trim().slice(0, n);
const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

function waConfig() {
  const cur = getRoot('whatsapp') || {};
  return {
    enabled: cur.enabled !== false,
    businessNumber: cur.businessNumber || waWeb.getStatus().phone || '',
    campaignDelayMs: Math.max(300, Math.min(10000, num(cur.campaignDelayMs, 1200))),
    welcomeReply: cur.welcomeReply || 'Hi! Thanks for messaging Koncept Print. Share your budget & qty and we will send a curated proposal board right away.',
    triggers: Array.isArray(cur.triggers) ? cur.triggers : [],
  };
}

function ensureWaSeeded() {
  if (col('waTemplates').length === 0) {
    insert('waTemplates', {
      id: 'tpl-showcase',
      name: 'client_board_invite',
      category: 'MARKETING',
      language: 'en_US',
      status: 'READY',
      headerType: 'NONE',
      body: 'Hi {{1}}, we curated a private corporate gifting & print proposal for {{2}}. Browse MOQs and approve your quote here: {{3}}',
      footer: 'Koncept Print Studio',
    });
    insert('waTemplates', {
      id: 'tpl-quote',
      name: 'quote_ready_alert',
      category: 'UTILITY',
      language: 'en_US',
      status: 'READY',
      headerType: 'NONE',
      body: 'Hello {{1}}, your custom quote {{2}} is ready for review. Open your link to approve mockups or submit PO.',
      footer: 'Koncept Print B2B Desk',
    });
    insert('waTemplates', {
      id: 'tpl-dispatch',
      name: 'order_dispatch_update',
      category: 'UTILITY',
      language: 'en_US',
      status: 'READY',
      headerType: 'NONE',
      body: 'Good news {{1}}! Order {{2}} has been dispatched via {{3}} (AWB: {{4}}).',
      footer: 'Koncept Print Logistics',
    });
  }
}

function findOrCreateContact(phoneRaw, nameFallback = '') {
  const phone = cleanPhone(phoneRaw);
  let contact = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
  if (!contact) {
    contact = insert('waContacts', {
      name: nameFallback || `+${phone}`,
      company: '',
      phone,
      email: '',
      tags: ['Inbound'],
      optedIn: true,
      lastInboundAt: null,
      lastMessageText: '',
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    });
  }
  return contact;
}

async function runAutoReply(contact, inboundText) {
  const cfg = waConfig();
  if (!cfg.enabled) return null;
  const txt = String(inboundText || '').toLowerCase();
  const triggers = (cfg.triggers || []).filter((t) => t.active !== false && t.keyword);
  const matched = triggers.find((t) => txt.includes(String(t.keyword).toLowerCase()));
  const replyBody = matched
    ? `${matched.reply}${matched.showcaseSlug ? `\nView board: /board/${matched.showcaseSlug}` : ''}`
    : (col('waMessages').filter((m) => m.contactId === contact.id && m.direction === 'inbound').length <= 1 ? cfg.welcomeReply : '');
  if (!replyBody) return null;

  const sent = await waWeb.sendText(contact.phone, replyBody);
  if (!sent.success) return null;

  const msg = insert('waMessages', {
    contactId: contact.id,
    direction: 'outbound',
    type: 'text',
    body: replyBody,
    wamid: sent.messageId,
    simulated: !!sent.simulated,
    status: 'sent',
    autoReply: true,
    timestamp: new Date().toISOString(),
  });
  update('waContacts', contact.id, { lastMessageText: replyBody, lastMessageAt: msg.timestamp });
  broadcast('message', { contactId: contact.id, message: msg });
  return msg;
}

async function handleInboundMessage({ phone, pushname, text, wamid }) {
  ensureWaSeeded();
  const contact = findOrCreateContact(phone, pushname);
  const ts = new Date().toISOString();
  const inbound = insert('waMessages', {
    contactId: contact.id,
    direction: 'inbound',
    type: 'text',
    body: text,
    wamid: wamid || `ww.in.${Date.now()}`,
    status: 'delivered',
    timestamp: ts,
  });
  update('waContacts', contact.id, {
    lastInboundAt: ts,
    lastMessageText: text,
    lastMessageAt: ts,
    unreadCount: (contact.unreadCount || 0) + 1,
  });
  broadcast('message', { contactId: contact.id, message: inbound });
  await runAutoReply(contact, text);
}

export function createWaWebhookRouter() {
  const w = Router();
  w.get('/', (_req, res) => res.json({ ok: true, mode: 'whatsapp-web-puppeteer', status: waWeb.getStatus().status }));
  w.post('/', (_req, res) => res.json({ ok: true, mode: 'whatsapp-web-puppeteer' }));
  return w;
}

// =========================================================================
// Main WhatsApp Web CRM Router (/api/wa)
// =========================================================================
export function createWaRouter() {
  const r = Router();

  r.use((_req, _res, next) => {
    ensureWaSeeded();
    next();
  });

  // Real-time SSE Stream for Live Chat & QR Session updates
  r.get('/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, webSession: waWeb.getStatus() })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
    }, 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // WhatsApp Web Puppeteer QR Session endpoints
  r.get('/web/status', (_req, res) => {
    res.json(waWeb.getStatus());
  });

  r.post('/web/connect', async (_req, res) => {
    const status = await waWeb.connect({
      onStatus: (s) => broadcast('web_status', s),
      onInbound: (m) => handleInboundMessage(m),
    });
    res.json(status);
  });

  r.post('/web/disconnect', async (req, res) => {
    const status = await waWeb.disconnect({ wipeAuth: req.body?.wipeAuth !== false });
    res.json(status);
  });

  r.get('/dashboard', (_req, res) => {
    const contacts = col('waContacts');
    const lists = col('waLists');
    const campaigns = col('waCampaigns');
    const messages = col('waMessages');
    const outbound = messages.filter((m) => m.direction === 'outbound');
    const inbound = messages.filter((m) => m.direction === 'inbound');

    const statusCount = { sent: 0, delivered: 0, read: 0, failed: 0 };
    for (const m of outbound) {
      if (m.status in statusCount) statusCount[m.status] += 1;
      else statusCount.sent += 1;
    }
    const deliveredOrRead = statusCount.delivered + statusCount.read;
    const deliveryRate = outbound.length > 0 ? ((deliveredOrRead / outbound.length) * 100).toFixed(1) : '100.0';

    res.json({
      totalLeads: contacts.length,
      totalLists: lists.length,
      totalCampaigns: campaigns.length,
      totalTemplates: col('waTemplates').length,
      totalMessagesSent: outbound.length,
      totalMessagesReceived: inbound.length,
      deliveryRate,
      campaignStatus: statusCount,
      recentInbound: inbound.slice(0, 8).map((m) => {
        const c = findById('waContacts', m.contactId) || {};
        return { ...m, contactName: c.name || 'Unknown', phone: c.phone || '' };
      }),
    });
  });

  r.get('/settings', (_req, res) => {
    const wa = waConfig();
    const store = getSettings();
    res.json({
      enabled: wa.enabled,
      businessNumber: wa.businessNumber,
      campaignDelayMs: wa.campaignDelayMs,
      welcomeReply: wa.welcomeReply,
      triggers: wa.triggers,
      webSession: waWeb.getStatus(),
      storeName: store.storeName,
    });
  });

  r.put('/settings', (req, res) => {
    const updated = patchRoot('whatsapp', {
      ...(req.body.enabled != null ? { enabled: !!req.body.enabled } : {}),
      ...(req.body.businessNumber != null ? { businessNumber: str(req.body.businessNumber, 40) } : {}),
      ...(req.body.campaignDelayMs != null ? { campaignDelayMs: Math.max(300, Math.min(10000, num(req.body.campaignDelayMs, 1200))) } : {}),
      ...(req.body.welcomeReply != null ? { welcomeReply: str(req.body.welcomeReply, 600) } : {}),
      ...(Array.isArray(req.body.triggers) ? { triggers: req.body.triggers.slice(0, 30) } : {}),
    });
    res.json({ ok: true, whatsapp: updated, webSession: waWeb.getStatus() });
  });

  r.get('/contacts', (req, res) => {
    const q = str(req.query.q, 100).toLowerCase();
    let list = col('waContacts');
    if (q) {
      list = list.filter((c) => `${c.name} ${c.company} ${c.phone} ${c.email}`.toLowerCase().includes(q));
    }
    res.json(list);
  });

  r.post('/contacts', (req, res) => {
    const phone = cleanPhone(req.body.phone);
    const name = str(req.body.name, 120);
    if (!phone || phone.length < 10) return res.status(400).json({ error: 'Valid phone number is required' });
    const existing = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
    if (existing) return res.json(update('waContacts', existing.id, { name: name || existing.name, company: str(req.body.company || existing.company, 120), email: str(req.body.email || existing.email, 120) }));
    const row = insert('waContacts', {
      name: name || `+${phone}`,
      company: str(req.body.company, 120),
      phone,
      email: str(req.body.email, 120),
      tags: Array.isArray(req.body.tags) ? req.body.tags : ['Lead'],
      optedIn: req.body.optedIn !== false,
      lastInboundAt: null,
      lastMessageText: '',
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    });
    res.json(row);
  });

  r.post('/contacts/import', (req, res) => {
    const rows = Array.isArray(req.body.contacts) ? req.body.contacts : [];
    if (!rows.length) return res.status(400).json({ error: 'Provide at least one contact row' });
    let added = 0;
    let updatedCount = 0;
    const listId = str(req.body.listId, 80);
    const ids = [];
    for (const item of rows.slice(0, 500)) {
      const phone = cleanPhone(item.phone || item.mobile || '');
      if (!phone || phone.length < 10) continue;
      const name = str(item.name || item.contactName, 120) || `+${phone}`;
      const existing = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
      if (existing) {
        update('waContacts', existing.id, { name, company: str(item.company || existing.company, 120), email: str(item.email || existing.email, 120) });
        ids.push(existing.id);
        updatedCount += 1;
      } else {
        const created = insert('waContacts', {
          name,
          company: str(item.company, 120),
          phone,
          email: str(item.email, 120),
          tags: ['Imported'],
          optedIn: true,
          lastInboundAt: null,
          lastMessageText: '',
          lastMessageAt: new Date().toISOString(),
          unreadCount: 0,
        });
        ids.push(created.id);
        added += 1;
      }
    }
    if (listId) {
      const list = findById('waLists', listId);
      if (list) update('waLists', list.id, { contactIds: [...new Set([...(list.contactIds || []), ...ids])] });
    }
    res.json({ ok: true, added, updated: updatedCount, totalProcessed: ids.length });
  });

  r.patch('/contacts/:id', (req, res) => {
    const patch = {};
    if (req.body.name != null) patch.name = str(req.body.name, 120);
    if (req.body.company != null) patch.company = str(req.body.company, 120);
    if (req.body.email != null) patch.email = str(req.body.email, 120);
    if (req.body.optedIn != null) patch.optedIn = !!req.body.optedIn;
    if (Array.isArray(req.body.tags)) patch.tags = req.body.tags.slice(0, 12);
    const updated = update('waContacts', req.params.id, patch);
    if (!updated) return res.status(404).json({ error: 'Contact not found' });
    res.json(updated);
  });

  r.delete('/contacts/:id', (req, res) => res.json({ ok: remove('waContacts', req.params.id) }));

  r.get('/lists', (_req, res) => {
    res.json(col('waLists').map((l) => ({ ...l, count: (l.contactIds || []).length })));
  });

  r.post('/lists', (req, res) => {
    const name = str(req.body.name, 120);
    if (!name) return res.status(400).json({ error: 'List name is required' });
    const row = insert('waLists', { name, description: str(req.body.description, 300), contactIds: Array.isArray(req.body.contactIds) ? req.body.contactIds : [] });
    res.json(row);
  });

  r.patch('/lists/:id', (req, res) => {
    const updated = update('waLists', req.params.id, {
      ...(req.body.name != null ? { name: str(req.body.name, 120) } : {}),
      ...(Array.isArray(req.body.contactIds) ? { contactIds: [...new Set(req.body.contactIds)] } : {}),
    });
    if (!updated) return res.status(404).json({ error: 'List not found' });
    res.json(updated);
  });

  r.delete('/lists/:id', (req, res) => res.json({ ok: remove('waLists', req.params.id) }));

  r.get('/messages/conversations', (_req, res) => {
    const contacts = [...col('waContacts')].sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));
    res.json(contacts.map((c) => ({ ...c, window: { open: true } })));
  });

  r.get('/messages/inbound', (_req, res) => {
    const inbound = col('waMessages').filter((m) => m.direction === 'inbound').slice(0, 50);
    res.json(inbound.map((m) => ({ ...m, contact: findById('waContacts', m.contactId) })));
  });

  r.get('/messages/:contactId', (req, res) => {
    const contact = findById('waContacts', req.params.contactId);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    if (contact.unreadCount > 0) update('waContacts', contact.id, { unreadCount: 0 });
    const messages = col('waMessages')
      .filter((m) => m.contactId === contact.id)
      .sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));
    res.json({ contact, messages, window: { open: true } });
  });

  r.post('/messages/send', async (req, res) => {
    const contact = findById('waContacts', req.body.contactId) || (req.body.phone ? findOrCreateContact(req.body.phone, req.body.name) : null);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });

    const text = str(req.body.text, 4096);
    const mediaUrl = str(req.body.mediaUrl, 500);
    const mediaType = str(req.body.mediaType || 'image', 20);
    if (!text && !mediaUrl) return res.status(400).json({ error: 'Message text or media URL is required' });

    const localPath = mediaUrl.startsWith('/uploads/') ? path.join(UPLOADS_ROOT, path.basename(mediaUrl)) : '';
    const sent = mediaUrl
      ? await waWeb.sendMedia(contact.phone, { link: mediaUrl, localPath, caption: text })
      : await waWeb.sendText(contact.phone, text);

    if (!sent.success) return res.status(400).json({ error: sent.error });

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: mediaUrl ? mediaType : 'text',
      body: text || `[${mediaType}]`,
      mediaUrl: mediaUrl || null,
      wamid: sent.messageId,
      simulated: !!sent.simulated,
      status: sent.simulated ? 'delivered' : 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    res.json({ ok: true, message: msg, simulated: !!sent.simulated });
  });

  r.post('/messages/send-template', async (req, res) => {
    const contact = findById('waContacts', req.body.contactId);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    const tplName = str(req.body.templateName, 120);
    if (!tplName) return res.status(400).json({ error: 'Template name is required' });
    const tpl = col('waTemplates').find((t) => t.name === tplName);
    const params = Array.isArray(req.body.params) ? req.body.params : [];

    let rendered = tpl?.body || `Template: ${tplName}`;
    params.forEach((val, idx) => { rendered = rendered.replaceAll(`{{${idx + 1}}}`, String(val)); });

    const sent = await waWeb.sendText(contact.phone, rendered);
    if (!sent.success) return res.status(400).json({ error: sent.error });

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: 'template',
      templateName: tplName,
      body: rendered,
      wamid: sent.messageId,
      simulated: !!sent.simulated,
      status: sent.simulated ? 'delivered' : 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    res.json({ ok: true, message: msg });
  });

  r.post('/messages/simulate-inbound', async (req, res) => {
    const rawPhone = str(req.body.phone, 24);
    const contact = findById('waContacts', req.body.contactId) || (rawPhone ? findOrCreateContact(rawPhone, str(req.body.name, 80)) : null);
    if (!contact) return res.status(400).json({ error: 'contactId or phone is required' });
    const text = str(req.body.text, 1000);
    if (!text) return res.status(400).json({ error: 'Inbound text is required' });
    const ts = new Date().toISOString();
    const inbound = insert('waMessages', {
      contactId: contact.id,
      direction: 'inbound',
      type: 'text',
      body: text,
      wamid: `wamid.sim.in.${Date.now()}`,
      status: 'delivered',
      timestamp: ts,
    });
    update('waContacts', contact.id, {
      lastInboundAt: ts,
      lastMessageText: text,
      lastMessageAt: ts,
      unreadCount: (contact.unreadCount || 0) + 1,
    });
    broadcast('message', { contactId: contact.id, message: inbound });
    const autoReply = await runAutoReply(contact, text);
    res.json({ ok: true, inbound, autoReply });
  });

  r.get('/templates', (_req, res) => res.json(col('waTemplates')));

  r.post('/templates', (req, res) => {
    const name = str(req.body.name, 100).toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const body = str(req.body.body, 1024);
    if (!name || !body) return res.status(400).json({ error: 'Template name and body are required' });

    const row = insert('waTemplates', {
      name,
      category: str(req.body.category || 'MARKETING', 30).toUpperCase(),
      language: str(req.body.language || 'en_US', 20),
      status: 'READY',
      headerType: str(req.body.headerType || 'NONE', 20),
      body,
      footer: str(req.body.footer, 60),
    });
    res.json(row);
  });

  r.delete('/templates/:id', (req, res) => res.json({ ok: remove('waTemplates', req.params.id) }));

  r.get('/campaigns', (_req, res) => res.json(col('waCampaigns')));

  r.post('/campaigns', async (req, res) => {
    const name = str(req.body.name, 140);
    const templateName = str(req.body.templateName, 120);
    const listId = str(req.body.listId, 80);
    if (!name || !templateName) return res.status(400).json({ error: 'Campaign name and template are required' });

    const list = listId ? findById('waLists', listId) : null;
    const targetContacts = list
      ? col('waContacts').filter((c) => (list.contactIds || []).includes(c.id) && c.optedIn !== false)
      : col('waContacts').filter((c) => c.optedIn !== false);

    const tpl = col('waTemplates').find((t) => t.name === templateName);
    const cfg = waConfig();
    const vars = Array.isArray(req.body.variables) ? req.body.variables : [];
    const liveSession = waWeb.getStatus().status === 'connected';

    let sentCount = 0;
    let deliveredCount = 0;
    let failedCount = 0;

    for (let i = 0; i < targetContacts.length; i++) {
      const c = targetContacts[i];
      if (liveSession && i > 0) await new Promise((rWait) => setTimeout(rWait, cfg.campaignDelayMs));
      const filled = vars.map((v) => String(v).replaceAll('{{name}}', c.name || 'Partner').replaceAll('{{company}}', c.company || 'your team'));
      let rendered = tpl?.body || templateName;
      filled.forEach((val, idx) => { rendered = rendered.replaceAll(`{{${idx + 1}}}`, val); });
      rendered = rendered.replaceAll('{{1}}', c.name || 'there').replaceAll('{{2}}', c.company || 'your team').replaceAll('{{3}}', '/board/demo');

      const rSend = await waWeb.sendText(c.phone, rendered);
      if (rSend.success) {
        sentCount += 1;
        if (rSend.simulated) deliveredCount += 1;
        const m = insert('waMessages', {
          contactId: c.id,
          direction: 'outbound',
          type: 'template',
          templateName,
          body: rendered,
          wamid: rSend.messageId,
          simulated: !!rSend.simulated,
          status: rSend.simulated ? 'delivered' : 'sent',
          timestamp: new Date().toISOString(),
        });
        update('waContacts', c.id, { lastMessageText: rendered, lastMessageAt: m.timestamp });
      } else {
        failedCount += 1;
      }
    }

    const row = insert('waCampaigns', {
      name,
      listId: list?.id || '',
      listName: list?.name || 'All opted-in contacts',
      templateName,
      status: 'completed',
      totalRecipients: targetContacts.length,
      sent: sentCount,
      delivered: deliveredCount,
      read: 0,
      failed: failedCount,
      completedAt: new Date().toISOString(),
    });
    broadcast('campaign', row);
    res.json(row);
  });

  r.delete('/campaigns/:id', (req, res) => res.json({ ok: remove('waCampaigns', req.params.id) }));

  r.get('/media', (_req, res) => res.json(col('waMedia')));
  r.post('/media', (req, res) => {
    const title = str(req.body.title, 120);
    const url = str(req.body.url, 400);
    if (!title || !url) return res.status(400).json({ error: 'Media title and URL are required' });
    res.json(insert('waMedia', { title, url, type: str(req.body.type || 'image', 20) }));
  });
  r.delete('/media/:id', (req, res) => res.json({ ok: remove('waMedia', req.params.id) }));

  r.get('/webhook-logs', (_req, res) => res.json([]));

  return r;
}

import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { col, findById, insert, update, remove, getRoot, patchRoot, getSettings } from '../lib/db.js';
import { emitRealtime } from '../lib/infra/realtime.js';
import { waWeb, cleanPhone } from '../services/waWebClient.js';
import { runAssistantCommand } from '../lib/waAssistant.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_ROOT = path.join(__dirname, '..', 'uploads');
const sseClients = new Set();
const str = (v, n = 400) => String(v ?? '').trim().slice(0, n);

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

function recordWaEvent(ev = {}) {
  const entry = insert('waWebLogs', {
    kind: str(ev.kind || 'activity', 40),
    title: str(ev.title || 'WhatsApp Web activity', 180),
    detail: str(ev.detail || '', 400),
    phone: str(ev.phone || '', 30),
    status: str(ev.status || 'info', 30),
    simulated: !!ev.simulated,
    initiatedBy: str(ev.initiatedBy || 'System', 80),
    linkUrl: str(ev.linkUrl || '', 300),
    contactId: str(ev.contactId || '', 60),
    at: ev.at || new Date().toISOString(),
  });
  // Keep log table light (retain latest 160 events)
  const logs = col('waWebLogs');
  if (logs.length > 160) {
    const oldest = [...logs].sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0)).slice(0, logs.length - 160);
    for (const old of oldest) remove('waWebLogs', old.id);
  }
  broadcast('activity', entry);
  emitRealtime('workspace', 'wa:activity', entry);
  return entry;
}

function recentWaActivity(limit = 60) {
  return [...col('waWebLogs')]
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0))
    .slice(0, limit);
}

function waConfig() {
  const cur = getRoot('whatsapp') || {};
  const rawWelcome = String(cur.welcomeReply || '').trim();
  const welcomeReply = !rawWelcome
    ? 'Hi! Thanks for messaging FlowKase. Share your budget & qty and we will send a curated proposal board right away.'
    : rawWelcome.replace(/Koncept Print/gi, 'FlowKase');
  return {
    enabled: cur.enabled !== false,
    businessNumber: cur.businessNumber || waWeb.getStatus().phone || '',
    welcomeReply,
    triggers: Array.isArray(cur.triggers) ? cur.triggers : [],
  };
}

function ensureWaSeeded() {
  if (col('waTemplates').length === 0) {
    insert('waTemplates', {
      id: 'tpl-showcase',
      name: 'client_board_invite',
      category: 'PROPOSAL',
      body: 'Hi {{1}}, we curated a private corporate gifting & print proposal for {{2}}. Browse MOQs and approve your quote here: {{3}}',
      footer: 'FlowKase Studio',
    });
    insert('waTemplates', {
      id: 'tpl-quote',
      name: 'quote_ready_alert',
      category: 'QUOTE',
      body: 'Hello {{1}}, your custom quote {{2}} is ready for review. Open your link to approve mockups or submit PO.',
      footer: 'FlowKase B2B Desk',
    });
    insert('waTemplates', {
      id: 'tpl-dispatch',
      name: 'order_dispatch_update',
      category: 'DISPATCH',
      body: 'Good news {{1}}! Order {{2}} has been dispatched via {{3}} (AWB: {{4}}).',
      footer: 'FlowKase Logistics',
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

async function runAutoReply(contact, inboundText, originBase = '') {
  const cfg = waConfig();
  if (!cfg.enabled) return null;
  const txt = String(inboundText || '').toLowerCase();
  const triggers = (cfg.triggers || []).filter((t) => t.active !== false && t.keyword);
  const matched = triggers.find((t) => txt.includes(String(t.keyword).toLowerCase()));
  const base = String(originBase || getSettings().publicWebUrl || '').trim().replace(/\/+$/, '');
  const boardUrl = matched?.showcaseSlug ? (base ? `${base}/board/${matched.showcaseSlug}` : `/board/${matched.showcaseSlug}`) : '';
  const replyBody = matched
    ? `${matched.reply}${boardUrl ? `\nView board: ${boardUrl}` : ''}`
    : (col('waMessages').filter((m) => m.contactId === contact.id && m.direction === 'inbound').length <= 1 ? cfg.welcomeReply : '');
  if (!replyBody) return null;

  const sent = await waWeb.sendText(contact.phone, replyBody);
  if (!sent.success) {
    recordWaEvent({
      kind: 'send_failed',
      title: `Auto-reply failed for ${contact.name}`,
      detail: sent.error || 'Could not send via WhatsApp Web',
      phone: contact.phone,
      status: 'failed',
      initiatedBy: 'Auto-Reply Bot',
      contactId: contact.id,
    });
    return null;
  }

  const msg = insert('waMessages', {
    contactId: contact.id,
    direction: 'outbound',
    type: 'text',
    body: replyBody,
    wamid: sent.messageId,
    simulated: !!sent.simulated,
    status: sent.simulated ? 'queued' : 'sent',
    autoReply: true,
    timestamp: new Date().toISOString(),
  });
  update('waContacts', contact.id, { lastMessageText: replyBody, lastMessageAt: msg.timestamp });
  broadcast('message', { contactId: contact.id, message: msg });
  emitRealtime('workspace', 'wa:message', { contactId: contact.id, message: msg });

  recordWaEvent({
    kind: 'auto_reply',
    title: matched ? `Auto-reply triggered (#${matched.keyword})` : 'Welcome auto-reply initiated',
    detail: `To ${contact.name} (+${contact.phone}): ${replyBody.slice(0, 110)}`,
    phone: contact.phone,
    status: sent.simulated ? 'queued' : 'sent',
    simulated: !!sent.simulated,
    initiatedBy: 'Auto-Reply Bot',
    contactId: contact.id,
  });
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
  emitRealtime('workspace', 'wa:message', { contactId: contact.id, message: inbound });
  recordWaEvent({
    kind: 'inbound',
    title: `Inbound WhatsApp message from ${contact.name}`,
    detail: String(text || '').slice(0, 140),
    phone: contact.phone,
    status: 'received',
    simulated: false,
    initiatedBy: contact.name || `+${contact.phone}`,
    contactId: contact.id,
  });
  await runAutoReply(contact, text);
}

export function createWaWebhookRouter() {
  const w = Router();
  w.get('/', (_req, res) => res.json({ ok: true, mode: 'whatsapp-web-only', status: waWeb.getStatus().status }));
  w.post('/', (_req, res) => res.json({ ok: true, mode: 'whatsapp-web-only' }));
  return w;
}

const DISABLED_BULK = (_req, res) =>
  res.status(410).json({ error: 'Bulk messaging & Meta API are disabled. Use WhatsApp Web 1-to-1 chat or Assistant.' });

// =========================================================================
// Main WhatsApp Web CRM & Assistant Router (/api/wa) — WhatsApp Web Only
// =========================================================================
export function createWaRouter() {
  const r = Router();

  r.use((_req, _res, next) => {
    ensureWaSeeded();
    next();
  });

  // Real-time SSE Stream for Live Chat, Initiated Activity & QR Session updates
  r.get('/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, webSession: waWeb.getStatus(), activity: recentWaActivity(20) })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
    }, 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // WhatsApp Web Puppeteer QR Session & Initiated Activity Log
  r.get('/web/status', (_req, res) => {
    res.json({ ...waWeb.getStatus(), activity: recentWaActivity(40) });
  });

  r.get('/web/activity', (_req, res) => {
    res.json({ webSession: waWeb.getStatus(), activity: recentWaActivity(80) });
  });

  const waCallbacks = {
    onStatus: (s) => {
      broadcast('web_status', s);
      emitRealtime('workspace', 'wa:status', s);
    },
    onInbound: (m) => handleInboundMessage(m),
    onEvent: (ev) => recordWaEvent({ ...ev, initiatedBy: 'WhatsApp Web' }),
  };

  if (
    process.env.NODE_ENV !== 'test' &&
    !process.env.DISABLE_WA_AUTOCONNECT &&
    waWeb.hasSavedSession() &&
    waWeb.getStatus().status === 'disconnected'
  ) {
    setTimeout(() => {
      if (waWeb.getStatus().status === 'disconnected') {
        waWeb.connect(waCallbacks).catch(() => {});
      }
    }, 2500);
  }

  r.post('/web/connect', async (req, res) => {
    const rawPhone = str(req.body?.phoneNumber || req.body?.phone || '', 30);
    const cleanedPhone = rawPhone ? cleanPhone(rawPhone) : '';
    if (rawPhone && (cleanedPhone.length < 10 || cleanedPhone.length > 15)) {
      return res.status(400).json({ error: 'Enter a valid 10-digit WhatsApp phone number (e.g. 9928100644 or 919928100644).' });
    }
    const actor = req.staff?.name || 'Team';
    recordWaEvent({
      kind: 'session_requested',
      title: cleanedPhone ? 'Phone pairing code requested' : 'QR link session initiated',
      detail: cleanedPhone
        ? `${actor} requested a pairing code for +${cleanedPhone}`
        : `${actor} started WhatsApp Web QR connection`,
      status: 'initializing',
      initiatedBy: actor,
    });
    const status = await waWeb.connect({
      ...waCallbacks,
      phoneNumber: cleanedPhone,
    });
    res.json({ ...status, activity: recentWaActivity(40) });
  });

  r.post('/web/disconnect', async (req, res) => {
    const status = await waWeb.disconnect({ wipeAuth: req.body?.wipeAuth !== false });
    emitRealtime('workspace', 'wa:status', status);
    res.json({ ...status, activity: recentWaActivity(40) });
  });

  function buildDashboardPayload() {
    const contacts = col('waContacts');
    const messages = col('waMessages');
    const activity = recentWaActivity(40);
    const outbound = messages.filter((m) => m.direction === 'outbound');
    const inbound = messages.filter((m) => m.direction === 'inbound');

    const deliveryBreakdown = { sent: 0, queued: 0, autoReplies: 0, failed: 0 };
    for (const m of outbound) {
      if (m.autoReply) deliveryBreakdown.autoReplies += 1;
      if (m.status === 'failed') deliveryBreakdown.failed += 1;
      else if (m.status === 'queued' || m.simulated) deliveryBreakdown.queued += 1;
      else deliveryBreakdown.sent += 1;
    }

    return {
      mode: 'whatsapp-web-only',
      totalContacts: contacts.length,
      totalTemplates: col('waTemplates').length,
      totalMessagesSent: outbound.length,
      totalMessagesReceived: inbound.length,
      totalAssistantActions: col('waAssistantMessages').filter((m) => m.role === 'user').length,
      deliveryBreakdown,
      webSession: waWeb.getStatus(),
      recentActivity: activity,
      recentInbound: inbound.slice(0, 8).map((m) => {
        const c = findById('waContacts', m.contactId) || {};
        return { ...m, contactName: c.name || 'Unknown', phone: c.phone || '' };
      }),
    };
  }

  // Fast single-call bootstrap for instant tab switching in FlowKase app
  r.get('/bootstrap', (req, res) => {
    const webSession = waWeb.getStatus();
    const contacts = [...col('waContacts')].sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));
    const requestedId = str(req.query.contactId, 60);
    const activeContact = (requestedId && findById('waContacts', requestedId)) || contacts[0] || null;
    const threadMessages = activeContact
      ? col('waMessages')
          .filter((m) => m.contactId === activeContact.id)
          .sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0))
      : [];
    const wa = waConfig();
    const store = getSettings();
    const assistantMessages = [...col('waAssistantMessages')].sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
    res.json({
      dashboard: buildDashboardPayload(),
      conversations: contacts,
      selectedId: activeContact?.id || null,
      thread: activeContact ? { contact: activeContact, messages: threadMessages } : {},
      templates: col('waTemplates'),
      media: col('waMedia'),
      settings: {
        enabled: wa.enabled,
        businessNumber: wa.businessNumber,
        welcomeReply: wa.welcomeReply,
        triggers: wa.triggers,
        webSession,
        storeName: store.storeName,
      },
      assistantMessages,
      activity: recentWaActivity(60),
      webSession,
    });
  });

  // Direct WhatsApp Web send (used by Showcase/Order/Customer WhatsApp buttons when Web QR is linked)
  r.post('/web/send', async (req, res) => {
    const phone = cleanPhone(req.body.phone || '');
    const text = str(req.body.text, 4096);
    const mediaUrl = str(req.body.mediaUrl, 500);
    const name = str(req.body.name || req.body.clientName || '', 100);
    if (!phone || phone.length < 10) return res.status(400).json({ error: 'Valid client phone / WhatsApp number is required.' });
    if (!text && !mediaUrl) return res.status(400).json({ error: 'Message text is required.' });

    const st = waWeb.getStatus();
    if (st.status !== 'connected') {
      const waMe = `https://wa.me/${phone}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
      return res.json({ ok: false, connected: false, fallbackUrl: waMe, status: st.status });
    }

    const contact = findOrCreateContact(phone, name);
    const localPath = mediaUrl.startsWith('/uploads/') ? path.join(UPLOADS_ROOT, path.basename(mediaUrl)) : '';
    const sent = mediaUrl
      ? await waWeb.sendMedia(contact.phone, { link: mediaUrl, localPath, caption: text })
      : await waWeb.sendText(contact.phone, text);

    if (!sent.success) {
      recordWaEvent({
        kind: 'send_failed',
        title: `Failed WhatsApp Web send to ${contact.name}`,
        detail: sent.error,
        phone: contact.phone,
        status: 'failed',
        initiatedBy: req.staff?.name || 'Team',
        contactId: contact.id,
      });
      return res.status(400).json({ error: sent.error || 'Could not send message via WhatsApp Web.' });
    }

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: mediaUrl ? 'image' : 'text',
      body: text || '[media]',
      mediaUrl: mediaUrl || null,
      wamid: sent.messageId,
      simulated: false,
      status: 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    emitRealtime('workspace', 'wa:message', { contactId: contact.id, message: msg });
    recordWaEvent({
      kind: 'outbound',
      title: `Sent direct WhatsApp to ${contact.name}`,
      detail: msg.body.slice(0, 140),
      phone: contact.phone,
      status: 'sent',
      simulated: false,
      initiatedBy: req.staff?.name || 'Team',
      linkUrl: str(req.body.linkUrl || '', 300),
      contactId: contact.id,
    });
    res.json({ ok: true, connected: true, message: msg, contact });
  });

  // Dashboard & Live Initiated Monitor (1-to-1 + Assistant + Auto-Replies)
  r.get('/dashboard', (_req, res) => {
    res.json(buildDashboardPayload());
  });

  // Natural Language Assistant Chat (Category link + Client lead + Auto WhatsApp Send)
  r.get('/assistant/history', (_req, res) => {
    const items = [...col('waAssistantMessages')].sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
    res.json({ messages: items, webSession: waWeb.getStatus() });
  });

  r.post('/assistant/command', async (req, res) => {
    try {
      const result = await runAssistantCommand({
        text: req.body?.text || req.body?.command || req.body?.message,
        req,
        staffName: req.staff?.name || 'Team',
        onLogEvent: (ev) => recordWaEvent(ev),
      });
      res.json(result);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message || 'Could not process command' });
    }
  });

  r.delete('/assistant/history', (_req, res) => {
    for (const m of [...col('waAssistantMessages')]) remove('waAssistantMessages', m.id);
    res.json({ ok: true });
  });

  r.get('/settings', (_req, res) => {
    const wa = waConfig();
    const store = getSettings();
    res.json({
      enabled: wa.enabled,
      businessNumber: wa.businessNumber,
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
      ...(req.body.welcomeReply != null ? { welcomeReply: str(req.body.welcomeReply, 600) } : {}),
      ...(Array.isArray(req.body.triggers) ? { triggers: req.body.triggers.slice(0, 30) } : {}),
    });
    recordWaEvent({
      kind: 'settings_updated',
      title: 'Auto-reply & Web settings updated',
      detail: `Auto-reply ${updated.enabled !== false ? 'enabled' : 'paused'} · ${(updated.triggers || []).length} triggers`,
      status: 'updated',
      initiatedBy: req.staff?.name || 'Team',
    });
    res.json({ ok: true, whatsapp: updated, webSession: waWeb.getStatus() });
  });

  // 1-to-1 Contacts (no bulk audience import or blast lists)
  r.get('/contacts', (req, res) => {
    const q = str(req.query.q, 100).toLowerCase();
    let list = col('waContacts');
    if (q) list = list.filter((c) => `${c.name} ${c.company} ${c.phone} ${c.email}`.toLowerCase().includes(q));
    res.json(list);
  });

  r.post('/contacts', (req, res) => {
    const phone = cleanPhone(req.body.phone);
    const name = str(req.body.name, 120);
    if (!phone || phone.length < 10) return res.status(400).json({ error: 'Valid phone number is required' });
    const existing = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
    if (existing) {
      return res.json(update('waContacts', existing.id, {
        name: name || existing.name,
        company: str(req.body.company || existing.company, 120),
        email: str(req.body.email || existing.email, 120),
      }));
    }
    const row = insert('waContacts', {
      name: name || `+${phone}`,
      company: str(req.body.company, 120),
      phone,
      email: str(req.body.email, 120),
      tags: Array.isArray(req.body.tags) ? req.body.tags : ['Client'],
      optedIn: true,
      lastInboundAt: null,
      lastMessageText: '',
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    });
    res.json(row);
  });

  r.delete('/contacts/:id', (req, res) => res.json({ ok: remove('waContacts', req.params.id) }));

  // 1-to-1 Live Chat Endpoints
  r.get('/messages/conversations', (_req, res) => {
    const contacts = [...col('waContacts')].sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));
    res.json(contacts);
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
    res.json({ contact, messages });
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

    if (!sent.success) {
      recordWaEvent({
        kind: 'send_failed',
        title: `Failed 1-to-1 message to ${contact.name}`,
        detail: sent.error,
        phone: contact.phone,
        status: 'failed',
        initiatedBy: req.staff?.name || 'Team',
        contactId: contact.id,
      });
      return res.status(400).json({ error: sent.error });
    }

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: mediaUrl ? mediaType : 'text',
      body: text || `[${mediaType}]`,
      mediaUrl: mediaUrl || null,
      wamid: sent.messageId,
      simulated: !!sent.simulated,
      status: sent.simulated ? 'queued' : 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    emitRealtime('workspace', 'wa:message', { contactId: contact.id, message: msg });

    recordWaEvent({
      kind: 'outbound',
      title: `Sent WhatsApp message to ${contact.name}`,
      detail: msg.body.slice(0, 120),
      phone: contact.phone,
      status: sent.simulated ? 'queued' : 'sent',
      simulated: !!sent.simulated,
      initiatedBy: req.staff?.name || 'Team',
      contactId: contact.id,
    });
    res.json({ ok: true, message: msg, simulated: !!sent.simulated });
  });

  r.post('/messages/send-template', async (req, res) => {
    const contact = findById('waContacts', req.body.contactId);
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    const tplName = str(req.body.templateName, 120);
    if (!tplName) return res.status(400).json({ error: 'Quick reply name is required' });
    const tpl = col('waTemplates').find((t) => t.name === tplName);
    const params = Array.isArray(req.body.params) ? req.body.params : [];

    let rendered = tpl?.body || tplName;
    params.forEach((val, idx) => { rendered = rendered.replaceAll(`{{${idx + 1}}}`, String(val)); });

    const sent = await waWeb.sendText(contact.phone, rendered);
    if (!sent.success) return res.status(400).json({ error: sent.error });

    const msg = insert('waMessages', {
      contactId: contact.id,
      direction: 'outbound',
      type: 'quick_reply',
      templateName: tplName,
      body: rendered,
      wamid: sent.messageId,
      simulated: !!sent.simulated,
      status: sent.simulated ? 'queued' : 'sent',
      timestamp: new Date().toISOString(),
    });
    update('waContacts', contact.id, { lastMessageText: msg.body, lastMessageAt: msg.timestamp });
    broadcast('message', { contactId: contact.id, message: msg });
    emitRealtime('workspace', 'wa:message', { contactId: contact.id, message: msg });

    recordWaEvent({
      kind: 'outbound',
      title: `Sent quick reply "${tplName}" to ${contact.name}`,
      detail: rendered.slice(0, 120),
      phone: contact.phone,
      status: sent.simulated ? 'queued' : 'sent',
      simulated: !!sent.simulated,
      initiatedBy: req.staff?.name || 'Team',
      contactId: contact.id,
    });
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
      wamid: `ww.sim.in.${Date.now()}`,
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
    recordWaEvent({
      kind: 'inbound',
      title: `Inbound reply test (${contact.name})`,
      detail: text.slice(0, 140),
      phone: contact.phone,
      status: 'received',
      simulated: true,
      initiatedBy: contact.name,
      contactId: contact.id,
    });
    const originBase = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
    const autoReply = await runAutoReply(contact, text, originBase);
    res.json({ ok: true, inbound, autoReply });
  });

  // Reusable Quick Replies (for 1-to-1 WhatsApp Web chats)
  r.get('/templates', (_req, res) => res.json(col('waTemplates')));

  r.post('/templates', (req, res) => {
    const name = str(req.body.name, 100).toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const body = str(req.body.body, 1024);
    if (!name || !body) return res.status(400).json({ error: 'Quick reply name and body are required' });

    const row = insert('waTemplates', {
      name,
      category: str(req.body.category || 'GENERAL', 30).toUpperCase(),
      body,
      footer: str(req.body.footer, 60),
    });
    res.json(row);
  });

  r.delete('/templates/:id', (req, res) => res.json({ ok: remove('waTemplates', req.params.id) }));

  // Media Assets for 1-to-1 Chats
  r.get('/media', (_req, res) => res.json(col('waMedia')));
  r.post('/media', (req, res) => {
    const title = str(req.body.title, 120);
    const url = str(req.body.url, 400);
    if (!title || !url) return res.status(400).json({ error: 'Media title and URL are required' });
    res.json(insert('waMedia', { title, url, type: str(req.body.type || 'image', 20) }));
  });
  r.delete('/media/:id', (req, res) => res.json({ ok: remove('waMedia', req.params.id) }));

  // Explicitly disable Bulk Campaigns, Audience Lists & Meta Webhook logs
  r.all('/campaigns', DISABLED_BULK);
  r.all('/campaigns/:id', DISABLED_BULK);
  r.all('/lists', DISABLED_BULK);
  r.all('/lists/:id', DISABLED_BULK);
  r.all('/contacts/import', DISABLED_BULK);

  return r;
}

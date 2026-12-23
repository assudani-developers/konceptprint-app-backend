import { col, findById, insert, update, getSettings, code, slugify } from './db.js';
import { linkProductsFor } from './cataloguePage.js';
import { underCategory } from './productCats.js';
import { linkSlug } from './showcaseAccess.js';
import { AsyncLocalStorage } from 'async_hooks';
import { moneyText } from './money.js';
import { waWeb, cleanPhone } from '../services/waWebClient.js';

// Each salesperson writing on WhatsApp has a thread of their own; '' is the chat inside the app.
const threads = new AsyncLocalStorage();
const thread = () => threads.getStore() || '';
const say = (row) => insert('waAssistantMessages', { ...row, ...(thread() ? { thread: thread() } : {}) });
export const inThread = (key, fn) => threads.run(key, fn);

const CATEGORY_ALIASES = {
  drinkware: ['bottle', 'bottles', 'flask', 'mug', 'mugs', 'cup', 'cups', 'sipper', 'tumbler', 'drinkware'],
  apparel: ['tshirt', 't-shirt', 'tee', 'tees', 'polo', 'hoodie', 'jacket', 'cap', 'caps', 'shirt', 'apparel', 'wear'],
  stationery: ['diary', 'diaries', 'notebook', 'notebooks', 'notepad', 'notepads', 'a5', 'journal', 'pen', 'pens', 'letterhead', 'envelope', 'stationery'],
  'a5 notebooks': ['diary', 'diaries', 'notebook', 'notebooks', 'a5', 'journal', 'notepad'],
  notebooks: ['diary', 'diaries', 'notebook', 'notebooks', 'a5', 'journal', 'notepad'],
  'metal pens': ['pen', 'pens', 'ballpen', 'roller', 'stylus'],
  'gift hampers': ['hamper', 'hampers', 'combo', 'gift box', 'gift boxes', 'welcome kit', 'joining kit', 'diwali'],
  'corporate gifts': ['corporate', 'office', 'executive', 'desk', 'organizer', 'organiser', 'gadget'],
  'personalised gifts': ['personalised', 'personalized', 'photo frame', 'couple tee', 'monogram'],
  'leather products': ['wallet', 'wallets', 'leather', 'passport', 'card holder', 'keychain'],
  packaging: ['packaging', 'pouch', 'tote bag', 'carry bag', 'kraft box', 'rigid box'],
  'id cards & lanyards': ['lanyard', 'lanyards', 'id card', 'badge', 'badges'],
  'signs & banners': ['banner', 'standee', 'signage', 'poster', 'backdrop'],
  'business cards': ['visiting card', 'business card', 'visiting cards'],
  'marketing prints': ['brochure', 'flyer', 'pamphlet', 'catalogue', 'sticker', 'stickers', 'label'],
};

const STOP_NAME_RE = /\b(?:no|number|num|mob|mobile|phone|ph|category|cat|link|aur|and|hai|h|ko|ka|ki|ke|do|de|dein|send|bhej|bhejo|kar|karo|krde|kardo|for|with|under|below|whatsapp|message|msg|directly|direct|please|pls)\b/i;
const BAD_NAME_WORDS = new Set(['it', 'to', 'me', 'us', 'him', 'her', 'them', 'this', 'that', 'these', 'those', 'link', 'directly', 'direct', 'whatsapp', 'wa', 'num', 'number', 'please', 'pls', 'bhai', 'bro', 'sir', 'madam', 'mam', 'send', 'range', 'for', 'and', 'or']);

function titleCase(s) {
  return String(s || '')
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function cleanExtractedName(raw) {
  let s = String(raw || '').trim();
  const stopIdx = s.search(STOP_NAME_RE);
  if (stopIdx > 0) s = s.slice(0, stopIdx).trim();
  s = s.replace(/\d+.*$/, '').replace(/[^a-zA-Z.\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = s.split(' ').filter((w) => w.length >= 2 && !BAD_NAME_WORDS.has(w.toLowerCase()));
  s = words.join(' ').trim();
  if (s.length < 2 || s.length > 48) return '';
  return titleCase(s);
}

export function matchCategoryFromText(text, categories = [], products = col('products')) {
  const lower = String(text || '').toLowerCase();
  if (!lower.trim() || !categories.length) return null;

  let best = null;
  let bestScore = 0;
  const queryWords = lower.split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !BAD_NAME_WORDS.has(w));

  for (const c of categories) {
    const cname = String(c.name || '').trim().toLowerCase();
    const cslug = String(c.slug || '').trim().toLowerCase().replace(/-/g, ' ');
    let score = 0;

    if (cname && lower.includes(cname)) score += 120 + cname.length;
    if (cslug && lower.includes(cslug)) score += 110 + cslug.length;

    const words = `${cname} ${cslug}`.split(/\s+/).filter((w) => w.length >= 3 && !['for', 'and', 'set', 'sets'].includes(w));
    for (const w of words) {
      if (new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(lower)) score += 26;
      if (w.endsWith('s') && new RegExp(`\\b${w.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(lower)) score += 20;
    }

    for (const [key, aliases] of Object.entries(CATEGORY_ALIASES)) {
      if (cname.includes(key) || cslug.includes(key) || key.includes(cname)) {
        for (const a of aliases) {
          if (new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) {
            score += 38;
          }
        }
      }
    }

    // Score matching active products inside this category if direct aliases didn't win strongly
    if (queryWords.length && Array.isArray(products)) {
      const catProds = products.filter(underCategory(c.id)).filter((p) => p.active !== false);
      let prodHits = 0;
      for (const p of catProds) {
        const pname = String(p.name || '').toLowerCase();
        if (queryWords.some((qw) => pname.includes(qw))) prodHits += 1;
      }
      if (prodHits > 0) score += Math.min(35, prodHits * 8);
    }

    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }

  return bestScore >= 16 ? best : null;
}

export function parseAssistantCommand(rawMessage, categories = []) {
  const raw = String(rawMessage || '').trim();
  const lower = raw.toLowerCase();

  // 1. Extract phone number (labelled first, then standalone 10+ digit Indian/intl mobile)
  let phone = '';
  const labelledPhone = raw.match(/(?:no\.?|number|num|mob(?:ile)?|phone|ph|whatsapp|wa)\s*(?:hai|=|:|-)?\s*(\+?[\d\s-]{10,16})/i);
  if (labelledPhone) {
    const cleaned = cleanPhone(labelledPhone[1]);
    if (cleaned.length >= 10 && cleaned.length <= 15) phone = cleaned;
  }
  if (!phone) {
    const candidates = raw.match(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}|\b\d{10,13}\b/g) || [];
    for (const cand of candidates) {
      const cleaned = cleanPhone(cand);
      if (cleaned.length >= 10 && cleaned.length <= 14) {
        phone = cleaned;
        break;
      }
    }
  }

  // 2. Extract client name (Hindi + English natural phrasing)
  let clientName = '';
  const namePatterns = [
    /(?:naam|name|client(?:\s+name)?|customer(?:\s+name)?)\s*(?:hai|h|=|:|-)?\s*([a-zA-Z][a-zA-Z.\s]{1,42})/i,
    /\b(?:for|to)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})(?=\s+(?:on|at|no|number|phone|91|\+91|[6-9]\d{9}|$))/,
    /\b(?:bhej\s*do|bhejo|send\s+(?:to|it\s+to)?)\s+([a-zA-Z]{2,20}(?:\s+[a-zA-Z]{2,20})?)\s+(?:\+?91[\s-]?)?[6-9]\d{9}/i,
    /\b([a-zA-Z]{2,20}(?:\s+[a-zA-Z]{2,20})?)\s+(?:ko|for)\s+(?:send|bhej|bhejo)/i,
  ];
  for (const rx of namePatterns) {
    const m = raw.match(rx);
    if (m && m[1]) {
      const c = cleanExtractedName(m[1]);
      if (c) {
        clientName = c;
        break;
      }
    }
  }

  // 3. Extract optional custom link title
  let linkTitle = '';
  const linkNameMatch = raw.match(/(?:link\s*(?:ka\s*)?(?:naam|name|title)|title)\s*(?:hai|=|:|-)?\s*["']?([a-zA-Z0-9\s&_-]{2,50})["']?/i);
  if (linkNameMatch?.[1]) {
    const s = linkNameMatch[1].split(STOP_NAME_RE)[0].trim();
    if (s.length >= 2) linkTitle = titleCase(s);
  }

  // 4. Extract pricing / range modifiers
  let priceMode = 'list';
  let pricePct = 0;
  const discMatch = lower.match(/(\d{1,2})\s*%\s*(?:discount|off|less|kam)/i);
  const markupMatch = lower.match(/(\d{1,2})\s*%\s*(?:markup|up|margin|extra|plus|jyada)/i);
  if (discMatch) {
    priceMode = 'discount';
    pricePct = Math.min(90, Math.max(0, Number(discMatch[1])));
  } else if (markupMatch) {
    priceMode = 'markup';
    pricePct = Math.min(300, Math.max(0, Number(markupMatch[1])));
  }

  let minPrice = 0;
  let maxPrice = 0;
  const rangeMatch = lower.match(/(?:rs\.?|₹)?\s*(\d{2,6})\s*(?:to|se|-)\s*(?:rs\.?|₹)?\s*(\d{2,6})/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (a > 0 && b >= a) {
      minPrice = a;
      maxPrice = b;
    }
  } else {
    const underMatch = lower.match(/(?:under|below|max|tak|ke andar|less than)\s*(?:rs\.?|₹)?\s*(\d{2,6})/i);
    if (underMatch) maxPrice = Number(underMatch[1]);
  }

  // 5. Category detection
  const category = matchCategoryFromText(raw, categories);

  // 6. Intent flags
  const wantsStatus = /\b(?:status|connected|qr|session|activity|initiated|kya chal|kya hua)\b/i.test(lower)
    && !category && !phone && !/\b(?:link|bana|create|send|bhej)\b/i.test(lower);
  const wantsHelp = /\b(?:help|kaise|examples|commands|kya kar sakte)\b/i.test(lower) && !category && !phone;
  const wantsLink = !!category || /\b(?:link|catalogue|catalog|bana|banao|create|generate|board)\b/i.test(lower);
  const wantsSend = !!phone || /\b(?:send|bhej|bhejo|krde|kardo|kar de|whatsapp|share|forward)\b/i.test(lower);

  let intent = 'unknown';
  if (wantsStatus) intent = 'status';
  else if (wantsHelp) intent = 'help';
  else if (wantsLink && (wantsSend || phone)) intent = 'create_and_send';
  else if (wantsLink) intent = 'create_link';
  else if (phone) intent = 'send_message';

  return {
    raw,
    intent,
    category,
    phone,
    clientName,
    linkTitle,
    priceMode,
    pricePct,
    minPrice,
    maxPrice,
    wantsSend,
    wantsLink,
  };
}


// ---------- Clients already in the database ----------
// "Rahul ko bhej do" — find Rahul among customers, leads and WhatsApp contacts.
const COMMON_WORDS = new Set(['bhai', 'send', 'bhej', 'bhejo', 'link', 'category', 'catalogue', 'gift', 'box', 'board', 'quote', 'please', 'karo', 'kardo', 'krde', 'with', 'from', 'the', 'and', 'naam', 'name', 'client', 'customer', 'usko', 'isko', 'unko', 'whatsapp', 'message', 'price', 'list', 'discount', 'under']);
const digitsOf = (v) => String(v || '').replace(/\D/g, '');
export function allClients() {
  const out = [];
  const seen = new Set();
  const push = (c) => {
    const phone = cleanPhone(c.phone || '');
    const key = phone ? `p:${phone.slice(-10)}` : `n:${String(c.name || '').toLowerCase()}|${String(c.company || '').toLowerCase()}`;
    if (!c.name && !c.company) return;
    if (seen.has(key)) { const cur = out.find((x) => x.key === key); if (cur && !cur.company && c.company) cur.company = c.company; return; }
    seen.add(key);
    out.push({ key, ...c, phone });
  };
  for (const c of col('customers')) push({ name: c.name || '', company: c.company || '', phone: c.mobile || '', source: 'customer', id: c.id, priceList: c.priceList || '' });
  for (const l of col('leads')) push({ name: l.contactName || l.name || '', company: l.company && l.company !== (l.contactName || l.name) ? l.company : '', phone: l.phone || l.mobile || '', source: 'lead', id: l.id });
  for (const w of col('waContacts')) push({ name: /^\+?\d+$/.test(w.name || '') ? '' : (w.name || ''), company: w.company || '', phone: w.phone || '', source: 'contact', id: w.id });
  return out;
}
export function findClientsInText(text, clients = allClients()) {
  const lower = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ')} `;
  const scored = [];
  for (const c of clients) {
    let score = 0;
    const full = String(c.name || '').toLowerCase().trim();
    const comp = String(c.company || '').toLowerCase().trim();
    if (full.length >= 3 && lower.includes(` ${full} `)) score = Math.max(score, 100 + full.length);
    if (comp.length >= 3 && lower.includes(` ${comp} `)) score = Math.max(score, 95 + comp.length);
    if (!score) {
      for (const w of `${full} ${comp}`.split(/\s+/)) {
        if (w.length >= 3 && !COMMON_WORDS.has(w) && lower.includes(` ${w} `)) score = Math.max(score, 40 + w.length);
      }
    }
    if (score) scored.push({ ...c, score });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return { matches: [], sure: false };
  const top = scored[0].score;
  const best = scored.filter((x) => x.score === top);
  // Sure only when one client matches by full name/company and nobody else comes close.
  const sure = best.length === 1 && (scored.length === 1 || (top >= 95 && scored[1].score < top));
  return { matches: scored.slice(0, 5), sure };
}
const clientLabel = (c) => `${c.name || c.company}${c.company && c.name ? ` (${c.company})` : ''}${c.phone ? ` · +${c.phone}` : ' · number nahi hai'}`;
const YES_RE = /^(?:ha+n?|haan+|ha|yes|y|ok|okay|theek|thik|sahi|confirm|kar\s*do|bhej\s*do|done|👍)\b/i;
const NO_RE = /^(?:nahi|nahin|na|no|n|cancel|mat|ruko|rehne do|chhodo)\b/i;

function lastPending() {
  const msgs = [...col('waAssistantMessages')].filter((m) => m.role === 'assistant' && (m.thread || '') === thread()).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const m = msgs[0];
  if (!m?.pending) return null;
  // A question older than 30 minutes is forgotten.
  if (Date.now() - new Date(m.at || 0).getTime() > 30 * 60e3) return null;
  return m;
}

function askBack(userMsg, text, pending, intent = 'confirm', extra = {}) {
  const botMsg = say({ role: 'assistant', intent, text, pending, summary: extra, at: new Date().toISOString() });
  return { ok: true, userMessage: userMsg, reply: botMsg, needsConfirm: true };
}

export function findGiftBoxInText(text) {
  const lower = String(text || '').toLowerCase();
  if (!/\b(?:gift\s*box|giftbox|hamper|kit|box)\b/.test(lower)) return null;
  const boxes = col('giftBoxes').filter((b) => b.active !== false);
  let best = null; let bestScore = 0;
  for (const b of boxes) {
    const n = String(b.name || '').toLowerCase();
    let sc = n && lower.includes(n) ? 100 + n.length : 0;
    if (!sc) for (const w of n.split(/\s+/)) if (w.length >= 3 && !['gift', 'box', 'kit'].includes(w) && lower.includes(w)) sc += 20;
    if (sc > bestScore) { bestScore = sc; best = b; }
  }
  return best || (boxes.length === 1 ? boxes[0] : null);
}

function buildPublicBaseUrl(req) {
  const settings = getSettings();
  const custom = String(settings.publicWebUrl || '').trim().replace(/\/+$/, '');
  if (custom) return custom;
  if (req) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').trim();
    if (host) return `${proto}://${host}`;
  }
  return '';
}

export async function runAssistantCommand({ text, req, staffName = 'Team', onLogEvent }) {
  const cleanText = String(text || '').trim().slice(0, 1000);
  if (!cleanText) {
    const err = new Error('Please write a command for the WhatsApp assistant.');
    err.status = 400;
    throw err;
  }

  const now = new Date().toISOString();
  const userMsg = say({
    role: 'user',
    text: cleanText,
    by: staffName,
    at: now,
  });

  const categories = col('categories').filter((c) => c.active !== false);
  let parsed;
  // Answer to a question the assistant asked ("kaun sa Rahul?" / "bhej doon?").
  const pend = lastPending();
  if (pend) {
    const P = pend.pending;
    const t = cleanText.trim();
    const pick = t.match(/^(\d)\b/);
    let chosen = null;
    if (NO_RE.test(t)) {
      const bot = say({ role: 'assistant', intent: 'cancelled', text: 'Theek hai, kuch nahi bheja.', at: new Date().toISOString() });
      return { ok: true, userMessage: userMsg, reply: bot };
    }
    if (pick && P.candidates?.[Number(pick[1]) - 1]) chosen = P.candidates[Number(pick[1]) - 1];
    else if (YES_RE.test(t) && P.candidates?.length === 1) chosen = P.candidates[0];
    else if (P.candidates?.length) {
      const again = findClientsInText(t, P.candidates);
      if (again.matches.length === 1) chosen = again.matches[0];
    }
    const typedPhone = cleanPhone((t.match(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/) || [''])[0]);
    if (!chosen && typedPhone.length >= 10) chosen = { ...(P.candidates?.[0] || {}), name: P.clientName || P.candidates?.[0]?.name || '', phone: typedPhone };
    if (chosen) {
      if (!chosen.phone) {
        return askBack(userMsg, `${chosen.name || chosen.company} ka WhatsApp number save nahi hai. Number likh dijiye, main bhej dunga.`, { ...P, candidates: [chosen], clientName: chosen.name || chosen.company }, 'needs_phone');
      }
      parsed = { ...P.parsed, phone: chosen.phone, clientName: chosen.name || chosen.company, category: P.parsed.categoryId ? categories.find((c) => c.id === P.parsed.categoryId) || null : null };
    } else if (!parseAssistantCommand(t, categories).wantsLink && !parseAssistantCommand(t, categories).phone && !/\b(?:bhej|send)\b/i.test(t)) {
      return askBack(userMsg, `Samjha nahi. Number (1, 2…) likhiye, ya "nahi" likh kar cancel kariye.\n${(P.candidates || []).map((c, i) => `${i + 1}. ${clientLabel(c)}`).join('\n')}`, P, 'confirm');
    }
  }
  if (!parsed) parsed = parseAssistantCommand(cleanText, categories);
  const giftBox = findGiftBoxInText(cleanText);
  // "gift box" / a box's own name wins over a category that only matched the word "gift".
  if (giftBox && (/\bgift\s*box|giftbox\b/i.test(cleanText) || cleanText.toLowerCase().includes(String(giftBox.name || '').toLowerCase()))) parsed.category = null;
  if (giftBox && !parsed.category) { parsed.giftBoxId = giftBox.id; parsed.wantsLink = true; if (parsed.intent === 'needs_category' || parsed.intent === 'create_link') parsed.intent = 'create_and_send'; }
  else if (parsed.giftBoxId) { /* from pending */ }
  // "Rahul ko bhej do" with no number: look the client up instead of guessing.
  if (!parsed.phone && (parsed.wantsSend || /\b(?:ko|usko|unko)\b/i.test(cleanText))) {
    const found = findClientsInText(cleanText);
    const forLater = { ...parsed, category: undefined, categoryId: parsed.category?.id || '' };
    if (found.sure && found.matches[0].phone) {
      parsed.phone = found.matches[0].phone;
      parsed.clientName = found.matches[0].name || found.matches[0].company;
    } else if (found.matches.length === 1) {
      const c = found.matches[0];
      return askBack(userMsg, c.phone
        ? `Kya aap ${clientLabel(c)} ki baat kar rahe hain? "haan" likhiye to bhej dunga, "nahi" to cancel.`
        : `${c.name || c.company} mila, par uska WhatsApp number save nahi hai. Number likh dijiye.`, { parsed: forLater, candidates: [c], clientName: c.name || c.company }, c.phone ? 'confirm' : 'needs_phone');
    } else if (found.matches.length > 1) {
      return askBack(userMsg, `Is naam ke ${found.matches.length} client mile. Kise bhejna hai? Number likhiye:\n${found.matches.map((c, i) => `${i + 1}. ${clientLabel(c)}`).join('\n')}\n(ya "nahi" likh kar cancel)`, { parsed: forLater, candidates: found.matches }, 'choose_client');
    } else if (parsed.wantsSend && (parsed.category || parsed.giftBoxId || parsed.clientName)) {
      if (!parsed.clientName) { const m = cleanText.match(/\b([A-Za-z]{3,20}(?:\s+[A-Za-z]{3,20})?)\s+(?:ko|for)\b/); if (m && !COMMON_WORDS.has(m[1].toLowerCase())) { parsed.clientName = titleCase(m[1]); forLater.clientName = parsed.clientName; } }
      return askBack(userMsg, `${parsed.clientName ? `"${parsed.clientName}" naam ka` : 'Yeh'} client database mein nahi mila. Uska 10-digit WhatsApp number likh dijiye.`, { parsed: forLater, candidates: [], clientName: parsed.clientName || '' }, 'needs_phone');
    }
  }
  if (parsed.phone && (parsed.category || parsed.giftBoxId)) parsed.intent = 'create_and_send';
  const baseUrl = buildPublicBaseUrl(req);
  const webStatus = waWeb.getStatus();

  if (parsed.intent === 'status') {
    const recent = col('waWebLogs').slice(0, 5);
    const statusText = webStatus.status === 'connected'
      ? `WhatsApp Web connected as ${webStatus.pushname || 'WhatsApp'} (+${webStatus.phone || ''}). Recent initiated actions: ${recent.length}.`
      : `WhatsApp Web abhi "${webStatus.status}" state mein hai. QR Link & Status panel se phone scan karein taaki messages live WhatsApp Web se jayein.`;
    const botMsg = say({
      role: 'assistant',
      intent: 'status',
      text: statusText,
      summary: { webStatus: webStatus.status, phone: webStatus.phone || '', recentCount: recent.length },
      at: new Date().toISOString(),
    });
    return { ok: true, userMessage: userMsg, reply: botMsg, parsed };
  }

  if (parsed.intent === 'help' || (parsed.intent === 'unknown' && !parsed.category && !parsed.phone && !parsed.giftBoxId)) {
    const catNames = categories.slice(0, 6).map((c) => c.name).join(', ');
    const helpMsg = say({
      role: 'assistant',
      intent: 'help',
      text: [
        'Aap mujhe seedhe chat mein command de sakte hain:',
        '• "Drinkware category ka link bana kar de, naam Rahul Sharma, no 9876543210 aur send krde"',
        '• "Diaries category ka 10% discount link banao naam Priya no 9829012345 aur send karo"',
        '• "Apparel under 500 ka link bana do"',
        '• "Rahul ko pens category ka link bhej do" (client database se dhoondh lunga, confusion ho to puchhunga)',
        '• "Diwali gift box Sharma ji ko bhej do"',
        catNames ? `Available categories: ${catNames}` : '',
      ].filter(Boolean).join('\n'),
      summary: { availableCategories: categories.map((c) => ({ id: c.id, name: c.name })) },
      at: new Date().toISOString(),
    });
    return { ok: true, userMessage: userMsg, reply: botMsgOr(helpMsg), parsed };
  }

  // Case: Need category when creating a link
  if (parsed.wantsLink && !parsed.category && !parsed.giftBoxId) {
    const catNames = categories.map((c) => c.name).join(', ');
    const missingCat = say({
      role: 'assistant',
      intent: 'needs_category',
      text: `Category samajh nahi aayi. Kripya inme se kisi category ka naam likhein:\n${catNames}`,
      summary: { availableCategories: categories.map((c) => ({ id: c.id, name: c.name })) },
      at: new Date().toISOString(),
    });
    return { ok: true, userMessage: userMsg, reply: missingCat, parsed };
  }

  const created = {
    link: null,
    linkUrl: '',
    contact: null,
    lead: null,
    whatsappMessage: null,
    simulated: webStatus.status !== 'connected',
    sentLive: false,
  };

  // Step 1a: Known client number → make a client board (order) with the products of that
  // category / price range, so it shows under Client boards and follows the order flow.
  if (parsed.category && parsed.phone) {
    const cat = parsed.category;
    const known = allClients().find((c) => c.phone && c.phone.slice(-10) === parsed.phone.slice(-10));
    const customer = col('customers').find((c) => cleanPhone(c.mobile || '').slice(-10) === parsed.phone.slice(-10));
    const clientName = parsed.clientName || known?.name || customer?.name || `+${parsed.phone}`;
    const company = customer?.company || known?.company || clientName;
    const spec = { categoryIds: [cat.id], tags: [], productIds: [], minPrice: parsed.minPrice, maxPrice: parsed.maxPrice, priceMode: 'list', pricePct: 0 };
    const productIds = linkProductsFor(spec).map((p) => p.id).slice(0, 200);
    const title = parsed.linkTitle || `${cat.name} for ${company}`;
    const slug = linkSlug(`${company}-${title}`);
    // Discount asked for ("10% off") becomes a special price on each product of the board.
    const customPrices = {};
    if (parsed.pricePct > 0 && ['discount', 'markup'].includes(parsed.priceMode)) {
      for (const p of linkProductsFor(spec)) {
        const base = Number(p.lowestUnit ?? p.startingAt ?? p.tiers?.[0]?.price ?? 0);
        if (base > 0) customPrices[p.id] = Math.round(base * (parsed.priceMode === 'discount' ? 1 - parsed.pricePct / 100 : 1 + parsed.pricePct / 100) * 100) / 100;
      }
    }
    const sc = insert('showcases', {
      number: code('SK'),
      slug,
      title,
      clientName,
      company,
      phone: parsed.phone,
      email: customer?.email || '',
      budgetLabel: parsed.maxPrice ? `Up to ${moneyText(parsed.maxPrice)}` : '',
      notes: `Made by WhatsApp assistant: "${text.slice(0, 200)}"`,
      discountPct: 0,
      validityDays: Number(getSettings().quoteValidityDays) || 14,
      customerId: customer?.id || '',
      priceList: customer?.priceList || '',
      clientGstin: customer?.gstin || '',
      source: 'whatsapp',
      createdBy: staffName,
      productIds,
      customPrices,
      shortlist: [],
      quoteStatus: 'draft',
      quoteVersion: 1,
      poNumber: '',
      approvedBy: '',
      views: 0,
      userId: null,
      createdByAssistant: true,
    });
    created.link = { name: title, slug: sc.slug, productCount: productIds.length, board: true, showcaseId: sc.id, number: sc.number };
    created.linkUrl = baseUrl ? `${baseUrl}/board/${sc.slug}` : `/board/${sc.slug}`;
  }

  // Step 1: Create Catalogue Link if category matched (no client number yet)
  if (parsed.category && !created.link) {
    const cat = parsed.category;
    const displayTitle = parsed.linkTitle
      || (parsed.clientName ? `${cat.name} · ${parsed.clientName}` : `${cat.name} Catalogue`);
    const baseSlug = slugify(displayTitle) || slugify(cat.name) || 'catalogue';
    const existingLinks = col('catalogueLinks');
    const slug = existingLinks.some((l) => l.slug === baseSlug)
      ? `${baseSlug}-${Date.now().toString(36).slice(-4)}`
      : baseSlug;

    const linkRow = insert('catalogueLinks', {
      name: displayTitle.slice(0, 80),
      intro: cat.blurb || `Curated ${cat.name} options from FlowKase`,
      categoryIds: [cat.id],
      tags: [],
      productIds: [],
      showPrices: true,
      showGst: true,
      priceMode: parsed.priceMode,
      pricePct: parsed.pricePct,
      minPrice: parsed.minPrice,
      maxPrice: parsed.maxPrice,
      active: true,
      views: 0,
      enquiries: 0,
      slug,
      // A customer set to wholesale / reseller / corporate sees that price list on their link.
      priceList: (parsed.phone && col('customers').find((c) => cleanPhone(c.mobile || '').slice(-10) === parsed.phone.slice(-10))?.priceList) || '',
      createdByAssistant: true,
    });
    const productCount = linkProductsFor(linkRow).length;
    const linkUrl = baseUrl ? `${baseUrl}/c/${linkRow.slug}` : `/c/${linkRow.slug}`;
    created.link = { ...linkRow, productCount };
    created.linkUrl = linkUrl;
  }

  // Step 1b: Gift box link made for this client (they won't have to fill their details)
  if (parsed.giftBoxId && !created.link) {
    const box = findById('giftBoxes', parsed.giftBoxId);
    if (box) {
      const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      const known = parsed.phone ? allClients().find((c) => c.phone && c.phone.slice(-10) === parsed.phone.slice(-10)) : null;
      insert('giftInvites', { token, boxId: box.id, boxName: box.name, title: parsed.linkTitle || '', clientName: parsed.clientName || known?.name || '', company: known?.company || '', phone: parsed.phone || '', email: '', customerId: known?.source === 'customer' ? known.id : '', leadId: known?.source === 'lead' ? known.id : '', qty: 0, by: staffName, opened: 0 });
      created.link = { name: parsed.linkTitle || box.name, productCount: (box.slots || []).length, giftBox: true };
      created.linkUrl = baseUrl ? `${baseUrl}/gift/${box.id}?i=${token}` : `/gift/${box.id}?i=${token}`;
    }
  }

  // Step 2: Save/update Contact & Lead when phone is available
  if (parsed.phone) {
    const phone = parsed.phone;
    const contactName = parsed.clientName || `+${phone}`;
    let contact = col('waContacts').find((c) => cleanPhone(c.phone) === phone);
    if (contact) {
      contact = update('waContacts', contact.id, {
        ...(parsed.clientName ? { name: parsed.clientName } : {}),
        tags: [...new Set([...(contact.tags || []), 'Assistant'])],
      });
    } else {
      contact = insert('waContacts', {
        name: contactName,
        company: '',
        phone,
        email: '',
        tags: ['Assistant', ...(parsed.category ? [parsed.category.name] : [])],
        optedIn: true,
        lastInboundAt: null,
        lastMessageText: '',
        lastMessageAt: new Date().toISOString(),
        unreadCount: 0,
      });
    }
    created.contact = contact;

    const existingLead = col('leads').find((l) => cleanPhone(l.phone || l.mobile || '') === phone);
    if (existingLead) {
      created.lead = existingLead;
    } else {
      const lead = insert('leads', {
        code: code('LD', col('leads')),
        contactName,
        company: contactName,
        phone,
        email: '',
        source: 'whatsapp',
        stage: created.link ? 'showcase_sent' : 'new',
        notes: created.link
          ? `Assistant sent ${parsed.category?.name || ''} ${created.link.board ? 'client board' : 'catalogue link'} (${created.linkUrl})`
          : 'Created via WhatsApp assistant chat',
        nextFollowUp: new Date(Date.now() + 2 * 86400e3).toISOString(),
        followUpKind: 'whatsapp',
        ownerId: 'tm-1',
        createdAt: new Date().toISOString(),
      });
      created.lead = lead;
    }
  }

  // Step 3: Send via WhatsApp Web when phone + wantsSend (or link+phone)
  if (created.contact && (parsed.wantsSend || created.link)) {
    const greetName = parsed.clientName || created.contact.name || 'there';
    const settings = getSettings();
    const storeName = !settings.workspaceName && !settings.storeName || /koncept\s*print/i.test(settings.workspaceName || settings.storeName || '')
      ? 'FlowKase'
      : (settings.workspaceName || settings.storeName);
    const textToSend = created.link?.giftBox
      ? [`Hi ${greetName},`, `Build your *${created.link.name}* here — pick an item for each part and see the price live:`, created.linkUrl, `— ${storeName}`].join('\n')
      : created.link
      ? [
          `Hi ${greetName},`,
          created.link.board
            ? `Here are *${created.link.productCount}* hand-picked *${parsed.category?.name || ''}* options for you from *${storeName}*:`
            : `Here is your curated *${parsed.category?.name || created.link.name}* catalogue (${created.link.productCount} products) from *${storeName}*:`,
          created.linkUrl,
          parsed.priceMode === 'discount' && parsed.pricePct > 0
            ? `Special ${parsed.pricePct}% discount pricing is applied.`
            : '',
          'Reply here with the items & quantity you want to shortlist!',
        ].filter(Boolean).join('\n')
      : `Hi ${greetName}, thanks for connecting with *${storeName}*! Let us know what products or quantity you need and we will prepare a quote right away.`;

    const sent = await waWeb.sendText(created.contact.phone, textToSend);
    const msgAt = new Date().toISOString();
    const waMsg = insert('waMessages', {
      contactId: created.contact.id,
      direction: 'outbound',
      type: 'text',
      body: textToSend,
      wamid: sent.messageId || `ww.ast.${Date.now()}`,
      simulated: !!sent.simulated,
      status: sent.success ? (sent.simulated ? 'queued' : 'sent') : 'failed',
      byAssistant: true,
      ...(sent.simulated ? { outbox: true } : {}),
      timestamp: msgAt,
    });
    update('waContacts', created.contact.id, {
      lastMessageText: textToSend,
      lastMessageAt: msgAt,
    });
    created.whatsappMessage = waMsg;
    created.simulated = !!sent.simulated;
    created.sentLive = !!(sent.success && !sent.simulated);

    onLogEvent?.({
      kind: sent.success ? 'assistant_action' : 'send_failed',
      title: sent.simulated
        ? `Assistant prepared link & logged chat (QR not linked yet)`
        : sent.success
        ? `Assistant sent ${parsed.category?.name || ''} link on WhatsApp Web`
        : `Assistant failed to send to +${created.contact.phone}`,
      detail: `${parsed.clientName || created.contact.phone} · ${created.linkUrl || textToSend.slice(0, 80)}`,
      phone: created.contact.phone,
      status: sent.success ? (sent.simulated ? 'queued' : 'sent') : 'failed',
      simulated: !!sent.simulated,
      initiatedBy: `${staffName} (Assistant)`,
      linkUrl: created.linkUrl,
      contactId: created.contact.id,
    });
  } else if (created.link) {
    onLogEvent?.({
      kind: 'assistant_action',
      title: `Assistant created ${parsed.category?.name || ''} catalogue link`,
      detail: `${created.link.name} · ${created.link.productCount} products · ${created.linkUrl}`,
      phone: '',
      status: 'created',
      simulated: false,
      initiatedBy: `${staffName} (Assistant)`,
      linkUrl: created.linkUrl,
    });
  }

  // Step 4: Compose clean assistant response
  const lines = [];
  if (created.link?.giftBox) {
    lines.push(`Gift box link ban gaya: *${created.link.name}*${parsed.clientName ? ` — ${parsed.clientName} ke liye (unhe details nahi bharni padengi)` : ''}`);
    lines.push(created.linkUrl);
  } else if (created.link?.board) {
    lines.push(`Naya order (client board) ban gaya: *${created.link.name}* · ${created.link.number} (${created.link.productCount} items in ${parsed.category?.name}) — Client boards mein dikh raha hai.`);
    lines.push(created.linkUrl);
  } else if (created.link) {
    lines.push(`Link ban gaya: *${created.link.name}* (${created.link.productCount} items in ${parsed.category?.name})`);
    lines.push(created.linkUrl);
  }
  if (created.contact && created.whatsappMessage) {
    if (created.sentLive) {
      lines.push(`WhatsApp Web se live send ho gaya -> ${created.contact.name} (+${created.contact.phone})`);
    } else {
      lines.push(`Chat & Lead save ho gaya (${created.contact.name} · +${created.contact.phone}). Message queue mein hai: WhatsApp abhi linked nahi hai. QR Link & Status se phone link karte hi apne aap chala jayega (2 din tak).`);
    }
  } else if (created.link && !parsed.phone) {
    lines.push('WhatsApp par bhejne ke liye client ka naam aur 10-digit number bhi likh dein.');
  }

  const reply = say({
    role: 'assistant',
    intent: parsed.intent,
    text: lines.join('\n'),
    summary: {
      categoryName: parsed.category?.name || '',
      linkId: created.link?.id || '',
      linkName: created.link?.name || '',
      slug: created.link?.slug || '',
      linkUrl: created.linkUrl,
      productCount: created.link?.productCount ?? 0,
      contactId: created.contact?.id || '',
      contactName: created.contact?.name || '',
      phone: created.contact?.phone || '',
      leadId: created.lead?.id || '',
      leadCode: created.lead?.code || '',
      sentLive: created.sentLive,
      simulated: created.simulated,
      messageStatus: created.whatsappMessage?.status || '',
    },
    at: new Date().toISOString(),
  });

  return {
    ok: true,
    userMessage: userMsg,
    reply,
    parsed: { ...parsed, category: parsed.category ? { id: parsed.category.id, name: parsed.category.name } : null },
    created,
  };
}

function botMsgOr(m) { return m; }

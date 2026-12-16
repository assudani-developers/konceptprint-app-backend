import { col, findById, insert, update, getSettings, code, slugify } from './db.js';
import { linkProductsFor } from './cataloguePage.js';
import { waWeb, cleanPhone } from '../services/waWebClient.js';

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
      const catProds = products.filter((p) => p.categoryId === c.id && p.active !== false);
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
  const userMsg = insert('waAssistantMessages', {
    role: 'user',
    text: cleanText,
    by: staffName,
    at: now,
  });

  const categories = col('categories').filter((c) => c.active !== false);
  const parsed = parseAssistantCommand(cleanText, categories);
  const baseUrl = buildPublicBaseUrl(req);
  const webStatus = waWeb.getStatus();

  if (parsed.intent === 'status') {
    const recent = col('waWebLogs').slice(0, 5);
    const statusText = webStatus.status === 'connected'
      ? `WhatsApp Web connected as ${webStatus.pushname || 'WhatsApp'} (+${webStatus.phone || ''}). Recent initiated actions: ${recent.length}.`
      : `WhatsApp Web abhi "${webStatus.status}" state mein hai. QR Link & Status panel se phone scan karein taaki messages live WhatsApp Web se jayein.`;
    const botMsg = insert('waAssistantMessages', {
      role: 'assistant',
      intent: 'status',
      text: statusText,
      summary: { webStatus: webStatus.status, phone: webStatus.phone || '', recentCount: recent.length },
      at: new Date().toISOString(),
    });
    return { ok: true, userMessage: userMsg, reply: botMsg, parsed };
  }

  if (parsed.intent === 'help' || (parsed.intent === 'unknown' && !parsed.category && !parsed.phone)) {
    const catNames = categories.slice(0, 6).map((c) => c.name).join(', ');
    const helpMsg = insert('waAssistantMessages', {
      role: 'assistant',
      intent: 'help',
      text: [
        'Aap mujhe seedhe chat mein command de sakte hain:',
        '• "Drinkware category ka link bana kar de, naam Rahul Sharma, no 9876543210 aur send krde"',
        '• "Diaries category ka 10% discount link banao naam Priya no 9829012345 aur send karo"',
        '• "Apparel under 500 ka link bana do"',
        catNames ? `Available categories: ${catNames}` : '',
      ].filter(Boolean).join('\n'),
      summary: { availableCategories: categories.map((c) => ({ id: c.id, name: c.name })) },
      at: new Date().toISOString(),
    });
    return { ok: true, userMessage: userMsg, reply: botMsgOr(helpMsg), parsed };
  }

  // Case: Need category when creating a link
  if (parsed.wantsLink && !parsed.category) {
    const catNames = categories.map((c) => c.name).join(', ');
    const missingCat = insert('waAssistantMessages', {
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

  // Step 1: Create Catalogue Link if category matched
  if (parsed.category) {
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
      createdByAssistant: true,
    });
    const productCount = linkProductsFor(linkRow).length;
    const linkUrl = baseUrl ? `${baseUrl}/c/${linkRow.slug}` : `/c/${linkRow.slug}`;
    created.link = { ...linkRow, productCount };
    created.linkUrl = linkUrl;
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
          ? `Assistant sent ${parsed.category?.name || ''} catalogue link (${created.linkUrl})`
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
    const textToSend = created.link
      ? [
          `Hi ${greetName},`,
          `Here is your curated *${parsed.category?.name || created.link.name}* catalogue (${created.link.productCount} products) from *${storeName}*:`,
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
  if (created.link) {
    lines.push(`Link ban gaya: *${created.link.name}* (${created.link.productCount} items in ${parsed.category?.name})`);
    lines.push(created.linkUrl);
  }
  if (created.contact && created.whatsappMessage) {
    if (created.sentLive) {
      lines.push(`WhatsApp Web se live send ho gaya -> ${created.contact.name} (+${created.contact.phone})`);
    } else {
      lines.push(`Chat & Lead save ho gaya (${created.contact.name} · +${created.contact.phone}). Abhi WhatsApp Web QR linked nahi hai — QR Link & Status se phone scan karte hi live delivery chalu ho jayegi.`);
    }
  } else if (created.link && !parsed.phone) {
    lines.push('WhatsApp par bhejne ke liye client ka naam aur 10-digit number bhi likh dein.');
  }

  const reply = insert('waAssistantMessages', {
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

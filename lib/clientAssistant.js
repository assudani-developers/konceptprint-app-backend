// The WhatsApp assistant for people outside the app: new clients get a few questions and then their
// own board; team members can check stock, note a sample or make a client link from their phone.
import { col, findById, getSettings, getRoot, insert, update, code } from './db.js';
import { matchCategoryFromText, runAssistantCommand, inThread, findClientsInText, allClients } from './waAssistant.js';
import { linkProductsFor } from './cataloguePage.js';
import { linkSlug } from './showcaseAccess.js';
import { stockOn } from './stock.js';
import { variantsOf } from './variants.js';
import { moneyText } from './money.js';
import { cleanPhone } from '../services/waWebClient.js';

const tail = (v) => cleanPhone(v || '').slice(-10);
const words = (v) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter(Boolean);
const storeName = () => { const s = getSettings(); return s.workspaceName || s.storeName || 'us'; };
const price = (p) => Number(p.lowestUnit ?? p.startingAt ?? 0);

export const teamMemberFor = (phone) => (tail(phone).length === 10 ? col('team').find((m) => m.active !== false && [m.whatsapp, m.phone].some((x) => tail(x) === tail(phone))) || null : null);

/** "WA-1", "WA-2"… for orders that started on WhatsApp. */
export function nextWaNumber() {
  const last = col('showcases').reduce((a, s) => Math.max(a, Number(/^WA-(\d+)$/.exec(s.number || '')?.[1]) || 0), 0);
  return `WA-${last + 1}`;
}

// ---- Reply codes: the client sends "PEN12" and gets that product ----
export function replyForCode(text, base = '') {
  const want = String(text || '').toUpperCase().replace(/[^A-Z0-9-]+/g, ' ').trim().split(' ');
  if (!want[0] || want.length > 6) return null;
  const p = col('products').find((x) => x.active !== false && x.publicCatalogue !== false && (x.replyCodes || []).some((c) => want.includes(String(c).toUpperCase())));
  if (!p) return null;
  const tiers = [...(p.tiers || [])].sort((a, b) => a.min - b.min);
  const unit = p.unitLabel || 'pcs';
  return {
    productId: p.id, image: String(p.images?.[0] || ''),
    text: [`*${p.name}*`, p.short || '', ...tiers.map((t) => `${t.min}+ ${unit}: ${moneyText(t.price)} each`), variantsOf(p).length ? `Options: ${variantsOf(p).map((v) => v.name).join(', ')}` : '',
      base ? `${base}/p/${encodeURIComponent(p.slug || p.id)}` : '', 'How many do you need?'].filter(Boolean).join('\n'),
  };
}

// ---- Questions for a new client ----
const numberIn = (t) => { const m = /(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/i.exec(String(t).replace(/(?:\+?91[\s-]?)?\b[6-9]\d{9}\b/g, '')); return m ? Math.round(Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1)) : 0; };
export function readNeeds(text, step = '') {
  const t = String(text || '').toLowerCase().replace(/(\d),(?=\d{2,3}\b)/g, '$1');
  const out = {};
  const cat = matchCategoryFromText(t, col('categories').filter((c) => c.active !== false));
  if (cat) out.categoryId = cat.id;
  const range = /(?:₹|rs\.?)?\s*(\d{2,6})\s*(?:to|se|-|–)\s*(?:₹|rs\.?)?\s*(\d{2,6})(?!\s*(?:pcs|pieces|nos|qty|units))/.exec(t);
  const under = /(?:under|below|upto|up to|max|within|budget(?:\s+(?:is|of|hai))?|₹|rs\.?)\s*(?:₹|rs\.?)?\s*(\d{2,6})|(\d{2,6})\s*(?:rs\b|rupees|rupaye|\/-|tak\b|ke andar|per piece|each)/.exec(t);
  if (range && Number(range[2]) >= Number(range[1])) Object.assign(out, { minPrice: Number(range[1]), maxPrice: Number(range[2]) });
  else if (under) out.maxPrice = Number(under[1] || under[2]);
  const qty = /(\d{1,6})\s*(?:pcs|pc\b|pieces?|nos\b|units?|qty|sets?|boxes)|(?:qty|quantity|need|chahiye)\s*(?:is|hai|:|-)?\s*(\d{1,6})\b/.exec(t);
  if (qty) out.qty = Number(qty[1] || qty[2]);
  const n = numberIn(t);
  if (step === 'budget' && !out.maxPrice && n) out.maxPrice = n;
  if (step === 'budget' && !out.maxPrice && /\b(?:any|no limit|koi bhi|flexible|not sure|pata nahi|don'?t know)\b/.test(t)) out.anyBudget = true;
  if (step === 'qty' && !out.qty && n) out.qty = n;
  return out;
}
const ASK = {
  product: () => { const names = col('categories').filter((c) => c.active !== false && linkProductsFor({ categoryIds: [c.id] }).length).slice(0, 8).map((c) => `• ${c.name}`); return `What are you looking for?${names.length ? `\n${names.join('\n')}` : ''}`; },
  budget: () => `What is your budget per piece? For example 300, or 200-500.`,
  qty: () => 'How many pieces do you need?',
  name: () => 'Your name and company, please?',
};
const nextStep = (f) => (!f.categoryId ? 'product' : !f.maxPrice && !f.anyBudget ? 'budget' : !f.qty ? 'qty' : !f.name ? 'name' : 'done');

/** Products in the range; when nothing fits, the ones priced closest to it. */
export function productsForNeeds(f) {
  const all = linkProductsFor({ categoryIds: [f.categoryId] }).map((p) => ({ p, unit: Math.min(...(p.tiers || []).map((t) => Number(t.price)).filter((n) => n > 0), Infinity) })).filter((x) => Number.isFinite(x.unit));
  const lo = f.minPrice || 0; const hi = f.maxPrice || Infinity;
  const fit = all.filter((x) => x.unit >= lo && x.unit <= hi);
  if (fit.length || f.anyBudget) return { list: fit.map((x) => x.p).slice(0, 60), nearest: false };
  const gap = (u) => (u < lo ? lo - u : u - hi);
  return { list: all.sort((a, b) => gap(a.unit) - gap(b.unit)).slice(0, 8).map((x) => x.p), nearest: true };
}

function makeBoard(contact, f) {
  const cat = findById('categories', f.categoryId);
  const { list, nearest } = productsForNeeds(f);
  if (!list.length) return null;
  const customer = col('customers').find((c) => tail(c.mobile) === tail(contact.phone));
  const company = f.company || customer?.company || f.name;
  const budget = f.maxPrice ? (f.minPrice ? `${moneyText(f.minPrice)} – ${moneyText(f.maxPrice)}` : `Up to ${moneyText(f.maxPrice)}`) : '';
  const sc = insert('showcases', {
    number: nextWaNumber(), slug: linkSlug(`${company}-${cat?.name || 'selection'}`), title: `${cat?.name || 'Selection'} for ${company}`, clientName: f.name, company, phone: contact.phone, email: customer?.email || '',
    budgetLabel: budget, notes: `WhatsApp: ${cat?.name || ''}, ${f.qty} pcs${budget ? `, ${budget} per piece` : ''}`, discountPct: 0, validityDays: Number(getSettings().quoteValidityDays) || 14,
    customerId: customer?.id || '', priceList: customer?.priceList || '', clientGstin: customer?.gstin || '', source: 'whatsapp', createdBy: 'WhatsApp assistant',
    productIds: list.map((p) => p.id), customPrices: {}, shortlist: [], quoteStatus: 'draft', quoteVersion: 1, poNumber: '', approvedBy: '', views: 0, userId: null, createdByAssistant: true,
  });
  const lead = col('leads').find((l) => tail(l.phone || l.mobile) === tail(contact.phone));
  const requirement = `${f.qty} × ${cat?.name || 'products'}${budget ? ` · ${budget} per piece` : ''}`;
  if (lead) update('leads', lead.id, { requirement, showcaseId: sc.id, lastContactAt: new Date().toISOString() });
  else insert('leads', { code: code('LD', col('leads')), name: f.name, contactName: f.name, company, phone: contact.phone, email: '', city: '', requirement, notes: '', value: 0, qty: f.qty, tags: ['whatsapp'], stage: 'showcase_sent', source: 'whatsapp', temperature: 'hot', nextFollowUp: new Date(Date.now() + 864e5).toISOString(), followUpKind: 'whatsapp', followUpNote: 'Ask if they liked the options', ownerId: '', showcaseId: sc.id, lastContactAt: new Date().toISOString(), history: [{ at: new Date().toISOString(), by: 'WhatsApp assistant', text: requirement }] });
  return { sc, nearest, count: list.length, requirement };
}

export const assistantOn = () => { const w = getRoot('whatsapp') || {}; return w.enabled !== false && w.clientAssistant !== false; };

/**
 * One step with a new client. Returns { replies: [text], alert } — alert is for the owner.
 * Everything known so far lives on the WhatsApp contact.
 */
export function clientStep(contact, text, { base = '', greeting = '' } = {}) {
  const old = contact.flow || {};
  if (old.step === 'done' || old.step === 'handed') return { replies: [] };
  const f = { ...old };
  const got = readNeeds(text, old.step);
  for (const [k, v] of Object.entries(got)) if (v && (f[k] == null || k !== 'categoryId')) f[k] = v;
  if (old.step === 'name') {
    const line = String(text).trim().replace(/^(?:my name is|i am|i'm|this is|name|naam)\s*:?\s*/i, '').replace(/\s+/g, ' ').slice(0, 120);
    const [name, ...rest] = line.split(/\s*(?:,|\n| from | at | - |\/)\s*/i);
    if (/\p{L}{2,}/u.test(name || '')) { f.name = name.slice(0, 80); f.company = rest.join(' ').slice(0, 100); }
  } else if (!f.name) {
    const known = allClients().find((c) => c.phone && tail(c.phone) === tail(contact.phone) && c.source !== 'contact');
    if (known?.name) { f.name = known.name; f.company = known.company || ''; }
  }
  const step = nextStep(f);
  f.tries = step === old.step ? (old.tries || 0) + 1 : 0;
  if (f.tries > 2) {
    update('waContacts', contact.id, { flow: { ...f, step: 'handed' } });
    return { replies: ['Thank you! Someone from our team will reply to you here shortly.'], alert: `${contact.name} (+${contact.phone}) needs a reply on WhatsApp: "${String(text).slice(0, 120)}"` };
  }
  if (step !== 'done') {
    update('waContacts', contact.id, { flow: { ...f, step } });
    return { replies: [[!old.step ? greeting : f.tries ? 'Sorry, I did not get that.' : '', ASK[step]()].filter(Boolean).join('\n\n')] };
  }
  const made = makeBoard(contact, f);
  update('waContacts', contact.id, { flow: { ...f, step: made ? 'done' : 'handed', showcaseId: made?.sc.id || '' }, name: f.name, company: f.company || contact.company || '' });
  if (!made) return { replies: ['Thank you! Our team will share options with you here shortly.'], alert: `${f.name} (+${contact.phone}) wants ${f.qty} pcs but no product matches. Please reply.` };
  const url = `${base}/board/${made.sc.slug}`;
  return {
    showcaseId: made.sc.id,
    replies: [[`Thank you ${f.name}! ${made.nearest ? `Nothing sits exactly in that budget, so here are the ${made.count} closest options` : `Here are ${made.count} options picked for you`}:`, url, 'Tap the heart on what you like and set the quantity. We will send your quote.', `— ${storeName()} · ${made.sc.number}`].join('\n')],
    alert: `New WhatsApp enquiry ${made.sc.number}: ${f.name}${f.company ? `, ${f.company}` : ''} (+${contact.phone}) — ${made.requirement}. Link sent.`,
  };
}

// ---- Team members on WhatsApp ----
const STAFF_HELP = 'You can write:\n• stock steel bottle\n• sample steel bottle 2 for Rahul\n• Drinkware link for Rahul 98xxxxxx10';
export function findProducts(text) {
  const ask = words(text).filter((w) => w.length > 1);
  if (!ask.length) return [];
  return col('products').filter((p) => p.active !== false).map((p) => {
    const hay = ` ${words([p.name, p.sku, p.model, ...(p.replyCodes || []), ...(p.tags || [])].join(' ')).join(' ')} `;
    return { p, hits: ask.filter((w) => hay.includes(w.replace(/s$/, ''))).length };
  }).filter((x) => x.hits === ask.length).map((x) => x.p).slice(0, 8);
}
/** Only answer a team member who writes a command; their normal chat with the owner is left alone. */
export function isTeamCommand(text, member) {
  const t = String(text || '').trim();
  if (/^(?:stock|samples?|help|menu|link)\b/i.test(t) || /\bstock\??$/i.test(t) || /\b(?:link|catalogue|board)\b/i.test(t)) return true;
  // An answer to a question the assistant asked in the last half hour.
  return col('waAssistantMessages').some((m) => m.thread === `staff:${member.id}` && m.role === 'assistant' && m.pending && Date.now() - new Date(m.at || 0).getTime() < 30 * 60e3);
}
export async function staffMessage(member, text, { req = null, baseUrl = '' } = {}) {
  const t = String(text || '').trim();
  const stock = /^(?:stock|kitna|kitne)\b\s*(.*)$/i.exec(t) || /^(.+?)\s+(?:ka\s+)?stock\??$/i.exec(t);
  if (stock) {
    const list = findProducts(stock[1].replace(/\b(?:of|ka|ki|hai|kitna|check|batao|how much)\b/gi, ' '));
    if (!list.length) return 'No product found with that name.';
    return list.map((p) => {
      const v = variantsOf(p).filter((x) => x.stock > 0).map((x) => `${x.name}: ${x.stock}`).join(', ');
      return `*${p.name}*: ${p.unlimitedStock ? 'always available' : !stockOn(p) ? 'stock not counted' : `${Math.max(0, Math.floor(Number(p.stock) || 0))} ${p.unitLabel || 'pcs'}`}${v ? `\n${v}` : ''}`;
    }).join('\n');
  }
  if (['Designer', 'Production'].includes(member.role)) return 'You can check stock here. Write: stock steel bottle';
  const sample = /^samples?\s+(?:de\s*do|diya|given)?\s*(.+?)\s+(?:for|to|ko|-)\s+(.+)$/i.exec(t);
  if (sample) {
    const qty = Math.max(1, Math.min(50, Number(/\b(\d{1,2})\s*(?:pcs|pc|pieces?)?\s*$/i.exec(sample[1])?.[1]) || 1));
    const list = findProducts(sample[1].replace(/\b\d{1,2}\s*(?:pcs|pc|pieces?)?\s*$/i, ''));
    if (list.length !== 1) return list.length ? `Which one?\n${list.map((p) => `• ${p.name}`).join('\n')}\nWrite the full name.` : 'No product found with that name.';
    const phone = tail((/[6-9]\d{4}[\s-]?\d{5}/.exec(sample[2]) || [''])[0]);
    const known = phone ? allClients().find((c) => tail(c.phone) === phone) : findClientsInText(sample[2]).matches[0];
    const clientName = known?.name || known?.company || sample[2].replace(/[\d+\s-]{10,}/, ' ').trim().slice(0, 80);
    if (!clientName) return 'Add the client name: sample steel bottle 2 for Rahul';
    const s = getSettings();
    const limit = Math.floor(Number(s.sampleLimit) || 0);
    const out = col('samples').filter((x) => x.status === 'out' && String(x.clientName).toLowerCase() === clientName.toLowerCase()).reduce((a, x) => a + (Number(x.qty) || 1), 0);
    if (limit > 0 && out + qty > limit) return `${clientName} already has ${out}. The limit is ${limit} per client. Ask a manager to add it in the app.`;
    const days = Number(s.samplePickupDays) || 15;
    const now = new Date().toISOString();
    insert('samples', { clientName, company: known?.company || '', phone: known?.phone || phone, productId: list[0].id, productName: list[0].name, qty, pieceCodes: [], kind: 'returnable', returnHow: 'we_collect', customerId: known?.source === 'customer' ? known.id : '', status: 'out', lentAt: now, returnDue: new Date(Date.now() + days * 864e5).toISOString(), givenBy: member.name, givenById: member.id, notes: 'Noted on WhatsApp', where: 'with_client', whereNote: clientName, moves: [{ at: now, where: 'with_client', note: `Given to ${clientName}`, by: member.name }] });
    return `Saved: ${qty} × ${list[0].name} with ${clientName}. Pick up in ${days} days.`;
  }
  if (/^(?:hi|hello|help|menu|\?)\b/i.test(t)) return STAFF_HELP;
  const fake = req || (baseUrl ? { headers: {}, protocol: baseUrl.split('://')[0], get: () => baseUrl.split('://')[1] } : null);
  try {
    const out = await inThread(`staff:${member.id}`, () => runAssistantCommand({ text: t, req: fake, staffName: member.name }));
    return out.reply?.intent === 'help' ? STAFF_HELP : out.reply?.text || STAFF_HELP;
  } catch (e) { return e.message || STAFF_HELP; }
}

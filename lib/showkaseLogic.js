// Business rules matched to Showkase's behaviour (see SHOWKASE_LOGIC.md in the repo root).
// Pure functions only: no database access, so they can be unit-tested on their own.

const DAY = 864e5;
const IST = 5.5 * 36e5;

export const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const pct = (v) => `${Math.round(v * 1e3) / 1e3}%`;
const ms = (d) => (d ? new Date(d).getTime() || 0 : 0);
const inr = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const firstPlus = (list) => (list.length > 1 ? `${list[0]} +${list.length - 1} more` : list[0]);

// ---------------- GST ----------------
export const GST_STATES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim',
  12: 'Arunachal Pradesh', 13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram', 16: 'Tripura', 17: 'Meghalaya',
  18: 'Assam', 19: 'West Bengal', 20: 'Jharkhand', 21: 'Odisha', 22: 'Chhattisgarh', 23: 'Madhya Pradesh',
  24: 'Gujarat', 26: 'Dadra and Nagar Haveli and Daman and Diu', 27: 'Maharashtra', 29: 'Karnataka', 30: 'Goa',
  31: 'Lakshadweep', 32: 'Kerala', 33: 'Tamil Nadu', 34: 'Puducherry', 35: 'Andaman and Nicobar Islands',
  36: 'Telangana', 37: 'Andhra Pradesh', 38: 'Ladakh', 97: 'Other Territory',
};
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const isGstin = (v) => !!v && GSTIN_RE.test(String(v).trim().toUpperCase());
export const gstinState = (v) => (isGstin(v) ? GST_STATES[String(v).trim().slice(0, 2)] || '' : '');

// Different state codes -> IGST; same or unknown -> CGST + SGST. Outside Indian GST: one tax line.
export function gstMode(indianGst, ourGstin, clientGstin) {
  if (!indianGst) return 'single';
  const a = String(ourGstin || '').trim().slice(0, 2);
  const b = String(clientGstin || '').trim().slice(0, 2);
  return /^\d{2}$/.test(a) && /^\d{2}$/.test(b) && a !== b ? 'igst' : 'cgst_sgst';
}

export function roundOff(total) {
  const t = Math.round(r2(total));
  return { total: t, round_off: r2(t - total) };
}

/**
 * Quote / invoice totals.
 * lines: [{ amount, tax_rate|null }]; discount is capped at the subtotal and spread across
 * lines pro rata; charges (delivery etc.) are taxed at the default rate.
 */
export function quoteTotals(lines, { discount = 0, charges = 0, defaultRate = 18, mode = 'single', taxLabel = 'GST', roundOff: ro = false } = {}) {
  const subtotal = r2(lines.reduce((a, l) => a + Number(l.amount || 0), 0));
  const disc = Math.min(r2(discount), subtotal);
  const chg = r2(charges);
  const taxable = r2(subtotal - disc + chg);
  const share = subtotal > 0 ? (subtotal - disc) / subtotal : 0;
  const def = Number(defaultRate) || 0;
  const byRate = new Map();
  for (const l of lines) {
    const rate = l.tax_rate == null || l.tax_rate === '' || !Number.isFinite(Number(l.tax_rate)) ? def : Number(l.tax_rate);
    byRate.set(rate, (byRate.get(rate) ?? 0) + Number(l.amount || 0) * share);
  }
  if (chg) byRate.set(def, (byRate.get(def) ?? 0) + chg);
  const taxes = [];
  let gst = 0;
  for (const [rate, base] of [...byRate.entries()].sort((a, b) => a[0] - b[0])) {
    if (!rate) continue;
    if (mode === 'cgst_sgst') {
      const half = r2((base * rate) / 200);
      taxes.push({ label: `CGST @ ${pct(rate / 2)}`, rate: rate / 2, amount: half }, { label: `SGST @ ${pct(rate / 2)}`, rate: rate / 2, amount: half });
      gst += 2 * half;
    } else {
      const amt = r2((base * rate) / 100);
      taxes.push({ label: `${mode === 'igst' ? 'IGST' : taxLabel} @ ${pct(rate)}`, rate, amount: amt });
      gst += amt;
    }
  }
  if (!taxes.length) taxes.push({ label: `${mode === 'single' ? taxLabel : 'GST'} @ 0%`, rate: 0, amount: 0 });
  gst = r2(gst);
  const raw = r2(taxable + gst);
  const fin = ro ? roundOff(raw) : { total: raw, round_off: 0 };
  return { subtotal, discount: disc, charges: chg, taxable, gst, total: fin.total, round_off: fin.round_off, taxes, mode };
}

// Valid till the end of that day, India time.
export const quoteExpired = (validUntil, now = Date.now()) => !!validUntil && new Date(`${String(validUntil).slice(0, 10)}T23:59:59+05:30`).getTime() < now;

export const DEFAULT_QUOTE_TERMS = [
  '• Prices are per piece and exclude taxes unless stated.',
  '• 50% advance with order, balance before dispatch.',
  '• Delivery 10–15 working days after artwork approval.',
  '• Branding/engraving as per approved mockup.',
].join('\n');

// Gift box rate = packaging + the chosen item in every slot.
export function giftBoxRate(box, picks) {
  const parts = (picks || []).map((p) => {
    const slot = (box.slots || []).find((s) => s.id === p.slotId);
    const opt = slot?.options?.find((o) => o.itemId === p.itemId);
    return Number(opt?.price ?? opt?.item?.price ?? 0);
  });
  return r2(Number(box.packagingPrice || 0) + parts.reduce((a, b) => a + b, 0));
}

/// A client's own gift box: picks per slot are checked against the slot rules and priced.
/// priceOf(productId, qty) returns the per-piece price at that quantity (or null if unknown).
export function giftBuild(box, picks, qty, priceOf) {
  const problems = [];
  const slots = Array.isArray(box?.slots) ? box.slots : [];
  const want = Math.max(1, Math.floor(Number(qty) || 0));
  const minQty = Math.max(1, Math.floor(Number(box?.minQty) || 1));
  if (want < minQty) problems.push(`Minimum ${minQty} boxes`);
  const lines = [];
  slots.forEach((s, i) => {
    const allowed = (s.productIds || []).map(String);
    const chosen = [...new Set(((picks || []).find((p) => Number(p.slot) === i)?.productIds || []).map(String))].filter((id) => allowed.includes(id));
    const max = Math.max(1, Math.floor(Number(s.maxPick) || 1));
    const label = s.label || `Item ${i + 1}`;
    if (s.required !== false && !chosen.length) problems.push(`Pick something for "${label}"`);
    if (chosen.length > max) problems.push(`"${label}": pick at most ${max}`);
    for (const id of chosen.slice(0, max)) {
      const price = priceOf(id, want);
      if (price == null) { problems.push(`An item in "${label}" is no longer available`); continue; }
      lines.push({ slot: i, slotLabel: label, productId: id, price: r2(price) });
    }
  });
  const packaging = r2(Number(box?.basePackaging) || 0);
  const perBox = r2(packaging + lines.reduce((a, l) => a + l.price, 0));
  // Box rules the team set: a budget per box and how many items fit in it (0 = no limit).
  const budget = Math.max(0, Number(box?.budgetPerBox) || 0);
  const maxItems = Math.max(0, Math.floor(Number(box?.maxItems) || 0));
  if (budget && perBox > budget) problems.push(`This box comes to ₹${perBox}, over the ₹${budget} budget per box`);
  if (maxItems && lines.length > maxItems) problems.push(`Only ${maxItems} items fit in this box`);
  return { lines, packaging, perBox, qty: want, total: r2(perBox * want), problems };
}

// ---------------- Amount in words (Indian) ----------------
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const two = (n) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);
const three = (n) => [Math.floor(n / 100) ? `${ONES[Math.floor(n / 100)]} Hundred` : '', n % 100 ? two(n % 100) : ''].filter(Boolean).join(' ');
export function amountInWords(amount) {
  const whole = Math.floor(amount + 1e-9);
  const paise = Math.round((amount - whole) * 100);
  let t = whole;
  const parts = [];
  const crore = Math.floor(t / 1e7); t %= 1e7;
  const lakh = Math.floor(t / 1e5); t %= 1e5;
  const thousand = Math.floor(t / 1e3); t %= 1e3;
  if (crore) parts.push(`${three(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (t) parts.push(three(t));
  return `Rupees ${parts.join(' ') || 'Zero'}${paise ? ` and ${two(paise)} Paise` : ''} Only`;
}

// ---------------- Customer order pipeline ----------------
export const ORDER_STAGES = [
  { key: 'not_opened', label: 'Not opened' },
  { key: 'opened', label: 'Link opened' },
  { key: 'shortlisted', label: 'Shortlisted' },
  { key: 'quoted', label: 'Quote sent' },
  { key: 'approved', label: 'Approved' },
  { key: 'mockups', label: 'Mockups approved' },
  { key: 'dispatched', label: 'Dispatched' },
  { key: 'cancelled', label: 'Cancelled' },
];
export const STAGE_STEPS = ['Link opened', 'Shortlisted', 'Quote sent', 'Approved', 'Mockups approved', 'Dispatched'];

/**
 * order: { status: shared|quoted|confirmed|dispatched|cancelled, created_at, updated_at, first_viewed_at,
 *          last_viewed_at, view_count, quote_sent_at, quote_valid_until, changes_requested_at,
 *          shortlist_submitted_at, approved_at, confirmed_at }
 * facts: { picked, box_builds, mockups_needed, mockups_approved, mockups_missing, mockups_waiting,
 *          mockup_changes: [names], client_designs: [names], mockup_updated_at, overdue, balance,
 *          delivered_at, shipped_at }
 */
export function orderPipeline(o, f = {}, now = Date.now()) {
  const st = o.status;
  const picks = Number(f.picked ?? 0) + Number(f.box_builds ?? 0);
  const quotedOrLater = ['quoted', 'confirmed', 'dispatched'].includes(st);
  const confirmed = ['confirmed', 'dispatched'].includes(st);
  const dispatched = st === 'dispatched';
  const needed = Number(f.mockups_needed ?? 0);
  const allMockups = needed > 0 && Number(f.mockups_approved ?? 0) >= needed;
  const steps = [
    o.first_viewed_at || picks > 0 || quotedOrLater ? 'done' : 'pending',
    picks > 0 || quotedOrLater ? 'done' : 'pending',
    quotedOrLater ? 'done' : 'pending',
    confirmed ? 'done' : 'pending',
    allMockups ? 'done' : needed === 0 && dispatched ? 'skipped' : 'pending',
    dispatched ? 'done' : 'pending',
  ];
  const stage = st === 'cancelled' ? 'cancelled'
    : dispatched ? 'dispatched'
      : confirmed ? (allMockups ? 'mockups' : 'approved')
        : st === 'quoted' ? 'quoted'
          : picks > 0 ? 'shortlisted'
            : o.first_viewed_at ? 'opened' : 'not_opened';
  const out = (next, tone, at, cta = { label: 'Open order' }) => ({ stage, steps, next, tone, attention: tone === 'urgent', at: at || null, cta });

  if (stage === 'cancelled') return out('Cancelled', 'normal', o.updated_at);
  const changes = f.mockup_changes || [];
  if (changes.length) return out(`Mockups: client asked for changes on ${firstPlus(changes)}`, 'urgent', f.mockup_updated_at, { label: 'Fix mockup', tab: 'mockups' });
  const designs = f.client_designs || [];
  if (designs.length) return out(`Client sent their own design for ${firstPlus(designs)} — check it`, 'urgent', f.mockup_updated_at, { label: 'Check design', tab: 'mockups' });
  if (st === 'quoted' && o.changes_requested_at && ms(o.changes_requested_at) > ms(o.quote_sent_at)) return out('Client asked for changes to the quote', 'urgent', o.changes_requested_at, { label: 'Revise quote', tab: 'quote' });
  if (st === 'shared' && o.changes_requested_at && ms(o.changes_requested_at) > ms(o.shortlist_submitted_at)) return out('Client asked for changes', 'urgent', o.changes_requested_at);
  if (st === 'shared' && o.shortlist_submitted_at && picks > 0) return out(`Client sent their shortlist (${plural(picks, 'item')}) — send the quote`, 'urgent', o.shortlist_submitted_at, { label: 'Make quote', tab: 'quote' });
  if (Number(f.overdue ?? 0) > 0) return out(`${inr(Number(f.overdue))} overdue`, 'urgent', null, { label: 'Record payment', tab: 'billing' });
  if (confirmed && !dispatched && Number(f.mockups_missing ?? 0) > 0) return out(`Approved — make mockups for ${plural(Number(f.mockups_missing), 'product')}`, 'urgent', o.approved_at || o.confirmed_at, { label: 'Make mockups', tab: 'mockups' });

  const bal = Number(f.balance ?? 0);
  const collect = bal > 0 ? ` · ${inr(bal)} to collect` : '';
  if (dispatched) {
    if (f.delivered_at) return out(`Delivered${collect}`, bal > 0 ? 'normal' : 'done', f.delivered_at, bal > 0 ? { label: 'Record payment', tab: 'billing' } : { label: 'Open order' });
    return out(`Dispatched${collect}`, bal > 0 ? 'normal' : 'done', f.shipped_at || o.updated_at);
  }
  if (confirmed) {
    const waiting = Number(f.mockups_waiting ?? 0);
    if (waiting > 0) {
      const late = now - ms(f.mockup_updated_at) > 3 * DAY;
      return out(`${late ? 'Follow up — ' : ''}${plural(waiting, 'mockup')} waiting for the client's approval`, late ? 'follow' : 'normal', f.mockup_updated_at, { label: 'Open order', tab: 'mockups' });
    }
    return out(`Ready to dispatch${collect}`, 'normal', o.approved_at || o.confirmed_at, { label: 'Dispatch', dispatch: true });
  }
  if (st === 'quoted') {
    if (o.quote_valid_until && ms(o.quote_valid_until) + DAY < now) return out('Quote expired — send a fresh one', 'follow', o.quote_valid_until, { label: 'Open quote', tab: 'quote' });
    const late = now - ms(o.quote_sent_at) > 3 * DAY;
    return out(late ? 'Follow up — quote not approved yet' : 'Waiting for the client to approve the quote', late ? 'follow' : 'normal', o.quote_sent_at, { label: 'Open order', tab: 'quote' });
  }
  if (picks > 0) return out(`Client is shortlisting — ${plural(picks, 'item')} so far`, 'normal', o.last_viewed_at);
  if (o.first_viewed_at) {
    const n = Number(o.view_count ?? 1);
    return out(`Opened the link${n > 1 ? ` ${n}×` : ''}, nothing shortlisted yet`, 'normal', o.last_viewed_at || o.first_viewed_at);
  }
  const late = now - ms(o.created_at) > 3 * DAY;
  return out(late ? "Follow up — the client hasn't opened the link" : "Client hasn't opened the link yet", late ? 'follow' : 'normal', o.created_at, { label: 'Share link' });
}

// Which order represents the customer in the list.
export function latestOrder(orders) {
  const s = [...orders].sort((a, b) => ms(b.created_at) - ms(a.created_at));
  return s.find((o) => o.attention) ?? s.find((o) => o.status !== 'cancelled' && o.status !== 'dispatched') ?? s.find((o) => o.status !== 'cancelled') ?? s[0] ?? null;
}

// Tab an order opens on.
export function defaultOrderTab(o, picks, mockupsNeeded) {
  if (['confirmed', 'dispatched'].includes(o.status)) return mockupsNeeded > 0 && !o.mockups_off ? 'mockups' : 'billing';
  if (o.status === 'quoted' || (o.status === 'shared' && (picks > 0 || o.shortlist_submitted_at))) return 'quote';
  return 'products';
}

// ---------------- Leads ----------------
export const LEAD_LOST_REASONS = [
  { key: 'price', label: 'Price too high' }, { key: 'no_budget', label: 'No budget' }, { key: 'elsewhere', label: 'Bought elsewhere' },
  { key: 'not_reachable', label: 'Not reachable' }, { key: 'not_interested', label: 'Not interested' },
  { key: 'junk', label: 'Junk / wrong lead' }, { key: 'other', label: 'Other' },
];
export const CALL_OUTCOMES = [
  { key: 'connected', label: 'Connected' }, { key: 'no_answer', label: "Didn't pick up" }, { key: 'busy', label: 'Busy' },
  { key: 'switched_off', label: 'Switched off' }, { key: 'wrong_number', label: 'Wrong number' }, { key: 'call_back', label: 'Asked to call back' },
];
export const ACTIVITY_KINDS = ['call', 'whatsapp', 'email', 'meeting', 'visit', 'note'];
export const FOLLOW_UP_KINDS = ['call', 'whatsapp', 'meeting', 'visit'];

export const last10 = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);
const istDay = (t) => new Date(new Date(t).getTime() + IST).toISOString().slice(0, 10);

// overdue | today | tomorrow | week | later, by India calendar day.
export function followUpBucket(due, now = Date.now()) {
  const d = istDay(due); const today = istDay(now);
  if (d < today) return 'overdue';
  if (d === today) return 'today';
  if (d === istDay(now + DAY)) return 'tomorrow';
  return d <= istDay(now + 7 * DAY) ? 'week' : 'later';
}

// Default follow-up: tomorrow 11:00 India time.
export function defaultFollowUp(now = Date.now()) {
  const day = new Date(now + IST + DAY).toISOString().slice(0, 10);
  return new Date(`${day}T11:00:00+05:30`).toISOString();
}

// Excel date serial (e.g. 46000) or yyyy-mm-dd or dd/mm/yyyy -> yyyy-mm-dd.
export function parseSheetDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && v > 2e4 && v < 8e4) return new Date(Math.round((v - 25569) * DAY)).toISOString().slice(0, 10);
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  return m ? `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}

// Fields a lead import can fill, and header words that usually mean them.
export const LEAD_IMPORT_FIELDS = [
  { key: 'name', label: 'Name', words: ['name', 'contact', 'person', 'client'] },
  { key: 'company', label: 'Company', words: ['company', 'organisation', 'organization', 'firm', 'business'] },
  { key: 'phone', label: 'Mobile', words: ['mobile', 'phone', 'whatsapp', 'contact no', 'number', 'cell'] },
  { key: 'email', label: 'Email', words: ['email', 'e-mail', 'mail'] },
  { key: 'city', label: 'City', words: ['city', 'location', 'place', 'town'] },
  { key: 'requirement', label: 'Requirement', words: ['requirement', 'product', 'enquiry', 'inquiry', 'need', 'message'] },
  { key: 'value', label: 'Est. value (₹)', words: ['value', 'amount', 'budget', 'deal'] },
  { key: 'source', label: 'Source', words: ['source', 'channel', 'from'] },
  { key: 'nextFollowUp', label: 'Follow-up date', words: ['follow', 'next', 'call back', 'date'] },
  { key: 'notes', label: 'Notes', words: ['note', 'remark', 'comment'] },
];

/// Best guess of which column holds each field (-1 = none); each column used once.
export function guessLeadColumns(headers) {
  const h = headers.map((x) => String(x || '').trim().toLowerCase());
  const used = new Set();
  const out = {};
  for (const f of LEAD_IMPORT_FIELDS) {
    let idx = h.findIndex((x, i) => !used.has(i) && (x === f.key.toLowerCase() || x === f.label.toLowerCase()));
    if (idx < 0) idx = h.findIndex((x, i) => !used.has(i) && x && f.words.some((w) => x.includes(w)));
    out[f.key] = idx;
    if (idx >= 0) used.add(idx);
  }
  return out;
}

// Problem with one import row, or null when it is fine.
export function leadRowProblem({ name, mobile, email }) {
  const digits = String(mobile || '').replace(/\D/g, '');
  if (!String(name || '').trim()) return 'Name is missing';
  if (!digits && !email) return 'Needs a mobile or an email';
  if (digits && (digits.length < 10 || digits.length > 13)) return 'Mobile number looks wrong';
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return 'Email looks wrong';
  return null;
}

// ---------------- Production ----------------
export const PRODUCTION_SOURCES = { stock: 'From stock', in_house: 'In-house', supplier: 'Supplier', job_worker: 'Job worker' };
const enabledSteps = (steps) => [...steps].filter((s) => s.enabled).sort((a, b) => a.ord - b.ord);
// The first step not finished for the whole quantity, or 'ready'.
export const currentStep = (steps, qty) => enabledSteps(steps).find((s) => s.done < qty) ?? 'ready';
export function readyQty(steps, qty) {
  const s = enabledSteps(steps);
  return Math.min(qty, s.length ? s[s.length - 1].done : 0);
}
// Each step's target date, counted back from the due date.
export function stepSchedule(steps, dueDate) {
  if (!dueDate) return {};
  const s = enabledSteps(steps);
  const out = {};
  let t = Date.parse(`${String(dueDate).slice(0, 10)}T00:00:00Z`);
  for (let i = s.length - 1; i >= 0; i--) {
    out[s[i].key] = new Date(t).toISOString().slice(0, 10);
    t -= Math.max(0, s[i].days) * DAY;
  }
  return out;
}
export function daysLate(stepDate, done, qty, today = new Date()) {
  if (!stepDate || done >= qty) return 0;
  const t = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.max(0, Math.round((t - Date.parse(`${String(stepDate).slice(0, 10)}T00:00:00Z`)) / DAY));
}

// Steps every order line goes through, in order; days = time the step usually takes.
export const DEFAULT_PRODUCTION_STEPS = [
  { key: 'artwork', label: 'Artwork', days: 1, enabled: true, ord: 1 },
  { key: 'sourcing', label: 'Sourcing', days: 2, enabled: true, ord: 2 },
  { key: 'branding', label: 'Printing / branding', days: 2, enabled: true, ord: 3 },
  { key: 'qc', label: 'QC & packing', days: 1, enabled: true, ord: 4 },
];
export const STEP_STATUS = { done: 'Done', in_progress: 'In progress', not_started: 'Not started', skipped: 'Skipped', waiting_artwork: 'Waiting for artwork' };

export function cleanProductionSteps(list) {
  const src = Array.isArray(list) && list.length ? list : DEFAULT_PRODUCTION_STEPS;
  return src.slice(0, 12).map((s, i) => ({
    key: String(s.key || `step${i + 1}`).replace(/[^a-z0-9_]/gi, '').slice(0, 30) || `step${i + 1}`,
    label: String(s.label || s.key || `Step ${i + 1}`).trim().slice(0, 40),
    days: Math.max(0, Math.min(60, Math.floor(Number(s.days) || 0))),
    enabled: s.enabled !== false,
    ord: Number.isFinite(Number(s.ord)) ? Number(s.ord) : i + 1,
  }));
}

/// One order line through the steps: status, target date and days late for each step.
/// Branding waits for the artwork (mockup) when the line needs one.
export function lineSchedule(stepDefs, lineSteps = {}, qty, deadline, { artworkOk = true, today = new Date() } = {}) {
  const defs = enabledSteps(cleanProductionSteps(stepDefs));
  const merged = defs.map((d) => {
    const s = lineSteps[d.key] || {};
    return { ...d, done: Math.max(0, Math.min(qty, Math.floor(Number(s.done) || 0))), skipped: !!s.skipped, by: s.by || '', at: s.at || null };
  });
  // A skipped step counts as done for working out what is next.
  const forNext = merged.map((s) => ({ ...s, done: s.skipped ? qty : s.done }));
  const cur = currentStep(forNext, qty);
  const dates = stepSchedule(merged, deadline);
  const steps = merged.map((s) => {
    let status = s.skipped ? 'skipped' : s.done >= qty ? 'done' : s.done > 0 ? 'in_progress' : 'not_started';
    if (s.key === 'artwork' && !artworkOk && status !== 'done' && status !== 'skipped') status = 'waiting_artwork';
    const date = dates[s.key] || null;
    return { ...s, status, date, late: s.skipped ? 0 : daysLate(date, s.done, qty, today) };
  });
  const current = cur === 'ready' ? 'ready' : cur.key;
  const curStep = steps.find((s) => s.key === current);
  return { steps, current, currentLabel: curStep ? curStep.label : 'Ready', lateDays: curStep ? curStep.late : 0 };
}

// ---- Order billing (Showkase "Billing & payments" tab) ----
// Money is recorded against the order. It is set off against the order's tax invoices,
// oldest first; whatever is left over stays as an advance until the next invoice is made.
export function allocateOrderPayments(paidTotal, invoices) {
  let left = r2(Math.max(0, Number(paidTotal) || 0));
  const alloc = {};
  const sorted = [...invoices].sort((a, b) => ms(a.invoiceDate || a.createdAt) - ms(b.invoiceDate || b.createdAt) || String(a.invoiceNumber).localeCompare(String(b.invoiceNumber)));
  for (const inv of sorted) {
    const open = r2(Math.max(0, Number(inv.due) || 0));
    const take = r2(Math.min(open, left));
    alloc[inv.id] = take;
    left = r2(left - take);
  }
  return { alloc, advance: left };
}

export const PAYMENT_MODES = ['Bank transfer', 'UPI', 'Cheque', 'Cash', 'Card', 'Other'];

// The tax invoice's GST type comes from the place of supply: same state as ours -> CGST + SGST.
// Two-digit state code of a GSTIN ('27' for Maharashtra), or '' when it isn't one.
export const stateCode = (gstin) => (gstinState(gstin) ? String(gstin).trim().slice(0, 2) : '');

export function invoiceTaxMode(ourGstin, placeOfSupply, indian = true) {
  if (!indian) return 'single';
  const ours = stateCode(ourGstin);
  const pos = String(placeOfSupply || '').slice(0, 2);
  if (!ours || !GST_STATES[pos]) return 'cgst_sgst';
  return ours === pos ? 'cgst_sgst' : 'igst';
}

// ---- Production on a confirmed order ----
export const PRINTING = { not_started: 'Not started', printing: 'Printing', printed: 'Printed' };

export function lineProgress(ordered, ready, sent) {
  const o = Math.max(0, Number(ordered) || 0);
  const s = Math.min(o, Math.max(0, Number(sent) || 0));
  const rd = Math.min(o, Math.max(0, Number(ready) || 0));
  return { ordered: o, ready: rd, sent: s, pending: o - s, readyToSend: Math.max(0, rd - s) };
}

// Confirmed-orders tabs: Due soon / To dispatch / Partly dispatched / Dispatched / Delivered.
export function confirmedTab({ ordered, sent, delivered }) {
  if (delivered && sent >= ordered && ordered > 0) return 'delivered';
  if (sent >= ordered && ordered > 0) return 'dispatched';
  if (sent > 0) return 'partly';
  return 'to_dispatch';
}
export const dueSoon = (deadline, tab, now = Date.now()) => !!deadline && ['to_dispatch', 'partly'].includes(tab) && ms(`${String(deadline).slice(0, 10)}T23:59:59+05:30`) - now < 3 * DAY;

// Production filter: To work on (something not ready) / Ready, not dispatched / All sent.
export function productionBucket(lines) {
  if (lines.every((l) => l.pending === 0)) return 'all_sent';
  if (lines.some((l) => l.ready < l.ordered)) return 'to_work_on';
  return 'ready';
}

// Sourcing tab: what the order sells for, what it costs to buy, and the margin.
export function sourcingSummary(lines) {
  const value = r2(lines.reduce((a, l) => a + Number(l.unit || 0) * Number(l.qty || 0), 0));
  const known = lines.filter((l) => Number(l.cost) > 0);
  const buy = r2(known.reduce((a, l) => a + Number(l.cost) * Number(l.qty || 0), 0));
  const knownValue = r2(known.reduce((a, l) => a + Number(l.unit || 0) * Number(l.qty || 0), 0));
  const margin = r2(knownValue - buy);
  return { items: lines.length, qty: lines.reduce((a, l) => a + Number(l.qty || 0), 0), value, buy, margin, marginPct: knownValue > 0 ? Math.round((margin / knownValue) * 100) : null };
}

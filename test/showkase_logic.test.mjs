import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteTotals, gstMode, isGstin, gstinState, amountInWords, orderPipeline, latestOrder, defaultOrderTab,
  followUpBucket, parseSheetDate, leadRowProblem, currentStep, readyQty, stepSchedule, daysLate, quoteExpired, giftBoxRate,
} from '../lib/showkaseLogic.js';

const DAY = 864e5;

test('quote totals: IGST example from a proforma', () => {
  const lines = [123000, 43500, 27000, 1500, 2500].map((amount) => ({ amount }));
  const q = quoteTotals(lines, { defaultRate: 18, mode: 'igst' });
  assert.equal(q.taxable, 197500);
  assert.deepEqual(q.taxes, [{ label: 'IGST @ 18%', rate: 18, amount: 35550 }]);
  assert.equal(q.total, 233050);
  assert.equal(amountInWords(q.total), 'Rupees Two Lakh Thirty Three Thousand Fifty Only');
});

test('quote totals: CGST+SGST split, mixed rates, discount, charges, round off', () => {
  const q = quoteTotals([{ amount: 1000, tax_rate: 12 }, { amount: 1000, tax_rate: null }], {
    discount: 200, charges: 100, defaultRate: 18, mode: 'cgst_sgst', roundOff: true,
  });
  // after discount each line is 900; charges 100 at 18%
  assert.equal(q.taxable, 1900);
  assert.deepEqual(q.taxes.map((t) => t.label), ['CGST @ 6%', 'SGST @ 6%', 'CGST @ 9%', 'SGST @ 9%']);
  // 900 at 12% = 108 (54 + 54); 900 + 100 charges at 18% = 180 (90 + 90)
  assert.equal(q.gst, 288);
  assert.equal(q.total, 2188);
  assert.equal(q.round_off, 0);
  const r = quoteTotals([{ amount: 1000.5 }], { defaultRate: 18, roundOff: true });
  assert.equal(r.total, 1181);
  assert.equal(r.round_off, 0.41);
});

test('discount never exceeds subtotal; zero tax shows a 0% line', () => {
  const q = quoteTotals([{ amount: 100 }], { discount: 500, defaultRate: 0, taxLabel: 'VAT' });
  assert.equal(q.discount, 100);
  assert.equal(q.total, 0);
  assert.equal(q.taxes[0].label, 'VAT @ 0%');
});

test('GST mode and GSTIN', () => {
  assert.equal(gstMode(true, '27AAPFU0939F1ZV', '29AAPFU0939F1ZV'), 'igst');
  assert.equal(gstMode(true, '27AAPFU0939F1ZV', '27ABCDE1234F1Z5'), 'cgst_sgst');
  assert.equal(gstMode(true, '27AAPFU0939F1ZV', ''), 'cgst_sgst');
  assert.equal(gstMode(false, '27AAPFU0939F1ZV', '29AAPFU0939F1ZV'), 'single');
  assert.ok(isGstin('27aapfu0939f1zv'));
  assert.ok(!isGstin('27AAPFU0939F1Z'));
  assert.equal(gstinState('08AAPFU0939F1ZV'), 'Rajasthan');
});

test('amount in words with paise and crore', () => {
  assert.equal(amountInWords(12500000.5), 'Rupees One Crore Twenty Five Lakh and Fifty Paise Only');
  assert.equal(amountInWords(0), 'Rupees Zero Only');
});

test('quote expiry is end of day IST', () => {
  const now = Date.parse('2026-12-13T18:00:00Z'); // 23:30 IST on the 13th
  assert.equal(quoteExpired('2026-12-13', now), false);
  assert.equal(quoteExpired('2026-12-12', now), true);
});

test('gift box rate = packaging + one option per slot', () => {
  const box = { packagingPrice: 50, slots: [{ id: 's1', options: [{ itemId: 'a', price: 200 }] }, { id: 's2', options: [{ itemId: 'b', price: 120 }] }] };
  assert.equal(giftBoxRate(box, [{ slotId: 's1', itemId: 'a' }, { slotId: 's2', itemId: 'b' }]), 370);
});

test('order pipeline: stages and next steps', () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  const ago = (d) => new Date(now - d * DAY).toISOString();
  let p = orderPipeline({ status: 'shared', created_at: ago(1) }, {}, now);
  assert.equal(p.stage, 'not_opened');
  assert.equal(p.next, "Client hasn't opened the link yet");
  assert.equal(p.cta.label, 'Share link');
  p = orderPipeline({ status: 'shared', created_at: ago(4) }, {}, now);
  assert.equal(p.tone, 'follow');
  p = orderPipeline({ status: 'shared', created_at: ago(4), first_viewed_at: ago(1), view_count: 3 }, {}, now);
  assert.equal(p.stage, 'opened');
  assert.equal(p.next, 'Opened the link 3×, nothing shortlisted yet');
  p = orderPipeline({ status: 'shared', first_viewed_at: ago(1), shortlist_submitted_at: ago(0) }, { picked: 2 }, now);
  assert.equal(p.stage, 'shortlisted');
  assert.equal(p.attention, true);
  assert.equal(p.next, 'Client sent their shortlist (2 items) — send the quote');
  p = orderPipeline({ status: 'quoted', quote_sent_at: ago(5), quote_valid_until: ago(3).slice(0, 10) }, { picked: 2 }, now);
  assert.equal(p.next, 'Quote expired — send a fresh one');
  p = orderPipeline({ status: 'confirmed', confirmed_at: ago(1) }, { picked: 2, mockups_needed: 2, mockups_missing: 2 }, now);
  assert.equal(p.stage, 'approved');
  assert.equal(p.next, 'Approved — make mockups for 2 products');
  p = orderPipeline({ status: 'confirmed' }, { mockups_needed: 2, mockups_approved: 2, balance: 5000 }, now);
  assert.equal(p.stage, 'mockups');
  assert.equal(p.next, 'Ready to dispatch · ₹5,000 to collect');
  assert.deepEqual(p.cta, { label: 'Dispatch', dispatch: true });
  p = orderPipeline({ status: 'dispatched' }, { delivered_at: ago(0), balance: 0 }, now);
  assert.equal(p.next, 'Delivered');
  assert.deepEqual(p.steps, ['done', 'done', 'done', 'done', 'skipped', 'done']);
  p = orderPipeline({ status: 'confirmed' }, { overdue: 1200 }, now);
  assert.equal(p.next, '₹1,200 overdue');
  p = orderPipeline({ status: 'confirmed' }, { mockup_changes: ['Bottle', 'Mug'] }, now);
  assert.equal(p.next, 'Mockups: client asked for changes on Bottle +1 more');
});

test('latest order and default tab', () => {
  const a = { id: 'a', status: 'dispatched', created_at: '2026-12-10' };
  const b = { id: 'b', status: 'cancelled', created_at: '2026-12-12' };
  const c = { id: 'c', status: 'shared', created_at: '2026-12-01' };
  assert.equal(latestOrder([a, b, c]).id, 'c');
  assert.equal(latestOrder([a, b, { ...c, attention: false }, { id: 'd', status: 'dispatched', attention: true, created_at: '2026-01-01' }]).id, 'd');
  assert.equal(defaultOrderTab({ status: 'confirmed' }, 1, 2), 'mockups');
  assert.equal(defaultOrderTab({ status: 'confirmed', mockups_off: true }, 1, 2), 'billing');
  assert.equal(defaultOrderTab({ status: 'shared' }, 2, 0), 'quote');
  assert.equal(defaultOrderTab({ status: 'shared' }, 0, 0), 'products');
});

test('follow-up buckets by IST day', () => {
  const now = Date.parse('2026-12-13T06:00:00Z');
  assert.equal(followUpBucket('2026-12-12T10:00:00Z', now), 'overdue');
  assert.equal(followUpBucket('2026-12-13T15:00:00Z', now), 'today');
  assert.equal(followUpBucket('2026-12-13T19:00:00Z', now), 'tomorrow'); // 00:30 IST on the 14th
  assert.equal(followUpBucket('2026-12-18T06:00:00Z', now), 'week');
  assert.equal(followUpBucket('2027-01-18T06:00:00Z', now), 'later');
});

test('lead import helpers', () => {
  assert.equal(parseSheetDate(46000), '2025-12-09');
  assert.equal(parseSheetDate('5/1/26'), '2026-01-05');
  assert.equal(parseSheetDate('2026-2-3'), '2026-02-03');
  assert.equal(leadRowProblem({ name: '', mobile: '9876543210' }), 'Name is missing');
  assert.equal(leadRowProblem({ name: 'A' }), 'Needs a mobile or an email');
  assert.equal(leadRowProblem({ name: 'A', mobile: '12345' }), 'Mobile number looks wrong');
  assert.equal(leadRowProblem({ name: 'A', email: 'x@y' }), 'Email looks wrong');
  assert.equal(leadRowProblem({ name: 'A', mobile: '+91 98765 43210' }), null);
});

test('production steps', () => {
  const steps = [
    { key: 'material', ord: 1, enabled: true, done: 100, days: 3 },
    { key: 'branding', ord: 2, enabled: true, done: 40, days: 2 },
    { key: 'qc', ord: 3, enabled: false, done: 0, days: 1 },
    { key: 'packing', ord: 4, enabled: true, done: 20, days: 1 },
  ];
  assert.equal(currentStep(steps, 100).key, 'branding');
  assert.equal(readyQty(steps, 100), 20);
  assert.equal(currentStep(steps.map((s) => ({ ...s, done: 100 })), 100), 'ready');
  assert.deepEqual(stepSchedule(steps, '2026-12-20'), { packing: '2026-12-20', branding: '2026-12-19', material: '2026-12-17' });
  assert.equal(daysLate('2026-12-10', 40, 100, new Date(2026, 11, 13)), 3);
  assert.equal(daysLate('2026-12-10', 100, 100, new Date(2026, 11, 13)), 0);
});

// Numbers from a real Showkase run (13 Dec 2026).
test('billing: Showkase quote numbers, set-off oldest first, place of supply', async () => {
  const m = await import('../lib/showkaseLogic.js');
  const L = [{ amount: 27000, tax_rate: 12 }];
  const igst = m.quoteTotals(L, { discount: 1000, charges: 555, defaultRate: 18, mode: 'igst', roundOff: true });
  assert.deepEqual([igst.taxes.map((x) => x.amount), igst.round_off, igst.total], [[3120, 99.9], 0.1, 29775]);
  const split = m.quoteTotals(L, { discount: 1000, charges: 555, defaultRate: 18, mode: 'cgst_sgst', roundOff: true });
  assert.deepEqual(split.taxes.map((x) => x.amount), [1560, 1560, 49.95, 49.95]);
  assert.equal(m.quoteTotals(L, { defaultRate: 18, mode: 'cgst_sgst' }).total, 30240);
  const { alloc, advance } = m.allocateOrderPayments(25000, [
    { id: 'b', invoiceDate: '2026-12-10', due: 10000 },
    { id: 'a', invoiceDate: '2026-12-01', due: 12000 },
  ]);
  assert.deepEqual([alloc.a, alloc.b, advance], [12000, 10000, 3000]);
  assert.equal(m.stateCode('27AAPFU0939F1ZV'), '27');
  assert.equal(m.invoiceTaxMode('27AAACT1234A1Z5', '27'), 'cgst_sgst');
  assert.equal(m.invoiceTaxMode('07AAACT1234A1Z5', '27'), 'igst');
});

test('production, confirmed tabs and sourcing margin', async () => {
  const m = await import('../lib/showkaseLogic.js');
  assert.deepEqual(m.lineProgress(60, 40, 0), { ordered: 60, ready: 40, sent: 0, pending: 60, readyToSend: 40 });
  assert.equal(m.confirmedTab({ ordered: 60, sent: 40 }), 'partly');
  assert.equal(m.confirmedTab({ ordered: 60, sent: 60 }), 'dispatched');
  assert.equal(m.confirmedTab({ ordered: 60, sent: 60, delivered: true }), 'delivered');
  assert.equal(m.productionBucket([{ ordered: 60, ready: 40, pending: 60 }]), 'to_work_on');
  assert.equal(m.productionBucket([{ ordered: 60, ready: 60, pending: 20 }]), 'ready');
  assert.equal(m.dueSoon('2026-12-14', 'to_dispatch', Date.parse('2026-12-13T10:00:00+05:30')), true);
  assert.equal(m.dueSoon('2026-12-30', 'to_dispatch', Date.parse('2026-12-13T10:00:00+05:30')), false);
  const s = m.sourcingSummary([{ unit: 450, qty: 60, cost: 320 }]);
  assert.deepEqual([s.value, s.buy, s.margin, s.marginPct], [27000, 19200, 7800, 29]);
});

test('production schedule: status, dates, late days, artwork wait', async () => {
  const L = await import('../lib/showkaseLogic.js');
  const today = new Date(2026, 11, 13);
  const s = L.lineSchedule(null, { artwork: { done: 60 }, sourcing: { done: 20 } }, 60, '2026-12-14', { today });
  assert.deepEqual(s.steps.map((x) => x.status), ['done', 'in_progress', 'not_started', 'not_started']);
  assert.deepEqual(s.steps.map((x) => x.date), ['2026-12-09', '2026-12-11', '2026-12-13', '2026-12-14']);
  assert.equal(s.current, 'sourcing');
  assert.equal(s.lateDays, 2);
  const w = L.lineSchedule(null, {}, 10, '', { artworkOk: false, today });
  assert.equal(w.steps[0].status, 'waiting_artwork');
  assert.equal(w.lateDays, 0);
});

test('lead import: read xlsx and csv, guess columns', async () => {
  const { readSheet } = await import('../lib/sheetRead.js');
  const L = await import('../lib/showkaseLogic.js');
  // A tiny stored (uncompressed) zip with the parts of an .xlsx the reader needs.
  const files = {
    'xl/workbook.xml': '<workbook><sheets><sheet name="Leads" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Contact Person</t></si><si><t>Mobile No</t></si><si><t>Firm</t></si><si><t>Rohit &amp; Co</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Rohit</t></is></c><c r="B2"><v>9000000001</v></c><c r="C2" t="s"><v>3</v></c></row></sheetData></worksheet>',
  };
  const locals = []; const central = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name); const d = Buffer.from(text);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
    locals.push(h, n, d);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, n);
    off += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(4, 8); e.writeUInt16LE(4, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  const rows = readSheet(Buffer.concat([...locals, cd, e]), 'leads.xlsx');
  assert.deepEqual(rows, [['Contact Person', 'Mobile No', 'Firm'], ['Rohit', '9000000001', 'Rohit & Co']]);
  assert.deepEqual(readSheet(Buffer.from('Name,Phone\n"Neha, Wipro",9000000002\n'), 'a.csv'), [['Name', 'Phone'], ['Neha, Wipro', '9000000002']]);
  const g = L.guessLeadColumns(rows[0]);
  assert.equal(g.name, 0); assert.equal(g.phone, 1); assert.equal(g.company, 2); assert.equal(g.email, -1);
  assert.equal(L.parseSheetDate(46004), '2025-12-13');
});

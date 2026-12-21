import test from 'node:test';
import assert from 'node:assert/strict';
import { orderAsInvoice, orderInvoicePath, invoiceHtml, renderOrderInvoicePage } from '../lib/invoicePage.js';

const settings = { storeState: 'Rajasthan', storeName: 'Test Press' };
const order = {
  id: 'o1', number: 'KP1', invoiceNo: 'INV/1', createdAt: '2026-12-01T00:00:00Z', subtotal: 1000, accountDiscount: 100, couponDiscount: 0,
  shipping: 79, codFee: 0, gst: 176.22, total: 1155, amountPaid: 500, status: 'placed',
  address: { name: 'Asha <b>', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
  items: [{ name: 'Visiting card', qty: 100, unit: 10, total: 1000, selections: { Paper: 'Matt' } }],
};

test('an app order becomes a correct invoice', () => {
  const inv = orderAsInvoice(order, settings);
  assert.equal(inv.taxable, 979);
  assert.deepEqual(inv.taxes, [{ label: 'IGST', amount: 176.22 }]);
  assert.equal(inv.roundOff, -0.22);
  const local = orderAsInvoice({ ...order, address: { ...order.address, state: 'rajasthan' } }, settings);
  assert.deepEqual(local.taxes.map((t) => t.label), ['CGST', 'SGST']);
  const html = invoiceHtml(inv, settings);
  assert.ok(html.includes('655.00'), 'balance due after the part payment');
  assert.equal(html.includes('Asha <b>'), false);
});

test('an order invoice opens only with its own signed link', () => {
  const open = (id, t) => {
    let code = 200;
    const res = { status: (c) => { code = c; return res; }, type: () => res, set: () => res, send: () => res };
    renderOrderInvoicePage({ params: { id }, query: { t } }, res);
    return code;
  };
  const t = decodeURIComponent(orderInvoicePath('o1').split('?t=')[1]);
  assert.equal(open('o1', ''), 403);
  assert.equal(open('o2', t), 403);
  // The right link gets past the check and reaches the database, which this test does not load.
  assert.throws(() => open('o1', t), /Database not loaded/);
});

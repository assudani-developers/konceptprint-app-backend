// What the two narrow roles may open. Owner, Admin, Manager and Sales keep their full screens
// (with the manager-only checks on each route). Anything not listed here is refused.
import { getSettings } from './db.js';

const SHARED = [
  ['GET', /^\/workspace\/?$/], ['GET', /^\/workspace\/(orders|mockups|products|categories|gift-boxes|dispatches|team|files)$/],
  ['GET', /^\/workspace\/customers\/(orders\/confirmed|production\/(steps|schedule)|order\/[^/]+\/production)$/],
  ['PATCH', /^\/workspace\/mockups\/[^/]+$/],
  ['GET', /^\/showcases\/?$/],
  ['POST', /^\/workspace\/photo-search(\/image)?$/],
];
const RULES = {
  Designer: [...SHARED, ['POST', /^\/workspace\/mockups$/], ['GET', /^\/workspace\/(leads|leads\/meta|samples)$/]],
  Production: [...SHARED, ['PATCH', /^\/workspace\/customers\/order\/[^/]+\/lines\/\d+(\/steps)?$/]],
};
export const isLimited = (staff) => !!RULES[staff?.role];
export function mayOpen(staff, method, url) {
  if (!isLimited(staff)) return true;
  const path = String(url || '').split('?')[0].replace(/^\/api/, '');
  return RULES[staff.role].some(([m, rx]) => m === method && rx.test(path));
}

const MONEY = new Set(['price', 'unit', 'unitPrice', 'unitOverride', 'clientUnit', 'customUnit', 'total', 'amount', 'subtotal', 'value', 'received', 'balance', 'overdue', 'paid', 'add', 'mrp',
  'startingAt', 'lowestUnit', 'retailLowestUnit', 'blankFrom', 'blankStartingAt', 'discount', 'discountPct', 'discountAmount', 'charges', 'gst', 'taxable', 'taxAmount', 'roundOff', 'sales', 'stockValue', 'totalStockValue',
  'confirmedRevenue', 'pipelineValue', 'collectedPayments', 'poSpend', 'avgOrderValue', 'budget', 'budgetLabel', 'budgetPerBox', 'perBox', 'basePackaging', 'deposit', 'depositAmount', 'supplierPrice', 'inWords', 'rate', 'gstSpend', 'nonGstSpend', 'estimatedMarginPct', 'advance', 'invoiced', 'quote']);
const MONEY_MAPS = new Set(['customPrices', 'customTiers', 'priceLists', 'pricing']);
const MONEY_LISTS = new Set(['payments', 'taxes', 'receipts', 'invoices', 'purchaseOrders', 'suppliers', 'jobWork', 'discountRules', 'catalogueLinks', 'approvalFiles', 'paymentClaims']);
const CONTACT = new Set(['phone', 'mobile', 'email', 'whatsapp', 'altPhone', 'contactPhone', 'clientPhone', 'address', 'clientAddress', 'contact', 'clientGstin']);
const blank = (v) => (typeof v === 'number' ? 0 : typeof v === 'string' ? '' : v);

/** The same data without prices, and without client contacts unless Settings allows them. */
export function hideFor(staff, data) {
  if (!isLimited(staff)) return data;
  const contacts = staff.role === 'Production' || !getSettings().designersSeeContact;
  const walk = (v, key) => {
    if (Array.isArray(v)) return MONEY_LISTS.has(key) ? [] : v.map((x) => walk(x, key));
    if (typeof v === 'string') return v.replace(/₹\s?[\d,.]*\d/g, '₹•••');
    if (!v || typeof v !== 'object') return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === 'me' || k === 'team') out[k] = x;
      else if (k === 'pay') out[k] = null; // amount and account to pay
      else if (MONEY_MAPS.has(k)) out[k] = Array.isArray(x) ? [] : {};
      else if (MONEY.has(k) && (typeof x !== 'object' || x === null)) out[k] = blank(x);
      else if (contacts && CONTACT.has(k) && typeof x === 'string') out[k] = '';
      else out[k] = walk(x, k);
    }
    return out;
  };
  return walk(data, '');
}

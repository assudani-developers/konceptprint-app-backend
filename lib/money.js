// The currency chosen in Settings → Currency & tax, e.g. "INR — ₹", "AED — د.إ", "USD — $".
import { getSettings } from './db.js';

export const currencyCode = (s = getSettings()) => (String(s?.currency || 'INR').trim().match(/^[A-Za-z]{3}/) || ['INR'])[0].toUpperCase();
export function currencySymbol(s = getSettings()) {
  const sym = String(s?.currency || '').split(/[—–-]/).slice(1).join('-').trim();
  if (sym) return /[A-Za-z]$/.test(sym) ? `${sym} ` : sym;
  const c = currencyCode(s);
  return c === 'INR' ? '₹' : `${c} `;
}
// Indian grouping (1,00,000) unless Settings asks for the international style (100,000).
export const numberLocale = (s = getSettings()) => (/^\s*indian|1,00,000/i.test(String(s?.numberStyle || 'Indian')) ? 'en-IN' : 'en-US');
export const moneyText = (n, opts = { maximumFractionDigits: 2 }, s = getSettings()) => `${currencySymbol(s)}${(Number(n) || 0).toLocaleString(numberLocale(s), opts)}`;

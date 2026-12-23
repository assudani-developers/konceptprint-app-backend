// What a GSTIN says about itself. This checks the number, not the live GST portal.
import { GST_STATES } from './showkaseLogic.js';

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const HOLDER = { P: 'Proprietor / individual', C: 'Company', F: 'Firm / LLP', H: 'Hindu undivided family', A: 'Association of persons', T: 'Trust', B: 'Body of individuals', L: 'Local authority', J: 'Artificial juridical person', G: 'Government' };

export function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = CHARS.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}
export function readGstin(raw) {
  const g = String(raw || '').toUpperCase().replace(/\s/g, '');
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(g)) return { ok: false, gstin: g, error: 'A GSTIN has 15 characters, like 08ABCDE1234F1Z5.' };
  const state = GST_STATES[g.slice(0, 2)];
  if (!state) return { ok: false, gstin: g, error: `${g.slice(0, 2)} is not a state code.` };
  if (gstinCheckChar(g.slice(0, 14)) !== g[14]) return { ok: false, gstin: g, error: 'The last character does not match. One letter or digit is mistyped.' };
  return { ok: true, gstin: g, state, stateCode: g.slice(0, 2), pan: g.slice(2, 12), holder: HOLDER[g[5]] || '', note: 'The number is correctly formed. Whether it is active today can only be seen on the GST portal.' };
}

// Who may see and change what on a client link.
import { randomBytes } from 'crypto';
import { readTokenFromReq, staffForToken } from './auth.js';
import { isTokenRevoked } from './infra/redisClient.js';
import { slugify } from './db.js';
import { clientPhoto, clientPhotos } from './media.js';

/** The team member behind a request, or null for a client who only has the link. */
export async function staffOf(req) {
  const t = readTokenFromReq(req);
  return t && !(await isTokenRevoked(t.jti)) ? staffForToken(t) : null;
}

/** A link nobody can guess from the client's name. */
export const linkSlug = (text, fallback = 'showcase') => `${slugify(String(text || '').slice(0, 48)).replace(/^-+|-+$/g, '') || fallback}-${randomBytes(6).toString('hex')}`;

// The team's own details of an order. They stay out of everything the client's browser gets.
const TEAM_ONLY = ['notes', 'phone', 'email', 'address', 'budgetLabel', 'customerId', 'userId', 'createdBy', 'addedBy', 'createdByAssistant', 'priceList', 'catalogueLink', 'source',
  'views', 'firstViewedAt', 'lastViewedAt', 'secondsSpent', 'payments', 'paymentClaims', 'production', 'productionStage', 'lineSteps', 'approvedOnBehalf', 'shares', 'clientRequests', 'linkClosedAt', 'oldSlugs'];
const LINE_TEAM_ONLY = ['printing', 'printingBy', 'printingAt', 'ready', 'readyBy', 'readyAt', 'source', 'steps'];

export function publicShowcase(h) {
  const out = { ...h };
  for (const k of TEAM_ONLY) delete out[k];
  out.shortlist = (h.shortlist || []).map((l) => { const x = { ...l }; for (const k of LINE_TEAM_ONLY) delete x[k]; if (x.productImage) x.productImage = clientPhoto(x.productImage); return x; });
  out.products = (h.products || []).map((p) => ({ ...p, images: clientPhotos(p.images), variants: (p.variants || []).map((v) => ({ ...v, image: clientPhoto(v.image) })) }));
  // The quotation names the client's own number, but only on a link nobody can guess.
  if (['sent', 'approved'].includes(h.quoteStatus) && /-[0-9a-f]{10,12}$/.test(h.slug || '')) out.client = { ...out.client, contact: [h.phone, h.email].filter(Boolean).join(' · ') };
  return out;
}

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { col, findById } from './db.js';
import { hideFor, isLimited, mayOpen } from './roles.js';
import { isTokenRevoked, revokeTokenId } from './infra/redisClient.js';

const localSecret = crypto.randomBytes(32).toString('hex');

function getJwtSecret() {
  const s = process.env.JWT_SECRET;
  if (!s && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production.');
  }
  // Never a key written in the code: anyone who reads the repo could then make an admin login.
  return s || localSecret;
}

/** Changes whenever the password does, so every login made with the old password stops working. */
const passwordVersion = (t) => {
  // Signed links (invoices, email checks) belong to no login.
  if (!t.sub) return undefined;
  const row = findById(t.role === 'customer' ? 'users' : 'admins', t.sub);
  return crypto.createHash('sha256').update(String(row?.passwordHash || '')).digest('hex').slice(0, 16);
};

export const signToken = (payload, expiresIn = '30d') =>
  jwt.sign({ jti: crypto.randomUUID(), pv: passwordVersion(payload), ...payload }, getJwtSecret(), { expiresIn });

export function verifyJwt(token) {
  if (!token) return null;
  try {
    const t = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
    // Logins from before this check carry no version and run out on their own.
    return t.pv !== undefined && t.pv !== passwordVersion(t) ? null : t;
  } catch {
    return null;
  }
}

export function readTokenFromReq(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  return verifyJwt(h.slice(7));
}

export async function revokeRequestToken(req) {
  const t = readTokenFromReq(req);
  if (!t?.jti) return;
  const ttl = t.exp ? Math.max(60, t.exp - Math.floor(Date.now() / 1000)) : 30 * 86400;
  await revokeTokenId(t.jti, ttl);
}

export async function optionalUser(req, _res, next) {
  const t = readTokenFromReq(req);
  if (t?.role === 'customer' && !(await isTokenRevoked(t.jti))) {
    const u = findById('users', t.sub);
    req.user = u && u.active !== false ? u : null;
  }
  next();
}

export async function requireUser(req, res, next) {
  const t = readTokenFromReq(req);
  if (!t || t.role !== 'customer' || (await isTokenRevoked(t.jti))) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  const found = findById('users', t.sub);
  const user = found && found.active !== false ? found : null;
  if (!user) return res.status(401).json({ error: 'Please log in to continue.' });
  req.user = user;
  req.auth = t;
  next();
}

export const publicUser = (u) => {
  if (!u) return null;
  const { passwordHash, ...rest } = u;
  return rest;
};

// ---------- Workspace (team) access ----------
// Workspace screens are for the business's own team only. A person gets in when:
//  - they signed in with an owner/admin account (admins collection), or
//  - their app account email matches an active member on the Team page.
export const WORKSPACE_ROLES = ['Owner', 'Admin', 'Manager', 'Sales', 'Designer', 'Production'];
const MANAGER_ROLES = new Set(['Owner', 'Admin', 'Manager']);
const roleName = (r) => {
  const x = String(r || '').trim().toLowerCase().replace(/^production.*/, 'production');
  return WORKSPACE_ROLES.find((n) => n.toLowerCase() === x) || 'Sales';
};

export function staffForToken(t) {
  if (!t) return null;
  if (t.role === 'staff') {
    const a = col('admins').find((x) => x.id === t.sub && x.active !== false);
    return a ? { id: a.id, name: a.name, email: a.email, role: a.role === 'owner' ? 'Owner' : roleName(a.role), kind: 'admin' } : null;
  }
  if (t.role === 'customer') {
    const u = findById('users', t.sub);
    if (!u || u.active === false) return null;
    return staffForEmail(u.email, u);
  }
  return null;
}

export function staffForEmail(email, user = null) {
  const e = String(email || '').toLowerCase();
  // Anyone can type a team member's email when signing up. New accounts must prove it is theirs first
  // (emailed code, or the owner's approval). Accounts from before this check have no flag and keep working.
  if (!e || user?.emailVerified === false) return null;
  const a = col('admins').find((x) => String(x.email || '').toLowerCase() === e && x.active !== false);
  if (a) return { id: user?.id || a.id, name: user?.name || a.name, email: e, role: a.role === 'owner' ? 'Owner' : roleName(a.role), kind: user ? 'user' : 'admin' };
  const m = col('team').find((x) => String(x.email || '').toLowerCase() === e && x.active !== false);
  if (m) return { id: user?.id || m.id, name: user?.name || m.name, email: e, role: roleName(m.role), teamId: m.id, kind: 'user' };
  return null;
}

/** The email belongs to the team, whether or not this account has proved it. */
export const isTeamEmail = (email) => !!staffForEmail(email);

export const canSeeCosts = (staff) => !!staff && MANAGER_ROLES.has(staff.role);

/** Who a live connection belongs to: the same checks as an API call, or null. */
export async function identifyToken(token) {
  const t = verifyJwt(token);
  if (!t || (await isTokenRevoked(t.jti))) return null;
  const staff = staffForToken(t);
  const user = t.role === 'customer' ? findById('users', t.sub) : null;
  return staff || (user && user.active !== false) ? { role: t.role, sub: t.sub, staff: !!staff, limited: isLimited(staff) } : null;
}

export async function requireStaff(req, res, next) {
  const t = readTokenFromReq(req);
  if (!t || (await isTokenRevoked(t.jti))) return res.status(401).json({ error: 'Please log in with your team account.' });
  const staff = staffForToken(t);
  if (!staff) {
    const u = t.role === 'customer' ? findById('users', t.sub) : null;
    if (u && u.active !== false && isTeamEmail(u.email)) {
      return res.status(403).json({ error: 'Please confirm this email is yours: log out, log in again, and enter the code we email you. The owner can also approve you on the Team page.', needsEmailCheck: true });
    }
    return res.status(403).json({ error: 'This account is not on the team. Ask the owner to add your email on the Team page.' });
  }
  req.staff = staff;
  if (t.role === 'customer') {
    const u = findById('users', t.sub);
    if (u) req.user = u;
  }
  // Designers and the production floor only open their own screens, and never see prices.
  if (isLimited(staff)) {
    if (!mayOpen(staff, req.method, req.originalUrl)) return res.status(403).json({ error: `This screen isn't part of the ${staff.role === 'Production' ? 'production floor' : 'designer'} role. Ask the owner if you need it.` });
    const send = res.json.bind(res);
    res.json = (body) => send(res.statusCode < 400 ? hideFor(staff, body) : body);
  }
  next();
}

// Suppliers, supplier prices and purchase orders: owners, admins and managers only.
export function requireManager(req, res, next) {
  if (!canSeeCosts(req.staff)) return res.status(403).json({ error: 'Only owners, admins and managers can see suppliers and purchase prices.' });
  next();
}

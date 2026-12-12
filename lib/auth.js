import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { col, findById } from './db.js';
import { isTokenRevoked, revokeTokenId } from './infra/redisClient.js';

function getJwtSecret() {
  const s = process.env.JWT_SECRET;
  if (!s && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production.');
  }
  return s || 'koncept-app-dev-only-key';
}

export const signToken = (payload, expiresIn = '30d') =>
  jwt.sign({ jti: crypto.randomUUID(), ...payload }, getJwtSecret(), { expiresIn });

export function verifyJwt(token) {
  if (!token) return null;
  try {
    return jwt.verify(token, getJwtSecret());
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
export const WORKSPACE_ROLES = ['Owner', 'Admin', 'Manager', 'Sales', 'Designer'];
const MANAGER_ROLES = new Set(['Owner', 'Admin', 'Manager']);
const roleName = (r) => {
  const x = String(r || '').trim().toLowerCase();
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
  if (!e) return null;
  const a = col('admins').find((x) => String(x.email || '').toLowerCase() === e && x.active !== false);
  if (a) return { id: user?.id || a.id, name: user?.name || a.name, email: e, role: a.role === 'owner' ? 'Owner' : roleName(a.role), kind: user ? 'user' : 'admin' };
  const m = col('team').find((x) => String(x.email || '').toLowerCase() === e && x.active !== false);
  if (m) return { id: user?.id || m.id, name: user?.name || m.name, email: e, role: roleName(m.role), teamId: m.id, kind: 'user' };
  return null;
}

export const canSeeCosts = (staff) => !!staff && MANAGER_ROLES.has(staff.role);

export async function requireStaff(req, res, next) {
  const t = readTokenFromReq(req);
  if (!t || (await isTokenRevoked(t.jti))) return res.status(401).json({ error: 'Please log in with your team account.' });
  const staff = staffForToken(t);
  if (!staff) return res.status(403).json({ error: 'This account is not on the team. Ask the owner to add your email on the Team page.' });
  req.staff = staff;
  if (t.role === 'customer') {
    const u = findById('users', t.sub);
    if (u) req.user = u;
  }
  next();
}

// Suppliers, supplier prices and purchase orders: owners, admins and managers only.
export function requireManager(req, res, next) {
  if (!canSeeCosts(req.staff)) return res.status(403).json({ error: 'Only owners, admins and managers can see suppliers and purchase prices.' });
  next();
}

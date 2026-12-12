import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { col, insert, update, findById, code } from '../lib/db.js';
import { signToken, requireUser, publicUser, revokeRequestToken, readTokenFromReq, staffForToken, staffForEmail } from '../lib/auth.js';
import { isTokenRevoked } from '../lib/infra/redisClient.js';
import { rateLimit } from '../lib/rateLimit.js';

const r = Router();
const clean = (s) => (typeof s === 'string' ? s.trim() : '');
const limiter = rateLimit({ tier: 'auth', windowMs: 15 * 60e3, max: 25, banAfterHits: 55, banSeconds: 900 });

// Adds the person's team role (if any) so the app knows whether to open the workspace.
const withRole = (u) => {
  const pub = publicUser(u);
  const staff = staffForEmail(u.email, u);
  return { ...pub, workspaceRole: staff?.role || null };
};
const adminUser = (a) => ({ id: a.id, name: a.name, email: a.email, accountType: 'staff', wishlist: [], addresses: [], workspaceRole: a.role === 'owner' ? 'Owner' : (staffForEmail(a.email)?.role || 'Admin') });

const findLogin = (id) => {
  const v = clean(id).toLowerCase();
  return col('users').find((u) => u.email === v || (u.loginId && u.loginId.toLowerCase() === v));
};

r.post('/register', limiter, (req, res) => {
  const name = clean(req.body.name);
  const email = clean(req.body.email).toLowerCase();
  const phone = clean(req.body.phone);
  const password = req.body.password || '';
  const accountType = req.body.accountType === 'business' ? 'business' : 'personal';
  if (!name || !email || password.length < 6) return res.status(400).json({ error: 'Name, email and a 6+ character password are required.' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (phone && !/^[+\d\s-]{10,15}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid phone number.' });
  if (findLogin(email)) return res.status(409).json({ error: 'An account with this email already exists. Try logging in.' });
  const company = clean(req.body.company);
  if (accountType === 'business' && !company) return res.status(400).json({ error: 'Company name is required for business accounts.' });
  const user = insert('users', {
    name, email, phone, accountType,
    company: accountType === 'business' ? company : '',
    gstin: accountType === 'business' ? clean(req.body.gstin).toUpperCase() : '',
    addresses: [], wishlist: [], tags: [], active: true,
    passwordHash: bcrypt.hashSync(password, 10),
  });
  if (accountType === 'business') {
    insert('leads', { name, company, email, phone, source: 'Business signup (App)', stage: 'new', value: 0, userId: user.id, tags: [] });
  }
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: withRole(user) });
});

r.post('/login', limiter, (req, res) => {
  const user = findLogin(req.body.email || req.body.loginId);
  if (!user) {
    // Owner / admin accounts (same as the admin panel) can open the workspace too.
    const id = clean(req.body.email || req.body.loginId).toLowerCase();
    const a = col('admins').find((x) => String(x.email || '').toLowerCase() === id);
    if (a && a.passwordHash && bcrypt.compareSync(req.body.password || '', a.passwordHash)) {
      if (a.active === false) return res.status(403).json({ error: 'This account is disabled.' });
      return res.json({ token: signToken({ sub: a.id, role: 'staff' }), user: adminUser(a) });
    }
    return res.status(401).json({ error: 'Incorrect email / login ID or password.' });
  }
  if (!bcrypt.compareSync(req.body.password || '', user.passwordHash)) return res.status(401).json({ error: 'Incorrect email / login ID or password.' });
  if (user.active === false) return res.status(403).json({ error: 'This account is disabled. Please contact us.' });
  update('users', user.id, { lastLoginAt: new Date().toISOString() });
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: withRole(user) });
});

r.get('/me', async (req, res) => {
  const t = readTokenFromReq(req);
  if (t?.role === 'staff') {
    if (await isTokenRevoked(t.jti)) return res.status(401).json({ error: 'Please log in to continue.' });
    const staff = staffForToken(t);
    const a = staff && col('admins').find((x) => x.id === t.sub);
    return a ? res.json({ user: adminUser(a) }) : res.status(401).json({ error: 'Please log in to continue.' });
  }
  return requireUser(req, res, () => res.json({ user: withRole(req.user) }));
});

r.post('/logout', async (req, res) => {
  await revokeRequestToken(req);
  res.json({ ok: true });
});

r.put('/me', requireUser, (req, res) => {
  const patch = {};
  for (const k of ['name', 'phone', 'company', 'gstin']) if (k in req.body) patch[k] = clean(req.body[k]);
  if (patch.gstin) patch.gstin = patch.gstin.toUpperCase();
  if (req.user.accountType !== 'reseller' && ['business', 'personal'].includes(req.body.accountType)) {
    if (req.body.accountType === 'business' && !(patch.company || req.user.company)) return res.status(400).json({ error: 'Add your company name first.' });
    patch.accountType = req.body.accountType;
  }
  if (Array.isArray(req.body.addresses)) {
    patch.addresses = req.body.addresses.slice(0, 10).map((a) => ({
      id: a.id || code('AD'), label: clean(a.label) || 'Address', name: clean(a.name), phone: clean(a.phone), email: clean(a.email),
      line1: clean(a.line1), line2: clean(a.line2), city: clean(a.city), state: clean(a.state), pincode: clean(a.pincode),
    }));
  }
  res.json({ user: withRole(update('users', req.user.id, patch)) });
});

r.post('/wishlist/:productId', requireUser, (req, res) => {
  const list = new Set(req.user.wishlist || []);
  list.has(req.params.productId) ? list.delete(req.params.productId) : list.add(req.params.productId);
  update('users', req.user.id, { wishlist: [...list] });
  res.json([...list]);
});

export default r;

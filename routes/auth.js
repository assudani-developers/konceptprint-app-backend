import crypto from 'crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { col, insert, update, remove, findById, code, getSettings } from '../lib/db.js';
import { signToken, requireUser, publicUser, revokeRequestToken, readTokenFromReq, staffForToken, staffForEmail, isTeamEmail } from '../lib/auth.js';
import { isTokenRevoked } from '../lib/infra/redisClient.js';
import { rateLimit } from '../lib/rateLimit.js';
import { send2faCodeEmail, sendEmail } from '../lib/mailer.js';

const r = Router();
const clean = (s) => (typeof s === 'string' ? s.trim() : '');
const limiter = rateLimit({ tier: 'auth', windowMs: 15 * 60e3, max: 25, banAfterHits: 55, banSeconds: 900 });
const otpLimiter = rateLimit({ tier: 'otp', windowMs: 15 * 60e3, max: 30, banAfterHits: 60, banSeconds: 900 });

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');
const otpEqual = (a, b) => {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};
const sameEmail = (a, b) => !!a && String(a).toLowerCase() === String(b || '').toLowerCase();
const maskEmail = (email) => {
  const [u, d] = String(email || '').split('@');
  if (!d) return email || '';
  return `${u.slice(0, 2)}${u.length > 2 ? '•••' : ''}@${d}`;
};

// Adds the person's team role (if any) so the app knows whether to open the workspace.
const withRole = (u) => {
  const pub = publicUser(u);
  const staff = staffForEmail(u.email, u);
  return { ...pub, twoFactorEnabled: !!u.twoFactorEnabled, workspaceRole: staff?.role || null };
};
const adminUser = (a) => ({
  id: a.id,
  name: a.name,
  loginId: a.loginId || '',
  email: a.email,
  accountType: 'staff',
  wishlist: [],
  addresses: [],
  twoFactorEnabled: !!a.twoFactorEnabled,
  workspaceRole: a.role === 'owner' ? 'Owner' : (staffForEmail(a.email)?.role || 'Admin'),
});

const findLogin = (id) => {
  const v = clean(id).toLowerCase();
  return col('users').find((u) => String(u.email || '').toLowerCase() === v || (u.loginId && String(u.loginId).toLowerCase() === v));
};

const findAdminLogin = (id) => {
  const v = clean(id).toLowerCase();
  if (!v) return null;
  return col('admins').find((x) => String(x.email || '').toLowerCase() === v || (x.loginId && String(x.loginId).toLowerCase() === v));
};

const RESET_COOLDOWN_MS = Number(process.env.RESET_COOLDOWN_MS ?? (process.env.NODE_ENV === 'test' ? 1000 : 120_000));
const RESET_HOURLY_MAX = Number(process.env.RESET_HOURLY_MAX ?? (process.env.NODE_ENV === 'test' ? 10 : 3));
const RESEND_2FA_COOLDOWN_MS = Number(process.env.RESEND_2FA_COOLDOWN_MS ?? (process.env.NODE_ENV === 'test' ? 1000 : 45_000));
const resetSendHistory = new Map();

async function start2faChallenge({ actorType, actor }) {
  const otp = String(crypto.randomInt(100000, 1000000));
  const challengeToken = crypto.randomBytes(20).toString('hex');
  const now = Date.now();
  const expiresAt = now + 10 * 60e3;
  // Prune expired challenges
  for (const row of [...col('resets')]) {
    if (row.kind === '2fa' && row.expiresAt < now) remove('resets', row.id);
  }
  insert('resets', {
    kind: '2fa',
    challengeToken,
    actorType,
    actorId: actor.id,
    email: actor.email,
    otpHash: hashOtp(otp),
    attempts: 0,
    createdAt: now,
    lastSentAt: now,
    expiresAt,
  });
  const mailRes = await send2faCodeEmail({ to: actor.email, name: actor.name, code: otp });
  return {
    requires2fa: true,
    challengeToken,
    emailMasked: maskEmail(actor.email),
    expiresInSec: 600,
    mailDelivered: !!mailRes.delivered,
    ...(process.env.NODE_ENV === 'test' ? { testOtp: otp } : {}),
  };
}

r.post('/register', limiter, async (req, res) => {
  const name = clean(req.body.name);
  const email = clean(req.body.email).toLowerCase();
  const phone = clean(req.body.phone);
  const password = req.body.password || '';
  const accountType = req.body.accountType === 'business' ? 'business' : 'personal';
  if (!name || !email || password.length < 6) return res.status(400).json({ error: 'Name, email and a 6+ character password are required.' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (phone && !/^[+\d\s-]{10,15}$/.test(phone)) return res.status(400).json({ error: 'Please enter a valid phone number.' });
  if (findLogin(email) || findAdminLogin(email)) return res.status(409).json({ error: 'An account with this email already exists. Try logging in.' });
  const company = clean(req.body.company);
  if (accountType === 'business' && !company) return res.status(400).json({ error: 'Company name is required for business accounts.' });
  const user = insert('users', {
    name, email, phone, accountType,
    company: accountType === 'business' ? company : '',
    gstin: accountType === 'business' ? clean(req.body.gstin).toUpperCase() : '',
    addresses: [], wishlist: [], tags: [], active: true,
    twoFactorEnabled: req.body.twoFactorEnabled === true,
    emailVerified: false,
    passwordHash: bcrypt.hashSync(password, 10),
  });
  if (accountType === 'business') {
    insert('leads', { name, company, email, phone, source: 'Business signup (App)', stage: 'new', value: 0, userId: user.id, tags: [] });
  }
  // Team members enter an emailed code once; the workspace opens after that.
  const check = isTeamEmail(email) ? await start2faChallenge({ actorType: 'user', actor: user }) : null;
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: withRole(user), ...(check?.mailDelivered || check?.testOtp ? check : {}) });
});

r.post('/login', limiter, async (req, res) => {
  const id = clean(req.body.email || req.body.loginId).toLowerCase();
  const pw = req.body.password || '';
  const user = findLogin(id);
  const s = getSettings();

  if (!user) {
    const a = findAdminLogin(id);
    if (a && a.passwordHash && bcrypt.compareSync(pw, a.passwordHash)) {
      if (a.active === false) return res.status(403).json({ error: 'This account is disabled.' });
      if (a.twoFactorEnabled === true || (s.requireTwoFactor === true && a.twoFactorEnabled !== false && !!a.email)) {
        return res.json(await start2faChallenge({ actorType: 'admin', actor: a }));
      }
      return res.json({ token: signToken({ sub: a.id, role: 'staff' }), user: adminUser(a) });
    }
    return res.status(401).json({ error: 'Incorrect email / login ID or password.' });
  }

  if (!bcrypt.compareSync(pw, user.passwordHash)) return res.status(401).json({ error: 'Incorrect email / login ID or password.' });
  if (user.active === false) return res.status(403).json({ error: 'This account is disabled. Please contact us.' });

  const needs2fa = user.twoFactorEnabled === true || (s.requireTwoFactor === true && user.twoFactorEnabled !== false && !!user.email);
  if (needs2fa) {
    return res.json(await start2faChallenge({ actorType: 'user', actor: user }));
  }
  if (user.emailVerified === false && isTeamEmail(user.email)) {
    const check = await start2faChallenge({ actorType: 'user', actor: user });
    // Without working email they still get in as a customer, and the owner can approve them on the Team page.
    if (check.mailDelivered || check.testOtp) return res.json(check);
  }

  update('users', user.id, { lastLoginAt: new Date().toISOString() });
  res.json({ token: signToken({ sub: user.id, role: 'customer' }), user: withRole(user) });
});

r.post('/verify-2fa', otpLimiter, (req, res) => {
  const challengeToken = clean(req.body.challengeToken);
  const otp = clean(req.body.code || req.body.otp).replace(/\s+/g, '');
  if (!challengeToken || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ error: 'Enter the 6-digit verification code sent to your email.' });
  }
  const ch = col('resets').find((x) => x.kind === '2fa' && x.challengeToken === challengeToken);
  if (!ch || ch.expiresAt < Date.now()) {
    if (ch) remove('resets', ch.id);
    return res.status(400).json({ error: 'Verification code expired. Please sign in again.' });
  }
  if ((ch.attempts || 0) >= 5) {
    remove('resets', ch.id);
    return res.status(429).json({ error: 'Too many invalid attempts. Please sign in again.' });
  }
  if (!otpEqual(hashOtp(otp), ch.otpHash)) {
    update('resets', ch.id, { attempts: (ch.attempts || 0) + 1 });
    return res.status(401).json({ error: 'Invalid verification code.' });
  }
  remove('resets', ch.id);

  if (ch.actorType === 'admin') {
    const a = col('admins').find((x) => x.id === ch.actorId && x.active !== false);
    if (!a) return res.status(403).json({ error: 'Account unavailable.' });
    return res.json({ token: signToken({ sub: a.id, role: 'staff' }), user: adminUser(a) });
  }
  const u = findById('users', ch.actorId);
  if (!u || u.active === false) return res.status(403).json({ error: 'Account unavailable.' });
  update('users', u.id, { lastLoginAt: new Date().toISOString(), ...(sameEmail(ch.email, u.email) ? { emailVerified: true } : {}) });
  res.json({ token: signToken({ sub: u.id, role: 'customer' }), user: withRole(u) });
});

r.post('/resend-2fa', otpLimiter, async (req, res) => {
  const challengeToken = clean(req.body.challengeToken);
  const ch = col('resets').find((x) => x.kind === '2fa' && x.challengeToken === challengeToken);
  if (!ch) return res.status(404).json({ error: 'Session expired. Please sign in again.' });
  const now = Date.now();
  const lastSent = Number(ch.lastSentAt || ch.createdAt || 0);
  if (RESEND_2FA_COOLDOWN_MS > 0 && lastSent && now - lastSent < RESEND_2FA_COOLDOWN_MS) {
    const retryAfterSec = Math.max(1, Math.ceil((RESEND_2FA_COOLDOWN_MS - (now - lastSent)) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      error: `Verification code already sent. Please wait ${retryAfterSec}s before requesting another code.`,
      retryAfterSec,
    });
  }
  const otp = String(crypto.randomInt(100000, 1000000));
  update('resets', ch.id, { otpHash: hashOtp(otp), attempts: 0, lastSentAt: now, expiresAt: now + 10 * 60e3 });
  const actor = ch.actorType === 'admin' ? col('admins').find((x) => x.id === ch.actorId) : findById('users', ch.actorId);
  const mailRes = await send2faCodeEmail({ to: ch.email, name: actor?.name || '', code: otp });
  res.json({
    ok: true,
    emailMasked: maskEmail(ch.email),
    mailDelivered: !!mailRes.delivered,
    ...(process.env.NODE_ENV === 'test' ? { testOtp: otp } : {}),
  });
});

r.put('/2fa', async (req, res) => {
  const t = readTokenFromReq(req);
  if (!t || (await isTokenRevoked(t.jti))) return res.status(401).json({ error: 'Please log in to continue.' });
  const enabled = !!req.body.enabled;
  if (t.role === 'staff') {
    const a = col('admins').find((x) => x.id === t.sub && x.active !== false);
    if (!a) return res.status(401).json({ error: 'Please log in to continue.' });
    a.twoFactorEnabled = enabled;
    const upd = update('admins', a.id, { twoFactorEnabled: enabled }) || a;
    return res.json({ ok: true, twoFactorEnabled: enabled, user: adminUser(upd) });
  }
  const u = findById('users', t.sub);
  if (!u || u.active === false) return res.status(401).json({ error: 'Please log in to continue.' });
  const upd = update('users', u.id, { twoFactorEnabled: enabled });
  return res.json({ ok: true, twoFactorEnabled: enabled, user: withRole(upd) });
});

r.put('/credentials', async (req, res) => {
  const t = readTokenFromReq(req);
  if (!t || (await isTokenRevoked(t.jti))) return res.status(401).json({ error: 'Please log in to continue.' });

  const currentPassword = typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
  const isAdmin = t.role === 'staff';
  const actor = isAdmin
    ? col('admins').find((x) => x.id === t.sub && x.active !== false)
    : findById('users', t.sub);
  if (!actor || (!isAdmin && actor.active === false)) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  if (!currentPassword || !bcrypt.compareSync(currentPassword, actor.passwordHash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }

  const patch = { credentialsEdited: true, updatedAt: new Date().toISOString() };
  if ('name' in req.body) {
    const name = clean(req.body.name);
    if (!name) return res.status(400).json({ error: 'Name cannot be empty.' });
    patch.name = name;
  }

  const allActors = [...col('admins'), ...col('users')].filter((x) => x.id !== actor.id);

  if ('loginId' in req.body) {
    const loginId = clean(req.body.loginId).toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(loginId)) {
      return res.status(400).json({ error: 'Login ID must be 3-40 characters (letters, numbers, ., _, -).' });
    }
    const taken = allActors.some((x) =>
      String(x.loginId || '').toLowerCase() === loginId || String(x.email || '').toLowerCase() === loginId,
    );
    if (taken) return res.status(409).json({ error: 'This Login ID is already in use.' });
    patch.loginId = loginId;
  }

  const oldEmail = String(actor.email || '').toLowerCase();
  if ('email' in req.body) {
    const email = clean(req.body.email).toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    const taken = allActors.some((x) =>
      String(x.email || '').toLowerCase() === email || String(x.loginId || '').toLowerCase() === email,
    );
    if (taken) return res.status(409).json({ error: 'This email is already in use.' });
    patch.email = email;
  }

  if (typeof req.body.newPassword === 'string' && req.body.newPassword.length > 0) {
    if (req.body.newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }
    patch.passwordHash = bcrypt.hashSync(req.body.newPassword, 10);
  }

  if (isAdmin) {
    const upd = update('admins', actor.id, patch) || { ...actor, ...patch };
    if (patch.email || patch.name) {
      for (const m of col('team')) {
        if (String(m.email || '').toLowerCase() === oldEmail) {
          update('team', m.id, {
            ...(patch.email ? { email: patch.email } : {}),
            ...(patch.name ? { name: patch.name } : {}),
          });
        }
      }
    }
    return res.json({ ok: true, user: adminUser(upd), token: signToken({ sub: actor.id, role: 'staff' }) });
  }

  if (patch.email && !sameEmail(patch.email, oldEmail)) patch.emailVerified = false;
  const upd = update('users', actor.id, patch);
  // A new password logs out the other devices; this one gets a fresh login.
  return res.json({ ok: true, user: withRole(upd), token: signToken({ sub: actor.id, role: 'customer' }) });
});

r.post('/forgot-password', otpLimiter, async (req, res) => {
  const id = clean(req.body.email || req.body.loginId).toLowerCase();
  if (!id || (id.includes('@') ? !/^\S+@\S+\.\S+$/.test(id) : !/^[a-z0-9._-]{3,64}$/.test(id))) {
    return res.status(400).json({ error: 'Enter a valid email address or Login ID.' });
  }
  const u = findLogin(id);
  const a = !u ? findAdminLogin(id) : null;
  const actor = u || a;
  const targetEmail = String(actor?.email || id).toLowerCase();
  let mailDelivered = false;
  let testOtp;
  if (actor && /^\S+@\S+\.\S+$/.test(targetEmail)) {
    const now = Date.now();
    const actorLoginId = String(actor.loginId || '').toLowerCase();
    const matchesActor = (x) =>
      x.kind === 'reset' &&
      (x.actorId === actor.id ||
        String(x.email || '').toLowerCase() === targetEmail ||
        (actorLoginId && String(x.loginId || '').toLowerCase() === actorLoginId));

    // Prune expired reset rows across the table, and inspect any active row for this user.
    const activeRows = [];
    for (const row of [...col('resets')]) {
      if (row.kind !== 'reset') continue;
      if (Number(row.expiresAt || 0) < now) {
        remove('resets', row.id);
      } else if (matchesActor(row)) {
        activeRows.push(row);
      }
    }
    activeRows.sort((x, y) => Number(y.createdAt || y.expiresAt || 0) - Number(x.createdAt || x.expiresAt || 0));
    const latestActive = activeRows[0];
    const latestSentAt = Number(latestActive?.createdAt || (latestActive?.expiresAt ? latestActive.expiresAt - 15 * 60e3 : 0));
    if (latestActive && RESET_COOLDOWN_MS > 0 && latestSentAt > 0 && now - latestSentAt < RESET_COOLDOWN_MS) {
      const retryAfterSec = Math.max(1, Math.ceil((RESET_COOLDOWN_MS - (now - latestSentAt)) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `Reset code already sent. Please check your inbox or wait ${retryAfterSec}s before requesting another code.`,
        retryAfterSec,
      });
    }

    const hourAgo = now - 60 * 60e3;
    const recentSends = (resetSendHistory.get(actor.id) || []).filter((ts) => ts > hourAgo);
    if (recentSends.length >= RESET_HOURLY_MAX) {
      const retryAfterSec = Math.max(60, Math.ceil((recentSends[0] + 60 * 60e3 - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'Too many password reset requests for this account. Please use the latest code in your inbox or try again later.',
        retryAfterSec,
      });
    }

    // Replace any older active reset rows so only the newest OTP can ever be validated.
    for (const old of activeRows) remove('resets', old.id);

    const otp = String(crypto.randomInt(100000, 1000000));
    insert('resets', {
      kind: 'reset',
      email: targetEmail,
      loginId: actor.loginId || '',
      actorType: u ? 'user' : 'admin',
      actorId: actor.id,
      otpHash: hashOtp(otp),
      attempts: 0,
      createdAt: now,
      expiresAt: now + 15 * 60e3,
    });
    recentSends.push(now);
    resetSendHistory.set(actor.id, recentSends);

    const m = await sendEmail({
      to: targetEmail,
      subject: `${otp} — FlowKase password reset`,
      text: `Use code ${otp} within 15 minutes to reset your FlowKase password.`,
    });
    mailDelivered = !!m.delivered;
    if (process.env.NODE_ENV === 'test') testOtp = otp;
  }
  res.json({
    ok: true,
    emailMasked: actor?.email ? maskEmail(actor.email) : undefined,
    message: 'If an account matches this email or Login ID, a 6-digit reset code has been sent.',
    mailDelivered,
    ...(testOtp ? { testOtp } : {}),
  });
});

r.post('/reset-password', otpLimiter, (req, res) => {
  const id = clean(req.body.email || req.body.loginId).toLowerCase();
  const otp = clean(req.body.code || req.body.otp).replace(/\s+/g, '');
  const pw = req.body.password || '';
  if (!id || !/^\d{6}$/.test(otp) || pw.length < 6) return res.status(400).json({ error: 'Email or Login ID, 6-digit code, and 6+ char password are required.' });
  const now = Date.now();
  const matches = col('resets')
    .filter((x) => x.kind === 'reset' && (String(x.email || '').toLowerCase() === id || (x.loginId && String(x.loginId).toLowerCase() === id)))
    .sort((a, b) => Number(b.createdAt || b.expiresAt || 0) - Number(a.createdAt || a.expiresAt || 0));
  const row = matches[0];
  if (!row || row.expiresAt < now || (row.attempts || 0) >= 5) {
    for (const stale of matches) remove('resets', stale.id);
    return res.status(400).json({ error: 'Reset code expired or invalid. Request a new code.' });
  }
  if (!otpEqual(hashOtp(otp), row.otpHash)) {
    update('resets', row.id, { attempts: (row.attempts || 0) + 1 });
    return res.status(401).json({ error: 'Invalid reset code.' });
  }
  for (const x of [...col('resets')]) {
    if (x.kind === 'reset' && (x.actorId === row.actorId || String(x.email || '').toLowerCase() === String(row.email || '').toLowerCase())) {
      remove('resets', x.id);
    }
  }
  resetSendHistory.delete(row.actorId);
  const hash = bcrypt.hashSync(pw, 10);
  if (row.actorType === 'admin') update('admins', row.actorId, { passwordHash: hash });
  else update('users', row.actorId, { passwordHash: hash, ...(sameEmail(row.email, findById('users', row.actorId)?.email) ? { emailVerified: true } : {}) });
  res.json({ ok: true });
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
  if (['business', 'personal'].includes(req.user.accountType || 'personal') && ['business', 'personal'].includes(req.body.accountType)) {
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

// ---------- Cart synced per account ----------
// The cart follows the login, so the same account sees the same cart on web, Android and iPhone.
// Works for shopper accounts (users) and team/owner logins (admins).
async function cartOwner(req) {
  const t = readTokenFromReq(req);
  if (!t || (await isTokenRevoked(t.jti))) return null;
  if (t.role === 'staff') {
    const a = staffForToken(t) && col('admins').find((x) => x.id === t.sub);
    return a ? { coll: 'admins', rec: a } : null;
  }
  if (t.role === 'customer') {
    const u = findById('users', t.sub);
    return u && u.active !== false ? { coll: 'users', rec: u } : null;
  }
  return null;
}

const plainObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
function cleanCart(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 100).flatMap((l) => {
    const productId = String(l?.productId ?? '').trim().slice(0, 100);
    const qty = Math.floor(Number(l?.qty));
    if (!productId || !Number.isFinite(qty) || qty < 1) return [];
    const selections = Object.fromEntries(
      Object.entries(plainObj(l.selections) || {}).slice(0, 50).map(([k, v]) => [String(k).slice(0, 100), String(v ?? '').slice(0, 300)]),
    );
    const rawSizes = plainObj(l.sizes);
    const sizes = rawSizes
      ? Object.fromEntries(Object.entries(rawSizes).slice(0, 50).map(([k, v]) => [String(k).slice(0, 50), Math.max(0, Math.floor(Number(v) || 0))]))
      : null;
    const artwork = plainObj(l.artwork) || { type: 'later' };
    return [{ productId, qty: Math.min(qty, 1000000), mode: String(l.mode || 'print').slice(0, 30), selections, sizes, artwork }];
  });
}

r.get('/cart', async (req, res) => {
  const owner = await cartOwner(req);
  if (!owner) return res.status(401).json({ error: 'Please log in to continue.' });
  res.json({ cart: Array.isArray(owner.rec.cart) ? owner.rec.cart : [], cartUpdatedAt: owner.rec.cartUpdatedAt || null });
});

r.put('/cart', async (req, res) => {
  const owner = await cartOwner(req);
  if (!owner) return res.status(401).json({ error: 'Please log in to continue.' });
  if (JSON.stringify(req.body?.cart ?? []).length > 500000) return res.status(413).json({ error: 'Cart is too large.' });
  const cart = cleanCart(req.body?.cart);
  const cartUpdatedAt = new Date().toISOString();
  update(owner.coll, owner.rec.id, { cart, cartUpdatedAt });
  res.json({ cart, cartUpdatedAt });
});

function anonymizeUserAccount(user) {
  const archivedAt = new Date().toISOString();
  const tombstoneEmail = `deleted-${user.id}@deleted.invalid`;
  update('users', user.id, {
    name: 'Deleted User',
    email: tombstoneEmail,
    loginId: '',
    phone: '',
    company: '',
    gstin: '',
    addresses: [],
    wishlist: [],
    cart: [],
    twoFactorEnabled: false,
    active: false,
    deletedAt: archivedAt,
  });
  for (const rRow of [...col('resets')]) {
    if (rRow.actorId === user.id) remove('resets', rRow.id);
  }
  return archivedAt;
}

r.get('/export-data', async (req, res, next) => {
  const t = readTokenFromReq(req);
  if (t?.role !== 'staff') return requireUser(req, res, next);
  if (await isTokenRevoked(t.jti)) return res.status(401).json({ error: 'Please log in to continue.' });
  const a = staffForToken(t) && col('admins').find((x) => x.id === t.sub);
  if (!a) return res.status(401).json({ error: 'Please log in to continue.' });
  return res.json({ exportedAt: new Date().toISOString(), profile: adminUser(a), orders: [] });
}, (req, res) => {
  const myOrders = col('orders')
    .filter((o) => o.userId === req.user.id || (o.address?.email && String(o.address.email).toLowerCase() === String(req.user.email || '').toLowerCase()))
    .map((o) => ({
      number: o.number,
      status: o.status,
      total: o.total,
      paymentStatus: o.paymentStatus,
      createdAt: o.createdAt,
      items: o.items,
    }));
  res.json({
    exportedAt: new Date().toISOString(),
    profile: withRole(req.user),
    orders: myOrders,
  });
});

async function handleDeleteAccount(req, res) {
  const t = readTokenFromReq(req);
  if (!t || (await isTokenRevoked(t.jti))) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  if (t.role === 'staff') {
    return res.status(403).json({ error: 'Workspace owner accounts cannot be self-deleted from the app. Transfer ownership or manage team members inside Settings.' });
  }
  const u = findById('users', t.sub);
  if (!u || u.active === false) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  const pw = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!pw || !u.passwordHash || !bcrypt.compareSync(pw, u.passwordHash)) {
    return res.status(401).json({ error: 'Enter your current password to confirm account deletion.' });
  }
  const deletedAt = anonymizeUserAccount(u);
  await revokeRequestToken(req);
  res.json({ ok: true, deleted: true, deletedAt });
}

r.post('/delete-account', handleDeleteAccount);
r.delete('/account', handleDeleteAccount);

r.post('/account-deletion-request', otpLimiter, async (req, res) => {
  const identifier = clean(req.body?.identifier || req.body?.email || req.body?.loginId).toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const reason = clean(req.body?.reason).slice(0, 300);

  if (!identifier || (identifier.includes('@') ? !/^\S+@\S+\.\S+$/.test(identifier) : !/^[a-z0-9._-]{3,64}$/.test(identifier))) {
    return res.status(400).json({ error: 'Enter a valid registered email address or Login ID.' });
  }

  const u = findLogin(identifier);
  if (u && u.active !== false && password && u.passwordHash && bcrypt.compareSync(password, u.passwordHash)) {
    const deletedAt = anonymizeUserAccount(u);
    insert('deletionRequests', {
      identifier,
      userId: u.id,
      reason,
      status: 'completed',
      completedAt: deletedAt,
    });
    return res.json({
      ok: true,
      deletedImmediately: true,
      message: 'Your account and personal data have been permanently deleted and anonymized.',
    });
  }

  const reqDoc = insert('deletionRequests', {
    identifier,
    userId: u?.id || null,
    reason,
    status: 'pending',
    requestedAt: new Date().toISOString(),
  });

  const target = getSettings().grievanceEmail || getSettings().email;
  if (target) {
    sendEmail({
      to: target,
      subject: `Account deletion request — ${identifier}`,
      text: `Account deletion request received.\nIdentifier: ${identifier}\nRequest ID: ${reqDoc.id}\nReason: ${reason || 'Not specified'}\nAction required: verify identity and complete deletion within 7 working days.`,
    }).catch(() => {});
  }

  res.json({
    ok: true,
    deletedImmediately: false,
    requestId: reqDoc.id,
    message: 'Your account deletion request has been submitted. Our privacy team will verify and process it within 7 working days.',
  });
});

export default r;

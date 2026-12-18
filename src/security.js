import { argon2, createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { TOTP, Secret } from 'otpauth';
import { User } from './db.js';
export { staffRoles } from './db.js';

const permissions = {
  staff: ['staff', 'enquiries', 'tenders', 'categories', 'depts', 'client-submit'],
  salesman: ['staff', 'client-submit'],
  admin: ['staff', 'enquiries', 'tenders', 'categories', 'depts', 'accounts', 'content', 'audit', 'settings', 'client-submit', 'client-review'],
  superadmin: ['staff', 'enquiries', 'tenders', 'categories', 'depts', 'accounts', 'content', 'audit', 'settings', 'client-submit', 'client-review'],
};
const staffProfiles = {
  staff: { home: '/staff', title: 'Staff workspace', dashboard: 'Staff dashboard', role: 'Staff' },
  salesman: { home: '/salesman', title: 'Salesman workspace', dashboard: 'Salesman dashboard', role: 'Salesman' },
  admin: { home: '/admin', title: 'Admin workspace', dashboard: 'Admin dashboard', role: 'Administrator' },
  superadmin: { home: '/super-admin', title: 'Super admin workspace', dashboard: 'Super admin dashboard', role: 'Super administrator' },
};
export function can(user, permission) {
  if (!permissions[user?.role]?.includes(permission)) return false;
  if (user.role === 'staff' && user.staffDuty && ['enquiries', 'tenders'].includes(permission)) {
    return user.staffDuty === permission;
  }
  return true;
}
export const isStaff = (user) => can(user, 'staff');
export const staffProfile = (user) => isStaff(user) ? staffProfiles[user.role] : undefined;
export const roleLabel = (role) => staffProfiles[role]?.role || 'Customer';
export const requiresMfa = (user, site) => Boolean(site?.mfaRequired || user?.mfaPersonalEnabled);
export const mfaUserFields = 'role verifiedAt suspendedAt sessionVersion mfaPersonalEnabled mfaStep +mfaSecret';

export function verifiedAuthenticatorStep(user, secret, code) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const authenticator = new TOTP({ secret: Secret.fromBase32(secret), period: 30, digits: 6 });
  const timestamp = Date.now();
  const delta = authenticator.validate({ token: code, window: 1, timestamp });
  if (delta === null) return null;
  const step = Math.floor(timestamp / 30_000) + delta;
  return step > (user.mfaStep ?? -1) ? step : null;
}

export const authenticatorFilter = (user, step) => ({
  _id: user._id, verifiedAt: { $ne: null }, suspendedAt: null, sessionVersion: user.sessionVersion,
  mfaSecret: user.mfaSecret ?? null, $or: [{ mfaStep: { $lt: step } }, { mfaStep: { $exists: false } }],
});

export const token = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
const safeEqual = (one, two) => one.length === two.length && timingSafeEqual(one, two);
export const equalText = (one, two) => typeof one === 'string' && typeof two === 'string'
  && safeEqual(Buffer.from(one), Buffer.from(two));

const argon = promisify(argon2);
const settings = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };
const dummySalt = Buffer.alloc(16);
export async function hashPassword(password) {
  const nonce = randomBytes(16);
  const result = await argon('argon2id', { ...settings, message: password, nonce });
  return ['argon2id', 'v1', nonce.toString('base64'), result.toString('base64')].join('$');
}
export async function verifyPassword(password, stored) {
  const [, version, salt, hash] = stored?.split('$') || [];
  const result = await argon('argon2id', { ...settings, message: password,
    nonce: version === 'v1' ? Buffer.from(salt, 'base64') : dummySalt });
  return version === 'v1' && safeEqual(result, Buffer.from(hash, 'base64'));
}

const key = (secret, purpose) => createHmac('sha256', secret).update(purpose).digest();
export function seal(value, secret, purpose) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret, purpose), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}
export function unseal(value, secret, purpose) {
  const buffer = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key(secret, purpose), buffer.subarray(0, 12));
  decipher.setAuthTag(buffer.subarray(12, 28));
  return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
}
export const unsubscribeSignature = (user, secret) => createHmac('sha256', secret).update(`unsubscribe:${user}`).digest('base64url');
export const objectId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);

export async function loadUser(req, res, next) {
  if (objectId(req.session.uid)) {
    const user = await User.findById(req.session.uid, 'name email role staffDuty alerts alertsConsentAt verifiedAt suspendedAt sessionVersion mfaPersonalEnabled +googleSubject').lean();
    if (user && !user.suspendedAt && user.verifiedAt && user.sessionVersion === req.session.version) {
      const { googleSubject, ...profile } = user;
      req.user = { ...profile, googleConnected: Boolean(googleSubject) };
    }
  }
  res.locals.user = req.user;
  res.locals.can = (permission) => can(req.user, permission);
  next();
}

export function csrf(req, res, next) {
  if (req.method === 'POST' && !equalText(req.session.csrf, req.body?._csrf)) {
    return res.status(403).page('message', { title: 'Form expired', message: 'Reload the page and submit the form again.' });
  }
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return req.method === 'GET' ? res.redirect('/login') : res.status(401).page('message', {
    title: 'Sign in required', message: 'Sign in to complete this action.',
  });
  next();
}
export const permit = (permission) => (req, res, next) => {
  if (!can(req.user, permission) || (requiresMfa(req.user, res.locals.site) && !req.session.mfa)) {
    return res.status(403).page('message', { title: 'Access denied', message: 'Your account does not have access to this page.' });
  }
  next();
};
export const rotateSession = (req) => new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
export const saveSession = (session) => new Promise((resolve, reject) => session.save((error) => error ? reject(error) : resolve()));
export const finishSession = async (req, user, mfa = false) => {
  await rotateSession(req);
  Object.assign(req.session, { uid: String(user._id), version: user.sessionVersion, mfa, authenticatedAt: Date.now() });
  await saveSession(req.session);
};

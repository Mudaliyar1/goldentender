import { argon2, createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { TOTP, Secret } from 'otpauth';
import { Audit, User, staffRoles } from './db.js';
import { attendanceSessionKey, recordAttendance } from './attendance-records.js';
export { staffRoles } from './db.js';

// Each management feature registers its permission, defaults and navigation in one place.
const operations = ['admin', 'staff'];
const administrators = ['admin'];
const feature = (key, label, description, href, { defaultRoles = [], section = 'Management', navLabel = label, extraLinks = [] } = {}) => ({
  key, label, description, defaultRoles, section, links: [{ label: navLabel, href }, ...extraLinks],
});
export const permissionGroups = [
  { title: 'Tender operations', features: [
    feature('tenders', 'Tender register', 'View, create, edit, publish and manage tender documents.', '/admin/tenders', { defaultRoles: operations, section: 'Tenders & Catalog', navLabel: 'Tenders', extraLinks: [{ label: 'Old tenders', href: '/admin/tenders?lifecycle=old', variant: 'old' }] }),
    feature('imports', 'Imports and exports', 'Import tender files and export tender records.', '/admin/imports', { defaultRoles: operations, section: 'Tenders & Catalog', navLabel: 'Imports' }),
    feature('depts', 'Departments', 'Manage tender departments added across tenders.', '/admin/depts', { defaultRoles: operations, section: 'Tenders & Catalog', navLabel: 'Depts' }),
    feature('categories', 'Categories', 'Manage tender categories and subcategories.', '/admin/categories', { defaultRoles: operations, section: 'Tenders & Catalog' }),
  ] },
  { title: 'Client and sales operations', features: [
    feature('enquiries', 'Enquiries', 'View, assign, update and manage contact and callback requests.', '/admin/enquiries', { defaultRoles: operations, section: 'Sales & Clients' }),
    feature('subscribers', 'Subscribers', 'View, filter, export, and email website tender update subscribers.', '/admin/subscribers', { defaultRoles: administrators, section: 'Sales & Clients' }),
    feature('client-submit', 'Manage clients', 'Submit and manage their own client onboarding requests.', '/staff/clients', { defaultRoles: [...operations, 'salesman'], section: 'Sales & Clients' }),
    feature('pricing-packages', 'Pricing & packages', 'View packages, select a plan and submit client details and payment proof from the workspace.', '/staff/pricing', { defaultRoles: [...operations, 'salesman'], section: 'Sales & Clients', navLabel: 'Pricing plans' }),
    feature('client-review', 'Client requests', 'Review and approve or reject client onboarding requests.', '/admin/client-requests', { defaultRoles: administrators, section: 'Sales & Clients' }),
    feature('salesmen', 'Salesmen', 'Create salesmen and view their activity.', '/admin/salesmen', { defaultRoles: administrators, section: 'Sales & Clients' }),
  ] },
  { title: 'Team and attendance', features: [
    feature('accounts', 'Accounts', 'View and manage client accounts.', '/admin/accounts', { defaultRoles: administrators, section: 'Team & Attendance' }),
    feature('team', 'Staff access', 'Manage eligible staff accounts within the role hierarchy.', '/admin/team', { defaultRoles: administrators, section: 'Team & Attendance' }),
    feature('attendance', 'Attendance management', 'View company attendance and employee work-hour records.', '/admin/attendance', { defaultRoles: administrators, section: 'Team & Attendance', navLabel: 'Employee attendance' }),
    feature('attendance-shifts', 'Shifts and lunch breaks', 'Create, edit and assign employee shifts and scheduled lunch breaks.', '/admin/attendance/shifts', { section: 'Team & Attendance' }),
    feature('attendance-settings', 'Attendance settings', 'Configure working days, holidays, work targets and the offline timeout.', '/admin/attendance/settings', { section: 'Team & Attendance' }),
  ] },
  { title: 'Website and content', features: [
    feature('content', 'Public content', 'Edit and publish general website content and FAQ.', '/admin/content', { defaultRoles: administrators, section: 'Website & Content' }),
    feature('explore', 'Explore opportunities', 'Customize homepage Explore Opportunities heading, cards, and scrollable rows.', '/admin/sections?tab=explore', { section: 'Website & Content', navLabel: 'Website sections' }),
    feature('services', 'Services page', 'Edit, reorder and publish website service cards.', '/admin/sections?tab=services', { section: 'Website & Content', navLabel: 'Website sections' }),
    feature('pricing', 'Pricing plans', 'Create, edit and publish Golden Tender packages and manual payment details.', '/admin/sections?tab=pricing', { section: 'Website & Content', navLabel: 'Website sections' }),
    feature('settings', 'Website settings', 'Manage branding, contact settings and maintenance.', '/admin/settings', { defaultRoles: administrators, section: 'Website & Content' }),
  ] },
  { title: 'System and storage', features: [
    feature('storage', 'Storage overview', 'View live database and Cloudinary media storage usage. Data cleanup and capacity changes require Super Admin access.', '/admin/storage', { section: 'System & Storage', navLabel: 'Storage' }),
    feature('audit', 'Audit history', 'View the administrative audit register.', '/admin/audit', { defaultRoles: administrators, section: 'System & Storage' }),
  ] },
];
const workspaceFeatures = permissionGroups.flatMap(group => group.features);
export const configurablePermissions = workspaceFeatures.map(feature => feature.key);

export function defaultFeaturePermissions(user) {
  const defaults = workspaceFeatures.filter(feature => user?.role === 'superadmin' || feature.defaultRoles.includes(user?.role)).map(feature => feature.key);
  if (user?.role !== 'staff' || !user.staffDuty) return defaults;
  return defaults.filter(permission => user.staffDuty === 'enquiries'
    ? !['tenders', 'imports'].includes(permission) : permission !== 'enquiries');
}

export function effectivePermissions(user) {
  if (['staff', 'admin'].includes(user?.role) && Array.isArray(user.featurePermissions)) {
    return configurablePermissions.filter(permission => user.featurePermissions.includes(permission));
  }
  return defaultFeaturePermissions(user);
}

export function delegatedPermissions(actor, role) {
  if (actor.role === 'superadmin' || !['staff', 'admin'].includes(role)) return undefined;
  const defaults = defaultFeaturePermissions({ role });
  const allowed = defaults.filter(permission => can(actor, permission));
  return allowed.length === defaults.length ? undefined : allowed;
}
const staffProfiles = {
  staff: { home: '/staff', title: 'Staff workspace', dashboard: 'Staff dashboard', role: 'Staff' },
  salesman: { home: '/salesman', title: 'Salesman workspace', dashboard: 'Salesman dashboard', role: 'Salesman' },
  admin: { home: '/admin', title: 'Admin workspace', dashboard: 'Admin dashboard', role: 'Administrator' },
  superadmin: { home: '/super-admin', title: 'Super admin workspace', dashboard: 'Super admin dashboard', role: 'Super administrator' },
};
export function can(user, permission) {
  if (!staffRoles.includes(user?.role)) return false;
  if (permission === 'staff') return true;
  return effectivePermissions(user).includes(permission);
}
export function workspaceNavigation(user, path = '', oldView = false) {
  const route = link => link.href.split('?')[0];
  const normalizedPath = ['/admin/explore', '/admin/services'].includes(path) ? '/admin/sections' : path;
  const matched = workspaceFeatures.flatMap(feature => feature.links.map(route))
    .filter(href => normalizedPath === href || normalizedPath.startsWith(href + '/')).sort((a, b) => b.length - a.length)[0];
  const visible = workspaceFeatures.filter(feature => can(user, feature.key));
  return [...new Set(workspaceFeatures.map(feature => feature.section))].map(section => {
    const seen = new Set();
    const links = visible.filter(feature => feature.section === section).flatMap(feature => feature.links)
      .filter(link => {
        const key = `${route(link)}:${link.variant || ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(link => ({
        ...link,
        active: route(link) === matched && (link.variant === 'old' ? oldView : !oldView || !visible.some(f => f.links.some(item => item.variant === 'old' && route(item) === route(link)))),
      }));
    return { title: section, links };
  }).filter(group => group.links.length);
}
export const isStaff = (user) => can(user, 'staff');
export const staffProfile = (user) => isStaff(user) ? staffProfiles[user.role] : undefined;
export const roleLabel = (role) => staffProfiles[role]?.role || 'Client';
export const requiresMfa = (user, site) => Boolean(site?.mfaRequired || user?.mfaPersonalEnabled);
export const mfaUserFields = 'name email role employeeId verifiedAt suspendedAt sessionVersion mfaPersonalEnabled mfaStep +mfaSecret';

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

export function requestClientIp(req) {
  const raw = typeof req?.ip === 'string' && req.ip ? req.ip : (req?.socket?.remoteAddress || '');
  return String(raw).replace(/^::ffff:/, '').slice(0, 64);
}

export function auditPayload(req, actor, action, target, detail = '') {
  const ua = typeof req?.get === 'function' ? req.get('user-agent') : '';
  return {
    actor: actor?._id,
    actorName: typeof actor?.name === 'string' ? actor.name.slice(0, 120) : '',
    actorEmail: typeof actor?.email === 'string' ? actor.email.slice(0, 254) : '',
    actorRole: typeof actor?.role === 'string' ? actor.role.slice(0, 32) : '',
    actorEmployeeId: typeof actor?.employeeId === 'string' ? actor.employeeId.slice(0, 40) : '',
    ip: requestClientIp(req),
    userAgent: typeof ua === 'string' ? ua.slice(0, 240) : '',
    action,
    target: String(target ?? ''),
    ...(detail ? { detail: String(detail).slice(0, 500) } : {}),
  };
}

export async function loadUser(req, res, next) {
  if (objectId(req.session.uid)) {
    const user = await User.findById(req.session.uid, 'name email role employeeId staffDuty featurePermissions alerts alertsConsentAt verifiedAt suspendedAt sessionVersion mfaPersonalEnabled accountConsent.acceptedAt accountConsent.withdrawnAt +googleSubject').lean();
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
export const permit = (permission) => {
  if (permission !== 'staff' && !configurablePermissions.includes(permission)) throw new Error(`Register workspace permission ${permission} before using it.`);
  return (req, res, next) => {
    if (!can(req.user, permission) || (requiresMfa(req.user, res.locals.site) && !req.session.mfa)) {
      return res.status(403).page('message', { title: 'Access denied', message: 'Your account does not have access to this page.' });
    }
    next();
  };
};
export const rotateSession = (req) => new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
export const saveSession = (session) => new Promise((resolve, reject) => session.save((error) => error ? reject(error) : resolve()));
export const finishSession = async (req, user, mfa = false, method = 'password') => {
  const continuing = staffRoles.includes(user.role) && req.user && String(req.user._id) === String(user._id);
  const attendanceKey = continuing ? attendanceSessionKey(req) : undefined;
  const authenticatedAt = continuing ? req.session.authenticatedAt || Date.now() : Date.now();
  await rotateSession(req);
  Object.assign(req.session, { uid: String(user._id), version: user.sessionVersion, mfa, authenticatedAt, ...(attendanceKey ? { attendanceKey } : {}) });
  await saveSession(req.session);
  await recordAttendance(req, user);
  if (!continuing) {
    await Audit.create(auditPayload(
      req,
      user,
      method === 'google' ? 'auth.login.google' : 'auth.login',
      user.email || String(user._id),
      mfa ? 'Signed in with two-factor verification' : method === 'google' ? 'Signed in with Google' : 'Signed in with password',
    )).catch(() => {});
  }
};

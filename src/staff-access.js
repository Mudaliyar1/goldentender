import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { emailField, nameField, passwordField } from './auth.js';
import { requestOrigin } from './config.js';
import { AccessLock, accountRoles, AttendanceSession, AttendanceShiftAssignment, Audit, Enquiry, Job, SavedSearch, SavedTender, User } from './db.js';
import { auditPayload, can, configurablePermissions, delegatedPermissions, digest, effectivePermissions, hashPassword, objectId, permissionGroups, permit, staffRoles, token, verifyPassword } from './security.js';
import { guard } from './traffic.js';
import { accountControls, byName, byTime, keyword, listPage, workspaceFilter } from './workspace-filters.js';
import { archiveDeletedAccount } from './deleted-accounts.js';

const employees = ['staff', 'salesman'];
const customers = ['user'];
const inviteHours = 24;
const invitePath = '/staff-invite';
const teamPath = '/admin/team';
const accountsPath = '/admin/accounts';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const roleInput = z.object({ role: z.enum(accountRoles) });
export const staffGrants = (actor) => actor?.role === 'superadmin' ? staffRoles
  : ['admin', 'staff'].includes(actor?.role) && can(actor, 'team') ? employees : [];
const managedRoles = (actor) => [...(can(actor, 'accounts') ? customers : []), ...staffGrants(actor)];
export const canViewAccount = (actor, account) => Boolean(account && (account.role === 'user'
  ? can(actor, 'accounts')
  : can(actor, 'team') && (actor.role !== 'staff' || employees.includes(account.role))));
export const canManageAccount = (actor, account) => Boolean(account && String(actor?._id) !== String(account._id)
  && managedRoles(actor).includes(account.role));
export const canDeleteAccount = (actor, account) => actor?.role === 'superadmin' && canManageAccount(actor, account);
export const canConfigurePermissions = (actor, account) => actor?.role === 'superadmin' && ['staff', 'admin'].includes(account?.role);
export const assignableRoles = (actor, account) => canManageAccount(actor, account)
  ? managedRoles(actor).filter((role) => role !== 'salesman' || account.role === 'salesman') : [];
export const canEditRole = (actor, account) => canManageAccount(actor, account)
  && !account.suspendedAt && Boolean(account.verifiedAt || account.staffInvite?.expiresAt);
const fields = 'name email role employeeId staffDuty featurePermissions verifiedAt suspendedAt staffInvite.expiresAt';
const detailFields = fields + ' firstName lastName businessName gstNumber phone city state employeeId createdAt alerts alertsConsentAt';
const issue = (res, status, message) => res.status(status).page('message', { title: status === 403 ? 'Access denied' : 'Access change unavailable', message });
const invalid = (status, publicMessage) => Object.assign(new Error(publicMessage), { status, publicMessage });
const invite = (value) => ({ hash: digest(value), expiresAt: new Date(Date.now() + inviteHours * 3600_000) });

async function accessChange(req, event, apply) {
  return mongoose.connection.transaction(async (session) => {
    // A shared write ensures simultaneous changes observe a current super-admin count.
    await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
    const actor = await User.findOne({ _id: req.user._id, suspendedAt: null, verifiedAt: { $ne: null },
      sessionVersion: req.user.sessionVersion }, 'name email employeeId role staffDuty featurePermissions').session(session).lean();
    if (!can(actor, 'accounts') && !can(actor, 'team')) throw invalid(403, 'Sign in with an account that can manage access.');
    const target = await apply(actor, session);
    if (target) await Audit.create([auditPayload(req, actor, event, String(target._id))], { session });
    return target;
  });
}
async function activeSuperAdminGuard(target, session) {
  if (target.role === 'superadmin' && target.verifiedAt && !target.suspendedAt
    && !await User.exists({ _id: { $ne: target._id }, role: 'superadmin', verifiedAt: { $ne: null }, suspendedAt: null }).session(session)) {
    throw invalid(409, 'At least one active super administrator is required.');
  }
}
async function managedTarget(actor, id, session = null) {
  const target = await User.findById(id, fields).session(session).lean();
  if (!target) throw invalid(404, 'This account could not be found.');
  if (!canManageAccount(actor, target)) throw invalid(403, 'Your role cannot manage this account.');
  return target;
}
function showInvite(req, res, config, value, account) {
  res.status(201).page('staff-invite-issued', {
    title: 'Staff invitation created', activationUrl: requestOrigin(req, config) + invitePath + '/' + value,
    account, duration: inviteHours,
  });
}

const employeeIdPrefixes = {
  salesman: 'SALES',
  staff: 'STAFF',
  admin: 'ADMIN',
  superadmin: 'SUPER',
};

export async function nextEmployeeId(session, role = 'staff') {
  const prefix = employeeIdPrefixes[role] || 'STAFF';
  const counterId = `employee-id-${prefix.toLowerCase()}`;
  const counter = await AccessLock.findOneAndUpdate(
    { _id: counterId },
    { $inc: { revision: 1 } },
    { upsert: true, returnDocument: 'after', session },
  ).lean();
  // Reuse the first number only when this prefix has no remaining records.
  // The counter update above serializes allocations within the transaction.
  if (session && ['staff', 'salesman'].includes(role) && counter.revision > 1 &&
      !await User.exists({ employeeId: new RegExp(`^${prefix}-[0-9]+$`) }).session(session)) {
    await AccessLock.updateOne({ _id: counterId }, { $set: { revision: 1 } }, { session });
    return `${prefix}-001`;
  }
  let candidate = `${prefix}-${String(counter.revision).padStart(3, '0')}`;
  while (await User.exists({ employeeId: candidate }).session(session)) {
    const next = await AccessLock.findOneAndUpdate(
      { _id: counterId },
      { $inc: { revision: 1 } },
      { upsert: true, returnDocument: 'after', session },
    ).lean();
    candidate = `${prefix}-${String(next.revision).padStart(3, '0')}`;
  }
  return candidate;
}

export async function createStaffInvitation(req, res, config, input) {
  const value = token();
  const account = await accessChange(req, `account.invited.${input.role}`, async (actor, session) => {
    if (input.role === 'salesman' || !staffGrants(actor).includes(input.role)) throw invalid(403, 'Your role cannot invite this type of staff account.');
    const employeeId = await nextEmployeeId(session, input.role);
    const [created] = await User.create([{ ...input, employeeId, featurePermissions: delegatedPermissions(actor, input.role), staffInvite: invite(value) }], { session });
    return { _id: created._id, email: created.email, role: created.role, employeeId: created.employeeId };
  });
  return showInvite(req, res, config, value, account);
}

export function staffAccessRouter(config) {
  const router = Router();
  const teamAccess = permit('team');
  const accountAccess = permit('accounts');
  const access = (req, res, next) => (can(req.user, 'accounts') ? accountAccess : teamAccess)(req, res, next);
  const write = guard('STAFF_WRITE');
  function validId(req, res, next) {
    if (!objectId(req.params.id)) return issue(res, 404, 'This account could not be found.');
    next();
  }
  function requireSuperAdmin(req, res, next) {
    if (req.user.role !== 'superadmin') return issue(res, 403, 'Only super administrators can delete accounts.');
    next();
  }
  function showAccount(res, account, { confirmDelete = false, created = false, status = 200, error = '' } = {}) {
    return res.status(status).page('account-detail', {
      title: confirmDelete ? 'Delete account' : 'Account details', account, confirmDelete, created, error,
    });
  }
  const showCreate = (req, res, values = {}, error = '', status = 200) => res.status(status).page('staff-create', {
    title: 'Create staff account', roles: staffGrants(req.user).filter((role) => role !== 'salesman'), values, error,
  });

  const managementGroups = {
    administrators: { title: 'Admin and Super Admin management', roles: ['admin', 'superadmin'] },
    employees: { title: 'Staff and Salesman management', roles: ['staff', 'salesman'] },
    clients: { title: 'Client management', roles: ['user'] },
  };
  router.get('/manage/:group', async (req, res, next) => {
    const group = Object.hasOwn(managementGroups, req.params.group) && managementGroups[req.params.group];
    if (!group) return next();
    if (req.user.role !== 'superadmin') return issue(res, 403, 'Super Admin access is required.');
    const path = '/admin/manage/' + req.params.group;
    const base = { role: { $in: group.roles } };
    const controls = accountControls(group.roles, req.params.group !== 'clients');
    controls.splice(1, 0, keyword(['city', 'state'], 'location', 'City or state'));
    const { panel, filter, values } = workspaceFilter(req.query, path, controls, base);
    const [results, counts] = await Promise.all([
      listPage({ model: User, filter, fields: detailFields, sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query: req.query, panel }),
      User.aggregate([{ $match: base }, { $group: { _id: null, total: { $sum: 1 },
        active: { $sum: { $cond: [{ $and: [{ $eq: [{ $ifNull: ['$suspendedAt', null] }, null] }, { $ne: [{ $ifNull: ['$verifiedAt', null] }, null] }] }, 1, 0] } },
        suspended: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$suspendedAt', null] }, null] }, 1, 0] } },
      } }]),
    ]);
    const totals = counts[0] || { total: 0, active: 0, suspended: 0 };
    totals.pending = totals.total - totals.active - totals.suspended;
    return res.page('account-management', { title: group.title, group: req.params.group, totals, ...results, workspaceFilters: panel });
  });

  router.get('/team', teamAccess, async (req, res) => {
    const roles = staffGrants(req.user);
    const query = { ...req.query, q: req.query.q || req.query.email };
    const { panel, filter, values } = workspaceFilter(query, '/admin/team', accountControls(roles, true), { role: { $in: roles } });
    const results = await listPage({ model: User, filter, fields, sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query, panel });
    res.page('staff-team', { title: 'Staff access', ...results, workspaceFilters: panel });
  });
  router.get('/team/new', teamAccess, (req, res) => showCreate(req, res));
  router.post('/team/new', teamAccess, write, async (req, res) => {
    const parsed = z.object({ name: nameField, email: emailField, role: z.enum(staffRoles.filter((role) => role !== 'salesman')) }).safeParse(req.body);
    if (!parsed.success) return showCreate(req, res, req.body, 'Enter a name, valid email and staff role.', 422);
    try {
      return await createStaffInvitation(req, res, config, parsed.data);
    } catch (error) {
      if (error.code !== 11000) throw error;
      return showCreate(req, res, parsed.data, 'An account already uses this email. Use Accounts or Staff access to manage an existing account.', 409);
    }
  });
  router.post('/team/:id/invitation', teamAccess, write, validId, async (req, res) => {
    const value = token();
    const account = await accessChange(req, 'account.invitation-renewed', async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (!staffGrants(actor).includes(target.role) || target.verifiedAt || target.suspendedAt || !target.staffInvite?.expiresAt) {
        throw invalid(409, 'Only a pending staff invitation can be renewed.');
      }
      if (actor.role !== 'superadmin' && effectivePermissions(target).some(permission => !can(actor, permission))) {
        throw invalid(403, 'A super administrator must renew an invitation with greater feature access.');
      }
      await User.updateOne({ _id: target._id, verifiedAt: null }, { $set: { staffInvite: invite(value) } }, { session });
      return target;
    });
    showInvite(req, res, config, value, account);
  });
  const configureAccess = (req, res, next) => req.user.role === 'superadmin'
    ? next() : issue(res, 403, 'Only super administrators can configure feature access.');
  const permissionPage = (res, account, status = 200, error = '', saved = '') => res.status(status).page('staff-permissions', {
    title: 'Configure feature access', account, permissionGroups, selected: effectivePermissions(account), error, saved,
  });
  router.get('/team/:id/permissions', teamAccess, configureAccess, validId, async (req, res) => {
    const account = await managedTarget(req.user, req.params.id);
    if (!canConfigurePermissions(req.user, account)) return issue(res, 403, 'Configure permissions for staff and administrators only.');
    return permissionPage(res, account, 200, '', req.query.saved === '1' ? 'Feature access updated.' : '');
  });
  router.post('/team/:id/permissions', teamAccess, configureAccess, write, validId, async (req, res) => {
    const account = await managedTarget(req.user, req.params.id);
    if (!canConfigurePermissions(req.user, account)) return issue(res, 403, 'Configure permissions for staff and administrators only.');
    const action = req.body.action;
    const selected = req.body.permissions === undefined ? [] : [req.body.permissions].flat();
    if (!['save', 'reset'].includes(action) || selected.some(permission => typeof permission !== 'string' || !configurablePermissions.includes(permission))) {
      return permissionPage(res, account, 422, 'Choose valid features or restore the role defaults.');
    }
    await accessChange(req, action === 'reset' ? 'account.permissions.reset' : 'account.permissions.updated', async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (!canConfigurePermissions(actor, target)) throw invalid(403, 'Only a super administrator can configure this account.');
      const change = action === 'reset' ? { $unset: { featurePermissions: '' } } : { $set: { featurePermissions: [...new Set(selected)] } };
      await User.updateOne({ _id: target._id }, change, { session });
      return target;
    });
    res.redirect(303, teamPath + '/' + account._id + '/permissions?saved=1');
  });
  router.get('/accounts/:id', access, validId, async (req, res) => {
    const account = await User.findById(req.params.id, detailFields).lean();
    if (!account) return issue(res, 404, 'This account could not be found.');
    if (!canViewAccount(req.user, account)) return issue(res, 403, 'Your feature access does not include this account.');
    return showAccount(res, account, { created: req.query.created === '1' });
  });
  router.get('/accounts/:id/delete', access, requireSuperAdmin, validId, async (req, res) => {
    const account = await managedTarget(req.user, req.params.id);
    return showAccount(res, account, { confirmDelete: true });
  });
  router.post('/accounts/:id/delete', access, requireSuperAdmin, write, validId, async (req, res) => {
    const account = await managedTarget(req.user, req.params.id);
    const password = req.body?.password;
    if (typeof password !== 'string' || !password || password.length > 128) {
      return showAccount(res, account, { confirmDelete: true, status: 422, error: 'Enter your current password.' });
    }
    const credentials = await User.findOne({
      _id: req.user._id, role: 'superadmin', suspendedAt: null, verifiedAt: { $ne: null }, sessionVersion: req.user.sessionVersion,
    }, '_id +passwordHash').lean();
    if (!await verifyPassword(password, credentials?.passwordHash)) {
      return showAccount(res, account, { confirmDelete: true, status: 403, error: 'Your current password is incorrect.' });
    }
    await accessChange(req, 'account.deleted', async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (!canDeleteAccount(actor, target)) throw invalid(403, 'Only super administrators can delete accounts.');
      await activeSuperAdminGuard(target, session);
      const snapshot = await User.findById(target._id).session(session).lean();
      await archiveDeletedAccount(snapshot, actor, 'superadmin', session);
      await SavedTender.deleteMany({ owner: target._id }, { session });
      await SavedSearch.deleteMany({ owner: target._id }, { session });
      await Job.deleteMany({ user: target._id }, { session });
      await AttendanceSession.deleteMany({ user: target._id }, { session });
      await AttendanceShiftAssignment.deleteMany({ user: target._id }, { session });
      await Enquiry.updateMany({ assignedTo: target._id }, { $unset: { assignedTo: '' } }, { session });
      await User.deleteOne({ _id: target._id }, { session });
      return target;
    });
    res.redirect(303, accountsPath + '?deleted=1');
  });
  router.post('/accounts/:id/status', access, write, validId, async (req, res) => {
    const { action } = req.body;
    if (!['suspend', 'reactivate'].includes(action)) return issue(res, 422, 'Choose an account status.');
    await accessChange(req, `account.${action}`, async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (action === 'suspend') await activeSuperAdminGuard(target, session);
      await User.updateOne({ _id: target._id }, {
        $set: { suspendedAt: action === 'suspend' ? new Date() : null }, $inc: { sessionVersion: 1 },
      }, { session });
      return target;
    });
    res.redirect(303, req.body.group === 'staff' ? teamPath : '/admin/accounts');
  });
  router.get('/accounts/:id/edit', access, validId, async (req, res) => {
    const account = await managedTarget(req.user, req.params.id);
    if (!canEditRole(req.user, account)) return issue(res, 409, 'This account is not eligible for a role change.');
    return res.page('account-role', { title: 'Edit account role', account, roles: assignableRoles(req.user, account) });
  });
  router.post(['/accounts/:id/role', '/accounts/:id/edit'], access, write, validId, async (req, res) => {
    const parsed = roleInput.safeParse(req.body);
    if (!parsed.success) return issue(res, 422, 'Choose an eligible role.');
    const { role } = parsed.data;
    await accessChange(req, `account.role.${role}`, async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (!assignableRoles(actor, target).includes(role)) throw invalid(403, 'Your role cannot assign this access.');
      if (!canEditRole(actor, target)) throw invalid(409, 'This account is not eligible for a role change.');
      if (target.role === role) return null;
      if (role !== 'superadmin') await activeSuperAdminGuard(target, session);
      const granted = delegatedPermissions(actor, role);
      const assignedEmployeeId = staffRoles.includes(role) && !target.employeeId ? await nextEmployeeId(session, role) : null;
      const update = {
        $set: { role, ...(granted ? { featurePermissions: granted } : {}), ...(assignedEmployeeId ? { employeeId: assignedEmployeeId } : {}) }, $inc: { sessionVersion: 1 },
        $unset: { staffDuty: '', ...(!granted ? { featurePermissions: '' } : {}), ...(customers.includes(role) ? { staffInvite: '' } : {}) },
      };
      await User.updateOne({ _id: target._id }, update, { session });
      return target;
    });
    if (req.path.endsWith('/edit')) return res.redirect(303, accountsPath + '/' + req.params.id);
    return res.redirect(303, req.body.group === 'staff' ? teamPath : accountsPath);
  });
  return router;
}

export function staffInviteRouter() {
  const router = Router();
  const path = invitePath + '/:token';
  const limit = guard('STAFF_INVITE');
  const filter = (value) => ({ 'staffInvite.hash': digest(value), 'staffInvite.expiresAt': { $gt: new Date() },
    role: { $in: staffRoles }, suspendedAt: null, verifiedAt: null });
  const unavailable = (res) => issue(res, 400, 'This invitation is unavailable. Ask a manager to issue a new one.');
  function activateForm(req, res, error, status = 200) {
    res.status(status).page('form', {
      title: 'Activate your staff account', action: invitePath + '/' + req.params.token, submit: 'Activate account',
      fields: [{ name: 'password', label: 'Choose a password', type: 'password', autocomplete: 'new-password', min: 16, max: 128 }],
      intro: 'Use at least 16 characters. Sign in after activating your account.', error,
    });
  }
  router.get(path, limit, async (req, res) => {
    if (!tokenPattern.test(req.params.token) || !await User.exists(filter(req.params.token))) return unavailable(res);
    activateForm(req, res);
  });
  router.post(path, limit, async (req, res) => {
    if (!tokenPattern.test(req.params.token) || !await User.exists(filter(req.params.token))) return unavailable(res);
    const parsed = passwordField.min(16).safeParse(req.body.password);
    if (!parsed.success) return activateForm(req, res, 'Choose a password of 16 to 128 characters.', 422);
    const passwordHash = await hashPassword(parsed.data);
    const updated = await User.updateOne(filter(req.params.token), {
      $set: { passwordHash, verifiedAt: new Date() }, $unset: { staffInvite: '' }, $inc: { sessionVersion: 1 },
    });
    if (!updated.modifiedCount) return unavailable(res);
    res.redirect(303, '/login');
  });
  return router;
}

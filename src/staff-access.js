import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { emailField, nameField, passwordField } from './auth.js';
import { AccessLock, Audit, User } from './db.js';
import { digest, hashPassword, objectId, permit, staffRoles, token } from './security.js';
import { guard } from './traffic.js';
import { accountControls, byName, byTime, listPage, workspaceFilter } from './workspace-filters.js';

const employees = ['support', 'operator'];
const customers = ['user', 'subscriber'];
const inviteHours = 24;
const invitePath = '/staff-invite';
const teamPath = '/admin/team';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const roleInput = z.object({ role: z.enum([...customers, ...staffRoles]) });
export const staffGrants = (actor) => actor?.role === 'superadmin' ? staffRoles : actor?.role === 'admin' ? employees : [];
const managedRoles = (actor) => ['admin', 'superadmin'].includes(actor?.role) ? [...customers, ...staffGrants(actor)] : [];
export const canManageAccount = (actor, account) => Boolean(account && String(actor?._id) !== String(account._id)
  && managedRoles(actor).includes(account.role));
export const assignableRoles = (actor, account) => canManageAccount(actor, account) ? managedRoles(actor) : [];
const fields = 'name email role verifiedAt suspendedAt staffInvite.expiresAt';
const issue = (res, status, message) => res.status(status).page('message', { title: status === 403 ? 'Access denied' : 'Access change unavailable', message });
const invalid = (status, publicMessage) => Object.assign(new Error(publicMessage), { status, publicMessage });
const invite = (value) => ({ hash: digest(value), expiresAt: new Date(Date.now() + inviteHours * 3600_000) });

async function accessChange(req, event, apply) {
  return mongoose.connection.transaction(async (session) => {
    // A shared write ensures simultaneous changes observe a current super-admin count.
    await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
    const actor = await User.findOne({ _id: req.user._id, suspendedAt: null, verifiedAt: { $ne: null },
      sessionVersion: req.user.sessionVersion }, 'role').session(session).lean();
    if (!staffGrants(actor).length) throw invalid(403, 'Sign in with an account that can manage access.');
    const target = await apply(actor, session);
    await Audit.create([{ actor: actor._id, action: event, target: String(target._id) }], { session });
    return target;
  });
}
async function activeSuperAdminGuard(target, session) {
  if (target.role === 'superadmin' && target.verifiedAt && !target.suspendedAt
    && !await User.exists({ _id: { $ne: target._id }, role: 'superadmin', verifiedAt: { $ne: null }, suspendedAt: null }).session(session)) {
    throw invalid(409, 'At least one active super administrator is required.');
  }
}
async function managedTarget(actor, id, session) {
  const target = await User.findById(id, fields).session(session).lean();
  if (!target) throw invalid(404, 'This account could not be found.');
  if (!canManageAccount(actor, target)) throw invalid(403, 'Your role cannot manage this account.');
  return target;
}
function showInvite(res, config, value, account) {
  res.status(201).page('staff-invite-issued', {
    title: 'Staff invitation created', activationUrl: config.origin + invitePath + '/' + value,
    account, duration: inviteHours,
  });
}

export function staffAccessRouter(config) {
  const router = Router();
  const access = permit('accounts');
  const write = guard('STAFF_WRITE');
  function validId(req, res, next) {
    if (!objectId(req.params.id)) return issue(res, 404, 'This account could not be found.');
    next();
  }
  const showCreate = (req, res, values = {}, error = '', status = 200) => res.status(status).page('staff-create', {
    title: 'Create staff account', roles: staffGrants(req.user), values, error,
  });

  router.get('/team', access, async (req, res) => {
    const roles = staffGrants(req.user);
    const query = { ...req.query, q: req.query.q || req.query.email };
    const { panel, filter, values } = workspaceFilter(query, '/admin/team', accountControls(roles, true), { role: { $in: roles } });
    const results = await listPage({ model: User, filter, fields, sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query, panel });
    res.page('staff-team', { title: 'Staff access', ...results, workspaceFilters: panel });
  });
  router.get('/team/new', access, (req, res) => showCreate(req, res));
  router.post('/team/new', access, write, async (req, res) => {
    const parsed = z.object({ name: nameField, email: emailField, role: z.enum(staffRoles) }).safeParse(req.body);
    if (!parsed.success) return showCreate(req, res, req.body, 'Enter a name, valid email and staff role.', 422);
    const input = parsed.data;
    const value = token();
    try {
      const account = await accessChange(req, `account.invited.${input.role}`, async (actor, session) => {
        if (!staffGrants(actor).includes(input.role)) throw invalid(403, 'Your role cannot invite this type of staff account.');
        const [created] = await User.create([{ ...input, staffInvite: invite(value) }], { session });
        return { _id: created._id, email: created.email, role: created.role };
      });
      showInvite(res, config, value, account);
    } catch (error) {
      if (error.code !== 11000) throw error;
      return showCreate(req, res, input, 'An account already uses this email. Use Accounts or Staff access to manage an existing account.', 409);
    }
  });
  router.post('/team/:id/invitation', access, write, validId, async (req, res) => {
    const value = token();
    const account = await accessChange(req, 'account.invitation-renewed', async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (!staffGrants(actor).includes(target.role) || target.verifiedAt || target.suspendedAt || !target.staffInvite?.expiresAt) {
        throw invalid(409, 'Only a pending staff invitation can be renewed.');
      }
      await User.updateOne({ _id: target._id, verifiedAt: null }, { $set: { staffInvite: invite(value) } }, { session });
      return target;
    });
    showInvite(res, config, value, account);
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
  router.post('/accounts/:id/role', access, write, validId, async (req, res) => {
    const parsed = roleInput.safeParse(req.body);
    if (!parsed.success) return issue(res, 422, 'Choose an eligible role.');
    const { role } = parsed.data;
    await accessChange(req, `account.role.${role}`, async (actor, session) => {
      const target = await managedTarget(actor, req.params.id, session);
      if (!assignableRoles(actor, target).includes(role)) throw invalid(403, 'Your role cannot assign this access.');
      if (target.suspendedAt || (!target.verifiedAt && !target.staffInvite?.expiresAt) || target.role === role) {
        throw invalid(409, 'Choose a different role for an eligible active account.');
      }
      if (role !== 'superadmin') await activeSuperAdminGuard(target, session);
      const update = { $set: { role }, $inc: { sessionVersion: 1 } };
      if (customers.includes(role)) update.$unset = { staffInvite: '' };
      await User.updateOne({ _id: target._id }, update, { session });
      return target;
    });
    res.redirect(303, req.body.group === 'staff' ? teamPath : '/admin/accounts');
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

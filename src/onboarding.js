import { rm } from 'node:fs/promises';
import { Router } from 'express';
import { z } from 'zod';
import { emailField, nameField } from './auth.js';
import { AccessLock, ClientRequest, Job, User } from './db.js';
import { commitContentMediaStaging, discardAttachments, paymentProofUpload, preparePaymentImage, sendContentMedia } from './attachments.js';
import { dayInIndia, queueClientWelcome } from './mail.js';
import { findActivePlan, formatInrPrice, readPricing } from './pricing.js';
import { can, csrf, hashPassword, objectId, permit, requireUser, staffProfile } from './security.js';
import { guard } from './traffic.js';
import { createStaffInvitation, staffGrants } from './staff-access.js';
import { auditable, missingEntry, workspaceError } from './workspace-data.js';
import { listPage } from './workspace-filters.js';

const passwordPattern = '(?=.*[A-Z])(?=.*[a-z])(?=.*[0-9]).{8,128}';
const password = z.string().regex(new RegExp(`^${passwordPattern}(?![\\s\\S])`, 'u'));
const passwordHint = 'Use 8 to 128 characters, including an uppercase letter, a lowercase letter and a number.';
const phone = z.string().trim().regex(/^\+?[\d ()-]{7,24}$/).refine((value) => value.replace(/\D/g, '').length >= 7);
const contact = { email: emailField, phone, state: nameField, city: nameField };
const optional = (field) => z.preprocess((value) => typeof value === 'string' && !value.trim() ? undefined : value, field.optional());
const clientInput = z.object({ ...contact, firstName: nameField, lastName: nameField, businessName: nameField, paymentNote: optional(z.string().trim().max(500)) });
const salesmanInput = z.object({ ...contact, name: nameField, password });
const accountInput = clientInput.extend({
  businessName: optional(nameField), phone: optional(phone), state: optional(nameField), city: optional(nameField),
});
const contactFields = [['email', 'Email address', 'email', 254], ['phone', 'Phone number', 'tel', 25], ['state', 'State'], ['city', 'City']];
const clientFields = [['firstName', 'First name'], ['lastName', 'Last name'], ['businessName', 'Business name'], ...contactFields];
const salesmanFields = [['name', 'Full name'], ...contactFields, ['password', 'Password', 'password', 128]];
const requiredAccountFields = ['firstName', 'lastName', 'email'];
const accountFields = [
  ...clientFields.map(([name, label, type, max]) => [name, label, type, max, requiredAccountFields.includes(name)]),
  ['password', 'Initial password', 'password', 128],
];
const accountsPath = '/admin/accounts';
const requestsPath = '/admin/client-requests';
const salesPath = '/admin/salesmen';
const ownPath = '/staff/clients';
const states = ['pending', 'approved', 'rejected'];
const submitAccess = [requireUser, permit('client-submit')];
const staffPricingAccess = [requireUser, (req, res, next) => staffProfile(req.user) ? next()
  : res.status(403).page('message', { title: 'Access unavailable', message: 'Pricing plans are only available inside staff and salesman dashboards.' })];
const reviewAccess = [requireUser, permit('client-review')];
const salesAccess = [requireUser, permit('salesmen')];
const accountAccess = [requireUser, permit('accounts')];
const write = guard('STAFF_WRITE');
const newest = { createdAt: -1, _id: -1 };
const clientFieldsProjection = 'firstName lastName businessName email phone city state status source plan paymentNote paymentProof calledAt submittedBy createdAt';
const formActions = {
  [ownPath + '/new']: { returnPath: ownPath, submit: 'Send for approval', callLog: true },
  [salesPath + '/new']: { returnPath: salesPath, submit: 'Create salesman' },
  [accountsPath + '/new']: { returnPath: accountsPath, submit: 'Create account' },
};
const customerRoles = ['user'];
const creationRoles = (actor) => [...customerRoles, ...staffGrants(actor).filter(role => role !== 'salesman' || can(actor, 'salesmen'))];

async function createClientAccount(profile, passwordHash, session, role = 'user') {
  const [client] = await User.create([{ ...profile, name: `${profile.firstName} ${profile.lastName}`,
    role, verifiedAt: new Date(), passwordHash }], { session });
  return client;
}

async function saveSalesman(req, profile, passwordHash) {
  const counterId = 'salesman-employee-id';
  await AccessLock.updateOne({ _id: counterId }, { $setOnInsert: { revision: 0 } }, { upsert: true })
    .catch((error) => { if (error.code !== 11000) throw error; });
  return auditable(req, 'salesman.created', async (session) => {
    const counter = await AccessLock.findOneAndUpdate({ _id: counterId }, { $inc: { revision: 1 } },
      { session, returnDocument: 'after' }).lean();
    const [account] = await User.create([{ ...profile, employeeId: String(counter.revision).padStart(3, '0'),
      passwordHash, role: 'salesman', verifiedAt: new Date() }], { session });
    return account._id;
  });
}

async function metrics(submittedBy) {
  const filter = { submittedBy };
  const today = new Date(`${dayInIndia(new Date())}T00:00:00+05:30`);
  const conditions = [
    ['Submitted today', { createdAt: { $gte: today } }], ['Total submitted', {}],
    ['Pending', { status: 'pending' }], ['Approved', { status: 'approved' }], ['Rejected', { status: 'rejected' }],
  ];
  const [counts, called] = await Promise.all([
    Promise.all(conditions.map(async ([label, condition]) => ({ label, value: await ClientRequest.countDocuments({ ...filter, ...condition }) }))),
    ClientRequest.aggregate([{ $match: { ...filter, calledAt: { $ne: null } } }, { $group: { _id: '$email' } }, { $count: 'value' }]),
  ]);
  return [...counts.slice(0, 2), { label: 'Clients called', value: called[0]?.value || 0 }, ...counts.slice(2)];
}

async function requestList(req, path, scope) {
  const status = states.includes(req.query.status) ? req.query.status : '';
  const page = await listPage({ model: ClientRequest, filter: { ...scope, ...(status ? { status } : {}) },
    fields: clientFieldsProjection, sort: newest, query: req.query, panel: { path, values: status ? { status } : {} } });
  return { ...page, filterStatus: status };
}

function showForm(res, title, action, fields, values = {}, error = '', status = 200, roles = [], extra = {}) {
  const safeValues = { ...values };
  delete safeValues.password;
  return res.status(status).page('onboarding-form', { title, action, fields, values: safeValues, error, passwordPattern, passwordHint, callLog: false,
    roles, plans: [], paymentProofOption: false, formatInrPrice, ...extra, ...formActions[action] });
}

function entryId(req) {
  if (!objectId(req.params.id)) throw missingEntry();
  return req.params.id;
}

export function onboardingRouter(config) {
  const router = Router();
  const newAccount = accountsPath + '/new';
  const showNewAccount = (req, res, message = '', status = 200) =>
    showForm(res, 'Add account', newAccount, accountFields, req.body, message, status, creationRoles(req.user));
  router.get(newAccount, ...accountAccess, (req, res) => showNewAccount(req, res));
  router.post(newAccount, ...accountAccess, write, async (req, res) => {
    const form = (message, status) => showNewAccount(req, res, message, status);
    const role = req.body?.role ?? 'user';
    if (!creationRoles(req.user).includes(role)) return form('You cannot create an account with that role.', 403);
    const parsed = accountInput.safeParse(req.body);
    if (!parsed.success) return form('Enter a first name, last name and valid email. Check the phone number if provided.', 422);
    const profile = parsed.data;
    const name = `${profile.firstName} ${profile.lastName}`;
    try {
      if (!customerRoles.includes(role) && role !== 'salesman') {
        return await createStaffInvitation(req, res, config, { ...profile, name, role });
      }
      const initial = password.safeParse(req.body?.password);
      if (!initial.success) return form(passwordHint, 422);
      if (role === 'salesman' && (!profile.phone || !profile.state || !profile.city)) {
        return form('Enter a phone number, state and city for the salesman account.', 422);
      }
      const passwordHash = await hashPassword(initial.data);
      if (role === 'salesman') {
        const id = await saveSalesman(req, { ...profile, name }, passwordHash);
        return res.redirect(303, accountsPath + '/' + id);
      }
      const id = await auditable(req, 'account.created', async (session) => {
        if (await ClientRequest.exists({ email: profile.email, status: 'pending' }).session(session)) {
          throw workspaceError(409, 'This email has a pending client request. Open Client requests to review it.');
        }
        const client = await createClientAccount(profile, passwordHash, session, role);
        await queueClientWelcome(client, initial.data, config, session);
        return client._id;
      });
      return res.redirect(303, accountsPath + '/' + id + '?created=1');
    } catch (error) {
      if (error.code === 11000) return form('An account already uses this email.', 409);
      if (error.status === 409) return form(error.publicMessage, 409);
      throw error;
    }
  });

  router.get('/salesman', ...submitAccess, async (req, res) => {
    if (req.user.role !== 'salesman') throw workspaceError(403, 'This dashboard is available to salesmen.');
    const [summary, data] = await Promise.all([
      metrics(req.user._id), requestList(req, '/salesman', { submittedBy: req.user._id }),
    ]);
    res.page('client-requests', { title: 'Salesman dashboard', ...data, summary, review: false, listPath: ownPath, person: null, formatInrPrice, submitted: req.query.submitted === '1' });
  });

  const renderStaffPricing = (req, res, { pricing, selectedPlan, values = {}, error = '', status = 200 }) => res.status(status).page('pricing', {
    title: 'Pricing & packages',
    workspaceMode: true,
    pricing,
    selectedPlan,
    values,
    error,
    submitted: req.query.submitted === '1',
    formAction: '/staff/pricing',
    submitLabel: 'Submit client & payment proof',
  });
  router.get('/staff/pricing', ...staffPricingAccess, async (req, res) => {
    const pricing = await readPricing();
    const selectedPlan = typeof req.query.plan === 'string' ? findActivePlan(pricing, req.query.plan) : null;
    return renderStaffPricing(req, res, { pricing, selectedPlan });
  });
  router.post('/staff/pricing', ...staffPricingAccess, write, paymentProofUpload, csrf, async (req, res) => {
    const pricing = await readPricing();
    const selectedPlan = findActivePlan(pricing, typeof req.body?.planId === 'string' ? req.body.planId : '');
    const parsed = clientInput.safeParse(req.body);
    if (!selectedPlan || !parsed.success) {
      if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => {});
      return renderStaffPricing(req, res, {
        pricing,
        selectedPlan,
        values: req.body || {},
        error: !selectedPlan ? 'Select an active pricing package first.' : 'Enter all client details with a valid email address and phone number.',
        status: 422,
      });
    }
    let proofFile = null;
    try {
      if (req.file) proofFile = await preparePaymentImage(req.file);
      await auditable(req, 'client.requested', async (session) => {
        if (await User.exists({ email: parsed.data.email }).session(session)) throw workspaceError(409, 'An account already uses this email.');
        const [row] = await ClientRequest.create([{
          ...parsed.data,
          source: 'staff',
          submittedBy: req.user._id,
          calledAt: null,
          plan: {
            planId: selectedPlan.id,
            name: selectedPlan.name,
            priceMinor: selectedPlan.priceMinor,
            duration: selectedPlan.duration,
          },
          ...(proofFile ? {
            paymentProof: {
              filename: proofFile.filename,
              mediaType: proofFile.mediaType,
              size: proofFile.size,
              checksum: proofFile.checksum,
              storageId: proofFile.storageId,
              mediaAsset: proofFile.mediaAsset,
              uploadedAt: new Date(),
            },
          } : {}),
        }], { session });
        if (proofFile) await commitContentMediaStaging([proofFile], session);
        return row._id;
      });
    } catch (error) {
      await discardAttachments(proofFile ? [proofFile] : []);
      if (error.attachmentError) {
        return renderStaffPricing(req, res, { pricing, selectedPlan, values: req.body || {}, error: error.publicMessage, status: 422 });
      }
      if (error.code !== 11000 && error.status !== 409) throw error;
      return renderStaffPricing(req, res, {
        pricing,
        selectedPlan,
        values: req.body || {},
        error: error.publicMessage || 'A pending request already uses this email.',
        status: 409,
      });
    }
    const destination = req.user.role === 'salesman' ? '/salesman?submitted=1'
      : can(req.user, 'client-submit') ? `${ownPath}?submitted=1` : '/staff/pricing?submitted=1';
    return res.redirect(303, destination);
  });

  router.get(ownPath, ...submitAccess, async (req, res) => {
    const data = await requestList(req, ownPath, { submittedBy: req.user._id });
    res.page('client-requests', { title: 'Manage clients', ...data, summary: [], review: false, listPath: ownPath, person: null, formatInrPrice, submitted: req.query.submitted === '1' });
  });

  router.get(ownPath + '/new', ...submitAccess, async (_req, res) => {
    const pricing = await readPricing();
    const plans = (pricing.plans || []).filter((plan) => plan.active !== false);
    return showForm(res, 'Submit a client request', ownPath + '/new', clientFields, {}, '', 200, [], { plans, paymentProofOption: true });
  });
  router.post(ownPath + '/new', ...submitAccess, write, paymentProofUpload, csrf, async (req, res) => {
    const pricing = await readPricing();
    const plans = (pricing.plans || []).filter((plan) => plan.active !== false);
    const planId = typeof req.body?.planId === 'string' ? req.body.planId.trim() : '';
    const selectedPlan = planId ? findActivePlan(pricing, planId) : null;
    const parsed = clientInput.safeParse(req.body);
    if ((planId && !selectedPlan) || !parsed.success) {
      if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => {});
      return showForm(res, 'Submit a client request', ownPath + '/new', clientFields, req.body,
        planId && !selectedPlan ? 'Choose a valid active pricing package.' : 'Enter all client details and a valid email and phone number.',
        422, [], { plans, paymentProofOption: true });
    }
    let proofFile = null;
    try {
      if (req.file) proofFile = await preparePaymentImage(req.file);
      await auditable(req, 'client.requested', async (session) => {
        if (await User.exists({ email: parsed.data.email }).session(session)) throw workspaceError(409, 'An account already uses this email.');
        const [row] = await ClientRequest.create([{
          ...parsed.data,
          source: 'staff',
          submittedBy: req.user._id,
          calledAt: null,
          ...(selectedPlan ? {
            plan: {
              planId: selectedPlan.id,
              name: selectedPlan.name,
              priceMinor: selectedPlan.priceMinor,
              duration: selectedPlan.duration,
            },
          } : {}),
          ...(proofFile ? {
            paymentProof: {
              filename: proofFile.filename,
              mediaType: proofFile.mediaType,
              size: proofFile.size,
              checksum: proofFile.checksum,
              storageId: proofFile.storageId,
              mediaAsset: proofFile.mediaAsset,
              uploadedAt: new Date(),
            },
          } : {}),
        }], { session });
        if (proofFile) await commitContentMediaStaging([proofFile], session);
        return row._id;
      });
    } catch (error) {
      await discardAttachments(proofFile ? [proofFile] : []);
      if (error.attachmentError) {
        return showForm(res, 'Submit a client request', ownPath + '/new', clientFields, req.body, error.publicMessage, 422, [], { plans, paymentProofOption: true });
      }
      if (error.code !== 11000 && error.status !== 409) throw error;
      return showForm(res, 'Submit a client request', ownPath + '/new', clientFields, req.body,
        error.publicMessage || 'A pending request already uses this email.', 409, [], { plans, paymentProofOption: true });
    }
    return res.redirect(303, ownPath + '?submitted=1');
  });
  router.get(ownPath + '/:id/proof', ...staffPricingAccess, async (req, res) => {
    const row = await ClientRequest.findOne({ _id: entryId(req), submittedBy: req.user._id }, 'paymentProof').lean();
    if (!row?.paymentProof?.filename) throw missingEntry();
    return sendContentMedia(res, row.paymentProof, { inline: true });
  });
  router.post(ownPath + '/:id/called', ...submitAccess, write, async (req, res) => {
    const result = await ClientRequest.updateOne(
      { _id: entryId(req), submittedBy: req.user._id, calledAt: null }, { $set: { calledAt: new Date() } },
    );
    if (!result.matchedCount && !await ClientRequest.exists({ _id: req.params.id, submittedBy: req.user._id })) throw missingEntry();
    res.redirect(303, ownPath);
  });

  router.get(requestsPath, ...reviewAccess, async (req, res) => {
    const data = await requestList(req, requestsPath, {});
    res.page('client-requests', { title: 'Client requests', ...data, summary: [], review: true, listPath: requestsPath, person: null, formatInrPrice, submitted: false });
  });
  router.get(requestsPath + '/:id/proof', ...reviewAccess, async (req, res) => {
    const row = await ClientRequest.findById(entryId(req), 'paymentProof').lean();
    if (!row?.paymentProof?.filename) throw missingEntry();
    return sendContentMedia(res, row.paymentProof, { inline: true });
  });
  async function showReview(req, res, error = '', status = 200) {
    const row = await ClientRequest.findById(entryId(req)).populate('submittedBy', 'name employeeId').lean();
    if (!row) throw missingEntry();
    const delivery = row.client ? await Job.findOne({ user: row.client, kind: 'client-welcome' }, 'status').lean() : null;
    return res.status(status).page('client-review', { title: 'Review client request', row, error, passwordPattern, passwordHint, delivery, formatInrPrice });
  }
  router.get(requestsPath + '/:id', ...reviewAccess, (req, res) => showReview(req, res));
  router.post(requestsPath + '/:id', ...reviewAccess, write, async (req, res) => {
    const id = entryId(req);
    const action = req.body.action;
    const approved = action === 'approve';
    if (!approved && action !== 'reject') return showReview(req, res, 'Choose Approve or Reject.', 422);
    if (approved && !password.safeParse(req.body.password).success) return showReview(req, res, passwordHint, 422);
    const hash = approved ? await hashPassword(req.body.password) : undefined;
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
    const status = approved ? 'approved' : 'rejected';
    try {
      await auditable(req, `client.${status}`, async (session) => {
        const row = await ClientRequest.findOneAndUpdate({ _id: id, status: 'pending' },
          { $set: { status, reviewedBy: req.user._id, reviewedAt: new Date(), ...(approved ? {} : { rejectionReason: reason }) } },
          { session, returnDocument: 'after' }).lean();
        if (!row) throw workspaceError(409, 'This request has already been reviewed.');
        if (approved) {
          const { firstName, lastName, businessName, email, phone, city, state } = row;
          const client = await createClientAccount({ firstName, lastName, businessName, email, phone, city, state }, hash, session);
          await ClientRequest.updateOne({ _id: id }, { $set: { client: client._id } }, { session });
          await queueClientWelcome(client, req.body.password, config, session);
        }
        return id;
      });
    } catch (error) {
      if (error.code === 11000) return showReview(req, res, 'An account already uses this email.', 409);
      if (error.status === 409) return showReview(req, res, error.publicMessage, 409);
      throw error;
    }
    return res.redirect(303, requestsPath + '/' + id);
  });

  router.get(salesPath, ...salesAccess, async (req, res) => {
    const data = await listPage({ model: User, filter: { role: 'salesman' }, fields: 'name email employeeId phone city state suspendedAt',
      sort: { employeeId: 1, _id: 1 }, query: req.query, panel: { path: salesPath } });
    res.page('salesmen', { title: 'Salesmen', ...data });
  });
  router.get(salesPath + '/new', ...salesAccess, (_req, res) =>
    showForm(res, 'Create salesman', salesPath + '/new', salesmanFields));
  router.post(salesPath + '/new', ...salesAccess, write, async (req, res) => {
    const form = (message, status) => showForm(res, 'Create salesman', salesPath + '/new', salesmanFields, req.body, message, status);
    const parsed = salesmanInput.safeParse(req.body);
    if (!parsed.success) return form(`Enter all staff details with a valid email and phone number. ${passwordHint}`, 422);
    const { password: initial, ...profile } = parsed.data;
    const passwordHash = await hashPassword(initial);
    try {
      const id = await saveSalesman(req, profile, passwordHash);
      return res.redirect(303, salesPath + '/' + id);
    } catch (error) {
      if (error.code !== 11000) throw error;
      return form('An account already uses this email.', 409);
    }
  });
  router.get(salesPath + '/:id', ...salesAccess, async (req, res) => {
    const id = entryId(req);
    const person = await User.findOne({ _id: id, employeeId: { $type: 'string' } }, 'name email employeeId phone city state').lean();
    if (!person) throw missingEntry();
    const listPath = salesPath + '/' + id;
    const [summary, data] = await Promise.all([metrics(person._id), requestList(req, listPath, { submittedBy: person._id })]);
    res.page('client-requests', { title: person.name, ...data, summary, review: true, listPath, person, formatInrPrice, submitted: false });
  });
  return router;
}

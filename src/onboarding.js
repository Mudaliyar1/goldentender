
import { rm } from 'node:fs/promises';
import { Router } from 'express';
import { z } from 'zod';
import { emailField, hasEmojiOrControl, locationField, nameField, phoneField, phonePatternHtml } from './auth.js';
import { ClientRequest, Job, User } from './db.js';
import { requestOrigin } from './config.js';
import { commitContentMediaStaging, discardAttachments, paymentProofUpload, preparePaymentImage, purgeContentMediaFiles, sendContentMedia } from './attachments.js';
import { dayInIndia, queueClientWelcome } from './mail.js';
import { findActivePlan, formatGstLabel, formatInrPrice, readPricing } from './pricing.js';
import { can, csrf, hashPassword, objectId, permit, requireUser, staffProfile } from './security.js';
import { guard } from './traffic.js';
import { createStaffInvitation, nextEmployeeId, staffGrants } from './staff-access.js';
import { auditable, missingEntry, workspaceError } from './workspace-data.js';
import { byTime, clientRequestControls, keyword, listPage, workspaceFilter } from './workspace-filters.js';

const passwordPattern = '(?=.*[A-Z])(?=.*[a-z])(?=.*[0-9]).{8,128}';
const password = z.string().regex(new RegExp(`^${passwordPattern}(?![\\s\\S])`, 'u'));
const passwordHint = 'Use 8 to 128 characters, including an uppercase letter, a lowercase letter and a number.';
const gstPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const gstPatternHtml = '[0-9]{2}[A-Za-z]{5}[0-9]{4}[A-Za-z][1-9A-Za-z][Zz][0-9A-Za-z]';
const contact = { email: emailField, phone: phoneField, state: locationField, city: locationField };
const optional = (field) => z.preprocess((value) => typeof value === 'string' && !value.trim() ? undefined : value, field.optional());
const gstField = optional(
  z.string().trim().transform((value) => value.toUpperCase())
    .refine((value) => gstPattern.test(value), 'Enter a valid 15-character GST number (e.g. 24ABCDE1234F1Z5).'),
);
const paymentNoteField = z.string().trim().min(1, 'Enter a payment reference, UTR number, or transaction note.').max(500)
  .refine((value) => !hasEmojiOrControl(value), 'Enter a valid payment reference / UTR / note without emojis.');
const clientInput = z.object({ ...contact, firstName: nameField, lastName: nameField, businessName: nameField, gstNumber: gstField, paymentNote: paymentNoteField });
const salesmanInput = z.object({ ...contact, name: nameField, password });
const accountInput = clientInput.extend({
  businessName: optional(nameField), gstNumber: gstField, paymentNote: optional(z.string().trim().max(500)),
  phone: optional(phoneField), state: optional(locationField), city: optional(locationField),
});
const contactFields = [['email', 'Email address', 'email', 254], ['phone', 'Phone number', 'tel', 24], ['state', 'State'], ['city', 'City']];
const clientFields = [['firstName', 'First name'], ['lastName', 'Last name'], ['businessName', 'Business name'], ['gstNumber', 'GST number', 'text', 15, false], ...contactFields];
const salesmanFields = [['name', 'Full name'], ...contactFields, ['password', 'Password', 'password', 128]];
const salesmanProfileFields = [['name', 'Full name'], ...contactFields.filter(([name]) => name !== 'email')];
const salesmanProfileInput = z.object({ name: nameField, phone: phoneField, state: locationField, city: locationField });
const requiredAccountFields = ['firstName', 'lastName', 'email'];
const accountFields = [
  ...clientFields.map(([name, label, type, max]) => [name, label, type, max, requiredAccountFields.includes(name)]),
  ['password', 'Initial password', 'password', 128],
];
const accountsPath = '/admin/accounts';
const requestsPath = '/admin/client-requests';
const salesPath = '/admin/salesmen';
const ownPath = '/staff/clients';
const submitAccess = [requireUser, permit('client-submit')];
const staffPricingAccess = [requireUser, (req, res, next) => staffProfile(req.user) ? next()
  : res.status(403).page('message', { title: 'Access unavailable', message: 'Pricing plans are only available inside staff and salesman dashboards.' })];
const reviewAccess = [requireUser, permit('client-review')];
const salesAccess = [requireUser, permit('salesmen')];
const accountAccess = [requireUser, permit('accounts')];
const write = guard('STAFF_WRITE');
const clientFieldsProjection = 'firstName lastName businessName gstNumber email phone city state status source plan paymentNote paymentProof calledAt submittedBy createdAt';
const formActions = {
  [ownPath + '/new']: { returnPath: ownPath, submit: 'Send for approval', callLog: true },
  [salesPath + '/new']: { returnPath: salesPath, submit: 'Create salesman' },
  [accountsPath + '/new']: { returnPath: accountsPath, submit: 'Create account' },
};
const customerRoles = ['user'];
const creationRoles = (actor) => [...customerRoles, ...staffGrants(actor).filter(role => role !== 'salesman' || can(actor, 'salesmen'))];

async function createClientAccount(profile, passwordHash, session, role = 'user') {
  const [client] = await User.create([{
    ...profile, name: `${profile.firstName} ${profile.lastName}`,
    role, verifiedAt: new Date(), passwordHash
  }], { session });
  return client;
}

async function saveSalesman(req, profile, passwordHash) {
  return auditable(req, 'salesman.created', async (session) => {
    const employeeId = await nextEmployeeId(session, 'salesman');
    const [account] = await User.create([{
      ...profile, employeeId,
      passwordHash, role: 'salesman', verifiedAt: new Date()
    }], { session });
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

const filterCollator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const cleanDistinct = (values) => [...new Set(values.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))].sort(filterCollator.compare);

async function requestList(req, path, scope, { showSubmitter = false } = {}) {
  const [rawSubmitterIds, rawStates, rawCities, rawPlans] = await Promise.all([
    showSubmitter ? ClientRequest.distinct('submittedBy', scope) : Promise.resolve([]),
    ClientRequest.distinct('state', scope),
    ClientRequest.distinct('city', scope),
    ClientRequest.distinct('plan.name', scope),
  ]);
  const submitterIds = rawSubmitterIds.filter(Boolean);
  const submitters = submitterIds.length
    ? await User.find({ _id: { $in: submitterIds } }, 'name email employeeId').sort({ name: 1, _id: 1 }).lean()
    : [];
  const controls = clientRequestControls({
    submitters,
    states: cleanDistinct(rawStates),
    cities: cleanDistinct(rawCities),
    plans: cleanDistinct(rawPlans),
    showSubmitter,
  });
  const { panel, values, filter } = workspaceFilter(req.query, path, controls, scope);
  const page = await listPage({
    model: ClientRequest, filter, fields: clientFieldsProjection,
    sort: byTime('createdAt', values.sort), query: req.query, panel, size: 20
  });
  const rowSubmitterIds = [...new Set(page.records.map((row) => row.submittedBy && String(row.submittedBy)).filter(Boolean))];
  const extraUsers = showSubmitter || !rowSubmitterIds.length ? []
    : await User.find({ _id: { $in: rowSubmitterIds } }, 'name email employeeId').lean();
  const submitterMap = new Map([...submitters, ...extraUsers].map((user) => [String(user._id), user]));
  return {
    ...page,
    records: page.records.map((row) => ({ ...row, submittedByInfo: row.submittedBy ? submitterMap.get(String(row.submittedBy)) || null : null })),
    workspaceFilters: panel,
    filterStatus: values.status || '',
  };
}

function clientNotice(query) {
  if (query.submitted === '1') return 'Client request submitted successfully.';
  if (query.revoked === '1') return 'Pending client request revoked and removed.';
  if (query.deleted === '1') return 'Client request deleted permanently.';
  if (typeof query.deletedCount === 'string' && /^\d{1,4}$/.test(query.deletedCount) && Number(query.deletedCount) > 0) {
    const count = Number(query.deletedCount);
    return `${count} reviewed client request${count === 1 ? '' : 's'} deleted permanently.`;
  }
  return '';
}

function selectedRequestIds(body) {
  const raw = Array.isArray(body?.ids) ? body.ids : typeof body?.ids === 'string' ? [body.ids] : [];
  return [...new Set(raw.filter((id) => objectId(id)))];
}

function showForm(res, title, action, fields, values = {}, error = '', status = 200, roles = [], extra = {}) {
  const safeValues = { ...values };
  delete safeValues.password;
  return res.status(status).page('onboarding-form', {
    title, action, fields, values: safeValues, error, passwordPattern, passwordHint, phonePatternHtml, gstPatternHtml, callLog: false,
    roles, plans: [], paymentProofOption: false, formatInrPrice, formatGstLabel, ...extra, ...formActions[action]
  });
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
        await queueClientWelcome(client, initial.data, config, session, requestOrigin(req, config));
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
    res.page('client-requests', { title: 'Salesman dashboard', ...data, summary, review: false, listPath: '/salesman', person: null, formatInrPrice, formatGstLabel, noticeMessage: clientNotice(req.query), deleteAction: ownPath + '/bulk-delete', returnTo: 'salesman' });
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
      if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => { });
      return renderStaffPricing(req, res, {
        pricing,
        selectedPlan,
        values: req.body || {},
        error: !selectedPlan ? 'Select an active pricing package first.' : 'Enter all required client details, a valid email, phone number, payment reference / UTR / note, and a valid 15-character GST number (if provided).',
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
            gstMode: selectedPlan.gstMode,
            gstRate: selectedPlan.gstRate,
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
    res.page('client-requests', { title: 'Manage clients', ...data, summary: [], review: false, listPath: ownPath, person: null, formatInrPrice, formatGstLabel, noticeMessage: clientNotice(req.query), deleteAction: ownPath + '/bulk-delete', returnTo: 'clients' });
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
      if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => { });
      return showForm(res, 'Submit a client request', ownPath + '/new', clientFields, req.body,
        planId && !selectedPlan ? 'Choose a valid active pricing package.' : 'Enter all required client details, a valid email, phone number, payment reference / UTR / note, and a valid 15-character GST number (if provided).',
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
              gstMode: selectedPlan.gstMode,
              gstRate: selectedPlan.gstRate,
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
    res.redirect(303, req.body?.returnTo === 'salesman' ? '/salesman' : ownPath);
  });
  router.post(ownPath + '/:id/revoke', ...submitAccess, write, async (req, res) => {
    const id = entryId(req);
    const existing = await ClientRequest.findOne({ _id: id, submittedBy: req.user._id }, 'status').lean();
    if (!existing) throw missingEntry();
    if (existing.status !== 'pending') throw workspaceError(409, 'Only pending client requests can be revoked.');
    let files = [];
    await auditable(req, 'client.revoked', async (session) => {
      const removed = await ClientRequest.findOneAndDelete({ _id: id, submittedBy: req.user._id, status: 'pending' }, { session }).select('paymentProof').lean();
      if (!removed) throw workspaceError(409, 'This request can no longer be revoked.');
      if (removed.paymentProof) {
        files = [removed.paymentProof];
        await purgeContentMediaFiles(files, session);
      }
      return id;
    });
    await discardAttachments(files);
    const dest = req.body?.returnTo === 'salesman' ? '/salesman?revoked=1' : ownPath + '?revoked=1';
    return res.redirect(303, dest);
  });
  router.post(ownPath + '/:id/delete', ...submitAccess, write, async (req, res) => {
    const id = entryId(req);
    const existing = await ClientRequest.findOne({ _id: id, submittedBy: req.user._id }, 'status').lean();
    if (!existing) throw missingEntry();
    if (existing.status === 'pending') throw workspaceError(409, 'Pending requests cannot be deleted. Revoke a pending request instead.');
    let files = [];
    await auditable(req, 'client.deleted', async (session) => {
      const removed = await ClientRequest.findOneAndDelete({ _id: id, submittedBy: req.user._id, status: { $in: ['approved', 'rejected'] } }, { session }).select('paymentProof').lean();
      if (!removed) throw workspaceError(409, 'Only approved or rejected requests can be deleted.');
      if (removed.paymentProof) {
        files = [removed.paymentProof];
        await purgeContentMediaFiles(files, session);
      }
      return id;
    });
    await discardAttachments(files);
    const dest = req.body?.returnTo === 'salesman' ? '/salesman?deleted=1' : ownPath + '?deleted=1';
    return res.redirect(303, dest);
  });
  router.post(ownPath + '/bulk-delete', ...submitAccess, write, async (req, res) => {
    const ids = selectedRequestIds(req.body);
    const back = req.body?.returnTo === 'salesman' ? '/salesman' : ownPath;
    if (!ids.length) return res.redirect(303, back);
    const pendingCount = await ClientRequest.countDocuments({ _id: { $in: ids }, submittedBy: req.user._id, status: 'pending' });
    if (pendingCount) throw workspaceError(409, 'Pending requests cannot be deleted. Deselect pending items or revoke them first.');
    let files = [];
    let removedCount = 0;
    await auditable(req, 'client.bulk-deleted', async (session) => {
      const filter = { _id: { $in: ids }, submittedBy: req.user._id, status: { $in: ['approved', 'rejected'] } };
      const rows = await ClientRequest.find(filter, 'paymentProof').session(session).lean();
      files = rows.map((row) => row.paymentProof).filter(Boolean);
      await purgeContentMediaFiles(files, session);
      const result = await ClientRequest.deleteMany(filter, { session });
      removedCount = result.deletedCount || 0;
      return `${removedCount} records`;
    });
    await discardAttachments(files);
    return res.redirect(303, `${back}?deletedCount=${removedCount}`);
  });

  router.get(requestsPath, ...reviewAccess, async (req, res) => {
    const data = await requestList(req, requestsPath, {}, { showSubmitter: true });
    res.page('client-requests', { title: 'Client requests', ...data, summary: [], review: true, listPath: requestsPath, person: null, formatInrPrice, formatGstLabel, noticeMessage: clientNotice(req.query), deleteAction: requestsPath + '/bulk-delete', returnTo: 'requests' });
  });
  router.post(requestsPath + '/bulk-delete', ...reviewAccess, write, async (req, res) => {
    const ids = selectedRequestIds(req.body);
    if (!ids.length) return res.redirect(303, requestsPath);
    const pendingCount = await ClientRequest.countDocuments({ _id: { $in: ids }, status: 'pending' });
    if (pendingCount) throw workspaceError(409, 'Pending requests cannot be deleted. Approve or reject them first.');
    let files = [];
    let removedCount = 0;
    await auditable(req, 'client.bulk-deleted', async (session) => {
      const filter = { _id: { $in: ids }, status: { $in: ['approved', 'rejected'] } };
      const rows = await ClientRequest.find(filter, 'paymentProof').session(session).lean();
      files = rows.map((row) => row.paymentProof).filter(Boolean);
      await purgeContentMediaFiles(files, session);
      const result = await ClientRequest.deleteMany(filter, { session });
      removedCount = result.deletedCount || 0;
      return `${removedCount} records`;
    });
    await discardAttachments(files);
    return res.redirect(303, `${requestsPath}?deletedCount=${removedCount}`);
  });
  router.post(requestsPath + '/:id/delete', ...reviewAccess, write, async (req, res) => {
    const id = entryId(req);
    const existing = await ClientRequest.findById(id, 'status').lean();
    if (!existing) throw missingEntry();
    if (existing.status === 'pending') throw workspaceError(409, 'Pending requests cannot be deleted. Approve or reject the request first.');
    let files = [];
    await auditable(req, 'client.deleted', async (session) => {
      const removed = await ClientRequest.findOneAndDelete({ _id: id, status: { $in: ['approved', 'rejected'] } }, { session }).select('paymentProof').lean();
      if (!removed) throw workspaceError(409, 'Only approved or rejected requests can be deleted.');
      if (removed.paymentProof) {
        files = [removed.paymentProof];
        await purgeContentMediaFiles(files, session);
      }
      return id;
    });
    await discardAttachments(files);
    return res.redirect(303, requestsPath + '?deleted=1');
  });
  router.get(requestsPath + '/:id/proof', ...reviewAccess, async (req, res) => {
    const row = await ClientRequest.findById(entryId(req), 'paymentProof').lean();
    if (!row?.paymentProof?.filename) throw missingEntry();
    return sendContentMedia(res, row.paymentProof, { inline: true });
  });
  async function showReview(req, res, error = '', status = 200) {
    const row = await ClientRequest.findById(entryId(req)).populate('submittedBy', 'name email employeeId role').lean();
    if (!row) throw missingEntry();
    const delivery = row.client ? await Job.findOne({ user: row.client, kind: 'client-welcome' }, 'status').lean() : null;
    return res.status(status).page('client-review', { title: 'Review client request', row, error, passwordPattern, passwordHint, delivery, formatInrPrice, formatGstLabel });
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
          const { firstName, lastName, businessName, gstNumber, email, phone, city, state } = row;
          const client = await createClientAccount({ firstName, lastName, businessName, gstNumber, email, phone, city, state }, hash, session);
          await ClientRequest.updateOne({ _id: id }, { $set: { client: client._id } }, { session });
          await queueClientWelcome(client, req.body.password, config, session, requestOrigin(req, config));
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
    const { panel, filter } = workspaceFilter(req.query, salesPath, [
      keyword(['name', 'email', 'employeeId', 'phone', 'city', 'state'], 'q', 'Name, employee ID or contact details'),
      keyword(['state'], 'state', 'State'),
      keyword(['city'], 'city', 'City'),
    ], { role: 'salesman' });
    const data = await listPage({
      model: User, filter, fields: 'name email employeeId phone city state suspendedAt',
      sort: { employeeId: 1, _id: 1 }, query: req.query, panel
    });
    res.page('salesmen', { title: 'Salesmen', ...data, workspaceFilters: panel });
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
  router.get(salesPath + '/:id/edit', ...salesAccess, async (req, res) => {
    const person = await User.findOne({ _id: entryId(req), role: 'salesman' }, 'name phone city state').lean();
    if (!person) throw missingEntry();
    const path = salesPath + '/' + person._id;
    return showForm(res, 'Edit salesman details', path + '/edit', salesmanProfileFields, person, '', 200, [],
      { returnPath: path, submit: 'Save details' });
  });
  router.post(salesPath + '/:id/edit', ...salesAccess, write, async (req, res) => {
    const id = entryId(req);
    const person = await User.findOne({ _id: id, role: 'salesman' }, 'name phone city state').lean();
    if (!person) throw missingEntry();
    const path = salesPath + '/' + id;
    const parsed = salesmanProfileInput.safeParse(req.body);
    if (!parsed.success) return showForm(res, 'Edit salesman details', path + '/edit', salesmanProfileFields,
      req.body, 'Enter a valid name, phone number, state and city.', 422, [], { returnPath: path, submit: 'Save details' });
    await User.updateOne({ _id: id, role: 'salesman' }, { $set: parsed.data });
    return res.redirect(303, path);
  });
  router.get(salesPath + '/:id', ...salesAccess, async (req, res) => {
    const id = entryId(req);
    const person = await User.findOne({ _id: id, role: 'salesman' }, 'name email employeeId phone city state').lean();
    if (!person) throw missingEntry();
    const listPath = salesPath + '/' + id;
    const [summary, data] = await Promise.all([metrics(person._id), requestList(req, listPath, { submittedBy: person._id })]);
    res.page('client-requests', { title: person.name, ...data, summary, review: true, listPath, person, formatInrPrice, formatGstLabel, noticeMessage: clientNotice(req.query), deleteAction: requestsPath + '/bulk-delete', returnTo: 'requests' });
  });
  return router;
}

import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { Attachment, Audit, Content, Directory, Enquiry, ImportRun, Tender, User } from './db.js';
import { commitImport, importTemplate, maxUpload, previewImport } from './imports.js';
import { csrf, objectId, permit, requireUser, throttle } from './security.js';
import { staffAccessRouter } from './staff-access.js';
import { clean, createSlug, directoryKinds, parseTender, slugify, tenderInputs, urlSafe } from './tenders.js';
import { attachmentRouter } from './attachments.js';

export const contentTitles = { about: 'About', help: 'Help and FAQ', privacy: 'Privacy', terms: 'Terms', disclaimer: 'Disclaimer',
  'refund-policy': 'Refund policy' };
const enquiriesStates = ['new', 'in-progress', 'resolved'];
const tendersStates = { publish: 'published', unpublish: 'draft', archive: 'archived' };
const invalid = (res, message) => res.status(422).page('message', { title: 'Check your submission', message });
const missing = (res) => res.status(404).page('message', { title: 'Record unavailable', message: 'The requested record could not be found.' });
const auditable = (req, action, operation) => mongoose.connection.transaction(async (session) => {
  const target = await operation(session);
  if (target) await Audit.create([{ actor: req.user._id, action, target: String(target) }], { session });
  return target;
});

export function adminRouter(config) {
  const router = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxUpload, files: 1, fields: 1, parts: 3 } });
  const tenderAccess = permit('tenders');
  const enquiryAccess = permit('enquiries');
  const accountAccess = permit('accounts');
  const contentAccess = permit('content');
  router.use(requireUser, permit('staff'));
  router.use(staffAccessRouter(config));
  router.use(attachmentRouter(config));
  router.param('id', (_req, res, next, id) => objectId(id) ? next() : missing(res));
  router.get('/tenders', tenderAccess, async (req, res) => {
    const q = clean(req.query.q);
    const page = /^\d+$/.test(req.query.page || '') ? Math.min(100, Math.max(1, Number(req.query.page))) : 1;
    const filter = q ? { $or: [{ reference: q }, { title: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }] } : {};
    const records = await Tender.find(filter, 'title source reference publication visibility updatedAt')
      .sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * 30).limit(31).maxTimeMS(3000).lean();
    res.page('admin-list', { title: 'Tender register', kind: 'tenders', records: records.slice(0, 30), page, more: records.length > 30, q });
  });
  router.get('/tenders/new', tenderAccess, (_req, res) => res.page('admin-tender', { title: 'Add a tender', record: {}, errors: {}, duplicates: [], fields: tenderInputs }));
  router.get('/tenders/:id', tenderAccess, async (req, res) => {
    const record = await Tender.findById(req.params.id, Object.keys(tenderInputs).join(' ') + ' publication amendments demo updatedAt').lean();
    if (!record) return missing(res);
    const duplicates = await Tender.find({ _id: { $ne: record._id }, $or: [
      { title: record.title, authority: record.authority }, ...(record.reference ? [{ reference: record.reference }] : []),
    ] }, 'title source reference').limit(10).lean();
    const attachments = await Attachment.find({ tender: record._id }, 'label scan released').sort({ createdAt: -1 }).limit(100).lean();
    res.page('admin-tender', { title: 'Edit tender', record, errors: {}, duplicates, fields: tenderInputs, attachments });
  });
  const edit = async (req, res) => {
    const { data, errors } = parseTender(req.body);
    const id = req.params.id;
    const amendment = clean(req.body.amendment, 500);
    const existing = id && await Tender.findById(id, 'publication amendments demo updatedAt').lean();
    if (id && !existing) return missing(res);
    if (existing && req.body.version !== existing.updatedAt.toISOString()) {
      return res.status(409).page('message', { title: 'Tender changed', message: 'Reload the tender and review the latest details before saving.' });
    }
    if (existing?.publication === 'published' && !amendment) errors.amendment = 'Summarise this change for the amendment history.';
    if (config.production && existing?.demo) return invalid(res, 'Demo records can only be edited outside production.');
    const candidates = { $or: [
      { title: data.title, authority: data.authority }, ...(data.referenceKey ? [{ referenceKey: data.referenceKey }] : []),
    ] };
    if (id) candidates._id = { $ne: id };
    const duplicates = data.title && data.authority ? await Tender.find(candidates, 'title source reference').limit(10).lean() : [];
    if (duplicates.some((row) => row.source === data.source) && data.referenceKey
      && await Tender.exists({ ...(id ? { _id: { $ne: id } } : {}), source: data.source, referenceKey: data.referenceKey })) {
      errors.reference = 'This source and reference identify an existing tender.';
    } else if (!id && duplicates.length && req.body.confirmDistinct !== 'yes') {
      errors.reference = 'Review the possible matches before creating a distinct notice.';
    }
    function retry() {
      res.status(422).page('admin-tender', { title: id ? 'Edit tender' : 'Add a tender',
        record: { ...existing, ...Object.fromEntries(Object.keys(tenderInputs).map((key) => [key, typeof req.body[key] === 'string' ? req.body[key].slice(0, 5000) : ''])) },
        errors, duplicates, fields: tenderInputs });
    }
    if (Object.keys(errors).length) return retry();
    let target;
    try {
      target = await auditable(req, id ? 'tender.updated' : 'tender.created', async (session) => {
        if (!id) {
          const [record] = await Tender.create([{ ...data, slug: createSlug(data.title) }], { session });
          return record._id;
        }
        const update = { $set: data };
        if (amendment) update.$push = { amendments: { note: amendment, at: new Date() } };
        const saved = await Tender.updateOne({ _id: id, updatedAt: existing.updatedAt }, update, { session });
        return saved.matchedCount ? id : null;
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      errors.reference = 'This source and reference identify an existing tender.';
      return retry();
    }
    if (!target) return res.status(409).page('message', { title: 'Tender changed', message: 'Reload the tender and review the latest details before saving.' });
    res.redirect(303, `/admin/tenders/${target}`);
  };
  router.post('/tenders/new', tenderAccess, edit);
  router.post('/tenders/:id', tenderAccess, edit);
  router.post('/tenders/:id/publication', tenderAccess, async (req, res) => {
    const action = clean(req.body.action);
    if (!Object.hasOwn(tendersStates, action)) return invalid(res, 'Choose a publication action.');
    const id = req.params.id;
    const target = await auditable(req, `tender.${action}`, async (session) => {
      const condition = { _id: id };
      if (action === 'publish') {
        condition.officialUrl = { $type: 'string' };
        condition.publication = { $ne: 'published' };
        if (config.production) condition.demo = false;
      }
      const values = { publication: tendersStates[action] };
      if (action === 'publish') values.publishedAt = new Date();
      const changed = await Tender.updateOne(condition, { $set: values }, { session });
      return changed.modifiedCount ? id : null;
    });
    if (!target) return invalid(res, 'The selected publication action is unavailable.');
    res.redirect(303, `/admin/tenders/${id}`);
  });

  router.get('/imports', tenderAccess, async (req, res) => res.page('admin-import', { title: 'Tender imports', run: null,
    records: await ImportRun.find({ actor: req.user._id }, 'name status createdAt').sort({ createdAt: -1 }).limit(30).lean() }));
  router.get('/imports/template.csv', tenderAccess, (_req, res) => res.attachment('golden-tender-import.csv').type('text/csv').send(importTemplate));
  router.post('/imports', tenderAccess, throttle(12), upload.single('file'), csrf, async (req, res) => {
    const run = await previewImport(req.user._id, req.file);
    res.redirect(303, `/admin/imports/${run._id}`);
  });
  router.get('/imports/:id', tenderAccess, async (req, res) => {
    const run = await ImportRun.findOne({ _id: req.params.id, actor: req.user._id }, 'name status rows createdAt').lean();
    if (!run) return missing(res);
    const rows = run.rows.map(({ number, outcome, data, errors, match }) => ({
      number, outcome, title: data.title, reference: data.reference, errors: Object.values(errors || {}), match: match?._id,
    }));
    res.page('admin-import', { title: run.name, run: { _id: run._id, status: run.status, rows }, records: [] });
  });
  router.post('/imports/:id/commit', tenderAccess, async (req, res) => {
    const selected = [req.body.correction].flat().filter((value) => typeof value === 'string' && /^\d{1,3}$/.test(value));
    const run = await commitImport(req.params.id, req.user._id, new Set(selected.map(Number)));
    if (!run) return missing(res);
    res.redirect(303, `/admin/imports/${req.params.id}`);
  });

  router.get('/directory', tenderAccess, async (_req, res) => res.page('admin-directory', { title: 'Tender directory',
    records: await Directory.find({}, 'kind name parent url').sort({ kind: 1, name: 1 }).limit(250).lean(), kinds: Object.keys(directoryKinds) }));
  router.post('/directory', tenderAccess, async (req, res) => {
    const kind = clean(req.body.kind);
    const name = clean(req.body.name);
    const parent = clean(req.body.parent);
    const url = clean(req.body.url, 1000);
    const id = req.body.id;
    const slug = slugify(name);
    if ((id && !objectId(id)) || !Object.hasOwn(directoryKinds, kind) || !slug || (url && !urlSafe(url))) return invalid(res, 'Enter a valid type, name and URL.');
    try {
      const target = await auditable(req, 'directory.saved', async (session) => {
        const data = { kind, name, slug, parent, url };
        const filter = id ? { _id: id } : { kind, slug };
        const record = await Directory.findOneAndUpdate(filter, { $set: data }, { upsert: !id, returnDocument: 'after', session });
        return record?._id;
      });
      if (!target) return missing(res);
    } catch (error) {
      if (error.code !== 11000) throw error;
      return invalid(res, 'This directory name already exists for the selected type.');
    }
    res.redirect(303, '/admin/directory');
  });

  router.get('/enquiries', enquiryAccess, async (_req, res) => res.page('admin-list', {
    title: 'Enquiries', kind: 'enquiries', records: await Enquiry.find({}, 'name email kind status createdAt').sort({ createdAt: -1 }).limit(50).lean(),
  }));
  router.get('/enquiries/:id', enquiryAccess, async (req, res) => {
    const record = await Enquiry.findById(req.params.id, 'name email phone message kind status assignedTo createdAt').lean();
    if (!record) return missing(res);
    const staff = await User.find({ role: { $in: ['support', 'admin', 'superadmin'] }, suspendedAt: null }, 'name').sort({ name: 1 }).limit(100).lean();
    res.page('admin-enquiry', { title: 'Enquiry', record, staff, states: enquiriesStates });
  });
  router.post('/enquiries/:id', enquiryAccess, async (req, res) => {
    const { status, assignee } = req.body;
    if (!enquiriesStates.includes(status) || (assignee && (!objectId(assignee)
      || !await User.exists({ _id: assignee, role: { $in: ['support', 'admin', 'superadmin'] }, suspendedAt: null })))) return invalid(res, 'Choose a valid status and assignee.');
    const id = req.params.id;
    if (!await auditable(req, 'enquiry.updated', async (session) => {
      const result = await Enquiry.updateOne({ _id: id }, { $set: { status, assignedTo: assignee || null } }, { session });
      return result.matchedCount && id;
    })) return missing(res);
    res.redirect(303, `/admin/enquiries/${id}`);
  });

  router.get('/accounts', accountAccess, async (req, res) => {
    const q = clean(req.query.q, 254).toLowerCase();
    const filter = q ? { email: q } : {};
    if (req.query.group === 'staff') return res.redirect('/admin/team');
    res.page('admin-list', { title: 'Account register', kind: 'accounts', q, records: await User.find(filter,
      'name email role verifiedAt suspendedAt alerts alertsConsentAt').sort({ createdAt: -1 }).limit(50).lean() });
  });

  router.get('/content', contentAccess, async (_req, res) => res.page('admin-content', { title: 'Public content',
    pages: contentTitles, records: await Content.find({}, 'slug title draftTitle draftBody publishedAt').lean() }));
  router.post('/content/:slug', contentAccess, async (req, res) => {
    const slug = req.params.slug;
    const title = clean(req.body.title, 120);
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    const action = clean(req.body.action);
    if (!Object.hasOwn(contentTitles, slug)) return missing(res);
    if (!title || !body || body.length > 25_000 || !['save', 'publish', 'unpublish'].includes(action)) return invalid(res, 'Enter a title and 1 to 25,000 characters of plain text.');
    await auditable(req, `content.${action}`, async (session) => {
      const data = { slug, draftTitle: title, draftBody: body };
      if (action === 'publish') Object.assign(data, { title, body, publishedAt: new Date() });
      if (action === 'unpublish') data.publishedAt = null;
      await Content.updateOne({ slug }, { $set: data }, { upsert: true, session });
      return slug;
    });
    res.redirect(303, '/admin/content');
  });

  router.get('/audit', permit('audit'), async (_req, res) => res.page('audit', { title: 'Audit history',
    records: await Audit.find({}, 'actor action target detail createdAt').sort({ createdAt: -1 }).limit(100).lean() }));
  return router;
}

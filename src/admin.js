import { Router } from 'express';
import multer from 'multer';
import { accountRoles, Attachment, Audit, Content, Directory, Enquiry, ImportRun, Tender, User } from './db.js';
import { commitImport, importTemplate, maxUpload, previewImport } from './imports.js';
import { csrf, objectId, permit, requireUser } from './security.js';
import { guard, runImport } from './traffic.js';
import { staffAccessRouter } from './staff-access.js';
import { clean, directoryKinds, parseTender, slugify, tenderInputs, urlSafe } from './tenders.js';
import { attachmentFields, attachmentRouter, discardAttachments, prepareAttachments, saveAttachments, tenderUploads } from './attachments.js';
import { registerCategoryRoutes, tenderCategorySuggestions } from './categories.js';
import { deptCatalog, deptErrors, deptKind, registerDeptRoutes } from './depts.js';
import { auditable, registerTrashRoutes, taxonomyLock, trashFilter } from './workspace-data.js';
import { registerSiteSettings } from './site-settings.js';
import { allocateTenderReference, createPublicSlug, previewTenderReference, refreshTenderReference } from './tender-references.js';
import { accountControls, auditControls, byName, byTime, contentControls, directoryControls, enquiryControls,
  importControls, importRowControls, listPage, tenderControls, workspaceFilter } from './workspace-filters.js';

export const contentTitles = { about: 'About', help: 'Help and FAQ', privacy: 'Privacy', terms: 'Terms', disclaimer: 'Disclaimer',
  'refund-policy': 'Refund policy' };
const enquiriesStates = ['new', 'in-progress', 'resolved'];
const tendersStates = { publish: 'published', unpublish: 'draft', archive: 'archived' };
const directoryTypes = Object.keys(directoryKinds).filter((kind) => ![deptKind, 'category', 'subcategory'].includes(kind));
const directoryOnly = { kind: { $in: directoryTypes } };
const enquiryStaff = { role: { $in: ['staff', 'admin', 'superadmin'] }, staffDuty: { $ne: 'tenders' } };
const invalid = (res, message) => res.status(422).page('message', { title: 'Check your submission', message });
const missing = (res) => res.status(404).page('message', { title: 'Record unavailable', message: 'The requested record could not be found.' });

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
  registerDeptRoutes(router);
  registerCategoryRoutes(router);
  registerSiteSettings(router);
  registerTrashRoutes(router, { path: '/tenders', model: Tender, permission: tenderAccess, name: 'tender', action: 'tender',
    label: 'title', values: { publication: 'draft', publishedAt: null } });
  registerTrashRoutes(router, { path: '/directory', model: Directory, permission: tenderAccess, name: 'directory entry',
    action: 'directory', base: directoryOnly });
  registerTrashRoutes(router, { path: '/enquiries', model: Enquiry, permission: enquiryAccess, name: 'enquiry', action: 'enquiry' });
  router.get('/tenders', tenderAccess, async (req, res) => {
    const trash = req.query.view === 'trash';
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/tenders', tenderControls, trashFilter(trash), trash ? { view: 'trash' } : {});
    const results = await listPage({ model: Tender, filter, fields: 'title authority department reference publicReference publication visibility updatedAt deletedAt',
      sort: values.sort === 'title' ? byName('title') : byTime('updatedAt', values.sort), query: req.query, panel });
    res.page('admin-list', { title: trash ? 'Tender trash' : 'Tender register', kind: 'tenders',
      ...results, workspaceFilters: panel, trash });
  });
  router.get('/tenders/new', tenderAccess, async (req, res) => {
    const [record, depts, suggestions] = await Promise.all([
      previewTenderReference(), deptCatalog(), tenderCategorySuggestions(),
    ]);
    res.page('admin-tender', {
      title: 'Add a tender', record, errors: {}, duplicates: [], fields: tenderInputs, depts, suggestions,
    });
  });
  router.get('/tenders/:id', tenderAccess, async (req, res) => {
    const record = await Tender.findOne({ _id: req.params.id, deletedAt: null }, Object.keys(tenderInputs).join(' ') + ' publication amendments demo updatedAt dummyNumber publicReference').lean();
    if (!record) return missing(res);
    const [duplicates, attachments, depts, suggestions] = await Promise.all([
      Tender.find({ _id: { $ne: record._id }, deletedAt: null, $or: [
        { title: record.title, authority: record.authority }, ...(record.reference ? [{ reference: record.reference }] : []),
      ] }, 'title authority department reference').limit(10).lean(),
      Attachment.find({ tender: record._id }, attachmentFields).sort({ createdAt: -1 }).limit(100).lean(),
      deptCatalog(),
      tenderCategorySuggestions(),
    ]);
    res.page('admin-tender', { title: 'Edit tender', record, errors: {}, duplicates, fields: tenderInputs, attachments, depts, suggestions });
  });
  const edit = async (req, res) => {
    const { data, errors } = parseTender(req.body);
    const id = req.params.id;
    const existing = id && await Tender.findOne({ _id: id, deletedAt: null }, 'reference publication demo updatedAt department dummyNumber publicReference referenceSequence createdAt').lean();
    if (id && !existing) return missing(res);
    if (existing && req.body.version !== existing.updatedAt.toISOString()) {
      return res.status(409).page('message', { title: 'Tender changed', message: 'Reload the tender and review the latest details before saving.' });
    }
    if (config.production && existing?.demo) return invalid(res, 'Demo records can only be edited outside production.');
    const candidates = { deletedAt: null, $or: [
      { title: data.title, authority: data.authority }, ...(data.referenceKey ? [{ referenceKey: data.referenceKey }] : []),
    ] };
    if (id) candidates._id = { $ne: id };
    const duplicates = data.title && data.authority ? await Tender.find(candidates, 'title authority department reference').limit(10).lean() : [];
    if (duplicates.some((row) => row.authority === data.authority) && data.referenceKey
      && await Tender.exists({ ...(id ? { _id: { $ne: id } } : {}), authority: data.authority, referenceKey: data.referenceKey })) {
      errors.reference = 'This authority and reference identify an existing tender.';
    } else if (!id && duplicates.length && req.body.confirmDistinct !== 'yes') {
      errors.reference = 'Review the possible matches before creating a distinct notice.';
    }
    async function retry() {
      const [depts, suggestions, attachments] = await Promise.all([
        deptCatalog(),
        tenderCategorySuggestions(),
        id ? Attachment.find({ tender: id }, attachmentFields).sort({ createdAt: -1 }).limit(100).lean() : [],
      ]);
      res.status(422).page('admin-tender', { title: id ? 'Edit tender' : 'Add a tender',
        record: { ...(existing || await previewTenderReference()), ...Object.fromEntries(Object.keys(tenderInputs).map((key) => [key, typeof req.body[key] === 'string' ? req.body[key].slice(0, 5000) : ''])) },
        errors, duplicates, fields: tenderInputs, depts, suggestions, attachments });
    }
    if (Object.keys(errors).length) return retry();
    let files;
    try {
      files = await prepareAttachments(req.files);
    } catch (error) {
      if (!error.attachmentError) throw error;
      errors.attachments = error.publicMessage;
      return retry();
    }
    let target;
    try {
      target = await auditable(req, id ? 'tender.updated' : 'tender.created', async (session) => {
        await taxonomyLock(session);
        Object.assign(errors, deptErrors(data, await deptCatalog(session), existing || {}));
        if (Object.keys(errors).length) return null;
        if (!id) {
          const assigned = await allocateTenderReference(session);
          const [record] = await Tender.create([{ ...data, ...assigned, slug: createPublicSlug(data.title, data.reference, assigned) }], { session });
          await saveAttachments(req.user._id, record._id, files, session);
          return record._id;
        }
        const update = { $set: data };
        await refreshTenderReference(update, existing, data.reference, session);
        const saved = await Tender.updateOne({ _id: id, deletedAt: null, updatedAt: existing.updatedAt }, update, { session });
        if (saved.matchedCount) await saveAttachments(req.user._id, id, files, session);
        return saved.matchedCount ? id : null;
      });
    } catch (error) {
      if (error.attachmentError) {
        errors.attachments = error.publicMessage;
      } else if (error.code === 11000) {
        errors.reference = 'This authority and reference identify an existing tender. Check both the register and Trash.';
      } else throw error;
    } finally { await discardAttachments(files); }
    if (Object.keys(errors).length) return retry();
    if (!target) return res.status(409).page('message', { title: 'Tender changed', message: 'Reload the tender and review the latest details before saving.' });
    res.redirect(303, `/admin/tenders/${target}`);
  };
  router.post('/tenders/new', tenderAccess, guard('STAFF_WRITE'), tenderUploads, csrf, edit);
  router.post('/tenders/:id', tenderAccess, guard('STAFF_WRITE'), tenderUploads, csrf, edit);
  router.post('/tenders/:id/publication', tenderAccess, async (req, res) => {
    const action = clean(req.body.action);
    if (!Object.hasOwn(tendersStates, action)) return invalid(res, 'Choose a publication action.');
    const id = req.params.id;
    const target = await auditable(req, `tender.${action}`, async (session) => {
      const condition = { _id: id, deletedAt: null };
      if (action === 'publish') {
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

  router.get('/imports', tenderAccess, async (req, res) => {
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/imports', importControls, { actor: req.user._id });
    const results = await listPage({ model: ImportRun, filter, fields: 'name status createdAt',
      sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query: req.query, panel });
    res.page('admin-import', { title: 'Tender imports', run: null, ...results, workspaceFilters: panel });
  });
  router.get('/imports/template.csv', tenderAccess, (_req, res) => res.attachment('golden-tender-import.csv').type('text/csv').send(importTemplate));
  router.post('/imports', tenderAccess, guard('IMPORT'), upload.single('file'), csrf, async (req, res) => runImport(req, res, async () => {
    const run = await previewImport(req.user._id, req.file);
    res.redirect(303, `/admin/imports/${run._id}`);
  }));
  router.get('/imports/:id', tenderAccess, async (req, res) => {
    const run = await ImportRun.findOne({ _id: req.params.id, actor: req.user._id }, 'name status rows createdAt').lean();
    if (!run) return missing(res);
    const { panel, values } = workspaceFilter(req.query, '/admin/imports/' + req.params.id, importRowControls);
    const query = values.q?.toLowerCase();
    const rows = run.rows.map(({ number, outcome, data, errors, match }) => ({
      number, outcome, title: data.title, reference: data.reference, errors: Object.values(errors || {}), match: match?._id,
    })).filter((row) => (!values.outcome || values.outcome === row.outcome)
      && (!query || [String(row.number), row.title, row.reference].some((value) => value?.toLowerCase().includes(query))));
    res.page('admin-import', { title: run.name, run: { _id: run._id, status: run.status, rows }, records: [], workspaceFilters: panel });
  });
  router.post('/imports/:id/commit', tenderAccess, guard('IMPORT'), async (req, res) => runImport(req, res, async () => {
    const selected = [req.body.correction].flat().filter((value) => typeof value === 'string' && /^\d{1,3}$/.test(value));
    const run = await commitImport(req.params.id, req.user._id, new Set(selected.map(Number)));
    if (!run) return missing(res);
    res.redirect(303, `/admin/imports/${req.params.id}`);
  }));

  router.get('/directory', tenderAccess, async (req, res) => {
    const trash = req.query.view === 'trash';
    const base = { ...directoryOnly, ...trashFilter(trash) };
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/directory', directoryControls(directoryTypes), base, trash ? { view: 'trash' } : {});
    const results = await listPage({ model: Directory, filter, fields: 'kind name parent url',
      sort: !values.sort || values.sort === 'name' ? { kind: 1, ...byName('name') } : byTime('updatedAt', values.sort), query: req.query, panel });
    res.page('admin-directory', { title: trash ? 'Directory trash' : 'Tender directory', trash,
      ...results, workspaceFilters: panel, kinds: directoryTypes });
  });
  router.post('/directory', tenderAccess, async (req, res) => {
    const kind = clean(req.body.kind);
    const name = clean(req.body.name);
    const parent = clean(req.body.parent);
    const url = clean(req.body.url, 1000);
    const id = req.body.id;
    const slug = slugify(name);
    if ((id && !objectId(id)) || !directoryTypes.includes(kind) || !slug || (url && !urlSafe(url))) return invalid(res, 'Enter a valid type, name and URL.');
    try {
      const target = await auditable(req, 'directory.saved', async (session) => {
        const data = { kind, name, slug, parent, url };
        const filter = id ? { ...directoryOnly, _id: id, deletedAt: null } : { kind, slug, deletedAt: null };
        const record = await Directory.findOneAndUpdate(filter, { $set: data }, { upsert: !id, returnDocument: 'after', session });
        return record?._id;
      });
      if (!target) return missing(res);
    } catch (error) {
      if (error.code !== 11000) throw error;
      return invalid(res, 'This directory name already exists for the selected type. Check the directory and Trash.');
    }
    res.redirect(303, '/admin/directory');
  });

  router.get('/enquiries', enquiryAccess, async (req, res) => {
    const trash = req.query.view === 'trash';
    const staff = await User.find(enquiryStaff, 'name').sort({ name: 1 }).limit(150).lean();
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/enquiries', enquiryControls(staff, req.user._id),
      trashFilter(trash), trash ? { view: 'trash' } : {});
    const results = await listPage({ model: Enquiry, filter, fields: 'name email kind status createdAt',
      sort: byTime('createdAt', values.sort), query: req.query, panel });
    res.page('admin-list', { title: trash ? 'Enquiry trash' : 'Enquiries', kind: 'enquiries', trash,
      ...results, workspaceFilters: panel });
  });
  router.get('/enquiries/:id', enquiryAccess, async (req, res) => {
    const record = await Enquiry.findOne({ _id: req.params.id, deletedAt: null }, 'name email phone message kind status assignedTo createdAt').lean();
    if (!record) return missing(res);
    const staff = await User.find({ ...enquiryStaff, suspendedAt: null }, 'name').sort({ name: 1 }).limit(100).lean();
    res.page('admin-enquiry', { title: 'Enquiry', record, staff, states: enquiriesStates });
  });
  router.post('/enquiries/:id', enquiryAccess, async (req, res) => {
    const { status, assignee } = req.body;
    if (!enquiriesStates.includes(status) || (assignee && (!objectId(assignee)
      || !await User.exists({ ...enquiryStaff, _id: assignee, suspendedAt: null })))) return invalid(res, 'Choose a valid status and assignee.');
    const id = req.params.id;
    if (!await auditable(req, 'enquiry.updated', async (session) => {
      const result = await Enquiry.updateOne({ _id: id, deletedAt: null }, { $set: { status, assignedTo: assignee || null } }, { session });
      return result.matchedCount && id;
    })) return missing(res);
    res.redirect(303, `/admin/enquiries/${id}`);
  });

  router.get('/accounts', accountAccess, async (req, res) => {
    if (req.query.group === 'staff') return res.redirect('/admin/team');
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/accounts', accountControls(accountRoles));
    const results = await listPage({ model: User, filter, fields: 'name email role verifiedAt suspendedAt alerts alertsConsentAt staffInvite.expiresAt',
      sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query: req.query, panel });
    res.page('admin-list', { title: 'Account register', kind: 'accounts', accountDeleted: req.query.deleted === '1',
      ...results, workspaceFilters: panel });
  });

  router.get('/content', contentAccess, async (req, res) => {
    const { panel, values } = workspaceFilter(req.query, '/admin/content', contentControls);
    const records = await Content.find({}, 'slug title draftTitle draftBody publishedAt').lean();
    const bySlug = new Map(records.map((record) => [record.slug, record]));
    const query = values.q?.toLowerCase();
    const pages = Object.fromEntries(Object.entries(contentTitles).filter(([slug, title]) => {
      const record = bySlug.get(slug);
      const state = record?.publishedAt ? 'published' : record ? 'draft' : 'unconfigured';
      const matches = !query || [slug, title, record?.title, record?.draftTitle].some((value) => value?.toLowerCase().includes(query));
      return matches && (!values.status || state === values.status);
    }));
    res.page('admin-content', { title: 'Public content', pages, records, workspaceFilters: panel });
  });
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

  router.get('/audit', permit('audit'), async (req, res) => {
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/audit', auditControls);
    const results = await listPage({ model: Audit, filter, fields: 'actor action target detail createdAt',
      sort: byTime('createdAt', values.sort), query: req.query, panel });
    res.page('audit', { title: 'Audit history', ...results, workspaceFilters: panel });
  });
  return router;
}

import { Router } from 'express';
import multer from 'multer';
import { accountRoles, Attachment, Audit, Content, Directory, Enquiry, ImportRun, Tender, User } from './db.js';
import { buildExportFile, buildTemplateFile, commitImport, importColumns, maxUpload, previewImport } from './imports.js';
import { can, csrf, objectId, permit, requireUser } from './security.js';
import { guard, runImport } from './traffic.js';
import { staffAccessRouter } from './staff-access.js';
import { activeWindow, clean, cleanupExpiredTenders, directoryKinds, formatDateTimeInput, localDay, oldWindow, parseTender, slugify, tenderInputs, urlSafe } from './tenders.js';
import { attachmentFields, attachmentRouter, discardAttachments, prepareAttachments, purgeTenderData, saveAttachments, tenderUploads } from './attachments.js';
import { registerCategoryRoutes, tenderCategorySuggestions } from './categories.js';
import { deptCatalog, deptErrors, deptKind, registerDeptRoutes } from './depts.js';
import { auditable, registerDeleteRoutes, taxonomyLock } from './workspace-data.js';
import { registerSiteSettings } from './site-settings.js';
import { registerServicesRoutes } from './services.js';
import { allocateTenderReference, createPublicSlug, previewTenderReference, refreshTenderReference } from './tender-references.js';
import { accountControls, auditControls, byName, byTime, contentControls, directoryControls, enquiryControls,
  importControls, importRowControls, listPage, tenderControls, workspaceFilter } from './workspace-filters.js';

export const contentTitles = { about: 'About', help: 'Help and FAQ', privacy: 'Privacy', terms: 'Terms', disclaimer: 'Disclaimer',
  'refund-policy': 'Refund policy', 'dpdp-policy': 'DPDP Act policy' };
const editableContentTitles = { ...contentTitles, 'homepage-testimonials': 'Homepage testimonials' };
export function parseTestimonials(body) {
  const blocks = String(body || '').trim().split(/\r?\n\s*\r?\n/).filter(Boolean);
  if (!blocks.length || blocks.length > 12) return null;
  const testimonials = blocks.map(block => {
    const [identity, ...lines] = block.split(/\r?\n/);
    const [name, company, ...extra] = identity.split('|').map(value => value.trim());
    const quote = lines.join('\n').trim();
    return name && company && !extra.length && name.length <= 120 && company.length <= 120 && quote && quote.length <= 1500
      ? { name, company, quote } : null;
  });
  return testimonials.every(Boolean) ? testimonials : null;
}

const enquiriesStates = ['new', 'in-progress', 'resolved'];
const tendersStates = { publish: 'published', unpublish: 'draft', archive: 'archived' };
const directoryTypes = Object.keys(directoryKinds).filter((kind) => ![deptKind, 'category', 'subcategory'].includes(kind));
const directoryOnly = { kind: { $in: directoryTypes } };
const enquiryStaff = { role: { $in: ['staff', 'admin', 'superadmin'] }, $or: [
  { role: 'superadmin' }, { featurePermissions: 'enquiries' },
  { featurePermissions: { $exists: false }, staffDuty: { $ne: 'tenders' } },
] };
const invalid = (res, message) => res.status(422).page('message', { title: 'Check your submission', message });
const missing = (res) => res.status(404).page('message', { title: 'Record unavailable', message: 'The requested record could not be found.' });

export function adminRouter(config) {
  const router = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxUpload, files: 1, fields: 1, parts: 3 } });
  const tenderAccess = permit('tenders');
  const importAccess = permit('imports');
  const directoryAccess = permit('directory');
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
  registerServicesRoutes(router);
  registerDeleteRoutes(router, {
    path: '/tenders', model: Tender, permission: tenderAccess, name: 'tender', action: 'tender', label: 'title',
    async onDelete(record, session) {
      await taxonomyLock(session);
      const removedAttachments = await purgeTenderData([record._id], session);
      return () => discardAttachments(removedAttachments);
    },
  });
  registerDeleteRoutes(router, { path: '/directory', model: Directory, permission: directoryAccess, name: 'directory entry',
    action: 'directory', base: directoryOnly });
  registerDeleteRoutes(router, { path: '/enquiries', model: Enquiry, permission: enquiryAccess, name: 'enquiry', action: 'enquiry' });
  router.get('/tenders', tenderAccess, async (req, res) => {
    await cleanupExpiredTenders();
    const oldView = clean(req.query.lifecycle) === 'old';
    const base = oldView ? oldWindow() : activeWindow();
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/tenders', tenderControls, base);
    const results = await listPage({ model: Tender, filter, fields: 'title authority department reference publicReference publication visibility closingDate updatedAt',
      sort: values.sort === 'title' ? byName('title') : byTime('updatedAt', values.sort), query: req.query, panel });
    res.page('admin-list', { title: oldView ? 'Old tenders' : 'Tender register', kind: 'tenders',
      ...results, workspaceFilters: panel, oldView, statusMessage: clean(req.query.status, 40) });
  });
  router.post('/tenders/bulk-delete', tenderAccess, guard('STAFF_WRITE'), async (req, res) => {
    const ids = [...new Set([req.body.ids].flat().filter((id) => objectId(id)))].slice(0, 100);
    const targetPath = clean(req.body.returnTo) === 'old' ? '/admin/tenders?lifecycle=old' : '/admin/tenders';
    if (!ids.length) return res.redirect(303, targetPath);
    let removedAttachments = [];
    await auditable(req, 'tender.bulk.deleted', async (session) => {
      await taxonomyLock(session);
      const found = await Tender.find({ _id: { $in: ids } }, '_id').session(session).lean();
      if (!found.length) return null;
      const foundIds = found.map((item) => item._id);
      removedAttachments = await purgeTenderData(foundIds, session);
      await Tender.deleteMany({ _id: { $in: foundIds } }, { session });
      return `${foundIds.length} tenders`;
    });
    await discardAttachments(removedAttachments);
    res.redirect(303, targetPath + (targetPath.includes('?') ? '&' : '?') + 'status=bulk-deleted');
  });
  router.get('/tenders/new', tenderAccess, async (req, res) => {
    const now = new Date();
    const [preview, depts, suggestions] = await Promise.all([
      previewTenderReference(now), deptCatalog(), tenderCategorySuggestions(),
    ]);
    res.page('admin-tender', {
      title: 'Add a tender', record: { ...preview, noticeDate: now.toISOString() },
      errors: {}, duplicates: [], fields: tenderInputs, depts, suggestions, minDateTime: formatDateTimeInput(now),
    });
  });
  router.get('/tenders/:id', tenderAccess, async (req, res) => {
    const record = await Tender.findOne({ _id: req.params.id }, Object.keys(tenderInputs).join(' ') + ' publication amendments demo updatedAt dummyNumber publicReference').lean();
    if (!record) return missing(res);
    const [duplicates, attachments, depts, suggestions] = await Promise.all([
      Tender.find({ _id: { $ne: record._id }, $or: [
        { title: record.title, authority: record.authority }, ...(record.reference ? [{ reference: record.reference }] : []),
      ] }, 'title authority department reference').limit(10).lean(),
      Attachment.find({ tender: record._id }, attachmentFields).sort({ createdAt: -1 }).limit(100).lean(),
      deptCatalog(),
      tenderCategorySuggestions(),
    ]);
    res.page('admin-tender', { title: 'Edit tender', record, errors: {}, duplicates, fields: tenderInputs, attachments, depts, suggestions, minDateTime: formatDateTimeInput(new Date()) });
  });
  const edit = async (req, res) => {
    const { data, errors } = parseTender(req.body);
    const id = req.params.id;
    const now = new Date();
    const existing = id && await Tender.findOne({ _id: id }, 'reference publication demo updatedAt department dummyNumber publicReference referenceSequence createdAt noticeDate closingDate').lean();
    if (id && !existing) return missing(res);
    if (existing && req.body.version !== existing.updatedAt.toISOString()) {
      return res.status(409).page('message', { title: 'Tender changed', message: 'Reload the tender and review the latest details before saving.' });
    }
    if (config.production && existing?.demo) return invalid(res, 'Demo records can only be edited outside production.');
    const graceCutoff = new Date(now.getTime() - 15 * 60_000);
    const todayIst = localDay(now.toISOString());
    if (!id && !data.noticeDate && !errors.noticeDate) {
      data.noticeDate = now.toISOString();
      data.noticeDay = todayIst;
    }
    if (!errors.noticeDate && data.noticeDate && (!id || data.noticeDate !== existing.noticeDate)) {
      const noticeEnd = data.noticeDate.length === 10 ? new Date(`${data.noticeDate}T23:59:59.999+05:30`) : new Date(data.noticeDate);
      if (noticeEnd < graceCutoff || localDay(data.noticeDate) < todayIst) {
        errors.noticeDate = 'Select today with the current or a future date and time.';
      }
    }
    if (!errors.closingDate && data.closingAt && (!id || data.closingDate !== existing.closingDate) && data.closingAt <= graceCutoff) {
      errors.closingDate = 'Closing date and time cannot be in the past.';
    }
    const candidates = { $or: [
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
        errors, duplicates, fields: tenderInputs, depts, suggestions, attachments, minDateTime: formatDateTimeInput(new Date()) });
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
        const saved = await Tender.updateOne({ _id: id, updatedAt: existing.updatedAt }, update, { session });
        if (saved.matchedCount) await saveAttachments(req.user._id, id, files, session);
        return saved.matchedCount ? id : null;
      });
    } catch (error) {
      if (error.attachmentError) {
        errors.attachments = error.publicMessage;
      } else if (error.code === 11000) {
        errors.reference = 'This authority and reference identify an existing tender. Check the register.';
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
      const condition = { _id: id };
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

  router.get('/imports', importAccess, async (req, res) => {
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/imports', importControls, { actor: req.user._id });
    const [results, depts] = await Promise.all([
      listPage({ model: ImportRun, filter, fields: 'name status createdAt',
        sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query: req.query, panel }),
      deptCatalog(),
    ]);
    res.page('admin-import', { title: 'Tender imports', run: null, columns: importColumns, depts, ...results, workspaceFilters: panel });
  });
  router.get('/imports/template.csv', importAccess, async (_req, res) => {
    const depts = await deptCatalog();
    res.attachment('golden-tender-template.csv').type('text/csv; charset=utf-8').send(await buildTemplateFile('csv', depts[0]?.name || ''));
  });
  router.get('/imports/template.xlsx', importAccess, async (_req, res) => {
    const depts = await deptCatalog();
    res.attachment('golden-tender-template.xlsx')
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .send(await buildTemplateFile('xlsx', depts[0]?.name || ''));
  });
  router.get('/imports/export.csv', importAccess, async (_req, res) => {
    res.attachment('golden-tenders-export.csv').type('text/csv; charset=utf-8').send(await buildExportFile('csv'));
  });
  router.get('/imports/export.xlsx', importAccess, async (_req, res) => {
    res.attachment('golden-tenders-export.xlsx')
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .send(await buildExportFile('xlsx'));
  });
  router.post('/imports', importAccess, guard('IMPORT'), upload.single('file'), csrf, async (req, res) => runImport(req, res, async () => {
    const run = await previewImport(req.user._id, req.file);
    res.redirect(303, `/admin/imports/${run._id}`);
  }));
  router.get('/imports/:id', importAccess, async (req, res) => {
    const run = await ImportRun.findOne({ _id: req.params.id, actor: req.user._id }, 'name status rows createdAt').lean();
    if (!run) return missing(res);
    const { panel, values } = workspaceFilter(req.query, '/admin/imports/' + req.params.id, importRowControls);
    const query = values.q?.toLowerCase();
    const rows = run.rows.map(({ number, outcome, data, errors, match }) => ({
      number, outcome, title: data.title, reference: data.reference, errors: Object.values(errors || {}), match: match?._id,
    })).filter((row) => (!values.outcome || values.outcome === row.outcome)
      && (!query || [String(row.number), row.title, row.reference].some((value) => value?.toLowerCase().includes(query))));
    const requested = clean(req.query.page, 12);
    const page = /^\d{1,4}$/.test(requested) ? Math.min(200, Math.max(1, Number(requested))) : 1;
    const rowSize = 25;
    const start = (page - 1) * rowSize;
    const link = (number) => {
      const params = new URLSearchParams({ ...panel.preserve, ...panel.values, ...(number > 1 ? { page: String(number) } : {}) });
      return params.toString() ? `${panel.path}?${params}` : panel.path;
    };
    const pager = {
      page,
      previous: page > 1 ? link(page - 1) : '',
      next: rows.length > start + rowSize && page < 200 ? link(page + 1) : '',
    };
    res.page('admin-import', {
      title: run.name, run: { _id: run._id, status: run.status, rows: rows.slice(start, start + rowSize) },
      records: [], pager, workspaceFilters: panel,
    });
  });
  router.post('/imports/:id/commit', importAccess, guard('IMPORT'), async (req, res) => runImport(req, res, async () => {
    const selected = [req.body.correction].flat().filter((value) => typeof value === 'string' && /^\d{1,4}$/.test(value));
    const publish = req.body.publish === 'yes';
    const run = await commitImport(req.params.id, req.user._id, new Set(selected.map(Number)), { publish });
    if (!run) return missing(res);
    res.redirect(303, `/admin/imports/${req.params.id}`);
  }));

  router.get('/directory', directoryAccess, async (req, res) => {
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/directory', directoryControls(directoryTypes), directoryOnly);
    const results = await listPage({ model: Directory, filter, fields: 'kind name parent url',
      sort: !values.sort || values.sort === 'name' ? { kind: 1, ...byName('name') } : byTime('updatedAt', values.sort), query: req.query, panel });
    res.page('admin-directory', { title: 'Tender directory',
      ...results, workspaceFilters: panel, kinds: directoryTypes });
  });
  router.post('/directory', directoryAccess, async (req, res) => {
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
        const filter = id ? { ...directoryOnly, _id: id } : { kind, slug };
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

  router.get('/enquiries', enquiryAccess, async (req, res) => {
    const staff = await User.find(enquiryStaff, 'name').sort({ name: 1 }).limit(150).lean();
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/enquiries', enquiryControls(staff, req.user._id));
    const results = await listPage({ model: Enquiry, filter, fields: 'name email kind status createdAt',
      sort: byTime('createdAt', values.sort), query: req.query, panel });
    res.page('admin-list', { title: 'Enquiries', kind: 'enquiries', ...results, workspaceFilters: panel });
  });
  router.get('/enquiries/:id', enquiryAccess, async (req, res) => {
    const record = await Enquiry.findOne({ _id: req.params.id }, 'name email phone message kind status assignedTo createdAt').lean();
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
      const result = await Enquiry.updateOne({ _id: id }, { $set: { status, assignedTo: assignee || null } }, { session });
      return result.matchedCount && id;
    })) return missing(res);
    res.redirect(303, `/admin/enquiries/${id}`);
  });

  router.get('/accounts', accountAccess, async (req, res) => {
    if (req.query.group === 'staff') return res.redirect('/admin/team');
    const roles = !can(req.user, 'team') ? ['user'] : req.user.role === 'staff' ? ['user', 'staff', 'salesman'] : accountRoles;
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/accounts', accountControls(roles), { role: { $in: roles } });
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
    const pages = Object.fromEntries(Object.entries(editableContentTitles).filter(([slug, title]) => {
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
    if (!Object.hasOwn(editableContentTitles, slug)) return missing(res);
    if (!title || !body || body.length > 25_000 || !['save', 'publish', 'unpublish'].includes(action)) return invalid(res, 'Enter a title and 1 to 25,000 characters of plain text.');
    if (slug === 'homepage-testimonials' && action === 'publish' && !parseTestimonials(body)) return invalid(res, 'Enter each approved testimonial as Name | Company on the first line, followed by the exact quote. Separate entries with a blank line.');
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

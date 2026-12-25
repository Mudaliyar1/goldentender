import { Router } from 'express';
import { accountRoles, Attachment, Content, Enquiry, ImportRow, ImportRun, Tender, User } from './db.js';
import { buildExportFile, buildTemplateFile, commitImport, importColumns } from './imports.js';
import { importUpload, queueCommit, queueImport } from './large-imports.js';
import { activeTenderDeletions, queueSelectedTenderDeletion, selectedTenderDeletionStatus } from './tender-deletion.js';
import { can, csrf, objectId, permit, requireUser } from './security.js';
import { guard, runImport } from './traffic.js';
import { staffAccessRouter } from './staff-access.js';
import { activeWindow, clean, cleanupExpiredTenders, escapePattern, formatDateTimeInput, localDay, oldWindow, parseTender, slugify, tenderInputs } from './tenders.js';
import { attachmentFields, attachmentRouter, commitContentMediaStaging, contentUploads, discardAttachments, formatAttachmentSize, prepareAttachments, purgeContentMediaFiles, purgeTenderData, saveAttachments, tenderUploads } from './attachments.js';
import { invalidateSeoCache } from './seo.js';
import { queueIndexNowTenders } from './indexnow.js';
import { registerCategoryRoutes, tenderCategorySuggestions } from './categories.js';
import { deptCatalog, deptErrors, ensureDepts, registerDeptRoutes } from './depts.js';
import { auditable, registerDeleteRoutes, taxonomyLock } from './workspace-data.js';
import { registerSiteSettings } from './site-settings.js';
import { registerSectionRoutes } from './sections.js';
import { registerSubscriberRoutes } from './subscribers.js';
import { allocateTenderReference, createPublicSlug, previewTenderReference, refreshTenderReference } from './tender-references.js';
import { registerAuditRoutes } from './audit.js';
import { accountControls, buildTenderControls, byName, byTime, contentControls, enquiryControls,
  importControls, importRowControls, listPage, workspaceFilter } from './workspace-filters.js';

export const contentTitles = { help: 'Help and FAQ', privacy: 'Privacy', terms: 'Terms', disclaimer: 'Disclaimer',
  'refund-policy': 'Refund policy', 'dpdp-policy': 'DPDP Act policy' };
const editableContentTitles = { ...contentTitles, 'homepage-testimonials': 'Homepage testimonials' };
export const reservedContentSlugs = new Set([
  ...Object.keys(editableContentTitles), 'about', 'homepage-explore', 'homepage-faq', 'services', 'pricing', 'website-pricing', 'tenders', 'browse', 'contact', 'callback', 'subscribe', 'site-map',
  'login', 'register', 'logout', 'recover', 'resend', 'reset', 'verify', 'verify-code',
  'unsubscribe', 'account', 'admin', 'super-admin', 'salesman', 'staff', 'staff-auth', 'staff-invite',
  'api', 'auth', 'assets', 'sitemaps', 'page-media', 'healthz', 'robots.txt', 'sitemap.xml', 'sitemap.txt',
  'llms.txt', 'llms-full.txt', 'favicon.ico',
]);
const validCustomSlug = (value) => /^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/.test(value) && !reservedContentSlugs.has(value);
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
const enquiryStaff = { role: { $in: ['staff', 'admin', 'superadmin'] }, $or: [
  { role: 'superadmin' }, { featurePermissions: 'enquiries' },
  { featurePermissions: { $exists: false }, staffDuty: { $ne: 'tenders' } },
] };
const invalid = (res, message) => res.status(422).page('message', { title: 'Check your submission', message });
const missing = (res) => res.status(404).page('message', { title: 'Record unavailable', message: 'The requested record could not be found.' });

export function adminRouter(config) {
  const router = Router();
  const tenderAccess = permit('tenders');
  const importAccess = permit('imports');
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
  registerSectionRoutes(router);
  registerSubscriberRoutes(router, config);
  registerDeleteRoutes(router, {
    path: '/tenders', model: Tender, permission: tenderAccess, name: 'tender', action: 'tender', label: 'title',
    async onDelete(record, session) {
      await taxonomyLock(session);
      const removedAttachments = await purgeTenderData([record._id], session);
      return () => discardAttachments(removedAttachments);
    },
  });
  registerDeleteRoutes(router, { path: '/enquiries', model: Enquiry, permission: enquiryAccess, name: 'enquiry', action: 'enquiry' });
  router.get('/tenders', tenderAccess, async (req, res) => {
    await cleanupExpiredTenders();
    const lifecycle = ['active', 'old', 'all'].includes(req.query.lifecycle) ? req.query.lifecycle : 'active';
    const oldView = lifecycle === 'old';
    const base = lifecycle === 'all' ? {} : oldView ? oldWindow() : activeWindow();
    const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
    const cleanValues = (items) => [...new Set(items.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))].sort(collator.compare);
    const [rawDepts, rawCats, rawSubs, rawStates, rawCities] = await Promise.all([
      Tender.distinct('department', base),
      Tender.distinct('category', base),
      Tender.distinct('subcategory', base),
      Tender.distinct('state', base),
      Tender.distinct('city', base),
    ]);
    const controls = buildTenderControls({
      departments: cleanValues(rawDepts),
      categories: cleanValues(rawCats),
      subcategories: cleanValues(rawSubs),
      states: cleanValues(rawStates),
      cities: cleanValues(rawCities),
    });
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/tenders', controls, base);
    panel.preserve = { lifecycle };
    panel.clear = `/admin/tenders?lifecycle=${lifecycle}`;
    const results = await listPage({ model: Tender, filter, fields: 'title authority department reference publicReference publication visibility closingDate updatedAt',
      sort: values.sort === 'title' ? byName('title') : byTime('updatedAt', values.sort), query: req.query, panel,
      size: Math.min(10000, Math.max(1, /^\d{1,6}$/.test(String(req.query.size)) ? Number(req.query.size) : 20)) });
    const deletionTasks = await activeTenderDeletions(req.user._id);
    res.page('admin-list', { title: oldView ? 'Old tenders' : 'Tender register', kind: 'tenders',
      ...results, workspaceFilters: panel, oldView, deletionTasks, statusMessage: clean(req.query.status, 40) });
  });
  router.get('/tenders/deletions/progress', tenderAccess, async (req, res) => {
    const tasks = await activeTenderDeletions(req.user._id);
    return res.set('Cache-Control', 'no-store').json(tasks);
  });
  router.post('/tenders/bulk-delete', tenderAccess, guard('STAFF_WRITE'), async (req, res) => {
    const ids = [...new Set([req.body.ids].flat().filter((id) => objectId(id)))];
    if (ids.length > 10000) return invalid(res, 'Select up to 10,000 tenders per request.');
    if (!ids.length) return res.redirect(303, '/admin/tenders');
    await auditable(req, 'tender.bulk.deletion-queued', async session => {
      await queueSelectedTenderDeletion(req.user._id, ids, session);
      return `${ids.length} selected tenders`;
    });
    const lifecycle = ['active', 'old', 'all'].includes(req.body.returnTo) ? req.body.returnTo : 'active';
    return res.redirect(303, `/admin/tenders?${new URLSearchParams({ lifecycle })}`);
  });
  router.get('/tenders/deletion/:task', tenderAccess, async (req, res) => {
    if (!/^[a-f\d-]{36}$/.test(req.params.task)) return missing(res);
    const task = await selectedTenderDeletionStatus(req.params.task, req.user._id);
    if (!task) return missing(res);
    return res.set('Cache-Control', 'no-store').json({ status: task.status, deleted: task.deleted, total: task.total });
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
    if (req.query.view === 'details') {
      const attachments = await Attachment.find({ tender: record._id }, attachmentFields).sort({ createdAt: -1 }).limit(100).lean();
      return res.page('admin-tender-details', { title: 'Tender details', record, fields: tenderInputs, attachments });
    }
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
        Object.assign(errors, deptErrors(data));
        if (Object.keys(errors).length) return null;
        if (data.department) {
          const deptMap = await ensureDepts([data.department], session);
          data.department = deptMap.get(data.department.toLowerCase()) || data.department;
        }
        if (!id) {
          const assigned = await allocateTenderReference(session);
          const [record] = await Tender.create([{ ...data, ...assigned, slug: createPublicSlug(data.title, data.reference, assigned) }], { session });
          await saveAttachments(req.user._id, record._id, files, session);
          await queueIndexNowTenders({ _id: record._id }, session);
          return record._id;
        }
        const update = { $set: data };
        await refreshTenderReference(update, existing, data.reference, session);
        await queueIndexNowTenders({ _id: id }, session);
        const saved = await Tender.updateOne({ _id: id, updatedAt: existing.updatedAt }, update, { session });
        if (saved.matchedCount) await queueIndexNowTenders({ _id: id }, session);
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
    invalidateSeoCache();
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
      await queueIndexNowTenders(condition, session);
      const changed = await Tender.updateOne(condition, { $set: values }, { session });
      if (changed.modifiedCount) await queueIndexNowTenders({ _id: id }, session);
      return changed.modifiedCount ? id : null;
    });
    if (!target) return invalid(res, 'The selected publication action is unavailable.');
    invalidateSeoCache();
    res.redirect(303, `/admin/tenders/${id}`);
  });

  router.get('/imports', importAccess, async (req, res) => {
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/imports', importControls, { actor: req.user._id });
    const [results, depts] = await Promise.all([
      listPage({ model: ImportRun, filter, fields: 'name status createdAt',
        sort: values.sort === 'name' ? byName('name') : byTime('createdAt', values.sort), query: req.query, panel }),
      deptCatalog(),
    ]);
    res.page('admin-import', { title: 'Tender imports', run: null, columns: importColumns, depts, ...results, workspaceFilters: panel,
      importLimits: { mb: res.locals.site.importMaxMb, rows: res.locals.site.importMaxRows } });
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
  router.post('/imports', importAccess, guard('IMPORT'), importUpload, csrf, async (req, res) => {
    const run = await queueImport(req.user._id, req.file, res.locals.site, req);
    res.redirect(303, `/admin/imports/${run._id}`);
  });
  router.get('/imports/:id/progress', importAccess, async (req, res) => {
    const run = await ImportRun.findOne({ _id: req.params.id, actor: req.user._id, streaming: true },
      'status processedRows totalRows createdRows updatedRows error').lean();
    if (!run) return res.status(404).json({ error: 'Import not found.' });
    res.set('Cache-Control', 'no-store').json(run);
  });
  router.get('/imports/:id', importAccess, async (req, res) => {
    const large = await ImportRun.findOne({ _id: req.params.id, actor: req.user._id, streaming: true },
      'name status processedRows totalRows createdRows updatedRows correctionCount error failedPhase').lean();
    if (large) {
      const { panel, values } = workspaceFilter(req.query, '/admin/imports/' + req.params.id, importRowControls);
      const filter = { run: large._id };
      if (values.outcome) filter.outcome = values.outcome;
      if (values.q) {
        const regex = new RegExp(escapePattern(values.q), 'i');
        const choices = [{ 'data.title': regex }, { 'data.reference': regex }];
        if (/^\d{1,7}$/.test(values.q)) choices.push({ number: Number(values.q) });
        filter.$or = choices;
      }
      const page = Math.max(1, Math.min(40000, Number.parseInt(clean(req.query.page, 12), 10) || 1));
      const size = 25;
      const [rows, total] = await Promise.all([
        ImportRow.find(filter, 'number outcome data validationIssues match selected').sort({ number: 1 }).skip((page - 1) * size).limit(size).lean(),
        ImportRow.countDocuments(filter),
      ]);
      const link = number => {
        const params = new URLSearchParams({ ...panel.preserve, ...panel.values, ...(number > 1 ? { page: String(number) } : {}) });
        return panel.path + (params.size ? '?' + params : '');
      };
      const pager = { page, pages: Math.max(1, Math.ceil(total / size)), total, previous: page > 1 ? link(page - 1) : '',
        next: page * size < total ? link(page + 1) : '' };
      const shown = rows.map(row => ({ number: row.number, outcome: row.outcome, title: row.data?.title,
        reference: row.data?.reference, errors: Object.values(row.validationIssues || {}), match: row.match?._id }));
      return res.page('admin-import', { title: large.name, run: { ...large, rows: shown, streaming: true,
        correctionCount: large.correctionCount || 0 }, records: [], pager, workspaceFilters: panel });
    }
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
    const correctionCount = run.rows.filter((row) => row.outcome === 'correction').length;
    res.page('admin-import', {
      title: run.name, run: { _id: run._id, status: run.status, rows: rows.slice(start, start + rowSize), correctionCount },
      records: [], pager, workspaceFilters: panel,
    });
  });
  router.post('/imports/:id/cancel', importAccess, guard('IMPORT'), async (req, res) => {
    const run = await ImportRun.findOneAndUpdate({ _id: req.params.id, actor: req.user._id, streaming: true,
      status: { $in: ['queued', 'processing', 'committing', 'preview'] } }, { $set: { status: 'cancelling' } });
    if (!run) return missing(res);
    return res.redirect(303, `/admin/imports/${run._id}`);
  });
  router.post('/imports/:id/commit', importAccess, guard('IMPORT'), async (req, res) => runImport(req, res, async () => {
    const selected = [req.body.correction].flat().filter((value) => typeof value === 'string' && /^\d{1,7}$/.test(value));
    const publish = req.body.publish === 'yes';
    const applyAllCorrections = req.body.applyAllCorrections === 'yes';
    if (await ImportRun.exists({ _id: req.params.id, actor: req.user._id, streaming: true })) {
      return queueCommit(req.params.id, req.user._id, selected.map(Number), { publish, applyAllCorrections, request: req });
    }
    return commitImport(req.params.id, req.user._id, new Set(selected.map(Number)), { publish, applyAllCorrections, request: req });
  }, run => {
    if (!run) return missing(res);
    return res.redirect(303, `/admin/imports/${req.params.id}`);
  }));
  router.post('/imports/:id/retry', importAccess, guard('IMPORT'), async (req, res) => {
    const run = await ImportRun.findOneAndUpdate({ _id: req.params.id, actor: req.user._id, streaming: true, status: 'failed', failedPhase: 'commit' },
      { $set: { status: 'committing' }, $unset: { error: 1, failedPhase: 1, leaseOwner: 1, leaseUntil: 1 } });
    if (!run) return missing(res);
    res.redirect(303, `/admin/imports/${run._id}`);
  });

  router.get('/enquiries', enquiryAccess, async (req, res) => {
    const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
    const cleanValues = (items) => [...new Set(items.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))].sort(collator.compare);
    const [staff, rawStates, rawCities] = await Promise.all([
      User.find(enquiryStaff, 'name').sort({ name: 1 }).limit(150).lean(),
      Enquiry.distinct('state'),
      Enquiry.distinct('city'),
    ]);
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/enquiries', enquiryControls(staff, req.user._id, {
      states: cleanValues(rawStates),
      cities: cleanValues(rawCities),
    }));
    const results = await listPage({ model: Enquiry, filter, fields: 'name email phone state city kind status createdAt',
      sort: byTime('createdAt', values.sort), query: req.query, panel });
    res.page('admin-list', { title: 'Enquiries', kind: 'enquiries', ...results, workspaceFilters: panel, statusMessage: clean(req.query.status, 40) });
  });
  router.post('/enquiries/bulk-delete', enquiryAccess, guard('STAFF_WRITE'), async (req, res) => {
    const ids = [...new Set([req.body.ids].flat().filter((id) => objectId(id)))].slice(0, 100);
    if (!ids.length) return res.redirect(303, '/admin/enquiries');
    await auditable(req, 'enquiry.bulk.deleted', async (session) => {
      const result = await Enquiry.deleteMany({ _id: { $in: ids } }, { session });
      return result.deletedCount ? `${result.deletedCount} enquiries` : null;
    });
    return res.redirect(303, '/admin/enquiries?status=bulk-deleted');
  });
  router.get('/enquiries/:id', enquiryAccess, async (req, res) => {
    const record = await Enquiry.findOne({ _id: req.params.id }, 'name email phone state city message kind status assignedTo createdAt').lean();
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

  router.get('/content/about', contentAccess, (_req, res) => res.redirect(303, '/admin/sections?tab=about'));
  router.get('/content', contentAccess, async (req, res) => {
    const { panel, values } = workspaceFilter(req.query, '/admin/content', contentControls);
    const records = await Content.find({}, 'slug title body draftTitle draftBody seoTitle draftSeoTitle seoDescription draftSeoDescription isCustom showInFooter footerGroup format media publishedAt updatedAt').sort({ createdAt: -1 }).lean();
    const bySlug = new Map(records.map((record) => [record.slug, record]));
    const query = values.q?.toLowerCase();
    const builtInPages = Object.fromEntries(Object.entries(editableContentTitles).filter(([slug, title]) => {
      const record = bySlug.get(slug);
      const state = record?.publishedAt ? 'published' : record ? 'draft' : 'unconfigured';
      const matches = !query || [slug, title, record?.title, record?.draftTitle].some((value) => value?.toLowerCase().includes(query));
      return matches && (!values.status || state === values.status);
    }));
    const allCustomPages = records.filter((record) => {
      if (!record.isCustom) return false;
      const state = record.publishedAt ? 'published' : 'draft';
      const matches = !query || [record.slug, record.title, record.draftTitle].some((value) => value?.toLowerCase().includes(query));
      return matches && (!values.status || state === values.status);
    });
    const pageSize = 15;
    const totalCustomPages = allCustomPages.length;
    const pagesCount = Math.max(1, Math.ceil(totalCustomPages / pageSize));
    const currentPage = Math.max(1, Math.min(pagesCount, Number.parseInt(clean(req.query.page, 12), 10) || 1));
    const customPages = allCustomPages.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const pageHref = (num) => {
      const qs = new URLSearchParams({ ...values, ...(num > 1 ? { page: String(num) } : {}) }).toString();
      return qs ? `/admin/content?${qs}` : '/admin/content';
    };
    const pager = {
      page: currentPage,
      pages: pagesCount,
      total: totalCustomPages,
      previous: currentPage > 1 ? pageHref(currentPage - 1) : '',
      next: currentPage < pagesCount ? pageHref(currentPage + 1) : '',
    };
    res.page('admin-content', {
      title: 'Public content',
      pages: builtInPages,
      customPages,
      totalCustomPages,
      pager,
      records,
      openSlug: clean(req.query.open, 80),
      saved: clean(req.query.saved, 40),
      attachmentSizeLabel: res.locals.site?.attachmentSizeLabel || '2 MB',
      formatAttachmentSize,
      workspaceFilters: panel,
    });
  });

  router.post('/content/create', contentAccess, guard('STAFF_WRITE'), contentUploads, csrf, async (req, res) => {
    const title = clean(req.body.title, 120);
    const rawSlug = clean(req.body.slug, 80) || title;
    const slug = slugify(rawSlug).slice(0, 80);
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    const seoTitle = clean(req.body.seoTitle, 120);
    const seoDescription = clean(req.body.seoDescription, 160);
    const footerGroup = req.body.footerGroup === 'policies' ? 'policies' : 'support';
    const showInFooter = req.body.showInFooter === 'on';
    const action = clean(req.body.action);
    const mediaLabel = clean(req.body.mediaTitle, 120);
    const prepared = req.files?.length ? await prepareAttachments(req.files, mediaLabel, { purpose: 'content' }) : [];
    try {
      if (!title || !body || body.length > 50_000 || !['save', 'publish'].includes(action)) {
        await discardAttachments(prepared);
        return invalid(res, 'Enter a page title and 1 to 50,000 characters of Markdown content.');
      }
      if (!validCustomSlug(slug)) {
        await discardAttachments(prepared);
        return invalid(res, 'Enter a URL slug of 3 to 80 lowercase letters, numbers or hyphens that does not conflict with a built-in website page.');
      }
      if (await Content.exists({ slug })) {
        await discardAttachments(prepared);
        return invalid(res, `A page with URL /${slug} already exists. Choose a different URL slug or edit the existing page.`, 409);
      }
      if (new Set(prepared.map((file) => file.checksum)).size !== prepared.length) {
        await discardAttachments(prepared);
        return invalid(res, 'Choose distinct files to attach to this page.', 409);
      }
      await auditable(req, `content.${action === 'publish' ? 'publish' : 'created'}`, async (session) => {
        await commitContentMediaStaging(prepared, session);
        const media = prepared.map((file) => ({
          title: file.label,
          kind: file.mediaType.startsWith('image/') ? 'image' : 'document',
          filename: file.filename,
          mediaType: file.mediaType,
          size: file.size,
          checksum: file.checksum,
          storageId: file.storageId,
          mediaAsset: file.mediaAsset,
          uploadedAt: new Date(),
        }));
        await Content.create([{
          slug,
          isCustom: true,
          format: 'markdown',
          showInFooter,
          footerGroup,
          draftTitle: title,
          draftBody: body,
          draftSeoTitle: seoTitle,
          draftSeoDescription: seoDescription,
          media,
          mediaRevision: media.length ? 1 : 0,
          ...(action === 'publish' ? {
            title,
            body,
            seoTitle,
            seoDescription,
            publishedAt: new Date(),
          } : { publishedAt: null }),
        }], { session });
        return slug;
      });
    } catch (error) {
      await discardAttachments(prepared);
      throw error;
    }
    invalidateSeoCache();
    res.redirect(303, `/admin/content?open=${encodeURIComponent(slug)}&saved=${action}#page-${encodeURIComponent(slug)}`);
  });

  router.post('/content/:slug', contentAccess, async (req, res) => {
    const slug = req.params.slug;
    const title = clean(req.body.title, 120);
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    const seoTitle = clean(req.body.seoTitle, 120);
    const seoDescription = clean(req.body.seoDescription, 160);
    const action = clean(req.body.action);
    const isBuiltIn = Object.hasOwn(editableContentTitles, slug);
    const existing = isBuiltIn ? null : await Content.findOne({ slug, isCustom: true }, '_id').lean();
    if (!isBuiltIn && !existing) return missing(res);
    if (!title || !body || body.length > 50_000 || !['save', 'publish', 'unpublish'].includes(action)) {
      return invalid(res, 'Enter a title and 1 to 50,000 characters of content.');
    }
    if (slug === 'homepage-testimonials' && action === 'publish' && !parseTestimonials(body)) {
      return invalid(res, 'Enter each approved testimonial as Name | Company on the first line, followed by the exact quote. Separate entries with a blank line.');
    }
    await auditable(req, `content.${action}`, async (session) => {
      const data = {
        slug,
        draftTitle: title,
        draftBody: body,
        format: slug === 'homepage-testimonials' ? 'text' : 'markdown',
        ...(slug === 'homepage-testimonials' ? {} : { draftSeoTitle: seoTitle, draftSeoDescription: seoDescription }),
      };
      if (existing) {
        data.showInFooter = req.body.showInFooter === 'on';
        data.footerGroup = req.body.footerGroup === 'policies' ? 'policies' : 'support';
      }
      if (action === 'publish') {
        Object.assign(data, {
          title,
          body,
          publishedAt: new Date(),
          ...(slug === 'homepage-testimonials' ? {} : { seoTitle, seoDescription }),
        });
      }
      if (action === 'unpublish') data.publishedAt = null;
      await Content.updateOne({ slug }, { $set: data }, { upsert: isBuiltIn, session });
      return slug;
    });
    invalidateSeoCache();
    res.redirect(303, `/admin/content?open=${encodeURIComponent(slug)}&saved=${action}#page-${encodeURIComponent(slug)}`);
  });

  router.post('/content/:slug/delete', contentAccess, guard('STAFF_WRITE'), async (req, res) => {
    const slug = req.params.slug;
    if (Object.hasOwn(editableContentTitles, slug)) return invalid(res, 'Built-in system pages cannot be deleted.');
    if (req.body.confirm !== 'yes') return invalid(res, 'Confirm that you want to permanently delete this page.');
    let deletedMedia = [];
    const deleted = await auditable(req, 'content.deleted', async (session) => {
      const doc = await Content.findOneAndDelete({ slug, isCustom: true }, { session }).select('slug media').lean();
      if (!doc) return null;
      deletedMedia = doc.media || [];
      await purgeContentMediaFiles(deletedMedia, session);
      return doc.slug;
    });
    if (!deleted) return missing(res);
    await discardAttachments(deletedMedia);
    invalidateSeoCache();
    res.redirect(303, '/admin/content?saved=deleted');
  });

  router.post('/content/:slug/media', contentAccess, guard('UPLOAD'), contentUploads, csrf, async (req, res) => {
    const slug = req.params.slug;
    if (slug === 'homepage-testimonials') return missing(res);
    const isBuiltIn = Object.hasOwn(editableContentTitles, slug);
    const existing = await Content.findOne({ slug }, 'slug isCustom media').lean();
    if (!existing && !isBuiltIn) return missing(res);
    if (!req.files?.length) return invalid(res, 'Choose at least one PDF, Word document or image file to upload.');
    const label = clean(req.body.title, 120);
    const prepared = await prepareAttachments(req.files, label, { purpose: 'content' });
    try {
      const existingCount = existing?.media?.length || 0;
      if (existingCount + prepared.length > 20) {
        await discardAttachments(prepared);
        return invalid(res, 'Each page supports up to 20 uploaded documents and images.');
      }
      const checksums = prepared.map((file) => file.checksum);
      const existingChecksums = new Set((existing?.media || []).map((file) => file.checksum));
      if (new Set(checksums).size !== checksums.length || checksums.some((sum) => existingChecksums.has(sum))) {
        await discardAttachments(prepared);
        return invalid(res, 'This file is already attached to the page.', 409);
      }
      await auditable(req, 'content.media.uploaded', async (session) => {
        if (!existing && isBuiltIn) {
          const defaultTitle = editableContentTitles[slug];
          await Content.updateOne(
            { slug },
            { $setOnInsert: { slug, isCustom: false, format: 'markdown', draftTitle: defaultTitle } },
            { upsert: true, session },
          );
        }
        await commitContentMediaStaging(prepared, session);
        const items = prepared.map((file) => ({
          title: file.label,
          kind: file.mediaType.startsWith('image/') ? 'image' : 'document',
          filename: file.filename,
          mediaType: file.mediaType,
          size: file.size,
          checksum: file.checksum,
          storageId: file.storageId,
          mediaAsset: file.mediaAsset,
          uploadedAt: new Date(),
        }));
        await Content.updateOne({ slug }, { $push: { media: { $each: items } }, $inc: { mediaRevision: 1 } }, { session });
        return slug;
      });
    } catch (error) {
      await discardAttachments(prepared);
      throw error;
    }
    res.redirect(303, `/admin/content?open=${encodeURIComponent(slug)}&saved=media#page-${encodeURIComponent(slug)}`);
  });

  router.post('/content/:slug/media/:id/delete', contentAccess, guard('STAFF_WRITE'), async (req, res) => {
    const slug = req.params.slug;
    const id = req.params.id;
    if (!objectId(id)) return missing(res);
    let removedFile = null;
    const ok = await auditable(req, 'content.media.deleted', async (session) => {
      const doc = await Content.findOne({ slug, 'media._id': id }, 'media').session(session).lean();
      if (!doc) return null;
      removedFile = doc.media.find((item) => String(item._id) === id);
      if (!removedFile) return null;
      await Content.updateOne({ slug }, { $pull: { media: { _id: id } }, $inc: { mediaRevision: 1 } }, { session });
      await purgeContentMediaFiles([removedFile], session);
      return `${slug}:${id}`;
    });
    if (!ok) return missing(res);
    await discardAttachments([removedFile]);
    res.redirect(303, `/admin/content?open=${encodeURIComponent(slug)}&saved=media-deleted#page-${encodeURIComponent(slug)}`);
  });

  registerAuditRoutes(router);
  return router;
}

import { Router } from 'express';
import { Audit, DeletedAccount } from './db.js';
import { buildTablePdf } from './pdf.js';
import { buildMultiSheetXlsx } from './workbook.js';
import { clean, formatDate } from './tenders.js';
import { auditPayload, objectId, requireUser, roleLabel } from './security.js';
import { guard } from './traffic.js';
import { byTime, choice, dates, keyword, sortControl, workspaceFilter } from './workspace-filters.js';

const path = '/admin/deleted-accounts';
const XLSX_LIMIT = 10_000;
const PDF_LIMIT = 1_500;
const BULK_LIMIT = 100;
const fields = 'originalUserId name email role employeeId staffDuty firstName lastName businessName gstNumber phone city state verifiedAt accountCreatedAt alerts alertsConsentAt mfaPersonalEnabled deletionMethod deletedAt deletedByName deletedByEmail createdAt';
const filterFields = [
  keyword(['name', 'email', 'originalUserId', 'businessName', 'phone'], 'q', 'Name, email, business or phone'),
  choice('role', 'Deleted account role', { user: 'Client', staff: 'Staff', salesman: 'Salesman', admin: 'Administrator', superadmin: 'Super administrator' }),
  choice('method', 'Deletion method', { self: 'Self deletion', superadmin: 'Super Admin deletion' }, (value) => ({ deletionMethod: value })),
  ...dates('deletedAt', 'Deleted date'),
  sortControl(),
];

export async function archiveDeletedAccount(account, actor, deletionMethod, session) {
  const [history] = await DeletedAccount.create([{
    originalUserId: String(account._id),
    name: account.name,
    email: account.email,
    role: account.role,
    employeeId: account.employeeId,
    staffDuty: account.staffDuty,
    firstName: account.firstName,
    lastName: account.lastName,
    businessName: account.businessName,
    gstNumber: account.gstNumber,
    phone: account.phone,
    city: account.city,
    state: account.state,
    verifiedAt: account.verifiedAt,
    accountCreatedAt: account.createdAt,
    alerts: account.alerts,
    alertsConsentAt: account.alertsConsentAt,
    mfaPersonalEnabled: account.mfaPersonalEnabled,
    deletionMethod,
    deletedAt: new Date(),
    deletedByName: actor?.name || account.name,
    deletedByEmail: actor?.email || account.email,
  }], { session });
  return history;
}

const onlySuperAdmin = (req, res, next) => req.user.role === 'superadmin' ? next()
  : res.status(403).page('message', { title: 'Access denied', message: 'Deleted account history is available to Super Admins only.' });
const collectIds = (raw) => [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map((id) => String(id || '').trim()).filter(objectId))].slice(0, BULK_LIMIT);
const filterRequest = (query) => workspaceFilter(query, path, filterFields);
const exportQuery = (values) => {
  const query = new URLSearchParams(Object.entries(values).filter(([, value]) => value));
  return query.size ? `?${query}` : '';
};
const fileName = (record) => String(record.name || 'account').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'account';
const detailRows = (record) => [
  ['Name', record.name], ['Email', record.email], ['Original user ID', record.originalUserId], ['Role', roleLabel(record.role)],
  ['Employee ID', record.employeeId], ['Staff duty', record.staffDuty], ['First name', record.firstName], ['Last name', record.lastName],
  ['Business name', record.businessName], ['GST number', record.gstNumber], ['Phone', record.phone], ['City', record.city], ['State', record.state],
  ['Email verified', record.verifiedAt ? formatDate(record.verifiedAt) : 'No'], ['Account created', formatDate(record.accountCreatedAt)],
  ['Tender alerts', record.alerts ? 'Enabled' : 'Disabled'], ['Alerts consent date', record.alertsConsentAt ? formatDate(record.alertsConsentAt) : '—'],
  ['Personal two-factor', record.mfaPersonalEnabled ? 'Enabled' : 'Disabled'], ['Deleted at', formatDate(record.deletedAt)],
  ['Deleted by', record.deletedByName || '—'], ['Deleted by email', record.deletedByEmail || '—'],
  ['Deletion method', record.deletionMethod === 'self' ? 'Account owner' : 'Super Admin'],
].map(([label, value]) => [label, value == null || value === '' ? '—' : String(value)]);

export function deletedAccountRouter() {
  const router = Router();
  router.use(requireUser, onlySuperAdmin);

  router.get('/', async (req, res) => {
    const { panel, values, filter } = filterRequest(req.query);
    const size = 25;
    const total = await DeletedAccount.countDocuments(filter).maxTimeMS(5000);
    const pages = Math.max(1, Math.ceil(total / size));
    const rawPage = clean(req.query.page, 12);
    const page = /^\d{1,4}$/.test(rawPage) ? Math.min(pages, Math.max(1, Number(rawPage))) : 1;
    const records = await DeletedAccount.find(filter, fields).sort(byTime('deletedAt', values.sort))
      .skip((page - 1) * size).limit(size).maxTimeMS(5000).lean();
    const pageLink = (number) => `${path}${exportQuery({ ...values, ...(number > 1 ? { page: String(number) } : {}) })}`;
    return res.page('deleted-accounts', {
      title: 'Deleted account history', records, total, workspaceFilters: panel,
      deletedCount: clean(req.query.deletedCount, 8),
      notice: req.query.notice === 'select' ? 'Select at least one history record first.' : req.query.notice === 'unavailable' ? 'Those history records are no longer available.' : '',
      pager: { page, pages, previous: page > 1 ? pageLink(page - 1) : '', next: page < pages ? pageLink(page + 1) : '' },
      xlsxUrl: `${path}/export.xlsx${exportQuery(values)}`,
      pdfUrl: `${path}/export.pdf${exportQuery(values)}`,
    });
  });

  router.get('/export.xlsx', guard('STAFF_WRITE'), async (req, res) => {
    const { values, filter } = filterRequest(req.query);
    const records = await DeletedAccount.find(filter, fields).sort(byTime('deletedAt', values.sort)).limit(XLSX_LIMIT).maxTimeMS(10_000).lean();
    const workbook = buildMultiSheetXlsx([
      { name: 'Report', rows: [['Golden Tender — Deleted Account History'], ['Exported by', `${req.user.name} (${req.user.email})`], ['Filters applied', Object.entries(values).map(([key, value]) => `${key}: ${value}`).join(' | ') || 'All history'], ['Records included', String(records.length)]] },
      { name: 'Deleted Accounts', rows: [['Name', 'Email', 'Role', 'Business', 'Phone', 'City', 'State', 'Account created', 'Deleted at', 'Deletion method', 'Deleted by', 'Original user ID'],
        ...records.map((record) => [record.name, record.email, roleLabel(record.role), record.businessName || '', record.phone || '', record.city || '', record.state || '',
          record.accountCreatedAt ? formatDate(record.accountCreatedAt) : '', formatDate(record.deletedAt), record.deletionMethod, record.deletedByName || '', record.originalUserId])] },
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="golden-tender-deleted-account-history.xlsx"');
    return res.send(workbook);
  });

  router.get('/export.pdf', guard('STAFF_WRITE'), async (req, res) => {
    const { values, filter } = filterRequest(req.query);
    const records = await DeletedAccount.find(filter, fields).sort(byTime('deletedAt', values.sort)).limit(PDF_LIMIT).maxTimeMS(10_000).lean();
    const pdf = buildTablePdf({
      title: 'Golden Tender — Deleted Account History', subtitle: Object.entries(values).map(([key, value]) => `${key}: ${value}`).join(' | ') || 'All deleted account records', landscape: true,
      meta: [`Generated: ${formatDate(new Date())}`, `Exported by: ${req.user.name} (${req.user.email})`, `Rows: ${records.length}${records.length >= PDF_LIMIT ? ` (capped at ${PDF_LIMIT})` : ''}`],
      columns: [{ label: 'Name', width: 110 }, { label: 'Email', width: 145 }, { label: 'Role', width: 80 }, { label: 'Business / contact', width: 150 }, { label: 'Deleted at', width: 105 }, { label: 'Method', width: 70 }],
      rows: records.map((record) => [record.name, record.email, roleLabel(record.role), [record.businessName, record.phone, record.city].filter(Boolean).join(' | ') || '—', formatDate(record.deletedAt), record.deletionMethod]),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="golden-tender-deleted-account-history.pdf"');
    return res.send(pdf);
  });

  router.get('/:id/export.xlsx', guard('STAFF_WRITE'), async (req, res) => {
    if (!objectId(req.params.id)) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const record = await DeletedAccount.findById(req.params.id, fields).lean();
    if (!record) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const rows = [['Field', 'Account detail'], ...detailRows(record)];
    const workbook = buildMultiSheetXlsx([{ name: 'Deleted Account', rows }]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="deleted-account-${fileName(record)}.xlsx"`);
    return res.send(workbook);
  });

  router.get('/:id/export.pdf', guard('STAFF_WRITE'), async (req, res) => {
    if (!objectId(req.params.id)) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const record = await DeletedAccount.findById(req.params.id, fields).lean();
    if (!record) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const pdf = buildTablePdf({ title: 'Golden Tender — Deleted Account Details', subtitle: record.name, landscape: false,
      meta: [`Generated: ${formatDate(new Date())}`, `Exported by: ${req.user.name} (${req.user.email})`, `Deleted at: ${formatDate(record.deletedAt)}`],
      columns: [{ label: 'Field', width: 38 }, { label: 'Value', width: 62 }], rows: detailRows(record) });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="deleted-account-${fileName(record)}.pdf"`);
    return res.send(pdf);
  });

  router.get('/:id/delete', async (req, res) => {
    if (!objectId(req.params.id)) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const record = await DeletedAccount.findById(req.params.id, 'name email deletedAt').lean();
    if (!record) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    return res.page('deleted-account-delete', { title: 'Delete history record', record });
  });
  router.post('/bulk-delete/confirm', guard('STAFF_WRITE'), async (req, res) => {
    const ids = collectIds(req.body.ids);
    if (!ids.length) return res.redirect(303, `${path}?notice=select`);
    const records = await DeletedAccount.find({ _id: { $in: ids } }, '_id name email deletedAt').sort({ deletedAt: -1 }).lean();
    if (!records.length) return res.redirect(303, `${path}?notice=unavailable`);
    return res.page('deleted-account-bulk-delete', { title: 'Delete selected history', records });
  });
  router.post('/bulk-delete', guard('STAFF_WRITE'), async (req, res) => {
    const ids = collectIds(req.body.ids);
    if (!ids.length) return res.redirect(303, `${path}?notice=select`);
    const result = await DeletedAccount.deleteMany({ _id: { $in: ids } });
    if (result.deletedCount) await Audit.create([auditPayload(req, req.user, 'deleted-account.history.bulk-deleted', `${result.deletedCount} records`, 'Deleted selected retained account history records')]).catch(() => {});
    return res.redirect(303, `${path}?deletedCount=${result.deletedCount}`);
  });
  router.post('/:id/delete', guard('STAFF_WRITE'), async (req, res) => {
    if (!objectId(req.params.id)) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const record = await DeletedAccount.findByIdAndDelete(req.params.id).lean();
    if (!record) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    await Audit.create([auditPayload(req, req.user, 'deleted-account.history.deleted', String(record._id), 'Deleted retained account history record')]).catch(() => {});
    return res.redirect(303, `${path}?deletedCount=1`);
  });

  router.get('/:id', async (req, res) => {
    if (!objectId(req.params.id)) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    const record = await DeletedAccount.findById(req.params.id, fields).lean();
    if (!record) return res.status(404).page('message', { title: 'History record not found', message: 'The requested deleted account record was not found.' });
    return res.page('deleted-account-detail', { title: 'Deleted account details', record, details: detailRows(record) });
  });
  return router;
}

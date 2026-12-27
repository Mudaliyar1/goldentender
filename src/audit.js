import { Audit, Tender, User } from './db.js';
import { clean } from './tenders.js';
import { buildTablePdf } from './pdf.js';
import { auditPayload, objectId, permit, requestClientIp, roleLabel } from './security.js';
import { guard } from './traffic.js';
import { buildMultiSheetXlsx } from './workbook.js';
import { byTime, choice, dates, sortControl, textFilter, workspaceFilter } from './workspace-filters.js';

const XLSX_LIMIT = 10_000;
const PDF_LIMIT = 1_500;
const BULK_DELETE_LIMIT = 100;
const AUDIT_FIELDS = 'actor actorName actorEmail actorRole actorEmployeeId action target detail ip userAgent createdAt';

const istDateTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

const ACTION_LABELS = {
  'auth.login': 'Signed in (Password)',
  'auth.login.google': 'Signed in (Google)',
  'auth.login.failed': 'Failed sign-in attempt',
  'security.ip-locked': 'Temporary IP lock applied',
  'security.ip-unblocked': 'Temporary IP lock cleared',
  'security.history-cleared': 'Security history cleared',
  'auth.logout': 'Signed out',
  'tender.created': 'Tender added',
  'tender.updated': 'Tender edited',
  'tender.publish': 'Tender published',
  'tender.archive': 'Tender archived',
  'tender.deleted': 'Tender deleted',
  'tender.bulk.deleted': 'Tenders bulk deleted',
  'import.complete': 'Import committed',
  'attachment.uploaded': 'Tender attachment uploaded',
  'client.requested': 'Client request submitted',
  'client.approved': 'Client request approved',
  'client.rejected': 'Client request rejected',
  'client.revoked': 'Client request revoked',
  'client.deleted': 'Client request deleted',
  'client.bulk-deleted': 'Client requests bulk deleted',
  'enquiry.updated': 'Enquiry updated',
  'enquiry.deleted': 'Enquiry deleted',
  'enquiry.bulk.deleted': 'Enquiries bulk deleted',
  'subscriber.digest.queued': 'Tender digest sent',
  'subscriber.broadcast.queued': 'Subscriber announcement sent',
  'subscriber.status.updated': 'Subscriber status updated',
  'subscriber.deleted': 'Subscriber deleted',
  'subscriber.bulk.deleted': 'Subscribers bulk deleted',
  'content.created': 'Page draft created',
  'content.publish': 'Page published',
  'content.deleted': 'Page deleted',
  'site.settings.updated': 'Website settings updated',
  'site.logo.removed': 'Website branding removed',
  'attendance.policy.updated': 'Attendance policy updated',
  'attendance.shift.created': 'Shift created',
  'attendance.shift.updated': 'Shift updated',
  'attendance.shift.assigned': 'Shift assigned',
  'audit.delete': 'Audit entry deleted',
  'audit.bulk.delete': 'Audit entries bulk deleted',
  'deleted-account.history.deleted': 'Deleted account history removed',
  'deleted-account.history.bulk-deleted': 'Deleted account history bulk removed',
};

const EVENT_GROUPS = {
  'login-logout': { label: 'Login & Logout', actions: ['auth.login', 'auth.login.google', 'auth.logout'] },
  login: { label: 'Login only', actions: ['auth.login', 'auth.login.google'] },
  logout: { label: 'Logout only', actions: ['auth.logout'] },
  'tender-added': { label: 'Tender added', actions: ['tender.created', 'tender.create'] },
  'tender-edited': { label: 'Tender edited', actions: ['tender.updated', 'tender.update'] },
  'tender-published': { label: 'Tender published / archived', actions: ['tender.publish', 'tender.archive'] },
  'tender-deleted': { label: 'Tender deleted', actions: ['tender.deleted', 'tender.bulk.deleted'] },
  'tender-all': { label: 'All tender actions', prefix: 'tender.' },
  import: { label: 'Excel / CSV imports', prefix: 'import.' },
  client: { label: 'Client requests & packages', prefix: 'client.' },
  enquiry: { label: 'Enquiries & callbacks', prefix: 'enquiry.' },
  attendance: { label: 'Attendance & shifts', prefix: 'attendance.' },
  team: { label: 'Staff & account access', prefixes: ['staff.', 'account.', 'salesman.', 'user.', 'deleted-account.'] },
  content: { label: 'Content, sections & settings', prefixes: ['content.', 'about.', 'explore.', 'faq.', 'services.', 'site.', 'pricing.', 'subscriber.', 'category.', 'dept.', 'directory.'] },
  storage: { label: 'Storage & audit cleanup', prefixes: ['storage.', 'audit.'] },
};

const ROLE_OPTIONS = {
  user: 'Client',
  staff: 'Staff',
  salesman: 'Salesman',
  admin: 'Administrator',
  superadmin: 'Super administrator',
};

const EVENT_OPTIONS = Object.fromEntries(
  Object.entries(EVENT_GROUPS).map(([key, spec]) => [key, spec.label]),
);

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function formatAuditIst(date) {
  if (!date) return '—';
  const parsed = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(parsed.getTime())) return '—';
  return `${istDateTimeFormatter.format(parsed)} IST`;
}

export function formatAuditAction(action) {
  const code = String(action || '').trim();
  if (!code) return 'System activity';
  if (ACTION_LABELS[code]) return ACTION_LABELS[code];
  return code
    .split('.')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ');
}

function eventGroupClause(groupKey) {
  const spec = EVENT_GROUPS[groupKey];
  if (!spec) return null;
  if (spec.actions) return { action: { $in: spec.actions } };
  if (spec.prefix) return { action: new RegExp(`^${escapeRegex(spec.prefix)}`, 'i') };
  if (spec.prefixes) {
    return { $or: spec.prefixes.map((prefix) => ({ action: new RegExp(`^${escapeRegex(prefix)}`, 'i') })) };
  }
  return null;
}

const auditFilterControls = [
  textFilter('q', 'Keyword / name / IP', () => null),
  textFilter('email', 'User email', () => null),
  choice('role', 'User role', ROLE_OPTIONS, () => null),
  choice('event', 'Activity filter', EVENT_OPTIONS, () => null),
  textFilter('action', 'Action code', (value) => ({ action: new RegExp(escapeRegex(value), 'i') })),
  textFilter('target', 'Target ID / ref', (value) => ({ target: new RegExp(escapeRegex(value), 'i') })),
  textFilter('actor', 'User ID', (value) => (objectId(value) ? { actor: value } : { _id: null })),
  ...dates('createdAt', 'Activity date'),
  sortControl(),
];

async function buildAuditFilter(query) {
  const { panel, filter, values } = workspaceFilter(query, '/admin/audit', auditFilterControls);
  const clauses = [filter];

  if (values.email) {
    const pattern = new RegExp(escapeRegex(values.email), 'i');
    const matchedUsers = await User.find({ email: pattern }, '_id').limit(500).lean();
    const userIds = matchedUsers.map((u) => u._id);
    clauses.push({
      $or: [
        { actorEmail: pattern },
        ...(userIds.length ? [{ actor: { $in: userIds } }] : []),
      ],
    });
  }

  if (values.role) {
    const matchedUsers = await User.find({ role: values.role }, '_id').limit(500).lean();
    const userIds = matchedUsers.map((u) => u._id);
    clauses.push({
      $or: [
        { actorRole: values.role },
        ...(userIds.length ? [{ actor: { $in: userIds } }] : []),
      ],
    });
  }

  if (values.event) {
    const clause = eventGroupClause(values.event);
    if (clause) clauses.push(clause);
  }

  if (values.q) {
    const pattern = new RegExp(escapeRegex(values.q), 'i');
    const matchedUsers = await User.find(
      { $or: [{ name: pattern }, { email: pattern }, { employeeId: pattern }] },
      '_id',
    ).limit(300).lean();
    const userIds = matchedUsers.map((u) => u._id);
    clauses.push({
      $or: [
        { action: pattern },
        { target: pattern },
        { detail: pattern },
        { ip: pattern },
        { actorName: pattern },
        { actorEmail: pattern },
        { actorEmployeeId: pattern },
        ...(userIds.length ? [{ actor: { $in: userIds } }] : []),
      ],
    });
  }

  const nonEmpty = clauses.filter((clause) => clause && Object.keys(clause).length > 0);
  const combinedFilter = nonEmpty.length > 1 ? { $and: nonEmpty } : nonEmpty[0] || {};
  return { panel, values, filter: combinedFilter };
}

async function hydrateAudits(rows) {
  const actorIds = [...new Set(rows.map((row) => row.actor).filter(Boolean).map(String))];
  const users = actorIds.length
    ? await User.find({ _id: { $in: actorIds } }, 'name email role employeeId').lean()
    : [];
  const byUserId = new Map(users.map((user) => [String(user._id), user]));

  return rows.map((row) => {
    const user = row.actor ? byUserId.get(String(row.actor)) : null;
    const actorName = clean(row.actorName || user?.name, 120) || 'System / Unknown';
    const actorEmail = clean(row.actorEmail || user?.email, 200) || '';
    const actorRoleCode = clean(row.actorRole || user?.role, 40) || '';
    const actorEmployeeId = clean(row.actorEmployeeId || user?.employeeId, 40) || '';
    return {
      ...row,
      actorExists: Boolean(user),
      actorName,
      actorEmail,
      actorRoleCode,
      actorRoleLabel: actorRoleCode ? roleLabel(actorRoleCode) : '—',
      actorEmployeeId,
      ip: clean(row.ip, 100) || 'Not recorded',
      userAgent: clean(row.userAgent, 300) || '—',
      actionLabel: formatAuditAction(row.action),
      createdAtLabel: formatAuditIst(row.createdAt),
    };
  });
}

function queryLink(path, params) {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== ''),
  ).toString();
  return qs ? `${path}?${qs}` : path;
}

function safeAuditReturnPath(raw) {
  const value = String(raw || '').trim();
  return value.startsWith('/admin/audit') ? value : '/admin/audit';
}

function collectBulkIds(rawIds) {
  const list = Array.isArray(rawIds) ? rawIds : rawIds ? [rawIds] : [];
  const seen = new Set();
  const ids = [];
  for (const item of list) {
    const id = String(item || '').trim();
    if (!objectId(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= BULK_DELETE_LIMIT) break;
  }
  return ids;
}

function resolveTargetLink(row, usersById, tendersById) {
  const target = String(row.target || '').trim();
  if (!target) return null;
  if (row.action?.startsWith('tender.') && tendersById.has(target)) {
    const tender = tendersById.get(target);
    return { label: `Open tender (${tender.publicRef || tender.title || target})`, href: `/admin/tenders/${target}` };
  }
  if (row.action?.startsWith('import.') && objectId(target)) {
    return { label: 'Open import run', href: `/admin/imports/${target}` };
  }
  if (row.action?.startsWith('client.request.') && objectId(target)) {
    return { label: 'Open client requests', href: `/admin/client-requests` };
  }
  if (usersById.has(target)) {
    const u = usersById.get(target);
    return { label: `Open account (${u.name || u.email})`, href: `/admin/accounts/${target}` };
  }
  return null;
}

function filterSummaryLabel(values) {
  const parts = [];
  if (values.from && values.to) parts.push(`Dates: ${values.from} to ${values.to} (IST)`);
  else if (values.from) parts.push(`From: ${values.from} (IST)`);
  else if (values.to) parts.push(`Through: ${values.to} (IST)`);
  if (values.event && EVENT_GROUPS[values.event]) parts.push(`Activity: ${EVENT_GROUPS[values.event].label}`);
  if (values.role && ROLE_OPTIONS[values.role]) parts.push(`Role: ${ROLE_OPTIONS[values.role]}`);
  if (values.email) parts.push(`Email: ${values.email}`);
  if (values.action) parts.push(`Action: ${values.action}`);
  if (values.q) parts.push(`Search: ${values.q}`);
  return parts.length ? parts.join(' | ') : 'All recorded audit events';
}

function exportSlug(values) {
  if (values.from && values.to) return `${values.from}-to-${values.to}`;
  if (values.from) return `from-${values.from}`;
  if (values.to) return `through-${values.to}`;
  return 'all';
}

export function registerAuditRoutes(router) {
  router.get('/audit', permit('audit'), async (req, res) => {
    const { panel, filter, values } = await buildAuditFilter(req.query);
    const size = 25;
    const requested = clean(req.query.page, 12);
    const total = await Audit.countDocuments(filter).maxTimeMS(5000);
    const pages = Math.max(1, Math.min(200, Math.ceil(total / size)));
    const page = /^\d{1,4}$/.test(requested) ? Math.min(pages, Math.max(1, Number(requested))) : 1;

    const rawRows = await Audit.find(filter, AUDIT_FIELDS)
      .sort(byTime('createdAt', values.sort))
      .skip((page - 1) * size)
      .limit(size)
      .maxTimeMS(5000)
      .lean();

    const records = await hydrateAudits(rawRows);
    const baseParams = { ...panel.preserve, ...panel.values };
    const pagerLink = (number) => queryLink('/admin/audit', { ...baseParams, ...(number > 1 ? { page: number } : {}) });
    const currentUrl = pagerLink(page);

    res.page('audit', {
      title: 'Audit history',
      records,
      pager: {
        page,
        pages,
        total,
        previous: page > 1 ? pagerLink(page - 1) : '',
        next: page < pages ? pagerLink(page + 1) : '',
      },
      workspaceFilters: panel,
      filters: values,
      noticeMessage: clean(req.query.notice, 200),
      currentUrl,
      excelExportUrl: queryLink('/admin/audit/export.xlsx', baseParams),
      pdfExportUrl: queryLink('/admin/audit/export.pdf', baseParams),
      xlsxLimit: XLSX_LIMIT,
      pdfLimit: PDF_LIMIT,
    });
  });

  router.get('/audit/export.xlsx', permit('audit'), guard('STAFF_WRITE'), async (req, res) => {
    const { filter, values } = await buildAuditFilter(req.query);
    const rawRows = await Audit.find(filter, AUDIT_FIELDS)
      .sort(byTime('createdAt', values.sort))
      .limit(XLSX_LIMIT)
      .maxTimeMS(10_000)
      .lean();
    const rows = await hydrateAudits(rawRows);

    const summarySheet = [
      ['Golden Tender — Audit History Report'],
      ['Generated at (IST)', formatAuditIst(new Date())],
      ['Exported by', `${req.user.name} (${req.user.email})`],
      ['Filters applied', filterSummaryLabel(values)],
      ['Records included', String(rows.length)],
      ['Note', rows.length >= XLSX_LIMIT ? `Truncated at ${XLSX_LIMIT} rows.` : 'All matching records included.'],
    ];

    const detailSheet = [
      [
        'Date & Time (IST)',
        'Event',
        'Action Code',
        'Done By (Name)',
        'Email',
        'Role',
        'Employee ID',
        'IP Address',
        'Target',
        'Details',
        'User Agent',
        'Audit ID',
      ],
      ...rows.map((row) => [
        row.createdAtLabel,
        row.actionLabel,
        row.action || '',
        row.actorName,
        row.actorEmail || '—',
        row.actorRoleLabel,
        row.actorEmployeeId || '—',
        row.ip,
        row.target || '—',
        row.detail || '—',
        row.userAgent,
        String(row._id),
      ]),
    ];

    const buffer = buildMultiSheetXlsx([
      { name: 'Summary', rows: summarySheet },
      { name: 'Audit History', rows: detailSheet },
    ]);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="golden-tender-audit-${exportSlug(values)}.xlsx"`);
    res.send(buffer);
  });

  router.get('/audit/export.pdf', permit('audit'), guard('STAFF_WRITE'), async (req, res) => {
    const { filter, values } = await buildAuditFilter(req.query);
    const rawRows = await Audit.find(filter, AUDIT_FIELDS)
      .sort(byTime('createdAt', values.sort))
      .limit(PDF_LIMIT)
      .maxTimeMS(10_000)
      .lean();
    const rows = await hydrateAudits(rawRows);

    const buffer = buildTablePdf({
      title: 'Golden Tender — Audit History Report',
      subtitle: filterSummaryLabel(values),
      meta: [
        `Generated: ${formatAuditIst(new Date())}`,
        `Exported by: ${req.user.name} (${req.user.email})`,
        `Rows: ${rows.length}${rows.length >= PDF_LIMIT ? ` (capped at ${PDF_LIMIT})` : ''}`,
      ],
      landscape: true,
      columns: [
        { label: 'Date & Time (IST)', width: 120 },
        { label: 'Activity', width: 112 },
        { label: 'Done By', width: 92 },
        { label: 'Email', width: 128 },
        { label: 'Role', width: 72 },
        { label: 'IP Address', width: 82 },
        { label: 'Target / Details', width: 170 },
      ],
      rows: rows.map((row) => [
        row.createdAtLabel,
        `${row.actionLabel} (${row.action})`,
        row.actorEmployeeId ? `${row.actorName} (${row.actorEmployeeId})` : row.actorName,
        row.actorEmail || '—',
        row.actorRoleLabel,
        row.ip,
        [row.target ? `Target: ${row.target}` : '', row.detail || ''].filter(Boolean).join(' · ') || '—',
      ]),
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="golden-tender-audit-${exportSlug(values)}.pdf"`);
    res.send(buffer);
  });

  router.post('/audit/bulk-delete', permit('audit'), guard('STAFF_WRITE'), async (req, res) => {
    const ids = collectBulkIds(req.body.ids);
    const back = safeAuditReturnPath(req.body.returnTo);
    if (!ids.length) {
      res.redirect(`${back}${back.includes('?') ? '&' : '?'}notice=${encodeURIComponent('Select at least one audit entry to delete.')}`);
      return;
    }

    const result = await Audit.deleteMany({ _id: { $in: ids } });
    if (result.deletedCount > 0) {
      await Audit.create([
        auditPayload(req, req.user, 'audit.bulk.delete', `${result.deletedCount} entries`, `Deleted ${result.deletedCount} audit record(s)`),
      ]);
    }
    res.redirect(`${back}${back.includes('?') ? '&' : '?'}notice=${encodeURIComponent(`Deleted ${result.deletedCount} audit entry(s).`)}`);
  });

  router.get('/audit/:id', permit('audit'), async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!objectId(id)) {
      res.status(404).page('message', { title: 'Audit record not found', message: 'The requested audit log entry was not found.' });
      return;
    }
    const raw = await Audit.findById(id, AUDIT_FIELDS).lean();
    if (!raw) {
      res.status(404).page('message', { title: 'Audit record not found', message: 'The requested audit log entry was not found.' });
      return;
    }
    const [entry] = await hydrateAudits([raw]);

    const target = String(entry.target || '').trim();
    const targetId = objectId(target) ? target : null;
    const [matchedUser, matchedTender] = await Promise.all([
      targetId ? User.findById(targetId, 'name email role').lean() : null,
      targetId && entry.action?.startsWith('tender.') ? Tender.findById(targetId, 'title publicRef').lean() : null,
    ]);
    const usersById = matchedUser ? new Map([[String(matchedUser._id), matchedUser]]) : new Map();
    const tendersById = matchedTender ? new Map([[String(matchedTender._id), matchedTender]]) : new Map();
    const targetLink = resolveTargetLink(entry, usersById, tendersById);

    res.page('audit-detail', {
      title: `Audit · ${entry.actionLabel}`,
      entry,
      targetLink,
      isoTimestamp: entry.createdAt ? new Date(entry.createdAt).toISOString() : '',
      clientIpFallback: requestClientIp(req),
    });
  });

  router.post('/audit/:id/delete', permit('audit'), guard('STAFF_WRITE'), async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!objectId(id)) {
      res.redirect('/admin/audit');
      return;
    }
    const deleted = await Audit.findByIdAndDelete(id).lean();
    if (deleted) {
      await Audit.create([
        auditPayload(req, req.user, 'audit.delete', deleted.action || String(id), `Removed audit record ${id}`),
      ]);
    }
    const back = safeAuditReturnPath(req.body.returnTo);
    res.redirect(`${back}${back.includes('?') ? '&' : '?'}notice=${encodeURIComponent(deleted ? 'Audit entry deleted.' : 'Audit entry not found.')}`);
  });
}

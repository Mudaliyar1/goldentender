import { Router } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { Audit, LoginLock, TrafficEvent } from './db.js';
import { buildTablePdf } from './pdf.js';
import { auditPayload, csrf, requireUser } from './security.js';
import { buildMultiSheetXlsx } from './workbook.js';
import { clean } from './tenders.js';
import { formatAuditAction, formatAuditIst } from './audit.js';

const EVENT_ACTIONS = ['auth.login.failed', 'security.ip-locked', 'security.ip-unblocked'];
const PAGE_SIZE = 25;
const XLSX_LIMIT = 10_000;
const PDF_LIMIT = 1_500;

const superAdminOnly = (req, res, next) => req.user?.role === 'superadmin'
  ? next() : res.status(403).page('message', { title: 'Access denied', message: 'This page is available only to Super Admins.' });

function range(query) {
  const days = [1, 7, 30].includes(Number(query.days)) ? Number(query.days) : 7;
  return { days, from: new Date(Date.now() - days * 86_400_000), to: new Date() };
}

function safeIp(value) {
  const ip = String(value || '').trim();
  return ip && ip.length <= 64 && /^[0-9a-f:.]+(?:\/\d{1,3})?$/i.test(ip) ? ip : '';
}

async function readReport(query = {}) {
  const { days, from, to } = range(query);
  const rawIp = String(query.ip || '').trim().slice(0, 64);
  const searchIp = rawIp ? ipKeyGenerator(rawIp) : '';
  const windowFilter = { createdAt: { $gte: from, $lte: to } };
  const eventFilter = searchIp ? { ...windowFilter, ip: searchIp } : windowFilter;
  const [events, locks, traffic, limitedRequests] = await Promise.all([
    Audit.find({ ...eventFilter, action: { $in: EVENT_ACTIONS } }, 'action target detail ip userAgent createdAt')
      .sort({ createdAt: -1, _id: -1 }).limit(XLSX_LIMIT).lean(),
    LoginLock.find({ lockedUntil: { $gt: new Date() }, ...(searchIp ? { _id: searchIp } : {}) }, 'failures windowStartedAt lastFailedAt lockedUntil unlockedAt unlockedBy')
      .sort({ lastFailedAt: -1 }).limit(500).lean(),
    TrafficEvent.aggregate([
      { $match: eventFilter },
      { $facet: {
        totals: [{ $group: { _id: null, requests: { $sum: 1 }, errors: { $sum: { $cond: [{ $gte: ['$status', 400] }, 1, 0] } }, limited: { $sum: { $cond: [{ $eq: ['$status', 429] }, 1, 0] } } } }],
        ips: [{ $group: { _id: '$ip', requests: { $sum: 1 }, errors: { $sum: { $cond: [{ $gte: ['$status', 400] }, 1, 0] } } } }, { $sort: { requests: -1 } }, { $limit: 15 }],
        paths: [{ $group: { _id: '$path', requests: { $sum: 1 } } }, { $sort: { requests: -1 } }, { $limit: 12 }],
      } },
    ]),
    TrafficEvent.find({ ...eventFilter, status: 429 }, 'ip path status userAgent createdAt')
      .sort({ createdAt: -1, _id: -1 }).limit(XLSX_LIMIT).lean(),
  ]);
  const stats = traffic[0] || {};
  const totals = stats.totals?.[0] || { requests: 0, errors: 0, limited: 0 };
  const trafficEvents = limitedRequests.map(event => ({
    action: 'traffic.rate-limited', target: event.path, detail: `HTTP 429 on ${event.path}`,
    ip: event.ip, userAgent: event.userAgent, createdAt: event.createdAt,
  }));
  const allEvents = [...events, ...trafficEvents].sort((one, two) => new Date(two.createdAt) - new Date(one.createdAt));
  const failedEvents = allEvents.filter(event => event.action === 'auth.login.failed');
  const lockedEvents = allEvents.filter(event => event.action === 'security.ip-locked');
  const topIps = (stats.ips || []).filter(row => row?._id).map(row => ({ ...row, _id: String(row._id) }));
  const topPaths = (stats.paths || []).filter(row => row?._id).map(row => ({ ...row, _id: String(row._id) }));
  return { days, from, to, searchIp, events: allEvents, locks, totals, topIps, topPaths, failedEvents, lockedEvents };
}

function reportRows(report) {
  return report.events.map(event => [
    formatAuditIst(event.createdAt), formatAuditAction(event.action), event.action,
    event.ip || 'Not recorded', event.target || '—', event.detail || '—', event.userAgent || '—',
  ]);
}

function exportSlug(report) { return `${report.days}-days`; }

export function securityDashboardRouter() {
  const router = Router();
  router.use('/super-admin/security', requireUser, superAdminOnly);

  router.get('/super-admin/security', async (req, res) => {
    const report = await readReport(req.query);
    const totalPages = Math.max(1, Math.ceil(report.events.length / PAGE_SIZE));
    const page = Math.min(totalPages, Math.max(1, Number(req.query.page) || 1));
    res.page('security-dashboard', {
      title: 'Security & traffic', report,
      events: report.events.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      page, pages: totalPages,
      xlsxUrl: `/super-admin/security/export.xlsx?days=${report.days}${report.searchIp ? `&ip=${encodeURIComponent(report.searchIp)}` : ''}`,
      pdfUrl: `/super-admin/security/export.pdf?days=${report.days}${report.searchIp ? `&ip=${encodeURIComponent(report.searchIp)}` : ''}`,
      notice: clean(req.query.notice, 200),
      formatAction: formatAuditAction, formatIst: formatAuditIst,
    });
  });

  router.post('/super-admin/security/unblock', csrf, async (req, res) => {
    const ip = safeIp(req.body?.ip);
    if (!ip) return res.redirect(303, '/super-admin/security?notice=Invalid+IP+address');
    const result = await LoginLock.updateOne({ _id: ip }, { $set: { lockedUntil: new Date(0), unlockedAt: new Date(), unlockedBy: String(req.user._id) } });
    if (result.matchedCount) {
      await Audit.create(auditPayload(req, req.user, 'security.ip-unblocked', ip, 'Temporary IP lock cleared by Super Admin')).catch(() => {});
    }
    return res.redirect(303, '/super-admin/security?notice=' + encodeURIComponent(result.matchedCount ? `Unblocked ${ip}.` : 'No active lock found for that IP.'));
  });

  router.post('/super-admin/security/clear-history', csrf, async (req, res) => {
    const { from, to, days } = range(req.body || {});
    const rawIp = String(req.body?.ip || '').trim().slice(0, 64);
    const ip = rawIp ? ipKeyGenerator(rawIp) : '';
    const filter = { createdAt: { $gte: from, $lte: to }, ...(ip ? { ip } : {}) };
    const [auditResult, trafficResult] = await Promise.all([
      Audit.deleteMany({ ...filter, action: { $in: EVENT_ACTIONS } }),
      TrafficEvent.deleteMany(filter),
    ]);
    await Audit.create(auditPayload(req, req.user, 'security.history-cleared', ip || 'window', `Cleared ${days}-day security and traffic history${ip ? ` for ${ip}` : ''}`)).catch(() => {});
    const removed = (auditResult.deletedCount || 0) + (trafficResult.deletedCount || 0);
    return res.redirect(303, `/super-admin/security?days=${days}${ip ? `&ip=${encodeURIComponent(ip)}` : ''}&notice=${encodeURIComponent(`Cleared ${removed} history record(s).`)}`);
  });

  router.get('/super-admin/security/export.xlsx', async (req, res) => {
    const report = await readReport(req.query);
    const rows = reportRows(report).slice(0, XLSX_LIMIT);
    const buffer = buildMultiSheetXlsx([
      { name: 'Summary', rows: [
        ['Golden Tender - Security & Traffic Report'], ['Generated at (IST)', formatAuditIst(new Date())],
        ['Window', `Last ${report.days} day(s)`], ['Total requests', String(report.totals.requests)],
        ['HTTP 4xx/5xx responses', String(report.totals.errors)], ['HTTP 429 responses', String(report.totals.limited)],
        ['Failed login events', String(report.failedEvents.length)], ['IP locks recorded', String(report.lockedEvents.length)],
      ] },
      { name: 'Security events', rows: [['Date & Time (IST)', 'Event', 'Action Code', 'IP Address', 'Target', 'Details', 'User Agent'], ...rows] },
      { name: 'Top IPs', rows: [['IP Address', 'Requests', 'Error responses'], ...report.topIps.map(row => [row._id, row.requests, row.errors])] },
      { name: 'Top paths', rows: [['Path', 'Requests'], ...report.topPaths.map(row => [row._id, row.requests])] },
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="golden-tender-security-${exportSlug(report)}.xlsx"`);
    res.send(buffer);
  });

  router.get('/super-admin/security/export.pdf', async (req, res) => {
    const report = await readReport(req.query);
    const rows = reportRows(report).slice(0, PDF_LIMIT);
    const buffer = buildTablePdf({
      title: 'Golden Tender - Security & Traffic Report', subtitle: `Last ${report.days} day(s)`, landscape: true,
      meta: [`Generated: ${formatAuditIst(new Date())}`, `Requests: ${report.totals.requests}`, `HTTP 429 responses: ${report.totals.limited}`, `Failed logins: ${report.failedEvents.length}`, `Active IP locks: ${report.locks.length}`],
      columns: [{ label: 'Date & Time (IST)', width: 120 }, { label: 'Event', width: 110 }, { label: 'IP Address', width: 90 }, { label: 'Target', width: 110 }, { label: 'Details', width: 230 }],
      rows: rows.map(row => [row[0], row[1], row[3], row[4], row[5]]),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="golden-tender-security-${exportSlug(report)}.pdf"`);
    res.send(buffer);
  });

  return router;
}

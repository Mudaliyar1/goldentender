import { Router } from 'express';
import { Audit, Content, Enquiry, ImportRun, Tender, User } from './db.js';
import { activeWindow, cleanupExpiredTenders, oldWindow, retainedWindow } from './tenders.js';
import { can, effectivePermissions, permit, requireUser, staffProfile, staffRoles } from './security.js';
import { activityFilter } from './workspace-filters.js';
import { securityDashboardRouter } from './security-dashboard.js';

const staffOnly = [requireUser, permit('staff')];
const deny = (res) => res.status(403).page('message', {
  title: 'Access denied',
  message: 'This dashboard is available to a different staff role.',
});

async function adminDashboard(req, res) {
  const tenderAccess = can(req.user, 'tenders');
  const enquiryAccess = can(req.user, 'enquiries');
  const accountAccess = can(req.user, 'accounts');
  if (tenderAccess) await cleanupExpiredTenders();
  const now = new Date();
  const activity = activityFilter(req.query, '/admin');
  const [drafts, published, oldCount, newEnquiries, accounts, notices, enquiries] = await Promise.all([
    tenderAccess ? Tender.countDocuments({ publication: 'draft', ...activeWindow(now) }) : null,
    tenderAccess ? Tender.countDocuments({ publication: 'published', ...activeWindow(now) }) : null,
    tenderAccess ? Tender.countDocuments(oldWindow(now)) : null,
    enquiryAccess ? Enquiry.countDocuments({ status: 'new' }) : null,
    accountAccess ? User.countDocuments({ role: 'user', suspendedAt: null, verifiedAt: { $ne: null } }) : null,
    tenderAccess ? Tender.find({ ...retainedWindow(now), ...activity.filter('updatedAt') }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean() : null,
    enquiryAccess ? Enquiry.find({ status: { $ne: 'resolved' }, ...activity.filter('createdAt') }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean() : null,
  ]);
  res.page('admin', {
    title: 'Admin dashboard',
    workspaceFilters: activity.panel,
    metrics: [
      { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
      { label: 'Published notices', value: published, href: '/admin/tenders' },
      { label: 'Old tenders (1 mo)', value: oldCount, href: '/admin/tenders?lifecycle=old' },
      { label: 'New enquiries', value: newEnquiries, href: '/admin/enquiries' },
      { label: 'Enabled client accounts', value: accounts, href: '/admin/accounts' },
    ].filter(metric => metric.value !== null),
    notices,
    enquiries,
  });
}

async function superDashboard(req, res) {
  await cleanupExpiredTenders();
  const now = new Date();
  const activity = activityFilter(req.query, '/super-admin');
  const staffFilter = { role: { $in: staffRoles } };
  const [staff, admins, suspended, oldCount, publishedPages, recentTeam, audit] = await Promise.all([
    User.countDocuments({ ...staffFilter, suspendedAt: null, verifiedAt: { $ne: null } }),
    User.countDocuments({ role: { $in: ['admin', 'superadmin'] }, suspendedAt: null, verifiedAt: { $ne: null } }),
    User.countDocuments({ ...staffFilter, suspendedAt: { $ne: null } }),
    Tender.countDocuments(oldWindow(now)),
    Content.countDocuments({ publishedAt: { $ne: null } }),
    User.find({ ...staffFilter, ...activity.filter('updatedAt') }, 'name role suspendedAt verifiedAt staffInvite.expiresAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Audit.find(activity.filter('createdAt'), 'action target createdAt').sort({ createdAt: -1, _id: -1 }).limit(8).lean(),
  ]);
  res.page('super-admin', {
    title: 'Super admin dashboard',
    workspaceFilters: activity.panel,
    metrics: [
      { label: 'Enabled staff accounts', value: staff, href: '/admin/team' },
      { label: 'Enabled administrators', value: admins, href: '/admin/team' },
      { label: 'Suspended staff', value: suspended, href: '/admin/team' },
      { label: 'Old tenders (1 mo)', value: oldCount, href: '/admin/tenders?lifecycle=old' },
      { label: 'Published content pages', value: publishedPages, href: '/admin/content' },
    ],
    recentTeam,
    audit,
  });
}

async function tenderActivity(activity, now = new Date()) {
  const [drafts, published, oldCount, notices] = await Promise.all([
    Tender.countDocuments({ publication: 'draft', ...activeWindow(now) }),
    Tender.countDocuments({ publication: 'published', ...activeWindow(now) }),
    Tender.countDocuments(oldWindow(now)),
    Tender.find({ publication: 'draft', ...retainedWindow(now), ...activity.filter('updatedAt') }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  return {
    metrics: [
      { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
      { label: 'Published notices', value: published, href: '/admin/tenders' },
      { label: 'Old tenders (1 mo)', value: oldCount, href: '/admin/tenders?lifecycle=old' },
    ],
    notices,
  };
}

async function importActivity(actor, activity) {
  const [previews, imports] = await Promise.all([
    ImportRun.countDocuments({ actor, status: 'preview' }),
    ImportRun.find({ actor, ...activity.filter('updatedAt') }, 'name status updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  return { metrics: [{ label: 'Your import previews', value: previews, href: '/admin/imports' }], imports };
}

async function enquiryActivity(actor, activity) {
  const assigned = { assignedTo: actor, status: { $ne: 'resolved' } };
  const [fresh, assignedCount, resolved, assignedEnquiries, newEnquiries] = await Promise.all([
    Enquiry.countDocuments({ status: 'new' }),
    Enquiry.countDocuments(assigned),
    Enquiry.countDocuments({ assignedTo: actor, status: 'resolved' }),
    Enquiry.find({ ...assigned, ...activity.filter('updatedAt') }, 'kind name status createdAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Enquiry.find({ status: 'new', assignedTo: null, ...activity.filter('createdAt') }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  return {
    metrics: [
      { label: 'New enquiries', value: fresh, href: '/admin/enquiries' },
      { label: 'Your open assignments', value: assignedCount, href: '/admin/enquiries' },
      { label: 'Your resolved enquiries', value: resolved, href: '/admin/enquiries' },
    ],
    assignedEnquiries,
    newEnquiries,
  };
}

async function staffDashboard(req, res) {
  if (can(req.user, 'tenders')) await cleanupExpiredTenders();
  const now = new Date();
  const activity = activityFilter(req.query, '/staff');
  const [tenders, imports, enquiries] = await Promise.all([
    can(req.user, 'tenders') ? tenderActivity(activity, now) : null,
    can(req.user, 'imports') ? importActivity(req.user._id, activity) : null,
    can(req.user, 'enquiries') ? enquiryActivity(req.user._id, activity) : null,
  ]);
  res.page('staff', {
    title: 'Staff dashboard', workspaceFilters: activity.panel, tenders, imports, enquiries,
    metrics: [...(tenders?.metrics ?? []), ...(imports?.metrics ?? []), ...(enquiries?.metrics ?? [])],
  });
}

export function workspaceRouter() {
  const router = Router();
  router.use(securityDashboardRouter());
  router.get('/api/workspace-access', (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (!req.user) return res.status(401).json({ error: 'Sign in required' });
    if (!['admin', 'staff'].includes(req.user.role)) return res.status(403).json({ error: 'Access denied' });
    return res.json({ access: effectivePermissions(req.user).join(',') });
  });
  router.get('/admin', ...staffOnly, (req, res) => {
    const { home } = staffProfile(req.user);
    return home === '/admin' ? adminDashboard(req, res) : res.redirect(home);
  });
  router.get('/super-admin', ...staffOnly, (req, res) => req.user.role === 'superadmin' ? superDashboard(req, res) : deny(res));
  router.get('/staff', ...staffOnly, (req, res) => staffProfile(req.user).home === '/staff' ? staffDashboard(req, res) : deny(res));
  return router;
}

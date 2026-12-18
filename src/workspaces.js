import { Router } from 'express';
import { Audit, Content, Enquiry, ImportRun, Tender, User } from './db.js';
import { activeWindow, cleanupExpiredTenders, oldWindow, retainedWindow } from './tenders.js';
import { can, permit, requireUser, staffProfile, staffRoles } from './security.js';
import { activityFilter } from './workspace-filters.js';

const staffOnly = [requireUser, permit('staff')];
const deny = (res) => res.status(403).page('message', {
  title: 'Access denied',
  message: 'This dashboard is available to a different staff role.',
});

async function adminDashboard(req, res) {
  await cleanupExpiredTenders();
  const now = new Date();
  const activity = activityFilter(req.query, '/admin');
  const [drafts, published, oldCount, newEnquiries, accounts, notices, enquiries] = await Promise.all([
    Tender.countDocuments({ publication: 'draft', ...activeWindow(now) }),
    Tender.countDocuments({ publication: 'published', ...activeWindow(now) }),
    Tender.countDocuments(oldWindow(now)),
    Enquiry.countDocuments({ status: 'new' }),
    User.countDocuments({ role: 'user', suspendedAt: null, verifiedAt: { $ne: null } }),
    Tender.find({ ...retainedWindow(now), ...activity.filter('updatedAt') }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Enquiry.find({ status: { $ne: 'resolved' }, ...activity.filter('createdAt') }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  res.page('admin', {
    title: 'Admin dashboard',
    workspaceFilters: activity.panel,
    metrics: [
      { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
      { label: 'Published notices', value: published, href: '/admin/tenders' },
      { label: 'Old tenders (1 mo)', value: oldCount, href: '/admin/tenders?lifecycle=old' },
      { label: 'New enquiries', value: newEnquiries, href: '/admin/enquiries' },
      { label: 'Enabled customer accounts', value: accounts, href: '/admin/accounts' },
    ],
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

async function tenderActivity(actor, activity, now = new Date()) {
  const [drafts, published, oldCount, previews, notices, imports] = await Promise.all([
    Tender.countDocuments({ publication: 'draft', ...activeWindow(now) }),
    Tender.countDocuments({ publication: 'published', ...activeWindow(now) }),
    Tender.countDocuments(oldWindow(now)),
    ImportRun.countDocuments({ actor, status: 'preview' }),
    Tender.find({ publication: 'draft', ...retainedWindow(now), ...activity.filter('updatedAt') }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    ImportRun.find({ actor, ...activity.filter('updatedAt') }, 'name status updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  return {
    metrics: [
      { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
      { label: 'Published notices', value: published, href: '/admin/tenders' },
      { label: 'Old tenders (1 mo)', value: oldCount, href: '/admin/tenders?lifecycle=old' },
      { label: 'Your import previews', value: previews, href: '/admin/imports' },
    ],
    notices,
    imports,
  };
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
  await cleanupExpiredTenders();
  const now = new Date();
  const activity = activityFilter(req.query, '/staff');
  const [tenders, enquiries] = await Promise.all([
    can(req.user, 'tenders') ? tenderActivity(req.user._id, activity, now) : null,
    can(req.user, 'enquiries') ? enquiryActivity(req.user._id, activity) : null,
  ]);
  res.page('staff', {
    title: 'Staff dashboard', workspaceFilters: activity.panel, tenders, enquiries,
    metrics: [...(tenders?.metrics ?? []), ...(enquiries?.metrics ?? [])],
  });
}

export function workspaceRouter() {
  const router = Router();
  router.get('/admin', ...staffOnly, (req, res) => {
    const { home } = staffProfile(req.user);
    return home === '/admin' ? adminDashboard(req, res) : res.redirect(home);
  });
  router.get('/super-admin', ...staffOnly, (req, res) => req.user.role === 'superadmin' ? superDashboard(req, res) : deny(res));
  router.get('/staff', ...staffOnly, (req, res) => staffProfile(req.user).home === '/staff' ? staffDashboard(req, res) : deny(res));
  return router;
}

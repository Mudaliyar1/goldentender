import { Router } from 'express';
import { Audit, Content, Enquiry, ImportRun, Tender, User } from './db.js';
import { permit, requireUser, staffProfile, staffRoles } from './security.js';
import { activityFilter } from './workspace-filters.js';

const staffOnly = [requireUser, permit('staff')];
const deny = (res) => res.status(403).page('message', {
  title: 'Access denied',
  message: 'This dashboard is available to a different staff role.',
});

async function adminDashboard(req, res) {
  const activity = activityFilter(req.query, '/admin');
  const [drafts, published, newEnquiries, accounts, notices, enquiries] = await Promise.all([
    Tender.countDocuments({ publication: 'draft', deletedAt: null }),
    Tender.countDocuments({ publication: 'published', deletedAt: null }),
    Enquiry.countDocuments({ status: 'new', deletedAt: null }),
    User.countDocuments({ role: { $in: ['user', 'subscriber'] }, suspendedAt: null, verifiedAt: { $ne: null } }),
    Tender.find({ deletedAt: null, ...activity.filter('updatedAt') }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Enquiry.find({ deletedAt: null, status: { $ne: 'resolved' }, ...activity.filter('createdAt') }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  res.page('admin', {
    title: 'Admin dashboard',
    workspaceFilters: activity.panel,
    metrics: [
      { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
      { label: 'Published notices', value: published, href: '/admin/tenders' },
      { label: 'New enquiries', value: newEnquiries, href: '/admin/enquiries' },
      { label: 'Enabled customer accounts', value: accounts, href: '/admin/accounts' },
    ],
    notices,
    enquiries,
  });
}

async function superDashboard(req, res) {
  const activity = activityFilter(req.query, '/super-admin');
  const staffFilter = { role: { $in: staffRoles } };
  const [staff, admins, suspended, publishedPages, recentTeam, audit] = await Promise.all([
    User.countDocuments({ ...staffFilter, suspendedAt: null, verifiedAt: { $ne: null } }),
    User.countDocuments({ role: { $in: ['admin', 'superadmin'] }, suspendedAt: null, verifiedAt: { $ne: null } }),
    User.countDocuments({ ...staffFilter, suspendedAt: { $ne: null } }),
    Content.countDocuments({ publishedAt: { $ne: null } }),
    User.find({ ...staffFilter, ...activity.filter('updatedAt') }, 'name role suspendedAt verifiedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Audit.find(activity.filter('createdAt'), 'action target createdAt').sort({ createdAt: -1, _id: -1 }).limit(8).lean(),
  ]);
  res.page('super-admin', {
    title: 'Super admin dashboard',
    workspaceFilters: activity.panel,
    metrics: [
      { label: 'Enabled staff accounts', value: staff, href: '/admin/team' },
      { label: 'Enabled administrators', value: admins, href: '/admin/team' },
      { label: 'Suspended staff', value: suspended, href: '/admin/team' },
      { label: 'Published content pages', value: publishedPages, href: '/admin/content' },
    ],
    recentTeam,
    audit,
  });
}

async function staffDashboard(req, res) {
  const activity = activityFilter(req.query, '/staff');
  const operator = req.user.role === 'operator';
  if (operator) {
    const [drafts, published, previews, notices, imports] = await Promise.all([
      Tender.countDocuments({ publication: 'draft', deletedAt: null }),
      Tender.countDocuments({ publication: 'published', deletedAt: null }),
      ImportRun.countDocuments({ actor: req.user._id, status: 'preview' }),
      Tender.find({ publication: 'draft', deletedAt: null, ...activity.filter('updatedAt') }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
      ImportRun.find({ actor: req.user._id, ...activity.filter('updatedAt') }, 'name status updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    ]);
    return res.page('staff-operator', {
      title: 'Tender operator dashboard',
      workspaceFilters: activity.panel,
      metrics: [
        { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
        { label: 'Published notices', value: published, href: '/admin/tenders' },
        { label: 'Your import previews', value: previews, href: '/admin/imports' },
      ],
      notices,
      imports,
    });
  }

  const assigned = { assignedTo: req.user._id, status: { $ne: 'resolved' }, deletedAt: null };
  const [fresh, assignedCount, resolved, assignedEnquiries, newEnquiries] = await Promise.all([
    Enquiry.countDocuments({ status: 'new', deletedAt: null }),
    Enquiry.countDocuments(assigned),
    Enquiry.countDocuments({ assignedTo: req.user._id, status: 'resolved', deletedAt: null }),
    Enquiry.find({ ...assigned, ...activity.filter('updatedAt') }, 'kind name status createdAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Enquiry.find({ status: 'new', assignedTo: null, deletedAt: null, ...activity.filter('createdAt') }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  res.page('staff-support', {
    title: 'Support staff dashboard',
    workspaceFilters: activity.panel,
    metrics: [
      { label: 'New enquiries', value: fresh, href: '/admin/enquiries' },
      { label: 'Your open assignments', value: assignedCount, href: '/admin/enquiries' },
      { label: 'Your resolved enquiries', value: resolved, href: '/admin/enquiries' },
    ],
    assignedEnquiries,
    newEnquiries,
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

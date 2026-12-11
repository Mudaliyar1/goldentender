import { Router } from 'express';
import { Audit, Content, Enquiry, ImportRun, Tender, User } from './db.js';
import { permit, requireUser, staffProfile, staffRoles } from './security.js';

const staffOnly = [requireUser, permit('staff')];
const deny = (res) => res.status(403).page('message', {
  title: 'Access denied',
  message: 'This dashboard is available to a different staff role.',
});

async function adminDashboard(_req, res) {
  const [drafts, published, newEnquiries, accounts, notices, enquiries] = await Promise.all([
    Tender.countDocuments({ publication: 'draft' }),
    Tender.countDocuments({ publication: 'published' }),
    Enquiry.countDocuments({ status: 'new' }),
    User.countDocuments({ role: { $in: ['user', 'subscriber'] }, suspendedAt: null, verifiedAt: { $ne: null } }),
    Tender.find({}, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Enquiry.find({ status: { $ne: 'resolved' } }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  res.page('admin', {
    title: 'Admin dashboard',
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

async function superDashboard(_req, res) {
  const staffFilter = { role: { $in: staffRoles } };
  const [staff, admins, suspended, publishedPages, recentTeam, audit] = await Promise.all([
    User.countDocuments({ ...staffFilter, suspendedAt: null, verifiedAt: { $ne: null } }),
    User.countDocuments({ role: { $in: ['admin', 'superadmin'] }, suspendedAt: null, verifiedAt: { $ne: null } }),
    User.countDocuments({ ...staffFilter, suspendedAt: { $ne: null } }),
    Content.countDocuments({ publishedAt: { $ne: null } }),
    User.find(staffFilter, 'name role suspendedAt verifiedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Audit.find({}, 'action target createdAt').sort({ createdAt: -1, _id: -1 }).limit(8).lean(),
  ]);
  res.page('super-admin', {
    title: 'Super admin dashboard',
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
  const operator = req.user.role === 'operator';
  if (operator) {
    const [drafts, published, previews, notices, imports] = await Promise.all([
      Tender.countDocuments({ publication: 'draft' }),
      Tender.countDocuments({ publication: 'published' }),
      ImportRun.countDocuments({ actor: req.user._id, status: 'preview' }),
      Tender.find({ publication: 'draft' }, 'title publication updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
      ImportRun.find({ actor: req.user._id }, 'name status updatedAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    ]);
    return res.page('staff-operator', {
      title: 'Tender operator dashboard',
      metrics: [
        { label: 'Tender drafts', value: drafts, href: '/admin/tenders' },
        { label: 'Published notices', value: published, href: '/admin/tenders' },
        { label: 'Your import previews', value: previews, href: '/admin/imports' },
      ],
      notices,
      imports,
    });
  }

  const assigned = { assignedTo: req.user._id, status: { $ne: 'resolved' } };
  const [fresh, assignedCount, resolved, assignedEnquiries, newEnquiries] = await Promise.all([
    Enquiry.countDocuments({ status: 'new' }),
    Enquiry.countDocuments(assigned),
    Enquiry.countDocuments({ assignedTo: req.user._id, status: 'resolved' }),
    Enquiry.find(assigned, 'kind name status createdAt').sort({ updatedAt: -1, _id: -1 }).limit(6).lean(),
    Enquiry.find({ status: 'new', assignedTo: null }, 'kind name status createdAt').sort({ createdAt: -1, _id: -1 }).limit(6).lean(),
  ]);
  res.page('staff-support', {
    title: 'Support staff dashboard',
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

import { Router } from 'express';
import mongoose from 'mongoose';
import { AccessLock, Attachment, AttendanceHoliday, AttendancePolicy, AttendanceSession, AttendanceShift, AttendanceShiftAssignment,
  Audit, BrandingVersion, ClientRequest, Content, Directory, Enquiry, ImportRun, Job, MediaAsset, SavedSearch, SavedTender, SiteSettings, Subscriber, Tender,
  ThemeVersion, TrafficCounter, User } from './db.js';
import { discardAttachments, purgeContentMediaFiles, purgeTenderData, removeAttachmentData } from './attachments.js';
import { canDeleteAccount } from './staff-access.js';
import { objectId, permit, requireUser, verifyPassword } from './security.js';
import { guard } from './traffic.js';
import { auditable, missingEntry, taxonomyLock, workspaceError } from './workspace-data.js';
import { cloudMediaUsage, removeBrandingVersion } from './media.js';
import { queueTenderDeletion, tenderDeletionStatus } from './tender-deletion.js';
import { estimateIndexMaintenance, indexStorageDetails, latestIndexMaintenance, queueIndexMaintenance } from './index-maintenance.js';
import { brevoEvents, brevoFilters, readBrevoDashboard, readBrevoMessage, validBrevoRange } from './brevo-dashboard.js';
import { brevoCleanupStatus, queueBrevoCleanup } from './brevo-log-cleanup.js';

const path = '/admin/storage';
const commandOptions = { timeoutMS: 8000 };
const storageAccess = [requireUser, permit('storage')];
const superOnly = [...storageAccess, (req, res, next) => req.user.role === 'superadmin' ? next()
  : res.status(403).page('message', { title: 'Access denied', message: 'Only super administrators can manage database storage.' })];

const groups = {
  tenders: { model: Tender, title: 'Tender notices', fields: ['title', 'publicReference', 'publication'], label: row => row.title,
    detail: row => [row.publicReference, row.publication].filter(Boolean).join(' · '), warning: 'Deleting a tender also removes its uploaded documents, saved tender links and related mail jobs.' },
  documents: { model: Attachment, title: 'Tender documents', fields: ['filename', 'label', 'size', 'storageId', 'scan'], label: row => row.filename || row.label,
    detail: row => `${row.scan || 'Unknown scan status'} · File ${formatBytes(row.size)}`, warning: 'The document and any stored file contents will be permanently removed from the tender.' },
  accounts: { model: User, title: 'Accounts', fields: ['name', 'email', 'role'], label: row => row.name, detail: row => `${row.email} · ${row.role}`,
    warning: 'Account removal follows the account deletion workflow and requires your current password.' },
  enquiries: { model: Enquiry, title: 'Enquiries', fields: ['name', 'kind', 'status'], label: row => row.name, detail: row => `${row.kind} · ${row.status}`,
    warning: 'This permanently removes the enquiry and its correspondence details.' },
  subscribers: { model: Subscriber, title: 'Website subscribers', fields: ['email', 'status', 'source'], label: row => row.email, detail: row => `${row.status} · ${row.source || 'footer'}`,
    warning: 'This permanently removes the subscriber email record and any queued mail jobs for it.' },
  imports: { model: ImportRun, title: 'Import history', filter: { status: { $in: ['preview', 'complete', 'failed'] } }, fields: ['name', 'status'], label: row => row.name, detail: row => row.status,
    warning: 'Deleting an import removes its stored preview or history. Tender notices already imported remain in the register.' },
  branding: { model: BrandingVersion, title: 'Saved branding versions', fields: ['name', 'number'], label: row => row.name, detail: row => `Version ${row.number}`,
    warning: 'This removes the saved version and its images. The currently published branding stays in website settings.' },
  searches: { model: SavedSearch, title: 'Saved searches', fields: ['label'], label: row => row.label, warning: 'This removes the client’s saved search and any future alerts it would produce.' },
  bookmarks: { model: SavedTender, title: 'Saved tender links', fields: ['tender'], label: row => `Tender ${row.tender}`, warning: 'This removes a saved tender link from the client’s account.' },
  attendance: { model: AttendanceSession, title: 'Signed-out attendance sessions', filter: { signedOutAt: { $type: 'date' } }, fields: ['loginAt', 'signedOutAt'],
    label: row => `Session ${row.loginAt?.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) || row._id}`, warning: 'This removes a signed-out session and changes that employee’s historical attendance totals.', stringId: true },
  requests: { model: ClientRequest, title: 'Reviewed client requests', filter: { status: { $in: ['approved', 'rejected'] } }, fields: ['firstName', 'lastName', 'status'],
    label: row => [row.firstName, row.lastName].filter(Boolean).join(' '), detail: row => row.status, warning: 'This removes the reviewed request from sales activity reports. Any client account created from it remains active.' },
  directory: { model: Directory, title: 'Directory entries', filter: { kind: { $in: ['state', 'city', 'authority', 'source'] } }, fields: ['name', 'kind'], label: row => row.name, detail: row => row.kind,
    warning: 'This deletes the selected directory entry. Existing tender listings retain their recorded text values.' },
};

const collectionHints = {
  tenders: 'Published, draft, and archived tenders',
  documents: 'Attached tender PDF and spreadsheet details',
  accounts: 'Client, staff, salesman, and admin user accounts',
  enquiries: 'Contact form and callback requests from visitors',
  subscribers: 'Visitor email subscriptions for tender updates',
  imports: 'Uploaded Excel/CSV bulk import previews and logs',
  branding: 'Previous logo and layout snapshots',
  searches: 'Client saved filter presets and email alerts',
  bookmarks: 'Tenders bookmarked by client accounts',
  attendance: 'Completed staff login and logout work sessions',
  requests: 'Approved and rejected salesman onboarding requests',
  directory: 'States, cities, departments, and issuing authorities',
};
const collectionNames = new Map(Object.entries(groups).map(([key, group]) => [
  group.model.collection.name,
  { label: group.title, group: key, hint: collectionHints[key] || '' },
]));
for (const [name, label, hint, group] of [
  ['importrows', 'Import rows', 'Temporary tender import review rows'],
  ['tenderFiles.files', 'Uploaded file metadata', 'Names and sizes for older files saved in MongoDB', 'documents'],
  ['tenderFiles.chunks', 'Uploaded file contents', 'Older tender files saved directly inside MongoDB', 'documents'],
  ['attachmentUploads', 'Upload staging records', 'Temporary file upload progress records'],
  [MediaAsset.collection.name, 'Cloudinary media references', 'Lightweight links to tender files and logos hosted on Cloudinary'],
  ['sessions', 'Sign-in sessions', 'Active browser login sessions'],
  [SiteSettings.collection.name, 'Website settings and active branding', 'Company contact info, maintenance mode, and active logo'],
  [ThemeVersion.collection.name, 'Saved theme versions', 'Saved website font and color theme snapshots'],
  [Content.collection.name, 'Public website content', 'About, Help, Privacy, Terms, and DPDP policy pages'],
  [Audit.collection.name, 'Audit history', 'Automatic log of staff and administrator actions'],
  [AccessLock.collection.name, 'Sequence counters and locks', 'Internal numbering counters (tender and employee IDs)'],
  [TrafficCounter.collection.name, 'Rate-limit counters', 'Automatic spam and login-protection counters'],
  [Job.collection.name, 'Mail queue and delivery history', 'Queued and delivered notification emails'],
  [AttendanceHoliday.collection.name, 'Company holidays', 'Holidays excluded from working days'],
  [AttendancePolicy.collection.name, 'Attendance policy', 'Working days, daily target hours, and idle timeout'],
  [AttendanceShift.collection.name, 'Employee shifts', 'Configured shift timings and scheduled lunch breaks'],
  [AttendanceShiftAssignment.collection.name, 'Shift assignments', 'Which employee is assigned to which shift'],
]) {
  collectionNames.set(name, { label, hint, group });
}

function numeric(value) {
  if (value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function formatBytes(value) {
  if (value == null) return 'Unavailable';
  if (!value) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / 1024 ** unit).toLocaleString('en-IN', { maximumFractionDigits: unit ? 2 : 0 })} ${units[unit]}`;
}

function diskCapacity(stats) {
  const pairs = [stats, ...Object.values(stats?.raw || {})].filter(Boolean);
  const sizes = pairs.map(entry => [numeric(entry.fsUsedSize), numeric(entry.fsTotalSize)]);
  const valid = ([used, capacity]) => capacity > 0 && used != null && used <= capacity;
  // A mongos may expose disk figures per shard rather than at the top level.
  const reported = valid(sizes[0] || []) ? [sizes[0]] : sizes.slice(1);
  if (!reported.length || !reported.every(valid)) return null;
  const used = reported.reduce((sum, pair) => sum + pair[0], 0);
  const capacity = reported.reduce((sum, pair) => sum + pair[1], 0);
  return { used, capacity, remaining: capacity - used, percent: used / capacity * 100, scope: reported.length > 1 ? 'MongoDB shard disks' : 'MongoDB server disk' };
}

export async function readStorage(db = mongoose.connection.db) {
  const databaseStats = async () => {
    try { return await db.command({ dbStats: 1, scale: 1, freeStorage: 1 }, commandOptions); }
    catch { return db.command({ dbStats: 1, scale: 1 }, commandOptions); }
  };
  const [databaseResult, collectionsResult] = await Promise.allSettled([
    databaseStats(), db.listCollections({ type: 'collection' }, { nameOnly: true, authorizedCollections: true, ...commandOptions }).toArray(),
  ]);
  const stats = databaseResult.status === 'fulfilled' ? databaseResult.value : null;
  const collections = collectionsResult.status === 'fulfilled' ? collectionsResult.value : [];
  const rows = [];
  // Limit parallel diagnostic commands so large databases do not flood the pool.
  for (let index = 0; index < collections.length; index += 6) {
    const batch = await Promise.all(collections.slice(index, index + 6).map(async ({ name }) => {
      const info = collectionNames.get(name) || { label: name };
      try {
        const result = await db.command({ collStats: name, scale: 1 }, commandOptions);
        const data = numeric(result.size), stored = numeric(result.storageSize), indexes = numeric(result.totalIndexSize);
        return { name, ...info, count: numeric(result.count), data, stored, indexes, planBytes: data != null && indexes != null ? data + indexes : null,
          allocated: numeric(result.totalSize) ?? (stored != null && indexes != null ? stored + indexes : null) };
      } catch { return { name, ...info, count: null, data: null, stored: null, indexes: null, allocated: null, planBytes: null }; }
    }));
    rows.push(...batch);
  }
  const disk = diskCapacity(stats);
  let atlasUsed = null;
  let configuredCapacityMiB = null;
  if (!disk) {
    try { atlasUsed = numeric((await db.command({ atlasSize: 1 }, commandOptions)).atlasSize); }
    catch { /* This command exists only on supported Atlas tiers. */ }
    if (atlasUsed != null) {
      try {
        const settings = await db.collection(SiteSettings.collection.name).findOne({ _id: 'site' }, { projection: { storageCapacityMiB: 1 }, ...commandOptions });
        configuredCapacityMiB = numeric(settings?.storageCapacityMiB);
      } catch { /* The capacity remains unknown if the settings cannot be read. */ }
    }
  }
  const atlasCapacity = configuredCapacityMiB > 0 ? configuredCapacityMiB * 1024 ** 2 : null;
  const quota = atlasCapacity && atlasUsed != null ? { capacity: atlasCapacity, used: atlasUsed, remaining: Math.max(0, atlasCapacity - atlasUsed),
    percent: atlasUsed / atlasCapacity * 100, scope: 'MongoDB Atlas plan' } : null;
  const data = numeric(stats?.dataSize), stored = numeric(stats?.storageSize), indexes = numeric(stats?.indexSize);
  const allocated = numeric(stats?.totalSize) ?? (stored != null && indexes != null ? stored + indexes : null);
  const planUsage = data != null && indexes != null ? data + indexes : null;
  const sizeField = atlasUsed != null ? 'planBytes' : 'allocated';
  rows.sort((a, b) => (b[sizeField] ?? -1) - (a[sizeField] ?? -1) || a.name.localeCompare(b.name));
  return { database: db.databaseName, disk, atlasUsed, quota, configuredCapacityMiB, planUsage, data, stored, indexes, allocated, reusable: numeric(stats?.totalFreeStorageSize),
    collectionCount: numeric(stats?.collections), objects: numeric(stats?.objects), rows, complete: Boolean(stats && collectionsResult.status === 'fulfilled' && rows.every(row => row.allocated != null)), checkedAt: new Date() };
}

function groupFor(key) {
  if (!Object.hasOwn(groups, key)) throw missingEntry();
  return groups[key];
}

function recordId(group, value) {
  if (group.stringId && typeof value === 'string' && value.length <= 128 && value.length > 0) return value;
  if (!group.stringId && objectId(value)) return new mongoose.Types.ObjectId(value);
  throw missingEntry();
}

const projection = group => Object.fromEntries([...group.fields.map(field => [field, 1]), ['createdAt', 1], ['documentBytes', { $bsonSize: '$$ROOT' }]]);
const rowView = (group, row) => ({ ...row, label: group.label(row) || String(row._id), detail: group.detail?.(row) || '' });
const groupPath = key => `${path}/data/${key}`;

async function selectedRecord(group, id) {
  const [row] = await group.model.aggregate([{ $match: { ...group.filter, _id: recordId(group, id) } }, { $project: projection(group) }]);
  if (!row) throw missingEntry();
  return rowView(group, row);
}

async function selectedRecords(group, rawValues) {
  const list = [rawValues].flat().filter(value => typeof value === 'string' && value.trim());
  const seen = new Set();
  const ids = [];
  for (const raw of list) {
    const id = recordId(group, raw.trim());
    const key = String(id);
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
    if (ids.length >= 100) break;
  }
  if (!ids.length) return [];
  const rows = await group.model.aggregate([
    { $match: { ...group.filter, _id: { $in: ids } } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $project: projection(group) },
  ]);
  return rows.map(row => rowView(group, row));
}

async function readCloudinaryStorage({ filter = 'all', q = '', page = 1, refresh = false } = {}) {
  const [usage, byState, byType, legacyStats, site] = await Promise.all([
    cloudMediaUsage({ refresh }),
    MediaAsset.aggregate([{ $group: { _id: '$state', count: { $sum: 1 }, bytes: { $sum: '$size' } } }]),
    MediaAsset.aggregate([{ $match: { state: 'ready' } }, { $group: { _id: '$resourceType', count: { $sum: 1 }, bytes: { $sum: '$size' } } }]),
    Attachment.aggregate([
      { $match: { mediaAsset: null } },
      { $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: '$size' } } },
    ]),
    SiteSettings.findById('site', 'logoMedia wordmarkMedia').lean(),
  ]);
  const stateMap = new Map(byState.map(row => [row._id, row]));
  const typeMap = new Map(byType.map(row => [row._id, row]));
  const readyCount = stateMap.get('ready')?.count || 0;
  const readyBytes = stateMap.get('ready')?.bytes || 0;
  const pendingCount = (stateMap.get('staging')?.count || 0) + (stateMap.get('deleting')?.count || 0);
  const pendingBytes = (stateMap.get('staging')?.bytes || 0) + (stateMap.get('deleting')?.bytes || 0);
  const rawDocs = typeMap.get('raw') || { count: 0, bytes: 0 };
  const images = typeMap.get('image') || { count: 0, bytes: 0 };

  const activeBrandIds = [site?.logoMedia, site?.wordmarkMedia].filter(Boolean).map(String);
  const [brandingRows, attachmentRows] = await Promise.all([
    BrandingVersion.find({}, 'name logoMedia wordmarkMedia').lean(),
    Attachment.find({ mediaAsset: { $ne: null } }, 'mediaAsset filename label tender').lean(),
  ]);
  const tenderIds = [...new Set(attachmentRows.map(item => String(item.tender)).filter(Boolean))];
  const tenderRows = tenderIds.length ? await Tender.find({ _id: { $in: tenderIds } }, 'title publicReference').lean() : [];
  const tenderMap = new Map(tenderRows.map(row => [String(row._id), row]));
  const attachmentByAsset = new Map(attachmentRows.map(item => [String(item.mediaAsset), item]));
  const brandingByAsset = new Map();
  for (const version of brandingRows) {
    if (version.logoMedia) brandingByAsset.set(String(version.logoMedia), `Saved branding logo (${version.name})`);
    if (version.wordmarkMedia) brandingByAsset.set(String(version.wordmarkMedia), `Saved branding wordmark (${version.name})`);
  }

  const assetQuery = {};
  if (filter === 'pending') assetQuery.state = { $in: ['staging', 'deleting'] };
  else if (filter === 'documents') {
    const docIds = [...attachmentByAsset.keys()].filter(id => objectId(id)).map(id => new mongoose.Types.ObjectId(id));
    assetQuery._id = { $in: docIds };
  } else if (filter === 'branding') {
    const brandIds = [...new Set([...activeBrandIds, ...brandingByAsset.keys()])].filter(id => objectId(id)).map(id => new mongoose.Types.ObjectId(id));
    assetQuery._id = { $in: brandIds };
  }
  if (q) {
    const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matchedDocAssetIds = attachmentRows
      .filter(row => regex.test(row.filename || '') || regex.test(row.label || '') || regex.test(tenderMap.get(String(row.tender))?.title || ''))
      .map(row => row.mediaAsset);
    const matchedBrandIds = [...brandingByAsset.entries()]
      .filter(([, label]) => regex.test(label))
      .map(([id]) => id)
      .filter(id => objectId(id))
      .map(id => new mongoose.Types.ObjectId(id));
    assetQuery.$or = [
      { publicId: regex },
      { format: regex },
      ...(matchedDocAssetIds.length ? [{ _id: { $in: matchedDocAssetIds } }] : []),
      ...(matchedBrandIds.length ? [{ _id: { $in: matchedBrandIds } }] : []),
    ];
  }

  const pageSize = 25;
  const totalAssets = await MediaAsset.countDocuments(assetQuery);
  const pages = Math.max(1, Math.ceil(totalAssets / pageSize));
  const currentPage = Math.max(1, Math.min(pages, page));
  const assets = await MediaAsset.find(assetQuery).sort({ createdAt: -1, _id: -1 }).skip((currentPage - 1) * pageSize).limit(pageSize).lean();
  const rows = assets.map(asset => {
    const id = String(asset._id);
    const att = attachmentByAsset.get(id);
    const tender = att ? tenderMap.get(String(att.tender)) : null;
    let usedBy = 'Unlinked file';
    let detail = '';
    let manageHref = '';
    if (att) {
      usedBy = att.filename || att.label || 'Tender attachment';
      detail = tender ? `Tender: ${tender.title}${tender.publicReference ? ` (${tender.publicReference})` : ''}` : 'Tender attachment';
      manageHref = tender ? `/admin/tenders/${tender._id}` : '';
    } else if (site?.logoMedia && String(site.logoMedia) === id) {
      usedBy = 'Active website logo';
      detail = 'Website settings & active branding';
      manageHref = '/admin/settings?tab=logo';
    } else if (site?.wordmarkMedia && String(site.wordmarkMedia) === id) {
      usedBy = 'Active website wordmark';
      detail = 'Website settings & active branding';
      manageHref = '/admin/settings?tab=logo';
    } else if (brandingByAsset.has(id)) {
      usedBy = brandingByAsset.get(id);
      detail = 'Branding history snapshot';
      manageHref = '/admin/settings?tab=logo';
    } else if (asset.state === 'staging') {
      usedBy = 'Temporary upload staging';
      detail = 'Awaiting form save or auto-cleanup';
    } else if (asset.state === 'deleting') {
      usedBy = 'Queued for removal';
      detail = 'Scheduled for Cloudinary cleanup';
    }
    return {
      ...asset,
      usedBy,
      detail,
      manageHref,
      typeLabel: asset.resourceType === 'raw' ? 'Document (raw)' : 'Image',
      stateLabel: asset.state === 'ready' ? 'Active' : asset.state === 'staging' ? 'Staging' : 'Removing',
    };
  });

  const link = (p) => `${path}/cloudinary?${new URLSearchParams({ filter, ...(q ? { q } : {}), page: String(p) })}`;
  return {
    usage,
    summary: {
      readyCount,
      readyBytes,
      pendingCount,
      pendingBytes,
      rawCount: rawDocs.count,
      rawBytes: rawDocs.bytes,
      imageCount: images.count,
      imageBytes: images.bytes,
      legacyCount: legacyStats[0]?.count || 0,
      legacyBytes: legacyStats[0]?.bytes || 0,
    },
    rows,
    totalAssets,
    filter,
    q,
    pagination: { page: currentPage, pages, previous: currentPage > 1 ? link(currentPage - 1) : '', next: currentPage < pages ? link(currentPage + 1) : '' },
    checkedAt: new Date(),
  };
}

export function storageRouter(config = {}) {
  const router = Router();
  router.use(path + '/unlock', ...superOnly, (req, res) => res.redirect(303, path));
  router.use(path, ...superOnly);
  router.get(path + '/indexes/:collection', ...superOnly, async (req, res) => {
    const name = req.params.collection;
    if (!collectionNames.has(name)) throw missingEntry();
    const task = await latestIndexMaintenance(name);
    let details = null;
    try { details = await indexStorageDetails(name); } catch { /* Collection statistics may require additional privileges. */ }
    let estimate = null;
    if (!task || !['queued', 'running'].includes(task.status)) {
      try { estimate = await estimateIndexMaintenance(name); }
      catch { estimate = { error: 'MongoDB maintenance information is unavailable with this connection.' }; }
    }
    return res.page('storage-indexes', { title: 'Optimize indexes', name, label: collectionNames.get(name).label,
      task, estimate, details, formatBytes, error: '' });
  });
  router.post(path + '/indexes/:collection', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const name = req.params.collection;
    if (!collectionNames.has(name)) throw missingEntry();
    const actorFilter = { _id: req.user._id, role: 'superadmin', suspendedAt: null, verifiedAt: { $ne: null }, sessionVersion: req.user.sessionVersion };
    const credentials = await User.findOne(actorFilter, '+passwordHash').lean();
    if (req.body.confirm !== 'OPTIMIZE' || !await verifyPassword(typeof req.body.password === 'string' ? req.body.password : '', credentials?.passwordHash)) {
      throw workspaceError(403, 'Enter OPTIMIZE and your current password.');
    }
    const estimate = await estimateIndexMaintenance(name);
    if (estimate.error || !estimate.estimatedBytes) throw workspaceError(422, estimate.error || 'No reclaimable space was estimated.');
    if (estimate.requiresForce && req.body.forcePrimary !== 'yes') throw workspaceError(422, 'Primary compaction requires explicit approval.');
    try {
      await auditable(req, 'storage.index-maintenance.queued', async session => {
        if (!await User.exists({ ...actorFilter, passwordHash: credentials.passwordHash }).session(session)) throw workspaceError(403, 'Authorization changed.');
        if (!await queueIndexMaintenance(name, req.user._id, estimate.estimatedBytes, req.body.forcePrimary === 'yes', session)) throw workspaceError(409, 'Maintenance is already running.');
        return name;
      });
    } catch (error) {
      if (error.code === 11000) throw workspaceError(409, 'Maintenance is already running.');
      throw error;
    }
    return res.redirect(303, path + '/indexes/' + encodeURIComponent(name));
  });
  router.get(path + '/clean-import-rows', ...superOnly, async (req, res) => {
    const count = await ImportRun.countDocuments({ streaming: true, status: 'complete', rowsCleanedAt: null });
    return res.page('storage-clean-import-rows', { title: 'Clean completed import rows', count, error: '' });
  });
  router.post(path + '/clean-import-rows', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const filter = { streaming: true, status: 'complete', rowsCleanedAt: null };
    const actorFilter = { _id: req.user._id, role: 'superadmin', suspendedAt: null, verifiedAt: { $ne: null }, sessionVersion: req.user.sessionVersion };
    const credentials = await User.findOne(actorFilter, '+passwordHash').lean();
    if (req.body.confirm !== 'CLEAN' || !await verifyPassword(typeof req.body.password === 'string' ? req.body.password : '', credentials?.passwordHash)) {
      return res.status(403).page('storage-clean-import-rows', { title: 'Clean completed import rows',
        count: await ImportRun.countDocuments(filter), error: 'Enter CLEAN and your current password.' });
    }
    await auditable(req, 'storage.import-rows.cleanup-queued', async session => {
      if (!await User.exists({ ...actorFilter, passwordHash: credentials.passwordHash }).session(session)) throw workspaceError(403, 'Authorization changed.');
      const result = await ImportRun.updateMany(filter, { $set: { status: 'cleaning' }, $unset: { leaseOwner: 1, leaseUntil: 1 } }, { session });
      return `${result.modifiedCount} completed imports`;
    });
    return res.redirect(303, path + '?cleanup=queued');
  });
  router.get(path + '/delete-all-tenders', ...superOnly, async (req, res) => {
    return res.page('storage-delete-tenders', { title: 'Delete all tenders', task: await tenderDeletionStatus(), error: '' });
  });
  router.post(path + '/delete-all-tenders', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const credentials = await User.findOne({ _id: req.user._id, role: 'superadmin', sessionVersion: req.user.sessionVersion }, '+passwordHash').lean();
    if (req.body.confirm !== 'DELETE ALL' || !await verifyPassword(typeof req.body.password === 'string' ? req.body.password : '', credentials?.passwordHash)) {
      return res.status(403).page('storage-delete-tenders', { title: 'Delete all tenders', task: await tenderDeletionStatus(), error: 'Enter DELETE ALL and your correct password.' });
    }
    await auditable(req, 'tender.delete-all.queued', async session => {
      if (!await User.exists({ _id: req.user._id, role: 'superadmin', suspendedAt: null, sessionVersion: req.user.sessionVersion, passwordHash: credentials.passwordHash }).session(session)) throw workspaceError(403, 'Authorization changed.');
      if (!await queueTenderDeletion(req.user._id, session)) throw workspaceError(409, 'A deletion is already running.');
      return 'All existing tenders';
    });
    return res.redirect(303, path + '/delete-all-tenders');
  });
  const overview = async (res, status = 200, capacityError = '', capacitySaved = false, cleanupQueued = false) => {
    const [storage, cloudMedia] = await Promise.all([readStorage(), cloudMediaUsage()]);
    return res.status(status).page('storage', { title: 'Storage', storage, cloudMedia, formatBytes, capacityError, capacitySaved, cleanupQueued, groupPath });
  };
  router.get(path, ...storageAccess, (req, res) => overview(res, 200, '', req.query.capacity === 'saved', req.query.cleanup === 'queued'));
  router.get(path + '/brevo', ...superOnly, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const filters = brevoFilters(req.query);
    const page = typeof req.query.page === 'string' && /^\d{1,4}$/.test(req.query.page) ? Math.max(1, Number(req.query.page)) : 1;
    const dashboard = await readBrevoDashboard(config, filters.error ? { days: 7 } : { ...filters, page });
    const params = new URLSearchParams({ days: String(filters.days) });
    for (const key of ['email', 'messageId', 'event', 'from', 'to']) if (filters[key]) params.set(key, filters[key]);
    const today = new Date().toISOString().slice(0, 10);
    const defaultFrom = new Date(Date.parse(today) - (filters.days - 1) * 86400000).toISOString().slice(0, 10);
    const cleanup = await brevoCleanupStatus();
    return res.page('storage-brevo', { title: 'Brevo email activity', dashboard, filters, page, brevoEvents,
      filterQuery: params.toString(), cleanup, cleanupFrom: filters.from || defaultFrom, cleanupTo: filters.to || today,
      cleanupError: '', cleanupQueued: req.query.cleanup === 'queued' });
  });
  router.get(path + '/brevo/cleanup-progress', ...superOnly, async (req, res) => {
    const task = await brevoCleanupStatus();
    return res.set('Cache-Control', 'no-store').json(task ? {
      status: task.status, from: task.from, to: task.to, processed: task.processed || 0, error: task.error || '',
    } : null);
  });
  router.post(path + '/brevo/clear', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    if (!config.brevoKey || !validBrevoRange(req.body.from, req.body.to)) throw workspaceError(422, 'Choose a valid Brevo date range of up to 90 days.');
    const actorFilter = { _id: req.user._id, role: 'superadmin', suspendedAt: null, verifiedAt: { $ne: null }, sessionVersion: req.user.sessionVersion };
    const credentials = await User.findOne(actorFilter, '+passwordHash').lean();
    if (req.body.confirm !== 'CLEAR BREVO LOGS' || !await verifyPassword(typeof req.body.password === 'string' ? req.body.password : '', credentials?.passwordHash)) {
      throw workspaceError(403, 'Enter CLEAR BREVO LOGS and your current password.');
    }
    try {
      await auditable(req, 'storage.brevo-logs.cleanup-queued', async session => {
        if (!await User.exists({ ...actorFilter, passwordHash: credentials.passwordHash }).session(session)) throw workspaceError(403, 'Authorization changed.');
        if (!await queueBrevoCleanup(req.user._id, req.body.from, req.body.to, session)) throw workspaceError(409, 'Brevo cleanup is already running.');
        return `${req.body.from} to ${req.body.to}`;
      });
    } catch (error) {
      if (error.code === 11000) throw workspaceError(409, 'Brevo cleanup is already running.');
      throw error;
    }
    return res.redirect(303, path + '/brevo?cleanup=queued');
  });
  router.get(path + '/brevo/message', ...superOnly, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const message = await readBrevoMessage(config, req.query.id, req.query.date);
    return res.page('storage-brevo-message', { title: 'Brevo email details', message });
  });
  router.get(path + '/measure/:collection', ...superOnly, async (req, res) => {
    const db = mongoose.connection.db;
    const name = req.params.collection;
    const exists = await db.listCollections({ name, type: 'collection' }, { nameOnly: true, ...commandOptions }).hasNext();
    if (!exists) throw missingEntry();
    let measurement = null;
    let measurementError = '';
    try {
      const [result] = await db.collection(name).aggregate([
        { $project: { bytes: { $bsonSize: '$$ROOT' } } },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$bytes' }, min: { $min: '$bytes' }, max: { $max: '$bytes' } } },
      ], { maxTimeMS: 15000, timeoutMS: 18000 }).toArray();
      measurement = result || { count: 0, total: 0, min: null, max: null };
    } catch {
      measurementError = 'Measurement could not finish within the time limit or the database denied access. Try again later.';
    }
    return res.page('storage-measure', { title: 'Record size measurement', name,
      label: collectionNames.get(name)?.label || name, measurement, measurementError, formatBytes });
  });
  router.get(path + '/cloudinary', ...storageAccess, async (req, res) => {
    const filter = ['all', 'documents', 'branding', 'pending'].includes(req.query.filter) ? req.query.filter : 'all';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const page = Number.parseInt(req.query.page, 10) || 1;
    const refresh = req.query.refresh === '1';
    const cloud = await readCloudinaryStorage({ filter, q, page, refresh });
    return res.page('storage-cloudinary', {
      title: 'Cloudinary storage',
      cloud,
      formatBytes,
      capacitySaved: req.query.capacity === 'saved',
      capacityError: '',
    });
  });
  router.post(path + '/cloudinary/capacity', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const value = req.body.capacityGiB;
    const capacityGiB = typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(capacityGiB) || capacityGiB < 1 || capacityGiB > 100_000) {
      const cloud = await readCloudinaryStorage();
      return res.status(422).page('storage-cloudinary', {
        title: 'Cloudinary storage',
        cloud,
        formatBytes,
        capacitySaved: false,
        capacityError: 'Enter a valid storage limit in GB (for example 25).',
      });
    }
    await auditable(req, 'storage.cloud-capacity.updated', async session => {
      await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
      if (!await User.exists({ _id: req.user._id, role: 'superadmin', verifiedAt: { $ne: null }, suspendedAt: null, sessionVersion: req.user.sessionVersion }).session(session)) {
        throw workspaceError(403, 'Super administrator authorization changed. Sign in again.');
      }
      await SiteSettings.updateOne({ _id: 'site' }, { $set: { cloudStorageCapacityGiB: capacityGiB } }, { upsert: true, session });
      return `${capacityGiB} GB`;
    });
    return res.redirect(303, path + '/cloudinary?capacity=saved');
  });
  router.post(path + '/capacity', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const value = req.body.capacityMiB;
    const capacityMiB = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(capacityMiB) || capacityMiB < 1 || capacityMiB > 8_000_000_000) {
      return overview(res, 422, 'Enter your database plan limit in MB (for example 512).');
    }
    await auditable(req, 'storage.capacity.updated', async session => {
      await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
      if (!await User.exists({ _id: req.user._id, role: 'superadmin', verifiedAt: { $ne: null }, suspendedAt: null, sessionVersion: req.user.sessionVersion }).session(session)) {
        throw workspaceError(403, 'Super administrator authorization changed. Sign in again.');
      }
      await SiteSettings.updateOne({ _id: 'site' }, { $set: { storageCapacityMiB: capacityMiB } }, { upsert: true, session });
      return `${capacityMiB} MB`;
    });
    return res.redirect(303, path + '?capacity=saved');
  });
  router.get(path + '/data/:group', ...superOnly, async (req, res) => {
    const key = req.params.group, group = groupFor(key), size = 25;
    const count = await group.model.countDocuments(group.filter || {});
    const pages = Math.max(1, Math.ceil(count / size));
    const page = Math.min(pages, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
    const rows = await group.model.aggregate([{ $match: group.filter || {} }, { $sort: { createdAt: -1, _id: -1 } }, { $skip: (page - 1) * size }, { $limit: size }, { $project: projection(group) }]);
    const target = groupPath(key);
    const deletedCount = Number.parseInt(req.query.deletedCount, 10) || (req.query.deleted === '1' ? 1 : 0);
    res.page('storage-records', { title: group.title, group, key, target, rows: rows.map(row => rowView(group, row)), count, page, pages, formatBytes,
      saved: req.query.deleted === '1' || deletedCount > 0, deletedCount, noneSelected: req.query.selected === 'none',
      cleanupPending: req.query.cleanup === 'pending', previous: page > 1 ? `${target}?page=${page - 1}` : '', next: page < pages ? `${target}?page=${page + 1}` : '' });
  });

  const confirm = (res, group, key, record, status = 200, error = '') => res.status(status).page('storage-delete', {
    title: 'Delete stored data', group, key, record, bulkRecords: null, totalBytes: record?.documentBytes || 0,
    target: groupPath(key), formatBytes, error,
  });
  const confirmBulk = (res, group, key, records, status = 200, error = '') => res.status(status).page('storage-delete', {
    title: 'Bulk delete stored data', group, key, record: null, bulkRecords: records,
    totalBytes: records.reduce((sum, item) => sum + (Number(item.documentBytes) || 0), 0),
    target: groupPath(key), formatBytes, error,
  });
  router.post(path + '/data/:group/bulk-delete', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const key = req.params.group, group = groupFor(key);
    if (key === 'accounts') throw workspaceError(403, 'Use the individual account deletion workflow for accounts.');
    const records = await selectedRecords(group, req.body.ids);
    if (!records.length) return res.redirect(303, groupPath(key) + '?selected=none');
    if (req.body.confirm !== '1') return confirmBulk(res, group, key, records);
    const password = req.body.password;
    if (typeof password !== 'string' || !password || password.length > 128) {
      return confirmBulk(res, group, key, records, 422, 'Enter your current super administrator password.');
    }
    const actorFilter = { _id: req.user._id, role: 'superadmin', verifiedAt: { $ne: null }, suspendedAt: null, sessionVersion: req.user.sessionVersion };
    const credentials = await User.findOne(actorFilter, '+passwordHash').lean();
    if (!await verifyPassword(password, credentials?.passwordHash)) {
      return confirmBulk(res, group, key, records, 403, 'Your current password is incorrect.');
    }
    let files = [];
    let removedCount = 0;
    const ids = records.map(item => item._id);
    await auditable(req, `storage.${key}.bulk-deleted`, async session => {
      await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
      if (!await User.exists({ ...actorFilter, passwordHash: credentials.passwordHash }).session(session)) {
        throw workspaceError(403, 'Super administrator authorization changed. Sign in again.');
      }
      if (key === 'tenders') {
        await taxonomyLock(session);
        files = await purgeTenderData(ids, session);
        const result = await group.model.deleteMany({ ...group.filter, _id: { $in: ids } }, { session });
        removedCount = result.deletedCount || 0;
        if (key === 'subscribers' && removedCount) await Job.deleteMany({ subscriber: { $in: ids } }, { session });
      } else if (key === 'imports') {
        const filter = { ...group.filter, _id: { $in: ids } };
        const queued = await ImportRun.updateMany({ ...filter, streaming: true }, { $set: { status: 'deleting' } }, { session });
        const removed = await ImportRun.deleteMany({ ...filter, streaming: { $ne: true } }, { session });
        removedCount = queued.modifiedCount + removed.deletedCount;
      } else if (key === 'documents') {
        for (const id of ids) {
          const removed = await removeAttachmentData({ ...group.filter, _id: id }, session);
          if (removed) { files.push(removed); removedCount += 1; }
        }
      } else if (key === 'branding') {
        for (const id of ids) {
          const removed = await removeBrandingVersion(id, session);
          if (removed) {
            files.push(...[removed.logoMedia, removed.wordmarkMedia].filter(Boolean).map(mediaAsset => ({ mediaAsset })));
            removedCount += 1;
          }
        }
      } else if (key === 'requests') {
        const proofs = await group.model.find({ ...group.filter, _id: { $in: ids }, paymentProof: { $exists: true } }, 'paymentProof').session(session).lean();
        files = proofs.map(item => item.paymentProof).filter(Boolean);
        await purgeContentMediaFiles(files, session);
        const result = await group.model.deleteMany({ ...group.filter, _id: { $in: ids } }, { session });
        removedCount = result.deletedCount || 0;
        if (key === 'subscribers' && removedCount) await Job.deleteMany({ subscriber: { $in: ids } }, { session });
      } else {
        const result = await group.model.deleteMany({ ...group.filter, _id: { $in: ids } }, { session });
        removedCount = result.deletedCount || 0;
        if (key === 'subscribers' && removedCount) await Job.deleteMany({ subscriber: { $in: ids } }, { session });
      }
      return `${removedCount} records`;
    });
    await discardAttachments(files);
    const storageIds = files.map(file => file.storageId).filter(Boolean);
    let cleanupPending = false;
    if (storageIds.length) {
      try { cleanupPending = Boolean(await mongoose.connection.db.collection('attachmentUploads').findOne({ _id: { $in: storageIds } }, { projection: { _id: 1 }, ...commandOptions })); }
      catch { cleanupPending = true; }
    }
    const cloudIds = files.map(file => file.mediaAsset).filter(Boolean);
    if (cloudIds.length) {
      try { cleanupPending ||= Boolean(await MediaAsset.exists({ _id: { $in: cloudIds }, state: 'deleting' })); }
      catch { cleanupPending = true; }
    }
    return res.redirect(303, `${groupPath(key)}?deletedCount=${removedCount}${cleanupPending ? '&cleanup=pending' : ''}`);
  });
  router.get(path + '/data/:group/:record/delete', ...superOnly, async (req, res) => {
    const key = req.params.group, group = groupFor(key), record = await selectedRecord(group, req.params.record);
    if (key === 'accounts') {
      if (!canDeleteAccount(req.user, record)) throw workspaceError(403, 'This account cannot be deleted.');
      return res.redirect(303, `/admin/accounts/${record._id}/delete`);
    }
    return confirm(res, group, key, record);
  });
  router.post(path + '/data/:group/:record/delete', ...superOnly, guard('STAFF_WRITE'), async (req, res) => {
    const key = req.params.group, group = groupFor(key);
    if (key === 'accounts') throw workspaceError(403, 'Use the password-confirmed account deletion workflow.');
    const record = await selectedRecord(group, req.params.record);
    const password = req.body.password;
    if (typeof password !== 'string' || !password || password.length > 128) return confirm(res, group, key, record, 422, 'Enter your current super administrator password.');
    const actorFilter = { _id: req.user._id, role: 'superadmin', verifiedAt: { $ne: null }, suspendedAt: null, sessionVersion: req.user.sessionVersion };
    const credentials = await User.findOne(actorFilter, '+passwordHash').lean();
    if (!await verifyPassword(password, credentials?.passwordHash)) return confirm(res, group, key, record, 403, 'Your current password is incorrect.');
    let files = [];
    await auditable(req, `storage.${key}.deleted`, async session => {
      await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
      if (!await User.exists({ ...actorFilter, passwordHash: credentials.passwordHash }).session(session)) throw workspaceError(403, 'Super administrator authorization changed. Sign in again.');
      const filter = { ...group.filter, _id: record._id };
      if (key === 'tenders') {
        await taxonomyLock(session);
        files = await purgeTenderData([record._id], session);
      }
      if (key === 'imports') {
        const queued = await ImportRun.updateOne({ ...filter, streaming: true }, { $set: { status: 'deleting' } }, { session });
        if (!queued.matchedCount) {
          const removed = await ImportRun.deleteOne({ ...filter, streaming: { $ne: true } }, { session });
          if (!removed.deletedCount) throw missingEntry();
        }
      } else if (key === 'documents') {
        const removed = await removeAttachmentData(filter, session);
        if (!removed) throw missingEntry();
        files = [removed];
      } else if (key === 'branding') {
        const removed = await removeBrandingVersion(record._id, session);
        if (!removed) throw missingEntry();
        files = [removed.logoMedia, removed.wordmarkMedia].filter(Boolean).map(mediaAsset => ({ mediaAsset }));
      } else if (key === 'requests') {
        const removed = await group.model.findOneAndDelete(filter, { session }).select('paymentProof').lean();
        if (!removed) throw missingEntry();
        if (removed.paymentProof) {
          files = [removed.paymentProof];
          await purgeContentMediaFiles(files, session);
        }
      } else {
        const removed = await group.model.deleteOne(filter, { session });
        if (!removed.deletedCount) throw missingEntry();
        if (key === 'subscribers') await Job.deleteMany({ subscriber: record._id }, { session });
      }
      return record._id;
    });
    await discardAttachments(files);
    const storageIds = files.map(file => file.storageId).filter(Boolean);
    let cleanupPending = false;
    if (storageIds.length) {
      try { cleanupPending = Boolean(await mongoose.connection.db.collection('attachmentUploads').findOne({ _id: { $in: storageIds } }, { projection: { _id: 1 }, ...commandOptions })); }
      catch { cleanupPending = true; }
    }
    const cloudIds = files.map(file => file.mediaAsset).filter(Boolean);
    if (cloudIds.length) {
      try { cleanupPending ||= Boolean(await MediaAsset.exists({ _id: { $in: cloudIds }, state: 'deleting' })); }
      catch { cleanupPending = true; }
    }
    return res.redirect(303, groupPath(key) + '?deleted=1' + (cleanupPending ? '&cleanup=pending' : ''));
  });
  return router;
}

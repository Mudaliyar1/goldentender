import dns from 'node:dns';
import mongoose from 'mongoose';

const { Schema } = mongoose;
const model = (name, definition, options = {}) => mongoose.model(name, new Schema(definition, { timestamps: true, ...options }));
const ref = (name, required = true) => ({ type: Schema.Types.ObjectId, ref: name, required });
const money = new Schema({ minor: Number, currency: String }, { _id: false });

export const staffRoles = ['staff', 'salesman', 'admin', 'superadmin'];
export const accountRoles = ['user', ...staffRoles];
export const User = model('User', {
  email: { type: String, unique: true, required: true }, name: { type: String, required: true },
  passwordHash: { type: String, select: false },
  googleSubject: { type: String, select: false },
  role: { type: String, enum: accountRoles, default: 'user' },
  staffDuty: { type: String, enum: ['enquiries', 'tenders'] },
  featurePermissions: { type: [String], default: undefined },
  employeeId: String, phone: String, state: String, city: String,
  firstName: String, lastName: String, businessName: String,
  verifiedAt: Date, suspendedAt: Date, sessionVersion: { type: Number, default: 0 },
  alerts: { type: Boolean, default: false }, alertsConsentAt: Date,
  verification: { hash: String, expiresAt: Date, issuedAt: Date },
  verificationCode: { challenge: String, hash: String, attempts: Number, expiresAt: Date, issuedAt: Date },
  recovery: { hash: String, expiresAt: Date, issuedAt: Date },
  staffInvite: { hash: { type: String, select: false }, expiresAt: Date },
  mfaPersonalEnabled: { type: Boolean, default: false },
  mfaSecret: { type: String, select: false }, mfaStep: { type: Number, default: -1 },
});
User.schema.index({ 'verification.hash': 1 }, { sparse: true });
User.schema.index({ 'recovery.hash': 1 }, { sparse: true });
User.schema.index({ 'staffInvite.hash': 1 }, { sparse: true });
User.schema.index({ googleSubject: 1 }, { unique: true, partialFilterExpression: { googleSubject: { $type: 'string' } } });
User.schema.index({ employeeId: 1 }, { unique: true, partialFilterExpression: { employeeId: { $type: 'string' } } });

export const AttendanceSession = model('AttendanceSession', {
  _id: String, user: ref('User'), role: String, version: Number,
  loginAt: Date, firstSeenAt: Date, lastSeenAt: Date, signedOutAt: Date,
  segments: [{ from: Date, to: Date, _id: false }],
});
AttendanceSession.schema.index({ user: 1, firstSeenAt: 1, lastSeenAt: 1 });
AttendanceSession.schema.index({ lastSeenAt: -1, signedOutAt: 1 });
AttendanceSession.schema.index({ firstSeenAt: 1 });

export const AttendancePolicy = model('AttendancePolicy', {
  _id: String, workingDays: [Number], dailyMinutes: Number, idleMinutes: Number, trackingStartedAt: Date,
});
export const AttendanceHoliday = model('AttendanceHoliday', {
  _id: String, name: String,
});

export const AttendanceShift = model('AttendanceShift', {
  name: { type: String, required: true }, nameKey: { type: String, required: true, unique: true }, archivedAt: Date,
  versions: [{ effectiveFrom: String, startMinute: Number, endMinute: Number, lunchStartMinute: Number, lunchEndMinute: Number, _id: false }],
});
export const AttendanceShiftAssignment = model('AttendanceShiftAssignment', {
  user: ref('User', false), shift: ref('AttendanceShift', false), effectiveFrom: { type: String, required: true },
});
AttendanceShiftAssignment.schema.index({ user: 1, effectiveFrom: 1 }, { unique: true });

export async function migrateMfaPreferences() {
  await User.updateMany({ mfaPersonalEnabled: { $exists: false }, mfaSecret: { $type: 'string' } },
    { $set: { mfaPersonalEnabled: true } }, { timestamps: false });
}

export async function migrateAccountRoles() {
  const result = await User.bulkWrite([
    { updateMany: { filter: { role: 'subscriber' }, update: { $set: { role: 'user' } }, timestamps: false } },
    { updateMany: { filter: { role: 'support' }, update: { $set: { role: 'staff', staffDuty: 'enquiries' } }, timestamps: false } },
    { updateMany: { filter: { role: 'operator' }, update: { $set: { role: 'staff', staffDuty: 'tenders' } }, timestamps: false } },
  ]);
  return result.modifiedCount;
}

export const ClientRequest = model('ClientRequest', {
  submittedBy: ref('User'), reviewedBy: ref('User', false), client: ref('User', false),
  firstName: String, lastName: String, email: String, phone: String, state: String, city: String, businessName: String,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  calledAt: Date, reviewedAt: Date, rejectionReason: String,
});
ClientRequest.schema.index({ email: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });
ClientRequest.schema.index({ submittedBy: 1, createdAt: -1, _id: -1 });
ClientRequest.schema.index({ status: 1, createdAt: -1, _id: -1 });

export const Directory = model('Directory', {
  kind: { type: String, enum: ['state', 'city', 'category', 'subcategory', 'authority', 'source', 'dept'], required: true },
  name: { type: String, required: true }, slug: { type: String, required: true }, parent: String, url: String, deletedAt: Date,
});
Directory.schema.index({ kind: 1, slug: 1 }, { unique: true });
Directory.schema.index({ kind: 1, deletedAt: 1, name: 1 });

const tenderSchema = new Schema({
  title: { type: String, required: true }, slug: { type: String, required: true, unique: true },
  reference: String, referenceKey: String, authority: String, department: String, source: String,
  dummyNumber: String, publicReference: String, referenceSequence: Number, referencePeriod: String,
  referenceHistory: [String], referenceHistoryKeys: [String],
  publicReferenceHistory: [String],
  officialUrl: String, type: String, category: String, subcategory: String, state: String, city: String,
  summary: String, eligibility: String, duration: String, provenance: String,
  demo: { type: Boolean, default: false },
  visibility: { type: String, enum: ['public', 'restricted'], default: 'public' },
  publication: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
  status: { type: String, enum: ['open', 'closed', 'cancelled', 'awarded', 'unknown'], default: 'unknown' },
  publishedAt: Date, sourceCheckedAt: Date, deletedAt: Date,
  noticeDate: String, preBidDate: String, clarificationDate: String, closingDate: String, openingDate: String,
  noticeDay: String, closingDay: String, closingAt: Date,
  value: money, emd: money, fee: money,
  documents: [{ label: String, url: String, _id: false }],
  attachmentRevision: { type: Number, default: 0 },
  amendments: [{ note: String, at: Date, _id: false }],
}, { timestamps: true, autoIndex: false });
tenderSchema.index({ authority: 1, referenceKey: 1 }, {
  unique: true, partialFilterExpression: { referenceKey: { $type: 'string' } },
});
tenderSchema.index({ title: 'text', publicReference: 'text', authority: 'text', summary: 'text' }, {
  name: 'tender_public_search', weights: { publicReference: 10, title: 8, authority: 3 }, default_language: 'none',
});
tenderSchema.index({ reference: 1 });
tenderSchema.index({ referenceKey: 1 });
tenderSchema.index({ publicReference: 1 }, { name: 'public_reference_lookup', sparse: true });
tenderSchema.index({ publicReferenceHistory: 1 });
tenderSchema.index({ referencePeriod: 1, referenceSequence: 1 }, {
  unique: true, partialFilterExpression: { referencePeriod: { $type: 'string' }, referenceSequence: { $type: 'number' } },
});
tenderSchema.index({ deletedAt: 1, updatedAt: -1, _id: -1 });
tenderSchema.index({ publication: 1, visibility: 1, deletedAt: 1, demo: 1, _id: 1 });
for (const field of ['publishedAt', 'closingAt', 'state', 'city', 'department', 'category', 'subcategory', 'authority', 'source', 'type', 'status',
  'noticeDay', 'closingDay', 'value.minor', 'emd.minor']) {
  tenderSchema.index({ publication: 1, visibility: 1, [field]: 1, _id: 1 });
}
tenderSchema.index({ closingAt: 1 }, { sparse: true });
tenderSchema.pre('validate', function syncClosingAt() {
  this.closingAt = this.closingDate ? closingEndFor(this.closingDate) : null;
});
tenderSchema.pre('insertMany', function syncClosingMany(docs) {
  for (const doc of docs) doc.closingAt = doc.closingDate ? closingEndFor(doc.closingDate) : null;
});
export const Tender = mongoose.model('Tender', tenderSchema);

export const Attachment = model('Attachment', {
  tender: ref('Tender'), uploader: ref('User'), label: String, checksum: String, bytes: { type: Buffer, select: false }, size: Number,
  filename: String, mediaType: String,
  storageId: Schema.Types.ObjectId,
  mediaAsset: ref('MediaAsset', false),
  scan: { type: String, enum: ['quarantined', 'clean', 'blocked'], default: 'quarantined' },
  released: { type: Boolean, default: false }, scannedAt: Date, scanAttemptedAt: Date,
});
Attachment.schema.index({ tender: 1, checksum: 1 }, { unique: true });
Attachment.schema.index({ tender: 1, scan: 1, released: 1 });
Attachment.schema.index({ storageId: 1 }, { sparse: true });
Attachment.schema.index({ mediaAsset: 1 }, { sparse: true });

export const MediaAsset = model('MediaAsset', {
  publicId: { type: String, unique: true, required: true }, resourceType: { type: String, enum: ['image', 'raw'], required: true },
  format: String, size: Number, checksum: String, state: { type: String, enum: ['staging', 'ready', 'deleting'], default: 'staging' }, cleanupAfter: Date, refRevision: { type: Number, default: 0 },
});
MediaAsset.schema.index({ cleanupAfter: 1 });

export const SavedTender = model('SavedTender', { owner: ref('User'), tender: ref('Tender') });
SavedTender.schema.index({ owner: 1, tender: 1 }, { unique: true });
export const SavedSearch = model('SavedSearch', { owner: ref('User'), label: String, filters: Schema.Types.Mixed });
SavedSearch.schema.index({ owner: 1, createdAt: -1 });

export const Enquiry = model('Enquiry', {
  kind: { type: String, enum: ['contact', 'callback'] }, name: String, email: String, phone: String,
  message: String, assignedTo: ref('User', false),
  status: { type: String, enum: ['new', 'in-progress', 'resolved'], default: 'new' },
  deletedAt: Date,
});
Enquiry.schema.index({ deletedAt: 1, createdAt: -1, _id: -1 });
export const Content = model('Content', {
  slug: { type: String, unique: true }, title: String, body: String,
  draftTitle: String, draftBody: String, publishedAt: Date,
  serviceDraft: Schema.Types.Mixed, servicePublished: Schema.Types.Mixed, serviceRevision: { type: Number, default: 0 },
});
export const SiteSettings = model('SiteSettings', {
  _id: String, revision: { type: Number, default: 0 }, siteName: String, legalName: String, tagline: String, seoDescription: String,
  contactEmail: String, phone: String, whatsapp: String, address: String, gstin: String, supportHours: String, mapUrl: String,
  instagram: String, facebook: String, twitter: String, linkedin: String, youtube: String,
  maintenance: Boolean, maintenanceMessage: String,
  attachmentLimit: Number, attachmentMaxMb: Number, attachmentSizeUnit: String,
  mfaRequired: Boolean, storageCapacityMiB: Number, cloudStorageCapacityGiB: Number,
  logoVersion: String, logoBytes: { type: Buffer, select: false }, logoMedia: ref('MediaAsset', false),
  wordmarkVersion: String, wordmarkBytes: { type: Buffer, select: false }, wordmarkMedia: ref('MediaAsset', false), wordmarkMode: String,
  wordmarkWidth: Number, wordmarkHeight: Number, wordmarkMobileWidth: Number, wordmarkMobileHeight: Number,
  showSiteName: Boolean, logoWidth: Number, logoHeight: Number, logoMobileWidth: Number, logoMobileHeight: Number,
  siteNameSize: Number, siteNameMobileSize: Number, brandOffsetX: Number, brandOffsetY: Number,
  brandMobileOffsetX: Number, brandMobileOffsetY: Number, logoPlacement: String, brandAlignment: String, brandVerticalAlignment: String,
});
export const BrandingVersion = model('BrandingVersion', {
  number: { type: Number, required: true, unique: true }, name: { type: String, required: true },
  settings: { type: Schema.Types.Mixed, required: true }, actor: ref('User'),
  logoVersion: String, logoBytes: { type: Buffer, select: false }, logoMedia: ref('MediaAsset', false),
  wordmarkVersion: String, wordmarkBytes: { type: Buffer, select: false }, wordmarkMedia: ref('MediaAsset', false),
});
BrandingVersion.schema.index({ logoMedia: 1 }, { sparse: true });
BrandingVersion.schema.index({ wordmarkMedia: 1 }, { sparse: true });
export const Audit = model('Audit', { actor: ref('User'), action: String, target: String, detail: String });
Audit.schema.index({ createdAt: -1 });
Audit.schema.index({ actor: 1, createdAt: -1 });
export const AccessLock = model('AccessLock', { _id: String, revision: Number });
export const TrafficCounter = model('TrafficCounter', { _id: String, hits: Number, expiresAt: Date, owner: String });
TrafficCounter.schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ImportRun = model('ImportRun', {
  actor: ref('User'), checksum: String, name: String, rows: [Schema.Types.Mixed],
  status: { type: String, enum: ['preview', 'complete'], default: 'preview' },
}, { minimize: false });
ImportRun.schema.index({ actor: 1, checksum: 1 }, {
  unique: true, partialFilterExpression: { status: 'preview' },
});

export const Job = model('Job', {
  key: { type: String, unique: true }, kind: String, user: ref('User'), tender: ref('Tender', false),
  payload: String, linkOrigin: String, status: { type: String, default: 'queued' }, nextAt: Date,
  leaseUntil: Date, leaseId: String, attempts: { type: Number, default: 0 }, outcome: String,
  providerId: String, firstAttemptAt: Date, expiresAt: Date, priority: { type: Number, default: 0 }, channel: String,
});
Job.schema.index({ status: 1, nextAt: 1 });
Job.schema.index({ channel: 1, status: 1, priority: -1, nextAt: 1 });
Job.schema.index({ status: 1, leaseUntil: 1 });
Job.schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export async function connectDatabase(config) {
  if (config.mongoUri.startsWith('mongodb+srv://')
    && dns.getServers().every((server) => server === '127.0.0.1' || server === '::1')) {
    dns.setServers(['1.1.1.1', '8.8.8.8']);
  }
  await mongoose.connect(config.mongoUri, {
    dbName: config.database, autoIndex: !config.production, serverSelectionTimeoutMS: 8000,
  });
  const topology = await mongoose.connection.db.admin().command({ hello: 1 }, { timeoutMS: 5000 });
  if (!topology.setName && topology.msg !== 'isdbgrid') {
    await mongoose.disconnect();
    throw new Error('Golden Tender requires a MongoDB replica set or sharded cluster for transactions. Check MONGODB_URI.');
  }
}

export const models = [User, AttendanceSession, AttendancePolicy, AttendanceHoliday, AttendanceShift, AttendanceShiftAssignment, ClientRequest, Directory, Tender, Attachment, MediaAsset, SavedTender, SavedSearch, Enquiry, Content, SiteSettings, BrandingVersion, Audit, AccessLock, ImportRun, Job, TrafficCounter];

export function closingEndFor(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T23:59:59.999+05:30`);
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

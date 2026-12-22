import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import { closingEndFor, Job, SavedTender, Tender } from './db.js';
import { discardAttachments, purgeTenderData } from './attachments.js';

export const publicTender = Object.freeze({ publication: 'published', visibility: 'public' });
export function monthCutoff(now = new Date()) {
  const cutoff = new Date(now);
  const day = cutoff.getUTCDate();
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 1);
  if (cutoff.getUTCDate() !== day) cutoff.setUTCDate(0);
  return cutoff;
}
export const activeWindow = (now = new Date()) => ({ closingAt: { $not: { $lte: now } } });
export const closingSoonScope = (now = new Date(), windowMs = 48 * 3_600_000) => ({
  closingAt: { $gt: now, $lte: new Date(now.getTime() + windowMs) },
  status: { $nin: ['closed', 'cancelled', 'awarded'] },
});
export const retainedWindow = (now = new Date()) => ({ closingAt: { $not: { $lte: monthCutoff(now) } } });
export const oldWindow = (now = new Date()) => ({ closingAt: { $lte: now, $gt: monthCutoff(now) } });
export const publicScope = (now = new Date()) => ({ ...publicTender, ...activeWindow(now) });
export const publicFields = 'title slug reference referenceHistory publicReference authority department type category subcategory state city summary duration demo status publishedAt noticeDate closingDate closingAt value';
export const listFields = 'title slug reference referenceHistory publicReference authority department state city category type value status closingDate closingAt publishedAt demo';
export const statuses = ['open', 'closed', 'cancelled', 'awarded', 'unknown'];
export const dateFields = ['noticeDate', 'closingDate'];
export const directoryKinds = {
  state: 'state', city: 'city', dept: 'department', category: 'category', subcategory: 'subcategory', authority: 'authority', source: 'source',
};
export const textFilters = {
  state: 'State', city: 'City or district', department: 'Dept', category: 'Category', subcategory: 'Subcategory',
  authority: 'Issuing authority', type: 'Tender type',
};
export const rangeFilters = {
  valueMin: ['value.minor', '$gte', 'Minimum value (₹)'], valueMax: ['value.minor', '$lte', 'Maximum value (₹)'],
  emdMin: ['emd.minor', '$gte', 'Minimum EMD (₹)'], emdMax: ['emd.minor', '$lte', 'Maximum EMD (₹)'],
  publishedFrom: ['noticeDay', '$gte', 'Published from'], publishedTo: ['noticeDay', '$lte', 'Published to'],
  closingFrom: ['closingDay', '$gte', 'Closing from'], closingTo: ['closingDay', '$lte', 'Closing to'],
};
export const sortOptions = { latest: 'Latest published', 'closing-soon': 'Closing date', 'highest-value': 'Highest value' };
export const tenderInputs = {
  title: 'Tender title', reference: 'Original reference number', authority: 'Issuing authority', department: 'Dept',
  type: 'Tender type (optional)', category: 'Category',
  subcategory: 'Subcategory', state: 'State', city: 'City or district', summary: 'Summary',
  duration: 'Contract duration',
  noticeDate: 'Publication date and time (IST)', closingDate: 'Closing date and time (IST)',
  value: 'Estimated value (INR)', status: 'Tender status', visibility: 'Visibility',
};

const dateOnly = z.iso.date();
const localDateTime = z.iso.datetime({ local: true });
const timestamp = z.iso.datetime({ offset: true });
const numeric = /^\d{1,12}(?:\.\d{1,2})?$/;
const longFields = new Set(['summary']);
const required = new Set(['title', 'authority']);
export const clean = (value, limit = 120) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
export const urlSafe = (value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
};
export const slugify = (name) => name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const createSlug = (name) => `${slugify(name).slice(0, 85) || 'notice'}-${randomBytes(5).toString('hex')}`;
export const referenceKey = (value) => value?.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') || null;
const toMinor = (value) => {
  const [rupee, paise = ''] = value.split('.');
  return Number(rupee) * 100 + Number(paise.padEnd(2, '0'));
};
export function parseTender(body) {
  const errors = {};
  const data = {};
  for (const field of Object.keys(tenderInputs)) {
    const raw = typeof body[field] === 'string' ? body[field].trim() : '';
    const max = longFields.has(field) ? 5000 : 240;
    if (raw.length > max || (required.has(field) && !raw)) errors[field] = `Enter a value of 1 to ${max} characters.`;
    data[field] = raw || null;
  }
  for (const field of dateFields) {
    const raw = data[field];
    if (!raw) continue;
    if (dateOnly.safeParse(raw).success) continue;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(raw) && localDateTime.safeParse(raw).success) {
      const normalized = raw.length === 16 ? `${raw}:00` : raw;
      data[field] = new Date(`${normalized}+05:30`).toISOString();
    } else if (!timestamp.safeParse(raw).success || !Number.isFinite(Date.parse(raw))) {
      errors[field] = 'Use the date and time picker, YYYY-MM-DD, or a timestamp with an explicit timezone.';
    } else {
      data[field] = new Date(raw).toISOString();
    }
  }
  if (data.value) {
    if (!numeric.test(data.value)) errors.value = 'Enter a non-negative INR amount with up to two decimal places.';
    else data.value = { minor: toMinor(data.value), currency: 'INR' };
  }
  data.status ||= 'unknown';
  data.visibility ||= 'public';
  if (!statuses.includes(data.status)) errors.status = 'Select a tender status.';
  if (!['public', 'restricted'].includes(data.visibility)) errors.visibility = 'Select a visibility.';
  data.referenceKey = referenceKey(data.reference);
  if (!Object.keys(errors).length) {
    data.noticeDay = data.noticeDate && localDay(data.noticeDate);
    data.closingDay = data.closingDate && localDay(data.closingDate);
    data.closingAt = closingEndFor(data.closingDate);
  }
  return { data, errors };
}

export async function migrateClosingTimestamps() {
  const cursor = Tender.find({ closingDate: { $type: 'string', $ne: '' }, closingAt: null }, '_id closingDate').lean().cursor();
  for await (const { _id, closingDate } of cursor) {
    await Tender.updateOne({ _id }, { $set: { closingAt: closingEndFor(closingDate) } }, { timestamps: false });
  }
}

export async function cleanupExpiredTenders(now = new Date()) {
  const cutoff = monthCutoff(now);
  const expired = await Tender.find({ closingAt: { $lte: now } }, '_id closingAt').lean();
  if (!expired.length) return { removedSaved: 0, purged: 0 };
  const expiredIds = expired.map((item) => item._id);
  const savedResult = await SavedTender.deleteMany({ tender: { $in: expiredIds } });
  await Job.deleteMany({ tender: { $in: expiredIds }, kind: 'alert' });
  const purgeIds = expired.filter((item) => item.closingAt <= cutoff).map((item) => item._id);
  if (!purgeIds.length) return { removedSaved: savedResult.deletedCount, purged: 0 };
  let removedAttachments = [];
  await mongoose.connection.transaction(async (session) => {
    removedAttachments = await purgeTenderData(purgeIds, session);
    await Tender.deleteMany({ _id: { $in: purgeIds } }, { session });
  });
  await discardAttachments(removedAttachments);
  return { removedSaved: savedResult.deletedCount, purged: purgeIds.length };
}

const localDayFormat = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' });
export function localDay(value) {
  if (value.length === 10) return value;
  const parts = Object.fromEntries(localDayFormat.formatToParts(new Date(value)).map(({ type, value }) => [type, value]));
  return [parts.year, parts.month, parts.day].join('-');
}
const dateLabel = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const timeLabel = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
const istInputFormat = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23', timeZone: 'Asia/Kolkata',
});
export function formatDateTimeInput(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !/[zZ]|[+-]\d{2}:\d{2}$/.test(value)) return value.slice(0, 16);
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00`;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) return '';
  const parts = Object.fromEntries(istInputFormat.formatToParts(parsed).map(({ type, value: val }) => [type, val]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
export function formatDate(value) {
  if (!value) return 'Not provided by source';
  const dateOnly = typeof value === 'string' && value.length === 10;
  return dateOnly ? dateLabel.format(new Date(value + 'T00:00:00Z')) : timeLabel.format(new Date(value)) + ' IST';
}
export function formatCountdown(targetDate, now = new Date()) {
  if (!targetDate) return '';
  const target = targetDate instanceof Date ? targetDate : new Date(targetDate);
  const diff = target.getTime() - now.getTime();
  if (!Number.isFinite(diff)) return '';
  if (diff <= 0) return 'Closed';
  const totalSeconds = Math.floor(diff / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = value => String(value).padStart(2, '0');
  if (days > 0) return `${days}d ${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s left`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s left`;
  return `${minutes}m ${pad(seconds)}s left`;
}
export const formatMoney = (money) => money == null ? 'Not provided by source'
  : new Intl.NumberFormat('en-IN', { style: 'currency', currency: money.currency }).format(money.minor / 100);

export function readFilters(query) {
  const filters = {};
  for (const name of ['q', ...Object.keys(textFilters)]) {
    const value = clean(query[name], name === 'q' ? 120 : 240);
    if (value) filters[name] = value;
  }
  if (statuses.includes(query.status)) filters.status = query.status;
  if (['1', 'true', 'on'].includes(query.closingSoon)) filters.closingSoon = '1';
  for (const [name, [field]] of Object.entries(rangeFilters)) {
    const value = clean(query[name], 24);
    if (field.endsWith('.minor') ? numeric.test(value) : dateOnly.safeParse(value).success) filters[name] = value;
  }
  return filters;
}

export const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function redactReference(value, record) {
  if (typeof value !== 'string') return value;
  const references = [record.reference, ...(record.referenceHistory || [])].filter(reference => typeof reference === 'string' && reference.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const reference of references) {
    value = value.replace(new RegExp(escapePattern(reference), 'gi'), () => record.publicReference || 'Reference withheld');
  }
  return value;
}
export function publicNotice(record) {
  const safe = { ...record };
  delete safe.reference;
  const redact = value => redactReference(value, record);
  for (const field of ['title', 'authority', 'department', 'source', 'summary', 'eligibility', 'duration']) {
    if (safe[field]) safe[field] = redact(safe[field]);
  }
  if (safe.documents) safe.documents = safe.documents.map(document => ({ ...document, label: redact(document.label) }));
  if (safe.amendments) safe.amendments = safe.amendments.map(amendment => ({ ...amendment, note: redact(amendment.note) }));
  delete safe.referenceKey;
  delete safe.referenceHistory;
  delete safe.referenceHistoryKeys;
  delete safe.dummyNumber;
  delete safe.referenceSequence;
  delete safe.referencePeriod;
  delete safe.publicReferenceSource;
  delete safe.publicReferenceHistory;
  return safe;
}
export function tenderQuery(filters, mode = 'regex', now = new Date(), closingSoonMs = 48 * 3_600_000) {
  const query = { ...publicScope(now) };
  const keyword = filters.q;
  if (keyword) {
    const normalized = referenceKey(keyword);
    const exactPublicReference = /^(?:(?:0[1-9]|1[0-2])-GT-\d{6,}|GT-[A-F0-9]{16}-\d+)$/i.test(keyword);
    if (exactPublicReference) {
      const code = keyword.toUpperCase();
      query.$or = [{ publicReference: code }, { publicReferenceHistory: code }];
    } else if (mode === 'text') {
      const terms = keyword.match(/[\p{L}\p{N}]+/gu)?.join(' ');
      if (terms) query.$text = { $search: [terms, normalized !== terms.toLowerCase() ? normalized : null].filter(Boolean).join(' ') };
      else query.publicReference = keyword;
    } else {
      const partial = new RegExp(escapePattern(keyword), 'i');
      query.$or = ['title', 'publicReference', 'authority', 'summary', 'category', 'subcategory', 'department', 'state', 'city'].map((field) => ({ [field]: partial }));
    }
    if (!exactPublicReference && normalized) {
      query.referenceKey = { $ne: normalized };
      query.referenceHistoryKeys = { $ne: normalized };
      query.reference = { $not: new RegExp('^' + escapePattern(keyword) + '$', 'i') };
    }
  }
  for (const name of [...Object.keys(textFilters), 'status']) if (filters[name]) query[name] = filters[name];
  for (const [name, [field, operator]] of Object.entries(rangeFilters)) {
    if (filters[name]) {
      query[field] ||= {};
      query[field][operator] = field.endsWith('.minor') ? toMinor(filters[name]) : filters[name];
    }
  }
  if (filters.closingSoon === '1') {
    query.$and = [...(query.$and || []), closingSoonScope(now, closingSoonMs)];
  }
  return query;
}

export function rememberReference(update, existing, next) {
  if (!existing.reference || existing.reference === next) return;
  update.$addToSet = { referenceHistory: existing.reference, referenceHistoryKeys: referenceKey(existing.reference) };
}

const perPage = 20;
export async function findTenders(query, mode, fixed = {}, includeDemo = true, closingSoonMs = 48 * 3_600_000) {
  const filters = { ...readFilters(query), ...fixed };
  const sort = Object.hasOwn(sortOptions, query.sort) ? query.sort : (filters.closingSoon === '1' ? 'closing-soon' : 'latest');
  const rawPage = typeof query.page === 'string' && /^\d+$/.test(query.page) ? Number(query.page) : 1;
  const page = Math.max(1, Math.min(100, rawPage));
  const filter = tenderQuery(filters, mode, new Date(), closingSoonMs);
  if (!includeDemo) filter.demo = false;
  const sorting = sort === 'highest-value' ? { 'value.minor': -1, _id: -1 } : { publishedAt: -1, _id: -1 };
  const records = sort === 'closing-soon'
    ? Tender.aggregate([{ $match: filter }, { $addFields: { sortableClosingAt: { $ifNull: ['$closingAt', new Date('9999-12-31T23:59:59.999Z')] } } },
      { $sort: { sortableClosingAt: 1, _id: 1 } }, { $skip: (page - 1) * perPage }, { $limit: perPage },
      { $project: Object.fromEntries(listFields.split(' ').map((field) => [field, 1])) },
    ]).option({ maxTimeMS: 3000 })
    : Tender.find(filter, listFields).sort(sorting).skip((page - 1) * perPage).limit(perPage).maxTimeMS(3000).lean();
  const [items, total] = await Promise.all([
    records,
    Tender.countDocuments(filter).maxTimeMS(3000),
  ]);
  return { items: items.map(publicNotice), total, filters, sort, page, pages: Math.min(100, Math.ceil(total / perPage)) };
}

export function searchUrl(filters = {}, extra = {}, pathname = '/tenders') {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...filters, ...extra })) if (value) parameters.set(key, value);
  return parameters.size ? `${pathname}?${parameters}` : pathname;
}

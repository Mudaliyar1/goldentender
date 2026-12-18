import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Tender } from './db.js';

export const publicTender = Object.freeze({ publication: 'published', visibility: 'public', deletedAt: null });
export const publicFields = 'title slug reference referenceHistory publicReference authority department source officialUrl type category subcategory state city summary eligibility duration demo status publishedAt sourceCheckedAt noticeDate preBidDate clarificationDate closingDate openingDate value emd fee documents amendments';
export const listFields = 'title slug reference referenceHistory publicReference authority state city category source status closingDate publishedAt demo';
export const statuses = ['open', 'closed', 'cancelled', 'awarded', 'unknown'];
export const dateFields = ['noticeDate', 'preBidDate', 'clarificationDate', 'closingDate', 'openingDate'];
export const directoryKinds = {
  state: 'state', city: 'city', category: 'category', subcategory: 'subcategory', authority: 'authority', source: 'source',
};
export const textFilters = {
  state: 'State', city: 'City or district', category: 'Category', subcategory: 'Subcategory',
  authority: 'Issuing authority', source: 'Source', type: 'Tender type',
};
export const rangeFilters = {
  valueMin: ['value.minor', '$gte', 'Minimum value (₹)'], valueMax: ['value.minor', '$lte', 'Maximum value (₹)'],
  emdMin: ['emd.minor', '$gte', 'Minimum EMD (₹)'], emdMax: ['emd.minor', '$lte', 'Maximum EMD (₹)'],
  publishedFrom: ['noticeDay', '$gte', 'Published from'], publishedTo: ['noticeDay', '$lte', 'Published to'],
  closingFrom: ['closingDay', '$gte', 'Closing from'], closingTo: ['closingDay', '$lte', 'Closing to'],
};
export const sortOptions = { latest: 'Latest published', 'closing-soon': 'Closing date', 'highest-value': 'Highest value' };
export const tenderInputs = {
  title: 'Tender title', reference: 'Original reference number', authority: 'Issuing authority', department: 'Department',
  source: 'Source name', officialUrl: 'Official notice URL', type: 'Tender type (optional)', category: 'Category',
  subcategory: 'Subcategory', state: 'State', city: 'City or district', summary: 'Summary',
  eligibility: 'Eligibility', duration: 'Contract duration', provenance: 'Internal provenance',
  noticeDate: 'Publication date', preBidDate: 'Pre-bid meeting', clarificationDate: 'Clarification deadline',
  closingDate: 'Closing date', openingDate: 'Bid opening', sourceCheckedAt: 'Source checked at (ISO timestamp)',
  value: 'Estimated value (INR)', emd: 'Earnest money deposit (INR)', fee: 'Document fee (INR)',
  documents: 'Official documents (one Label | URL per line)', status: 'Tender status', visibility: 'Visibility',
};

const dateOnly = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const numeric = /^\d{1,12}(?:\.\d{1,2})?$/;
const longFields = new Set(['summary', 'eligibility', 'provenance', 'documents']);
const required = new Set(['title', 'source', 'authority', 'officialUrl']);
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
    const max = longFields.has(field) ? 5000 : field === 'officialUrl' ? 1000 : 240;
    if (raw.length > max || (required.has(field) && !raw)) errors[field] = `Enter a value of 1 to ${max} characters.`;
    data[field] = raw || null;
  }
  if (data.officialUrl && !urlSafe(data.officialUrl)) errors.officialUrl = 'Enter a valid HTTP(S) address.';
  for (const field of dateFields) {
    const raw = data[field];
    if (!raw) continue;
    if (dateOnly.safeParse(raw).success) continue;
    if (!timestamp.safeParse(raw).success || !Number.isFinite(Date.parse(raw))) errors[field] = 'Use YYYY-MM-DD or a timestamp with an explicit timezone.';
    else data[field] = new Date(raw).toISOString();
  }
  if (data.sourceCheckedAt && (!timestamp.safeParse(data.sourceCheckedAt).success || !Number.isFinite(Date.parse(data.sourceCheckedAt)))) {
    errors.sourceCheckedAt = 'Use a timestamp with an explicit timezone.';
  }
  for (const field of ['value', 'emd', 'fee']) {
    const raw = data[field];
    if (!raw) continue;
    if (!numeric.test(raw)) errors[field] = 'Enter a non-negative INR amount with up to two decimal places.';
    else data[field] = { minor: toMinor(raw), currency: 'INR' };
  }
  data.status ||= 'unknown';
  data.visibility ||= 'public';
  if (!statuses.includes(data.status)) errors.status = 'Select a tender status.';
  if (!['public', 'restricted'].includes(data.visibility)) errors.visibility = 'Select a visibility.';
  data.documents = (data.documents || '').split(/\r?\n/).filter(Boolean).map((line) => {
    const [label, ...urlParts] = line.split('|');
    return { label: label.trim(), url: urlParts.join('|').trim() };
  });
  if (data.documents.length > 20 || data.documents.some(({ label, url }) => !label || label.length > 200 || url.length > 1000 || !urlSafe(url))) {
    errors.documents = 'Provide up to 20 document labels and valid HTTP(S) URLs.';
  }
  data.referenceKey = referenceKey(data.reference);
  if (!Object.keys(errors).length) {
    data.noticeDay = data.noticeDate && localDay(data.noticeDate);
    data.closingDay = data.closingDate && localDay(data.closingDate);
  }
  return { data, errors };
}

const localDayFormat = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' });
function localDay(value) {
  if (value.length === 10) return value;
  const parts = Object.fromEntries(localDayFormat.formatToParts(new Date(value)).map(({ type, value }) => [type, value]));
  return [parts.year, parts.month, parts.day].join('-');
}
const dateLabel = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const timeLabel = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
export function formatDate(value) {
  if (!value) return 'Not provided by source';
  const dateOnly = typeof value === 'string' && value.length === 10;
  return dateOnly ? dateLabel.format(new Date(value + 'T00:00:00Z')) : timeLabel.format(new Date(value)) + ' IST';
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
  for (const [name, [field]] of Object.entries(rangeFilters)) {
    const value = clean(query[name], 24);
    if (field.endsWith('.minor') ? numeric.test(value) : dateOnly.safeParse(value).success) filters[name] = value;
  }
  return filters;
}

const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
export function tenderQuery(filters, mode = 'regex') {
  const query = { ...publicTender };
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
      query.$or = ['title', 'publicReference', 'authority', 'summary'].map((field) => ({ [field]: partial }));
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
  return query;
}

export function rememberReference(update, existing, next) {
  if (!existing.reference || existing.reference === next) return;
  update.$addToSet = { referenceHistory: existing.reference, referenceHistoryKeys: referenceKey(existing.reference) };
}

const perPage = 20;
export async function findTenders(query, mode, fixed = {}, includeDemo = true) {
  const filters = { ...readFilters(query), ...fixed };
  const sort = Object.hasOwn(sortOptions, query.sort) ? query.sort : 'latest';
  const rawPage = typeof query.page === 'string' && /^\d+$/.test(query.page) ? Number(query.page) : 1;
  const page = Math.max(1, Math.min(100, rawPage));
  const filter = tenderQuery(filters, mode);
  if (!includeDemo) filter.demo = false;
  const sorting = sort === 'highest-value' ? { 'value.minor': -1, _id: -1 } : { publishedAt: -1, _id: -1 };
  const records = sort === 'closing-soon'
    ? Tender.aggregate([{ $match: filter }, { $addFields: { sortableClosingDay: { $ifNull: ['$closingDay', '9999-99-99'] } } },
      { $sort: { sortableClosingDay: 1, _id: 1 } }, { $skip: (page - 1) * perPage }, { $limit: perPage },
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

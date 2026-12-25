import mongoose from 'mongoose';
import { AccessLock, Tender } from './db.js';
import { createSlug, redactReference, rememberReference, slugify } from './tenders.js';
import { taxonomyLock } from './workspace-data.js';

const monthFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' });
const referencePeriod = date => {
  const parts = Object.fromEntries(monthFormatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}`;
};
const counterId = period => `tender-public-reference:${period}`;
export const createPublicSlug = (title, reference, assigned) => createSlug(redactReference(title, { reference, ...assigned }));

function formatReference(period, sequence) {
  const serial = String(sequence).padStart(6, '0');
  const month = period.slice(-2);
  return { dummyNumber: serial, referenceSequence: sequence, referencePeriod: period, publicReference: `${month}-GT-${serial}` };
}

export async function previewTenderReference(date = new Date()) {
  const period = referencePeriod(date);
  const counter = await AccessLock.findById(counterId(period), 'revision').lean();
  return formatReference(period, (counter?.revision || 0) + 1);
}

export async function allocateTenderReferences(count, session, date = new Date()) {
  if (!count) return [];
  const period = referencePeriod(date);
  const counter = await AccessLock.findOneAndUpdate({ _id: counterId(period) }, { $inc: { revision: count } },
    { upsert: true, returnDocument: 'after', session }).lean();
  const start = counter.revision - count + 1;
  return Array.from({ length: count }, (_, index) => formatReference(period, start + index));
}

export async function allocateTenderReference(session, date = new Date()) {
  const [assigned] = await allocateTenderReferences(1, session, date);
  return assigned;
}

export async function refreshTenderReference(update, record, reference, session) {
  rememberReference(update, record, reference);
  if (!record.publicReference) {
    Object.assign(update.$set, await allocateTenderReference(session, record.createdAt));
  }
}

async function prepareReferenceIndexes() {
  const indexes = await Tender.collection.indexes().catch(error => {
    if (error.code === 26) return [];
    throw error;
  });
  for (const index of indexes) {
    if (index.weights?.reference || index.weights?.referenceKey ||
      (index.unique && Object.keys(index.key).length === 1 && (index.key.referenceSequence || index.key.publicReference))) {
      await Tender.collection.dropIndex(index.name).catch(error => { if (error.code !== 27) throw error; });
    }
  }
  for (const [keys, options] of Tender.schema.indexes().filter(([keys]) => keys.publicReference || keys.referencePeriod || keys.publicReferenceHistory)) {
    await Tender.collection.createIndex(keys, options);
  }
}

export async function migrateTenderReferences() {
  await prepareReferenceIndexes();
  // Use creation month in India and backfill in chronological order, including archived and trashed tenders.
  const missing = { referencePeriod: null };
  const cursor = Tender.find(missing, '_id').sort({ createdAt: 1, _id: 1 }).lean().cursor();
  for await (const { _id } of cursor) {
    await mongoose.connection.transaction(async session => {
      await taxonomyLock(session);
      const record = await Tender.findOne({ _id, ...missing }, 'reference title slug createdAt publicReference').session(session).lean();
      if (!record) return;
      const assigned = await allocateTenderReference(session, record.createdAt || record._id.getTimestamp());
      const old = slugify(record.reference || '');
      if (old.length >= 3 && record.slug?.includes(old)) assigned.slug = createPublicSlug(record.title, record.reference, assigned);
      const update = { $set: assigned, $unset: { publicReferenceSource: '' } };
      if (record.publicReference && record.publicReference !== assigned.publicReference) {
        update.$addToSet = { publicReferenceHistory: record.publicReference };
      }
      await Tender.collection.updateOne({ _id, ...missing }, update, { session });
    });
  }
}

import mongoose from 'mongoose';
import { queueIndexNowTenders } from './indexnow.js';
import { invalidateSeoCache } from './seo.js';
import { randomUUID } from 'node:crypto';
import { Tender } from './models/tender.model.js';
import { discardAttachments, purgeTenderData } from './attachments.js';
import { taxonomyLock } from './workspace-data.js';

const schema = new mongoose.Schema({ _id: String, status: String, cutoff: Date, actor: mongoose.Schema.Types.ObjectId,
  ids: [mongoose.Schema.Types.ObjectId], total: Number, deleted: { type: Number, default: 0 }, lease: String, leaseUntil: Date, finishedAt: Date }, { versionKey: false });
const Task = mongoose.models.TenderDeletionTask || mongoose.model('TenderDeletionTask', schema);
const taskId = 'all-tenders';

export async function queueTenderDeletion(actor, session) {
  const current = await Task.findById(taskId).session(session).lean();
  if (current && ['queued', 'running'].includes(current.status)) return false;
  await Task.replaceOne({ _id: taskId }, { _id: taskId, status: 'queued', cutoff: new Date(), actor, deleted: 0 }, { upsert: true, session });
  return true;
}

export async function tenderDeletionStatus() {
  return Task.findById(taskId).lean();
}

export async function queueSelectedTenderDeletion(actor, ids, session) {
  const [task] = await Task.create([{ _id: randomUUID(), actor, ids, total: ids.length, status: 'queued', cutoff: new Date() }], { session });
  return task._id;
}

export async function selectedTenderDeletionStatus(id, actor) {
  return Task.findOne({ _id: id, actor }).lean();
}

export async function activeTenderDeletions(actor) {
  return Task.find({ actor, status: { $in: ['queued', 'running'] }, _id: { $ne: taskId } }, 'status total deleted')
    .sort({ cutoff: -1 }).limit(50).lean();
}

export async function processTenderDeletionBatch() {
  const lease = randomUUID();
  const task = await Task.findOneAndUpdate({ $or: [{ status: 'queued' },
    { status: 'running', leaseUntil: { $lte: new Date() } }] },
  { $set: { status: 'running', lease, leaseUntil: new Date(Date.now() + 60000) } },
  { sort: { status: 1, cutoff: 1 }, returnDocument: 'after' }).lean();
  if (!task) return false;
  let attachments = [];
  await mongoose.connection.transaction(async session => {
    const filter = task.ids?.length ? { _id: { $in: task.ids } } : { createdAt: { $lte: task.cutoff } };
    const rows = await Tender.find(filter, '_id').sort({ _id: 1 }).limit(50).session(session).lean();
    if (!rows.length) {
      await Task.updateOne({ _id: task._id, lease }, { $set: { status: 'complete', finishedAt: new Date() }, $unset: { lease: 1, leaseUntil: 1, ids: 1 } }, { session });
      return;
    }
    await taxonomyLock(session);
    const ids = rows.map(row => row._id);
    await queueIndexNowTenders({ _id: { $in: ids } }, session);
    attachments = await purgeTenderData(ids, session);
    const result = await Tender.deleteMany({ _id: { $in: ids } }, { session });
    const updated = await Task.updateOne({ _id: task._id, lease }, { $inc: { deleted: result.deletedCount },
      $set: { leaseUntil: new Date(0) } }, { session });
    if (!updated.matchedCount) throw new Error('Deletion lease changed');
  });
  if (attachments.length) await discardAttachments(attachments);
  invalidateSeoCache();
  return true;
}

async function runDeletionLane(signal) {
  while (!signal.aborted) {
    let processed = false;
    try { processed = await processTenderDeletionBatch(); }
    catch (error) { console.error('Tender deletion batch failed', error.code || error.name); }
    if (!processed) await new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 5000);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

export async function runTenderDeletionWorker(signal) {
  await Promise.all([runDeletionLane(signal), runDeletionLane(signal)]);
}

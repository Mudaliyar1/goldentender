import mongoose from 'mongoose';
import { setTimeout as delay } from 'node:timers/promises';

const schema = new mongoose.Schema({ _id: String, status: String, actor: mongoose.Schema.Types.ObjectId,
  estimatedBytes: Number, freedBytes: Number, forcePrimary: Boolean, message: String, createdAt: Date, finishedAt: Date }, { versionKey: false });
const Task = mongoose.models.IndexMaintenanceTask || mongoose.model('IndexMaintenanceTask', schema);

function maintenanceError(error) {
  const code = Number(error?.code);
  if (code === 13 || code === 18) return 'The MongoDB user lacks permission to run compact. Ask your database administrator to review the compact privilege.';
  if (code === 59 || code === 115 || code === 8000 || /not supported|unsupported|not allowed|not available/i.test(error?.message || '')) {
    return 'MongoDB does not allow compact on this deployment. Atlas Free and Flex clusters do not support it. Check your cluster tier and MongoDB maintenance options.';
  }
  if (code === 20 || code === 72) return 'MongoDB rejected the compaction options on this server. Check the server version and topology.';
  return `MongoDB could not estimate compaction${error?.codeName ? ` (${String(error.codeName).replace(/[^a-zA-Z0-9_]/g, '').slice(0, 60)})` : ''}. Ask your database administrator to check the server logs.`;
}

export async function indexStorageDetails(name) {
  const stats = await mongoose.connection.db.command({ collStats: name, scale: 1 }, { timeoutMS: 8000 });
  return { count: Number(stats.count), indexBytes: Number(stats.totalIndexSize),
    indexes: Object.entries(stats.indexSizes || {}).map(([index, bytes]) => ({ index, bytes: Number(bytes) }))
      .sort((a, b) => b.bytes - a.bytes) };
}

export async function estimateIndexMaintenance(name) {
  const db = mongoose.connection.db;
  const [hello, build] = await Promise.all([db.command({ hello: 1 }), db.command({ buildInfo: 1 })]);
  if (hello.msg === 'isdbgrid') return { error: 'Sharded clusters require maintenance on individual shard nodes by your MongoDB administrator.' };
  const requiresForce = Boolean(hello.setName && hello.isWritablePrimary);
  if (!(Number(build.versionArray?.[0]) >= 8)) return { error: 'An estimate requires MongoDB 8.0 or newer.' };
  try {
    const result = await db.command({ compact: name, dryRun: true, ...(requiresForce ? { force: true } : {}) }, { timeoutMS: 30000 });
    const estimatedBytes = Number(result.estimatedBytesFreed);
    return Number.isFinite(estimatedBytes) ? { estimatedBytes, requiresForce } : { error: 'MongoDB did not return a space estimate.' };
  } catch (error) {
    return { error: maintenanceError(error) };
  }
}

export async function queueIndexMaintenance(name, actor, estimatedBytes, forcePrimary, session) {
  const task = await Task.findOneAndReplace({ _id: name, status: { $nin: ['queued', 'running'] } },
    { _id: name, actor, estimatedBytes, forcePrimary, status: 'queued', createdAt: new Date() },
    { upsert: true, returnDocument: 'after', session }).lean();
  return Boolean(task);
}

export async function latestIndexMaintenance(name) {
  return Task.findById(name).lean();
}

export async function runIndexMaintenanceWorker(signal) {
  while (!signal.aborted) {
    let task;
    try {
      task = await Task.findOneAndUpdate({ status: 'queued' }, { $set: { status: 'running' } }, { returnDocument: 'after', sort: { createdAt: 1 } }).lean();
    } catch (error) {
      console.error('Index maintenance worker unavailable', error.code || error.name);
      await delay(5000, undefined, { signal }).catch(() => {});
      continue;
    }
    if (!task) { await delay(5000, undefined, { signal }).catch(() => {}); continue; }
    try {
      // Require explicit approval for primary compaction; never drop index definitions.
      const check = await estimateIndexMaintenance(task._id);
      if (check.error || !check.estimatedBytes) throw new Error(check.error || 'No reclaimable space was estimated.');
      if (check.requiresForce && !task.forcePrimary) throw new Error('Primary compaction was not approved.');
      const result = await mongoose.connection.db.command({ compact: task._id, ...(check.requiresForce ? { force: true } : {}) }, { timeoutMS: 1800000 });
      await Task.updateOne({ _id: task._id }, { $set: { status: 'complete', freedBytes: Number(result.bytesFreed) || 0, finishedAt: new Date() } });
    } catch (error) {
      await Task.updateOne({ _id: task._id }, { $set: { status: 'failed', message: error.message?.slice(0, 300) || 'Compaction failed.', finishedAt: new Date() } })
        .catch(updateError => console.error('Could not record index maintenance status', updateError.code || updateError.name));
    }
  }
}

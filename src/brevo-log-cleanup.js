import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import mongoose from 'mongoose';
import { clearBrevoCache, validBrevoRange } from './brevo-dashboard.js';
import { Job } from './db.js';

const schema = new mongoose.Schema({ _id: String, status: String, from: String, to: String,
  actor: mongoose.Schema.Types.ObjectId, processed: { type: Number, default: 0 }, attempts: { type: Number, default: 0 },
  nextAt: Date, lease: String, leaseUntil: Date, batchHash: String, repeats: Number, error: String, finishedAt: Date }, { versionKey: false });
const Task = mongoose.models.BrevoLogCleanup || mongoose.model('BrevoLogCleanup', schema);
const taskId = 'transactional';
export const brevoCleanupStatus = () => Task.findById(taskId).lean();

export async function queueBrevoCleanup(actor, from, to, session) {
  if (!validBrevoRange(from, to)) return false;
  try {
    await Task.findOneAndUpdate({ _id: taskId, status: { $nin: ['queued', 'running'] } }, {
      $set: { status: 'queued', from, to, actor, processed: 0, attempts: 0, repeats: 0, nextAt: new Date() },
      $unset: { lease: '', leaseUntil: '', batchHash: '', error: '', finishedAt: '' },
    }, { upsert: true, session });
    return true;
  } catch (error) { if (error.code === 11000) return false; throw error; }
}

async function brevoRequest(key, path, method = 'GET') {
  let response;
  try {
    response = await fetch('https://api.brevo.com/v3/' + path, { method, headers: { 'api-key': key, accept: 'application/json' },
      signal: AbortSignal.timeout(8000) });
  } catch {
    throw new Error('Brevo could not be reached. Check the server connection.');
  }
  if (!response.ok && response.status !== 404) {
    const error = new Error('Brevo ' + (method === 'DELETE' ? 'deletion' : 'report') + ' returned HTTP ' + response.status + '.');
    const seconds = Number(response.headers?.get?.('retry-after'));
    if (seconds > 0) error.retryDelay = Math.min(300000, seconds * 1000);
    throw error;
  }
  return response;
}
const validId = value => typeof value === 'string' && value.length <= 300 && /^<[^<>\s/]+@[^<>\s/]+>$/.test(value);

export async function processBrevoCleanup(config) {
  if (!config.brevoKey) return false;
  const now = new Date(), lease = randomUUID();
  const task = await Task.findOneAndUpdate({ _id: taskId, nextAt: { $lte: now }, $or: [
    { status: 'queued' }, { status: 'running', leaseUntil: { $lte: now } },
  ] }, { $set: { status: 'running', lease, leaseUntil: new Date(+now + 120000) } }, { returnDocument: 'after' }).lean();
  if (!task) return false;
  const lock = { _id: taskId, lease };
  try {
    const query = new URLSearchParams({ startDate: task.from, endDate: task.to, limit: '20', offset: '0', sort: 'desc' });
    const response = await brevoRequest(config.brevoKey, 'smtp/statistics/events?' + query);
    if (!response.ok) throw new Error('Brevo activity could not be read (HTTP ' + response.status + ').');
    const { events } = await response.json();
    if (!Array.isArray(events)) throw new Error('Brevo returned an invalid activity report.');
    if (!events.length) {
      await Job.updateMany({ channel: 'brevo', status: 'sent', mailSubject: { $exists: true },
        updatedAt: { $gte: new Date(task.from + 'T00:00:00.000Z'), $lt: new Date(Date.parse(task.to) + 86400000) } },
      { $unset: { mailSubject: '' } }, { timestamps: false });
      await Task.updateOne(lock, { $set: { status: 'complete', finishedAt: new Date() }, $unset: { lease: '', leaseUntil: '' } });
      clearBrevoCache(config);
      return true;
    }
    const ids = [...new Set(events.map(item => item.messageId).filter(validId))].sort();
    if (!ids.length) throw new Error('Brevo returned events without deletable message IDs.');
    const hash = createHash('sha256').update(ids.join('\n')).digest('hex');
    const repeats = task.batchHash === hash ? (task.repeats || 0) + 1 : 0;
    if (repeats >= 3) throw new Error('Brevo still reports previously processed logs. Check Brevo before retrying.');
    const dates = new URLSearchParams({ from_date: task.from, to_date: task.to });
    for (const id of ids.slice(0, 4)) {
      const result = await brevoRequest(config.brevoKey, 'smtp/log/' + encodeURIComponent(id) + '?' + dates, 'DELETE');
      // Persist each accepted deletion so progress survives a later rate limit or restart.
      if (result.ok) await Task.updateOne(lock, { $inc: { processed: 1 } });
    }
    await Task.updateOne(lock, { $set: { status: 'queued', nextAt: new Date(Date.now() + 5000),
      batchHash: hash, repeats, attempts: 0 }, $unset: { lease: '', leaseUntil: '', error: '' } });
  } catch (error) {
    const attempts = (task.attempts || 0) + 1;
    await Task.updateOne(lock, { $set: { status: attempts >= 5 ? 'failed' : 'queued', attempts,
      nextAt: new Date(Date.now() + (error.retryDelay || Math.min(300000, 15000 * 2 ** attempts))),
      error: error.message?.startsWith('Brevo ') ? error.message : 'Brevo cleanup could not complete.' },
    $unset: { lease: '', leaseUntil: '' } });
  }
  return true;
}

export async function runBrevoCleanupWorker(config, signal) {
  if (!config.brevoKey) return;
  while (!signal.aborted) {
    try { if (await processBrevoCleanup(config)) continue; }
    catch (error) { console.error('Brevo cleanup worker failed', error.code || error.name); }
    await sleep(5000, undefined, { signal }).catch(() => {});
  }
}

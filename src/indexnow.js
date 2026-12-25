import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Job, Tender } from './db.js';

export const validIndexNowKey = key => typeof key === 'string' && /^[a-zA-Z0-9-]{8,128}$/.test(key);
const enabled = () => validIndexNowKey(process.env.INDEXNOW_KEY) && process.env.NODE_ENV !== 'test'
  && process.env.ALLOW_INDEXING !== 'false' && !process.env.STAGING_PASSWORD;

// Queue only public notice URLs, inside the same transaction as the change.
export async function queueIndexNowTenders(filter, session) {
  if (!enabled()) return;
  const rows = await Tender.find({ ...filter, publication: 'published', visibility: 'public', demo: { $ne: true },
    slug: /^[a-z0-9-]{1,110}$/ }, 'slug').session(session).lean();
  if (!rows.length) return;
  const now = new Date();
  await Job.bulkWrite(rows.map(({ slug }) => {
    const path = '/tenders/' + slug;
    const key = 'indexnow:' + createHash('sha256').update(path).digest('hex');
    return { updateOne: { filter: { key }, update: {
      $set: { kind: 'indexnow', channel: 'indexnow', payload: path, status: 'queued', nextAt: now,
        attempts: 0, expiresAt: new Date(+now + 7 * 86400000) },
      $unset: { leaseId: '', leaseUntil: '' }, $setOnInsert: { key },
    }, upsert: true } };
  }), { session });
}

export async function processIndexNow(config, fetcher = fetch) {
  if (!config.indexing || !validIndexNowKey(config.indexNowKey) || !config.origin.startsWith('https://')) return false;
  const now = new Date(), leaseId = randomUUID();
  const job = await Job.findOneAndUpdate({ channel: 'indexnow', attempts: { $lt: 5 },
    $or: [{ status: 'queued', nextAt: { $lte: now } }, { status: 'running', leaseUntil: { $lte: now } }] },
  { $set: { status: 'running', leaseId, leaseUntil: new Date(+now + 30000) }, $inc: { attempts: 1 } },
  { sort: { nextAt: 1 }, returnDocument: 'after' }).lean();
  if (!job) return false;
  const lock = { _id: job._id, leaseId };
  if (!/^\/tenders\/[a-z0-9-]{1,110}$/.test(job.payload || '')) {
    await Job.deleteOne(lock);
    return true;
  }
  try {
    const response = await fetcher('https://api.indexnow.org/indexnow', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: new URL(config.origin).host, key: config.indexNowKey,
        keyLocation: config.origin + '/' + config.indexNowKey + '.txt', urlList: [config.origin + job.payload] }),
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 200 || response.status === 202) await Job.deleteOne(lock);
    else if (response.status >= 500 || response.status === 429) throw new Error('Retry');
    else await Job.updateOne(lock, { $set: { status: 'failed', outcome: 'IndexNow HTTP ' + response.status },
      $unset: { leaseId: '', leaseUntil: '' } });
  } catch {
    await Job.updateOne(lock, { $set: { status: job.attempts >= 5 ? 'failed' : 'queued',
      nextAt: new Date(Date.now() + Math.min(3600000, 30000 * 2 ** job.attempts)), outcome: 'IndexNow request failed' },
    $unset: { leaseId: '', leaseUntil: '' } });
  }
  return true;
}

export async function runIndexNowWorker(config, signal) {
  if (!config.indexing || !validIndexNowKey(config.indexNowKey)) return;
  while (!signal.aborted) {
    try {
      if (await processIndexNow(config)) continue;
    } catch (error) { console.error('IndexNow worker failed', error.code || error.name); }
    await sleep(5000, undefined, { signal }).catch(() => {});
  }
}

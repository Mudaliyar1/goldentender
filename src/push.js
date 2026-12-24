import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import * as webpush from 'web-push';
import { PushCampaign, PushSettings, PushSubscription, Tender } from './db.js';
import { guard } from './traffic.js';
import { csrf, requireUser, permit, requiresMfa } from './security.js';
import { auditable } from './workspace-data.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const pushHosts = ['fcm.googleapis.com', 'push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'];
export function validPushEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash
      && pushHosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host));
  } catch { return false; }
}
export function parseSubscription(raw) {
  try {
    const sub = JSON.parse(raw);
    const validKey = (value, size) => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)
      && Buffer.from(value, 'base64url').length === size;
    if (typeof sub.endpoint !== 'string' || sub.endpoint.length > 2048 || !validPushEndpoint(sub.endpoint)
      || !validKey(sub.keys?.p256dh, 65) || !validKey(sub.keys?.auth, 16)) return null;
    return { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  } catch { return null; }
}
export function pushPath(value) {
  if (typeof value !== 'string' || !/^\/(?!\/)[a-zA-Z0-9/_?=&%.-]*$/.test(value) || value.length > 500) return null;
  const url = new URL(value, 'https://local.invalid');
  if (url.origin !== 'https://local.invalid' || /^\/(?:admin|super-admin|staff|salesman|api|auth)(?:\/|$)/i.test(url.pathname)) return null;
  return url.pathname + url.search;
}
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const imagePath = value => {
  const path = pushPath(value);
  return path && /^\/assets\/[a-zA-Z0-9_.-]+\.(?:png|webp|jpg|jpeg)$/i.test(path) ? path : '';
};
const settingsId = 'website';
export const pushIconVersion = settings => settings?.iconVersion || (settings?.updatedAt ? String(+settings.updatedAt) : 'default');
const automaticKinds = ['new-tender', 'closing-soon'];
const finished = ['completed', 'no-recipients', 'failed'];
const archivedFields = {
  title: '', message: '', url: '', image: '', actor: '', target: '', cursor: '',
  leaseId: '', leaseUntil: '', lastError: '', sent: '', failed: '', expired: '', retryCount: '',
};
async function clearFinishedHistory() {
  // Keep only the source key for automatic alerts so the next scan cannot send them again.
  await PushCampaign.updateMany({ status: { $in: finished }, kind: { $in: automaticKinds } },
    { $set: { status: 'archived' }, $unset: archivedFields });
  await PushCampaign.deleteMany({ status: { $in: finished }, kind: { $nin: automaticKinds } });
}
async function finishCampaign(lock, campaign) {
  if (automaticKinds.includes(campaign.kind)) {
    await PushCampaign.updateOne(lock, { $set: { status: 'archived' }, $unset: archivedFields });
  } else {
    await PushCampaign.deleteOne(lock);
  }
}

export async function ensurePushIndexes(config) {
  if (!config.push) return;
  await Promise.all([PushCampaign.createIndexes(), PushSubscription.createIndexes()]);
}
export function pushRouter(config) {
  const router = Router();
  const unavailable = res => res.status(503).json({ error: 'Push notifications are not configured.' });
  router.get('/push-icon.png', async (_req, res) => {
    const settings = await PushSettings.findById(settingsId).select('+iconPng').lean();
    res.set('Cache-Control', 'no-cache');
    const size = _req.query.size === '512' ? 512 : 192;
    if (!settings?.iconPng) return res.type('png').sendFile(fileURLToPath(new URL(`../public/assets/push-icon-${size}.png`, import.meta.url)));
    const bytes = Buffer.isBuffer(settings.iconPng) ? settings.iconPng : Buffer.from(settings.iconPng.value());
    return res.type('png').send(await sharp(bytes).resize(size, size).png().toBuffer());
  });
  router.post('/api/push/subscribe', guard('SUBSCRIBE'), async (req, res) => {
    if (!config.push) return unavailable(res);
    const sub = parseSubscription(req.body.subscription);
    if (!sub) return res.status(422).json({ error: 'Invalid push subscription.' });
    const id = digest(sub.endpoint);
    await PushSubscription.updateOne({ _id: id }, { $set: { ...sub, active: true, lastSeenAt: new Date() } }, { upsert: true });
    return res.json({ ok: true });
  });
  router.post('/api/push/unsubscribe', guard('SUBSCRIBE'), async (req, res) => {
    const endpoint = text(req.body.endpoint, 2048);
    if (!validPushEndpoint(endpoint)) return res.status(422).json({ error: 'Invalid subscription.' });
    await PushSubscription.deleteOne({ _id: digest(endpoint) });
    return res.json({ ok: true });
  });
  const superOnly = (req, res, next) => {
    if (!req.user || req.user.role !== 'superadmin' || (requiresMfa(req.user, res.locals.site) && !req.session.mfa)) {
      return res.status(403).page('message', { title: 'Access denied', message: 'Super Admin access is required.' });
    }
    next();
  };
  router.use('/admin/push', requireUser, permit('staff'), superOnly);
  async function renderAdmin(req, res, form = {}, formError = '', status = 200) {
    const [count, campaigns, settings] = await Promise.all([
      PushSubscription.countDocuments({ active: true }),
      PushCampaign.find({ status: { $ne: 'archived' } }, 'title message kind sendAt status sent failed expired lastError createdAt').sort({ createdAt: -1 }).limit(50).lean(),
      PushSettings.findById(settingsId).select('+iconPng').lean(),
    ]);
    const hasIcon = Boolean(settings?.iconPng);
    if (settings) delete settings.iconPng;
    return res.status(status).page('push-admin', { title: 'Push notifications', count, campaigns, settings: settings || {}, hasIcon, pushReady: Boolean(config.push),
      compose: { title: text(form.title, 100), message: text(form.message, 400), url: text(form.url, 500) || '/tenders',
        image: text(form.image, 200), sendAt: text(form.sendAt, 16) }, formError,
      pushPublicOrigin: config.pushPublicOrigin || config.origin,
      queued: req.query.queued === '1', settingsMessage: req.query.settings === '1' ? 'Notification settings saved.'
        : req.query.cleared === '1' ? 'Finished notification history cleared.' : '' });
  }
  router.get('/admin/push', (req, res) => renderAdmin(req, res));
  router.post('/admin/push/history/clear', async (_req, res) => {
    await clearFinishedHistory();
    return res.redirect(303, '/admin/push?cleared=1');
  });
  const iconUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 3 } }).single('icon');
  router.post('/admin/push/icon', (req, res, next) => iconUpload(req, res, error => {
    if (error) return renderAdmin(req, res, {}, 'Upload a PNG, JPEG or WebP image under 2 MB.', 422);
    return next();
  }), csrf, async (req, res) => {
    if (!req.file) return renderAdmin(req, res, {}, 'Choose an icon image.', 422);
    let icon;
    try {
      const input = sharp(req.file.buffer, { limitInputPixels: 12000000, failOn: 'error' });
      const meta = await input.metadata();
      if (!['png', 'jpeg', 'webp'].includes(meta.format)) throw new Error('Invalid format');
      icon = await input.resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    } catch { return renderAdmin(req, res, {}, 'Choose a valid PNG, JPEG or WebP image.', 422); }
    await PushSettings.updateOne({ _id: settingsId }, { $set: {
      iconPng: icon, iconVersion: createHash('sha256').update(icon).digest('hex').slice(0, 20),
    } }, { upsert: true });
    return res.redirect(303, '/admin/push?settings=1');
  });
  router.post('/admin/push/icon/reset', async (_req, res) => {
    await PushSettings.updateOne({ _id: settingsId }, { $unset: { iconPng: '' }, $set: { iconVersion: 'default' } });
    return res.redirect(303, '/admin/push?settings=1');
  });
  router.post('/admin/push/send', async (req, res) => {
    const invalid = message => renderAdmin(req, res, req.body, message, 422);
    if (!config.push) return renderAdmin(req, res, req.body, 'Configure the VAPID keys and restart the server first.', 503);
    const title = text(req.body.title, 100), message = text(req.body.message, 400);
    let destination = text(req.body.url, 500) || '/tenders';
    try {
      const absolute = new URL(destination);
      const allowedOrigins = [config.origin, config.pushPublicOrigin, ...(config.originAliases || [])].filter(Boolean);
      const matchesSite = allowedOrigins.some(origin => {
        const allowed = new URL(origin);
        return absolute.protocol === allowed.protocol && absolute.port === allowed.port
          && absolute.hostname.replace(/^www\./i, '') === allowed.hostname.replace(/^www\./i, '');
      });
      if (matchesSite && !absolute.username && !absolute.password) {
        destination = absolute.pathname + absolute.search;
      }
    } catch { /* Relative website paths are validated below. */ }
    const url = pushPath(destination), image = req.body.image ? imagePath(req.body.image) : '';
    const test = req.body.mode === 'test';
    const endpoint = text(req.body.endpoint, 2048);
    if (!title || !message) return invalid('Enter a notification title and message.');
    if (!url) return invalid('Enter a path or full URL on this website, such as /tenders.');
    if (req.body.image && !image) return invalid('Use an image path such as /assets/social-preview.png, or leave it blank.');
    if (test && !validPushEndpoint(endpoint)) return invalid('Enable notifications on this device from the public website before sending a test.');
    let sendAt = new Date();
    if (!test && req.body.sendAt) {
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(req.body.sendAt)) return invalid('Choose a valid IST date and time.');
      sendAt = new Date(req.body.sendAt + ':00+05:30');
      if (!Number.isFinite(sendAt.getTime()) || sendAt <= new Date()) return invalid('Choose a future IST date and time.');
    }
    const target = test ? digest(endpoint) : undefined;
    if (test && !await PushSubscription.exists({ _id: target, active: true })) {
      return invalid('Enable notifications on this device from the public website before sending a test.');
    }
    if (!test && !req.body.sendAt && !await PushSubscription.exists({ active: true })) {
      return invalid('No devices have enabled notifications yet. Enable notifications on the public website, then send again.');
    }
    await auditable(req, 'push.queued', async session => {
      const [campaign] = await PushCampaign.create([{ sourceKey: randomUUID(), title, message, url, image,
        kind: test ? 'test' : 'broadcast', target, actor: req.user._id, sendAt }], { session });
      return campaign._id;
    });
    return res.redirect(303, '/admin/push?queued=1');
  });
  router.post('/admin/push/settings', async (req, res) => {
    const newTenders = req.body.newTenders === 'yes', closingSoon = req.body.closingSoon === 'yes';
    const bannerEnabled = req.body.bannerEnabled === 'yes';
    await auditable(req, 'push.settings', async session => {
      const now = new Date();
      const previous = await PushSettings.findById(settingsId).session(session).lean();
      const startScan = !previous?.newTenders && newTenders;
      await PushSettings.updateOne({ _id: settingsId }, { $set: { newTenders, closingSoon, bannerEnabled,
        ...(startScan ? { scanSince: now, newCursorAt: now } : {}) },
        ...(startScan || !newTenders ? { $unset: { newScanUntil: '', newScanLeaseId: '', newScanLeaseUntil: '' } } : {})
      }, { upsert: true, session });
      return settingsId;
    });
    return res.redirect(303, '/admin/push?settings=1');
  });
  return router;
}

// One durable time window produces one alert, even when multiple workers scan or a worker restarts.
async function scanNewTenderBatch(base, now) {
  const leaseId = randomUUID();
  const settings = await PushSettings.findOneAndUpdate({
    _id: settingsId, newTenders: true,
    $or: [{ newScanLeaseUntil: null }, { newScanLeaseUntil: { $lte: now } }],
  }, { $set: { newScanLeaseId: leaseId, newScanLeaseUntil: new Date(+now + 120000) } },
  { returnDocument: 'after' }).lean();
  if (!settings) return;
  const lock = { _id: settingsId, newTenders: true, newScanLeaseId: leaseId };
  const since = settings.newCursorAt || settings.scanSince || now;
  const until = settings.newScanUntil || new Date(Math.max(+now, +since));
  try {
    // Save the boundary before enqueueing so retries reuse the same source key.
    if (!(await PushSettings.updateOne(lock, { $set: { newScanUntil: until } })).matchedCount) return;
    const filter = { ...base, publishedAt: { $gt: since, $lte: until } };
    const [count, latest] = await Promise.all([
      Tender.countDocuments(filter),
      Tender.findOne(filter, 'slug').sort({ publishedAt: -1, _id: -1 }).lean(),
    ]);
    if (count && latest) {
      const key = 'new-batch:' + digest(since.toISOString() + ':' + until.toISOString());
      try {
        await PushCampaign.updateOne({ sourceKey: key }, { $setOnInsert: {
          sourceKey: key, kind: 'new-tender', title: 'New tenders on Golden Tender',
          message: count === 1 ? 'A new tender has been published.' : `${count} new tenders have been published.`,
          url: '/tenders/' + latest.slug, sendAt: now,
        } }, { upsert: true });
      } catch (error) { if (error.code !== 11000) throw error; }
    }
    await PushSettings.updateOne(lock, { $set: { newCursorAt: until },
      $unset: { newScanUntil: '', newScanLeaseId: '', newScanLeaseUntil: '' } });
  } finally {
    await PushSettings.updateOne({ _id: settingsId, newScanLeaseId: leaseId },
      { $unset: { newScanLeaseId: '', newScanLeaseUntil: '' } });
  }
}

// Older versions queued one campaign per tender. Consolidate unsent campaigns
// before delivery so an upgrade does not release a backlog of alerts.
async function coalesceQueuedNewTenderAlerts() {
  const queued = { kind: 'new-tender', status: 'queued', sourceKey: /^new:/ };
  if (!await PushCampaign.exists(queued)) return;
  const session = await PushCampaign.startSession();
  try {
    await session.withTransaction(async () => {
      const latest = await PushCampaign.findOne(queued).sort({ sendAt: -1, _id: -1 }).session(session).lean();
      if (!latest) return;
      const count = await PushCampaign.countDocuments(queued).session(session);
      const key = 'new-batch:legacy:' + latest._id;
      await PushCampaign.updateMany(queued, { $set: { status: 'archived' }, $unset: archivedFields }, { session });
      await PushCampaign.updateOne({ sourceKey: key }, { $setOnInsert: {
        sourceKey: key, kind: 'new-tender', title: 'New tenders on Golden Tender',
        message: count === 1 ? 'A new tender has been published.' : `${count} new tenders have been published.`,
        url: latest.url || '/tenders', sendAt: new Date(),
      } }, { upsert: true, session });
    });
  } finally { await session.endSession(); }
}

export async function scanAutomatic() {
  await coalesceQueuedNewTenderAlerts();
  const settings = await PushSettings.findById(settingsId).lean();
  if (!settings || (!settings.newTenders && !settings.closingSoon)) return;
  const now = new Date();
  const base = { publication: 'published', visibility: 'public', demo: false, deletedAt: null, status: 'open' };
  const enqueue = async (notice, kind, key, title, message) => {
    try {
      await PushCampaign.updateOne({ sourceKey: key }, { $setOnInsert: {
        sourceKey: key, kind, title, message, url: '/tenders/' + notice.slug, sendAt: now,
      } }, { upsert: true });
    } catch (error) { if (error.code !== 11000) throw error; }
  };
  if (settings.newTenders) {
    await scanNewTenderBatch(base, now);
  }
  if (settings.closingSoon) {
    for await (const notice of Tender.find({ ...base, closingAt: { $gt: now, $lte: new Date(+now + 86400000) } }, 'title slug closingAt').lean().cursor()) {
      await enqueue(notice, 'closing-soon', 'closing:' + notice._id + ':' + notice.closingAt.toISOString(),
        'Tender closing soon', notice.title.slice(0, 400));
    }
  }
}

export async function processPushCampaign(config, sendNotification = webpush.sendNotification) {
  if (!config.push) return false;
  const now = new Date(), leaseId = randomUUID();
  const campaign = await PushCampaign.findOneAndUpdate({
    status: { $in: ['queued', 'running'] }, sendAt: { $lte: now },
    // Queued legacy alerts are consolidated by the scanner first.
    $and: [{ $or: [{ status: 'running' }, { sourceKey: { $not: /^new:/ } }] }],
    $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
  }, { $set: { status: 'running', leaseId, leaseUntil: new Date(+now + 60000) } },
  { sort: { sendAt: 1 }, returnDocument: 'after' }).lean();
  if (!campaign) return false;
  const lock = { _id: campaign._id, leaseId };
  const iconSettings = await PushSettings.findById(settingsId, 'iconVersion updatedAt').lean();
  const icon = '/push-icon.png?v=' + pushIconVersion(iconSettings);
  const audience = { active: true, createdAt: { $lte: campaign.sendAt },
    _id: campaign.target ? (campaign.cursor ? { $in: [] } : campaign.target) : { $gt: campaign.cursor || '' } };
  const subs = await PushSubscription.find(audience).sort({ _id: 1 }).limit(10).lean();
  if (!subs.length) {
    await finishCampaign(lock, campaign);
    return true;
  }
  for (const sub of subs) {
    const owned = await PushCampaign.updateOne(lock, { $set: { leaseUntil: new Date(Date.now() + 60000) } });
    if (!owned.matchedCount) return true;
    let result = 'sent';
    try {
      await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify({
        title: campaign.title, body: campaign.message, url: campaign.url || '/tenders', image: campaign.image || '', icon,
      }), { TTL: 86400, timeout: 15000, vapidDetails: config.push });
    } catch (error) {
      if ([404, 410].includes(error.statusCode)) {
        result = 'expired';
        await PushSubscription.deleteOne({ _id: sub._id });
      } else if ((!error.statusCode || error.statusCode === 429 || error.statusCode >= 500) && (campaign.retryCount || 0) < 2) {
        await PushCampaign.updateOne(lock, { $inc: { retryCount: 1 },
          $set: { leaseUntil: new Date(Date.now() + 30000) }, $unset: { leaseId: '' } });
        return true;
      } else result = 'failed';
      const detail = error.statusCode === 401 || error.statusCode === 403
        ? 'Push service rejected the VAPID credentials. Check the configured keys and re-enable the device.'
        : error.statusCode ? `Push service returned HTTP ${error.statusCode}.`
        : 'Could not reach the push service or encrypt the message. Check server connectivity and VAPID configuration.';
      await PushCampaign.updateOne(lock, { $set: { lastError: detail } });
    }
    await PushCampaign.updateOne(lock, { $set: { cursor: sub._id, retryCount: 0 }, $inc: { [result]: 1 } });
    campaign.retryCount = 0;
  }
  await PushCampaign.updateOne(lock, { $unset: { leaseId: '', leaseUntil: '' } });
  return true;
}
export function runPushWorker(config, signal) {
  if (!config.push) return Promise.resolve();
  const loop = async (task, interval) => {
    while (!signal.aborted) {
      try {
        if (await task()) continue;
      } catch (error) { if (!signal.aborted) console.error('Push worker failed', error.code || error.name); }
      await sleep(interval, undefined, { signal }).catch(() => {});
    }
  };
  return Promise.all([loop(() => processPushCampaign(config), 2000), loop(async () => { await scanAutomatic(); return false; }, 300000)]);
}

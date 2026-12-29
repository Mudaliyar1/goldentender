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
const welcomeDefaults = {
  title: 'Welcome to Golden Tender!',
  message: 'Notifications are enabled. Discover new tender opportunities and get timely updates here.',
  url: '/tenders',
};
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
    const settingsUpdate = { $set: {
      lastAutomaticDeliveryAt: new Date(), lastAutomaticKind: campaign.kind,
      lastAutomaticSent: campaign.sent || 0, lastAutomaticFailed: campaign.failed || 0,
      lastAutomaticExpired: campaign.expired || 0, lastAutomaticError: campaign.lastError || '',
    } };
    try {
      await PushSettings.updateOne({ _id: settingsId }, settingsUpdate, { upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      await PushSettings.updateOne({ _id: settingsId }, settingsUpdate);
    }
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
    const session = await PushSubscription.startSession();
    try {
      await session.withTransaction(async () => {
        const previous = await PushSubscription.findOneAndUpdate({ _id: id },
          { $set: { ...sub, active: true, lastSeenAt: new Date() } },
          { upsert: true, returnDocument: 'before', session }).lean();
        if (previous?.active) return;
        const settings = await PushSettings.findById(settingsId).session(session).lean();
        if (settings?.welcomeEnabled === false) return;
        await PushCampaign.create([{
          sourceKey: 'welcome:' + randomUUID(), kind: 'welcome', target: id,
          title: settings?.welcomeTitle || welcomeDefaults.title,
          message: settings?.welcomeMessage || welcomeDefaults.message,
          url: settings?.welcomeUrl || welcomeDefaults.url, sendAt: new Date(),
        }], { session });
      });
    } catch (error) {
      // Concurrent subscription requests may race on the same endpoint.
      if (error.code !== 11000) throw error;
      await PushSubscription.updateOne({ _id: id }, { $set: { ...sub, active: true, lastSeenAt: new Date() } });
    } finally { await session.endSession(); }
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
    return res.status(status).page('push-admin', { title: 'Push notifications', count, campaigns, settings: settings || {}, welcomeDefaults, hasIcon, pushReady: Boolean(config.push),
      compose: { title: text(form.title, 100), message: text(form.message, 400), url: text(form.url, 500) || '/tenders',
        image: text(form.image, 200), sendAt: text(form.sendAt, 16) }, formError,
      pushPublicOrigin: config.pushPublicOrigin || config.origin,
      queued: req.query.queued === '1', settingsMessage: req.query.settings === '1' ? 'Notification settings saved.'
        : req.query.cleared === '1' ? 'Finished notification history cleared.' : '' });
  }
  router.get('/admin/push', (req, res) => renderAdmin(req, res));
  router.post('/admin/push/welcome', async (req, res) => {
    const welcomeTitle = text(req.body.title, 100), welcomeMessage = text(req.body.message, 400);
    const welcomeUrl = pushPath(text(req.body.url, 500));
    if (!welcomeTitle || !welcomeMessage || !welcomeUrl) {
      return renderAdmin(req, res, {}, 'Enter a welcome title, message and valid website path.', 422);
    }
    await auditable(req, 'push.welcome-settings', async session => {
      await PushSettings.updateOne({ _id: settingsId }, { $set: {
        welcomeEnabled: req.body.enabled === 'yes', welcomeTitle, welcomeMessage, welcomeUrl,
      } }, { upsert: true, session });
      return settingsId;
    });
    return res.redirect(303, '/admin/push?settings=1');
  });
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
    await auditable(req, 'push.settings', async session => {
      const now = new Date();
      const previous = await PushSettings.findById(settingsId).session(session).lean();
      const startScan = !previous?.newTenders && newTenders;
      await PushSettings.updateOne({ _id: settingsId }, { $set: { newTenders, closingSoon,
        ...(startScan ? { scanSince: now, newCursorAt: now, newScanFloor: now } : {}) },
        ...(startScan || !newTenders ? { $unset: { newScanUntil: '', newScanLeaseId: '', newScanLeaseUntil: '' } } : {})
      }, { upsert: true, session });
      return settingsId;
    });
    return res.redirect(303, '/admin/push?settings=1');
  });
  return router;
}

// A fixed starting point and per-tender marker also catch imports committed
// after a scan, even if their publishedAt was assigned before that scan.
async function scanNewTenderBatch(base, now) {
  const leaseId = randomUUID();
  const settings = await PushSettings.findOneAndUpdate({
    _id: settingsId, newTenders: true,
    $or: [{ newScanLeaseUntil: null }, { newScanLeaseUntil: { $lte: now } }],
  }, { $set: { newScanLeaseId: leaseId, newScanLeaseUntil: new Date(+now + 120000) } },
  { returnDocument: 'after' }).lean();
  if (!settings) return;
  const lock = { _id: settingsId, newTenders: true, newScanLeaseId: leaseId };
  const floor = settings.newScanFloor || settings.newCursorAt || settings.scanSince || now;
  const session = await PushSettings.startSession();
  try {
    await session.withTransaction(async () => {
      // Fence the transaction against another worker or a settings change.
      if (!(await PushSettings.updateOne(lock, { $set: { newScanFloor: floor } }, { session })).matchedCount) return;
      const filter = { ...base, publishedAt: { $gt: floor, $lte: now }, newPushQueuedAt: null };
      const latest = await Tender.findOne(filter, 'slug').sort({ publishedAt: -1, _id: -1 }).session(session).lean();
      let count = 0;
      if (latest) {
        count = (await Tender.updateMany(filter, { $set: { newPushQueuedAt: now } }, { session, timestamps: false })).modifiedCount;
        const key = 'new-batch:' + leaseId;
        await PushCampaign.updateOne({ sourceKey: key }, { $setOnInsert: {
          sourceKey: key, kind: 'new-tender', title: 'New tenders on Golden Tender',
          message: count === 1 ? 'A new tender has been published.' : `${count} new tenders have been published.`,
          url: '/tenders/' + latest.slug, sendAt: now,
        } }, { upsert: true, session });
      }
      await PushSettings.updateOne(lock, { $set: { newCursorAt: now, lastNewScanAt: now,
        ...(count ? { lastNewQueuedAt: now, lastNewQueuedCount: count } : {}) },
        $unset: { newScanUntil: '', newScanLeaseId: '', newScanLeaseUntil: '' } }, { session });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally {
    await session.endSession();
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
  // Retire unsent per-tender closing alerts from older versions.
  await PushCampaign.updateMany({ kind: 'closing-soon', status: 'queued', sourceKey: /^closing:/ },
    { $set: { status: 'archived' }, $unset: archivedFields });
  const settings = await PushSettings.findById(settingsId).lean();
  if (!settings || (!settings.newTenders && !settings.closingSoon)) return;
  const now = new Date();
  const base = { publication: 'published', visibility: 'public', demo: { $ne: true }, deletedAt: null,
    status: { $nin: ['closed', 'cancelled', 'awarded'] }, closingAt: { $not: { $lte: now } } };
  if (settings.newTenders) {
    await scanNewTenderBatch(base, now);
  }
  if (settings.closingSoon) {
    await scanClosingDigest(base, now);
  }
}

// Send at most one closing alert per IST day, grouping notices whose
// current deadline has not already been included in a digest.
async function scanClosingDigest(base, now) {
  const day = new Date(+now + 19800000).toISOString().slice(0, 10);
  const sourceKey = 'closing-digest:' + day;
  const session = await PushSettings.startSession();
  try {
    await session.withTransaction(async () => {
      const claimed = await PushSettings.updateOne(
        { _id: settingsId, closingSoon: true, closingDigestDay: { $ne: day } },
        { $set: { closingDigestDay: day } }, { session });
      if (!claimed.matchedCount) return;
      // If today's digest campaign already exists (e.g. archived after a settings reset), sync closingDigestDay without throwing E11000.
      if (await PushCampaign.exists({ sourceKey }).session(session)) return;
      const filter = { ...base, closingAt: { $gt: now, $lte: new Date(+now + 86400000) },
        $expr: { $ne: [{ $ifNull: ['$closingPushFor', null] }, '$closingAt'] } };
      const count = await Tender.countDocuments(filter).session(session);
      if (!count) {
        await PushSettings.updateOne({ _id: settingsId, closingDigestDay: day },
          { $unset: { closingDigestDay: '' } }, { session });
        return;
      }
      // Pipeline updates copy each notice's deadline without changing its edit timestamp.
      await Tender.updateMany(filter, [{ $set: { closingPushFor: '$closingAt' } }], { session, timestamps: false, updatePipeline: true });
      await PushCampaign.updateOne({ sourceKey }, { $setOnInsert: {
        sourceKey, kind: 'closing-soon', title: 'Tenders closing soon',
        message: count === 1 ? 'A tender closes within 24 hours.' : `${count} tenders close within 24 hours.`,
        url: '/tenders?closingSoon=1', sendAt: now,
      } }, { upsert: true, session });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally { await session.endSession(); }
}

export async function processPushCampaign(config, sendNotification = webpush.sendNotification) {
  if (!config.push) return false;
  const now = new Date(), leaseId = randomUUID();
  const campaign = await PushCampaign.findOneAndUpdate({
    status: { $in: ['queued', 'running'] }, sendAt: { $lte: now },
    // Queued legacy alerts are consolidated by the scanner first.
    $and: [{ $or: [{ status: 'running' }, { sourceKey: { $not: /^(new:|closing:)/ } }] }],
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
      } catch (error) {
        if (!signal.aborted) {
          const fields = error.keyPattern ? Object.keys(error.keyPattern).join(',') : '';
          console.error('Push worker failed', error.code || error.name, fields ? `index=${fields}` : '');
        }
      }
      await sleep(interval, undefined, { signal }).catch(() => {});
    }
  };
  return Promise.all([loop(() => processPushCampaign(config), 2000), loop(async () => { await scanAutomatic(); return false; }, 15000)]);
}

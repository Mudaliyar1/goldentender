import { z } from 'zod';
import { requestOrigin } from './config.js';
import { Job, Subscriber } from './db.js';
import { flushSubscriberMail, queueSubscriberBroadcast, queueSubscriberDigests } from './mail.js';
import { objectId, permit } from './security.js';
import { clean } from './tenders.js';
import { guard } from './traffic.js';
import { buildCsv } from './workbook.js';
import { auditable } from './workspace-data.js';
import { byTime, listPage, subscriberControls, workspaceFilter } from './workspace-filters.js';

const controlChars = /[\p{Cc}\p{Cs}]/u;

const broadcastSchema = z.object({
  subject: z.string().trim().min(3, 'Enter a subject between 3 and 140 characters.').max(140, 'Subject must be 140 characters or fewer.')
    .refine((value) => !controlChars.test(value), 'Remove invalid control characters from the subject.'),
  body: z.string().trim().min(10, 'Enter an announcement message between 10 and 3,000 characters.').max(3000, 'Message must be 3,000 characters or fewer.')
    .refine((value) => !controlChars.test(value.replace(/[\r\n\t]/g, '')), 'Remove invalid control characters from the message.'),
});

const formatIst = (value) => value
  ? `${new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(value)} IST`
  : 'Never';

function statusBanner(status, count, failed) {
  const n = /^\d{1,6}$/.test(String(count || '')) ? Number(count) : 0;
  const f = /^\d{1,6}$/.test(String(failed || '')) ? Number(failed) : 0;
  return {
    deleted: 'Subscriber permanently removed.',
    'bulk-deleted': 'Selected subscribers permanently removed.',
    updated: 'Subscriber status updated.',
    'digest-sent': `Sent tender digest email to ${n} active subscriber${n === 1 ? '' : 's'}.`,
    'digest-queued': n ? `Queued tender digest email for ${n} active subscriber${n === 1 ? '' : 's'}.` : 'No tender digest emails queued.',
    'digest-failed': `Could not deliver tender digest (${f} failed). Check recent delivery outcomes below.`,
    'no-digest-tenders': 'No active open non-demo tenders are currently available to include in a digest.',
    'broadcast-sent': `Sent announcement email to ${n} active subscriber${n === 1 ? '' : 's'}.`,
    'broadcast-queued': n ? `Queued announcement email for ${n} active subscriber${n === 1 ? '' : 's'}.` : 'No active subscribers found.',
    'broadcast-failed': `Could not deliver announcement (${f} failed). Check recent delivery outcomes below.`,
    'no-active': 'There are no active subscribers to email right now.',
  }[status] || '';
}

async function batchDeliveryStatus(kind, since, queuedCount, config) {
  if (!config.legacyMediaForTests) await flushSubscriberMail(config, { limit: Math.min(25, Math.max(5, queuedCount)), maxMs: 8000 });
  const rows = await Job.find({ kind, createdAt: { $gte: since } }, 'status').lean();
  const sent = rows.filter((row) => row.status === 'sent').length;
  const failed = rows.filter((row) => row.status === 'failed').length;
  return { sent, failed, queued: rows.filter((row) => row.status === 'queued' || row.status === 'sending').length };
}

async function loadSubscriberPage(req, config) {
  const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
  const rawSources = await Subscriber.distinct('source');
  const sources = [...new Set(rawSources.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim()))].sort(collator.compare);
  const { panel, filter, values } = workspaceFilter(req.query, '/admin/subscribers', subscriberControls(sources));
  const [results, activeCount, unsubscribedCount, deliveries] = await Promise.all([
    listPage({
      model: Subscriber,
      filter,
      fields: 'email status source consentAt unsubscribedAt lastDigestAt createdAt',
      sort: byTime('createdAt', values.sort),
      query: req.query,
      panel,
    }),
    Subscriber.countDocuments({ status: 'active' }),
    Subscriber.countDocuments({ status: 'unsubscribed' }),
    Job.find(
      { kind: { $in: ['subscriber-welcome', 'subscriber-digest', 'subscriber-broadcast'] } },
      'kind subscriber linkOrigin status outcome createdAt updatedAt',
    ).sort({ createdAt: -1, _id: -1 }).limit(12).populate('subscriber', 'email').lean(),
  ]);
  return {
    title: 'Website subscribers',
    ...results,
    workspaceFilters: panel,
    summary: [
      { label: 'Active subscribers', value: activeCount },
      { label: 'Unsubscribed', value: unsubscribedCount },
      { label: 'Total records', value: activeCount + unsubscribedCount },
    ],
    deliveries,
    linkDomain: requestOrigin(req, config),
    exportQuery: new URLSearchParams({ ...panel.preserve, ...panel.values }).toString(),
    noticeMessage: statusBanner(clean(req.query.status, 40), req.query.count, req.query.failed),
    broadcastValues: { subject: '', body: '' },
    broadcastError: '',
  };
}

export function registerSubscriberRoutes(router, config) {
  const subscriberAccess = permit('subscribers');
  const missing = (res) => res.status(404).page('message', { title: 'Subscriber unavailable', message: 'The requested subscriber record could not be found.' });

  router.get('/subscribers', subscriberAccess, async (req, res) => {
    res.page('admin-subscribers', await loadSubscriberPage(req, config));
  });

  router.get('/subscribers/export.csv', subscriberAccess, async (req, res) => {
    const rawSources = await Subscriber.distinct('source');
    const sources = rawSources.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
    const { filter, values } = workspaceFilter(req.query, '/admin/subscribers', subscriberControls(sources));
    const rows = await Subscriber.find(filter, 'email status source consentAt lastDigestAt unsubscribedAt createdAt')
      .sort(byTime('createdAt', values.sort)).limit(10_000).lean();
    const csvRows = [
      ['Email', 'Status', 'Source', 'Subscribed (IST)', 'Last Digest (IST)', 'Unsubscribed (IST)'],
      ...rows.map((row) => [
        row.email,
        row.status,
        row.source || 'footer',
        formatIst(row.consentAt || row.createdAt),
        formatIst(row.lastDigestAt),
        row.status === 'unsubscribed' ? formatIst(row.unsubscribedAt) : '',
      ]),
    ];
    res.attachment('golden-tender-subscribers.csv').type('text/csv; charset=utf-8').send(buildCsv(csvRows));
  });

  router.post('/subscribers/send-digest', subscriberAccess, guard('STAFF_WRITE'), async (req, res) => {
    const now = new Date();
    const queued = await queueSubscriberDigests(config, now, { manual: true, linkOrigin: requestOrigin(req, config) });
    if (!queued) return res.redirect(303, '/admin/subscribers?status=no-digest-tenders');
    await auditable(req, 'subscriber.digest.queued', async () => `${queued} subscribers`);
    const outcome = await batchDeliveryStatus('subscriber-digest', now, queued, config);
    if (outcome.sent && !outcome.queued && !outcome.failed) {
      return res.redirect(303, `/admin/subscribers?status=digest-sent&count=${outcome.sent}`);
    }
    if (outcome.failed && !outcome.sent && !outcome.queued) {
      return res.redirect(303, `/admin/subscribers?status=digest-failed&failed=${outcome.failed}`);
    }
    return res.redirect(303, `/admin/subscribers?status=digest-queued&count=${queued}`);
  });

  router.post('/subscribers/broadcast', subscriberAccess, guard('STAFF_WRITE'), async (req, res) => {
    const parsed = broadcastSchema.safeParse(req.body);
    if (!parsed.success) {
      const page = await loadSubscriberPage(req, config);
      return res.status(422).page('admin-subscribers', {
        ...page,
        broadcastValues: {
          subject: clean(req.body.subject, 140),
          body: typeof req.body.body === 'string' ? req.body.body.slice(0, 3000) : '',
        },
        broadcastError: parsed.error.issues[0]?.message || 'Enter a valid subject and message.',
      });
    }
    const now = new Date();
    const count = await queueSubscriberBroadcast(parsed.data, config, now, requestOrigin(req, config));
    if (!count) return res.redirect(303, '/admin/subscribers?status=no-active');
    await auditable(req, 'subscriber.broadcast.queued', async () => `${count} subscribers: ${parsed.data.subject}`);
    const outcome = await batchDeliveryStatus('subscriber-broadcast', now, count, config);
    if (outcome.sent && !outcome.queued && !outcome.failed) {
      return res.redirect(303, `/admin/subscribers?status=broadcast-sent&count=${outcome.sent}`);
    }
    if (outcome.failed && !outcome.sent && !outcome.queued) {
      return res.redirect(303, `/admin/subscribers?status=broadcast-failed&failed=${outcome.failed}`);
    }
    return res.redirect(303, `/admin/subscribers?status=broadcast-queued&count=${count}`);
  });

  router.post('/subscribers/bulk-delete', subscriberAccess, guard('STAFF_WRITE'), async (req, res) => {
    const ids = [...new Set([req.body.ids].flat().filter((id) => objectId(id)))].slice(0, 100);
    if (!ids.length) return res.redirect(303, '/admin/subscribers');
    await auditable(req, 'subscriber.bulk.deleted', async (session) => {
      await Job.deleteMany({ subscriber: { $in: ids } }, { session });
      const result = await Subscriber.deleteMany({ _id: { $in: ids } }, { session });
      return result.deletedCount ? `${result.deletedCount} subscribers` : null;
    });
    return res.redirect(303, '/admin/subscribers?status=bulk-deleted');
  });

  router.post('/subscribers/:id/status', subscriberAccess, guard('STAFF_WRITE'), async (req, res) => {
    const current = await Subscriber.findById(req.params.id, 'status email').lean();
    if (!current) return missing(res);
    const nextStatus = current.status === 'active' ? 'unsubscribed' : 'active';
    const now = new Date();
    const update = nextStatus === 'active'
      ? { $set: { status: 'active', consentAt: now, unsubscribedAt: null } }
      : { $set: { status: 'unsubscribed', unsubscribedAt: now } };
    await auditable(req, 'subscriber.status.updated', async (session) => {
      await Subscriber.updateOne({ _id: current._id }, update, { session });
      return `${current.email} -> ${nextStatus}`;
    });
    return res.redirect(303, '/admin/subscribers?status=updated');
  });

  router.post('/subscribers/:id/delete', subscriberAccess, guard('STAFF_WRITE'), async (req, res) => {
    const deleted = await auditable(req, 'subscriber.deleted', async (session) => {
      await Job.deleteMany({ subscriber: req.params.id }, { session });
      const result = await Subscriber.deleteOne({ _id: req.params.id }, { session });
      return result.deletedCount ? req.params.id : null;
    });
    if (!deleted) return missing(res);
    return res.redirect(303, '/admin/subscribers?status=deleted');
  });
}

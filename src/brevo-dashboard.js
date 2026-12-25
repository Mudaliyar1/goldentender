import { Job } from './db.js';

const caches = new WeakMap();
export const clearBrevoCache = config => caches.delete(config);
const purposes = {
  'email-change-code': 'Email change verification code',
  'verification-code': 'Email verification code', verification: 'Email verification', recovery: 'Password reset',
  'client-welcome': 'Client account welcome', 'subscriber-welcome': 'Subscription welcome',
  'subscriber-digest': 'Tender digest', 'subscriber-broadcast': 'Subscriber announcement', alert: 'Saved tender alert',
};
export const brevoEvents = ['requests', 'delivered', 'opened', 'clicks', 'hardBounces', 'softBounces', 'bounces', 'blocked', 'deferred', 'invalid', 'spam', 'unsubscribed', 'error', 'loadedByProxy'];
export const validBrevoDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export const validBrevoRange = (from, to) => validBrevoDate(from) && validBrevoDate(to) && from <= to
  && Date.parse(to) - Date.parse(from) <= 89 * 86400000 && to <= new Date().toISOString().slice(0, 10);

export function brevoFilters(query = {}) {
  const days = ['1', '7', '30', '90'].includes(query.days) ? Number(query.days) : 7;
  const email = typeof query.email === 'string' ? query.email.trim().slice(0, 254) : '';
  const messageId = typeof query.messageId === 'string' ? query.messageId.trim().slice(0, 300) : '';
  const event = brevoEvents.includes(query.event) ? query.event : '';
  const from = typeof query.from === 'string' ? query.from : '', to = typeof query.to === 'string' ? query.to : '';
  const error = (from || to) && !validBrevoRange(from, to) ? 'Choose a valid date range of up to 90 days, ending today or earlier.'
    : email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? 'Enter a valid recipient email.' : '';
  return { days, email, messageId, event, from: error ? '' : from, to: error ? '' : to, error };
}

export function emailPlanBalances(account) {
  return (Array.isArray(account?.plan) ? account.plan : []).filter(plan => plan && plan.creditsType === 'sendLimit'
    && typeof plan.type === 'string' && plan.type.toLowerCase() !== 'sms' && plan.credits != null
    && Number.isFinite(Number(plan.credits)) && Number(plan.credits) >= 0)
    .map(plan => ({ type: plan.type, credits: Number(plan.credits), endDate: plan.endDate || null }));
}

async function requestBrevo(key, path, fetcher) {
  const response = await fetcher('https://api.brevo.com/v3/' + path, {
    headers: { 'api-key': key, accept: 'application/json' }, signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Brevo request failed');
  return response.json();
}

function cached(config, key, ttl, load) {
  let entries = caches.get(config);
  if (!entries) { entries = new Map(); caches.set(config, entries); }
  const prior = entries.get(key);
  if (prior && prior.until > Date.now()) return prior.promise;
  if (entries.size >= 40) entries.delete(entries.keys().next().value);
  const promise = Promise.resolve().then(load).catch(error => { entries.delete(key); throw error; });
  entries.set(key, { until: Date.now() + ttl, promise });
  return promise;
}

const number = value => value != null && Number.isFinite(Number(value)) ? Number(value) : null;
const idVariants = id => [id, id.replace(/^<|>$/g, ''), '<' + id.replace(/^<|>$/g, '') + '>'];

export async function readBrevoMessage(config, messageId, eventDate = '', fetcher = fetch) {
  if (!config.brevoKey || typeof messageId !== 'string' || !messageId || messageId.length > 300 || /[\r\n]/.test(messageId)) return null;
  try {
    let dates = '';
    if (typeof eventDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(eventDate) && Number.isFinite(Date.parse(eventDate))) {
      const start = new Date(Date.parse(eventDate) - 27 * 86400000).toISOString().slice(0, 10);
      dates = '&startDate=' + start + '&endDate=' + eventDate;
    }
    const result = await requestBrevo(config.brevoKey, 'smtp/emails?messageId=' + encodeURIComponent(messageId) + '&limit=1' + dates, fetcher);
    const item = result.transactionalEmails?.[0];
    return item ? { email: item.email, subject: item.subject, date: item.date } : null;
  } catch { return null; }
}

export async function readBrevoDashboard(config, { days = 7, page = 1, email = '', messageId = '', event = '', from = '', to = '' } = {}, fetcher = fetch) {
  const checkedAt = new Date();
  if (!config.brevoKey) return { configured: false, checkedAt };
  const size = 25;
  const params = new URLSearchParams({ limit: String(size + 1), offset: String((page - 1) * size), sort: 'desc',
    ...(validBrevoRange(from, to) ? { startDate: from, endDate: to } : { days: String(days) }),
    ...(email ? { email } : {}), ...(messageId ? { messageId } : {}), ...(brevoEvents.includes(event) ? { event } : {}) });
  const [account, today, activity] = await Promise.allSettled([
    cached(config, 'account', 60000, () => requestBrevo(config.brevoKey, 'account', fetcher)),
    cached(config, 'today', 60000, () => requestBrevo(config.brevoKey, 'smtp/statistics/aggregatedReport?days=1', fetcher)),
    cached(config, 'events:' + params, 20000, () => requestBrevo(config.brevoKey, 'smtp/statistics/events?' + params, fetcher)),
  ]);
  const report = today.status === 'fulfilled' ? today.value : null;
  const events = activity.status === 'fulfilled' && Array.isArray(activity.value.events) ? activity.value.events : null;
  const visible = (events || []).slice(0, size);
  const ids = [...new Set(visible.map(event => event.messageId).filter(id => typeof id === 'string' && id.length < 300))];
  const jobs = ids.length ? await Job.find({ channel: 'brevo', providerId: { $in: ids.flatMap(idVariants) } }, 'providerId mailSubject kind').lean() : [];
  const byId = new Map(jobs.flatMap(job => idVariants(job.providerId).map(id => [id, job])));
  return {
    configured: true, checkedAt,
    plans: account.status === 'fulfilled' ? emailPlanBalances(account.value) : null,
    today: report ? { requests: number(report.requests), delivered: number(report.delivered),
      bounces: number(report.hardBounces) == null || number(report.softBounces) == null ? null : Number(report.hardBounces) + Number(report.softBounces),
      blocked: number(report.blocked) } : null,
    eventsAvailable: events !== null, hasNext: Boolean(events && events.length > size),
    events: visible.map(event => {
      const job = typeof event.messageId === 'string' ? byId.get(event.messageId) : null;
      return { date: event.date, email: event.email, event: event.event, messageId: event.messageId,
        dateKey: typeof event.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(event.date) ? event.date.slice(0, 10) : '',
        purpose: job?.mailSubject || purposes[job?.kind] || event.subject || event.tag || 'Purpose unavailable' };
    }),
  };
}

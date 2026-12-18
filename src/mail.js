import { mkdir, writeFile } from 'node:fs/promises';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { Job, SavedSearch, Tender, User } from './db.js';
import { digest, equalText, hashPassword, seal, token, unseal, unsubscribeSignature } from './security.js';
import { publicNotice, publicTender, readFilters, tenderQuery } from './tenders.js';
import { readSite } from './site-settings.js';

const min = 60_000;
const maxAttempts = 5;
export const verificationMinutes = 15;
const accountPriority = 10;
const codeKind = 'verification-code';
const clientWelcome = 'client-welcome';
const codeHash = (config, challenge, code) => createHmac('sha256', config.sessionSecret)
  .update(`verify-email:${challenge}:${code}`).digest('hex');

export async function queueVerificationCode(userId, config, session) {
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const challenge = token();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + verificationMinutes * min);
  const verificationCode = { challenge, hash: codeHash(config, challenge, code), attempts: 0, expiresAt, issuedAt: now };
  const queue = async (transaction) => {
    const updated = await User.updateOne({
      _id: userId, role: 'user', verifiedAt: null, suspendedAt: null, 'staffInvite.expiresAt': null,
      $or: [{ 'verificationCode.issuedAt': { $exists: false } }, { 'verificationCode.issuedAt': { $lte: new Date(now.getTime() - min) } }],
    }, { $set: { verificationCode }, $unset: { verification: '' } }, { session: transaction });
    if (!updated.modifiedCount) return;
    await Job.create([{
      key: `${codeKind}:${challenge}`, kind: codeKind, user: userId,
      payload: seal(code, config.sessionSecret, 'mail-token'), nextAt: now, expiresAt, priority: accountPriority, channel: config.mailTransport,
    }], { session: transaction });
  };
  if (session) await queue(session);
  else await mongoose.connection.transaction(queue);
}

export async function verifyEmailCode({ email, code, password }, config) {
  const user = await User.findOne({ email, role: 'user', verifiedAt: null,
    suspendedAt: null, 'staffInvite.expiresAt': null }, 'verificationCode').lean();
  const current = user?.verificationCode;
  if (!current?.challenge || current.expiresAt <= new Date() || current.attempts >= maxAttempts) return false;
  const filter = { _id: user._id, verifiedAt: null, suspendedAt: null, 'verificationCode.challenge': current.challenge,
    'verificationCode.expiresAt': { $gt: new Date() }, 'verificationCode.attempts': { $lt: maxAttempts } };
  if (!equalText(codeHash(config, current.challenge, code), current.hash)) {
    await User.updateOne(filter, { $inc: { 'verificationCode.attempts': 1 } });
    return false;
  }
  const passwordHash = await hashPassword(password);
  filter['verificationCode.expiresAt'] = { $gt: new Date() };
  return Boolean((await User.updateOne(filter, { $set: { verifiedAt: new Date(), passwordHash },
    $unset: { verificationCode: '', verification: '' } })).modifiedCount);
}

export async function queueAccountEmail(user, kind, config) {
  const value = token();
  const expiresAt = new Date(Date.now() + (kind === 'verification' ? 24 * 60 : 45) * min);
  const hash = digest(value);
  await mongoose.connection.transaction(async (session) => {
    const updated = await User.updateOne({
      _id: user._id, suspendedAt: null, ...(kind === 'verification' ? { verifiedAt: null } : { verifiedAt: { $ne: null } }),
      $or: [{ [`${kind}.issuedAt`]: { $exists: false } }, { [`${kind}.issuedAt`]: { $lt: new Date(Date.now() - min) } }],
    }, { $set: { [kind]: { hash, expiresAt, issuedAt: new Date() } } }, { session });
    if (!updated.modifiedCount) return;
    await Job.create([{
      key: `${kind}:${hash}`, kind, user: user._id, payload: seal(value, config.sessionSecret, 'mail-token'),
      nextAt: new Date(), expiresAt, priority: accountPriority, channel: config.mailTransport,
    }], { session });
  });
}

export async function queueClientWelcome(client, password, config, session) {
  const now = new Date();
  await Job.create([{
    key: `${clientWelcome}:${client._id}:${client.sessionVersion}`, kind: clientWelcome, user: client._id,
    payload: seal(password, config.sessionSecret, 'mail-token'), nextAt: now,
    expiresAt: new Date(now.getTime() + 7 * 24 * 60 * min), priority: accountPriority, channel: config.mailTransport,
  }], { session });
}

export async function findAlertMatches(config, now = new Date()) {
  const cutoff = new Date(now.getTime() - 7 * 24 * 60 * min);
  const cursor = SavedSearch.find({}, 'owner filters').lean().cursor();
  for await (const saved of cursor) {
    if (!await User.exists({ _id: saved.owner, alerts: true, verifiedAt: { $ne: null }, suspendedAt: null })) continue;
    const criteria = tenderQuery(readFilters(saved.filters || {}), config.searchMode);
    if (criteria.status && criteria.status !== 'open') continue;
    const matches = Tender.find({ ...criteria, status: 'open', demo: false,
      publishedAt: { $gte: cutoff }, $and: [{ $or: [{ closingDay: null }, { closingDay: { $gte: dayInIndia(now) } }] }],
    }, '_id').sort({ publishedAt: -1 }).maxTimeMS(5000).lean().cursor();
    for await (const notice of matches) {
      const key = `alert:${saved.owner}:${notice._id}`;
      try {
        await Job.updateOne({ key }, { $setOnInsert: {
          key, kind: 'alert', user: saved.owner, tender: notice._id, nextAt: now, status: 'queued', channel: config.mailTransport,
        } }, { upsert: true });
      } catch (error) { if (error.code !== 11000) throw error; }
    }
  }
}

export const dayInIndia = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata',
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

async function messageFor(job, config) {
  const user = await User.findOne({ _id: job.user, suspendedAt: null }, 'email verifiedAt alerts verification verificationCode recovery sessionVersion').lean();
  if (!user) return null;
  if (job.kind === 'alert') {
    if (!user.verifiedAt || !user.alerts) return null;
    const notice = await Tender.findOne({ ...publicTender, _id: job.tender, status: 'open', demo: false,
      $or: [{ closingDay: null }, { closingDay: { $gte: dayInIndia(new Date()) } }],
    }, 'title slug reference referenceHistory publicReference').lean();
    if (!notice) return null;
    const searches = await SavedSearch.find({ owner: user._id }, 'filters').lean();
    let eligible = false;
    for (const saved of searches) {
      if (await Tender.exists({ ...tenderQuery(readFilters(saved.filters || {}), config.searchMode), _id: notice._id })) {
        eligible = true;
        break;
      }
    }
    if (!eligible) return null;
    const unsubscribe = `${config.origin}/unsubscribe/${user._id}/${unsubscribeSignature(user._id, config.sessionSecret)}`;
    const visible = publicNotice(notice);
    return { to: user.email, subject: `Tender alert: ${visible.title}`,
      text: `${visible.title}\n${config.origin}/tenders/${visible.slug}\n\nUnsubscribe: ${unsubscribe}`,
      headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
  }
  const value = unseal(job.payload, config.sessionSecret, 'mail-token');
  if (job.kind === clientWelcome) {
    if (!user.verifiedAt || job.expiresAt <= new Date() || job.key !== `${clientWelcome}:${user._id}:${user.sessionVersion}`) return null;
    const { siteName } = await readSite();
    return { to: user.email, subject: `Your ${siteName} client account`,
      text: `Your account is ready.\n\nSign in: ${config.origin}/login\nEmail: ${user.email}\nInitial password: ${value}\n\nUse Forgot password on the sign-in page to choose a new password.` };
  }
  if (job.kind === codeKind) {
    const current = user.verificationCode;
    if (user.verifiedAt || !current?.challenge || job.key !== `${codeKind}:${current.challenge}`
      || current.expiresAt <= new Date() || current.attempts >= maxAttempts
      || !equalText(codeHash(config, current.challenge, value), current.hash)) return null;
    const { siteName } = await readSite();
    return { to: user.email, subject: `Your ${siteName} verification code`,
      text: `Your verification code is: ${value}\n\nIt expires ${verificationMinutes} minutes after you request it. Enter it on the ${siteName} verification page. If you did not request it, you can ignore this email.` };
  }
  const current = user[job.kind];
  if (current?.hash !== digest(value) || current.expiresAt <= new Date()) return null;
  const verification = job.kind === 'verification';
  const { siteName } = await readSite();
  return { to: user.email, subject: verification ? `Verify your ${siteName} email` : `Reset your ${siteName} password`,
    text: `Open this link to ${verification ? 'verify your email' : 'reset your password'}:\n`
      + `${config.origin}/${verification ? 'verify' : 'reset'}/${value}\n\nIf you did not request this, you can ignore this email.` };
}

export async function sendMail(message, job, config) {
  if (config.mailTransport === 'local') {
    await mkdir('var/mail', { recursive: true });
    await writeFile(`var/mail/${job._id}.json`, JSON.stringify(message, null, 2), { mode: 0o600 });
    return 'local';
  }
  const hex = digest(String(job._id));
  const idempotencyKey = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', signal: AbortSignal.timeout(12_000),
    headers: { 'api-key': config.brevoKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { email: config.senderEmail, name: config.senderName },
      to: [{ email: message.to }], subject: message.subject, textContent: message.text,
      headers: { ...message.headers, idempotencyKey } }),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    if (result?.code === 'duplicate_parameter' && /idempotency/i.test(result.message || '')) return 'idempotent-replay';
    const error = new Error('Mail provider rejected the request.');
    error.outcome = `provider-${response.status}`;
    error.permanent = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status);
    throw error;
  }
  const data = await response.json();
  return typeof data.messageId === 'string' ? data.messageId.slice(0, 240) : 'accepted';
}

export async function processMail(config, transport = sendMail) {
  const now = new Date();
  await Job.updateMany({ $or: [
    { status: 'sending', leaseUntil: { $lte: now }, attempts: { $gte: maxAttempts } },
    { status: { $in: ['queued', 'sending'] }, firstAttemptAt: { $lte: new Date(now.getTime() - 28 * min) } },
  ] }, { $set: { status: 'failed', outcome: 'retry-window-ended' }, $unset: { leaseUntil: '', leaseId: '', payload: '' } });
  const leaseId = randomUUID();
  const channel = config.mailTransport === 'local' ? { $in: ['local', null] } : config.mailTransport;
  const job = await Job.findOneAndUpdate({ channel, attempts: { $lt: maxAttempts }, $or: [
    { status: 'queued', nextAt: { $lte: now } }, { status: 'sending', leaseUntil: { $lte: now } },
  ] }, [{ $set: { status: 'sending', leaseId, leaseUntil: new Date(now.getTime() + min),
    firstAttemptAt: { $ifNull: ['$firstAttemptAt', now] }, attempts: { $add: ['$attempts', 1] },
  } }], { sort: { priority: -1, nextAt: 1 }, returnDocument: 'after', updatePipeline: true }).lean();
  if (!job) return false;
  let result;
  try {
    const message = await messageFor(job, config);
    result = message ? { status: 'sent', outcome: 'accepted', providerId: await transport(message, job, config) }
      : { status: 'skipped', outcome: 'ineligible' };
  } catch (error) {
    const retry = !error.permanent && job.attempts < maxAttempts;
    result = { status: retry ? 'queued' : 'failed', outcome: error.outcome || 'delivery-error' };
    if (retry) result.nextAt = new Date(Date.now() + 2 ** (job.attempts - 1) * min);
  }
  const unset = { leaseUntil: '', leaseId: '' };
  if (result.status !== 'queued') unset.payload = '';
  await Job.updateOne({ _id: job._id, leaseId }, { $set: result, $unset: unset });
  return true;
}

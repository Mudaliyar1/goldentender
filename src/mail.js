import { mkdir, writeFile } from 'node:fs/promises';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { Job, SavedSearch, Subscriber, Tender, User } from './db.js';
import { digest, equalText, hashPassword, seal, token, unseal, unsubscribeSignature } from './security.js';
import { publicNotice, publicScope, readFilters, tenderQuery } from './tenders.js';
import { readSite } from './site-settings.js';

const min = 60_000;
const maxAttempts = 5;
export const verificationMinutes = 15;
const accountPriority = 10;
const codeKind = 'verification-code';
const emailChangeCodeKind = 'email-change-code';
const emailChangeWelcomeKind = 'email-change-welcome';
const emailChangeAlertKind = 'email-change-alert';
const clientWelcome = 'client-welcome';
const subscriberWelcome = 'subscriber-welcome';
const subscriberDigest = 'subscriber-digest';
const subscriberBroadcast = 'subscriber-broadcast';
const unsubscribeRequest = 'unsubscribe-request';

export async function queueUnsubscribeRequest(email, config, linkOrigin = config.origin) {
  const [subscriber, user] = await Promise.all([
    Subscriber.findOne({ email, status: 'active' }, '_id').lean(),
    User.findOne({ email, alerts: true, suspendedAt: null }, '_id').lean(),
  ]);
  if (!subscriber && !user) return;
  const bucket = Math.floor(Date.now() / (15 * min));
  const key = `${unsubscribeRequest}:${digest(email)}:${bucket}`;
  try {
    await Job.updateOne({ key }, { $setOnInsert: {
      key, kind: unsubscribeRequest, ...(subscriber ? { subscriber: subscriber._id } : {}), ...(user ? { user: user._id } : {}),
      payload: seal(email, config.sessionSecret, 'mail-token'), linkOrigin, nextAt: new Date(), expiresAt: new Date(Date.now() + 24 * 60 * min), priority: accountPriority, channel: config.mailTransport,
    } }, { upsert: true });
  } catch (error) { if (error.code !== 11000) throw error; }
}
const codeHash = (config, challenge, code) => createHmac('sha256', config.sessionSecret)
  .update(`verify-email:${challenge}:${code}`).digest('hex');
const emailChangeCodeHash = (config, challenge, code) => createHmac('sha256', config.sessionSecret)
  .update(`change-email:${challenge}:${code}`).digest('hex');

export async function queueEmailChangeCode(user, pendingEmail, config) {
  const now = new Date();
  const challenge = token();
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const expiresAt = new Date(now.getTime() + verificationMinutes * min);
  return mongoose.connection.transaction(async session => {
    const updated = await User.updateOne({ _id: user._id, email: user.email, role: 'user', verifiedAt: { $ne: null }, suspendedAt: null,
      'emailChange.status': { $ne: 'completed' },
      $or: [{ 'emailChange.issuedAt': { $exists: false } }, { 'emailChange.issuedAt': { $lte: new Date(now.getTime() - min) } }] },
    { $set: { emailChange: { pendingEmail, challenge, hash: emailChangeCodeHash(config, challenge, code), attempts: 0, expiresAt, issuedAt: now } } }, { session });
    if (!updated.modifiedCount) return false;
    const [job] = await Job.create([{ key: `${emailChangeCodeKind}:${challenge}`, kind: emailChangeCodeKind, user: user._id,
      payload: seal(code, config.sessionSecret, 'mail-token'), nextAt: now, expiresAt, priority: accountPriority, channel: config.mailTransport }], { session });
    return { jobId: String(job._id) };
  });
}

export async function confirmEmailChange(user, code, config) {
  const current = await User.findOne({ _id: user._id, email: user.email, role: 'user', verifiedAt: { $ne: null }, suspendedAt: null }, 'emailChange').lean();
  const change = current?.emailChange;
  if (!change?.challenge || change.expiresAt <= new Date() || change.attempts >= maxAttempts) return { error: 'That code has expired. Request a new code and try again.' };
  const filter = { _id: user._id, email: user.email, role: 'user', suspendedAt: null, 'emailChange.challenge': change.challenge,
    'emailChange.status': { $ne: 'completed' }, 'emailChange.expiresAt': { $gt: new Date() }, 'emailChange.attempts': { $lt: maxAttempts } };
  if (!equalText(emailChangeCodeHash(config, change.challenge, code), change.hash)) {
    await User.updateOne(filter, { $inc: { 'emailChange.attempts': 1 } });
    return { error: 'The verification code is incorrect or expired.' };
  }
  if (await User.exists({ email: change.pendingEmail, _id: { $ne: user._id } })) return { error: 'That email address is already linked to an account.' };
  const oldEmail = user.email;
  const newEmail = change.pendingEmail;
  try {
    const updated = await User.updateOne(filter, { $set: { email: newEmail,
      'emailChange.status': 'completed', 'emailChange.oldEmail': oldEmail, 'emailChange.newEmail': newEmail,
      'emailChange.completedAt': new Date() }, $inc: { sessionVersion: 1 } });
    if (!updated.modifiedCount) return { error: 'This email change expired. Request a fresh code.' };
    // Keep a small outbox on the account until both durable email jobs exist.
    // The mail worker retries this after restarts or temporary database errors.
    await queueEmailChangeNotifications(user._id, change.challenge, oldEmail, newEmail, config)
      .catch(error => console.error('Email change notification queue failed', { type: error.name, code: error.code }));
    return { email: newEmail };
  } catch (error) {
    if (error.code === 11000) return { error: 'That email address is already linked to an account.' };
    throw error;
  }
}

async function queueEmailChangeNotifications(userId, challenge, oldEmail, newEmail, config) {
  const now = new Date();
  const common = { user: userId, nextAt: now, expiresAt: new Date(now.getTime() + 30 * 24 * 60 * min),
    priority: accountPriority, channel: config.mailTransport, status: 'queued' };
  const jobs = [
    { ...common, key: `${emailChangeWelcomeKind}:${userId}:${challenge}`, kind: emailChangeWelcomeKind,
      payload: seal(JSON.stringify({ to: newEmail }), config.sessionSecret, 'mail-token') },
    { ...common, key: `${emailChangeAlertKind}:${userId}:${challenge}`, kind: emailChangeAlertKind,
      payload: seal(JSON.stringify({ to: oldEmail, newEmail }), config.sessionSecret, 'mail-token') },
  ];
  for (const job of jobs) {
    try { await Job.updateOne({ key: job.key }, { $setOnInsert: job }, { upsert: true }); }
    catch (error) { if (error.code !== 11000 || !await Job.exists({ key: job.key })) throw error; }
  }
  await User.updateOne({ _id: userId, email: newEmail, 'emailChange.challenge': challenge, 'emailChange.status': 'completed' },
    { $unset: { emailChange: '' } });
}

export async function queuePendingEmailChangeNotifications(config) {
  const pending = await User.find({ 'emailChange.status': 'completed' }, 'email emailChange').limit(20).lean();
  for (const account of pending) {
    const change = account.emailChange;
    if (account.email !== change?.newEmail || !change.oldEmail || !change.challenge) continue;
    await queueEmailChangeNotifications(account._id, change.challenge, change.oldEmail, change.newEmail, config);
  }
}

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

export async function queueAccountEmail(user, kind, config, linkOrigin = config.origin) {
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
      key: `${kind}:${hash}`, kind, user: user._id, payload: seal(value, config.sessionSecret, 'mail-token'), linkOrigin,
      nextAt: new Date(), expiresAt, priority: accountPriority, channel: config.mailTransport,
    }], { session });
  });
}

export async function queueClientWelcome(client, password, config, session, linkOrigin = config.origin) {
  const now = new Date();
  await Job.create([{
    key: `${clientWelcome}:${client._id}:${client.sessionVersion}`, kind: clientWelcome, user: client._id,
    payload: seal(password, config.sessionSecret, 'mail-token'), linkOrigin, nextAt: now,
    expiresAt: new Date(now.getTime() + 7 * 24 * 60 * min), priority: accountPriority, channel: config.mailTransport,
  }], { session });
}

export async function findAlertMatches(config, now = new Date()) {
  const cutoff = new Date(now.getTime() - 7 * 24 * 60 * min);
  const cursor = SavedSearch.find({}, 'owner filters').lean().cursor();
  for await (const saved of cursor) {
    if (!await User.exists({ _id: saved.owner, alerts: true, verifiedAt: { $ne: null }, suspendedAt: null })) continue;
    const criteria = tenderQuery(readFilters(saved.filters || {}), config.searchMode, now);
    if (criteria.status && criteria.status !== 'open') continue;
    const matches = Tender.find({ ...criteria, status: 'open', demo: false,
      publishedAt: { $gte: cutoff },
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

export async function queueSubscriberWelcome(subscriber, config, now = new Date(), linkOrigin = config.origin) {
  if (!subscriber?._id || subscriber.status !== 'active') return;
  const stamp = subscriber.consentAt ? new Date(subscriber.consentAt).getTime() : now.getTime();
  const key = `${subscriberWelcome}:${subscriber._id}:${stamp}`;
  try {
    await Job.updateOne({ key }, { $setOnInsert: {
      key, kind: subscriberWelcome, subscriber: subscriber._id, linkOrigin, nextAt: now,
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * min), priority: accountPriority, channel: config.mailTransport,
    } }, { upsert: true });
  } catch (error) { if (error.code !== 11000) throw error; }
}

const formatTenderDate = (date) => date ? new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
}).format(date) + ' IST' : 'See tender page';

export async function queueSubscriberDigests(config, now = new Date(), { manual = false, linkOrigin = config.origin } = {}) {
  const scope = { ...publicScope(now), status: 'open', demo: false, deletedAt: null };
  const latest = await Tender.find(scope, 'publishedAt').sort({ publishedAt: -1, _id: -1 }).limit(1).lean();
  if (!latest.length) return 0;
  const latestPublishedAt = latest[0].publishedAt;
  const firstDigestAfter = new Date(now.getTime() - 24 * 60 * min);
  const nextDigestAfter = new Date(now.getTime() - 7 * 24 * 60 * min);
  const query = manual
    ? { status: 'active' }
    : {
      status: 'active',
      $or: [
        { lastDigestAt: null, consentAt: { $lte: firstDigestAfter } },
        { lastDigestAt: { $exists: false }, consentAt: { $lte: firstDigestAfter } },
        { lastDigestAt: { $lte: nextDigestAfter } },
      ],
    };
  const cursor = Subscriber.find(query, '_id consentAt lastDigestAt').lean().cursor();
  let queued = 0;
  const bucket = manual ? `${dayInIndia(now)}:${now.getTime()}` : dayInIndia(now);
  for await (const sub of cursor) {
    const since = sub.lastDigestAt || sub.consentAt;
    if (!manual && since && latestPublishedAt && latestPublishedAt <= since) continue;
    const key = `${subscriberDigest}:${sub._id}:${bucket}`;
    try {
      const res = await Job.updateOne({ key }, { $setOnInsert: {
        key, kind: subscriberDigest, subscriber: sub._id, linkOrigin, nextAt: now,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * min), priority: accountPriority, channel: config.mailTransport,
      } }, { upsert: true });
      if (res.upsertedCount) {
        await Subscriber.updateOne({ _id: sub._id }, { $set: { lastDigestAt: now } });
        queued += 1;
      }
    } catch (error) { if (error.code !== 11000) throw error; }
  }
  return queued;
}

export async function queueSubscriberBroadcast({ subject, body }, config, now = new Date(), linkOrigin = config.origin) {
  const subscribers = await Subscriber.find({ status: 'active' }, '_id').lean();
  if (!subscribers.length) return 0;
  const payload = seal(JSON.stringify({ subject, body }), config.sessionSecret, 'mail-token');
  const stamp = now.getTime();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * min);
  const docs = subscribers.map((sub) => ({
    key: `${subscriberBroadcast}:${sub._id}:${stamp}`,
    kind: subscriberBroadcast,
    subscriber: sub._id,
    payload,
    linkOrigin,
    nextAt: now,
    expiresAt,
    priority: accountPriority,
    channel: config.mailTransport,
  }));
  await Job.insertMany(docs, { ordered: false }).catch((error) => { if (error.code !== 11000) throw error; });
  return subscribers.length;
}

export async function flushSubscriberMail(config, { limit = 25, maxMs = 8000 } = {}) {
  const deadline = Date.now() + maxMs;
  let processed = 0;
  while (processed < limit && Date.now() < deadline) {
    if (!await processMail(config)) break;
    processed += 1;
  }
  return processed;
}

export const dayInIndia = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata',
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

async function messageFor(job, config) {
  if (job.kind === unsubscribeRequest) {
    const email = unseal(job.payload, config.sessionSecret, 'mail-token');
    const subscriber = job.subscriber && await Subscriber.findOne({ _id: job.subscriber, email, status: 'active' }, 'email').lean();
    const user = job.user && await User.findOne({ _id: job.user, email, alerts: true, suspendedAt: null }, 'email').lean();
    const recipient = subscriber || user;
    if (!recipient) return null;
    const base = job.linkOrigin || config.origin;
    const links = [];
    if (subscriber) links.push(`Website updates: ${base}/unsubscribe/subscriber/${subscriber._id}/${unsubscribeSignature(`subscriber:${subscriber._id}`, config.sessionSecret)}`);
    if (user) links.push(`Account alerts: ${base}/unsubscribe/${user._id}/${unsubscribeSignature(user._id, config.sessionSecret)}`);
    const { siteName } = await readSite();
    return { to: recipient.email, subject: `Unsubscribe from ${siteName} tender emails`,
      text: `To stop receiving ${siteName} tender emails, open the relevant link and confirm:\n${links.join('\n\n')}\n\nIf you did not request this, you can ignore this message.` };
  }
  if ([subscriberWelcome, subscriberDigest, subscriberBroadcast].includes(job.kind)) {
    const sub = await Subscriber.findOne({ _id: job.subscriber, status: 'active' }, 'email').lean();
    if (!sub) return null;
    const { siteName } = await readSite();
    const baseUrl = job.linkOrigin || config.origin;
    const unsubscribe = `${baseUrl}/unsubscribe/subscriber/${sub._id}/${unsubscribeSignature(`subscriber:${sub._id}`, config.sessionSecret)}`;
    const headers = { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    if (job.kind === subscriberWelcome) {
      return {
        to: sub.email,
        subject: `Subscribed to ${siteName} tender updates`,
        text: `You are subscribed to ${siteName} tender updates.\n\n`
          + `Browse live tenders: ${baseUrl}/tenders\n`
          + `View bid support plans: ${baseUrl}/pricing\n\n`
          + `Unsubscribe anytime: ${unsubscribe}`,
        headers,
      };
    }
    if (job.kind === subscriberDigest) {
      const now = new Date();
      const notices = await Tender.find({ ...publicScope(now), status: 'open', demo: false, deletedAt: null },
        'title slug reference referenceHistory publicReference authority state city closingDate closingAt')
        .sort({ publishedAt: -1, _id: -1 }).limit(6).lean();
      if (!notices.length) return null;
      const lines = notices.map((record, index) => {
        const visible = publicNotice(record);
        const location = [visible.city, visible.state].filter(Boolean).join(', ');
        return `${index + 1}. ${visible.title}\n`
          + `   Ref: ${visible.publicReference || 'See notice'}${visible.authority ? ` · ${visible.authority}` : ''}${location ? ` · ${location}` : ''}\n`
          + `   Closing: ${formatTenderDate(record.closingAt || record.closingDate)}\n`
          + `   ${baseUrl}/tenders/${visible.slug}`;
      });
      return {
        to: sub.email,
        subject: `${siteName} tender digest — latest live opportunities`,
        text: `Here are the latest open tenders on ${siteName}:\n\n${lines.join('\n\n')}\n\n`
          + `Search all tenders: ${baseUrl}/tenders\n\nUnsubscribe: ${unsubscribe}`,
        headers,
      };
    }
    const content = JSON.parse(unseal(job.payload, config.sessionSecret, 'mail-token'));
    return {
      to: sub.email,
      subject: content.subject,
      text: `${content.body}\n\nBrowse tenders: ${baseUrl}/tenders\n\nUnsubscribe: ${unsubscribe}`,
      headers,
    };
  }
  const user = await User.findOne({ _id: job.user, suspendedAt: null }, 'email verifiedAt alerts verification verificationCode emailChange recovery sessionVersion').lean();
  if (!user) return null;
  if (job.kind === emailChangeWelcomeKind || job.kind === emailChangeAlertKind) {
    if (job.expiresAt <= new Date()) return null;
    const details = JSON.parse(unseal(job.payload, config.sessionSecret, 'mail-token'));
    if (job.kind === emailChangeWelcomeKind && user.email !== details.to) return null;
    if (job.kind === emailChangeAlertKind && user.email !== details.newEmail) return null;
    const { siteName } = await readSite();
    const baseUrl = String(config.origin || 'https://goldentender.in').replace(/\/+$/, '');
    return job.kind === emailChangeWelcomeKind
      ? { to: details.to, subject: `Your ${siteName} email address was updated`,
        text: `Welcome to ${siteName}! Your account email address is now ${details.to}.\n\nYou can sign in and manage your account at ${baseUrl}/account, or explore current tenders at ${baseUrl}/tenders.\n\nIf you did not request this change, please contact us right away at ${baseUrl}/contact so we can help secure your account.` }
      : { to: details.to, subject: `Email address changed on your ${siteName} account`,
        text: `The sign-in email address on your ${siteName} account was changed to ${details.newEmail}.\n\nIf you did not request this change, please contact us right away at ${baseUrl}/contact so we can help secure your account.\n\nVisit ${baseUrl} to learn more about ${siteName}.` };
  }
  if (job.kind === 'alert') {
    if (!user.verifiedAt || !user.alerts) return null;
    const notice = await Tender.findOne({ ...publicScope(new Date()), _id: job.tender, status: 'open', demo: false },
      'title slug reference referenceHistory publicReference').lean();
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
  if (job.kind === emailChangeCodeKind) {
    const current = user.emailChange;
    if (!current?.challenge || current.status === 'completed' || job.key !== `${emailChangeCodeKind}:${current.challenge}`
      || current.expiresAt <= new Date() || current.attempts >= maxAttempts
      || !equalText(emailChangeCodeHash(config, current.challenge, value), current.hash)) return null;
    const { siteName } = await readSite();
    return { to: user.email, subject: `Confirm your new ${siteName} email address`,
      text: `Your code to change the email address on your ${siteName} account is ${value}.\n\nIt expires in ${verificationMinutes} minutes. If you did not request this change, ignore this email. Your email address will not change unless this code is confirmed.` };
  }
  if (job.kind === clientWelcome) {
    if (!user.verifiedAt || job.expiresAt <= new Date() || job.key !== `${clientWelcome}:${user._id}:${user.sessionVersion}`) return null;
    const { siteName } = await readSite();
    return { to: user.email, subject: `Your ${siteName} client account`,
      text: `Your account is ready.\n\nSign in: ${job.linkOrigin || config.origin}/login\nEmail: ${user.email}\nInitial password: ${value}\n\nUse Forgot password on the sign-in page to choose a new password.` };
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
      + `${job.linkOrigin || config.origin}/${verification ? 'verify' : 'reset'}/${value}\n\nIf you did not request this, you can ignore this email.` };
}

const authenticatedDomains = new Map();

async function verifyBrevoSenderDomain(config) {
  const domain = config.senderEmail?.split('@')[1]?.toLowerCase();
  const cacheKey = `${domain}:${config.brevoKey}`;
  if (!domain) throw new Error('Brevo sender domain is missing.');
  if ((authenticatedDomains.get(cacheKey) || 0) > Date.now()) return;
  let response;
  try {
    response = await fetch(`https://api.brevo.com/v3/senders/domains/${encodeURIComponent(domain)}`, {
      headers: { 'api-key': config.brevoKey, accept: 'application/json' }, signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw Object.assign(new Error('Brevo domain verification is unavailable.'), { outcome: 'sender-domain-check-unavailable' });
  }
  if (!response.ok) throw Object.assign(new Error('Brevo could not verify the sender domain.'), { outcome: `sender-domain-check-${response.status}` });
  const result = await response.json();
  if (result.verified !== true || result.authenticated !== true) {
    throw Object.assign(new Error('Authenticate the sender domain in Brevo before sending.'), { outcome: 'sender-domain-not-authenticated' });
  }
  authenticatedDomains.set(cacheKey, Date.now() + 5 * min);
}

export async function sendMail(message, job, config) {
  if (config.mailTransport === 'local') {
    await mkdir('var/mail', { recursive: true });
    await writeFile(`var/mail/${job._id}.json`, JSON.stringify(message, null, 2), { mode: 0o600 });
    return 'local';
  }
  await verifyBrevoSenderDomain(config);
  const hex = digest(String(job._id));
  const idempotencyKey = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', signal: AbortSignal.timeout(12_000),
    headers: { 'api-key': config.brevoKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { email: config.senderEmail, name: config.senderName },
      replyTo: { email: config.senderEmail, name: config.senderName },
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

export async function processMail(config, transport = sendMail, onlyJobId = '') {
  await queuePendingEmailChangeNotifications(config).catch(error => {
    console.error('Email change notification recovery failed', { type: error.name, code: error.code });
  });
  const now = new Date();
  await Job.updateMany({ $or: [
    { status: 'sending', leaseUntil: { $lte: now }, attempts: { $gte: maxAttempts } },
    { status: { $in: ['queued', 'sending'] }, firstAttemptAt: { $lte: new Date(now.getTime() - 28 * min) } },
  ] }, { $set: { status: 'failed', outcome: 'retry-window-ended' }, $unset: { leaseUntil: '', leaseId: '', payload: '' } });
  const leaseId = randomUUID();
  const channel = config.mailTransport === 'local' ? { $in: ['local', null] } : config.mailTransport;
  const job = await Job.findOneAndUpdate({ channel, attempts: { $lt: maxAttempts }, ...(onlyJobId ? { _id: onlyJobId } : {}), $or: [
    { status: 'queued', nextAt: { $lte: now } }, { status: 'sending', leaseUntil: { $lte: now } },
  ] }, [{ $set: { status: 'sending', leaseId, leaseUntil: new Date(now.getTime() + min),
    firstAttemptAt: { $ifNull: ['$firstAttemptAt', now] }, attempts: { $add: ['$attempts', 1] },
  } }], { sort: { priority: -1, nextAt: 1 }, returnDocument: 'after', updatePipeline: true }).lean();
  if (!job) return false;
  let result;
  try {
    const message = await messageFor(job, config);
    result = message ? { status: 'sent', outcome: 'accepted', providerId: await transport(message, job, config),
      ...(config.mailTransport === 'brevo' ? { mailSubject: message.subject.slice(0, 300) } : {}) }
      : { status: 'skipped', outcome: 'ineligible' };
  } catch (error) {
    const retry = !error.permanent && job.attempts < maxAttempts;
    result = { status: retry ? 'queued' : 'failed', outcome: error.outcome || 'delivery-error' };
    if (retry) result.nextAt = new Date(Date.now() + 2 ** (job.attempts - 1) * min);
    console.error('Mail delivery failed', { jobId: String(job._id), kind: job.kind, outcome: result.outcome });
  }
  const unset = { leaseUntil: '', leaseId: '' };
  if (result.status !== 'queued') unset.payload = '';
  await Job.updateOne({ _id: job._id, leaseId }, { $set: result, $unset: unset });
  return true;
}

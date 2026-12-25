import { Router } from 'express';
import mongoose from 'mongoose';
import { Secret } from 'otpauth';
import { Job, SavedSearch, SavedTender, Subscriber, Tender, User } from './db.js';
import { clean, listFields, publicNotice, publicScope, readFilters } from './tenders.js';
import { authenticatorFilter, equalText, finishSession, mfaUserFields, objectId, requireUser, saveSession, seal, unseal,
  unsubscribeSignature, verifiedAuthenticatorStep, verifyPassword } from './security.js';
import { guard } from './traffic.js';
import { emailField, nameField } from './auth.js';
import { archiveDeletedAccount } from './deleted-accounts.js';
import { confirmEmailChange, processMail, queueEmailChangeCode } from './mail.js';

export function accountRouter(config) {
  const router = Router();
  const visibility = (now = new Date()) => config.production ? { ...publicScope(now), demo: false } : publicScope(now);
  router.use(requireUser);
  const securityPath = '/account/two-factor';
  const emailPath = '/account/email/change';
  const currentAccount = (req) => User.findOne({
    _id: req.user._id, sessionVersion: req.user.sessionVersion, verifiedAt: { $ne: null }, suspendedAt: null,
  }, mfaUserFields + ' +passwordHash').lean();
  const renderMfa = (res, account, action = '', setup = '', error = '', status = 200) =>
    res.status(status).page('account-mfa', {
      title: 'Two-factor authentication', personalEnabled: account.mfaPersonalEnabled === true,
      passwordAccount: Boolean(account.passwordHash), action, setup, error,
    });
  const renderEmailChange = async (res, error = '', status = 200, notice = '', pendingEmail = undefined) => {
    if (pendingEmail === undefined && res.locals.user?._id) {
      const account = await User.findById(res.locals.user._id, 'emailChange').lean();
      pendingEmail = account?.emailChange?.status === 'completed' ? '' : account?.emailChange?.pendingEmail || '';
    }
    return res.status(status).page('account-email-change', { title: 'Change email address', error, notice, pendingEmail: pendingEmail || '' });
  };
  const enrollment = (req, account) => {
    const pending = req.session.personalMfa;
    return pending?.id === String(account._id) && pending.version === account.sessionVersion && pending.until > Date.now() ? pending.secret : '';
  };
  router.get('/two-factor', async (req, res) => {
    const account = await currentAccount(req);
    if (!account) return res.redirect('/login');
    const action = account.mfaPersonalEnabled ? 'disable' : 'enable';
    if (req.query.change !== action) return renderMfa(res, account);
    let setup = '';
    if (action === 'enable' && !account.mfaSecret) {
      setup = enrollment(req, account) || new Secret().base32;
      req.session.personalMfa = { id: String(account._id), version: account.sessionVersion, secret: setup, until: Date.now() + 5 * 60_000 };
      await saveSession(req.session);
    }
    return renderMfa(res, account, action, setup);
  });
  router.post('/two-factor', guard('STAFF_MFA'), async (req, res) => {
    const account = await currentAccount(req);
    if (!account) return res.redirect(303, '/login');
    const action = account.mfaPersonalEnabled ? 'disable' : 'enable';
    if (req.body.action !== action) return res.redirect(303, securityPath);
    const setup = !account.mfaSecret ? enrollment(req, account) : '';
    if (!account.mfaSecret && (action !== 'enable' || !setup)) return res.redirect(303, securityPath + '?change=' + action);
    const retry = message => renderMfa(res, account, action, setup, message, 401);
    if (setup) {
      const password = req.body.password;
      if (account.passwordHash) {
        if (typeof password !== 'string' || !password || password.length > 128 || !await verifyPassword(password, account.passwordHash)) {
          return retry('Enter your current account password.');
        }
      } else if (!req.session.authenticatedAt || Date.now() - req.session.authenticatedAt > 5 * 60_000) {
        return retry('Sign out and sign in again before setting up your authenticator.');
      }
    }
    const secret = setup || unseal(account.mfaSecret, config.sessionSecret, 'mfa');
    const step = verifiedAuthenticatorStep(account, secret, req.body.code);
    if (step === null) return retry('Enter a current unused authenticator code. Wait for the next code if needed.');
    const enabled = action === 'enable';
    const update = { $set: { mfaPersonalEnabled: enabled, mfaStep: step }, $inc: { sessionVersion: 1 } };
    if (setup) update.$set.mfaSecret = seal(secret, config.sessionSecret, 'mfa');
    if (!enabled && !res.locals.site.mfaRequired) {
      update.$unset = { mfaSecret: '' };
      update.$set.mfaStep = -1;
    }
    if (!(await User.updateOne(authenticatorFilter(account, step), update)).modifiedCount) return retry('Your account changed. Try again with a new code.');
    await finishSession(req, { ...account, sessionVersion: account.sessionVersion + 1 }, enabled || res.locals.site.mfaRequired);
    return res.redirect(303, securityPath);
  });
  router.get('/email/change', async (req, res) => {
    if (req.user.role !== 'user') return res.redirect(303, '/account?tab=settings');
    const account = await User.findOne({ _id: req.user._id, sessionVersion: req.user.sessionVersion, role: 'user', verifiedAt: { $ne: null }, suspendedAt: null }, 'emailChange').lean();
    if (!account) return res.redirect(303, '/login');
    res.locals.user = { ...req.user, emailChange: account.emailChange };
    const sentNotices = {
      sent: 'A verification code was accepted for delivery to your current email address. Check your inbox and spam folder.',
      queued: 'Your verification code is queued for delivery to your current email address. Check your inbox and spam folder shortly.',
      processing: 'Your verification code is still being sent. Check your inbox shortly.',
    };
    return renderEmailChange(res, '', 200, sentNotices[req.query.sent] || '',
      account.emailChange?.status === 'completed' ? '' : account.emailChange?.pendingEmail || '');
  });
  router.post('/email/change/request', guard('ACCOUNT_WRITE'), guard('OTP_IP'), async (req, res) => {
    if (req.user.role !== 'user') return res.redirect(303, '/account?tab=settings');
    const address = emailField.safeParse(req.body.email);
    if (!address.success) return renderEmailChange(res, 'Enter a valid email address.', 422);
    if (address.data === req.user.email.toLowerCase()) return renderEmailChange(res, 'Enter an email address different from your current one.', 422);
    if (await User.exists({ email: address.data, _id: { $ne: req.user._id } })) return renderEmailChange(res, 'That email address is already linked to an account.', 409);
    const queued = await queueEmailChangeCode(req.user, address.data, config);
    if (!queued) {
      const latest = await User.findById(req.user._id, 'emailChange').lean();
      const message = latest?.emailChange?.status === 'completed'
        ? 'Your verified email change is being finalized. Refresh this page in a moment.'
        : 'Wait one minute before requesting another code.';
      return renderEmailChange(res, message, 429, '', latest?.emailChange?.status === 'completed' ? '' : latest?.emailChange?.pendingEmail || '');
    }
    if (config.mailWorker !== 'inline') return res.redirect(303, emailPath + '?sent=queued');
    await processMail(config, undefined, queued.jobId);
    const delivery = await Job.findById(queued.jobId, 'status').lean();
    if (delivery?.status === 'failed' || delivery?.status === 'skipped') {
      return renderEmailChange(res, 'We could not send the verification code. Check your mail settings or try again in one minute.', 503, '', address.data);
    }
    return res.redirect(303, emailPath + (delivery?.status === 'sent' ? '?sent=sent' : '?sent=processing'));
  });
  router.post('/email/change/confirm', guard('ACCOUNT_WRITE'), guard('OTP_IP'), async (req, res) => {
    if (req.user.role !== 'user') return res.redirect(303, '/account?tab=settings');
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) return renderEmailChange(res, 'Enter the six-digit code sent to your current email.', 422);
    const result = await confirmEmailChange(req.user, code, config);
    if (result.error) return renderEmailChange(res, result.error, 422);
    await finishSession(req, { ...req.user, email: result.email, sessionVersion: req.user.sessionVersion + 1 }, Boolean(req.session.mfa));
    return res.redirect(303, '/account?tab=settings&email=changed');
  });
  router.post('/email/change/cancel', guard('ACCOUNT_WRITE'), async (req, res) => {
    if (req.user.role === 'user') await User.updateOne({ _id: req.user._id, sessionVersion: req.user.sessionVersion }, { $unset: { emailChange: '' } });
    return res.redirect(303, '/account?tab=settings');
  });
  const pageNumber = (value) => typeof value === 'string' && /^[1-9]\d{0,2}$/.test(value) ? Math.min(100, Number(value)) : 1;
  router.get('/delete', async (req, res) => {
    const account = await User.findOne({ _id: req.user._id, sessionVersion: req.user.sessionVersion, role: 'user', verifiedAt: { $ne: null }, suspendedAt: null }, '+passwordHash').lean();
    if (!account) return res.redirect(303, '/account');
    return res.page('account-delete', { title: 'Delete your account', error: '', passwordAccount: Boolean(account.passwordHash) });
  });
  router.post('/delete', guard('ACCOUNT_WRITE'), async (req, res) => {
    const account = await User.findOne({ _id: req.user._id, sessionVersion: req.user.sessionVersion, role: 'user', verifiedAt: { $ne: null }, suspendedAt: null }, '+passwordHash').lean();
    if (!account) return res.redirect(303, '/account');
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!account.passwordHash || !password || password.length > 128 || !await verifyPassword(password, account.passwordHash)) {
      return res.status(401).page('account-delete', { title: 'Delete your account', error: account.passwordHash ? 'Your current password is incorrect.' : 'Set a password before deleting your account. Use “Change password” in profile settings first.', passwordAccount: Boolean(account.passwordHash) });
    }
    await mongoose.connection.transaction(async (session) => {
      const latest = await User.findOne({ _id: account._id, sessionVersion: account.sessionVersion, role: 'user', suspendedAt: null }, '+passwordHash').session(session).lean();
      if (!latest || !await verifyPassword(password, latest.passwordHash)) throw Object.assign(new Error('Account changed while deletion was being confirmed.'), { status: 409 });
      await archiveDeletedAccount(latest, latest, 'self', session);
      await SavedTender.deleteMany({ owner: latest._id }, { session });
      await SavedSearch.deleteMany({ owner: latest._id }, { session });
      await User.deleteOne({ _id: latest._id, sessionVersion: latest.sessionVersion, role: 'user' }, { session });
    });
    req.session.destroy((error) => {
      if (error) return res.redirect(303, '/login');
      res.clearCookie('gt.sid');
      return res.redirect(303, '/');
    });
  });
  const accountPageSize = 10;
  router.get('/', async (req, res) => {
    const scope = visibility();
    const expiredIds = await Tender.find({ closingAt: { $lte: new Date() } }, '_id').lean();
    if (expiredIds.length) {
      await SavedTender.deleteMany({ owner: req.user._id, tender: { $in: expiredIds.map((item) => item._id) } });
    }
    const savedPage = pageNumber(req.query.savedPage);
    const searchPage = pageNumber(req.query.searchPage);
    const [saves, savedTotal, searches, searchTotal, passwordAccount] = await Promise.all([
      SavedTender.find({ owner: req.user._id }, 'tender').sort({ createdAt: -1 }).skip((savedPage - 1) * accountPageSize).limit(accountPageSize).lean(),
      SavedTender.countDocuments({ owner: req.user._id }),
      SavedSearch.find({ owner: req.user._id }, 'label filters').sort({ createdAt: -1 }).skip((searchPage - 1) * accountPageSize).limit(accountPageSize).lean(),
      SavedSearch.countDocuments({ owner: req.user._id }),
      User.exists({ _id: req.user._id, passwordHash: { $type: 'string' } }),
    ]);
    const records = await Tender.find({ ...scope, _id: { $in: saves.map((save) => save.tender) } }, listFields).lean();
    const recordsById = new Map(records.map((record) => [String(record._id), publicNotice(record)]));
    const activeSaves = saves.filter((save) => recordsById.has(String(save.tender)))
      .map((save) => ({ id: save._id, record: recordsById.get(String(save.tender)) }));
    const accountUrl = (nextSaved, nextSearch, hash) => {
      const params = new URLSearchParams();
      params.set('tab', hash);
      if (nextSaved > 1) params.set('savedPage', String(nextSaved));
      if (nextSearch > 1) params.set('searchPage', String(nextSearch));
      const query = params.toString();
      return `/account?${query}`;
    };
    const savedPages = Math.max(1, Math.ceil(savedTotal / accountPageSize));
    const searchPages = Math.max(1, Math.ceil(searchTotal / accountPageSize));
    res.page('account', {
      activeTab: ['saved-tenders', 'saved-searches', 'settings'].includes(req.query.tab) ? req.query.tab : 'saved-tenders',
      title: 'Your account', passwordAccount, saves: activeSaves, savedTotal, searchTotal,
      savedPager: savedPages > 1 || savedPage > 1 ? {
        page: savedPage, pages: savedPages,
        previous: savedPage > 1 ? accountUrl(savedPage - 1, searchPage, 'saved-tenders') : '',
        next: savedPage < savedPages ? accountUrl(savedPage + 1, searchPage, 'saved-tenders') : '',
      } : null,
      searchPager: searchPages > 1 || searchPage > 1 ? {
        page: searchPage, pages: searchPages,
        previous: searchPage > 1 ? accountUrl(savedPage, searchPage - 1, 'saved-searches') : '',
        next: searchPage < searchPages ? accountUrl(savedPage, searchPage + 1, 'saved-searches') : '',
      } : null,
      searches: searches.map(({ _id, label, filters }) => ({ _id, label, filters: readFilters(filters || {}) })),
      emailChanged: req.query.email === 'changed',
    });
  });
  router.post('/settings', guard('ACCOUNT_WRITE'), async (req, res) => {
    const name = nameField.safeParse(req.body.name);
    if (!name.success) return res.status(422).page('message', { title: 'Check your name', message: 'Enter a name of 1 to 100 characters.' });
    const alerts = req.body.alerts === 'yes';
    const update = { name: name.data, alerts };
    if (alerts && !req.user.alerts) update.alertsConsentAt = new Date();
    await User.updateOne({ _id: req.user._id, suspendedAt: null }, { $set: update });
    res.redirect(303, '/account?tab=settings');
  });
  router.post('/tenders/save', guard('ACCOUNT_WRITE'), async (req, res) => {
    const slug = clean(req.body.slug, 110);
    const record = await Tender.findOne({ ...visibility(), slug }, '_id').lean();
    if (!record) return res.status(404).page('message', { title: 'Tender unavailable', message: 'This tender is no longer available.' });
    if (await SavedTender.countDocuments({ owner: req.user._id }) < 100) {
      await SavedTender.updateOne({ owner: req.user._id, tender: record._id }, { $setOnInsert: { tender: record._id } }, { upsert: true })
        .catch((error) => { if (error.code !== 11000) throw error; });
    } else if (!await SavedTender.exists({ owner: req.user._id, tender: record._id })) {
      return res.status(422).page('message', { title: 'Saved tender limit reached', message: 'Remove a saved tender before adding another.' });
    }
    res.redirect(303, '/account?tab=saved-tenders');
  });
  router.post('/searches/save', guard('ACCOUNT_WRITE'), async (req, res) => {
    const label = clean(req.body.label, 80);
    const filters = readFilters(req.body);
    if (!label || !Object.keys(filters).length) return res.status(422).page('message', { title: 'Search incomplete', message: 'Name your search and apply a search term or filter.' });
    if (await SavedSearch.countDocuments({ owner: req.user._id }) >= 50) {
      return res.status(422).page('message', { title: 'Saved search limit reached', message: 'Remove a saved search before adding another.' });
    }
    await SavedSearch.create({ owner: req.user._id, label, filters });
    res.redirect(303, '/account?tab=saved-searches');
  });
  for (const [path, Model] of [['tenders', SavedTender], ['searches', SavedSearch]]) {
    router.post(`/${path}/:id/remove`, async (req, res) => {
      if (objectId(req.params.id)) await Model.deleteOne({ _id: req.params.id, owner: req.user._id });
      res.redirect(303, `/account?tab=saved-${path}`);
    });
  }
  return router;
}

export function unsubscribeRouter(config) {
  const router = Router();
  const path = '/unsubscribe/:id/:signature';
  function signed(req, res, next) {
    const { id, signature } = req.params;
    if (!objectId(id) || !equalText(signature, unsubscribeSignature(id, config.sessionSecret))) {
      return res.status(404).page('message', { title: 'Link unavailable', message: 'This unsubscribe link is unavailable.' });
    }
    next();
  }
  router.get(path, signed, (req, res) => res.page('form', { title: 'Unsubscribe from tender alerts',
    action: `/unsubscribe/${req.params.id}/${req.params.signature}`, fields: [], submit: 'Unsubscribe', noCsrf: true }));
  router.post(path, guard('UNSUBSCRIBE'), signed, async (req, res) => {
    await User.updateOne({ _id: req.params.id }, { $set: { alerts: false } });
    res.page('message', { title: 'Tender alerts turned off', message: 'You can re-enable optional alerts in account settings.' });
  });
  const subscriberPath = '/unsubscribe/subscriber/:id/:signature';
  function signedSubscriber(req, res, next) {
    const { id, signature } = req.params;
    if (!objectId(id) || !equalText(signature, unsubscribeSignature(`subscriber:${id}`, config.sessionSecret))) {
      return res.status(404).page('message', { title: 'Link unavailable', message: 'This unsubscribe link is unavailable.' });
    }
    next();
  }
  router.get(subscriberPath, signedSubscriber, (req, res) => res.page('form', {
    title: 'Unsubscribe from website tender updates',
    action: `/unsubscribe/subscriber/${req.params.id}/${req.params.signature}`,
    fields: [],
    submit: 'Unsubscribe',
    noCsrf: true,
  }));
  router.post(subscriberPath, guard('UNSUBSCRIBE'), signedSubscriber, async (req, res) => {
    await Subscriber.updateOne({ _id: req.params.id }, { $set: { status: 'unsubscribed', unsubscribedAt: new Date() } });
    res.page('message', {
      title: 'Unsubscribed from website updates',
      message: 'You will no longer receive website tender digest or announcement emails.',
      link: { href: '/tenders', text: 'Browse tenders' },
    });
  });
  return router;
}

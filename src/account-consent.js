import { createHash } from 'node:crypto';
import { Router } from 'express';
import { Audit, Content, User } from './db.js';
import { consentNotice, defaultTerms } from './consent-copy.js';
import { renderMarkdown } from './markdown.js';
import { auditPayload, requireUser } from './security.js';

export const hasAccountConsent = user => Boolean(user?.accountConsent?.acceptedAt && !user.accountConsent.withdrawnAt);

async function currentNotice() {
  const terms = await Content.findOne({ slug: 'terms', publishedAt: { $ne: null } }, 'title body format').lean();
  const document = {
    termsTitle: terms?.title || 'Terms of use',
    termsBody: terms?.body || defaultTerms,
    termsFormat: terms?.body ? terms.format || 'markdown' : 'markdown',
    noticeSnapshot: JSON.stringify(consentNotice),
  };
  document.version = createHash('sha256').update(JSON.stringify(document)).digest('hex');
  return document;
}

function displayDocument(document) {
  let notice;
  try { notice = JSON.parse(document.noticeSnapshot); } catch { notice = consentNotice; }
  return {
    notice,
    termsTitle: document.termsTitle,
    termsHtml: document.termsFormat === 'text' ? '' : renderMarkdown(document.termsBody),
    termsText: document.termsBody,
    version: document.version,
  };
}

export function clientConsentGate(req, res, next) {
  if (req.user?.role !== 'user' || hasAccountConsent(req.user)) return next();
  if (!/^\/account(?:\/|$)/i.test(req.path) && !/^\/auth\/google\/link(?:\/|$)/i.test(req.path)) return next();
  if (/^\/account\/(?:consent(?:\/(?:review|withdraw))?|delete)\/?$/i.test(req.path)) return next();
  if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(303, '/account/consent');
  return res.status(403).page('message', { title: 'Account consent required', message: 'Review the account notice before using account features.',
    link: { href: '/account/consent', text: 'Review consent' } });
}

export function consentRouter() {
  const router = Router();
  router.use('/account/consent', requireUser, (req, res, next) => req.user.role === 'user' ? next()
    : res.status(403).page('message', { title: 'Access denied', message: 'This page is for client accounts.' }));
  const render = (res, document, options = {}, status = 200) => res.status(status).page('account-consent', {
    title: 'Account consent', ...displayDocument(document), review: false, error: '', acceptedAt: null, withdrawnAt: null, ...options,
  });
  router.get('/account/consent', async (req, res) => {
    if (hasAccountConsent(req.user)) return res.redirect('/account/consent/review');
    return render(res, await currentNotice());
  });
  router.post('/account/consent', async (req, res) => {
    if (hasAccountConsent(req.user)) return res.redirect(303, '/account/consent/review');
    const document = await currentNotice();
    if (req.body.version !== document.version) return render(res, document, { error: 'The notice changed. Please review the updated text.' }, 409);
    if (req.body.terms !== 'yes' || req.body.dataConsent !== 'yes') {
      return render(res, document, { error: 'Review and confirm both items to continue.' }, 422);
    }
    const acceptedAt = new Date();
    const updated = await User.updateOne({ _id: req.user._id, role: 'user', suspendedAt: null, sessionVersion: req.user.sessionVersion,
      $or: [{ 'accountConsent.acceptedAt': null }, { 'accountConsent.withdrawnAt': { $ne: null } }] },
    { $set: { accountConsent: { ...document, acceptedAt, withdrawnAt: null } } });
    if (!updated.matchedCount) return res.redirect(303, '/account/consent');
    await Audit.create(auditPayload(req, req.user, 'account.consent.accept', String(req.user._id), document.version)).catch(() => {});
    return res.redirect(303, '/account');
  });
  router.get('/account/consent/review', async (req, res) => {
    const account = await User.findById(req.user._id, 'accountConsent').lean();
    if (!account?.accountConsent?.acceptedAt) return res.redirect('/account/consent');
    return render(res, account.accountConsent, { review: true, acceptedAt: account.accountConsent.acceptedAt,
      withdrawnAt: account.accountConsent.withdrawnAt });
  });
  router.get('/account/consent/withdraw', (req, res) => {
    if (!hasAccountConsent(req.user)) return res.redirect('/account/consent');
    return res.page('consent-withdraw', { title: 'Withdraw account consent' });
  });
  router.post('/account/consent/withdraw', async (req, res) => {
    if (!hasAccountConsent(req.user)) return res.redirect(303, '/account/consent');
    if (req.body.confirm !== 'yes') return res.redirect(303, '/account/consent/withdraw');
    await User.updateOne({ _id: req.user._id, role: 'user', sessionVersion: req.user.sessionVersion },
      { $set: { 'accountConsent.withdrawnAt': new Date(), alerts: false }, $unset: { alertsConsentAt: '' } });
    await Audit.create(auditPayload(req, req.user, 'account.consent.withdraw', String(req.user._id))).catch(() => {});
    return res.redirect(303, '/account/consent/review');
  });
  return router;
}

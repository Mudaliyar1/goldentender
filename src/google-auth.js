import { createHash } from 'node:crypto';
import { Router } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { emailField, signIn } from './auth.js';
import { User } from './db.js';
import { equalText, requireUser, staffProfile, token } from './security.js';
import { guard } from './traffic.js';

const route = '/auth/google';
const lifetime = 10 * 60_000;
const userFields = 'name email role verifiedAt suspendedAt sessionVersion';
const validSubject = (value) => typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value);
const saveSession = (session) => new Promise((resolve, reject) => session.save((error) => error ? reject(error) : resolve()));

export function googleRouter(config, client) {
  const router = Router();
  if (!config.googleClientId) return router;
  const callback = config.origin + route + '/callback';
  const google = client || new OAuth2Client({ clientId: config.googleClientId, clientSecret: config.googleClientSecret, redirectUri: callback });
  const limit = guard('GOOGLE');

  function start(linking) {
    return async (req, res) => {
      const attempt = {
        state: token(), nonce: token(), verifier: token(), expires: Date.now() + lifetime,
        owner: linking ? String(req.user._id) : undefined,
      };
      const url = new URL(google.generateAuthUrl({
        scope: ['openid', 'email', 'profile'], access_type: 'online', prompt: 'select_account', state: attempt.state,
        code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'), code_challenge_method: 'S256',
      }));
      url.searchParams.set('nonce', attempt.nonce);
      req.session.google = attempt;
      await saveSession(req.session);
      res.redirect(303, url.href);
    };
  }
  router.post(route, limit, start(false));
  router.post(route + '/link', requireUser, limit, start(true));

  router.get(route + '/callback', guard('GOOGLE_CALLBACK'), async (req, res) => {
    const attempt = req.session.google;
    const failure = (message, status = 400) => res.status(status).page('message', {
      title: 'Google sign-in could not finish', message,
      link: { href: attempt?.owner ? '/account#settings' : '/login', text: attempt?.owner ? 'Back to account settings' : 'Back to sign in' },
    });
    if (!attempt || !equalText(attempt.state, req.query.state)) return failure(`Start again from ${res.locals.site.siteName} to continue.`);
    delete req.session.google;
    await saveSession(req.session);
    const code = req.query.code;
    if (attempt.expires < Date.now() || typeof code !== 'string' || !code.length || code.length > 4096 || req.query.error) {
      return failure('Start a new Google sign-in to continue.');
    }
    if (attempt.owner && attempt.owner !== String(req.user?._id)) return failure('Sign in to your website account and try linking again.');
    let identity;
    try {
      const result = await google.getToken({ code, codeVerifier: attempt.verifier, redirect_uri: callback });
      if (!result.tokens.id_token) return failure('Google did not return a valid identity. Try again.');
      const ticket = await google.verifyIdToken({ idToken: result.tokens.id_token, audience: config.googleClientId });
      identity = ticket.getPayload();
    } catch {
      return failure('Google did not verify this sign-in. Start a new sign-in to try again.');
    }
    const email = emailField.safeParse(identity?.email);
    if (!email.success || identity.email_verified !== true || !validSubject(identity.sub) || !equalText(attempt.nonce, identity.nonce)) {
      return failure('Use a Google account with a verified email address and try again.');
    }
    const subject = identity.sub;
    if (attempt.owner) {
      if (req.user.email !== email.data) return failure('Choose the Google account that uses the same email address as your website account.', 409);
      try {
        const updated = await User.updateOne({
          _id: attempt.owner, email: email.data, suspendedAt: null, sessionVersion: req.user.sessionVersion,
          $or: [{ googleSubject: null }, { googleSubject: subject }],
        }, { $set: { googleSubject: subject } });
        if (!updated.matchedCount) return failure('This website account already has Google sign-in connected.', 409);
      } catch (error) {
        if (error.code === 11000) return failure('This Google account is already linked to another account.', 409);
        throw error;
      }
      return res.redirect(303, '/account#settings');
    }

    let user = await User.findOne({ googleSubject: subject }, userFields).lean();
    if (res.locals.site.maintenance && !staffProfile(user)) {
      return res.status(503).set('Retry-After', '1800').page('maintenance', {
        title: 'Website maintenance', message: res.locals.site.maintenanceMessage || 'Please check back shortly.',
      });
    }
    if (!user) {
      if (await User.exists({ email: email.data })) {
        return failure('An account already uses this email. Sign in with your password and connect Google in account settings.', 409);
      }
      const name = typeof identity.name === 'string' ? identity.name.trim().slice(0, 100) : '';
      try {
        user = await User.create({ googleSubject: subject, email: email.data, name: name || res.locals.site.siteName + ' member', verifiedAt: new Date() });
      } catch (error) {
        if (error.code !== 11000) throw error;
        user = await User.findOne({ googleSubject: subject }, userFields).lean();
        if (!user) return failure('Sign in with your password and connect Google in account settings.', 409);
      }
    }
    if (user.suspendedAt || !user.verifiedAt) return failure('This website account is unavailable.', 403);
    return signIn(req, res, user, config);
  });
  return router;
}

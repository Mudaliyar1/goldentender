import { Router } from 'express';
import mongoose from 'mongoose';
import { TOTP, Secret } from 'otpauth';
import { z } from 'zod';
import { User } from './db.js';
import { queueAccountEmail, queueVerificationCode, verificationMinutes, verifyEmailCode } from './mail.js';
import { digest, finishSession, hashPassword, isStaff, objectId, rotateSession, seal, staffProfile, unseal, verifyPassword } from './security.js';
import { guard } from './traffic.js';

const accountFields = {
  name: { name: 'name', label: 'Name', autocomplete: 'name', max: 100 },
  email: { name: 'email', label: 'Email address', type: 'email', autocomplete: 'email', max: 254 },
  password: { name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password', max: 128 },
  newPassword: { name: 'password', label: 'New password', type: 'password', autocomplete: 'new-password', max: 128, min: 12 },
  code: { name: 'code', label: 'Authenticator code', inputmode: 'numeric', autocomplete: 'one-time-code', max: 6 },
  emailCode: { name: 'code', label: 'Email verification code', inputmode: 'numeric', autocomplete: 'one-time-code', min: 6, max: 6 },
};
export const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const nameField = z.string().trim().min(1).max(100);
export const passwordField = z.string().min(12).max(128);
const tokenFormat = /^[A-Za-z0-9_-]{43}$/;
export async function signIn(req, res, user, config) {
  if (isStaff(user) && config.production) {
    await rotateSession(req);
    req.session.pending = { id: String(user._id), version: user.sessionVersion, until: Date.now() + 5 * 60_000 };
    return res.redirect(303, '/staff-auth');
  }
  await finishSession(req, user);
  res.redirect(303, staffProfile(user)?.home || '/account');
}

const forms = {
  login: { title: 'Sign in', action: '/login', submit: 'Sign in', fields: ['email', 'password'] },
  register: { title: 'Create an account', action: '/register', submit: 'Send verification code', fields: ['name', 'email'],
    intro: 'Verify your email address to set your password.' },
  recover: { title: 'Reset your password', action: '/recover', submit: 'Send reset link', fields: ['email'] },
  resend: { title: 'Resend verification code', action: '/resend', submit: 'Send new code', fields: ['email'] },
  verifyCode: { title: 'Verify your email', action: '/verify-code', submit: 'Verify and create password', fields: ['email', 'emailCode', 'newPassword'],
    intro: `Enter the six-digit code from your email and choose a password with at least 12 characters. Codes expire after ${verificationMinutes} minutes.` },
  reset: { title: 'Choose a new password', submit: 'Reset password', fields: ['newPassword'] },
  verify: { title: 'Verify your email', submit: 'Verify email', fields: [] },
  mfa: { title: 'Two-factor authentication', action: '/staff-auth', submit: 'Continue', fields: ['code'] },
};
function show(res, key, options = {}, status = 200) {
  const form = { ...forms[key], ...options };
  res.status(status).page('form', { ...form, fields: form.fields.map((field) => accountFields[field]), formKey: key });
}

function mailDestination(req, _res, next) {
  const address = emailField.safeParse(req.body?.email);
  if (address.success) req.emailDestination = address.data;
  next();
}

export function authRouter(config) {
  const router = Router();
  const linkLimit = guard('AUTH_LINK');
  const mailLimits = [guard('MAIL_IP'), mailDestination, guard('MAIL_DESTINATION')];
  for (const key of ['login', 'register', 'recover', 'resend', 'verifyCode']) {
    router.get(forms[key].action, (_req, res) => show(res, key));
  }
  router.post('/register', ...mailLimits, async (req, res) => {
    const parsed = z.object({ name: nameField, email: emailField }).safeParse(req.body);
    if (!parsed.success) return show(res, 'register', { error: 'Enter a name and valid email address.' }, 422);
    const { email, name } = parsed.data;
    try {
      await mongoose.connection.transaction(async (session) => {
        const [user] = await User.create([{ email, name }], { session });
        await queueVerificationCode(user._id, config, session);
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const pending = await User.findOne({ email, verifiedAt: null }, '_id').lean();
      if (pending) await queueVerificationCode(pending._id, config);
    }
    show(res, 'verifyCode', { values: { email }, intro: `Check your email for a six-digit code if this address can be registered. Then choose a password with at least 12 characters. The code expires after ${verificationMinutes} minutes.` });
  });

  router.post('/login', guard('LOGIN_IP'), async (req, res) => {
    const email = emailField.safeParse(req.body?.email);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!email.success || password.length > 128 || !password) return show(res, 'login', { error: 'Enter a valid email address and password.' }, 422);
    const traffic = req.app.locals.traffic;
    await traffic.loginDelay(email.data);
    const user = await User.findOne({ email: email.data }, 'verifiedAt suspendedAt role sessionVersion +passwordHash').lean();
    if (!await verifyPassword(password, user?.passwordHash) || user.suspendedAt || !user.verifiedAt) {
      await traffic.loginFailure(email.data);
      return show(res, 'login', { error: 'Sign-in failed. Check your credentials or verify your email.' }, 401);
    }
    await traffic.loginSuccess(email.data);
    return signIn(req, res, user, config);
  });
  router.post('/logout', (req, res, next) => req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie('gt.sid');
    res.redirect(303, '/');
  }));

  router.post('/recover', ...mailLimits, async (req, res) => {
    const parsed = emailField.safeParse(req.body?.email);
    const user = parsed.success && await User.findOne({ email: parsed.data, suspendedAt: null,
      verifiedAt: { $ne: null }, passwordHash: { $type: 'string' } }, '_id').lean();
    if (user) await queueAccountEmail(user, 'recovery', config);
    res.page('message', { title: 'Check your email', message: 'If the address is eligible, a reset link will arrive shortly.' });
  });
  router.post('/resend', ...mailLimits, async (req, res) => {
    const parsed = emailField.safeParse(req.body?.email);
    if (!parsed.success) return show(res, 'resend', { error: 'Enter a valid email address.' }, 422);
    const user = await User.findOne({ email: parsed.data }, '_id').lean();
    if (user) await queueVerificationCode(user._id, config);
    show(res, 'verifyCode', { values: { email: parsed.data },
      intro: 'If this address still needs verification and the resend limit allows it, a new code will arrive shortly.' });
  });
  router.post('/verify-code', guard('OTP_IP'), async (req, res) => {
    const parsed = z.object({ email: emailField, code: z.string().trim().regex(/^\d{6}$/), password: passwordField }).safeParse(req.body);
    if (!parsed.success || !await verifyEmailCode(parsed.data, config)) {
      return show(res, 'verifyCode', { values: { email: parsed.success ? parsed.data.email : req.body?.email },
        error: 'Check the email address, six-digit code and password length. You can request a new code if it expired.' }, 422);
    }
    res.redirect(303, '/login');
  });

  for (const [key, kind] of [['reset', 'recovery'], ['verify', 'verification']]) {
    const route = `/${key}/:token`;
    const invalid = (res) => res.status(400).page('message', { title: 'Link unavailable', message: 'This link has expired or has been used.',
      link: { href: kind === 'recovery' ? '/recover' : '/resend', text: 'Request a new link' } });
    const tokenFilter = (value) => ({ [`${kind}.hash`]: digest(value), [`${kind}.expiresAt`]: { $gt: new Date() }, suspendedAt: null });
    router.get(route, linkLimit, async (req, res) => {
      if (!tokenFormat.test(req.params.token) || !await User.exists(tokenFilter(req.params.token))) return invalid(res);
      show(res, key, { action: `/${key}/${req.params.token}` });
    });
    router.post(route, linkLimit, async (req, res) => {
      if (!tokenFormat.test(req.params.token)) return invalid(res);
      const filter = tokenFilter(req.params.token);
      let update = { $set: { verifiedAt: new Date() }, $unset: { verification: '', verificationCode: '' } };
      if (key === 'reset') {
        const password = passwordField.safeParse(req.body?.password);
        if (!password.success) return show(res, key, { action: `/${key}/${req.params.token}`, error: 'Use a password of 12 to 128 characters.' }, 422);
        if (!await User.exists(filter)) return invalid(res);
        update = { $set: { passwordHash: await hashPassword(password.data) }, $unset: { recovery: '' }, $inc: { sessionVersion: 1 } };
        filter['recovery.expiresAt'] = { $gt: new Date() };
      }
      if (!(await User.updateOne(filter, update)).modifiedCount) return invalid(res);
      res.redirect(303, '/login');
    });
  }

  async function staffChallenge(req, res, next) {
    const pending = req.session.pending;
    if (!pending || pending.until < Date.now() || !objectId(pending.id)) return res.redirect('/login');
    const user = await User.findById(pending.id, 'role verifiedAt suspendedAt sessionVersion mfaStep +mfaSecret').lean();
    if (!isStaff(user) || user.suspendedAt || !user.verifiedAt || user.sessionVersion !== pending.version) return res.redirect('/login');
    const secret = user.mfaSecret ? unseal(user.mfaSecret, config.sessionSecret, 'mfa') : req.session.enrolling || new Secret().base32;
    if (!user.mfaSecret) req.session.enrolling = secret;
    res.locals.challenge = { user, secret, setup: !user.mfaSecret };
    next();
  }
  router.get('/staff-auth', staffChallenge, (_req, res) => show(res, 'mfa', { setup: res.locals.challenge.setup ? res.locals.challenge.secret : '' }));
  router.post('/staff-auth', guard('STAFF_MFA'), staffChallenge, async (req, res) => {
    const { user, secret, setup } = res.locals.challenge;
    const authenticator = new TOTP({ secret: Secret.fromBase32(secret), period: 30, digits: 6 });
    const timestamp = Date.now();
    const code = req.body?.code;
    const delta = typeof code === 'string' && /^\d{6}$/.test(code) ? authenticator.validate({ token: code, window: 1, timestamp }) : null;
    const step = Math.floor(timestamp / 30_000) + delta;
    if (delta === null || step <= user.mfaStep) return show(res, 'mfa', { error: 'Enter a current authenticator code.', setup: setup ? secret : '' }, 401);
    const filter = { _id: user._id, sessionVersion: user.sessionVersion, mfaStep: { $lt: step } };
    const update = { mfaStep: step };
    if (setup) {
      filter.mfaSecret = null;
      update.mfaSecret = seal(secret, config.sessionSecret, 'mfa');
    }
    if (!(await User.updateOne(filter, { $set: update })).modifiedCount) return res.redirect(303, '/login');
    await finishSession(req, user, true);
    res.redirect(303, staffProfile(user).home);
  });
  return router;
}

import { Router } from 'express';

const cookieName = 'gt.cookie-preferences';
const lifetime = 180 * 24 * 60 * 60 * 1000;

export function cookiePreferences(req, res, next) {
  const value = (req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  res.locals.cookieChoice = value === 'allow' || value === 'necessary' ? value : '';
  next();
}

function returnPath(value) {
  return typeof value === 'string' && /^\/(?!\/)[^\\\r\n]{0,200}$/.test(value)
    && !value.startsWith('/cookie-settings') ? value : '/';
}

export function cookieConsentRouter(config) {
  const router = Router();
  router.get('/cookie-settings', (req, res) => res.page('cookie-settings', {
    title: 'Cookie settings', index: false, returnTo: returnPath(req.query.returnTo),
  }));
  router.post('/cookie-settings', (req, res) => {
    if (!['allow', 'necessary'].includes(req.body.choice)) return res.sendStatus(400);
    res.cookie(cookieName, req.body.choice, {
      httpOnly: true, secure: config.production, sameSite: 'lax', path: '/', maxAge: lifetime,
    });
    return res.redirect(303, returnPath(req.body.returnTo));
  });
  return router;
}

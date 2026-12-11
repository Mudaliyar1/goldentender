import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import MongoStore from 'connect-mongo';
import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { accountRouter, unsubscribeRouter } from './accounts.js';
import { adminRouter } from './admin.js';
import { authRouter } from './auth.js';
import { googleRouter } from './google-auth.js';
import { publicRouter } from './public.js';
import { csrf, loadUser, staffProfile, token } from './security.js';
import { clean, formatDate, formatMoney, rangeFilters, searchUrl, sortOptions, statuses, textFilters } from './tenders.js';
import { workspaceRouter } from './workspaces.js';
import { assignableRoles, canManageAccount, staffInviteRouter } from './staff-access.js';
import { readSite, sendSiteLogo, siteDefaults } from './site-settings.js';

const assetDirectory = new URL('../public/assets/', import.meta.url);
function assetUrl(filename) {
  const file = statSync(new URL(filename, assetDirectory), { throwIfNoEntry: false });
  return `/assets/${filename}${file ? `?v=${Math.trunc(file.mtimeMs)}` : ''}`;
}

export function createApp(config, options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('view engine', 'ejs');
  app.set('views', fileURLToPath(new URL('./views', import.meta.url)));
  app.locals.config = { production: config.production, origin: config.origin, googleEnabled: Boolean(config.googleClientId) };
  app.locals.assets = { css: assetUrl('app.css'), js: assetUrl('app.js') };
  app.locals.staffProfile = staffProfile;
  app.locals.canManageAccount = canManageAccount;
  app.locals.assignableRoles = assignableRoles;
  app.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.set('X-Request-Id', res.locals.requestId);
    next();
  });
  app.use(helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"],
      imgSrc: ["'self'"], objectSrc: ["'none'"],
      formAction: config.googleClientId ? ["'self'", 'https://accounts.google.com'] : ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: config.production ? [] : null } },
    referrerPolicy: { policy: 'no-referrer' },
    strictTransportSecurity: config.production ? undefined : false,
  }));
  app.use(compression());
  app.get('/healthz', async (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    try {
      if (mongoose.connection.readyState !== 1) return res.status(503).json({ status: 'unavailable' });
      await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 2000 });
      return res.json({ status: 'ok' });
    } catch {
      return res.status(503).json({ status: 'unavailable' });
    }
  });
  app.use('/assets', express.static(fileURLToPath(assetDirectory), { maxAge: config.production ? '1h' : 0, index: false, redirect: false }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.page = (view, data) => {
      const path = (req.baseUrl + req.path).replace(/\/+$/, '') || '/';
      const profile = staffProfile(req.user);
      const workspace = profile && /^\/(?:admin|super-admin|staff|account)(?:\/|$)/i.test(path)
        && (!config.production || req.session?.mfa);
      const index = !workspace && config.indexing && data.index === true;
      if (!index) res.set('X-Robots-Tag', 'noindex, nofollow');
      return res.render(workspace ? 'workspace-layout' : 'layout', {
        user: undefined, can: () => false, section: '', description: res.locals.site?.seoDescription || siteDefaults.seoDescription,
        site: { ...siteDefaults, profiles: [], logoUrl: '' }, showCompanyContact: false, workspaceFilters: null, pager: null,
        canonical: undefined, error: undefined, values: {}, formKey: '', setup: '', intro: '', noCsrf: false,
        link: undefined, code: undefined, q: '', attachments: [], team: false, trash: false, path, profile, formatDate, formatMoney, searchUrl, textFilters, rangeFilters,
        sortOptions, statuses, clean, ...res.locals, ...data, index, view,
        formToken: () => req.session.csrf ||= token(),
      });
    };
    next();
  });
  app.get('/assets/site-logo/:version.webp', sendSiteLogo);
  app.use(express.urlencoded({ extended: false, limit: '48kb', parameterLimit: 150 }));
  const store = options.store || MongoStore.create({ client: mongoose.connection.getClient(), dbName: config.database,
    collectionName: 'sessions', ttl: 60 * 60 * 12, autoRemove: config.production ? 'disabled' : 'native' });
  store.on('error', () => console.error('Session store error'));
  app.use(session({
    name: 'gt.sid', secret: config.sessionSecret, store, resave: false, saveUninitialized: false,
    cookie: { httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 },
  }));
  app.use(loadUser);
  app.use(async (req, res, next) => {
    const site = await readSite();
    res.locals.site = site;
    const staffPreview = staffProfile(req.user) && (!config.production || req.session.mfa);
    const escape = /^\/(?:admin|super-admin|staff|staff-auth|staff-invite|login|logout|recover|reset|auth\/google|unsubscribe)(?:\/|$)/i.test(req.path);
    if (site.maintenance && !staffPreview && !escape && req.path !== '/robots.txt') {
      return res.status(503).set('Retry-After', '1800').page('maintenance', { title: 'Website maintenance', message: site.maintenanceMessage || siteDefaults.maintenanceMessage });
    }
    next();
  });
  app.use(unsubscribeRouter(config));
  app.use((req, res, next) => {
    const staffUpload = /^\/admin\/(?:imports|settings\/logo|tenders\/[a-f0-9]{24}\/documents)\/?$/i.test(req.path);
    if (req.method === 'POST' && staffUpload && req.is('multipart/form-data')) return next();
    csrf(req, res, next);
  });
  app.use(authRouter(config));
  app.use(staffInviteRouter());
  app.use(googleRouter(config, options.googleClient));
  app.use(workspaceRouter());
  app.use('/account', accountRouter(config));
  app.use('/admin', adminRouter(config));
  app.use(publicRouter(config));
  app.use((_req, res) => res.status(404).page('message', { title: 'Page unavailable', message: 'The requested page could not be found.',
    link: { href: '/tenders', text: 'Find tenders' } }));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.name === 'MulterError' ? 422 : Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error('Request failed', { requestId: res.locals.requestId, type: error.name, code: error.code });
    res.status(status).page('message', { title: status === 500 ? 'Something went wrong' : 'Request could not be completed',
      message: error.publicMessage || (status === 500 ? 'Please try again. Quote the reference below if you contact support.' : 'Check your request and try again.'),
      code: res.locals.requestId });
  });
  return app;
}

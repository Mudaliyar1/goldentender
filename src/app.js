import { randomUUID } from 'node:crypto';
import { publicOrigin } from './public-origin.js';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import MongoStore from 'connect-mongo';
import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { ipKeyGenerator } from 'express-rate-limit';
import { Content, PushSettings, TrafficEvent } from './db.js';
import { accountRouter, unsubscribeRouter } from './accounts.js';
import { formatAttachmentSize } from './attachments.js';
import { adminRouter } from './admin.js';
import { attendanceRouter } from './attendance.js';
import { attendanceShiftRouter } from './attendance-shifts.js';
import { getAttendanceIdleMs, recordAttendance } from './attendance-records.js';
import { authRouter } from './auth.js';
import { googleRouter } from './google-auth.js';
import { publicRouter } from './public.js';
import { buildJsonLd, geoMeta } from './seo.js';
import { csrf, effectivePermissions, equalText, loadUser, requestClientIp, requiresMfa, roleLabel, rotateSession, staffProfile, staffRoles, token, workspaceNavigation } from './security.js';
import { clean, formatCountdown, formatDate, formatDateTimeInput, formatMoney, rangeFilters, searchUrl, sortOptions, statuses, textFilters } from './tenders.js';
import { workspaceRouter } from './workspaces.js';
import { onboardingRouter } from './onboarding.js';
import { assignableRoles, canConfigurePermissions, canDeleteAccount, canEditRole, canManageAccount, staffInviteRouter } from './staff-access.js';
import { accountStatus, accountStatusLabels } from './workspace-filters.js';
import { readSite, sendBrandStyles, sendSiteLogo, sendSiteWordmark, siteDefaults } from './site-settings.js';
import { createTraffic, guard } from './traffic.js';
import { storageRouter } from './storage.js';
import { deletedAccountRouter } from './deleted-accounts.js';
import { configureMedia } from './media.js';
import { pushIconVersion, pushRouter } from './push.js';
import { isClosedStreamError, responseClosed } from './http-stream.js';
import { clientConsentGate, consentRouter } from './account-consent.js';
import { cookiePreferences, cookieConsentRouter } from './cookie-consent.js';

const assetDirectory = new URL('../public/assets/', import.meta.url);
function assetUrl(filename) {
  const file = statSync(new URL(filename, assetDirectory), { throwIfNoEntry: false });
  return `/assets/${filename}${file ? `?v=${Math.trunc(file.mtimeMs)}` : ''}`;
}

export function createApp(config, options = {}) {
  configureMedia(config, options.mediaProvider);
  const app = express();
  app.use(cookiePreferences);
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy || (config.production ? 'loopback' : 0));
  app.set('view engine', 'ejs');
  app.set('views', fileURLToPath(new URL('./views', import.meta.url)));
  app.locals.config = { production: config.production, origin: config.origin, googleEnabled: Boolean(config.googleClientId),
    attachmentScannerEnabled: Boolean(config.scanner),
    attachmentScannerName: config.scannerKind === 'defender' ? 'Microsoft Defender' : config.scanner ? 'ClamAV' : '',
    attachmentScannerKind: config.scannerKind || 'clamav' };
  app.locals.pushPublicKey = config.push?.publicKey || '';
  app.locals.pushIconVersion = 'default';
  app.locals.assets = { css: assetUrl('app.css'), surfaces: assetUrl('site-surfaces.css'), aboutEditor: assetUrl('about-editor.css'), js: assetUrl('app.js'), pushClient: assetUrl('push-client.js') };
  app.locals.staffProfile = staffProfile;
  app.locals.effectivePermissions = effectivePermissions;
  app.locals.workspaceNavigation = workspaceNavigation;
  app.locals.callbackActionLabel = label => /^request\s+(?:a\s+)?(?:free\s+)?callback$/i.test(String(label || '').trim()) ? 'Request free callback' : label;
  app.locals.formatAttachmentSize = formatAttachmentSize;
  app.locals.roleLabel = roleLabel;
  app.locals.accountStatus = accountStatus;
  app.locals.accountStatusLabels = accountStatusLabels;
  app.locals.canManageAccount = canManageAccount;
  app.locals.canConfigurePermissions = canConfigurePermissions;
  app.locals.canDeleteAccount = canDeleteAccount;
  app.locals.canEditRole = canEditRole;
  app.locals.assignableRoles = assignableRoles;
  app.locals.traffic = createTraffic(config);
  app.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.set('X-Request-Id', res.locals.requestId);
    const started = Date.now();
    res.once('finish', () => {
      if (req.path === '/healthz' || req.path.startsWith('/assets/') || req.path === '/push-sw.js') return;
      void TrafficEvent.create({
        ip: ipKeyGenerator(requestClientIp(req)), method: req.method, path: String(req.path || '/').slice(0, 180),
        status: res.statusCode, userAgent: String(req.get('user-agent') || '').slice(0, 240), durationMs: Date.now() - started,
      }).catch(() => {});
    });
    next();
  });
  app.use(helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"],
      styleSrc: ["'self'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'"], objectSrc: ["'none'"],
      formAction: config.googleClientId ? ["'self'", 'https://accounts.google.com'] : ["'self'"],
      frameSrc: ["'self'", 'https://www.google.com', 'https://maps.google.com'],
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
  if (config.stagingPassword) {
    const credential = 'Basic ' + Buffer.from(`staging:${config.stagingPassword}`).toString('base64');
    app.use((req, res, next) => {
      res.set('X-Robots-Tag', 'noindex, nofollow');
      if (!equalText(req.get('Authorization'), credential)) {
        return res.status(401).set('Cache-Control', 'no-store').set('WWW-Authenticate', 'Basic realm="Golden Tender staging", charset="UTF-8"')
          .type('text/plain').send('Private staging. Sign in to continue.');
      }
      next();
    });
  }
  const verificationFiles = express.static(fileURLToPath(new URL('../public/', import.meta.url)), {
    index: false, redirect: false,
    setHeaders: (res) => res.setHeader('X-Robots-Tag', 'noindex'),
  });
  app.use((req, res, next) => {
    if (config.googleVerificationFile && req.path === '/' + config.googleVerificationFile && ['GET', 'HEAD'].includes(req.method)) {
      return res.set('X-Robots-Tag', 'noindex').type('text/html').send(`google-site-verification: ${config.googleVerificationFile}`);
    }
    if (/^\/google[a-z0-9_-]+\.html$/i.test(req.path)) return verificationFiles(req, res, next);
    next();
  });
  app.use('/assets', express.static(fileURLToPath(assetDirectory), { maxAge: config.production ? '1h' : 0, index: false, redirect: false }));
  app.get('/push-sw.js', (_req, res) => {
    res.set('Cache-Control', 'no-cache').set('Service-Worker-Allowed', '/')
      .sendFile(fileURLToPath(new URL('../public/push-sw.js', import.meta.url)));
  });
  app.get('/manifest.webmanifest', async (_req, res) => {
    const settings = await PushSettings.findById('website', 'iconVersion updatedAt').lean();
    const version = pushIconVersion(settings);
    res.set('Cache-Control', 'no-cache').type('application/manifest+json').send(JSON.stringify({
      name: 'Golden Tender', short_name: 'Golden Tender', start_url: '/', scope: '/', display: 'standalone',
      background_color: '#ffffff', theme_color: '#f5a000',
      icons: [192, 512].map(size => ({ src: `/push-icon.png?v=${version}&size=${size}`, sizes: `${size}x${size}`, type: 'image/png' })),
    }));
  });
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.page = (view, data) => {
      const origin = publicOrigin(req, config.origin);
      const path = (req.baseUrl + req.path).replace(/\/+$/, '') || '/';
      const profile = staffProfile(req.user);
      const workspace = profile && /^\/(?:admin|super-admin|salesman|staff|account)(?:\/|$)/i.test(path)
        && (!requiresMfa(req.user, res.locals.site || siteDefaults) || req.session?.mfa);
      if (view === 'message' && res.statusCode >= 400) view = { 404: 'not-found', 500: 'server-error' }[res.statusCode] || 'error';
      const index = !workspace && config.indexing && data.index === true;
      if (!index) res.set('X-Robots-Tag', 'noindex, nofollow');
      else if (data.canonical) res.set('Link', `<${origin + data.canonical}>; rel="canonical"`);
      const site = res.locals.site || { ...siteDefaults, profiles: [], logoUrl: '', wordmarkUrl: '' };
      const description = data.description || site.seoDescription || siteDefaults.seoDescription;
      const structuredData = !workspace && data.canonical
        ? buildJsonLd({
          origin, canonical: data.canonical, title: data.title,
          description, site, breadcrumbs: data.breadcrumbs, jsonLd: data.jsonLd, images: data.imageMetadata,
        })
        : '';
      return res.render(workspace ? 'workspace-layout' : 'layout', {
        user: undefined, can: () => false, section: '', description,
        site, footerCustomPages: { support: [], policies: [] }, showCompanyContact: false, workspaceFilters: null, pager: null,
        canonical: undefined, ogType: 'website', geo: geoMeta(), structuredData,
        ogImage: data.imageMetadata?.[0] ? { url: origin + data.imageMetadata[0].path + '?w=960', alt: data.imageMetadata[0].name } : null,
        breadcrumbs: [], browseLinks: [], error: undefined, values: {}, formKey: '', setup: '', intro: '', noCsrf: false,
        link: undefined, code: undefined, q: '', attachments: [], team: false, oldView: false, path, profile, formatCountdown, formatDate, formatDateTimeInput, formatMoney, searchUrl, textFilters, rangeFilters,
        sortOptions, statuses, clean, ...res.locals, ...data, config: { ...app.locals.config, origin }, index, view, workspace, statusCode: res.statusCode,
        formToken: () => (req.session ? (req.session.csrf ||= token()) : ''),
      }, res.statusCode >= 400 ? (error, html) => {
        if (!error) return res.send(html);
        console.error('Error view failed', { requestId: res.locals.requestId, type: error.name });
        return res.type('text/plain').send(`Request could not be completed. Reference ${res.locals.requestId}.`);
      } : undefined);
    };
    next();
  });
  app.get('/assets/site-logo/:version.webp', sendSiteLogo);
  app.get('/assets/site-wordmark/:version.webp', sendSiteWordmark);
  app.get('/assets/site-brand.css', sendBrandStyles);
  const pageLimit = guard('PAGE');
  app.use((req, res, next) => {
    const browserPage = ['GET', 'HEAD'].includes(req.method)
      && !/^\/(?:admin|super-admin|salesman|staff|staff-auth|staff-invite|account|api|auth|assets|unsubscribe|sitemaps|\.well-known)(?:\/|$)/i.test(req.path)
      && !['/robots.txt', '/sitemap.xml', '/sitemap.txt', '/llms.txt', '/llms-full.txt'].includes(req.path);
    return browserPage ? pageLimit(req, res, next) : next();
  });
  app.use((req, res, next) => {
    const richForm = req.method === 'POST' && /^\/admin\/(?:explore|services|sections|pricing|about)\/?$/i.test(req.path);
    const bulkForm = req.method === 'POST' && /^\/admin\/(?:tenders|enquiries|storage\/data\/[a-z-]+)\/bulk-delete\/?$/i.test(req.path);
    if (bulkForm) return express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 10200 })(req, res, next);
    return express.urlencoded({ extended: false, limit: richForm ? '512kb' : '48kb', parameterLimit: richForm ? 5000 : 150 })(req, res, next);
  });
  const store = options.store || MongoStore.create({ client: mongoose.connection.getClient(), dbName: config.database,
    collectionName: 'sessions', ttl: 60 * 60 * 12, autoRemove: config.production ? 'disabled' : 'native' });
  store.on('error', () => console.error('Session store error'));
  const useSessionProxy = config.production && !config.trustProxy;
  app.use(session({
    name: 'gt.sid', secret: config.sessionSecret, store, resave: false, saveUninitialized: false,
    ...(useSessionProxy ? { proxy: true } : {}),
    cookie: { httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 },
  }));
  app.use(loadUser);
  app.use(async (req, res, next) => {
    const [site, customFooter, pushSettings] = await Promise.all([
      readSite(),
      Content.find({ isCustom: true, showInFooter: true, publishedAt: { $ne: null } }, 'slug title footerGroup').sort({ createdAt: 1, title: 1 }).lean(),
      config.push ? PushSettings.findById('website', 'iconVersion updatedAt').lean() : null,
    ]);
    res.locals.site = site;
    res.locals.pushIconVersion = pushIconVersion(pushSettings);
    res.locals.footerCustomPages = {
      support: customFooter.filter((page) => page.footerGroup !== 'policies'),
      policies: customFooter.filter((page) => page.footerGroup === 'policies'),
    };
    if (req.user && requiresMfa(req.user, site) && !req.session.mfa && req.path !== '/logout') {
      await rotateSession(req);
      return res.redirect(303, '/login');
    }
    const staffPreview = staffProfile(req.user) && (!requiresMfa(req.user, site) || req.session.mfa);
    const escape = /^\/(?:admin|super-admin|salesman|staff|staff-auth|staff-invite|login|logout|recover|reset|auth\/google|unsubscribe)(?:\/|$)/i.test(req.path);
    if (site.maintenance && !staffPreview && !escape && req.path !== '/robots.txt') {
      return res.status(503).set('Retry-After', '1800').page('maintenance', { title: 'Website maintenance', message: site.maintenanceMessage || siteDefaults.maintenanceMessage });
    }
    next();
  });
  app.use(unsubscribeRouter(config));
  app.use((req, res, next) => {
    const staffUpload = /^\/(?:staff\/(?:pricing|clients\/new)|admin\/(?:imports|push\/icon|settings\/(?:logo|wordmark)|sections\/about\/media|content\/(?:create|[a-z0-9-]+\/media)|tenders\/(?:new|[a-f0-9]{24}(?:\/documents)?)))\/?$/i.test(req.path);
    if (req.method === 'POST' && staffUpload && req.is('multipart/form-data')) return next();
    csrf(req, res, next);
  });
  app.use(pushRouter(config));
  app.use(cookieConsentRouter(config));
  app.use(clientConsentGate);
  app.use(consentRouter());
  app.use(async (req, res, next) => {
    const documentNavigation = req.method === 'GET' && req.get('sec-fetch-dest') === 'document';
    const workspaceActivity = (/^\/(?:admin|super-admin|staff|salesman|account)(?:\/|$)/i.test(req.path) || documentNavigation) && req.get('x-attendance-refresh') !== '1';
    if (req.user && staffRoles.includes(req.user.role) && (workspaceActivity || req.path === '/api/attendance/presence' || req.path === '/logout')) {
      res.locals.attendanceIdleMs = await getAttendanceIdleMs();
      if (workspaceActivity) await recordAttendance(req, req.user, { idleMs: res.locals.attendanceIdleMs });
    }
    next();
  });
  app.use(authRouter(config));
  app.use(staffInviteRouter());
  app.use(googleRouter(config, options.googleClient));
  app.use(workspaceRouter());
  app.use(attendanceShiftRouter());
  app.use(attendanceRouter());
  app.use(storageRouter(config));
  app.use('/admin/deleted-accounts', deletedAccountRouter());
  app.use(onboardingRouter(config));
  app.use('/account', accountRouter(config));
  app.use('/admin', adminRouter(config));
  app.use(publicRouter(config));
  app.use((req, res) => {
    if (/^\/api(?:\/|$)/i.test(req.path)) return res.status(404).json({ error: 'Not found', requestId: res.locals.requestId });
    return res.status(404).page('message', { title: 'Page not found', message: 'This page may have moved or the address may be incorrect.',
      link: { href: '/tenders', text: 'Find tenders' } });
  });
  app.use((error, _req, res, next) => {
    if (responseClosed(res) && isClosedStreamError(error)) return;
    if (res.headersSent) return next(error);
    const status = error.name === 'MulterError' ? 422 : Number.isInteger(error.status) && ((error.status >= 400 && error.status < 500) || error.status === 503) ? error.status : 500;
    if (status === 500) console.error('Request failed', {
      requestId: res.locals.requestId, method: _req.method, route: _req.route?.path, type: error.name, code: error.code,
    });
    if (/^\/api(?:\/|$)/i.test(_req.path)) {
      return res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Request failed', requestId: res.locals.requestId });
    }
    const title = { 404: 'Page not found', 500: 'Something went wrong' }[status] || 'Request could not be completed';
    res.status(status).page('message', { title,
      message: status === 500 ? 'Please try again. Quote the reference below if you contact support.' : error.publicMessage || 'Check your request and try again.',
      code: res.locals.requestId });
  });
  return app;
}

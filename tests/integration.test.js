import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import request from 'supertest';
import sharp from 'sharp';
import yauzl from 'yauzl';
import { MemoryStore } from 'express-session';
import { Secret, TOTP } from 'otpauth';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Attachment, AttendanceHoliday, AttendancePolicy, AttendanceSession, AttendanceShift, AttendanceShiftAssignment, Audit, BrandingVersion, ClientRequest, Content, Directory, Enquiry, ImportRow, ImportRun, Job, MediaAsset, migrateAccountRoles, migrateMfaPreferences, SavedSearch, SavedTender, SiteSettings, Subscriber, Tender, ThemeVersion, TrafficCounter, User } from '../src/db.js';
import { observeAttendance } from '../src/attendance-records.js';
import { findAlertMatches, processMail, queueVerificationCode } from '../src/mail.js';
import { readImport } from '../src/imports.js';
import { queueCommit, queueImport, runImportWorker } from '../src/large-imports.js';
import { invalidateSeoCache } from '../src/seo.js';
import { processIndexNow, validIndexNowKey } from '../src/indexnow.js';
import { brevoFilters, emailPlanBalances, readBrevoDashboard } from '../src/brevo-dashboard.js';
import { processBrevoCleanup } from '../src/brevo-log-cleanup.js';
import { buildXlsx } from '../src/workbook.js';
import { configurablePermissions, hashPassword, seal } from '../src/security.js';
import { allocateTenderReferences, migrateTenderReferences } from '../src/tender-references.js';
import { formatBytes, readStorage } from '../src/storage.js';
import { cleanupCloudMedia, configureMedia } from '../src/media.js';
import { migrateLegacyMedia } from '../src/media-migration.js';
import { csrfToken, password, testDatabase, testUser } from './harness.js';

let runtime;
before(async () => { runtime = await testDatabase(); });
after(async () => { await runtime?.shutdown(); });

test('About images use responsive WebP variants and descriptive search metadata', async (t) => {
  const image = await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#eeaa22' } }).png().toBuffer();
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'tenderFiles' });
  const upload = bucket.openUploadStream('about-logo.png');
  await new Promise((resolve, reject) => { upload.once('finish', resolve); upload.once('error', reject); upload.end(image); });
  const content = await Content.create({ slug: 'about', publishedAt: new Date(),
    media: [{ title: 'Golden Tender logo', kind: 'image', filename: 'about-logo.png', mediaType: 'image/png',
      size: image.length, checksum: 'test-image', storageId: upload.id }] });
  t.after(async () => { await Content.deleteOne({ _id: content._id }); await bucket.delete(upload.id); });
  await Content.updateOne({ _id: content._id }, { $set: { servicePublished: { canvasMediaId: String(content.media[0]._id) } } });
  const page = await request(runtime.app).get('/about').expect(200);
  const path = '/page-media/about/' + content.media[0]._id;
  assert.match(page.text, /property="og:image"/);
  assert.match(page.text, /"@type":"ImageObject"/);
  assert.ok(page.text.includes(path + '?w=960'));
  const response = await request(runtime.app).get(path + '?w=320').expect(200).expect('Content-Type', /image\/webp/);
  assert.equal((await sharp(response.body).metadata()).width, 320);
  await request(runtime.app).get(path + '?w=320').set('If-None-Match', response.headers.etag).expect(304);
});

test('legal pages share navigation and DPDP section links', async () => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const slugs = ['privacy', 'terms', 'disclaimer', 'refund-policy', 'dpdp-policy'];
  for (const slug of slugs) {
    const page = await request(app).get('/' + slug).expect(200);
    assert.match(page.text, /class="policy-document"/);
    assert.match(page.text, /aria-label="Legal policies"/);
    assert.match(page.text, new RegExp(`href="/${slug}" aria-current="page"`));
  }
  const dpdp = await request(app).get('/dpdp-policy').expect(200);
  assert.match(dpdp.text, /href="#policy-guide-4"/);
  assert.match(dpdp.text, /id="policy-guide-4"/);
});

test('notification settings remain discoverable when push is unconfigured', async () => {
  const app = createApp({ ...runtime.config, push: null }, { store: new MemoryStore() });
  const home = await request(app).get('/').expect(200);
  assert.match(home.text, /href="\/notifications"/);
  const settings = await request(app).get('/notifications').expect(200);
  assert.match(settings.text, /Mobile notifications are currently unavailable/);
  assert.doesNotMatch(settings.text, /data-push-account-enable/);
});

test('Brevo storage tab shows credits, daily usage and recipient activity to Super Admin only', async (t) => {
  const config = { ...runtime.config, brevoKey: 'test-brevo-secret' };
  assert.deepEqual(emailPlanBalances({ plan: [
    { type: 'sms', creditsType: 'sendLimit', credits: 100 }, { type: 'free', creditsType: 'sendLimit', credits: 250 },
  ] }), [{ type: 'free', credits: 250, endDate: null }]);
  const job = await Job.create({ key: 'brevo-dashboard-test', channel: 'brevo', kind: 'recovery',
    providerId: '<test@brevo>', mailSubject: 'Reset your Golden Tender password' });
  t.after(() => Job.deleteOne({ _id: job._id }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers['api-key'], config.brevoKey);
    const data = url.endsWith('/account') ? { plan: [{ type: 'free', creditsType: 'sendLimit', credits: 250 }] }
      : url.includes('/smtp/emails?') ? { transactionalEmails: [{ email: 'recipient@example.org', subject: 'Reset your Golden Tender password', date: '2026-12-25T10:00:00Z' }] }
      : url.includes('aggregatedReport') ? { requests: 12, delivered: 10, hardBounces: 1, softBounces: 1, blocked: 0 }
      : { events: [{ date: '2026-12-25T10:00:00Z', email: 'recipient@example.org', event: 'delivered', messageId: '<test@brevo>' }] };
    return { ok: true, json: async () => data };
  });
  const app = createApp(config, { store: new MemoryStore() });
  const rootUser = await testUser('brevo-root@example.org', 'superadmin');
  const adminUser = await testUser('brevo-admin@example.org', 'admin');
  const root = request.agent(app), admin = request.agent(app);
  assert.equal((await login(root, rootUser.email)).status, 303);
  assert.equal((await login(admin, adminUser.email)).status, 303);
  await admin.get('/admin/storage/brevo').expect(403);
  await root.get('/admin/storage/brevo').expect(200).expect(/recipient@example.org/)
    .expect(/Reset your Golden Tender password/).expect(/Email credits/).expect(response => {
      assert.doesNotMatch(response.text, /test-brevo-secret/);
    });
  await root.get('/admin/storage/brevo/message').query({ id: '<test@brevo>', date: '2026-12-25' })
    .expect(200).expect(/Reset your Golden Tender password/);
  const partial = await readBrevoDashboard({ ...config }, {}, async url => {
    if (url.endsWith('/account')) throw new Error('Unavailable');
    return { ok: true, json: async () => url.includes('aggregatedReport') ? { requests: 2 } : { events: [] } };
  });
  assert.equal(partial.plans, null);
  assert.equal(partial.today.requests, 2);
});

test('Brevo filters and password-protected log cleanup use bounded dates and preserve mail jobs', async (t) => {
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(brevoFilters({ from: '2026-02-30', to: today }).error);
  assert.ok(brevoFilters({ email: 'invalid' }).error);
  const config = { ...runtime.config, brevoKey: 'test-cleanup-key' };
  let deleted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'DELETE') { deleted = true; return { ok: true, status: 204 }; }
    const data = url.endsWith('/account') ? { plan: [] } : url.includes('aggregatedReport') ? { requests: 1 }
      : { events: deleted ? [] : [{ messageId: '<test@brevo.example>', email: 'recipient@example.org', event: 'delivered' }] };
    return { ok: true, json: async () => data };
  });
  const app = createApp(config, { store: new MemoryStore() });
  const user = await testUser('brevo-cleanup-root@example.org', 'superadmin');
  const root = request.agent(app);
  assert.equal((await login(root, user.email)).status, 303);
  const job = await Job.create({ key: 'brevo-cleanup-test', channel: 'brevo', status: 'sent', mailSubject: 'Test subject' });
  const Task = mongoose.model('BrevoLogCleanup');
  t.after(async () => { await Task.deleteMany({}); await Job.deleteOne({ _id: job._id }); });
  await root.get('/admin/storage/brevo').query({ email: 'recipient@example.org', event: 'delivered', from: today, to: today })
    .expect(200).expect(/recipient@example.org/).expect(/Apply filters/);
  await post(root, '/admin/storage/brevo', '/admin/storage/brevo/clear', { from: today, to: today, confirm: 'CLEAR BREVO LOGS', password: 'wrong' }, 403);
  await post(root, '/admin/storage/brevo', '/admin/storage/brevo/clear', { from: today, to: today, confirm: 'CLEAR BREVO LOGS', password });
  assert.equal(await processBrevoCleanup(config), true);
  await Task.updateOne({ _id: 'transactional' }, { $set: { nextAt: new Date(0) } });
  assert.equal(await processBrevoCleanup(config), true);
  assert.equal((await Task.findById('transactional').lean()).status, 'complete');
  assert.equal((await Job.findById(job._id).lean()).mailSubject, undefined);
});

test('IndexNow is opt-in and submits only validated public notice paths', async (t) => {
  const key = 'test-indexnow-key-1234';
  const config = { ...runtime.config, indexing: true, origin: 'https://tenders.example.org', indexNowKey: key };
  assert.equal(validIndexNowKey('bad'), false);
  await request(createApp(config, { store: new MemoryStore() })).get('/' + key + '.txt').expect(200, key);
  const job = await Job.create({ key: 'indexnow:test-fixture', kind: 'indexnow', channel: 'indexnow',
    payload: '/tenders/test-notice', status: 'queued', nextAt: new Date() });
  t.after(() => Job.deleteOne({ _id: job._id }));
  assert.equal(await processIndexNow({ ...config, indexing: false }, () => { throw new Error('Unexpected request'); }), false);
  let submitted;
  assert.equal(await processIndexNow(config, async (_url, options) => {
    submitted = JSON.parse(options.body);
    return { status: 200 };
  }), true);
  assert.deepEqual(submitted.urlList, ['https://tenders.example.org/tenders/test-notice']);
  assert.equal(await Job.exists({ _id: job._id }), null);
});

test('client consent gates dashboard, records the reviewed version and can be withdrawn', async () => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const user = await testUser('consent-client@example.org');
  await User.updateOne({ _id: user._id }, { $unset: { accountConsent: '' } });
  const agent = request.agent(app);
  await login(agent, user.email).then(response => assert.equal(response.status, 303));
  await agent.get('/account').expect(303).expect('Location', '/account/consent');
  const page = await agent.get('/account/consent').expect(200);
  const version = page.text.match(/name="version" value="([^"]+)"/)[1];
  const _csrf = csrfToken(page.text);
  await agent.post('/account/settings').type('form').send({ _csrf, name: 'Blocked' }).expect(403);
  await agent.post('/account/consent').type('form').send({ _csrf, version, terms: 'yes' }).expect(422);
  await agent.post('/account/consent').type('form').send({ _csrf, version: 'stale', terms: 'yes', dataConsent: 'yes' }).expect(409);
  await agent.post('/account/consent').type('form').send({ _csrf, version, terms: 'yes', dataConsent: 'yes' }).expect(303);
  const dashboard = await agent.get('/account?tab=settings').expect(200);
  assert.match(dashboard.text, /View consent record/);
  const review = await agent.get('/account/consent/review').expect(200);
  assert.match(review.text, /Account data notice/);
  const stored = await User.findById(user._id).lean();
  assert.equal(stored.accountConsent.version, version);
  assert.ok(stored.accountConsent.acceptedAt);
  const withdraw = await agent.get('/account/consent/withdraw').expect(200);
  await agent.post('/account/consent/withdraw').type('form').send({ _csrf: csrfToken(withdraw.text), confirm: 'yes' }).expect(303);
  await agent.get('/account').expect(303).expect('Location', '/account/consent');
  const after = await User.findById(user._id).lean();
  assert.ok(after.accountConsent.withdrawnAt);
  assert.equal(after.alerts, false);
});
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

async function login(agent, email, pass = password) {
  const get = await agent.get('/login').expect(200);
  return agent.post('/login').type('form').send({ _csrf: csrfToken(get.text), email, password: pass });
}
async function post(agent, source, path, fields, status = 303) {
  const page = await agent.get(source).expect(200);
  const _csrf = csrfToken(page.text);
  assert.ok(_csrf, 'page rendered a CSRF field');
  return agent.post(path).type('form').send({ _csrf, ...fields }).expect(status);
}
async function importFile(agent, name) {
  const page = await agent.get('/admin/imports').expect(200);
  const upload = await agent.post('/admin/imports').field('_csrf', csrfToken(page.text)).attach('file', fixture(name)).expect(303);
  return upload.headers.location;
}

test('staff can preview, publish and correct an import while private records stay private', async () => {
  const adminUser = await testUser('operator@example.org', 'staff', 'tenders');
  await testUser('support@example.org', 'staff', 'enquiries');
  const support = request.agent(runtime.app);
  await login(support, 'support@example.org').then((response) => assert.equal(response.status, 303));
  await support.get('/admin/enquiries').expect(200);
  await support.get('/admin/tenders').expect(403).expect(/HTTP 403/).expect(/Back to dashboard/);
  await request(runtime.app).get('/missing-page').expect(404).expect(/HTTP 404/).expect(/Page not found/)
    .expect('X-Robots-Tag', 'noindex, nofollow');
  await request(runtime.app).get('/admin/tenders').expect(302);

  const staff = request.agent(runtime.app);
  await login(staff, adminUser.email).then((response) => assert.equal(response.status, 303));
  await staff.get('/admin/tenders/new').expect(200);
  const preview = await importFile(staff, 'new-tender.csv');
  assert.equal(await TrafficCounter.countDocuments({ _id: /^import-slot:/ }), 0, 'The preview response releases the import slot.');
  const previewPage = await staff.get(preview).expect(200).expect(/District library retrofit/);
  await staff.post(preview + '/commit').set('User-Agent', 'Golden Tender import audit test').type('form').send({ _csrf: csrfToken(previewPage.text) }).expect(303);
  assert.equal(await TrafficCounter.countDocuments({ _id: /^import-slot:/ }), 0, 'The commit response releases the import slot.');
  await post(staff, preview, preview + '/commit', {});
  const importAudit = await Audit.findOne({ action: 'import.complete', target: preview.split('/').at(-1) }).lean();
  assert.equal(importAudit.actorEmail, adminUser.email);
  assert.equal(importAudit.actorRole, 'staff');
  assert.ok(importAudit.ip);
  assert.equal(importAudit.userAgent, 'Golden Tender import audit test');
  assert.equal(await Audit.countDocuments({ action: 'import.complete', target: preview.split('/').at(-1) }), 1);
  const draft = await Tender.findOne({ reference: 'GT-IMPORT-001' }).lean();
  assert.ok(draft);
  assert.equal(await Tender.countDocuments({ reference: draft.reference }), 1);
  const noticePath = '/tenders/' + draft.slug;
  await request(runtime.app).get(noticePath).expect(404);
  await request(runtime.app).get('/tenders?q=GT-IMPORT-001').expect(200).expect(/No tenders found/);

  const staffPath = '/admin/tenders/' + draft._id;
  await post(staff, staffPath, staffPath + '/publication', { action: 'publish' });
  const published = await request(runtime.app).get(noticePath).expect(200).expect(/District library retrofit/);
  assert.doesNotMatch(published.text, /GT-IMPORT-001/);
  assert.match(published.headers['content-security-policy'], /object-src 'none'/);
  assert.match(draft.publicReference, /^(?:0[1-9]|1[0-2])-GT-\d{6,}$/);
  await request(runtime.app).get('/tenders').query({ q: draft.publicReference, state: 'Maharashtra' }).expect(200).expect(/District library retrofit/);
  await request(runtime.app).get('/tenders?q=GT-IMPORT-001').expect(200).expect(/No tenders found/);

  const correction = await importFile(staff, 'correction.csv');
  await staff.get(correction).expect(200).expect(/Apply correction/).expect(/Select all corrections on this page/).expect(/Apply all 1 corrections across every row/);
  await post(staff, correction, correction + '/commit', { correction: 1 });
  await request(runtime.app).get(noticePath).expect(200).expect(/revised date/);
  const corrected = await Tender.findById(draft._id).lean();
  assert.match(corrected.amendments[0]?.note || '', /Source correction/);
  assert.equal(corrected.publication, 'published');
  assert.equal(corrected.closingDate, '2099-02-01');
  assert.equal(corrected.state, 'Maharashtra');
  assert.equal(corrected.status, 'open');
  assert.equal(await ImportRun.countDocuments({ status: 'complete' }), 2);
  assert.equal(await Audit.countDocuments({ actor: adminUser._id, action: 'import.complete' }), 2);

  const searchApp = createApp({ ...runtime.config, searchMode: 'text', indexing: true, sitemapCacheMs: 0 }, { store: new MemoryStore() });
  assert.equal(corrected.publicReference, draft.publicReference);
  await request(searchApp).get('/tenders').query({ q: draft.publicReference, sort: 'closing-soon' }).expect(200).expect(/revised date/);
  await request(searchApp).get('/tenders?q=gtimport001').expect(200).expect(/No tenders found/);
  await request(searchApp).get('/tenders?q=library').expect(200).expect(/revised date/);
  await request(searchApp).get('/sitemap.xml').expect(200).expect(new RegExp(draft.slug));
  const textSitemap = await request(searchApp).get('/sitemap.txt').expect(200).expect('Content-Type', /text\/plain/);
  assert.ok(textSitemap.text.split('\n').includes(runtime.config.origin + noticePath));
  await request(runtime.app).get('/sitemap.txt').expect(200, '');
  await Tender.updateOne({ _id: draft._id }, { $set: { visibility: 'restricted' } });
  await request(searchApp).get(noticePath).expect(404);
  await request(searchApp).get('/tenders?q=gtimport001').expect(200).expect(/No tenders found/);
  const sitemap = await request(searchApp).get('/sitemap.xml').expect(200);
  assert.doesNotMatch(sitemap.text, new RegExp(draft.slug));
  await request(searchApp).get('/sitemap.txt').expect(200).expect((response) => {
    assert.ok(!response.text.split('\n').includes(runtime.config.origin + noticePath));
  });
  await Tender.updateOne({ _id: draft._id }, { $set: { visibility: 'public' } });

  const staffPage = await staff.get(staffPath).expect(200);
  const docs = staffPath + '/documents';
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  await staff.post(docs).field('label', 'Tender schedule').attach('file', pdf, 'schedule.pdf').expect(403);
  await staff.post(docs).field('_csrf', csrfToken(staffPage.text)).field('label', 'Tender schedule')
    .attach('file', pdf, 'schedule.pdf').expect(303);
  const attachment = await Attachment.findOne({ tender: draft._id }).lean();
  const adminDocument = docs + '/' + attachment._id;
  const publicDocument = noticePath + '/documents/' + attachment._id;
  await staff.get(adminDocument).expect(404);
  await request(runtime.app).get(publicDocument).expect(404);
  await post(staff, staffPath, adminDocument, { action: 'release' }, 404);
  await post(staff, staffPath, adminDocument, { action: 'scan' }, 503);
  await post(staff, staffPath, adminDocument, { action: 'scan-release' }, 503);
  await request(runtime.app).get(publicDocument).expect(404);
  await Attachment.updateOne({ _id: attachment._id }, { scan: 'clean' });
  await staff.get(adminDocument).expect(200).expect('Content-Type', /application\/pdf/);
  await request(runtime.app).get(publicDocument).expect(404);
  const releasePage = await staff.get(staffPath).expect(200);
  await staff.post(adminDocument).set('User-Agent', 'Golden Tender document audit test').type('form').send({ _csrf: csrfToken(releasePage.text), action: 'release' }).expect(303);
  const documentAudit = await Audit.findOne({ action: 'attachment.release', target: String(attachment._id) }).lean();
  assert.equal(documentAudit.actorEmail, adminUser.email);
  assert.ok(documentAudit.ip);
  assert.equal(documentAudit.userAgent, 'Golden Tender document audit test');
  await request(runtime.app).get(publicDocument).expect(200).expect('Content-Disposition', /^attachment/);
  await Tender.updateOne({ _id: draft._id }, { visibility: 'restricted' });
  await request(runtime.app).get(publicDocument).expect(404);
  await Tender.updateOne({ _id: draft._id }, { visibility: 'public' });
});

test('public filter options follow published tenders and respect visibility and browse scope', async (t) => {
  const [first, second, draft, restricted, demo] = await Tender.create([
    { slug: 'facet-first', state: 'Facet State', city: 'Facet City', department: 'Facet Department', category: 'Facet Category', publication: 'published' },
    { slug: 'facet-second', state: 'Facet State', city: 'Second City', category: 'Second Category', publication: 'published' },
    { slug: 'facet-draft', state: 'New State', city: 'New City', category: 'New Category', department: 'New Department' },
    { slug: 'facet-restricted', state: 'Restricted State', publication: 'published', visibility: 'restricted' },
    { slug: 'facet-demo', state: 'Demo State', publication: 'published', demo: true },
  ].map((record) => ({ title: record.slug, status: 'open', ...record })));
  const directory = await Directory.create({ kind: 'state', name: 'Facet State', slug: 'facet-state' });
  t.after(async () => {
    await Tender.deleteMany({ _id: { $in: [first._id, second._id, draft._id, restricted._id, demo._id] } });
    await Directory.deleteOne({ _id: directory._id });
  });

  const publicSite = request(runtime.app);
  const initial = await publicSite.get('/tenders').expect(200);
  assert.match(initial.text, /<option value="Facet State"/);
  assert.match(initial.text, /<option value="Facet City"/);
  assert.match(initial.text, /<option value="Facet Category"/);
  assert.match(initial.text, /<option value="Demo State"/);
  assert.doesNotMatch(initial.text, /<option value="(?:New State|Restricted State)"/);

  const home = await publicSite.get('/').expect(200);
  assert.match(home.text, /data-phrases=/);
  assert.doesNotMatch(home.text, /Popular categories/);
  assert.match(home.text, /Explore opportunities/);
  assert.match(home.text, /By category/);
  assert.match(home.text, /By state/);
  assert.doesNotMatch(home.text, /New State|Restricted State/);
  const suggestions = await publicSite.get('/api/tender-suggestions').query({ q: 'Facet' }).expect(200);
  assert.ok(suggestions.body.suggestions.some(item => item.href === '/tenders/facet-first'));
  assert.ok(suggestions.body.suggestions.some(item => item.label === 'Facet Department'));
  assert.ok(!suggestions.body.suggestions.some(item => item.href === '/tenders/facet-restricted'));
  await publicSite.get('/api/tender-suggestions').query({ q: 'New Department' }).expect(200, { suggestions: [] });

  const production = request(createApp({ ...runtime.config, production: true }, { store: new MemoryStore() }));
  await production.get('/api/tender-suggestions').query({ q: 'Demo State' }).expect(200, { suggestions: [] });
  await production.get('/tenders').expect(200).expect((response) => {
    assert.match(response.text, /<option value="Facet State"/);
    assert.doesNotMatch(response.text, /<option value="Demo State"/);
  });
  await publicSite.get('/browse/state/facet-state').expect(301).expect('Location', '/tenders?state=Facet+State');
  await publicSite.get('/tenders?state=Facet+State').expect(200).expect((response) => {
    assert.match(response.text, /<option value="Facet City"/);
    assert.match(response.text, /<option value="Facet State" selected/);
  });

  await Tender.updateOne({ _id: draft._id }, { publication: 'published' });
  await publicSite.get('/tenders').expect(200).expect(/<option value="New State"/).expect(/<option value="New City"/)
    .expect(/<option value="New Category"/);
  await publicSite.get('/tenders?state=New+State').expect(200).expect((response) => {
    const citySelect = response.text.match(/<select name="city"[\s\S]*?<\/select>/)?.[0] || '';
    assert.match(citySelect, /<option value="New City"/);
    assert.doesNotMatch(citySelect, /<option value="Facet City"/);
  });
  await publicSite.get('/tenders?city=New+City').expect(200).expect((response) => {
    const stateSelect = response.text.match(/<select name="state"[\s\S]*?<\/select>/)?.[0] || '';
    assert.match(stateSelect, /<option value="New State"/);
    assert.doesNotMatch(stateSelect, /<option value="Facet State"/);
    assert.match(response.text, /data-filter-relations=/);
  });
  await publicSite.get('/api/tender-suggestions').query({ q: 'New Department' }).expect(200).expect(response => assert.ok(response.body.suggestions.some(item => item.label === 'New Department')));
  await Tender.updateOne({ _id: first._id }, { publication: 'archived' });
  await publicSite.get('/api/tender-suggestions').query({ q: 'Facet Department' }).expect(200, { suggestions: [] });
  await publicSite.get('/tenders').expect(200).expect((response) => {
    assert.match(response.text, /<option value="Facet State"/);
    assert.doesNotMatch(response.text, /<option value="(?:Facet City|Facet Category)"/);
  });
  await Tender.deleteOne({ _id: second._id });
  await publicSite.get('/tenders?state=Facet+State').expect(200).expect(/No tenders found/).expect((response) => {
    assert.doesNotMatch(response.text, /<option value="(?:Facet State|Second City|Second Category)"/);
  });
});

test('published discovery pages and sitemap use the same canonical and indexing rules', async (t) => {
  const state = 'Coverage State';
  const city = 'Coverage City';
  const category = 'Coverage Category';
  const authority = 'Coverage Authority';
  const directory = await Directory.create([
    { kind: 'state', name: state, slug: 'coverage-state' },
    { kind: 'city', name: city, slug: 'coverage-city', parent: state },
    { kind: 'category', name: category, slug: 'coverage-category' },
    { kind: 'subcategory', name: 'Coverage subcategory', slug: 'coverage-subcategory', parent: category },
    { kind: 'authority', name: authority, slug: 'coverage-authority', url: 'https://example.org/authority' },
    { kind: 'state', name: 'Empty coverage', slug: 'empty-coverage' },
  ]);
  const rows = await Tender.create([
    { slug: 'coverage-open', status: 'open' }, { slug: 'coverage-closed', status: 'closed' },
    { slug: 'coverage-third', status: 'open' }, { slug: 'coverage-private', visibility: 'restricted' },
    { slug: 'coverage-draft', publication: 'draft' }, { slug: 'coverage-demo', demo: true },
  ].map((entry) => ({
    title: 'Notice ' + entry.slug, publication: 'published', state, city, category, authority,
    subcategory: 'Coverage subcategory', summary: 'A public tender summary.', closingDate: '2099-02-01', publishedAt: new Date('2025-01-01'), ...entry
  })));
  t.after(async () => {
    await Tender.deleteMany({ _id: { $in: rows.map((row) => row._id) } });
    await Directory.deleteMany({ _id: { $in: directory.map((row) => row._id) } });
  });
  const origin = 'https://tenders.example.org';
  const config = { ...runtime.config, origin, production: true, indexing: true, sitemapCacheMs: 500, googleVerificationFile: 'googleconfigured123.html' };
  const site = request(createApp(config, { store: new MemoryStore() }));
  await site.get('/googleconfigured123.html').expect(200).expect('X-Robots-Tag', 'noindex').expect('google-site-verification: googleconfigured123.html');
  await site.get('/googlecad80e2aebc2a405.html').expect(200).expect(/google-site-verification:/);
  await site.get('/googlemissing123.html').expect(404);
  const expected = ['/services', '/about', '/help'];
  const robots = await site.get('/robots.txt').set('Host', 'wrong.example.org').expect(200).expect('Content-Type', /text\/plain/)
    .expect(/User-agent: OAI-SearchBot/)
    .expect(/Sitemap: https:\/\/tenders\.example\.org\/sitemap\.xml/);
  assert.doesNotMatch(robots.text, /Disallow: \/tenders\?\*/);
  await site.get('/llms.txt').expect(200).expect('Content-Type', /text\/plain/).expect(/# Golden Tender/).expect(/Coverage State/);
  await site.get('/tenders/state/coverage-state').expect(200).expect(/index,follow/).expect(/"@type":"ItemList"/);
  await site.get('/tenders/city/coverage-city').expect(200).expect(/index,follow/);
  await site.get('/tenders/category/coverage-category').expect(200).expect(/index,follow/);
  await site.get('/tenders/state/unknown-coverage').expect(404);
  await site.get('/contact').expect(200).expect(/"@type":"ContactPage"/).expect(/index,follow/);
  await site.get('/guides').expect(200);
  await site.get('/guides/find-government-tenders').expect(200);
  await site.get('/.well-known/llms.txt').expect(200).expect('Content-Type', /text\/plain/).expect(/# Golden Tender/);
  await site.get('/llms-full.txt').expect(200).expect('Content-Type', /text\/plain/).expect(/coverage-open/).expect((response) => {
    assert.doesNotMatch(response.text, /coverage-(private|draft|demo)/);
  });
  await site.get('/').expect(200).expect('Link', `<${origin}/>; rel="canonical"`).expect(/hreflang="en-IN"/).expect(/SearchAction/);
  await site.get('/help').expect(200).expect(/"@type":"FAQPage"/).expect(/class="help-accordion"/)
    .expect(/What is a tender\?/).expect(/What is EMD\?/).expect(/What is a bank guarantee \(BG\)\?/)
    .expect(/Can small businesses and MSMEs bid for tenders\?/).expect(/How does Golden Tender help me\?/).expect(/How do I get started\?/)
    .expect(/href="\/callback"/);
  const sitemapXml = await site.get('/sitemap.xml').expect(200).expect('Content-Type', /application\/xml/).expect(/<urlset/);
  for (const path of ['/tenders/state/coverage-state', '/tenders/city/coverage-city', '/tenders/category/coverage-category']) {
    assert.ok(sitemapXml.text.includes(`<loc>${origin}${path}</loc>`), path);
  }
  await site.get('/site-map').expect(200).expect(/href="\/llms-full\.txt"/);
  assert.match(sitemapXml.headers['content-security-policy'], /default-src 'none'; style-src 'unsafe-inline'; img-src data:/);
  assert.doesNotMatch(sitemapXml.text, /sitemapindex|xml-stylesheet/);
  assert.match(sitemapXml.text, /<loc>[^<]+\/tenders\/coverage-open<\/loc>\n {4}<lastmod>[^<]+<\/lastmod>\n {4}<changefreq>weekly<\/changefreq>\n {4}<priority>0\.7<\/priority>/);
  for (const path of expected) {
    assert.ok(sitemapXml.text.includes(`<loc>${origin}${path}</loc>`), path);
    await site.get(path).set('Host', 'wrong.example.org').expect(200).expect((response) => {
      assert.ok(response.text.includes(`rel="canonical" href="${origin}${path}"`), path);
      assert.match(response.text, /name="robots" content="index,follow"/);
      assert.match(response.text, /name="description" content="[^"]+"/);
      assert.match(response.text, /"@type":"BreadcrumbList"/);
    });
  }
  assert.doesNotMatch(sitemapXml.text, /\/browse(?:\/|<)/);
  await site.get('/browse').expect(301).expect('Location', '/tenders');
  await site.get('/browse/state').expect(301).expect('Location', '/tenders');
  await site.get('/browse/state/coverage-state').expect(301).expect('Location', '/tenders?state=Coverage+State');
  await site.get('/browse/city/coverage-city').expect(301).expect('Location', '/tenders?city=Coverage+City&state=Coverage+State');
  await site.get('/browse/category/coverage-category').expect(301).expect('Location', '/tenders?category=Coverage+Category');
  await site.get('/browse/authority/coverage-authority').expect(301).expect('Location', '/tenders?authority=Coverage+Authority');
  await site.get('/tenders/coverage-closed').expect(200).expect(/href="\/tenders\?city=Coverage\+City&amp;state=Coverage\+State"/).expect(/index,follow/)
    .expect(/"@type":"CreativeWork"/).expect(/name="geo\.placename" content="Coverage City, Coverage State, India"/);
  await site.get('/browse/state/empty-coverage').expect(301).expect('Location', '/tenders?state=Empty+coverage');
  await site.get('/tenders?state=Empty+coverage').expect(200).expect(/No tenders found/).expect(/noindex,nofollow/);
  await site.get('/browse/state/unknown-coverage').expect(404).expect(/HTTP 404/);
  await site.get('/tenders?page=1&state=Coverage+State').expect(200).expect(/noindex,nofollow/);
  await site.get('/assets/social-preview.png').expect(200).expect('Content-Type', /image\/png/);
  await site.get('/assets/favicon.svg').expect(200).expect('Content-Type', /image\/svg/);
  assert.match(sitemapXml.text, /coverage-open/);
  assert.doesNotMatch(sitemapXml.text, /coverage-(private|draft|demo)/);
  await Tender.updateOne({ _id: rows[0]._id }, { publication: 'archived' });
  await site.get('/tenders/coverage-open').expect(404);
  await delay(510);
  await site.get('/sitemap.xml').expect(200).expect((response) => assert.doesNotMatch(response.text, /coverage-open/));

  const nonIndexed = request(createApp({ ...config, indexing: false }, { store: new MemoryStore() }));
  await nonIndexed.get('/robots.txt').expect(200).expect('X-Robots-Tag', 'noindex, nofollow').expect(/^User-agent: \*\nDisallow: \/\n$/);
  const failingSite = request(createApp({ ...config, sitemapCacheMs: 0 }, { store: new MemoryStore() }));
  const originalContentFind = Content.find;
  Content.find = () => ({ lean: () => Promise.reject(new Error('Simulated DB outage')) });
  try {
    await failingSite.get('/sitemap.xml').expect(500);
  } finally {
    Content.find = originalContentFind;
  }
  const privateSite = request(createApp({ ...config, indexing: false, stagingPassword: 'staging-test-long-password' }, { store: new MemoryStore() }));
  await privateSite.get('/').expect(401).expect('X-Robots-Tag', 'noindex, nofollow');
  await privateSite.get('/').auth('staging', 'staging-test-long-password').expect(200).expect(/noindex,nofollow/);
  await privateSite.get('/healthz').expect(200);
});

test('shared production traffic limits preserve normal browsing, isolate search and ignore forged forwarding', async () => {
  const config = {
    ...runtime.config, production: true, trustProxy: ['127.0.0.1', '::1'], traffic: {
      ...runtime.config.traffic, PAGE: { limit: 5, windowMs: 3000 }, SEARCH: { limit: 2, windowMs: 3000 },
    }
  };
  const instance = () => request(createApp(config, { store: new MemoryStore() }));
  const one = instance();
  const two = instance();
  const visit = (app, path, ip, forged = '203.0.113.72') => app.get(path).set('X-Forwarded-For', `${forged}, ${ip}`);
  const repeat = '198.51.100.32';
  for (let index = 0; index < 3; index++) await visit(one, '/', repeat).expect(200);
  await visit(one, '/assets/app.js?v=1', repeat).expect(200);
  await visit(two, '/healthz', repeat).expect(200);
  await visit(two, '/tenders', repeat).expect(200);
  await visit(one, '/browse', repeat).expect(301);
  const blocked = await visit(two, '/', repeat, '203.0.113.99').expect(429).expect(/HTTP 429/).expect(/Too many requests/);
  assert.ok(Number(blocked.headers['retry-after']) >= 1 && Number(blocked.headers['retry-after']) <= 3);
  const search = '198.51.100.33';
  await visit(one, '/tenders?q=one', search).expect(200);
  await visit(two, '/tenders?q=two', search).expect(200);
  await visit(two, '/tenders?q=three', search).expect(429);
  await visit(one, '/', search).expect(200);
  await delay(3050);
  await visit(two, '/', repeat).expect(200);
});

test('server errors use a request reference and traffic-store failures honour each policy', async () => {
  const store = new MemoryStore();
  store.get = (_id, callback) => callback(new Error('Sensitive diagnostic details'));
  const secret = runtime.config.sessionSecret;
  const sid = 'controlled-server-error';
  const signature = createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
  const site = request(createApp(runtime.config, { store }));
  const failed = await site.get('/').set('Cookie', `gt.sid=${encodeURIComponent(`s:${sid}.${signature}`)}`).expect(500);
  assert.match(failed.text, /HTTP 500/);
  assert.ok(failed.text.includes(failed.headers['x-request-id']));
  assert.doesNotMatch(failed.text, /Sensitive diagnostic details/);

  const increment = TrafficCounter.collection.findOneAndUpdate;
  TrafficCounter.collection.findOneAndUpdate = async () => { throw new Error('Controlled counter outage'); };
  try {
    const app = createApp({ ...runtime.config, production: true, trustProxy: 1 }, { store: new MemoryStore() });
    const agent = request.agent(app);
    await agent.get('/tenders').expect(200);
    const contact = await agent.get('/contact').set('X-Forwarded-Proto', 'http').expect(200);
    const cookies = contact.headers['set-cookie'] || [];
    assert.equal(cookies.length, 0, 'HTTP must not issue a production session cookie');
    const form = await agent.get('/contact').set('X-Forwarded-Proto', 'https').expect(200);
    const cookie = form.headers['set-cookie'][0].split(';')[0];
    await agent.post('/contact').set('X-Forwarded-Proto', 'https').set('Cookie', cookie).type('form')
      .send({ _csrf: csrfToken(form.text) }).expect(503).expect('Retry-After', '30');
  } finally {
    TrafficCounter.collection.findOneAndUpdate = increment;
  }
});

test('credential failures, destination email limits and concurrent imports use independent guards', async (t) => {
  const user = await testUser('traffic-operator@example.org', 'staff', 'tenders');
  t.after(async () => User.deleteOne({ _id: user._id }));
  const config = {
    ...runtime.config, traffic: {
      ...runtime.config.traffic, LOGIN_IP: { limit: 2, windowMs: 15_000 },
      LOGIN_ACCOUNT: { limit: 1, windowMs: 15_000 }, MAIL_DESTINATION: { limit: 2, windowMs: 15_000 },
    }, importConcurrency: 1
  };
  const app = createApp(config, { store: new MemoryStore() });
  const staff = request.agent(app);
  const wrong = await login(staff, user.email, 'wrong password');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.ratelimit, undefined);
  const started = Date.now();
  assert.equal((await login(staff, user.email)).status, 303);
  assert.ok(Date.now() - started >= 750, 'The account delay must still permit a valid password');

  for (const address of ['no-traffic-1@example.org', 'no-traffic-2@example.org']) {
    await post(staff, '/recover', '/recover', { email: address }, 200);
  }
  await post(staff, '/recover', '/recover', { email: 'no-traffic-1@example.org' }, 200);
  const blockedMail = await post(staff, '/recover', '/recover', { email: 'NO-TRAFFIC-1@EXAMPLE.ORG' }, 429);
  assert.ok(Number(blockedMail.headers['retry-after']) > 0);
  assert.equal(blockedMail.headers.ratelimit, undefined);
  await post(staff, '/recover', '/recover', { email: 'no-traffic-2@example.org' }, 200);

  const lock = await TrafficCounter.create({ _id: 'import-slot:0', owner: 'integration-test', expiresAt: new Date(Date.now() + 60_000) });
  t.after(async () => TrafficCounter.deleteOne({ _id: lock._id, owner: lock.owner }));
  const imports = await staff.get('/admin/imports').expect(200);
  await staff.post('/admin/imports').field('_csrf', csrfToken(imports.text)).attach('file', fixture('new-tender.csv'))
    .expect(429).expect(/Imports are busy/);
  assert.equal(await ImportRun.countDocuments({ actor: user._id }), 0);
  await TrafficCounter.updateOne({ _id: lock._id, owner: lock.owner }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  await importFile(staff, 'new-tender.csv');
  assert.equal(await TrafficCounter.exists({ _id: lock._id }), null, 'An expired reservation is reclaimed and released.');
  await staff.post('/admin/imports').field('_csrf', csrfToken(imports.text)).attach('file', Buffer.from('title\n'), 'invalid.csv').expect(422);
  assert.equal(await TrafficCounter.exists({ _id: lock._id }), null, 'A rejected import also releases the slot.');
  await ImportRun.deleteMany({ actor: user._id });

  const attempt = request.agent(app);
  assert.equal((await login(attempt, 'unknown-account@example.org', 'wrong password')).status, 401);
  const refused = await login(attempt, 'different-account@example.org', 'wrong password');
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers['retry-after']) > 0);
});

test('account tokens expire and are single-use, saves are owned, and alert retries deduplicate', async () => {
  const userEmail = 'reader@example.org';
  const reader = request.agent(runtime.app);
  await reader.get('/register').expect(404);
  await reader.post('/register').type('form').send({ name: 'No CSRF', email: userEmail, password }).expect(403);
  await post(reader, '/login', '/register', { name: 'Reader', email: userEmail }, 404);
  const pendingReader = await User.create({ name: 'Reader', email: userEmail });
  await queueVerificationCode(pendingReader._id, runtime.config);
  const messages = [];
  const transport = async (message) => { messages.push(message); return 'test'; };
  assert.equal(await processMail(runtime.config, transport), true);
  const code = messages[0].text.match(/verification code is: (\d{6})/)[1];
  const user = await User.findOne({ email: userEmail }).lean();
  assert.equal(user.verificationCode.hash.length, 64);
  assert.notEqual(user.verificationCode.hash, code);
  const wrong = code === '000000' ? '000001' : '000000';
  const verify = (value, status) => post(reader, '/verify-code', '/verify-code', { email: userEmail, code: value, password }, status);
  await verify(wrong, 422);
  assert.equal((await User.findById(user._id).lean()).verificationCode.attempts, 1);
  await User.updateOne({ _id: user._id }, { $set: { 'verificationCode.expiresAt': new Date(0) } });
  await verify(code, 422);
  await User.updateOne({ _id: user._id }, { $set: { 'verificationCode.expiresAt': new Date(Date.now() + 60_000) } });
  await verify(code, 303);
  await verify(code, 422);
  await login(reader, userEmail).then((response) => assert.equal(response.status, 303));
  await reader.get('/admin').expect(403);
  const tender = await Tender.findOne({ reference: 'GT-IMPORT-001' }).lean();
  const tenderPath = '/tenders/' + tender.slug;
  await post(reader, tenderPath, '/account/tenders/save', { slug: tender.slug });
  await post(reader, '/tenders?state=Maharashtra', '/account/searches/save', { label: 'Maharashtra tenders', state: 'Maharashtra' });
  await post(reader, '/account', '/account/settings', { name: 'Reader', alerts: 'yes' });
  await reader.get('/account').expect(200).expect(/Maharashtra tenders/).expect(/revised date/);
  const saved = await SavedTender.findOne({ tender: tender._id }).lean();
  const another = await testUser('another@example.org');
  const outsider = request.agent(runtime.app);
  await login(outsider, another.email).then((response) => assert.equal(response.status, 303));
  await post(outsider, '/account', `/account/tenders/${saved._id}/remove`, {});
  assert.ok(await SavedTender.exists({ _id: saved._id }));
  await findAlertMatches(runtime.config);
  await findAlertMatches(runtime.config);
  const alert = await Job.findOne({ kind: 'alert', user: user._id, tender: tender._id }).lean();
  assert.ok(alert);
  assert.equal(await Job.countDocuments({ kind: 'alert' }), 1);
  await processMail(runtime.config, async () => { throw new Error('Temporary provider failure'); });
  assert.equal((await Job.findById(alert._id).lean()).attempts, 1);
  await Job.updateOne({ _id: alert._id }, { $set: { nextAt: new Date(0) } });
  await processMail(runtime.config, transport);
  assert.equal((await Job.findById(alert._id).lean()).status, 'sent');
  assert.match(messages[1].subject, /Tender alert/);
  await findAlertMatches(runtime.config);
  assert.equal(await processMail(runtime.config, transport), false);
  const unsubscribe = new URL(messages[1].headers['List-Unsubscribe'].slice(1, -1)).pathname;
  await request(runtime.app).post(unsubscribe).type('form').send({ 'List-Unsubscribe': 'One-Click' }).expect(200);
  assert.equal((await User.findById(user._id).lean()).alerts, false);

  await post(reader, '/recover', '/recover', { email: userEmail }, 200);
  await processMail(runtime.config, transport);
  const resetLink = new URL(messages[2].text.match(/http[^\s]+/)[0]).pathname;
  await User.updateOne({ _id: user._id }, { $set: { 'recovery.expiresAt': new Date(0) } });
  await reader.get(resetLink).expect(400);
  await User.updateOne({ _id: user._id }, { $set: { 'recovery.expiresAt': new Date(Date.now() + 60000) } });
  const newPassword = 'New and different test password';
  await post(reader, resetLink, resetLink, { password: newPassword });
  await reader.get(resetLink).expect(400);
  await reader.get('/account').expect(302);
  await login(reader, userEmail, newPassword).then((response) => assert.equal(response.status, 303));
});

test('production and localhost use the website two-factor policy', async (t) => {
  const prior = await SiteSettings.findById('site').lean();
  t.after(async () => {
    if (!prior) await SiteSettings.deleteOne({ _id: 'site' });
    else if (prior.mfaRequired === undefined) await SiteSettings.updateOne({ _id: 'site' }, { $unset: { mfaRequired: '' } });
    else await SiteSettings.updateOne({ _id: 'site' }, { $set: { mfaRequired: prior.mfaRequired } });
  });
  await SiteSettings.updateOne({ _id: 'site' }, { $set: { mfaRequired: true } }, { upsert: true });
  const employee = await testUser('mfa-staff@example.org', 'admin');
  const config = loadConfig({
    NODE_ENV: 'production', APP_ORIGIN: 'https://tenders.example.org', TRUST_PROXY_HOPS: '1',
    SESSION_SECRET: runtime.config.sessionSecret, MONGODB_URI: runtime.config.mongoUri, MONGODB_DB_NAME: runtime.config.database,
    BREVO_API_KEY: 'test-key', BREVO_SENDER_EMAIL: 'sender@example.org'
  });
  const production = request(createApp(config, { store: new MemoryStore() }));
  await production.get('/healthz').expect(200).expect({ status: 'ok' });
  let sessionCookie;
  const call = async (method, path, body) => {
    const pending = production[method](path).set('X-Forwarded-Proto', 'https');
    if (sessionCookie) pending.set('Cookie', sessionCookie);
    if (body) pending.type('form').send(body);
    const response = await pending;
    if (response.headers['set-cookie']) sessionCookie = response.headers['set-cookie'][0].split(';')[0];
    return response;
  };
  const signIn = await call('get', '/login');
  assert.match(signIn.headers['set-cookie'][0], /; Secure/);
  const signedIn = await call('post', '/login', { _csrf: csrfToken(signIn.text), email: employee.email, password });
  assert.equal(signedIn.headers.location, '/staff-auth');
  assert.equal((await call('get', '/admin')).status, 302);
  const challenge = await call('get', '/staff-auth');
  const secret = challenge.text.match(/class="setup-code">([A-Z2-7]+)</)?.[1];
  assert.ok(secret);
  const code = new TOTP({ secret: Secret.fromBase32(secret) }).generate();
  const authenticated = await call('post', '/staff-auth', { _csrf: csrfToken(challenge.text), code });
  assert.equal(authenticated.headers.location, '/admin');
  const dashboard = await call('get', '/admin');
  assert.equal(dashboard.status, 200);
  assert.equal((await call('get', '/login')).headers.location, '/admin');
  assert.doesNotMatch(dashboard.text, new RegExp(secret));
  const stored = await User.findById(employee._id).select('+mfaSecret').lean();
  assert.ok(stored.mfaSecret);
  assert.notEqual(stored.mfaSecret, secret);
  assert.equal(stored.mfaPersonalEnabled, false);
  await User.collection.updateOne({ _id: employee._id }, { $unset: { mfaPersonalEnabled: '' } });
  await migrateMfaPreferences();
  assert.equal((await User.findById(employee._id).lean()).mfaPersonalEnabled, true);
});

test('personal two-factor preferences survive global changes and protect every role', async (t) => {
  const timestamp = Date.now();
  // Keep successive authenticator codes in the same 30-second window.
  t.mock.method(Date, 'now', () => timestamp);
  const prior = await SiteSettings.findById('site').lean();
  t.after(async () => {
    if (!prior) await SiteSettings.deleteOne({ _id: 'site' });
    else if (prior.mfaRequired === undefined) await SiteSettings.updateOne({ _id: 'site' }, { $unset: { mfaRequired: '' } });
    else await SiteSettings.updateOne({ _id: 'site' }, { $set: { mfaRequired: prior.mfaRequired } });
  });
  const rootUser = await testUser('global-mfa-root@example.org', 'superadmin');
  const adminUser = await testUser('global-mfa-admin@example.org', 'admin');
  const customer = await testUser('personal-mfa@example.org');
  const ordinary = await testUser('global-mfa-user@example.org');
  const staff = await testUser('global-mfa-staff@example.org', 'staff');
  const salesman = await testUser('global-mfa-sales@example.org', 'salesman');
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const root = request.agent(app);
  const manager = request.agent(app);
  const member = request.agent(app);
  for (const [agent, user] of [[root, rootUser], [manager, adminUser], [member, customer]]) {
    assert.equal((await login(agent, user.email)).status, 303);
  }
  const settings = '/admin/settings';
  const global = settings + '/two-factor';
  const personal = '/account/two-factor';
  await root.get(settings + '?tab=security').expect(200).expect(/Enable for website/);
  await post(manager, settings, global, { action: 'enable' }, 403);
  await member.get(personal).expect(200).expect(/Enable personal two-factor/);
  const setupPage = await member.get(personal + '?change=enable').expect(200);
  const seed = setupPage.text.match(/class="setup-code">([A-Z2-7]+)</)?.[1];
  assert.ok(seed);
  const currentCode = (key, offset = 0) => new TOTP({ secret: Secret.fromBase32(key) }).generate({
    timestamp: Date.now() + offset * 30_000,
  });
  const earlyCode = currentCode(seed, -1);
  await post(member, personal + '?change=enable', personal, { action: 'enable', code: earlyCode, password: 'wrong' }, 401);
  await post(member, personal + '?change=enable', personal, { action: 'enable', code: earlyCode, password });
  assert.equal((await User.findById(customer._id).lean()).mfaPersonalEnabled, true);
  await member.get(personal).expect(200).expect(/Disable personal two-factor/);
  await post(root, settings, global, { action: 'enable' });
  await manager.get('/admin').expect(303).expect('Location', '/login');
  await root.get(settings).expect(303).expect('Location', '/login');
  assert.equal((await login(root, rootUser.email)).headers.location, '/staff-auth');
  const challenge = await root.get('/staff-auth').expect(200);
  const rootSeed = challenge.text.match(/class="setup-code">([A-Z2-7]+)</)?.[1];
  assert.ok(rootSeed);
  await post(root, '/staff-auth', '/staff-auth', { code: currentCode(rootSeed) });
  assert.equal((await User.findById(rootUser._id).lean()).mfaPersonalEnabled, false);
  for (const user of [adminUser, ordinary, staff, salesman]) {
    const account = request.agent(app);
    assert.equal((await login(account, user.email)).headers.location, '/staff-auth');
    await account.get('/account').expect(302).expect('Location', '/login');
  }
  await post(root, settings, global, { action: 'disable' });
  await root.get(settings + '?tab=security').expect(200).expect(/Enable for website/);
  const globalOnly = request.agent(app);
  assert.equal((await login(globalOnly, rootUser.email)).headers.location, '/super-admin');
  assert.equal((await login(request.agent(app), ordinary.email)).headers.location, '/account');
  const optedIn = request.agent(app);
  assert.equal((await login(optedIn, customer.email)).headers.location, '/staff-auth');
  const secondCode = currentCode(seed);
  await post(optedIn, '/staff-auth', '/staff-auth', { code: secondCode });
  const disable = personal + '?change=disable';
  await post(optedIn, disable, personal, { action: 'disable', code: secondCode }, 401);
  await post(optedIn, disable, personal, { action: 'disable', code: currentCode(seed, 1) });
  const disabled = await User.findById(customer._id).select('+mfaSecret').lean();
  assert.equal(disabled.mfaPersonalEnabled, false);
  assert.equal(disabled.mfaSecret, undefined);
  assert.equal((await login(request.agent(app), customer.email)).headers.location, '/account');
});

test('salesmen submit client requests and administrators review them and email credentials', async () => {
  const config = { ...runtime.config, mailTransport: 'onboarding-test' };
  const app = createApp(config, { store: new MemoryStore() });
  const owner = await testUser('sales-root@example.org', 'superadmin');
  const manager = await testUser('sales-manager@example.org', 'admin');
  const root = request.agent(app);
  const admin = request.agent(app);
  await login(root, owner.email).then((response) => assert.equal(response.status, 303));
  await login(admin, manager.email).then((response) => assert.equal(response.status, 303));

  const salesForm = '/admin/salesmen/new';
  const common = { phone: '9876543210', state: 'Maharashtra', city: 'Pune' };
  const salesman1 = { ...common, name: 'Sales One', email: 'sales-one@example.org', password: 'Sales001' };
  const salesman2 = { ...common, name: 'Sales Two', email: 'sales-two@example.org', password: 'Sales002' };
  await post(admin, salesForm, salesForm, { ...salesman1, password: 'lowercase' }, 422);
  const first = await post(admin, salesForm, salesForm, salesman1);
  const second = await post(root, salesForm, salesForm, salesman2);
  const staff = await User.find({ email: { $in: [salesman1.email, salesman2.email] } }).sort({ employeeId: 1 }).lean();
  assert.deepEqual(staff.map(({ employeeId }) => employeeId), ['SALES-001', 'SALES-002']);
  await admin.get(second.headers.location).expect(200).expect(/Employee SALES-002/);

  const sales = request.agent(app);
  const other = request.agent(app);
  assert.equal((await login(sales, salesman1.email, salesman1.password)).headers.location, '/salesman');
  assert.equal((await login(other, salesman2.email, salesman2.password)).headers.location, '/salesman');
  await sales.get('/admin/client-requests').expect(403);
  await sales.get('/admin/salesmen').expect(403);
  const submit = '/staff/clients/new';
  const client = { ...common, firstName: 'Client', lastName: 'One', businessName: 'Onboarding Works', gstNumber: '24abcde1234f1z5', email: 'onboard-client@example.org', paymentNote: 'UTR-ONBOARD-001' };
  await post(sales, submit, submit, { ...client, paymentNote: '' }, 422);
  await post(sales, submit, submit, { ...client, gstNumber: 'INVALID-GST' }, 422);
  await post(sales, submit, submit, client);
  await post(other, submit, submit, client, 409);
  const record = await ClientRequest.findOne({ email: client.email }).lean();
  assert.equal(record.gstNumber, '24ABCDE1234F1Z5');
  assert.equal(await User.exists({ email: client.email }), null);
  await other.get('/staff/clients').expect(200).expect((response) => assert.doesNotMatch(response.text, /Onboarding Works/));
  await post(other, '/staff/clients', `/staff/clients/${record._id}/called`, {}, 404);
  await post(sales, '/staff/clients', `/staff/clients/${record._id}/called`, {});

  const review = `/admin/client-requests/${record._id}`;
  await admin.get('/admin/client-requests').expect(200).expect(/Onboarding Works/);
  await root.get(review).expect(200).expect(/Sales One/);
  await post(admin, review, review, { action: 'approve', password: 'noupper7' }, 422);
  await post(root, review, review, { action: 'approve', password: 'Starter8' });
  const approved = await ClientRequest.findById(record._id).lean();
  assert.equal(approved.status, 'approved');
  const job = await Job.findOne({ user: approved.client, kind: 'client-welcome' }).lean();
  assert.ok(job.payload && !job.payload.includes('Starter8'));
  assert.equal(job.linkOrigin, config.origin);
  await post(admin, review, review, { action: 'approve', password: 'Starter8' }, 409);
  assert.equal(await Job.countDocuments({ user: approved.client, kind: 'client-welcome' }), 1);
  assert.equal(await processMail({ ...config, origin: 'https://worker.example.org' }, async (message) => {
    assert.equal(message.to, client.email);
    assert.match(message.text, /onboard-client@example\.org/);
    assert.match(message.text, /Initial password: Starter8/);
    assert.ok(message.text.includes(`Sign in: ${config.origin}/login`));
    assert.doesNotMatch(message.text, /worker\.example\.org/);
    return 'mock-client-welcome';
  }), true);
  assert.equal((await Job.findById(job._id).lean()).payload, undefined);
  assert.equal((await login(request.agent(app), client.email, 'Starter8')).headers.location, '/account');

  await post(sales, submit, submit, { ...client, email: 'onboard-rejected@example.org' });
  const rejected = await ClientRequest.findOne({ email: 'onboard-rejected@example.org' }).lean();
  const rejectPath = `/admin/client-requests/${rejected._id}`;
  await post(admin, rejectPath, rejectPath, { action: 'reject', reason: 'Incorrect business details' });
  assert.equal(await User.exists({ email: rejected.email }), null);
  const details = await admin.get(first.headers.location).expect(200);
  for (const [label, count] of [['Clients called', 1], ['Submitted today', 2], ['Approved', 1], ['Rejected', 1]]) {
    assert.ok(details.text.includes(`<dt>${label}</dt><dd class="tabular">${count}</dd>`));
  }
  await sales.get('/salesman').expect(200).expect(/Onboarding Works/).expect(/Clients called/);
});

test('admins and super admins can create customer accounts directly from the account register', async () => {
  const config = { ...runtime.config, mailTransport: 'account-register-test' };
  const app = createApp(config, { store: new MemoryStore() });
  const rootUser = await testUser('create-account-root@example.org', 'superadmin');
  const adminUser = await testUser('create-account-admin@example.org', 'admin');
  const staffUser = await testUser('create-account-staff@example.org', 'staff', 'enquiries');
  const root = request.agent(app);
  const admin = request.agent(app);
  const staff = request.agent(app);
  for (const [agent, user] of [[root, rootUser], [admin, adminUser], [staff, staffUser]]) {
    assert.equal((await login(agent, user.email)).status, 303);
  }
  const path = '/admin/accounts/new';
  await admin.get('/admin/accounts').expect(200).expect(/href="\/admin\/accounts\/new"/);
  await root.get('/admin/accounts').expect(200).expect(/Add account/);
  await staff.get(path).expect(403);
  await post(staff, '/staff', path, {}, 403);
  const profile = { firstName: 'Mira', lastName: 'Shah', email: 'DIRECT-CUSTOMER@EXAMPLE.ORG', phone: '', role: 'user' };
  await post(admin, path, path, { ...profile, role: 'superadmin' }, 403);
  for (const role of ['subscriber', 'operator', 'support']) {
    await post(root, path, path, { ...profile, role }, 403);
  }
  await admin.get(path).expect(200).expect(/Salesman/).expect((response) => assert.doesNotMatch(response.text, /option value="superadmin"/));
  await root.get(path).expect(200).expect(/option value="superadmin"/);
  const weakPassword = await post(admin, path, path, { ...profile, password: 'weak' }, 422);
  assert.doesNotMatch(weakPassword.text, /value="weak"/);
  const input = { ...profile, password: 'DirectStart32' };
  const response = await post(admin, path, path, input);
  const account = await User.findOne({ email: 'direct-customer@example.org' }, 'role verifiedAt phone').lean();
  assert.equal(account.role, 'user');
  assert.ok(account.verifiedAt);
  assert.equal(account.phone, undefined);
  assert.equal(response.headers.location, `/admin/accounts/${account._id}?created=1`);
  const details = await admin.get(response.headers.location).expect(200).expect(/login email is queued/).expect(/Mira Shah/);
  assert.doesNotMatch(details.text, /DirectStart32/);
  assert.equal((await login(request.agent(app), 'direct-customer@example.org', input.password)).headers.location, '/account');
  await post(root, path, path, input, 409).then((response) => assert.match(response.text, /already uses this email/));
  assert.equal(await Job.countDocuments({ user: account._id, kind: 'client-welcome' }), 1);
  const job = await Job.findOne({ user: account._id, kind: 'client-welcome' }).lean();
  assert.ok(job.payload && !job.payload.includes(input.password));
  assert.ok(await Audit.exists({ action: 'account.created', actor: adminUser._id, target: String(account._id) }));
  const rootResponse = await post(root, path, path, { ...input, email: 'second-direct-customer@example.org', businessName: 'Example Business' });
  await root.get(rootResponse.headers.location).expect(200).expect(/Example Business/);
  await root.get('/admin/accounts').query({ q: 'Example Business', role: 'user', status: 'active' })
    .expect(200).expect(/second-direct-customer@example.org/);
  await post(admin, path, path, { ...profile, email: 'direct-support@example.org', role: 'staff' }, 201);
  await root.get('/admin/accounts').query({ role: 'staff', status: 'invited' })
    .expect(200).expect(/direct-support@example.org/);
  const salesman = await post(admin, path, path, {
    ...input, email: 'direct-salesman@example.org',
    role: 'salesman', phone: '+91 55555 01000', state: 'Maharashtra', city: 'Pune'
  });
  await admin.get(salesman.headers.location).expect(200).expect(/Employee ID/);
  await admin.get('/admin/accounts').query({ q: 'direct-salesman', role: 'salesman', status: 'active' })
    .expect(200).expect(/direct-salesman@example.org/).expect(/value="salesman" selected>Salesman/);
  const edit = `/admin/accounts/${account._id}/edit`;
  const editor = await admin.get(edit).expect(200).expect(/Edit account role/);
  assert.doesNotMatch(editor.text, /name="(?:email|password|username|name)"/);
  await post(admin, edit, edit, { role: 'superadmin' }, 403);
  await post(admin, edit, edit, { role: 'staff', email: 'changed@example.org', name: 'Changed Name', password: 'ChangedPass12' });
  const updated = await User.findById(account._id).lean();
  assert.equal(updated.role, 'staff');
  assert.equal(updated.name, 'Mira Shah');
  assert.equal(updated.email, 'direct-customer@example.org');
  const newStaff = request.agent(app);
  assert.equal((await login(newStaff, updated.email, input.password)).headers.location, '/staff');
  await newStaff.get('/staff').expect(200).expect(/Your recent imports/).expect(/Assigned to you/);
});

test('Google sign-in requires provisioned accounts, rejects replay and links accounts through settings', async () => {
  const claims = new Map();
  const exchanges = [];
  const client = {
    generateAuthUrl(options) {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      for (const [key, value] of Object.entries(options)) url.searchParams.set(key, value);
      return url.href;
    },
    async getToken(options) {
      exchanges.push(options);
      return { tokens: { id_token: options.code } };
    },
    async verifyIdToken({ idToken, audience }) {
      assert.equal(audience, 'workflow.apps.googleusercontent.com');
      return { getPayload: () => claims.get(idToken) };
    },
  };
  const aliasOrigin = 'http://alias.example.org';
  const app = createApp({ ...runtime.config, originAliases: [aliasOrigin], googleClientId: 'workflow.apps.googleusercontent.com', googleClientSecret: 'private-test-secret' },
    { store: new MemoryStore(), googleClient: client });
  const begin = async (agent, from, path = '/auth/google') => {
    const page = await agent.get(from).expect(200);
    assert.doesNotMatch(page.text, /private-test-secret/);
    const start = await agent.post(path).type('form').send({ _csrf: csrfToken(page.text) }).expect(303);
    const consent = new URL(start.headers.location);
    assert.equal(consent.hostname, 'accounts.google.com');
    assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(consent.searchParams.get('nonce').length, 43);
    assert.equal(consent.searchParams.get('state').length, 43);
    return consent;
  };
  const done = (agent, consent, code, status) => agent.get('/auth/google/callback')
    .query({ code, state: consent.searchParams.get('state') }).expect(status);
  const google = request.agent(app);
  await google.get('/register').expect(404);
  await google.post('/auth/google').type('form').send({}).expect(403);
  const consent = await begin(google, '/login');
  claims.set('create-google', {
    sub: 'google-first', nonce: consent.searchParams.get('nonce'), name: 'Google reader',
    email: 'new-google@example.org', email_verified: true
  });
  await google.get('/auth/google/callback').query({ code: 'create-google', state: 'wrong' }).expect(400);
  assert.equal(exchanges.length, 0);
  await done(google, consent, 'create-google', 403);
  assert.equal(exchanges[0].codeVerifier.length, 43);
  assert.equal(exchanges[0].redirect_uri, runtime.config.origin + '/auth/google/callback');
  const alias = request.agent(app);
  const aliasPage = await alias.get('/login').set('Host', 'alias.example.org').expect(200);
  const aliasStart = await alias.post('/auth/google').set('Host', 'alias.example.org').type('form').send({ _csrf: csrfToken(aliasPage.text) }).expect(303);
  const aliasConsent = new URL(aliasStart.headers.location);
  assert.equal(aliasConsent.searchParams.get('redirect_uri'), aliasOrigin + '/auth/google/callback');
  claims.set('alias-google', { sub: 'google-alias', nonce: aliasConsent.searchParams.get('nonce'), email: 'alias-google@example.org', email_verified: true });
  await alias.get('/auth/google/callback').set('Host', 'alias.example.org').query({ code: 'alias-google', state: aliasConsent.searchParams.get('state') }).expect(403);
  assert.equal(exchanges.at(-1).redirect_uri, aliasOrigin + '/auth/google/callback');
  await google.get('/account').expect(302);
  await done(google, consent, 'create-google', 400);
  assert.equal(await User.exists({ email: 'new-google@example.org' }), null);

  const existing = await testUser('existing-google@example.org');
  const legacy = request.agent(app);
  const blocked = await begin(legacy, '/login');
  claims.set('blocked-google', {
    sub: 'google-existing', nonce: blocked.searchParams.get('nonce'),
    email: existing.email, email_verified: true
  });
  await done(legacy, blocked, 'blocked-google', 403);
  await login(legacy, existing.email).then((response) => assert.equal(response.status, 303));
  const link = await begin(legacy, '/account', '/auth/google/link');
  claims.set('link-google', { sub: 'google-existing', nonce: link.searchParams.get('nonce'), email: existing.email, email_verified: true });
  await done(legacy, link, 'link-google', 303).expect('Location', '/account#settings');
  await legacy.get('/account').expect(200).expect(/Google account connected/);
  await post(legacy, '/account', '/logout', {});
  const unverified = await begin(legacy, '/login');
  claims.set('unverified-google', { sub: 'google-existing', nonce: unverified.searchParams.get('nonce'), email: existing.email, email_verified: false });
  await done(legacy, unverified, 'unverified-google', 400);
  const returning = await begin(legacy, '/login');
  claims.set('returning-google', { sub: 'google-existing', nonce: returning.searchParams.get('nonce'), email: existing.email, email_verified: true });
  await done(legacy, returning, 'returning-google', 303);
  assert.equal(await User.countDocuments({ email: existing.email }), 1);
  await post(legacy, '/account', '/logout', {});
  const key = new Secret().base32;
  await User.updateOne({ _id: existing._id }, { $set: { mfaPersonalEnabled: true, mfaSecret: seal(key, runtime.config.sessionSecret, 'mfa') } });
  const protectedConsent = await begin(legacy, '/login');
  claims.set('protected-google', { sub: 'google-existing', nonce: protectedConsent.searchParams.get('nonce'), email: existing.email, email_verified: true });
  await done(legacy, protectedConsent, 'protected-google', 303).expect('Location', '/staff-auth');
  await legacy.get('/account').expect(302);
  await post(legacy, '/staff-auth', '/staff-auth', { code: new TOTP({ secret: Secret.fromBase32(key) }).generate() });
  await legacy.get('/account').expect(200);
});

test('legacy roles migrate in place and retain their existing workspace permissions', async () => {
  for (const [legacy, role, duty, home] of [
    ['subscriber', 'user', undefined, '/account'],
    ['support', 'staff', 'enquiries', '/staff'],
    ['operator', 'staff', 'tenders', '/staff'],
  ]) {
    const user = await testUser(`migrate-${legacy}@example.org`);
    await User.collection.updateOne({ _id: user._id }, { $set: { role: legacy } });
    assert.equal(await migrateAccountRoles(), 1);
    const migrated = await User.findById(user._id).lean();
    assert.equal(migrated.role, role);
    assert.equal(migrated.staffDuty, duty);
    assert.equal(migrated.sessionVersion, user.sessionVersion);
    const agent = request.agent(runtime.app);
    assert.equal((await login(agent, user.email)).headers.location, home);
    await agent.get(home).expect(200);
    if (duty) {
      await agent.get('/admin/' + duty).expect(200);
      await agent.get(duty === 'enquiries' ? '/admin/tenders' : '/admin/enquiries').expect(403);
    }
  }
  assert.equal(await migrateAccountRoles(), 0);
});

test('each staff role enters its private workspace and dashboard access is enforced', async () => {
  const superAdmin = await testUser('workspace-root@example.org', 'superadmin');
  const admin = await testUser('workspace-admin@example.org', 'admin');
  const operator = await testUser('workspace-operator@example.org', 'staff', 'tenders');
  const support = await testUser('workspace-support@example.org', 'staff', 'enquiries');
  const salesman = await testUser('workspace-salesman@example.org', 'salesman');
  const customer = await testUser('workspace-member@example.org');
  await Enquiry.create({
    assignedTo: support._id, status: 'in-progress', name: 'Visible support assignment', kind: 'contact',
    message: 'Private enquiry body excluded from the dashboard'
  });
  const app = runtime.app;
  const elite = request.agent(app);
  const manager = request.agent(app);
  const operations = request.agent(app);
  const help = request.agent(app);
  const sales = request.agent(app);
  const member = request.agent(app);

  for (const [agent, user, home, label] of [
    [elite, superAdmin, '/super-admin', 'Super admin dashboard'],
    [manager, admin, '/admin', 'Admin dashboard'],
    [operations, operator, '/staff', 'Staff dashboard'],
    [help, support, '/staff', 'Staff dashboard'],
    [sales, salesman, '/salesman', 'Salesman dashboard'],
    [member, customer, '/account', null],
  ]) {
    const response = await login(agent, user.email);
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, home);
    await agent.get(home).expect(200);
    await agent.get('/login').expect(303).expect('Location', home);
    const publicPage = await agent.get('/').expect(200);
    const dashboardLinks = [...publicPage.text.matchAll(/<a href="([^"]+)" class="staff-link">([^<]+)<\/a>/g)];
    assert.deepEqual(dashboardLinks.map((link) => link.slice(1)), label ? [[home, label], [home, label]] : []);
  }
  await post(help, '/staff', '/login', {}).then((response) => assert.equal(response.headers.location, '/staff'));
  await request(app).get('/super-admin').expect(302).expect('Location', '/login');
  await member.get('/staff').expect(403);
  await member.get('/super-admin').expect(403);
  await manager.get('/super-admin').expect(403);
  await manager.get('/staff').expect(403);
  await manager.get('/admin/team').expect(200).expect(/Create staff account/);
  await operations.get('/super-admin').expect(403);
  await operations.get('/admin/accounts').expect(403);
  await help.get('/admin/tenders').expect(403);
  await elite.get('/admin').expect(302).expect('Location', '/super-admin');
  await operations.get('/admin').expect(302).expect('Location', '/staff');

  const dashboards = await Promise.all([
    elite.get('/super-admin').expect(200).expect(/Super admin dashboard/).expect(/Recent audit trail/),
    manager.get('/admin').expect(200).expect(/Admin dashboard/).expect(/Open enquiries/),
    operations.get('/staff').expect(200).expect(/Staff dashboard/).expect(/Your recent imports/),
    help.get('/staff').expect(200).expect(/Staff dashboard/).expect(/Visible support assignment/),
    help.get('/admin/enquiries').expect(200),
    elite.get('/account').expect(200),
  ]);
  for (const dashboard of dashboards) {
    assert.match(dashboard.text, /class="workspace-body/);
    assert.doesNotMatch(dashboard.text, /class="masthead|class="site-footer|Private enquiry body excluded/);
    assert.match(dashboard.headers['x-robots-tag'], /noindex/);
  }
  assert.match(dashboards[1].text, /href="\/admin\/team\/new"/);
  assert.doesNotMatch(dashboards[2].text, /href="\/admin\/enquiries"/);
  assert.doesNotMatch(dashboards[3].text, /href="\/admin\/tenders"/);
  const team = await elite.get('/admin/team').expect(200).expect(/Staff access/).expect(/workspace-operator@example.org/);
  assert.doesNotMatch(team.text, /workspace-member@example.org/);
  const publicHome = await elite.get('/').expect(200);
  assert.match(publicHome.text, /class="masthead/);
  assert.doesNotMatch(publicHome.text, /class="workspace-body/);

  await post(manager, '/admin/accounts', `/admin/accounts/${customer._id}/role`, { role: 'admin' }, 403);
  await post(elite, '/admin/accounts', `/admin/accounts/${customer._id}/role`, { role: 'staff', group: 'staff' })
    .then((response) => assert.equal(response.headers.location, '/admin/team'));
  await member.get('/staff').expect(302).expect('Location', '/login');
  assert.equal((await login(member, customer.email)).headers.location, '/staff');
});

test('admins can view account details and only super admins can delete with their current password', async () => {
  const rootUser = await testUser('delete-root@example.org', 'superadmin');
  const managerUser = await testUser('delete-manager@example.org', 'admin');
  const staffUser = await testUser('delete-staff@example.org', 'staff', 'enquiries');
  const staffPassword = 'Different passphrase for the target account';
  await User.updateOne({ _id: staffUser._id }, {
    $set: {
      passwordHash: await hashPassword(staffPassword),
      phone: '+91 55555 01000', city: 'Pune', state: 'Maharashtra'
    }
  });
  const tender = await Tender.create({ title: 'Account deletion test tender', slug: 'account-deletion-test-tender' });
  await SavedTender.create({ owner: staffUser._id, tender: tender._id });
  await SavedSearch.create({ owner: staffUser._id, label: 'Saved search' });
  await Job.create({ key: 'account-deletion-test-job', user: staffUser._id });
  const assignment = await Enquiry.create({ kind: 'contact', assignedTo: staffUser._id });
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const root = request.agent(app);
  const manager = request.agent(app);
  const staff = request.agent(app);
  await login(root, rootUser.email).then((response) => assert.equal(response.status, 303));
  await login(manager, managerUser.email).then((response) => assert.equal(response.status, 303));
  await login(staff, staffUser.email, staffPassword).then((response) => assert.equal(response.status, 303));

  const detail = `/admin/accounts/${staffUser._id}`;
  const deletion = detail + '/delete';
  const managerList = await manager.get('/admin/accounts').query({ q: staffUser.email }).expect(200);
  assert.ok(managerList.text.includes(`href="${detail}"`));
  assert.ok(!managerList.text.includes(`href="${deletion}"`));
  const rootTeam = await root.get('/admin/team').query({ q: staffUser.email }).expect(200);
  assert.ok(rootTeam.text.includes(`href="${deletion}"`));
  const details = await manager.get(detail).expect(200).expect(/Account details/).expect(/Pune/).expect(/55555 01000/);
  assert.doesNotMatch(details.text, /argon2id|Different passphrase|passwordHash/);
  await staff.get(detail).expect(403);
  await manager.get(deletion).expect(403);
  await post(manager, detail, deletion, { password }, 403);
  await root.get(`/admin/accounts/${rootUser._id}/delete`).expect(403);
  await post(root, detail, `/admin/accounts/${rootUser._id}/delete`, { password }, 403);
  await root.get(deletion).expect(200).expect(/Your current password/);
  await root.post(deletion).type('form').send({ password }).expect(403);
  await post(root, deletion, deletion, {}, 422);
  const rejected = await post(root, deletion, deletion, { password: staffPassword }, 403);
  assert.match(rejected.text, /Your current password is incorrect/);
  assert.ok(!rejected.text.includes(staffPassword));
  assert.ok(await User.exists({ _id: staffUser._id }));
  assert.equal(await Audit.countDocuments({ action: 'account.deleted', target: String(staffUser._id) }), 0);

  await post(root, deletion, deletion, { password }).then((response) => {
    assert.equal(response.headers.location, '/admin/accounts?deleted=1');
  });
  await root.get('/admin/accounts?deleted=1').expect(200).expect(/Account deleted/);
  await manager.get(detail).expect(404);
  await staff.get('/account').expect(302).expect('Location', '/login');
  assert.equal((await login(staff, staffUser.email, staffPassword)).status, 401);
  assert.equal(await User.exists({ _id: staffUser._id }), null);
  assert.equal(await SavedTender.countDocuments({ owner: staffUser._id }), 0);
  assert.equal(await SavedSearch.countDocuments({ owner: staffUser._id }), 0);
  assert.equal(await Job.countDocuments({ user: staffUser._id }), 0);
  assert.equal((await Enquiry.findById(assignment._id).lean()).assignedTo, undefined);
  assert.equal(await Audit.countDocuments({ actor: rootUser._id, action: 'account.deleted', target: String(staffUser._id) }), 1);
});

test('managers create, activate and manage staff under their own role ceiling', async () => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const managerUser = await testUser('invite-admin@example.org', 'admin');
  const owner = await testUser('invite-owner@example.org', 'superadmin');
  const manager = request.agent(app);
  const root = request.agent(app);
  assert.equal((await login(manager, managerUser.email)).status, 303);
  assert.equal((await login(root, owner.email)).status, 303);
  const create = async (agent, role, email, expected) => post(agent, '/admin/team/new', '/admin/team/new',
    { name: 'New staff member', role, email }, expected);
  const pathFrom = (response) => response.text.match(/\/staff-invite\/[A-Za-z0-9_-]{43}/)[0];
  const staffOptions = await manager.get('/admin/team/new').expect(200);
  assert.match(staffOptions.text, /option value="staff"/);
  assert.doesNotMatch(staffOptions.text, /option value="superadmin"|option value="admin"/);
  await create(manager, 'admin', 'blocked-admin@example.org', 403);
  await create(manager, 'superadmin', 'blocked-super@example.org', 403);
  const invited = await create(manager, 'staff', 'test-staff@example.org', 201);
  const staffId = (await User.findOne({ email: 'test-staff@example.org' }, '_id').lean())._id;
  const changed = await post(manager, '/admin/team', `/admin/team/${staffId}/invitation`, {}, 201);
  const employee = request.agent(app);
  assert.equal((await login(employee, 'test-staff@example.org')).status, 401);
  await employee.get(pathFrom(invited)).expect(400);
  const activation = pathFrom(changed);
  await post(employee, activation, activation, { password }).then((response) => assert.equal(response.headers.location, '/login'));
  await employee.get(activation).expect(400);
  assert.equal((await login(employee, 'test-staff@example.org')).headers.location, '/staff');
  await employee.get('/admin/team').expect(403);
  await post(manager, '/admin/team', `/admin/accounts/${staffId}/role`, { role: 'user', group: 'staff' });
  await post(manager, '/admin/accounts', `/admin/accounts/${staffId}/role`, { role: 'staff', group: 'staff' });
  await employee.get('/staff').expect(302);
  assert.equal((await login(employee, 'test-staff@example.org')).headers.location, '/staff');
  await employee.get('/staff').expect(200).expect(/Staff dashboard/);
  await post(manager, '/admin/team', `/admin/accounts/${staffId}/status`, { action: 'suspend', group: 'staff' });
  await employee.get('/staff').expect(302);
  assert.equal((await login(employee, 'test-staff@example.org')).status, 401);
  await post(manager, '/admin/team', `/admin/accounts/${staffId}/status`, { action: 'reactivate', group: 'staff' });
  assert.equal((await login(employee, 'test-staff@example.org')).headers.location, '/staff');

  for (const [role, destination] of [['admin', '/admin'], ['superadmin', '/super-admin']]) {
    const email = `new-${role}@example.org`;
    const response = await create(root, role, email, 201);
    const link = pathFrom(response);
    const leader = request.agent(app);
    await post(leader, link, link, { password });
    assert.equal((await login(leader, email)).headers.location, destination);
    const account = await User.findOne({ email }, '_id').lean();
    await post(manager, '/admin/team', `/admin/accounts/${account._id}/status`, { action: 'suspend', group: 'staff' }, 403);
    await post(root, '/admin/team', `/admin/accounts/${account._id}/status`, { action: 'suspend', group: 'staff' });
  }
  assert.ok(await Audit.exists({ actor: owner._id, action: 'account.invited.superadmin' }));
});

test('staff manage depts, manual categories with suggestions, and permanently delete tenders and entries', async () => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const employee = await testUser('categories-support@example.org', 'staff', 'enquiries');
  const operator = await testUser('categories-operator@example.org', 'staff', 'tenders');
  const manager = await testUser('categories-admin@example.org', 'admin');
  const owner = await testUser('categories-super@example.org', 'superadmin');
  const support = request.agent(app);
  const editor = request.agent(app);
  const admin = request.agent(app);
  const root = request.agent(app);
  for (const [agent, user] of [[support, employee], [editor, operator], [admin, manager], [root, owner]]) {
    assert.equal((await login(agent, user.email)).status, 303);
    const deptPage = await agent.get('/admin/depts').expect(200);
    assert.doesNotMatch(deptPage.text, /Add dept/);
    await agent.get('/admin/categories').expect(200);
  }
  await request(app).get('/admin/depts').expect(302);
  await request(app).get('/admin/categories').expect(302);
  await editor.get('/admin/depts/new').expect(404);
  await editor.get('/admin/categories/new').expect(404);
  await support.get('/admin/tenders/new').expect(403);
  await editor.get('/admin/directory').expect(404);
  await admin.get('/admin/directory').expect(404);
  const depts = '/admin/depts';
  const addTender = '/admin/tenders/new';
  const addPage = await editor.get(addTender).expect(200);
  assert.match(addPage.text, /<input name="department"[^>]*list="tender-dept-suggestions"/);
  assert.match(addPage.text, /<input name="category"/);
  assert.match(addPage.text, /<input name="subcategory"/);
  assert.doesNotMatch(addPage.text, /name="(?:source|officialUrl|provenance|eligibility|preBidDate|clarificationDate|openingDate|sourceCheckedAt|emd|fee|documents|amendment)"/);
  assert.match(addPage.text, /type="datetime-local" name="noticeDate" value="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}"\s+min="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}" required/);
  assert.match(addPage.text, /type="datetime-local" name="closingDate" value=""\s+min="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}"/);
  assert.match(addPage.text, /name="type"/);
  const fields = {
    title: 'Electric laboratory feature test', reference: 'CATEGORY-FLOW-1',
    authority: 'Testing body', department: 'GeM', category: 'Electric Works', subcategory: 'Electrical Testing'
  };
  await post(editor, addTender, addTender, { ...fields, department: '!!!' }, 422);
  await post(editor, addTender, addTender, { ...fields, noticeDate: '2020-01-01T10:00' }, 422);
  await post(editor, addTender, addTender, { ...fields, closingDate: '2020-01-01T10:00' }, 422);
  const created = await post(editor, addTender, addTender, fields);
  const tenderPath = created.headers.location;
  const record = await Tender.findOne({ reference: fields.reference }).lean();
  assert.ok(record.noticeDate);
  assert.equal(record.type, null);

  // Typing a new manual dept on tender creation automatically adds it to Dept management and suggestions.
  const manualTender = await post(editor, addTender, addTender, {
    title: 'Manual dept sync tender', reference: 'MANUAL-DEPT-1',
    authority: 'Highway Body', department: 'NHAI Manual Dept', category: 'Highways',
  });
  await support.get('/admin/depts').expect(200).expect(/NHAI Manual Dept/);
  await post(editor, '/admin/tenders', manualTender.headers.location + '/delete', {});
  await support.get('/admin/depts').expect(200).expect((res) => assert.doesNotMatch(res.text, /NHAI Manual Dept/));
  const publicPath = '/tenders/' + record.slug;
  await post(editor, tenderPath, tenderPath + '/publication', { action: 'publish' });

  const suggestedPage = await editor.get(addTender).expect(200);
  assert.match(suggestedPage.text, /<option value="GeM">/);
  assert.match(suggestedPage.text, /<option value="Electric Works">/);
  assert.match(suggestedPage.text, /<option value="Electrical Testing" data-parent="Electric Works">/);

  await support.get('/admin/categories').expect(200).expect(/Electric Works/).expect(/Electrical Testing/);
  await post(support, '/admin/categories', '/admin/categories/rename', {
    kind: 'category', currentName: 'Electric Works', currentParent: '', name: 'Electrical Works',
  });
  assert.equal((await Tender.findById(record._id).lean()).category, 'Electrical Works');
  await support.get('/admin/depts').expect(200).expect(/GeM/);
  await post(support, depts, depts + '/rename', { currentName: 'GeM', name: 'GeM Portal' });
  assert.equal((await Tender.findById(record._id).lean()).department, 'GeM Portal');
  const register = await admin.get('/admin/tenders').expect(200);
  assert.ok(register.text.includes('href="' + tenderPath + '/delete"'));
  assert.match(register.text, />Edit<\/a>/);
  await post(support, depts, depts + '/remove', { currentName: 'GeM Portal' });
  const withoutDept = await editor.get(addTender).expect(200);
  assert.doesNotMatch(withoutDept.text, /<datalist id="tender-dept-suggestions">[\s\S]*value="GeM Portal"/);
  assert.equal((await Tender.findById(record._id).lean()).department, null);
  await editor.get(tenderPath).expect(200);

  const demoTender = await Tender.create({
    title: 'Demo tender permanent delete test', slug: 'demo-perm-delete', authority: 'Demo body',
    demo: true, publication: 'published', visibility: 'public',
  });
  await post(editor, '/admin/tenders', '/admin/tenders/' + demoTender._id + '/delete', {});
  assert.equal(await Tender.findById(demoTender._id).lean(), null);

  await editor.get(tenderPath + '/delete').expect(200).expect(/Permanently delete/);
  await request(app).get(publicPath).expect(200);
  await post(editor, tenderPath + '/delete', tenderPath + '/delete', {});
  assert.equal(await Tender.findById(record._id).lean(), null);
  await editor.get(tenderPath).expect(404);
  await request(app).get(publicPath).expect(404);
  await post(editor, '/admin/tenders', tenderPath + '/restore', {}, 404);
  assert.equal(await Audit.countDocuments({ target: String(record._id), action: 'tender.deleted' }), 1);

  const enquiry = await Enquiry.create({
    name: 'Enquiry delete test', email: 'enquiry-delete@example.org', kind: 'contact',
    message: 'A test enquiry to delete permanently', assignedTo: employee._id
  });
  const enquiryPath = '/admin/enquiries/' + enquiry._id;
  await post(support, enquiryPath, enquiryPath, { status: 'in-progress', assignee: String(employee._id) });
  await post(support, enquiryPath + '/delete', enquiryPath + '/delete', {});
  assert.equal(await Enquiry.findById(enquiry._id).lean(), null);
  await support.get(enquiryPath).expect(404);
  await post(support, '/admin/enquiries', enquiryPath + '/restore', {}, 404);

  const workspaceRoutes = ['/admin', '/admin/tenders', '/admin/imports', '/admin/depts',
    '/admin/categories', '/admin/enquiries', '/admin/subscribers', '/admin/accounts', '/admin/team', '/admin/content', '/admin/audit'];
  for (const path of workspaceRoutes) {
    const response = await admin.get(path).expect(200);
    assert.match(response.text, /workspace-body/, path);
    assert.doesNotMatch(response.text, /href="\/admin\/directory"/);
  }
  for (const path of ['/', '/tenders', '/services', '/about',
    '/help', '/contact', '/callback', '/subscribe', '/site-map', '/login', '/recover', '/verify-code', '/privacy', '/terms', '/disclaimer',
    '/refund-policy', '/dpdp-policy', '/robots.txt', '/sitemap.xml']) await request(app).get(path).expect(200);
});

test('website settings update shared contact and branding, protect maintenance controls and validate logos', async () => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const manager = request.agent(app);
  const operator = request.agent(app);
  await testUser('settings-admin@example.org', 'admin');
  await testUser('settings-operator@example.org', 'staff', 'tenders');
  assert.equal((await login(manager, 'settings-admin@example.org')).status, 303);
  assert.equal((await login(operator, 'settings-operator@example.org')).status, 303);
  const path = '/admin/settings';
  await operator.get(path).expect(403);
  await request(app).get(path).expect(302);
  await manager.get(path).expect(200).expect(/Website settings/);
  const fields = {
    siteName: 'Meridian Tenders', legalName: 'Meridian Procurement Private Limited', address: '45 Example Road\nPune, India',
    contactEmail: 'help@example.org', phone: '+91 90000 00000',
    whatsapp: '+91 98250 12345', whatsappMessage: 'Hi Golden Tender, share bid support details',
    gstin: '29ABCDE1234F1Z5', tagline: 'Research procurement notices',
    instagram: '@meridiantenders', facebook: 'https://www.facebook.com/meridiantenders',
    twitter: '@meridiantenders', linkedin: 'https://www.linkedin.com/company/meridian', mapUrl: 'https://maps.example.org/office',
    maintenanceMessage: 'Back after the maintenance window.'
  };
  await post(manager, path, path, { ...fields, revision: 0, facebook: 'https://facebook.com.example.org/stolen' }, 422);
  assert.equal(await SiteSettings.countDocuments(), 0);
  await post(manager, path, path, { ...fields, revision: 0 });
  await post(manager, path, path, { ...fields, revision: 0 }, 409);
  for (const url of ['/', '/contact', '/callback', '/about', '/privacy']) {
    const result = await request(app).get(url).expect(200);
    assert.match(result.text, /Meridian Tenders/);
    assert.match(result.text, /45 Example Road/);
    assert.match(result.text, /tel:\+919000000000/);
    assert.match(result.text, /https:\/\/wa\.me\/919825012345\?text=Hi%20Golden%20Tender%2C%20share%20bid%20support%20details/);
    assert.match(result.text, /social-icon-link/);
    assert.match(result.text, /29ABCDE1234F1Z5/);
    assert.match(result.text, /https:\/\/www\.instagram\.com\/meridiantenders/);
  }
  const enquiry = await Enquiry.create({ name: 'Settings verification contact', kind: 'contact', email: 'elsewhere@example.org', message: 'Support request.' });
  await manager.get('/admin/enquiries/' + enquiry._id).expect(200).expect(/45 Example Road/);

  const form = await manager.get(path).expect(200);
  const logo = await sharp({ create: { width: 72, height: 40, channels: 4, background: '#137657' } }).png().toBuffer();
  await manager.post(path + '/logo').attach('logo', logo, 'logo.png').expect(403);
  await manager.post(path + '/logo').field('_csrf', csrfToken(form.text)).attach('logo', Buffer.from('fake'), 'logo.png').expect(422);
  await manager.post(path + '/logo').field('_csrf', csrfToken(form.text)).attach('logo', logo, 'logo.png').expect(303);
  const stored = await SiteSettings.findById('site').lean();
  const image = '/assets/site-logo/' + stored.logoVersion + '.webp';
  await request(app).get(image).expect(200).expect('Content-Type', 'image/webp');
  for (const url of ['/', '/contact', '/callback']) assert.ok((await request(app).get(url).expect(200)).text.includes(image));
  assert.ok((await manager.get('/admin').expect(200)).text.includes(image));

  const logoTab = path + '?tab=logo';
  const layout = { revision: stored.revision, logoWidth: 86, logoHeight: 48, logoMobileWidth: 54, logoMobileHeight: 32,
    siteNameSize: 24, siteNameMobileSize: 18, logoPlacement: '1', brandAlignment: '1', brandVerticalAlignment: '2',
    brandOffsetX: -12, brandOffsetY: 8, brandMobileOffsetX: 4, brandMobileOffsetY: -3 };
  await manager.get(logoTab).expect(200).expect(/Save logo layout/);
  await post(manager, logoTab, path + '/logo/layout', { ...layout, logoWidth: 1000 }, 422);
  await post(manager, logoTab, path + '/logo/layout', { ...layout, brandMobileOffsetX: -100 }, 422);
  await post(manager, logoTab, path + '/logo/layout', layout);
  const branded = await request(app).get('/').expect(200);
  assert.match(branded.text, /data-brand-alignment="center"/);
  assert.match(branded.text, /data-logo-placement="right"/);
  assert.doesNotMatch(branded.text, /site-brand-name/);
  await request(app).get('/assets/site-brand.css').expect(200).expect(/--brand-logo-width:86px/).expect(/--brand-logo-mobile-width:54px/).expect(/--brand-offset-x:-12px/).expect(/--brand-mobile-offset-y:-3px/);
  const updated = { ...fields, address: '89 Updated Street, Pune', maintenance: 'on', revision: stored.revision + 1 };
  await post(manager, path, path, updated);
  await request(app).get('/').expect(503).expect('Retry-After', '1800').expect(/Back after the maintenance window/);
  await request(app).get('/healthz').expect(200).expect({ status: 'ok' });
  await request(app).get('/tenders').expect(503);
  await request(app).get('/register').expect(503);
  await request(app).get('/contact').expect(503).expect(/89 Updated Street/);
  await request(app).get('/login').expect(200);
  await request(app).get(image).expect(200);
  await manager.get(path + '?tab=maintenance').expect(200).expect(/Enable maintenance mode/);
  await manager.get('/contact').expect(200).expect(/89 Updated Street/);
  await post(manager, path, path, { ...updated, maintenance: '', revision: stored.revision + 2 });
  const updatedPublic = await request(app).get('/callback').expect(200).expect(/89 Updated Street/);
  assert.doesNotMatch(updatedPublic.text, /45 Example Road/);
  const wordmarkForm = await manager.get(logoTab).expect(200);
  const wordmark = await sharp({ create: { width: 240, height: 60, channels: 4, background: { r: 37, g: 37, b: 37, alpha: .5 } } }).png().toBuffer();
  await manager.post(path + '/wordmark').field('_csrf', csrfToken(wordmarkForm.text)).attach('wordmark', Buffer.from('invalid PNG'), 'name.png').expect(422);
  await manager.post(path + '/wordmark').field('_csrf', csrfToken(wordmarkForm.text)).attach('wordmark', wordmark, 'name.png').expect(303);
  const nameSettings = await SiteSettings.findById('site').lean();
  const wordmarkUrl = '/assets/site-wordmark/' + nameSettings.wordmarkVersion + '.webp';
  const wordmarkResponse = await request(app).get(wordmarkUrl).expect(200).expect('Content-Type', 'image/webp');
  assert.equal((await sharp(wordmarkResponse.body).metadata()).hasAlpha, true);
  const imageBranding = await request(app).get('/').expect(200);
  assert.ok(imageBranding.text.includes(wordmarkUrl));
  assert.ok(imageBranding.text.includes(image));
  assert.doesNotMatch(imageBranding.text, /site-brand-name/);
  await manager.get('/admin').expect(200).expect(response => assert.ok(response.text.includes(wordmarkUrl)));
  await post(manager, logoTab, path + '/logo/layout', { ...layout, revision: nameSettings.revision, showSiteName: 'on', wordmarkMode: 'image',
    wordmarkWidth: 180, wordmarkHeight: 40, wordmarkMobileWidth: 120, wordmarkMobileHeight: 30 });
  await request(app).get('/assets/site-brand.css').expect(200).expect(/--brand-wordmark-width:180px/);
  const currentBrand = await SiteSettings.findById('site').lean();
  const versionPath = path + '/logo/versions';
  const versionData = { ...layout, revision: currentBrand.revision, showSiteName: 'on', wordmarkMode: 'image',
    siteName: 'Saved Meridian Brand', wordmarkWidth: 195, wordmarkHeight: 42, wordmarkMobileWidth: 126, wordmarkMobileHeight: 32,
    versionName: 'PNG layout version' };
  await post(operator, '/account', versionPath, versionData, 403);
  await post(manager, logoTab, versionPath, { ...versionData, versionName: '' }, 422);
  await post(manager, logoTab, versionPath, versionData);
  const original = await BrandingVersion.findOne({ number: 1 }).lean();
  assert.equal(original.name, 'PNG layout version');
  assert.equal(original.settings.wordmarkWidth, 195);
  assert.equal(original.logoVersion, stored.logoVersion);
  assert.equal(original.wordmarkVersion, nameSettings.wordmarkVersion);
  assert.equal((await SiteSettings.findById('site').lean()).revision, currentBrand.revision);
  await request(app).get('/assets/site-brand.css').expect(200).expect(/--brand-wordmark-width:180px/);
  await post(manager, logoTab, versionPath, { ...versionData, versionName: 'Typed layout version', wordmarkMode: 'text', siteName: 'Meridian Tenders' });
  const typed = await BrandingVersion.findOne({ number: 2 }).lean();
  assert.equal(typed.settings.wordmarkMode, 'text');
  await manager.get(logoTab).expect(200).expect(/PNG layout version/).expect(/Typed layout version/);
  await post(manager, logoTab, path + '/logo/layout', { ...layout, revision: currentBrand.revision, showSiteName: 'on', wordmarkMode: 'text', siteName: 'Meridian Tenders' });
  const textBranding = await request(app).get('/').expect(200).expect(/site-brand-name/);
  assert.ok(!textBranding.text.includes(wordmarkUrl));
  await request(app).get(wordmarkUrl).expect(200);
  await post(manager, logoTab, path + '/wordmark/remove', { confirm: 'yes' });
  await request(app).get(wordmarkUrl).expect(404);
  await post(manager, path, path + '/logo/remove', { confirm: 'yes' });
  await request(app).get(image).expect(404);
  const removedBrand = await SiteSettings.findById('site').lean();
  await post(manager, logoTab, versionPath + '/' + original._id + '/restore', { revision: currentBrand.revision }, 409);
  await post(manager, logoTab, versionPath + '/' + original._id + '/restore', { revision: removedBrand.revision });
  const restored = await SiteSettings.findById('site').lean();
  assert.equal(restored.siteName, 'Saved Meridian Brand');
  assert.equal(restored.address, '89 Updated Street, Pune');
  assert.equal(restored.logoVersion, stored.logoVersion);
  assert.equal(restored.wordmarkVersion, nameSettings.wordmarkVersion);
  await request(app).get(image).expect(200);
  await request(app).get(wordmarkUrl).expect(200);
  await request(app).get('/assets/site-brand.css').expect(200).expect(/--brand-wordmark-width:195px/).expect(/--brand-wordmark-mobile-width:126px/);
  await request(app).get('/').expect(200).expect(response => assert.ok(response.text.includes(wordmarkUrl)));
  await post(manager, logoTab, versionPath + '/' + original._id + '/delete', {}, 422);
  await post(manager, logoTab, versionPath + '/' + original._id + '/delete', { confirm: 'yes' });
  await request(app).get(wordmarkUrl).expect(200);
  await post(manager, logoTab, versionPath + '/' + typed._id + '/restore', { revision: restored.revision });
  await request(app).get('/').expect(200).expect(/site-brand-name/).expect(response => assert.ok(!response.text.includes(wordmarkUrl)));
  await post(manager, logoTab, versionPath + '/' + typed._id + '/delete', { confirm: 'yes' });
  await post(manager, logoTab, path + '/wordmark/remove', { confirm: 'yes' });
  await post(manager, logoTab, path + '/logo/remove', { confirm: 'yes' });
  assert.ok(await Audit.exists({ action: 'site.brand-version.saved' }));
  assert.ok(await Audit.exists({ action: 'site.brand-version.restored' }));
  assert.ok(await Audit.exists({ action: 'site.logo.removed' }));
  assert.ok(await Audit.exists({ action: 'site.settings.updated' }));
});

test('tender attachments support optional uploads, configurable limits and released downloads', async (t) => {
  const prior = await SiteSettings.findById('site').lean();
  t.after(async () => {
    const changes = {};
    for (const field of ['attachmentLimit', 'attachmentMaxMb', 'attachmentSizeUnit']) {
      if (prior?.[field] === undefined) (changes.$unset ||= {})[field] = '';
      else (changes.$set ||= {})[field] = prior[field];
    }
    await SiteSettings.updateOne({ _id: 'site' }, changes);
  });
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const rootUser = await testUser('upload-settings-root@example.org', 'superadmin');
  const adminUser = await testUser('upload-settings-admin@example.org', 'admin');
  const root = request.agent(app);
  const admin = request.agent(app);
  await login(root, rootUser.email).then(response => assert.equal(response.status, 303));
  await login(admin, adminUser.email).then(response => assert.equal(response.status, 303));
  const settings = '/admin/settings/attachments';
  const limit = { attachmentLimit: '2', attachmentMaxMb: '1' };
  await admin.get(settings).expect(403);
  await post(admin, '/admin/settings', settings, limit, 403);
  await admin.get('/admin/settings?tab=uploads').expect(403);
  await root.get('/admin/settings?tab=uploads').expect(200).expect(/Website settings sections/).expect(/Maximum size per file/);
  await post(root, settings, settings, { ...limit, attachmentMaxMb: '0' }, 422);
  await post(root, settings, settings, { attachmentLimit: '2', attachmentSize: '3', attachmentSizeUnit: 'GB' });
  await root.get('/admin/settings?tab=uploads').expect(200).expect(/value="3"/).expect(/value="GB" selected/);
  assert.equal((await SiteSettings.findById('site').lean()).attachmentMaxMb, 3072);
  await post(root, settings, settings, limit);
  const add = '/admin/tenders/new';
  await admin.get(add).expect(200).expect(/Attach documents or photos/).expect(/Up to 1 MB each/);
  const fields = { title: 'Attachment flow test', authority: 'Testing office', reference: 'ATTACH-001' };
  const pdf = Buffer.alloc(1024 * 1024, 32);
  pdf.write('%PDF-1.4\n');
  pdf.write('\n%%EOF\n', pdf.length - 7);
  const photo = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#4488aa' } }).png().toBuffer();
  async function submit(path, values, files, status) {
    const page = await admin.get(path).expect(200);
    let pending = admin.post(path).field('_csrf', csrfToken(page.text));
    for (const [name, value] of Object.entries(values)) pending = pending.field(name, value);
    for (const [name, data] of files) pending = pending.attach('files', data, name);
    return pending.expect(status);
  }
  await submit(add, fields, [['oversize.pdf', Buffer.alloc(1024 * 1024 + 1)]], 422);
  await submit(add, fields, [['bad.pdf', Buffer.from('not a PDF')]], 422);
  await submit(add, fields, [['schedule.pdf', pdf], ['photo.png', photo], ['copy.pdf', pdf]], 422);
  assert.equal(await Tender.countDocuments({ reference: fields.reference }), 0);
  const created = await submit(add, fields, [['schedule.pdf', pdf], ['site.png', photo]], 303);
  const edit = created.headers.location;
  const tender = await Tender.findOne({ reference: fields.reference }).lean();
  assert.equal(await Attachment.countDocuments({ tender: tender._id }), 2);
  const payload = { ...fields, version: tender.updatedAt.toISOString() };
  await submit(edit, payload, [['attachment.docx', fixture('attachment.docx')]], 422);
  assert.equal(await Attachment.countDocuments({ tender: tender._id }), 2);
  await post(root, settings, settings, { ...limit, attachmentLimit: '3' });
  await submit(edit, payload, [['attachment.docx', fixture('attachment.docx')]], 303);
  const documents = await Attachment.find({ tender: tender._id }).lean();
  assert.equal(documents.length, 3);
  await post(admin, edit, edit + '/publication', { action: 'publish' });
  const publicPage = '/tenders/' + tender.slug;
  for (const doc of documents) {
    const download = publicPage + '/documents/' + doc._id;
    const action = edit + '/documents/' + doc._id;
    await request(app).get(download).expect(doc.mediaType === 'image/png' ? 200 : 404);
    if (doc.mediaType !== 'image/png') {
      assert.equal(doc.scan, 'quarantined');
      await post(admin, edit, action, { action: 'release' }, 404);
      // Simulate the successful scanner result in the isolated test database.
      await Attachment.updateOne({ _id: doc._id }, { $set: { scan: 'clean' } });
    } else { assert.equal(doc.scan, 'clean'); assert.equal(doc.released, true); }
    await post(admin, edit, action, { action: 'release' });
    await request(app).get(download).expect(200).expect('Content-Type', doc.mediaType)
      .expect('Content-Disposition', /attachment/);
  }
  await request(app).get(publicPage).expect(200).expect(/Download schedule.pdf/).expect(/Download attachment.docx/).expect(/Download site.png/);
  const word = documents.find(doc => doc.filename === 'attachment.docx');
  await post(admin, edit, edit + '/documents/' + word._id, { action: 'remove' });
  await request(app).get(publicPage + '/documents/' + word._id).expect(404);
  const db = Tender.db.db;
  assert.ok(word.storageId);
  assert.equal(await db.collection('tenderFiles.chunks').countDocuments({ files_id: word.storageId }), 0);
  // A file above MongoDB's document limit is stored in chunks and returned byte-for-byte.
  await post(root, settings, settings, { attachmentLimit: '3', attachmentSize: '1', attachmentSizeUnit: 'GB' });
  const large = Buffer.alloc(17 * 1024 * 1024, 32);
  large.write('%PDF-1.4\n');
  large.write('\n%%EOF\n', large.length - 7);
  const editPage = await admin.get(edit).expect(200).expect(/Up to 1 GB each/);
  await admin.post(edit + '/documents').field('_csrf', csrfToken(editPage.text)).attach('file', large, 'large.pdf').expect(303);
  const largeDoc = await Attachment.findOne({ tender: tender._id, filename: 'large.pdf' }).select('+bytes').lean();
  assert.equal(largeDoc.bytes, undefined);
  assert.equal(largeDoc.size, large.length);
  assert.ok(await db.collection('tenderFiles.chunks').countDocuments({ files_id: largeDoc.storageId }) > 1);
  await Attachment.updateOne({ _id: largeDoc._id }, { $set: { scan: 'clean' } });
  await post(admin, edit, edit + '/documents/' + largeDoc._id, { action: 'release' });
  const downloaded = await request(app).get(publicPage + '/documents/' + largeDoc._id).expect(200);
  assert.deepEqual(downloaded.body, large);
  assert.equal(await db.collection('attachmentUploads').countDocuments(), 0);
  const legacyBytes = Buffer.from('%PDF-1.4\n%%EOF\n');
  const legacy = await Attachment.create({
    tender: tender._id, uploader: adminUser._id, label: 'Legacy PDF',
    checksum: 'legacy-inline-pdf', size: legacyBytes.length, bytes: legacyBytes, scan: 'clean', released: true
  });
  const legacyDownload = await request(app).get(publicPage + '/documents/' + legacy._id).expect(200).expect('Content-Type', 'application/pdf');
  assert.deepEqual(legacyDownload.body, legacyBytes);
});

test('released files on published demo tenders can be downloaded locally and remain hidden in production', async () => {
  const tender = await Tender.create({
    title: 'Document download demonstration', slug: 'attachment-download-demo',
    publication: 'published', visibility: 'public', demo: true
  });
  const owner = await testUser('demo-file-owner@example.org', 'admin');
  const bytes = Buffer.from('%PDF-1.4\n%%EOF\n');
  const doc = await Attachment.create({
    tender: tender._id, uploader: owner._id, label: 'Example demo PDF',
    filename: 'demo.pdf', mediaType: 'application/pdf', checksum: 'demo-download-test', size: bytes.length,
    bytes, scan: 'clean', released: true
  });
  const path = '/tenders/' + tender.slug;
  const download = path + '/documents/' + doc._id;
  await request(runtime.app).get(path).expect(200).expect(/Download file/).expect(/Download Example demo PDF/);
  const response = await request(runtime.app).get(download).expect(200).expect('Content-Disposition', /attachment/);
  assert.deepEqual(response.body, bytes);
  const production = createApp({ ...runtime.config, production: true }, { store: new MemoryStore() });
  await request(production).get(path).expect(404);
  await request(production).get(download).expect(404);
  await Attachment.updateOne({ _id: doc._id }, { $set: { released: false } });
  await request(runtime.app).get(download).expect(404);
  await request(runtime.app).get(path).expect(200).expect((result) => assert.doesNotMatch(result.text, /Download Example demo PDF/));
});

test('public tender references use monthly serials, preserve prior lookups and remain fixed on edits', async () => {
  const legacyCode = 'GT-1234567890ABCDEF-999';
  const old = await Tender.create({
    title: 'Existing reference migration', slug: 'old-reference-test',
    reference: 'ARCHIVE-PRIVATE-572', referenceKey: 'archiveprivate572', publicReference: legacyCode,
    dummyNumber: '1234567890', referenceSequence: 999, createdAt: new Date('2035-01-10T00:00:00Z'), publication: 'published'
  });
  const january = await Tender.create({
    title: 'January migration', slug: 'january-reference-test',
    createdAt: new Date('2035-01-31T18:29:59Z'), publication: 'archived'
  });
  const february = await Tender.create({
    title: 'February migration', slug: 'february-reference-test',
    createdAt: new Date('2035-01-31T18:30:00Z'), deletedAt: new Date()
  });
  const nextYear = await Tender.create({
    title: 'Next January migration', slug: 'next-january-reference-test',
    createdAt: new Date('2036-01-10T00:00:00Z'), publication: 'published'
  });
  await migrateTenderReferences();
  const migrated = await Tender.findById(old._id).lean();
  assert.equal(migrated.publicReference, '01-GT-000001');
  assert.equal(migrated.dummyNumber, '000001');
  assert.equal(migrated.referencePeriod, '2035-01');
  assert.ok(migrated.publicReferenceHistory.includes(legacyCode));
  assert.equal((await Tender.findById(january._id).lean()).publicReference, '01-GT-000002');
  assert.equal((await Tender.findById(february._id).lean()).publicReference, '02-GT-000001');
  assert.equal((await Tender.findById(nextYear._id).lean()).publicReference, '01-GT-000001');
  await migrateTenderReferences();
  assert.equal((await Tender.findById(old._id).lean()).publicReference, migrated.publicReference);
  await request(runtime.app).get('/tenders').query({ q: legacyCode }).expect(200).expect(/Existing reference migration/);
  await request(runtime.app).get('/tenders').query({ q: '01-GT-000001' }).expect(200)
    .expect(/Existing reference migration/).expect(/Next January migration/);
  const adminUser = await testUser('reference-admin@example.org', 'admin');
  const rootUser = await testUser('reference-root@example.org', 'superadmin');
  const staffUser = await testUser('reference-staff@example.org', 'staff');
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const [admin, root, staff] = [request.agent(app), request.agent(app), request.agent(app)];
  for (const [agent, user] of [[admin, adminUser], [root, rootUser], [staff, staffUser]]) {
    assert.equal((await login(agent, user.email)).status, 303);
  }
  const add = '/admin/tenders/new';
  const form = await admin.get(add).expect(200);
  const dummy = form.text.match(/value="(\d+)" name="dummyNumber" readonly/)?.[1];
  assert.ok(dummy);
  const fields = {
    title: 'Reference demo PRIVATE-REF-901', reference: 'PRIVATE-REF-901',
    authority: 'Example issuing authority', summary: 'Notice PRIVATE-REF-901'
  };
  await admin.post(add).type('form').send({ _csrf: csrfToken(form.text), ...fields, dummyNumber: 'forged', publicReference: 'forged' }).expect(303);
  const first = await Tender.findOne({ reference: fields.reference }).lean();
  assert.equal(first.dummyNumber, dummy);
  assert.match(first.publicReference, /^(?:0[1-9]|1[0-2])-GT-\d{6,}$/);
  assert.equal(first.type, null);
  const secondFields = { ...fields, title: 'Another reference demo', reference: 'PRIVATE-REF-902', summary: '' };
  await post(admin, add, add, secondFields);
  const second = await Tender.findOne({ reference: secondFields.reference }).lean();
  assert.equal(second.referenceSequence, first.referenceSequence + 1);
  assert.ok(first.publicReference.endsWith('-GT-' + first.dummyNumber));
  assert.ok(second.publicReference.endsWith('-GT-' + second.dummyNumber));
  const edit = '/admin/tenders/' + first._id;
  await post(admin, edit, edit + '/publication', { action: 'publish' });
  const publicPath = '/tenders/' + first.slug;
  const page = await request(app).get(publicPath).expect(200);
  assert.ok(page.text.includes(first.publicReference));
  assert.doesNotMatch(page.text, /PRIVATE-REF-901/i);
  for (const publicApp of [app, createApp({ ...runtime.config, searchMode: 'text' }, { store: new MemoryStore() })]) {
    await request(publicApp).get('/tenders').query({ q: first.publicReference.toLowerCase() }).expect(200).expect(/Reference demo/);
    await request(publicApp).get('/tenders').query({ q: first.reference }).expect(200).expect(/No tenders found/);
  }
  for (const agent of [admin, root, staff]) {
    await agent.get('/admin/tenders').query({ q: first.publicReference }).expect(200).expect(/PRIVATE-REF-901/);
  }
  const latest = await Tender.findById(first._id).lean();
  await post(admin, edit, edit, { ...fields, reference: 'PRIVATE-REF-903', version: latest.updatedAt.toISOString() });
  const edited = await Tender.findById(first._id).lean();
  assert.equal(edited.publicReference, first.publicReference);
  assert.equal(edited.dummyNumber, first.dummyNumber);
  assert.equal(edited.referenceSequence, first.referenceSequence);
  assert.equal(edited.referencePeriod, first.referencePeriod);
  assert.deepEqual(edited.publicReferenceHistory, first.publicReferenceHistory);
  await request(app).get(publicPath).expect(200).expect(result => assert.doesNotMatch(result.text, /PRIVATE-REF-90[13]/i));
  await request(app).get('/tenders').query({ q: edited.publicReference }).expect(200).expect(result => assert.ok(result.text.includes(edited.publicReference)));
  for (const agent of [admin, root, staff]) {
    await agent.get('/admin/tenders').query({ q: edited.publicReference }).expect(200).expect(/PRIVATE-REF-903/);
  }
  const correction = await admin.get(edit).expect(200);
  assert.doesNotMatch(correction.text, /name="amendment"/);
  await admin.post(edit).type('form').send({
    _csrf: csrfToken(correction.text), ...fields, reference: edited.reference,
    version: edited.updatedAt.toISOString()
  }).expect(303);
  assert.equal((await Tender.findById(first._id).lean()).publicReference, edited.publicReference);
  await post(admin, add, add, { ...secondFields, title: 'Third reference demo', reference: 'PRIVATE-REF-904' });
  const third = await Tender.findOne({ reference: 'PRIVATE-REF-904' }).lean();
  assert.equal(third.referenceSequence, second.referenceSequence + 1);
  await post(admin, edit + '/delete', edit + '/delete', {});
  assert.equal(await Tender.findById(first._id).lean(), null);
  await post(admin, '/admin/tenders', edit + '/restore', {}, 404);
});

test('workspace filter panels apply scoped filters and expired tenders follow 1-month retention lifecycle', async () => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const manager = request.agent(app);
  const member = request.agent(app);
  const superAgent = request.agent(app);
  const customer = request.agent(app);
  const worker = await testUser('filter-worker@example.org', 'staff', 'tenders');
  await testUser('filter-admin@example.org', 'admin');
  await testUser('filter-super@example.org', 'superadmin');
  const ordinary = await testUser('filter-customer@example.org');
  assert.equal((await login(manager, 'filter-admin@example.org')).status, 303);
  assert.equal((await login(member, worker.email)).status, 303);
  assert.equal((await login(superAgent, 'filter-super@example.org')).status, 303);
  assert.equal((await login(customer, ordinary.email)).status, 303);
  await Tender.insertMany(Array.from({ length: 31 }, (_, id) => ({
    title: `Filter exercise match ${String(id).padStart(2, '0')}`, slug: `filter-exercise-${id}`,
    category: 'Research', publication: 'draft', status: 'open', visibility: 'public',
  })));
  await Tender.create({ title: 'Filter exercise excluded status', slug: 'filter-exercise-closed', category: 'Research', publication: 'draft', status: 'closed' });
  const now = Date.now();
  const recentExpired = await Tender.create({
    title: 'Recently closed retained tender', slug: 'recent-closed-tender',
    authority: 'Test Authority', category: 'Electrical Works', subcategory: 'Electrical Testing',
    publication: 'published', status: 'open', visibility: 'public',
    closingDate: new Date(now - 10 * 86_400_000).toISOString(),
  });
  const expiredBeyondMonth = await Tender.create({
    title: 'Older than one month tender', slug: 'over-month-closed-tender',
    authority: 'Test Authority', category: 'Research',
    publication: 'published', status: 'open', visibility: 'public',
    closingDate: new Date(now - 40 * 86_400_000).toISOString(),
  });
  await SavedTender.create({ owner: ordinary._id, tender: recentExpired._id });

  await request(app).get('/tenders/' + recentExpired.slug).expect(404);
  await request(app).get('/tenders').query({ q: 'Recently closed retained tender' }).expect(200).expect(/No tenders found/);
  const accountPage = await customer.get('/account').expect(200);
  assert.doesNotMatch(accountPage.text, /Recently closed retained tender/);
  assert.equal(await SavedTender.countDocuments({ owner: ordinary._id, tender: recentExpired._id }), 0);

  const scoped = await manager.get('/admin/tenders').query({ q: 'Filter exercise', status: 'open', category: 'Research', publication: 'draft', sort: 'title' }).expect(200);
  assert.match(scoped.text, /First|Filter exercise match 00/);
  assert.doesNotMatch(scoped.text, /Filter exercise excluded status|Recently closed retained tender|Older than one month tender|Filter exercise match 30/);
  const next = scoped.text.match(/href="([^"]+page=2)"[^>]*>Next/)[1].replaceAll('&amp;', '&');
  assert.match(next, /status=open/);
  const second = await manager.get(next).expect(200);
  assert.match(second.text, /Filter exercise match 30/);
  assert.doesNotMatch(second.text, /Filter exercise match 00/);

  const oldList = await manager.get('/admin/tenders').query({ lifecycle: 'old' }).expect(200);
  assert.match(oldList.text, /Recently closed retained tender/);
  assert.doesNotMatch(oldList.text, /Older than one month tender/);
  assert.equal(await Tender.findById(expiredBeyondMonth._id).lean(), null);
  for (const dashboardAgent of [manager, member, superAgent]) {
    const path = dashboardAgent === superAgent ? '/super-admin' : dashboardAgent === member ? '/staff' : '/admin';
    const dash = await dashboardAgent.get(path).expect(200);
    assert.match(dash.text, /Old tenders \(1 mo\)/);
    assert.doesNotMatch(dash.text, /Older than one month tender/);
  }

  for (const url of ['/admin', '/admin/tenders', '/admin/enquiries', '/admin/accounts', '/admin/team', '/admin/depts',
    '/admin/categories', '/admin/imports', '/admin/content', '/admin/audit']) {
    const result = await manager.get(url).expect(200);
    assert.match(result.text, /class="workspace-filters"/, url);
  }
  const team = await manager.get('/admin/team').query({ q: 'filter-', role: 'superadmin', status: 'active' }).expect(200);
  assert.match(team.text, /filter-worker@example.org/);
  assert.doesNotMatch(team.text, /filter-admin@example.org|filter-customer@example.org/);
  const accounts = await manager.get('/admin/accounts').query({ q: ordinary.email, role: 'user', status: 'active' }).expect(200);
  assert.match(accounts.text, /filter-customer@example.org/);
  const categories = await member.get('/admin/categories').query({ q: 'Works', kind: 'category' }).expect(200);
  assert.match(categories.text, /Electrical Works/);
  assert.doesNotMatch(categories.text, /Electrical Testing/);
  const audit = await manager.get('/admin/audit').query({ action: 'site.logo.removed' }).expect(200);
  assert.match(audit.text, /site.logo.removed/);
  assert.doesNotMatch(audit.text, /tender\.deleted/);
  const activity = await manager.get('/admin').query({ from: '2099-01-01' }).expect(200);
  assert.match(activity.text, /Filter dashboard activity/);
  assert.doesNotMatch(activity.text, /Filter exercise match/);

  const pageBatch = await Tender.insertMany(Array.from({ length: 12 }, (_, index) => {
    const closingAt = new Date(Date.now() + (index + 1) * 3_600_000).toISOString();
    return {
      title: `Paged public tender ${String(index).padStart(2, '0')}`, slug: `paged-public-${index}`,
      authority: 'Paged Authority', state: `Paged State ${String(index).padStart(2, '0')}`,
      publication: 'published', status: 'open', visibility: 'public',
      closingDate: closingAt, closingDay: closingAt.slice(0, 10),
      publishedAt: new Date(Date.now() - index * 1000),
    };
  }));
  await SavedTender.insertMany(pageBatch.map((item) => ({ owner: ordinary._id, tender: item._id })));
  await request(app).get('/').expect(200).expect(/Home tender pages/).expect(/href="\/\?page=2"/);
  await request(app).get('/?page=2').expect(200).expect(/Page 2 of/);
  await request(app).get('/browse/state?page=2').expect(301).expect('Location', '/tenders');
  await request(app).get('/tenders?page=2').expect(200).expect(/Page 2 of/);
  const pagedSaves = await customer.get('/account').expect(200);
  assert.match(pagedSaves.text, /Saved tender pages/);
  assert.match(pagedSaves.text, /savedPage=2#saved-tenders/);
  await customer.get('/account?savedPage=2').expect(200).expect(/Page 2 of 2/);

  await manager.get('/admin/imports').expect(200).expect(/Excel \/ CSV column structure/).expect(/Download Excel \(\.xlsx\) template/);
  const tplXlsx = await manager.get('/admin/imports/template.xlsx').buffer(true).parse((res, fn) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => fn(null, Buffer.concat(chunks)));
  }).expect(200);
  const tplRows = await readImport('template.xlsx', tplXlsx.body);
  assert.equal(tplRows.length, 1);
  assert.deepEqual(tplRows[0].errors, {});
  const bulkBuf = buildXlsx([
    ['title', 'authority', 'category', 'closingDate', 'value'],
    ['Excel Bulk Notice A', 'Bulk Authority', 'Civil Works', '2099-05-01T17:00', '500000'],
    ['Excel Bulk Notice B', 'Bulk Authority', 'Electrical Works', '2099-05-02T17:00', '750000'],
  ]);
  const importsPage = await manager.get('/admin/imports').expect(200);
  const bulkPreview = await manager.post('/admin/imports').field('_csrf', csrfToken(importsPage.text))
    .attach('file', bulkBuf, { filename: 'bulk-tenders.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    .expect(303);
  await post(manager, bulkPreview.headers.location, bulkPreview.headers.location + '/commit', { publish: 'yes' });
  await request(app).get('/tenders').query({ q: 'Excel Bulk Notice A' }).expect(200).expect(/Excel Bulk Notice A/);
  const exportedXlsx = await manager.get('/admin/imports/export.xlsx').buffer(true).parse((res, fn) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => fn(null, Buffer.concat(chunks)));
  }).expect(200);
  const exportedRows = await readImport('export.xlsx', exportedXlsx.body);
  assert.ok(exportedRows.some((row) => row.data.title === 'Excel Bulk Notice A'));

  const bulkDelA = await Tender.create({ title: 'Bulk delete tender 1', slug: 'bulk-del-1', authority: 'Bulk Auth', category: 'BulkCat', subcategory: 'BulkSub' });
  const bulkDelB = await Tender.create({ title: 'Bulk delete tender 2', slug: 'bulk-del-2', authority: 'Bulk Auth', category: 'BulkCat', subcategory: 'BulkSub' });
  const bulkDelOld = await Tender.create({ title: 'Bulk delete old tender', slug: 'bulk-del-old', authority: 'Bulk Auth', closingDate: new Date(now - 5 * 86_400_000).toISOString() });
  const catHost = await Tender.create({ title: 'Category bulk clear host', slug: 'cat-bulk-host', authority: 'Bulk Auth', category: 'BulkCat', subcategory: 'BulkSub' });

  await post(manager, '/admin/categories', '/admin/categories/bulk-remove', {
    items: [
      JSON.stringify({ kind: 'category', name: 'BulkCat', parent: '' }),
      JSON.stringify({ kind: 'subcategory', name: 'BulkSub', parent: 'BulkCat' }),
    ],
  });
  const clearedHost = await Tender.findById(catHost._id).lean();
  assert.equal(clearedHost.category, null);
  assert.equal(clearedHost.subcategory, null);

  await post(manager, '/admin/tenders', '/admin/tenders/bulk-delete', {
    returnTo: 'active',
    ids: [String(bulkDelA._id), String(bulkDelB._id)],
  });
  assert.equal(await Tender.countDocuments({ _id: { $in: [bulkDelA._id, bulkDelB._id] } }), 0);

  const oldDelRes = await post(manager, '/admin/tenders?lifecycle=old', '/admin/tenders/bulk-delete', {
    returnTo: 'old',
    ids: [String(bulkDelOld._id)],
  });
  assert.match(oldDelRes.headers.location, /\/admin\/tenders\?lifecycle=old&status=bulk-deleted/);
  assert.equal(await Tender.findById(bulkDelOld._id).lean(), null);
});

test('redesigned homepage, expanded about us, and dpdp act policy page render cleanly', async (t) => {
  const app = createApp({ ...runtime.config, indexing: true, sitemapCacheMs: 0 }, { store: new MemoryStore() });
  const home = await request(app).get('/').expect(200);
  assert.match(home.text, /Find Government <span>Tenders in India<\/span>/);
  assert.match(home.text, /Search live tenders by keyword, state, category or department, and get expert help to bid with confidence\./);
  assert.match(home.text, /class="home-hero-cta"[\s\S]*href="\/callback"/);
  assert.match(home.text, /Closing soon tenders/);
  assert.match(home.text, /How It Works/);
  assert.match(home.text, /Bid with support/);
  assert.match(home.text, /Ahmedabad-based team can help with tender document checking/);
  assert.match(home.text, /Ready to win your next tender\?/);
  assert.match(home.text, /Request free callback/);
  assert.match(home.text, /Chat on WhatsApp/);
  assert.match(home.text, /class="shell home-faq home-section"/);
  assert.match(home.text, /What is a tender\?/);
  assert.match(home.text, /What is EMD\?/);
  assert.match(home.text, /"@type":"FAQPage"/);
  assert.doesNotMatch(home.text, /home-testimonials/);
  assert.doesNotMatch(home.text, /Privacy standard|DPDP Act, 2023 Compliance/);
  assert.match(home.text, /href="\/dpdp-policy"/);
  assert.match(home.text, /DPDP Act policy/);
  const editor = request.agent(app);
  const manager = await testUser('homepage-content@example.org', 'admin');
  await login(editor, manager.email);
  t.after(() => Content.deleteOne({ slug: 'homepage-testimonials' }));
  const testimonialPath = '/admin/content/homepage-testimonials';
  const fields = { title: 'Customer testimonials', body: 'Test Fixture | Fixture Company\nTest-only quote for publication workflow.' };
  await post(editor, '/admin/content', testimonialPath, { ...fields, body: 'Invalid entry', action: 'publish' }, 422);
  await post(editor, '/admin/content', testimonialPath, { ...fields, action: 'save' });
  await request(app).get('/').expect(200).expect(response => assert.doesNotMatch(response.text, /Test-only quote/));
  await post(editor, '/admin/content', testimonialPath, { ...fields, action: 'publish' });
  await request(app).get('/').expect(200).expect(/Test-only quote for publication workflow/).expect(/Fixture Company/);
  await post(editor, '/admin/content', testimonialPath, { ...fields, action: 'unpublish' });
  await request(app).get('/').expect(200).expect(response => assert.doesNotMatch(response.text, /Test-only quote/));
  await request(app).get('/homepage-testimonials').expect(404);


  // Header navigation places About right after Services & Pricing.
  assert.match(home.text, /<nav class="desktop-nav"[\s\S]*href="\/services"[\s\S]*href="\/pricing"[\s\S]*href="\/about"[\s\S]*href="\/help"/);

  // About page defaults: structured hero & mission with zero hardcoded offer/team cards.
  const about = await request(app).get('/about').expect(200);
  assert.match(about.text, /About Golden Tender/);
  assert.match(about.text, /Our mission/);
  assert.doesNotMatch(about.text, /about-offer-card|about-team-card/);

  // Admin uploads a hero canvas video/image and team member photo, and publishes custom About content.
  t.after(() => Content.deleteOne({ slug: 'about' }));
  const photo = await sharp({ create: { width: 120, height: 120, channels: 3, background: { r: 245, g: 160, b: 0 } } }).png().toBuffer();
  const teamUploadPage = await editor.get('/admin/sections?tab=about').expect(200);
  await editor.post('/admin/sections/about/media')
    .attach('file', photo, { filename: 'founder.png', contentType: 'image/png' })
    .field('_csrf', csrfToken(teamUploadPage.text))
    .field('title', 'Founder headshot')
    .field('target', 'team')
    .expect(303);

  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00]);
  const canvasUploadPage = await editor.get('/admin/sections?tab=about').expect(200);
  await editor.post('/admin/sections/about/media')
    .attach('file', mp4Bytes, { filename: 'overview.mp4', contentType: 'video/mp4' })
    .field('_csrf', csrfToken(canvasUploadPage.text))
    .field('title', 'Platform walkthrough video')
    .field('target', 'canvas')
    .expect(303);

  const aboutDoc = await Content.findOne({ slug: 'about' }).lean();
  const photoMedia = aboutDoc.media.find((m) => m.kind === 'image');
  const videoMedia = aboutDoc.media.find((m) => m.kind === 'video');
  assert.ok(photoMedia && videoMedia);

  await post(editor, '/admin/sections?tab=about', '/admin/sections?tab=about', {
    tab: 'about',
    revision: String(aboutDoc.serviceRevision || 0),
    heroHeading: 'Inside Golden Tender',
    heroBody: 'Built in Ahmedabad for Indian contractors and MSMEs.',
    canvasMediaId: String(videoMedia._id),
    canvasCaption: '2-minute portal walkthrough',
    ctaLabel: 'Browse live tenders',
    ctaHref: '/tenders',
    missionHeading: 'Why we exist',
    missionBody: 'Bringing transparent tender discovery to every bidder.',
    offerHeading: 'Our core capabilities',
    offerIntro: 'Practical tools designed for bid teams.',
    offerTitle: ['Daily IST Deadline Alerts', 'MSME Bid Advisory'],
    offerDescription: ['Track deadlines accurately in IST.', 'Documentation review before submission.'],
    offerLabel: ['Search tenders', 'View pricing'],
    offerHref: ['/tenders', '/pricing'],
    teamHeading: 'Leadership & research team',
    teamIntro: 'Specialists behind our tender intelligence.',
    teamName: ['Aarav Patel'],
    teamRole: ['Director of Procurement'],
    teamBio: ['12 years advising public works contractors.'],
    teamPhotoId: [String(photoMedia._id)],
    teamLabel: ['Contact Aarav'],
    teamHref: ['/contact'],
    sectionOrder: ['team', 'mission', 'offer'],
    action: 'publish',
  });

  const publishedAbout = await request(app).get('/about').expect(200);
  assert.match(publishedAbout.text, /Inside Golden Tender/);
  assert.match(publishedAbout.text, /<video[^>]+aria-label="Platform walkthrough video"/);
  assert.match(publishedAbout.text, /2-minute portal walkthrough/);
  assert.match(publishedAbout.text, /Why we exist/);
  assert.match(publishedAbout.text, /Daily IST Deadline Alerts/);
  assert.match(publishedAbout.text, /MSME Bid Advisory/);
  assert.match(publishedAbout.text, /Aarav Patel/);
  assert.match(publishedAbout.text, /Director of Procurement/);
  assert.match(publishedAbout.text, new RegExp(`/page-media/about/${photoMedia._id}`));
  assert.ok(publishedAbout.text.indexOf('Leadership &amp; research team') < publishedAbout.text.indexOf('Why we exist'));
  assert.ok(publishedAbout.text.indexOf('Why we exist') < publishedAbout.text.indexOf('Our core capabilities'));
  await request(app).get(`/page-media/about/${videoMedia._id}`).expect(200).expect('Content-Type', /video\/mp4/);

  const dpdp = await request(app).get('/dpdp-policy').expect(200);
  assert.match(dpdp.text, /DPDP Act policy/);
  assert.match(dpdp.text, /Digital Personal Data Protection Act, 2023/);
  assert.match(dpdp.text, /1\. Data Fiduciary and applicability/);
  assert.match(dpdp.text, /4\. Rights of Data Principals/);
  assert.match(dpdp.text, /6\. Grievance redressal and contact/);

  const sitemap = await request(app).get('/sitemap.xml').expect(200);
  assert.match(sitemap.text, /\/dpdp-policy<\/loc>/);
});

test('homepage statistics reflect published, live and disclosed tender values', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const liveApp = createApp({ ...runtime.config, production: true }, { store: new MemoryStore() });
  async function statistics(target) {
    const { text } = await request(target).get('/').expect(200);
    const metric = name => text.match(new RegExp(`data-home-stat="${name}">([^<]+)`))[1];
    const amount = metric('value');
    return { active: Number(metric('active').replaceAll(',', '')), published: Number(metric('published').replaceAll(',', '')),
      value: amount === 'Not disclosed' ? 0 : Math.round(Number(amount.replace(/[^0-9.]/g, '')) * 100) };
  }
  const baseline = await statistics(app);
  const liveBaseline = await statistics(liveApp);
  const base = { title: 'Statistics fixture', publication: 'published', visibility: 'public', status: 'open',
    closingDate: new Date(Date.now() + 86_400_000 * 10).toISOString() };
  const amount = { minor: 12_345_678, currency: 'INR' };
  const rows = await Tender.insertMany([
    { ...base, slug: 'stats-open-value', value: amount },
    { ...base, slug: 'stats-open-unknown' },
    { ...base, slug: 'stats-closed', status: 'closed', value: amount },
    { ...base, slug: 'stats-expired', closingDate: new Date(Date.now() - 86_400_000).toISOString(), value: amount },
    { ...base, slug: 'stats-draft', publication: 'draft', value: amount },
    { ...base, slug: 'stats-archived', publication: 'archived', value: amount },
    { ...base, slug: 'stats-restricted', visibility: 'restricted', value: amount },
    { ...base, slug: 'stats-deleted', deletedAt: new Date(), value: amount },
    { ...base, slug: 'stats-demo', demo: true, value: amount },
  ]);
  t.after(() => Tender.deleteMany({ _id: { $in: rows.map(row => row._id) } }));
  invalidateSeoCache();
  assert.deepEqual(await statistics(app), { active: baseline.active + 3, published: baseline.published + 5,
    value: baseline.value + amount.minor * 2 });
  assert.deepEqual(await statistics(liveApp), { active: liveBaseline.active + 2, published: liveBaseline.published + 4,
    value: liveBaseline.value + amount.minor });
  await Tender.updateOne({ _id: rows[0]._id }, { $set: { publication: 'archived' } });
  invalidateSeoCache();
  assert.deepEqual(await statistics(liveApp), { active: liveBaseline.active + 1, published: liveBaseline.published + 3,
    value: liveBaseline.value });
});

test('password recovery preserves the request website origin when a differently configured worker sends mail', async () => {
  const canonical = 'https://tenders.example.org';
  const alias = 'https://www.tenders.example.org';
  const config = { ...runtime.config, origin: canonical, originAliases: [alias], trustProxy: 1, mailTransport: 'brevo' };
  const app = createApp(config, { store: new MemoryStore() });
  const users = await Promise.all(['alias', 'unapproved'].map(kind => testUser(`reset-origin-${kind}@example.org`)));
  for (const [user, host] of [[users[0], 'www.tenders.example.org'], [users[1], 'unapproved.example.org']]) {
    const agent = request.agent(app);
    const page = await agent.get('/recover').set('X-Forwarded-Host', host).set('X-Forwarded-Proto', 'https').expect(200);
    await agent.post('/recover').set('X-Forwarded-Host', host).set('X-Forwarded-Proto', 'https').type('form')
      .send({ _csrf: csrfToken(page.text), email: user.email }).expect(200);
  }
  const jobs = await Job.find({ kind: 'recovery', user: { $in: users.map(user => user._id) } }).lean();
  assert.equal(jobs.length, 2);
  assert.equal(jobs.find(job => String(job.user) === String(users[0]._id)).linkOrigin, alias);
  assert.equal(jobs.find(job => String(job.user) === String(users[1]._id)).linkOrigin, canonical);
  const messages = new Map();
  const workerConfig = { ...config, origin: 'http://localhost:3000', originAliases: [] };
  for (let i = 0; i < 30 && messages.size < 2; i++) {
    if (!await processMail(workerConfig, async message => {
      if (users.some(user => user.email === message.to)) messages.set(message.to, message.text);
      return 'test-delivery';
    })) break;
  }
  for (const [user, origin] of [[users[0], alias], [users[1], canonical]]) {
    const text = messages.get(user.email);
    assert.ok(text);
    assert.ok(text.includes(`${origin}/reset/`));
    assert.doesNotMatch(text, /localhost|unapproved\.example\.org/);
    await request(app).get(`/reset/${text.match(/\/reset\/([A-Za-z0-9_-]{43})/)[1]}`).expect(200);
  }
});

test('super administrators manage service cards with separate draft and published content', async (t) => {
  t.after(() => Content.deleteOne({ slug: 'services' }));
  const app = createApp({ ...runtime.config, indexing: true, sitemapCacheMs: 0 }, { store: new MemoryStore() });
  const root = request.agent(app);
  const admin = request.agent(app);
  await testUser('services-root@example.org', 'superadmin');
  await testUser('services-admin@example.org', 'admin');
  await login(root, 'services-root@example.org');
  await login(admin, 'services-admin@example.org');
  const path = '/admin/services';
  await request(app).get('/services').expect(200).expect(/Tender discovery and support/).expect(/Tender information and documents/);
  await admin.get(path).expect(403);
  await root.get(path).expect(200).expect(/Add service card/).expect(/Publish services page/);
  await request(app).get('/sitemap.xml').expect(200).expect(/\/services<\/loc>/);
  const fields = {
    revision: 0, heading: 'Procurement services', intro: 'Find relevant notices and prepare your shortlist.', cardsHeading: 'Services available',
    cardTitle: ['Bid research', 'Document review'], cardDescription: ['Research published procurement notices.', 'Read supporting notice documents.'],
    cardLabel: ['View tenders', ''], cardHref: ['/tenders', ''],
    showCallout: 'on', calloutHeading: 'Speak with our team', calloutText: 'Contact us for further information.',
    calloutLabel: 'Contact us', calloutHref: '/contact',
  };
  async function submit(agent, source, values, status = 303) {
    const page = await agent.get(source).expect(200);
    const form = new URLSearchParams({ _csrf: csrfToken(page.text) });
    for (const [key, value] of Object.entries(values)) {
      for (const entry of Array.isArray(value) ? value : [value]) form.append(key, String(entry));
    }
    return agent.post(path).type('form').send(form.toString()).expect(status);
  }
  await submit(admin, '/account', { ...fields, action: 'publish' }, 403);
  await submit(root, path, { ...fields, action: 'save' });
  await request(app).get('/services').expect(200).expect(response => assert.doesNotMatch(response.text, /Procurement services/));
  await root.get(path).expect(200).expect(/Bid research/);
  await submit(root, path, { ...fields, revision: 1, cardHref: ['javascript:alert(1)', ''], action: 'publish' }, 422);
  await submit(root, path, { ...fields, revision: 1, action: 'publish' });
  const published = await request(app).get('/services').expect(200).expect(/Procurement services/).expect(/Speak with our team/);
  assert.ok(published.text.indexOf('Bid research') < published.text.indexOf('Document review'));
  assert.match(published.text, /href="\/tenders">View tenders/);
  await submit(root, path, { ...fields, revision: 1, action: 'publish' }, 409);
  await submit(root, path, { ...fields, revision: 2, cardTitle: ['Document review'], cardDescription: ['Updated document service.'],
    cardLabel: [''], cardHref: [''], showCallout: '', action: 'publish' });
  const updated = await request(app).get('/services').expect(200).expect(/Updated document service/);
  assert.doesNotMatch(updated.text, /Bid research|Speak with our team/);
  const sitemap = await request(app).get('/sitemap.xml').expect(200);
  assert.equal((sitemap.text.match(/\/services<\/loc>/g) || []).length, 1);
  assert.ok(await Audit.exists({ action: 'services.published' }));
});

test('contact and callback forms retain validation and save the correct enquiry type', async (t) => {
  const email = 'contact-ui-test@example.org';
  const adminUser = await testUser('enq-admin@example.org', 'admin');
  const app = createApp({
    ...runtime.config,
    traffic: { ...runtime.config.traffic, CONTACT: { limit: 30, windowMs: 60_000 } },
  }, { store: new MemoryStore() });
  const visitor = request.agent(app);
  const rootAgent = request.agent(app);
  assert.equal((await login(rootAgent, adminUser.email)).status, 303);
  t.after(async () => {
    await Enquiry.deleteMany({ email: { $in: [email, 'contact-enq2@example.org'] } });
    await TrafficCounter.deleteMany({ policy: 'CONTACT' });
  });

  const contact = { name: 'Test Visitor', email, phone: '+91 98250 12345', state: 'Gujarat', city: 'Vadodara', message: 'Please share more information about tender discovery.' };
  await visitor.get('/contact').expect(200).expect(/Send us a message/).expect(/Request free callback/).expect(/name="state"/).expect(/name="city"/).expect(/name="phone"/);
  await visitor.get('/callback').expect(200).expect(/Your callback details/).expect(/name="phone"/).expect(/name="state"/).expect(/name="city"/);

  // Strict validation rejects short phones, letters, emojis in phone, emojis in name/state/city, and missing state/city.
  await post(visitor, '/callback', '/callback', { ...contact, phone: '123' }, 422);
  await post(visitor, '/contact', '/contact', { ...contact, phone: '98250abc45' }, 422);
  await post(visitor, '/contact', '/contact', { ...contact, phone: '+91 9825012345😀' }, 422);
  await post(visitor, '/contact', '/contact', { ...contact, phone: '1234567890123456' }, 422);
  await post(visitor, '/contact', '/contact', { ...contact, name: 'Bad 🔥 Name' }, 422);
  await post(visitor, '/contact', '/contact', { ...contact, state: 'Gujarat😀' }, 422);
  await post(visitor, '/contact', '/contact', { ...contact, city: '12345' }, 422);
  await post(visitor, '/contact', '/contact', { name: 'Only Name', email, message: 'Missing location and phone.' }, 422);
  assert.equal(await Enquiry.countDocuments({ email }), 0);

  // Staff/Admin forms and Site settings also enforce strict phone & emoji validation.
  await post(rootAgent, '/staff/clients/new', '/staff/clients/new', {
    firstName: 'Bad', lastName: 'User', businessName: 'Test Biz', email: 'bad-tel@example.org',
    phone: '98abc76543', state: 'Gujarat', city: 'Surat',
  }, 422);
  await post(rootAgent, '/admin/settings?tab=contact', '/admin/settings', {
    tab: 'contact', revision: '0', phone: '+91abc000000',
  }, 422);

  await post(visitor, '/contact', '/contact', contact).then(response => assert.equal(response.headers.location, '/contact/received'));
  await post(visitor, '/callback', '/callback', { ...contact, state: 'Maharashtra', city: 'Nagpur', phone: '+91 90000 00000' });
  await post(visitor, '/contact', '/contact', { ...contact, email: 'contact-enq2@example.org', state: 'Rajasthan', city: 'Udaipur' });

  const records = await Enquiry.find({ email }).lean();
  assert.equal(records.length, 2);
  assert.equal(records.find(record => record.kind === 'callback').phone, '+91 90000 00000');
  assert.equal(records.find(record => record.kind === 'contact').state, 'Gujarat');
  assert.equal(records.find(record => record.kind === 'contact').city, 'Vadodara');
  await visitor.get('/contact/received').expect(200).expect(/Request received/).expect(/Your request has been received/);

  // Admin Enquiries page displays state/city dynamic dropdowns, location details, and supports bulk delete.
  const enqList = await rootAgent.get('/admin/enquiries').expect(200);
  assert.match(enqList.text, /<select name="state"[^>]*>[\s\S]*?<option value="Gujarat"/);
  assert.match(enqList.text, /<select name="city"[^>]*>[\s\S]*?<option value="Vadodara"/);
  assert.match(enqList.text, /Vadodara, Gujarat/);

  const filteredEnq = await rootAgent.get('/admin/enquiries').query({ state: 'Rajasthan', city: 'Udaipur' }).expect(200);
  assert.match(filteredEnq.text, /Udaipur, Rajasthan/);
  assert.doesNotMatch(filteredEnq.text, /Vadodara, Gujarat/);

  const contactRec = records.find(record => record.kind === 'contact');
  await rootAgent.get(`/admin/enquiries/${contactRec._id}`).expect(200).expect(/Vadodara/).expect(/Gujarat/);

  const extraEnq = await Enquiry.findOne({ email: 'contact-enq2@example.org' }).lean();
  await post(rootAgent, '/admin/enquiries', '/admin/enquiries/bulk-delete', {
    ids: [String(contactRec._id), String(extraEnq._id)],
  });
  assert.equal(await Enquiry.exists({ _id: contactRec._id }), null);
  assert.equal(await Enquiry.exists({ _id: extraEnq._id }), null);
  assert.ok(await Audit.exists({ action: 'enquiry.bulk.deleted' }));

  const afterEnqDelete = await rootAgent.get('/admin/enquiries').expect(200);
  assert.doesNotMatch(afterEnqDelete.text, /<option value="Vadodara"/);
  assert.doesNotMatch(afterEnqDelete.text, /<option value="Udaipur"/);
});

test('super administrators configure individual staff and administrator feature access', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const rootUser = await testUser('permissions-root@example.org', 'superadmin');
  const staffUser = await testUser('permissions-staff@example.org', 'staff', 'enquiries');
  const adminUser = await testUser('permissions-admin@example.org', 'admin');
  const enquiry = await Enquiry.create({ name: 'Permissions enquiry', email: 'permissions-contact@example.org', kind: 'contact', message: 'Permission details test.' });
  t.after(() => Enquiry.deleteOne({ _id: enquiry._id }));
  const root = request.agent(app);
  const employee = request.agent(app);
  const admin = request.agent(app);
  assert.equal((await login(root, rootUser.email)).status, 303);
  assert.equal((await login(employee, staffUser.email)).status, 303);
  assert.equal((await login(admin, adminUser.email)).status, 303);
  const staffPath = '/admin/team/' + staffUser._id + '/permissions';
  const adminPath = '/admin/team/' + adminUser._id + '/permissions';
  await root.get('/admin/team').expect(200).expect(/Configure access/);
  await root.get('/admin/enquiries').expect(200).expect(/View details/);
  await root.get('/admin/enquiries/' + enquiry._id).expect(200).expect(/Permission details test/);
  const accessEditor = await root.get(staffPath).expect(200).expect(/Feature access/).expect(/Select all/);
  for (const permission of configurablePermissions) assert.ok(accessEditor.text.includes(`name="permissions" value="${permission}"`));
  for (const route of ['/admin/storage', '/admin/attendance/shifts', '/admin/attendance/settings']) {
    await employee.get(route).expect(403);
    await admin.get(route).expect(403);
  }
  await admin.get(staffPath).expect(403);
  await post(admin, '/admin/team', staffPath, { action: 'save', permissions: 'enquiries' }, 403);
  await post(root, staffPath, staffPath, { action: 'save', permissions: 'superadmin' }, 422);
  async function grant(path, keys, action = 'save') {
    const page = await root.get(path).expect(200);
    const form = new URLSearchParams({ _csrf: csrfToken(page.text), action });
    for (const key of keys) form.append('permissions', key);
    return root.post(path).type('form').send(form.toString()).expect(303);
  }
  await grant(staffPath, ['enquiries', 'imports', 'content', 'services']);
  await employee.get('/staff/pricing').expect(403);
  await post(employee, '/staff', '/staff/pricing', {}, 403);
  await employee.get('/api/workspace-access').expect(200, { access: 'imports,enquiries,content,services' });
  await employee.get('/admin/enquiries').expect(200);
  for (const route of ['/admin/enquiries', '/admin/imports', '/admin/content', '/admin/services']) await employee.get(route).expect(200);
  for (const route of ['/admin/tenders', '/admin/accounts', '/admin/team', '/admin/settings']) await employee.get(route).expect(403);
  const dashboard = await employee.get('/staff').expect(200);
  assert.match(dashboard.text, /Your recent imports/);
  assert.doesNotMatch(dashboard.text, /Draft notices|href="\/admin\/tenders"/);

  await grant(adminPath, ['tenders', 'categories', 'team']);
  await admin.get('/staff/pricing').expect(403);
  await admin.get('/api/workspace-access').expect(200, { access: 'tenders,categories,team' });
  await admin.get('/admin/tenders').expect(200);
  await admin.get('/admin/categories').expect(200);
  await admin.get('/admin/team').expect(200);
  for (const route of ['/admin/imports', '/admin/enquiries', '/admin/accounts', '/admin/settings', '/admin/client-requests']) await admin.get(route).expect(403);
  await admin.get('/admin').expect(200).expect(response => assert.doesNotMatch(response.text, /Open enquiries|Manage accounts|New enquiries/));
  await post(admin, '/admin/team/new', '/admin/team/new', { name: 'Restricted invite', role: 'staff', email: 'limited-permission-invite@example.org' }, 201);
  const invited = await User.findOne({ email: 'limited-permission-invite@example.org' }).lean();
  assert.deepEqual(invited.featurePermissions.sort(), ['categories', 'tenders']);

  for (const [path, agent, dashboardPath] of [[staffPath, employee, '/staff'], [adminPath, admin, '/admin']]) {
    await grant(path, ['pricing-packages']);
    await agent.get('/staff/pricing').expect(200);
    await agent.get(dashboardPath).expect(200).expect(/href="\/staff\/pricing"/);
    await agent.get('/admin/sections?tab=pricing').expect(403);
    await grant(path, ['client-submit']);
    await agent.get('/staff/pricing').expect(403);
    await agent.get('/staff/clients').expect(200).expect(response => assert.doesNotMatch(response.text, /href="\/staff\/pricing"/));
  }

  await grant(adminPath, ['attendance-shifts', 'attendance-settings', 'storage']);
  await admin.get('/api/workspace-access').expect(200, { access: 'attendance-shifts,attendance-settings,storage' });
  const newTools = await admin.get('/admin').expect(200).expect(/Workspace tools/);
  for (const route of ['/admin/storage', '/admin/attendance/shifts', '/admin/attendance/settings']) {
    assert.ok(newTools.text.includes(`href="${route}"`));
    await admin.get(route).expect(200);
  }
  await admin.get('/admin/attendance').expect(403);
  const storagePage = await admin.get('/admin/storage').expect(200);
  assert.doesNotMatch(storagePage.text, /Browse \/ delete|Save capacity/);
  await admin.get('/admin/storage/data/tenders').expect(403);
  await post(admin, '/admin/storage', '/admin/storage/capacity', { capacityMiB: '512' }, 403);
  const shiftPath = '/admin/attendance/shifts/new';
  await post(admin, shiftPath, shiftPath, { name: 'Delegated shift test', effectiveFrom: '2026-11-01', startTime: '09:00', endTime: '18:00' });
  assert.ok(await AttendanceShift.exists({ nameKey: 'delegated shift test' }));
  t.after(() => AttendanceShift.deleteOne({ nameKey: 'delegated shift test' }));
  await grant(staffPath, ['storage']);
  await employee.get('/staff').expect(200).expect(/href="\/admin\/storage"/);
  await employee.get('/admin/storage').expect(200);
  await employee.get('/admin/storage/data/tenders').expect(403);
  await employee.get('/admin/attendance/shifts').expect(403);
  await grant(adminPath, ['tenders', 'categories', 'team']);
  for (const route of ['/admin/storage', '/admin/attendance/shifts', '/admin/attendance/settings']) await admin.get(route).expect(403);

  await grant(staffPath, []);
  await employee.get('/api/workspace-access').expect(200, { access: '' });
  await employee.get('/staff').expect(200);
  await employee.get('/admin/enquiries').expect(403);
  await grant(staffPath, [], 'reset');
  await employee.get('/admin/enquiries').expect(200);
  await employee.get('/admin/imports').expect(403);
  assert.equal((await User.findById(staffUser._id).lean()).sessionVersion, staffUser.sessionVersion);
  assert.equal((await User.findById(adminUser._id).lean()).sessionVersion, adminUser.sessionVersion);
  await request(app).get('/api/workspace-access').expect(401);
  assert.ok(await Audit.exists({ action: 'account.permissions.updated', target: String(staffUser._id) }));
});

test('attendance records sign-ins, sign-outs, offline gaps, overlapping work and configured holidays', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const rootUser = await testUser('attendance-root@example.org', 'superadmin');
  const staffUser = await testUser('attendance-staff@example.org', 'staff');
  const adminUser = await testUser('attendance-admin@example.org', 'admin');
  const customerUser = await testUser('attendance-client@example.org');
  const root = request.agent(app), staff = request.agent(app), admin = request.agent(app), customer = request.agent(app);
  await Promise.all([[root, rootUser], [staff, staffUser], [admin, adminUser], [customer, customerUser]].map(async ([agent, user]) => {
    assert.equal((await login(agent, user.email)).status, 303);
  }));
  t.after(async () => {
    await AttendancePolicy.deleteOne({ _id: 'company' });
    await AttendanceHoliday.deleteOne({ _id: '2026-11-02' });
    await AttendanceSession.deleteMany({ user: { $in: [rootUser._id, staffUser._id, adminUser._id] } });
  });
  const initial = await AttendanceSession.findOne({ user: staffUser._id }).lean();
  assert.ok(initial.loginAt instanceof Date);
  assert.equal(initial.segments.length, 1);
  assert.equal(await AttendanceSession.countDocuments({ user: customerUser._id }), 0);
  await customer.get('/staff/attendance').expect(403);
  await staff.get('/admin/attendance').expect(403);
  await admin.get('/admin/attendance/settings').expect(403);
  await admin.get('/admin/attendance').expect(200).expect(/Employee attendance/);
  await staff.get('/staff/attendance').expect(200).expect(/My attendance/).expect(/Online now/);
  await post(staff, '/staff/attendance', '/api/attendance/presence', {}, 204);
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'online' }).expect(200).expect(/attendance-staff@example.org/);
  await post(staff, '/staff/attendance', '/logout', {}, 303);
  assert.ok((await AttendanceSession.findById(initial._id).lean()).signedOutAt instanceof Date);
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'offline' }).expect(200).expect(/attendance-staff@example.org/);

  const historicStart = new Date('2026-11-02T09:00:00+05:30');
  await User.updateOne({ _id: staffUser._id }, { $set: { verifiedAt: new Date('2026-11-01T00:00:00+05:30') } });
  const fake = { sessionID: 'attendance-test-intervals', session: { authenticatedAt: historicStart.getTime() }, user: staffUser };
  for (const elapsed of [0, 60, 240, 300]) await observeAttendance(fake, staffUser, { now: new Date(historicStart.getTime() + elapsed * 1000), idleMs: 90_000 });
  await observeAttendance(fake, staffUser, { now: new Date(historicStart.getTime() + 330_000), closing: true, idleMs: 90_000 });
  const captured = await AttendanceSession.findOne({ user: staffUser._id, loginAt: historicStart }).lean();
  assert.equal(captured.segments.length, 2);
  assert.equal(captured.segments[0].to - captured.segments[0].from, 60_000);
  assert.equal(captured.segments[1].to - captured.segments[1].from, 90_000);
  await observeAttendance(fake, staffUser, { now: new Date(historicStart.getTime() + 360_000), idleMs: 90_000 });
  assert.equal((await AttendanceSession.findById(captured._id).lean()).segments.length, 2);
  const overlap = { from: new Date(historicStart.getTime() + 30_000), to: new Date(historicStart.getTime() + 120_000) };
  const midnight = { from: new Date('2026-11-03T23:50:00+05:30'), to: new Date('2026-11-04T00:10:00+05:30') };
  await AttendanceSession.insertMany([overlap, midnight].map((segment, index) => ({
    _id: `attendance-test-overlap-${index}`, user: staffUser._id, role: 'staff', version: staffUser.sessionVersion,
    loginAt: segment.from, firstSeenAt: segment.from, lastSeenAt: segment.to, signedOutAt: segment.to, segments: [segment],
  })));
  await Audit.create({ actor: staffUser._id, action: 'tender.published', target: 'tender-nov-02', detail: 'Published test notice', createdAt: new Date('2026-11-02T09:04:00+05:30') });

  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { month: '2026-11', workingDays: ['1','2','3','4','5'], dailyHours: '7.5', idleMinutes: '0' }, 422);
  const workSchedule = { month: '2026-11', workingDays: ['1','2','3','4','5'], dailyHours: '7.5' };
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '3', idleUnit: 'hours' });
  assert.equal((await AttendancePolicy.findById('company').lean()).idleMinutes, 180);
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '2', idleUnit: 'days' });
  const longPolicy = await AttendancePolicy.findById('company').lean();
  assert.equal(longPolicy.idleMinutes, 2880);
  assert.equal(longPolicy.idleUnit, 'days');
  await root.get('/admin/attendance/settings').expect(200).expect(/value="days" selected/).expect(/name="idleAmount"[^>]*value="2"/);
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '366', idleUnit: 'days' }, 422);
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { month: '2026-11', workingDays: ['1','2','3','4','5'], dailyHours: '7.5', idleMinutes: '2' });
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings/holiday', { date: '2026-11-02', name: 'Company Foundation Day', action: 'save' });
  await root.get('/admin/attendance/settings?month=2026-11').expect(200).expect(/Company Foundation Day/).expect(/value="7.5"/).expect(/value="2"/);
  const detail = await root.get(`/admin/attendance/${staffUser._id}?month=2026-11&date=2026-11-02`).expect(200);
  assert.match(detail.text, /Company Foundation Day/);
  assert.match(detail.text, /24 min/);
  assert.match(detail.text, /10 min/);
  assert.match(detail.text, /7 hr 30 min/);
  assert.match(detail.text, /Activity for Mon, 02 Nov, 2026/);
  assert.match(detail.text, /Active work timeline/);
  assert.match(detail.text, /Inactive time/);
  assert.match(detail.text, /<dt>Recorded work time<\/dt><dd>4 min 30 sec<\/dd>/);
  assert.match(detail.text, /<dt>Inactive time<\/dt><dd class="tabular">1 min<\/dd>/);
  assert.match(detail.text, /Published test notice/);
  assert.match(detail.text, /Session history/);
  assert.match(detail.text, /Signed out/);
  await root.get('/admin/attendance').query({ month: '2026-11', q: staffUser.email }).expect(200).expect(/24 min/).expect(/View details/);
  await root.get('/admin/attendance').query({ date: '2026-11-02', q: staffUser.email }).expect(200).expect(/Daily employee activity/).expect(/4 min 30 sec/).expect(/View day activity/);
  const shortFrom = new Date('2026-11-05T12:16:45+05:30'), shortTo = new Date('2026-11-05T12:17:05+05:30');
  const instant = new Date('2026-11-05T12:17:45+05:30');
  await AttendanceSession.insertMany([{ from: shortFrom, to: shortTo }, { from: instant, to: instant }].map((segment, index) => ({
    _id: `attendance-short-period-${index}`, user: staffUser._id, role: 'staff', version: staffUser.sessionVersion,
    loginAt: segment.from, firstSeenAt: segment.from, lastSeenAt: segment.to, segments: [segment],
  })));
  const shortDay = await root.get(`/admin/attendance/${staffUser._id}?date=2026-11-05`).expect(200);
  assert.match(shortDay.text, /12:16:45 pm – 12:17:05 pm/i);
  assert.match(shortDay.text, /20 sec/);
  assert.match(shortDay.text, /40 sec/);
  assert.match(shortDay.text, /Activity detected/);
  assert.match(shortDay.text, /Instant/);
  assert.doesNotMatch(shortDay.text, /Session sign-in ·/);
  await root.get(`/admin/attendance/${staffUser._id}?date=2026-11-04`).expect(200).expect(/Session started before midnight/);

  // Switching away for seconds within one session cannot fragment the attendance report.
  const graceDayStart = new Date('2026-11-06T12:00:00+05:30');
  const gracePeriods = [[0, 10], [32, 40], [48, 60], [297, 310]].map(([from, to]) => ({
    from: new Date(graceDayStart.getTime() + from * 1000), to: new Date(graceDayStart.getTime() + to * 1000),
  }));
  await AttendanceSession.create({ _id: 'attendance-grace-timeline', user: staffUser._id, role: 'staff', version: staffUser.sessionVersion,
    loginAt: gracePeriods[0].from, firstSeenAt: gracePeriods[0].from, lastSeenAt: gracePeriods.at(-1).to, segments: gracePeriods });
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '1', idleUnit: 'minutes' });
  const graceDay = await root.get(`/admin/attendance/${staffUser._id}?date=2026-11-06`).expect(200);
  assert.match(graceDay.text, /<dt>Recorded work time<\/dt><dd>2 min 13 sec<\/dd>/);
  assert.match(graceDay.text, /<dt>Inactive time<\/dt><dd class="tabular">2 min 57 sec<\/dd>/);
  assert.equal((graceDay.text.match(/class="attendance-period is-inactive"/g) || []).length, 1);
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '2', idleUnit: 'minutes' });
  await root.get(`/admin/attendance/${staffUser._id}?date=2026-11-06`).expect(200).expect(/<dt>Inactive time<\/dt><dd class="tabular">1 min 57 sec<\/dd>/);

  // Staff AFK past configured idleMinutes (2m) shows Offline until new activity resumes, and X-Attendance-Refresh does not fake activity.
  await AttendanceSession.deleteMany({ user: staffUser._id });
  assert.equal((await login(staff, staffUser.email)).status, 303);
  const liveSession = await AttendanceSession.findOne({ user: staffUser._id, signedOutAt: null }).lean();
  const staleAt = new Date(Date.now() - 150_000);
  await AttendanceSession.updateOne({ _id: liveSession._id }, { $set: { loginAt: staleAt, firstSeenAt: staleAt, lastSeenAt: staleAt, segments: [{ from: staleAt, to: staleAt }] } });
  await staff.get('/staff/attendance').set('X-Attendance-Refresh', '1').expect(200);
  assert.equal((await AttendanceSession.findById(liveSession._id).lean()).lastSeenAt.getTime(), staleAt.getTime());
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'offline' }).expect(200).expect(/attendance-staff@example.org/);
  await post(staff, '/staff/attendance', '/api/attendance/presence', {}, 204);
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'online' }).expect(200).expect(/attendance-staff@example.org/);

  // Leaving immediately starts the configured grace from departure, without adding away time to work intervals.
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '10', idleUnit: 'minutes' });
  const graceStart = new Date(Date.now() - 9 * 60_000);
  const departed = new Date(graceStart.getTime() + 500);
  const quick = { sessionID: liveSession._id, session: { attendanceKey: liveSession._id, authenticatedAt: graceStart.getTime() }, user: staffUser };
  await AttendanceSession.updateOne({ _id: liveSession._id }, { $set: { loginAt: graceStart, firstSeenAt: graceStart, lastSeenAt: graceStart, awayAt: null, segments: [{ from: graceStart, to: graceStart }] } });
  await observeAttendance(quick, staffUser, { now: departed, away: true, idleMs: 600_000 });
  await observeAttendance(quick, staffUser, { now: new Date(departed.getTime() + 1000), away: true, idleMs: 600_000 });
  const away = await AttendanceSession.findById(liveSession._id).lean();
  assert.equal(away.lastSeenAt.getTime(), departed.getTime());
  assert.equal(away.segments[0].to - away.segments[0].from, 500);
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'online' }).expect(200).expect(/attendance-staff@example.org/);
  await observeAttendance(quick, staffUser, { now: new Date(), idleMs: 600_000 });
  const returned = await AttendanceSession.findById(liveSession._id).lean();
  assert.equal(returned.segments.length, 2);
  assert.equal(returned.awayAt, null);
  const expiredAt = new Date(Date.now() - 601_000);
  await AttendanceSession.updateOne({ _id: liveSession._id }, { $set: { lastSeenAt: expiredAt, awayAt: expiredAt } });
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'offline' }).expect(200).expect(/attendance-staff@example.org/);
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings', { ...workSchedule, idleAmount: '2', idleUnit: 'days' });
  await AttendanceSession.updateOne({ _id: liveSession._id }, { $set: { lastSeenAt: new Date(Date.now() - 47 * 60 * 60_000) } });
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'online' }).expect(200).expect(/attendance-staff@example.org/);
  await AttendanceSession.updateOne({ _id: liveSession._id }, { $set: { lastSeenAt: new Date(Date.now() - 49 * 60 * 60_000) } });
  await root.get('/admin/attendance').query({ q: staffUser.email, presence: 'offline' }).expect(200).expect(/attendance-staff@example.org/);

  await post(root, '/admin/attendance/settings?month=2026-11', '/admin/attendance/settings/holiday', { date: '2026-11-02', action: 'remove' });
  assert.equal(await AttendanceHoliday.exists({ _id: '2026-11-02' }), null);
  assert.ok(await Audit.exists({ action: 'attendance.policy.updated', target: 'company' }));
});

test('daily attendance totals include employees from every result page and activity history is paginated', async (t) => {
  const manager = await testUser('attendance-paging-manager@example.org', 'superadmin');
  const agent = request.agent(runtime.app);
  assert.equal((await login(agent, manager.email)).status, 303);
  const from = new Date('2026-10-05T09:00:00+05:30'), to = new Date('2026-10-05T10:00:00+05:30');
  const employees = await User.insertMany(Array.from({ length: 26 }, (_, index) => ({ name: `Attendance paged ${index}`,
    email: `attendance-paged-${index}@example.org`, role: 'staff', verifiedAt: new Date('2026-10-01T00:00:00+05:30') })));
  const ids = employees.map(employee => employee._id);
  t.after(async () => {
    await AttendanceSession.deleteMany({ user: { $in: ids } });
    await Audit.deleteMany({ actor: { $in: ids } });
    await User.deleteMany({ _id: { $in: ids } });
  });
  await AttendanceSession.insertMany(employees.map((employee, index) => ({ _id: `attendance-paged-session-${index}`, user: employee._id,
    role: 'staff', version: employee.sessionVersion, loginAt: from, firstSeenAt: from, lastSeenAt: to, signedOutAt: to, segments: [{ from, to }] })));
  await Audit.insertMany(employees.map(employee => ({ actor: employee._id, action: 'tender.updated', target: 'test', createdAt: from })));
  await Audit.insertMany(Array.from({ length: 24 }, (_, index) => ({ actor: employees[0]._id, action: 'tender.updated', target: `test-${index}`, createdAt: new Date(from.getTime() + index * 60_000) })));
  const first = await agent.get('/admin/attendance').query({ date: '2026-10-05', q: 'attendance-paged-' }).expect(200);
  assert.match(first.text, /Present on date<\/dt><dd>26<\/dd>/);
  assert.match(first.text, /Total work time<\/dt><dd>26 hr<\/dd>/);
  assert.match(first.text, /50 actions logged/);
  const second = await agent.get('/admin/attendance').query({ date: '2026-10-05', q: 'attendance-paged-', page: 2 }).expect(200);
  assert.match(second.text, /Present on date<\/dt><dd>26<\/dd>/);
  const detail = await agent.get(`/admin/attendance/${employees[0]._id}`).query({ date: '2026-10-05', actionPage: 2 }).expect(200);
  assert.match(detail.text, /25 recorded/);
  assert.match(detail.text, /Page 2 of 2/);
  assert.match(detail.text, /actionPage=1#recorded-actions/);
});

test('super administrators configure dated shifts, lunch breaks and separate overtime including overnight work', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const rootUser = await testUser('shift-root@example.org', 'superadmin');
  const employee = await testUser('shift-staff@example.org', 'staff');
  const adminUser = await testUser('shift-admin@example.org', 'admin');
  const root = request.agent(app), staff = request.agent(app), admin = request.agent(app);
  await Promise.all([[root, rootUser], [staff, employee], [admin, adminUser]].map(async ([agent, user]) => assert.equal((await login(agent, user.email)).status, 303)));
  const shiftPath = '/admin/attendance/shifts';
  t.after(async () => {
    await AttendanceShiftAssignment.deleteMany({ user: { $in: [null, employee._id] }, effectiveFrom: { $in: ['2026-11-01', '2026-11-03'] } });
    await AttendanceShift.deleteMany({ nameKey: { $in: ['test day shift', 'test overnight shift'] } });
    await AttendanceHoliday.deleteOne({ _id: '2026-11-05' });
    await AttendanceSession.deleteMany({ user: { $in: [employee._id, adminUser._id, rootUser._id] } });
  });
  await admin.get(shiftPath).expect(403);
  await staff.get(shiftPath).expect(403);
  const dayFields = { name: 'Test day shift', effectiveFrom: '2026-11-01', startTime: '09:00', endTime: '18:00', lunchStart: '13:00', lunchEnd: '14:00' };
  await post(root, shiftPath + '/new', shiftPath + '/new', { ...dayFields, lunchStart: '19:00', lunchEnd: '20:00' }, 422);
  await post(root, shiftPath + '/new', shiftPath + '/new', dayFields);
  await post(root, shiftPath + '/new', shiftPath + '/new', { name: 'Test overnight shift', effectiveFrom: '2026-11-01', startTime: '22:00', endTime: '06:00', lunchStart: '02:00', lunchEnd: '02:30' });
  const dayShift = await AttendanceShift.findOne({ nameKey: 'test day shift' }).lean();
  const nightShift = await AttendanceShift.findOne({ nameKey: 'test overnight shift' }).lean();
  await post(root, shiftPath + '/assign/company', shiftPath + '/assign/company', { shift: String(dayShift._id), effectiveFrom: '2026-11-01' });
  await post(root, shiftPath + '/assign/' + employee._id, shiftPath + '/assign/' + employee._id, { shift: String(nightShift._id), effectiveFrom: '2026-11-03' });
  await root.get(shiftPath).expect(200).expect(/Test day shift/).expect(/Test overnight shift/).expect(/Assign shift/);
  await User.updateMany({ _id: { $in: [employee._id, adminUser._id] } }, { $set: { verifiedAt: new Date('2026-11-01T00:00:00+05:30') } });
  const createSession = (user, key, from, to) => AttendanceSession.create({ _id: key, user: user._id, role: user.role, version: user.sessionVersion,
    loginAt: new Date(from), firstSeenAt: new Date(from), lastSeenAt: new Date(to), signedOutAt: new Date(to), segments: [{ from: new Date(from), to: new Date(to) }] });
  await createSession(employee, 'shift-overlap-one', '2026-11-02T08:30:00+05:30', '2026-11-02T14:30:00+05:30');
  await createSession(employee, 'shift-overlap-two', '2026-11-02T10:00:00+05:30', '2026-11-02T18:30:00+05:30');
  await createSession(employee, 'shift-overnight', '2026-11-03T21:30:00+05:30', '2026-11-04T06:30:00+05:30');
  await createSession(employee, 'shift-holiday', '2026-11-05T12:00:00+05:30', '2026-11-05T13:00:00+05:30');
  await createSession(adminUser, 'shift-default', '2026-11-04T09:30:00+05:30', '2026-11-04T10:30:00+05:30');
  await createSession(adminUser, 'shift-before-lunch', '2026-11-03T09:00:00+05:30', '2026-11-03T12:30:00+05:30');
  await createSession(adminUser, 'shift-after-lunch', '2026-11-03T14:30:00+05:30', '2026-11-03T18:00:00+05:30');
  await post(root, shiftPath + '/' + dayShift._id + '/edit', shiftPath + '/' + dayShift._id + '/edit', { ...dayFields, effectiveFrom: '2026-11-04', startTime: '10:00', endTime: '19:00' });
  await post(root, '/admin/attendance/settings', '/admin/attendance/settings/holiday', { date: '2026-11-05', name: 'Test shift holiday', action: 'save' });
  const userPath = '/admin/attendance/' + employee._id;
  function assertHours(response, regular, overtime, total, lunch) {
    const text = response.text;
    for (const [label, value] of [['Regular work', regular], ['Overtime', overtime], ['Recorded work time', total], ['Lunch break', lunch]]) {
      assert.match(text, new RegExp(`<dt>${label}</dt><dd>${value}</dd>`));
    }
  }
  const day = await root.get(userPath).query({ date: '2026-11-02' }).expect(200);
  assertHours(day, '8 hr', '1 hr', '9 hr', '1 hr');
  assert.match(day.text, /Test day shift/);
  assert.match(day.text, /9:00 am – 6:00 pm/);
  assert.match(day.text, /Scheduled lunch/);
  assert.match(day.text, /is-overtime/);
  assert.match(day.text, /is-lunch/);
  const night = await root.get(userPath).query({ date: '2026-11-04' }).expect(200);
  assertHours(night, '5 hr 30 min', '30 min', '6 hr', '30 min');
  assert.match(night.text, /Test overnight shift/);
  const holiday = await root.get(userPath).query({ date: '2026-11-05' }).expect(200);
  assertHours(holiday, '0 min', '1 hr', '1 hr', '30 min');
  const dayShiftHoliday = await root.get('/admin/attendance/' + adminUser._id).query({ date: '2026-11-05' }).expect(200);
  assertHours(dayShiftHoliday, '0 min', '0 min', '0 min', '0 min');
  const revised = await root.get('/admin/attendance/' + adminUser._id).query({ date: '2026-11-04' }).expect(200);
  assertHours(revised, '30 min', '30 min', '1 hr', '1 hr');
  assert.match(revised.text, /Company default/);
  const offlineLunch = await root.get('/admin/attendance/' + adminUser._id).query({ date: '2026-11-03' }).expect(200);
  assertHours(offlineLunch, '7 hr', '0 min', '7 hr', '1 hr');
  assert.match(offlineLunch.text, /<dt>Inactive time<\/dt><dd class="tabular">1 hr<\/dd>/);
  assert.equal((offlineLunch.text.match(/class="attendance-period is-lunch"/g) || []).length, 1);
  assert.equal((offlineLunch.text.match(/class="attendance-period is-inactive"/g) || []).length, 2);
  const lunchGracePeriods = [['2026-11-09T12:58:00+05:30', '2026-11-09T12:59:00+05:30'], ['2026-11-09T14:02:00+05:30', '2026-11-09T14:03:00+05:30']]
    .map(([from, to]) => ({ from: new Date(from), to: new Date(to) }));
  await AttendanceSession.create({ _id: 'shift-lunch-grace', user: adminUser._id, role: adminUser.role, version: adminUser.sessionVersion,
    loginAt: lunchGracePeriods[0].from, firstSeenAt: lunchGracePeriods[0].from, lastSeenAt: lunchGracePeriods.at(-1).to, segments: lunchGracePeriods });
  const lunchGrace = await root.get('/admin/attendance/' + adminUser._id).query({ date: '2026-11-09' }).expect(200);
  assertHours(lunchGrace, '5 min', '0 min', '5 min', '1 hr');
  assert.match(lunchGrace.text, /<dt>Inactive time<\/dt><dd class="tabular">0 min<\/dd>/);
  const noActivity = await root.get('/admin/attendance/' + adminUser._id).query({ date: '2026-11-06' }).expect(200);
  assertHours(noActivity, '0 min', '0 min', '0 min', '1 hr');
  assert.match(noActivity.text, /class="attendance-period is-lunch"/);
  await staff.get('/staff/attendance').query({ date: '2026-11-02' }).expect(200).expect(/Test day shift/).expect(/Overtime/);
  const daily = await root.get('/admin/attendance').query({ date: '2026-11-02', q: employee.email }).expect(200);
  assert.match(daily.text, /Regular work time<\/dt><dd>8 hr<\/dd>/);
  assert.match(daily.text, /Overtime<\/dt><dd>1 hr<\/dd>/);
  assert.match(daily.text, /Total work time<\/dt><dd>9 hr<\/dd>/);
});

test('scheduled lunch status overrides both offline and online presence and pauses the away timeout', async (t) => {
  const manager = await testUser('lunch-live-root@example.org', 'superadmin');
  const employee = await testUser('lunch-live-staff@example.org', 'staff');
  const root = request.agent(runtime.app), staff = request.agent(runtime.app);
  assert.equal((await login(root, manager.email)).status, 303);
  assert.equal((await login(staff, employee.email)).status, 303);
  const priorPolicy = await AttendancePolicy.findById('company').lean();
  const now = new Date();
  const indiaNow = new Date(now.getTime() + 330 * 60_000);
  const minute = indiaNow.getUTCHours() * 60 + indiaNow.getUTCMinutes();
  const relative = offset => (minute + offset + 1440) % 1440;
  const effectiveFrom = new Date(indiaNow.getTime() - 2 * 86_400_000).toISOString().slice(0, 10);
  const version = { effectiveFrom, startMinute: relative(-60), endMinute: relative(60), lunchStartMinute: relative(-10), lunchEndMinute: relative(10) };
  const shift = await AttendanceShift.create({ name: 'Live lunch test', nameKey: 'live lunch test', versions: [version] });
  t.after(async () => {
    await AttendanceShiftAssignment.deleteMany({ shift: shift._id });
    await AttendanceShift.deleteOne({ _id: shift._id });
    await AttendanceSession.deleteMany({ user: { $in: [manager._id, employee._id] } });
    if (priorPolicy) await AttendancePolicy.replaceOne({ _id: 'company' }, priorPolicy);
    else await AttendancePolicy.deleteOne({ _id: 'company' });
  });
  await AttendanceShiftAssignment.create({ user: employee._id, shift: shift._id, effectiveFrom });
  await AttendancePolicy.updateOne({ _id: 'company' }, { $set: { workingDays: [0, 1, 2, 3, 4, 5, 6], idleMinutes: 5 } }, { upsert: true });
  const setLastSeen = async minutesAgo => {
    const at = new Date(now.getTime() - minutesAgo * 60_000);
    await AttendanceSession.updateMany({ user: employee._id, signedOutAt: null }, { $set: { loginAt: at, firstSeenAt: at, lastSeenAt: at, segments: [{ from: at, to: at }] } });
  };
  const report = presence => root.get('/admin/attendance').query({ q: employee.email, presence }).expect(200);
  await setLastSeen(30);
  const away = await report('lunch');
  assert.match(away.text, /<dt>On lunch<\/dt><dd>1<\/dd>/);
  assert.match(away.text, /<dt>Offline now<\/dt><dd>0<\/dd>/);
  assert.match(away.text, /attendance-presence is-lunch/);
  assert.match((await report('offline')).text, /No employees match these filters/);
  await post(staff, '/staff/attendance', '/api/attendance/presence', {}, 204);
  await staff.get('/staff/attendance').expect(200).expect(/data-attendance-live="presence" class="attendance-presence is-lunch"/);
  assert.match((await report('lunch')).text, /attendance-presence is-lunch/);
  await AttendanceShift.updateOne({ _id: shift._id }, { $set: { versions: [{ ...version, lunchStartMinute: relative(-20), lunchEndMinute: relative(-1) }] } });
  await setLastSeen(21);
  assert.match((await report('online')).text, /attendance-presence is-online/);
  await setLastSeen(30);
  assert.match((await report('offline')).text, /<dt>Offline now<\/dt><dd>1<\/dd>/);
  await AttendancePolicy.updateOne({ _id: 'company' }, { $set: { idleMinutes: 1440, idleUnit: 'days' } });
  await setLastSeen(1440 + 25);
  assert.match((await report('online')).text, /attendance-presence is-online/);
  await setLastSeen(1440 + 45);
  assert.match((await report('offline')).text, /<dt>Offline now<\/dt><dd>1<\/dd>/);
});

test('super admin storage uses real MongoDB statistics and protects deletion with password confirmation', async () => {
  const superAdmin = await testUser('storage-root@example.org', 'superadmin');
  const admin = await testUser('storage-admin@example.org', 'admin');
  const root = request.agent(runtime.app), manager = request.agent(runtime.app);
  assert.equal((await login(root, superAdmin.email)).status, 303);
  assert.equal((await login(manager, admin.email)).status, 303);
  const tender = await Tender.create({ title: 'Storage test tender', slug: 'storage-test-tender', summary: 'Test '.repeat(300) });
  const db = Tender.db.db;
  const file = new Tender.db.base.mongo.GridFSBucket(db, { bucketName: 'tenderFiles' }).openUploadStream('storage-test.pdf');
  await new Promise((resolve, reject) => { file.once('finish', resolve); file.once('error', reject); file.end(Buffer.from('%PDF-1.4\n%%EOF\n')); });
  const attachment = await Attachment.create({ tender: tender._id, uploader: superAdmin._id, filename: 'storage-test.pdf', storageId: file.id,
    checksum: 'storage-test', size: 15, scan: 'clean', released: true });
  const search = await SavedTender.create({ owner: admin._id, tender: tender._id });
  const storage = await readStorage(db);
  const direct = await db.command({ dbStats: 1, scale: 1 });
  const tenderStats = await db.command({ collStats: Tender.collection.name, scale: 1 });
  assert.equal(storage.disk.capacity, direct.fsTotalSize);
  assert.equal(storage.disk.remaining, storage.disk.capacity - storage.disk.used);
  assert.equal(storage.rows.find(row => row.name === Tender.collection.name).data, tenderStats.size);
  assert.ok(storage.rows.find(row => row.name === 'tenderFiles.chunks').allocated > 0);
  await root.get('/super-admin').expect(200).expect(/href="\/admin\/storage"/);
  const overview = await root.get('/admin/storage').expect(200).expect(/Storage capacity/).expect(/Storage by collection/).expect(/Uploaded file contents/);
  assert.ok(overview.text.includes(formatBytes(storage.disk.capacity)));
  await manager.get('/admin/storage').expect(403);
  await post(manager, '/admin', '/admin/storage/capacity', { capacityMiB: '512' }, 403);
  await post(root, '/admin/storage', '/admin/storage/capacity', { capacityMiB: '0' }, 422);
  await post(root, '/admin/storage', '/admin/storage/capacity', { capacityMiB: '512' });
  const atlasUsage = 3 * 1024 ** 2;
  const atlas = await readStorage({ databaseName: db.databaseName,
    command: async command => command.atlasSize ? { atlasSize: atlasUsage } : { dataSize: 100, storageSize: 200, indexSize: 30, collections: 0, objects: 0 },
    listCollections: () => ({ toArray: async () => [] }), collection: name => db.collection(name) });
  assert.equal(atlas.quota.capacity, 512 * 1024 ** 2);
  assert.equal(atlas.quota.used, atlasUsage);
  assert.equal(atlas.quota.remaining, 509 * 1024 ** 2);
  const list = '/admin/storage/data/documents';
  await root.get(list).expect(200).expect(/storage-test.pdf/);
  const deleteFile = `${list}/${attachment._id}/delete`;
  await root.get(deleteFile).expect(200).expect(/Current Super Admin password/);
  await manager.get(deleteFile).expect(403);
  await root.post(deleteFile).type('form').send({ password }).expect(403);
  await post(manager, '/admin', deleteFile, { password }, 403);
  await post(root, deleteFile, deleteFile, { password: 'wrong password' }, 403);
  assert.ok(await Attachment.exists({ _id: attachment._id }));
  await post(root, deleteFile, deleteFile, { password });
  assert.equal(await Attachment.exists({ _id: attachment._id }), null);
  assert.equal(await db.collection('tenderFiles.files').countDocuments({ _id: file.id }), 0);
  assert.equal(await db.collection('tenderFiles.chunks').countDocuments({ files_id: file.id }), 0);
  assert.ok(await Audit.exists({ action: 'storage.documents.deleted', target: String(attachment._id) }));
  const deleteTender = `/admin/storage/data/tenders/${tender._id}/delete`;
  await post(root, deleteTender, deleteTender, { password });
  assert.equal(await Tender.exists({ _id: tender._id }), null);
  assert.equal(await SavedTender.exists({ _id: search._id }), null);
  const bulkOne = await Tender.create({ title: 'Storage bulk tender one', slug: 'storage-bulk-one', authority: 'Storage Board', publication: 'published' });
  const bulkTwo = await Tender.create({ title: 'Storage bulk tender two', slug: 'storage-bulk-two', authority: 'Storage Board', publication: 'draft' });
  const bulkPath = '/admin/storage/data/tenders/bulk-delete';
  await root.get('/admin/storage/data/tenders').expect(200).expect(/Delete selected/);
  await post(root, '/admin/storage/data/tenders', bulkPath, { ids: [] }, 303);
  await post(manager, '/admin', bulkPath, { ids: [String(bulkOne._id)], confirm: '1', password }, 403);
  await post(root, '/admin/storage/data/accounts', '/admin/storage/data/accounts/bulk-delete', { ids: [String(admin._id)] }, 403);
  const previewBulk = await post(root, '/admin/storage/data/tenders', bulkPath, { ids: [String(bulkOne._id), String(bulkTwo._id)] }, 200);
  assert.match(previewBulk.text, /Confirm bulk permanent deletion \(2 items\)/);
  assert.match(previewBulk.text, /Storage bulk tender one/);
  assert.match(previewBulk.text, /Storage bulk tender two/);
  await post(root, '/admin/storage/data/tenders', bulkPath, { ids: [String(bulkOne._id), String(bulkTwo._id)], confirm: '1', password: 'wrong password' }, 403);
  assert.ok(await Tender.exists({ _id: bulkOne._id }));
  const confirmedBulk = await post(root, '/admin/storage/data/tenders', bulkPath, { ids: [String(bulkOne._id), String(bulkTwo._id)], confirm: '1', password }, 303);
  assert.match(confirmedBulk.headers.location, /\/admin\/storage\/data\/tenders\?deletedCount=2/);
  assert.equal(await Tender.countDocuments({ _id: { $in: [bulkOne._id, bulkTwo._id] } }), 0);
  assert.ok(await Audit.exists({ action: 'storage.tenders.bulk-deleted', target: '2 records' }));

  await root.get(`/admin/storage/data/accounts/${admin._id}/delete`).expect(303).expect('Location', `/admin/accounts/${admin._id}/delete`);
  await root.get(`/admin/storage/data/accounts/${superAdmin._id}/delete`).expect(403);
  await root.get('/admin/storage/data/sessions').expect(404);
});

test('Cloudinary stores new tender and branding media, keeps shared versions and migrates verified legacy files', async (t) => {
  const remote = new Map();
  let failRemoval = false;
  const provider = {
    async upload(stream, asset) {
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      remote.set(asset.publicId, bytes);
      return { size: bytes.length, format: asset.format };
    },
    async download(asset) {
      const bytes = remote.get(asset.publicId);
      if (!bytes) throw new Error('Missing remote asset');
      return Readable.from([bytes]);
    },
    async remove(asset) { if (failRemoval) throw new Error('Temporary provider failure'); remote.delete(asset.publicId); },
    async usage() {
      const liveBytes = [...remote.values()].reduce((sum, bytes) => sum + bytes.length, 0);
      return {
        plan: 'Test plan',
        storageBytes: 0,
        liveBytes,
        liveCount: remote.size,
        liveImageBytes: liveBytes > 48 ? 48 : 0,
        liveImageCount: 1,
        liveRawBytes: Math.max(0, liveBytes - 48),
        liveRawCount: 1,
        bandwidthBytes: 4096,
        creditsUsed: 1.25,
        creditsLimit: 25,
        creditsPercent: 5,
        requests: 42,
        resources: remote.size,
        derivedResources: 1,
        transformations: 3,
        imageMaxBytes: 10 * 1024 ** 2,
        rawMaxBytes: 20 * 1024 ** 2,
        updated: '2026-12-21',
      };
    },
  };
  const app = createApp(runtime.config, { store: new MemoryStore(), mediaProvider: provider });
  t.after(() => configureMedia(runtime.config));
  await SiteSettings.updateOne({ _id: 'site' }, { $set: { maintenance: false, mfaRequired: false, attachmentLimit: 10, attachmentMaxMb: 2 } }, { upsert: true });
  const rootUser = await testUser('cloud-media-root@example.org', 'superadmin');
  const root = request.agent(app);
  assert.equal((await login(root, rootUser.email)).status, 303);
  const pdf = Buffer.from('%PDF-1.4\nCloudinary integration test\n%%EOF\n');
  const png = await sharp({ create: { width: 16, height: 8, channels: 4, background: '#137657' } }).png().toBuffer();
  const create = '/admin/tenders/new';
  const form = await root.get(create).expect(200);
  await root.post(create).field('_csrf', csrfToken(form.text)).field('title', 'Cloudinary media tender').field('reference', 'CLOUD-001').field('authority', 'Test office')
    .attach('files', pdf, 'cloud.pdf').attach('files', png, 'cloud.png').expect(303);
  const tender = await Tender.findOne({ reference: 'CLOUD-001' }).lean();
  const stored = await Attachment.find({ tender: tender._id }).select('+bytes');
  assert.equal(stored.length, 2);
  for (const attachment of stored) {
    assert.ok(attachment.mediaAsset);
    assert.equal(attachment.storageId, undefined);
    assert.equal(attachment.bytes, undefined);
  }
  const document = stored.find(row => row.filename === 'cloud.pdf');
  const documentAsset = await MediaAsset.findById(document.mediaAsset).lean();
  assert.equal(documentAsset.resourceType, 'raw');
  assert.deepEqual(remote.get(documentAsset.publicId), pdf);
  const photo = stored.find(row => row.filename === 'cloud.png');
  const photoAsset = await MediaAsset.findById(photo.mediaAsset).lean();
  assert.equal(photoAsset.resourceType, 'image');
  const edit = `/admin/tenders/${tender._id}`;
  await post(root, edit, edit + '/publication', { action: 'publish' });
  const publicPath = '/tenders/' + tender.slug + '/documents/';
  await request(app).get(publicPath + document._id).expect(404);
  await Attachment.updateOne({ _id: document._id }, { $set: { scan: 'clean', released: true } });
  assert.deepEqual((await request(app).get(publicPath + document._id).expect(200)).body, pdf);
  assert.deepEqual((await request(app).get(publicPath + photo._id).expect(200)).body, remote.get(photoAsset.publicId));
  await root.get('/admin/storage').expect(200).expect(/Cloudinary media storage/).expect(/How to read your storage numbers/).expect(/Cloudinary media references/);
  const cloudPage = await root.get('/admin/storage/cloudinary?refresh=1').expect(200);
  assert.match(cloudPage.text, /Cloudinary storage capacity/);
  assert.match(cloudPage.text, /stored across 2 live files/);
  assert.match(cloudPage.text, /Live Cloudinary storage/);
  assert.match(cloudPage.text, /Test plan/);
  assert.match(cloudPage.text, /Monthly bandwidth/);
  assert.match(cloudPage.text, /Stored Cloudinary assets/);
  assert.match(cloudPage.text, /cloud\.pdf/);
  await post(root, '/admin/storage/cloudinary', '/admin/storage/cloudinary/capacity', { capacityGiB: '0' }, 422);
  await post(root, '/admin/storage/cloudinary', '/admin/storage/cloudinary/capacity', { capacityGiB: '50' });
  await root.get('/admin/storage/cloudinary').expect(200).expect(/used of 50 GB/);
  await root.get('/admin/storage/cloudinary?filter=documents&q=cloud.pdf').expect(200).expect(/cloud\.pdf/);
  await root.get('/admin/storage/cloudinary?filter=branding').expect(200).expect(/No tracked Cloudinary assets match these filters/);
  const deletePdf = `/admin/storage/data/documents/${document._id}/delete`;
  await post(root, deletePdf, deletePdf, { password });
  assert.equal(await MediaAsset.exists({ _id: documentAsset._id }), null);
  assert.equal(remote.has(documentAsset.publicId), false);
  failRemoval = true;
  await post(root, edit, edit + '/documents/' + photo._id, { action: 'remove' });
  assert.equal((await MediaAsset.findById(photoAsset._id).lean()).state, 'deleting');
  assert.ok(remote.has(photoAsset.publicId));
  failRemoval = false;
  await cleanupCloudMedia();
  assert.equal(remote.has(photoAsset.publicId), false);

  const tab = '/admin/settings?tab=logo';
  for (const kind of ['logo', 'wordmark']) {
    const branding = await root.get(tab).expect(200);
    await root.post('/admin/settings/' + kind).field('_csrf', csrfToken(branding.text)).attach(kind, png, kind + '.png').expect(303);
  }
  const site = await SiteSettings.findById('site').select('+logoBytes +wordmarkBytes');
  assert.ok(site.logoMedia && site.wordmarkMedia);
  assert.equal(site.logoBytes, undefined);
  assert.equal(site.wordmarkBytes, undefined);
  const logoAsset = await MediaAsset.findById(site.logoMedia).lean();
  const wordmarkAsset = await MediaAsset.findById(site.wordmarkMedia).lean();
  const layout = { revision: site.revision, logoWidth: 86, logoHeight: 48, logoMobileWidth: 54, logoMobileHeight: 32,
    siteNameSize: 24, siteNameMobileSize: 18, logoPlacement: '1', brandAlignment: '1', brandVerticalAlignment: '2',
    brandOffsetX: -12, brandOffsetY: 8, brandMobileOffsetX: 4, brandMobileOffsetY: -3, wordmarkWidth: 180, wordmarkHeight: 40,
    wordmarkMobileWidth: 120, wordmarkMobileHeight: 30, showSiteName: 'on', wordmarkMode: 'image', versionName: 'Cloud brand test' };
  await post(root, tab, '/admin/settings/logo/versions', layout);
  const version = await BrandingVersion.findOne({ name: layout.versionName }).select('+logoBytes +wordmarkBytes');
  assert.equal(String(version.logoMedia), String(site.logoMedia));
  assert.equal(version.logoBytes, undefined);
  for (const kind of ['logo', 'wordmark']) await post(root, tab, '/admin/settings/' + kind + '/remove', { confirm: 'yes' });
  assert.ok(remote.has(logoAsset.publicId) && remote.has(wordmarkAsset.publicId));
  const removed = await SiteSettings.findById('site').lean();
  await post(root, tab, '/admin/settings/logo/versions/' + version._id + '/restore', { revision: removed.revision });
  assert.deepEqual((await request(app).get(`/assets/site-logo/${site.logoVersion}.webp`).expect(200)).body, remote.get(logoAsset.publicId));
  await post(root, tab, '/admin/settings/logo/versions/' + version._id + '/delete', { confirm: 'yes' });
  assert.ok(remote.has(logoAsset.publicId) && remote.has(wordmarkAsset.publicId));
  for (const kind of ['logo', 'wordmark']) await post(root, tab, '/admin/settings/' + kind + '/remove', { confirm: 'yes' });
  assert.equal(remote.has(logoAsset.publicId), false);
  assert.equal(remote.has(wordmarkAsset.publicId), false);

  const checksum = createHash('sha256').update(pdf).digest('hex');
  const legacy = await Attachment.create({ tender: tender._id, uploader: rootUser._id, filename: 'legacy.pdf', mediaType: 'application/pdf', bytes: pdf, size: pdf.length, checksum, scan: 'clean', released: true });
  const gridBytes = Buffer.from('%PDF-1.4\nGridFS migration\n%%EOF\n');
  const gridDb = Tender.db.db;
  const gridFile = new Tender.db.base.mongo.GridFSBucket(gridDb, { bucketName: 'tenderFiles' }).openUploadStream('legacy-grid.pdf');
  await new Promise((resolve, reject) => { gridFile.once('finish', resolve); gridFile.once('error', reject); gridFile.end(gridBytes); });
  const gridAttachment = await Attachment.create({ tender: tender._id, uploader: rootUser._id, filename: 'legacy-grid.pdf', mediaType: 'application/pdf',
    storageId: gridFile.id, size: gridBytes.length, checksum: createHash('sha256').update(gridBytes).digest('hex'), scan: 'clean', released: true });
  const webp = await sharp(png).webp().toBuffer();
  const legacyVersion = createHash('sha256').update(webp).digest('hex');
  await SiteSettings.updateOne({ _id: 'site' }, { $set: { logoVersion: legacyVersion, logoBytes: webp } });
  const migrated = await migrateLegacyMedia();
  assert.equal(migrated.failed, 0);
  const copied = await Attachment.findById(legacy._id).select('+bytes');
  assert.ok(copied.mediaAsset && copied.bytes);
  assert.ok((await Attachment.findById(gridAttachment._id)).mediaAsset);
  assert.equal(await gridDb.collection('tenderFiles.files').countDocuments({ _id: gridFile.id }), 1);
  const copiedSite = await SiteSettings.findById('site').select('+logoBytes');
  assert.ok(copiedSite.logoMedia && copiedSite.logoBytes);
  assert.deepEqual((await request(app).get(publicPath + legacy._id).expect(200)).body, pdf);
  const purged = await migrateLegacyMedia({ purge: true });
  assert.equal(purged.failed, 0);
  assert.equal((await Attachment.findById(legacy._id).select('+bytes')).bytes, undefined);
  assert.equal((await Attachment.findById(gridAttachment._id)).storageId, undefined);
  assert.equal(await gridDb.collection('tenderFiles.files').countDocuments({ _id: gridFile.id }), 0);
  assert.equal(await gridDb.collection('tenderFiles.chunks').countDocuments({ files_id: gridFile.id }), 0);
  assert.equal((await SiteSettings.findById('site').select('+logoBytes')).logoBytes, undefined);
  assert.deepEqual((await request(app).get(`/assets/site-logo/${legacyVersion}.webp`).expect(200)).body, webp);
});

test('super admin closing soon window drives home section, live countdowns and tenders filter', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const rootUser = await testUser('closing-root@example.org', 'superadmin');
  const adminUser = await testUser('closing-admin@example.org', 'admin');
  const root = request.agent(app);
  const admin = request.agent(app);
  assert.equal((await login(root, rootUser.email)).status, 303);
  assert.equal((await login(admin, adminUser.email)).status, 303);

  const now = Date.now();
  const soonFirst = new Date(now + 10 * 60_000).toISOString();
  const soonSecond = new Date(now + 35 * 60_000).toISOString();
  const laterNotice = new Date(now + 5 * 86_400_000).toISOString();
  const created = await Tender.insertMany([
    { title: 'Urgent pipeline tender', slug: 'urgent-pipeline', authority: 'Urgent Auth', publication: 'published', visibility: 'public', status: 'open', closingDate: soonSecond, closingDay: soonSecond.slice(0, 10), publishedAt: new Date(now - 10_000) },
    { title: 'Immediate meter tender', slug: 'immediate-meter', authority: 'Urgent Auth', publication: 'published', visibility: 'public', status: 'open', closingDate: soonFirst, closingDay: soonFirst.slice(0, 10), publishedAt: new Date(now - 20_000) },
    { title: 'Next week road tender', slug: 'next-week-road', authority: 'Urgent Auth', publication: 'published', visibility: 'public', status: 'open', closingDate: laterNotice, closingDay: laterNotice.slice(0, 10), publishedAt: new Date(now - 5_000) },
  ]);
  t.after(async () => {
    await Tender.deleteMany({ _id: { $in: created.map(item => item._id) } });
    await SiteSettings.updateOne({ _id: 'site' }, { $unset: { closingSoonValue: '', closingSoonUnit: '' } });
  });

  // Default 48 hours shows the 10-minute and 35-minute notices earliest-first, with live red countdown markup.
  const homeDefault = await request(app).get('/').expect(200);
  assert.match(homeDefault.text, /Closing soon tenders/);
  assert.match(homeDefault.text, /48 hours/);
  assert.match(homeDefault.text, /Immediate meter tender/);
  assert.match(homeDefault.text, /Urgent pipeline tender/);
  assert.doesNotMatch(homeDefault.text, /Next week road tender/);
  assert.ok(homeDefault.text.indexOf('Immediate meter tender') < homeDefault.text.indexOf('Urgent pipeline tender'));
  assert.match(homeDefault.text, /class="tender-countdown" data-countdown-at="/);

  // Tenders page Closing soon filter filters to the window and defaults sort to earliest closing first.
  const filteredDefault = await request(app).get('/tenders?closingSoon=1').expect(200);
  assert.match(filteredDefault.text, /Immediate meter tender/);
  assert.match(filteredDefault.text, /Urgent pipeline tender/);
  assert.doesNotMatch(filteredDefault.text, /Next week road tender/);
  assert.ok(filteredDefault.text.indexOf('Immediate meter tender') < filteredDefault.text.indexOf('Urgent pipeline tender'));

  // Only superadmin can configure closing soon window; admins get 403.
  await admin.get('/admin/settings?tab=closing').expect(403);
  await post(admin, '/admin/settings', '/admin/settings/closing-soon', { closingSoonValue: '20', closingSoonUnit: 'minutes' }, 403);
  await post(root, '/admin/settings?tab=closing', '/admin/settings/closing-soon', { closingSoonValue: '0', closingSoonUnit: 'minutes' }, 422);

  // Set window to 20 minutes -> only the 10-minute tender remains on Home and Closing soon filter.
  await post(root, '/admin/settings?tab=closing', '/admin/settings/closing-soon', { closingSoonValue: '20', closingSoonUnit: 'minutes' });
  const homeHour = await request(app).get('/').expect(200);
  assert.match(homeHour.text, /20 minutes/);
  assert.match(homeHour.text, /Immediate meter tender/);
  assert.doesNotMatch(homeHour.text, /Urgent pipeline tender/);
  const filteredHour = await request(app).get('/tenders?closingSoon=1').expect(200);
  assert.match(filteredHour.text, /Immediate meter tender/);
  assert.doesNotMatch(filteredHour.text, /Urgent pipeline tender/);

  // Set window to 7 days -> 5-day tender now enters the Closing soon filter and appears on /tenders?closingSoon=1.
  await post(root, '/admin/settings?tab=closing', '/admin/settings/closing-soon', { closingSoonValue: '7', closingSoonUnit: 'days' });
  const homeWeek = await request(app).get('/').expect(200);
  assert.match(homeWeek.text, /7 days/);
  const filteredWeek = await request(app).get('/tenders?closingSoon=1').expect(200);
  assert.match(filteredWeek.text, /Next week road tender/);
  assert.ok(await Audit.exists({ action: 'site.closing-soon.updated' }));
});

test('superadmin creates, attaches files to, publishes, unpublishes and deletes custom Markdown pages with footer & SEO sync', async (t) => {
  const app = createApp({ ...runtime.config, indexing: true, sitemapCacheMs: 0 }, { store: new MemoryStore() });
  const rootAgent = request.agent(app);
  const superAdmin = await testUser('custom-pages-root@example.org', 'superadmin');
  await login(rootAgent, superAdmin.email);

  const slug = 'msme-bid-guide';
  t.after(async () => {
    const doc = await Content.findOneAndDelete({ slug }).lean();
    if (doc?.media?.length) {
      await mongoose.connection.collection('tenderFiles.chunks').deleteMany({ files_id: { $in: doc.media.map(m => m.storageId).filter(Boolean) } });
      await mongoose.connection.collection('tenderFiles.files').deleteMany({ _id: { $in: doc.media.map(m => m.storageId).filter(Boolean) } });
    }
  });

  // Cannot create page colliding with reserved built-in route.
  await post(rootAgent, '/admin/content', '/admin/content/create', {
    title: 'About',
    slug: 'about',
    body: '# Hijack attempt',
    action: 'publish',
  }, 422);

  // Create draft custom page with Markdown, SEO fields and footer placement.
  await post(rootAgent, '/admin/content', '/admin/content/create', {
    title: 'MSME Bid Guide',
    slug,
    footerGroup: 'support',
    showInFooter: 'on',
    seoTitle: 'MSME Tender Bidding Checklist India',
    seoDescription: 'Step-by-step EMD exemption and tender preparation checklist for Indian MSMEs.',
    body: '# Overview\n\nUnderstand **EMD exemptions** and <script>xss()</script> safely.\n\n- Keep Udyam certificate ready\n- Verify [live tenders](/tenders)',
    action: 'save',
  });

  // Draft should NOT appear publicly, in footer, or in sitemap yet.
  await request(app).get(`/${slug}`).expect(404);
  const draftHome = await request(app).get('/').expect(200);
  assert.doesNotMatch(draftHome.text, /href="\/msme-bid-guide"/);
  const draftSitemap = await request(app).get('/sitemap.xml').expect(200);
  assert.doesNotMatch(draftSitemap.text, /\/msme-bid-guide<\/loc>/);

  // Upload a valid PDF and a valid PNG image to the custom page via form with CSRF input present.
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 245, g: 160, b: 0 } } }).png().toBuffer();
  const uploadForm = await rootAgent.get(`/admin/content?open=${slug}`).expect(200);
  assert.match(uploadForm.text, new RegExp(`action="/admin/content/${slug}/media"[\\s\\S]*?name="_csrf"`));
  assert.match(uploadForm.text, /action="\/admin\/content\/create"[^>]*enctype="multipart\/form-data"/);
  const uploadCsrf = csrfToken(uploadForm.text);
  const uploadRes = await rootAgent
    .post(`/admin/content/${slug}/media`)
    .field('title', 'Checklist Attachment')
    .attach('files', pdf, { filename: 'checklist.pdf', contentType: 'application/pdf' })
    .attach('files', png, { filename: 'diagram.png', contentType: 'image/png' })
    .field('_csrf', uploadCsrf);
  assert.equal(uploadRes.status, 303);

  // Also test uploading PDF + image directly during POST /admin/content/create.
  const directSlug = 'direct-upload-guide';
  t.after(async () => {
    const doc = await Content.findOneAndDelete({ slug: directSlug }).lean();
    if (doc?.media?.length) {
      await mongoose.connection.collection('tenderFiles.chunks').deleteMany({ files_id: { $in: doc.media.map(m => m.storageId).filter(Boolean) } });
      await mongoose.connection.collection('tenderFiles.files').deleteMany({ _id: { $in: doc.media.map(m => m.storageId).filter(Boolean) } });
    }
  });
  const directCreateRes = await rootAgent
    .post('/admin/content/create')
    .field('_csrf', uploadCsrf)
    .field('title', 'Direct Upload Guide')
    .field('slug', directSlug)
    .field('footerGroup', 'support')
    .field('showInFooter', 'on')
    .field('body', '# Direct Guide\n\nIncludes direct PDF and image.')
    .field('action', 'publish')
    .field('mediaTitle', 'Direct Spec')
    .attach('files', pdf, { filename: 'spec.pdf', contentType: 'application/pdf' })
    .attach('files', png, { filename: 'photo.png', contentType: 'image/png' });
  assert.equal(directCreateRes.status, 303);
  const directPage = await request(app).get(`/${directSlug}`).expect(200);
  assert.match(directPage.text, /Direct Spec/);
  assert.match(directPage.text, /page-media-gallery/);
  assert.match(directPage.text, /page-documents-section/);
  await post(rootAgent, '/admin/content', `/admin/content/${directSlug}/delete`, { confirm: 'yes' });

  const created = await Content.findOne({ slug }).lean();
  assert.equal(created.media.length, 2);
  const pdfMedia = created.media.find((item) => item.kind === 'document');
  const imgMedia = created.media.find((item) => item.kind === 'image');
  assert.ok(pdfMedia && imgMedia);

  // Publish page -> public route renders Markdown HTML, images, docs, SEO tags, appears in footer & sitemap.
  await post(rootAgent, '/admin/content', `/admin/content/${slug}`, {
    title: 'MSME Bid Guide',
    footerGroup: 'support',
    showInFooter: 'on',
    seoTitle: 'MSME Tender Bidding Checklist India',
    seoDescription: 'Step-by-step EMD exemption and tender preparation checklist for Indian MSMEs.',
    body: `# Overview\n\nUnderstand **EMD exemptions** and <script>xss()</script> safely.\n\n![Guide diagram](/page-media/${slug}/${imgMedia._id})\n\n- Keep Udyam certificate ready\n- Verify [live tenders](/tenders)`,
    action: 'publish',
  });

  const livePage = await request(app).get(`/${slug}`).expect(200);
  assert.match(livePage.text, /<title>MSME Tender Bidding Checklist India \| /);
  assert.match(livePage.text, /<meta name="description" content="Step-by-step EMD exemption and tender preparation checklist for Indian MSMEs\.">/);
  assert.match(livePage.text, /href="http:\/\/localhost:3000\/msme-bid-guide"/);
  assert.match(livePage.text, /<h2>Overview<\/h2>/);
  assert.match(livePage.text, /<strong>EMD exemptions<\/strong>/);
  assert.doesNotMatch(livePage.text, /<script>xss\(\)<\/script>/);
  assert.match(livePage.text, new RegExp(`/page-media/${slug}/${imgMedia._id}`));
  assert.match(livePage.text, new RegExp(`/page-media/${slug}/${pdfMedia._id}`));
  assert.doesNotMatch(livePage.text, /page-media-gallery/);

  // Page media serves image inline & PDF attachment cleanly when published.
  await request(app).get(`/page-media/${slug}/${imgMedia._id}`).expect(200).expect('Content-Type', /image\/png/);
  await request(app).get(`/page-media/${slug}/${pdfMedia._id}`).expect(200).expect('Content-Type', /application\/pdf/);

  // Appears in Footer and XML Sitemap and llms.txt.
  const pubHome = await request(app).get('/').expect(200);
  assert.match(pubHome.text, /<footer[\s\S]*href="\/msme-bid-guide">MSME Bid Guide<\/a>/);
  const pubSitemap = await request(app).get('/sitemap.xml').expect(200);
  assert.match(pubSitemap.text, /\/msme-bid-guide<\/loc>/);
  const pubLlms = await request(app).get('/llms.txt').expect(200);
  assert.match(pubLlms.text, /\/msme-bid-guide/);

  // Unpublish removes from public route, footer, sitemap, and blocks public media downloads.
  await post(rootAgent, '/admin/content', `/admin/content/${slug}`, {
    title: 'MSME Bid Guide',
    footerGroup: 'support',
    showInFooter: 'on',
    body: '# Draft again',
    action: 'unpublish',
  });
  await request(app).get(`/${slug}`).expect(404);
  await request(app).get(`/page-media/${slug}/${pdfMedia._id}`).expect(404);
  const unpubHome = await request(app).get('/').expect(200);
  assert.doesNotMatch(unpubHome.text, /href="\/msme-bid-guide"/);
  const unpubSitemap = await request(app).get('/sitemap.xml').expect(200);
  assert.doesNotMatch(unpubSitemap.text, /\/msme-bid-guide<\/loc>/);

  // Permanently delete custom page -> DB record and GridFS files removed cleanly.
  await post(rootAgent, '/admin/content', `/admin/content/${slug}/delete`, { confirm: 'yes' });
  assert.equal(await Content.findOne({ slug }).lean(), null);
  assert.equal(await mongoose.connection.collection('tenderFiles.files').countDocuments({ _id: { $in: [pdfMedia.storageId, imgMedia.storageId] } }), 0);
  assert.ok(await Audit.exists({ action: 'content.deleted', target: slug }));
});

test('excel import automatically adds new depts into dept management and links tenders', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const staffAgent = request.agent(app);
  const operator = await testUser('excel-dept-sync@example.org', 'staff');
  await login(staffAgent, operator.email);

  t.after(async () => {
    await Tender.deleteMany({ reference: { $in: ['XLS-DEPT-1', 'XLS-DEPT-2'] } });
    await Directory.deleteMany({ kind: 'dept', name: { $in: ['CPWD Excel Dept', 'RailTel Excel Dept'] } });
  });

  const workbook = await buildXlsx([
    ['title', 'reference', 'authority', 'department', 'category', 'subcategory', 'noticeDate', 'closingDate', 'status'],
    ['Excel Dept Solar Project', 'XLS-DEPT-1', 'Solar Authority', 'CPWD Excel Dept', 'Energy', 'Solar', '', '', 'open'],
    ['Excel Dept Telecom Project', 'XLS-DEPT-2', 'Telecom Authority', 'RailTel Excel Dept', 'IT', 'Fiber', '', '', 'open'],
  ]);
  const importPage = await staffAgent.get('/admin/imports').expect(200);
  const preview = await staffAgent
    .post('/admin/imports')
    .attach('file', workbook, {
      filename: 'new-depts.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    .field('_csrf', csrfToken(importPage.text));
  assert.equal(preview.status, 303);
  const runUrl = preview.headers.location;
  const reviewPage = await staffAgent.get(runUrl).expect(200);
  assert.doesNotMatch(reviewPage.text, /Choose an active dept from Depts/);

  await post(staffAgent, runUrl, runUrl + '/commit', { publishNew: '1' });

  const tender1 = await Tender.findOne({ reference: 'XLS-DEPT-1' }).lean();
  const tender2 = await Tender.findOne({ reference: 'XLS-DEPT-2' }).lean();
  assert.equal(tender1.department, 'CPWD Excel Dept');
  assert.equal(tender2.department, 'RailTel Excel Dept');

  const deptsPage = await staffAgent.get('/admin/depts').expect(200);
  assert.match(deptsPage.text, /CPWD Excel Dept/);
  assert.match(deptsPage.text, /RailTel Excel Dept/);

  // Re-uploading modified rows detects corrections and applyAllCorrections commits all without picking one by one.
  const correctionBook = await buildXlsx([
    ['title', 'reference', 'authority', 'department', 'category', 'subcategory', 'noticeDate', 'closingDate', 'status'],
    ['Excel Dept Solar Project Updated', 'XLS-DEPT-1', 'Solar Authority', 'CPWD Excel Dept', 'Energy', 'Solar', '', '', 'open'],
    ['Excel Dept Telecom Project Updated', 'XLS-DEPT-2', 'Telecom Authority', 'RailTel Excel Dept', 'IT', 'Fiber', '', '', 'open'],
  ]);
  const corrImport = await staffAgent.get('/admin/imports').expect(200);
  const corrPreview = await staffAgent
    .post('/admin/imports')
    .attach('file', correctionBook, {
      filename: 'bulk-corrections.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    .field('_csrf', csrfToken(corrImport.text));
  assert.equal(corrPreview.status, 303);
  const corrPage = await staffAgent.get(corrPreview.headers.location).expect(200);
  assert.match(corrPage.text, /Select all corrections on this page/);
  assert.match(corrPage.text, /Apply all 2 corrections across every row/);
  await post(staffAgent, corrPreview.headers.location, corrPreview.headers.location + '/commit', { applyAllCorrections: 'yes' });
  assert.equal((await Tender.findOne({ reference: 'XLS-DEPT-1' }).lean()).title, 'Excel Dept Solar Project Updated');
  assert.equal((await Tender.findOne({ reference: 'XLS-DEPT-2' }).lean()).title, 'Excel Dept Telecom Project Updated');
});

test('tender details display clear field labels and super admin manages dynamic scrollable Explore cards', async (t) => {
  const app = createApp({ ...runtime.config, indexing: true }, { store: new MemoryStore() });
  const rootAgent = request.agent(app);
  const adminAgent = request.agent(app);
  const superAdmin = await testUser('explore-root@example.org', 'superadmin');
  const admin = await testUser('explore-admin@example.org', 'admin');
  await login(rootAgent, superAdmin.email);
  await login(adminAgent, admin.email);

  const tender = await Tender.create({
    title: 'Label Verification Water Supply Notice',
    slug: 'label-verification-water-supply',
    reference: 'LBL-101',
    authority: 'Maharashtra PWD',
    department: 'GeM',
    category: 'Civil Works',
    subcategory: 'Water Supply',
    type: 'Open Tender',
    state: 'Maharashtra',
    city: 'Pune',
    noticeDate: new Date().toISOString(),
    closingDate: new Date(Date.now() + 7 * 86400_000).toISOString(),
    publishedAt: new Date(),
    publication: 'published',
    status: 'open',
  });
  t.after(async () => {
    await Tender.deleteOne({ _id: tender._id });
    await Content.deleteOne({ slug: 'homepage-explore' });
  });

  // 1. Detail page displays explicit labels on top meta row, classification list, and sidebar related links.
  const detail = await request(app).get(`/tenders/${tender.slug}`).expect(200);
  assert.match(detail.text, /<strong>Issuing authority:<\/strong> Maharashtra PWD/);
  assert.match(detail.text, /<strong>Location:<\/strong> Pune, Maharashtra/);
  assert.match(detail.text, /<strong>Department:<\/strong> GeM/);
  assert.match(detail.text, /<strong>Category:<\/strong> Civil Works/);
  assert.match(detail.text, /<strong>Subcategory:<\/strong> Water Supply/);
  assert.match(detail.text, /<strong>Tender type:<\/strong> Open Tender/);
  assert.match(detail.text, /<strong>State:<\/strong> Maharashtra/);
  assert.match(detail.text, /<strong>City or district:<\/strong> Pune/);

  // 2. Non-permitted admin cannot access /admin/explore; superadmin can customize heading, paragraph, cards & rows.
  await adminAgent.get('/admin/explore').expect(403);
  await rootAgent.get('/admin/explore').expect(200).expect(/Explore opportunities/);

  await post(rootAgent, '/admin/explore', '/admin/explore', {
    revision: '0',
    heading: 'Browse active sectors',
    intro: 'Scroll through live tenders by department, state or custom track.',
    ctaLabel: 'Explore all notices',
    ctaHref: '/tenders',
    cardTitle: ['By category', 'By state', 'Special procurement tracks'],
    cardSource: ['auto_category', 'auto_state', 'manual'],
    cardItemsText: ['', '', 'Metro Rail Works | /tenders?q=Metro\nSmart Grid Meters | /tenders?q=Meter'],
    action: 'publish',
  });

  const home = await request(app).get('/').expect(200);
  assert.match(home.text, /Browse active sectors/);
  assert.match(home.text, /Scroll through live tenders by department, state or custom track\./);
  assert.match(home.text, /Special procurement tracks/);
  assert.match(home.text, /Metro Rail Works/);
  assert.match(home.text, /Smart Grid Meters/);
  assert.match(home.text, /class="home-directory-list" data-auto-scroll/);
  assert.doesNotMatch(home.text, /home-directory-count/);
  assert.ok(await Audit.exists({ action: 'explore.published' }));

  // 3. Unified tabbed /admin/sections supports >12 Explore cards, >12 Service cards, and FAQ editing.
  t.after(async () => {
    await Content.deleteMany({ slug: { $in: ['services', 'homepage-faq'] } });
  });
  await rootAgent.get('/admin/sections?tab=explore').expect(200).expect(/Services page/).expect(/FAQ section/).expect((res) => {
    assert.doesNotMatch(res.text, /Live rows limit/);
  });
  await rootAgent.get('/admin/sections?tab=services').expect(200).expect((res) => {
    assert.doesNotMatch(res.text, /Live rows limit/);
  });
  const manyExplore = Array.from({ length: 15 }, (_, i) => `Sector Group ${i + 1}`);
  await post(rootAgent, '/admin/sections?tab=explore', '/admin/sections', {
    tab: 'explore',
    revision: '1',
    heading: 'Browse active sectors',
    intro: 'All custom groups.',
    ctaLabel: 'Search tenders',
    ctaHref: '/tenders',
    cardTitle: manyExplore,
    cardSource: manyExplore.map(() => 'manual'),
    cardItemsText: manyExplore.map((name) => `${name} Item | /tenders?q=${encodeURIComponent(name)}`),
    action: 'publish',
  });
  const homeMany = await request(app).get('/').expect(200);
  assert.match(homeMany.text, /Sector Group 15/);

  const manyServices = Array.from({ length: 15 }, (_, i) => `Service Tier ${i + 1}`);
  await post(rootAgent, '/admin/sections?tab=services', '/admin/sections', {
    tab: 'services',
    revision: '0',
    heading: 'Expanded support plans',
    intro: 'Unlimited service cards supported.',
    cardsHeading: 'All services',
    cardTitle: manyServices,
    cardDescription: manyServices.map((name) => `Details for ${name}.`),
    cardLabel: manyServices.map(() => ''),
    cardHref: manyServices.map(() => ''),
    exploreHeading: 'Explore tender sectors from services',
    exploreIntro: 'Scroll through active procurement sectors.',
    exploreCardTitle: ['Live Categories', 'Curated Service Portals'],
    exploreCardSource: ['auto_category', 'manual'],
    exploreCardItemsText: ['', 'GeM Onboarding | /tenders?department=GeM\nMSME Exemption | /tenders?q=MSME'],
    calloutHeading: 'Help',
    calloutText: 'Ask our team.',
    calloutLabel: 'Contact',
    calloutHref: '/contact',
    action: 'publish',
  });
  const servicesLive = await request(app).get('/services').expect(200);
  assert.match(servicesLive.text, /Service Tier 15/);
  assert.match(servicesLive.text, /Explore tender sectors from services/);
  assert.match(servicesLive.text, /Curated Service Portals/);
  assert.match(servicesLive.text, /GeM Onboarding/);
  assert.match(servicesLive.text, /class="home-directory-list" data-auto-scroll/);
  assert.ok(servicesLive.text.indexOf('All services') < servicesLive.text.indexOf('Explore tender sectors from services'));

  // Verify >50 live sources render completely with no 50-row limit.
  const catTenders = Array.from({ length: 55 }, (_, i) => ({
    title: `Unlimited Cat Notice ${i + 1}`,
    slug: `unlimited-cat-notice-${i + 1}`,
    authority: 'Directorate',
    category: `Sector-Unlimited-${String(i + 1).padStart(2, '0')}`,
    publication: 'published',
    visibility: 'public',
    status: 'open',
    demo: false,
    publishedAt: new Date(),
  }));
  await Tender.insertMany(catTenders);
  t.after(() => Tender.deleteMany({ slug: { $regex: /^unlimited-cat-notice-/ } }));
  const servicesUnlimited = await request(app).get('/services').expect(200);
  assert.match(servicesUnlimited.text, /Sector-Unlimited-01/);
  assert.match(servicesUnlimited.text, /Sector-Unlimited-55/);

  await post(rootAgent, '/admin/sections?tab=faq', '/admin/sections', {
    tab: 'faq',
    revision: '0',
    heading: 'Bidder FAQ',
    intro: 'Quick answers before bidding.',
    cardTitle: ['Is GST registration needed?'],
    cardText: ['Most government tenders require GST registration where applicable.'],
    cardLabel: ['Ask our team'],
    cardHref: ['/contact'],
    action: 'publish',
  });
  await request(app).get('/').expect(200).expect(/Bidder FAQ/).expect(/Is GST registration needed\?/);
  await request(app).get('/help').expect(200).expect(/Is GST registration needed\?/);
});

test('pricing plans configuration, public and staff submissions with payment proof images, and admin review', async (t) => {
  const app = createApp({ ...runtime.config, indexing: true, sitemapCacheMs: 0 }, { store: new MemoryStore() });
  const rootUser = await testUser('pricing-root@example.org', 'superadmin');
  const staffUser = await testUser('pricing-staff@example.org', 'staff');
  const salesmanUser = await testUser('pricing-sales@example.org', 'salesman');
  const adminUser = await testUser('pricing-admin@example.org', 'admin');
  const root = request.agent(app);
  const staff = request.agent(app);
  const salesman = request.agent(app);
  const admin = request.agent(app);
  for (const [agent, user] of [[root, rootUser], [staff, staffUser], [salesman, salesmanUser], [admin, adminUser]]) {
    assert.equal((await login(agent, user.email)).status, 303);
  }

  t.after(async () => {
    const createdReqs = await ClientRequest.find({
      email: { $in: ['pub-buyer@example.org', 'sales-buyer@example.org', 'newclient-buyer@example.org'] },
    }).lean();
    for (const row of createdReqs) {
      if (row.client) await User.deleteOne({ _id: row.client });
    }
    await ClientRequest.deleteMany({ _id: { $in: createdReqs.map((r) => r._id) } });
    await Job.deleteMany({ user: { $in: createdReqs.map((r) => r.client).filter(Boolean) } });
    await Content.deleteOne({ slug: 'website-pricing' });
  });

  // Super admin configures packages in Website sections -> Pricing plans.
  await staff.get('/admin/sections?tab=pricing').expect(403);
  await root.get('/admin/sections?tab=pricing').expect(200).expect(/Pricing packages/);
  await post(root, '/admin/sections?tab=pricing', '/admin/sections', {
    tab: 'pricing',
    revision: '0',
    heading: 'Flexible tender packages',
    intro: 'Pick a package and upload your payment screenshot.',
    paymentInstructions: 'UPI: goldentender@upi | Send receipt below.',
    cardId: ['growth-bid', 'hidden-tier', 'inclusive', 'optional-rate', 'no-gst'],
    cardTitle: ['Growth Bid Plan', 'Hidden Legacy Tier', 'Inclusive Plan', 'Flexible Tax Plan', 'Plain Plan'],
    cardPrice: ['4999', '9999', '2000', '3000', '4000'],
    cardDuration: ['6 Months', '1 Year', '1 Month', '3 Months', '3 Months'],
    cardBadge: ['Most popular', 'Archived', '', '', ''],
    cardActive: ['1', '0', '1', '1', '1'],
    cardDescription: ['Full search & bid review', 'Old plan not shown publicly', '', '', ''],
    cardFeaturesText: ['Tender search\nDocument checklist', 'Legacy support', 'Tender search', 'Tender search', 'Tender search'],
    cardGstMode: ['excluded', 'none', 'included', 'included', 'none'],
    cardGstRate: ['18.5', '', '0', '', ''],
    action: 'publish',
  });

  // Public pricing page lists active packages only (showcase only, no client onboarding/payment proof form).
  const pubPage = await request(app).get('/pricing').expect(200);
  assert.match(pubPage.text, /Flexible tender packages/);
  assert.match(pubPage.text, /Growth Bid Plan/);
  assert.match(pubPage.text, /6 Months/);
  assert.match(pubPage.text, /4,999/);
  assert.match(pubPage.text, /class="pricing-gst-badge">18\.5% GST excluded<\/span>/);
  assert.match(pubPage.text, /class="pricing-gst-feature"[^>]*>[\s\S]*?18\.5% GST excluded/);
  assert.match(pubPage.text, /class="pricing-gst-badge">0% GST included<\/span>/);
  assert.match(pubPage.text, /class="pricing-gst-badge">GST included<\/span>/);
  const plainCard = pubPage.text.match(/<article[^>]*data-pricing-card="no-gst"[\s\S]*?<\/article>/)?.[0];
  assert.ok(plainCard);
  assert.doesNotMatch(plainCard, /pricing-gst-/);
  assert.doesNotMatch(pubPage.text, /Hidden Legacy Tier/);
  assert.doesNotMatch(pubPage.text, /pricing-request-form|name="paymentProof"/);
  assert.match(pubPage.text, /OfferCatalog/);
  await request(app).get('/sitemap.xml').expect(200).expect(/\/pricing<\/loc>/);

  // All dashboards (salesman, staff, admin, superadmin) have access to /staff/pricing without the called checkbox.
  for (const agent of [salesman, staff, admin, root]) {
    const dashPricing = await agent.get('/staff/pricing').expect(200).expect(/Growth Bid Plan/).expect(/href="\/staff\/pricing"/);
    assert.match(dashPricing.text, /data-plan-gst="18\.5% GST excluded"/);
    assert.doesNotMatch(dashPricing.text, /I called this client/);
  }
  await salesman.get('/salesman').expect(200).expect(/href="\/staff\/pricing"/);
  await salesman.get('/staff/clients/new').expect(200).expect((res) => assert.doesNotMatch(res.text, /I called this client/));

  // Missing paymentNote on /staff/pricing must fail with 422; non-image proof upload must also fail with 422.
  const salesPricing = await salesman.get('/staff/pricing').expect(200);
  assert.match(salesPricing.text, /name="gstNumber"/);
  assert.match(salesPricing.text, /name="paymentNote" required/);
  await salesman.post('/staff/pricing')
    .field('_csrf', csrfToken(salesPricing.text))
    .field('planId', 'growth-bid')
    .field('firstName', 'NoUtr')
    .field('lastName', 'Buyer')
    .field('businessName', 'No UTR Co')
    .field('email', 'noutr@example.org')
    .field('phone', '+91 9876543211')
    .field('state', 'Gujarat')
    .field('city', 'Ahmedabad')
    .expect(422);
  const badRes = await salesman.post('/staff/pricing')
    .field('_csrf', csrfToken(salesPricing.text))
    .field('planId', 'growth-bid')
    .field('firstName', 'Bad')
    .field('lastName', 'Proof')
    .field('businessName', 'Bad Co')
    .field('email', 'bad-proof@example.org')
    .field('phone', '+91 9876543210')
    .field('state', 'Gujarat')
    .field('city', 'Ahmedabad')
    .field('paymentNote', 'UTR999999')
    .attach('paymentProof', Buffer.from('not-an-image'), 'receipt.txt')
    .expect(422);
  assert.match(badRes.text, /JPG, PNG or WebP/i);

  // Staff/Admin submits a client + GST + PNG payment proof from /staff/pricing without ticking any call checkbox.
  const pngBuffer = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 245, g: 160, b: 0 } } }).png().toBuffer();
  const staffPricing = await staff.get('/staff/pricing').expect(200);
  const staffSubmit = await staff.post('/staff/pricing')
    .field('_csrf', csrfToken(staffPricing.text))
    .field('planId', 'growth-bid')
    .field('firstName', 'Aarav')
    .field('lastName', 'Patel')
    .field('businessName', 'Patel Infra Pvt Ltd')
    .field('gstNumber', '24aabcp1234a1z5')
    .field('email', 'pub-buyer@example.org')
    .field('phone', '+91 9825012345')
    .field('state', 'Gujarat')
    .field('city', 'Ahmedabad')
    .field('paymentNote', 'UTR123456789')
    .attach('paymentProof', pngBuffer, 'upi-receipt.png')
    .expect(303);
  assert.equal(staffSubmit.headers.location, '/staff/clients?submitted=1');

  const staffRecord = await ClientRequest.findOne({ email: 'pub-buyer@example.org' }).lean();
  assert.ok(staffRecord);
  assert.equal(staffRecord.source, 'staff');
  assert.equal(String(staffRecord.submittedBy), String(staffUser._id));
  assert.equal(staffRecord.plan.name, 'Growth Bid Plan');
  assert.equal(staffRecord.plan.priceMinor, 499900);
  assert.equal(staffRecord.plan.duration, '6 Months');
  assert.equal(staffRecord.plan.gstMode, 'excluded');
  assert.equal(staffRecord.plan.gstRate, 18.5);
  assert.equal(staffRecord.gstNumber, '24AABCP1234A1Z5');
  assert.equal(staffRecord.paymentNote, 'UTR123456789');
  assert.equal(staffRecord.paymentProof.mediaType, 'image/png');

  // Salesman submits a client + JPG payment proof directly from /staff/pricing.
  const jpgBuffer = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 37, g: 37, b: 37 } } }).jpeg().toBuffer();
  const salesSubmit = await salesman.post('/staff/pricing')
    .field('_csrf', csrfToken(salesPricing.text))
    .field('planId', 'growth-bid')
    .field('firstName', 'Meera')
    .field('lastName', 'Shah')
    .field('businessName', 'Shah Electricals')
    .field('email', 'sales-buyer@example.org')
    .field('phone', '+91 9825098765')
    .field('state', 'Maharashtra')
    .field('city', 'Pune')
    .field('paymentNote', 'Cash / UPI camera snap')
    .attach('paymentProof', jpgBuffer, 'camera-photo.jpg')
    .expect(303);
  assert.equal(salesSubmit.headers.location, '/salesman?submitted=1');

  const salesRecord = await ClientRequest.findOne({ email: 'sales-buyer@example.org' }).lean();
  assert.ok(salesRecord);
  assert.equal(salesRecord.source, 'staff');
  assert.equal(String(salesRecord.submittedBy), String(salesmanUser._id));
  assert.equal(salesRecord.plan.planId, 'growth-bid');
  assert.equal(salesRecord.calledAt, null);
  await salesman.get(`/staff/clients/${salesRecord._id}/proof`).expect(200).expect('Content-Type', /image\/jpeg/);
  await staff.get(`/staff/clients/${salesRecord._id}/proof`).expect(404);

  // Admin reviews submitted request and previews uploaded payment proof image.
  const reviewPage = await admin.get(`/admin/client-requests/${staffRecord._id}`).expect(200);
  assert.match(reviewPage.text, /Growth Bid Plan/);
  assert.match(reviewPage.text, /24AABCP1234A1Z5/);
  assert.match(reviewPage.text, /UTR123456789/);
  assert.match(reviewPage.text, new RegExp(`/admin/client-requests/${staffRecord._id}/proof`));
  await admin.get(`/admin/client-requests/${staffRecord._id}/proof`).expect(200).expect('Content-Type', /image\/png/);

  // Admin approves client request -> copies GST number onto client account.
  await post(admin, `/admin/client-requests/${staffRecord._id}`, `/admin/client-requests/${staffRecord._id}`, {
    action: 'approve',
    password: 'ClientPass123',
  });
  const approvedUser = await User.findOne({ email: 'pub-buyer@example.org' }).lean();
  assert.ok(approvedUser);
  assert.equal(approvedUser.role, 'user');
  assert.equal(approvedUser.gstNumber, '24AABCP1234A1Z5');
  await admin.get(`/admin/accounts/${approvedUser._id}`).expect(200).expect(/24AABCP1234A1Z5/);
});

test('home and services section order editing and website theme, fonts, versions and default reset', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const rootUser = await testUser('theme-root@example.org', 'superadmin');
  const root = request.agent(app);
  assert.equal((await login(root, rootUser.email)).status, 303);

  t.after(async () => {
    await Content.deleteMany({ slug: { $in: ['homepage-explore', 'services'] } });
    await ThemeVersion.deleteMany({ actor: rootUser._id });
    await SiteSettings.updateOne({ _id: 'site' }, {
      $unset: {
        themeFontFamily: '', themeGoogleFont: '', themeFontUrl: '',
        themeBgColor: '', themeTextColor: '', themeCardColor: '',
        themeBtnBgColor: '', themeBtnTextColor: '', themeBtnColor: '',
      },
    });
  });

  // 1. Reorder Services page sections so scrollable directory cards appear ABOVE "How we can help".
  await post(root, '/admin/sections?tab=services', '/admin/sections', {
    tab: 'services',
    revision: '0',
    heading: 'Reordered Services',
    intro: 'Custom ordered sections.',
    sectionOrder: ['explore', 'cards', 'callout'],
    cardsHeading: 'How we can help',
    cardTitle: ['Bid Consulting'],
    cardDescription: ['Complete documentation support.'],
    cardLabel: ['View'],
    cardHref: ['/tenders'],
    exploreHeading: 'Service Directory First',
    exploreIntro: 'Scrollable directory.',
    exploreCardTitle: ['Custom Sector'],
    exploreCardSource: ['manual'],
    exploreCardItemsText: ['Roads & Highways | /tenders?q=Roads'],
    calloutHeading: 'Contact us',
    calloutText: 'Talk to our team.',
    calloutLabel: 'Callback',
    calloutHref: '/callback',
    action: 'publish',
  });
  const servicesRes = await request(app).get('/services').expect(200);
  assert.ok(servicesRes.text.indexOf('Service Directory First') < servicesRes.text.indexOf('How we can help'));

  // 2. Reorder Homepage sections so "Ready to win your next tender?" CTA appears before "How It Works".
  await post(root, '/admin/sections?tab=explore', '/admin/sections', {
    tab: 'explore',
    revision: '0',
    heading: 'Explore opportunities',
    intro: 'Live tenders.',
    ctaLabel: 'Search all tenders',
    ctaHref: '/tenders',
    sectionOrder: ['stats', 'support', 'explore', 'howItWorks', 'closing', 'testimonials', 'seoIntro', 'faq'],
    cardTitle: ['Manual Track'],
    cardSource: ['manual'],
    cardItemsText: ['Solar | /tenders?q=Solar'],
    action: 'publish',
  });
  const homeRes = await request(app).get('/').expect(200);
  assert.ok(homeRes.text.indexOf('Ready to win your next tender?') < homeRes.text.indexOf('How It Works'));

  // 3. Configure website font + colors, save named theme version, switch palettes, restore version, and reset to defaults.
  await root.get('/admin/settings?tab=theme').expect(200).expect(/Website font &amp; colors/).expect(/Restore default theme/);
  const currentRev = String((await SiteSettings.findById('site').lean())?.revision || 0);
  await post(root, '/admin/settings?tab=theme', '/admin/settings/theme', {
    revision: currentRev,
    themeFontFamily: 'Poppins',
    themeGoogleFont: 'on',
    themeFontUrl: '',
    themeBgColor: '#F7F8FC',
    themeTextColor: '#111827',
    themeCardColor: '#E5E7EB',
    themeBtnBgColor: '#0F766E',
    themeBtnTextColor: '#FFFFFF',
    themeBtnColor: '#0D9488',
  });
  const cssOne = await request(app).get('/assets/site-brand.css').expect(200);
  assert.match(cssOne.text, /--color-paper:#F7F8FC/);
  assert.match(cssOne.text, /--color-ink:#111827/);
  assert.match(cssOne.text, /--color-card:#E5E7EB/);
  assert.match(cssOne.text, /--color-btn-bg:#0F766E/);
  assert.match(cssOne.text, /--color-btn-text:#FFFFFF/);
  assert.match(cssOne.text, /--color-btn-border:#0D9488/);
  assert.match(cssOne.text, /--font-sans:"Poppins"/);
  await request(app).get('/').expect(200).expect(/https:\/\/fonts\.googleapis\.com\/css2\?family=Poppins:wght@400;500;600;700&amp;display=swap/);

  const rev2 = String((await SiteSettings.findById('site').lean())?.revision || 0);
  await post(root, '/admin/settings?tab=theme', '/admin/settings/theme/versions', {
    revision: rev2,
    versionName: 'Ocean Teal',
    themeFontFamily: 'Poppins',
    themeGoogleFont: 'on',
    themeFontUrl: '',
    themeBgColor: '#F7F8FC',
    themeTextColor: '#111827',
    themeCardColor: '#E5E7EB',
    themeBtnBgColor: '#0F766E',
    themeBtnTextColor: '#FFFFFF',
    themeBtnColor: '#0D9488',
  });
  const savedTheme = await ThemeVersion.findOne({ name: 'Ocean Teal' }).lean();
  assert.ok(savedTheme);

  // Switch active theme to another color & font.
  await post(root, '/admin/settings?tab=theme', '/admin/settings/theme', {
    revision: rev2,
    themeFontFamily: 'Roboto',
    themeGoogleFont: 'on',
    themeFontUrl: '',
    themeBgColor: '#FFFDF7',
    themeTextColor: '#1E293B',
    themeCardColor: '#F1F5F9',
    themeBtnBgColor: '#1D4ED8',
    themeBtnTextColor: '#FFFFFF',
    themeBtnColor: '#1E40AF',
  });
  await request(app).get('/assets/site-brand.css').expect(200).expect(/--color-btn-bg:#1D4ED8/).expect(/--font-sans:"Roboto"/);

  // Switch back to saved version "Ocean Teal".
  const rev3 = String((await SiteSettings.findById('site').lean())?.revision || 0);
  await post(root, '/admin/settings?tab=theme', `/admin/settings/theme/versions/${savedTheme._id}/restore`, { revision: rev3 });
  await request(app).get('/assets/site-brand.css').expect(200).expect(/--color-btn-bg:#0F766E/).expect(/--font-sans:"Poppins"/);

  // Restore to default theme.
  const rev4 = String((await SiteSettings.findById('site').lean())?.revision || 0);
  await post(root, '/admin/settings?tab=theme', '/admin/settings/theme/reset', { revision: rev4 });
  const cssReset = await request(app).get('/assets/site-brand.css').expect(200);
  assert.match(cssReset.text, /--color-paper:#FFFFFF/);
  assert.match(cssReset.text, /--color-ink:#252525/);
  assert.match(cssReset.text, /--color-card:#F2F3F5/);
  assert.match(cssReset.text, /--color-btn-bg:#F5A000/);
  assert.match(cssReset.text, /--color-btn-text:#252525/);
  assert.match(cssReset.text, /--font-sans:"Inter"/);
  const resetHome = await request(app).get('/').expect(200);
  assert.doesNotMatch(resetHome.text, /fonts\.googleapis\.com/);

  // Delete saved theme version.
  await post(root, '/admin/settings?tab=theme', `/admin/settings/theme/versions/${savedTheme._id}/delete`, { confirm: 'yes' });
  assert.equal(await ThemeVersion.exists({ _id: savedTheme._id }), null);
});

test('manage clients revoke pending, delete only approved/rejected, bulk delete, detailed filters and submitter identity', async (t) => {
  const { app } = runtime;
  const adminUser = await testUser('cr-admin@example.org', 'admin');
  const salesOne = await testUser('cr-sales1@example.org', 'salesman');
  const salesTwo = await testUser('cr-sales2@example.org', 'salesman');
  const admin = request.agent(app);
  const s1 = request.agent(app);
  const s2 = request.agent(app);
  for (const [agent, user] of [[admin, adminUser], [s1, salesOne], [s2, salesTwo]]) {
    assert.equal((await login(agent, user.email)).status, 303);
  }

  t.after(async () => {
    const reqs = await ClientRequest.find({ email: { $regex: /^crlife-/ } }).lean();
    for (const row of reqs) if (row.client) await User.deleteOne({ _id: row.client });
    await ClientRequest.deleteMany({ _id: { $in: reqs.map((r) => r._id) } });
    await Job.deleteMany({ user: { $in: reqs.map((r) => r.client).filter(Boolean) } });
  });

  // Salesman 1 submits pending request -> can revoke while pending, cannot delete while pending.
  const baseClient = { firstName: 'Rohan', lastName: 'Kulkarni', businessName: 'Kulkarni Works', phone: '+91 9825011122', state: 'Gujarat', city: 'Surat', paymentNote: 'UTR-CRLIFE-100' };
  await post(s1, '/staff/clients/new', '/staff/clients/new', { ...baseClient, email: 'crlife-revoke@example.org' });
  const toRevoke = await ClientRequest.findOne({ email: 'crlife-revoke@example.org' }).lean();
  assert.ok(toRevoke);

  await s1.get('/staff/clients').expect(200).expect(/action="\/staff\/clients\/[^"]+\/revoke"/);
  // Deleting a pending request must fail with 409 on both /staff/clients and /admin/client-requests.
  await post(s1, '/staff/clients', `/staff/clients/${toRevoke._id}/delete`, {}, 409);
  await post(admin, '/admin/client-requests', `/admin/client-requests/${toRevoke._id}/delete`, {}, 409);
  await post(s1, '/staff/clients', '/staff/clients/bulk-delete', { ids: [String(toRevoke._id)] }, 409);
  await post(admin, '/admin/client-requests', '/admin/client-requests/bulk-delete', { ids: [String(toRevoke._id)] }, 409);

  // Another salesman cannot revoke s1's request.
  await post(s2, '/staff/clients', `/staff/clients/${toRevoke._id}/revoke`, {}, 404);
  // s1 revokes pending request -> removed permanently so email is freed.
  await post(s1, '/staff/clients', `/staff/clients/${toRevoke._id}/revoke`, { returnTo: 'salesman' });
  assert.equal(await ClientRequest.exists({ _id: toRevoke._id }), null);

  // Submit 3 more requests across two salesmen for filter, submitter identity, single delete, and bulk delete testing.
  await post(s1, '/staff/clients/new', '/staff/clients/new', { ...baseClient, firstName: 'Asha', businessName: 'Asha Infra', email: 'crlife-app1@example.org' });
  await post(s1, '/staff/clients/new', '/staff/clients/new', { ...baseClient, firstName: 'Dev', businessName: 'Dev Trading', state: 'Rajasthan', city: 'Jaipur', email: 'crlife-rej1@example.org' });
  await post(s2, '/staff/clients/new', '/staff/clients/new', { ...baseClient, firstName: 'Kabir', businessName: 'Kabir Solar', email: 'crlife-app2@example.org' });

  const rApp1 = await ClientRequest.findOne({ email: 'crlife-app1@example.org' }).lean();
  const rRej1 = await ClientRequest.findOne({ email: 'crlife-rej1@example.org' }).lean();
  const rApp2 = await ClientRequest.findOne({ email: 'crlife-app2@example.org' }).lean();

  // Approve rApp1 & rApp2, reject rRej1.
  await post(admin, `/admin/client-requests/${rApp1._id}`, `/admin/client-requests/${rApp1._id}`, { action: 'approve', password: 'ClientPass123' });
  await post(admin, `/admin/client-requests/${rApp2._id}`, `/admin/client-requests/${rApp2._id}`, { action: 'approve', password: 'ClientPass123' });
  await post(admin, `/admin/client-requests/${rRej1._id}`, `/admin/client-requests/${rRej1._id}`, { action: 'reject', reason: 'Incomplete' });

  // Approved/rejected cannot be revoked.
  await post(s1, '/staff/clients', `/staff/clients/${rApp1._id}/revoke`, {}, 409);

  // Admin Client requests page shows submitter name + email, dynamic state/city/staff dropdowns, and pagination.
  const allAdmin = await admin.get('/admin/client-requests').expect(200);
  assert.match(allAdmin.text, /cr-sales1@example\.org/);
  assert.match(allAdmin.text, /cr-sales2@example\.org/);
  assert.match(allAdmin.text, /IST<\/td>/);
  assert.match(allAdmin.text, /<select name="state"[^>]*>[\s\S]*?<option value="Rajasthan"/);
  assert.match(allAdmin.text, /<select name="city"[^>]*>[\s\S]*?<option value="Jaipur"/);
  const detailView = await admin.get(`/admin/client-requests/${rApp1._id}`).expect(200);
  assert.match(detailView.text, /Submitter email/);
  assert.match(detailView.text, /Submitted at<\/dt><dd>[^<]+IST/);
  assert.match(detailView.text, /cr-sales1@example\.org/);

  const filteredBySubmitter = await admin.get('/admin/client-requests').query({ submittedBy: String(salesTwo._id) }).expect(200);
  assert.match(filteredBySubmitter.text, /Kabir Solar/);
  assert.doesNotMatch(filteredBySubmitter.text, /Asha Infra/);

  const filteredByState = await admin.get('/admin/client-requests').query({ state: 'Rajasthan', city: 'Jaipur', status: 'rejected' }).expect(200);
  assert.match(filteredByState.text, /Dev Trading/);
  assert.doesNotMatch(filteredByState.text, /Asha Infra/);

  const staffFiltered = await s1.get('/staff/clients').query({ q: 'Dev Trading' }).expect(200);
  assert.match(staffFiltered.text, /Dev Trading/);
  assert.doesNotMatch(staffFiltered.text, /Asha Infra/);

  // Salesman single deletes rApp1; Admin bulk deletes rRej1 & rApp2 -> deleted state/city disappear from filter dropdowns.
  await post(s1, '/staff/clients', `/staff/clients/${rApp1._id}/delete`, {});
  assert.equal(await ClientRequest.exists({ _id: rApp1._id }), null);

  await post(admin, '/admin/client-requests', '/admin/client-requests/bulk-delete', { ids: [String(rRej1._id), String(rApp2._id)] });
  assert.equal(await ClientRequest.exists({ _id: rRej1._id }), null);
  assert.equal(await ClientRequest.exists({ _id: rApp2._id }), null);

  const afterDeletes = await admin.get('/admin/client-requests').expect(200);
  assert.doesNotMatch(afterDeletes.text, /<option value="Rajasthan"/);
  assert.doesNotMatch(afterDeletes.text, /<option value="Jaipur"/);

  // Verify pagination on /admin/client-requests (20/page) and /admin/content (15/page).
  await ClientRequest.insertMany(Array.from({ length: 22 }, (_, i) => ({
    ...baseClient,
    firstName: `Paged${i + 1}`,
    businessName: `Paged Biz ${i + 1}`,
    email: `crlife-paged-${i + 1}@example.org`,
    submittedBy: salesOne._id,
    status: 'approved',
  })));
  const paged1 = await admin.get('/admin/client-requests').expect(200);
  assert.match(paged1.text, /Page 1 of/);
  assert.match(paged1.text, /page=2/);
  await admin.get('/admin/client-requests').query({ page: 2 }).expect(200).expect(/Page 2 of/);

  await Content.insertMany(Array.from({ length: 17 }, (_, i) => ({
    slug: `paged-custom-page-${i + 1}`,
    isCustom: true,
    draftTitle: `Paged Custom ${i + 1}`,
    draftBody: 'Custom content.',
  })));
  t.after(() => Content.deleteMany({ slug: { $regex: /^paged-custom-page-/ } }));
  const contentPaged1 = await admin.get('/admin/content').expect(200);
  assert.match(contentPaged1.text, /Custom pages \(17\)/);
  assert.match(contentPaged1.text, /Page 1 of 2/);
  await admin.get('/admin/content').query({ page: 2 }).expect(200).expect(/Page 2 of 2/);
});

test('website footer subscribe input, welcome/digest/broadcast emails, one-click unsubscribe and admin management', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const adminUser = await testUser('sub-admin@example.org', 'admin');
  const staffUser = await testUser('sub-staff@example.org', 'staff', 'tenders');
  const emailOne = 'sub-one@example.org';
  const emailTwo = 'sub-two@example.org';
  const now = new Date();
  const tender = await Tender.create({
    title: 'Solar Street Lighting Tender',
    slug: 'solar-street-lighting-subscribe-test',
    reference: 'SUB/2026/001',
    publicReference: '12-GT-990001',
    authority: 'Ahmedabad Municipal Corporation',
    department: 'GeM',
    category: 'Electrical Works',
    state: 'Gujarat',
    city: 'Ahmedabad',
    summary: 'Supply and installation of solar LED street lights.',
    publication: 'published',
    visibility: 'public',
    status: 'open',
    demo: false,
    closingDate: new Date(now.getTime() + 72 * 3_600_000),
    closingAt: new Date(now.getTime() + 72 * 3_600_000),
    publishedAt: now,
  });
  t.after(async () => {
    const ids = (await Subscriber.find({ email: { $in: [emailOne, emailTwo] } }, '_id').lean()).map((d) => d._id);
    await Job.deleteMany({ subscriber: { $in: ids } });
    await Subscriber.deleteMany({ _id: { $in: ids } });
    await Tender.deleteOne({ _id: tender._id });
  });

  // Footer subscribe box appears on public pages & standalone /subscribe page.
  const visitor = request.agent(app);
  const home = await visitor.get('/').expect(200);
  assert.match(home.text, /<footer[\s\S]*action="\/subscribe"[\s\S]*name="email"/);
  await visitor.get('/subscribe').expect(200).expect(/Email tender updates/);

  // Validation rejects invalid email and emojis without storing.
  const homeCsrf = csrfToken(home.text);
  const invalidSub = await visitor.post('/subscribe').type('form').send({ _csrf: homeCsrf, source: 'footer', returnTo: '/', email: 'bad😀email' }).expect(422);
  assert.match(invalidSub.text, /Enter a valid email address/);
  assert.equal(await Subscriber.countDocuments({ email: /bad/ }), 0);

  // Valid subscription creates Subscriber, redirects cleanly, and queues welcome mail with unsubscribe link.
  const subResp = await visitor.post('/subscribe').type('form').send({ _csrf: homeCsrf, source: 'footer', returnTo: '/tenders', email: ` ${emailOne.toUpperCase()} ` }).expect(303);
  assert.match(subResp.headers.location, /^\/subscribe\?status=subscribed/);
  const confirm = await visitor.get(subResp.headers.location).expect(200);
  assert.match(confirm.text, /Subscription confirmed/);

  const subOne = await Subscriber.findOne({ email: emailOne }).lean();
  assert.ok(subOne);
  assert.equal(subOne.status, 'active');
  assert.equal(subOne.source, 'footer');
  assert.ok(subOne.consentAt);

  // Duplicate active submission stays idempotent.
  await visitor.post('/subscribe').type('form').send({ _csrf: csrfToken(confirm.text), source: 'page', returnTo: '/', email: emailOne }).expect(303);
  assert.equal(await Subscriber.countDocuments({ email: emailOne }), 1);

  // Second subscriber via /subscribe page.
  await visitor.post('/subscribe').type('form').send({ _csrf: csrfToken(confirm.text), source: 'page', returnTo: '/', email: emailTwo }).expect(303);

  const sent = [];
  const captureTransport = async (msg) => { sent.push(msg); return `msg-${sent.length}`; };
  while (await processMail(runtime.config, captureTransport)) { /* drain queue */ }
  const welcomeSent = sent.filter((m) => [emailOne, emailTwo].includes(m.to));
  assert.equal(welcomeSent.length, 2);
  assert.match(welcomeSent[0].subject, /Subscribed to/);
  assert.match(welcomeSent[0].text, /\/unsubscribe\/subscriber\//);
  assert.ok(welcomeSent[0].headers['List-Unsubscribe']);

  // Permissions check: tenders staff cannot access /admin/subscribers, admin can.
  const staff = request.agent(app);
  const admin = request.agent(app);
  assert.equal((await login(staff, staffUser.email)).status, 303);
  assert.equal((await login(admin, adminUser.email)).status, 303);
  await staff.get('/admin/subscribers').expect(403);

  const adminPage = await admin.get('/admin/subscribers').expect(200);
  assert.match(adminPage.text, /sub-one@example\.org/);
  assert.match(adminPage.text, /sub-two@example\.org/);

  // Filter by source & search by email.
  const filtered = await admin.get('/admin/subscribers').query({ source: 'footer', q: 'sub-one' }).expect(200);
  const subTable = filtered.text.match(/aria-label="Subscribers table">[\s\S]*?<\/table>/)?.[0] || '';
  assert.match(subTable, /sub-one@example\.org/);
  assert.doesNotMatch(subTable, /sub-two@example\.org/);

  // CSV export returns valid rows.
  const csv = await admin.get('/admin/subscribers/export.csv').query({ source: 'footer' }).expect(200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.text, /Email,Status,Source,Subscribed \(IST\)/);
  assert.match(csv.text, /sub-one@example\.org,active,footer/);

  // Admin queues latest tender digest -> delivers tender details cleanly.
  await post(admin, '/admin/subscribers', '/admin/subscribers/send-digest', {});
  sent.length = 0;
  while (await processMail(runtime.config, captureTransport)) { /* drain queue */ }
  const digestSent = sent.filter((m) => [emailOne, emailTwo].includes(m.to));
  assert.equal(digestSent.length, 2);
  assert.match(digestSent[0].subject, /tender digest/i);
  assert.match(digestSent[0].text, /Solar Street Lighting Tender/);
  assert.match(digestSent[0].text, /solar-street-lighting-subscribe-test/);

  // Unsubscribe link disables subscriber One cleanly.
  const match = digestSent.find((m) => m.to === emailOne)?.text.match(/(\/unsubscribe\/subscriber\/[^\s]+)/);
  assert.ok(match);
  await visitor.get(match[1]).expect(200).expect(/Unsubscribe from website tender updates/);
  await visitor.post(match[1]).expect(200).expect(/Unsubscribed from website updates/);
  assert.equal((await Subscriber.findOne({ email: emailOne }).lean()).status, 'unsubscribed');

  // Admin sends announcement broadcast -> only active subscriber (emailTwo) receives it!
  await post(admin, '/admin/subscribers', '/admin/subscribers/broadcast', {
    subject: 'New Civil Works Opportunities',
    body: 'Check the latest municipal tenders closing this Friday across Gujarat.',
  });
  sent.length = 0;
  while (await processMail(runtime.config, captureTransport)) { /* drain queue */ }
  const broadcastSent = sent.filter((m) => [emailOne, emailTwo].includes(m.to));
  assert.equal(broadcastSent.length, 1);
  assert.equal(broadcastSent[0].to, emailTwo);
  assert.equal(broadcastSent[0].subject, 'New Civil Works Opportunities');

  // Admin subscribers page displays Recent email deliveries status table.
  const withDeliveries = await admin.get('/admin/subscribers').expect(200);
  assert.match(withDeliveries.text, /Recent email deliveries/);
  assert.match(withDeliveries.text, /accepted/);

  // Domain-aware links (linkOrigin) when accessed via configured origin alias.
  const aliasedOrigin = 'https://portal.goldentender.example';
  const aliasApp = createApp({
    ...runtime.config,
    origin: 'https://www.goldentender.example',
    originAliases: [aliasedOrigin],
    trustProxy: 1,
    indexing: true,
    sitemapCacheMs: 0,
  }, { store: new MemoryStore() });
  const aliasAdmin = request.agent(aliasApp);
  const aliasLoginPage = await aliasAdmin.get('/login').set('X-Forwarded-Proto', 'https').set('Host', 'portal.goldentender.example').expect(200);
  await aliasAdmin.post('/login').set('X-Forwarded-Proto', 'https').set('Host', 'portal.goldentender.example')
    .type('form').send({ _csrf: csrfToken(aliasLoginPage.text), email: adminUser.email, password }).expect(303);
  const aliasSubGet = await aliasAdmin.get('/admin/subscribers').set('X-Forwarded-Proto', 'https').set('Host', 'portal.goldentender.example').expect(200);
  assert.match(aliasSubGet.text, /https:\/\/portal\.goldentender\.example/);
  await aliasAdmin.post('/admin/subscribers/send-digest')
    .set('X-Forwarded-Proto', 'https').set('Host', 'portal.goldentender.example')
    .type('form').send({ _csrf: csrfToken(aliasSubGet.text) }).expect(303);
  sent.length = 0;
  while (await processMail(runtime.config, captureTransport)) { /* drain queue */ }
  const aliasDigest = sent.filter((m) => m.to === emailTwo);
  assert.equal(aliasDigest.length, 1);
  assert.match(aliasDigest[0].text, /https:\/\/portal\.goldentender\.example\/tenders\/solar-street-lighting-subscribe-test/);
  assert.match(aliasDigest[0].text, /https:\/\/portal\.goldentender\.example\/unsubscribe\/subscriber\//);

  // Public HTML Site map page linked in footer & included in XML sitemap.
  assert.match(home.text, /<footer[\s\S]*href="\/site-map"[^>]*>Site map<\/a>/);
  const siteMapPage = await visitor.get('/site-map').expect(200);
  assert.match(siteMapPage.text, /Site map/);
  assert.match(siteMapPage.text, /Solar Street Lighting Tender/);
  assert.match(siteMapPage.text, /Gujarat/);
  assert.match(siteMapPage.text, /Electrical Works/);
  const aliasSitemapXml = await request(aliasApp).get('/sitemap.xml').expect(200);
  assert.match(aliasSitemapXml.text, /\/site-map<\/loc>/);

  // Admin bulk-deletes both subscribers -> removes records & related mail jobs.
  const subTwo = await Subscriber.findOne({ email: emailTwo }).lean();
  await post(admin, '/admin/subscribers', '/admin/subscribers/bulk-delete', { ids: [String(subOne._id), String(subTwo._id)] });
  assert.equal(await Subscriber.countDocuments({ email: { $in: [emailOne, emailTwo] } }), 0);
  assert.equal(await Job.countDocuments({ subscriber: { $in: [subOne._id, subTwo._id] } }), 0);
});

function fetchBinary(agent, url) {
  return agent.get(url).buffer(true).parse((res, fn) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => fn(null, Buffer.concat(chunks)));
  });
}

async function unzipXmlMap(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const map = {};
      zip.on('entry', (entry) => {
        const chunks = [];
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return reject(streamErr);
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => {
            map[entry.fileName] = Buffer.concat(chunks).toString('utf8');
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(map));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

test('audit history logs login/logout with IP, supports detailed filters, details view, bulk delete, and Excel/PDF exports', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const adminEmail = 'audit-superadmin-rep@example.com';
  const staffEmail = 'audit-staff-rep@example.com';
  const adminUser = await testUser(adminEmail, 'superadmin');
  const staffUser = await testUser(staffEmail, 'staff', 'tenders');
  await User.updateOne({ _id: adminUser._id }, { $set: { name: 'Audit Super', employeeId: 'GT-SUP-10' } });
  await User.updateOne({ _id: staffUser._id }, { $set: { name: 'Audit Staff', employeeId: 'GT-STF-22' } });
  t.after(async () => {
    await Audit.deleteMany({ actorEmail: { $in: [adminEmail, staffEmail] } });
    await Tender.deleteMany({ reference: 'AUDIT-REP-2026' });
    await AttendanceSession.deleteMany({ user: { $in: [adminUser._id, staffUser._id] } });
    await User.deleteMany({ _id: { $in: [adminUser._id, staffUser._id] } });
  });

  const adminAgent = request.agent(app);
  const adminLoginPage = await adminAgent.get('/login').expect(200);
  await adminAgent.post('/login').set('X-Forwarded-For', '203.0.113.45').type('form')
    .send({ _csrf: csrfToken(adminLoginPage.text), email: adminEmail, password }).expect(303);

  const staffAgent = request.agent(app);
  const staffLoginPage = await staffAgent.get('/login').expect(200);
  await staffAgent.post('/login').set('X-Forwarded-For', '198.51.100.77').type('form')
    .send({ _csrf: csrfToken(staffLoginPage.text), email: staffEmail, password }).expect(303);

  // Staff creates and edits a tender so tender-added / tender-edited audit entries exist.
  const createdRes = await post(staffAgent, '/admin/tenders/new', '/admin/tenders/new', {
    title: 'Audit Tracked Canal Modernization',
    reference: 'AUDIT-REP-2026',
    authority: 'Irrigation Department, Gujarat',
    department: 'Water Supply Department',
    category: 'Civil Works',
    state: 'Gujarat',
    city: 'Surat',
    publication: 'published',
  });
  const tenderPath = createdRes.headers.location;
  const tenderPage = await staffAgent.get(tenderPath).expect(200);
  const tenderVersion = tenderPage.text.match(/name="version" value="([^"]+)"/)?.[1];
  await staffAgent.post(tenderPath).type('form').send({
    _csrf: csrfToken(tenderPage.text),
    ...(tenderVersion ? { version: tenderVersion } : {}),
    title: 'Audit Tracked Canal Modernization Phase II',
    reference: 'AUDIT-REP-2026',
    authority: 'Irrigation Department, Gujarat',
    department: 'Water Supply Department',
    category: 'Civil Works',
    state: 'Gujarat',
    city: 'Surat',
    publication: 'published',
  }).expect(303);

  // Staff signs out cleanly -> logs auth.logout audit entry.
  await post(staffAgent, '/account', '/logout', {}, 303);

  // Check Login & Logout filter + email filter + role filter + tender activity filters.
  const loginLogoutList = await adminAgent.get('/admin/audit').query({ event: 'login-logout', email: staffEmail }).expect(200);
  const loginLogoutBody = loginLogoutList.text.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] || '';
  assert.match(loginLogoutBody, /Signed in \(Password\)/);
  assert.match(loginLogoutBody, /Signed out/);
  assert.match(loginLogoutBody, /Audit Staff/);
  assert.doesNotMatch(loginLogoutBody, /Tender added|tender\.create/);

  const addedList = await adminAgent.get('/admin/audit').query({ event: 'tender-added', role: 'staff', email: staffEmail }).expect(200);
  const addedBody = addedList.text.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] || '';
  assert.match(addedBody, /Tender added/);
  assert.match(addedBody, /Audit Staff/);
  assert.doesNotMatch(addedBody, /Signed out|auth\.logout/);

  const editedList = await adminAgent.get('/admin/audit').query({ event: 'tender-edited', email: staffEmail }).expect(200);
  const editedBody = editedList.text.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] || '';
  assert.match(editedBody, /Tender edited/);

  // Audit detail page displays full actor info, email, role, employee ID, IP, IST time.
  const loginAudit = await Audit.findOne({ actorEmail: staffEmail, action: 'auth.login' }).lean();
  assert.ok(loginAudit);
  const detailPage = await adminAgent.get(`/admin/audit/${loginAudit._id}`).expect(200);
  assert.match(detailPage.text, /Signed in \(Password\)/);
  assert.match(detailPage.text, /audit-staff-rep@example\.com/);
  assert.match(detailPage.text, /GT-STF-22/);
  assert.ok(loginAudit.ip);

  // Export Audit Excel & PDF with IST date range.
  const todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const auditXlsxRes = await fetchBinary(adminAgent, `/admin/audit/export.xlsx?from=${todayIst}&to=${todayIst}&email=${encodeURIComponent(staffEmail)}`).expect(200);
  assert.match(auditXlsxRes.headers['content-type'], /spreadsheetml\.sheet/);
  const auditSheets = await unzipXmlMap(auditXlsxRes.body);
  assert.match(auditSheets['xl/worksheets/sheet2.xml'], /audit-staff-rep@example\.com/);
  assert.match(auditSheets['xl/worksheets/sheet2.xml'], /Signed out/);

  const auditPdfRes = await fetchBinary(adminAgent, `/admin/audit/export.pdf?from=${todayIst}&to=${todayIst}&event=login-logout&email=${encodeURIComponent(staffEmail)}`).expect(200);
  assert.equal(auditPdfRes.headers['content-type'], 'application/pdf');
  const auditPdfText = auditPdfRes.body.toString('latin1');
  assert.match(auditPdfText, /^%PDF-1\.4/);
  assert.match(auditPdfText, /Audit History Report/);
  assert.match(auditPdfText, /audit-staff-rep@example\.com/);

  // Bulk delete two selected audit records.
  const extraAudits = await Audit.find({ actorEmail: staffEmail }).limit(2).lean();
  assert.equal(extraAudits.length, 2);
  const listForCsrf = await adminAgent.get('/admin/audit').expect(200);
  await adminAgent.post('/admin/audit/bulk-delete').type('form')
    .send({ _csrf: csrfToken(listForCsrf.text), ids: extraAudits.map((row) => String(row._id)) }).expect(302);
  assert.equal(await Audit.countDocuments({ _id: { $in: extraAudits.map((row) => row._id) } }), 0);
  const bulkAuditLog = await Audit.findOne({ action: 'audit.bulk.delete', actorEmail: adminEmail }).lean();
  assert.ok(bulkAuditLog);
});

test('attendance exports all employees and single employee Excel and PDF reports for month and custom date ranges', async (t) => {
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const adminUser = await testUser('att-export-admin@example.com', 'admin');
  const staffOne = await testUser('att-emp1@example.com', 'staff');
  const staffTwo = await testUser('att-emp2@example.com', 'salesman');
  await User.updateOne({ _id: adminUser._id }, { $set: { name: 'Attendance Admin' } });
  await User.updateOne({ _id: staffOne._id }, { $set: { name: 'Riya Sharma', employeeId: 'GT-EMP-01' } });
  await User.updateOne({ _id: staffTwo._id }, { $set: { name: 'Karan Patel', employeeId: 'GT-EMP-02' } });
  t.after(async () => {
    await AttendanceSession.deleteMany({ user: { $in: [adminUser._id, staffOne._id, staffTwo._id] } });
    await User.deleteMany({ _id: { $in: [adminUser._id, staffOne._id, staffTwo._id] } });
  });

  await AttendancePolicy.updateOne(
    { _id: 'company' },
    { $set: { workingDays: [1, 2, 3, 4, 5], dailyMinutes: 480, idleMinutes: 5, trackingStartedAt: new Date('2026-10-01T00:00:00+05:30') } },
    { upsert: true },
  );
  await AttendanceSession.create([
    {
      _id: `att-export-session-1-${Date.now()}`,
      user: staffOne._id,
      role: 'staff',
      version: 0,
      loginAt: new Date('2026-10-05T09:30:00+05:30'),
      firstSeenAt: new Date('2026-10-05T09:30:00+05:30'),
      lastSeenAt: new Date('2026-10-05T13:30:00+05:30'),
      signedOutAt: new Date('2026-10-05T13:30:00+05:30'),
      segments: [{ from: new Date('2026-10-05T09:30:00+05:30'), to: new Date('2026-10-05T13:30:00+05:30') }],
    },
    {
      _id: `att-export-session-2-${Date.now()}`,
      user: staffTwo._id,
      role: 'salesman',
      version: 0,
      loginAt: new Date('2026-10-06T10:00:00+05:30'),
      firstSeenAt: new Date('2026-10-06T10:00:00+05:30'),
      lastSeenAt: new Date('2026-10-06T12:30:00+05:30'),
      signedOutAt: new Date('2026-10-06T12:30:00+05:30'),
      segments: [{ from: new Date('2026-10-06T10:00:00+05:30'), to: new Date('2026-10-06T12:30:00+05:30') }],
    },
  ]);

  const adminAgent = request.agent(app);
  await login(adminAgent, adminUser.email).then((r) => assert.equal(r.status, 303));

  // Admin page renders export buttons and custom date range form.
  const registerPage = await adminAgent.get('/admin/attendance').query({ month: '2026-10' }).expect(200);
  assert.match(registerPage.text, /\/admin\/attendance\/export\.xlsx/);
  assert.match(registerPage.text, /\/admin\/attendance\/export\.pdf/);

  // All employees Excel export between custom dates 2026-10-05 and 2026-10-07.
  const allXlsx = await fetchBinary(adminAgent, '/admin/attendance/export.xlsx?from=2026-10-05&to=2026-10-07').expect(200);
  assert.match(allXlsx.headers['content-type'], /spreadsheetml\.sheet/);
  const allSheets = await unzipXmlMap(allXlsx.body);
  assert.match(allSheets['xl/worksheets/sheet1.xml'], /Riya Sharma/);
  assert.match(allSheets['xl/worksheets/sheet1.xml'], /Karan Patel/);
  assert.match(allSheets['xl/worksheets/sheet1.xml'], /4 hr/);
  assert.match(allSheets['xl/worksheets/sheet2.xml'], /2026-10-05/);

  // All employees PDF export for the full month of October 2026.
  const allPdf = await fetchBinary(adminAgent, '/admin/attendance/export.pdf?month=2026-10').expect(200);
  assert.equal(allPdf.headers['content-type'], 'application/pdf');
  const allPdfText = allPdf.body.toString('latin1');
  assert.match(allPdfText, /^%PDF-1\.4/);
  assert.match(allPdfText, /Employee Attendance Report/);
  assert.match(allPdfText, /Riya Sharma/);

  // Single employee Excel & PDF export by manager.
  const empXlsx = await fetchBinary(adminAgent, `/admin/attendance/${staffOne._id}/export.xlsx?from=2026-10-05&to=2026-10-06`).expect(200);
  const empSheets = await unzipXmlMap(empXlsx.body);
  assert.match(empSheets['xl/worksheets/sheet1.xml'], /GT-EMP-01/);
  assert.match(empSheets['xl/worksheets/sheet2.xml'], /2026-10-05/);

  const empPdf = await fetchBinary(adminAgent, `/admin/attendance/${staffOne._id}/export.pdf?month=2026-10`).expect(200);
  assert.equal(empPdf.headers['content-type'], 'application/pdf');
  assert.match(empPdf.body.toString('latin1'), /Riya Sharma/);

  // Staff self-export works for own attendance & rejects invalid reversed date ranges cleanly.
  const staffAgent = request.agent(app);
  await login(staffAgent, staffOne.email).then((r) => assert.equal(r.status, 303));
  const ownXlsx = await fetchBinary(staffAgent, '/staff/attendance/export.xlsx?month=2026-10').expect(200);
  assert.match(ownXlsx.headers['content-type'], /spreadsheetml\.sheet/);
  const ownPdf = await fetchBinary(staffAgent, '/staff/attendance/export.pdf?from=2026-10-05&to=2026-10-05').expect(200);
  assert.equal(ownPdf.headers['content-type'], 'application/pdf');

  await adminAgent.get('/admin/attendance/export.xlsx?from=2026-10-10&to=2026-10-05').expect(400);
});

test('batched streaming import handles 600 rows across batches with zero data loss and unique sequential references', async (t) => {
  const actor = await testUser('batch-import-staff@example.com', 'admin');
  const tag = `BI${Date.now()}`;
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'tenderImportFiles' });
  const createdIds = [];
  const abortController = new AbortController();

  t.after(async () => {
    abortController.abort();
    await ImportRow.deleteMany({ run: { $in: createdIds } });
    await ImportRun.deleteMany({ _id: { $in: createdIds } });
    await Tender.deleteMany({ $or: [{ authority: { $regex: `^${tag}-` } }, { title: { $regex: `^${tag} ` } }] });
    await Audit.deleteMany({ actor: actor._id, action: 'import.complete' });
    await User.deleteOne({ _id: actor._id });
  });

  // 1. Verify allocateTenderReferences produces strictly sequential unique public references in one atomic step.
  const refs = await mongoose.connection.transaction((session) => allocateTenderReferences(5, session));
  assert.equal(refs.length, 5);
  assert.equal(new Set(refs.map((r) => r.publicReference)).size, 5);
  for (let i = 1; i < refs.length; i++) {
    assert.equal(refs[i].referenceSequence, refs[i - 1].referenceSequence + 1);
  }

  // 2. Seed 2 existing tenders for exact correction matches and 1 tender for possible-duplicate review.
  const [corrOne, corrTwo, possibleMatch] = await Tender.create([
    {
      title: `${tag} Existing One`,
      slug: `${tag.toLowerCase()}-existing-1`,
      authority: `${tag}-Auth-Corr`,
      reference: `${tag}/CORR/1`,
      referenceKey: `${tag}/CORR/1`.toLowerCase().replace(/[^a-z0-9]/g, ''),
      publicReference: `99-${tag}-001`,
      summary: 'Old summary 1',
      status: 'open',
      publication: 'draft',
    },
    {
      title: `${tag} Existing Two`,
      slug: `${tag.toLowerCase()}-existing-2`,
      authority: `${tag}-Auth-Corr`,
      reference: `${tag}/CORR/2`,
      referenceKey: `${tag}/CORR/2`.toLowerCase().replace(/[^a-z0-9]/g, ''),
      publicReference: `99-${tag}-002`,
      summary: 'Old summary 2',
      status: 'open',
      publication: 'draft',
    },
    {
      title: `${tag} Possible Dup Existing`,
      slug: `${tag.toLowerCase()}-possible-dup`,
      authority: `${tag}-Auth-Other`,
      reference: `${tag}/DUP/99`,
      referenceKey: `${tag}/DUP/99`.toLowerCase().replace(/[^a-z0-9]/g, ''),
      publicReference: `99-${tag}-003`,
      status: 'open',
      publication: 'draft',
    },
  ]);

  // 3. Build a 600-row CSV crossing previewBatchSize (500) and commitBatchSize (200).
  const csvLines = ['title,reference,authority,summary,status'];
  for (let i = 1; i <= 594; i++) {
    const ref = i % 2 === 0 ? `${tag}/NEW/${i}` : '';
    csvLines.push(`${tag} New Tender ${i},${ref},${tag}-Auth-${i % 10},Summary for tender ${i},open`);
  }
  csvLines.push(`${tag} Existing One,${tag}/CORR/1,${tag}-Auth-Corr,Updated summary 1,open`); // exact correction #1
  csvLines.push(`${tag} Existing Two,${tag}/CORR/2,${tag}-Auth-Corr,Updated summary 2,open`); // exact correction #2
  csvLines.push(`${tag} New Tender 2,${tag}/NEW/2,${tag}-Auth-2,Duplicate ref row,open`); // repeated identity in file
  csvLines.push(`${tag} New Tender 1,,${tag}-Auth-1,Duplicate title row,open`); // repeated identity in file
  csvLines.push(`${tag} Different Title,${tag}/DUP/99,${tag}-Auth-Different,Same ref diff auth,open`); // possible match (review)
  csvLines.push(`${tag} Missing Auth,${tag}/BAD/1,,Should reject,open`); // invalid row (rejected)
  assert.equal(csvLines.length - 1, 600);

  const fileId = new mongoose.Types.ObjectId();
  const upload = bucket.openUploadStreamWithId(fileId, 'batch-600.csv');
  await new Promise((resolve, reject) => {
    upload.once('finish', resolve);
    upload.once('error', reject);
    upload.end(Buffer.from(csvLines.join('\n'), 'utf8'));
  });
  const file = { id: fileId, originalname: 'batch-600.csv', committed: false };
  const run = await queueImport(actor._id, file, { importMaxRows: 10000, importMaxMb: 10 }, {
    ip: '203.0.113.55',
    get: (header) => (header.toLowerCase() === 'user-agent' ? 'BatchImportTest/1.0' : ''),
  });
  createdIds.push(run._id);

  const workerPromise = runImportWorker(abortController.signal);
  const waitForStatus = async (statuses) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const current = await ImportRun.findById(run._id).lean();
      if (statuses.includes(current?.status)) return current;
      if (current?.status === 'failed') throw new Error(`Import failed: ${current.error} (${current.failedPhase})`);
      await delay(50);
    }
    throw new Error(`Timed out waiting for import status: ${statuses.join(', ')}`);
  };

  const previewRun = await waitForStatus(['preview']);
  assert.equal(previewRun.totalRows, 600);
  assert.equal(previewRun.correctionCount, 2);

  await queueCommit(run._id, actor._id, [], { publish: true, applyAllCorrections: true });
  const completeRun = await waitForStatus(['complete']);
  abortController.abort();
  await workerPromise;

  assert.equal(completeRun.totalRows, 600);
  assert.equal(completeRun.createdRows, 594);
  assert.equal(completeRun.updatedRows, 2);

  const counts = await ImportRow.aggregate([
    { $match: { run: run._id } },
    { $group: { _id: '$outcome', count: { $sum: 1 } } },
  ]);
  const byOutcome = Object.fromEntries(counts.map((c) => [c._id, c.count]));
  assert.equal(byOutcome.created, 594);
  assert.equal(byOutcome.updated, 2);
  assert.equal(byOutcome.rejected, 3);
  assert.equal(byOutcome.review, 1);

  const createdTenders = await Tender.find({ title: { $regex: `^${tag} New Tender ` } }, 'publicReference referenceSequence').sort({ referenceSequence: 1 }).lean();
  assert.equal(createdTenders.length, 594);
  assert.equal(new Set(createdTenders.map((tDoc) => tDoc.publicReference)).size, 594);
  for (let i = 1; i < createdTenders.length; i++) {
    assert.equal(createdTenders[i].referenceSequence, createdTenders[i - 1].referenceSequence + 1);
  }

  const [updatedOne, updatedTwo, untouchedDup] = await Promise.all([
    Tender.findById(corrOne._id).lean(),
    Tender.findById(corrTwo._id).lean(),
    Tender.findById(possibleMatch._id).lean(),
  ]);
  assert.equal(updatedOne.summary, 'Updated summary 1');
  assert.equal(updatedTwo.summary, 'Updated summary 2');
  assert.equal(updatedOne.amendments.length, 1);
  assert.equal(updatedTwo.amendments.length, 1);
  assert.equal(untouchedDup.title, `${tag} Possible Dup Existing`);

  const auditEntry = await Audit.findOne({ actor: actor._id, action: 'import.complete', target: String(run._id) }).lean();
  assert.equal(auditEntry?.ip, '203.0.113.55');
});

test('production login and Google sign-in work behind an HTTPS proxy without explicit TRUST_PROXY_HOPS', async (t) => {
  const member = await testUser('proxy-login-test@example.org', 'user');
  t.after(async () => {
    await User.deleteOne({ _id: member._id });
    await Audit.deleteMany({ actor: member._id });
  });
  const config = loadConfig({
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://tenders.example.org',
    SESSION_SECRET: runtime.config.sessionSecret,
    MONGODB_URI: runtime.config.mongoUri,
    MONGODB_DB_NAME: runtime.config.database,
    BREVO_API_KEY: 'test-key',
    BREVO_SENDER_EMAIL: 'sender@example.org',
    GOOGLE_CLIENT_ID: 'test-google-client-id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'test-google-secret',
  });
  assert.equal(config.trustProxy, 0);
  const app = createApp(config, { store: new MemoryStore() });
  const client = request(app);

  // Plain HTTP behind proxy must still refuse to issue a Secure production session cookie.
  const insecurePage = await client.get('/login').set('X-Forwarded-Proto', 'http').expect(200);
  assert.equal((insecurePage.headers['set-cookie'] || []).length, 0);

  // HTTPS behind proxy must issue a Secure session cookie and accept both email login and Google POST without 403.
  const loginPage = await client.get('/login').set('X-Forwarded-Proto', 'https').set('X-Forwarded-For', '203.0.113.77').expect(200);
  const setCookies = loginPage.headers['set-cookie'] || [];
  assert.ok(setCookies.length > 0, 'Expected session cookie on HTTPS login page');
  assert.match(setCookies[0], /; Secure/);
  const cookie = setCookies[0].split(';')[0];
  const csrf = csrfToken(loginPage.text);

  const googleStart = await client.post('/auth/google')
    .set('X-Forwarded-Proto', 'https')
    .set('X-Forwarded-For', '203.0.113.77')
    .set('Cookie', cookie)
    .type('form')
    .send({ _csrf: csrf })
    .expect(303);
  assert.match(googleStart.headers.location || '', /^https:\/\/accounts\.google\.com\//);

  const passwordLogin = await client.post('/login')
    .set('X-Forwarded-Proto', 'https')
    .set('X-Forwarded-For', '203.0.113.77')
    .set('Cookie', cookie)
    .type('form')
    .send({ _csrf: csrf, email: member.email, password })
    .expect(303);
  assert.equal(passwordLogin.headers.location, '/account');

  const loginAudit = await Audit.findOne({ actor: member._id, action: 'auth.login' }).lean();
  assert.equal(loginAudit?.ip, '203.0.113.77');
});

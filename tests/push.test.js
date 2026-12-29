import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import sharp from 'sharp';
import * as webpush from 'web-push';
import { createApp } from '../src/app.js';
import { PushCampaign, PushSettings, PushSubscription, Tender } from '../src/db.js';
import { ensurePushIndexes, parseSubscription, processPushCampaign, pushPath, scanAutomatic, validPushEndpoint } from '../src/push.js';
import { csrfToken, password, testDatabase, testUser } from './harness.js';

test('push endpoints and destinations reject unsafe values', () => {
  assert.equal(validPushEndpoint('https://fcm.googleapis.com/fcm/send/example'), true);
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x']) {
    assert.equal(validPushEndpoint(endpoint), false);
  }
  assert.equal(pushPath('/tenders?q=water'), '/tenders?q=water');
  for (const path of ['//evil.test', '/admin/settings', '/x/../admin', '/\\\\evil.test']) assert.equal(pushPath(path), null);
  assert.equal(parseSubscription('{}'), null);
});

test('new public tenders produce one alert per scan window', async () => {
  const { shutdown } = await testDatabase();
  try {
    const start = new Date(Date.now() - 60000);
    await PushSubscription.create({ _id: 'test-device', endpoint: 'https://fcm.googleapis.com/fcm/send/test-device',
      keys: { p256dh: 'test', auth: 'test' }, active: true });
    await PushSettings.create({ _id: 'website', newTenders: true, scanSince: start, newCursorAt: start });
    await Tender.insertMany(Array.from({ length: 100 }, (_, i) => ({
      title: 'Tender ' + i, slug: 'tender-' + i, publication: 'published', visibility: 'public',
      status: 'open', publishedAt: new Date(+start + 1000 + i),
    })));
    await Promise.all([scanAutomatic(), scanAutomatic()]);
    const alerts = await PushCampaign.find({ kind: 'new-tender' }).lean();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].message, '100 new tenders have been published.');
    assert.equal(alerts[0].url, '/tenders/tender-99');
    await scanAutomatic();
    assert.equal(await PushCampaign.countDocuments({ kind: 'new-tender' }), 1);
    await Tender.create({ title: 'Next tender', slug: 'next-tender', publication: 'published',
      visibility: 'public', status: 'open', publishedAt: new Date() });
    await scanAutomatic();
    assert.equal(await PushCampaign.countDocuments({ kind: 'new-tender' }), 2);
    assert.ok(await PushCampaign.exists({ url: '/tenders/next-tender', message: 'A new tender has been published.' }));
    // A transaction can commit after a scan with an earlier publication time.
    await Tender.create({ title: 'Late commit', slug: 'late-commit', publication: 'published',
      visibility: 'public', status: 'unknown', publishedAt: new Date(+start + 500) });
    await scanAutomatic();
    assert.ok(await PushCampaign.exists({ url: '/tenders/late-commit', kind: 'new-tender' }));
    await PushSettings.updateOne({ _id: 'website' }, { $set: { closingSoon: true } });
    await Tender.insertMany([0, 1, 2].map(i => ({
      title: 'Closing ' + i, slug: 'closing-' + i, publication: 'published', status: 'unknown',
      publishedAt: new Date(), closingDate: new Date(Date.now() + 3600000 + i * 1000).toISOString(),
    })));
    await Promise.all([scanAutomatic(), scanAutomatic()]);
    assert.equal(await PushCampaign.countDocuments({ kind: 'closing-soon', sourceKey: /^closing-digest:/ }), 1);
    assert.ok(await PushCampaign.exists({ kind: 'closing-soon', message: '3 tenders close within 24 hours.' }));
    await scanAutomatic();
    assert.equal(await PushCampaign.countDocuments({ kind: 'closing-soon', sourceKey: /^closing-digest:/ }), 1);
    // Simulate closingDigestDay being cleared/reset after today's digest was already archived: must not throw E11000.
    await PushSettings.updateOne({ _id: 'website' }, { $unset: { closingDigestDay: '' } });
    await Tender.create({
      title: 'Closing late same day', slug: 'closing-late-same-day', publication: 'published', status: 'open',
      publishedAt: new Date(), closingDate: new Date(Date.now() + 3600000).toISOString(),
    });
    await scanAutomatic();
    assert.equal(await PushCampaign.countDocuments({ kind: 'closing-soon', sourceKey: /^closing-digest:/ }), 1);
    const syncedSettings = await PushSettings.findById('website').lean();
    assert.equal(syncedSettings.closingDigestDay, new Date(Date.now() + 19800000).toISOString().slice(0, 10));
    const delivered = [];
    while (await processPushCampaign({ push: {} }, async (_sub, payload) => delivered.push(JSON.parse(payload)))) {
      // Drain the test queue.
    }
    assert.equal(delivered.filter(item => item.title === 'Tenders closing soon').length, 1);
    assert.ok(delivered.some(item => item.url === '/tenders/late-commit'));
    await PushCampaign.create([0, 1, 2].map(i => ({
      sourceKey: 'new:legacy-' + i, kind: 'new-tender', title: 'Old alert', message: 'Tender',
      url: '/tenders/legacy-' + i, sendAt: new Date(), status: 'queued',
    })));
    await scanAutomatic();
    assert.equal(await PushCampaign.countDocuments({ sourceKey: /^new:legacy-/, status: 'archived' }), 3);
    assert.ok(await PushCampaign.exists({ sourceKey: /^new-batch:legacy:/, message: '3 new tenders have been published.' }));
  } finally { await shutdown(); }
});

test('guest subscription, super admin queue and worker processing', async () => {
  const { config, shutdown } = await testDatabase();
  const keys = webpush.generateVAPIDKeys();
  const push = { ...keys, subject: 'mailto:push@example.org' };
  try {
    await ensurePushIndexes({ push });
    const app = createApp({ ...config, push, pushPublicOrigin: 'https://goldentender.in' });
    const guest = request.agent(app);
    const home = await guest.get('/').expect(200);
    assert.doesNotMatch(home.text, /data-push-banner/);
    assert.match(home.text, /href="\/notifications"/);
    const settings = await guest.get('/notifications').expect(200);
    assert.match(settings.text, /data-push-account-enable/);
    assert.doesNotMatch(settings.text, /data-push-banner/);
    const csrf = csrfToken(home.text);
    const ecdh = createECDH('prime256v1');
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device',
      keys: { p256dh: ecdh.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
    await guest.post('/api/push/subscribe').type('form').send({ _csrf: csrf, subscription: JSON.stringify(sub) }).expect(200);
    assert.equal(await PushSubscription.countDocuments(), 1);
    await guest.post('/api/push/subscribe').type('form').send({ _csrf: csrf, subscription: JSON.stringify(sub) }).expect(200);
    assert.equal(await PushCampaign.countDocuments({ kind: 'welcome' }), 1);
    const welcome = await PushCampaign.findOne({ kind: 'welcome' }).lean();
    assert.equal(welcome.title, 'Welcome to Golden Tender!');
    assert.equal(welcome.url, '/tenders');
    const welcomeDelivered = [];
    while (await processPushCampaign({ push }, async (_sub, payload) => welcomeDelivered.push(JSON.parse(payload)))) {
      // Drain the welcome notification.
    }
    assert.equal(welcomeDelivered.length, 1);
    assert.equal(welcomeDelivered[0].title, welcome.title);
    await guest.get('/admin/push').expect(302);
    const owner = await testUser('push-owner@example.org', 'superadmin');
    const admin = request.agent(app);
    const login = await admin.get('/login');
    await admin.post('/login').type('form').send({ _csrf: csrfToken(login.text), email: owner.email, password }).expect(303);
    for (const group of ['administrators', 'employees', 'clients']) {
      const management = await admin.get('/admin/manage/' + group).expect(200);
      assert.match(management.text, /Total accounts/);
      assert.match(management.text, /Detailed filters/);
    }
    const staff = await testUser('push-staff@example.org', 'staff');
    const staffAgent = request.agent(app);
    const staffLogin = await staffAgent.get('/login');
    await staffAgent.post('/login').type('form').send({ _csrf: csrfToken(staffLogin.text), email: staff.email, password }).expect(303);
    await staffAgent.get('/admin/manage/clients').expect(403);
    const page = await admin.get('/admin/push').expect(200);
    await admin.post('/admin/push/welcome').type('form').send({
      _csrf: csrfToken(page.text), enabled: 'yes', title: 'Hello bidder', message: 'Explore opportunities', url: '/tenders',
    }).expect(303);
    assert.equal((await PushSettings.findById('website').lean()).welcomeTitle, 'Hello bidder');
    const invalid = await admin.post('/admin/push/send').type('form').send({
      _csrf: csrfToken(page.text), title: 'Keep this title', message: 'Keep this message', url: 'https://example.org', mode: 'broadcast',
    }).expect(422);
    assert.match(invalid.text, /full URL on this website/);
    assert.match(invalid.text, /Keep this title/);
    assert.match(invalid.text, /Keep this message/);
    await admin.post('/admin/push/send').type('form').send({
      _csrf: csrfToken(page.text), title: 'Tender alert', message: 'New opportunity', url: 'https://www.goldentender.in/tenders', mode: 'broadcast',
    }).expect(303);
    let sent = 0;
    const send = async (subscription, payload, options) => {
      const notification = JSON.parse(payload);
      assert.ok(notification.title && notification.body);
      const request = webpush.generateRequestDetails(subscription, payload, options);
      assert.ok(request.body && request.headers.Authorization);
      sent++;
    };
    assert.equal(await processPushCampaign({ push }, send), true);
    assert.equal(await processPushCampaign({ push }, send), true);
    assert.equal(sent, 1);
    assert.equal(await PushCampaign.countDocuments(), 0, 'Finished broadcasts are removed.');
    await admin.post('/admin/push/send').type('form').send({
      _csrf: csrfToken(page.text), title: 'Test alert', message: 'Device test', url: '/tenders', mode: 'test', endpoint: sub.endpoint,
    }).expect(303);
    assert.equal(await processPushCampaign({ push }, send), true);
    assert.equal(await processPushCampaign({ push }, send), true);
    assert.equal(sent, 2);
    await admin.post('/admin/push/send').type('form').send({
      _csrf: csrfToken(page.text), title: 'Scheduled alert', message: 'Later', url: '/tenders', mode: 'broadcast',
      sendAt: '2099-01-01T12:00',
    }).expect(303);
    assert.equal(await processPushCampaign({ push }, send), false);
    await guest.post('/api/push/unsubscribe').type('form').send({ _csrf: csrf, endpoint: sub.endpoint }).expect(200);
    assert.equal(await PushSubscription.countDocuments(), 0);
    const empty = await admin.post('/admin/push/send').type('form').send({
      _csrf: csrfToken(page.text), title: 'Alert', message: 'Message', url: '/tenders', mode: 'broadcast',
    }).expect(422);
    assert.match(empty.text, /No devices have enabled notifications yet/);
    await PushCampaign.create([
      { sourceKey: 'legacy-broadcast', title: 'Old message', message: 'Old text', status: 'completed', sendAt: new Date() },
      { sourceKey: 'closing:legacy', kind: 'closing-soon', title: 'Old alert', message: 'Old text', status: 'completed', sendAt: new Date() },
      { sourceKey: 'scheduled', title: 'Later', message: 'Later text', status: 'queued', sendAt: new Date(Date.now() + 60000) },
    ]);
    await admin.post('/admin/push/history/clear').type('form').send({ _csrf: csrfToken(page.text) }).expect(303);
    assert.equal(await PushCampaign.countDocuments({ sourceKey: 'legacy-broadcast' }), 0);
    const marker = await PushCampaign.findOne({ sourceKey: 'closing:legacy' }).lean();
    assert.equal(marker.status, 'archived');
    assert.equal(marker.message, undefined);
    assert.equal(await PushCampaign.countDocuments({ sourceKey: 'scheduled' }), 1);
    await admin.post('/admin/push/settings').type('form').send({ _csrf: csrfToken(page.text) }).expect(303);
    assert.doesNotMatch((await guest.get('/').expect(200)).text, /data-push-banner/);
    const icon = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#ff9900' } }).png().toBuffer();
    await admin.post('/admin/push/icon').field('_csrf', csrfToken(page.text)).attach('icon', icon, 'icon.png').expect(303);
    const preview = await guest.get('/push-icon.png').expect(200).expect('Content-Type', /image\/png/);
    assert.equal((await sharp(preview.body).metadata()).width, 192);
    const iconSettings = await PushSettings.findById('website').lean();
    const manifest = await guest.get('/manifest.webmanifest').expect(200);
    const manifestData = typeof manifest.text === 'string' ? JSON.parse(manifest.text) : manifest.body;
    assert.equal(manifestData.icons[0].src, `/push-icon.png?v=${iconSettings.iconVersion}&size=192`);
    const largeIcon = await guest.get(manifestData.icons[1].src).expect(200);
    assert.equal((await sharp(largeIcon.body).metadata()).width, 512);
    await guest.post('/api/push/subscribe').type('form').send({ _csrf: csrf, subscription: JSON.stringify(sub) }).expect(200);
    assert.equal((await PushCampaign.findOne({ kind: 'welcome' }).lean()).title, 'Hello bidder');
    while (await processPushCampaign({ push }, async () => {})) {
      // Drain the new subscription's welcome notification.
    }
    await PushCampaign.create({ sourceKey: 'icon-check', title: 'Icon test', message: 'Test', status: 'queued', sendAt: new Date() });
    let iconSent = false;
    await processPushCampaign({ push }, async (_sub, payload) => {
      assert.equal(JSON.parse(payload).icon, '/push-icon.png?v=' + iconSettings.iconVersion);
      iconSent = true;
    });
    assert.equal(iconSent, true);
    await processPushCampaign({ push }, async () => {});
    await admin.post('/admin/push/icon/reset').type('form').send({ _csrf: csrfToken(page.text) }).expect(303);
    const defaultIcon = await guest.get('/push-icon.png').expect(200);
    assert.equal((await sharp(defaultIcon.body).metadata()).width, 192);
  } finally {
    await shutdown();
  }
});

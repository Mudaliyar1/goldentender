import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import * as webpush from 'web-push';
import { createApp } from '../src/app.js';
import { PushCampaign, PushSubscription } from '../src/db.js';
import { ensurePushIndexes, parseSubscription, processPushCampaign, pushPath, validPushEndpoint } from '../src/push.js';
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

test('guest subscription, super admin queue and worker processing', async () => {
  const { config, shutdown } = await testDatabase();
  const keys = webpush.generateVAPIDKeys();
  const push = { ...keys, subject: 'mailto:push@example.org' };
  try {
    await ensurePushIndexes({ push });
    const app = createApp({ ...config, push, pushPublicOrigin: 'https://goldentender.in' });
    const guest = request.agent(app);
    const home = await guest.get('/').expect(200);
    assert.match(home.text, /data-push-banner/);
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
    await guest.get('/admin/push').expect(302);
    const owner = await testUser('push-owner@example.org', 'superadmin');
    const admin = request.agent(app);
    const login = await admin.get('/login');
    await admin.post('/login').type('form').send({ _csrf: csrfToken(login.text), email: owner.email, password }).expect(303);
    const page = await admin.get('/admin/push').expect(200);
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
    assert.equal((await PushCampaign.findOne().lean()).status, 'completed');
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
  } finally {
    await shutdown();
  }
});

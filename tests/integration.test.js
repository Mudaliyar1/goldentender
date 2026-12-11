import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { MemoryStore } from 'express-session';
import { Secret, TOTP } from 'otpauth';
import { createApp } from '../src/app.js';
import { Attachment, Audit, Enquiry, ImportRun, Job, SavedTender, Tender, User } from '../src/db.js';
import { findAlertMatches, processMail } from '../src/mail.js';
import { csrfToken, password, testDatabase, testUser } from './harness.js';

let runtime;
before(async () => { runtime = await testDatabase(); });
after(async () => { await runtime?.shutdown(); });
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
  const adminUser = await testUser('operator@example.org', 'operator');
  await testUser('support@example.org', 'support');
  const support = request.agent(runtime.app);
  await login(support, 'support@example.org').then((response) => assert.equal(response.status, 303));
  await support.get('/admin/enquiries').expect(200);
  await support.get('/admin/tenders').expect(403);
  await request(runtime.app).get('/admin/tenders').expect(302);

  const staff = request.agent(runtime.app);
  await login(staff, adminUser.email).then((response) => assert.equal(response.status, 303));
  await staff.get('/admin/tenders/new').expect(200);
  const preview = await importFile(staff, 'new-tender.csv');
  await staff.get(preview).expect(200).expect(/District library retrofit/);
  await post(staff, preview, preview + '/commit', {});
  await post(staff, preview, preview + '/commit', {});
  const draft = await Tender.findOne({ reference: 'GT-IMPORT-001' }).lean();
  assert.ok(draft);
  assert.equal(await Tender.countDocuments({ reference: draft.reference }), 1);
  const noticePath = '/tenders/' + draft.slug;
  await request(runtime.app).get(noticePath).expect(404);
  await request(runtime.app).get('/tenders?q=GT-IMPORT-001').expect(200).expect(/No tenders found/);

  const staffPath = '/admin/tenders/' + draft._id;
  await post(staff, staffPath, staffPath + '/publication', { action: 'publish' });
  const published = await request(runtime.app).get(noticePath).expect(200).expect(/View official notice/);
  assert.doesNotMatch(published.text, /Private provenance/);
  assert.match(published.headers['content-security-policy'], /object-src 'none'/);
  await request(runtime.app).get('/tenders?q=GT-IMPORT-001&state=Maharashtra').expect(200).expect(/District library retrofit/);

  const correction = await importFile(staff, 'correction.csv');
  await staff.get(correction).expect(200).expect(/Apply correction/);
  await post(staff, correction, correction + '/commit', { correction: 2 });
  await request(runtime.app).get(noticePath).expect(200).expect(/revised date/).expect(/Source correction/);
  const corrected = await Tender.findById(draft._id).lean();
  assert.equal(corrected.publication, 'published');
  assert.equal(corrected.closingDate, '2099-02-01');
  assert.equal(corrected.state, 'Maharashtra');
  assert.equal(corrected.status, 'open');
  assert.equal(await ImportRun.countDocuments({ status: 'complete' }), 2);
  assert.equal(await Audit.countDocuments({ actor: adminUser._id, action: 'import.complete' }), 2);

  const searchApp = createApp({ ...runtime.config, searchMode: 'text', indexing: true }, { store: new MemoryStore() });
  await request(searchApp).get('/tenders?q=gtimport001&sort=closing-soon').expect(200).expect(/revised date/);
  await request(searchApp).get('/sitemaps/1.xml').expect(200).expect(new RegExp(draft.slug));
  await Tender.updateOne({ _id: draft._id }, { $set: { visibility: 'restricted' } });
  await request(searchApp).get(noticePath).expect(404);
  await request(searchApp).get('/tenders?q=gtimport001').expect(200).expect(/No tenders found/);
  const sitemap = await request(searchApp).get('/sitemaps/1.xml').expect(200);
  assert.doesNotMatch(sitemap.text, new RegExp(draft.slug));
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
  await Attachment.updateOne({ _id: attachment._id }, { scan: 'clean' });
  await staff.get(adminDocument).expect(200).expect('Content-Type', /application\/pdf/);
  await request(runtime.app).get(publicDocument).expect(404);
  await post(staff, staffPath, adminDocument, { action: 'release' });
  await request(runtime.app).get(publicDocument).expect(200).expect('Content-Disposition', /^attachment/);
  await Tender.updateOne({ _id: draft._id }, { visibility: 'restricted' });
  await request(runtime.app).get(publicDocument).expect(404);
  await Tender.updateOne({ _id: draft._id }, { visibility: 'public' });
});

test('account tokens expire and are single-use, saves are owned, and alert retries deduplicate', async () => {
  const userEmail = 'reader@example.org';
  const reader = request.agent(runtime.app);
  const registered = await reader.get('/register').expect(200);
  await reader.post('/register').type('form').send({ name: 'No CSRF', email: userEmail, password }).expect(403);
  await reader.post('/register').type('form').send({ _csrf: csrfToken(registered.text), name: 'Reader', email: userEmail, password })
    .expect(200).expect(/Check your email/);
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

test('production staff sessions require authenticator enrollment before privileged access', async () => {
  const employee = await testUser('mfa-staff@example.org', 'admin');
  const production = request(createApp({ ...runtime.config, origin: 'https://example.org', production: true, trustProxy: 1 },
    { store: new MemoryStore() }));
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
  assert.doesNotMatch(dashboard.text, new RegExp(secret));
  const stored = await User.findById(employee._id).select('+mfaSecret').lean();
  assert.ok(stored.mfaSecret);
  assert.notEqual(stored.mfaSecret, secret);
});

test('Google sign-in creates accounts, rejects replay and links existing accounts through settings', async () => {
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
  const app = createApp({ ...runtime.config, googleClientId: 'workflow.apps.googleusercontent.com', googleClientSecret: 'private-test-secret' },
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
  const register = await google.get('/register').expect(200).expect(/Continue with Google/);
  assert.doesNotMatch(register.text, /private-test-secret/);
  await google.post('/auth/google').type('form').send({}).expect(403);
  const consent = await begin(google, '/register');
  claims.set('create-google', { sub: 'google-first', nonce: consent.searchParams.get('nonce'), name: 'Google reader',
    email: 'new-google@example.org', email_verified: true });
  await google.get('/auth/google/callback').query({ code: 'create-google', state: 'wrong' }).expect(400);
  assert.equal(exchanges.length, 0);
  await done(google, consent, 'create-google', 303).expect('Location', '/account');
  assert.equal(exchanges[0].codeVerifier.length, 43);
  assert.equal(exchanges[0].redirect_uri, runtime.config.origin + '/auth/google/callback');
  await google.get('/account').expect(200).expect(/Google account connected/);
  await done(google, consent, 'create-google', 400);
  const created = await User.findOne({ email: 'new-google@example.org' }).select('+passwordHash +googleSubject').lean();
  assert.ok(created.verifiedAt);
  assert.equal(created.passwordHash, undefined);
  assert.equal(created.googleSubject, 'google-first');

  const existing = await testUser('existing-google@example.org');
  const legacy = request.agent(app);
  const blocked = await begin(legacy, '/login');
  claims.set('blocked-google', { sub: 'google-existing', nonce: blocked.searchParams.get('nonce'),
    email: existing.email, email_verified: true });
  await done(legacy, blocked, 'blocked-google', 409);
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
});

test('each staff role enters its private workspace and dashboard access is enforced', async () => {
  const superAdmin = await testUser('workspace-root@example.org', 'superadmin');
  const admin = await testUser('workspace-admin@example.org', 'admin');
  const operator = await testUser('workspace-operator@example.org', 'operator');
  const support = await testUser('workspace-support@example.org', 'support');
  const customer = await testUser('workspace-member@example.org');
  await Enquiry.create({ assignedTo: support._id, status: 'in-progress', name: 'Visible support assignment', kind: 'contact',
    message: 'Private enquiry body excluded from the dashboard' });
  const app = createApp(runtime.config, { store: new MemoryStore() });
  const elite = request.agent(app);
  const manager = request.agent(app);
  const operations = request.agent(app);
  const help = request.agent(app);
  const member = request.agent(app);

  assert.equal((await login(elite, superAdmin.email)).headers.location, '/super-admin');
  assert.equal((await login(manager, admin.email)).headers.location, '/admin');
  assert.equal((await login(operations, operator.email)).headers.location, '/staff');
  assert.equal((await login(help, support.email)).headers.location, '/staff');
  assert.equal((await login(member, customer.email)).headers.location, '/account');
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
    operations.get('/staff').expect(200).expect(/Tender operator dashboard/).expect(/Your recent imports/),
    help.get('/staff').expect(200).expect(/Support staff dashboard/).expect(/Visible support assignment/),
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
  await post(elite, '/admin/accounts', `/admin/accounts/${customer._id}/role`, { role: 'operator', group: 'staff' })
    .then((response) => assert.equal(response.headers.location, '/admin/team'));
  await member.get('/staff').expect(302).expect('Location', '/login');
  assert.equal((await login(member, customer.email)).headers.location, '/staff');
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
  assert.match(staffOptions.text, /option value="operator"/);
  assert.doesNotMatch(staffOptions.text, /option value="superadmin"|option value="admin"/);
  await create(manager, 'admin', 'blocked-admin@example.org', 403);
  await create(manager, 'superadmin', 'blocked-super@example.org', 403);
  const invited = await create(manager, 'support', 'test-staff@example.org', 201);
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
  await post(manager, '/admin/team', `/admin/accounts/${staffId}/role`, { role: 'operator', group: 'staff' });
  await employee.get('/staff').expect(302);
  assert.equal((await login(employee, 'test-staff@example.org')).headers.location, '/staff');
  await employee.get('/staff').expect(200).expect(/Tender operator dashboard/);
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

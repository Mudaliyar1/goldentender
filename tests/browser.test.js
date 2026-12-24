import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { Attachment, AttendancePolicy, AttendanceSession, Content, Tender } from '../src/db.js';
import { migrateTenderReferences } from '../src/tender-references.js';
import { createApp } from '../src/app.js';
import { demoData } from '../scripts/demo-data.js';
import { csrfToken, password, testDatabase, testUser } from './harness.js';
import { createECDH, randomBytes } from 'node:crypto';
import * as webpush from 'web-push';
import { PushSubscription } from '../src/db.js';

test('public navigation stays on one row or uses the compact menu', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    const admin = await testUser('navbar-admin@example.org', 'superadmin');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    const context = await browser.newContext();
    const login = await context.request.get(origin + '/login');
    assert.equal((await context.request.post(origin + '/login', {
      maxRedirects: 0, form: { _csrf: csrfToken(await login.text()), email: admin.email, password },
    })).status(), 303);
    const page = await context.newPage();
    for (const width of [1920, 1536, 1280, 1024, 768, 390]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(origin);
      const layout = await page.evaluate(() => {
        const nav = document.querySelector('.desktop-nav');
        const actions = document.querySelector('.desktop-actions');
        const visible = window.getComputedStyle(nav).display !== 'none';
        const rows = visible ? [...nav.children, ...actions.querySelectorAll('a')]
          .map(item => { const rect = item.getBoundingClientRect(); return rect.top + rect.height / 2; }) : [];
        return { visible, rows, overflow: document.documentElement.scrollWidth > window.innerWidth };
      });
      assert.equal(layout.overflow, false, `horizontal overflow at ${width}`);
      if (layout.visible) {
        assert.ok(Math.max(...layout.rows) - Math.min(...layout.rows) < 4, `header wraps at ${width}`);
        await page.locator('.desktop-actions').getByRole('link', { name: 'Notifications' }).waitFor();
      } else {
        await page.locator('.mobile-nav > summary').click();
        await page.locator('.mobile-nav').getByRole('link', { name: 'Notifications' }).waitFor();
      }
    }
    await context.close();
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('push opt-in waits for an activated service worker', async () => {
  const { config, shutdown } = await testDatabase();
  let browser, server;
  try {
    const push = { ...webpush.generateVAPIDKeys(), subject: 'https://goldentender.in' };
    const app = createApp({ ...config, push });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    const context = await browser.newContext({ permissions: ['notifications'] });
    const page = await context.newPage();
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/browser-test',
      keys: { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
    // Exercise real service-worker activation while substituting the external push service.
    await page.addInitScript(({ sub }) => {
      const makeSubscription = () => ({
        endpoint: sub.endpoint, toJSON: () => sub,
        unsubscribe: async () => { window.sessionStorage.removeItem('test-push-sub'); return true; },
      });
      window.PushManager.prototype.getSubscription = async () =>
        window.sessionStorage.getItem('test-push-sub') ? makeSubscription() : null;
      window.PushManager.prototype.subscribe = async () => {
        const reg = await window.navigator.serviceWorker.getRegistration('/');
        if (reg?.active?.state !== 'activated') throw new Error('No active Service Worker');
        window.sessionStorage.setItem('test-push-sub', '1');
        return makeSubscription();
      };
    }, { sub });
    await page.goto(origin);
    for (const width of [320, 375, 640]) {
      await page.setViewportSize({ width, height: 800 });
      const banner = page.locator('[data-push-banner]');
      await banner.waitFor();
      const bounds = await banner.locator('.push-banner-inner').boundingBox();
      const close = await banner.getByRole('button', { name: 'Close notification banner' }).boundingBox();
      const enable = await banner.getByRole('button', { name: 'Enable', exact: true }).boundingBox();
      assert.ok(bounds && close && enable && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
      assert.ok(close.x + close.width <= bounds.x + bounds.width + 1);
      assert.ok(enable.x + enable.width <= bounds.x + bounds.width + 1);
    }
    await page.locator('[data-push-banner]').getByRole('button', { name: 'Enable', exact: true }).click();
    await page.locator('[data-push-banner]').waitFor({ state: 'hidden' });
    assert.equal(await PushSubscription.countDocuments(), 1);
    assert.equal(await page.evaluate(async () => (await window.navigator.serviceWorker.getRegistration('/'))?.active?.state), 'activated');
    await page.goto(origin + '/notifications');
    await page.getByRole('button', { name: 'Disable notifications' }).click();
    await page.getByText('Notifications are disabled on this device.').waitFor();
    assert.equal(await PushSubscription.countDocuments(), 0);
    const user = await testUser('push-browser@example.org');
    const login = await context.request.get(origin + '/login');
    assert.equal((await context.request.post(origin + '/login', {
      maxRedirects: 0, form: { _csrf: csrfToken(await login.text()), email: user.email, password },
    })).status(), 303);
    await page.goto(origin + '/account');
    const account = page.locator('[data-push-account]');
    await account.getByRole('button', { name: 'Enable notifications' }).click();
    await account.getByRole('button', { name: 'Disable notifications' }).click();
    await account.getByRole('button', { name: 'Enable notifications' }).waitFor();
    assert.equal(await PushSubscription.countDocuments(), 0);
    await context.close();
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('responsive layout across screen widths', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    const notices = await Tender.insertMany(demoData());
    await migrateTenderReferences();
    const owner = await testUser('responsive-owner@example.org', 'superadmin');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    const page = await browser.newPage();
    const widths = [320, 375, 480, 640, 768, 900, 1024, 1120, 1244, 1366, 1440, 1920];
    const checkPage = async (path) => {
      const response = await page.goto(origin + path);
      assert.ok(response && response.status() < 400, `${path} returned ${response?.status()}`);
      const dimensions = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        page: document.documentElement.scrollWidth,
      }));
      assert.ok(dimensions.page <= dimensions.viewport, `${path} at ${dimensions.viewport}px overflows to ${dimensions.page}px`);
    };
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of ['/', '/tenders', '/tenders/demo-notice-1', '/services', '/pricing', '/about', '/help', '/contact', '/callback', '/login']) {
        await checkPage(path);
      }
    }
    const context = page.context();
    const login = await context.request.get(origin + '/login');
    assert.equal((await context.request.post(origin + '/login', {
      maxRedirects: 0, form: { email: owner.email, password, _csrf: csrfToken(await login.text()) },
    })).status(), 303);
    for (const width of [320, 768, 1244, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await checkPage(`/admin/tenders/${notices[0]._id}?view=details`);
      await page.getByRole('heading', { name: 'Notice information' }).waitFor();
      await page.getByRole('link', { name: 'Edit tender' }).waitFor();
    }
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of ['/super-admin', '/admin/tenders', '/admin/storage', '/admin/settings?tab=gradients', '/account?tab=settings']) {
        await checkPage(path);
      }
    }
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('public gradient surfaces render without horizontal overflow on desktop, tablet and mobile', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    await Content.updateOne({ slug: 'homepage-testimonials' }, { $set: { title: 'Test testimonials', body: 'Test Fixture | Fixture Company\nTest-only quote for a responsive card layout.', publishedAt: new Date() } }, { upsert: true });
    await Tender.insertMany(demoData());
    await migrateTenderReferences();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    const pages = [
      ['/', ['.home-hero', '.home-stats-card', '.tender-card', '.tender-card-content', '.home-testimonial', '.home-directory', '.home-step-card', '.home-support']],
      ['/tenders', ['.search-heading', '.tender-card', '.tender-card-content']],
      ['/tenders/demo-notice-1', ['.notice-header', '.notice-summary-strip', '.notice-sidebar']],
      ['/services', ['.services-hero', '.service-card']],
      ['/pricing', ['.pricing-hero', '.pricing-card']],
      ['/about', ['.about-hero', '.about-mission-card']],
      ['/help', ['.help-hero', '.help-support']],
      ['/contact', ['.contact-hero', '.contact-form-card']],
      ['/callback', ['.contact-hero', '.contact-form-card']],
      ['/login', ['.auth-intro', '.form-page']],
    ];
    const page = await browser.newPage();
    for (const width of [1280, 768, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [path, selectors] of pages) {
        await page.goto(origin + path);
        for (const selector of selectors) {
          const background = await page.locator(selector).first().evaluate(element => window.getComputedStyle(element).backgroundImage);
          assert.match(background, /(?:linear|radial)-gradient\(/, `${path} ${selector} at ${width}px`);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `${path} at ${width}px`);
      }
    }
    const owner = await testUser('gradient-owner@example.org', 'superadmin');
    const context = page.context();
    const loginPage = await context.request.get(origin + '/login');
    assert.equal((await context.request.post(origin + '/login', { maxRedirects: 0, form: { email: owner.email, password, _csrf: csrfToken(await loginPage.text()) } })).status(), 303);
    const settings = origin + '/admin/settings?tab=gradients';
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(settings);
    await page.getByRole('heading', { name: 'Website gradients' }).waitFor();
    const editor = page.locator('[data-gradient-editor]');
    const homeHero = editor.locator('[data-gradient-card="home-hero"]');
    await homeHero.locator('[data-gradient-color="start"]').fill('#E1EBF9');
    await homeHero.locator('[data-gradient-color="end"]').fill('#FFFFFF');
    await homeHero.locator('[data-gradient-angle]').evaluate(element => { element.value = '45'; element.dispatchEvent(new window.Event('input', { bubbles: true })); });
    const preview = homeHero.locator('.gradient-live-preview');
    assert.match(await preview.evaluate(element => window.getComputedStyle(element).backgroundImage), /45deg, rgb\(225, 235, 249\)/);
    const testimonial = editor.locator('[data-gradient-card="testimonial"]');
    await testimonial.locator('summary').click();
    await testimonial.locator('[data-gradient-type]').selectOption('radial');
    const pricing = editor.locator('[data-gradient-card="pricing-card"]');
    await pricing.locator('summary').click();
    await pricing.locator('[data-gradient-type]').selectOption('solid');
    const form = await editor.evaluate(element => Object.fromEntries(new window.FormData(element)));
    assert.equal((await context.request.post(origin + '/admin/settings/gradients', { form: { ...form, 'home-hero-angle': '999' } })).status(), 422);
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `gradient editor at ${width}px`);
      await mkdir('var/screens', { recursive: true });
      await page.screenshot({ path: `var/screens/gradient-settings-${width}.png` });
    }
    await page.getByRole('button', { name: 'Save & apply gradients' }).click();
    await page.getByText('Website gradients saved.').waitFor();
    assert.equal(await homeHero.locator('[data-gradient-color="start"]').inputValue(), '#E1EBF9');
    await page.goto(origin);
    assert.match(await page.locator('.home-hero').evaluate(element => window.getComputedStyle(element).backgroundImage), /45deg, rgb\(225, 235, 249\)/);
    assert.match(await page.locator('.home-testimonial').evaluate(element => window.getComputedStyle(element).backgroundImage), /radial-gradient/);
    await page.goto(origin + '/pricing');
    assert.match(await page.locator('.pricing-card').first().evaluate(element => window.getComputedStyle(element).backgroundImage), /rgb\(255, 255, 255\), rgb\(255, 255, 255\)/);
    await page.goto(settings);
    await page.getByRole('button', { name: 'Restore default gradients' }).click();
    await page.getByText('Default gradients restored.').waitFor();
    assert.equal(await homeHero.locator('[data-gradient-color="start"]').inputValue(), '#FFFFFF');
    const manager = await testUser('gradient-admin@example.org', 'admin');
    const managerContext = await browser.newContext();
    const managerLogin = await managerContext.request.get(origin + '/login');
    assert.equal((await managerContext.request.post(origin + '/login', { maxRedirects: 0, form: { email: manager.email, password, _csrf: csrfToken(await managerLogin.text()) } })).status(), 303);
    assert.equal((await managerContext.request.get(settings)).status(), 403);
    await managerContext.close();
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('desktop and mobile discovery, responsive navigation, saving and dashboard', async () => {
  const { config, shutdown } = await testDatabase();
  const app = createApp({ ...config, googleClientId: 'browser-test.apps.googleusercontent.com', googleClientSecret: 'browser-test' });
  let browser;
  let server;
  try {
    await Tender.insertMany(demoData().map((notice, index) => ({ ...notice, value: { minor: 32_500_000 + index * 14_500_000, currency: 'INR' } })));
    const sampleTitle = 'Supply and installation of rooftop solar power equipment';
    const official = await Tender.create({ title: sampleTitle, slug: 'test-official', reference: 'BROWSER-1',
      authority: 'Example Civic Works Office (fictional)', department: 'GeM', category: 'Solar Energy', type: 'Open tender',
      state: 'Maharashtra', city: 'Pune', value: { minor: 187_500_000, currency: 'INR' },
      noticeDate: new Date().toISOString(), closingDate: new Date(Date.now() + 21 * 86400_000).toISOString(),
      summary: 'This test notice covers the supply, installation and commissioning of rooftop solar equipment, including associated electrical work and documentation.',
      publishedAt: new Date(), publication: 'published', status: 'open' });
    await migrateTenderReferences();
    const user = await testUser('browser@example.org');
    const bytes = Buffer.from('%PDF-1.4\n%%EOF\n');
    await Attachment.create({ tender: official._id, uploader: user._id, label: 'Sample tender schedule', filename: 'tender-schedule.pdf',
      mediaType: 'application/pdf', checksum: 'browser-fixture', size: bytes.length, bytes, scan: 'clean', released: true });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    await mkdir('var/screens', { recursive: true });
    for (const width of [1280, 768, 320]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width === 320, hasTouch: width === 320 });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const snapshot = async (name) => {
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `${name} at ${width}px`);
        if (width !== 768) await page.screenshot({ path: `var/screens/${name}-${width}.png` });
      };
      await page.goto(origin);
      await page.getByRole('heading', { name: 'Find Government Tenders in India' }).waitFor();
      assert.ok(await page.locator('[data-home-stat="active"]').isVisible());
      assert.ok(await page.locator('[data-home-stat="published"]').isVisible());
      assert.match(await page.locator('[data-home-stat="value"]').textContent(), /₹/);
      await page.getByText('Fictional demo').first().waitFor();
      assert.equal(await page.locator('body').evaluate(element => window.getComputedStyle(element).backgroundColor), 'rgb(255, 255, 255)');
      assert.equal(await page.getByRole('button', { name: 'Search tenders' }).evaluate(element => window.getComputedStyle(element).backgroundColor), 'rgb(245, 160, 0)');
      assert.equal(await page.locator('.tender-card').first().evaluate(element => window.getComputedStyle(element).backgroundColor), 'rgb(242, 243, 245)');
      assert.equal(await page.locator('.home-hero img').count(), 0);
      assert.equal(await page.locator('.home-search-console select').count(), 0);
      assert.equal(await page.locator('.home-directory').count(), 2);
      assert.ok(await page.locator('.home-directory a[href^="/tenders?category="]').count());
      assert.ok(await page.locator('.home-directory a[href^="/tenders?state="]').count());
      const search = page.getByRole('searchbox', { name: 'Search tenders' });
      assert.match(await search.getAttribute('placeholder'), /^Search: /);
      assert.doesNotMatch(await search.getAttribute('placeholder'), /\uFFFD|\s(?:and|of|the)$/i);
      await search.fill('solar');
      await page.getByRole('button', { name: 'Use suggested search' }).waitFor();
      await snapshot('home-suggestions');
      await search.press('Escape');
      assert.equal(await page.locator('[data-use-suggestion]').isVisible(), false);
      if (width === 1280 || width === 320) {
        await search.fill('sol');
        const accept = page.getByRole('button', { name: 'Use suggested search' });
        await accept.waitFor();
        if (width === 320) await accept.click();
        else await search.press('ArrowRight');
        assert.match(await search.inputValue(), /^solar /i);
        await page.getByRole('button', { name: 'Search tenders' }).click();
        await page.waitForURL(/\/tenders(?:[/?]|$)/);
        await page.goto(origin);
      }
      await search.fill('');
      await search.blur();
      await snapshot('home');
      if (width === 1280) await page.screenshot({ path: 'var/screens/home-full-1280.png', fullPage: true });
      await page.goto(origin + '/services');
      await page.getByRole('heading', { name: 'Tender discovery and support.' }).waitFor();
      assert.equal(await page.locator('.service-card').count(), 4);
      await snapshot('services');
      if (width === 1280) await page.screenshot({ path: 'var/screens/services-full-1280.png', fullPage: true });
      await page.goto(origin + '/help');
      await page.getByRole('heading', { name: 'Help and FAQ' }).waitFor();
      assert.equal(await page.locator('.help-question').count(), 6);
      const faq = page.locator('.help-question').nth(1);
      assert.equal(await faq.evaluate(element => element.open), false);
      await faq.locator('summary').focus();
      await page.keyboard.press('Enter');
      assert.equal(await faq.evaluate(element => element.open), true);
      assert.equal(await faq.locator('.help-answer').isVisible(), true);
      await page.keyboard.press('Enter');
      assert.equal(await faq.evaluate(element => element.open), false);
      await snapshot('help');
      if (width === 1280) await page.screenshot({ path: 'var/screens/help-full-1280.png', fullPage: true });
      await page.goto(origin + '/contact');
      await page.getByRole('heading', { name: 'Contact us', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Send message' }).waitFor();
      await snapshot('contact');
      await page.goto(origin + '/callback');
      await page.getByRole('heading', { name: 'Request a callback', exact: true }).waitFor();
      await page.getByLabel('Phone number', { exact: true }).waitFor();
      await snapshot('callback');
      await page.goto(origin + '/browse');
      await page.waitForURL(origin + '/tenders');
      const closingCheckbox = page.locator('.filter-panel .checkbox');
      const boxMetrics = await closingCheckbox.evaluate((label) => {
        const input = label.querySelector('input[type="checkbox"]');
        const span = label.querySelector('span');
        const ir = input.getBoundingClientRect();
        const sr = span.getBoundingClientRect();
        return { sameRow: Math.abs((ir.top + ir.height / 2) - (sr.top + sr.height / 2)) < 6, height: ir.height };
      });
      assert.equal(boxMetrics.sameRow, true);
      assert.ok(boxMetrics.height <= 22);
      if (width === 1280) await page.screenshot({ path: 'var/screens/tenders-1280.png', fullPage: true });
      await page.goto(origin);
      assert.equal(await page.locator('.desktop-nav a[href="/browse"]').count(), 0);
      if (width === 320) {
        const menu = page.locator('.mobile-nav > summary');
        await menu.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('navigation', { name: 'Mobile main navigation' }).getByRole('link', { name: 'Sign in', exact: true }).waitFor();
        assert.equal(await page.locator('.masthead').evaluate((element) => element.getBoundingClientRect().bottom
          <= document.querySelector('main').getBoundingClientRect().top), true);
        await snapshot('menu');
        await page.keyboard.press('Escape');
        assert.equal(await menu.evaluate((element) => element.parentElement.open), false);
      }
      await page.getByRole('searchbox', { name: 'Search tenders' }).fill('water');
      await page.getByRole('button', { name: 'Search tenders' }).click();
      await page.waitForURL('**/tenders?q=water');
      const filters = page.locator('details.filter-panel');
      const summary = filters.locator(':scope > summary');
      assert.equal(await filters.evaluate((element) => element.open), width === 1280, `Filter default at ${width}px`);
      const filterBox = await filters.boundingBox();
      const resultsBox = await page.getByRole('region', { name: 'Search results' }).boundingBox();
      if (width === 1280) {
        assert.ok(filterBox.x + filterBox.width < resultsBox.x, 'Desktop filters should sit left of the results');
        await summary.click();
        assert.equal(await filters.evaluate((element) => element.open), false);
      } else {
        assert.ok(filterBox.y + filterBox.height < resultsBox.y, 'Compact filters should sit above the results');
      }
      await summary.click();
      await page.getByLabel('State', { exact: true }).selectOption('Maharashtra');
      await page.getByRole('button', { name: 'Apply filters' }).click();
      await page.getByRole('link', { name: 'Remove State filter' }).waitFor();
      await snapshot('search');
      const details = page.getByRole('link', { name: /^View details for / }).first();
      const tenderPath = await details.getAttribute('href');
      await details.click();
      await page.waitForURL(origin + tenderPath);
      await page.goto(origin + '/tenders/test-official');
      await page.getByRole('heading', { name: 'Notice overview' }).waitFor();
      await page.getByText('Not specified').first().waitFor();
      assert.ok(await page.locator('.notice-summary-strip').getByText('₹18,75,000.00').isVisible());
      await snapshot('detail');
      await page.getByRole('navigation', { name: 'Tender notice sections' }).getByRole('link', { name: 'Documents' }).click();
      await page.getByRole('link', { name: 'Download Sample tender schedule' }).waitFor();
      await snapshot('detail-documents');
      await page.goto(origin + '/login');
      await page.getByRole('button', { name: 'Continue with Google' }).waitFor();
      assert.equal(await page.locator('.google-button img').evaluate((element) => element.complete && element.naturalWidth > 0), true);
      await snapshot('login');
      await page.getByRole('form', { name: 'Sign in' }).getByLabel('Email address').fill(user.email);
      await page.getByLabel('Password', { exact: true }).fill(password);
      const [login] = await Promise.all([
        page.waitForResponse((response) => response.url() === origin + '/login' && response.request().method() === 'POST'),
        page.getByRole('button', { name: 'Sign in', exact: true }).click(),
      ]);
      assert.equal(login.status(), 303, `Sign-in at ${width}px returned ${login.status()}`);
      assert.equal(login.headers().location, '/account');
      await page.goto(origin + '/account', { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: 'Your account' }).waitFor();
      await page.goto(origin + '/tenders/test-official');
      await page.getByRole('button', { name: 'Save tender' }).click();
      await page.getByRole('link', { name: sampleTitle }).waitFor();
      await page.goto(origin + '/account');
      await snapshot('account');
      if (width === 320) {
        await page.locator('.mobile-nav > summary').click();
        await page.getByRole('navigation', { name: 'Mobile main navigation' }).getByRole('link', { name: 'My account' }).waitFor();
        await snapshot('signed-in-menu');
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
    const noScript = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 900 } });
    const page = await noScript.newPage();
    await page.goto(origin + '/tenders');
    await page.locator('.mobile-nav > summary').click();
    await page.getByRole('navigation', { name: 'Mobile main navigation' }).getByRole('link', { name: 'Sign in', exact: true }).waitFor();
    await page.locator('.mobile-nav > summary').click();
    await page.getByText('Filters', { exact: true }).click();
    await page.getByLabel('State', { exact: true }).selectOption('Karnataka');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await page.getByRole('heading', { name: '1 tender' }).waitFor();
    await page.getByRole('link', { name: 'Supply of laboratory equipment for district training centres', exact: true }).waitFor();
    await noScript.close();

    const google = await browser.newPage();
    await google.route('https://accounts.google.com/**', (route) => route.fulfill({ status: 200, body: 'Mock Google consent page' }));
    await google.goto(origin + '/login');
    await google.getByRole('button', { name: 'Continue with Google' }).click();
    await google.getByText('Mock Google consent page').waitFor();

    const reflow = await browser.newPage({ viewport: { width: 740, height: 800 } });
    for (const width of [360, 414, 640, 736, 740, 1024]) {
      await reflow.setViewportSize({ width, height: 800 });
      await reflow.goto(origin);
      assert.equal(await reflow.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `Home width ${width}`);
      assert.equal(await reflow.locator('.mobile-nav > summary').isVisible(), width <= 736, `Menu at breakpoint ${width}`);
    }

    await testUser('browser-super@example.org', 'superadmin');
    await testUser('browser-admin@example.org', 'admin');
    await testUser('browser-staff@example.org', 'staff');
    for (const [address, destination, heading] of [
      ['browser-super@example.org', '/super-admin', 'Super admin dashboard'],
      ['browser-admin@example.org', '/admin', 'Admin dashboard'],
      ['browser-staff@example.org', '/staff', 'Staff dashboard'],
    ]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const workspace = await context.newPage();
      await workspace.goto(origin + '/login');
      await workspace.getByRole('form', { name: 'Sign in' }).getByLabel('Email address').fill(address);
      await workspace.getByLabel('Password', { exact: true }).fill(password);
      const [login] = await Promise.all([
        workspace.waitForResponse((response) => response.url() === origin + '/login' && response.request().method() === 'POST'),
        workspace.getByRole('button', { name: 'Sign in', exact: true }).click(),
      ]);
      assert.equal(login.status(), 303);
      assert.equal(login.headers().location, destination);
      await workspace.waitForURL(origin + destination);
      await workspace.getByRole('heading', { name: heading }).waitFor();
      assert.equal(await workspace.locator('.workspace-sidebar').isVisible(), true);
      assert.equal(await workspace.locator('.site-footer').count(), 0);
      assert.equal(await workspace.locator('.workspace-sidebar').evaluate(element => window.getComputedStyle(element).backgroundColor), 'rgb(242, 243, 245)');
      assert.equal(await workspace.locator('body').evaluate(element => window.getComputedStyle(element).color), 'rgb(37, 37, 37)');
      const filename = destination.slice(1);
      await workspace.screenshot({ path: `var/screens/workspace-${filename}-1280.png` });
      if (destination !== '/staff') {
        await workspace.getByRole('link', { name: destination === '/super-admin' ? 'Create staff or admin' : 'Create staff account' }).click();
        await workspace.getByRole('heading', { name: 'Create staff account' }).waitFor();
        assert.equal(await workspace.locator('option[value="staff"]').count(), 1);
        assert.equal(await workspace.locator('option[value="superadmin"]').count(), destination === '/super-admin' ? 1 : 0);
        await workspace.goto(origin + destination);
      }
      if (destination === '/super-admin') {
        const activeContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const activeStaff = await activeContext.newPage();
        await activeStaff.goto(origin + '/login');
        await activeStaff.getByRole('form', { name: 'Sign in' }).getByLabel('Email address').fill('browser-staff@example.org');
        await activeStaff.getByLabel('Password', { exact: true }).fill(password);
        await activeStaff.getByRole('button', { name: 'Sign in', exact: true }).click();
        await activeStaff.waitForURL(origin + '/staff');
        await activeStaff.goto(origin + '/admin/tenders');
        await activeStaff.getByRole('heading', { name: 'Tender register', exact: true }).waitFor();
        await workspace.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Staff access' }).click();
        const staffRow = workspace.locator('tr').filter({ hasText: 'browser-staff@example.org' });
        await staffRow.getByRole('link', { name: 'Configure access' }).click();
        await workspace.getByRole('heading', { name: 'Configure feature access' }).waitFor();
        await workspace.getByRole('button', { name: 'Clear all' }).click();
        await workspace.locator('input[name="permissions"][value="enquiries"]').check();
        assert.equal(await workspace.locator('[data-permission-count]').textContent(), '1');
        await workspace.screenshot({ path: 'var/screens/staff-permissions-1280.png' });
        await workspace.setViewportSize({ width: 320, height: 900 });
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/staff-permissions-320.png' });
        await workspace.getByRole('button', { name: 'Save access' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Changes apply to the active session' }).waitFor();
        assert.equal(await workspace.locator('input[name="permissions"]:checked').count(), 1);
        await activeStaff.getByRole('heading', { name: 'Access denied', exact: true }).waitFor({ timeout: 10000 });
        assert.equal(await activeStaff.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Tenders', exact: true }).count(), 0);
        await workspace.getByRole('button', { name: 'Restore role defaults' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Changes apply to the active session' }).waitFor();
        assert.ok(await workspace.locator('input[name="permissions"]:checked').count() > 1);
        await activeStaff.getByRole('heading', { name: 'Tender register', exact: true }).waitFor({ timeout: 10000 });
        assert.equal(activeStaff.url(), origin + '/admin/tenders');
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.goto(origin + '/admin/attendance');
        await workspace.getByRole('heading', { name: 'Employee attendance' }).waitFor();
        await workspace.getByLabel('Search employee').fill('browser-staff@example.org');
        await workspace.getByRole('button', { name: 'Apply filters' }).click();
        const attendanceRow = workspace.locator('tr').filter({ hasText: 'browser-staff@example.org' });
        await attendanceRow.getByText('Online', { exact: true }).waitFor();
        await workspace.screenshot({ path: 'var/screens/attendance-list-1280.png' });
        await workspace.setViewportSize({ width: 320, height: 900 });
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/attendance-list-320.png' });
        await workspace.getByRole('link', { name: 'Daily activity', exact: true }).click();
        await workspace.getByRole('heading', { name: /Daily employee activity/ }).waitFor();
        assert.equal(await workspace.getByLabel('Search employee').inputValue(), 'browser-staff@example.org');
        assert.equal(await workspace.locator('[data-attendance-filters]').evaluate(element => element.open), false);
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/attendance-daily-320.png' });
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.screenshot({ path: 'var/screens/attendance-daily-1280.png' });
        await attendanceRow.getByRole('link', { name: 'View day activity' }).click();
        await workspace.getByRole('heading', { name: 'Active work timeline' }).waitFor();
        await workspace.getByRole('heading', { name: 'Recorded workspace actions' }).waitFor();
        await workspace.getByRole('heading', { name: 'Daily attendance' }).waitFor();
        assert.ok(await workspace.locator('.attendance-days tbody tr').count() >= 28);
        await workspace.screenshot({ path: 'var/screens/attendance-detail-1280.png' });
        await workspace.setViewportSize({ width: 320, height: 900 });
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/attendance-detail-320.png' });
        await workspace.goto(origin + '/admin/attendance/settings');
        await workspace.getByRole('heading', { name: 'Attendance settings' }).waitFor();
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.getByLabel('Holiday name', { exact: true }).fill('Browser company holiday');
        await workspace.getByRole('button', { name: 'Add holiday' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Attendance settings saved' }).waitFor();
        assert.equal(await workspace.locator('.attendance-holiday-edit input[name="name"]').first().inputValue(), 'Browser company holiday');
        assert.equal(await workspace.locator('.attendance-calendar-weekday').count(), 7);
        await workspace.screenshot({ path: 'var/screens/attendance-settings-320.png' });
        await workspace.locator('.attendance-calendar').screenshot({ path: 'var/screens/attendance-calendar-320.png' });
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.screenshot({ path: 'var/screens/attendance-settings-1280.png' });
        await workspace.locator('.attendance-calendar').screenshot({ path: 'var/screens/attendance-calendar-1280.png' });
        await activeContext.close();
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Website sections' }).click();
        await workspace.getByRole('navigation', { name: 'Website sections' }).getByRole('link', { name: 'Services page' }).click();
        await workspace.getByLabel('Hero heading', { exact: true }).fill('Browser service page');
        const serviceCards = workspace.locator('[data-service-list] [data-service-card]');
        await serviceCards.first().getByRole('button', { name: 'Remove card' }).click();
        await workspace.getByRole('button', { name: 'Add service card' }).click();
        const newCard = serviceCards.last();
        await newCard.getByLabel('Service title', { exact: true }).fill('New research service');
        await newCard.getByLabel('Description', { exact: true }).fill('Learn about available notices.');
        await newCard.getByRole('button', { name: 'Move up' }).click();
        assert.equal(await serviceCards.nth(2).getByLabel('Service title', { exact: true }).inputValue(), 'New research service');
        await workspace.setViewportSize({ width: 320, height: 900 });
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/services-editor-320.png' });
        await workspace.getByRole('button', { name: 'Publish services page' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Services page published.' }).waitFor();
        await workspace.goto(origin + '/services');
        await workspace.getByRole('heading', { name: 'Browser service page' }).waitFor();
        await workspace.getByRole('heading', { name: 'New research service' }).waitFor();
        assert.equal(await workspace.locator('.service-card').count(), 4);
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.goto(origin + destination);
        await workspace.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Website settings' }).click();
        await workspace.getByRole('navigation', { name: 'Website settings sections' }).getByRole('link', { name: 'Tender uploads' }).click();
        await workspace.getByLabel('Unit', { exact: true }).selectOption('GB');
        assert.equal(await workspace.locator('input[name="attachmentSize"]').getAttribute('max'), null);
        await workspace.setViewportSize({ width: 320, height: 900 });
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/website-upload-settings-320.png' });
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.goto(origin + destination);
      }
      if (destination === '/admin') {
        await workspace.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Website settings' }).click();
        await workspace.getByRole('heading', { name: 'Website settings' }).waitFor();
        await workspace.getByRole('navigation', { name: 'Website settings sections' }).getByRole('link', { name: 'Company and contact' }).click();
        await workspace.getByLabel('Office address', { exact: true }).fill('12 Browser Test Road');
        await workspace.getByRole('button', { name: 'Save website settings' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Website settings saved.' }).waitFor();
        await workspace.screenshot({ path: 'var/screens/website-settings-1280.png' });
        await workspace.setViewportSize({ width: 320, height: 900 });
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/website-settings-320.png' });
        await workspace.goto(origin + '/contact');
        await workspace.locator('.contact-aside').getByText('12 Browser Test Road').waitFor();
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.goto(origin + '/admin/settings?tab=logo');
        const desktopPreview = workspace.locator('[data-brand-device="desktop"]');
        const mobilePreview = workspace.locator('[data-brand-device="mobile"]');
        const logo = await sharp({ create: { width: 72, height: 40, channels: 3, background: '#F5A000' } }).png().toBuffer();
        await workspace.locator('input[name="logo"]').setInputFiles({ name: 'preview.png', mimeType: 'image/png', buffer: logo });
        await desktopPreview.locator('[data-preview-upload="logo"]').waitFor({ state: 'visible' });
        await workspace.getByRole('button', { name: 'Save logo', exact: true }).click();
        await workspace.getByRole('status').filter({ hasText: 'Logo settings saved.' }).waitFor();

        const widthSlider = workspace.locator('input[name="logoWidth"]');
        await widthSlider.press('ArrowRight');
        assert.equal(await widthSlider.inputValue(), '43');
        assert.equal(await desktopPreview.locator('img').evaluate(element => window.getComputedStyle(element).width), '43px');
        await workspace.getByRole('spinbutton', { name: 'Desktop logo width in pixels' }).fill('52');
        assert.equal(await widthSlider.inputValue(), '52');
        assert.equal(await desktopPreview.locator('img').evaluate(element => window.getComputedStyle(element).width), '52px');
        await workspace.locator('input[name="brandOffsetX"]').press('ArrowRight');
        assert.equal(await desktopPreview.locator('.brand-positioned').evaluate(element => window.getComputedStyle(element).paddingInlineStart), '1px');
        await workspace.locator('input[name="brandAlignment"]').press('End');
        assert.equal(await desktopPreview.getAttribute('data-brand-alignment'), 'right');
        const showName = workspace.locator('input[name="showSiteName"]');
        await showName.uncheck();
        assert.equal(await desktopPreview.locator('.site-brand-name').isVisible(), false);
        await showName.check();
        await workspace.screenshot({ path: 'var/screens/website-logo-preview-1280.png' });

        await workspace.setViewportSize({ width: 320, height: 900 });
        await workspace.locator('input[name="logoMobileWidth"]').press('ArrowRight');
        await mobilePreview.waitFor({ state: 'visible' });
        assert.equal(await mobilePreview.locator('img').evaluate(element => window.getComputedStyle(element).width), '33px');
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/website-logo-preview-320.png' });
        await workspace.getByRole('button', { name: 'Save logo layout' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Logo settings saved.' }).waitFor();
        await workspace.goto(origin);
        assert.equal(await workspace.locator('.masthead').getAttribute('data-brand-alignment'), 'right');
        assert.equal(await workspace.locator('.masthead .site-logo').evaluate(element => window.getComputedStyle(element).width), '33px');
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.goto(origin + '/admin/settings?tab=logo');
        const wordmark = await sharp({ create: { width: 240, height: 60, channels: 4, background: { r: 37, g: 37, b: 37, alpha: .6 } } }).png().toBuffer();
        await workspace.locator('input[name="wordmark"]').setInputFiles({ name: 'name.png', mimeType: 'image/png', buffer: wordmark });
        await desktopPreview.locator('[data-preview-upload="wordmark"]').waitFor({ state: 'visible' });
        assert.equal(await desktopPreview.locator('.site-brand-name').isVisible(), false);
        assert.equal(await desktopPreview.locator('.site-logo:not([hidden])').count(), 1);
        await workspace.getByRole('button', { name: 'Save text PNG', exact: true }).click();
        await workspace.getByRole('status').filter({ hasText: 'Logo settings saved.' }).waitFor();
        assert.equal(await workspace.locator('select[name="wordmarkMode"]').inputValue(), 'image');
        await workspace.locator('input[name="wordmarkMobileWidth"]').press('ArrowRight');
        await mobilePreview.waitFor({ state: 'visible' });
        assert.equal(await mobilePreview.locator('img.site-wordmark').evaluate(element => window.getComputedStyle(element).width), '113px');
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.getByRole('button', { name: 'Save logo layout' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Logo settings saved.' }).waitFor();
        await workspace.goto(origin);
        await workspace.locator('.masthead img.site-wordmark').waitFor();
        assert.equal(await workspace.locator('.masthead img.site-logo').count(), 1);
        assert.equal(await workspace.locator('.masthead img.site-wordmark').evaluate(element => window.getComputedStyle(element).width), '113px');
        await workspace.goto(origin + '/admin/settings?tab=logo');
        await workspace.locator('input[name="wordmarkMobileWidth"]').press('ArrowRight');
        await workspace.locator('input[name="versionName"]').fill('Mobile branding v1');
        await workspace.getByRole('button', { name: 'Save as version' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Branding version saved.' }).waitFor();
        const savedVersion = workspace.locator('.branding-version-row').filter({ hasText: 'Mobile branding v1' });
        await savedVersion.waitFor();
        assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await workspace.screenshot({ path: 'var/screens/website-branding-versions-320.png' });
        await savedVersion.getByRole('button', { name: 'Restore version' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Branding version restored.' }).waitFor();
        assert.equal(await workspace.locator('input[name="wordmarkMobileWidth"]').inputValue(), '114');
        await workspace.goto(origin);
        assert.equal(await workspace.locator('.masthead img.site-wordmark').evaluate(element => window.getComputedStyle(element).width), '114px');
        await workspace.goto(origin + '/admin/settings?tab=logo');
        await workspace.locator('select[name="wordmarkMode"]').selectOption('text');
        await workspace.locator('input[name="siteName"]').fill('Browser Tender');
        assert.equal(await desktopPreview.locator('.site-brand-name').textContent(), 'Browser Tender');
        await workspace.locator('input[name="siteName"]').fill('Golden Tender');
        await workspace.getByRole('button', { name: 'Save logo layout' }).click();
        await workspace.getByRole('status').filter({ hasText: 'Logo settings saved.' }).waitFor();
        await workspace.goto(origin + destination);
      }
      if (destination === '/staff') {
        await workspace.locator('.workspace-sidebar').getByRole('link', { name: 'Depts', exact: true }).click();
        await workspace.getByRole('heading', { name: 'Depts', exact: true }).waitFor();
        await workspace.getByRole('link', { name: 'Add dept' }).click();
        await workspace.getByLabel('Dept name', { exact: true }).fill('GeM');
        await workspace.getByRole('button', { name: 'Create dept' }).click();
        await workspace.getByRole('row', { name: /GeM/ }).waitFor();
        await workspace.screenshot({ path: 'var/screens/workspace-categories-1280.png' });
        await workspace.goto(origin + '/admin/tenders/new');
        const dept = workspace.getByRole('combobox', { name: 'Dept', exact: true });
        await dept.selectOption('GeM');
        assert.equal(await dept.inputValue(), 'GeM');
        await workspace.getByLabel('Category', { exact: true }).fill('Infrastructure');
        await workspace.getByLabel('Subcategory', { exact: true }).fill('Roads');
        await workspace.goto(origin + destination);
      }
      await workspace.setViewportSize({ width: 320, height: 900 });
      const summary = workspace.locator('.workspace-menu > summary');
      await summary.focus();
      await workspace.keyboard.press('Enter');
      await workspace.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Dashboard', exact: true }).waitFor();
      await workspace.keyboard.press('Escape');
      assert.equal(await summary.evaluate((element) => element.parentElement.open), false);
      assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      await workspace.screenshot({ path: `var/screens/workspace-${filename}-320.png` });
      await context.close();
    }
    const verification = await browser.newPage({ viewport: { width: 320, height: 800 } });
    await verification.goto(origin + '/verify-code');
    await verification.getByLabel('Email verification code').waitFor();
    await verification.getByRole('link', { name: 'Resend verification code' }).waitFor();
    assert.equal(await verification.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

    const filtersWithoutScripts = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 900 } });
    const filterLogin = await filtersWithoutScripts.request.get(origin + '/login');
    const signedIn = await filtersWithoutScripts.request.post(origin + '/login', { maxRedirects: 0,
      form: { email: 'browser-admin@example.org', password, _csrf: csrfToken(await filterLogin.text()) } });
    assert.equal(signedIn.status(), 303);
    const register = await filtersWithoutScripts.newPage();
    await register.goto(origin + '/admin/tenders');
    const drawer = register.locator('.workspace-filters > summary');
    await drawer.click();
    await register.getByRole('combobox', { name: 'Publication', exact: true }).selectOption('published');
    await register.getByRole('button', { name: 'Apply filters' }).click();
    await register.getByRole('link', { name: 'Clear filters' }).waitFor();
    await register.screenshot({ path: 'var/screens/workspace-filters-320.png' });
    await drawer.click();
    assert.equal(await drawer.evaluate((summary) => summary.parentElement.open), false);
    assert.equal(await register.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await filtersWithoutScripts.close();
  } finally {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await shutdown();
  }
});

test('employee and manager attendance show understandable activity periods on desktop and mobile', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    const employee = await testUser('attendance-browser-employee@example.org', 'staff');
    const manager = await testUser('attendance-browser-manager@example.org', 'admin');
    employee.verifiedAt = new Date('2026-11-01T00:00:00+05:30');
    await employee.save();
    await AttendancePolicy.updateOne({ _id: 'company' }, { $set: { idleMinutes: 1, idleUnit: 'minutes' } }, { upsert: true });
    const periods = [
      ['2026-11-01T23:59:50+05:30', '2026-11-02T00:00:10+05:30'],
      ['2026-11-02T00:01:05+05:30', '2026-11-02T00:02:05+05:30'],
      ['2026-11-02T00:14:10+05:30', '2026-11-02T00:14:10+05:30'],
      ['2026-11-02T00:16:50+05:30', '2026-11-02T00:17:10+05:30'],
    ].map(([from, to]) => ({ from: new Date(from), to: new Date(to) }));
    await AttendanceSession.create({ _id: 'attendance-ui-browser-history', user: employee._id, role: 'staff', version: employee.sessionVersion,
      loginAt: new Date('2026-11-01T23:28:00+05:30'), firstSeenAt: periods[0].from, lastSeenAt: periods.at(-1).to, segments: periods });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    await mkdir('var/screens', { recursive: true });
    for (const [account, path, title] of [[employee, '/staff/attendance', 'My attendance'], [manager, `/admin/attendance/${employee._id}`, 'Attendance details']]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const loginPage = await context.request.get(origin + '/login');
      const loginResult = await context.request.post(origin + '/login', { maxRedirects: 0, form: { email: account.email, password, _csrf: csrfToken(await loginPage.text()) } });
      assert.equal(loginResult.status(), 303);
      const page = await context.newPage();
      await page.goto(origin + path + '?date=2026-11-02');
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      await page.getByText('Recorded work time', { exact: true }).waitFor();
      assert.equal(await page.locator('.attendance-period.is-active').count(), 3);
      assert.equal(await page.locator('.attendance-period.is-inactive').count(), 2);
      assert.equal(await page.locator('.attendance-period.is-instant').count(), 0);
      await page.getByText('12:16:50 am – 12:17:10 am', { exact: true }).waitFor();
      assert.doesNotMatch(await page.locator('#day-activity').textContent(), /0h 0m|Session sign-in ·/);
      for (const width of [1280, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
        await page.locator('#day-activity').screenshot({ path: `var/screens/attendance-${account.role}-timeline-${width}.png` });
      }
      await context.close();
    }
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('attendance stays live on a visible staff tab and updates the manager without a reload', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    const employee = await testUser('visible-tab-staff@example.org', 'staff');
    const manager = await testUser('visible-tab-manager@example.org', 'superadmin');
    await AttendancePolicy.create({ _id: 'company', workingDays: [1, 2, 3, 4, 5], dailyMinutes: 480, idleMinutes: 1 });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    async function signedInContext(account) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await context.addInitScript(() => {
        let hidden = false;
        let focused = true;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => focused });
        window.changeAttendanceTabVisibility = value => { hidden = value; document.dispatchEvent(new window.Event('visibilitychange')); };
        window.changeAttendanceTabFocus = value => { focused = value; window.dispatchEvent(new window.Event(value ? 'focus' : 'blur')); };
        window.changeAttendanceTabFocusSilently = value => { focused = value; };
      });
      const loginPage = await context.request.get(origin + '/login');
      const result = await context.request.post(origin + '/login', { maxRedirects: 0, form: { email: account.email, password, _csrf: csrfToken(await loginPage.text()) } });
      assert.equal(result.status(), 303);
      return context;
    }
    const staffContext = await signedInContext(employee);
    const staffPage = await staffContext.newPage();
    const heartbeat = page => page.waitForResponse(response => response.url() === origin + '/api/attendance/presence' && response.status() === 204, { timeout: 15_000 });
    await Promise.all([heartbeat(staffPage), staffPage.goto(origin + '/staff')]);
    const managerContext = await signedInContext(manager);
    const managerPage = await managerContext.newPage();
    await managerPage.goto(origin + '/admin/attendance?q=' + employee.email);
    const row = managerPage.locator('tr').filter({ hasText: employee.email });
    await row.getByText('Online', { exact: true }).waitFor();
    await managerPage.evaluate(() => { window.attendancePageMarker = 'still-open'; });
    const initialWork = await row.locator('.attendance-work-cell strong').textContent();
    const before = await AttendanceSession.findOne({ user: employee._id, signedOutAt: null }).lean();
    await heartbeat(staffPage);
    const after = await AttendanceSession.findById(before._id).lean();
    assert.ok(after.lastSeenAt > before.lastSeenAt, 'visible tab sends heartbeats without clicks');
    const expectedTime = Math.floor((after.lastSeenAt - after.segments[0].from) / 1000);
    assert.ok(expectedTime > 0);
    await managerPage.waitForFunction(({ email, previous }) => {
      const employeeRow = [...document.querySelectorAll('tr')].find(item => item.textContent.includes(email));
      return employeeRow?.querySelector('.attendance-work-cell strong')?.textContent !== previous;
    }, { email: employee.email, previous: initialWork }, { timeout: 12_000 });

    await row.getByRole('link', { name: 'View details' }).focus();
    // Switching to a desktop application can leave the tab visible and omit a blur event.
    const departure = staffPage.waitForResponse(response => response.url() === origin + '/api/attendance/presence'
      && response.status() === 204 && response.request().postData()?.includes('activity=away'), { timeout: 15_000 });
    await Promise.all([departure, staffPage.evaluate(() => window.changeAttendanceTabFocusSilently(false))]);
    await staffPage.waitForTimeout(500);
    const departed = await AttendanceSession.findById(before._id).lean();
    assert.ok(departed.awayAt instanceof Date);
    assert.equal(departed.awayAt.getTime(), departed.lastSeenAt.getTime());
    await row.getByText('Online', { exact: true }).waitFor();
    assert.equal(await staffPage.evaluate(() => document.hidden), false);
    await staffPage.waitForTimeout(15_000);
    await row.getByText('Online', { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal((await AttendanceSession.findById(before._id).lean()).lastSeenAt.getTime(), departed.lastSeenAt.getTime());
    await row.getByText('Offline', { exact: true }).waitFor({ timeout: 70_000 });
    assert.ok(Date.now() - departed.lastSeenAt.getTime() >= 60_000);
    assert.equal(await managerPage.evaluate(() => window.attendancePageMarker), 'still-open');
    assert.equal((await AttendanceSession.findById(before._id).lean()).lastSeenAt.getTime(), departed.lastSeenAt.getTime());

    await Promise.all([heartbeat(staffPage), staffPage.evaluate(() => window.changeAttendanceTabFocus(true))]);
    await row.getByText('Online', { exact: true }).waitFor({ timeout: 12_000 });
    assert.equal(await managerPage.evaluate(() => window.attendancePageMarker), 'still-open');
    assert.ok((await AttendanceSession.findById(before._id).lean()).lastSeenAt > departed.lastSeenAt);
    await staffContext.close();
    await managerContext.close();
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('super admin can create a lunch shift, assign it and review employee attendance on mobile', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    const employee = await testUser('shift-browser-employee@example.org', 'staff');
    const manager = await testUser('shift-browser-super@example.org', 'superadmin');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    async function openWorkspace(account) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const loginPage = await context.request.get(origin + '/login');
      const response = await context.request.post(origin + '/login', { maxRedirects: 0, form: { email: account.email, password, _csrf: csrfToken(await loginPage.text()) } });
      assert.equal(response.status(), 303);
      return context.newPage();
    }
    await mkdir('var/screens', { recursive: true });
    const workspace = await openWorkspace(manager);
    await workspace.goto(origin + '/admin/attendance/shifts');
    await workspace.getByRole('link', { name: 'Create shift', exact: true }).click();
    await workspace.getByLabel('Shift name').fill('Day schedule');
    await workspace.getByLabel('Start time').fill('09:00');
    await workspace.getByLabel('End time').fill('18:00');
    await workspace.getByLabel('Lunch start').fill('13:00');
    await workspace.getByLabel('Lunch end').fill('14:00');
    await workspace.getByRole('button', { name: 'Create shift', exact: true }).click();
    await workspace.getByRole('status').filter({ hasText: 'Shift configuration saved' }).waitFor();
    await workspace.getByRole('heading', { name: 'Day schedule' }).waitFor();
    const row = workspace.locator('tr').filter({ hasText: employee.email });
    await row.getByRole('link', { name: 'Assign shift' }).click();
    await workspace.getByLabel('Choose shift').selectOption({ label: 'Day schedule' });
    await workspace.getByRole('button', { name: 'Save assignment' }).click();
    await workspace.getByRole('status').filter({ hasText: 'Shift configuration saved' }).waitFor();
    await row.getByText('Day schedule', { exact: true }).waitFor();
    await workspace.screenshot({ path: 'var/screens/attendance-shifts-admin-1280.png' });
    await workspace.setViewportSize({ width: 320, height: 900 });
    assert.equal(await workspace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await workspace.screenshot({ path: 'var/screens/attendance-shifts-admin-320.png' });
    const staffPage = await openWorkspace(employee);
    await staffPage.goto(origin + '/staff/attendance');
    await staffPage.getByText('Day schedule', { exact: true }).first().waitFor();
    await staffPage.locator('.attendance-shift-overview').getByText('Scheduled lunch', { exact: true }).waitFor();
    await staffPage.locator('.attendance-hours-grid').getByText('Regular work', { exact: true }).waitFor();
    await staffPage.locator('.attendance-hours-grid').getByText('Overtime', { exact: true }).waitFor();
    await staffPage.locator('#day-activity').screenshot({ path: 'var/screens/attendance-shift-employee-1280.png' });
    await staffPage.setViewportSize({ width: 320, height: 900 });
    assert.equal(await staffPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await staffPage.locator('#day-activity').screenshot({ path: 'var/screens/attendance-shift-employee-320.png' });
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

test('super admin storage overview and password confirmation fit desktop and mobile screens', async () => {
  const { app, shutdown } = await testDatabase();
  let browser, server;
  try {
    const manager = await testUser('storage-browser-super@example.org', 'superadmin');
    const administrator = await testUser('storage-browser-admin@example.org', 'admin');
    const tender = await Tender.create({ title: 'Storage browser tender', slug: 'storage-browser-tender' });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const loginPage = await context.request.get(origin + '/login');
    const response = await context.request.post(origin + '/login', { maxRedirects: 0, form: { email: manager.email, password, _csrf: csrfToken(await loginPage.text()) } });
    assert.equal(response.status(), 303);
    const page = await context.newPage();
    await page.goto(origin + '/admin/storage');
    await page.getByRole('heading', { name: 'Storage capacity' }).waitFor();
    assert.ok(await page.locator('meter.storage-meter').isVisible());
    await mkdir('var/screens', { recursive: true });
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      await page.screenshot({ path: `var/screens/storage-${width}.png` });
    }
    const row = page.locator('tr').filter({ hasText: 'Tender notices' });
    await row.getByRole('link', { name: 'Browse / delete' }).click();
    await page.getByRole('row').filter({ hasText: tender.title }).getByRole('link', { name: 'Delete' }).click();
    await page.getByLabel('Current Super Admin password').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.getByRole('link', { name: 'Cancel' }).first().click();
    assert.ok(await Tender.exists({ _id: tender._id }));

    const adminContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const adminLogin = await adminContext.request.get(origin + '/login');
    const adminResponse = await adminContext.request.post(origin + '/login', { maxRedirects: 0, form: { email: administrator.email, password, _csrf: csrfToken(await adminLogin.text()) } });
    assert.equal(adminResponse.status(), 303);
    const adminPage = await adminContext.newPage();
    await adminPage.goto(origin + '/admin');
    const storageMenu = adminPage.locator('.workspace-sidebar').getByRole('link', { name: 'Storage', exact: true });
    assert.equal(await storageMenu.count(), 0);
    await page.goto(origin + `/admin/team/${administrator._id}/permissions`);
    const storagePermission = page.locator('input[name="permissions"][value="storage"]');
    await storagePermission.check();
    await page.getByRole('button', { name: 'Save access' }).click();
    await storageMenu.waitFor({ timeout: 12000 });
    const tools = adminPage.locator('.dashboard-tools');
    await tools.locator('summary').click();
    assert.ok(await tools.getByRole('link', { name: 'Storage', exact: true }).isVisible());
    await storageMenu.click();
    await adminPage.getByRole('heading', { name: 'Storage capacity' }).waitFor();
    assert.equal(await adminPage.getByRole('link', { name: 'Browse / delete' }).count(), 0);
    await storagePermission.uncheck();
    await page.getByRole('button', { name: 'Save access' }).click();
    await adminPage.getByRole('heading', { name: 'Access denied', exact: true }).waitFor({ timeout: 12000 });
    assert.equal(await storageMenu.count(), 0);
    await adminPage.goto(origin + '/admin');
    await adminPage.getByRole('heading', { name: 'Admin dashboard', exact: true }).waitFor();

    // Verify Pricing page: public /pricing shows packages only (no client details/proof form), while salesman /staff/pricing submits package + proof image.
    await page.goto(origin + '/admin/sections?tab=pricing');
    const gstPackage = page.locator('[data-service-card]').filter({ has: page.locator('input[name="cardId"][value="msme-bid-support"]') });
    await gstPackage.locator('select[name="cardGstMode"]').selectOption('excluded');
    await gstPackage.locator('input[name="cardGstRate"]').fill('18.5');
    await page.getByRole('button', { name: 'Publish pricing packages' }).click();
    await page.getByText('Pricing packages published on website and staff dashboards.').waitFor();
    assert.equal(await gstPackage.locator('input[name="cardGstRate"]').inputValue(), '18.5');
    const pngBuffer = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 245, g: 160, b: 0 } } }).png().toBuffer();
    const publicPricing = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pubPage = await publicPricing.newPage();
    await pubPage.goto(origin + '/pricing');
    await pubPage.getByRole('heading', { name: 'Tender plans built for Indian bidders' }).waitFor();
    assert.equal(await pubPage.locator('[data-pricing-card="msme-bid-support"] .pricing-gst-badge').textContent(), '18.5% GST excluded');
    assert.equal(await pubPage.locator('[data-pricing-card="msme-bid-support"] .pricing-gst-feature').count(), 1);
    assert.equal(await pubPage.locator('#pricing-request-form').count(), 0);
    assert.equal(await pubPage.locator('input[name="paymentProof"]').count(), 0);
    for (const width of [1280, 320]) {
      await pubPage.setViewportSize({ width, height: 900 });
      assert.equal(await pubPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `public /pricing overflow at ${width}px`);
      await pubPage.screenshot({ path: `var/screens/pricing-public-${width}.png` });
    }
    await publicPricing.close();

    const salesmanUser = await testUser('browser-pricing-salesman@example.org', 'salesman');
    const salesCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const salesLogin = await salesCtx.request.get(origin + '/login');
    assert.equal((await salesCtx.request.post(origin + '/login', { maxRedirects: 0, form: { email: salesmanUser.email, password, _csrf: csrfToken(await salesLogin.text()) } })).status(), 303);
    const salesPage = await salesCtx.newPage();
    await salesPage.goto(origin + '/staff/pricing');
    await salesPage.getByRole('heading', { name: 'Tender plans built for Indian bidders' }).waitFor();
    assert.equal(await salesPage.locator('input[name="called"]').count(), 0);
    await salesPage.locator('[data-select-plan="msme-bid-support"]').click();
    assert.equal(await salesPage.locator('[data-pricing-select]').inputValue(), 'msme-bid-support');
    assert.match(await salesPage.locator('[data-summary-name]').textContent(), /MSME Bid Support/);
    assert.match(await salesPage.locator('[data-summary-meta]').textContent(), /18\.5% GST excluded/);
    for (const width of [1280, 320]) {
      await salesPage.setViewportSize({ width, height: 900 });
      assert.equal(await salesPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `/staff/pricing overflow at ${width}px`);
      await salesPage.screenshot({ path: `var/screens/pricing-staff-${width}.png` });
    }
    await salesPage.setViewportSize({ width: 1280, height: 900 });
    await salesPage.fill('input[name="firstName"]', 'Rohan');
    await salesPage.fill('input[name="lastName"]', 'Mehta');
    await salesPage.fill('input[name="businessName"]', 'Mehta Builders');
    await salesPage.fill('input[name="email"]', 'rohan-browser-pricing@example.org');
    await salesPage.fill('input[name="phone"]', '+91 9825011111');
    await salesPage.fill('input[name="state"]', 'Gujarat');
    await salesPage.fill('input[name="city"]', 'Surat');
    await salesPage.fill('input[name="paymentNote"]', 'UPI Ref 998877');
    await salesPage.locator('input[name="paymentProof"]').setInputFiles({ name: 'upi-proof.png', mimeType: 'image/png', buffer: pngBuffer });
    assert.match(await salesPage.locator('[data-proof-status]').textContent(), /upi-proof\.png/);
    await salesPage.getByRole('button', { name: 'Submit client & payment proof' }).click();
    await salesPage.waitForURL(/\/salesman\?submitted=1$/);
    await salesPage.getByText('Mehta Builders').waitFor();
    await salesCtx.close();

    await page.goto(origin + '/admin/sections?tab=pricing');
    await page.getByRole('heading', { name: 'Website sections' }).waitFor();
    await page.getByRole('heading', { name: 'Pricing packages' }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.goto(origin + '/admin/client-requests');
    await page.getByText('Filter client requests').waitFor();
    const submittedRow = page.getByRole('row').filter({ hasText: 'rohan-browser-pricing@example.org' });
    await submittedRow.getByText('browser-pricing-salesman@example.org').waitFor();
    await submittedRow.getByRole('link', { name: 'Review' }).click();
    await page.getByText('MSME Bid Support').waitFor();
    await page.getByText('browser-pricing-salesman@example.org').waitFor();
    const proofImg = page.locator('img.client-proof-preview');
    await proofImg.waitFor();
    assert.ok(await proofImg.evaluate((img) => img.complete && img.naturalWidth > 0));

    // Verify movable section order in /admin/sections?tab=services and Theme & fonts tab in /admin/settings?tab=theme.
    await page.goto(origin + '/admin/sections?tab=services');
    await page.getByRole('heading', { name: 'Services page section order' }).waitFor();
    await page.locator('[data-order-item]').first().getByRole('button', { name: 'Move down' }).click();
    await page.getByRole('button', { name: 'Publish services page' }).click();
    await page.getByText('Services page published.').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

    await page.goto(origin + '/admin/settings?tab=theme');
    await page.getByRole('heading', { name: 'Website font & colors' }).waitFor();
    await page.waitForFunction(() => /Google Fonts shown/.test(document.querySelector('[data-font-count]')?.textContent || '') && document.querySelectorAll('[data-font-directory] option').length > 1000);
    await page.fill('[data-font-search]', 'Outfit');
    await page.locator('[data-font-directory]').selectOption('Outfit');
    assert.equal(await page.locator('input[name="themeFontFamily"]').inputValue(), 'Outfit');
    await page.fill('input[name="themeFontFamily"]', 'Poppins');
    await page.fill('input[name="themeBtnBgColor"]', '#0F766E');
    await page.fill('input[name="themeBtnTextColor"]', '#FFFFFF');
    await page.getByRole('button', { name: 'Save & apply theme' }).click();
    await page.getByText('Website font and colors saved.').waitFor();
    await page.fill('input[name="versionName"]', 'Browser Emerald');
    await page.getByRole('button', { name: 'Save theme version' }).click();
    await page.getByRole('heading', { name: 'Browser Emerald' }).waitFor();
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const overflowInfo = await page.evaluate(() => {
        if (document.documentElement.scrollWidth <= window.innerWidth) return '';
        return [...document.querySelectorAll('*')]
          .filter(el => el.getBoundingClientRect().right > window.innerWidth + 1)
          .map(el => `${el.tagName}.${el.className}(${Math.round(el.getBoundingClientRect().right)}/${window.innerWidth}):"${(el.textContent || '').trim().slice(0, 35)}"`)
          .slice(0, 6)
          .join(', ');
      });
      assert.equal(overflowInfo, '', `theme settings overflow at ${width}px: ${overflowInfo}`);
      await page.screenshot({ path: `var/screens/theme-settings-${width}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('button', { name: 'Restore default theme' }).click();
    await page.getByText('Website theme and font restored to defaults.').waitFor();
    assert.equal(await page.locator('input[name="themeBtnBgColor"]').inputValue(), '#F5A000');

    // Verify client-side phone validation (rejects alphabets & emojis), contact state/city submission, and /admin/enquiries bulk delete.
    const enqCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const contactPage = await enqCtx.newPage();
    await contactPage.goto(origin + '/contact');
    await contactPage.fill('input[name="name"]', 'Karan Desai');
    await contactPage.fill('input[name="email"]', 'karan-browser-enq@example.org');
    await contactPage.fill('input[name="phone"]', 'abc9876543😀');
    assert.equal(await contactPage.locator('input[name="phone"]').evaluate((el) => el.checkValidity()), false);
    await contactPage.fill('input[name="phone"]', '+91 98250 11223');
    assert.equal(await contactPage.locator('input[name="phone"]').evaluate((el) => el.checkValidity()), true);
    await contactPage.fill('input[name="state"]', 'Gujarat');
    await contactPage.fill('input[name="city"]', 'Rajkot');
    await contactPage.fill('textarea[name="message"]', 'Checking tender support options.');
    await contactPage.getByRole('button', { name: 'Send message' }).click();
    await contactPage.waitForURL(/\/contact\/received$/);
    await enqCtx.close();

    await page.goto(origin + '/admin/enquiries');
    await page.getByText('Rajkot, Gujarat').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.getByRole('row').filter({ hasText: 'karan-browser-enq@example.org' }).locator('input[data-bulk-item="enquiry-bulk"]').check();
    await page.getByRole('button', { name: 'Delete selected' }).click();
    await page.getByText('Selected enquiries permanently deleted.').waitFor();
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await shutdown();
  }
});

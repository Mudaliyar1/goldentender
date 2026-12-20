import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { Attachment, Tender } from '../src/db.js';
import { migrateTenderReferences } from '../src/tender-references.js';
import { createApp } from '../src/app.js';
import { demoData } from '../scripts/demo-data.js';
import { csrfToken, password, testDatabase, testUser } from './harness.js';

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
      await page.getByRole('heading', { name: 'Find your next tender.' }).waitFor();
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
      assert.equal(await page.locator('.help-question').count(), 4);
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
      await page.getByLabel('Email address').fill(user.email);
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
      await workspace.getByLabel('Email address').fill(address);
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
        await activeStaff.getByLabel('Email address').fill('browser-staff@example.org');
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
        await activeContext.close();
        await workspace.setViewportSize({ width: 1280, height: 900 });
        await workspace.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Services page' }).click();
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

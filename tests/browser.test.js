import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { Tender } from '../src/db.js';
import { createApp } from '../src/app.js';
import { demoData } from '../scripts/demo-data.js';
import { password, testDatabase, testUser } from './harness.js';

test('desktop and mobile discovery, responsive navigation, saving and dashboard', async () => {
  const { config, shutdown } = await testDatabase();
  const app = createApp({ ...config, googleClientId: 'browser-test.apps.googleusercontent.com', googleClientSecret: 'browser-test' });
  let browser;
  let server;
  try {
    await Tender.insertMany(demoData());
    await Tender.create({ title: 'Browser test official notice', slug: 'test-official', reference: 'BROWSER-1',
      authority: 'Browser test authority', source: 'Test source', officialUrl: 'https://example.org/official/',
      closingDate: '2099-02-17', closingDay: '2099-02-17', publishedAt: new Date(), publication: 'published', status: 'open' });
    const user = await testUser('browser@example.org');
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
      await page.getByRole('heading', { name: 'Find tenders in India' }).waitFor();
      await page.getByText('Fictional demo').first().waitFor();
      await snapshot('home');
      if (width === 320) {
        const menu = page.locator('.mobile-nav > summary');
        await menu.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('navigation', { name: 'Mobile main navigation' }).getByRole('link', { name: 'Create account', exact: true }).waitFor();
        assert.equal(await page.locator('.masthead').evaluate((element) => element.getBoundingClientRect().bottom
          <= document.querySelector('main').getBoundingClientRect().top), true);
        await snapshot('menu');
        await page.keyboard.press('Escape');
        assert.equal(await menu.evaluate((element) => element.parentElement.open), false);
      }
      await page.getByRole('searchbox').fill('water');
      await page.getByRole('button', { name: 'Search tenders' }).click();
      await page.waitForURL('**/tenders?q=water');
      const filters = page.locator('details.filter-panel');
      if (!await filters.evaluate((element) => element.open)) await filters.locator(':scope > summary').click();
      await page.getByLabel('State', { exact: true }).fill('Maharashtra');
      await page.getByRole('button', { name: 'Apply filters' }).click();
      await page.getByRole('link', { name: 'Remove State filter' }).waitFor();
      await snapshot('search');
      await page.goto(origin + '/tenders/test-official');
      await page.getByRole('link', { name: 'View official notice' }).waitFor();
      await page.getByText('Not provided by source').first().waitFor();
      await snapshot('detail');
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
      await page.getByRole('link', { name: 'Browser test official notice' }).waitFor();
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
    await page.getByRole('navigation', { name: 'Mobile main navigation' }).getByRole('link', { name: 'Create account', exact: true }).waitFor();
    await page.locator('.mobile-nav > summary').click();
    await page.getByText('Filters', { exact: true }).click();
    await page.getByLabel('State', { exact: true }).fill('Unknown state');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await page.getByText('No tenders found.', { exact: false }).waitFor();
    await noScript.close();

    const google = await browser.newPage();
    await google.route('https://accounts.google.com/**', (route) => route.fulfill({ status: 200, body: 'Mock Google consent page' }));
    await google.goto(origin + '/register');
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
    await testUser('browser-staff@example.org', 'operator');
    for (const [address, destination, heading] of [
      ['browser-super@example.org', '/super-admin', 'Super admin dashboard'],
      ['browser-admin@example.org', '/admin', 'Admin dashboard'],
      ['browser-staff@example.org', '/staff', 'Tender operator dashboard'],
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
      await workspace.goto(origin + destination, { waitUntil: 'domcontentloaded' });
      await workspace.getByRole('heading', { name: heading }).waitFor();
      assert.equal(await workspace.locator('.workspace-sidebar').isVisible(), true);
      assert.equal(await workspace.locator('.site-footer').count(), 0);
      const filename = destination.slice(1);
      await workspace.screenshot({ path: `var/screens/workspace-${filename}-1280.png` });
      if (destination !== '/staff') {
        await workspace.getByRole('link', { name: destination === '/super-admin' ? 'Create staff or admin' : 'Create staff account' }).click();
        await workspace.getByRole('heading', { name: 'Create staff account' }).waitFor();
        assert.equal(await workspace.locator('option[value="support"]').count(), 1);
        assert.equal(await workspace.locator('option[value="superadmin"]').count(), destination === '/super-admin' ? 1 : 0);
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
  } finally {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await shutdown();
  }
});

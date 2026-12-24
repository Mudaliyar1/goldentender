/* global document, navigator, window, sessionStorage, Notification, fetch, URLSearchParams, alert, atob, clearTimeout, setTimeout */
(() => {
  const banner = document.querySelector('[data-push-banner]');
  const account = document.querySelector('[data-push-account]');
  const testForm = document.querySelector('[data-push-test-form]');
  const manage = document.querySelector('[data-push-manage]');
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const storage = {
    get() { try { return sessionStorage.getItem('gt-push-dismissed-v2') === '1'; } catch { return false; } },
    set(value) { try { sessionStorage.setItem('gt-push-dismissed-v2', value ? '1' : '0'); } catch { /* Storage may be disabled. */ } },
  };
  async function activeRegistration() {
    const reg = await navigator.serviceWorker.register('/push-sw.js', { scope: '/', updateViaCache: 'none' });
    if (reg.active?.state === 'activated') return reg;
    await new Promise((resolve, reject) => {
      const watched = new Set();
      const finish = error => {
        clearTimeout(timer);
        reg.removeEventListener('updatefound', check);
        for (const worker of watched) worker.removeEventListener('statechange', check);
        if (error) reject(error); else resolve();
      };
      function check() {
        if (reg.active?.state === 'activated') { finish(); return; }
        for (const worker of [reg.installing, reg.waiting, reg.active]) {
          if (worker && !watched.has(worker)) {
            watched.add(worker);
            worker.addEventListener('statechange', check);
          }
        }
        if (!reg.installing && !reg.waiting && !reg.active && [...watched].some(worker => worker.state === 'redundant')) {
          finish(new Error('Notification service could not start. Reload the page and try again.'));
        }
      }
      const timer = setTimeout(() => finish(new Error('Notification service took too long to start. Please try again.')), 20000);
      reg.addEventListener('updatefound', check);
      check();
    });
    return reg;
  }
  if (testForm) {
    testForm.addEventListener('submit', async event => {
      if (event.submitter?.value !== 'test' || testForm.dataset.ready === '1') return;
      event.preventDefault();
      if (!supported) { alert('Enable notifications on a supported device first.'); return; }
      try {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = await reg?.pushManager.getSubscription();
        if (!sub) { alert('Open the public website and enable notifications on this device first.'); return; }
        testForm.querySelector('[name="endpoint"]').value = sub.endpoint;
        testForm.dataset.ready = '1';
        testForm.requestSubmit(event.submitter);
        delete testForm.dataset.ready;
      } catch { alert('Could not access this device’s notification subscription.'); }
    });
  }
  const controls = account || banner;
  if (!controls) return;
  const enable = banner?.querySelector('[data-push-enable]');
  const disable = banner?.querySelector('[data-push-disable]');
  const accountEnable = account?.querySelector('[data-push-account-enable]');
  const accountDisable = account?.querySelector('[data-push-account-disable]');
  const message = banner?.querySelector('[data-push-message]');
  const accountStatus = account?.querySelector('[data-push-account-status]');
  let subscription = null;
  let busy = false;
  const statusText = () => ios && !installed ? 'On iPhone, add Golden Tender to your Home Screen, then open it to enable alerts.'
      : !supported ? 'This browser does not support mobile notifications.'
      : Notification.permission === 'denied' ? 'Notifications are blocked. Change this in your browser settings.'
      : subscription ? 'Notifications are enabled on this device.' : 'Get alerts for new opportunities.';
  const canEnable = () => supported && !(ios && !installed) && Notification.permission !== 'denied';
  const render = (error = '') => {
    const status = error || statusText();
    if (banner && subscription && !error) banner.hidden = true;
    if (message) {
      const detail = error || (busy ? 'Starting notification service…' : '');
      message.textContent = detail;
      message.hidden = !detail;
    }
    if (accountStatus) accountStatus.textContent = status;
    if (enable) { enable.hidden = Boolean(subscription); enable.disabled = busy; }
    if (disable) { disable.hidden = !subscription; disable.disabled = busy; }
    if (accountEnable) { accountEnable.hidden = Boolean(subscription) || !canEnable(); accountEnable.disabled = busy; }
    if (accountDisable) { accountDisable.hidden = !subscription; accountDisable.disabled = busy; }
  };
  const show = () => {
    if (banner) banner.hidden = false;
    render();
  };
  const post = async (path, values) => {
    const response = await fetch(path, { method: 'POST', body: new URLSearchParams({ _csrf: controls.dataset.csrf, ...values }) });
    if (!response.ok) throw new Error('Could not save notification settings. Please try again.');
  };
  const save = sub => post('/api/push/subscribe', { subscription: JSON.stringify(sub.toJSON()) });
  async function subscriptionError(error) {
    const detail = String(error?.message || '');
    if (/push service|registration failed|service error|network/i.test(detail)) {
      let brave = false;
      try { brave = Boolean(await navigator.brave?.isBrave()); } catch { /* Browser detection is optional. */ }
      return brave
        ? 'Brave could not reach its push service. Open Settings → Privacy and security, enable “Use Google services for push messaging”, relaunch Brave, then try again.'
        : 'The browser could not reach its push service. Check browser notification settings and your network, then try again.';
    }
    if (error?.name === 'NotAllowedError') return 'Notifications are blocked. Allow them in your browser’s site settings, then try again.';
    return detail || 'Could not enable notifications. Please try again.';
  }
  async function readSubscription() {
    if (!supported || (ios && !installed)) return null;
    return await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription() || null;
  }
  if (supported && !(ios && !installed)) {
    navigator.serviceWorker.getRegistration('/').then(async reg => {
      if (reg) reg.update().catch(() => {});
      subscription = await reg?.pushManager.getSubscription() || null;
      if (subscription) {
        // Reconcile subscriptions removed from the server after a push service expiry.
        try {
          if (sessionStorage.getItem('gt-push-synced') !== subscription.endpoint) {
            await save(subscription);
            sessionStorage.setItem('gt-push-synced', subscription.endpoint);
          }
        } catch { /* Retry on the next visit. */ }
      } else if (!storage.get() && Notification.permission !== 'denied') show();
      render();
    }).catch(() => { if (!storage.get()) show(); render(); });
  } else {
    if (ios && !installed && !storage.get()) show();
    render();
  }
  manage?.addEventListener('click', async () => {
    storage.set(false);
    if (supported) {
      try { subscription = await readSubscription(); } catch { /* Show settings anyway. */ }
    }
    show();
    banner?.scrollIntoView({ block: 'start' });
  });
  banner?.querySelector('[data-push-close]').addEventListener('click', () => { storage.set(true); banner.hidden = true; });
  async function enableNotifications() {
    if (busy) return;
    if (!canEnable()) { render(statusText()); return; }
    busy = true;
    render();
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return;
      if (message) { message.textContent = 'Starting the notification service…'; message.hidden = false; }
      if (accountStatus) accountStatus.textContent = 'Starting the notification service…';
      const reg = await activeRegistration();
      const key = controls.dataset.publicKey.replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(key), char => char.charCodeAt(0));
      const candidate = await reg.pushManager.getSubscription()
        || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
      await save(candidate);
      subscription = candidate;
      storage.set(false);
      render();
    } catch (error) { render(await subscriptionError(error)); }
    finally { busy = false; if (enable) enable.disabled = false; if (accountEnable) accountEnable.disabled = false; if (disable) disable.disabled = false; if (accountDisable) accountDisable.disabled = false; if (Notification.permission !== 'granted') render(statusText()); }
  }
  async function disableNotifications() {
    if (busy || !subscription) return;
    busy = true;
    render();
    try {
      await post('/api/push/unsubscribe', { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
      subscription = null;
      storage.set(true);
      render();
      if (message) { message.textContent = 'Notifications are disabled on this device.'; message.hidden = false; }
      if (accountStatus) accountStatus.textContent = 'Notifications are disabled on this device.';
    } catch { render('Could not disable notifications. Please try again.'); }
    finally { busy = false; if (enable) enable.disabled = false; if (accountEnable) accountEnable.disabled = false; if (disable) disable.disabled = false; if (accountDisable) accountDisable.disabled = false; }
  }
  enable?.addEventListener('click', enableNotifications);
  accountEnable?.addEventListener('click', enableNotifications);
  disable?.addEventListener('click', disableNotifications);
  accountDisable?.addEventListener('click', disableNotifications);
})();

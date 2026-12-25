const importUploadForm = document.querySelector('[data-import-upload]');
if (importUploadForm) {
  const file = importUploadForm.querySelector('input[type="file"]');
  const box = importUploadForm.querySelector('[data-upload-progress]');
  const bar = box.querySelector('progress');
  const label = box.querySelector('[data-upload-label]');
  const button = importUploadForm.querySelector('button[type="submit"]');
  importUploadForm.addEventListener('submit', event => {
    if (!file.files.length) return;
    event.preventDefault();
    box.hidden = false;
    if (file.files[0].size > Number(importUploadForm.dataset.maxBytes)) {
      label.textContent = 'This file exceeds the configured upload size.';
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', importUploadForm.action);
    button.disabled = true;
    xhr.upload.addEventListener('progress', e => {
      if (!e.lengthComputable) { bar.removeAttribute('value'); label.textContent = 'Uploading file…'; return; }
      bar.value = Math.round(e.loaded * 100 / e.total);
      label.textContent = 'Uploading file: ' + bar.value + '%';
    });
    xhr.upload.addEventListener('load', () => { bar.removeAttribute('value'); label.textContent = 'Queuing import…'; });
    const failed = () => { button.disabled = false; label.textContent = 'Upload failed. Check the file and limits, then try again.'; bar.value = 0; };
    xhr.addEventListener('error', failed);
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300 && /^\/admin\/imports\/[a-f0-9]{24}$/i.test(new URL(xhr.responseURL).pathname)) {
        window.location.assign(xhr.responseURL);
      } else failed();
    });
    xhr.send(new FormData(importUploadForm));
  });
}

const brevoCleanup = document.querySelector('[data-brevo-cleanup]');
if (brevoCleanup && !brevoCleanup.hidden) {
  const label = brevoCleanup.querySelector('[data-brevo-cleanup-label]');
  const bar = brevoCleanup.querySelector('[data-brevo-cleanup-bar]');
  const refresh = async () => {
    let active = true;
    try {
      const response = await fetch(brevoCleanup.dataset.url, { cache: 'no-store', headers: { 'x-attendance-refresh': '1' } });
      if (!response.ok) throw new Error('Progress unavailable');
      const task = await response.json();
      if (!task) { brevoCleanup.hidden = true; return; }
      active = ['queued', 'running'].includes(task.status);
      const status = { queued: 'Waiting / retrying', running: 'Clearing history', complete: 'Cleanup completed', failed: 'Cleanup failed' }[task.status] || task.status;
      label.textContent = status + ' · ' + task.from + ' to ' + task.to + ' · ' +
        Number(task.processed || 0).toLocaleString('en-IN') + ' messages processed' + (task.error ? ' · ' + task.error : '');
      bar.hidden = !active;
    } catch {
      label.textContent = 'Cleanup progress temporarily unavailable. Retrying…';
    }
    if (active) window.setTimeout(refresh, 3000);
  };
  void refresh();
}

const tenderDeletions = document.querySelector('[data-tender-deletions]');
if (tenderDeletions && tenderDeletions.querySelector('[data-deletion-id]')) {
  const format = value => Number(value || 0).toLocaleString('en-IN');
  const refreshDeletions = async () => {
    try {
      const response = await window.fetch(tenderDeletions.dataset.url, { cache: 'no-store', headers: { 'x-attendance-refresh': '1' } });
      if (!response.ok) throw new Error('Progress unavailable');
      const tasks = await response.json();
      const current = new Map([...tenderDeletions.querySelectorAll('[data-deletion-id]')].map(el => [el.dataset.deletionId, el]));
      for (const task of tasks) {
        let panel = current.get(task._id);
        if (!panel) {
          panel = document.createElement('section');
          panel.className = 'workspace-panel';
          panel.dataset.deletionId = task._id;
          const label = document.createElement('p');
          label.dataset.deletionLabel = '';
          label.setAttribute('role', 'status');
          const bar = document.createElement('progress');
          bar.dataset.deletionBar = '';
          bar.setAttribute('aria-label', 'Tender deletion progress');
          panel.append(label, bar);
          tenderDeletions.append(panel);
        }
        current.delete(task._id);
        panel.querySelector('[data-deletion-label]').textContent = `${task.status === 'queued' ? 'Waiting to delete' : 'Deleting tenders'} · ${format(task.deleted)} of ${format(task.total)} deleted`;
        const bar = panel.querySelector('[data-deletion-bar]');
        bar.max = task.total || 1;
        bar.value = task.deleted || 0;
      }
      for (const panel of current.values()) panel.remove();
      if (!tasks.length) return;
    } catch {
      // Keep the current panels and retry without interrupting selection.
    }
    window.setTimeout(refreshDeletions, 2000);
  };
  void refreshDeletions();
}

const importProgress = document.querySelector('[data-import-progress]');
if (importProgress) {
  const bar = importProgress.querySelector('progress');
  const label = importProgress.querySelector('[data-progress-label]');
  const format = n => Number(n || 0).toLocaleString('en-IN');
  const refresh = async () => {
    try {
      const response = await fetch(importProgress.dataset.url, { cache: 'no-store', headers: { 'x-attendance-refresh': '1' } });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error('Progress unavailable');
      const run = await response.json();
      if (!['queued', 'processing', 'committing'].includes(run.status)) { window.location.reload(); return; }
      if (run.status === 'committing' && run.totalRows) {
        bar.max = run.totalRows; bar.value = run.processedRows || 0;
        label.textContent = 'Processing: ' + format(run.processedRows) + ' of ' + format(run.totalRows) + ' rows (' + Math.round(bar.value * 100 / bar.max) + '%). Created: ' + format(run.createdRows) + ', updated: ' + format(run.updatedRows) + '.';
      } else {
        bar.removeAttribute('value');
        label.textContent = run.status === 'queued' ? 'Waiting for import worker…' : 'Preparing preview: ' + format(run.processedRows) + ' rows read';
      }
      window.setTimeout(refresh, 2000);
    } catch {
      label.textContent = 'Progress temporarily unavailable. Retrying…';
      window.setTimeout(refresh, 5000);
    }
  };
  void refresh();
}

const homeSearch = document.querySelector('[data-home-search]');
if (homeSearch) {
  homeSearch.addEventListener('formdata', ({ formData }) => {
    for (const [name, value] of [...formData]) if (!String(value).trim()) formData.delete(name);
  });
}

// Rotate real search phrases and complete typed keywords inside the field.
const suggestionRoot = document.querySelector('[data-suggestion-root]');
if (suggestionRoot && homeSearch) {
  const input = homeSearch.querySelector('input[name="q"]');
  const prefix = suggestionRoot.querySelector('[data-completion-prefix]');
  const suffix = suggestionRoot.querySelector('[data-completion-suffix]');
  const acceptButton = suggestionRoot.querySelector('[data-use-suggestion]');
  const status = suggestionRoot.querySelector('[data-suggestion-status]');
  const phrases = JSON.parse(suggestionRoot.dataset.phrases || '[]');
  let request, timer, completion = '', completedFilter, activeFilter, phraseIndex = 0;
  const rotate = () => {
    if (phrases.length && !input.value) input.placeholder = 'Search: ' + phrases[phraseIndex++ % phrases.length];
  };
  rotate();
  if (phrases.length > 1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) window.setInterval(rotate, 2800);
  const clear = () => {
    completion = '';
    completedFilter = undefined;
    prefix.textContent = suffix.textContent = status.textContent = '';
    acceptButton.hidden = true;
  };
  const accept = () => {
    if (!completion) return;
    input.value = completion;
    const selected = completedFilter;
    clear();
    input.focus();
    activeFilter = selected;
  };
  const render = (items, q) => {
    if (document.activeElement !== input || input.value !== q) return;
    // Complete the matching words even when they occur inside a notice title.
    for (const { label, href } of items) {
      if (typeof label !== 'string') continue;
      const words = label.split(/\s+/);
      const count = Math.max(2, q.split(/\s+/).length);
      const candidate = words.map((_, i) => words.slice(i, i + count).join(' '))
        .find(phrase => phrase.toLowerCase().startsWith(q.toLowerCase()) && phrase.length > q.length);
      if (!candidate) continue;
      completion = q + candidate.slice(q.length);
      if (typeof href === 'string' && href.startsWith('/tenders?')) {
        completedFilter = new window.URLSearchParams(href.slice('/tenders?'.length));
      }
      prefix.textContent = q;
      suffix.textContent = candidate.slice(q.length);
      acceptButton.hidden = false;
      status.textContent = 'Suggested search: ' + completion + '. Press Right Arrow to complete.';
      break;
    }
  };
  const cancel = () => { window.clearTimeout(timer); request?.abort(); clear(); };
  const update = () => {
    cancel();
    const q = input.value;
    if (q.trim().length < 2 || q !== q.trimStart()) return;
    timer = window.setTimeout(async () => {
      request = new window.AbortController();
      const signal = request.signal;
      try {
        const response = await window.fetch('/api/tender-suggestions?q=' + encodeURIComponent(q.trim()), { signal, headers: { Accept: 'application/json' } });
        if (!response.ok) return;
        const data = await response.json();
        if (!signal.aborted && Array.isArray(data.suggestions)) render(data.suggestions, q);
      } catch { /* Ordinary search remains available. */ }
    }, 220);
  };
  input.addEventListener('input', () => { activeFilter = undefined; update(); });
  homeSearch.addEventListener('formdata', ({ formData }) => {
    if (!activeFilter) return;
    formData.delete('q');
    for (const [key, value] of activeFilter) formData.set(key, value);
  });
  input.addEventListener('focus', update);
  input.addEventListener('blur', cancel);
  acceptButton.addEventListener('pointerdown', event => event.preventDefault());
  acceptButton.addEventListener('click', accept);
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') cancel();
    if (completion && event.key === 'ArrowRight' && input.selectionEnd === input.value.length) {
      event.preventDefault();
      accept();
    }
  });
}

const brandLayout = document.querySelector('[data-brand-layout-form]');
if (brandLayout) {
  const panel = brandLayout.querySelector('[data-brand-preview-panel]');
  const previews = [...panel.querySelectorAll('[data-brand-device]')];
  const switches = [...panel.querySelectorAll('[data-preview-switch]')];
  const dimensions = [...brandLayout.querySelectorAll('[data-brand-dimension]')];
  const positions = [...brandLayout.querySelectorAll('[data-brand-position]')];
  const exactFields = [...brandLayout.querySelectorAll('[data-brand-exact]')];
  for (const field of exactFields) { field.disabled = false; field.closest('[data-exact-wrapper]').hidden = false; }
  const showName = brandLayout.elements.namedItem('showSiteName');
  const siteName = brandLayout.elements.namedItem('siteName');
  const wordmarkMode = brandLayout.elements.namedItem('wordmarkMode');
  const imageOption = wordmarkMode.querySelector('option[value="image"]');
  const savedWordmark = Boolean(panel.querySelector('[data-preview-saved-wordmark]'));
  const uploadStatus = panel.querySelector('[data-preview-image-status]');
  const selectedImages = { logo: false, wordmark: false };
  const showDevice = device => {
    for (const preview of previews) preview.hidden = preview.dataset.brandDevice !== device;
    for (const button of switches) button.setAttribute('aria-pressed', String(button.dataset.previewSwitch === device));
  };
  for (const button of switches) button.addEventListener('click', () => showDevice(button.dataset.previewSwitch));
  const updatePreview = () => {
    for (const field of [...dimensions, ...positions]) {
      const progress = (Number(field.value) - Number(field.min)) / (Number(field.max) - Number(field.min)) * 100;
      field.style.setProperty('--slider-progress', progress + '%');
    }
    for (const field of dimensions) {
      const property = '--brand-' + field.name.replace(/^brand([A-Z])/, (_, first) => first.toLowerCase()).replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
      panel.style.setProperty(property, field.value + 'px');
      const exact = exactFields.find(input => input.dataset.brandExact === field.name);
      exact.value = field.value;
      field.setAttribute('aria-valuetext', field.value + ' pixels');
    }
    const selected = {};
    for (const field of positions) {
      const choice = JSON.parse(field.dataset.brandPosition)[Number(field.value)];
      selected[field.name] = choice;
      const label = choice[0].toUpperCase() + choice.slice(1);
      field.setAttribute('aria-valuetext', label);
      brandLayout.querySelector('[data-range-value="' + field.name + '"]').textContent = label;
    }
    const name = siteName.value.trim();
    const defaultName = name === 'Golden Tender';
    const imageName = wordmarkMode.value === 'image';
    for (const control of brandLayout.querySelectorAll('[data-name-style]')) {
      control.hidden = control.dataset.nameStyle !== wordmarkMode.value;
    }
    for (const preview of previews) {
      preview.dataset.brandAlignment = selected.brandAlignment;
      preview.dataset.brandVertical = selected.brandVerticalAlignment;
      preview.querySelector('.site-brand').dataset.logoPlacement = selected.logoPlacement;
      const nameElement = preview.querySelector('.site-brand-name');
      nameElement.hidden = !showName.checked || imageName;
      nameElement.classList.toggle('brand-text', defaultName);
      nameElement.classList.toggle('custom-site-name', !defaultName);
      if (defaultName) {
        const bold = document.createElement('b');
        bold.textContent = 'Tender';
        nameElement.replaceChildren('Golden ', bold);
      } else nameElement.textContent = name;
      const initial = preview.querySelector('[data-preview-initial]');
      if (initial) {
        initial.hidden = selectedImages.logo || (showName.checked && !defaultName);
        initial.textContent = name.split(/\s+/).slice(0, 2).map(word => word[0] || '').join('').toUpperCase();
      }
      const savedLogo = preview.querySelector('[data-preview-saved-logo]');
      if (savedLogo) savedLogo.hidden = selectedImages.logo;
      preview.querySelector('[data-preview-upload="logo"]').hidden = !selectedImages.logo;
      const savedName = preview.querySelector('[data-preview-saved-wordmark]');
      if (savedName) {
        savedName.hidden = !showName.checked || !imageName || selectedImages.wordmark;
        savedName.alt = name;
      }
      preview.querySelector('[data-preview-upload="wordmark"]').hidden = !showName.checked || !imageName || !selectedImages.wordmark;
    }
    const messages = [];
    if (selectedImages.logo) messages.push('Save logo to apply the selected logo.');
    if (selectedImages.wordmark) messages.push('Save text PNG to apply the selected name image.');
    uploadStatus.textContent = messages.join(' ');
    uploadStatus.hidden = !messages.length;
  };
  brandLayout.addEventListener('input', event => {
    let field = event.target;
    if (field.dataset.brandExact) {
      if (!field.validity.valid || field.value === '') return;
      const slider = brandLayout.elements.namedItem(field.dataset.brandExact);
      slider.value = field.value;
      field = slider;
    }
    const device = field.dataset.brandDeviceControl;
    if (device) showDevice(device);
    updatePreview();
  });
  const versionName = brandLayout.elements.namedItem('versionName');
  const saveVersion = brandLayout.querySelector('[data-brand-version-save]');
  versionName?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      brandLayout.requestSubmit(saveVersion);
    }
  });
  brandLayout.addEventListener('submit', event => {
    if (!event.submitter?.hasAttribute('data-brand-version-save')) return;
    if (selectedImages.logo || selectedImages.wordmark) {
      event.preventDefault();
      uploadStatus.hidden = false;
      uploadStatus.textContent = 'Save the selected logo or text PNG upload before creating a branding version.';
      uploadStatus.scrollIntoView({ block: 'nearest' });
    }
  });
  for (const kind of ['logo', 'wordmark']) {
    const input = document.querySelector('input[name="' + kind + '"]');
    input?.addEventListener('change', async () => {
      selectedImages[kind] = false;
      if (kind === 'wordmark' && !savedWordmark) {
        imageOption.disabled = true;
        wordmarkMode.value = 'text';
      }
      updatePreview();
      const file = input.files?.[0];
      const types = kind === 'wordmark' ? ['image/png'] : ['image/png', 'image/jpeg', 'image/webp'];
      if (!file || file.size > 2 * 1024 * 1024 || !types.includes(file.type)) return;
      try {
        const bitmap = await window.createImageBitmap(file);
        try {
          if (input.files?.[0] !== file || bitmap.width * bitmap.height > 12_000_000) return;
          const scale = Math.min(1, 640 / bitmap.width, 320 / bitmap.height);
          for (const canvas of panel.querySelectorAll('[data-preview-upload="' + kind + '"]')) {
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          }
          selectedImages[kind] = true;
          if (kind === 'wordmark') {
            imageOption.disabled = false;
            wordmarkMode.value = 'image';
            showName.checked = true;
          }
          updatePreview();
        } finally { bitmap.close(); }
      } catch { /* The upload form validates the selected image on save. */ }
    });
  }
  const topbar = document.querySelector('.workspace-topbar');
  if (topbar && window.ResizeObserver) {
    new window.ResizeObserver(() => {
      panel.style.setProperty('--preview-top', topbar.getBoundingClientRect().height + 'px');
    }).observe(topbar);
  }
  updatePreview();
}

for (const cardEditor of document.querySelectorAll('[data-service-editor], [data-card-editor]')) {
  const list = cardEditor.querySelector('[data-service-list]');
  const template = cardEditor.querySelector('[data-service-template]');
  const add = cardEditor.querySelector('[data-service-add]');
  const count = cardEditor.querySelector('[data-service-count]');
  const empty = cardEditor.querySelector('[data-service-empty]');
  const rawMax = Number(cardEditor.dataset.maxCards);
  const maxCards = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : Infinity;
  const focusName = cardEditor.dataset.focusName || 'cardTitle';
  const updateCards = () => {
    const cards = [...list.querySelectorAll('[data-service-card]')];
    cards.forEach((card, index) => {
      card.querySelector('[data-service-number]').textContent = String(index + 1);
      card.querySelector('[data-service-move="up"]').disabled = index === 0;
      card.querySelector('[data-service-move="down"]').disabled = index === cards.length - 1;
    });
    count.textContent = String(cards.length);
    add.disabled = cards.length >= maxCards;
    empty.hidden = cards.length > 0;
  };
  add.addEventListener('click', () => {
    if (list.children.length >= maxCards) return;
    const card = template.content.firstElementChild.cloneNode(true);
    list.append(card);
    updateCards();
    card.querySelector(`input[name="${focusName}"]`)?.focus();
  });
  list.addEventListener('click', event => {
    const action = event.target.closest('button[data-service-move], button[data-service-remove]');
    if (!action) return;
    const card = action.closest('[data-service-card]');
    if (action.hasAttribute('data-service-remove')) card.remove();
    else if (action.dataset.serviceMove === 'up' && card.previousElementSibling) card.previousElementSibling.before(card);
    else if (action.dataset.serviceMove === 'down' && card.nextElementSibling) card.nextElementSibling.after(card);
    updateCards();
  });
  updateCards();
}

const noticeSections = document.querySelector('.notice-section-nav');
if (noticeSections) {
  const syncNoticeSection = () => {
    const current = window.location.hash || '#overview';
    for (const link of noticeSections.querySelectorAll('a')) {
      if (link.hash === current) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  };
  window.addEventListener('hashchange', syncNoticeSection);
  syncNoticeSection();
}

const wide = window.matchMedia('(width > 58rem)');
const adaptFilters = () => {
  for (const panel of document.querySelectorAll('[data-desktop-open]')) panel.open = wide.matches;
};
adaptFilters();
wide.addEventListener('change', adaptFilters);

for (const menu of document.querySelectorAll('.workspace-menu')) {
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menu.open) {
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
}

for (const menu of document.querySelectorAll('.mobile-nav')) {
  const trigger = menu.querySelector('summary');
  const nav = menu.querySelector('nav');
  const dialog = menu.closest('.masthead')?.querySelector('.site-menu-dialog');
  if (!trigger || !nav || !dialog?.showModal) continue;
  const content = dialog.querySelector('.site-menu-content');
  const close = dialog.querySelector('.site-menu-close');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const desktop = window.matchMedia('(width > 80rem)');
  const icons = {
    '/tenders': '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    '/services': '<rect x="3" y="7" width="18" height="14" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18"/>',
    '/pricing': '<path d="M20 13 13 20 3 10V4h6z"/><circle cx="7.5" cy="7.5" r="1"/>',
    '/about': '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v1"/>',
    '/help': '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4 2c-1.2.8-1.5 1.4-1.5 3m0 3h.01"/>',
    '/contact': '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/>',
    '/notifications': '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
    '/account': '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    '/login': '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  };
  for (const link of nav.querySelectorAll('a')) {
    const path = icons[link.getAttribute('href')] || '<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/>';
    const icon = document.createElement('span');
    icon.className = 'site-menu-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + path + '</svg>';
    link.prepend(icon);
  }
  const sectionLabel = name => {
    const label = document.createElement('p');
    label.className = 'site-menu-label';
    label.textContent = name;
    return label;
  };
  nav.querySelector('.mobile-account')?.prepend(sectionLabel('Account'));
  nav.prepend(sectionLabel('Explore'));
  content.append(nav);
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-controls', dialog.id);
  trigger.setAttribute('aria-expanded', 'false');
  let closeTimer;
  const finishClose = () => {
    window.clearTimeout(closeTimer);
    dialog.close();
    trigger.setAttribute('aria-expanded', 'false');
    dialog.classList.remove('is-closing');
    document.body.classList.remove('site-menu-open');
    if (!desktop.matches) trigger.focus();
  };
  const closeMenu = () => {
    if (!dialog.open || dialog.classList.contains('is-closing')) return;
    if (reducedMotion.matches) { finishClose(); return; }
    dialog.classList.add('is-closing');
    closeTimer = window.setTimeout(finishClose, 200);
  };
  trigger.addEventListener('click', event => {
    event.preventDefault();
    if (dialog.open) return;
    dialog.showModal();
    trigger.setAttribute('aria-expanded', 'true');
    content.scrollTop = 0;
    document.body.classList.add('site-menu-open');
    close.focus();
  });
  close.addEventListener('click', closeMenu);
  dialog.addEventListener('cancel', event => { event.preventDefault(); closeMenu(); });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeMenu();
  });
  desktop.addEventListener('change', () => {
    if (desktop.matches && dialog.open) finishClose();
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  const search = document.querySelector('input[type="search"]');
  if (search) {
    event.preventDefault();
    search.focus();
  }
});

const setupRow = document.querySelector('.setup-code-row');
for (const form of document.querySelectorAll('[data-attachment-actions]')) {
  form.addEventListener('submit', event => {
    if (event.submitter?.value === 'remove' && !window.confirm('Permanently remove this attached file?')) event.preventDefault();
  });
}
const accountRole = document.querySelector('[data-account-role]');
if (accountRole) {
  const passwordField = document.querySelector('[data-account-password]');
  const input = passwordField.querySelector('input');
  const updatePasswordField = () => {
    const needsPassword = ['user', 'salesman'].includes(accountRole.value);
    passwordField.hidden = !needsPassword;
    input.disabled = !needsPassword;
    input.required = needsPassword;
    for (const field of ['phone', 'state', 'city']) {
      accountRole.form.elements.namedItem(field).required = accountRole.value === 'salesman';
    }
  };
  accountRole.addEventListener('change', updatePasswordField);
  updatePasswordField();
}
const categoryInput = document.querySelector('[data-tender-category-input]');
const subcategoryInput = document.querySelector('[data-tender-subcategory-input]');
const subcategoryList = document.getElementById('tender-subcategory-suggestions');
const subcategoryTemplate = document.getElementById('tender-subcategory-options');
if (categoryInput && subcategoryInput && subcategoryList && subcategoryTemplate) {
  const allOptions = [...subcategoryTemplate.content.querySelectorAll('option')].map((option) => ({
    value: option.value,
    parent: (option.dataset.parent || '').toLowerCase(),
  }));
  const syncSubcategorySuggestions = () => {
    const chosen = categoryInput.value.trim().toLowerCase();
    const matched = chosen ? allOptions.filter((option) => option.parent === chosen) : [];
    const visible = matched.length ? matched : allOptions;
    const seen = new Set();
    const nodes = [];
    for (const item of visible) {
      if (seen.has(item.value)) continue;
      seen.add(item.value);
      const option = document.createElement('option');
      option.value = item.value;
      nodes.push(option);
    }
    subcategoryList.replaceChildren(...nodes);
  };
  categoryInput.addEventListener('input', syncSubcategorySuggestions);
  categoryInput.addEventListener('change', syncSubcategorySuggestions);
  syncSubcategorySuggestions();
}
const copyActivation = document.querySelector('[data-copy-activation]');
if (copyActivation && window.navigator.clipboard) {
  copyActivation.hidden = false;
  copyActivation.addEventListener('click', async () => {
    const input = document.querySelector('[data-activation-link]');
    const status = document.querySelector('[data-copy-status]');
    try {
      await window.navigator.clipboard.writeText(input.value);
      status.textContent = 'Activation link copied.';
    } catch {
      input.select();
      status.textContent = 'Copy the selected activation link.';
    }
  });
}
const setupCode = setupRow?.querySelector('.setup-code');
if (setupRow && setupCode && window.navigator?.clipboard) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button secondary button-sm';
  button.textContent = 'Copy key';
  button.addEventListener('click', async () => {
    await window.navigator.clipboard.writeText(setupCode.textContent || '').catch(() => {});
    button.textContent = 'Copied';
    window.setTimeout(() => { button.textContent = 'Copy key'; }, 1800);
  });
  setupRow.appendChild(button);
}
for (const master of document.querySelectorAll('[data-select-all]')) {
  const group = master.dataset.selectAll;
  const items = [...document.querySelectorAll(`[data-bulk-item="${group}"]`)];
  const submit = document.querySelector(`[data-bulk-submit="${group}"]`);
  const count = document.querySelector(`[data-bulk-count="${group}"]`);
  const syncBulk = () => {
    const selected = items.filter((item) => item.checked).length;
    master.checked = items.length > 0 && selected === items.length;
    master.indeterminate = selected > 0 && selected < items.length;
    if (submit) submit.disabled = selected === 0;
    if (count) count.textContent = selected ? `${selected} selected` : '';
  };
  master.addEventListener('change', () => {
    for (const item of items) item.checked = master.checked;
    syncBulk();
  });
  for (const item of items) item.addEventListener('change', syncBulk);
  syncBulk();
}
const applyAllCorrectionsBox = document.querySelector('[data-apply-all-corrections]');
if (applyAllCorrectionsBox) {
  const masterCorrections = document.querySelector('[data-select-all="import-corrections"]');
  const correctionItems = [...document.querySelectorAll('[data-bulk-item="import-corrections"]')];
  applyAllCorrectionsBox.addEventListener('change', () => {
    for (const item of correctionItems) item.checked = applyAllCorrectionsBox.checked;
    if (masterCorrections) {
      masterCorrections.checked = applyAllCorrectionsBox.checked && correctionItems.length > 0;
      masterCorrections.indeterminate = false;
    }
    const count = document.querySelector('[data-bulk-count="import-corrections"]');
    if (count) count.textContent = applyAllCorrectionsBox.checked && correctionItems.length ? `${correctionItems.length} selected` : '';
  });
}

const permissionEditor = document.querySelector('[data-permission-editor]');
if (permissionEditor) {
  const boxes = [...permissionEditor.querySelectorAll('input[name="permissions"]')];
  const count = permissionEditor.querySelector('[data-permission-count]');
  const refresh = () => { count.textContent = String(boxes.filter(box => box.checked).length); };
  permissionEditor.addEventListener('change', refresh);
  permissionEditor.querySelector('[data-permission-all]').addEventListener('click', () => {
    boxes.forEach(box => { box.checked = true; });
    refresh();
  });
  permissionEditor.querySelector('[data-permission-none]').addEventListener('click', () => {
    boxes.forEach(box => { box.checked = false; });
    refresh();
  });
}

const workspaceAccess = document.querySelector('[data-workspace-access]');
if (workspaceAccess) {
  let checkingAccess = false;
  const checkAccess = async () => {
    if (checkingAccess || document.hidden) return;
    checkingAccess = true;
    try {
      const response = await window.fetch('/api/workspace-access', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        const { access } = await response.json();
        if (access !== workspaceAccess.dataset.workspaceAccess) window.location.replace(window.location.href);
      }
    } catch {
      // A temporary connection failure should leave the workspace open.
    } finally {
      checkingAccess = false;
    }
  };
  window.setInterval(checkAccess, 3000);
  document.addEventListener('visibilitychange', checkAccess);
  window.addEventListener('pageshow', checkAccess);
}

const attendancePresence = document.querySelector('[data-attendance-csrf]');
if (attendancePresence) {
  let sendingPresence = false;
  let focused = document.hasFocus();
  const isPresent = () => !document.hidden && focused && document.hasFocus();
  let wasPresent = isPresent();
  let pendingPresence = null;
  const sendPresence = async (leaving = false) => {
    if ((!leaving && !isPresent()) || !window.navigator.onLine) return;
    if (sendingPresence) {
      pendingPresence = leaving;
      return;
    }
    sendingPresence = true;
    try {
      await window.fetch('/api/attendance/presence', {
        method: 'POST', cache: 'no-store', keepalive: leaving,
        body: new window.URLSearchParams({ _csrf: attendancePresence.dataset.attendanceCsrf, activity: leaving ? 'away' : 'active' }),
      });
    } catch {
      // A visible tab will retry on its next heartbeat.
    } finally {
      sendingPresence = false;
      if (pendingPresence !== null) {
        const leavingTab = pendingPresence;
        pendingPresence = null;
        sendPresence(leavingTab && !isPresent());
      }
    }
  };
  const presenceChanged = () => {
    const present = isPresent();
    if (present || wasPresent) sendPresence(!present);
    wasPresent = present;
  };
  // Some browsers do not dispatch blur consistently when another desktop app covers the window.
  const checkApplicationFocus = () => {
    focused = document.hasFocus();
    if (isPresent() !== wasPresent) presenceChanged();
  };
  window.setInterval(checkApplicationFocus, 1000);
  window.setInterval(() => sendPresence(), 10_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) focused = document.hasFocus(); presenceChanged(); });
  window.addEventListener('pageshow', () => { focused = document.hasFocus(); presenceChanged(); });
  window.addEventListener('pagehide', () => {
    if (wasPresent) {
      wasPresent = false;
      sendPresence(true);
    }
  });
  window.addEventListener('online', () => sendPresence());
  window.addEventListener('focus', () => { focused = true; presenceChanged(); });
  window.addEventListener('blur', () => { focused = false; presenceChanged(); });
  sendPresence();
}

const attendanceReport = document.querySelector('[data-attendance-report]');
if (attendanceReport) {
  const filters = attendanceReport.querySelector('[data-attendance-filters]');
  if (filters && window.matchMedia('(max-width: 46rem)').matches) filters.open = false;
  let refreshing = false;
  const refreshAttendance = async () => {
    if (document.hidden || refreshing) return;
    refreshing = true;
    try {
      const response = await window.fetch(window.location.href, {
        headers: { 'X-Attendance-Refresh': '1' }, cache: 'no-store',
      });
      if (!response.ok || response.redirected) return;
      const html = await response.text();
      const parsed = new window.DOMParser().parseFromString(html, 'text/html');
      const next = parsed.querySelector('[data-attendance-report]');
      if (next) {
        for (const section of attendanceReport.querySelectorAll('[data-attendance-live]')) {
          const replacement = next.querySelector(`[data-attendance-live="${section.dataset.attendanceLive}"]`);
          if (!replacement) continue;
          if (replacement.outerHTML === section.outerHTML) continue;
          const focused = section.contains(document.activeElement) ? document.activeElement : null;
          if (focused?.matches('input, select, textarea, [contenteditable]')) continue;
          const focusedHref = focused?.closest('a')?.getAttribute('href');
          const scrollPositions = [...section.querySelectorAll('.table-wrap')].map(table => table.scrollLeft);
          const updated = replacement.cloneNode(true);
          section.replaceWith(updated);
          updated.querySelectorAll('.table-wrap').forEach((table, index) => { table.scrollLeft = scrollPositions[index] || 0; });
          if (focusedHref) [...updated.querySelectorAll('a')].find(link => link.getAttribute('href') === focusedHref)?.focus({ preventScroll: true });
        }
      }
    } catch {
      // Skip transient refresh failures; the next interval retries safely.
    } finally {
      refreshing = false;
    }
  };
  window.setInterval(refreshAttendance, 5000);
  document.addEventListener('visibilitychange', refreshAttendance);
  window.addEventListener('online', refreshAttendance);
}

const padCountdown = value => String(value).padStart(2, '0');
const formatRemainingCountdown = (targetMs) => {
  const diff = targetMs - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return 'Closed';
  const totalSeconds = Math.floor(diff / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${padCountdown(hours)}h ${padCountdown(minutes)}m ${padCountdown(seconds)}s left`;
  if (hours > 0) return `${hours}h ${padCountdown(minutes)}m ${padCountdown(seconds)}s left`;
  return `${minutes}m ${padCountdown(seconds)}s left`;
};

let liveRefreshInFlight = false;
let lastExpiryRefreshAt = 0;
const refreshLiveRegions = async () => {
  const regions = [...document.querySelectorAll('[data-live-region]')];
  if (!regions.length || document.hidden || liveRefreshInFlight) return;
  liveRefreshInFlight = true;
  try {
    const response = await window.fetch(window.location.href, {
      headers: { 'X-Live-Refresh': '1' },
      cache: 'no-store',
    });
    if (!response.ok || response.redirected) return;
    const html = await response.text();
    const parsed = new window.DOMParser().parseFromString(html, 'text/html');
    let changed = false;
    for (const current of regions) {
      const key = current.dataset.liveRegion;
      const next = parsed.querySelector(`[data-live-region="${key}"]`);
      if (!next) continue;
      if (next.dataset.liveSignature && next.dataset.liveSignature === current.dataset.liveSignature) continue;
      const focused = current.contains(document.activeElement) ? document.activeElement : null;
      if (focused?.matches('input, select, textarea, [contenteditable]')) continue;
      const focusedHref = focused?.closest('a')?.getAttribute('href');
      const replacement = next.cloneNode(true);
      current.replaceWith(replacement);
      changed = true;
      if (focusedHref) [...replacement.querySelectorAll('a')].find(link => link.getAttribute('href') === focusedHref)?.focus({ preventScroll: true });
    }
    if (changed) tickCountdowns();
  } catch {
    // Retry cleanly on next interval when connectivity resumes.
  } finally {
    liveRefreshInFlight = false;
  }
};

function tickCountdowns() {
  const targets = [...document.querySelectorAll('[data-countdown-at]')];
  if (!targets.length) return;
  let expired = false;
  const now = Date.now();
  for (const el of targets) {
    const targetMs = Date.parse(el.dataset.countdownAt);
    const label = el.querySelector('[data-countdown-text]') || el;
    if (Number.isFinite(targetMs) && targetMs <= now) expired = true;
    label.textContent = formatRemainingCountdown(targetMs);
  }
  if (expired && now - lastExpiryRefreshAt > 2000) {
    lastExpiryRefreshAt = now;
    void refreshLiveRegions();
  }
}

if (document.querySelector('[data-countdown-at]') || document.querySelector('[data-live-region]')) {
  tickCountdowns();
  window.setInterval(tickCountdowns, 1000);
}
if (document.querySelector('[data-live-region]')) {
  window.setInterval(() => void refreshLiveRegions(), 15_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshLiveRegions();
  });
  window.addEventListener('online', () => void refreshLiveRegions());
}

// Smoothly auto-scroll overflowing Explore cards while pausing whenever the user scrolls, hovers or focuses.
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const autoScrollState = new WeakMap();
function attachAutoScroll(box) {
  if (autoScrollState.has(box)) return;
  const state = { paused: false, manualUntil: 0, pauseUntil: 0, acc: 0, expectedTop: box.scrollTop };
  autoScrollState.set(box, state);
  box.addEventListener('mouseenter', () => { state.paused = true; });
  box.addEventListener('mouseleave', () => { state.paused = false; });
  box.addEventListener('focusin', () => { state.paused = true; });
  box.addEventListener('focusout', () => { state.paused = false; });
  box.addEventListener('touchstart', () => { state.manualUntil = Date.now() + 2500; }, { passive: true });
  box.addEventListener('wheel', () => { state.manualUntil = Date.now() + 2500; }, { passive: true });
  box.addEventListener('scroll', () => {
    if (Math.abs(box.scrollTop - state.expectedTop) > 2) {
      state.manualUntil = Date.now() + 2500;
      state.expectedTop = box.scrollTop;
      state.acc = 0;
    }
  }, { passive: true });
}
function scanAutoScrollBoxes() {
  for (const box of document.querySelectorAll('[data-auto-scroll]')) attachAutoScroll(box);
}
scanAutoScrollBoxes();
if (!reducedMotion.matches && document.querySelector('[data-auto-scroll]')) {
  let lastFrame = window.performance.now();
  const stepAutoScroll = (now) => {
    const dt = Math.min(100, Math.max(0, now - lastFrame));
    lastFrame = now;
    const wall = Date.now();
    for (const box of document.querySelectorAll('[data-auto-scroll]')) {
      attachAutoScroll(box);
      const state = autoScrollState.get(box);
      const maxScroll = box.scrollHeight - box.clientHeight;
      if (maxScroll <= 2 || document.hidden || state.paused || wall < state.manualUntil || wall < state.pauseUntil) continue;
      if (box.scrollTop >= maxScroll - 1) {
        box.scrollTop = 0;
        state.expectedTop = 0;
        state.acc = 0;
        state.pauseUntil = wall + 1200;
        continue;
      }
      state.acc += (dt / 1000) * 24;
      if (state.acc >= 1) {
        const px = Math.floor(state.acc);
        state.acc -= px;
        box.scrollTop = Math.min(maxScroll, box.scrollTop + px);
        state.expectedTop = box.scrollTop;
        if (box.scrollTop >= maxScroll - 1) state.pauseUntil = wall + 1200;
      }
    }
    window.requestAnimationFrame(stepAutoScroll);
  };
  window.requestAnimationFrame(stepAutoScroll);
}

// Package selection cards & payment proof file feedback on public and workspace pricing pages.
const planSelect = document.querySelector('[data-pricing-select]');
const planButtons = [...document.querySelectorAll('[data-select-plan]')];
const planCards = [...document.querySelectorAll('[data-pricing-card]')];
if (planSelect && planCards.length) {
  const summaryName = document.querySelector('[data-summary-name]');
  const summaryMeta = document.querySelector('[data-summary-meta]');
  const requestSection = document.getElementById('pricing-request-form');
  const syncSelectedPlan = (planId, { scroll = false } = {}) => {
    if (!planId) return;
    planSelect.value = planId;
    for (const card of planCards) {
      const active = card.dataset.pricingCard === planId;
      card.classList.toggle('is-selected', active);
      const btn = card.querySelector('[data-select-plan]');
      if (btn) {
        btn.textContent = active ? 'Selected package' : 'Select package';
        btn.classList.toggle('secondary', !active);
      }
    }
    const option = planSelect.options[planSelect.selectedIndex];
    if (option && summaryName && summaryMeta) {
      summaryName.textContent = option.dataset.planName || option.textContent;
      summaryMeta.textContent = [option.dataset.planPrice, option.dataset.planDuration, option.dataset.planGst].filter(Boolean).join(' · ');
    }
    if (scroll && requestSection) {
      requestSection.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'start' });
      const firstInput = requestSection.querySelector('input[name="firstName"]');
      if (firstInput) window.setTimeout(() => firstInput.focus({ preventScroll: true }), 180);
    }
  };
  for (const button of planButtons) {
    button.addEventListener('click', () => syncSelectedPlan(button.dataset.selectPlan, { scroll: true }));
  }
  planSelect.addEventListener('change', () => syncSelectedPlan(planSelect.value));
  syncSelectedPlan(planSelect.value);
}

for (const proofInput of document.querySelectorAll('[data-proof-input]')) {
  const statusEl = proofInput.closest('label')?.querySelector('[data-proof-status]');
  if (!statusEl) continue;
  const defaultHint = statusEl.textContent;
  proofInput.addEventListener('change', () => {
    const file = proofInput.files?.[0];
    if (!file) {
      statusEl.textContent = defaultHint;
      return;
    }
    const sizeKb = Math.max(1, Math.round(file.size / 1024));
    const sizeLabel = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${sizeKb} KB`;
    statusEl.textContent = `Selected image: ${file.name} (${sizeLabel})`;
  });
}

// Reorder Homepage & Services page sections up or down cleanly.
for (const orderEditor of document.querySelectorAll('[data-order-editor]')) {
  const list = orderEditor.querySelector('[data-order-list]');
  if (!list) continue;
  const syncOrder = () => {
    const rows = [...list.querySelectorAll('[data-order-item]')];
    rows.forEach((row, index) => {
      const num = row.querySelector('[data-order-number]');
      if (num) num.textContent = String(index + 1);
      const up = row.querySelector('[data-order-move="up"]');
      const down = row.querySelector('[data-order-move="down"]');
      if (up) up.disabled = index === 0;
      if (down) down.disabled = index === rows.length - 1;
    });
  };
  list.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-order-move]');
    if (!btn) return;
    const row = btn.closest('[data-order-item]');
    if (!row) return;
    if (btn.dataset.orderMove === 'up' && row.previousElementSibling) row.previousElementSibling.before(row);
    else if (btn.dataset.orderMove === 'down' && row.nextElementSibling) row.nextElementSibling.after(row);
    syncOrder();
  });
  syncOrder();
}

// Website gradient editor: apply local previews without changing the saved website until submission.
for (const card of document.querySelectorAll('[data-gradient-card]')) {
  const type = card.querySelector('[data-gradient-type]');
  const angle = card.querySelector('[data-gradient-angle]');
  const angleValue = card.querySelector('[data-gradient-angle-value]');
  const glassFields = [...card.querySelectorAll('[data-glass-field]')];
  const glassControls = card.querySelector('[data-glass-controls]');
  const positionControls = card.querySelector('[data-position-controls]');
  const positionFields = [...card.querySelectorAll('[data-position-field]')];
  const linearControls = card.querySelector('[data-linear-controls]');
  const colors = [...card.querySelectorAll('[data-gradient-color]')];
  const previews = card.querySelectorAll('[data-gradient-preview]');
  const pickerFor = field => card.querySelector(`[data-gradient-picker="${field.dataset.gradientColor}"]`);
  const update = () => {
    const [start, end] = colors.map(field => /^#[0-9a-f]{6}$/i.test(field.value) ? field.value : pickerFor(field).value);
    const glass = Object.fromEntries(glassFields.map(field => [field.dataset.glassField, Number(field.value)]));
    const position = Object.fromEntries(positionFields.map(field => [field.dataset.positionField, Number(field.value)]));
    const alpha = Math.round(glass.opacity * 2.55).toString(16).padStart(2, '0');
    const image = type.value === 'glass' ? `linear-gradient(125deg, transparent 12%, rgb(255 255 255 / ${(glass.shine / 100).toFixed(2)}) 24%, transparent 39%), radial-gradient(ellipse at 95% 0%, rgb(167 211 255 / ${(glass.shine / 250).toFixed(2)}), transparent 55%), radial-gradient(ellipse at 0% 100%, rgb(255 205 134 / ${(glass.shine / 250).toFixed(2)}), transparent 50%), linear-gradient(${angle.value}deg, ${start}${alpha}, ${end}${alpha})`
      : type.value === 'halo' ? `radial-gradient(ellipse at ${position.x}% ${position.y}%, ${start} 0%, color-mix(in srgb, ${start.toUpperCase() === '#FFE5AC' ? '#FFEBBF' : `color-mix(in srgb, ${start} 65%, ${end})`} 56%, transparent) 27%, transparent 59%), linear-gradient(180deg, ${end} 0%, #F2F3F5 100%)`
      : type.value === 'solid' ? `linear-gradient(${start}, ${start})`
      : type.value === 'radial' ? `radial-gradient(ellipse at ${position.x}% ${position.y}%, ${start}, ${end})`
        : `linear-gradient(${angle.value}deg, ${start}, ${end})`;
    glassControls.hidden = type.value !== 'glass';
    positionControls.hidden = !['radial', 'halo'].includes(type.value);
    linearControls.hidden = !['linear', 'glass'].includes(type.value);
    for (const field of positionFields) {
      card.querySelector(`[data-position-value="${field.dataset.positionField}"]`).textContent = field.value + '%';
    }
    for (const field of glassFields) {
      card.querySelector(`[data-glass-value="${field.dataset.glassField}"]`).textContent = field.value + field.dataset.unit;
    }
    for (const preview of previews) {
      preview.style.backgroundImage = image;
      if (preview.classList.contains('gradient-live-preview')) {
        const isGlass = type.value === 'glass';
        preview.classList.toggle('is-glass', isGlass);
        preview.style.backdropFilter = isGlass ? `blur(${glass.blur}px)` : '';
      }
    }
    angleValue.textContent = `${angle.value}°`;
  };
  for (const field of colors) {
    const picker = pickerFor(field);
    picker.addEventListener('input', () => { field.value = picker.value.toUpperCase(); update(); });
    field.addEventListener('input', () => {
      if (/^#[0-9a-f]{6}$/i.test(field.value)) picker.value = field.value;
      update();
    });
  }
  for (const field of [...glassFields, ...positionFields]) field.addEventListener('input', update);
  type.addEventListener('change', update);
  angle.addEventListener('input', update);
  const versionSelect = card.querySelector('[data-gradient-version-select]');
  if (versionSelect) {
    const codePanel = card.querySelector('[data-saved-gradient-code]');
    const code = card.querySelector('[data-gradient-code]');
    const showCode = () => {
      const option = versionSelect.selectedOptions[0];
      codePanel.hidden = !option?.dataset.css;
      code.textContent = option?.dataset.css ? `background-image: ${option.dataset.css};` : '';
    };
    versionSelect.addEventListener('change', () => {
      const option = versionSelect.selectedOptions[0];
      if (option?.dataset.config) {
        const config = JSON.parse(option.dataset.config);
        type.value = config.type;
        angle.value = config.angle;
        for (const field of colors) {
          field.value = config[field.dataset.gradientColor];
          pickerFor(field).value = field.value;
        }
        for (const field of glassFields) field.value = config[field.dataset.glassField];
        for (const field of positionFields) field.value = config[field.dataset.positionField];
        update();
      }
      showCode();
    });
    showCode();
  }
  card.querySelector('[data-gradient-reset]').addEventListener('click', () => {
    type.value = card.dataset.gradientDefaultType || 'linear';
    for (const field of glassFields) field.value = { blur: 16, opacity: 72, shine: 35 }[field.dataset.glassField];
    angle.value = card.dataset.gradientDefaultAngle;
    for (const field of positionFields) field.value = field.dataset.positionField === 'x'
      ? card.dataset.gradientDefaultX : card.dataset.gradientDefaultY;
    for (const field of colors) {
      field.value = field.dataset.gradientColor === 'start' ? card.dataset.gradientDefaultStart : card.dataset.gradientDefaultEnd;
      pickerFor(field).value = field.value;
    }
    update();
  });
  card.addEventListener('invalid', () => { card.open = true; }, true);
  update();
}

// Submit only edited surfaces. The server fills the remaining surfaces from
// the published settings when saving or creating a version.
const gradientEditor = document.querySelector('[data-gradient-editor]');
if (gradientEditor) {
  const cards = [...gradientEditor.querySelectorAll('[data-gradient-card]')];
  const fields = card => [...card.querySelectorAll('input[name], select[name]')];
  const snapshot = card => JSON.stringify(fields(card).map(field => [field.name, field.value]));
  const initial = new Map(cards.map(card => [card, snapshot(card)]));
  const marker = document.createElement('input');
  marker.type = 'hidden';
  marker.name = 'gradientPartial';
  marker.value = '1';
  marker.disabled = true;
  gradientEditor.append(marker);
  gradientEditor.addEventListener('submit', event => {
    if (event.submitter?.formNoValidate) return;
    marker.disabled = false;
    for (const card of cards) {
      if (!card.hasAttribute('data-gradient-changed') && snapshot(card) === initial.get(card)) {
        for (const field of fields(card)) field.disabled = true;
      }
    }
  });
  window.addEventListener('pageshow', () => {
    marker.disabled = true;
    for (const card of cards) for (const field of fields(card)) field.disabled = false;
  });
}

// Reopen the card after applying a saved version.
if (location.hash.startsWith('#gradient-')) {
  const card = document.getElementById(location.hash.slice(1));
  if (card?.matches('[data-gradient-card]')) card.open = true;
}

// Website theme editor: sync color pickers with hex inputs and live-update theme preview.
const themeEditor = document.querySelector('[data-theme-editor]');
if (themeEditor) {
  const preview = themeEditor.querySelector('[data-theme-preview]');
  const card = themeEditor.querySelector('[data-theme-preview-card]');
  const heading = themeEditor.querySelector('[data-theme-preview-heading]');
  const text = themeEditor.querySelector('[data-theme-preview-text]');
  const btn = themeEditor.querySelector('[data-theme-preview-btn]');
  const fontInput = themeEditor.querySelector('[data-theme-font]');
  const hexValue = (key, fallback) => {
    const raw = themeEditor.querySelector(`[data-color-hex="${key}"]`)?.value?.trim() || '';
    return /^#[0-9A-Fa-f]{6}$/.test(raw) ? raw.toUpperCase() : fallback;
  };
  const syncThemePreview = () => {
    const bg = hexValue('themeBgColor', '#FFFFFF');
    const ink = hexValue('themeTextColor', '#252525');
    const cardBg = hexValue('themeCardColor', '#F2F3F5');
    const btnBg = hexValue('themeBtnBgColor', '#F5A000');
    const btnText = hexValue('themeBtnTextColor', '#252525');
    const btnBorder = hexValue('themeBtnColor', '#F5A000');
    const fontName = fontInput?.value?.trim().replace(/[^A-Za-z0-9 ,'"-]/g, '') || 'Inter';
    if (preview) {
      preview.style.backgroundColor = bg;
      preview.style.fontFamily = `"${fontName}", "Inter", system-ui, sans-serif`;
    }
    if (card) card.style.backgroundColor = cardBg;
    if (heading) heading.style.color = ink;
    if (text) text.style.color = ink;
    if (btn) {
      btn.style.backgroundColor = btnBg;
      btn.style.color = btnText;
      btn.style.borderColor = btnBorder;
    }
  };
  for (const picker of themeEditor.querySelectorAll('[data-color-picker]')) {
    const key = picker.dataset.colorPicker;
    const hex = themeEditor.querySelector(`[data-color-hex="${key}"]`);
    if (!hex) continue;
    picker.addEventListener('input', () => {
      hex.value = picker.value.toUpperCase();
      syncThemePreview();
    });
    hex.addEventListener('input', () => {
      if (/^#[0-9A-Fa-f]{6}$/.test(hex.value.trim())) picker.value = hex.value.trim();
      syncThemePreview();
    });
  }
  fontInput?.addEventListener('input', syncThemePreview);
  syncThemePreview();

  const browser = themeEditor.querySelector('[data-google-fonts-browser]');
  if (browser && fontInput) {
    const searchInput = browser.querySelector('[data-font-search]');
    const categorySelect = browser.querySelector('[data-font-category]');
    const fontSelect = browser.querySelector('[data-font-directory]');
    const countEl = browser.querySelector('[data-font-count]');
    const googleToggle = themeEditor.querySelector('[data-theme-google-toggle]');
    const datalist = document.getElementById('theme-font-suggestions');
    let catalog = [...fontSelect.options].map((option) => ({ f: option.value, c: '' }));

    const loadPreviewFontStylesheet = (fontName) => {
      const clean = (fontName || '').trim();
      if (!clean || ['inter', 'system ui', 'system-ui', 'arial', 'georgia'].includes(clean.toLowerCase())) return;
      let link = document.querySelector('link[data-theme-preview-font]');
      if (!link) {
        link = document.createElement('link');
        link.rel = 'stylesheet';
        link.dataset.themePreviewFont = '1';
        document.head.appendChild(link);
      }
      link.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(clean)}:wght@400;500;600;700&display=swap`;
    };

    const renderFontsList = () => {
      const q = (searchInput?.value || '').trim().toLowerCase();
      const cat = categorySelect?.value || '';
      const filtered = catalog.filter((item) => (!cat || item.c === cat) && (!q || item.f.toLowerCase().includes(q)));
      const frag = document.createDocumentFragment();
      const current = fontInput.value.trim().toLowerCase();
      for (const item of filtered) {
        const opt = document.createElement('option');
        opt.value = item.f;
        opt.textContent = item.c ? `${item.f} (${item.c})` : item.f;
        if (item.f.toLowerCase() === current) opt.selected = true;
        frag.appendChild(opt);
      }
      fontSelect.replaceChildren(frag);
      if (countEl) countEl.textContent = `${filtered.length.toLocaleString('en-IN')} Google Fonts shown`;
    };

    fontSelect.addEventListener('change', () => {
      const picked = fontSelect.value;
      if (!picked) return;
      fontInput.value = picked;
      if (googleToggle) googleToggle.checked = !['inter', 'system ui', 'system-ui'].includes(picked.toLowerCase());
      loadPreviewFontStylesheet(picked);
      syncThemePreview();
    });
    searchInput?.addEventListener('input', renderFontsList);
    categorySelect?.addEventListener('change', renderFontsList);

    window.fetch('/assets/google-fonts.json', { cache: 'force-cache' })
      .then((res) => (res.ok ? res.json() : null))
      .then((fonts) => {
        if (!Array.isArray(fonts) || !fonts.length) return;
        catalog = fonts;
        renderFontsList();
        if (datalist) {
          const dataFrag = document.createDocumentFragment();
          for (const item of fonts) {
            const opt = document.createElement('option');
            opt.value = item.f;
            dataFrag.appendChild(opt);
          }
          datalist.replaceChildren(dataFrag);
        }
      })
      .catch(() => { /* Keep built-in curated font suggestions when offline. */ });
  }
}

// Instant client-side validation for phone numbers (digits/7-15 digits, no letters/emojis) and name/location fields (no emojis).
const emojiPattern = /[\p{Cc}\p{Cs}\p{Extended_Pictographic}]/u;
for (const telInput of document.querySelectorAll('input[type="tel"]')) {
  const validateTel = () => {
    const val = telInput.value.trim();
    if (!val) {
      telInput.setCustomValidity('');
      return;
    }
    const isValidPhone = (raw) => { const v = raw.trim(); if (!v || emojiPattern.test(v)) return false; for (const ch of v) { if (!((ch >= '0' && ch <= '9') || ch === '+' || ch === ' ' || ch === '-' || ch === '(' || ch === ')')) return false; } const p = (v.match(/\+/g) || []).length; if (p > 1 || (p === 1 && !v.startsWith('+'))) return false; const d = v.replace(/\D/g, ''); if (v.startsWith('+')) return d.startsWith('91') ? d.length === 12 : (d.length >= 10 && d.length <= 15); return d.length === 10; };
    if (!isValidPhone(val)) {
      telInput.setCustomValidity('Enter a 10-digit phone number, or include a country code starting with + (e.g. +91 followed by 10 digits).');
    } else {
      telInput.setCustomValidity('');
    }
  };
  telInput.addEventListener('input', validateTel);
  validateTel();
}
for (const textInput of document.querySelectorAll('input[name="name"], input[name="firstName"], input[name="lastName"], input[name="businessName"], input[name="state"], input[name="city"]')) {
  const validateText = () => {
    const val = textInput.value.trim();
    if (!val) {
      textInput.setCustomValidity('');
      return;
    }
    if (emojiPattern.test(val)) {
      textInput.setCustomValidity('Emojis and control characters are not allowed here.');
    } else {
      textInput.setCustomValidity('');
    }
  };
  textInput.addEventListener('input', validateText);
  validateText();
}

for (const form of document.querySelectorAll('form[data-filter-relations]')) {
  let relations;
  try { relations = JSON.parse(form.dataset.filterRelations || '{}'); } catch { relations = null; }
  if (!relations) continue;
  const syncPair = (parentName, childName, group) => {
    if (!group) return;
    const parentEl = form.querySelector(`select[name="${parentName}"]`);
    const childEl = form.querySelector(`select[name="${childName}"]`);
    if (!parentEl || !childEl) return;
    const cap = (value) => value.charAt(0).toUpperCase() + value.slice(1);
    const parentToChild = group[`${parentName}To${cap(childName)}`] || {};
    const childToParent = group[`${childName}To${cap(parentName)}`] || {};
    const renderOptions = (select, list, current) => {
      const fragment = document.createDocumentFragment();
      const any = document.createElement('option');
      any.value = '';
      any.textContent = 'Any';
      fragment.appendChild(any);
      for (const value of list) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        if (value === current) option.selected = true;
        fragment.appendChild(option);
      }
      select.replaceChildren(fragment);
      if (!current || !list.includes(current)) select.value = '';
    };
    parentEl.addEventListener('change', () => {
      const pVal = parentEl.value;
      const nextChildren = pVal ? (parentToChild[pVal] || []) : (group[childName] || []);
      const curChild = nextChildren.includes(childEl.value) ? childEl.value : '';
      renderOptions(childEl, nextChildren, curChild);
      const nextParents = curChild ? (childToParent[curChild] || []) : (group[parentName] || []);
      renderOptions(parentEl, nextParents, pVal);
    });
    childEl.addEventListener('change', () => {
      const cVal = childEl.value;
      const nextParents = cVal ? (childToParent[cVal] || []) : (group[parentName] || []);
      const curParent = nextParents.includes(parentEl.value) ? parentEl.value : '';
      renderOptions(parentEl, nextParents, curParent);
      const nextChildren = curParent ? (parentToChild[curParent] || []) : (group[childName] || []);
      renderOptions(childEl, nextChildren, cVal);
    });
  };
  syncPair('state', 'city', relations.location);
  syncPair('category', 'subcategory', relations.taxonomy);
}

const EYE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.58 10.58a2 2 0 1 0 2.84 2.84"/><path d="M9.88 5.09A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.16 3.19"/><path d="M6.61 6.61A17.7 17.7 0 0 0 2 12s3.5 7 10 7a10.4 10.4 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';

for (const input of document.querySelectorAll('input[type="password"]')) {
  if (input.closest('.password-field')) continue;
  const wrapper = document.createElement('span');
  wrapper.className = 'password-field';
  input.parentNode.insertBefore(wrapper, input);
  wrapper.appendChild(input);

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'password-toggle';
  toggle.setAttribute('aria-label', 'Show password');
  toggle.setAttribute('aria-pressed', 'false');
  toggle.setAttribute('title', 'Show password');
  toggle.innerHTML = EYE_ICON;
  if (input.id) toggle.setAttribute('aria-controls', input.id);

  const setVisible = (visible) => {
    input.type = visible ? 'text' : 'password';
    const label = visible ? 'Hide password' : 'Show password';
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
    toggle.setAttribute('title', label);
    toggle.innerHTML = visible ? EYE_OFF_ICON : EYE_ICON;
  };

  toggle.addEventListener('click', () => {
    setVisible(input.type === 'password');
    input.focus({ preventScroll: true });
  });

  if (input.form) {
    input.form.addEventListener('submit', () => setVisible(false));
  }
  wrapper.appendChild(toggle);
}

for (const canvas of document.querySelectorAll('[data-about-canvas]')) {
  const bg = canvas.dataset.canvasBg;
  const height = Number(canvas.dataset.canvasHeight);
  const padding = Number(canvas.dataset.canvasPadding);
  if (bg && /^#[0-9a-fA-F]{6}$/.test(bg)) canvas.style.setProperty('--about-canvas-bg', bg);
  if (Number.isFinite(height) && height >= 160 && height <= 640) canvas.style.setProperty('--about-canvas-height', `${height}px`);
  if (Number.isFinite(padding) && padding >= 0 && padding <= 64) canvas.style.setProperty('--about-canvas-padding', `${padding}px`);
}

for (const picker of document.querySelectorAll('[data-color-picker]')) {
  const target = document.querySelector(`[data-color-input="${picker.dataset.colorPicker}"]`);
  if (!target) continue;
  picker.addEventListener('input', () => {
    target.value = picker.value.toUpperCase();
    target.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  target.addEventListener('input', () => {
    if (/^#[0-9a-fA-F]{6}$/.test(target.value.trim())) picker.value = target.value.trim();
  });
}

const aboutPreview = document.querySelector('[data-about-canvas-preview]');
if (aboutPreview) {
  const control = (name) => document.querySelector(`[data-canvas-control="${name}"]`);
  const readout = (name) => document.querySelector(`[data-slider-readout="${name}"]`);
  const mediaEl = control('media');
  const captionEl = control('caption');
  const bgEl = control('bg');
  const heightEl = control('height');
  const paddingEl = control('padding');
  const previewImg = aboutPreview.querySelector('[data-preview-img]');
  const previewVideo = aboutPreview.querySelector('[data-preview-video]');
  const previewCaption = aboutPreview.querySelector('[data-preview-caption]');
  const previewEmpty = document.querySelector('[data-preview-empty]');
  const previewMeta = document.querySelector('[data-preview-dimensions]');

  const syncAboutPreview = () => {
    const bg = bgEl && /^#[0-9a-fA-F]{6}$/.test(bgEl.value.trim()) ? bgEl.value.trim().toUpperCase() : '#FFFFFF';
    const fit = 'contain';
    const height = Number(heightEl?.value || 320);
    const padding = Number(paddingEl?.value ?? 16);

    aboutPreview.style.setProperty('--about-canvas-bg', bg);
    aboutPreview.style.setProperty('--about-canvas-fit', fit);
    aboutPreview.style.setProperty('--about-canvas-height', `${height}px`);
    aboutPreview.style.setProperty('--about-canvas-padding', `${padding}px`);

    if (readout('height')) readout('height').textContent = `${height}px`;
    if (readout('padding')) readout('padding').textContent = `${padding}px`;
    if (previewMeta) previewMeta.textContent = `Max ${height}px square · ${fit} · ${bg}`;

    const opt = mediaEl?.selectedOptions?.[0];
    const url = opt?.dataset?.mediaUrl || '';
    const kind = opt?.dataset?.mediaKind || '';
    const title = opt?.dataset?.mediaTitle || 'Canvas preview';
    const hasMedia = Boolean(url && (kind === 'image' || kind === 'video'));
    aboutPreview.hidden = !hasMedia;
    if (previewEmpty) previewEmpty.hidden = hasMedia;
    if (previewImg) {
      previewImg.hidden = kind !== 'image';
      if (kind === 'image' && previewImg.getAttribute('src') !== url + '?w=640') previewImg.setAttribute('src', url + '?w=640');
      previewImg.alt = title;
    }
    if (previewVideo) {
      previewVideo.hidden = kind !== 'video';
      if (kind === 'video' && previewVideo.getAttribute('src') !== url) previewVideo.setAttribute('src', url);
    }
    if (previewCaption) {
      const cap = captionEl?.value?.trim() || '';
      previewCaption.textContent = cap;
      previewCaption.hidden = !cap;
    }
  };

  for (const el of [mediaEl, captionEl, bgEl, heightEl, paddingEl]) {
    if (!el) continue;
    el.addEventListener('input', syncAboutPreview);
    el.addEventListener('change', syncAboutPreview);
  }
  syncAboutPreview();
}

const teamLightbox = document.querySelector('[data-team-lightbox]');
const teamTriggers = [...document.querySelectorAll('[data-team-lightbox-open]')];
if (teamLightbox && teamTriggers.length) {
  const imgEl = teamLightbox.querySelector('[data-lightbox-img]');
  const nameEl = teamLightbox.querySelector('[data-lightbox-name]');
  const roleEl = teamLightbox.querySelector('[data-lightbox-role]');
  const counterEl = teamLightbox.querySelector('[data-lightbox-counter]');
  const prevBtn = teamLightbox.querySelector('[data-lightbox-prev]');
  const nextBtn = teamLightbox.querySelector('[data-lightbox-next]');
  const closeBtn = teamLightbox.querySelector('[data-lightbox-close]');
  let activeIndex = 0;

  const showSlide = (index) => {
    activeIndex = (index + teamTriggers.length) % teamTriggers.length;
    const item = teamTriggers[activeIndex];
    if (imgEl) {
      imgEl.src = item.dataset.photoUrl || '';
      imgEl.alt = item.dataset.photoAlt || item.dataset.memberName || 'Team member';
    }
    if (nameEl) nameEl.textContent = item.dataset.memberName || '';
    if (roleEl) roleEl.textContent = item.dataset.memberRole || '';
    if (counterEl) counterEl.textContent = teamTriggers.length > 1 ? `${activeIndex + 1} / ${teamTriggers.length}` : '';
    if (prevBtn) prevBtn.hidden = teamTriggers.length < 2;
    if (nextBtn) nextBtn.hidden = teamTriggers.length < 2;
  };

  const openLightbox = (index) => {
    showSlide(index);
    teamLightbox.hidden = false;
    document.body.style.overflow = 'hidden';
    closeBtn?.focus({ preventScroll: true });
  };

  const closeLightbox = () => {
    teamLightbox.hidden = true;
    document.body.style.overflow = '';
    teamTriggers[activeIndex]?.focus({ preventScroll: true });
  };

  for (const [index, trigger] of teamTriggers.entries()) {
    trigger.addEventListener('click', () => openLightbox(index));
  }
  prevBtn?.addEventListener('click', () => showSlide(activeIndex - 1));
  nextBtn?.addEventListener('click', () => showSlide(activeIndex + 1));
  closeBtn?.addEventListener('click', closeLightbox);
  teamLightbox.addEventListener('click', (event) => {
    if (event.target === teamLightbox) closeLightbox();
  });
  document.addEventListener('keydown', (event) => {
    if (teamLightbox.hidden) return;
    if (event.key === 'Escape') closeLightbox();
    else if (event.key === 'ArrowLeft' && teamTriggers.length > 1) showSlide(activeIndex - 1);
    else if (event.key === 'ArrowRight' && teamTriggers.length > 1) showSlide(activeIndex + 1);
  });
}

const seasonalHome = document.querySelector('.home-page.seasonal-theme');
if (seasonalHome) {
  const change = seasonalHome.querySelector('[data-change-lights]');
  const pause = seasonalHome.querySelector('[data-season-motion]');
  const status = seasonalHome.querySelector('[data-season-status]');
  const modes = ['original', 'rose', 'violet'];
  let mode = 0;
  let timer;
  change?.addEventListener('click', () => {
    mode = (mode + 1) % modes.length;
    seasonalHome.dataset.lightMode = modes[mode];
    seasonalHome.classList.remove('is-light-changing');
    void seasonalHome.offsetWidth;
    seasonalHome.classList.add('is-light-changing');
    clearTimeout(timer);
    timer = setTimeout(() => seasonalHome.classList.remove('is-light-changing'), 900);
    if (status) status.textContent = ['Original background', 'Rose background', 'Violet background'][mode];
  });
  pause?.addEventListener('click', () => {
    const paused = seasonalHome.classList.toggle('is-motion-paused');
    pause.setAttribute('aria-pressed', String(paused));
    pause.textContent = paused ? 'Resume effects' : 'Pause effects';
    if (status) status.textContent = paused ? 'Seasonal effects paused' : 'Seasonal effects resumed';
  });
}

const seasonSearch = document.querySelector('[data-season-search]');
if (seasonSearch) {
  const options = [...document.querySelectorAll('.seasonal-option')];
  seasonSearch.addEventListener('input', () => {
    const query = seasonSearch.value.trim().toLowerCase();
    for (const option of options) option.hidden = !option.textContent.toLowerCase().includes(query);
  });
}

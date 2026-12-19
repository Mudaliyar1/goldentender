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

for (const menu of document.querySelectorAll('.mobile-nav, .workspace-menu')) {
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

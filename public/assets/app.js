const homeSearch = document.querySelector('[data-home-search]');
if (homeSearch) {
  homeSearch.addEventListener('formdata', ({ formData }) => {
    for (const [name, value] of [...formData]) if (!String(value).trim()) formData.delete(name);
  });
}

// Live tender completion on the homepage. Results are plain text and same-origin links.
const suggestionRoot = document.querySelector('[data-suggestion-root]');
if (suggestionRoot && homeSearch) {
  const input = homeSearch.querySelector('input[name="q"]');
  const panel = suggestionRoot.querySelector('[data-suggestion-panel]');
  const list = suggestionRoot.querySelector('[role="listbox"]');
  const empty = suggestionRoot.querySelector('[data-suggestion-empty]');
  const status = suggestionRoot.querySelector('[data-suggestion-status]');
  let request, timer, active = -1, suggestions = [];
  const close = () => {
    panel.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  };
  const activate = index => {
    active = index;
    [...list.children].forEach((option, position) => option.setAttribute('aria-selected', String(position === active)));
    if (active >= 0) {
      input.setAttribute('aria-activedescendant', list.children[active].id);
      list.children[active].scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };
  const render = items => {
    if (document.activeElement !== input) return;
    suggestions = items.filter(item => typeof item.href === 'string' && /^\/tenders(?:[/?]|$)/.test(item.href));
    list.replaceChildren(...suggestions.map((item, index) => {
      const option = document.createElement('li');
      option.id = `home-suggestion-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      const label = document.createElement('strong');
      label.textContent = item.label;
      const meta = document.createElement('small');
      meta.textContent = item.meta;
      option.append(label, meta);
      option.addEventListener('pointerdown', event => event.preventDefault());
      option.addEventListener('click', () => window.location.assign(item.href));
      return option;
    }));
    activate(-1);
    empty.hidden = suggestions.length > 0;
    panel.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    status.textContent = `${suggestions.length} suggestions available`;
  };
  const update = () => {
    window.clearTimeout(timer);
    request?.abort();
    close();
    const q = input.value.trim();
    if (q.length < 2) return;
    timer = window.setTimeout(async () => {
      request = new window.AbortController();
      const signal = request.signal;
      try {
        const response = await window.fetch(`/api/tender-suggestions?q=${encodeURIComponent(q)}`, { signal, headers: { Accept: 'application/json' } });
        if (!response.ok) return;
        const data = await response.json();
        if (!signal.aborted && input.value.trim() === q && Array.isArray(data.suggestions)) render(data.suggestions);
      } catch { /* The ordinary search form remains available. */ }
    }, 220);
  };
  input.addEventListener('input', update);
  input.addEventListener('focus', update);
  input.addEventListener('blur', () => { window.clearTimeout(timer); request?.abort(); close(); });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') { window.clearTimeout(timer); request?.abort(); close(); return; }
    if (panel.hidden || !suggestions.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? (active + 1) % suggestions.length : active <= 0 ? suggestions.length - 1 : active - 1;
      activate(next);
    } else if (event.key === 'Enter' && active >= 0) {
      event.preventDefault();
      window.location.assign(suggestions[active].href);
    }
  });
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

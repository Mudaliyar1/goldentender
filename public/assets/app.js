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
const categoryInput = document.querySelector('[data-tender-taxonomy="category"]');
const subcategoryInput = document.querySelector('[data-tender-taxonomy="subcategory"]');
if (categoryInput && subcategoryInput) {
  const filterSubcategories = (event) => {
    for (const option of subcategoryInput.options) {
      if (option.dataset.parent === undefined) {
        if (option.value && event) option.disabled = true;
        continue;
      }
      option.disabled = option.dataset.parent !== categoryInput.value;
      option.hidden = option.disabled;
    }
    if (subcategoryInput.selectedOptions[0]?.disabled) subcategoryInput.value = '';
  };
  categoryInput.addEventListener('change', filterSubcategories);
  filterSubcategories();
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

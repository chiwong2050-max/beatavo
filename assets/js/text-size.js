/**
 * Beatavo — text size.
 *
 * A small, calm round "Aa" button in the header with four sizes
 * (A- 90%, A 100%, A+ 115%, A++ 130%). The choice is saved on the device and
 * applied through one attribute on <html>, so the stylesheet scales the whole
 * page and every page that loads this file picks the change up.
 */

const KEY = 'beatavo:text-size';

const SIZES = [
  { id: 'sm', label: 'A−', title: 'Smaller text' },
  { id: 'md', label: 'A', title: 'Default text' },
  { id: 'lg', label: 'A+', title: 'Larger text' },
  { id: 'xl', label: 'A++', title: 'Largest text' },
];

const VALID = new Set(SIZES.map((s) => s.id));
const DEFAULT = 'md';

function stored() {
  try {
    const value = localStorage.getItem(KEY);
    return VALID.has(value) ? value : DEFAULT;
  } catch {
    return DEFAULT;
  }
}

function apply(id) {
  document.documentElement.dataset.textSize = VALID.has(id) ? id : DEFAULT;
}

let button = null;
let panel = null;

function updatePressed(current) {
  if (!panel) return;
  panel.querySelectorAll('[data-size]').forEach((opt) => {
    opt.setAttribute('aria-pressed', String(opt.dataset.size === current));
  });
}

function setSize(id) {
  const next = VALID.has(id) ? id : DEFAULT;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* private mode — the choice simply won't persist */
  }
  apply(next);
  updatePressed(next);
}

function closePanel() {
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  if (button) button.setAttribute('aria-expanded', 'false');
}

function openPanel() {
  if (!panel) return;
  updatePressed(stored());
  panel.hidden = false;
  if (button) button.setAttribute('aria-expanded', 'true');
  panel.querySelector('[data-size][aria-pressed="true"]')?.focus();
}

/** Insert the control into the header, once per page. */
function build() {
  const header = document.querySelector('.site-header__inner');
  if (!header || document.querySelector('#textSizeBtn')) return;

  const wrap = document.createElement('div');
  wrap.className = 'text-size';

  button = document.createElement('button');
  button.className = 'text-size__btn';
  button.id = 'textSizeBtn';
  button.type = 'button';
  button.textContent = 'Aa';
  button.setAttribute('aria-haspopup', 'true');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('data-i18n-aria-label', 'text_size');
  button.setAttribute('data-i18n-title', 'text_size');
  button.setAttribute('aria-label', 'Text size');
  button.setAttribute('title', 'Text size');

  panel = document.createElement('div');
  panel.className = 'text-size__panel';
  panel.id = 'textSizePanel';
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Text size');
  panel.hidden = true;
  panel.innerHTML = SIZES.map(
    (s) =>
      `<button class="text-size__opt" type="button" data-size="${s.id}" ` +
      `aria-pressed="false" title="${s.title}">${s.label}</button>`
  ).join('');

  wrap.append(button, panel);

  const lang = header.querySelector('.lang');
  header.insertBefore(wrap, lang || null);

  button.addEventListener('click', () => {
    if (panel.hidden) openPanel();
    else closePanel();
  });

  panel.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-size]');
    if (!opt) return;
    setSize(opt.dataset.size);
    closePanel();
    button.focus();
  });

  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) closePanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePanel();
  });
}

apply(stored());
build();

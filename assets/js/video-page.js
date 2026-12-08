/**
 * Beatavo — per-video (/v/<id>/) and tag (/tag/<tag>/, /kids/tag/<tag>/) pages.
 *
 * The HTML for these pages is pre-built by scripts/build-pages.mjs, so the
 * links, title and text all work with JavaScript off. This module only adds
 * the progressive bits: the click-to-play facade (no third-party load until
 * tap), the favourites button, kids mode, text size, the language picker and
 * the service worker.
 */
import { isFavourite, toggleFavourite, FAVOURITES_EVENT } from './data.js';
import { initI18n, t } from './i18n.js';
import './theme.js';
import './text-size.js';
import { enforceKidsMode, setKidsMode, isKidsMode, openGrownUpGate } from './kids-mode.js';
import './install-prompt.js';
import { registerServiceWorker } from './sw-update.js';

const body = document.body;
const isKids = body.dataset.kids === '1';
const prefix = body.dataset.prefix || './';
const kidsModeBtn = document.getElementById('kidsModeBtn');

/* ---- Click-to-play facade: the nocookie iframe loads only when tapped ---- */
const facade = document.getElementById('videoFacade');
facade?.addEventListener('click', () => {
  const id = facade.dataset.videoId;
  if (!id) return;
  const stage = facade.closest('.player__stage') || facade.parentElement;
  if (!stage) return;
  const iframe = document.createElement('iframe');
  iframe.src =
    `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}` +
    '?autoplay=1&rel=0&modestbranding=1&playsinline=1';
  iframe.title = facade.dataset.title || document.title;
  iframe.setAttribute(
    'allow',
    'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share'
  );
  iframe.setAttribute('allowfullscreen', '');
  iframe.setAttribute('frameborder', '0');
  stage.replaceChildren(iframe);
});

/* ---- Save to Favourites (reuses the shared favourites store) ---- */
const favBtn = document.getElementById('videoFavBtn');
if (favBtn) {
  const id = favBtn.dataset.videoId;
  const label = favBtn.querySelector('[data-video-fav-label]');
  const refresh = () => {
    const on = isFavourite(id);
    favBtn.setAttribute('aria-pressed', String(on));
    if (label) label.textContent = t(on ? 'video_fav_saved' : 'video_fav_save');
  };
  favBtn.addEventListener('click', () => toggleFavourite(id));
  window.addEventListener(FAVOURITES_EVENT, refresh);
  refresh();
}

/* ---- Kids mode: main pages funnel to the Kids area, kids pages can exit ---- */
function refreshKidsButton() {
  if (!kidsModeBtn) return;
  // On the kids area the "exit" button only makes sense while the lock is on.
  kidsModeBtn.hidden = isKids ? !isKidsMode() : false;
}

kidsModeBtn?.addEventListener('click', () => {
  if (isKids) {
    openGrownUpGate({
      onUnlock: () => {
        setKidsMode(false);
        location.href = prefix;
      },
    });
  } else {
    setKidsMode(true);
    location.href = `${prefix}kids/`;
  }
});

/* ---- Service worker ---- */
registerServiceWorker(`${prefix}sw.js`);

async function init() {
  await initI18n();
  refreshKidsButton();
}

// Kids mode funnels the main site into the Kids area. Kids video pages are
// exempt: they are already inside the safe space, so a child may still watch.
if (!isKids && enforceKidsMode(`${prefix}kids/`)) {
  /* redirecting to the Kids area */
} else {
  init();
}

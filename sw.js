/* Beatavo service worker — caches the app shell only.
   Videos live on YouTube and are never cached or intercepted.

   HTML, the app's own JS/CSS and JSON are fetched network-first (their file
   names are not content-hashed, so a stale cache could survive a deploy).
   Images and icons stay cache-first. A new worker calls skipWaiting() and
   clients.claim(); the page then reloads itself once — see assets/js/sw-update.js. */

const VERSION = 'v12';
/* Bumped by scripts/build-pages.mjs whenever the shell files change, so a
   deploy installs a fresh worker and returning visitors get the new code. */
const SHELL_HASH = '090613f6';
const SHELL_CACHE = `beatavo-shell-${VERSION}-${SHELL_HASH}`;

const APP_SHELL = [
  './',
  './index.html',
  './watch/',
  './watch/index.html',
  './kids/',
  './kids/index.html',
  './tag/',
  './tag/index.html',
  './challenge/',
  './challenge/index.html',
  './embed/',
  './embed/index.html',
  './privacy/',
  './privacy/index.html',
  './about/',
  './about/index.html',
  './favourites/',
  './favourites/index.html',
  './faq/',
  './faq/index.html',
  './terms/',
  './terms/index.html',
  './offline.html',
  './404.html',
  './assets/css/styles.css',
  './assets/js/data.js',
  './assets/js/home.js',
  './assets/js/player.js',
  './assets/js/kids.js',
  './assets/js/tag.js',
  './assets/js/video-page.js',
  './assets/js/challenge.js',
  './assets/js/playlists.js',
  './assets/js/playlist-dialog.js',
  './assets/js/kids-mode.js',
  './assets/js/embed.js',
  './assets/js/i18n.js',
  './assets/js/theme.js',
  './assets/js/text-size.js',
  './assets/js/sw-update.js',
  './assets/js/favourites.js',
  './assets/js/offline.js',
  './assets/js/404.js',
  './assets/js/install-prompt.js',
  './i18n/en.json',
  './i18n/es.json',
  './i18n/pt.json',
  './i18n/fr.json',
  './i18n/zh-Hans.json',
  './i18n/hi.json',
  './i18n/ar.json',
  './i18n/id.json',
  './manifest.json',
  './llms.txt',
  './favicon.ico',
  './assets/icons/favicon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png',
  './assets/icons/apple-touch-icon.png',
  './assets/images/og.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never touch cross-origin requests (YouTube, ytimg, fonts, etc).
  if (url.origin !== self.location.origin) return;

  const isNavigation =
    req.mode === 'navigate' ||
    (req.headers.get('accept') || '').includes('text/html');
  const isData = url.pathname.endsWith('/data/videos.json');
  // The app's own JS/CSS/JSON are not content-hashed, so they are checked with
  // the network first. Images and icons can safely stay cache-first.
  const isAppCode = /\.(?:js|mjs|css|json)$/.test(url.pathname);

  if (isNavigation || isData || isAppCode) {
    event.respondWith(networkFirst(req));
    return;
  }

  event.respondWith(cacheFirst(req));
});

async function networkFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) cache.put(request, fresh.clone());
    return fresh;
  } catch (err) {
    // ignoreSearch so a link like styles.css?v=<hash> still matches the
    // precached styles.css.
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    // Offline fallback for navigations — a friendly page, not the home page.
    return (await cache.match('./offline.html')) || Response.error();
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const fresh = await fetch(request);
  if (fresh && fresh.ok) cache.put(request, fresh.clone());
  return fresh;
}

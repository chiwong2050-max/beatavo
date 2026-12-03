/**
 * Beatavo — service worker registration.
 *
 * One shared place for every page, so the auto-update behaviour is identical
 * everywhere. The worker itself already calls skipWaiting() and clients.claim()
 * (see sw.js), so a new version takes over as soon as it is installed. Here we
 * reload the page exactly once when that happens, so visitors get the fresh
 * HTML and JS after a deploy instead of a stale copy.
 *
 * Nothing here touches localStorage, so favourites, playlists and history are
 * never wiped.
 */

let refreshing = false;

/**
 * Register the Beatavo service worker and stay fresh across deploys.
 * @param {string} url path to sw.js, relative to the current page.
 */
export function registerServiceWorker(url) {
  if (!('serviceWorker' in navigator)) return;

  // If a worker already controls this page, a later controller change means a
  // new version has taken over — reload once to pick up the new assets. On the
  // very first visit there is no controller yet, so we leave it alone.
  const hadController = !!navigator.serviceWorker.controller;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || refreshing) return;
    refreshing = true;
    location.reload();
  });

  window.addEventListener('load', () => {
    navigator.serviceWorker.register(url).catch(() => {
      /* offline support is a progressive enhancement */
    });
  });
}

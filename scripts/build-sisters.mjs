#!/usr/bin/env node
/**
 * Beatavo — sister-app strip from the cross-app funnel feed.
 *
 * Fetches https://tezza.dev/network.json (rebuilt daily), takes the 3-5
 * same-topic sister apps for beatavo.com, caches them in data/sisters.json,
 * and injects one small strip just before the footer of each main page
 * (between <!-- build:sisters --> markers, so re-running replaces it).
 *
 * Build-time only: the pages stay plain static HTML with plain links, so
 * there is no client-side fetch and no CSP change. If the feed is
 * unavailable the cached copy in data/sisters.json is used; if there is
 * no cache either, the strip is removed rather than shown empty.
 *
 * scripts/build-pages.mjs imports loadCachedSisters/sisterStripHtml from
 * here so the video/tag pages it generates carry the same strip.
 *
 * Usage:  node scripts/build-sisters.mjs [--site <folder>] [--cached]
 *         --cached skips the network fetch and uses data/sisters.json.
 *
 * Node 18+, no dependencies.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FEED_URL = 'https://tezza.dev/network.json';
export const HOST = 'beatavo.com';
export const SISTER_OPEN = '<!-- build:sisters -->';
export const SISTER_CLOSE = '<!-- /build:sisters -->';

/* Never linked, whatever the feed says: AdSense-review and parked or
   coming-soon domains named in the task rules. The feed's own `excluded`
   list is honoured on top of this. */
export const BLOCKED = new Set([
  'listenaudio.app',
  'localaus.xyz',
  'ausstay.app',
  'aussiefinder.app',
  'localaus.app',
  'neighborlocal.com',
  'localeventfinder.com',
]);

const MAX_SISTERS = 5;
const FOOTER_RE = /<footer class="site-footer"/;

function esc(str) {
  return String(str).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function cleanText(str, max) {
  return String(str == null ? '' : str).replace(/\s+/g, ' ').trim().slice(0, max);
}

function validHost(d) {
  return (
    typeof d === 'string' &&
    d.length <= 253 &&
    !d.includes('..') &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(d) &&
    /\.[a-z]{2,}$/.test(d)
  );
}

/**
 * Keep only well-formed sister entries: valid host, name and description,
 * never this site itself or a blocked/excluded domain, de-duplicated,
 * at most five. `extraExcluded` is a Set of lowercase hosts to skip.
 */
export function normaliseSisters(list, { host = HOST, extraExcluded = new Set() } = {}) {
  if (!Array.isArray(list)) return [];
  const self = String(host).toLowerCase();
  const seen = new Set();
  const out = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const d = typeof s.d === 'string' ? s.d.trim().toLowerCase() : '';
    const n = cleanText(s.n, 80);
    const p = cleanText(s.p, 180);
    if (!validHost(d) || !n || !p) continue;
    if (d === self || BLOCKED.has(d) || extraExcluded.has(d) || seen.has(d)) continue;
    seen.add(d);
    out.push({ d, n, p });
    if (out.length >= MAX_SISTERS) break;
  }
  return out;
}

/** Sisters for `host` from a parsed feed object (resolves feed aliases). */
export function sistersFromFeed(feed, host = HOST) {
  if (!feed || typeof feed !== 'object') return [];
  const sites = feed.sites && typeof feed.sites === 'object' ? feed.sites : {};
  let key = String(host).toLowerCase();
  if (!sites[key] && feed.aliases && typeof feed.aliases === 'object' && feed.aliases[key]) {
    key = String(feed.aliases[key]).toLowerCase();
  }
  const entry = sites[key];
  if (!entry || !Array.isArray(entry.sisters)) return [];
  const excluded = new Set(
    feed.excluded && typeof feed.excluded === 'object'
      ? Object.keys(feed.excluded).map((d) => String(d).toLowerCase())
      : []
  );
  // The alias target is this site under another name — never link to it.
  excluded.add(String(host).toLowerCase());
  return normaliseSisters(entry.sisters, { host: key, extraExcluded: excluded });
}

/**
 * The strip markup (without the build markers), or '' when there are no
 * sisters to show — an empty box is never rendered. `headingHtml` lets a
 * caller preserve an already-translated heading verbatim.
 */
export function sisterStripHtml(sisters, { host = HOST, headingHtml = null, heading = 'More helpful apps from us' } = {}) {
  const list = normaliseSisters(sisters, { host });
  if (list.length === 0) return '';
  const items = list
    .map(
      (s) =>
        `      <li><a class="sister-apps__link" href="https://${esc(s.d)}/?utm_source=${esc(host)}">` +
        `<span class="sister-apps__name">${esc(s.n)}</span>` +
        `<span class="sister-apps__desc">${esc(s.p)}</span></a></li>`
    )
    .join('\n');
  const title = headingHtml != null ? headingHtml : esc(heading);
  return `<section class="sister-apps" aria-labelledby="sisterAppsTitle">
  <div class="container sister-apps__inner">
    <h2 class="sister-apps__title" id="sisterAppsTitle" data-i18n="sister_apps_title">${title}</h2>
    <ul class="sister-apps__list">
${items}
    </ul>
  </div>
</section>`;
}

/** Full strip including the build markers (for pages generated from scratch). */
export function sisterStripWithMarkers(sisters, opts = {}) {
  const strip = sisterStripHtml(sisters, opts);
  if (!strip) return '';
  return `  ${SISTER_OPEN}\n  ${strip.split('\n').join('\n  ')}\n  ${SISTER_CLOSE}`;
}

/**
 * Put the strip into one HTML document, exactly once, just before the
 * site footer. Existing markers are refreshed in place (keeping any
 * already-translated heading); pages without markers gain them. Pages
 * with no site footer are left untouched.
 */
export function injectSisters(html, sisters, opts = {}) {
  const start = html.indexOf(SISTER_OPEN);
  const end = html.indexOf(SISTER_CLOSE);
  let headingHtml = opts.headingHtml;
  if (headingHtml == null && start !== -1 && end !== -1 && end > start) {
    // Preserve a baked-in translation (e.g. on the /es/ home page).
    const m = html.slice(start, end).match(/data-i18n="sister_apps_title">([^<]*)</);
    if (m) headingHtml = m[1];
  }
  const strip = sisterStripHtml(sisters, { ...opts, headingHtml });
  if (start !== -1 && end !== -1 && end > start) {
    const body = strip ? `\n  ${strip.split('\n').join('\n  ')}\n  ` : '\n';
    const next = `${html.slice(0, start + SISTER_OPEN.length)}${body}${html.slice(end)}`;
    return next;
  }
  if (!strip || !FOOTER_RE.test(html)) return html;
  // No leading spaces on the marker: the footer's own indentation precedes it.
  const block = `${SISTER_OPEN}\n  ${strip.split('\n').join('\n  ')}\n  ${SISTER_CLOSE}\n\n  `;
  return html.replace(FOOTER_RE, `${block}<footer class="site-footer"`);
}

/**
 * Whether a page (site-relative POSIX path) should carry the strip.
 * The kids area, the embed player, generated video/tag pages and the
 * utility/redirect pages are deliberately left out.
 */
export function isSisterTarget(rel) {
  const p = String(rel).replace(/\\/g, '/');
  if (!p.endsWith('.html')) return false;
  if (p === '404.html' || p === 'offline.html' || p === 'favorites/index.html') return false;
  const first = p.split('/')[0];
  if (first === 'v' || first === 'embed' || first === 'kids') return false;
  if (first === 'tag' && p !== 'tag/index.html') return false;
  return true;
}

/** Cached sisters from <siteDir>/data/sisters.json ([] when unavailable). */
export function loadCachedSisters(siteDir) {
  const file = join(resolve(siteDir), 'data', 'sisters.json');
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed.sisters;
    return normaliseSisters(list);
  } catch {
    return [];
  }
}

async function walkHtml(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    if (entry.name === 'v' || entry.name === 'embed' || entry.name === 'kids') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walkHtml(full, base, out);
    else if (entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

/**
 * Refresh the cache and every target page in `siteDir`.
 * Feed first, cache on any failure; never throws for feed problems.
 */
export async function buildSisters(siteDir, { log = () => {}, fetchImpl = fetch, cachedOnly = false } = {}) {
  const root = resolve(siteDir);
  const cacheFile = join(root, 'data', 'sisters.json');
  let sisters = [];
  let source = 'none';

  if (!cachedOnly) {
    try {
      const timeout =
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined;
      const res = await fetchImpl(FEED_URL, {
        headers: { accept: 'application/json' },
        redirect: 'follow',
        ...(timeout ? { signal: timeout } : {}),
      });
      if (!res || !res.ok) throw new Error(`feed returned HTTP ${res.status}`);
      sisters = sistersFromFeed(await res.json());
      if (sisters.length > 0) source = 'feed';
      else log('Feed gave no usable sisters for beatavo.com — keeping the cached copy.');
    } catch (err) {
      log(`Feed unavailable (${err.message}) — keeping the cached copy.`);
    }
  }
  if (sisters.length === 0) {
    sisters = loadCachedSisters(root);
    if (sisters.length > 0) source = 'cache';
  }

  let cacheWritten = false;
  if (source === 'feed') {
    const next = `${JSON.stringify({ host: HOST, sisters }, null, 2)}\n`;
    const current = existsSync(cacheFile) ? await readFile(cacheFile, 'utf8') : '';
    if (next !== current) {
      await writeFile(cacheFile, next, 'utf8');
      cacheWritten = true;
    }
  }

  let updated = 0;
  for (const file of await walkHtml(root)) {
    const rel = relative(root, file);
    if (!isSisterTarget(rel)) continue;
    const html = await readFile(file, 'utf8');
    const next = injectSisters(html, sisters);
    if (next !== html) {
      await writeFile(file, next, 'utf8');
      updated += 1;
    }
  }

  log(
    `Sister apps: ${sisters.length} link(s) from ${source}` +
      `${cacheWritten ? ', data/sisters.json updated' : ''}; ${updated} page(s) updated.`
  );
  return { sisters, source, updatedPages: updated, cacheWritten };
}

/* ------------------------------------------------------------------------ cli */

function parseArgs(argv) {
  const args = { site: '.', cachedOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--site') args.site = argv[++i] || '.';
    else if (a.startsWith('--site=')) args.site = a.slice('--site='.length);
    else if (a === '--cached' || a === '--offline') args.cachedOnly = true;
  }
  return args;
}

async function main() {
  const { site, cachedOnly } = parseArgs(process.argv.slice(2));
  await buildSisters(site, { log: (msg) => console.log(msg), cachedOnly });
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

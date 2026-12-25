#!/usr/bin/env node
/**
 * Beatavo — build pages.
 *
 * Reads <site>/data/videos.json and, from the real video fields only, writes:
 *   - one real page per video   /v/<id>/index.html
 *   - tag pages                 /tag/<tag>/index.html  (kids: /kids/tag/<tag>/)
 *   - a plain HTML list of the newest videos injected between the
 *     <!-- build:videos --> markers in index.html and kids/index.html
 *   - an updated sitemap.xml (existing entries kept, new pages added)
 *   - a "Videos:" line in llms.txt
 *   - a cache-safe ?v=<hash> query on every local JS/CSS link it touches
 *   - a service-worker cache name that only changes when shell files change
 *
 * It never writes videos.json, is safe to run again and again (idempotent),
 * and does nothing (exit 0) when videos.json is missing or empty.
 *
 * Usage:  node scripts/build-pages.mjs --site <folder>
 *         SITE_URL=https://example.com node scripts/build-pages.mjs --site .
 *
 * Node 18+, no dependencies.
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  loadCachedSisters,
  sisterStripWithMarkers,
  injectSisters,
  isSisterTarget,
} from './build-sisters.mjs';

/* Production origin. Override with SITE_URL when deploying elsewhere. */
const BASE_URL = (process.env.SITE_URL || 'https://beatavo.com').replace(/\/+$/, '');

/* A tag only gets its own page once it has this many videos (mirrors data.js). */
const MIN_TAG_VIDEOS = 3;

/* Placeholder / sample entries are never published to search engines. */
const PLACEHOLDER_ID = /^sample/i;
const PLACEHOLDER_TITLE = /\[sample/i;

/* Keep <title> short and stable: "{title} | Beatavo", under 62 characters. */
const TITLE_SUFFIX = ' | Beatavo';
const MAX_TITLE = 60;

/* The newest videos shown as plain links in the home / kids pages. */
const HOME_LINK_COUNT = 12;
const RELATED_COUNT = 6;

const SECTIONS = { main: 'Beatavo', kids: 'Beatavo Kids' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const PLAY_SVG =
  '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="#fff" d="M8 5.14v13.72c0 .8.87 1.3 1.56.9l10.8-6.86a1.06 1.06 0 0 0 0-1.8L9.56 4.24A1.06 1.06 0 0 0 8 5.14Z"/></svg>';

const HEART_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.3 4.7 13a4.8 4.8 0 0 1 6.8-6.8l.5.5.5-.5A4.8 4.8 0 0 1 19.3 13Z"/></svg>';

/* ------------------------------------------------------------------ helpers */

function esc(str) {
  return String(str).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function xmlEscape(str) {
  return String(str).replace(
    /[<>&'"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c])
  );
}

function thumbUrl(id, size = 'hqdefault') {
  return `https://i.ytimg.com/vi/${encodeURIComponent(id)}/${size}.jpg`;
}

/** Deterministic English date ("5 Jan 2026") — no locale surprises. */
function formatDate(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Turn a tag slug ("kids-favourites") into a label ("Kids Favourites"). */
function formatTag(tag) {
  return String(tag || '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Keep only well-formed entries, normalise tags, sort newest first. */
function normaliseVideos(list) {
  if (!Array.isArray(list)) return [];
  const newestFirst = (a, b) => {
    const ta = Date.parse(a.published) || 0;
    const tb = Date.parse(b.published) || 0;
    if (tb !== ta) return tb - ta;
    return a.title.localeCompare(b.title);
  };
  return list
    .filter(
      (v) =>
        v &&
        typeof v.id === 'string' &&
        v.id.trim() !== '' &&
        typeof v.title === 'string' &&
        v.title.trim() !== '' &&
        (v.section === 'main' || v.section === 'kids')
    )
    .map((v) => ({
      id: v.id.trim(),
      title: v.title.trim(),
      section: v.section,
      published: typeof v.published === 'string' ? v.published : '',
      tags: Array.isArray(v.tags)
        ? Array.from(
            new Set(
              v.tags
                .filter((x) => typeof x === 'string')
                .map((x) => x.trim().toLowerCase())
                .filter(Boolean)
            )
          )
        : [],
    }))
    .sort(newestFirst);
}

/** Every tag with its video count (no minimum), most-used first. */
function allTags(videos) {
  const counts = new Map();
  for (const v of videos || []) {
    for (const tag of v.tags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return Array.from(counts, ([tag, count]) => ({ tag, count })).sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag)
  );
}

/** Related videos: same tag first, then the same section, newest first.
 *  Never mixes kids videos into a main list (or the other way round). */
function relatedVideos(video, videos, limit = RELATED_COUNT) {
  const pool = videos.filter((v) => v.id !== video.id && v.section === video.section);
  const shared = (v) => (v.tags || []).some((tag) => (video.tags || []).includes(tag));
  const byTag = pool.filter(shared);
  const bySection = pool.filter((v) => !shared(v));
  return [...byTag, ...bySection].slice(0, limit);
}

/** The tag with the most videos (that qualifies) — used for "play all from here". */
function bestTag(video, tags) {
  let best = '';
  let bestCount = 0;
  for (const tag of video.tags || []) {
    const entry = tags.find((t) => t.tag === tag);
    if (entry && entry.count >= MIN_TAG_VIDEOS && entry.count > bestCount) {
      best = tag;
      bestCount = entry.count;
    }
  }
  return best;
}

/* --------------------------------------------------------------- titles/meta */

/** Drop any repeated trailing " | Beatavo" / "· Beatavo" suffix. */
function stripSuffix(title) {
  const cleaned = String(title).trim().replace(/(?:\s*[|·]\s*Beatavo\s*)+$/i, '').trim();
  return cleaned || String(title).trim();
}

/**
 * The <title> and meta description for a video page, built only from the
 * video's own data. Titles stay under 62 characters and are unique across the
 * whole catalogue: when two videos would otherwise match (identical titles, or
 * clipping to the length limit makes them identical) the publish year — real
 * data — is added to tell them apart, and the description follows the same
 * words so it stays unique too.
 */
function pageMeta(video, usedTitles = new Set()) {
  const which = video.section === 'kids' ? 'Kids' : 'Main';
  const base = stripSuffix(video.title);
  const room = MAX_TITLE - TITLE_SUFFIX.length;
  const fit = (text, tag = '') => {
    const roomForBase = room - tag.length;
    const clipped =
      text.length > roomForBase
        ? `${text.slice(0, Math.max(0, roomForBase - 1)).trimEnd()}…`
        : text;
    return `${clipped}${tag}`;
  };

  let display = base;
  let stem = fit(base);
  if (usedTitles.has(`${stem}${TITLE_SUFFIX}`)) {
    const year = String(video.published || '').slice(0, 4);
    for (let n = 1; ; n += 1) {
      const tag = year ? ` (${year}${n > 1 ? ` ${n}` : ''})` : ` (${n + 1})`;
      const candidate = fit(base, tag);
      if (!usedTitles.has(`${candidate}${TITLE_SUFFIX}`)) {
        stem = candidate;
        display = `${base}${tag}`;
        break;
      }
    }
  }
  const title = `${stem}${TITLE_SUFFIX}`;
  usedTitles.add(title);
  const description = `Watch ${display}, a ${which} Beatavo dance cartoon. Play along, save it to Favourites or play all.`;
  return { title, description };
}

/** Register a page title, disambiguating on the rare clash so none repeat. */
function uniqueTitle(title, usedTitles) {
  if (!usedTitles.has(title)) {
    usedTitles.add(title);
    return title;
  }
  const stem = title.endsWith(TITLE_SUFFIX) ? title.slice(0, -TITLE_SUFFIX.length) : title;
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${TITLE_SUFFIX}`;
    if (!usedTitles.has(candidate)) {
      usedTitles.add(candidate);
      return candidate;
    }
  }
}

/** Title only (single-video helper kept for the tests). */
function pageTitle(video) {
  return pageMeta(video).title;
}

/** Description only (single-video helper kept for the tests). */
function videoDescription(video) {
  return pageMeta(video).description;
}

/**
 * A short, family-safe paragraph about one video, from its own fields only:
 * title, section, publish date and the fact that YouTube hosts the video.
 */
function aboutVideoText(video) {
  const which = video.section === 'kids' ? 'Kids' : 'Main';
  const date = formatDate(video.published);
  const published = date ? ` published on ${date}` : '';
  return (
    `${video.title} is a ${which} Beatavo dance cartoon${published} and is hosted on YouTube. ` +
    'Press Play to watch and dance along, save it to Favourites, or use Play all from here to keep dancing. ' +
    'More dance cartoons are listed under More like this.'
  );
}

/* ------------------------------------------------------------------- routes */

/** Relative path back to the site root for a page at the given depth. */
function relPrefix(depth) {
  return '../'.repeat(depth);
}

/** Every tag page we build, with its route and whether it may be indexed. */
function tagPagesFor(videos) {
  const pages = [];
  for (const section of ['main', 'kids']) {
    const list = videos.filter((v) => v.section === section);
    for (const { tag, count } of allTags(list)) {
      const dir = section === 'kids' ? join('kids', 'tag', tag) : join('tag', tag);
      const urlPath = section === 'kids' ? `/kids/tag/${tag}/` : `/tag/${tag}/`;
      pages.push({
        tag,
        section,
        count,
        indexable: count >= MIN_TAG_VIDEOS,
        dir,
        depth: section === 'kids' ? 3 : 2,
        urlPath,
        videos: list.filter((v) => (v.tags || []).includes(tag)),
      });
    }
  }
  return pages;
}

/* ---------------------------------------------------------------- html shell */

const THEME_BOOT =
  "<script>try{var t=localStorage.getItem('beatavo:theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}</script>";

function jsonLdTag(data) {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

function headerHtml(prefix, { kids = false } = {}) {
  return `
  <header class="site-header">
    <div class="container site-header__inner">
      <a class="brand" href="${prefix}">
        <span class="brand__mark brand__mark--icon" aria-hidden="true"></span>
        Beatavo
      </a>
      <nav class="header-nav" aria-label="Primary">
        <a href="${prefix}" data-i18n="nav_videos">Videos</a>
        <a href="${prefix}kids/" data-i18n="nav_kids">Kids</a>
        <a href="${prefix}playlists/" data-i18n="nav_playlists">Playlists</a>
        <a href="${prefix}favourites/" data-i18n="nav_favourites">Favourites</a>
        <a href="${prefix}privacy/" data-i18n="nav_privacy">Privacy</a>
      </nav>
      <button class="mode-toggle" id="kidsModeBtn" type="button" aria-pressed="false"${kids ? ' hidden' : ''}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>
        <span class="mode-toggle__text" data-i18n="${kids ? 'kids_mode_exit' : 'kids_mode'}">${kids ? 'Grown-ups: exit' : 'Kids mode'}</span>
      </button>
      <label class="lang">
        <span class="visually-hidden" data-i18n="language">Language</span>
        <select class="lang__select" data-language-picker aria-label="Language"></select>
      </label>
    </div>
  </header>`;
}

function footerHtml(prefix, { kids = false, sisters = [] } = {}) {
  const coffee = kids
    ? ''
    : `
        <a class="btn btn--coffee" href="https://buymeacoffee.com/aussieloo?ref=beatavo"
           target="_blank" rel="noopener noreferrer">
          <span data-i18n="footer_coffee">Buy me a coffee</span>
        </a>`;
  // The kids area keeps external links to a minimum, so no sister strip there.
  const strip = kids ? '' : sisterStripWithMarkers(sisters);
  return `
${strip ? `${strip}\n\n` : ''}  <footer class="site-footer">
    <div class="container site-footer__inner">
      <p class="site-footer__tagline" data-i18n="footer_tagline">Videos are hosted on YouTube.</p>
      <a class="site-footer__risk" href="${prefix}terms/" data-i18n="footer_risk">Use at your own risk — see the Terms.</a>
      <nav class="footer-links" aria-label="Footer">${coffee}
        <a class="footer-link" href="${prefix}about/" data-i18n="footer_about">About</a>
        <a class="footer-link" href="${prefix}privacy/" data-i18n="footer_privacy">Privacy</a>
        <a class="footer-link" href="${prefix}terms/" data-i18n="footer_terms">Terms</a>
        <a class="footer-link" href="${prefix}contact">Contact</a>
      </nav>
    </div>
  </footer>`;
}

/**
 * The full HTML document shell. `assets.css`/`assets.js` are already the
 * versioned hrefs, so cache-safe links are baked in from the start.
 */
function shell({
  prefix,
  kids = false,
  title,
  description,
  canonical,
  image,
  imageAlt = 'Beatavo logo on a purple and pink gradient',
  ogType = 'website',
  bodyAttrs = '',
  jsonLd = [],
  robots = '',
  cssHref,
  jsHref,
  main,
  sisters = [],
}) {
  const pageTitleAttr = esc(title);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${pageTitleAttr}</title>
  <meta name="description" content="${esc(description)}">
  <meta name="theme-color" content="#7c4dff">
  <link rel="canonical" href="${esc(canonical)}">
${robots ? `  <meta name="robots" content="${robots}">\n` : ''}  <link rel="manifest" href="${prefix}manifest.json">
  <link rel="icon" href="${prefix}assets/icons/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="apple-touch-icon" href="${prefix}assets/icons/apple-touch-icon.png">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="Beatavo">
  <link rel="preconnect" href="https://i.ytimg.com">
  ${THEME_BOOT}
  <link rel="stylesheet" href="${cssHref}">

  <meta property="og:type" content="${ogType}">
  <meta property="og:site_name" content="Beatavo">
  <meta property="og:title" content="${pageTitleAttr}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${esc(canonical)}">
  <meta property="og:image" content="${esc(image)}">
  <meta property="og:image:alt" content="${esc(imageAlt)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${pageTitleAttr}">
  <meta name="twitter:description" content="${esc(description)}">
  <meta name="twitter:image" content="${esc(image)}">

${jsonLd.map((d) => `  ${jsonLdTag(d)}`).join('\n')}
</head>
<body class="${kids ? 'kids-page ' : ''}video-page-body"${bodyAttrs}>
  <a class="skip-link" href="#main" data-i18n="skip_to_content">Skip to content</a>
${headerHtml(prefix, { kids })}

${main}

${footerHtml(prefix, { kids, sisters })}

  <script type="module" src="${jsHref}"></script>
</body>
</html>
`;
}

/* ------------------------------------------------------------- page builders */

function breadcrumb(prefix, video, title) {
  const middle = video.section === 'kids'
    ? `<li><a href="${prefix}kids/" data-i18n="nav_kids">Kids</a></li>`
    : `<li><a href="${prefix}" data-i18n="nav_videos">Videos</a></li>`;
  return `    <nav class="breadcrumb" aria-label="Breadcrumb">
      <ol class="breadcrumb__list">
        <li><a href="${prefix}" data-i18n="breadcrumb_home">Home</a></li>
        ${middle}
        <li aria-current="page">${esc(title)}</li>
      </ol>
    </nav>`;
}

function tagChips(prefix, video) {
  if (!video.tags || video.tags.length === 0) return '';
  const base = video.section === 'kids' ? `${prefix}kids/tag/` : `${prefix}tag/`;
  const items = video.tags
    .map(
      (tag) =>
        `          <li><a class="tag-chip" href="${base}${encodeURIComponent(tag)}/">${esc(formatTag(tag))}</a></li>`
    )
    .join('\n');
  return `      <nav class="video-page__tags" aria-label="Tags">
        <ul class="tag-nav__list">
${items}
        </ul>
      </nav>`;
}

function relatedList(prefix, video, videos) {
  const items = relatedVideos(video, videos);
  if (items.length === 0) return '';
  const rows = items
    .map(
      (v) => `          <li class="related__item">
            <a class="related__link" href="${prefix}v/${encodeURIComponent(v.id)}/">
              <span class="related__thumb">
                <img src="${thumbUrl(v.id, 'mqdefault')}" alt="${esc(v.title)}" width="320" height="180" loading="lazy" decoding="async">
              </span>
              <span class="related__title">${esc(v.title)}</span>
            </a>
          </li>`
    )
    .join('\n');
  return `    <section class="related video-page__related" aria-labelledby="relatedLabel">
      <h2 class="related__label" id="relatedLabel" data-i18n="more_like_this">More like this</h2>
      <ul class="related__list">
${rows}
      </ul>
    </section>`;
}

function renderVideoPage(video, videos, tags, { cssHref, jsHref, usedTitles = new Set(), sisters = [] }) {
  const kids = video.section === 'kids';
  const prefix = relPrefix(2);
  const canonical = `${BASE_URL}/v/${encodeURIComponent(video.id)}/`;
  const { title, description } = pageMeta(video, usedTitles);
  const image = thumbUrl(video.id, 'hqdefault');
  const published = video.published ? video.published.slice(0, 10) : '';

  const tag = bestTag(video, tags);
  const watchParams = new URLSearchParams({ v: video.id });
  if (tag) watchParams.set('tag', tag);
  watchParams.set('autoplay', '1');
  const playAllHref = `${prefix}watch/?${watchParams.toString()}`;
  const reportHref = `${prefix}watch/?v=${encodeURIComponent(video.id)}&amp;report=1`;

  const kidsNotice = kids
    ? `      <p class="video-page__notice" data-i18n="video_kids_badge">Made for kids</p>\n`
    : '';

  const main = `  <main id="main">
    <div class="container">
${breadcrumb(prefix, video, video.title)}

    <article class="video-page">
      <h1 class="video-page__title">${esc(video.title)}</h1>
${kidsNotice}      <div class="player__stage video-page__stage">
        <button class="player__facade" id="videoFacade" type="button"
                aria-label="${esc(`Play ${video.title}`)}" data-video-id="${esc(video.id)}">
          <img src="${thumbUrl(video.id)}" alt="${esc(video.title)}" width="480" height="360" loading="eager" fetchpriority="high" decoding="async">
          <span class="player__facade-play"><span>${PLAY_SVG} <span data-i18n="facade_play">Play</span></span></span>
        </button>
      </div>

      <p class="video-page__meta">
        <span data-i18n="video_published">Published</span>
        <time datetime="${esc(published)}">${esc(formatDate(video.published))}</time>
        <span aria-hidden="true">·</span>
        <span data-i18n="video_section">Section</span>: <span>${esc(SECTIONS[video.section])}</span>
        <span aria-hidden="true">·</span>
        <span data-i18n="meta_hosted">Hosted on YouTube</span>
      </p>

      <p class="video-page__about">
        <strong>About this video:</strong> ${esc(aboutVideoText(video))}
      </p>

${tagChips(prefix, video)}

      <div class="hero__actions video-page__actions">
        <a class="btn btn--primary${kids ? ' btn--kids' : ''}" href="${playAllHref}">
          <span data-i18n="video_play_all_here">Play all from here</span>
        </a>
        <button class="btn btn--ghost${kids ? ' btn--kids' : ''}" id="videoFavBtn" type="button"
                aria-pressed="false" data-video-id="${esc(video.id)}" data-title="${esc(video.title)}">
          ${HEART_SVG}
          <span data-video-fav-label data-i18n="video_fav_save">Save to Favourites</span>
        </button>
        <a class="btn btn--ghost${kids ? ' btn--kids' : ''}" href="${reportHref}">
          <span data-i18n="report_open">Report a problem</span>
        </a>
      </div>
    </article>

${relatedList(prefix, video, videos)}    </div>
  </main>`;

  const videoObject = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: video.title,
    description,
    thumbnailUrl: [image],
    embedUrl: `https://www.youtube.com/embed/${encodeURIComponent(video.id)}`,
    isFamilyFriendly: true,
  };
  if (published) videoObject.uploadDate = published;

  const crumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${BASE_URL}/` },
      {
        '@type': 'ListItem',
        position: 2,
        name: kids ? 'Kids' : 'Videos',
        item: kids ? `${BASE_URL}/kids/` : `${BASE_URL}/`,
      },
      { '@type': 'ListItem', position: 3, name: video.title, item: canonical },
    ],
  };

  return shell({
    prefix,
    kids,
    title,
    description,
    canonical,
    image,
    imageAlt: `${video.title} video thumbnail`,
    ogType: 'video.other',
    bodyAttrs: ` data-page="video" data-video-id="${esc(video.id)}" data-kids="${kids ? '1' : '0'}" data-prefix="${prefix}"`,
    jsonLd: [videoObject, crumb],
    cssHref,
    jsHref,
    main,
    sisters,
  });
}

function renderTagPage(page, { cssHref, jsHref, usedTitles = new Set(), sisters = [] }) {
  const kids = page.section === 'kids';
  const prefix = relPrefix(page.depth);
  const label = formatTag(page.tag);
  const canonical = `${BASE_URL}${page.urlPath}`;
  // The Kids area has its own tags, so the same tag name can appear in both
  // sections — the section keeps the two page titles from colliding.
  const stem = `${label} dance videos${kids ? ' for kids' : ''}`;
  const room = MAX_TITLE - TITLE_SUFFIX.length;
  const clipped =
    stem.length > room ? `${stem.slice(0, room - 1).trimEnd()}…` : stem;
  const title = uniqueTitle(`${clipped}${TITLE_SUFFIX}`, usedTitles);
  const description = `Watch ${page.count} ${label} dance ${
    page.count === 1 ? 'video' : 'videos'
  } on Beatavo${kids ? ' Kids' : ''} — fun cartoon music videos to play along with.`;
  const image = page.videos[0] ? thumbUrl(page.videos[0].id, 'hqdefault') : `${BASE_URL}/assets/images/og.png`;

  const cards = page.videos
    .map(
      (v) => `        <article class="card${kids ? ' card--kids' : ''}">
          <a class="card__link" href="${prefix}v/${encodeURIComponent(v.id)}/">
            <span class="card__thumb">
              <img src="${thumbUrl(v.id)}" alt="${esc(v.title)}" width="480" height="360" loading="lazy" decoding="async">
              <span class="card__play">${PLAY_SVG}</span>
            </span>
            <span class="card__title">${esc(v.title)}</span>
          </a>
        </article>`
    )
    .join('\n');

  const main = `  <main id="main">
    <div class="container">
      <nav class="breadcrumb" aria-label="Breadcrumb">
        <ol class="breadcrumb__list">
          <li><a href="${prefix}" data-i18n="breadcrumb_home">Home</a></li>
          <li><a href="${prefix}${kids ? 'kids/' : ''}" data-i18n="${kids ? 'nav_kids' : 'nav_videos'}">${kids ? 'Kids' : 'Videos'}</a></li>
          <li aria-current="page">${esc(label)}</li>
        </ol>
      </nav>

      <section class="tag-page" aria-labelledby="tagHeading">
        <h1 class="tag-page__title" id="tagHeading">${esc(label)} dance videos</h1>
        <p class="tag-page__intro">Watch ${esc(label)} dance videos on Beatavo and play along.</p>
        <div class="video-grid${kids ? ' video-grid--kids' : ''}">
${cards}
        </div>
      </section>
    </div>
  </main>`;

  const itemList = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: `${label} dance videos`,
    itemListElement: page.videos.map((v, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: v.title,
      url: `${BASE_URL}/v/${encodeURIComponent(v.id)}/`,
    })),
  };

  return shell({
    prefix,
    kids,
    title,
    description,
    canonical,
    image,
    imageAlt: page.videos[0]
      ? `${page.videos[0].title} video thumbnail`
      : 'Beatavo logo on a purple and pink gradient',
    robots: page.indexable ? '' : 'noindex,follow',
    bodyAttrs: ` data-page="tag" data-kids="${kids ? '1' : '0'}" data-prefix="${prefix}"`,
    jsonLd: [itemList],
    cssHref,
    jsHref,
    main,
    sisters,
  });
}

/* --------------------------------------------------------- home-page links */

function staticCard(video, { kids = false, href }) {
  return `      <article class="card${kids ? ' card--kids' : ''}">
        <a class="card__link" href="${href}">
          <span class="card__thumb">
            <img src="${thumbUrl(video.id)}" alt="${esc(video.title)}" width="480" height="360" loading="lazy" decoding="async">
            <span class="card__play">${PLAY_SVG}</span>
          </span>
          <span class="card__title">${esc(video.title)}</span>
        </a>
      </article>`;
}

/** Replace only the content between two markers, keeping the markers. */
function injectBlock(html, open, close, body) {
  const start = html.indexOf(open);
  const end = html.indexOf(close);
  if (start === -1 || end === -1 || end < start) return { html, changed: false };
  const next = `${html.slice(0, start + open.length)}${body}${html.slice(end)}`;
  return { html: next, changed: next !== html };
}

/** Replace only the text between the build:videos markers. */
function injectHomeList(html, list) {
  const body = list.length ? `\n${list.join('\n')}\n` : '\n';
  return injectBlock(html, '<!-- build:videos -->', '<!-- /build:videos -->', body);
}

/**
 * CollectionPage + ItemList for the Kids page, built from the kids videos
 * only. The page lists them at runtime, so the list stays in step with data.
 */
function kidsCollectionJsonLd(videos) {
  const kidsVideos = videos.filter((v) => v.section === 'kids');
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Beatavo Kids',
    url: `${BASE_URL}/kids/`,
    description:
      'Beatavo Kids is a simple, family-safe space for little ones to dance along with fun cartoon music videos. Big buttons, no clutter.',
    inLanguage: 'en',
    isPartOf: { '@type': 'WebSite', name: 'Beatavo', url: `${BASE_URL}/` },
    mainEntity: {
      '@type': 'ItemList',
      name: 'Kids dance videos',
      itemListElement: kidsVideos.map((v, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: v.title,
        url: `${BASE_URL}/v/${encodeURIComponent(v.id)}/`,
      })),
    },
  };
}

/* ------------------------------------------------------- cache-safe assets */

function shortHash(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 8);
}

/** Add/refresh ?v=<hash> on local JS and CSS links in one HTML file body. */
function versionAssetLinks(html, version) {
  return html.replace(
    /(href|src)="([^"]*?assets\/(?:css|js)\/[^"?]+\.(?:css|js))(\?v=[^"]*)?"/g,
    (match, attr, path) => {
      const rel = path.replace(/^(?:\.\.\/)+|^\.\//, '');
      const hash = version(rel);
      return `${attr}="${path}${hash ? `?v=${hash}` : ''}"`;
    }
  );
}

async function walkHtml(dir, base = dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walkHtml(full, base)));
    else if (entry.name.endsWith('.html')) found.push(full);
  }
  return found;
}

/** Map an HTML file to its site URL path ("favourites/index.html" -> "/favourites/"). */
function fileToPath(root, file) {
  const rel = file.slice(root.length + 1).replace(/\\/g, '/');
  if (rel === 'index.html') return '/';
  if (rel.endsWith('/index.html')) return `/${rel.slice(0, -'index.html'.length)}`;
  return `/${rel}`;
}

/** URL paths of every page that carries a noindex robots meta. */
async function noindexPaths(root) {
  const paths = new Set();
  for (const file of await walkHtml(root)) {
    const html = await readFile(file, 'utf8');
    if (/<meta\s+name="robots"[^>]*\bnoindex\b/i.test(html)) paths.add(fileToPath(root, file));
  }
  return paths;
}

/* ------------------------------------------------------------------ sitemap */

function urlEntry({ loc, lastmod, changefreq, priority }) {
  const lines = ['  <url>', `    <loc>${xmlEscape(loc)}</loc>`];
  if (lastmod) lines.push(`    <lastmod>${lastmod}</lastmod>`);
  if (changefreq) lines.push(`    <changefreq>${changefreq}</changefreq>`);
  if (priority) lines.push(`    <priority>${priority}</priority>`);
  lines.push('  </url>');
  return lines.join('\n');
}

/* Static entries for a site that has no sitemap yet. These pages are all
   indexable, so they are safe to list; noindex pages are filtered out below. */
const STATIC_ENTRIES = [
  { loc: '/', changefreq: 'daily', priority: '1.0' },
  { loc: '/kids/', changefreq: 'weekly', priority: '0.8' },
  { loc: '/challenge/', changefreq: 'weekly', priority: '0.6' },
  { loc: '/about/', changefreq: 'yearly', priority: '0.4' },
  { loc: '/faq/', changefreq: 'monthly', priority: '0.5' },
  { loc: '/terms/', changefreq: 'yearly', priority: '0.3' },
  { loc: '/privacy/', changefreq: 'yearly', priority: '0.3' },
  { loc: '/contact/', changefreq: 'yearly', priority: '0.3' },
  { loc: '/llms.txt', changefreq: 'monthly', priority: '0.2' },
];

function wrapSitemap(blocks) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${blocks.join('\n')}\n</urlset>\n`;
}

/** Re-serialise one existing <url> block through urlEntry() so re-reading a
 *  sitemap we wrote gives byte-identical output (the regex match drops the
 *  leading indent, which would otherwise make the build non-idempotent). */
function normaliseUrlBlock(block) {
  const pick = (tag) => {
    const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    return m ? m[1] : undefined;
  };
  return urlEntry({
    loc: pick('loc') || '',
    lastmod: pick('lastmod'),
    changefreq: pick('changefreq'),
    priority: pick('priority'),
  });
}

/** Sitemap URLs must be clean https://beatavo.com paths, never query duplicates. */
function cleanSitemapLoc(loc) {
  if (!loc || loc.includes('?') || loc.includes('#')) return false;
  return loc === BASE_URL || loc.startsWith(`${BASE_URL}/`);
}

async function buildSitemap(siteDir, videos, tagPages, noindex = new Set()) {
  const file = join(siteDir, 'sitemap.xml');
  const pathOf = (loc) => (loc.startsWith(BASE_URL) ? loc.slice(BASE_URL.length) || '/' : loc);
  const hasRealVideo = (v) => !PLACEHOLDER_ID.test(v.id) && !PLACEHOLDER_TITLE.test(v.title);
  const validVideoPaths = new Set(
    videos.filter(hasRealVideo).map((v) => `/v/${encodeURIComponent(v.id)}/`)
  );
  const validTagPaths = new Set(
    tagPages
      .filter((page) => page.indexable && page.videos.some(hasRealVideo))
      .map((page) => page.urlPath)
  );
  const existsForCrawler = (loc) => {
    if (!cleanSitemapLoc(loc)) return false;
    const path = pathOf(loc);
    if (noindex.has(path)) return false;
    // Generated pages only exist while the current catalogue still produces
    // them: drop stale entries for removed/placeholder videos and missing or
    // too-small tag pages instead of leaving 404s in the sitemap.
    if (path.startsWith('/v/')) return validVideoPaths.has(path);
    if (/^\/(?:kids\/)?tag\/.+\/$/.test(path)) return validTagPaths.has(path);
    return true;
  };
  let blocks = [];
  if (existsSync(file)) {
    const existing = await readFile(file, 'utf8');
    blocks = [...existing.matchAll(/<url>[\s\S]*?<\/url>/g)]
      .map((m) => normaliseUrlBlock(m[0]))
      // Drop stale entries whose page no longer exists (or is noindex), plus
      // duplicate/non-canonical query URLs. A sitemap must only list live,
      // indexable, clean canonical pages.
      .filter((block) => {
        const loc = (block.match(/<loc>([^<]*)<\/loc>/) || [])[1] || '';
        return existsForCrawler(loc);
      });
  } else {
    blocks = STATIC_ENTRIES.filter((e) => !noindex.has(e.loc)).map((e) =>
      urlEntry({ ...e, loc: `${BASE_URL}${e.loc}` })
    );
  }

  const known = new Set(
    blocks.map((b) => (b.match(/<loc>([^<]+)<\/loc>/) || [])[1]).filter(Boolean)
  );

  const additions = [];
  for (const entry of STATIC_ENTRIES) {
    const loc = `${BASE_URL}${entry.loc}`;
    if (known.has(loc) || noindex.has(entry.loc) || !existsForCrawler(loc)) continue;
    known.add(loc);
    additions.push(urlEntry({ ...entry, loc }));
  }
  for (const v of videos) {
    if (PLACEHOLDER_ID.test(v.id) || PLACEHOLDER_TITLE.test(v.title)) continue;
    const loc = `${BASE_URL}/v/${encodeURIComponent(v.id)}/`;
    if (known.has(loc)) continue;
    known.add(loc);
    additions.push(urlEntry({ loc, lastmod: v.published.slice(0, 10), changefreq: 'monthly', priority: '0.6' }));
  }
  for (const page of tagPages) {
    if (!page.indexable) continue; // noindex pages never enter the sitemap
    const hasRealVideo = page.videos.some(
      (v) => !PLACEHOLDER_ID.test(v.id) && !PLACEHOLDER_TITLE.test(v.title)
    );
    if (!hasRealVideo) continue;
    const loc = `${BASE_URL}${page.urlPath}`;
    if (known.has(loc)) continue;
    known.add(loc);
    additions.push(urlEntry({ loc, changefreq: 'weekly', priority: '0.5' }));
  }

  additions.sort((a, b) => a.localeCompare(b));
  const xml = wrapSitemap([...blocks, ...additions]);
  const current = existsSync(file) ? await readFile(file, 'utf8') : '';
  if (xml !== current) await writeFile(file, xml, 'utf8');
  return current === xml ? 0 : additions.length;
}

async function buildLlms(siteDir) {
  const file = join(siteDir, 'llms.txt');
  if (!existsSync(file)) return false;
  const text = await readFile(file, 'utf8');
  if (text.includes('Videos: https://beatavo.com/sitemap.xml')) return false;
  const anchor = '- Privacy: ';
  let next;
  if (text.includes(anchor)) {
    next = text.replace(/(\n)(- Privacy: [^\n]*\n)/, `$1$2- Videos: https://beatavo.com/sitemap.xml\n`);
  } else {
    next = `${text.replace(/\s*$/, '')}\n\nVideos: https://beatavo.com/sitemap.xml\n`;
  }
  await writeFile(file, next, 'utf8');
  return true;
}

/* ------------------------------------------------------------ service worker */

async function shellHash(siteDir) {
  const files = [];
  for (const dir of ['assets/js', 'assets/css', 'i18n']) {
    const abs = join(siteDir, dir);
    if (!existsSync(abs)) continue;
    for (const name of (await readdir(abs)).sort()) files.push(join(dir, name));
  }
  for (const rel of [
    'index.html',
    'kids/index.html',
    'watch/index.html',
    'tag/index.html',
    'manifest.json',
  ]) {
    if (existsSync(join(siteDir, rel))) files.push(rel);
  }
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update(await readFile(join(siteDir, rel)));
  }
  return hash.digest('hex').slice(0, 8);
}

async function bumpServiceWorker(siteDir) {
  const file = join(siteDir, 'sw.js');
  if (!existsSync(file)) return false;
  const hash = await shellHash(siteDir);
  const sw = await readFile(file, 'utf8');
  const next = sw.replace(
    /const SHELL_HASH = '[^']*';/,
    `const SHELL_HASH = '${hash}';`
  );
  if (next !== sw) {
    await writeFile(file, next, 'utf8');
    return true;
  }
  return false;
}

/* --------------------------------------------------------------------- build */

/**
 * Build all pages into `siteDir`. Returns a small summary object.
 * Does nothing when data/videos.json is missing or empty.
 */
export async function buildSite(siteDir, { log = () => {}, now = new Date() } = {}) {
  const root = resolve(siteDir);
  const dataFile = join(root, 'data', 'videos.json');
  if (!existsSync(dataFile)) {
    log('No data/videos.json — nothing to build.');
    return { skipped: true, videos: 0, videoPages: 0, tagPages: 0 };
  }

  let videos = [];
  try {
    videos = normaliseVideos(JSON.parse(await readFile(dataFile, 'utf8')));
  } catch {
    videos = [];
  }
  if (videos.length === 0) {
    log('data/videos.json is empty — nothing to build.');
    return { skipped: true, videos: 0, videoPages: 0, tagPages: 0 };
  }

  const versionCache = new Map();
  const version = (rel) => {
    if (versionCache.has(rel)) return versionCache.get(rel);
    let hash = '';
    if (existsSync(join(root, rel))) {
      try {
        hash = shortHash(readFileSync(join(root, rel)));
      } catch {
        hash = '';
      }
    }
    versionCache.set(rel, hash);
    return hash;
  };

  const tags = allTags(videos);
  const tagPages = tagPagesFor(videos);
  // Sister-app strip: cached copy only (scripts/build-sisters.mjs refreshes
  // it from the feed). No cache means no strip — never an empty box.
  const sisters = loadCachedSisters(root);
  // Every generated page registers its <title> here so none can repeat.
  const usedTitles = new Set();

  let videoPages = 0;
  for (const video of videos) {
    const dir = join(root, 'v', video.id);
    await mkdir(dir, { recursive: true });
    const html = renderVideoPage(video, videos, tags, {
      cssHref: assetHref('../'.repeat(2), 'assets/css/styles.css', version('assets/css/styles.css')),
      jsHref: assetHref('../'.repeat(2), 'assets/js/video-page.js', version('assets/js/video-page.js')),
      usedTitles,
      sisters,
    });
    await writeFile(join(dir, 'index.html'), html, 'utf8');
    videoPages += 1;
  }

  let tagCount = 0;
  for (const page of tagPages) {
    const dir = join(root, page.dir);
    await mkdir(dir, { recursive: true });
    const prefix = relPrefix(page.depth);
    const html = renderTagPage(page, {
      cssHref: assetHref(prefix, 'assets/css/styles.css', version('assets/css/styles.css')),
      jsHref: assetHref(prefix, 'assets/js/video-page.js', version('assets/js/video-page.js')),
      usedTitles,
      sisters,
    });
    await writeFile(join(dir, 'index.html'), html, 'utf8');
    tagCount += 1;
  }

  // Home + kids: plain links between the build:videos markers.
  let injected = 0;
  // Match each page's default view so the JS grid replaces the list without a
  // visible jump: home opens on the Main tab, the kids page shows Kids only.
  const injectTargets = [
    {
      file: join(root, 'index.html'),
      list: videos.filter((v) => v.section === 'main').slice(0, HOME_LINK_COUNT),
      kids: false,
      href: './v/',
    },
    {
      file: join(root, 'kids', 'index.html'),
      list: videos.filter((v) => v.section === 'kids').slice(0, HOME_LINK_COUNT),
      kids: true,
      href: '../v/',
    },
  ];
  for (const target of injectTargets) {
    if (!existsSync(target.file)) continue;
    const html = await readFile(target.file, 'utf8');
    const list = target.list.map((v) =>
      staticCard(v, { kids: target.kids, href: `${target.href}${encodeURIComponent(v.id)}/` })
    );
    const result = injectHomeList(html, list);
    if (result.changed) {
      await writeFile(target.file, result.html, 'utf8');
      injected += 1;
    }
  }

  // Kids page: keep its CollectionPage JSON-LD in step with the kids videos.
  const kidsFile = join(root, 'kids', 'index.html');
  if (existsSync(kidsFile)) {
    const html = await readFile(kidsFile, 'utf8');
    const block = `\n  ${jsonLdTag(kidsCollectionJsonLd(videos))}\n  `;
    const result = injectBlock(html, '<!-- build:kids-jsonld -->', '<!-- /kids-jsonld -->', block);
    if (result.changed) await writeFile(kidsFile, result.html, 'utf8');
  }

  // Sister-app strip on the existing static pages (generated pages already
  // carry it from footerHtml above). Refreshed from the cached copy.
  let sisterPages = 0;
  for (const file of await walkHtml(root)) {
    if (!isSisterTarget(relative(root, file))) continue;
    const html = await readFile(file, 'utf8');
    const next = injectSisters(html, sisters);
    if (next !== html) {
      await writeFile(file, next, 'utf8');
      sisterPages += 1;
    }
  }

  // Cache-safe asset links on every HTML page (generated and existing).
  let versioned = 0;
  for (const file of await walkHtml(root)) {
    const html = await readFile(file, 'utf8');
    const next = versionAssetLinks(html, version);
    if (next !== html) {
      await writeFile(file, next, 'utf8');
      versioned += 1;
    }
  }

  const noindex = await noindexPaths(root);
  const addedSitemap = await buildSitemap(root, videos, tagPages, noindex);
  const llmsUpdated = await buildLlms(root);
  const swUpdated = await bumpServiceWorker(root);

  log(
    `Built ${videoPages} video pages, ${tagCount} tag pages, injected ${injected} list(s), ` +
      `sister strip on ${sisterPages} page(s), ` +
      `versioned ${versioned} page(s), +${addedSitemap} sitemap URL(s)` +
      `${llmsUpdated ? ', llms.txt updated' : ''}${swUpdated ? ', sw.js updated' : ''}.`
  );

  return {
    skipped: false,
    videos: videos.length,
    videoPages,
    tagPages: tagCount,
    homeInjected: injected,
    sisterPages,
    sisters: sisters.length,
    versionedPages: versioned,
    sitemapAdded: addedSitemap,
    now,
  };
}

function assetHref(prefix, rel, hash) {
  return `${prefix}${rel}${hash ? `?v=${hash}` : ''}`;
}

/* ------------------------------------------------------------------------ cli */

function parseArgs(argv) {
  const args = { site: '.' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--site') args.site = argv[++i] || '.';
    else if (a.startsWith('--site=')) args.site = a.slice('--site='.length);
  }
  return args;
}

async function main() {
  const { site } = parseArgs(process.argv.slice(2));
  await buildSite(site, { log: (msg) => console.log(msg) });
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

export { normaliseVideos, collectTagsForTest as collectTags, formatTag, pageTitle, videoDescription, relatedVideos, injectHomeList, allTags };

/** Alias kept for the tests (matches the front-end helper name). */
function collectTagsForTest(videos) {
  return allTags(videos).filter((entry) => entry.count >= MIN_TAG_VIDEOS);
}

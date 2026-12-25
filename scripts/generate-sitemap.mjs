/**
 * Beatavo — sitemap.xml + robots.txt generator.
 * Reads data/videos.json and writes one URL per watch page, one per category
 * (tag) page, and the static pages. Dependency-free.
 *
 * Usage:  npm run sitemap              (or: node scripts/generate-sitemap.mjs)
 *         SITE_URL=https://example.com npm run sitemap
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

/* Production origin. Override with SITE_URL when deploying elsewhere. */
const BASE_URL = (process.env.SITE_URL || 'https://beatavo.com').replace(/\/+$/, '');

/* A tag only gets its own page once it has this many videos (mirrors data.js). */
const MIN_TAG_VIDEOS = 3;

/* Placeholder / sample entries are never published to search engines. */
const PLACEHOLDER_ID = /^sample/i;
const PLACEHOLDER_TITLE = /\[sample/i;

/* Pages that carry a noindex robots meta — never list these in the sitemap. */
const NOINDEX_PATHS = new Set([
  '/favourites/',
  '/favorites/',
  '/playlists/',
  '/embed/',
  '/offline.html',
  '/404.html',
]);

function xmlEscape(str) {
  return String(str).replace(
    /[<>&'"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c])
  );
}

/** Keep only well-formed entries we can build a watch URL from. */
function normalise(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (v) =>
      v &&
      typeof v.id === 'string' &&
      v.id.trim() !== '' &&
      typeof v.title === 'string' &&
      v.title.trim() !== '' &&
      (v.section === 'main' || v.section === 'kids') &&
      !PLACEHOLDER_ID.test(v.id) &&
      !PLACEHOLDER_TITLE.test(v.title)
  );
}

/** Tags in one section with at least `MIN_TAG_VIDEOS` videos — same rule as the front-end. */
function collectTags(list, section) {
  const counts = new Map();
  for (const v of list.filter((item) => item.section === section)) {
    const tags = Array.isArray(v.tags) ? v.tags : [];
    const unique = new Set(
      tags
        .filter((x) => typeof x === 'string')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
    );
    for (const tag of unique) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return Array.from(counts, ([tag, count]) => ({ tag, count }))
    .filter((entry) => entry.count >= MIN_TAG_VIDEOS)
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

function urlEntry({ loc, lastmod, changefreq, priority }) {
  const lines = ['  <url>', `    <loc>${xmlEscape(loc)}</loc>`];
  if (lastmod) lines.push(`    <lastmod>${lastmod}</lastmod>`);
  if (changefreq) lines.push(`    <changefreq>${changefreq}</changefreq>`);
  if (priority) lines.push(`    <priority>${priority}</priority>`);
  lines.push('  </url>');
  return lines.join('\n');
}

async function main() {
  const raw = await readFile(resolve(root, 'data/videos.json'), 'utf8');
  const videos = normalise(JSON.parse(raw));
  const today = new Date().toISOString().slice(0, 10);

  const entries = [
    { loc: `${BASE_URL}/`, changefreq: 'daily', priority: '1.0', lastmod: today },
    { loc: `${BASE_URL}/kids/`, changefreq: 'weekly', priority: '0.8', lastmod: today },
    { loc: `${BASE_URL}/challenge/`, changefreq: 'weekly', priority: '0.6', lastmod: today },
  ];

  for (const v of videos) {
    entries.push({
      loc: `${BASE_URL}/v/${encodeURIComponent(v.id)}/`,
      lastmod: (v.published || '').slice(0, 10) || today,
      priority: '0.6',
    });
  }

  for (const section of ['main', 'kids']) {
    for (const { tag } of collectTags(videos, section)) {
      entries.push({
        loc:
          section === 'kids'
            ? `${BASE_URL}/kids/tag/${encodeURIComponent(tag)}/`
            : `${BASE_URL}/tag/${encodeURIComponent(tag)}/`,
        changefreq: 'weekly',
        priority: '0.5',
        lastmod: today,
      });
    }
  }

  entries.push({ loc: `${BASE_URL}/about/`, changefreq: 'yearly', priority: '0.4', lastmod: today });
  entries.push({ loc: `${BASE_URL}/faq/`, changefreq: 'monthly', priority: '0.5', lastmod: today });
  entries.push({ loc: `${BASE_URL}/terms/`, changefreq: 'yearly', priority: '0.3', lastmod: today });
  entries.push({ loc: `${BASE_URL}/privacy/`, changefreq: 'yearly', priority: '0.3', lastmod: today });
  entries.push({ loc: `${BASE_URL}/contact/`, changefreq: 'yearly', priority: '0.3', lastmod: today });
  entries.push({ loc: `${BASE_URL}/llms.txt`, changefreq: 'monthly', priority: '0.2', lastmod: today });

  // A noindex page must never sit in the sitemap (it tells crawlers to ignore
  // the URL while the sitemap asks them to visit it).
  const listed = entries.filter((e) => !NOINDEX_PATHS.has(e.loc.replace(BASE_URL, '')));

  const sitemap =
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      listed.map(urlEntry).join('\n'),
      '</urlset>',
      '',
    ].join('\n') + '\n';

  const robots = ['User-agent: *', 'Allow: /', '', `Sitemap: ${BASE_URL}/sitemap.xml`, ''].join('\n');

  await writeFile(resolve(root, 'sitemap.xml'), sitemap, 'utf8');
  await writeFile(resolve(root, 'robots.txt'), robots, 'utf8');

  console.log(`Wrote sitemap.xml (${listed.length} URLs) and robots.txt for ${BASE_URL}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

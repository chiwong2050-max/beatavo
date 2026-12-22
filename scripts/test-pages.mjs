/**
 * Beatavo — tests for scripts/build-pages.mjs.
 *
 * Run with:  node --test scripts/test-pages.mjs   (or: npm run test:pages)
 *
 * Every test builds a throwaway site in the OS temp folder from a fixed
 * six-video sample, so nothing here touches the real data/videos.json.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSite } from './build-pages.mjs';

const BASE = 'https://beatavo.com';

const SAMPLE = [
  { id: 'vid-a', title: 'Alpha Robot Boogie', section: 'main', published: '2026-01-05', tags: ['robots', 'party'] },
  { id: 'vid-b', title: 'Beta Neon Disco Cats', section: 'main', published: '2025-12-18', tags: ['animals', 'party'] },
  { id: 'vid-c', title: 'Gamma Funky Penguin', section: 'main', published: '2025-11-30', tags: ['animals', 'party'] },
  { id: 'kid-a', title: 'Delta Baby Shark Wiggle', section: 'kids', published: '2026-01-09', tags: ['animals', 'kids-favourites'] },
  { id: 'kid-b', title: 'Epsilon Counting Sheep Hop', section: 'kids', published: '2025-12-22', tags: ['animals', 'kids-favourites'] },
  { id: 'kid-c', title: 'Zeta Happy Dino Stomp', section: 'kids', published: '2025-12-01', tags: ['animals', 'kids-favourites'] },
];

const MAIN_IDS = ['vid-a', 'vid-b', 'vid-c'];
const KIDS_IDS = ['kid-a', 'kid-b', 'kid-c'];

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head><title>Beatavo</title>
<link rel="stylesheet" href="./assets/css/styles.css"></head>
<body><div class="video-grid" id="videoGrid" role="tabpanel">
<!-- build:videos -->
<!-- /build:videos -->
</div>
<script type="module" src="./assets/js/home.js"></script></body></html>
`;

const KIDS_HTML = `<!doctype html>
<html lang="en">
<head><title>Beatavo Kids</title>
<!-- build:kids-jsonld -->
<!-- /kids-jsonld -->
<link rel="stylesheet" href="../assets/css/styles.css"></head>
<body><div class="video-grid video-grid--kids" id="kidsGrid">
<!-- build:videos -->
<!-- /build:videos -->
</div>
<script type="module" src="../assets/js/video-page.js"></script></body></html>
`;

const SW_JS = `/* test worker */
const VERSION = 'v12';
const SHELL_HASH = 'dev';
const SHELL_CACHE = \`beatavo-shell-\${VERSION}-\${SHELL_HASH}\`;
`;

/** Create a throwaway site folder containing the sample catalogue. */
async function makeSite() {
  const root = await mkdtemp(join(tmpdir(), 'beatavo-pages-'));
  await mkdir(join(root, 'data'), { recursive: true });
  await mkdir(join(root, 'assets', 'css'), { recursive: true });
  await mkdir(join(root, 'assets', 'js'), { recursive: true });
  await mkdir(join(root, 'kids'), { recursive: true });
  await writeFile(join(root, 'data', 'videos.json'), JSON.stringify(SAMPLE, null, 2));
  await writeFile(join(root, 'index.html'), INDEX_HTML);
  await writeFile(join(root, 'kids', 'index.html'), KIDS_HTML);
  await writeFile(join(root, 'sw.js'), SW_JS);
  await writeFile(join(root, 'assets', 'css', 'styles.css'), '.a{color:red}\n');
  await writeFile(join(root, 'assets', 'js', 'home.js'), 'export const x = 1;\n');
  await writeFile(join(root, 'assets', 'js', 'video-page.js'), 'export const y = 2;\n');
  return root;
}

async function readIf(file) {
  return existsSync(file) ? readFile(file, 'utf8') : null;
}

/** Every file under `dir` as `relativePath -> content`, for equality checks. */
async function snapshot(dir, base = dir, out = {}) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = full.slice(base.length + 1).replace(/\\/g, '/');
    if (entry.isDirectory()) await snapshot(full, base, out);
    else out[rel] = await readFile(full, 'utf8');
  }
  return out;
}

/** All <script type="application/ld+json"> blocks on a page, parsed. */
function jsonLdBlocks(html) {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
    (m) => JSON.parse(m[1])
  );
}

function blockBetween(html, open, close) {
  const a = html.indexOf(open);
  const b = html.indexOf(close);
  return a === -1 || b === -1 ? '' : html.slice(a + open.length, b);
}

test('builds one page per video, tags and a sitemap from the sample', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));

  const summary = await buildSite(root, { log: () => {} });

  assert.equal(summary.skipped, false);
  assert.equal(summary.videoPages, 6);

  // One page per video.
  for (const id of [...MAIN_IDS, ...KIDS_IDS]) {
    assert.ok(existsSync(join(root, 'v', id, 'index.html')), `/v/${id}/index.html exists`);
  }

  // Indexable tag pages (>= 3 videos in their section).
  assert.ok(existsSync(join(root, 'tag', 'party', 'index.html')));
  assert.ok(existsSync(join(root, 'kids', 'tag', 'animals', 'index.html')));
  assert.ok(existsSync(join(root, 'kids', 'tag', 'kids-favourites', 'index.html')));

  // Tags with fewer than 3 videos still get a page, but noindex,follow.
  const mainAnimals = await readIf(join(root, 'tag', 'animals', 'index.html'));
  const mainRobots = await readIf(join(root, 'tag', 'robots', 'index.html'));
  assert.match(mainAnimals || '', /<meta name="robots" content="noindex,follow">/);
  assert.match(mainRobots || '', /<meta name="robots" content="noindex,follow">/);
});

test('titles are unique, honest and under the length limit', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const titles = [];
  for (const id of [...MAIN_IDS, ...KIDS_IDS]) {
    const html = await readFile(join(root, 'v', id, 'index.html'), 'utf8');
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
    assert.ok(title.length > 0, 'has a title');
    assert.ok(title.length < 62, `title under 62 chars: ${title}`);
    assert.equal((title.match(/\| Beatavo/g) || []).length, 1, 'exactly one "| Beatavo"');
    titles.push(title);
  }
  assert.equal(new Set(titles).size, titles.length, 'all titles unique');
});

test('VideoObject JSON-LD parses and invents no fields', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const allowed = new Set([
    '@context',
    '@type',
    'name',
    'description',
    'thumbnailUrl',
    'uploadDate',
    'embedUrl',
    'isFamilyFriendly',
  ]);

  const html = await readFile(join(root, 'v', 'vid-a', 'index.html'), 'utf8');
  const blocks = jsonLdBlocks(html);
  const video = blocks.find((b) => b['@type'] === 'VideoObject');
  assert.ok(video, 'VideoObject present');
  assert.equal(video.name, 'Alpha Robot Boogie');
  assert.equal(video.uploadDate, '2026-01-05');
  assert.equal(video.isFamilyFriendly, true);
  assert.equal(video.embedUrl, 'https://www.youtube.com/embed/vid-a');
  assert.deepEqual(video.thumbnailUrl, ['https://i.ytimg.com/vi/vid-a/hqdefault.jpg']);

  for (const key of Object.keys(video)) {
    assert.ok(allowed.has(key), `no invented field: ${key}`);
  }
  assert.ok(blocks.some((b) => b['@type'] === 'BreadcrumbList'), 'BreadcrumbList present');
});

test('video pages say a little about the video in visible text', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const main = await readFile(join(root, 'v', 'vid-a', 'index.html'), 'utf8');
  assert.match(main, /About this video:/);
  assert.match(main, /Alpha Robot Boogie is a Main Beatavo dance cartoon published on 5 Jan 2026/);
  assert.match(main, /hosted on YouTube/);

  const kids = await readFile(join(root, 'v', 'kid-a', 'index.html'), 'utf8');
  assert.match(kids, /Delta Baby Shark Wiggle is a Kids Beatavo dance cartoon published on 9 Jan 2026/);
});

test('the kids page carries a CollectionPage JSON-LD for kids videos only', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const html = await readFile(join(root, 'kids', 'index.html'), 'utf8');
  const collection = jsonLdBlocks(html).find((b) => b['@type'] === 'CollectionPage');
  assert.ok(collection, 'CollectionPage present');
  assert.equal(collection.url, `${BASE}/kids/`);
  assert.equal(collection.mainEntity['@type'], 'ItemList');
  const ids = collection.mainEntity.itemListElement.map((item) =>
    item.url.slice(`${BASE}/v/`.length).replace(/\/$/, '')
  );
  assert.deepEqual(ids.sort(), [...KIDS_IDS].sort());
});

test('a kids video stays inside the kids area', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const kidsHtml = await readFile(join(root, 'v', 'kid-a', 'index.html'), 'utf8');
  assert.match(kidsHtml, /data-kids="1"/);
  assert.match(kidsHtml, /Made for kids/);
  assert.match(kidsHtml, /href="\.\.\/\.\.\/kids\/"/, 'breadcrumb links to Kids');

  // Related links on a kids page are kids videos only.
  const kidsRelated = [...kidsHtml.matchAll(/href="\.\.\/\.\.\/v\/([^/"]+)\//g)].map((m) => m[1]);
  assert.ok(kidsRelated.length > 0, 'kids page has related videos');
  for (const id of kidsRelated) assert.ok(KIDS_IDS.includes(id), `kid related: ${id}`);

  // The home page's injected list shows main videos only.
  const home = await readFile(join(root, 'index.html'), 'utf8');
  const injected = blockBetween(home, '<!-- build:videos -->', '<!-- /build:videos -->');
  assert.match(injected, /\.\/v\/vid-a\//);
  for (const id of KIDS_IDS) assert.ok(!injected.includes(id), `home list excludes ${id}`);

  // A main page never links to kids videos either.
  const mainHtml = await readFile(join(root, 'v', 'vid-a', 'index.html'), 'utf8');
  const mainRelated = [...mainHtml.matchAll(/href="\.\.\/\.\.\/v\/([^/"]+)\//g)].map((m) => m[1]);
  for (const id of mainRelated) assert.ok(MAIN_IDS.includes(id), `main related: ${id}`);
});

test('sitemap lists new pages and skips noindex ones', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const sitemap = await readFile(join(root, 'sitemap.xml'), 'utf8');
  for (const id of [...MAIN_IDS, ...KIDS_IDS]) {
    assert.ok(sitemap.includes(`${BASE}/v/${id}/`), `sitemap has /v/${id}/`);
  }
  assert.ok(sitemap.includes(`${BASE}/tag/party/`), 'indexable tag listed');
  assert.ok(sitemap.includes(`${BASE}/kids/tag/animals/`), 'indexable kids tag listed');
  assert.ok(sitemap.includes(`${BASE}/kids/tag/kids-favourites/`), 'indexable kids tag listed');

  assert.ok(!sitemap.includes(`${BASE}/tag/animals/`), 'noindex tag kept out');
  assert.ok(!sitemap.includes(`${BASE}/tag/robots/`), 'noindex tag kept out');
});

test('asset links are versioned and the service worker cache is content-addressed', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));
  await buildSite(root, { log: () => {} });

  const page = await readFile(join(root, 'v', 'vid-a', 'index.html'), 'utf8');
  assert.match(page, /assets\/css\/styles\.css\?v=[0-9a-f]{8}/);
  assert.match(page, /assets\/js\/video-page\.js\?v=[0-9a-f]{8}/);

  const sw = await readFile(join(root, 'sw.js'), 'utf8');
  assert.match(sw, /const SHELL_HASH = '[0-9a-f]{8}';/);
});

test('running twice gives identical output (idempotent)', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));

  await buildSite(root, { log: () => {} });
  const first = await snapshot(root);
  await buildSite(root, { log: () => {} });
  const second = await snapshot(root);

  assert.deepEqual(second, first);
});

test('does nothing, and exits cleanly, when videos.json is missing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beatavo-nodata-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const summary = await buildSite(root, { log: () => {} });
  assert.equal(summary.skipped, true);
  assert.equal(summary.videoPages, 0);
  assert.ok(!existsSync(join(root, 'v')), 'no pages written');
});

const titleOf = (html) => (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
const descOf = (html) =>
  (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '';

test('videos that share a title still get unique titles and descriptions', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));

  // Three videos with the exact same title — two even share a publish date.
  const dupes = [
    { id: 'dup-a', title: 'Color Crunch Lunch', section: 'main', published: '2026-01-05', tags: ['party'] },
    { id: 'dup-b', title: 'Color Crunch Lunch', section: 'main', published: '2024-03-02', tags: ['party'] },
    { id: 'dup-c', title: 'Color Crunch Lunch', section: 'main', published: '2024-03-02', tags: ['party'] },
  ];
  await writeFile(join(root, 'data', 'videos.json'), JSON.stringify(dupes));
  await buildSite(root, { log: () => {} });

  const pages = await Promise.all(
    ['dup-a', 'dup-b', 'dup-c'].map((id) => readFile(join(root, 'v', id, 'index.html'), 'utf8'))
  );
  const titles = pages.map(titleOf);
  const descriptions = pages.map(descOf);
  assert.equal(new Set(titles).size, 3, `titles unique: ${titles.join(' / ')}`);
  assert.equal(new Set(descriptions).size, 3, 'descriptions unique');
  for (const title of titles) assert.ok(title.length < 62, `title under 62: ${title}`);
});

test('a main tag and a kids tag with the same name get distinct titles', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));

  const list = [
    { id: 'm1', title: 'Main One', section: 'main', published: '2026-01-05', tags: ['animals'] },
    { id: 'm2', title: 'Main Two', section: 'main', published: '2026-01-04', tags: ['animals'] },
    { id: 'm3', title: 'Main Three', section: 'main', published: '2026-01-03', tags: ['animals'] },
    { id: 'k1', title: 'Kids One', section: 'kids', published: '2026-01-05', tags: ['animals'] },
    { id: 'k2', title: 'Kids Two', section: 'kids', published: '2026-01-04', tags: ['animals'] },
    { id: 'k3', title: 'Kids Three', section: 'kids', published: '2026-01-03', tags: ['animals'] },
  ];
  await writeFile(join(root, 'data', 'videos.json'), JSON.stringify(list));
  await buildSite(root, { log: () => {} });

  const main = await readFile(join(root, 'tag', 'animals', 'index.html'), 'utf8');
  const kids = await readFile(join(root, 'kids', 'tag', 'animals', 'index.html'), 'utf8');
  assert.notEqual(titleOf(main), titleOf(kids), 'main and kids tag titles differ');
});

test('an existing sitemap entry for a noindex page is dropped', async (t) => {
  const root = await makeSite();
  t.after(() => rm(root, { recursive: true, force: true }));

  // A noindex page that a previous build wrongly listed in the sitemap.
  await mkdir(join(root, 'favourites'), { recursive: true });
  await writeFile(
    join(root, 'favourites', 'index.html'),
    '<!doctype html><html><head><meta name="robots" content="noindex">' +
      '<title>Favourites</title></head><body></body></html>'
  );
  await writeFile(
    join(root, 'sitemap.xml'),
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      `  <url>\n    <loc>${BASE}/favourites/</loc>\n  </url>\n` +
      `  <url>\n    <loc>${BASE}/faq/</loc>\n  </url>\n` +
      '</urlset>\n'
  );

  await buildSite(root, { log: () => {} });

  const sitemap = await readFile(join(root, 'sitemap.xml'), 'utf8');
  assert.ok(!sitemap.includes(`${BASE}/favourites/`), 'noindex page dropped from the sitemap');
  assert.ok(sitemap.includes(`${BASE}/faq/`), 'indexable page kept in the sitemap');
});

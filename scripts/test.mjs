/**
 * Beatavo — tiny, dependency-free test runner.
 *
 * Covers the visitor features added this round:
 *   - typo-tolerant search against a fixture catalogue,
 *   - the new /faq/ and /llms.txt content (must not 404),
 *   - the sitemap includes the new pages,
 *   - the "report a problem" store (honeypot never stored; good report stored
 *     and then removed).
 *
 * Usage:  npm test   (or: node scripts/test.mjs)
 */
import { readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import { searchVideos } from '../assets/js/data.js';
import { LOCALES, URL_CODES } from '../assets/js/i18n.js';
import {
  handleReport,
  readReports,
  clearReports,
  MIN_FILL_MS,
  REPORT_REASONS,
} from './report-store.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

let passed = 0;
let failed = 0;

function check(name, condition) {
  if (condition) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${name}`);
  }
}

function checkEqual(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    console.error(`      expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  check(name, ok);
}

/* ------------------------------------------------------------------ search */

const CATALOGUE = [
  { id: 'a', title: 'Funky Penguin Shuffle', tags: ['penguin', 'funky'] },
  { id: 'b', title: 'Banana Dance Party', tags: ['banana', 'party'] },
  { id: 'c', title: 'Robot Boogie', tags: ['robot'] },
  { id: 'd', title: 'Jungle Jump', tags: ['jungle', 'jump'] },
];

function ids(result) {
  return result.list.map((v) => v.id).sort();
}

function searchTests() {
  console.log('search — typo tolerance');
  const catalogueIds = new Set(CATALOGUE.map((v) => v.id));

  // Exact title matches keep working, and never show a correction.
  const exact = searchVideos(CATALOGUE, 'Banana Dance');
  checkEqual('exact title match returns the right video', ids(exact), ['b']);
  checkEqual('exact title match shows no correction', exact.correction, '');

  // Single-letter typo in a title word.
  const typo = searchVideos(CATALOGUE, 'pengun');
  checkEqual('one-letter typo finds the penguin video', ids(typo), ['a']);
  checkEqual('typo suggests the corrected word', typo.correction, 'penguin');

  // Single-letter typo that matches a tag.
  const typoTag = searchVideos(CATALOGUE, 'bnana');
  checkEqual('typo finds the video by tag', ids(typoTag), ['b']);
  checkEqual('typo by tag suggests the corrected word', typoTag.correction, 'banana');

  // Nothing matches — and never invents videos outside the catalogue.
  const none = searchVideos(CATALOGUE, 'zzzzqq');
  checkEqual('no match returns an empty list', none.list.length, 0);
  checkEqual('no match shows no correction', none.correction, '');

  // Every result is genuinely part of the catalogue.
  for (const q of ['penguin', 'pengun', 'bnana', 'robot', 'jungle jump', 'party']) {
    const result = searchVideos(CATALOGUE, q);
    check(
      `only catalogue videos returned for "${q}"`,
      result.list.every((v) => catalogueIds.has(v.id))
    );
  }

  // Empty query returns everything.
  checkEqual('empty query returns the whole list', ids(searchVideos(CATALOGUE, '')), ['a', 'b', 'c', 'd']);
}

/* --------------------------------------------------------- pages exist */

function pageTests() {
  console.log('pages — new content is present');
  check('faq/index.html exists', existsSync(join(root, 'faq', 'index.html')));
  check('llms.txt exists', existsSync(join(root, 'llms.txt')));
  check('terms/index.html exists', existsSync(join(root, 'terms', 'index.html')));
  check('favourites/index.html exists', existsSync(join(root, 'favourites', 'index.html')));
}

/* ------------------------------------------------------------- sitemap */

async function sitemapTests() {
  console.log('sitemap — new pages are listed, noindex pages are not');
  const xml = await readFile(join(root, 'sitemap.xml'), 'utf8').catch(() => '');
  for (const path of ['/faq/', '/terms/', '/llms.txt']) {
    check(`sitemap lists ${path}`, xml.includes(`<loc>https://beatavo.com${path}</loc>`));
  }
  check('sitemap has no noindex markers', !xml.includes('noindex'));

  // A noindex page must never be asked to be crawled via the sitemap.
  for (const path of [
    '/favourites/',
    '/favorites/',
    '/playlists/',
    '/embed/',
    '/offline.html',
    '/404.html',
  ]) {
    check(
      `sitemap leaves noindex page out: ${path}`,
      !xml.includes(`<loc>https://beatavo.com${path}</loc>`)
    );
  }

  const robots = await readFile(join(root, 'robots.txt'), 'utf8').catch(() => '');
  check('robots.txt allows crawlers', /Allow: \//.test(robots));
  check('robots.txt points at the sitemap', robots.includes('Sitemap: https://beatavo.com/sitemap.xml'));
}

/* ---------------------------------------------------- report store */

async function reportTests() {
  console.log('report a problem — store behaves');
  const file = join(tmpdir(), `beatavo-reports-${process.pid}-${Date.now()}.jsonl`);
  await clearReports(file);

  // Honeypot filled → friendly reply, nothing stored.
  const bot = await handleReport(
    { videoId: 'a', reason: 'other', note: 'spam', website: 'http://spam.example', elapsedMs: 99999 },
    { ip: '', file }
  );
  checkEqual('honeypot gets a 200 thank-you', bot.status, 200);
  checkEqual('honeypot is not stored', (await readReports(file)).length, 0);

  // Too fast → rejected.
  const fast = await handleReport(
    { videoId: 'a', reason: 'title', note: '', elapsedMs: MIN_FILL_MS - 1 },
    { ip: '', file }
  );
  checkEqual('a too-fast report is rejected', fast.status, 400);

  // A good report is stored.
  const good = await handleReport(
    { videoId: 'a', reason: REPORT_REASONS[0], note: 'sound is off', elapsedMs: MIN_FILL_MS + 500 },
    { ip: '', file }
  );
  checkEqual('a good report gets a 200 thank-you', good.status, 200);
  const stored = await readReports(file);
  checkEqual('exactly one report stored', stored.length, 1);
  checkEqual('stored report keeps the video id', stored[0] && stored[0].videoId, 'a');

  // Remove the report again (the test cleans up after itself).
  await clearReports(file);
  checkEqual('the report can be removed', (await readReports(file)).length, 0);
  await rm(file, { force: true });
}

/* ------------------------------------------------------------- i18n */

async function i18nTests() {
  console.log('i18n — locales stay in step with English');
  const dir = join(root, 'i18n');
  const en = JSON.parse(await readFile(join(dir, 'en.json'), 'utf8'));
  const enKeys = Object.keys(en).sort();
  for (const code of ['es', 'pt', 'fr', 'zh-Hans', 'hi', 'ar', 'id']) {
    const dict = JSON.parse(await readFile(join(dir, `${code}.json`), 'utf8'));
    const missing = enKeys.filter((k) => !(k in dict));
    check(`i18n/${code}.json is valid JSON with all English keys`, missing.length === 0);
  }

  console.log('i18n — every language has a real page and hreflang alternates');
  const home = await readFile(join(root, 'index.html'), 'utf8');
  for (const { code } of LOCALES) {
    if (code === 'en') continue;
    const urlCode = URL_CODES[code];
    const dict = JSON.parse(await readFile(join(dir, `${code}.json`), 'utf8'));
    const page = await readFile(join(root, urlCode, 'index.html'), 'utf8').catch(() => '');
    const hero = String(dict.hero_title).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
    check(`/${urlCode}/ page exists with <html lang="${code}">`, page.includes(`<html lang="${code}"`));
    check(`/${urlCode}/ page shows its own hero text`, page.includes(hero));
    check(
      `/${urlCode}/ page is self-canonical`,
      page.includes(`<link rel="canonical" href="https://beatavo.com/${urlCode}/"`)
    );
    check(`/${urlCode}/ page declares hreflang alternates`, page.includes(`hreflang="${code}"`));
    check(`home page links hreflang="${code}"`, home.includes(`hreflang="${code}"`));
  }
}

async function main() {
  searchTests();
  pageTests();
  await sitemapTests();
  await reportTests();
  await i18nTests();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

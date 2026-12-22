#!/usr/bin/env node
/**
 * Beatavo — build the language home pages.
 *
 * Writes one real, server-rendered copy of index.html per language:
 *   /es/index.html  /pt/  /fr/  /zh/  /hi/  /ar/  /id/
 *
 * Each copy is index.html with every data-i18n* string replaced by that
 * language, <html lang/dir> set, its own canonical, and relative links moved
 * one level up (data-prefix="../"). English stays at the site root.
 *
 * It is idempotent: run it again after editing index.html or a translation.
 *
 * Usage:  node scripts/build-locales.mjs
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { LOCALES, URL_CODES } from '../assets/js/i18n.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASE_URL = 'https://beatavo.com';

function escapeText(str) {
  return String(str).replace(
    /[&<>]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])
  );
}

function escapeAttr(str) {
  return String(str).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])
  );
}

/** Replace the inner content of every element carrying a data-i18n attribute. */
function translateMarkup(html, dict) {
  // Paragraphs that contain links are stored as trusted HTML.
  html = html.replace(
    /<([a-z][\w-]*)([^>]*\bdata-i18n-html="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/gi,
    (match, tag, attrs, key) => {
      if (!(key in dict)) return match;
      return `<${tag}${attrs}>${dict[key]}</${tag}>`;
    }
  );

  html = html.replace(
    /<([a-z][\w-]*)([^>]*\bdata-i18n="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/gi,
    (match, tag, attrs, key) => {
      if (!(key in dict)) return match;
      return `<${tag}${attrs}>${escapeText(dict[key])}</${tag}>`;
    }
  );

  const attributePairs = [
    ['placeholder', 'data-i18n-placeholder'],
    ['aria-label', 'data-i18n-aria-label'],
    ['title', 'data-i18n-title'],
    ['content', 'data-i18n-content'],
  ];
  for (const [attr, dataAttr] of attributePairs) {
    const tagRe = new RegExp(`<([a-z][\\w-]*)([^>]*\\b${dataAttr}="([^"]+)"[^>]*)>`, 'gi');
    html = html.replace(tagRe, (match, tag, attrs, key) => {
      if (!(key in dict)) return match;
      const attrRe = new RegExp(`(\\b${attr}=")[^"]*(")`);
      if (!attrRe.test(attrs)) return match;
      return `<${tag}${attrs.replace(attrRe, (m, open, close) => `${open}${escapeAttr(dict[key])}${close}`)}>`;
    });
  }
  return html;
}

/** Turn the English template into one language's home page. */
export function localizePage(template, code, dict) {
  const meta = LOCALES.find((l) => l.code === code);
  if (!meta) throw new Error(`Unknown locale: ${code}`);
  const url = `${BASE_URL}/${URL_CODES[code]}/`;

  let html = template.replace(
    /<html lang="en">/,
    `<html lang="${code}" dir="${meta.dir}">`
  );
  html = translateMarkup(html, dict);

  // Canonical and og:url point at this language's own page.
  html = html.replace(/<([a-z][\w-]*)([^>]*\bdata-locale-url[^>]*)>/gi, (match, tag, attrs) => {
    let next = attrs;
    if (/\bhref="/.test(next)) next = next.replace(/(\bhref=")[^"]*(")/, `$1${url}$2`);
    if (/\bcontent="/.test(next)) next = next.replace(/(\bcontent=")[^"]*(")/, `$1${url}$2`);
    return `<${tag}${next}>`;
  });

  // Structured data should name the language it is actually in.
  html = html.replace(/"inLanguage": "en"/, `"inLanguage": ${JSON.stringify(code)}`);

  // One level deep: tell the app and move every relative link up a level.
  html = html.replace('<body>', `<body data-prefix="../" data-locale="${code}">`);
  html = html.replace(/\b(href|src)="\.\//g, '$1="../');

  return html;
}

/** Write every language home page. Returns the list of written paths. */
export async function buildLocales(siteDir = root) {
  const template = await readFile(resolve(siteDir, 'index.html'), 'utf8');
  const english = JSON.parse(await readFile(resolve(siteDir, 'i18n', 'en.json'), 'utf8'));
  const written = [];

  for (const [code, urlCode] of Object.entries(URL_CODES)) {
    const localised = JSON.parse(
      await readFile(resolve(siteDir, 'i18n', `${code}.json`), 'utf8')
    );
    const html = localizePage(template, code, { ...english, ...localised });
    const dir = resolve(siteDir, urlCode);
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, 'index.html'), html, 'utf8');
    written.push(`${urlCode}/index.html`);
  }
  return written;
}

async function main() {
  const written = await buildLocales();
  console.log(`Wrote ${written.length} language pages: ${written.join(', ')}`);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

/**
 * Beatavo — "Report a problem" store.
 *
 * A tiny, dependency-free helper shared by the preview server (which serves
 * POST /api/report) and the tests. Reports are kept for review only — nothing
 * is changed or removed automatically.
 *
 * No secret is required or stored: a report is just appended to a local JSONL
 * file. The location can be pointed at private storage with the REPORT_FILE
 * environment variable, so no path or value is hard-coded into the front end.
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Where reports are kept. Override with REPORT_FILE (e.g. private storage). */
export const REPORT_FILE = process.env.REPORT_FILE || join(root, 'reports', 'reports.jsonl');

/** A report filled in faster than this is treated as a bot. */
export const MIN_FILL_MS = 1200;
/** Longest note we keep. */
export const MAX_NOTE_LENGTH = 500;
/** The reasons the panel offers. */
export const REPORT_REASONS = ['unavailable', 'title', 'unsafe', 'other'];

const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** ip -> [timestamps] */
const rateHits = new Map();

function isRateLimited(ip, now) {
  if (!ip) return false;
  const hits = (rateHits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX) {
    rateHits.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateHits.set(ip, hits);
  return false;
}

/**
 * Validate a report payload. Pure — performs no I/O.
 * @returns {{ok:true, honeypot:boolean, record?:object}|{ok:false, error:string}}
 */
export function validateReport(input, now = Date.now()) {
  const data = input && typeof input === 'object' ? input : {};

  // Hidden honeypot: a real visitor never fills this in. If it is filled we
  // pretend everything worked but store nothing.
  if (typeof data.website === 'string' && data.website.trim() !== '') {
    return { ok: true, honeypot: true };
  }

  const reason = String(data.reason || '').trim();
  if (!REPORT_REASONS.includes(reason)) return { ok: false, error: 'reason' };

  const videoId = String(data.videoId || '').trim().slice(0, 64);
  if (!videoId) return { ok: false, error: 'video' };

  const note = String(data.note || '').slice(0, MAX_NOTE_LENGTH);

  const elapsedMs = Number(data.elapsedMs);
  if (!Number.isFinite(elapsedMs) || elapsedMs < MIN_FILL_MS) {
    return { ok: false, error: 'too_fast' };
  }

  return {
    ok: true,
    honeypot: false,
    record: { videoId, reason, note, at: new Date(now).toISOString() },
  };
}

/** Append a validated record to the JSONL store. */
export async function storeReport(record, file = REPORT_FILE) {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/** Read every stored report (used by tests and review tooling). */
export async function readReports(file = REPORT_FILE) {
  const raw = await readFile(file, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Empty the store (used by tests). */
export async function clearReports(file = REPORT_FILE) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '', 'utf8');
}

/**
 * Handle a report end to end: honeypot, validation, rate limit, storage.
 * @returns {Promise<{status:number, body:object}>}
 */
export async function handleReport(input, { ip = '', now = Date.now(), file = REPORT_FILE } = {}) {
  const result = validateReport(input, now);
  if (!result.ok) {
    return { status: 400, body: { ok: false, error: result.error } };
  }
  // A filled honeypot gets the same friendly reply, but is never stored.
  if (result.honeypot) {
    return { status: 200, body: { ok: true, thanks: true } };
  }
  if (isRateLimited(ip, now)) {
    return { status: 429, body: { ok: false, error: 'rate' } };
  }
  await storeReport(result.record, file);
  return { status: 200, body: { ok: true, thanks: true } };
}

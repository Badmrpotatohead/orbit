// #7626a — OpenCode Go quota drawer entry, computed from OpenCode's OWN local
// records rather than a live API (Go exposes no usage API — measured 2026-09-18:
// GET /zen/go/v1/models and a probe POST /zen/go/v1/chat/completions returned no
// rate-limit/quota headers). OpenCode keeps a local SQLite database
// (`opencode db path`) with one row per message; assistant-role rows for the
// `opencode-go` provider carry modelID, per-message token counts (input, output,
// cache.read) and a timestamp. This module reads that database through the
// `opencode db <sql> --format json` CLI (a subprocess — never runs on the request
// thread) and turns it into per-model, per-window dollar ESTIMATES using a
// checked-in, operator-editable price table. It never talks to opencode.ai and
// never stores a web session — see FAILURE CONDITIONS in prompt #7626a.
import { execFile } from './managed-child-process.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOpenCodeAuthenticatedProviders } from './agent-harness-runtime.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const OPENCODE_GO_PRICES_PATH = join(__dirname, 'data', 'opencode-go-prices.json');
export const OPENCODE_GO_LIMITS_PATH = join(__dirname, 'data', 'opencode-go-limits.json');
export const OPENCODE_GO_PROVIDER_ID = 'opencode-go';
export const OPENCODE_GO_CONSOLE_URL = 'https://opencode.ai/auth';

const TZ = 'America/New_York';
const HOUR_MS = 60 * 60 * 1000;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

// The message table can grow large over months of use; this SQL filter + the
// JSON1 extract both run inside sqlite (via the CLI), never in this process, so
// "never parsed on every render" holds even before the JS-side windowing below.
const SQL_OPENCODE_GO_MESSAGES =
  "SELECT time_created, data FROM message " +
  "WHERE json_extract(data,'$.providerID')='opencode-go' " +
  "AND json_extract(data,'$.tokens') IS NOT NULL " +
  'ORDER BY time_created ASC';

function defaultExecFile(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 20_000 }, (err, stdout, stderr) => {
      if (err) {
        err.stdoutText = stdout;
        err.stderrText = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

// ── Price / limit tables — operator-editable JSON, loaded once per call so an
// edit takes effect on the next drawer refresh without a restart. ──────────
function safeReadJson(path, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function normalizeModelKey(value) {
  return String(value || '').trim().toLowerCase();
}

export function loadOpenCodeGoPriceTable(path = OPENCODE_GO_PRICES_PATH) {
  const raw = safeReadJson(path, {});
  const meta = raw._meta || null;
  const table = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (key === '_meta' || !entry || typeof entry !== 'object') continue;
    const input = entry.input_cost_per_token != null && Number.isFinite(Number(entry.input_cost_per_token)) ? Number(entry.input_cost_per_token) : null;
    const output = entry.output_cost_per_token != null && Number.isFinite(Number(entry.output_cost_per_token)) ? Number(entry.output_cost_per_token) : null;
    const cacheRead = entry.cache_read_input_token_cost != null && Number.isFinite(Number(entry.cache_read_input_token_cost)) ? Number(entry.cache_read_input_token_cost) : null;
    table[normalizeModelKey(key)] = { input, output, cacheRead };
  }
  return { table, meta };
}

export function loadOpenCodeGoLimitTable(path = OPENCODE_GO_LIMITS_PATH) {
  const raw = safeReadJson(path, {});
  const meta = raw._meta || null;
  const table = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (key === '_meta' || !entry || typeof entry !== 'object') continue;
    const monthlyLimitUsd = Number.isFinite(Number(entry.monthlyLimitUsd)) ? Number(entry.monthlyLimitUsd) : null;
    if (monthlyLimitUsd != null) table[normalizeModelKey(key)] = { monthlyLimitUsd };
  }
  return { table, meta };
}

// ── DB read ──────────────────────────────────────────────────────────────
export async function readOpenCodeGoMessageRows({ bin = 'opencode', execFileImpl = defaultExecFile } = {}) {
  const stdout = await execFileImpl(bin, ['db', SQL_OPENCODE_GO_MESSAGES, '--format', 'json']);
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return [];
  let rows;
  try {
    rows = JSON.parse(trimmed);
  } catch {
    return [];
  }
  return Array.isArray(rows) ? rows : [];
}

// One `message` row -> one usage event, or null when the row is not a priced
// opencode-go assistant turn (a user-role row, a tool-only row, malformed JSON).
export function parseOpenCodeGoMessageRow(row) {
  if (!row || typeof row !== 'object') return null;
  let parsed;
  try {
    parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.providerID !== OPENCODE_GO_PROVIDER_ID) return null;
  const tokens = parsed.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const modelId = normalizeModelKey(parsed.modelID);
  if (!modelId) return null;
  const timeMs = Number(row.time_created) || Number(parsed.time?.created) || null;
  if (!Number.isFinite(timeMs)) return null;
  return {
    modelId,
    timeMs,
    input: Math.max(0, Math.floor(Number(tokens.input) || 0)),
    output: Math.max(0, Math.floor(Number(tokens.output) || 0)),
    cacheRead: Math.max(0, Math.floor(Number(tokens.cache?.read) || 0)),
  };
}

// ── Window definitions ──────────────────────────────────────────────────────
// Explicit, fixed, and documented because Go exposes no reset time at all
// (measured 2026-09-18): Orbit cannot know the provider's real reset alignment,
// so every window here is defined by Orbit, in one fixed timezone, and always
// labeled an estimate rather than presented as the provider's real quota.
//   - fiveHour: ROLLING — the trailing 5 hours ending now. Matches how Go's docs
//     describe the 5-hour figure ("20% of the monthly limit") as a short rolling
//     window; there is no published reset-of-day to align to.
//   - week: CALENDAR week, Monday 00:00 through now, America/New_York.
//   - month: CALENDAR month, the 1st 00:00 through now, America/New_York.
function tzParts(date, timeZone = TZ) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date);
  const out = {};
  for (const part of parts) if (part.type !== 'literal') out[part.type] = part.value;
  return out;
}

function tzOffsetMs(date, timeZone) {
  const p = tzParts(date, timeZone);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - date.getTime();
}

function zonedMidnightMs(year, month, day, timeZone) {
  let utcMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let i = 0; i < 2; i++) {
    utcMs = Date.UTC(year, month - 1, day, 0, 0, 0) - tzOffsetMs(new Date(utcMs), timeZone);
  }
  return utcMs;
}

const WEEKDAY_INDEX_MON0 = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

export function openCodeGoWindowBounds(now = Date.now(), timeZone = TZ) {
  const p = tzParts(new Date(now), timeZone);
  const year = Number(p.year), month = Number(p.month), day = Number(p.day);
  const todayMidnight = zonedMidnightMs(year, month, day, timeZone);
  const weekdayIdx = WEEKDAY_INDEX_MON0[p.weekday] ?? 0;
  const weekStart = todayMidnight - weekdayIdx * DAY_MS;
  const monthStart = zonedMidnightMs(year, month, 1, timeZone);
  return {
    fiveHour: { start: now - FIVE_HOUR_MS, end: now, kind: 'rolling', label: 'trailing 5 hours' },
    week: { start: weekStart, end: now, kind: 'calendar', timeZone, label: 'this week (Mon-Sun, America/New_York)' },
    month: { start: monthStart, end: now, kind: 'calendar', timeZone, label: 'this month (America/New_York)' },
  };
}

function emptyBucket() {
  return { input: 0, output: 0, cacheRead: 0, requests: 0 };
}

// Groups events by model, never pooling two models' tokens together (prompt
// FAILURE CONDITIONS: "Models are pooled into one budget").
export function aggregateOpenCodeGoUsage(events, { now = Date.now(), timeZone = TZ } = {}) {
  const bounds = openCodeGoWindowBounds(now, timeZone);
  const byModel = new Map();
  for (const ev of events) {
    if (!ev) continue;
    let entry = byModel.get(ev.modelId);
    if (!entry) {
      entry = { modelId: ev.modelId, fiveHour: emptyBucket(), week: emptyBucket(), month: emptyBucket() };
      byModel.set(ev.modelId, entry);
    }
    for (const key of ['fiveHour', 'week', 'month']) {
      const win = bounds[key];
      if (ev.timeMs >= win.start && ev.timeMs <= win.end) {
        entry[key].input += ev.input;
        entry[key].output += ev.output;
        entry[key].cacheRead += ev.cacheRead;
        entry[key].requests += 1;
      }
    }
  }
  return { models: [...byModel.values()], bounds };
}

// ── Dollar estimate ──────────────────────────────────────────────────────
// Any token category the bucket actually used (input/output/cache-read) must
// have a known rate, or the whole bucket's dollar figure is "unknown" rather
// than silently priced at $0 for the missing category (prompt Task item 2).
export function estimateBucketCostUsd(bucket, price) {
  if (!bucket || bucket.requests === 0) return { costUsd: 0, unknown: false };
  if (!price) return { costUsd: null, unknown: true };
  const needs = [
    [bucket.input, price.input],
    [bucket.output, price.output],
    [bucket.cacheRead, price.cacheRead],
  ];
  if (needs.some(([tokens, rate]) => tokens > 0 && rate == null)) {
    return { costUsd: null, unknown: true };
  }
  const cost = (bucket.input * (price.input || 0))
    + (bucket.output * (price.output || 0))
    + (bucket.cacheRead * (price.cacheRead || 0));
  return { costUsd: cost, unknown: false };
}

export function windowLimitUsd(monthlyLimitUsd, windowKey) {
  if (!Number.isFinite(monthlyLimitUsd)) return null;
  if (windowKey === 'fiveHour') return monthlyLimitUsd * 0.2;
  if (windowKey === 'week') return monthlyLimitUsd * 0.5;
  if (windowKey === 'month') return monthlyLimitUsd;
  return null;
}

export function buildOpenCodeGoModelEntry(modelAgg, { priceTable = {}, limitTable = {} } = {}) {
  const price = priceTable[modelAgg.modelId] || null;
  const monthlyLimitUsd = limitTable[modelAgg.modelId]?.monthlyLimitUsd ?? null;
  const windows = {};
  for (const key of ['fiveHour', 'week', 'month']) {
    const bucket = modelAgg[key];
    const { costUsd, unknown } = estimateBucketCostUsd(bucket, price);
    const limitUsd = windowLimitUsd(monthlyLimitUsd, key);
    windows[key] = {
      requests: bucket.requests,
      inputTokens: bucket.input,
      outputTokens: bucket.output,
      cacheReadTokens: bucket.cacheRead,
      estimatedCostUsd: costUsd,
      costUnknown: unknown,
      limitUsd,
      headroomUsd: (limitUsd != null && costUsd != null) ? Math.max(0, limitUsd - costUsd) : null,
    };
  }
  return {
    modelId: modelAgg.modelId,
    priceKnown: !!price,
    monthlyLimitUsd,
    windows,
  };
}

export function buildOpenCodeGoQuotaEntries(events, { now = Date.now(), timeZone = TZ, priceTable = {}, limitTable = {} } = {}) {
  const { models, bounds } = aggregateOpenCodeGoUsage(events, { now, timeZone });
  const entries = models
    .map(agg => buildOpenCodeGoModelEntry(agg, { priceTable, limitTable }))
    .sort((a, b) => {
      const byMonth = (b.windows.month.estimatedCostUsd || 0) - (a.windows.month.estimatedCostUsd || 0);
      return byMonth !== 0 ? byMonth : a.modelId.localeCompare(b.modelId);
    });
  return { entries, bounds };
}

// ── Credential gate ──────────────────────────────────────────────────────
// The drawer entry must be absent without an opencode-go credential (prompt Task
// item 5). Reuses the exact parser the launch preflight already uses
// (agent-harness-runtime.js) so "signed into Go" cannot mean two different
// things in two places — but runs its own async `auth list` call (execFile, not
// spawnSync) so this never blocks the event loop the way the sync preflight
// probe does.
export async function hasOpenCodeGoCredential({ bin = 'opencode', execFileImpl = defaultExecFile } = {}) {
  try {
    const stdout = await execFileImpl(bin, ['auth', 'list']);
    return parseOpenCodeAuthenticatedProviders(stdout).includes(OPENCODE_GO_PROVIDER_ID);
  } catch {
    return false;
  }
}

// ── Top-level snapshot builder (async — the DB/auth reads are subprocess calls,
// never parsed synchronously on the request thread). ──────────────────────
export async function buildOpenCodeGoQuotaSnapshot({
  now = Date.now(),
  bin = 'opencode',
  execFileImpl = defaultExecFile,
  pricesPath = OPENCODE_GO_PRICES_PATH,
  limitsPath = OPENCODE_GO_LIMITS_PATH,
} = {}) {
  const credentialed = await hasOpenCodeGoCredential({ bin, execFileImpl });
  if (!credentialed) {
    return { status: 'not_configured', credentialed: false, lastUpdated: now, models: [] };
  }

  const { table: priceTable, meta: priceMeta } = loadOpenCodeGoPriceTable(pricesPath);
  const { table: limitTable, meta: limitMeta } = loadOpenCodeGoLimitTable(limitsPath);

  let rows;
  try {
    rows = await readOpenCodeGoMessageRows({ bin, execFileImpl });
  } catch (err) {
    return {
      status: 'error',
      credentialed: true,
      error: err?.message || String(err),
      lastUpdated: now,
      models: [],
    };
  }

  const events = rows.map(parseOpenCodeGoMessageRow).filter(Boolean);
  const { entries, bounds } = buildOpenCodeGoQuotaEntries(events, { now, priceTable, limitTable });

  return {
    status: 'ok',
    credentialed: true,
    estimate: true,
    consoleUrl: OPENCODE_GO_CONSOLE_URL,
    lastUpdated: now,
    priceSource: priceMeta,
    limitSource: limitMeta,
    bounds,
    models: entries,
  };
}

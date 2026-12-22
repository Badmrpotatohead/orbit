// #8539 — weekly quota cycle history ("how much of last week did I leave unused?").
//
// usage-snapshot.js keeps one morning baseline per day for the "today" delta and
// prunes after 7 days, so it can never answer "where did the week end before it
// reset?". This module records, per provider weekly window, the last reading seen
// before the reset (and when it was taken), the peak, and closes the cycle when
// the provider reports a new reset timestamp. It keeps the last 12 closed weeks.
//
// Readings are keyed on the provider's own lastUpdated time, never on when
// Orbit happened to call getQuotaData(), so a stale cached reading cannot claim to
// be "the last reading before reset" twice.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { orbitDir } from './paths.js';
import { agyDisplayGroups } from './quota-agy-usage.js';

const HISTORY_PATH = join(orbitDir, 'usage-week-history.json');
const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
// Providers report resetsAt with small drift between probes; anything within this
// distance of the open cycle's reset is the same week.
const SAME_CYCLE_TOLERANCE_MS = 3 * HOUR_MS;
const MAX_CLOSED_CYCLES = 12;

export const WEEK_HISTORY_PROVIDERS = [
  { id: 'claude', label: 'Claude' },
  { id: 'claudeFable', label: 'Claude Fable' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'grok', label: 'Grok' },
];

function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value > 1e12 ? value : value * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function pct(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

function isLive(status) {
  return status === 'ok' || status === 'stale';
}

// One weekly reading per provider: { pct, resetsAt (ms), readAt (ms) } or null.
export function selectWeeklyReadings(quota = {}) {
  const claude = quota.claude || {};
  const codex = quota.codex || {};
  const agy = quota.antigravity || {};
  const out = {};

  const claudeReadAt = toMs(claude.lastUpdated);
  if (isLive(claude.status)) {
    out.claude = reading(claude.sevenDay?.usedPct, claude.sevenDay?.resetsAt, claudeReadAt);
    out.claudeFable = reading(claude.fable?.usedPct, claude.fable?.resetsAt, claudeReadAt);
  }
  if (isLive(codex.status) && codex.session?.connected !== false) {
    out.codex = reading(codex.weekly?.usedPct, codex.weekly?.resetsAt, toMs(codex.lastUpdated));
  }
  if (agy.status === 'ok' && !agy.stale) {
    // The most-constrained weekly group is the one that can run out.
    const groups = agy.groups && typeof agy.groups === 'object' ? Object.values(agyDisplayGroups(agy.groups)) : [];
    let best = null;
    for (const group of groups) {
      const r = reading(group?.weekly?.usedPct, group?.weekly?.resetsAt, toMs(agy.lastUpdated));
      if (r && (!best || r.pct > best.pct)) best = r;
    }
    out.antigravity = best;
  }
  const grok = quota.grok || {};
  if (isLive(grok.status) && !grok.authExpired && grok.weekly) {
    // Grok's window is its billing period; startsAt keeps pace honest when it is not 7 days.
    out.grok = reading(grok.weekly.usedPct, grok.weekly.resetsAt, toMs(grok.lastUpdated), grok.weekly.startsAt);
  }
  for (const key of Object.keys(out)) if (!out[key]) delete out[key];
  return out;
}

function reading(usedPct, resetsAt, readAt, startsAt = null) {
  const p = pct(usedPct);
  const r = toMs(resetsAt);
  if (p === null || !r || !readAt) return null;
  const s = toMs(startsAt);
  return { pct: p, resetsAt: r, readAt, startsAt: s && s < r ? s : null };
}

// Window start: the provider's own period start when known, else a 7-day week.
function windowStart(c) {
  const s = Number(c.startedAt);
  const span = c.resetsAt - s;
  return Number.isFinite(s) && span > HOUR_MS && span <= 45 * 24 * HOUR_MS ? s : c.resetsAt - WEEK_MS;
}

function emptyStore() {
  return { version: 1, providers: {} };
}

function closeCycle(open) {
  return {
    resetsAt: open.resetsAt,
    startedAt: open.startedAt ?? null,
    firstSeenAt: open.firstSeenAt,
    lastSeenAt: open.lastSeenAt,
    finalPct: open.lastPct,
    peakPct: open.peakPct,
    readings: open.readings,
  };
}

// Pure: fold one reading into one provider's record. Returns { record, changed }.
export function applyReading(record, r) {
  const rec = record ? { current: record.current || null, cycles: record.cycles || [] } : { current: null, cycles: [] };
  const cur = rec.current;
  // A reading taken at/after the reset it names is a stale echo of a finished window.
  if (r.readAt >= r.resetsAt) return { record: rec, changed: false };

  if (cur) {
    if (r.readAt <= cur.lastSeenAt) return { record: rec, changed: false };
    const sameCycle = Math.abs(r.resetsAt - cur.resetsAt) <= SAME_CYCLE_TOLERANCE_MS;
    if (sameCycle) {
      // A reading taken after the reset that still names the old reset is a
      // stale provider echo; attributing it to either week would be wrong.
      if (r.readAt >= cur.resetsAt) return { record: rec, changed: false };
      const next = {
        ...cur,
        resetsAt: r.resetsAt,
        startedAt: r.startsAt ?? cur.startedAt ?? null,
        lastPct: r.pct,
        lastSeenAt: r.readAt,
        peakPct: Math.max(cur.peakPct, r.pct),
        readings: (cur.readings || 0) + 1,
      };
      return { record: { ...rec, current: next }, changed: true };
    }
    rec.cycles = [closeCycle(cur), ...rec.cycles].slice(0, MAX_CLOSED_CYCLES);
  }

  const opened = {
    resetsAt: r.resetsAt,
    startedAt: r.startsAt ?? null,
    firstSeenAt: r.readAt,
    firstPct: r.pct,
    lastSeenAt: r.readAt,
    lastPct: r.pct,
    peakPct: r.pct,
    readings: 1,
  };
  return { record: { ...rec, current: opened }, changed: true };
}

let _cache = null;
let _cachePath = null;

function load(path) {
  if (_cache && _cachePath === path) return _cache;
  let store = emptyStore();
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
        store = { version: 1, providers: parsed.providers };
      }
    }
  } catch {
    store = emptyStore();
  }
  _cache = store;
  _cachePath = path;
  return store;
}

function save(store, path) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', 'utf8');
    renameSync(tmp, path);
  } catch {
    // History is advisory; a failed write must never break the quota read.
  }
}

export function recordWeeklyReadings(quota, { path = HISTORY_PATH } = {}) {
  const store = load(path);
  const readings = selectWeeklyReadings(quota);
  let changed = false;
  for (const [id, r] of Object.entries(readings)) {
    const result = applyReading(store.providers[id], r);
    if (result.changed) {
      store.providers[id] = result.record;
      changed = true;
    }
  }
  if (changed) save(store, path);
  return store;
}

function cycleView(c, { open = false } = {}) {
  const finalPct = open ? c.lastPct : c.finalPct;
  return {
    resetsAt: c.resetsAt,
    startedAt: windowStart(c),
    windowDays: Math.round((c.resetsAt - windowStart(c)) / (24 * HOUR_MS)),
    firstSeenAt: c.firstSeenAt,
    lastSeenAt: c.lastSeenAt,
    finalPct,
    peakPct: c.peakPct,
    unusedPct: Math.max(0, 100 - finalPct),
    // How long before the reset the last reading was taken. Large gaps mean the
    // true end-of-week number may have been higher than finalPct.
    lastReadBeforeResetMs: Math.max(0, c.resetsAt - c.lastSeenAt),
    readings: c.readings || 0,
  };
}

// Display shape: per provider, the open week (with pace) and closed weeks newest first.
export function buildWeekHistoryView(store, { now = Date.now() } = {}) {
  const view = {};
  for (const { id, label } of WEEK_HISTORY_PROVIDERS) {
    const rec = store?.providers?.[id];
    if (!rec) continue;
    const past = (rec.cycles || []).map(c => cycleView(c));
    let current = null;
    if (rec.current) {
      if (now >= rec.current.resetsAt) {
        // The window has reset but no post-reset reading has arrived yet.
        past.unshift(cycleView(rec.current, { open: true }));
      } else {
        const c = cycleView(rec.current, { open: true });
        const elapsedMs = Math.max(0, now - c.startedAt);
        const remainingMs = Math.max(0, c.resetsAt - now);
        const windowMs = Math.max(HOUR_MS, c.resetsAt - c.startedAt);
        const elapsedFrac = Math.min(1, elapsedMs / windowMs);
        // Pace is meaningless in the first few hours of a window.
        const projectedPct = elapsedMs >= 12 * HOUR_MS && elapsedFrac > 0
          ? Math.round(c.finalPct / elapsedFrac)
          : null;
        const daysLeft = remainingMs / (24 * HOUR_MS);
        current = {
          resetsAt: c.resetsAt,
          startedAt: c.startedAt,
          windowDays: c.windowDays,
          usedPct: c.finalPct,
          lastSeenAt: c.lastSeenAt,
          elapsedPct: Math.round(elapsedFrac * 100),
          projectedPct,
          roomPerDayPct: daysLeft >= 0.25 ? Math.max(0, Math.round((100 - c.finalPct) / daysLeft)) : null,
        };
      }
    }
    if (!current && !past.length) continue;
    view[id] = { label, current, past };
  }
  return view;
}

export function attachWeekHistory(quota, { now = Date.now(), path = HISTORY_PATH } = {}) {
  try {
    const store = recordWeeklyReadings(quota, { path });
    quota.weekHistory = buildWeekHistoryView(store, { now });
  } catch {
    quota.weekHistory = {};
  }
  return quota;
}

export const _weekHistoryInternals = {
  resetCache() { _cache = null; _cachePath = null; },
  toMs,
  WEEK_MS,
};

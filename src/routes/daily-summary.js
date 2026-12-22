import express from 'express';
import { log } from '../logger.js';
import { getById as queueGetById, getDb } from '../queue.js';
import { getAgentWorkService } from '../agent-work-service.js';
import { formatGitTruthCorrectionPattern, getGitTruthCorrectionSummary } from '../git-truth-reconciler.js';
import { getGitTruthReconcilerStatus } from '../git-truth-reconciler-scheduler.js';
import { getQuotaData } from './devtools.js';
import { formatFinalizationLatencyPattern, getFinalizationLatencyMetrics } from '../finalization-latency.js';

// Supported summary windows. `prev` is the matching prior period used for the
// "vs. yesterday" delta (prior local day for day, prior 7d for 7d).
const WINDOWS = {
  day: { ms: 24 * 60 * 60 * 1000, prevMs: 24 * 60 * 60 * 1000 },
  '24h': { ms: 24 * 60 * 60 * 1000, prevMs: 24 * 60 * 60 * 1000 },
  '7d': { ms: 7 * 24 * 60 * 60 * 1000, prevMs: 7 * 24 * 60 * 60 * 1000 },
};

// Module-level narrative cache - key derived from data shape, 30-minute TTL.
const _narrativeCache = new Map();
const _patternsCache = new Map();
const _dailySummaryCache = new Map();
const NARRATIVE_TTL_MS = 30 * 60 * 1000;
const DAILY_SUMMARY_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DAY_MS = 24 * 60 * 60 * 1000;

// #8512 — the most recently generated narrative still inside its TTL, or a
// "not generated" marker. Reading it never calls a model.
export function latestCachedNarrative(now = Date.now()) {
  let latest = null;
  for (const entry of _narrativeCache.values()) {
    if (entry && entry.expires > now) latest = entry;
  }
  if (!latest) {
    return { status: 'not_generated', value: null, note: 'No Daily Summary narrative has been written in the last 30 minutes. The narrative is agent work (orbit_agent_work_list, kind daily_summary); this read never writes one.' };
  }
  return { status: 'cached', value: latest.value, expiresAt: new Date(latest.expires).toISOString() };
}
const MILESTONE_FETCH_BUDGET_MS = 2000;
const MILESTONE_TOPIC_TAGS = ['pipeline', 'sandbox', 'project window', 'docs', 'validation', 'auth', 'onboarding', 'bold surface', 'CLI', 'MCP', 'Apollo'];
const MILESTONE_HIGH_COMPLEXITIES = new Set(['high', 'high_ui', 'high_backend', 'ludicrous']);
const MILESTONE_INCLUDE_RE = /^(feature:|implement\b|add\b)/i;
const MILESTONE_EXCLUDE_RE = /^(fix\b|fix:|audit\b|audit:|patch\b|patch:|update\b|update:|refactor\b|refactor:)/i;

function hashColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return `hsl(${Math.abs(h) % 360}, 52%, 46%)`;
}

// Extract the leading integer from a prompt_number string (e.g. "2150a" -> 2150).
function promptNumNumeric(pn) {
  if (pn == null) return null;
  const m = String(pn).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function isDateOnly(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
}

// #8582 — Daily Summary agent work belongs to Orbit's own project when it is
// registered, otherwise to the first registered project.
const AGENT_STORY_MAX_AGE_MS = 6 * 60 * 60 * 1000;
function dailySummaryAgentProject(config) {
  const slugs = Object.keys(config?.projects || {});
  return slugs.includes('orbit') ? 'orbit' : (slugs[0] || 'orbit');
}

// Scalars only: per-project charts and colours are not needed to write text.
export function compactDailySummaryData(data = {}) {
  const scalars = (value) => Object.fromEntries(Object.entries(value || {})
    .filter(([, entry]) => entry == null || ['string', 'number', 'boolean'].includes(typeof entry)));
  return {
    ...scalars(data),
    totals: scalars(data.totals),
    projects: (Array.isArray(data.projects) ? data.projects : []).slice(0, 60).map(scalars),
    ...(data.high30d && typeof data.high30d === 'object' ? { high30d: scalars(data.high30d) } : {}),
  };
}

export function localDayKeyFromMs(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function localDayStartMs(now) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function localDateKeyToMs(dateKey) {
  const ms = new Date(`${dateKey}T00:00:00`).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function createHighBucket() {
  return { count: 0, date: null, dayMs: -Infinity };
}

function updateHighBucket(bucket, dayMs, dateKey, count) {
  if (count > bucket.count || (count === bucket.count && dayMs > bucket.dayMs)) {
    bucket.count = count;
    bucket.date = dateKey;
    bucket.dayMs = dayMs;
  }
}

function finalizeHighBucket(bucket) {
  return bucket.count > 0 ? { count: bucket.count, date: bucket.date } : null;
}

function computeDailyHighs(dailyCounts, now = Date.now()) {
  const counts = dailyCounts instanceof Map ? dailyCounts : new Map(Object.entries(dailyCounts || {}));
  if (!counts.size) {
    return { high7d: null, high30d: null, highAllTime: null };
  }

  const todayStart = localDayStartMs(now);
  const window7Start = todayStart - 6 * DAY_MS;
  const window30Start = todayStart - 29 * DAY_MS;
  const high7d = createHighBucket();
  const high30d = createHighBucket();
  const highAllTime = createHighBucket();

  for (const [dateKey, rawCount] of counts.entries()) {
    const count = Number(rawCount) || 0;
    if (count <= 0) continue;
    const dayMs = localDateKeyToMs(dateKey);
    if (dayMs == null) continue;

    updateHighBucket(highAllTime, dayMs, dateKey, count);
    if (dayMs >= window7Start) updateHighBucket(high7d, dayMs, dateKey, count);
    if (dayMs >= window30Start) updateHighBucket(high30d, dayMs, dateKey, count);
  }

  return {
    high7d: finalizeHighBucket(high7d),
    high30d: finalizeHighBucket(high30d),
    highAllTime: finalizeHighBucket(highAllTime),
  };
}

function normalizeSummaryWindow(winKey = 'day') {
  return winKey === '24h' ? '24h' : winKey;
}

function normalizeCompletionDate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;

  const direct = new Date(value);
  if (!Number.isNaN(direct.getTime())) return direct.toISOString();

  const ymd = value.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) {
    const d = new Date(`${ymd[1]}-${ymd[2]}-${ymd[3]}T12:00:00.000Z`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }

  const readable = value.match(/([A-Za-z]+ \d{1,2},?\s+\d{4})/);
  if (readable) {
    const d = new Date(readable[1]);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }

  return null;
}

export function parseCompletionEntryTime(entry) {
  const rawDate = String(entry?.date || '').trim();
  // Projection rows retain the queue's real completion timestamp even when a
  // legacy completion-log overlay contributes only a date. Prefer every timed
  // projection field before a display date, queue lookup, or noon fallback.
  const projectionTimes = [
    entry?.completedAt,
    entry?.completed_at,
    entry?.timestamp,
    entry?.updatedAt,
    entry?.updated_at,
    entry?.createdAt,
    entry?.created_at,
  ];
  for (const value of projectionTimes) {
    const raw = String(value || '').trim();
    if (!raw || isDateOnly(raw)) continue;
    const ms = new Date(raw).getTime();
    if (!Number.isNaN(ms)) return ms;
  }

  if (rawDate && !isDateOnly(rawDate)) {
    const normalized = normalizeCompletionDate(rawDate);
    if (normalized) {
      const parsed = new Date(normalized);
      if (!Number.isNaN(parsed.getTime())) return parsed.getTime();
    }
  }

  const row = getCompletionPromptRow(entry);
  const fallback = row?.completed_at || row?.updated_at || row?.created_at || null;
  if (fallback) {
    const ms = new Date(fallback).getTime();
    if (!Number.isNaN(ms)) return ms;
  }

  if (rawDate && isDateOnly(rawDate)) {
    const dateOnlyMs = new Date(`${rawDate}T12:00:00`).getTime();
    if (!Number.isNaN(dateOnlyMs)) return dateOnlyMs;
  }
  return null;
}

function cleanPromptTitle(value) {
  return String(value || '')
    .replace(/^\[[^\]]+\]\s*/i, '')
    .replace(/^(?:prompt\s*)?#?(?:NEXT|\d+[a-z]?)\s*(?:[-:\u2014]|\u00e2\u20ac\u201d)?\s*/i, '')
    .replace(/^[-\u2014]+\s*/, '')
    .trim();
}

function oneSentenceOrFallback(value, fallback) {
  const raw = String(value || '').replace(/\s+/g, ' ').trim();
  const source = raw || String(fallback || '').replace(/\s+/g, ' ').trim();
  if (!source) return '';
  const sentenceEnd = source.search(/[.!?]\s+\S/);
  const one = sentenceEnd >= 0 ? source.slice(0, sentenceEnd + 1) : source;
  return one.slice(0, 180).trim();
}

function parsePromptComplexity(content) {
  const lines = String(content || '').split(/\r?\n/).slice(0, 10);
  for (const line of lines) {
    const m = String(line || '').trim().match(/^complexity\s*:\s*([a-z_]+)/i);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function getCompletionPromptRow(entry) {
  const queueRowId = entry?.queueRowId != null ? Number(entry.queueRowId) : null;
  if (!Number.isFinite(queueRowId)) return null;
  try {
    return queueGetById(queueRowId);
  } catch {
    return null;
  }
}

function isShippedCompletion(entry) {
  const status = String(entry?.status || '').toLowerCase();
  return status.includes('ship') || status.includes('\u2705') || status.includes('✅');
}

function buildMilestoneCandidate(project, entry) {
  if (!isShippedCompletion(entry)) return null;
  const row = getCompletionPromptRow(entry);
  const rawTitle = cleanPromptTitle(entry?.description || row?.content?.split(/\r?\n/)[0] || '');
  if (!rawTitle) return null;
  const complexity = String(row?._complexity || row?.complexity || parsePromptComplexity(row?.content) || '').toLowerCase();
  const promptNumber = String(entry?.prompt_number || entry?.number || row?.prompt_number || '').trim();
  const id = `${project.slug}:${promptNumber || entry?.queueRowId || rawTitle}`;
  const notable = MILESTONE_HIGH_COMPLEXITIES.has(complexity)
    && MILESTONE_INCLUDE_RE.test(rawTitle)
    && !MILESTONE_EXCLUDE_RE.test(rawTitle);
  return {
    id,
    project: project.name,
    prompt: promptNumber,
    title: rawTitle,
    complexity,
    notable,
  };
}

function isFailedCompletion(entry) {
  const status = String(entry?.status || '').toLowerCase();
  return status.includes('fail') || status.includes('error') || status.includes('❌');
}

function normalizeEntryIdentityField(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function dailySummaryEntryKey(sourceKey, entry, entryTime) {
  const number = normalizeEntryIdentityField(entry?.prompt_number || entry?.number);
  if (number) return `${sourceKey}:prompt:${number}`;

  const queueRowId = entry?.queueRowId != null ? Number(entry.queueRowId) : null;
  if (Number.isFinite(queueRowId)) return `${sourceKey}:queue:${queueRowId}`;

  const id = entry?.id != null ? Number(entry.id) : null;
  if (Number.isFinite(id)) return `${sourceKey}:id:${id}`;

  const description = normalizeEntryIdentityField(entry?.description);
  const status = normalizeEntryIdentityField(entry?.status);
  const timestamp = Number.isFinite(entryTime) ? String(entryTime) : '';
  return `${sourceKey}:entry:${number}:${timestamp}:${status}:${description}`;
}

function dailySummaryEntryTimeQuality(entry) {
  const preciseProjectionFields = [entry?.completedAt, entry?.completed_at, entry?.timestamp];
  const hasPreciseProjectionTime = preciseProjectionFields.some((value) => {
    const raw = String(value || '').trim();
    return raw && !isDateOnly(raw) && !Number.isNaN(new Date(raw).getTime());
  });
  const rawDate = String(entry?.date || '').trim();
  const hasPreciseDate = rawDate && !isDateOnly(rawDate) && !Number.isNaN(new Date(rawDate).getTime());
  const queueRowId = Number(entry?.queueRowId);
  const hasQueueIdentity = (Number.isSafeInteger(queueRowId) && queueRowId > 0)
    || entry?.completionRegistration === true;
  return (hasPreciseProjectionTime ? 30 : (hasPreciseDate ? 20 : 10))
    + (hasQueueIdentity ? 2 : 0)
    - (entry?.completionLogSpine === true ? 1 : 0);
}

export function uniqueDailySummaryEntries(entries, sourceKey) {
  const unique = new Map();
  for (const entry of entries || []) {
    const entryTime = parseCompletionEntryTime(entry);
    if (entryTime == null) continue;
    const entryKey = dailySummaryEntryKey(sourceKey, entry, entryTime);
    const candidate = { entry, entryTime, quality: dailySummaryEntryTimeQuality(entry) };
    const current = unique.get(entryKey);
    if (!current || candidate.quality > current.quality) unique.set(entryKey, candidate);
  }
  return [...unique.values()];
}

const PROJECT_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function resolveDailySummaryProjectSlug(project, projectsConfig) {
  const directSlug = String(project?.slug || '').trim();
  if (directSlug) {
    if (projectsConfig && projectsConfig[directSlug]) return directSlug;
    if (PROJECT_SLUG_RE.test(directSlug)) return directSlug;
  }

  const projectName = String(project?.name || '').trim();
  if (!projectName) return '';

  if (projectsConfig) {
    for (const [slug, proj] of Object.entries(projectsConfig)) {
      if (String(proj?.display_name || '').trim() === projectName) return slug;
    }
  }

  return PROJECT_SLUG_RE.test(projectName) ? projectName : '';
}

// Local/Fleet scoping (Prompt #7208a). Fleet is the existing cross-node
// completion-log aggregate; local keeps only entries this machine has direct
// queue evidence for (see completion-projection-log-merge.js — a log-only
// entry has no local queue row backing it, so it is marked ranOnAnotherNode).
function normalizeSummaryScope(scope) {
  return scope === 'local' ? 'local' : 'fleet';
}

const LOCAL_MACHINE_ID = '__local__';

export async function aggregateDailySummaryData({
  config,
  getCompletionProjectionEntries,
  winKey = 'day',
  now = Date.now(),
  precomputedDailyCounts = null,
  scope = 'fleet',
  localMachineLabel = 'This machine',
}) {
  const startedAt = Date.now();
  const normalizedWinKey = normalizeSummaryWindow(winKey);
  const normalizedScope = normalizeSummaryScope(scope);
  const win = WINDOWS[normalizedWinKey] || WINDOWS.day;
  if (typeof getCompletionProjectionEntries !== 'function') {
    throw new Error('completion_projection_entries_unavailable');
  }

  const projectEntries = config && config.projects ? Object.entries(config.projects) : [];
  const windowStart = normalizedWinKey === 'day' ? localDayStartMs(now) : now - win.ms;
  const prevStart = windowStart - win.prevMs;
  const prevEnd = windowStart;
  const elapsedMs = Math.max(1, now - windowStart);
  const slotMs = Math.max(1, (normalizedWinKey === 'day' ? elapsedMs : win.ms) / 12);
  const activeDays = new Set();
  const dailyCounts = new Map();
  const seenEntryKeys = new Set();
  const projects = [];
  const milestoneCandidates = [];
  const machineTotals = new Map();
  let prevCount = 0;

  for (const [slug, proj] of projectEntries) {
    const entries = await getCompletionProjectionEntries(slug, config);

    const p = {
      name: proj.display_name || slug,
      slug,
      count: 0,
      fail: 0,
      sparkline: new Array(12).fill(0),
      hourly: new Array(24).fill(0),
      nums: [],
      ids: [],
    };
    const sourceKey = slug;

    for (const { entry, entryTime } of uniqueDailySummaryEntries(entries, sourceKey)) {
      const entryKey = dailySummaryEntryKey(sourceKey, entry, entryTime);
      if (seenEntryKeys.has(entryKey)) continue;
      seenEntryKeys.add(entryKey);
      // Local scope keeps only entries this machine has direct queue evidence
      // for. This must gate everything below — daily counts, the prev-window
      // comparison, and the per-machine breakdown — not just the project total.
      if (normalizedScope === 'local' && entry.ranOnAnotherNode === true) continue;

      const dayKey = localDayKeyFromMs(entryTime);
      dailyCounts.set(dayKey, (dailyCounts.get(dayKey) || 0) + 1);

      if (entryTime >= prevStart && entryTime < prevEnd) prevCount++;
      if (entryTime < windowStart) continue;
      activeDays.add(dayKey);

      const failed = isFailedCompletion(entry);
      p.count++;
      if (failed) p.fail++;

      const isRemoteEntry = entry.ranOnAnotherNode === true;
      const machineId = isRemoteEntry ? (String(entry.sourceNode || '').trim() || 'unknown-node') : LOCAL_MACHINE_ID;
      const machineLabel = isRemoteEntry ? (String(entry.sourceNode || '').trim() || 'Another machine') : localMachineLabel;
      const machineEntry = machineTotals.get(machineId) || { id: machineId, label: machineLabel, count: 0, fail: 0 };
      machineEntry.count++;
      if (failed) machineEntry.fail++;
      machineTotals.set(machineId, machineEntry);

      const n = promptNumNumeric(entry.prompt_number || entry.number);
      if (n != null) p.nums.push(n);

      const id = entry.queueRowId != null ? Number(entry.queueRowId) : (entry.id != null ? Number(entry.id) : null);
      if (Number.isFinite(id)) p.ids.push(id);

      let slot = Math.floor((entryTime - windowStart) / slotMs);
      if (slot < 0) slot = 0;
      if (slot > 11) slot = 11;
      p.sparkline[slot]++;
      p.hourly[new Date(entryTime).getHours()]++;

      const candidate = buildMilestoneCandidate(p, entry);
      if (candidate) milestoneCandidates.push(candidate);
    }

    let range;
    if (p.nums.length) {
      range = `#${Math.min(...p.nums)} -> #${Math.max(...p.nums)}`;
    } else if (p.ids.length) {
      range = `#${Math.min(...p.ids)} -> #${Math.max(...p.ids)}`;
    } else {
      range = '—';
    }

    if (p.count > 0) {
      projects.push({
        name: p.name,
        slug: p.slug,
        count: p.count,
        fail: p.fail,
        sparkline: p.sparkline,
        hourly: p.hourly,
        nums: p.nums,
        ids: p.ids,
        range,
      });
    }
  }

  projects.sort((a, b) => b.count - a.count);

  const totalCount = projects.reduce((sum, p) => sum + p.count, 0);
  const totalFail = projects.reduce((sum, p) => sum + p.fail, 0);
  const totalHours = Math.round((totalCount * 5 / 60) * 10) / 10;
  const success = totalCount > 0
    ? Math.round(((totalCount - totalFail) / totalCount) * 1000) / 10
    : 100;
  // Highs are computed from the full all-time daily-count map. When the in-memory
  // snapshot supplies a precomputed map (which retains far more history than the
  // per-request entry window), use it so highAllTime/high30d stay accurate. The
  // precomputed map is fleet-wide, so local scope always falls back to the
  // scope-filtered dailyCounts computed above — using the fleet map would leak
  // other machines' history into a "this machine" high.
  const highsSource = (normalizedScope === 'fleet' && precomputedDailyCounts instanceof Map && precomputedDailyCounts.size)
    ? precomputedDailyCounts
    : dailyCounts;
  const { high7d, high30d, highAllTime } = getDailySumHigh(highsSource, now);
  const machines = [...machineTotals.values()].sort((a, b) => b.count - a.count);

  return {
    generatedAt: new Date(now).toISOString(),
    rangeStart: new Date(windowStart).toISOString(),
    rangeEnd: new Date(now).toISOString(),
    daysAvailable: activeDays.size,
    window: normalizedWinKey,
    scope: normalizedScope,
    projects,
    machines,
    totals: { count: totalCount, cost: null, hours: totalHours, success, fail: totalFail },
    delta: { count: totalCount - prevCount, cost: null },
    high30d,
    high7d,
    highAllTime,
    sourceElapsedMs: Date.now() - startedAt,
    milestoneCandidates,
  };
}

// #8582 — milestone facts are built without a model: a candidate's theme is
// the first predefined tag its title mentions (else its title), and a notable
// ship is described by its own title.
function milestoneTheme(title) {
  const lower = String(title || '').toLowerCase();
  const tag = MILESTONE_TOPIC_TAGS.find(candidate => lower.includes(candidate.toLowerCase()));
  return tag || oneSentenceOrFallback(title, '');
}

export async function buildDailySummaryMilestones(data) {
  if (!data || Number(data.sourceElapsedMs || 0) > MILESTONE_FETCH_BUDGET_MS) return null;
  const candidates = Array.isArray(data.milestoneCandidates) ? data.milestoneCandidates : [];
  if (!candidates.length) return null;

  const compact = candidates.slice(0, 120).map(c => ({
    id: c.id,
    project: c.project,
    title: c.title,
    complexity: c.complexity,
    notable: c.notable === true,
  }));
  const byId = new Map(compact.map(c => [c.id, { theme: milestoneTheme(c.title), rewrite: '' }]));

  const notableIds = new Set();
  const ships = compact
    .filter(c => c.notable)
    .map(c => {
      notableIds.add(c.id);
      const ai = byId.get(c.id);
      return { project: c.project, text: oneSentenceOrFallback(ai?.rewrite, c.title) };
    })
    .filter(s => s.project && s.text)
    .slice(0, 5);

  const grouped = new Map();
  for (const c of compact) {
    if (notableIds.has(c.id)) continue;
    const ai = byId.get(c.id);
    const theme = oneSentenceOrFallback(ai?.theme, c.title);
    if (!theme) continue;
    const key = `${c.project}\u0000${theme.toLowerCase()}`;
    const existing = grouped.get(key) || { project: c.project, theme, count: 0 };
    existing.count++;
    grouped.set(key, existing);
  }

  const clusters = [...grouped.values()]
    .filter(c => c.count >= 5)
    .sort((a, b) => b.count - a.count || a.theme.localeCompare(b.theme))
    .slice(0, 5);

  const facts = {
    ships: ships.length >= 2 ? ships : [],
    clusters: clusters.length >= 1 ? clusters : [],
  };
  return facts.ships.length || facts.clusters.length ? facts : null;
}

export function getDailySumHigh(dailyCounts, now = Date.now()) {
  return computeDailyHighs(dailyCounts, now);
}

function sanitizePatternsAnalysis(parsed) {
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    title: typeof source.title === 'string' ? source.title : '7-Day Patterns',
    summary: typeof source.summary === 'string' ? source.summary : '',
    patterns: Array.isArray(source.patterns) ? source.patterns.slice(0, 6).map((p, index) => ({
      id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `pattern-${index + 1}`,
      icon: typeof p.icon === 'string' && p.icon.trim() ? p.icon.trim() : 'insights',
      text: typeof p.text === 'string' ? p.text.slice(0, 180) : '',
      tone: ['green', 'blue', 'yellow', 'red'].includes(p.tone) ? p.tone : 'blue',
      category: typeof p.category === 'string' ? p.category : '',
    })).filter(p => p.text.trim()) : [],
  };
}

export function mountDailySummaryRoutes({
  app,
  config,
  callSivants,
  getCompletionProjectionEntries,
  resolveSivantsJwt,
  resolveGoogleApiKey,
  getProjectColor,
  snapshot,
  getQueueDb = null,
  ledgerService = null,
  logFn = log,
}) {
  async function ledgerSpend(req) {
    if (!ledgerService || req.query?.include_spend!=='1') return null;
    const scope=(req.tokenEntry || req.cliTokenEntry)?.scope;
    // Daily Summary is a fleet surface. Scoped tokens never get fleet spend,
    // including through the shared response cache.
    if (scope && !['full','local-mcp'].includes(scope)) return null;
    const yesterday=new Date();yesterday.setUTCDate(yesterday.getUTCDate()-1);
    try {return await ledgerService.spend(yesterday.toISOString().slice(0,10),null,req);}
    catch {return {unavailable:true,groups:[]};}
  }
  // Resolve the daily-summary aggregate. When the in-memory snapshot is ready we
  // serve entirely from memory; otherwise read the same cache-only projection
  // that backs the Completions surface.
  async function computeSummary(winKey, now, scope = 'fleet') {
    if (snapshot && snapshot.isSnapshotReady()) {
      return snapshot.getDailySummary(winKey, now, scope);
    }
    return aggregateDailySummaryData({ config, getCompletionProjectionEntries, winKey, now, scope });
  }

  // The response projection of GET /api/daily-summary (#8512 shared it with
  // orbit_daily_summary). No model call; quota is the in-memory snapshot.
  function projectSummaryPayload(summary, winKey, scope) {
    const projects = summary.projects.map((p) => {
      const projectSlug = resolveDailySummaryProjectSlug(p, config?.projects);
      let color = null;
      try {
        color = projectSlug && getProjectColor ? (getProjectColor(projectSlug) || {}).hex : null;
      } catch {
        color = null;
      }
      if (!color) color = hashColor(p.name);
      return {
        name: p.name,
        // #8536: rows are named by display name; the slug lets a project
        // filter (orbit_daily_summary project: "orbit") find its row.
        ...(projectSlug ? { slug: projectSlug } : {}),
        color,
        count: p.count,
        range: p.range,
        cost: null,
        fail: p.fail,
        hours: Math.round((p.count * 5 / 60) * 10) / 10,
        sparkline: p.sparkline,
        hourly: p.hourly,
      };
    });

    return {
      generatedAt: summary.generatedAt,
      window: winKey,
      scope,
      projects,
      machines: summary.machines || [],
      totals: summary.totals,
      delta: summary.delta,
      high30d: summary.high30d,
      high7d: summary.high7d,
      highAllTime: summary.highAllTime,
      sourceElapsedMs: summary.sourceElapsedMs,
      milestoneCandidates: summary.milestoneCandidates,
      quota: getQuotaData(),
      cached: false,
    };
  }

  // #8512 — orbit_daily_summary's read. Serves the cached aggregate, or builds
  // it from the ready in-memory snapshot / cache-only completion projection.
  // Never starts a snapshot build, never writes the response cache, and never
  // generates the narrative: that needs a model call, so only an already
  // generated narrative still in the cache is reported.
  async function readDailySummary({ window: rawWindow = 'day', scope: rawScope = 'fleet' } = {}) {
    const requestedWindow = normalizeSummaryWindow(String(rawWindow || 'day'));
    const winKey = WINDOWS[requestedWindow] ? requestedWindow : 'day';
    const scope = normalizeSummaryScope(String(rawScope || 'fleet'));
    const narrative = latestCachedNarrative();
    const cached = _dailySummaryCache.get(`${winKey}:${scope}`);
    if (cached && (Date.now() - cached.at) < DAILY_SUMMARY_TTL_MS) {
      return { ok: true, summary: { ...cached.data, quota: getQuotaData(), cached: true }, narrative };
    }
    if (snapshot && !snapshot.isSnapshotReady()) {
      const buildState = snapshot.getBuildState?.() || null;
      return {
        ok: false,
        state: buildState?.state || 'warming',
        message: 'Project summaries are still being built. Try again shortly; this read does not start a build.',
        narrative,
      };
    }
    const summary = await computeSummary(winKey, Date.now(), scope);
    return { ok: true, summary: projectSummaryPayload(summary, winKey, scope), narrative };
  }

  async function projectionUpdated(slug) {
    // Clear once before and once after the snapshot refresh. The second clear
    // closes the race where a request arrives during refresh and caches the old
    // aggregate for another five minutes.
    _dailySummaryCache.clear();
    try {
      await snapshot?.refreshProject?.(slug);
    } finally {
      _dailySummaryCache.clear();
    }
  }

  app.get('/api/daily-summary', async (req, res) => {
    try {
      const requestedWindow = normalizeSummaryWindow(String(req.query.window || 'day'));
      const winKey = WINDOWS[requestedWindow] ? requestedWindow : 'day';
      const scope = normalizeSummaryScope(String(req.query.scope || 'fleet'));
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const cacheKey = `${winKey}:${scope}`;
      const cached = _dailySummaryCache.get(cacheKey);
      if (!refresh && cached && (Date.now() - cached.at) < DAILY_SUMMARY_TTL_MS) {
        return res.json({
          ...cached.data,
          spend: await ledgerSpend(req),
          quota: getQuotaData(),
          cached: true,
        });
      }

      // A skipped startup warm is self-healed here. The request never waits for
      // the build, but it verifies that work is actually in flight before calling
      // the state "warming".
      if (snapshot && !snapshot.isSnapshotReady()) {
        const buildPromise = snapshot.ensureBuilding?.() || null;
        const buildState = snapshot.getBuildState?.() || null;
        if (snapshot.isSnapshotReady()) {
          // A synchronous/test build may have completed while ensuring it.
        } else if (buildPromise && buildState?.inFlight === true) {
          // The route intentionally does not await this background operation.
          buildPromise.catch(() => {});
          res.set('Retry-After', '2');
          return res.status(503).json({
            error: 'snapshot_warming',
            state: 'recovering',
            message: 'Updating project summaries…',
            retryAfter: 2,
          });
        } else if (buildState?.state === 'retryable-failure') {
          const retryAfter = Math.max(1, Math.ceil((buildState.nextAttemptAt - Date.now()) / 1000));
          res.set('Retry-After', String(retryAfter));
          return res.status(503).json({
            error: 'snapshot_temporarily_unavailable',
            state: 'failed',
            message: 'Project summaries are temporarily unavailable. Orbit will retry automatically.',
            retryAfter,
          });
        } else {
          log(`[daily-summary] snapshot unavailable without an active build (state=${buildState?.state || 'unknown'})`);
          res.set('Retry-After', '2');
          return res.status(503).json({
            error: 'snapshot_temporarily_unavailable',
            state: 'recovering',
            message: 'Updating project summaries…',
            retryAfter: 2,
          });
        }
      }

      const summary = await computeSummary(winKey, Date.now(), scope);
      const payload = projectSummaryPayload(summary, winKey, scope);

      _dailySummaryCache.set(cacheKey, { at: Date.now(), data: payload });
      res.json({ ...payload, spend: await ledgerSpend(req) });
    } catch (err) {
      log(`[daily-summary] GET error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // Local scope. The fleet summary above is built from the completion projection,
  // which includes registered and cross-node completions — it is deliberately not
  // machine-scoped even though some projected entries identify their source node.
  // This endpoint answers the other question ("what did THIS machine run") the
  // only way the data supports: from the node's own queue database. The two are
  // separate sources, not two filters over one, so the shapes are matched by
  // hand rather than shared.
  const LOCAL_SHIPPED_STATUSES = ['completed', 'done'];
  const LOCAL_ATTEMPTED_STATUSES = [
    ...LOCAL_SHIPPED_STATUSES,
    'partial', 'failed', 'failed_setup', 'launch_failed', 'guard_dead',
  ];

  // Window keys come from WINDOWS: 'day' (local calendar day), '24h' and '7d'
  // (rolling). Anything unrecognised is normalised to 'day' by the caller.
  function localWindowStartMs(winKey, now) {
    if (winKey === '7d') return now - 7 * DAY_MS;
    if (winKey === '24h') return now - DAY_MS;
    return localDayStartMs(now);
  }

  // prompts.completed_at is stored as a UTC 'YYYY-MM-DD HH:MM:SS' string, so the
  // comparison threshold must use the same shape. toISOString() is NOT safe here:
  // its 'T' separator sorts after a space, which silently excludes every row that
  // shares the threshold's date — making "today" read zero however much ran.
  function queueTimestamp(ms) {
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  }

  app.get('/api/daily-summary/local', async (req, res) => {
    try {
      if (typeof getQueueDb !== 'function') {
        return res.status(503).json({ error: 'queue_unavailable', scope: 'local' });
      }
      const local = computeLocalSummary(String(req.query.window || 'day'));
      res.json({
        generatedAt: local.generatedAt,
        window: local.window,
        scope: 'local',
        spend: await ledgerSpend(req),
        projects: local.projects,
        totals: local.totals,
        cached: false,
      });
    } catch (err) {
      log(`[daily-summary] GET local error: ${err.message}`);
      res.status(500).json({ error: err.message, scope: 'local' });
    }
  });

  // #8512 — the queue-database count behind GET /api/daily-summary/local,
  // shared with orbit_daily_summary (scope "local"). A single SELECT.
  function computeLocalSummary(rawWindow = 'day') {
    // Indented one level deeper than needed to keep the moved body's diff small.
    {
      const requestedWindow = normalizeSummaryWindow(String(rawWindow || 'day'));
      const winKey = WINDOWS[requestedWindow] ? requestedWindow : 'day';
      const now = Date.now();
      const startAt = queueTimestamp(localWindowStartMs(winKey, now));

      // completed_at is the only time a terminal row is anchored to. Rows that
      // reached a terminal state without one are excluded rather than guessed
      // at — an unanchored row cannot honestly be attributed to a day.
      const placeholders = LOCAL_ATTEMPTED_STATUSES.map(() => '?').join(',');
      const rows = getQueueDb().prepare(
        `SELECT project, status, COUNT(*) AS count
           FROM prompts
          WHERE completed_at IS NOT NULL
            AND completed_at >= ?
            AND status IN (${placeholders})
          GROUP BY project, status`,
      ).all(startAt, ...LOCAL_ATTEMPTED_STATUSES);

      let shipped = 0;
      let attempted = 0;
      const byProject = new Map();
      for (const row of rows) {
        const count = Number(row.count) || 0;
        const isShipped = LOCAL_SHIPPED_STATUSES.includes(row.status);
        attempted += count;
        if (isShipped) shipped += count;
        const name = String(row.project || 'unknown');
        const entry = byProject.get(name) || { name, count: 0, fail: 0 };
        entry.count += isShipped ? count : 0;
        entry.fail += isShipped ? 0 : count;
        byProject.set(name, entry);
      }

      return {
        generatedAt: new Date(now).toISOString(),
        window: winKey,
        scope: 'local',
        projects: [...byProject.values()].map((entry) => ({
          ...entry,
          color: getProjectColor?.(entry.name) || hashColor(entry.name),
        })),
        totals: {
          count: shipped,
          // No attempts is 100% rather than 0% so a quiet machine does not read
          // as a failing one; the count beside it already says nothing ran.
          success: attempted > 0 ? Math.round((shipped / attempted) * 100) : 100,
        },
        cached: false,
      };
    }
  }

  app.post('/api/daily-summary/narrative', express.json({ limit: '2mb' }), async (req, res) => {
    const failNarrative = (reason, message, detail = '') => {
      logFn(`[daily-summary] narrative failure reason=${reason}${detail ? ` detail=${detail}` : ''}`);
      return res.json({ error: reason, message });
    };
    const data = req.body && req.body.data;
    const force = req.body && req.body.force === true;
    if (!data || !data.totals || !Array.isArray(data.projects)) {
      logFn('[daily-summary] narrative failure reason=invalid_data');
      return res.status(400).json({ error: 'invalid_data', message: 'The summary data is incomplete. Refresh the Daily Summary and try again.' });
    }

    // #3987 — gate the daily-summary narrative (and its milestone preprocess) behind
    // the Intelligence-tab "Daily-summary narrative & patterns" toggle. Short-circuits
    // before any provider call.
    if (config.settings?.dailySummaryAutoEnabled === false) {
      return failNarrative('narrative_disabled', 'Daily Summary writing is turned off in Intelligence settings.');
    }

    // #8582 — the story is agent work. A story the connected agent finished in
    // the last few hours is served; otherwise the request is recorded (or
    // merged into the open item) and the ready-made prompt comes back so the
    // person can paste it into any agent. No model is called.
    const milestones = await buildDailySummaryMilestones(data);
    const cacheKey = `${data.totals.count}:${data.totals.fail}:${data.projects.map(p => p.count).join(',')}:${milestones ? JSON.stringify(milestones) : '{}'}`;
    if (!force) {
      const hit = _narrativeCache.get(cacheKey);
      if (hit && hit.expires > Date.now()) return res.json(hit.value);
    }
    const project = dailySummaryAgentProject(config);
    const agentWork = getAgentWorkService();
    const done = force ? null : agentWork.latestResult({ project, kind: 'daily_summary', target: 'narrative', maxAgeMs: AGENT_STORY_MAX_AGE_MS });
    if (done?.result?.paragraph) {
      const value = {
        paragraph: done.result.paragraph,
        highlights: Array.isArray(done.result.highlights) ? done.result.highlights.slice(0, 6) : [],
        patterns: Array.isArray(done.result.patterns) ? done.result.patterns.slice(0, 3) : [],
        source: 'agent',
        writtenAt: done.completedAt,
      };
      if (milestones) value.milestones = milestones;
      _narrativeCache.set(cacheKey, { value, expires: Date.now() + NARRATIVE_TTL_MS });
      return res.json(value);
    }
    const recorded = agentWork.record({
      project,
      kind: 'daily_summary',
      target: 'narrative',
      input: { mode: 'narrative', data: compactDailySummaryData(data), milestones: milestones || null },
    });
    logFn(`[daily-summary] narrative recorded for the connected agent (item ${recorded.item?.id ?? 'unsaved'})`);
    return res.json({
      error: 'awaiting_agent',
      message: 'Your connected agent writes this story. It is waiting in the agent work list; or copy the prompt below into any agent.',
      awaitingAgent: true,
      agentWork: recorded.receipt,
      prompt: recorded.prompt,
      ...(milestones ? { milestones } : {}),
    });
  });

  app.post('/api/daily-summary/patterns', express.json({ limit: '64kb' }), async (req, res) => {
    const force = req.body && req.body.force === true;

    // #3987 — gate the 7-day patterns generation behind the Intelligence-tab
    // "Daily-summary narrative & patterns" toggle. Short-circuits before any provider call.
    if (config.settings?.dailySummaryAutoEnabled === false) {
      return res.status(503).json({ error: 'patterns_disabled' });
    }

    try {
      const data = await computeSummary('7d', Date.now());
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const gitTruthSummary = getGitTruthCorrectionSummary(getDb(), { since: start.toISOString() });
      const gitTruthCorrections = {
        ...gitTruthSummary,
        pattern: formatGitTruthCorrectionPattern(gitTruthSummary, config.projects),
      };
      const gitTruthPattern = gitTruthCorrections?.pattern || null;
      const gitTruthStatus = getGitTruthReconcilerStatus();
      const gitTruthHeartbeatPattern = gitTruthStatus?.ageMs == null ? {
        id: 'git-truth-reconciler-heartbeat', category: 'failure_rate', icon: 'monitor_heart', tone: 'yellow',
        text: 'Git-truth reconciler has not completed a sweep since this process started.',
      } : {
        id: 'git-truth-reconciler-heartbeat', category: 'failure_rate', icon: 'monitor_heart',
        tone: gitTruthStatus.result === 'failed' ? 'red' : 'green',
        text: `Last reconciler sweep: ${Math.floor(gitTruthStatus.ageMs / 60_000)}m ago${gitTruthStatus.result === 'failed' ? (gitTruthStatus.retryScheduled ? ' (failed; retry scheduled).' : ' (failed; retry budget exhausted).') : '.'}`,
      };
      const finalizationLatency = getFinalizationLatencyMetrics(getDb(), { since: start.toISOString() });
      const finalizationLatencyPattern = formatFinalizationLatencyPattern(finalizationLatency);
      const staticPatterns = [finalizationLatencyPattern, gitTruthHeartbeatPattern, ...(gitTruthPattern ? [gitTruthPattern] : [])];
      if (data.daysAvailable < 7) {
        if (staticPatterns.length) {
          return res.json({
            status: 'ok',
            rangeStart: data.rangeStart,
            rangeEnd: data.rangeEnd,
            daysAvailable: data.daysAvailable,
            partialData: true,
            gitTruthCorrections,
            hunkAttribution,
            finalizationLatency,
            analysis: { title: 'Patterns We Noticed', summary: '', patterns: staticPatterns },
          });
        }
        return res.json({
          status: 'insufficient_data',
          daysAvailable: data.daysAvailable,
          requiredDays: 7,
          rangeStart: data.rangeStart,
          rangeEnd: data.rangeEnd,
          gitTruthCorrections,
          hunkAttribution,
          finalizationLatency,
        });
      }

      const correctionKey = (gitTruthCorrections.projects || []).map(item => `${item.project}:${item.count}`).join('|');
      const heartbeatKey = `${gitTruthStatus?.result || 'never'}:${gitTruthStatus?.ageMs == null ? 'never' : Math.floor(gitTruthStatus.ageMs / 60_000)}`;
      const evidenceKey = Object.values(hunkAttribution).join(':');
      const latencyKey = `${finalizationLatency.count}:${finalizationLatency.p50Ms}:${finalizationLatency.p95Ms}:${finalizationLatency.alert}`;
      const cacheKey = `${data.generatedAt.slice(0, 10)}:${data.totals.count}:${data.totals.fail}:${data.projects.map(p => `${p.name}:${p.count}:${p.fail}`).join('|')}:git-truth-${gitTruthCorrections.total || 0}:${correctionKey}:heartbeat-${heartbeatKey}:hunks-${evidenceKey}:finalization-${latencyKey}`;
      if (!force) {
        const hit = _patternsCache.get(cacheKey);
        if (hit && hit.expires > Date.now()) return res.json(hit.value);
      }

      // #8582 — AI patterns are agent work. The deterministic patterns are
      // always served; a set the connected agent finished today is merged in,
      // otherwise the request is recorded and its ready-made prompt returned.
      const project = dailySummaryAgentProject(config);
      const agentWork = getAgentWorkService();
      const done = force ? null : agentWork.latestResult({ project, kind: 'daily_summary', target: 'patterns', maxAgeMs: DAY_MS });
      const recorded = done ? null : agentWork.record({
        project,
        kind: 'daily_summary',
        target: 'patterns',
        input: { mode: 'patterns', data: compactDailySummaryData(data) },
      });
      const agentPatterns = done ? sanitizePatternsAnalysis({ patterns: done.result?.patterns || [] }).patterns : [];
      const value = {
        status: 'ok',
        rangeStart: data.rangeStart,
        rangeEnd: data.rangeEnd,
        daysAvailable: data.daysAvailable,
        analysis: {
          title: 'Patterns We Noticed',
          summary: '',
          patterns: [...staticPatterns, ...agentPatterns.filter(pattern => !staticPatterns.some(item => item.id === pattern.id))].slice(0, 6),
        },
        gitTruthCorrections,
        hunkAttribution,
        finalizationLatency,
        ...(recorded ? { awaitingAgent: true, agentWork: recorded.receipt, prompt: recorded.prompt } : { source: 'agent' }),
      };
      if (done) _patternsCache.set(cacheKey, { value, expires: Date.now() + NARRATIVE_TTL_MS });
      res.json(value);
    } catch (err) {
      log(`[daily-summary] patterns error: ${err.message}`);
      res.status(502).json({ error: 'patterns_failed' });
    }
  });

  // Pre-warm the 'day' cache once the snapshot is ready so the first user open is
  // a cache hit. Polls briefly for snapshot readiness, then builds from memory.
  let _prewarmAttempts = 0;
  const _prewarm = async () => {
    if (snapshot && !snapshot.isSnapshotReady()) {
      if (_prewarmAttempts++ < 30) {
        const t = setTimeout(_prewarm, 2000);
        if (typeof t.unref === 'function') t.unref();
      }
      return;
    }
    try {
      const winKey = 'day';
      const scope = 'fleet';
      const summary = await computeSummary(winKey, Date.now(), scope);
      const projects = summary.projects.map((p) => {
        const projectSlug = resolveDailySummaryProjectSlug(p, config?.projects);
        let color = null;
        try {
          color = projectSlug && getProjectColor ? (getProjectColor(projectSlug) || {}).hex : null;
        } catch {
          color = null;
        }
        if (!color) color = hashColor(p.name);
        return {
          name: p.name,
          color,
          count: p.count,
          range: p.range,
          cost: null,
          fail: p.fail,
          hours: Math.round((p.count * 5 / 60) * 10) / 10,
          sparkline: p.sparkline,
          hourly: p.hourly,
        };
      });
      const payload = {
        generatedAt: summary.generatedAt,
        window: winKey,
        scope,
        projects,
        machines: summary.machines || [],
        totals: summary.totals,
        delta: summary.delta,
        high30d: summary.high30d,
        high7d: summary.high7d,
        highAllTime: summary.highAllTime,
        sourceElapsedMs: summary.sourceElapsedMs,
        milestoneCandidates: summary.milestoneCandidates,
        quota: getQuotaData(),
        cached: false,
      };
      _dailySummaryCache.set(`${winKey}:${scope}`, { at: Date.now(), data: payload });
      log('[daily-summary] cache pre-warmed on startup');
    } catch (e) {
      log(`[daily-summary] pre-warm failed: ${e.message}`);
    }
  };
  const _prewarmTimer = setTimeout(_prewarm, 10_000);
  if (typeof _prewarmTimer.unref === 'function') _prewarmTimer.unref();
  // #8512 — local scope for orbit_daily_summary; null when there is no queue.
  const readLocalDailySummary = (rawWindow = 'day') => (
    typeof getQueueDb === 'function' ? computeLocalSummary(rawWindow) : null
  );
  return { projectionUpdated, readDailySummary, readLocalDailySummary };
}

import { resolve, join } from 'node:path';

export const LOW_PRIORITY_PROJECTION_PATTERNS = Object.freeze([
  'COMPLETION_LOG[.<node>][.archive].md',
  'context/audits/*.md',
  '~/.orbit/completion-projection/<slug>.json',
]);

function normPath(value) {
  const normalized = resolve(String(value || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function relUnder(base, filePath) {
  const b = normPath(base).replace(/\/+$/, '');
  const f = normPath(filePath);
  if (f === b) return '';
  if (!f.startsWith(`${b}/`)) return null;
  return f.slice(b.length + 1);
}

export function isCompletionLogFamilyPath(filePath) {
  const name = String(filePath || '').replace(/\\/g, '/').split('/').at(-1) || '';
  return /^COMPLETION_LOG(?:\.[^.]+)?(?:\.archive)?\.md$/i.test(name);
}

export function classifyProjectionInvalidationPath(project, filePath, { slug = null, cacheDir = null } = {}) {
  if (!project?.path || !filePath) return { priority: 'normal', kind: 'unknown' };
  const rel = relUnder(project.path, filePath);
  if (rel != null) {
    const configuredLog = String(project.completion_log || 'COMPLETION_LOG.md').replace(/\\/g, '/').toLowerCase();
    const lowerRel = rel.toLowerCase();
    if (lowerRel === configuredLog.toLowerCase() || isCompletionLogFamilyPath(rel)) {
      return { priority: 'low', kind: 'completion-log-family', pattern: 'COMPLETION_LOG[.<node>][.archive].md' };
    }
    if (/^context\/audits\/[^/]+\.md$/i.test(rel)) {
      return { priority: 'low', kind: 'audit-markdown', pattern: 'context/audits/*.md' };
    }
  }

  if (cacheDir && slug) {
    const cachePath = normPath(join(cacheDir, `${slug}.json`));
    if (normPath(filePath) === cachePath) {
      return { priority: 'low', kind: 'projection-cache', pattern: '~/.orbit/completion-projection/<slug>.json' };
    }
  }
  return { priority: 'normal', kind: 'unclassified' };
}

export function isLowPriorityProjectionInvalidation(project, filePath, opts = {}) {
  return classifyProjectionInvalidationPath(project, filePath, opts).priority === 'low';
}

export function createProjectionBackpressure({
  now = () => Date.now(),
  getHealth = () => ({ status: 'ok', currentHeavyOp: null }),
  minIntervalMs = 8_000,
  degradedDelayMs = 12_000,
} = {}) {
  const states = new Map();
  const ensure = (slug) => {
    if (!states.has(slug)) {
      states.set(slug, {
        slug,
        pendingInvalidations: 0,
        coalescedInvalidations: 0,
        inFlight: false,
        pendingWhileInFlight: false,
        lastRunStartedAt: null,
        lastRunFinishedAt: null,
        lastRunDurationMs: null,
        lastDelayedReason: null,
        lastReason: null,
        delayedByHealth: false,
        cooldownUntil: null,
      });
    }
    return states.get(slug);
  };

  function noteInvalidation(slug, { priority = 'normal', reason = null } = {}) {
    const state = ensure(slug);
    state.lastReason = reason || state.lastReason;
    if (priority === 'low') {
      state.pendingInvalidations += 1;
      if (state.pendingInvalidations > 1 || state.inFlight) state.coalescedInvalidations += 1;
    }
    return state;
  }

  function noteMerged(slug) {
    const state = ensure(slug);
    state.pendingWhileInFlight = true;
    state.coalescedInvalidations += 1;
    return state;
  }

  function delayFor(slug, { priority = 'normal', baseDelayMs = 0 } = {}) {
    const state = ensure(slug);
    if (priority !== 'low') {
      state.lastDelayedReason = null;
      state.delayedByHealth = false;
      return Math.max(0, baseDelayMs);
    }

    const t = now();
    let delay = Math.max(0, baseDelayMs);
    let reason = null;
    const sinceLast = state.lastRunFinishedAt == null ? Infinity : t - state.lastRunFinishedAt;
    if (sinceLast < minIntervalMs) {
      delay = Math.max(delay, minIntervalMs - sinceLast);
      reason = `minimum interval (${Math.ceil((minIntervalMs - sinceLast) / 1000)}s remaining)`;
    }

    let health = null;
    try { health = getHealth() || null; } catch { health = null; }
    const degraded = health?.status === 'degraded' || !!health?.currentHeavyOp;
    if (degraded) {
      delay = Math.max(delay, degradedDelayMs);
      const label = health?.currentHeavyOp?.label || health?.lastStall?.culprit || 'health degraded';
      reason = `health degraded (${label})`;
    }
    state.lastDelayedReason = reason;
    state.delayedByHealth = degraded;
    state.cooldownUntil = delay > 0 ? new Date(t + delay).toISOString() : null;
    return delay;
  }

  function markRunStart(slug) {
    const state = ensure(slug);
    state.inFlight = true;
    state.lastRunStartedAt = new Date(now()).toISOString();
    state.pendingInvalidations = 0;
    state.pendingWhileInFlight = false;
    return state;
  }

  function markRunEnd(slug, durationMs) {
    const state = ensure(slug);
    state.inFlight = false;
    state.pendingInvalidations = 0;
    state.lastRunFinishedAt = now();
    state.lastRunDurationMs = Math.max(0, Number(durationMs) || 0);
    return state;
  }

  function markSkipped(slug, reason = 'state unchanged') {
    const state = ensure(slug);
    state.pendingInvalidations = 0;
    state.pendingWhileInFlight = false;
    state.lastDelayedReason = reason;
    return state;
  }

  function diagnostics() {
    const rows = {};
    for (const [slug, state] of states.entries()) {
      rows[slug] = {
        pendingInvalidations: state.pendingInvalidations,
        coalescedInvalidations: state.coalescedInvalidations,
        inFlight: state.inFlight,
        pendingWhileInFlight: state.pendingWhileInFlight,
        lastRunStartedAt: state.lastRunStartedAt,
        lastRunFinishedAt: state.lastRunFinishedAt ? new Date(state.lastRunFinishedAt).toISOString() : null,
        lastRunDurationMs: state.lastRunDurationMs,
        lastDelayedReason: state.lastDelayedReason,
        lastReason: state.lastReason,
        delayedByHealth: state.delayedByHealth,
        cooldownUntil: state.cooldownUntil,
      };
    }
    const inFlightProject = Object.values(rows).find(r => r.inFlight);
    return {
      projects: rows,
      inFlightProject: inFlightProject ? Object.keys(rows).find(k => rows[k] === inFlightProject) : null,
    };
  }

  function userSummary(slug) {
    const state = ensure(slug);
    const parts = [`Completion refresh backpressure for ${slug}: ${state.pendingInvalidations} file changes waiting`];
    parts.push(`${state.coalescedInvalidations} merged`);
    if (state.lastRunDurationMs != null) parts.push(`last run ${(state.lastRunDurationMs / 1000).toFixed(1)}s`);
    if (state.lastDelayedReason) parts.push(`delayed: ${state.lastDelayedReason}`);
    return `${parts.join(', ')}.`;
  }

  return { noteInvalidation, noteMerged, delayFor, markRunStart, markRunEnd, markSkipped, diagnostics, userSummary };
}

const duplicatePromptTagWarnings = new Map();
const DEFAULT_DUPLICATE_WARNING_COOLDOWN_MS = 5 * 60 * 1000;

export function maybeLogDuplicatePromptTagWarning({
  slug = null,
  conflicts = [],
  log = console.warn,
  debug = false,
  now = Date.now(),
  cooldownMs = DEFAULT_DUPLICATE_WARNING_COOLDOWN_MS,
} = {}) {
  const key = slug || 'unknown';
  const list = Array.isArray(conflicts) ? conflicts : [];
  if (!list.length) return { emitted: false, summary: null };
  const sample = list
    .slice(0, debug ? list.length : 20)
    .map(conflict => `#${conflict.number}(${conflict.count})`)
    .join(', ');
  const suffix = !debug && list.length > 20 ? `, +${list.length - 20} more` : '';
  const summary = {
    slug: key,
    count: list.length,
    sample: `${sample}${suffix}`,
    cooldownMs,
    lastAt: new Date(now).toISOString(),
  };
  const prev = duplicatePromptTagWarnings.get(key);
  if (!debug && prev?.lastMs && now - prev.lastMs < cooldownMs) {
    duplicatePromptTagWarnings.set(key, { ...prev, suppressed: (prev.suppressed || 0) + 1, summary });
    return { emitted: false, summary, suppressed: (prev.suppressed || 0) + 1 };
  }
  const suppressedNote = prev?.suppressed ? `; suppressed ${prev.suppressed} repeat warning(s)` : '';
  log(`[completion-projection] ${key}: duplicate prompt tags detected (${list.length} conflict${list.length === 1 ? '' : 's'}): ${summary.sample}${suppressedNote}`);
  duplicatePromptTagWarnings.set(key, { lastMs: now, suppressed: 0, summary });
  return { emitted: true, summary, suppressed: 0 };
}

export function getDuplicatePromptTagWarningDiagnostics(now = Date.now()) {
  const out = {};
  for (const [slug, state] of duplicatePromptTagWarnings.entries()) {
    out[slug] = {
      lastWarningAt: state.lastMs ? new Date(state.lastMs).toISOString() : null,
      suppressed: state.suppressed || 0,
      summary: state.summary || null,
      cooldownRemainingMs: state.lastMs
        ? Math.max(0, DEFAULT_DUPLICATE_WARNING_COOLDOWN_MS - (now - state.lastMs))
        : 0,
    };
  }
  return out;
}

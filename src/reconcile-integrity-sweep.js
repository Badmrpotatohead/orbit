const WATERMARK_KEY = 'reconcile-integrity';

export const RECONCILE_SWEEP_DEFAULTS = Object.freeze({
  wallBudgetMs: 60_000,
  baseIntervalMs: 5 * 60_000,
  maxIntervalMs: 60 * 60_000,
  gitBatchSize: 4,
  maxSyncMs: 50,
});

// These are public invariants, not tuning hints: startup maintenance must never
// grow back into a fleet-wide completion-history replay.
export const RECONCILE_STARTUP_LIMITS = Object.freeze({
  rows: 8,
  projects: 2,
});

function ensureWatermarkSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_sweep_watermarks (
      sweep_key TEXT PRIMARY KEY,
      successful_at TEXT NOT NULL,
      project_heads_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
    ;
    CREATE TABLE IF NOT EXISTS maintenance_sweep_progress (
      sweep_key TEXT PRIMARY KEY,
      progress_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
}

export function loadReconcileSweepWatermark(db) {
  ensureWatermarkSchema(db);
  const row = db.prepare(`
    SELECT successful_at, project_heads_json
      FROM maintenance_sweep_watermarks
     WHERE sweep_key = ?
  `).get(WATERMARK_KEY);
  if (!row) return null;
  let projectHeads = {};
  try { projectHeads = JSON.parse(row.project_heads_json) || {}; } catch { projectHeads = {}; }
  return { successfulAt: row.successful_at, projectHeads };
}

export function saveReconcileSweepWatermark(db, watermark) {
  if (!watermark?.successfulAt || !watermark?.projectHeads) return false;
  ensureWatermarkSchema(db);
  db.prepare(`
    INSERT INTO maintenance_sweep_watermarks (
      sweep_key, successful_at, project_heads_json, updated_at
    ) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(sweep_key) DO UPDATE SET
      successful_at = excluded.successful_at,
      project_heads_json = excluded.project_heads_json,
      updated_at = excluded.updated_at
  `).run(WATERMARK_KEY, watermark.successfulAt, JSON.stringify(watermark.projectHeads));
  db.prepare('DELETE FROM maintenance_sweep_progress WHERE sweep_key = ?').run(WATERMARK_KEY);
  return true;
}

export function loadReconcileSweepProgress(db) {
  ensureWatermarkSchema(db);
  const row = db.prepare('SELECT progress_json FROM maintenance_sweep_progress WHERE sweep_key = ?').get(WATERMARK_KEY);
  if (!row) return null;
  try { return JSON.parse(row.progress_json) || null; } catch { return null; }
}

export function saveReconcileSweepProgress(db, progress) {
  if (!progress?.capturedAt || !Number.isFinite(Number(progress?.cursorId))) return false;
  ensureWatermarkSchema(db);
  db.prepare(`
    INSERT INTO maintenance_sweep_progress (sweep_key, progress_json, updated_at)
    VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(sweep_key) DO UPDATE SET
      progress_json = excluded.progress_json,
      updated_at = excluded.updated_at
  `).run(WATERMARK_KEY, JSON.stringify(progress));
  return true;
}

function abortError() {
  const error = new Error('reconcile+integrity sweep aborted');
  error.name = 'AbortError';
  return error;
}

export function throwIfSweepAborted(signal) {
  if (signal?.aborted) throw abortError();
}

export function createMainThreadBudget({ maxSyncMs = RECONCILE_SWEEP_DEFAULTS.maxSyncMs, now = Date.now } = {}) {
  let stretchStartedAt = now();
  return async function yieldWhenDue(signal) {
    throwIfSweepAborted(signal);
    if ((now() - stretchStartedAt) < maxSyncMs) return;
    await new Promise(resolve => setImmediate(resolve));
    stretchStartedAt = now();
    throwIfSweepAborted(signal);
  };
}

export async function buildIncrementalSweepPlan({
  db,
  projects,
  readProjectHead,
  full = false,
  signal = null,
  now = Date.now,
  gitBatchSize = RECONCILE_SWEEP_DEFAULTS.gitBatchSize,
  maxSyncMs = RECONCILE_SWEEP_DEFAULTS.maxSyncMs,
  rowLimit = Number.POSITIVE_INFINITY,
  projectLimit = Number.POSITIVE_INFINITY,
  includeProjectOnlyWork = true,
} = {}) {
  if (!db) throw new Error('buildIncrementalSweepPlan requires db');
  if (typeof readProjectHead !== 'function') throw new Error('buildIncrementalSweepPlan requires readProjectHead');
  const previous = loadReconcileSweepWatermark(db);
  const savedProgress = full === true ? null : loadReconcileSweepProgress(db);
  const capturedAt = savedProgress?.capturedAt || new Date(now()).toISOString();
  const isFull = full === true || savedProgress?.full === true || !previous;
  const cursorId = Math.max(0, Number(savedProgress?.cursorId) || 0);
  const baselineSuccessfulAt = savedProgress?.baselineSuccessfulAt || previous?.successfulAt || null;
  const baselineProjectHeads = savedProgress?.baselineProjectHeads || previous?.projectHeads || {};
  const yieldWhenDue = createMainThreadBudget({ maxSyncMs, now });
  const projectHeads = {};
  const changedProjects = new Set();
  const headErrors = [];
  const entries = Object.entries(projects || {}).filter(([, project]) => project?.path);

  for (let offset = 0; offset < entries.length; offset += Math.max(1, gitBatchSize)) {
    throwIfSweepAborted(signal);
    const batch = entries.slice(offset, offset + Math.max(1, gitBatchSize));
    const results = await Promise.all(batch.map(async ([slug, project]) => {
      try {
        const head = String(await readProjectHead(slug, project.path, { signal }) || '').trim();
        if (!head) throw new Error('empty HEAD');
        return { slug, head };
      } catch (error) {
        return { slug, error: error?.message || String(error) };
      }
    }));
    for (const result of results) {
      if (result.error) {
        headErrors.push({ project: result.slug, error: result.error });
        changedProjects.add(result.slug);
        continue;
      }
      projectHeads[result.slug] = result.head;
      if (isFull || baselineProjectHeads[result.slug] !== result.head) changedProjects.add(result.slug);
    }
    await yieldWhenDue(signal);
  }

  const changedRows = isFull
    ? db.prepare('SELECT id, project FROM prompts ORDER BY id ASC').all()
    : db.prepare(`
        SELECT id, project
          FROM prompts
         WHERE julianday(COALESCE(updated_at, completed_at, started_at, created_at)) > julianday(?)
         ORDER BY id ASC
      `).all(baselineSuccessfulAt);
  const allCandidateRows = new Map(changedRows.map(row => [Number(row.id), row.project]));
  for (const slug of changedProjects) {
    const rows = db.prepare('SELECT id FROM prompts WHERE project = ? ORDER BY id ASC').all(slug);
    for (const row of rows) allCandidateRows.set(Number(row.id), slug);
    await yieldWhenDue(signal);
  }
  const remainingRows = [...allCandidateRows]
    .filter(([id]) => Number.isFinite(id) && id > cursorId)
    .sort((left, right) => left[0] - right[0]);
  const boundedLimit = Number.isFinite(rowLimit) ? Math.max(1, Math.floor(rowLimit)) : remainingRows.length;
  const boundedProjectLimit = Number.isFinite(projectLimit)
    ? Math.max(1, Math.floor(projectLimit))
    : Number.POSITIVE_INFINITY;
  const selectedRows = [];
  const selectedProjects = new Set();
  for (const row of remainingRows) {
    const project = String(row[1] || '');
    // Keep the selected rows a contiguous prefix. Skipping a row here and then
    // advancing cursorId would permanently hide it from the next durable page.
    if (project && !selectedProjects.has(project) && selectedProjects.size >= boundedProjectLimit) break;
    selectedRows.push(row);
    if (project) selectedProjects.add(project);
    if (selectedRows.length >= boundedLimit) break;
  }
  const candidateRowIds = selectedRows.map(([id]) => id);
  const candidateProjects = new Set(selectedRows.map(([, project]) => project).filter(Boolean));
  if (includeProjectOnlyWork) {
    for (const slug of changedProjects) {
      if (![...allCandidateRows.values()].includes(slug)) candidateProjects.add(slug);
    }
  }
  const hasRemainder = remainingRows.length > selectedRows.length;
  const nextCursorId = candidateRowIds.at(-1) || cursorId;
  const capturedProjectHeads = savedProgress?.capturedProjectHeads || projectHeads;

  return {
    full: isFull,
    since: previous?.successfulAt || null,
    capturedAt,
    candidateRowIds,
    candidateProjects: [...candidateProjects],
    changedProjects: [...candidateProjects].filter(slug => changedProjects.has(slug)),
    headErrors,
    watermarkEligible: headErrors.length === 0,
    hasRemainder,
    nextProgress: {
      full: isFull,
      capturedAt,
      cursorId: nextCursorId,
      baselineSuccessfulAt,
      baselineProjectHeads,
      capturedProjectHeads,
    },
    nextWatermark: { successfulAt: capturedAt, projectHeads: capturedProjectHeads },
    foundWork: candidateRowIds.length > 0
      || (includeProjectOnlyWork && changedProjects.size > 0 && allCandidateRows.size === 0),
  };
}

function rssMb(memoryUsage) {
  const rss = Number(memoryUsage?.()?.rss || 0);
  return Math.round((rss / (1024 * 1024)) * 10) / 10;
}

export function createAdaptiveReconcileSweepController({
  runSweep,
  log = () => {},
  wallBudgetMs = RECONCILE_SWEEP_DEFAULTS.wallBudgetMs,
  baseIntervalMs = RECONCILE_SWEEP_DEFAULTS.baseIntervalMs,
  maxIntervalMs = RECONCILE_SWEEP_DEFAULTS.maxIntervalMs,
  now = Date.now,
  memoryUsage = process.memoryUsage,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  if (typeof runSweep !== 'function') throw new Error('createAdaptiveReconcileSweepController requires runSweep');
  let activeWork = null;
  let scheduleTimer = null;
  let stopped = false;
  let skipNextScheduled = false;
  let currentIntervalMs = baseIntervalMs;

  async function runNow(reason = 'scheduled', { full = false } = {}) {
    const scheduled = String(reason).startsWith('scheduled');
    if (scheduled && skipNextScheduled) {
      skipNextScheduled = false;
      log(`[reconcile] SKIPPED circuit-breaker next scheduled run interval_ms=${currentIntervalMs}`);
      return { skipped: 'circuit-breaker', intervalMs: currentIntervalMs };
    }
    if (activeWork) {
      log(`[reconcile] SKIPPED run already in flight reason=${reason}`);
      return { skipped: 'in-flight', intervalMs: currentIntervalMs };
    }

    const startedAt = now();
    const rssStartMb = rssMb(memoryUsage);
    const controller = new AbortController();
    const metrics = { reconcile: 0, commitFinalizer: 0, integritySweep: 0, triage: 0 };
    let budgetTimer = null;
    const budgetExpired = new Promise(resolve => {
      budgetTimer = setTimeoutFn(() => {
        controller.abort();
        resolve({ timedOut: true });
      }, wallBudgetMs);
      budgetTimer.unref?.();
    });
    const work = Promise.resolve().then(() => runSweep({
      reason,
      full,
      signal: controller.signal,
      deadlineAtMs: startedAt + wallBudgetMs,
      metrics,
    }));
    activeWork = work;

    let outcome;
    try {
      outcome = await Promise.race([
        work.then(value => ({ value }), error => ({ error })),
        budgetExpired,
      ]);
    } finally {
      if (budgetTimer) clearTimeoutFn(budgetTimer);
    }

    const wallMs = Math.max(0, now() - startedAt);
    const unitMs = Object.values(metrics).reduce((sum, value) => sum + (Number(value) || 0), 0);
    const rssEndMb = rssMb(memoryUsage);
    if (outcome?.timedOut) {
      skipNextScheduled = true;
      log(`[reconcile] ABORTED over budget wall_ms=${wallMs}`);
      log(`[startup-phase] reconcile+integrity (${reason}) wall_ms=${wallMs} unit_ms=${unitMs} reconcile_ms=${metrics.reconcile} commit_finalizer_ms=${metrics.commitFinalizer} integrity_sweep_ms=${metrics.integritySweep} triage_ms=${metrics.triage} rss_start_mb=${rssStartMb} rss_end_mb=${rssEndMb}`);
      work.catch(error => log(`[reconcile] aborted work settled with error: ${error?.message || error}`)).finally(() => {
        if (activeWork === work) activeWork = null;
      });
      return { aborted: true, wallMs, intervalMs: currentIntervalMs };
    }

    if (activeWork === work) activeWork = null;
    if (outcome?.error) {
      const aborted = outcome.error?.name === 'AbortError' || controller.signal.aborted;
      if (aborted) {
        skipNextScheduled = true;
        log(`[reconcile] ABORTED over budget wall_ms=${wallMs}`);
      } else {
        log(`[reconcile] sweep (${reason}) failed: ${outcome.error?.message || outcome.error}`);
      }
      log(`[startup-phase] reconcile+integrity (${reason}) wall_ms=${wallMs} unit_ms=${unitMs} reconcile_ms=${metrics.reconcile} commit_finalizer_ms=${metrics.commitFinalizer} integrity_sweep_ms=${metrics.integritySweep} triage_ms=${metrics.triage} rss_start_mb=${rssStartMb} rss_end_mb=${rssEndMb}`);
      return { aborted, error: outcome.error, wallMs, intervalMs: currentIntervalMs };
    }

    currentIntervalMs = outcome.value?.foundWork
      ? baseIntervalMs
      : Math.min(maxIntervalMs, Math.max(baseIntervalMs, currentIntervalMs * 2));
    log(`[startup-phase] reconcile+integrity (${reason}) wall_ms=${wallMs} unit_ms=${unitMs} reconcile_ms=${metrics.reconcile} commit_finalizer_ms=${metrics.commitFinalizer} integrity_sweep_ms=${metrics.integritySweep} triage_ms=${metrics.triage} rss_start_mb=${rssStartMb} rss_end_mb=${rssEndMb} next_interval_ms=${currentIntervalMs}`);
    return { ...outcome.value, wallMs, intervalMs: currentIntervalMs };
  }

  function scheduleNext(delayMs = currentIntervalMs) {
    if (stopped || scheduleTimer) return;
    scheduleTimer = setTimeoutFn(async () => {
      scheduleTimer = null;
      try { await runNow('scheduled'); } finally { scheduleNext(currentIntervalMs); }
    }, delayMs);
    scheduleTimer.unref?.();
  }

  function start() {
    stopped = false;
    scheduleNext(currentIntervalMs);
  }

  function stop() {
    stopped = true;
    if (scheduleTimer) clearTimeoutFn(scheduleTimer);
    scheduleTimer = null;
  }

  return {
    runNow,
    start,
    stop,
    get intervalMs() { return currentIntervalMs; },
  };
}

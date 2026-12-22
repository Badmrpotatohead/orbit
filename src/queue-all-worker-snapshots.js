import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { getCompletionArchivePath } from './completion-log.js';
import { getCompletionArchiveNotesMap } from './completion-summary-resolver.js';
import { parseCompletionEntriesAsync } from './parser.js';
import { qaRunToBadgeState } from './qa.js';
import { getDatabase } from './db-driver.js';
import { resolveReferenceDeltaPath } from './reference-delta.js';
import { ByteBudgetLruCache } from './byte-budget-lru.js';

function elapsed(started) {
  return Math.max(0, Math.round(performance.now() - started));
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

// Re-parsing every project's completion-projection JSON on every poll was the
// single largest phase of a standard active /queue/all build. The projection
// file only changes when the projector rewrites it, so the parsed result is
// cached against the file's identity (mtime + size) and re-validated with one
// cheap stat. `expectedHead` is compared per call, not cached, so a head that
// drifts still downgrades availability to "warming" immediately.
const PROJECTION_PARSE_CACHE_LIMIT = 32;
export const PROJECTION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const _projectionParseCache = new ByteBudgetLruCache({
  maxBytes: PROJECTION_PARSE_CACHE_MAX_BYTES,
  maxEntries: PROJECTION_PARSE_CACHE_LIMIT,
});

function rememberProjectionParse(path, entry) {
  _projectionParseCache.delete(path);
  _projectionParseCache.set(path, entry);
  while (_projectionParseCache.size > PROJECTION_PARSE_CACHE_LIMIT) {
    const oldest = _projectionParseCache.keys().next().value;
    _projectionParseCache.delete(oldest);
  }
}

export function resetProjectionParseCacheForTests() {
  _projectionParseCache.clear();
}

export function projectionParseCacheSizeForTests() {
  return _projectionParseCache.size;
}

async function readParsedProjection(path) {
  let identity = null;
  try {
    const stats = await stat(path);
    identity = `${stats.mtimeMs}:${stats.size}`;
  } catch {
    _projectionParseCache.delete(path);
    return null;
  }
  const cached = _projectionParseCache.get(path);
  if (cached && cached.identity === identity) {
    // Refresh recency without re-parsing.
    rememberProjectionParse(path, cached);
    return cached.payload;
  }
  const payload = await readJson(path);
  rememberProjectionParse(path, { identity, payload });
  return payload;
}

async function readProjection({ slug, orbitDir, expectedHead }) {
  if (!orbitDir) return { availability: 'warming', entries: [] };
  const payload = await readParsedProjection(join(orbitDir, 'completion-projection', `${slug}.json`));
  const loaded = payload
    && payload.head
    && Array.isArray(payload.commits)
    && Array.isArray(payload.entries)
    && (!expectedHead || payload.head === expectedHead);
  return loaded
    ? { availability: 'loaded', entries: payload.entries }
    : { availability: 'warming', entries: [] };
}

async function readCompletion(project, count) {
  if (!project?.path) return { entries: [], archiveNotes: new Map() };
  const logPath = join(project.path, project.completionLog || 'COMPLETION_LOG.md');
  try {
    const entries = await parseCompletionEntriesAsync(logPath, count, undefined, { cache: true, caller: 'queue-completion-snapshot' });
    let archiveNotes = new Map();
    try { archiveNotes = getCompletionArchiveNotesMap(getCompletionArchivePath(logPath)); } catch { /* optional */ }
    return { entries, archiveNotes };
  } catch {
    return { entries: [], archiveNotes: new Map() };
  }
}

function openQaDb(path) {
  if (!path) return null;
  try {
    const db = getDatabase(path, { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    return db;
  } catch {
    return null;
  }
}

function qaSnapshot(db, keysByProject) {
  const byProject = new Map();
  if (!db) return byProject;
  for (const [project, keys] of keysByProject) {
    const safe = [...keys].map(String).filter(value => /^\d+$/.test(value));
    if (safe.length === 0) continue;
    const placeholders = safe.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT prompt_number, pass_count, fail_count, flaky_count, skipped_count,
             environment_error_count, completed_at, started_at, id
        FROM qa_runs
       WHERE project = ? AND prompt_number IN (${placeholders})
       ORDER BY id DESC
    `).all(project, ...safe);
    const results = {};
    for (const row of rows) {
      const number = String(row.prompt_number);
      if (number in results) continue;
      if (row.completed_at != null) results[number] = qaRunToBadgeState(row);
      else if (new Date(row.started_at).getTime() >= Date.now() - 200_000) results[number] = { state: 'pending', failCount: 0 };
    }
    const enabledDate = db.prepare(`
      SELECT MIN(started_at) AS first_run
        FROM qa_runs
       WHERE project = ? AND completed_at IS NOT NULL
    `).get(project)?.first_run || null;
    byProject.set(project, { enabledDate, results });
  }
  return byProject;
}

async function readResponseCounters({ projects, orbitDir }) {
  const orbitProject = projects?.orbit;
  const deltaPath = orbitProject?.path
    ? join(
      orbitProject.path,
      ...resolveReferenceDeltaPath(orbitProject.slug || 'orbit', orbitProject.context_dir || 'context').split('/'),
    )
    : null;
  const [deltaRaw, verdict] = await Promise.all([
    deltaPath ? readFile(deltaPath, 'utf8').catch(() => '') : '',
    orbitDir ? readJson(join(orbitDir, 'verdict-integrity-status.json')) : null,
  ]);
  let inPending = false;
  let deltaEntryCount = 0;
  for (const line of String(deltaRaw || '').split(/\r?\n/)) {
    const value = line.trim();
    if (!inPending) {
      if (value === '## Pending entries') inPending = true;
      continue;
    }
    if (/^##\s+/.test(value)) break;
    if (/^###\s+/.test(value)) deltaEntryCount += 1;
  }
  return {
    deltaEntryCount,
    verdictIntegrityCount: Number(verdict?.totalDisagreements) || 0,
  };
}

/**
 * Read every persisted overlay needed by the already-selected queue rows.
 * This runs inside queue-all-build-worker, so JSON parsing, filesystem I/O and
 * synchronous SQLite reads never execute on the HTTP event loop.
 */
export async function readQueueAllWorkerSnapshots({
  projects = {}, expectedProjectionHeads = {}, params = {}, rows = [],
  activeProcesses = [], orbitDir, qaDbPath,
}) {
  // #7937a — Today and This week are not activeOnly, and a completion with no
  // local queue row still has to be read. activeOnly keeps the row/process
  // set. The per-project completion count and the projection parse cache below
  // are unchanged.
  const requiredProjects = new Set();
  if (!params.activeOnly || params.showAll) {
    for (const slug of Object.keys(projects)) requiredProjects.add(slug);
  } else {
    for (const row of rows) if (row?.project) requiredProjects.add(row.project);
    for (const process of activeProcesses) if (process?.slug) requiredProjects.add(process.slug);
  }

  const projectionStarted = performance.now();
  const projectionPairs = await Promise.all([...requiredProjects].map(async slug => [
    slug,
    await readProjection({ slug, orbitDir, expectedHead: expectedProjectionHeads[slug] || null }),
  ]));
  const projectionCacheRead = elapsed(projectionStarted);
  const projections = new Map(projectionPairs);

  const completionStarted = performance.now();
  const completions = new Map();
  if (!params.activeOnly) {
    const count = params.showAll ? 0 : 100;
    const completionPairs = await Promise.all([...requiredProjects].map(async slug => [
      slug,
      await readCompletion(projects[slug], count),
    ]));
    for (const pair of completionPairs) completions.set(...pair);
  }
  const completionSnapshot = elapsed(completionStarted);

  const qaStarted = performance.now();
  const qaKeys = new Map();
  const addQaKey = (project, number) => {
    if (project == null || number == null) return;
    if (!qaKeys.has(project)) qaKeys.set(project, new Set());
    qaKeys.get(project).add(String(number));
  };
  if (!params.activeOnly) {
    for (const row of rows) addQaKey(row?.project, row?.prompt_number);
    for (const [project, completion] of completions) {
      for (const entry of completion.entries || []) addQaKey(project, entry?.number);
    }
    for (const [project, projection] of projections) {
      for (const entry of projection.entries || []) addQaKey(project, entry?.number);
    }
  }
  const qaDb = openQaDb(qaDbPath);
  let qa = new Map();
  try { qa = qaSnapshot(qaDb, qaKeys); } finally { try { qaDb?.close(); } catch { /* optional */ } }
  const qaSnapshotMs = elapsed(qaStarted);

  const countersStarted = performance.now();
  const counters = await readResponseCounters({ projects, orbitDir });
  const responseCounters = elapsed(countersStarted);

  return {
    projections,
    completions,
    qa,
    counters,
    phaseTimings: {
      projectionCacheRead,
      completionSnapshot,
      qaSnapshot: qaSnapshotMs,
      responseCounters,
    },
  };
}

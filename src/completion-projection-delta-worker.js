import { RUN_ID_GIT_FORMAT, RUN_ID_SQL, parseRunIds } from './orbit-run-trailer.js';
import { parentPort } from 'node:worker_threads';
import { openNativeDatabase } from './db-driver.js';
import { execFile } from './managed-child-process.js';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildProjection } from './completion-projection.js';
import { findStaleProjectionRows } from './projection-stale-rows.js';
import { parseCompletionEntriesInWorker } from './parser.js';
import { mergeCompletionLogSpine } from './completion-projection-log-merge.js';
import { getCompletionRegistrationProjectionRows } from './completion-registration.js';
import {
  COMPLETION_PROJECTION_ALGORITHM_VERSION,
  canonicalProjectionInputHash,
  ensureCompletionProjectionIncrementalSchema,
  refreshProjectionReverseIndexes,
} from './completion-projection-incremental.js';

const SNAPSHOT_RENAME_ATTEMPTS = 8;
const SNAPSHOT_RENAME_BUDGET_MS = 2_000;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function renameProjectionSnapshot(tempPath, cachePath, {
  renameFn = rename,
  delayFn = delay,
  maxAttempts = SNAPSHOT_RENAME_ATTEMPTS,
  budgetMs = SNAPSHOT_RENAME_BUDGET_MS,
} = {}) {
  const startedAt = performance.now();
  const boundedAttempts = Math.max(1, Math.min(20, Number(maxAttempts) || SNAPSHOT_RENAME_ATTEMPTS));
  const boundedBudgetMs = Math.max(0, Math.min(10_000, Number(budgetMs) || SNAPSHOT_RENAME_BUDGET_MS));
  let lastError = null;
  for (let attempt = 1; attempt <= boundedAttempts; attempt += 1) {
    try {
      await renameFn(tempPath, cachePath);
      return;
    } catch (err) {
      lastError = err;
      if (!['EPERM', 'EBUSY'].includes(err?.code)) throw err;
      const elapsedMs = performance.now() - startedAt;
      if (attempt >= boundedAttempts || elapsedMs >= boundedBudgetMs) break;
      await delayFn(Math.min(25 * (2 ** (attempt - 1)), boundedBudgetMs - elapsedMs));
    }
  }
  const error = new Error(`projection snapshot rename remained locked: ${lastError?.message || 'unknown lock'}`);
  error.code = lastError?.code || 'ERENAMECAP';
  throw error;
}

async function openDb(dbPath, { readonly = true } = {}) {
  // #8513: same per-runtime better-sqlite3 binding as every other open.
  return openNativeDatabase(dbPath, { readonly, fileMustExist: true });
}

function normalizeHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(hash) ? hash : null;
}

function promptIdentifier(message) {
  return String(message || '').split(/\r?\n/, 1)[0].match(/#(\d+[a-z]?)(?![\w-])/i)?.[1]?.toLowerCase() || null;
}

function isProjectionBookkeeping(record) {
  const subject = String(record?.message || '').toLowerCase();
  return subject.includes('projection-reconcile')
    || (subject.includes('[orbit-auto]') && subject.includes('completion log'));
}

function runGit(cwd, args, timeoutMs, deadlineAt) {
  const remaining = Math.max(1, deadlineAt - Date.now());
  if (remaining <= 1) return Promise.reject(new Error('completion projection pass deadline exceeded'));
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: Math.min(timeoutMs, remaining),
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`git ${args[0]} failed: ${String(stderr || error.message).trim().slice(0, 500)}`));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function runGitStatus(cwd, args, timeoutMs, deadlineAt) {
  const remaining = Math.max(1, deadlineAt - Date.now());
  return new Promise(resolve => {
    execFile('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: Math.min(timeoutMs, remaining),
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }, error => resolve(error?.code == null ? 0 : Number(error.code)));
  });
}

function parseGitRecords(text) {
  const records = [];
  for (const block of String(text || '').split('\x1e')) {
    const trimmed = block.replace(/^\r?\n/, '');
    if (!trimmed.trim()) continue;
    const lines = trimmed.split(/\r?\n/);
    const header = lines.shift()?.split('\x1f') || [];
    if (header.length < 7) continue;
    const [hash, shortHash, committedAt, author, message, runIdField, body] = header;
    const files = lines.map(line => line.trim()).filter(Boolean);
    records.push({ hash, shortHash, committedAt, author, message, body, files, runIds: parseRunIds(runIdField) });
  }
  return records;
}

const GIT_FORMAT = `%x1e%H%x1f%h%x1f%cI%x1f%an%x1f%s%x1f${RUN_ID_GIT_FORMAT}%x1f%b`;

/**
 * Hashes per git invocation.
 *
 * Spreading the whole list onto one command line is what broke the orbit
 * project: 774 known commit facts at ~41 bytes per full hash is ~31.7KB of
 * arguments against a Windows command-line ceiling of 32,767, so every pass
 * died on `spawn ENAMETOOLONG` before making a single git call. Orbit was the
 * only project large enough to cross the line, which is why it alone failed —
 * 2,257 consecutive times — while every other project stayed healthy. 256
 * hashes is ~10.5KB, leaving room for the executable path and the other args.
 */
const HASHES_PER_GIT_CALL = 256;

function chunkHashes(hashes, size = HASHES_PER_GIT_CALL) {
  const chunks = [];
  for (let index = 0; index < hashes.length; index += size) {
    chunks.push(hashes.slice(index, index + size));
  }
  return chunks;
}

/**
 * The subset of `hashes` this repository actually contains.
 *
 * `git show A B C` is all-or-nothing: one unresolvable object fails the whole command,
 * so a single foreign hash destroys the entire pass. rev-list --ignore-missing reports
 * what resolves and stays silent about what does not, one chunk at a time.
 *
 * This is not hypothetical. On 2026-07-27 an external-head-poll enqueued 046db615 under
 * `blc`, but that commit belongs to `lanternwake` — valid, just in another repository.
 * Every blc pass then died on "bad object", discarding all 29 rows each time including
 * ones with no relation to it, and retrying into the same wall: 5,463 generations queued
 * against 1,982 applied. The Completions page was wrong for hours because of one row in
 * one table, and nothing surfaced it.
 */
async function resolvableHashes(projectPath, hashes, timeoutMs, deadlineAt) {
  if (!hashes.length) return { resolvable: [], missing: [], gitCallCount: 0 };
  const found = new Set();
  const assumedResolvable = new Set();
  let gitCallCount = 0;
  for (const chunk of chunkHashes(hashes)) {
    gitCallCount += 1;
    let stdout = '';
    try {
      stdout = await runGit(projectPath, ['rev-list', '--no-walk', '--ignore-missing', ...chunk], timeoutMs, deadlineAt);
    } catch {
      // If even this fails, fall through with everything in THIS chunk: the show
      // below may still work, and a probe failure must not by itself empty a
      // batch. Other chunks keep their real answer.
      for (const hash of chunk) assumedResolvable.add(hash);
      continue;
    }
    for (const hash of stdout.split(/\r?\n/).map(normalizeHash)) {
      if (hash) found.add(hash);
    }
  }
  const resolvable = hashes.filter(hash => found.has(hash) || assumedResolvable.has(hash));
  const missing = hashes.filter(hash => !found.has(hash) && !assumedResolvable.has(hash));
  return { resolvable, missing, gitCallCount };
}

async function inspectGit({ projectPath, hashes = [], fullAudit, timeoutMs, deadlineAt }) {
  const unique = [...new Set(hashes.map(normalizeHash).filter(Boolean))];
  let gitCallCount = 0;
  let missingHashes = [];
  let showable = unique;
  if (!fullAudit && unique.length) {
    const probe = await resolvableHashes(projectPath, unique, timeoutMs, deadlineAt);
    showable = probe.resolvable;
    missingHashes = probe.missing;
    gitCallCount += probe.gitCallCount;
  }
  let records = [];
  if (fullAudit) {
    records = parseGitRecords(await runGit(
      projectPath,
      ['log', '--max-count=500', `--format=${GIT_FORMAT}`, '--name-only', '--no-renames', 'HEAD'],
      timeoutMs,
      deadlineAt,
    ));
    gitCallCount += 1;
  } else if (showable.length) {
    // Same argv ceiling as the probe above — `git show` takes the hash list too.
    for (const chunk of chunkHashes(showable)) {
      records = records.concat(parseGitRecords(await runGit(
        projectPath,
        ['show', `--format=${GIT_FORMAT}`, '--name-only', '--no-renames', ...chunk],
        timeoutMs,
        deadlineAt,
      )));
      gitCallCount += 1;
    }
  }
  const reachable = new Set();
  if (records.length) {
    const revList = await runGit(projectPath, ['rev-list', '--max-count=2000', 'HEAD'], timeoutMs, deadlineAt);
    gitCallCount += 1;
    for (const hash of revList.split(/\r?\n/)) {
      const normalized = normalizeHash(hash);
      if (normalized) reachable.add(normalized);
    }
  }
  return { records, reachable, gitCallCount, missingHashes };
}

function placeholders(values) {
  return values.map(() => '?').join(',');
}

function hasLaunchAttemptTable(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_launch_attempts'").get());
}

function rowsForRunIds(db, project, runIds) {
  return chunkHashes(runIds).flatMap(chunk => db.prepare(`
    SELECT prompts.*, ${RUN_ID_SQL} FROM prompt_launch_attempts attempt
      JOIN prompts ON prompts.id=attempt.queue_row_id
     WHERE prompts.project=? AND attempt.launch_attempt_id IN (${placeholders(chunk)})
  `).all(project, ...chunk));
}

function loadRows(db, project, rowIds, attemptField) {
  if (!rowIds.length) return [];
  return db.prepare(`SELECT prompts.*${attemptField} FROM prompts WHERE project=? AND id IN (${placeholders(rowIds)})`)
    .all(project, ...rowIds);
}

function authoritativeRowsForCommits(db, project, hashes) {
  if (!hashes.length) return [];
  return db.prepare(`
    SELECT DISTINCT row_id
      FROM completion_projection_commit_rows
     WHERE project=? AND commit_hash IN (${placeholders(hashes)})
  `).all(project, ...hashes).map(row => Number(row.row_id));
}

function rowsForIdentifiers(db, project, identifiers) {
  if (!identifiers.length) return [];
  return db.prepare(`
    SELECT DISTINCT id
      FROM prompts
     WHERE project=? AND LOWER(LTRIM(prompt_number, '#')) IN (${placeholders(identifiers)})
  `).all(project, ...identifiers).map(row => Number(row.id));
}

function expandCollisionRows(db, project, rows, attemptField) {
  const identifiers = [...new Set(rows.map(row => String(row.prompt_number || '').replace(/^#/, '').toLowerCase()).filter(Boolean))];
  if (!identifiers.length) return rows;
  return db.prepare(`
    SELECT prompts.*${attemptField} FROM prompts
     WHERE project=? AND LOWER(LTRIM(prompt_number, '#')) IN (${placeholders(identifiers)})
  `).all(project, ...identifiers);
}

function commitsForRows(db, project, rowIds) {
  if (!rowIds.length) return new Map();
  const map = new Map(rowIds.map(id => [Number(id), []]));
  const rows = db.prepare(`
    SELECT row_id, commit_hash
      FROM completion_projection_commit_rows
     WHERE project=? AND row_id IN (${placeholders(rowIds)})
     ORDER BY commit_hash
  `).all(project, ...rowIds);
  for (const row of rows) {
    if (map.has(Number(row.row_id))) map.get(Number(row.row_id)).push(row.commit_hash);
  }
  return map;
}

async function derive(message) {
  const deadlineAt = Date.now() + Math.max(1000, Number(message.deadlineMs) || 120_000);
  const timeoutMs = Math.max(250, Number(message.gitTimeoutMs) || 15_000);
  const db = await openDb(message.dbPath);
  try {
    let movementAudit = null;
    let movementGitCalls = 0;
    if (normalizeHash(message.baseHead) && normalizeHash(message.head)
      && normalizeHash(message.baseHead) !== normalizeHash(message.head)) {
      const status = await runGitStatus(
        message.projectPath,
        ['merge-base', '--is-ancestor', message.baseHead, message.head],
        timeoutMs,
        deadlineAt,
      );
      movementGitCalls += 1;
      if (status !== 0) movementAudit = 'non-linear-head-movement';
    }
    const requestedHashes = [...new Set((message.commitHashes || []).map(normalizeHash).filter(Boolean))];
    const firstGit = await inspectGit({
      projectPath: message.projectPath,
      hashes: requestedHashes,
      fullAudit: !!message.fullAudit,
      timeoutMs,
      deadlineAt,
    });
    const inspectedHashes = firstGit.records.map(record => normalizeHash(record.hash)).filter(Boolean);
    let rowIds = [...new Set((message.rowIds || []).map(Number).filter(Number.isSafeInteger))];
    const hasLaunchAttempts = hasLaunchAttemptTable(db);
    if (message.fullAudit) {
      rowIds = db.prepare('SELECT id FROM prompts WHERE project=? ORDER BY id').all(message.project).map(row => Number(row.id));
    } else {
      rowIds.push(...authoritativeRowsForCommits(db, message.project, inspectedHashes));
      const identifiers = [...new Set(firstGit.records.map(record => promptIdentifier(record.message)).filter(Boolean))];
      rowIds.push(...rowsForIdentifiers(db, message.project, identifiers));
      const runIds = [...new Set(firstGit.records.flatMap(record => record.runIds))];
      if (hasLaunchAttempts) {
        rowIds.push(...rowsForRunIds(db, message.project, runIds).map(row => row.id));
      }
      rowIds = [...new Set(rowIds)].sort((a, b) => a - b);
    }

    const missingRequestedRows = rowIds.filter(id => !db.prepare('SELECT 1 FROM prompts WHERE project=? AND id=?').get(message.project, id));
    const attemptField = hasLaunchAttempts ? `, ${RUN_ID_SQL}` : '';
    let rows = expandCollisionRows(db, message.project, loadRows(db, message.project, rowIds, attemptField), attemptField);
    rowIds = [...new Set(rows.map(row => Number(row.id)))].sort((a, b) => a - b);
    const commitsByRow = commitsForRows(db, message.project, rowIds);
    const associatedHashes = [...new Set([...commitsByRow.values()].flat().map(normalizeHash).filter(Boolean))];
    const known = new Set(inspectedHashes);
    const missingHashes = associatedHashes.filter(hash => !known.has(hash));
    let secondGit = { records: [], reachable: new Set(), gitCallCount: 0, missingHashes: [] };
    if (missingHashes.length) {
      secondGit = await inspectGit({
        projectPath: message.projectPath,
        hashes: missingHashes,
        fullAudit: false,
        timeoutMs,
        deadlineAt,
      });
    }
    const recordMap = new Map();
    for (const record of [...firstGit.records, ...secondGit.records]) {
      const hash = normalizeHash(record.hash);
      if (hash && !recordMap.has(hash)) recordMap.set(hash, record);
    }
    const reachable = new Set([...firstGit.reachable, ...secondGit.reachable]);
    // Hashes this repository does not contain. They are dropped from the pass rather
    // than failing it, and returned so the runtime can purge them from pending instead
    // of re-requesting the same unresolvable object forever.
    const missingCommitHashes = [...new Set([
      ...(firstGit.missingHashes || []),
      ...(secondGit.missingHashes || []),
    ])];
    const commits = [...recordMap.values()];
    const entries = buildProjection({
      commits,
      promptRows: rows,
      slug: message.project,
      displayName: message.displayName || null,
      suppressedRanges: message.suppressedRanges || null,
      renumberMap: message.renumberMap || null,
      foreignCommitHashes: message.foreignCommitHashes || null,
    });
    const byRow = new Map();
    for (const entry of entries) {
      const rowId = Number(entry?.queueRowId);
      if (Number.isSafeInteger(rowId) && !byRow.has(rowId)) byRow.set(rowId, entry);
    }
    const derivedAt = new Date().toISOString();
    const derivedRows = rows.map(row => ({
      rowId: Number(row.id),
      inputHash: canonicalProjectionInputHash(row, commitsByRow.get(Number(row.id)) || [], {
        algorithmVersion: message.algorithmVersion || COMPLETION_PROJECTION_ALGORITHM_VERSION,
      }),
      output: byRow.get(Number(row.id)) || null,
      derivedAt,
    }));
    for (const rowId of missingRequestedRows) {
      derivedRows.push({ rowId, inputHash: null, output: null, deleted: true, derivedAt });
    }
    const facts = commits.map(commit => ({
      commitHash: normalizeHash(commit.hash),
      reachableFromHead: reachable.has(normalizeHash(commit.hash)),
      subject: commit.message || null,
      body: commit.body || null,
      runIds: commit.runIds,
      files: commit.files || [],
      committedAt: commit.committedAt || null,
    }));
    const missingCommitHashSet = new Set(missingCommitHashes);
    const unknownCommitHashes = requestedHashes.filter(hash => {
      // A hash that Git has authoritatively reported as absent is resolved, not
      // unknown. Returning it in both collections makes the runtime purge the
      // missing request and immediately enqueue a full projection audit for the
      // same hash, turning one stale commit into an all-history boot scan.
      if (missingCommitHashSet.has(hash)) return false;
      const record = recordMap.get(hash);
      if (!record) return true;
      if (record.runIds.length || isProjectionBookkeeping(record)) return false;
      if (authoritativeRowsForCommits(db, message.project, [hash]).length) return false;
      const identifier = promptIdentifier(record.message);
      return !identifier || rowsForIdentifiers(db, message.project, [identifier]).length === 0;
    });
    return {
      rows: derivedRows,
      commitFacts: facts,
      unknownCommitHashes,
      missingCommitHashes,
      movementAudit,
      telemetry: {
        cacheHits: 0,
        uniqueCommitsInspected: recordMap.size,
        gitCallCount: firstGit.gitCallCount + secondGit.gitCallCount + movementGitCalls,
      },
    };
  } finally {
    db.close();
  }
}

async function writeSnapshot(message) {
  const db = await openDb(message.dbPath);
  try {
    const rows = db.prepare(`
      SELECT output_json FROM completion_projection_row_cache
       WHERE project=? AND algorithm_version=?
       ORDER BY row_id
    `).all(message.project, message.algorithmVersion || COMPLETION_PROJECTION_ALGORITHM_VERSION);
    const cachedEntries = rows
      .map(row => {
        try { return JSON.parse(row.output_json); } catch { return null; }
      })
      .filter(Boolean);
    // Registrations have their own durable identity; queue_row_id is optional
    // and can outlive a deleted attempt. Load them at snapshot publication,
    // rather than trying to manufacture an id in the queue-row cache.
    const hasRegistrations = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='completion_registrations'`).get()
      && !!db.prepare('SELECT 1 FROM completion_registrations WHERE project=? LIMIT 1').get(message.project);
    const registrationRows = hasRegistrations ? getCompletionRegistrationProjectionRows(db, message.project, -1) : [];
    const registrationEntries = buildProjection({ commits: [], promptRows: registrationRows,
      slug: message.project, displayName: message.displayName || null,
      suppressedRanges: message.suppressedRanges || null,
      renumberMap: message.renumberMap || null,
      foreignCommitHashes: message.foreignCommitHashes || null }).map(entry => {
      const row = registrationRows.find(candidate => candidate.completion_registration_id === entry.completionRegistrationId);
      const metadata = row ? JSON.parse(row.metadata) : {};
      const commitlessSuccess = row?.status === 'completed' && !row.reported_commit_hash;
      return { ...entry, completionRegistrationId: row?.completion_registration_id || null,
        reportSummary: row?.report_summary || entry.reportSummary,
        notes: metadata.notes || entry.notes,
        completionSemantics: commitlessSuccess ? 'commitless-success' : row?.status,
        ...(commitlessSuccess ? { finalState: 'COMPLETED', notShippedKind: 'commitless-success',
          terminalReason: { ...entry.terminalReason, state: 'COMPLETED' } } : {}),
        publicationState: metadata.resolved_publish_state || null };
    });
    const registeredQueueIds = new Set(registrationRows.map(row => row.id).filter(id => id != null));
    const localEntries = [...cachedEntries.filter(entry => !registeredQueueIds.has(entry.queueRowId)),
      ...registrationEntries];
    // Full completion-log-family parsing runs only in this long-lived worker
    // while publishing a new immutable snapshot. Request handlers consume the
    // JSON cache and never parse markdown. The parser's mtime+size signature
    // cache makes unchanged passes O(family file count); a changed family is
    // parsed once, bounded by the committed active/archive/rotated files.
    let logEntries = message.completionLogPath
      ? parseCompletionEntriesInWorker(
        message.completionLogPath,
        0,
        undefined,
        { skipNotesSanitize: true, cache: true, caller: 'projection-snapshot', project: message.project },
      )
      : [];
    // An explicitly superseded registration cannot return via yesterday's log
    // spine. Keep its historical bytes, but exclude that exact evidence from
    // the active feed. Other attempts/collisions retain their own identities.
    const superseded = hasRegistrations ? db.prepare(`SELECT prompt_label, commit_hash, summary FROM completion_registrations
      WHERE project=? AND superseded_by IS NOT NULL`).all(message.project) : [];
    logEntries = logEntries.filter(entry => !superseded.some(row =>
      String(entry.number) === row.prompt_label && (row.commit_hash
        ? String(row.commit_hash).startsWith(String(entry.commit || 'invalid'))
        : String(entry.description || '').includes(row.summary))));
    const facts = db.prepare(`
      SELECT commit_hash, subject, body, files_json, run_ids_json, committed_at
        FROM completion_projection_commit_facts
       WHERE project=? AND reachable_from_head=1
       ORDER BY committed_at DESC LIMIT 500
    `).all(message.project).map(row => ({
      hash: row.commit_hash,
      shortHash: row.commit_hash.slice(0, 8),
      message: row.subject || '',
      body: row.body || '',
      runIds: JSON.parse(row.run_ids_json || '[]'),
      committedAt: row.committed_at || null,
      files: (() => { try { return JSON.parse(row.files_json) || []; } catch { return []; } })(),
    }));
    const tagged = facts.filter(commit => commit.runIds.length);
    const runIds = [...new Set(tagged.flatMap(commit => commit.runIds))];
    const runAttributionRows = runIds.length && hasLaunchAttemptTable(db) ? rowsForRunIds(db, message.project, runIds) : [];
    const conflicts = buildProjection({
      commits: tagged, runAttributionRows, slug: message.project,
      displayName: message.displayName, renumberMap: message.renumberMap,
      foreignCommitHashes: message.foreignCommitHashes,
    }).filter(entry => entry.flags.includes('projection-conflict'));
    const entries = [...mergeCompletionLogSpine(logEntries, localEntries), ...conflicts]
      .sort((a, b) => {
        const bt = Date.parse(b?.date || b?.completedAt || b?.createdAt || '') || 0;
        const at = Date.parse(a?.date || a?.completedAt || a?.createdAt || '') || 0;
        if (bt !== at) return bt - at;
        return String(b?.number ?? '').localeCompare(String(a?.number ?? ''));
      });
    // The snapshot above is assembled from the row cache alone, and .filter(Boolean)
    // drops any entry cached as null. A row projected while it was still in flight is
    // legitimately cached as null — it had no completion yet — but nothing re-derives it
    // once it finishes, so it stays filtered out of every later snapshot, invisibly.
    //
    // Observed on BLC 2026-07-26: a pass at 02:24:20 cached rows 34-38 while #1022 and
    // #1023 were 'waiting' and #1025 was mid-run. #1022 did not finish until 04:27 —
    // two hours later. All five shipped real commits (#1022 alone was 10 files,
    // +24,528/-29) and none appeared in Completions, while #1030, which happened to be
    // derived after it completed, rendered fine.
    //
    // Detect it rather than silently dropping: a cache entry older than its row's own
    // updated_at is stale, and a terminal row with no cache entry was never derived.
    // Both are returned so the runtime can re-enqueue them. This deliberately does NOT
    // alter the snapshot's contents — removing a stale-but-populated entry would make
    // the view worse before the re-derive lands.
    const staleRowIds = findStaleProjectionRows(
      db,
      message.project,
      message.algorithmVersion || COMPLETION_PROJECTION_ALGORITHM_VERSION,
    );

    const head = (await runGit(message.projectPath, ['rev-parse', 'HEAD'], message.gitTimeoutMs || 15_000, Date.now() + (message.deadlineMs || 120_000))).trim();
    const payload = {
      schema: 10,
      slug: message.project,
      head,
      builtAt: new Date().toISOString(),
      count: entries.length,
      commits: facts,
      entries,
      incrementalProjection: {
        algorithmVersion: message.algorithmVersion || COMPLETION_PROJECTION_ALGORITHM_VERSION,
        source: 'queue.db+completion-log',
        localEntryCount: localEntries.length,
        logEntryCount: logEntries.length,
        mergePolicy: 'log-spine/local-identity-overlay/local-collision-orphan',
      },
    };
    const bytes = `${JSON.stringify(payload)}\n`;
    if (message.deferCacheWrite) {
      // Registrations must publish their markdown through the canonical tracked
      // file funnel before their serving snapshot becomes visible. The runtime
      // owns that publication because this worker must remain read-only with
      // respect to the registered checkout.
      return {
        count: entries.length,
        bytes: Buffer.byteLength(bytes),
        head,
        staleRowIds,
        registrationEntries,
        payload,
      };
    }
    await writeSnapshotCache(message.cachePath, bytes);
    return { count: entries.length, bytes: Buffer.byteLength(bytes), head, staleRowIds };
  } finally {
    db.close();
  }
}

async function writeSnapshotCache(cachePath, bytes) {
  await mkdir(dirname(cachePath), { recursive: true });
  const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  let promoted = false;
  try {
    await writeFile(tempPath, bytes, 'utf8');
    await renameProjectionSnapshot(tempPath, cachePath);
    promoted = true;
  } finally {
    if (!promoted) await unlink(tempPath).catch(() => {});
  }
}

async function reindex(message) {
  const db = await openDb(message.dbPath, { readonly: false });
  try {
    ensureCompletionProjectionIncrementalSchema(db);
    return refreshProjectionReverseIndexes(db, message.project);
  } finally {
    db.close();
  }
}

parentPort?.on('message', async message => {
  const jobId = message?.jobId;
  try {
    if (message?.op === 'derive') {
      parentPort.postMessage({ jobId, ok: true, result: await derive(message) });
      return;
    }
    if (message?.op === 'snapshot') {
      parentPort.postMessage({ jobId, ok: true, result: await writeSnapshot(message) });
      return;
    }
    if (message?.op === 'write-snapshot-cache') {
      await writeSnapshotCache(message.cachePath, String(message.bytes || ''));
      parentPort.postMessage({ jobId, ok: true, result: { bytes: Buffer.byteLength(String(message.bytes || '')) } });
      return;
    }
    if (message?.op === 'reindex') {
      parentPort.postMessage({ jobId, ok: true, result: await reindex(message) });
      return;
    }
    throw new Error(`unknown completion projection delta worker op: ${message?.op || 'missing'}`);
  } catch (error) {
    parentPort?.postMessage({
      jobId,
      ok: false,
      error: { message: String(error?.message || error), stack: error?.stack || null },
    });
  }
});

// Test-only surface. The git argv chunking here is the fix for the `spawn
// ENAMETOOLONG` failure that broke the orbit project's projection on every
// pass, and it has to be exercised against a real repository rather than
// asserted on by shape.
export const __deltaWorkerTest = {
  inspectGit,
  resolvableHashes,
  chunkHashes,
  HASHES_PER_GIT_CALL,
};

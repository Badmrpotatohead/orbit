import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  COMPLETION_PROJECTION_ALGORITHM_VERSION,
  CompletionProjectionDeltaController,
  applyProjectionRowsChunked,
  canonicalProjectionInputHash,
  collectProjectionCandidates,
  ensureCompletionProjectionIncrementalSchema,
  refreshProjectionReverseIndexes,
  upsertProjectionRowCache,
} from '../src/completion-projection-incremental.js';
import { createCompletionProjectionDeltaRuntime } from '../src/completion-projection-delta-runtime.js';
import { buildProjection, fetchGitCommitsAsync } from '../src/completion-projection.js';
import { startWatcher } from '../src/watcher.js';
import { createBackgroundWorkPressureGovernor } from '../src/background-work-pressure-governor.js';

test('delta controller coalesces a synchronous invalidation burst into one derive pass', async () => {
  const batches = [];
  const controller = new CompletionProjectionDeltaController({
    coalesceDelayMs: 10,
    derive: async batch => {
      batches.push(batch);
      return { rows: [] };
    },
    currentInputHash: async () => null,
    apply: async () => {},
  });

  controller.invalidate({ project: 'orbit', rowIds: [1], reason: 'first' });
  controller.invalidate({ project: 'orbit', rowIds: [2], reason: 'second' });
  controller.invalidate({ project: 'orbit', rowIds: [1, 3], reason: 'third' });
  await controller.whenIdle();

  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].rowIds, [1, 2, 3]);
});

test('idle pressure-deferred projection uses one deadline timer and bounded admission attempts', async () => {
  const sampledAt = 'stable-pressure-sample';
  const pressure = {
    sampledAt,
    responsiveness: {
      status: 'critical', averageMs: 120, maxMs: 800, averageBudgetMs: 50, maxBudgetMs: 200,
    },
  };
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    entrySamples: 1,
    maxDeferralMs: 80,
  });
  let admissionAttempts = 0;
  let derivePasses = 0;
  const controller = new CompletionProjectionDeltaController({
    coalesceDelayMs: 0,
    admit: pending => {
      admissionAttempts += 1;
      return governor.decide({ project: pending.project, kind: 'completion-projection', workId: 'projection-delta' });
    },
    derive: async () => { derivePasses += 1; return { rows: [] }; },
    currentInputHash: async () => null,
    apply: async () => {},
  });

  controller.invalidate({ project: 'orbit', rowIds: [1], reason: 'pressure-fixture' });
  const first = controller.diagnostics();
  assert.equal(admissionAttempts, 1);
  assert.equal(derivePasses, 0);
  assert.equal(first.pressureDeferred, true);
  assert.ok(first.admissionWakeAtMs - Date.now() <= 80);
  assert.ok(first.admissionWakeAtMs - Date.now() > 0);

  controller.invalidate({ project: 'orbit', rowIds: [1, 2], reason: 'duplicate-caller' });
  controller.invalidate({ project: 'orbit', rowIds: [2], reason: 'duplicate-caller' });
  assert.equal(controller.diagnostics().admissionWakeAtMs, first.admissionWakeAtMs, 'duplicate callers do not reset the timer');
  assert.equal(admissionAttempts, 1, 'pending duplicates do not create a retry loop');
  assert.equal(derivePasses, 0, 'duplicate pressure observations do no work');

  await controller.whenIdle();
  assert.equal(admissionAttempts, 2, 'one deadline wake performs the sole bounded retry');
  assert.equal(derivePasses, 1);
  assert.equal(governor.snapshot().counters.forcedByTime, 1);
});

async function memoryDb() {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      model TEXT,
      metadata TEXT,
      report_summary TEXT,
      report_status TEXT,
      content TEXT,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT,
      expected_outcome TEXT,
      outcome_paths TEXT,
      error TEXT,
      terminal_reason TEXT,
      apollo_autopsy TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      has_verified_owned_task_commit INTEGER,
      sandbox_session_id TEXT
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL,
      is_task_commit INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE prompt_run_ledger (
      id INTEGER PRIMARY KEY,
      queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      prompt_number TEXT,
      attributed_commit TEXT
    );
    CREATE TABLE completion_registrations (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_label TEXT NOT NULL,
      queue_row_id INTEGER,
      commit_hash TEXT
    );
  `);
  ensureCompletionProjectionIncrementalSchema(db);
  return db;
}

function reverseIndexSnapshot(db, project) {
  return JSON.stringify({
    promptRows: db.prepare(`SELECT * FROM completion_projection_prompt_rows WHERE project=? ORDER BY prompt_identifier,row_id,source`).all(project),
    commitRows: db.prepare(`SELECT * FROM completion_projection_commit_rows WHERE project=? ORDER BY commit_hash,row_id,source`).all(project),
  });
}

test('parity input hashing is canonical, null-preserving, and independent of HEAD', () => {
  const row = {
    id: 7,
    prompt_number: '5771',
    status: 'completed',
    metadata: '{"b":2,"a":1}',
    report_summary: null,
  };
  const a = canonicalProjectionInputHash(row, ['BBB', 'aaa'], {
    algorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
    head: 'old-head-must-be-ignored',
  });
  const b = canonicalProjectionInputHash(
    { report_summary: null, metadata: '{"a":1,"b":2}', status: 'completed', prompt_number: '5771', id: 7 },
    ['aaa', 'bbb', 'aaa'],
    {
      algorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
      head: 'new-head-must-be-ignored',
    },
  );
  assert.equal(a, b);
  assert.notEqual(a, canonicalProjectionInputHash({ ...row, report_summary: '' }, ['aaa', 'bbb']));
});

test('5,000-row fixture invalidates and re-derives only the changed row', async () => {
  const derived = [];
  const applied = [];
  const controller = new CompletionProjectionDeltaController({
    derive: async batch => {
      derived.push(...batch.rowIds);
      return {
        rows: batch.rowIds.map(rowId => ({ rowId, inputHash: `h${rowId}`, output: { rowId } })),
        telemetry: { uniqueCommitsInspected: 0, gitCallCount: 0 },
      };
    },
    currentInputHash: async rowId => `h${rowId}`,
    apply: async rows => applied.push(...rows.map(row => row.rowId)),
  });
  controller.invalidate({ project: 'orbit', rowIds: [4127], reason: 'row-update' });
  await controller.whenIdle();
  assert.deepEqual(derived, [4127]);
  assert.deepEqual(applied, [4127]);
  assert.equal(controller.telemetry.at(-1).rowsRederived, 1);
});

test('race: stale worker result is discarded, re-enqueued, and the follow-up wins', async () => {
  let version = 1;
  let releaseFirst;
  let markFirstStarted;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const applied = [];
  let calls = 0;
  const controller = new CompletionProjectionDeltaController({
    derive: async batch => {
      calls += 1;
      const captured = version;
      if (calls === 1) {
        markFirstStarted();
        await firstGate;
      }
      return { rows: batch.rowIds.map(rowId => ({ rowId, inputHash: `v${captured}`, output: captured })) };
    },
    currentInputHash: async () => `v${version}`,
    apply: async rows => applied.push(...rows.map(row => row.output)),
  });
  controller.invalidate({ project: 'orbit', rowIds: [9], reason: 'row-update' });
  const idle = controller.whenIdle();
  await firstStarted;
  version = 2;
  controller.invalidate({ project: 'orbit', rowIds: [9], reason: 'row-update-during-pass' });
  releaseFirst();
  await idle;
  assert.deepEqual(applied, [2]);
  assert.equal(controller.telemetry.reduce((n, pass) => n + pass.staleResultsDiscarded, 0), 1);
  assert.equal(calls, 2);
});

test('worker failure applies nothing, retains pending invalidations, and retry succeeds', async () => {
  let calls = 0;
  const applied = [];
  const controller = new CompletionProjectionDeltaController({
    derive: async batch => {
      calls += 1;
      if (calls === 1) throw new Error('worker exited');
      return { rows: batch.rowIds.map(rowId => ({ rowId, inputHash: 'ok', output: rowId })) };
    },
    currentInputHash: async () => 'ok',
    apply: async rows => applied.push(...rows.map(row => row.rowId)),
    retryDelayMs: 0,
  });
  controller.invalidate({ project: 'orbit', rowIds: [12], reason: 'row-update' });
  await controller.whenIdle();
  assert.equal(calls, 2);
  assert.deepEqual(applied, [12]);
  assert.equal(controller.telemetry[0].applied, false);
});

test('authoritative reverse indexes precede additive commit-message candidates', async t => {
  const db = await memoryDb();
  t.after(() => db.close());
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status) VALUES (1,'orbit','5771','completed'),(2,'orbit','5771a','failed')`).run();
  db.prepare(`INSERT INTO prompt_commit_ownership (id, project, commit_hash, queue_row_id) VALUES (1,'orbit','abc1234',1)`).run();
  db.prepare(`INSERT INTO prompt_run_ledger (id, queue_row_id, project, prompt_number, attributed_commit) VALUES (1,2,'orbit','5771a','def5678')`).run();
  refreshProjectionReverseIndexes(db, 'orbit');
  const before = reverseIndexSnapshot(db, 'orbit');

  const candidates = collectProjectionCandidates(db, {
    project: 'orbit',
    commits: [
      { hash: 'abc1234', message: 'not parseable' },
      { hash: 'ffff999', message: '[Orbit] Prompt #5771a — additive message candidate' },
      { hash: '0000111', message: 'unknown commit' },
    ],
  });
  assert.deepEqual(candidates.rowIds, [1, 2]);
  assert.deepEqual(candidates.unknownCommitHashes, ['0000111']);
  assert.equal(candidates.sources.abc1234, 'authoritative');
  assert.equal(candidates.sources.ffff999, 'message-additive');
  assert.equal(reverseIndexSnapshot(db, 'orbit'), before, 'scoped candidate refresh must leave the complete reverse-index snapshot byte-identical');
});

test('candidate collection leaves reverse-index rows outside the requested set untouched', async t => {
  const db = await memoryDb();
  t.after(() => db.close());
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status) VALUES (1,'orbit','6192','completed'),(2,'orbit','unrelated','completed')`).run();
  db.prepare(`INSERT INTO prompt_commit_ownership (id, project, commit_hash, queue_row_id) VALUES (1,'orbit','abc1234',1)`).run();
  db.prepare(`INSERT INTO completion_projection_prompt_rows (project,prompt_identifier,row_id,source) VALUES ('orbit','unrelated-sentinel',2,'sentinel')`).run();
  db.prepare(`INSERT INTO completion_projection_commit_rows (project,commit_hash,row_id,source) VALUES ('orbit','2222222',2,'sentinel')`).run();

  const candidates = collectProjectionCandidates(db, {
    project: 'orbit',
    commits: [{ hash: 'abc1234', message: '[Orbit] Prompt #6192 — requested row' }],
  });

  assert.deepEqual(candidates.rowIds, [1]);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM completion_projection_prompt_rows WHERE project='orbit' AND row_id=2 AND source='sentinel'`).get().n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM completion_projection_commit_rows WHERE project='orbit' AND row_id=2 AND source='sentinel'`).get().n, 1);

  db.prepare(`UPDATE prompt_commit_ownership SET commit_hash='def5678' WHERE queue_row_id=1`).run();
  const stale = collectProjectionCandidates(db, {
    project: 'orbit',
    commits: [{ hash: 'abc1234', message: 'old mapping without a prompt identifier' }],
  });
  assert.deepEqual(stale.rowIds, []);
  assert.deepEqual(stale.unknownCommitHashes, ['abc1234']);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM completion_projection_commit_rows WHERE project='orbit' AND row_id=1 AND commit_hash='abc1234'`).get().n, 0);
  assert.deepEqual(collectProjectionCandidates(db, {
    project: 'orbit',
    commits: [{ hash: 'def5678', message: 'new mapping without a prompt identifier' }],
  }).rowIds, [1]);
});

test('row cache apply and deletion are transactional and versioned', async t => {
  const db = await memoryDb();
  t.after(() => db.close());
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status) VALUES (1,'orbit','5771','completed')`).run();
  const record = upsertProjectionRowCache(db, {
    project: 'orbit',
    rowId: 1,
    inputHash: 'input',
    output: { number: '5771', status: 'completed' },
  });
  assert.equal(record.algorithmVersion, COMPLETION_PROJECTION_ALGORITHM_VERSION);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM completion_projection_row_cache').get().n, 1);
  db.prepare('DELETE FROM prompts WHERE id=1').run();
  const removed = upsertProjectionRowCache(db, { project: 'orbit', rowId: 1, deleted: true });
  assert.equal(removed.deleted, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM completion_projection_row_cache').get().n, 0);
});

test('5,000-row delta application yields between chunks and keeps every chunk under 50ms', async t => {
  const db = await memoryDb();
  t.after(() => db.close());
  const rows = Array.from({ length: 5_000 }, (_, index) => ({
    rowId: index + 1,
    inputHash: `input-${index + 1}`,
    output: { number: String(index + 1), status: 'completed' },
  }));
  const result = await applyProjectionRowsChunked(db, 'orbit', rows, { chunkSize: 25 });
  assert.equal(result.applied, 5_000);
  assert.ok(result.maxChunkMs < 50, `largest main-thread apply chunk was ${result.maxChunkMs.toFixed(2)}ms`);
});

test('no-op source exclusions do not schedule a second pass', async () => {
  let calls = 0;
  const controller = new CompletionProjectionDeltaController({
    derive: async batch => {
      calls += 1;
      return { rows: batch.rowIds.map(rowId => ({ rowId, inputHash: 'same', output: rowId })) };
    },
    currentInputHash: async () => 'same',
    apply: async () => {},
  });
  controller.invalidate({ project: 'orbit', rowIds: [1], reason: 'row-update' });
  await controller.whenIdle();
  const accepted = controller.invalidate({
    project: 'orbit',
    rowIds: [1],
    reason: 'projection-output-write',
    source: 'completion-projection',
  });
  await controller.whenIdle();
  assert.equal(accepted, false);
  assert.equal(calls, 1);
});

test('worker full audit matches the frozen full-rebuild projection without materializing markdown', async t => {
  const root = mkdtempSync(join(process.cwd(), '.tmp-projection-5771-'));
  let db = null;
  let runtime = null;
  let watcher = null;
  t.after(async () => {
    await watcher?.close();
    await runtime?.close();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = args => sanitizedGit(repo, args);
  git(['init']);
  git(['config', 'user.email', 'projection@example.test']);
  git(['config', 'user.name', 'Projection Fixture']);
  git(['config', 'commit.gpgSign', 'false']);
  execFileSync(process.execPath, ['-e', "require('fs').writeFileSync(process.argv[1], 'fixture\\n')", join(repo, 'feature.txt')]);
  git(['add', 'feature.txt']);
  git(['commit', '--no-verify', '-m', '[Orbit] Prompt #5771 — frozen parity fixture']);
  const head = git(['rev-parse', 'HEAD']);
  mkdirSync(join(repo, 'context'), { recursive: true });
  const watcherInvalidations = [];
  watcher = await startWatcher({
    orbit: { path: repo, completion_log: 'COMPLETION_LOG.md', context_dir: 'context' },
  }, (slug, details) => watcherInvalidations.push({ slug, details }));
  await Promise.race([
    new Promise(resolve => watcher.once('ready', resolve)),
    new Promise(resolve => setTimeout(resolve, 500)),
  ]);

  const { default: Database } = await import('better-sqlite3');
  const dbPath = join(root, 'queue.db');
  db = new Database(dbPath);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT, status TEXT,
      verdict TEXT, verdict_source TEXT, model TEXT, metadata TEXT, report_summary TEXT,
      report_status TEXT, content TEXT, started_at TEXT, completed_at TEXT, updated_at TEXT,
      expected_outcome TEXT, outcome_paths TEXT, error TEXT, terminal_reason TEXT,
      apollo_autopsy TEXT, reported_commit_hash TEXT, commit_verified_hash TEXT,
      has_verified_owned_task_commit INTEGER, sandbox_session_id TEXT
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, commit_hash TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL, is_task_commit INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE prompt_run_ledger (
      id INTEGER PRIMARY KEY, queue_row_id INTEGER NOT NULL, project TEXT NOT NULL,
      prompt_number TEXT, attributed_commit TEXT
    );
    CREATE TABLE completion_registrations (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_label TEXT NOT NULL,
      queue_row_id INTEGER, commit_hash TEXT
    );
  `);
  db.prepare(`
    INSERT INTO prompts (
      id,project,prompt_number,status,model,content,completed_at,updated_at,
      expected_outcome,reported_commit_hash,commit_verified_hash,
      has_verified_owned_task_commit
    ) VALUES (1,'orbit','5771','completed','codex','fixture prompt',
      '2026-07-23T12:00:00Z','2026-07-23T12:00:00Z','commit',?,?,1)
  `).run(head, head);
  db.prepare(`
    INSERT INTO prompt_commit_ownership
      (id,project,commit_hash,queue_row_id,is_task_commit)
    VALUES (1,'orbit',?,1,1)
  `).run(head);
  ensureCompletionProjectionIncrementalSchema(db);
  db.prepare(`
    INSERT INTO completion_projection_state
      (project,active_generation,audit_epoch,algorithm_version,maintenance_required,pending_generation)
    VALUES ('orbit',0,0,?,0,1)
  `).run(COMPLETION_PROJECTION_ALGORITHM_VERSION);
  db.prepare(`
    INSERT INTO completion_projection_pending(project,kind,value,generation,reason)
    VALUES ('orbit','audit','full',1,'crash-recovery-fixture')
  `).run();

  const cachePath = join(root, 'projection.json');
  runtime = createCompletionProjectionDeltaRuntime({
    dbPath,
    getDb: () => db,
    getProject: () => ({ path: repo, completion_log: 'COMPLETION_LOG.md' }),
    cachePathForProject: () => cachePath,
    log: () => {},
    workerTimeoutMs: 30_000,
    passDeadlineMs: 30_000,
  });
  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`runtime did not settle: ${JSON.stringify(runtime.diagnostics())}`)),
      30_000,
    );
    timeoutHandle.unref?.();
  });
  await Promise.race([
    runtime.whenIdle(),
    timeoutPromise,
  ]);
  clearTimeout(timeoutHandle);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(watcherInvalidations, [], 'projection must not touch the watched project tree');
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM completion_projection_pending WHERE project=?').get('orbit').n,
    0,
    'recovered invalidation is removed only after the complete snapshot is published',
  );

  const actualPayload = JSON.parse(readFileSync(cachePath, 'utf8'));
  const commits = await fetchGitCommitsAsync(repo, { limit: 500 });
  const promptRows = db.prepare('SELECT * FROM prompts WHERE project=?').all('orbit');
  const expectedEntries = buildProjection({ commits, promptRows, slug: 'orbit' });
  assert.deepEqual(actualPayload.entries, expectedEntries);

  assert.equal(existsSync(join(repo, 'COMPLETION_LOG.md')), false);
  assert.equal(existsSync(join(repo, 'COMPLETION_LOG.archive.md')), false);
});

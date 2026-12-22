import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { getProjectionForReadAsync, projectionCachePath } from '../src/completion-projection-cache.js';
import { createCompletionProjectionDeltaRuntime } from '../src/completion-projection-delta-runtime.js';
import {
  COMPLETION_PROJECTION_ALGORITHM_VERSION,
  ensureCompletionProjectionIncrementalSchema,
} from '../src/completion-projection-incremental.js';
import { toViewEntry } from '../src/completion-projection.js';

function createSchema(db) {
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
  ensureCompletionProjectionIncrementalSchema(db);
}

test('production projection runtime is read-only toward tracked project files and Git', async t => {
  const root = mkdtempSync(join(process.cwd(), '.tmp-projection-read-only-5861-'));
  const repo = join(root, 'repo');
  const baseDir = join(root, 'orbit-home');
  mkdirSync(repo, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  const git = args => sanitizedGit(repo, args);

  git(['init']);
  git(['config', 'user.email', 'projection-read-only@example.test']);
  git(['config', 'user.name', 'Projection Read Only Fixture']);
  git(['config', 'commit.gpgSign', 'false']);

  const mainPath = join(repo, 'COMPLETION_LOG.md');
  const archivePath = join(repo, 'COMPLETION_LOG.archive.md');
  const unrelatedPath = join(repo, 'unrelated-work.txt');
  writeFileSync(mainPath, '# Completion Log — Fixture\ntracked main bytes\n', 'utf8');
  writeFileSync(archivePath, '# Completion Archive — Fixture\ntracked archive bytes\n', 'utf8');
  writeFileSync(unrelatedPath, 'committed baseline\n', 'utf8');
  writeFileSync(join(repo, 'feature.txt'), 'projection outcome\n', 'utf8');
  git(['add', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md', 'unrelated-work.txt', 'feature.txt']);
  git(['commit', '--no-verify', '-m', '[Orbit] Prompt #5861 — projection read-only fixture']);
  const outcomeCommit = git(['rev-parse', 'HEAD']);

  writeFileSync(unrelatedPath, 'unrelated dirty bytes must survive\n', 'utf8');
  const mainBytes = readFileSync(mainPath);
  const archiveBytes = readFileSync(archivePath);
  const unrelatedBytes = readFileSync(unrelatedPath);
  const initialDirty = git(['status', '--porcelain=v1']);

  const pushMarker = join(root, 'projection-push-attempted');
  const hookPath = join(repo, '.git', 'hooks', 'pre-push');
  writeFileSync(hookPath, `#!/bin/sh\nprintf attempted > "${pushMarker.replace(/\\/g, '/')}"\nexit 1\n`, 'utf8');

  const { default: Database } = await import('better-sqlite3');
  const dbPath = join(root, 'queue.db');
  const db = new Database(dbPath);
  createSchema(db);
  db.prepare(`
    INSERT INTO prompts (
      id,project,prompt_number,status,model,content,report_summary,completed_at,updated_at,
      expected_outcome,reported_commit_hash,commit_verified_hash,has_verified_owned_task_commit
    ) VALUES (
      1,'orbit','5861','completed','codex',
      '[Orbit] Prompt #5861 — Retire background completion projection Git writes',
      'Projection outcome remains visible without tracked markdown writes.',
      '2026-07-25T12:00:00Z','2026-07-25T12:00:00Z','commit',?,?,1
    )
  `).run(outcomeCommit, outcomeCommit);
  db.prepare(`
    INSERT INTO prompt_commit_ownership
      (id,project,commit_hash,queue_row_id,is_task_commit)
    VALUES (1,'orbit',?,1,1)
  `).run(outcomeCommit);

  const cachePath = projectionCachePath('orbit', baseDir);
  let runtime = createCompletionProjectionDeltaRuntime({
    dbPath,
    getDb: () => db,
    getProject: () => ({ path: repo, completion_log: 'COMPLETION_LOG.md' }),
    cachePathForProject: () => cachePath,
    log: () => {},
    workerTimeoutMs: 30_000,
    passDeadlineMs: 30_000,
  });
  t.after(async () => {
    await runtime?.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function trigger(descriptor) {
    assert.equal(runtime.invalidate({ project: 'orbit', fullAudit: true, ...descriptor }), true);
    await runtime.whenIdle();
    assert.deepEqual(readFileSync(mainPath), mainBytes);
    assert.deepEqual(readFileSync(archivePath), archiveBytes);
    assert.deepEqual(readFileSync(unrelatedPath), unrelatedBytes);
    assert.equal(git(['status', '--porcelain=v1']), initialDirty);
    assert.equal(existsSync(pushMarker), false);
  }

  await trigger({ reason: 'completion', source: 'queue-finalization', rowIds: [1] });
  await trigger({ reason: 'pull-complete', source: 'git-pull', commitHashes: [outcomeCommit] });

  writeFileSync(join(repo, 'head-change.txt'), 'external head change\n', 'utf8');
  git(['add', '--', 'head-change.txt']);
  git(['commit', '--no-verify', '-m', '[PROMPT #5861] External HEAD trigger fixture']);
  const externalHead = git(['rev-parse', 'HEAD']);
  const dirtyAfterHead = git(['status', '--porcelain=v1']);
  assert.equal(dirtyAfterHead, initialDirty);
  await trigger({
    reason: 'external-head-poll',
    source: 'head-poller',
    commitHashes: [externalHead],
    baseHead: outcomeCommit,
    head: externalHead,
    historyMovement: 'head-observed',
  });

  const headBeforeReconciliation = git(['rev-parse', 'HEAD']);
  await trigger({ reason: 'repeated-reconciliation-1', source: 'manual-reconciliation' });
  await trigger({ reason: 'repeated-reconciliation-2', source: 'manual-reconciliation' });
  assert.equal(git(['rev-parse', 'HEAD']), headBeforeReconciliation);

  assert.equal(runtime.manualFullAudit('orbit', 'manual-projection-refresh'), true);
  await runtime.whenIdle();
  assert.equal(git(['rev-parse', 'HEAD']), headBeforeReconciliation);
  assert.deepEqual(readFileSync(mainPath), mainBytes);
  assert.deepEqual(readFileSync(archivePath), archiveBytes);
  assert.deepEqual(readFileSync(unrelatedPath), unrelatedBytes);

  await runtime.close();
  runtime = null;
  db.prepare(`
    UPDATE completion_projection_state
       SET pending_generation=pending_generation+1
     WHERE project='orbit'
  `).run();
  const restartGeneration = Number(db.prepare(`
    SELECT pending_generation FROM completion_projection_state WHERE project='orbit'
  `).get().pending_generation);
  db.prepare(`
    INSERT INTO completion_projection_pending(project,kind,value,generation,reason)
    VALUES ('orbit','row','1',?,'restart-recovery')
  `).run(restartGeneration);
  runtime = createCompletionProjectionDeltaRuntime({
    dbPath,
    getDb: () => db,
    getProject: () => ({ path: repo, completion_log: 'COMPLETION_LOG.md' }),
    cachePathForProject: () => cachePath,
    log: () => {},
    workerTimeoutMs: 30_000,
    passDeadlineMs: 30_000,
  });
  await runtime.whenIdle();

  const cachedRows = db.prepare(`
    SELECT output_json FROM completion_projection_row_cache
     WHERE project='orbit' AND row_id=1
  `).all();
  assert.equal(cachedRows.length, 1);
  assert.equal(JSON.parse(cachedRows[0].output_json).number, '5861');

  const readProjection = await getProjectionForReadAsync('orbit', {
    pauseRebuild: true,
    baseDir,
  });
  const projectedOutcome = readProjection.entries.find(entry => entry.number === '5861');
  assert.ok(projectedOutcome);
  assert.equal(projectedOutcome.status, 'completed');
  assert.equal(toViewEntry(projectedOutcome).number, '5861');

  assert.equal(git(['rev-parse', 'HEAD']), headBeforeReconciliation);
  assert.deepEqual(readFileSync(mainPath), mainBytes);
  assert.deepEqual(readFileSync(archivePath), archiveBytes);
  assert.deepEqual(readFileSync(unrelatedPath), unrelatedBytes);
  assert.equal(git(['status', '--porcelain=v1']), initialDirty);
  assert.equal(existsSync(pushMarker), false);
  assert.doesNotMatch(git(['log', '--format=%s']), /projection-reconcile/i);
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM completion_projection_pending WHERE project=?').get('orbit').n,
    0,
  );
  assert.equal(
    Number(db.prepare(`
      SELECT algorithm_version FROM completion_projection_state WHERE project='orbit'
    `).get().algorithm_version),
    COMPLETION_PROJECTION_ALGORITHM_VERSION,
  );
});

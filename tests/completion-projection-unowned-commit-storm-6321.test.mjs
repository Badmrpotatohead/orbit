import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { git as sanitizedGit } from './helpers/git.mjs';
import { createCompletionProjectionDeltaRuntime } from '../src/completion-projection-delta-runtime.js';
import {
  COMPLETION_PROJECTION_ALGORITHM_VERSION,
  ensureCompletionProjectionIncrementalSchema,
  shouldRunCompletionProjectionVersionAudit,
} from '../src/completion-projection-incremental.js';

test('current durable projection state keeps a scoped HEAD move bounded when the serving snapshot is stale', () => {
  assert.equal(shouldRunCompletionProjectionVersionAudit({
    cachedAlgorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
    persistedAlgorithmVersion: 0,
    hasScopedWork: true,
  }), false);
  assert.equal(shouldRunCompletionProjectionVersionAudit({
    cachedAlgorithmVersion: 0,
    persistedAlgorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
    hasScopedWork: true,
  }), false);
  assert.equal(shouldRunCompletionProjectionVersionAudit({
    cachedAlgorithmVersion: 0,
    persistedAlgorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
    hasScopedWork: false,
  }), true);
});

test('5,000-row history does not full-audit for a valid commit with no queue row', async t => {
  const root = mkdtempSync(join(process.cwd(), '.tmp-projection-unowned-6321-'));
  const repo = join(root, 'repo');
  const dbPath = join(root, 'queue.db');
  const cachePath = join(root, 'projection.json');
  let db;
  let runtime;

  t.after(async () => {
    await runtime?.close();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(repo, { recursive: true });
  const git = args => sanitizedGit(repo, args);
  git(['init']);
  git(['config', 'user.email', 'projection@example.test']);
  git(['config', 'user.name', 'Projection Fixture']);
  git(['config', 'commit.gpgSign', 'false']);
  execFileSync(process.execPath, [
    '-e',
    "require('node:fs').writeFileSync(process.argv[1], 'fixture\\n')",
    join(repo, 'fixture.txt'),
  ]);
  git(['add', 'fixture.txt']);
  git(['commit', '--no-verify', '-m', '[Orbit] Prompt #6321 — unowned commit stress fixture']);
  const head = git(['rev-parse', 'HEAD']);

  const { default: Database } = await import('better-sqlite3');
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
  ensureCompletionProjectionIncrementalSchema(db);

  const insertPrompt = db.prepare(`
    INSERT INTO prompts (id,project,prompt_number,status,model,content,completed_at,updated_at)
    VALUES (?,'orbit',?,'completed','codex','stress fixture',NULL,NULL)
  `);
  const seedCache = db.prepare(`
    INSERT INTO completion_projection_row_cache
      (project,row_id,algorithm_version,input_hash,output_hash,output_json,derived_at,generation)
    VALUES ('orbit',?,?,?,?,?,'2026-08-13T00:00:00Z',1)
  `);
  db.transaction(() => {
    for (let id = 1; id <= 5_000; id += 1) {
      insertPrompt.run(id, String(id));
      const output = JSON.stringify({ queueRowId: id, number: String(id), status: 'completed' });
      seedCache.run(id, COMPLETION_PROJECTION_ALGORITHM_VERSION, `seed-input-${id}`, `seed-output-${id}`, output);
    }
  })();
  db.prepare(`
    INSERT INTO completion_projection_state
      (project,active_generation,audit_epoch,algorithm_version,maintenance_required,pending_generation)
    VALUES ('orbit',1,1,?,0,1)
  `).run(COMPLETION_PROJECTION_ALGORITHM_VERSION);
  db.prepare(`
    INSERT INTO completion_projection_pending(project,kind,value,generation,reason)
    VALUES ('orbit','commit',?,1,'bounded-unknown-commit-reconciliation')
  `).run(head);
  db.prepare(`
    INSERT INTO completion_projection_pending(project,kind,value,generation,reason)
    VALUES ('orbit','audit','full',1,'external-head-poll')
  `).run();

  const logs = [];
  runtime = createCompletionProjectionDeltaRuntime({
    dbPath,
    getDb: () => db,
    getProject: project => project === 'orbit' ? { path: repo } : null,
    cachePathForProject: () => cachePath,
    log: message => logs.push(message),
    workerTimeoutMs: 30_000,
    passDeadlineMs: 30_000,
  });

  await Promise.race([
    runtime.whenIdle(),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `unowned-commit stress fixture timed out: ${JSON.stringify({ diagnostics: runtime.diagnostics(), logs })}`,
      )), 30_000);
      timer.unref?.();
    }),
  ]);

  const telemetry = runtime.diagnostics().telemetry;
  assert.equal(telemetry.length, 2, 'one reverse-index retry is allowed; a full-audit pass is not');
  assert.deepEqual(telemetry.map(pass => pass.rowsRederived), [0, 0]);
  assert.ok(telemetry.every(pass => pass.requestedCommits === 1));
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM completion_projection_pending WHERE project=?').get('orbit').n,
    0,
    'bounded reconciliation must drain both the recovered audit marker and its commit request',
  );
  assert.ok(logs.some(line => String(line).includes('downgraded recovered bounded audit')));
  assert.ok(logs.some(line => String(line).includes('bounded-unknown-commit-reconciliation')));
  assert.equal(logs.some(line => String(line).includes('rows=5000')), false);
});

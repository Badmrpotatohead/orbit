import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { DatabaseSync as Database } from 'node:sqlite';

import {
  PUBLICATION_SHADOW_EVENTS,
  _resetSerializationIdentityCacheForTests,
  createPublicationShadowRuntime,
  ensurePublicationShadowSchema,
  resolveRepositorySerializationIdentityAsync,
} from '../src/publication-shadow.js';
import {
  configurePublicationShadowRuntime,
  observeAutoPush,
  observeBoundedPublisher,
  observeNormalPublication,
  observeTerminalProjection,
  resetPublicationShadowRuntimeForTests,
} from '../src/publication-shadow-adapters.js';

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', error: result.error || null };
}

function snapshot({ root, remote, worktree, db, publicationRecord }) {
  return {
    localRefs: git(root, ['show-ref']).stdout,
    remoteRefs: git(remote, ['show-ref']).stdout,
    worktrees: git(root, ['worktree', 'list', '--porcelain']).stdout,
    rootStatus: git(root, ['status', '--porcelain=v1', '--untracked-files=all']).stdout,
    worktreeStatus: git(worktree, ['status', '--porcelain=v1', '--untracked-files=all']).stdout,
    row: db.prepare(`SELECT id, status, verdict, terminal_reason, reported_commit_hash,
      commit_verified_hash, integrated_commit_hash, integration_method,
      integration_push_state, push_confirmed_at, push_ref, retries
      FROM prompts WHERE id = 1`).get(),
    recoveryState: db.prepare('SELECT * FROM settlement_reconciliation_attempts ORDER BY id').all(),
    integrationState: db.prepare('SELECT * FROM run_integration_transactions ORDER BY queue_row_id').all(),
    publicationRecord: readFileSync(publicationRecord, 'utf8'),
  };
}

test('real repositories, linked worktrees, aliases, and SQLite prove additive shadow-only deltas', async () => {
  _resetSerializationIdentityCacheForTests();
  const sandbox = mkdtempSync(join(tmpdir(), 'orbit-shadow-topology-'));
  const remote = join(sandbox, 'remote.git');
  const root = join(sandbox, 'root');
  const linked = join(sandbox, 'linked');
  const alias = join(sandbox, 'alias');
  const dbPath = join(sandbox, 'queue.db');
  let db = null;
  try {
    git(sandbox, ['init', '--bare', remote]);
    git(sandbox, ['init', root]);
    git(root, ['config', 'user.email', 'orbit-shadow@example.invalid']);
    git(root, ['config', 'user.name', 'Orbit Shadow Test']);
    writeFileSync(join(root, 'shared.txt'), 'base\n');
    git(root, ['add', 'shared.txt']);
    git(root, ['commit', '-m', 'base']);
    git(root, ['branch', '-M', 'master']);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-u', 'origin', 'master']);
    git(root, ['worktree', 'add', '-b', 'shadow-linked', linked, 'master']);
    symlinkSync(root, alias, 'junction');

    const candidate = git(root, ['rev-parse', 'HEAD']).stdout.trim();
    db = new Database(dbPath);
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, status TEXT, verdict TEXT, terminal_reason TEXT,
      reported_commit_hash TEXT, commit_verified_hash TEXT, integrated_commit_hash TEXT,
      integration_method TEXT, integration_push_state TEXT, push_confirmed_at TEXT,
      push_ref TEXT, retries INTEGER
    )`);
    db.prepare(`INSERT INTO prompts VALUES (1, 'running', NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, 0)`).run(candidate, candidate);
    db.exec(`
      CREATE TABLE settlement_reconciliation_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, state TEXT, attempt_count INTEGER);
      INSERT INTO settlement_reconciliation_attempts VALUES (1, 1, 'retryable', 2);
      CREATE TABLE run_integration_transactions (queue_row_id INTEGER PRIMARY KEY, state TEXT, push_error TEXT);
      INSERT INTO run_integration_transactions VALUES (1, 'row_recorded', NULL);
    `);
    ensurePublicationShadowSchema(db);
    const publicationDirectory = join(root, '.git', 'orbit-publication');
    const publicationRecord = join(publicationDirectory, 'q1-existing.json');
    mkdirSync(publicationDirectory, { recursive: true });
    writeFileSync(publicationRecord, '{"rowId":1,"state":"retry_pending","attempts":2}\n');

    const [one, two, three] = await Promise.all([
      resolveRepositorySerializationIdentityAsync({ repositoryPath: root }),
      resolveRepositorySerializationIdentityAsync({ repositoryPath: linked }),
      resolveRepositorySerializationIdentityAsync({ repositoryPath: alias }),
    ]);
    assert.equal(one.ok, true);
    assert.equal(two.repositoryIdentity, one.repositoryIdentity);
    assert.equal(three.repositoryIdentity, one.repositoryIdentity);

    const runtime = createPublicationShadowRuntime({ db, enabled: true, processIdentity: 'topology-run' });
    configurePublicationShadowRuntime(runtime);
    const before = snapshot({ root, remote, worktree: linked, db, publicationRecord });
    const common = {
      repositoryPath: root,
      project: 'orbit-primary',
      queueRowId: 1,
      attemptId: 'attempt-1',
      candidateCommit: candidate,
      targetRemote: 'origin',
      targetRef: 'refs/heads/master',
      baselineCommit: candidate,
    };
    const productionResult = Object.freeze({ state: 'existing-production-result' });
    assert.equal(observeNormalPublication({ ...common, sourceSite: 'finalization-publish:publication-requested', eventType: PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED, observationKey: 'topology:requested', productionResult }), productionResult);
    assert.equal(observeBoundedPublisher({ ...common, repositoryPath: linked, project: 'orbit-linked', sourceSite: 'worktree-run-integration:prepared', eventType: PUBLICATION_SHADOW_EVENTS.PREPARED_CANDIDATE, observationKey: 'topology:prepared', payload: { preparedCommit: candidate }, productionResult }), productionResult);
    assert.equal(observeAutoPush({ ...common, repositoryPath: alias, project: 'orbit-alias', sourceSite: 'finalization-publish:push-attempted', eventType: PUBLICATION_SHADOW_EVENTS.PUSH_ATTEMPTED, observationKey: 'topology:push-attempted', productionResult }), productionResult);
    assert.equal(observeAutoPush({ ...common, sourceSite: 'finalization-publish:push-confirmed', eventType: PUBLICATION_SHADOW_EVENTS.PUSH_CONFIRMED, observationKey: 'topology:push-confirmed', payload: { upstreamCommit: candidate }, productionResult }), productionResult);
    assert.equal(observeTerminalProjection({ ...common, sourceSite: 'queue:terminal-projection', eventType: PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED, observationKey: 'topology:terminal', payload: { status: 'running', verdict: null }, productionResult }), productionResult);
    await new Promise(resolveWait => setImmediate(resolveWait));
    const after = snapshot({ root, remote, worktree: linked, db, publicationRecord });

    assert.deepEqual(after, before);
    const diagnostics = runtime.diagnostics();
    assert.equal(diagnostics.aliasRepositories, 1);
    assert.equal(diagnostics.shadowOriginatedGitMutationCalls, 0);
    assert.equal(diagnostics.productionRowWrites, 0);
    assert.equal(diagnostics.productionStateChanged, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM publication_shadow_intents').get().count, 1);
    assert.ok(db.prepare('SELECT COUNT(*) AS count FROM publication_shadow_events').get().count >= 5);
  } finally {
    resetPublicationShadowRuntimeForTests();
    _resetSerializationIdentityCacheForTests();
    db?.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

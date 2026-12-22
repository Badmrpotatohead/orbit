import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  MIGRATION_RELEASE_STATES,
  defaultMigrationCommandRunner,
  normalizeMigrationReleasePolicy,
  readMigrationReleaseGate,
  redactMigrationReleaseText,
  runMigrationReleaseGate,
  verifyMigrationDeployment,
} from '../src/migration-release-gate.js';
import {
  clearRunOwnerProcess,
  defaultRunGit,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { integrateRunCommitTransaction } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';

const ROOT = mkdtempSync(join(tmpdir(), 'orbit-migration-release-6547-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return String(result.stdout || '').trim();
}

function dbFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL,
    metadata TEXT, launch_state TEXT, commit_verified_hash TEXT,
    commit_verified_at TEXT, reported_commit_hash TEXT, terminal_reason TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER
  )`);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (1, 'store', 'finalizing', '{}')").run();
  return db;
}

// Store is the first configured regression case. These are argv contracts,
// never shell strings; production credentials are named, not stored.
function storeProjectConfig(overrides = {}) {
  const base = {
    migrationRelease: {
      enabled: true,
      paths: ['db/migrations/**/*.sql'],
      target: {
        id: 'store-production',
        verify: {
          argv: ['npm', 'run', 'db:migrate:status', '--', '--json'],
          format: 'json',
          targetField: 'target',
          expect: { equals: 'store-production' },
        },
      },
      commands: {
        status: {
          argv: ['npm', 'run', 'db:migrate:status', '--', '--json'],
          format: 'json',
          targetField: 'target',
          appliedField: 'appliedMigrations',
        },
        apply: { argv: ['npm', 'run', 'db:migrate', '--', '{{migration}}'] },
        schemaVerify: { argv: ['npm', 'run', 'db:schema-drift:check'] },
        deploymentVerify: { argv: ['npm', 'run', 'db:deployment:verify'] },
      },
      application: { mode: 'automatic' },
      safety: {
        default: 'reversible',
        rules: [{ glob: 'db/migrations/destructive/*.sql', classification: 'destructive' }],
      },
      credentials: { requiredEnv: ['STORE_DATABASE_URL'] },
      environment: { variables: { NODE_ENV: 'production' } },
    },
  };
  return { ...base, ...overrides, migrationRelease: { ...base.migrationRelease, ...(overrides.migrationRelease || {}) } };
}

function fakeGit(paths) {
  return () => ({ ok: true, status: 0, stdout: `${paths.join('\0')}\0`, stderr: '' });
}

function commandHarness({ target = 'store-production', failPhase = null, initiallyApplied = [] } = {}) {
  const calls = [];
  const applied = new Set(initiallyApplied);
  return {
    calls,
    applied,
    async run({ phase, migration, spec, env }) {
      calls.push({ phase, migration, argv: spec.argv, env });
      if (phase === failPhase) return { ok: false, status: 1, stdout: '', stderr: `failed ${phase}` };
      if (phase === 'target') return { ok: true, status: 0, stdout: JSON.stringify({ target }), stderr: '' };
      if (phase.startsWith('status-')) return { ok: true, status: 0, stdout: JSON.stringify({ target, appliedMigrations: [...applied] }), stderr: '' };
      if (phase === 'apply') applied.add(migration);
      return { ok: true, status: 0, stdout: 'ok', stderr: '' };
    },
  };
}

test('code-only tasks preserve the existing integration flow with or without a policy', async () => {
  for (const projectConfig of [{}, storeProjectConfig()]) {
    const db = dbFixture();
    const result = await runMigrationReleaseGate({
      db, projectRoot: ROOT, queueRowId: 1, project: 'store',
      integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
      projectConfig, runGit: fakeGit(['src/app.js']),
    });
    assert.equal(result.proceed, true);
    assert.equal(readMigrationReleaseGate(db, 1), null);
    db.close();
  }

  const db = dbFixture();
  const migrationLookingChange = await runMigrationReleaseGate({
    db, projectRoot: ROOT, queueRowId: 1, project: 'unconfigured-project',
    integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    projectConfig: {}, runGit: fakeGit(['db/migrations/999_unknown.sql']),
  });
  assert.equal(migrationLookingChange.proceed, true);
  assert.equal(readMigrationReleaseGate(db, 1), null);
  db.close();

  const untouchedDb = dbFixture();
  const deployment = await verifyMigrationDeployment({
    db: untouchedDb, projectRoot: ROOT, queueRowId: 1, projectConfig: {},
  });
  assert.equal(deployment.skipped, true);
  assert.equal(untouchedDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_release_gates'").get(), undefined);
  untouchedDb.close();
});

test('the sanctioned command runner is asynchronous, shell-free, and captures bounded output', async () => {
  const pending = defaultMigrationCommandRunner({
    projectRoot: ROOT,
    spec: { argv: [process.execPath, '-e', 'setTimeout(() => process.stdout.write("ok"), 10)'], cwd: '.', timeoutMs: 1_000 },
    env: { PATH: process.env.PATH },
  });
  assert.equal(typeof pending?.then, 'function');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'ok');
});

test('Store migrations apply deterministically and become safe only after status plus schema verification', async () => {
  const db = dbFixture();
  const commands = commandHarness();
  let releaseOrderEntered = false;
  const result = await runMigrationReleaseGate({
    db, projectRoot: ROOT, queueRowId: 1, project: 'store',
    integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    projectConfig: storeProjectConfig(),
    runGit: fakeGit(['db/migrations/018_second.sql', 'src/app.js', 'db/migrations/017_first.sql']),
    beforeExecution: async () => { releaseOrderEntered = true; },
    runCommand: async input => {
      assert.equal(releaseOrderEntered, true, 'sanctioned commands must run inside deterministic release order');
      return commands.run(input);
    },
    sourceEnv: { PATH: process.env.PATH, STORE_DATABASE_URL: 'postgres://user:secret@db/store' },
  });
  assert.equal(result.state, MIGRATION_RELEASE_STATES.SAFE);
  assert.equal(releaseOrderEntered, true);
  assert.deepEqual(commands.calls.filter(call => call.phase === 'apply').map(call => call.migration), [
    'db/migrations/017_first.sql',
    'db/migrations/018_second.sql',
  ]);
  assert.deepEqual(commands.calls.map(call => call.phase), [
    'target', 'status-before', 'apply', 'apply', 'status-after', 'schema-verify',
  ]);
  assert.equal(readMigrationReleaseGate(db, 1).state, MIGRATION_RELEASE_STATES.SAFE);
  db.close();
});

test('approval policy and destructive classification both hold before any command runs', async () => {
  for (const projectConfig of [
    storeProjectConfig({ migrationRelease: { application: { mode: 'approval' } } }),
    storeProjectConfig(),
  ]) {
    const db = dbFixture();
    const commands = commandHarness();
    const path = projectConfig.migrationRelease.application?.mode === 'approval'
      ? 'db/migrations/017_safe.sql'
      : 'db/migrations/destructive/017_drop.sql';
    const result = await runMigrationReleaseGate({
      db, projectRoot: ROOT, queueRowId: 1, project: 'store',
      integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
      projectConfig, runGit: fakeGit([path]), runCommand: commands.run,
      sourceEnv: { STORE_DATABASE_URL: 'secret' },
    });
    assert.equal(result.releaseState, MIGRATION_RELEASE_STATES.WAITING_APPROVAL);
    assert.equal(result.approvalRequired, true);
    assert.equal(commands.calls.length, 0);
    db.close();
  }
});

test('missing credentials, ambiguous target, apply failure, and schema drift fail closed', async () => {
  const cases = [
    { expected: 'credentials-missing', sourceEnv: {}, harness: commandHarness() },
    { expected: 'target-ambiguous', sourceEnv: { STORE_DATABASE_URL: 'secret' }, harness: commandHarness({ target: 'preview' }) },
    { expected: 'apply-command-failed', sourceEnv: { STORE_DATABASE_URL: 'secret' }, harness: commandHarness({ failPhase: 'apply' }) },
    { expected: 'schema-drift', sourceEnv: { STORE_DATABASE_URL: 'secret' }, harness: commandHarness({ failPhase: 'schema-verify' }) },
  ];
  for (const scenario of cases) {
    const db = dbFixture();
    const result = await runMigrationReleaseGate({
      db, projectRoot: ROOT, queueRowId: 1, project: 'store',
      integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
      projectConfig: storeProjectConfig(), runGit: fakeGit(['db/migrations/017.sql']),
      runCommand: scenario.harness.run, sourceEnv: scenario.sourceEnv,
    });
    assert.equal(result.blocked, true);
    assert.equal(result.failureCode, scenario.expected);
    assert.equal(readMigrationReleaseGate(db, 1).state, MIGRATION_RELEASE_STATES.BLOCKED);
    db.close();
  }
});

test('retry is idempotent and does not reapply a migration recorded before a later failure', async () => {
  const db = dbFixture();
  const first = commandHarness();
  let applyCount = 0;
  const failSecond = async input => {
    if (input.phase === 'apply' && ++applyCount === 2) return { ok: false, status: 1, stdout: '', stderr: 'second failed' };
    return first.run(input);
  };
  const args = {
    db, projectRoot: ROOT, queueRowId: 1, project: 'store',
    integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    projectConfig: storeProjectConfig(),
    runGit: fakeGit(['db/migrations/018.sql', 'db/migrations/017.sql']),
    sourceEnv: { STORE_DATABASE_URL: 'secret' },
  };
  const failed = await runMigrationReleaseGate({ ...args, runCommand: failSecond });
  assert.equal(failed.failureCode, 'apply-command-failed');
  assert.deepEqual(JSON.parse(readMigrationReleaseGate(db, 1).applied_migrations_json), ['db/migrations/017.sql']);

  const retry = commandHarness({ initiallyApplied: ['db/migrations/017.sql'] });
  const safe = await runMigrationReleaseGate({ ...args, runCommand: retry.run });
  assert.equal(safe.state, MIGRATION_RELEASE_STATES.SAFE);
  assert.deepEqual(retry.calls.filter(call => call.phase === 'apply').map(call => call.migration), ['db/migrations/018.sql']);
  db.close();
});

test('secret values are absent from durable evidence, prompt metadata, and redacted text', async () => {
  const db = dbFixture();
  const secret = 'postgres://admin:ultra-secret@prod/store';
  const result = await runMigrationReleaseGate({
    db, projectRoot: ROOT, queueRowId: 1, project: 'store',
    integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    projectConfig: storeProjectConfig(), runGit: fakeGit(['db/migrations/017.sql']),
    sourceEnv: { STORE_DATABASE_URL: secret },
    runCommand: async ({ phase }) => phase === 'target'
      ? { ok: true, stdout: JSON.stringify({ target: 'store-production' }) }
      : { ok: false, stderr: `password=${secret}` },
  });
  assert.equal(result.blocked, true);
  const durable = JSON.stringify(readMigrationReleaseGate(db, 1));
  const prompt = JSON.stringify(db.prepare('SELECT metadata, terminal_reason FROM prompts WHERE id = 1').get());
  assert.doesNotMatch(durable, /ultra-secret/);
  assert.doesNotMatch(prompt, /ultra-secret/);
  assert.equal(redactMigrationReleaseText(`token=${secret}`, [secret]).includes(secret), false);
  db.close();
});

test('one blocked migration row produces one actionable, deduplicated Needs You item', () => {
  const row = {
    id: 1, project: 'store', status: 'finalizing_blocked', prompt_number: 6547,
    created_at: '2026-08-21T12:00:00.000Z', metadata: '{}', run_commit_hash: 'a'.repeat(40),
    terminal_reason: JSON.stringify({
      state: 'FINALIZING_BLOCKED', reason: 'migration_release_gate',
      headline: 'Migration release is waiting for approval.',
      evidence: {
        releaseState: 'waiting_for_approval', migrations: ['db/migrations/017.sql'],
        targetId: 'store-production', safeNextAction: 'Approve the reviewed migration.',
      },
    }),
  };
  const entries = buildNeedsYouEntries({ rows: [row, row] });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].conditionId, 'migration-release-gate');
  assert.equal(entries[0].primaryAction.type, 'approve-migration-release');
});

test('configured deployment verification is separate from successful integration', async () => {
  const db = dbFixture();
  const commands = commandHarness();
  await runMigrationReleaseGate({
    db, projectRoot: ROOT, queueRowId: 1, project: 'store',
    integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    projectConfig: storeProjectConfig(), runGit: fakeGit(['db/migrations/017.sql']),
    runCommand: commands.run, sourceEnv: { STORE_DATABASE_URL: 'secret' },
  });
  const deployment = await verifyMigrationDeployment({
    db, projectRoot: ROOT, queueRowId: 1, projectConfig: storeProjectConfig(),
    sourceEnv: { STORE_DATABASE_URL: 'secret' },
    runCommand: async () => ({ ok: false, status: 1, stderr: 'deployment unhealthy' }),
  });
  assert.equal(deployment.ok, false);
  assert.equal(readMigrationReleaseGate(db, 1).state, MIGRATION_RELEASE_STATES.DEPLOYMENT_FAILED);
  db.close();
});

test('integration cannot advance canonical until Store apply and verification succeed', async () => {
  const repo = mkdtempSync(join(ROOT, 'integration-'));
  mkdirSync(join(repo, 'db', 'migrations'), { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'app.js'), 'base\n');
  git(repo, ['add', '--', 'app.js']);
  git(repo, ['commit', '-m', 'base']);
  const db = dbFixture();
  const baseline = git(repo, ['rev-parse', 'master']).toLowerCase();
  const hook = makeIsolationClaimHook({ slug: 'store', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline });
  hook(db, 1);
  const ownership = getRunLifecycle(db, 1).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, 1, RUN_LIFECYCLE_STATES.RUNNING);
  mkdirSync(join(ownership.worktreePath, 'db', 'migrations'), { recursive: true });
  writeFileSync(join(ownership.worktreePath, 'db', 'migrations', '017_release.sql'), 'select 1;\n');
  writeFileSync(join(ownership.worktreePath, 'app.js'), 'requires migration\n');
  git(ownership.worktreePath, ['add', '--', 'app.js', 'db/migrations/017_release.sql']);
  git(ownership.worktreePath, ['commit', '-m', '[Store] Prompt #6547 — migration fixture']);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 1').run(runCommit);
  clearRunOwnerProcess(db, 1);

  const failedCommands = commandHarness({ failPhase: 'apply' });
  const blocked = await integrateRunCommitTransaction({
    db, projectRoot: repo, queueRowId: 1, promptNumber: 6547,
    projectConfig: storeProjectConfig(), runMigrationCommand: failedCommands.run,
    migrationSourceEnv: { STORE_DATABASE_URL: 'secret' },
  });
  assert.equal(blocked.state, 'release-gated');
  assert.equal(git(repo, ['rev-parse', 'master']).toLowerCase(), baseline);
  assert.equal(db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 1').get().integrated_commit_hash, null);

  const callsBeforeReconcile = failedCommands.calls.length;
  const reconciliation = await integrateRunCommitTransaction({
    db, projectRoot: repo, queueRowId: 1, promptNumber: 6547,
    projectConfig: storeProjectConfig(), runMigrationCommand: failedCommands.run,
    migrationSourceEnv: { STORE_DATABASE_URL: 'secret' }, reconcileOnly: true,
  });
  assert.equal(reconciliation.state, 'still-blocked');
  assert.equal(failedCommands.calls.length, callsBeforeReconcile, 'background reconciliation must not retry release commands');

  const successfulCommands = commandHarness();
  const integrated = await integrateRunCommitTransaction({
    db, projectRoot: repo, queueRowId: 1, promptNumber: 6547,
    projectConfig: storeProjectConfig(), runMigrationCommand: successfulCommands.run,
    migrationSourceEnv: { STORE_DATABASE_URL: 'secret' }, cleanupBranch: false,
  });
  assert.equal(integrated.state, 'integrated');
  assert.equal(git(repo, ['merge-base', '--is-ancestor', runCommit, 'master']), '');
  assert.deepEqual(successfulCommands.calls.map(call => call.phase), [
    'target', 'status-before', 'apply', 'status-after', 'schema-verify',
  ]);
  db.close();
});

test('policy validation rejects shell strings, missing target proof, and unclassified migrations', () => {
  assert.throws(() => normalizeMigrationReleasePolicy({ migrationRelease: { enabled: true } }), /paths/);
  assert.throws(() => normalizeMigrationReleasePolicy({ migrationRelease: {
    ...storeProjectConfig().migrationRelease,
    commands: { ...storeProjectConfig().migrationRelease.commands, apply: 'npm run db:migrate' },
  } }), /argv/);
  assert.throws(() => normalizeMigrationReleasePolicy({ migrationRelease: {
    ...storeProjectConfig().migrationRelease,
    target: { id: 'production', verify: { argv: ['status'], format: 'json' } },
  } }), /positively identify/);
});

test('a present but unusable policy fails closed instead of taking the legacy path', async () => {
  const db = dbFixture();
  const result = await runMigrationReleaseGate({
    db, projectRoot: ROOT, queueRowId: 1, project: 'store',
    integrationBase: 'a'.repeat(40), candidateCommit: 'b'.repeat(40),
    projectConfig: { migrationRelease: true }, runGit: fakeGit(['src/app.js']),
  });
  assert.equal(result.blocked, true);
  assert.equal(result.failureCode, 'policy-invalid');
  assert.equal(readMigrationReleaseGate(db, 1).failed_step, 'policy');
  db.close();
});

test('Queue and Run Details expose every durable migration release state and safe actions', () => {
  const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  const pipeline = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8');
  const needsYou = readFileSync(join(process.cwd(), 'src', 'needs-you.js'), 'utf8');

  for (const state of [
    'migration_detected', 'waiting_for_approval', 'applying_migration',
    'verifying_schema', 'safe_to_integrate', 'blocked',
  ]) {
    assert.match(`${dashboard}\n${pipeline}`, new RegExp(state));
  }
  assert.match(dashboard, /Approve & apply/);
  assert.match(dashboard, /Retry release gate/);
  assert.match(dashboard, /data-pd-migration-release-state/);
  assert.match(pipeline, /data-rp-migration-release-state/);
  assert.match(pipeline, /Safe to integrate/);
  assert.match(needsYou, /approve-migration-release/);
  assert.match(needsYou, /safeNextAction/);
});

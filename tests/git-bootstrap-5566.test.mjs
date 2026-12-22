import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  bootstrapProjectFromGit,
  isOrbitAutoGitSubject,
  parseNativeGitSubject,
  readGitHistory,
} from '../src/git-bootstrap.js';
import { listGitImportEntries } from '../src/git-import-entry-store.js';
import { ORBIT_TOOL_DEFS } from '../src/tools.js';

const integrationRoot = join(tmpdir(), `orbit-git-bootstrap-5566-${randomUUID()}`);
mkdirSync(integrationRoot, { recursive: true });

after(() => {
  rmSync(integrationRoot, { recursive: true, force: true });
});

function git(repo, args, env = {}) {
  const cleanEnv = { ...process.env, ...env };
  for (const key of [
    'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS',
  ]) delete cleanEnv[key];
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: cleanEnv,
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout.trim();
}

function createRepo(name, { projectSubdir = 'app' } = {}) {
  const root = join(integrationRoot, name);
  mkdirSync(join(root, projectSubdir), { recursive: true });
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'core.hooksPath', '.git/no-hooks']);
  mkdirSync(join(root, '.git', 'no-hooks'), { recursive: true });
  return { root, projectPath: join(root, projectSubdir) };
}

let commitSequence = 0;
function commitFile(repo, relativePath, subject, content = subject) {
  commitSequence += 1;
  const absolute = join(repo, relativePath);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, `${content}\n`, 'utf8');
  git(repo, ['add', '--', relativePath]);
  const minute = String(commitSequence % 60).padStart(2, '0');
  const env = {
    GIT_AUTHOR_DATE: `2020-01-01T00:${minute}:00+00:00`,
    GIT_COMMITTER_DATE: `2020-01-01T00:${minute}:00+00:00`,
  };
  git(repo, ['-c', 'core.hooksPath=.git/no-hooks', 'commit', '-m', subject], env);
  return git(repo, ['rev-parse', 'HEAD']);
}

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `);
  return db;
}

function fixedNow() {
  return new Date('2026-01-01T00:00:00.000Z');
}

test('subject parsing is anchored and foreign commits never acquire a number', () => {
  assert.deepEqual(parseNativeGitSubject('[Orbit] Prompt #5566 — Deterministic parser'), {
    projectLabel: 'Orbit',
    promptNumber: 5566,
    description: 'Deterministic parser',
  });
  assert.equal(parseNativeGitSubject('prefix [Orbit] Prompt #5566 — Deterministic parser'), null);
  assert.equal(parseNativeGitSubject('[Orbit] Prompt #5566 - Deterministic parser'), null);
  assert.equal(isOrbitAutoGitSubject('chore: projection [orbit-auto]'), true);
  assert.equal(isOrbitAutoGitSubject('chore: [orbit-auto] but user-authored'), false);
});

test('shared tool registry exposes the single-object bootstrap schema', () => {
  const definition = ORBIT_TOOL_DEFS.find((tool) => tool.name === 'orbit_bootstrap_from_git');
  assert.ok(definition);
  assert.equal(definition.inputSchema.type, 'object');
  // #8560 added the optional history-mode arguments; the convention-mode
  // contract (project + dryRun required, dryRunToken) is unchanged.
  assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(), ['dryRun', 'dryRunToken', 'maxCommits', 'mode', 'project', 'sinceDays']);
  assert.deepEqual(definition.inputSchema.required, ['project', 'dryRun']);
});

test('dry run reports parse kinds, persists only attestation, then imports full-hash A1 rows', async () => {
  const { root, projectPath } = createRepo('mixed');
  commitFile(root, 'outside.txt', 'outside project history');
  const nativeHash = commitFile(root, 'app/native.txt', '[Orbit] Prompt #12 — Native feature');
  const foreignHash = commitFile(root, 'app/foreign.txt', 'feat(parser): foreign feature');
  commitFile(root, 'app/auto.txt', 'chore: completion log projection [orbit-auto]');
  commitFile(root, 'app/docs.txt', 'docs: foreign documentation');
  const db = createDb();
  const config = { projects: { mixed: { path: projectPath, nextPromptNumber: 5 } }, settings: {} };
  let saveCount = 0;
  try {
    const dry = await bootstrapProjectFromGit({
      db,
      config,
      project: 'mixed',
      dryRun: true,
      requesterIdentity: 'test-requester',
      now: fixedNow,
      tokenThreshold: 0,
      saveConfig: () => { saveCount += 1; },
    });
    assert.deepEqual(dry.counts, { native: 1, foreign: 2, excludedAuto: 1, unparseable: 0 });
    assert.equal(dry.commit_count, 4, 'repo-root pathspec excludes unrelated-only commits');
    assert.equal(dry.path_prefix, 'app');
    assert.match(dry.ratio, /^1 of 3 commits use Orbit's format/);
    assert.equal(dry.writes.git_import_entries, 0);
    assert.equal(config.projects.mixed.nextPromptNumber, 5);
    assert.equal(saveCount, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM git_import_entries').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM git_bootstrap_attestations').get().count, 1);

    const imported = await bootstrapProjectFromGit({
      db,
      config,
      project: 'mixed',
      dryRun: false,
      dryRunToken: dry.attestation.token,
      requesterIdentity: 'test-requester',
      now: fixedNow,
      tokenThreshold: 0,
      saveConfig: () => { saveCount += 1; },
    });
    assert.equal(imported.persisted, 3);
    assert.equal(imported.persistence_complete, true);
    assert.equal(imported.run_record.verification_status, 'passed');
    assert.equal(imported.run_record.source_HEAD, dry.HEAD);
    assert.equal(imported.run_record.persisted_entry_count, 3);
    assert.equal(imported.run_record.unparseable_count, 0);
    assert.equal(imported.counter_update, 'raised');
    assert.equal(config.projects.mixed.nextPromptNumber, 13);
    assert.equal(saveCount, 1);
    assert.match(imported.message, /^1 recovered, 0 couldn't be read/);

    const rows = listGitImportEntries(db, 'mixed');
    assert.equal(rows.length, 3);
    assert.ok(rows.some((row) => row.source_commit_hash === foreignHash));
    assert.ok(rows.some((row) => row.source_commit_hash === nativeHash));
    assert.ok(rows.every((row) => row.source_commit_hash.length === 40));
    const foreign = rows.find((row) => row.source_commit_hash === foreignHash);
    assert.equal(foreign.imported_prompt_number, null);
    assert.equal(foreign.inferred_category, 'feat');
    assert.deepEqual(JSON.parse(foreign.files_json), ['app/foreign.txt']);
    assert.equal(imported.derived_samples.every((sample) => sample.label === 'From git history'), true);
    assert.equal(imported.derived_samples.some((sample) => /Shipped/.test(sample.detail)), false);
  } finally {
    db.close();
  }
});

test('active queue blocks only the atomic counter raise while derived persistence completes', async () => {
  const { root, projectPath } = createRepo('active-queue');
  commitFile(root, 'app/native.txt', '[Active Queue] Prompt #9 — Native history');
  const db = createDb();
  db.prepare("INSERT INTO prompts (project, status) VALUES ('active', 'pending')").run();
  const config = { projects: { active: { path: projectPath, nextPromptNumber: 2 } }, settings: {} };
  let saved = false;
  try {
    const result = await bootstrapProjectFromGit({
      db,
      config,
      project: 'active',
      saveConfig: () => { saved = true; },
      now: fixedNow,
      tokenThreshold: 100,
    });
    assert.equal(result.counter_update, 'blocked-active-queue');
    assert.equal(result.persistence_complete, true);
    assert.equal(config.projects.active.nextPromptNumber, 2);
    assert.equal(saved, false);
    assert.equal(listGitImportEntries(db, 'active').length, 1);
  } finally {
    db.close();
  }
});

test('large-repo execution rejects a dry-run token after HEAD changes', async () => {
  const { root, projectPath } = createRepo('stale-token');
  commitFile(root, 'app/native.txt', '[Stale] Prompt #4 — First');
  const db = createDb();
  const config = { projects: { stale: { path: projectPath, nextPromptNumber: 1 } }, settings: {} };
  try {
    await assert.rejects(() => bootstrapProjectFromGit({
      db, config, project: 'stale', dryRun: false, requesterIdentity: 'same-session',
      saveConfig: () => {}, now: fixedNow, tokenThreshold: 0,
    }), /dryRunToken is required/);
    const dry = await bootstrapProjectFromGit({
      db, config, project: 'stale', dryRun: true, requesterIdentity: 'same-session',
      saveConfig: () => {}, now: fixedNow, tokenThreshold: 0,
    });
    commitFile(root, 'app/second.txt', 'fix: changed after attestation');
    await assert.rejects(() => bootstrapProjectFromGit({
      db, config, project: 'stale', dryRun: false, dryRunToken: dry.attestation.token,
      requesterIdentity: 'same-session', saveConfig: () => {}, now: fixedNow, tokenThreshold: 0,
    }), /HEAD changed/);
    assert.equal(listGitImportEntries(db, 'stale').length, 0);
    assert.equal(config.projects.stale.nextPromptNumber, 1);
  } finally {
    db.close();
  }
});

test('git failure, zero commits, and established-source integrity are distinct and counter-safe', async () => {
  const failedDb = createDb();
  const failedConfig = { projects: { failed: { path: join(integrationRoot, 'missing'), nextPromptNumber: 8 } } };
  try {
    const failed = await bootstrapProjectFromGit({ db: failedDb, config: failedConfig, project: 'failed', saveConfig: () => {} });
    assert.equal(failed.outcome, 'error');
    assert.equal(failed.error, 'git_read_failed');
    assert.equal(failedConfig.projects.failed.nextPromptNumber, 8);
  } finally {
    failedDb.close();
  }

  const empty = createRepo('empty');
  const emptyDb = createDb();
  const emptyConfig = { projects: { empty: { path: empty.projectPath, nextPromptNumber: 3 } } };
  try {
    const result = await bootstrapProjectFromGit({ db: emptyDb, config: emptyConfig, project: 'empty', saveConfig: () => {} });
    assert.equal(result.outcome, 'empty_repository');
    assert.equal(result.counter_update, 'unchanged-empty-repository');
    assert.equal(emptyConfig.projects.empty.nextPromptNumber, 3);
  } finally {
    emptyDb.close();
  }

  const established = createRepo('integrity');
  commitFile(established.root, 'app/foreign.txt', 'legacy history');
  const integrityDb = createDb();
  const integrityConfig = { projects: { integrity: { path: established.projectPath } } };
  try {
    const result = await bootstrapProjectFromGit({
      db: integrityDb,
      config: integrityConfig,
      project: 'integrity',
      established: true,
      saveConfig: () => {},
      now: fixedNow,
    });
    assert.equal(result.outcome, 'integrity_error');
    assert.equal(result.counter_update, 'unchanged-integrity-error');
    assert.equal(listGitImportEntries(integrityDb, 'integrity').length, 0);
  } finally {
    integrityDb.close();
  }
});

test('rewritten history marks missing hashes and exact-hash reappearance restores them', async () => {
  const { root, projectPath } = createRepo('rewrite');
  const nativeHash = commitFile(root, 'app/native.txt', '[Rewrite] Prompt #4 — Native');
  const foreignHash = commitFile(root, 'app/foreign.txt', 'legacy foreign');
  const db = createDb();
  const config = { projects: { rewrite: { path: projectPath, nextPromptNumber: 1 } } };
  try {
    await bootstrapProjectFromGit({ db, config, project: 'rewrite', saveConfig: () => {}, now: fixedNow, tokenThreshold: 100 });
    git(root, ['reset', '--hard', nativeHash]);
    const missing = await bootstrapProjectFromGit({ db, config, project: 'rewrite', saveConfig: () => {}, now: fixedNow, tokenThreshold: 100 });
    assert.equal(missing.missing_from_current_history, 1);
    assert.equal(listGitImportEntries(db, 'rewrite').find((row) => row.source_commit_hash === foreignHash).source_commit_state, 'missing_from_current_history');

    git(root, ['merge', '--ff-only', foreignHash]);
    await bootstrapProjectFromGit({ db, config, project: 'rewrite', saveConfig: () => {}, now: fixedNow, tokenThreshold: 100 });
    assert.equal(listGitImportEntries(db, 'rewrite').find((row) => row.source_commit_hash === foreignHash).source_commit_state, 'restored');
    assert.equal(config.projects.rewrite.nextPromptNumber, 5, 're-runs never lower the raised counter');
  } finally {
    db.close();
  }
});

test('monorepo filtering starts at repo root, normalizes paths, and preserves merge parents', async () => {
  const { root, projectPath } = createRepo('monorepo', { projectSubdir: 'packages/app' });
  commitFile(root, 'outside.txt', 'outside only');
  commitFile(root, 'packages/app/base.txt', 'base in app');
  git(root, ['checkout', '-b', 'feature']);
  commitFile(root, 'packages/app/feature.txt', 'feature branch');
  git(root, ['checkout', 'master']);
  commitFile(root, 'packages/app/master.txt', 'master branch');
  git(root, ['-c', 'core.hooksPath=.git/no-hooks', 'merge', '--no-ff', 'feature', '-m', 'merge feature']);
  const history = await readGitHistory({ repoPath: projectPath });
  assert.equal(history.outcome, 'ok');
  assert.equal(history.pathPrefix, 'packages/app');
  assert.equal(history.entries.some((entry) => entry.subject === 'outside only'), false);
  assert.equal(history.entries.every((entry) => entry.files.every((file) => file.startsWith('packages/app/'))), true);
  const merge = history.entries.find((entry) => entry.subject === 'merge feature');
  assert.equal(merge.parentHashes.length, 2);
  assert.match(history.mergeHandling, /preserved/);
});

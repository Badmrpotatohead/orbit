import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { git } from './helpers/git.mjs';
import {
  evaluateLinkedDependencyMutation,
  preflightDestructiveGuardAsync,
} from '../src/destructive-command-guard.js';
import {
  linkedDependencyDriftAtExit,
  makeIsolationClaimHook,
  provisionRunDependencies,
  provisionRunDependenciesAsync,
} from '../src/worktree-run-isolation.js';
import { integrateRunCommitTransaction } from '../src/worktree-run-integration.js';

const roots = [];

function hashTree(root) {
  const hash = createHash('sha256');
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      hash.update(relative(root, path).replace(/\\/g, '/'));
      hash.update('\0');
      if (entry.isDirectory()) visit(path);
      else hash.update(readFileSync(path));
      hash.update('\0');
    }
  };
  visit(root);
  return hash.digest('hex');
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-link-mutation-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'link-mutation@example.test']);
  git(repo, ['config', 'user.name', 'link-mutation']);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'link-mutation', version: '1.0.0' }), 'utf8');
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'link-mutation', lockfileVersion: 3 }), 'utf8');
  mkdirSync(join(repo, 'node_modules', 'fixture-dependency'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'fixture-dependency', 'index.js'), 'module.exports = 6323;\n', 'utf8');
  writeFileSync(join(repo, 'node_modules', 'sentinel.bin'), Buffer.from([6, 3, 2, 3, 0, 255]));
  git(repo, ['add', '--', 'package.json', 'package-lock.json']);
  git(repo, ['commit', '-qm', 'fixture']);
  return { root, repo };
}

function addWorktree(repo, root, name) {
  const worktree = join(root, name);
  git(repo, ['worktree', 'add', '--detach', worktree]);
  return worktree;
}

function linkConfig() {
  return {
    isolation: 'required',
    dependencyMode: 'link',
    provision: { command: 'npm', args: ['ci'] },
    prepare: { command: 'npm', args: ['rebuild'] },
    nativeModules: [],
  };
}

function createPromptDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, content TEXT, metadata TEXT,
    sandbox_session_id INTEGER, coordinator_id INTEGER, cwd_override TEXT,
    launch_attempt_id TEXT, prompt_number INTEGER, terminal_reason TEXT,
    integration_push_state TEXT,
    push_confirmed_at TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, launch_state TEXT
  )`);
  return db;
}

test.afterEach(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); } catch { /* best effort */ }
  }
});

test('link-mode claims record dependency ownership without classifying prompt prose', () => {
  const { repo } = fixture();
  const db = createPromptDb();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, content, metadata, prompt_number) VALUES (?, 'fixture', 'launching', ?, '{}', ?)")
      .run(6323, 'Upgrade better-sqlite3 and update package.json plus package-lock.json.', 6323);
    const baseline = git(repo, ['rev-parse', 'master']);
    const claim = makeIsolationClaimHook({
      slug: 'fixture', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
      dependencyMode: 'link',
    });
    claim(db, 6323);
    const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(6323).metadata);
    assert.equal(metadata.dependencyModeRequested, 'link');
    assert.equal(metadata.dependencyModeEffective, 'link');
  } finally {
    db.close();
  }
});

test('prompt prose cannot create a linked-dependency launch hold', () => {
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.doesNotMatch(spawnSource, /routeLinkedDependencyModeForPrompt/);
  assert.doesNotMatch(spawnSource, /linked_dependency_mutation/);
  assert.doesNotMatch(spawnSource, /linkedDependencyMutationOverride/);
});

test('Prompt #6323: a third linked mutation is blocked while two concurrent readers stay healthy and canonical bytes do not change', async () => {
  const { repo, root } = fixture();
  const canonicalDependencies = join(repo, 'node_modules');
  const before = hashTree(canonicalDependencies);
  const readers = [addWorktree(repo, root, 'reader-a'), addWorktree(repo, root, 'reader-b')];
  const mutator = addWorktree(repo, root, 'mutator');
  for (const worktree of [...readers, mutator]) {
    const provisioned = provisionRunDependencies({
      projectRoot: repo, worktreePath: worktree, worktreeConfig: linkConfig(),
    });
    assert.equal(provisioned.metadata.dependencyModeEffective, 'link');
  }

  assert.equal(readFileSync(join(readers[0], 'node_modules', 'fixture-dependency', 'index.js'), 'utf8'), 'module.exports = 6323;\n');
  assert.equal(readFileSync(join(readers[1], 'node_modules', 'fixture-dependency', 'index.js'), 'utf8'), 'module.exports = 6323;\n');
  const refusal = await preflightDestructiveGuardAsync({
    dependencyModeEffective: 'link',
    promptContent: 'Run npm install left-pad in this linked worktree.',
    runner: 'codex',
    queueRowId: 6323,
  });
  assert.equal(refusal.allowed, false);
  assert.equal(refusal.reasonCode, 'linked-dependency-mutation-blocked');
  assert.match(refusal.warning, /shared canonical dependency tree/i);

  assert.equal(hashTree(canonicalDependencies), before);
  assert.equal(readFileSync(join(readers[0], 'node_modules', 'sentinel.bin')).equals(Buffer.from([6, 3, 2, 3, 0, 255])), true);
  assert.equal(readFileSync(join(readers[1], 'node_modules', 'sentinel.bin')).equals(Buffer.from([6, 3, 2, 3, 0, 255])), true);
});

test('Prompt #6323: direct writes are guarded in link mode but measured deletion commands are not added to this guard', () => {
  for (const command of [
    'npm ci',
    'pnpm --filter fixture add lodash',
    'yarn remove lodash',
    'bun update',
    'npm rebuild better-sqlite3',
    'npx electron-rebuild',
  ]) {
    assert.equal(
      evaluateLinkedDependencyMutation({ dependencyModeEffective: 'link', command }).blocked,
      true,
      `${command} must be guarded`,
    );
  }
  const directWrite = evaluateLinkedDependencyMutation({
    dependencyModeEffective: 'link',
    command: 'Set-Content node_modules\\fixture-dependency\\index.js broken',
  });
  assert.equal(directWrite.blocked, true);
  assert.equal(directWrite.mutationKind, 'direct-node-modules-write');

  for (const command of ['git clean -xdf', 'rm -rf node_modules', 'rmdir /s /q node_modules']) {
    assert.equal(evaluateLinkedDependencyMutation({ dependencyModeEffective: 'link', command }).blocked, false);
  }
});

test('Prompt #6323: Orbit provisioning cannot install, prepare, or native-rebuild in link mode', async () => {
  const { repo, root } = fixture();
  let mutationCalls = 0;
  const syncWorktree = addWorktree(repo, root, 'sync-provision');
  const syncResult = provisionRunDependencies({
    projectRoot: repo,
    worktreePath: syncWorktree,
    worktreeConfig: linkConfig(),
    spawnImpl: () => { mutationCalls += 1; throw new Error('install or rebuild must not run'); },
    verifyNative: () => { mutationCalls += 1; throw new Error('native verifier must not run'); },
  });
  assert.equal(syncResult.ran, false);

  const asyncWorktree = addWorktree(repo, root, 'async-provision');
  const asyncResult = await provisionRunDependenciesAsync({
    projectRoot: repo,
    worktreePath: asyncWorktree,
    worktreeConfig: linkConfig(),
    execFileImpl: () => { mutationCalls += 1; throw new Error('install or rebuild must not run'); },
    verifyNative: async () => { mutationCalls += 1; throw new Error('native verifier must not run'); },
  });
  assert.equal(asyncResult.ran, false);
  assert.equal(mutationCalls, 0);
});

test('Prompt #6323: Phase 01 drift stops a lockfile-editing linked run before integration as an environment incompatibility', async () => {
  const { repo, root } = fixture();
  const worktree = addWorktree(repo, root, 'manifest-editor');
  const provisioned = provisionRunDependencies({
    projectRoot: repo, worktreePath: worktree, worktreeConfig: linkConfig(),
  });
  writeFileSync(join(worktree, 'package-lock.json'), JSON.stringify({ name: 'link-mutation', lockfileVersion: 3, changed: true }), 'utf8');
  const drift = linkedDependencyDriftAtExit({
    worktreePath: worktree,
    dependencyIdentity: provisioned.metadata.dependencyIdentity,
  });
  assert.equal(drift, 'changed');

  const db = createPromptDb();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, content, metadata, prompt_number) VALUES (?, 'fixture', 'running', 'fixture', '{}', ?)")
      .run(6324, 6323);
    const baseline = git(repo, ['rev-parse', 'master']);
    makeIsolationClaimHook({
      slug: 'fixture', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
    })(db, 6324);
    const claimed = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(6324).metadata);
    const metadata = {
      ...claimed,
      ...provisioned.metadata,
      dependencyDriftAtExit: drift,
    };
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), 6324);
    let gitCalls = 0;
    const outcome = await integrateRunCommitTransaction({
      db, projectRoot: repo, queueRowId: 6324,
      runGit: () => { gitCalls += 1; throw new Error('integration Git must not run'); },
      log: () => {},
    });
    assert.equal(outcome.state, 'dependency-manifest-incompatible');
    assert.equal(outcome.failureClass, 'ENVIRONMENT');
    assert.equal(outcome.preserveRunBranch, true);
    assert.equal(gitCalls, 0);
    const row = db.prepare('SELECT status, terminal_reason, metadata FROM prompts WHERE id = ?').get(6324);
    const reason = JSON.parse(row.terminal_reason);
    const persistedMetadata = JSON.parse(row.metadata);
    assert.equal(row.status, 'partial');
    assert.equal(reason.state, 'LINKED_DEPENDENCY_MANIFEST_INCOMPATIBLE');
    assert.equal(reason.failureClass, 'ENVIRONMENT');
    assert.equal(reason.evidence.failureAttribution, 'environment');
    assert.match(reason.headline, /stopped before integration/i);
    assert.equal(persistedMetadata.linkedDependencyMutation.integrationPrevented, true);
  } finally {
    db.close();
  }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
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
import { git as sanitizedGit } from './helpers/git.mjs';
import {
  DEPENDENCY_MODES,
  normalizeWorktreeConfig,
} from '../src/worktree-isolation-contracts.js';
import {
  SUPPORTED_DEPENDENCY_MODES,
  linkedDependencyDriftAtExit,
  makeIsolationClaimHook,
  provisionRunDependencies,
  provisionRunDependenciesAsync,
  runWorktreePathForRow,
} from '../src/worktree-run-isolation.js';
import { dependencyLinkEnvironmentFailure } from '../src/worktree-linked-dependencies.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

const roots = [];
const quiet = () => {};

function git(cwd, args) {
  return sanitizedGit(cwd, args);
}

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

function makeFixture({ withCanonicalDependencies = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-link-mode-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'link-mode@example.test']);
  git(repo, ['config', 'user.name', 'link-mode']);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'link-fixture', version: '1.0.0' }), 'utf8');
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'link-fixture', lockfileVersion: 3 }), 'utf8');
  git(repo, ['add', '--', 'package.json', 'package-lock.json']);
  git(repo, ['commit', '-qm', 'fixture']);
  const worktree = join(root, 'worktree');
  git(repo, ['worktree', 'add', '--detach', worktree]);
  if (withCanonicalDependencies) {
    const nativeModule = join(repo, 'node_modules', 'native-fixture');
    mkdirSync(nativeModule, { recursive: true });
    writeFileSync(join(nativeModule, 'package.json'), JSON.stringify({ name: 'native-fixture', main: 'index.js' }), 'utf8');
    writeFileSync(join(nativeModule, 'index.js'), 'module.exports = { loaded: true };\n', 'utf8');
    writeFileSync(join(repo, 'node_modules', 'sentinel.bin'), Buffer.from([0, 1, 2, 3, 255]));
  }
  return { root, repo, worktree };
}

function linkConfig(nativeModules = []) {
  return {
    isolation: 'required',
    dependencyMode: 'link',
    nativeRuntime: nativeModules.length ? 'node' : null,
    nativeModules,
  };
}

test.afterEach(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('Prompt #6322: link is declared without changing the default mode', () => {
  assert.equal(SUPPORTED_DEPENDENCY_MODES.includes('link'), true);
  assert.equal(DEPENDENCY_MODES.includes('link'), true);
  assert.equal(normalizeWorktreeConfig().dependencyMode, 'none');
  assert.equal(normalizeWorktreeConfig(linkConfig()).dependencyMode, 'link');
  assert.equal(DEPENDENCY_MODES.includes('copy-on-write'), true);
});

test('Prompt #6322: fixture link records identity and native load without mutating canonical dependencies', async () => {
  const { repo, worktree } = makeFixture();
  const canonicalDependencies = join(repo, 'node_modules');
  const before = hashTree(canonicalDependencies);

  const provisioned = provisionRunDependencies({
    projectRoot: repo,
    worktreePath: worktree,
    worktreeConfig: linkConfig([{ name: 'native-fixture', verifier: 'require' }]),
  });

  assert.equal(provisioned.mode, 'link');
  assert.equal(provisioned.ran, false);
  assert.equal(provisioned.metadata.dependencyModeRequested, 'link');
  assert.equal(provisioned.metadata.dependencyModeEffective, 'link');
  assert.equal(provisioned.metadata.dependencyLinkStatus, 'linked');
  assert.equal(provisioned.metadata.nativeModuleLoadCheck, 'passed');
  assert.equal(provisioned.metadata.dependencyDriftAtExit, 'unknown');
  assert.equal(provisioned.metadata.dependencyIdentity.canonicalPath, canonicalDependencies);
  assert.match(provisioned.metadata.dependencyIdentity.lockfileHash, /^[a-f0-9]{64}$/);
  assert.match(provisioned.metadata.dependencyIdentity.manifestHash, /^[a-f0-9]{64}$/);
  assert.equal(provisioned.metadata.dependencyIdentity.runtimeAbi, String(process.versions.modules));
  assert.equal(lstatSync(join(worktree, 'node_modules')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(worktree, 'node_modules')).isDirectory(), true);
  assert.equal(hashTree(canonicalDependencies), before);

  writeFileSync(join(worktree, 'package.json'), JSON.stringify({ name: 'link-fixture', version: '2.0.0' }), 'utf8');
  assert.equal(linkedDependencyDriftAtExit({
    worktreePath: worktree,
    dependencyIdentity: provisioned.metadata.dependencyIdentity,
  }), 'changed');

  const removed = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    force: true,
    ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
    log: quiet,
  });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(hashTree(canonicalDependencies), before);
});

test('Prompt #6322: missing canonical dependencies proceed unlinked and recorded', async () => {
  const { repo, worktree } = makeFixture({ withCanonicalDependencies: false });
  let nativeCheckCalled = false;
  const provisioned = await provisionRunDependenciesAsync({
    projectRoot: repo,
    worktreePath: worktree,
    worktreeConfig: linkConfig([{ name: 'native-fixture', verifier: 'require' }]),
    checkNativeModules: async () => { nativeCheckCalled = true; throw new Error('must not run'); },
  });
  assert.equal(provisioned.metadata.dependencyModeEffective, 'none');
  assert.equal(provisioned.metadata.dependencyLinkStatus, 'source_missing');
  assert.equal(provisioned.metadata.nativeModuleLoadCheck, 'skipped');
  assert.equal(nativeCheckCalled, false);
  assert.equal(existsSync(join(worktree, 'node_modules')), false);
});

test('Prompt #6322: simulated link failure refuses launch and does not create a junction', () => {
  const { repo, worktree } = makeFixture();
  let nativeCheckCalled = false;
  assert.throws(
    () => provisionRunDependencies({
      projectRoot: repo,
      worktreePath: worktree,
      worktreeConfig: linkConfig([{ name: 'native-fixture', verifier: 'require' }]),
      linkDependencies: () => { throw new Error('simulated hard-link denial'); },
      checkNativeModules: () => { nativeCheckCalled = true; throw new Error('must not run'); },
    }),
    /simulated hard-link denial|could not be hard-linked/i,
  );
  assert.equal(nativeCheckCalled, false);
  assert.equal(existsSync(join(worktree, 'node_modules')), false);
});

test('Prompt #6322: a recorded link failure still classifies as ENVIRONMENT if a run somehow ends', () => {
  const classification = dependencyLinkEnvironmentFailure({
    dependencyModeRequested: 'link',
    dependencyModeEffective: 'none',
    dependencyLinkStatus: 'link_failed',
  }, 'failed');
  assert.equal(classification.failureClass, 'ENVIRONMENT');
  assert.equal(classification.category, 'environment_failure');
});

test('Prompt #6322: link claim uses the per-run path and does not claim a pool slot', () => {
  const { repo } = makeFixture({ withCanonicalDependencies: false });
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, metadata TEXT, sandbox_session_id INTEGER,
      coordinator_id INTEGER, cwd_override TEXT, launch_attempt_id TEXT,
      prompt_number INTEGER
    )`);
    db.prepare('INSERT INTO prompts (id, metadata, prompt_number) VALUES (?, ?, ?)').run(6322, '{}', 6322);
    const hook = makeIsolationClaimHook({
      slug: 'fixture',
      projectRoot: repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: 'a'.repeat(40),
      dependencyMode: 'link',
    });
    const ownership = hook(db, 6322);
    assert.equal(ownership.slotId == null, true);
    assert.equal(ownership.worktreePath, runWorktreePathForRow(repo, 6322));
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM worktree_dependency_pool').get().count, 0);
  } finally {
    db.close();
  }
});

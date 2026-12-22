import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  ANTIGRAVITY_WORKTREE_ADD_TIMEOUT_MS,
  provisionAntigravityWorktree,
  reserveAntigravityRunClaim,
} from '../src/antigravity-isolation.js';
import { PRE_REGISTRATION_STAGE_TIMEOUT_MS } from '../src/launch-stage-deadline.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args, env = {}) {
  const childEnv = { ...process.env };
  delete childEnv.GIT_INDEX_FILE;
  delete childEnv.ORBIT_RUN_TOKEN;
  delete childEnv.ORBIT_RUN_STATE_DIR;
  delete childEnv.ORBIT_RUN_LINEAGE_DIR;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  Object.assign(childEnv, env);
  const result = spawnSync('git', args, {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'agy-idem-'));
  const repo = join(root, 'repo');
  const sandboxes = join(root, 'sandboxes');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT
    );
  `);
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, sandboxes, db, close };
}

function claimFor(f, id) {
  f.db.prepare('INSERT INTO prompts (id, project, status, metadata) VALUES (?, ?, ?, ?)').run(id, 'orbit-test', 'launching', '{}');
  const reservation = reserveAntigravityRunClaim({
    db: f.db, queueRowId: id, sessionId: `s${id}`, slug: 'orbit-test',
    canonicalRoot: f.repo, sandboxRoot: f.sandboxes,
  });
  assert.equal(reservation.ok, true, reservation.reason);
  return reservation.claim;
}

// The live defect (#6502 / #6505): the sandbox path is derived from the claim, so a
// retry of the same queue row targets the identical path. Attempt 1 left the
// scaffold behind and every later attempt failed with "path already exists".
test('reprovisioning reuses a workless leftover scaffold instead of failing', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 101);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    assert.equal(existsSync(first.worktreePath), true);
    // Exactly the observed leftover shape: zero commits ahead, no node_modules,
    // a single untracked .orbit-run-owner.json.
    assert.equal(git(first.worktreePath, ['status', '--porcelain', '--untracked-files=no']), '');
    assert.equal(git(f.repo, ['rev-parse', claim.execution_branch]), claim.canonical_head_at_claim);

    const second = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim, ownerPid: 4242 });
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(second.marker.ownerPid, 4242, 'reuse must rebind the owner marker to the new attempt');
    assert.equal(git(second.worktreePath, ['rev-parse', 'HEAD']), claim.canonical_head_at_claim);
    assert.equal(
      JSON.parse(readFileSync(join(second.worktreePath, '.orbit-run-owner.json'), 'utf8')).ownerPid,
      4242,
    );
  } finally { f.close(); }
});

test('reprovisioning recreates when the directory is gone but the branch scaffold remains', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 102);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    rmSync(first.worktreePath, { recursive: true, force: true });
    assert.equal(existsSync(first.worktreePath), false);
    assert.equal(git(f.repo, ['rev-parse', claim.execution_branch]), claim.canonical_head_at_claim);

    const second = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(existsSync(join(second.worktreePath, 'base.txt')), true);
    assert.equal(git(second.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), claim.execution_branch);
  } finally { f.close(); }
});

test('provisioning REFUSES and preserves a leftover that holds commits', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 103);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    writeFileSync(join(first.worktreePath, 'agent-work.txt'), 'real agent output\n');
    git(first.worktreePath, ['add', '--', 'agent-work.txt']);
    git(first.worktreePath, ['commit', '-m', 'agent work that must never be destroyed']);
    const agentCommit = git(first.worktreePath, ['rev-parse', 'HEAD']);

    assert.throws(
      () => provisionAntigravityWorktree({ canonicalRoot: f.repo, claim }),
      error => {
        assert.match(error.message, /holds work and was preserved/);
        assert.ok(error.message.includes(first.worktreePath), 'error must name the path');
        assert.ok(error.message.includes(agentCommit), 'error must name the commit');
        return true;
      },
    );
    assert.equal(existsSync(join(first.worktreePath, 'agent-work.txt')), true);
    assert.equal(git(f.repo, ['rev-parse', claim.execution_branch]), agentCommit);
    assert.equal(git(f.repo, ['cat-file', '-t', agentCommit]), 'commit');
  } finally { f.close(); }
});

test('provisioning REFUSES and preserves a leftover with uncommitted tracked changes', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 104);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    writeFileSync(join(first.worktreePath, 'base.txt'), 'uncommitted agent edit\n');

    assert.throws(
      () => provisionAntigravityWorktree({ canonicalRoot: f.repo, claim }),
      /holds work and was preserved.*uncommitted tracked changes/s,
    );
    assert.equal(readFileSync(join(first.worktreePath, 'base.txt'), 'utf8'), 'uncommitted agent edit\n');
  } finally { f.close(); }
});

test('provisioning REFUSES an unregistered path that holds unattributable files', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 105);
    mkdirSync(claim.worktree_path, { recursive: true });
    writeFileSync(join(claim.worktree_path, 'stray.txt'), 'unknown provenance\n');

    assert.throws(
      () => provisionAntigravityWorktree({ canonicalRoot: f.repo, claim }),
      /holds work and was preserved.*unattributable/s,
    );
    assert.equal(existsSync(join(claim.worktree_path, 'stray.txt')), true);
  } finally { f.close(); }
});

test('reprovisioning never runs `git worktree remove` on a tree whose node_modules is a junction', () => {
  const f = fixture();
  try {
    const canonicalModules = join(f.repo, 'node_modules');
    mkdirSync(join(canonicalModules, 'left-pad'), { recursive: true });
    writeFileSync(join(canonicalModules, 'left-pad', 'index.js'), 'module.exports = 1;\n');

    const claim = claimFor(f, 106);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    const link = join(first.worktreePath, 'node_modules');
    symlinkSync(canonicalModules, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'fixture must actually create a junction/symlink');

    const argvSeen = [];
    const spy = (cwd, args, options) => {
      argvSeen.push(args);
      const result = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: options?.timeout || 60_000,
        windowsHide: process.platform === 'win32',
      });
      return {
        ok: result.status === 0 && !result.error,
        status: result.status,
        stdout: String(result.stdout || '').trim(),
        stderr: String(result.stderr || '').trim(),
        error: result.error || null,
      };
    };

    const second = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim, runGitImpl: spy });
    assert.equal(second.worktreePath, first.worktreePath);
    const removeCalls = argvSeen.filter(args => args[0] === 'worktree' && args[1] === 'remove');
    assert.deepEqual(removeCalls, [], '`git worktree remove` follows a node_modules junction and must never run here');
    assert.equal(existsSync(join(canonicalModules, 'left-pad', 'index.js')), true, 'canonical node_modules must survive');
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'the reused worktree keeps its junction');
  } finally { f.close(); }
});

test('reprovisioning safely discards and recreates a corrupt scaffold when git index is missing', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 107);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    assert.equal(existsSync(first.worktreePath), true);

    // Simulate a killed / corrupt worktree by deleting its git index file
    const gitDir = git(first.worktreePath, ['rev-parse', '--absolute-git-dir']);
    const indexFile = join(gitDir, 'index');
    assert.equal(existsSync(indexFile), true);
    rmSync(indexFile, { force: true });
    assert.equal(existsSync(indexFile), false);

    // Reprovisioning should detect the missing index and discard/re-provision rather than throwing preservedScaffoldError
    const second = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(existsSync(second.worktreePath), true);
    assert.equal(existsSync(join(second.worktreePath, 'base.txt')), true);
    assert.equal(git(second.worktreePath, ['rev-parse', '--verify', 'HEAD']), claim.canonical_head_at_claim);
  } finally { f.close(); }
});

test('reprovisioning safely discards and recreates when HEAD in worktree is unreadable / corrupt without commits', () => {
  const f = fixture();
  try {
    const claim = claimFor(f, 108);
    const first = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    assert.equal(existsSync(first.worktreePath), true);

    // Corrupt HEAD in the worktree git dir
    const gitDir = git(first.worktreePath, ['rev-parse', '--absolute-git-dir']);
    const headFile = join(gitDir, 'HEAD');
    writeFileSync(headFile, 'corrupt-invalid-head\n');

    // Reprovisioning should discard the corrupt scaffold and recreate it cleanly
    const second = provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    assert.equal(second.worktreePath, first.worktreePath);
    assert.equal(existsSync(second.worktreePath), true);
    assert.equal(git(second.worktreePath, ['rev-parse', '--verify', 'HEAD']), claim.canonical_head_at_claim);
  } finally { f.close(); }
});

test('antigravity timeout constants match measured slow checkout requirements', () => {
  assert.equal(ANTIGRAVITY_WORKTREE_ADD_TIMEOUT_MS, 240_000);
  assert.equal(PRE_REGISTRATION_STAGE_TIMEOUT_MS.worktree_preparation, 240_000);
});


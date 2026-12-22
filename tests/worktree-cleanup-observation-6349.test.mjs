import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  countCapWorktrees,
  observeRunWorktreeCleanup,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

function gitFor({ registered = false, branch = false, registryKnown = true, branchKnown = true } = {}) {
  return async (_cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'list') {
      return registryKnown
        ? { ok: true, status: 0, stdout: registered ? `worktree ${args.worktreePath || ''}\n` : '', stderr: '' }
        : { ok: false, status: 2, stdout: '', stderr: 'repository unavailable' };
    }
    if (args[0] === 'show-ref') {
      return branchKnown
        ? { ok: branch, status: branch ? 0 : 1, stdout: '', stderr: '' }
        : { ok: false, status: 2, stdout: '', stderr: 'repository unavailable' };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
}

test('Prompt #6349: a missing directory with a retained registry entry is inconsistent, never clean', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-cleanup-observation-'));
  try {
    const worktreePath = join(root, 'run-q10536');
    const runGit = async (_cwd, args) => {
      if (args[0] === 'worktree') return { ok: true, status: 0, stdout: `worktree ${worktreePath}\n`, stderr: '' };
      return { ok: false, status: 1, stdout: '', stderr: '' };
    };
    const observation = await observeRunWorktreeCleanup({ projectRoot: root, worktreePath, runBranch: 'run/q10536', runGit });
    assert.equal(observation.result, 'inconsistent');
    assert.deepEqual(observation.disagreements, ['path-absent-but-registry-remains']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Prompt #6349: all three absent signals are required for clean; an unavailable repository is unknown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-cleanup-observation-'));
  try {
    const worktreePath = join(root, 'run-q10537');
    const clean = await observeRunWorktreeCleanup({ projectRoot: root, worktreePath, runBranch: 'run/q10537', runGit: gitFor() });
    assert.equal(clean.result, 'clean');
    const unknown = await observeRunWorktreeCleanup({
      projectRoot: root, worktreePath, runBranch: 'run/q10537',
      runGit: gitFor({ registryKnown: false, branchKnown: false }),
    });
    assert.equal(unknown.result, 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('no cleanup observation of any kind consumes dispatch capacity', () => {
  // #6349 exempted only `inconsistent` and `unknown`, leaving a stored
  // `not_clean` able to hold a slot forever. On 2026-08-15 three such rows --
  // whose sole remaining residue was an undeleted run branch -- denied the
  // whole orbit project. The cap now reads no stored verdict AND no stored
  // lifecycle state: capacity is derived from the queue row and owner liveness,
  // so no persisted column can spend or free a slot.
  const seen = { sql: null, params: null };
  const db = {
    exec: () => {},
    prepare: sql => ({
      get: () => undefined,
      all: (...params) => {
        if (!/worktree_run_lifecycle/.test(sql)) return [];
        seen.sql = sql;
        seen.params = params;
        return [];
      },
    }),
  };
  assert.equal(countCapWorktrees(db, 'orbit'), 0);
  assert.deepEqual(seen.params, ['orbit'], 'the cap binds the project only — no state vocabulary');
  assert.ok(!/cleanup_observation_json/.test(seen.sql), 'the cap must not read a stored cleanliness verdict');
  assert.ok(!/\bl\.state\b|state\s+IN\s*\(/i.test(seen.sql), 'the cap must not filter on the stored lifecycle state');
  for (const state of Object.values(RUN_LIFECYCLE_STATES)) {
    assert.ok(!seen.sql.includes(`'${state}'`), `${state} must not appear as a capacity predicate`);
  }
});

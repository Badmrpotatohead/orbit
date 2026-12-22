import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';

import { stampProjectionCacheLogState, updateProjectionCacheIncremental } from '../src/completion-projection-cache.js';

function git(cwd, args) {
  sanitizedGit(cwd, args);
}

test('updateProjectionCacheIncremental reuses unchanged state and suppresses repeated duplicate-tag work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-projection-cache-'));
  const repo = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const completionLogPath = join(repo, 'COMPLETION_LOG.md');
  mkdirSync(repo, { recursive: true });

  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'orbit@example.test']);
    git(repo, ['config', 'user.name', 'Orbit Test']);

    writeFileSync(join(repo, 'a.txt'), 'one', 'utf8');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #1 — First implementation']);

    writeFileSync(join(repo, 'b.txt'), 'two', 'utf8');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #1 — Second implementation']);

    writeFileSync(completionLogPath, '# Completion Log\n', 'utf8');

    const rows = [{
      id: 1,
      prompt_number: '1',
      status: 'completed',
      model: 'test-model',
      metadata: '{}',
      content: '[Orbit] Prompt #1 — First implementation\ncomplexity: low',
      started_at: '2026-07-02 00:00:00',
      completed_at: '2026-07-02 00:00:01',
      updated_at: '2026-07-02 00:00:01',
      expected_outcome: null,
      error: null,
      terminal_reason: null,
      apollo_autopsy: null,
      reported_commit_hash: null,
      sandbox_session_id: null,
    }];
    const getPromptRowsPaged = () => rows;

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (message, ...rest) => warnings.push([message, ...rest].join(' '));
    try {
      const first = await updateProjectionCacheIncremental('orbit', {
        projectPath: repo,
        baseDir: cacheRoot,
        completionLogPath,
        getPromptRowsPaged,
      });
      writeFileSync(completionLogPath, '# Completion Log\n\n| #1 | First |\n', 'utf8');
      await stampProjectionCacheLogState('orbit', { baseDir: cacheRoot, completionLogPath });
      const second = await updateProjectionCacheIncremental('orbit', {
        projectPath: repo,
        baseDir: cacheRoot,
        completionLogPath,
        getPromptRowsPaged,
      });

      assert.equal(first.rebuildStats.path, 'full');
      assert.equal(second.rebuildStats.path, 'state-unchanged');
      assert.equal(second.duplicateTagStateKey, second.projectionStateKey);
      assert.equal(warnings.filter((line) => line.includes('duplicate prompt tags detected')).length, 1);
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('updateProjectionCacheIncremental patches only impacted prompt numbers for new commits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-projection-cache-patch-'));
  const repo = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const completionLogPath = join(repo, 'COMPLETION_LOG.md');
  mkdirSync(repo, { recursive: true });

  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'orbit@example.test']);
    git(repo, ['config', 'user.name', 'Orbit Test']);

    writeFileSync(join(repo, 'a.txt'), 'one', 'utf8');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #1 — First implementation']);
    writeFileSync(completionLogPath, '# Completion Log\n', 'utf8');

    const rows = [{
      id: 1,
      prompt_number: '1',
      status: 'completed',
      model: 'test-model',
      metadata: '{}',
      content: '[Orbit] Prompt #1 — First implementation\ncomplexity: low',
      started_at: '2026-07-02 00:00:00',
      completed_at: '2026-07-02 00:00:01',
      expected_outcome: null,
      terminal_reason: null,
    }];
    const getPromptRowsPaged = () => rows;

    const first = await updateProjectionCacheIncremental('orbit', {
      projectPath: repo,
      baseDir: cacheRoot,
      completionLogPath,
      getPromptRowsPaged,
    });
    assert.equal(first.rebuildStats.path, 'full');
    assert.deepEqual(first.entries.map((entry) => entry.number), ['1']);

    writeFileSync(join(repo, 'dirty-uncommitted.txt'), 'not part of projection freshness', 'utf8');
    const dirtyTree = await updateProjectionCacheIncremental('orbit', {
      projectPath: repo,
      baseDir: cacheRoot,
      completionLogPath,
      getPromptRowsPaged,
    });
    assert.equal(dirtyTree.rebuildStats.path, 'state-unchanged');

    rows.push({
      id: 2,
      prompt_number: '2',
      status: 'completed',
      model: 'test-model',
      metadata: '{}',
      content: '[Orbit] Prompt #2 — Second implementation\ncomplexity: low',
      started_at: '2026-07-02 00:01:00',
      completed_at: '2026-07-02 00:01:01',
      expected_outcome: null,
      terminal_reason: null,
    });
    writeFileSync(join(repo, 'b.txt'), 'two', 'utf8');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #2 — Second implementation']);

    const second = await updateProjectionCacheIncremental('orbit', {
      projectPath: repo,
      baseDir: cacheRoot,
      completionLogPath,
      getPromptRowsPaged,
    });

    assert.equal(second.rebuildStats.path, 'patch');
    assert.deepEqual(second.entries.map((entry) => entry.number).sort(), ['1', '2']);
    assert.equal(second.entries.find((entry) => entry.number === '1')?.commit, first.entries[0].commit);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('updateProjectionCacheIncremental patches only the changed row on same HEAD (db change, no new commit)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-projection-samehead-'));
  const repo = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const completionLogPath = join(repo, 'COMPLETION_LOG.md');
  mkdirSync(repo, { recursive: true });

  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'orbit@example.test']);
    git(repo, ['config', 'user.name', 'Orbit Test']);

    writeFileSync(join(repo, 'a.txt'), 'one', 'utf8');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #1 — First implementation']);
    writeFileSync(join(repo, 'b.txt'), 'two', 'utf8');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #2 — Second implementation']);
    writeFileSync(completionLogPath, '# Completion Log\n', 'utf8');

    const rows = [
      { id: 1, prompt_number: '1', status: 'completed', model: 'm', metadata: '{}', content: '[Orbit] Prompt #1 — First implementation', started_at: '2026-07-02 00:00:00', completed_at: '2026-07-02 00:00:01', expected_outcome: null, terminal_reason: null },
      { id: 2, prompt_number: '2', status: 'running', model: 'm', metadata: '{}', content: '[Orbit] Prompt #2 — Second implementation', started_at: '2026-07-02 00:01:00', completed_at: null, expected_outcome: null, terminal_reason: null },
    ];
    const getPromptRowsPaged = () => rows;

    const first = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });
    assert.equal(first.rebuildStats.path, 'full');
    assert.ok(first.rowSignatures && first.rowSignatures['2'], 'first build persists per-row signatures');
    const prevEntry1Commit = first.entries.find((e) => e.number === '1')?.commit;

    // Same HEAD, but row #2 flips running -> completed (a finalize). No new commit.
    rows[1] = { ...rows[1], status: 'completed', completed_at: '2026-07-02 00:02:00' };
    const second = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });

    assert.equal(second.rebuildStats.path, 'same-head-patch');
    assert.equal(second.rebuildStats.patched, 1); // only #2 changed
    assert.deepEqual(second.entries.map((e) => e.number).sort(), ['1', '2']);
    // #1 carried over from the prior cache untouched (same commit hash).
    assert.equal(second.entries.find((e) => e.number === '1')?.commit, prevEntry1Commit);
    // #2 signature updated so a subsequent no-op resolves to state-unchanged.
    assert.notEqual(second.rowSignatures['2'], first.rowSignatures['2']);

    // A follow-up with no further change must now short-circuit (no rebuild at all).
    const third = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });
    assert.equal(third.rebuildStats.path, 'state-unchanged');

    // A report_summary can arrive after the projection was already cached. With
    // HEAD and every other row field unchanged, it must invalidate the row
    // signature and rehydrate the existing entry on the next worker rebuild.
    rows[1] = { ...rows[1], report_summary: 'Rich summary added after the original projection.' };
    const rehydrated = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });
    assert.equal(rehydrated.rebuildStats.path, 'same-head-patch');
    assert.equal(rehydrated.rebuildStats.patched, 1);
    assert.equal(rehydrated.entries.find((e) => e.number === '2')?.notes, 'Rich summary added after the original projection.');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('same-head delta survives a numberless row (does not disable signatures for the whole project)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-projection-robust-'));
  const repo = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const completionLogPath = join(repo, 'COMPLETION_LOG.md');
  mkdirSync(repo, { recursive: true });

  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'orbit@example.test']);
    git(repo, ['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(repo, 'a.txt'), 'one', 'utf8');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #1 — First implementation']);
    writeFileSync(join(repo, 'b.txt'), 'two', 'utf8');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #2 — Second implementation']);
    writeFileSync(completionLogPath, '# Completion Log\n', 'utf8');

    // One row has NO prompt number — under the old all-or-nothing rule this wiped out
    // signatures for the entire project and the delta never engaged (the real orbit bug).
    const rows = [
      { id: 1, prompt_number: '1', status: 'completed', model: 'm', metadata: '{}', content: '[Orbit] Prompt #1 — First implementation', started_at: '2026-07-02 00:00:00', completed_at: '2026-07-02 00:00:01', expected_outcome: null, terminal_reason: null },
      { id: 2, prompt_number: '2', status: 'running', model: 'm', metadata: '{}', content: '[Orbit] Prompt #2 — Second implementation', started_at: '2026-07-02 00:01:00', completed_at: null, expected_outcome: null, terminal_reason: null },
      { id: 99, prompt_number: null, status: 'pending', model: 'm', metadata: '{}', content: 'unnumbered stub', started_at: null, completed_at: null, expected_outcome: null, terminal_reason: null },
    ];
    const getPromptRowsPaged = () => rows;

    const first = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });
    assert.equal(first.rebuildStats.path, 'full');
    assert.ok(first.rowSignatures && first.rowSignatures['1'] && first.rowSignatures['2'], 'signatures written despite a numberless row');

    // Change a numbered row on same HEAD → the delta engages (numberless row unchanged).
    rows[1] = { ...rows[1], status: 'completed', completed_at: '2026-07-02 00:02:00' };
    const patched = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });
    assert.equal(patched.rebuildStats.path, 'same-head-patch');
    assert.equal(patched.rebuildStats.patched, 1);

    // Change the NUMBERLESS row → can't map it to a single entry, so fall back safely.
    rows[2] = { ...rows[2], status: 'failed' };
    const fellBack = await updateProjectionCacheIncremental('orbit', { projectPath: repo, baseDir: cacheRoot, completionLogPath, getPromptRowsPaged });
    assert.equal(fellBack.rebuildStats.path, 'same-head');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

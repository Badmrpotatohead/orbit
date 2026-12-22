import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { ensureGitExcludeEntryAsync } from '../src/git-exclude.js';

const root = resolve(import.meta.dirname, '..');
const worktreeSource = await readFile(join(root, 'src', 'worktree-run-isolation.js'), 'utf8');
const spawnSource = await readFile(join(root, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');

function between(source, start, end) {
  const startAt = source.indexOf(start);
  assert.notEqual(startAt, -1, `missing start marker: ${start}`);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.notEqual(endAt, -1, `missing end marker: ${end}`);
  return source.slice(startAt, endAt);
}

test('#6884 async git-exclude writer preserves the shared info/exclude contract', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'orbit-git-exclude-'));
  try {
    await mkdir(join(fixture, '.git', 'info'), { recursive: true });
    await writeFile(join(fixture, '.git', 'info', 'exclude'), 'existing-entry\n', 'utf8');
    assert.equal(await ensureGitExcludeEntryAsync(fixture, '.worktrees/'), true);
    assert.equal(await ensureGitExcludeEntryAsync(fixture, '.worktrees/'), true);
    const entries = await readFile(join(fixture, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(entries.split(/\r?\n/).filter(entry => entry === '.worktrees/').length, 1);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('#6884 server worktree provisioning leaves filesystem waits asynchronous', () => {
  const asyncProvisioning = between(
    worktreeSource,
    'async function provisionRunWorktreeAsyncImpl',
    'function beginLinkedDependencyProvisioning',
  );
  assert.match(asyncProvisioning, /await access\(worktreePath\)/);
  assert.match(asyncProvisioning, /await ensureGitExcludeEntryAsync\(/);
  assert.match(asyncProvisioning, /await mkdir\(/);
  assert.match(asyncProvisioning, /await writeFile\(/);
  assert.doesNotMatch(asyncProvisioning, /existsSync\(worktreePath\)|mkdirSync\(dirname\(worktreePath\)|writeFileSync\(join\(worktreePath, RUN_OWNER_MARKER\)/);
});

test('#6884 measures the pre-claim marker scan and yields registration bookkeeping', () => {
  const preClaim = between(spawnSource, "classifyLaunchPreflightGate('merge-marker-scan');", 'if (!markerScan.ok)');
  assert.match(preClaim, /stage: 'pre_claim_marker_scan'/);
  assert.match(preClaim, /runLaunchPreflightStage\(/);

  const apiRegistration = between(spawnSource, "await _enterLaunchStage('process_registration');", 'if (_apiCliLockAcquired)');
  assert.match(apiRegistration, /stage: 'api_process_owner_write_ahead'/);
  assert.match(apiRegistration, /await yieldLaunchPreflight\(\)/);

  const ptyRegistration = between(spawnSource, 'if (!_verifiedRegistration.ok) {', '_childObservation = _ensureChildObservation(child);');
  assert.match(ptyRegistration, /await yieldLaunchPreflight\(\)/);
});

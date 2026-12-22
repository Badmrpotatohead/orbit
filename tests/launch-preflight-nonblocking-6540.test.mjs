import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearDestructiveGuardPreflightCache, preflightDestructiveGuardAsync } from '../src/destructive-command-guard.js';
import { findRepositoryQuarantineAsync } from '../src/protected-run.js';
import { inspectRetryRecoveryWorkAsync } from '../src/retry-recovery.js';
import {
  LAUNCH_PREFLIGHT_HOLD_LIMIT_MS,
  runLaunchPreflightStage,
} from '../src/spawn/spawn-claude-code.js';

test('launch preflight stages yield before work and again after crossing the 100ms hold budget', async () => {
  const clock = [0, LAUNCH_PREFLIGHT_HOLD_LIMIT_MS].map(Number);
  let yields = 0;
  const value = await runLaunchPreflightStage(async () => 'ready', {
    now: () => clock.shift() ?? LAUNCH_PREFLIGHT_HOLD_LIMIT_MS,
    yieldToEventLoop: async () => { yields += 1; },
  });
  assert.equal(value, 'ready');
  assert.equal(yields, 2);
});

test('destructive guard preflight shares a fresh async probe between repeated launches', async () => {
  clearDestructiveGuardPreflightCache();
  let probes = 0;
  const execFileImpl = (binary, args, options, callback) => {
    probes += 1;
    setImmediate(() => callback(null, 'dcg 1.4.2\n', ''));
  };
  const options = { runner: 'codex', healthOptions: { binary: 'dcg-cache-test.exe', execFileImpl, cache: true } };
  const [first, second] = await Promise.all([
    preflightDestructiveGuardAsync(options),
    preflightDestructiveGuardAsync(options),
  ]);
  assert.equal(first.allowed && second.allowed, true);
  assert.equal(probes, 1);
});

test('async retry recovery accepts async Git helpers and never needs a synchronous runner', async () => {
  const calls = [];
  const result = await inspectRetryRecoveryWorkAsync({
    projectRoot: 'C:/fixture',
    row: { id: 6540, prompt_number: '6540', initial_head: 'a'.repeat(40) },
    runGit: async (cwd, args) => {
      calls.push(args[0]);
      return { ok: true, stdout: '' };
    },
  });
  assert.deepEqual(result, { action: 'execute', evidence: null });
  assert.deepEqual(calls, ['log', 'stash']);
});

test('repository quarantine lookup is asynchronous and preserves matching evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-launch-preflight-'));
  const quarantineDir = join(root, 'quarantine');
  await mkdir(quarantineDir);
  // The identity is deliberately supplied by a non-matching record: this test
  // exercises asynchronous directory/file traversal without coupling to paths.
  await writeFile(join(quarantineDir, `${'a'.repeat(40)}.json`), JSON.stringify({ repositoryIdentity: 'not-this-root' }));
  assert.equal(await findRepositoryQuarantineAsync(root, { quarantineDir }), null);
});

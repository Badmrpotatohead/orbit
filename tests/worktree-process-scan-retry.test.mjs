// Measured 2026-08-21 batch: THREE slot-launch casualties from one root cause.
// The Windows process-free probe (Get-CimInstance … ConvertTo-Json) is a
// SINGLE-SHOT call whose failure modes under boot load are transient — a cold
// PowerShell start racing several provisioning runs returns truncated or
// garbled JSON, or times out entirely. The probe fails CLOSED (correct), so
// each transient miss quarantined a slot and blocked a launch:
//   q10828 — "worktree_preparation timed out after 73515ms"
//   q10827 — "Dependency pool slot 1 NOT returned … invalid JSON output"
//   hfi S1/S2/S3 — three slots wedged in cleanup-pending for an hour.
// The probe is READ-ONLY, so a bounded retry is safe. Fail-closed still holds:
// only after every attempt misses does the inspection stay inconclusive.
import test from 'node:test';
import assert from 'node:assert/strict';

import { detectLiveProcessesRootedInWorktree } from '../src/live-worktree-processes.js';

const WORKTREE = 'C:\\Sivants Projects\\BLC\\.worktrees\\dependency-pool\\slot-2';
const GOOD_JSON = JSON.stringify([{
  ProcessId: 4242,
  Name: 'node.exe',
  ExecutablePath: 'C:\\Sivants Projects\\BLC\\.worktrees\\dependency-pool\\slot-2\\tools\\node.exe',
  CommandLine: 'node.exe build.js',
}]);

function fakeExecFileScript(responses) {
  const calls = [];
  const impl = (command, args, options, callback) => {
    calls.push({ command, args });
    const next = responses.shift();
    setImmediate(() => callback(next.error || null, next.stdout || '', next.stderr || ''));
  };
  return { impl, calls };
}

test('a transient garbled scan retries and recovers instead of quarantining the slot', async () => {
  const { impl, calls } = fakeExecFileScript([
    { stdout: '{"ProcessId": 4242, "Name": "nod' },
    { stdout: GOOD_JSON },
  ]);
  const result = await detectLiveProcessesRootedInWorktree({
    worktreePath: WORKTREE, execFileImpl: impl,
  });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.processes.length, 1);
  assert.equal(result.processes[0].pid, 4242);
  assert.equal(calls.length, 2, 'exactly one retry');
});

test('an errored scan (timeout/exit) also retries', async () => {
  const { impl, calls } = fakeExecFileScript([
    { error: Object.assign(new Error('Command failed: powershell.exe'), {}) },
    { stdout: GOOD_JSON },
  ]);
  const result = await detectLiveProcessesRootedInWorktree({
    worktreePath: WORKTREE, execFileImpl: impl,
  });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.processes.length, 1);
  assert.equal(calls.length, 2);
});

test('persistent failure still fails closed after bounded attempts', async () => {
  const { impl, calls } = fakeExecFileScript([
    { stdout: 'garbage {{' },
    { stdout: 'garbage {' },
    { stdout: 'garbage' },
  ]);
  const result = await detectLiveProcessesRootedInWorktree({
    worktreePath: WORKTREE, execFileImpl: impl,
  });
  assert.equal(result.processes.length, 0, 'fail-closed is preserved');
  assert.equal(result.diagnostics.length, 1);
  assert.match(result.diagnostics[0].error, /invalid JSON output/);
  assert.equal(calls.length, 3, 'bounded attempts — no runaway retry');
});

test('a clean first scan never pays a retry', async () => {
  const { impl, calls } = fakeExecFileScript([{ stdout: GOOD_JSON }]);
  const result = await detectLiveProcessesRootedInWorktree({
    worktreePath: WORKTREE, execFileImpl: impl,
  });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.processes.length, 1);
  assert.equal(calls.length, 1);
});

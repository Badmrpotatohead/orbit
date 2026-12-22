// #8031 — on 2026-10-05 at 17:43 system-node discovery answered with the bare
// string "node.exe": the absolute Program Files probe failed under launch load
// and a bare 'node.exe' candidate answered through PATH. Codex hook pretrust
// refuses a relative node path, so every Codex launch in the next five minutes
// (the positive cache TTL) ran headless at metered rates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import vm from 'node:vm';
import { cliDiscoveryPlan, discoverCli, resetCliDiscoveryForTests } from '../src/cli-discovery.js';
import { resetScanExecutorForTests } from '../src/scan-executor.js';

test.after(async () => { await resetScanExecutorForTests(); });

test('#8031 every system-node candidate is an absolute path', () => {
  const plan = cliDiscoveryPlan('systemNode', {
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
  });
  assert.ok(plan.candidates.length > 0);
  for (const candidate of plan.candidates) assert.ok(isAbsolute(candidate), `relative candidate: ${candidate}`);
});

test('#8031 when the preferred candidates fail, PATH lookup still answers with an absolute path', {
  skip: process.platform !== 'win32' && 'Windows candidate list',
}, async () => {
  resetCliDiscoveryForTests();
  const empty = mkdtempSync(join(tmpdir(), 'system-node-8031-'));
  try {
    // Both Program Files candidates now point at a directory with no node.exe.
    const result = await discoverCli('systemNode', { env: { ProgramFiles: empty, 'ProgramFiles(x86)': empty } });
    if (!result.path) return; // no node on PATH on this machine: nothing to resolve
    assert.equal(result.reason, 'resolved:path-lookup');
    assert.ok(isAbsolute(result.path), `relative answer: ${result.path}`);
  } finally {
    assert.ok(resolve(empty).startsWith(resolve(tmpdir()) + sep));
    rmSync(empty, { recursive: true, force: true });
    resetCliDiscoveryForTests();
  }
});

test('#8031 a failed node probe retries the launch; a settled answer proceeds', async () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = source.indexOf('const _codexNodeDiscovery = await resolveSystemNodeAsync({ detailed: true });');
  const end = source.indexOf('let _codexSpawnBin = codexBin;', start);
  assert.ok(start > 0 && end > start, 'node discovery block not found');
  const body = source.slice(start, end);

  const cases = [
    { discovery: { path: null, reason: 'probe-failed:ETIMEDOUT' }, retried: true },
    { discovery: { path: null, reason: 'no-candidate-answered' }, retried: false },
    { discovery: { path: 'C:\\Program Files\\nodejs\\node.exe', reason: 'resolved:candidate' }, retried: false },
  ];
  for (const { discovery, retried } of cases) {
    const calls = { pending: 0, exit: null, completed: 0, unlocked: 0 };
    const context = {
      row: { id: 31 }, sessionId: 'fixture-8031', log: () => {},
      resolveSystemNodeAsync: async (options) => {
        assert.equal(options?.detailed, true);
        return discovery;
      },
      _completeLaunchStage: () => { calls.completed++; },
      releasePreSpawnClaimToPending: (reason) => { calls.pending++; assert.match(reason, /probe-failed/); },
      releaseLock: () => { calls.unlocked++; },
      _exitPreRegistration: (stage) => { calls.exit = stage; return 'exited'; },
    };
    const outcome = await vm.runInNewContext(`(async () => { ${body}; return { proceeded: true, nodeBin: _codexNodeBin }; })()`, context);
    if (retried) {
      assert.equal(outcome, 'exited');
      assert.deepEqual(calls, { pending: 1, exit: 'system-node-resolution', completed: 1, unlocked: 1 });
    } else {
      assert.equal(outcome.proceeded, true);
      assert.equal(outcome.nodeBin, discovery.path);
      assert.equal(calls.pending, 0);
    }
  }
});

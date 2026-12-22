// #8555 — a timed-out OpenCode config probe must not be re-spawned on every
// peek. Measured on ChrisPC 2026-11-19: `opencode CLI did not report a resolved
// config: probe-failed:ETIMEDOUT` every ~2s (225 in one hour). Each timeout ran
// a `taskkill /T` tree kill, which costs a full Win32_Process WMI scan, and
// WmiPrvSE sat at 64-75% CPU until Orbit was closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { resetScanExecutorForTests } from '../src/scan-executor.js';
import {
  CLI_DISCOVERY_TARGETS, defineCliDiscoveryTarget, discoverCli, peekCli, resetCliDiscoveryForTests,
} from '../src/cli-discovery.js';

test.after(async () => { await resetScanExecutorForTests(); });

// A candidate that records each spawn, then hangs past the probe bound.
function hangingTarget(id, marker, extra = {}) {
  const script = `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); setTimeout(() => {}, 30000);`;
  return defineCliDiscoveryTarget(id, {
    label: id, providerCli: false, candidates: () => [process.execPath],
    args: ['-e', script], timeoutMs: 400, captureStdout: true, ...extra,
  });
}
const spawns = marker => (existsSync(marker) ? readFileSync(marker, 'utf8').length : 0);

async function withTemp(fn) {
  const root = mkdtempSync(join(tmpdir(), 'probe-failure-8555-'));
  try { await fn(root); } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, { recursive: true, force: true });
  }
}

test('#8555 the built-in OpenCode config target keeps a failed probe as its answer', () => {
  assert.equal(CLI_DISCOVERY_TARGETS.opencodeConfig.cacheProbeFailure, true);
  // Installation targets keep #8017's rule: a failed probe is not "not installed".
  assert.notEqual(CLI_DISCOVERY_TARGETS.opencode.cacheProbeFailure, true);
  assert.notEqual(CLI_DISCOVERY_TARGETS.codex?.cacheProbeFailure, true);
});

test('#8555 a timed-out config probe is cached: later discovers and peeks do not spawn again', async () => {
  await withTemp(async root => {
    resetCliDiscoveryForTests();
    const marker = join(root, 'spawns.txt');
    hangingTarget('config-timeout-8555', marker, { cacheProbeFailure: true });

    const first = await discoverCli('config-timeout-8555');
    assert.equal(first.state, 'unavailable');
    assert.match(first.reason, /^probe-failed:ETIMEDOUT/);
    assert.equal(spawns(marker), 1);

    for (let i = 0; i < 5; i++) {
      const again = await discoverCli('config-timeout-8555');
      assert.equal(again.state, 'unavailable');
      assert.match(again.reason, /^probe-failed:ETIMEDOUT/);
      const peeked = peekCli('config-timeout-8555');
      assert.equal(peeked.state, 'unavailable');
      assert.equal(peeked.fresh, true);
    }
    // Give any background refresh a peek might have started time to spawn.
    await new Promise(r => setTimeout(r, 600));
    assert.equal(spawns(marker), 1, 'a cached probe failure must not re-spawn the CLI');

    // An explicit force still re-probes (operator Retry / settings Test).
    await discoverCli('config-timeout-8555', { force: true });
    assert.equal(spawns(marker), 2);
  });
});

test('#8555 targets without the flag keep #8017: a timed-out probe is re-probed', async () => {
  await withTemp(async root => {
    resetCliDiscoveryForTests();
    const marker = join(root, 'spawns.txt');
    hangingTarget('install-timeout-8555', marker);
    const first = await discoverCli('install-timeout-8555');
    assert.match(first.reason, /^probe-failed:ETIMEDOUT/);
    await discoverCli('install-timeout-8555');
    assert.equal(spawns(marker), 2, 'installation probes must not cache an infrastructure failure');
  });
});

test('#8555 a caller cancellation is never cached, even for a cacheProbeFailure target', async () => {
  await withTemp(async root => {
    resetCliDiscoveryForTests();
    const marker = join(root, 'spawns.txt');
    hangingTarget('config-cancel-8555', marker, { cacheProbeFailure: true });
    const abort = new AbortController();
    const pending = discoverCli('config-cancel-8555', { signal: abort.signal });
    setTimeout(() => abort.abort(new Error('fixture cancelled')), 50);
    const cancelled = await pending;
    assert.equal(cancelled.cancelled, true);
    const peeked = peekCli('config-cancel-8555');
    assert.notEqual(peeked.fresh, true, 'a cancelled probe must not become a fresh cached answer');
  });
});

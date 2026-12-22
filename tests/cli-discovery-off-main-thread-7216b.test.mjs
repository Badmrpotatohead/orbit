// Prompt #7216b — CLI discovery, authentication-status inspection and
// runner-model lookup must not create processes on the server thread.
//
// The tripwire tests below are the load-bearing ones. Everything else in this
// area has regressed the same way: a resolver is made `async`, the profile
// changes shape, and the stall stays exactly where it was because an
// asynchronous child-process API still runs CreateProcess on the calling
// thread. So each converted path is fenced with the WIDE tripwire — which
// refuses asynchronous process creation too — and the pre-conversion call shape
// is exercised inside the same fence to show the fence can actually see it.
//
// Nothing here launches, restarts or talks to the operator's Orbit. The
// simulated CLIs are small scripts written into a temp directory and executed
// by this test's own node binary.

import './helpers/temp-orbit-logging.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync as rawExecSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  MainThreadSubprocessError,
  ServerThreadSyncSubprocessError,
  resetServerThreadTripwireForTests,
  serverThreadTripwireDiagnostics,
  withoutMainThreadSubprocesses,
  withoutServerThreadSubprocesses,
} from '../src/server-thread-subprocess-tripwire.js';
import { execFile as fencedExecFile, execSync as fencedExecSync } from '../src/instrumented-child-process.js';
import {
  CLI_DISCOVERY_STATE,
  cliDiscoveryDiagnostics,
  cliDiscoveryPlan,
  defineCliDiscoveryTarget,
  discoverCli,
  invalidateCliDiscovery,
  peekCli,
  resetCliDiscoveryForTests,
} from '../src/cli-discovery.js';
import { runScanTaskInWorker, scanExecutorDiagnostics } from '../src/scan-executor.js';
import { getCodexAuthStatus } from '../src/codex-auth-status.js';
import { configuredRunnerModel, configuredRunnerModelAsync, runnerDefaultModelId } from '../src/agent-sessions/runner-model-catalog.js';

// ── simulated CLIs ──────────────────────────────────────────────────────────
const workDir = mkdtempSync(join(tmpdir(), 'orbit-7216b-'));
process.on('exit', () => { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best-effort */ } });

function script(name, body) {
  const path = join(workDir, name);
  writeFileSync(path, body, 'utf8');
  return path;
}

const FAST_CLI = script('fast.cjs', 'process.stdout.write("1.2.3\\n");\n');
const SLOW_CLI = script('slow.cjs', 'setTimeout(() => { process.stdout.write("9.9.9\\n"); }, 3000);\n');
const MALFORMED_CLI = script('malformed.cjs', 'process.stdout.write("\\u0000not a version\\n"); process.exit(0);\n');
const BROKEN_CLI = script('broken.cjs', 'process.stderr.write("boom\\n"); process.exit(3);\n');
// Records its own pid so a test can prove the child was actually reaped and
// not merely abandoned with its promise settled.
const HANGING_PID_FILE = join(workDir, 'hanging.pid');
const HANGING_CLI = script('hanging.cjs',
  'require("node:fs").writeFileSync(' + JSON.stringify(HANGING_PID_FILE) + ', String(process.pid));\n'
  + 'setInterval(() => {}, 1000);\n');
const MISSING_CLI = join(workDir, 'definitely-not-here.cjs');
const CONFIG_CLI = script('config.cjs', 'process.stdout.write(JSON.stringify({ model: "openrouter/real/pick" }));\n');

/** Poll until a pid is gone; the tree kill is asynchronous by nature. */
async function waitForProcessExit(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { process.kill(pid, 0); } catch { return; }
    if (Date.now() > deadline) assert.fail(`process ${pid} was still alive ${timeoutMs}ms after cancellation`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** A discovery target that runs one of the simulated CLIs under this node. */
function defineSimulatedTarget(id, scriptPath, extra = {}) {
  return defineCliDiscoveryTarget(id, {
    providerCli: false, // Local fixture scripts, permitted in sandbox test runs.
    label: id,
    candidates: () => [process.execPath],
    args: [scriptPath],
    ...extra,
  });
}

test.beforeEach(() => {
  resetCliDiscoveryForTests();
  resetServerThreadTripwireForTests();
});

test('temporary logger config permits declared local tools while new provider targets stay paused', async () => {
  defineCliDiscoveryTarget('fixture-provider', { candidates: () => [process.execPath] });
  const paused = await discoverCli('fixture-provider');
  assert.equal(paused.state, CLI_DISCOVERY_STATE.UNAVAILABLE);
  assert.match(paused.reason, /Provider checks are paused/);
  assert.equal(paused.attempts, 0);
  defineSimulatedTarget('fixture-local', FAST_CLI);
  assert.equal((await discoverCli('fixture-local')).state, CLI_DISCOVERY_STATE.AVAILABLE);
});

// ── 1. the tripwire itself ──────────────────────────────────────────────────

test('the wide fence sees BOTH synchronous and asynchronous process creation', async () => {
  // The shape resolveSystemNode / resolveCodexBinary used before conversion.
  await assert.rejects(
    () => withoutMainThreadSubprocesses('pre-conversion-sync', async () => {
      fencedExecSync(`"${process.execPath}" ${JSON.stringify(FAST_CLI)}`, { stdio: 'pipe', timeout: 5000 });
    }),
    ServerThreadSyncSubprocessError,
  );

  // The shape the ...Async twins used. This is the one a narrow tripwire misses.
  await assert.rejects(
    () => withoutMainThreadSubprocesses('pre-conversion-async', async () => {
      await promisify(fencedExecFile)(process.execPath, [FAST_CLI]);
    }),
    MainThreadSubprocessError,
  );

  // An asynchronous spawn is NOT a violation for a fence that only asked about
  // synchronous ones, so the six pre-existing fences keep their contract.
  await withoutServerThreadSubprocesses('legacy-narrow-fence', async () => {
    await promisify(fencedExecFile)(process.execPath, [FAST_CLI]);
  });

  assert.equal(serverThreadTripwireDiagnostics().violationCount, 2);
});

test('converted discovery passes the wide fence and still answers correctly', async () => {
  defineSimulatedTarget('probe-fast', FAST_CLI);
  const found = await withoutMainThreadSubprocesses('converted-discovery', async () => {
    return discoverCli('probe-fast');
  });
  assert.equal(found.state, CLI_DISCOVERY_STATE.AVAILABLE);
  assert.equal(found.path, process.execPath);
  assert.equal(serverThreadTripwireDiagnostics().violationCount, 0);
});

test('the real built-in targets create no process on this thread', async () => {
  await withoutMainThreadSubprocesses('built-in-targets', async () => {
    for (const id of ['systemNode', 'codex', 'antigravity', 'grok', 'opencodeConfig']) {
      const found = await discoverCli(id);
      assert.ok(
        found.state === CLI_DISCOVERY_STATE.AVAILABLE || found.state === CLI_DISCOVERY_STATE.UNAVAILABLE,
        `${id} must settle, got ${found.state}`,
      );
    }
  });
  assert.equal(serverThreadTripwireDiagnostics().violationCount, 0);
});

test('the read-only Git path in the credential guard creates no process on this thread', async () => {
  const { protectCredentialBearingProjectPaths } = await import('../src/project-credential-guard.js');
  const repo = join(workDir, 'repo');
  mkdirSync(repo, { recursive: true });
  rawExecSync('git init -q', { cwd: repo, stdio: 'ignore' });

  const report = await withoutMainThreadSubprocesses('credential-guard', async () => {
    return protectCredentialBearingProjectPaths(repo);
  });
  assert.equal(report.repository, true);
  assert.equal(report.gitUnavailable, false);
  assert.deepEqual(report.trackedPaths, []);
  assert.equal(serverThreadTripwireDiagnostics().violationCount, 0);
});

// ── 2. injected slow, missing, malformed and hanging CLIs ───────────────────

test('a missing CLI is unavailable, with no invented path', async () => {
  defineSimulatedTarget('probe-missing', MISSING_CLI);
  const found = await discoverCli('probe-missing');
  assert.equal(found.state, CLI_DISCOVERY_STATE.UNAVAILABLE);
  assert.equal(found.path, null);
});

test('a CLI that exits non-zero is unavailable', async () => {
  defineSimulatedTarget('probe-broken', BROKEN_CLI);
  const found = await discoverCli('probe-broken');
  assert.equal(found.state, CLI_DISCOVERY_STATE.UNAVAILABLE);
  assert.equal(found.path, null);
});

test('malformed output with a zero exit is still an installed CLI', async () => {
  // Exit status decides installation; unreadable output does not turn a present
  // binary into an absent one, and it must not throw either.
  defineSimulatedTarget('probe-malformed', MALFORMED_CLI);
  const found = await discoverCli('probe-malformed');
  assert.equal(found.state, CLI_DISCOVERY_STATE.AVAILABLE);
});

test('a slow CLI still resolves, and a hanging one is bounded and killed', async () => {
  defineSimulatedTarget('probe-slow', SLOW_CLI);
  const slow = await discoverCli('probe-slow');
  assert.equal(slow.state, CLI_DISCOVERY_STATE.AVAILABLE);

  defineSimulatedTarget('probe-hanging', HANGING_CLI, { timeoutMs: 1_000 });
  const startedAt = Date.now();
  const hanging = await discoverCli('probe-hanging');
  const elapsed = Date.now() - startedAt;
  assert.equal(hanging.state, CLI_DISCOVERY_STATE.UNAVAILABLE);
  assert.ok(elapsed < 10_000, `a hanging CLI must be bounded, took ${elapsed}ms`);
  // The deadline must reap the child, not just stop waiting for it.
  await waitForProcessExit(Number(readFileSync(HANGING_PID_FILE, 'utf8').trim()));
});

// ── 3. coalescing and effective-input distinctness ──────────────────────────

test('concurrent identical lookups share one probe', async () => {
  defineSimulatedTarget('probe-shared', SLOW_CLI);
  const before = cliDiscoveryDiagnostics();
  const results = await Promise.all([
    discoverCli('probe-shared'),
    discoverCli('probe-shared'),
    discoverCli('probe-shared'),
    discoverCli('probe-shared'),
  ]);
  const after = cliDiscoveryDiagnostics();
  assert.equal(after.discoveriesStarted - before.discoveriesStarted, 1);
  assert.equal(after.discoveriesCoalesced - before.discoveriesCoalesced, 3);
  for (const result of results) assert.equal(result.state, CLI_DISCOVERY_STATE.AVAILABLE);
});

test('different effective configurations remain distinct lookups', async () => {
  defineSimulatedTarget('probe-config', FAST_CLI);
  const base = await discoverCli('probe-config');
  assert.equal(base.state, CLI_DISCOVERY_STATE.AVAILABLE);

  // A configured executable location is a different question, not a cache hit.
  const overridden = await discoverCli('probe-config', { executablePath: MISSING_CLI });
  assert.equal(overridden.state, CLI_DISCOVERY_STATE.UNAVAILABLE);
  assert.notEqual(
    cliDiscoveryPlan('probe-config').key,
    cliDiscoveryPlan('probe-config', { executablePath: MISSING_CLI }).key,
  );

  // A changed environment is also a different question.
  assert.notEqual(
    cliDiscoveryPlan('codex').key,
    cliDiscoveryPlan('codex', { env: { ...process.env, PATH: `${process.env.PATH || ''}${join(workDir, 'extra')}` } }).key,
  );

  // The original answer survived the second, different lookup.
  assert.equal(peekCli('probe-config').state, CLI_DISCOVERY_STATE.AVAILABLE);
});

// ── 4. bounded caching, invalidation, cancellation ──────────────────────────

test('a positive answer is reused rather than re-probed', async () => {
  defineSimulatedTarget('probe-cached', FAST_CLI);
  await discoverCli('probe-cached');
  const started = cliDiscoveryDiagnostics().discoveriesStarted;
  await discoverCli('probe-cached');
  await discoverCli('probe-cached');
  assert.equal(cliDiscoveryDiagnostics().discoveriesStarted, started);
});

test('a negative answer is cached, and bounded rather than permanent', async () => {
  defineSimulatedTarget('probe-negative', MISSING_CLI);
  const first = await discoverCli('probe-negative');
  assert.equal(first.state, CLI_DISCOVERY_STATE.UNAVAILABLE);

  // Bounded retries: a second immediate lookup does not re-probe.
  const started = cliDiscoveryDiagnostics().discoveriesStarted;
  await discoverCli('probe-negative');
  assert.equal(cliDiscoveryDiagnostics().discoveriesStarted, started);

  // Bounded freshness: the negative TTL is far shorter than the positive one,
  // which is what lets a CLI installed while Orbit runs still be found.
  const diagnostics = cliDiscoveryDiagnostics();
  assert.ok(diagnostics.negativeTtlMs > 0);
  assert.ok(diagnostics.negativeTtlMs < diagnostics.positiveTtlMs);

  // And `force` overrides it explicitly.
  await discoverCli('probe-negative', { force: true });
  assert.equal(cliDiscoveryDiagnostics().discoveriesStarted, started + 1);
});

test('invalidation drops what discovery recorded', async () => {
  defineSimulatedTarget('probe-invalidate', FAST_CLI);
  await discoverCli('probe-invalidate');
  assert.equal(peekCli('probe-invalidate').state, CLI_DISCOVERY_STATE.AVAILABLE);

  assert.equal(invalidateCliDiscovery('probe-invalidate', 'test'), 1);
  // Nothing recorded, so a synchronous surface reports PENDING — not
  // "unavailable", which would be a false negative.
  const state = peekCli('probe-invalidate').state;
  assert.ok(
    state === CLI_DISCOVERY_STATE.PENDING || state === CLI_DISCOVERY_STATE.AVAILABLE,
    `expected pending or a completed refresh, got ${state}`,
  );
});

test('a cancelled discovery settles, kills its child, and leaves the executor usable', async () => {
  defineSimulatedTarget('probe-cancel', HANGING_CLI);
  const controller = new AbortController();
  const probe = discoverCli('probe-cancel', { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('caller went away')), 150);
  const found = await probe;

  // Cancellation is not evidence of absence; it is recorded as such.
  assert.equal(found.state, CLI_DISCOVERY_STATE.UNAVAILABLE);
  assert.equal(found.path, null);
  assert.match(found.reason, /^probe-failed:/);
  assert.ok(scanExecutorDiagnostics().cancelled >= 1);

  // Descendant cleanup: the probe's child must be gone, not orphaned. `kill 0`
  // is a liveness check, not a signal.
  const childPid = Number(readFileSync(HANGING_PID_FILE, 'utf8').trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0, 'the hanging CLI should have recorded its pid');
  await waitForProcessExit(childPid);

  // The worker survived: an unrelated probe still answers.
  defineSimulatedTarget('probe-after-cancel', FAST_CLI);
  const after = await discoverCli('probe-after-cancel');
  assert.equal(after.state, CLI_DISCOVERY_STATE.AVAILABLE);
});

test('the scan executor task refuses an unreviewed task name', async () => {
  const result = await runScanTaskInWorker('rm-rf', {});
  assert.equal(result.status, -1);
  assert.match(result.error.message, /unsupported scan executor task/);
});

// ── 5. authentication and model semantics ───────────────────────────────────

test('Codex authentication is decided by the credentials file, never by discovery', async () => {
  const home = join(workDir, 'codex-home');
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'x' } }), 'utf8');

  // Discovery says the binary is absent. Authentication must still be true, and
  // `binaryFound` must report absence separately.
  const status = getCodexAuthStatus({ homeDir: home, resolveBinary: () => null });
  assert.equal(status.authenticated, true);
  assert.equal(status.binaryFound, false);

  // And with no resolver at all — the shape a pending discovery produces —
  // `binaryFound` is null rather than false.
  const pending = getCodexAuthStatus({ homeDir: home });
  assert.equal(pending.authenticated, true);
  assert.equal(pending.binaryFound, null);
});

test('a configured runner model survives, and an unconfigured one is not invented', async () => {
  const home = join(workDir, 'oc-home');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'opencode', 'opencode.json'),
    JSON.stringify({ model: { providerID: 'openrouter', modelID: 'chosen/by-operator' } }),
    'utf8',
  );
  const env = { ...process.env, XDG_CONFIG_HOME: join(home, '.config') };

  assert.equal(configuredRunnerModel({ runnerId: 'opencode', env, home }), 'openrouter/chosen/by-operator');
  assert.equal(await configuredRunnerModelAsync({ runnerId: 'opencode', env, home }), 'openrouter/chosen/by-operator');

  // #7206 removed the built-in seeded defaults. With nothing configured and no
  // CLI answer, the honest result is null — not a resurrected built-in.
  const bare = join(workDir, 'oc-empty');
  mkdirSync(bare, { recursive: true });
  const bareEnv = { ...process.env, XDG_CONFIG_HOME: join(bare, '.config') };
  const injectedFs = { readFileSync: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } };
  assert.equal(configuredRunnerModel({ runnerId: 'opencode', env: bareEnv, home: bare, fs: injectedFs }), null);
  assert.equal(runnerDefaultModelId({ runnerId: 'opencode', env: bareEnv, home: bare, fs: injectedFs }), null);

  // A runner whose catalogue DECLARES a default keeps it. That default is the
  // vendor's own launchable value, not a built-in tier profile.
  assert.equal(runnerDefaultModelId({ runnerId: 'grok' }), 'grok-4.6');
});

test('a runner model resolved through the CLI comes from the worker, not this thread', async () => {
  // #8436 — config is only requested once the OpenCode binary itself is found.
  defineSimulatedTarget('opencode', FAST_CLI);
  defineCliDiscoveryTarget('opencodeConfig', {
    providerCli: false, // Executes CONFIG_CLI, never an installed provider.
    label: 'opencode-config',
    candidates: () => [process.execPath],
    args: [CONFIG_CLI],
    captureStdout: true,
  });
  const bare = join(workDir, 'oc-cli-only');
  mkdirSync(bare, { recursive: true });
  const env = { ...process.env, XDG_CONFIG_HOME: join(bare, '.config') };

  const model = await withoutMainThreadSubprocesses('runner-model-lookup', async () => {
    return configuredRunnerModelAsync({ runnerId: 'opencode', env, home: bare });
  });
  assert.equal(model, 'openrouter/real/pick');
  assert.equal(serverThreadTripwireDiagnostics().violationCount, 0);

  // The synchronous form now reads that answer without spawning anything.
  await withoutMainThreadSubprocesses('runner-model-sync-read', async () => {
    assert.equal(configuredRunnerModel({ runnerId: 'opencode', env, home: bare }), 'openrouter/real/pick');
  });
  assert.equal(serverThreadTripwireDiagnostics().violationCount, 0);
});

// ── 6. the server stays responsive while a CLI is slow ──────────────────────

test('health requests stay responsive while a simulated CLI takes several seconds', async () => {
  defineSimulatedTarget('probe-health-slow', SLOW_CLI);

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, at: Date.now() }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const healthLatencies = [];
  let polling = true;
  const poll = (async () => {
    while (polling) {
      const startedAt = Date.now();
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      await response.json();
      healthLatencies.push(Date.now() - startedAt);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  })();

  const discoveryStartedAt = Date.now();
  const found = await discoverCli('probe-health-slow');
  const discoveryMs = Date.now() - discoveryStartedAt;
  polling = false;
  await poll;
  await new Promise(resolve => server.close(resolve));

  assert.equal(found.state, CLI_DISCOVERY_STATE.AVAILABLE);
  assert.ok(discoveryMs > 2_000, `the simulated CLI should have been slow, took ${discoveryMs}ms`);
  assert.ok(healthLatencies.length > 10, `health should have been served repeatedly, got ${healthLatencies.length}`);
  const worst = Math.max(...healthLatencies);
  assert.ok(worst < 500, `health request blocked for ${worst}ms while a CLI probe was running`);
});

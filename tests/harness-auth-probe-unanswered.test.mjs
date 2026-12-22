// A harness authentication probe that does not answer is not a missing credential.
//
// Measured 2026-10-01 (ChrisPC): rows q12590 (#7910c) and q12594 (#7931b), model
// opencode-go/deepseek-v4.1-flash, were failed terminally with "Setup Required: OpenCode
// is needs authentication — OpenCode has no OpenCode Go subscription credential" while
// `opencode auth list` listed "OpenCode Go api" and answered in < 1 s. Orbit was frozen
// ~15 s at that moment, so the 4 s probe bound expired before the probe's exit was seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import {
  HARNESS_STATUSES,
  classifyAuthProbe,
  clearHarnessProbeCache,
  inspectHarness,
  resolveHarnessRoute,
} from '../src/agent-harness-runtime.js';
import { OPENCODE_GO_PROVIDER_ID } from '../src/coding-runner-registry.js';
import { PERMISSION_POSTURES } from '../src/harness-permissions.js';
import { preflightNativeHarnessBeforeSlot } from '../src/runner-permission-preflight.js';

const GO_MISSING = 'OpenCode has no OpenCode Go subscription credential. Run `opencode auth login` and choose OpenCode Go.';
const CC_MISSING = 'Command Code account authentication is unavailable. Run `commandcode login`.';

// `auth` decides the auth-probe child: { output, code } exits, { hang: true } never does.
function harnessCli({ auth, version = '1.18.18' }) {
  return (_command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    // A hung child holds the loop open the way a live process handle would (the
    // probe's own bound timer is unref'd), and releases it when the probe kills it.
    const holdOpen = auth.hang ? setTimeout(() => {}, 10_000) : null;
    child.kill = () => { if (holdOpen) clearTimeout(holdOpen); return true; };
    const isVersion = args.includes('--version');
    process.nextTick(() => {
      if (isVersion) {
        child.stdout.emit('data', `${version}\n`);
        child.emit('exit', 0, null);
        return;
      }
      if (auth.spawnError) { child.emit('error', new Error(auth.spawnError)); return; }
      if (auth.hang) return;
      if (auth.output) child.stdout.emit('data', auth.output);
      child.emit('exit', auth.code ?? 0, null);
    });
    return child;
  };
}

const inspectOpenCodeGo = (auth, extra = {}) => inspectHarness('opencode', {
  provider: OPENCODE_GO_PROVIDER_ID, force: true, configuredPath: process.execPath, env: {},
  timeoutMs: 250, spawnImpl: harnessCli({ auth }), ...extra,
});
const inspectCommandCode = (auth) => inspectHarness('commandcode', {
  provider: 'commandcode', force: true, configuredPath: process.execPath, env: {},
  timeoutMs: 250, spawnImpl: harnessCli({ auth, version: '1.58.0' }),
});

test('classifyAuthProbe: only a clean exit is an answer, for both probe shapes', () => {
  // runBoundedProbe shapes
  assert.equal(classifyAuthProbe({ timedOut: true, code: null }, false).verdict, 'unknown');
  assert.equal(classifyAuthProbe({ timedOut: false, code: null, error: 'spawn ENOENT' }, false).verdict, 'unknown');
  assert.equal(classifyAuthProbe({ timedOut: false, code: null, signal: 'SIGKILL' }, false).verdict, 'unknown');
  assert.equal(classifyAuthProbe({ timedOut: false, code: 1, error: 'probe exited 1' }, false).verdict, 'unknown');
  assert.equal(classifyAuthProbe({ timedOut: false, code: 0 }, false).verdict, 'unauthenticated');
  assert.equal(classifyAuthProbe({ timedOut: false, code: 0 }, true).verdict, 'authenticated');
  // spawnSync shapes
  const etimedout = Object.assign(new Error('spawnSync opencode ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.equal(classifyAuthProbe({ status: null, signal: 'SIGTERM', error: etimedout }, false).verdict, 'unknown');
  assert.match(classifyAuthProbe({ status: null, error: etimedout }, false).detail, /timed out/);
  assert.equal(classifyAuthProbe({ status: 0 }, false).verdict, 'unauthenticated');
  assert.equal(classifyAuthProbe({ status: 0 }, true).verdict, 'authenticated');
  assert.equal(classifyAuthProbe(null, true).verdict, 'unknown');
});

test('OpenCode Go: a timed-out auth probe is ERROR (readiness unknown), never Needs authentication, and is not cached', async () => {
  clearHarnessProbeCache();
  const timedOut = await inspectOpenCodeGo({ hang: true });
  assert.equal(timedOut.status, HARNESS_STATUSES.ERROR);
  assert.notEqual(timedOut.status, HARNESS_STATUSES.NEEDS_AUTH);
  assert.match(timedOut.reason, /could not be checked: the authentication probe timed out/);
  assert.doesNotMatch(timedOut.reason, /no OpenCode Go subscription credential/);

  // Not cached: the very next un-forced inspection probes again and sees the credential.
  const next = await inspectHarness('opencode', {
    provider: OPENCODE_GO_PROVIDER_ID, configuredPath: process.execPath, env: {}, timeoutMs: 250,
    spawnImpl: harnessCli({ auth: { output: 'OpenCode Go api\nOpenRouter api\n' } }),
  });
  assert.equal(next.status, HARNESS_STATUSES.READY);

  // Spawn failure and a crashed (non-zero) listing are not answers either.
  assert.equal((await inspectOpenCodeGo({ spawnError: 'spawn EBUSY' })).status, HARNESS_STATUSES.ERROR);
  assert.equal((await inspectOpenCodeGo({ output: 'TypeError: boom\n', code: 1 })).status, HARNESS_STATUSES.ERROR);
});

test('OpenCode Go: a completed listing without the Go credential is still Needs authentication with the existing message', async () => {
  clearHarnessProbeCache();
  const denied = await inspectOpenCodeGo({ output: 'Anthropic\n' });
  assert.equal(denied.status, HARNESS_STATUSES.NEEDS_AUTH);
  assert.equal(denied.reason, GO_MISSING);
  const allowed = await inspectOpenCodeGo({ output: 'OpenCode Go api\n' });
  assert.equal(allowed.status, HARNESS_STATUSES.READY);
});

test('Command Code: timed-out status probe is ERROR; a completed unauthenticated status is Needs authentication', async () => {
  clearHarnessProbeCache();
  const timedOut = await inspectCommandCode({ hang: true });
  assert.equal(timedOut.status, HARNESS_STATUSES.ERROR);
  assert.match(timedOut.reason, /Command Code authentication could not be checked: the authentication probe timed out/);

  const signedOut = await inspectCommandCode({ output: 'Checking authentication status...\nNot signed in\n' });
  assert.equal(signedOut.status, HARNESS_STATUSES.NEEDS_AUTH);
  assert.equal(signedOut.reason, CC_MISSING);

  const signedIn = await inspectCommandCode({ output: 'Authentication verified\nAuthenticated as someone\n' });
  assert.equal(signedIn.status, HARNESS_STATUSES.READY);
});

test('route: an unanswered probe is a retryable launch failure, an answered refusal stays Setup Required', async () => {
  const unknown = await resolveHarnessRoute({
    requestedHarness: 'opencode', fallbackHarness: null, provider: OPENCODE_GO_PROVIDER_ID,
    inspect: async () => ({ label: 'OpenCode', status: HARNESS_STATUSES.ERROR, reason: 'OpenCode authentication could not be checked: the authentication probe timed out.' }),
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.retryable, true);
  assert.doesNotMatch(unknown.reason, /Setup Required/);
  assert.match(unknown.reason, /could not be determined/);

  const missing = await resolveHarnessRoute({
    requestedHarness: 'opencode', fallbackHarness: null, provider: OPENCODE_GO_PROVIDER_ID,
    inspect: async () => ({ label: 'OpenCode', status: HARNESS_STATUSES.NEEDS_AUTH, reason: GO_MISSING }),
  });
  assert.equal(missing.ok, false);
  assert.notEqual(missing.retryable, true);
  assert.equal(missing.reason, `Setup Required: OpenCode (Needs authentication) — ${GO_MISSING}`);

  // A fallback that did not answer makes the whole refusal retryable.
  const fallbackUnknown = await resolveHarnessRoute({
    requestedHarness: 'opencode', fallbackHarness: 'api-executor', provider: 'xai',
    inspect: async (id) => (id === 'opencode'
      ? { label: 'OpenCode', status: HARNESS_STATUSES.NOT_INSTALLED, reason: 'missing' }
      : { label: 'Orbit API Executor', status: HARNESS_STATUSES.ERROR, reason: 'probe timed out' }),
  });
  assert.equal(fallbackUnknown.retryable, true);
  assert.match(fallbackUnknown.reason, /OpenCode \(Not installed\) — missing; fallback Orbit API Executor \(Error\)/);
});

test('wording: no refusal splices a status label into "is <status>"', async () => {
  for (const status of Object.values(HARNESS_STATUSES).filter((value) => value !== HARNESS_STATUSES.READY)) {
    const route = await resolveHarnessRoute({
      requestedHarness: 'opencode', fallbackHarness: null, provider: 'xai',
      inspect: async () => ({ label: 'OpenCode', status, reason: 'why' }),
    });
    assert.doesNotMatch(route.reason, / is (needs authentication|error|not installed|incompatible|paused)\b/i, route.reason);
    assert.match(route.reason, new RegExp(`OpenCode \\(${status}\\) — why`));
  }
});

test('launch path: a retryable route takes the pre-registration launch-failure path, not a terminal failed status', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = source.indexOf('if (!_harnessRoute.ok)');
  const block = source.slice(start, source.indexOf('runner = _harnessRoute.harnessId', start));
  assert.match(block, /if \(_harnessRoute\.retryable\) failLaunchSetup\(errMsg, errMsg\);\s*else \{\s*queueUpdateStatus\(row\.id, 'failed'/);
  // failLaunchSetup is the existing unregistered-launch settlement (bounded retry budget).
  assert.match(source, /const failLaunchSetup = \(message, detail = message, options = \{\}\) => \{\s*if \(!claim\.failureSettlementPromise\) \{\s*claim\.failureSettlementPromise = _failUnregisteredLaunchClaim\(/);
});

test('pre-claim permission preflight: a timed-out OpenCode auth list is reported as unchecked, not as a missing Go credential', () => {
  const config = { settings: { agentHarnesses: {
    opencode: { executablePath: process.execPath, permissionPosture: PERMISSION_POSTURES.FULL_ACCESS },
  } } };
  const etimedout = Object.assign(new Error('spawnSync opencode ETIMEDOUT'), { code: 'ETIMEDOUT' });
  let canaryCalls = 0;
  const result = preflightNativeHarnessBeforeSlot({
    runner: 'opencode', config, model: 'opencode-go/deepseek-v4.1-flash', env: {},
    versionSpawnSync: (_command, args) => (args.includes('auth')
      ? { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: etimedout }
      : { status: 0, stdout: '1.18.18\n', stderr: '' }),
    runCanary: () => { canaryCalls += 1; return { ok: true }; },
  });
  assert.equal(canaryCalls, 0);
  assert.equal(result.ok, false);
  assert.match(result.reason, /opencode authentication could not be checked: the authentication probe timed out/);
  assert.doesNotMatch(result.reason, /no OpenCode Go subscription credential/);

  const missing = preflightNativeHarnessBeforeSlot({
    runner: 'opencode', config, model: 'opencode-go/deepseek-v4.1-flash', env: {},
    versionSpawnSync: (_command, args) => ({ status: 0, stdout: args.includes('auth') ? 'Anthropic\n' : '1.18.18\n', stderr: '' }),
    runCanary: () => { canaryCalls += 1; return { ok: true }; },
  });
  assert.equal(missing.reason, GO_MISSING);
});

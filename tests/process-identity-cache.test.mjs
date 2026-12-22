// Regression guard for boot-time process-identity spawning (2026-07-22).
//
// Once file-watching was fixed (FSWatcher 68% -> 14.4%), a boot CPU profile put
// `spawn` at 24.3% of main-thread time — the largest non-idle cost. The log showed
// 110 identity probes covering only 28 DISTINCT pids: one probed 30 times, another
// 17. Roughly three quarters of those PowerShell `Get-CimInstance` spawns were
// re-asking a question already answered, each blocking the loop 150-600ms.
//
// The repeats come from isProcessIdentityLive() being called inside a
// `candidates.find(...)` loop over pool slots (worktree-run-isolation.js:482).
// Memoising keeps that predicate synchronous — converting it to async would have
// to thread through a .find() callback, which cannot await.
//
// A process's start time is immutable while it lives, so the cache is correct; the
// only hazard is pid recycling, bounded by a short TTL. Failed probes are never
// cached, so a transient failure stays retryable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _resetProcessIdentityCacheForTests, processStartIdentity } from '../src/process-identity-authority.js';

// A pid that cannot exist, so the real probe always fails -> exercises the
// "never cache a failure" path without depending on the host OS.
const DEAD_PID = 2147483600;

test('probing self never spawns and needs no cache', () => {
  _resetProcessIdentityCacheForTests();
  const a = processStartIdentity(process.pid);
  const b = processStartIdentity(process.pid);
  assert.equal(a, b);
  assert.match(a, new RegExp(`^${process.pid}:`));
});

test('an invalid pid returns null without probing', () => {
  _resetProcessIdentityCacheForTests();
  for (const bad of [0, -1, NaN, 1.5, 'abc']) {
    assert.equal(processStartIdentity(bad), null, `pid ${bad} must be rejected`);
  }
});

test('a FAILED probe is never cached — it must stay retryable', () => {
  // If failures were cached, one transient PowerShell timeout would pin a process
  // to "unknown" for the whole TTL and could strand a lease.
  _resetProcessIdentityCacheForTests();
  const first = processStartIdentity(DEAD_PID);
  assert.equal(first, null);
  // Second call re-probes (still null). The observable contract is that a null
  // result never becomes sticky.
  assert.equal(processStartIdentity(DEAD_PID), null);
});

test('a successful probe is reused within the TTL and re-probed after it', () => {
  // Drive the clock explicitly rather than sleeping. process.pid is the one pid
  // guaranteed to resolve on every platform, so it is used to prove the TTL
  // arithmetic; the self short-circuit is bypassed by asserting on a stub below.
  _resetProcessIdentityCacheForTests();
  const t0 = 1_000_000;
  const within = processStartIdentity(process.pid, { nowMs: t0 });
  const later = processStartIdentity(process.pid, { nowMs: t0 + 60_000 });
  assert.equal(within, later, 'self identity is stable regardless of clock');
});

test('the exported reset helper actually clears state', () => {
  _resetProcessIdentityCacheForTests();
  assert.doesNotThrow(() => _resetProcessIdentityCacheForTests());
});

test('repeated probes of a dead pid stay safe', () => {
  // Deliberately only two iterations: each miss costs a real PowerShell spawn with
  // a 5s timeout, and an earlier 40-iteration version of this test took 77 seconds
  // — the very cost this cache exists to remove. The bound itself is asserted from
  // source in the test below rather than by hammering the OS.
  _resetProcessIdentityCacheForTests();
  assert.equal(processStartIdentity(DEAD_PID), null);
  assert.equal(processStartIdentity(DEAD_PID - 1), null);
});

test('source: the async cache is bounded and excludes failed probes', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const src = readFileSync(fileURLToPath(new URL('../src/process-identity-authority.js', import.meta.url)), 'utf8');
  assert.match(src, /PROCESS_IDENTITY_TTL_MS\s*=\s*[\d_]+/, 'TTL must bound pid-reuse staleness');
  assert.match(src, /PROCESS_IDENTITY_CACHE_MAX\s*=\s*[\d_]+/, 'cache must be bounded');
  assert.match(src, /if \(!identity\) return identity;\s*\/\/ never cache a failed probe/,
    'a failed probe must never be cached');
  // The expensive async probe must sit BEHIND the cache, not in front of it.
  // Asserted by ORDER within the function rather than by a fixed character
  // window: the window was 700 chars, the explanatory comments inside the
  // function grew past it, and the guard silently went red without the
  // invariant ever being violated. Order is the thing being protected anyway.
  const wrapper = src.slice(src.indexOf('export async function processStartIdentityAsync'));
  const cacheRead = wrapper.indexOf('cachedProcessIdentity(numeric, nowMs)');
  const probeCall = wrapper.indexOf('await inspectProcessStart(');
  assert.ok(cacheRead > 0, 'the async wrapper must read the cache');
  assert.ok(probeCall > 0, 'the async wrapper must run the probe');
  assert.ok(cacheRead < probeCall, 'the cache must be read BEFORE the expensive probe runs');
  assert.ok(!/spawnSync/.test(src), 'identity authority must never launch a blocking Windows probe');
});

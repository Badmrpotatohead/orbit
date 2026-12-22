// Endurance run 11 / authority-git queue row 683 — "Liveness watchdog
// terminated after 30m quiet".
//
// Forensics: the lane's Codex pre-trust seeding failed with EPERM renaming the
// shared ~/.codex/config.toml, the cost-guard demoted the run to headless, and
// headless Codex then blocked forever on "Reading additional input from
// stdin...". It produced zero bytes for 31 minutes. The watchdog's kill was
// CORRECT; the hang was in the spawn path.
//
// The spawn path closed stdin from `child.on('spawn', …)` bound many awaits
// downstream of the spawn call — by which point Node had already emitted
// 'spawn' and the listener could never fire.
//
// Three layers:
//  1. The Node semantics that made the old code unfixable in place.
//  2. closeAgentStdinWhenSpawned — the replacement, on a real child process.
//  3. Liveness clock + watchdog decision: PTY activity keeps a producing agent
//     alive at threshold; true silence is still terminated.
//  4. Source-structure guard: no headless branch may regress to a bare
//     child.on('spawn') stdin close.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { closeAgentStdinWhenSpawned } from '../src/spawn/agent-stdin-close.js';
import { renameWithContentionRetry } from '../src/agent-pretrust.js';
import {
  buildLivenessTerminationEvidence,
  createObservedLivenessState,
  evaluateObservedLiveness,
  livenessSignalRoster,
  livenessTerminationHeadline,
  observeLivenessSignal,
} from '../src/heartbeat-watchdog.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function spawnStdinReader() {
  // Exits only when its stdin reaches EOF — the same shape as headless Codex
  // waiting on "Reading additional input from stdin...".
  return spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(7));'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function waitForExit(child, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true, code: null }), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ timedOut: false, code, signal });
    });
  });
}

// ─── 1. Why the old code could never work ────────────────────────────────────

test("the 'spawn' event is already gone one await after spawn() — the q683 root cause", async () => {
  const child = spawnStdinReader();
  let fired = false;
  await new Promise((resolve) => setTimeout(resolve, 0));
  child.on('spawn', () => { fired = true; });
  await new Promise((resolve) => setTimeout(resolve, 250));

  assert.ok(child.pid > 0, 'spawn() assigns pid synchronously on success');
  assert.equal(fired, false, "a 'spawn' listener attached after an await never fires");

  child.kill();
  await waitForExit(child);
});

test('the old bare-listener pattern leaves a stdin-reading child hung forever', async () => {
  const child = spawnStdinReader();
  await new Promise((resolve) => setTimeout(resolve, 0));
  child.on('spawn', () => { try { child.stdin.end(); } catch { /* ignore */ } });

  const outcome = await waitForExit(child, 1_500);
  assert.equal(outcome.timedOut, true, 'child is still blocked on stdin — this is exactly what q683 did for 31 minutes');

  child.kill();
  await waitForExit(child);
});

// ─── 2. The replacement ──────────────────────────────────────────────────────

test('closeAgentStdinWhenSpawned closes stdin immediately on an already-spawned child', async () => {
  const child = spawnStdinReader();
  await new Promise((resolve) => setTimeout(resolve, 0));

  const timings = [];
  const result = closeAgentStdinWhenSpawned(child, { onClosed: (timing) => timings.push(timing) });

  assert.equal(result.timing, 'immediate');
  assert.equal(result.closed, true);
  assert.deepEqual(timings, ['immediate']);

  const outcome = await waitForExit(child, 10_000);
  assert.equal(outcome.timedOut, false, 'child received EOF and exited');
  assert.equal(outcome.code, 7, 'child exited through its stdin "end" handler');
});

test('closeAgentStdinWhenSpawned defers to the spawn event when no pid exists yet, and closes exactly once', () => {
  const listeners = new Map();
  let ends = 0;
  const timings = [];
  const fake = {
    pid: undefined,
    stdin: { end: () => { ends += 1; } },
    once(event, fn) { listeners.set(event, fn); },
  };

  const result = closeAgentStdinWhenSpawned(fake, { onClosed: (timing) => timings.push(timing) });
  assert.equal(result.timing, 'deferred');
  assert.equal(result.closed, false);
  assert.equal(ends, 0, 'nothing is closed before the process exists');

  listeners.get('spawn')();
  listeners.get('spawn')();
  assert.equal(ends, 1, 'close is idempotent');
  assert.deepEqual(timings, ['spawn-event']);
});

test('closeAgentStdinWhenSpawned never binds a listener that could fire after an immediate close', () => {
  let ends = 0;
  const listeners = new Map();
  const fake = {
    pid: 4242,
    stdin: { end: () => { ends += 1; } },
    once(event, fn) { listeners.set(event, fn); },
  };
  closeAgentStdinWhenSpawned(fake);
  assert.equal(ends, 1);
  listeners.get('spawn')?.();
  assert.equal(ends, 1, 'a late spawn event cannot double-close');
});

test('closeAgentStdinWhenSpawned tolerates a child with no stdin and a missing child', () => {
  assert.deepEqual(closeAgentStdinWhenSpawned(null), { timing: 'unavailable', closed: false });
  assert.equal(closeAgentStdinWhenSpawned({ pid: 5, on() {} }).closed, true);
});

// ─── 3. Liveness clock writers + watchdog decision ───────────────────────────

test('PTY output advances the liveness clock; an agent producing bytes is never killed at threshold', () => {
  const now = Date.now();
  const state = createObservedLivenessState({ sessionStartMs: now - 120 * 60_000 });
  observeLivenessSignal(state, 'child-process-spawn', now - 120 * 60_000);

  // A producing agent: last byte one minute ago, spawn signal two hours stale.
  observeLivenessSignal(state, 'pty-output', now - 60_000);

  const decision = evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' });
  assert.equal(decision.action, 'none');
  assert.equal(decision.lastSignal, 'pty-output');
  assert.ok(decision.ageMinutes < 30);
});

test('a single late PTY byte rescues a session that was one tick from termination', () => {
  const now = Date.now();
  const state = createObservedLivenessState({ sessionStartMs: now - 60 * 60_000 });
  observeLivenessSignal(state, 'pty-output', now - 31 * 60_000);
  assert.equal(evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' }).action, 'terminate');

  observeLivenessSignal(state, 'pty-output', now - 1_000);
  assert.equal(evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' }).action, 'none');
});

test('the liveness clock never moves backwards on an out-of-order observation', () => {
  const now = Date.now();
  const state = createObservedLivenessState({ sessionStartMs: now - 60 * 60_000 });
  observeLivenessSignal(state, 'pty-output', now - 1_000);
  observeLivenessSignal(state, 'pty-output', now - 40 * 60_000);
  assert.equal(evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' }).action, 'none');
});

test('true silence is still terminated — the q683 kill path stays intact', () => {
  const now = Date.now();
  // Reconstructed from the preserved run: spawn at T0, one stderr line 26s
  // later, nothing for the next 31 minutes.
  const spawnAtMs = now - 31 * 60_000 - 26_000;
  const state = createObservedLivenessState({ sessionStartMs: spawnAtMs });
  observeLivenessSignal(state, 'child-process-spawn', spawnAtMs);
  observeLivenessSignal(state, 'pty-output', spawnAtMs + 26_000);

  const decision = evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' });
  assert.equal(decision.action, 'terminate');
  assert.equal(decision.lastSignal, 'pty-output');
  assert.equal(decision.terminateMin, 30);
  assert.ok(decision.ageMinutes >= 30);
});

test('a session with no observation at all has no termination authority', () => {
  const now = Date.now();
  const state = createObservedLivenessState({ sessionStartMs: now - 10 * 60 * 60_000 });
  const decision = evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' });
  assert.equal(decision.action, 'none');
  assert.equal(decision.established, false);
});

test('an in-flight long-running tool keeps the session alive past the window', () => {
  const now = Date.now();
  const state = createObservedLivenessState({ sessionStartMs: now - 10 * 60 * 60_000 });
  observeLivenessSignal(state, 'pty-output', now - 90 * 60_000);
  observeLivenessSignal(state, 'tool-invocation', now - 89 * 60_000, { active: true, activityId: 'segment-1' });
  assert.equal(evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' }).action, 'none');

  observeLivenessSignal(state, 'tool-invocation', now - 1_000, { active: false, activityId: 'segment-1' });
  assert.equal(evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' }).action, 'none');
});

// ─── 4. Kill-decision diagnostics ────────────────────────────────────────────

test('the kill headline names every activity source the watchdog observed', () => {
  const now = Date.now();
  const spawnAtMs = now - 31 * 60_000 - 26_000;
  const state = createObservedLivenessState({ sessionStartMs: spawnAtMs });
  observeLivenessSignal(state, 'child-process-spawn', spawnAtMs);
  observeLivenessSignal(state, 'pty-output', spawnAtMs + 26_000);

  const livenessState = evaluateObservedLiveness({ nowMs: now, state, complexity: 'low' });
  const evidence = buildLivenessTerminationEvidence({
    state,
    complexity: 'low',
    complexitySource: 'queue-metadata.complexity',
    scannedRoot: repoRoot,
    scannedRootSource: 'process-spawn-cwd',
    livenessState,
  });

  const headline = livenessTerminationHeadline(evidence);
  assert.match(headline, /observed pty-output@/);
  assert.match(headline, /child-process-spawn@/);
  assert.match(headline, /30m quiet/);

  const roster = livenessSignalRoster(evidence);
  assert.ok(
    roster.indexOf('pty-output@') < roster.indexOf('child-process-spawn@'),
    'roster is newest-first so the winning signal reads first',
  );
});

test('the roster degrades honestly when nothing was ever observed', () => {
  assert.equal(livenessSignalRoster(null), 'none');
  assert.equal(livenessSignalRoster({ lastObservedSignals: {} }), 'none');
  assert.match(livenessTerminationHeadline({ livenessWindowMinutes: 30 }), /observed none/);
});

// ─── 5. Structural regression guard ──────────────────────────────────────────

test('no headless spawn branch closes stdin from a bare child.on("spawn") listener', () => {
  const source = readFileSync(join(repoRoot, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const bareSpawnStdinClose = /child\.on\(\s*'spawn'\s*,[^\n]*stdin\.end\(\)/g;
  const offenders = source.match(bareSpawnStdinClose) || [];
  assert.deepEqual(offenders, [], 'headless stdin close must route through closeAgentStdinWhenSpawned');
  assert.match(source, /closeAgentStdinWhenSpawned\(child, \{ onClosed: _markAgentStdinClosed \}\)/);
});

// ─── 6. The trigger: Windows rename contention on the shared trust config ────
// The EPERM that demoted q683 to headless in the first place. renameSync is
// atomic on POSIX but not on Windows, where a momentarily-open destination
// fails EPERM/EACCES/EBUSY.

test('renameWithContentionRetry retries transient Windows rename contention', () => {
  let calls = 0;
  const sleeps = [];
  const result = renameWithContentionRetry('a.tmp', 'a', {
    renameFn: () => {
      calls += 1;
      if (calls < 4) { const err = new Error('EPERM'); err.code = 'EPERM'; throw err; }
    },
    sleepFn: (ms) => sleeps.push(ms),
  });
  assert.deepEqual(result, { renamed: true, attempts: 4 });
  assert.equal(sleeps.length, 3);
});

test('renameWithContentionRetry rethrows a persistent failure rather than pretending success', () => {
  let calls = 0;
  assert.throws(() => renameWithContentionRetry('a.tmp', 'a', {
    attempts: 3,
    renameFn: () => { calls += 1; const err = new Error('EPERM'); err.code = 'EPERM'; throw err; },
    sleepFn: () => {},
  }), /EPERM/);
  assert.equal(calls, 3);
});

test('renameWithContentionRetry does not retry a genuine non-contention error', () => {
  let calls = 0;
  assert.throws(() => renameWithContentionRetry('a.tmp', 'a', {
    renameFn: () => { calls += 1; const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; },
    sleepFn: () => {},
  }), /ENOENT/);
  assert.equal(calls, 1, 'a missing source is not contention — fail fast');
});

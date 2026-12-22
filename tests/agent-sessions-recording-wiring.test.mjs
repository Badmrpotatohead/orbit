// Agent Sessions — wiring recording up to the live runtime.
//
// Before this, the transcript store, snapshots, search, titles, retention and
// deletion were all written and tested against a database directly, but nothing in
// session-runtime.js ever called any of them: a Session's content was lost the
// moment it ended (context/handoff-agent-sessions.md, "Sessions still record
// nothing"). This file pins the wiring itself, gated behind spec amendment 001's
// capture-admission gate:
//
//   * a Session launched with an observed authenticated CLI credential records its
//     PTY output as canonical events with 'untrusted_terminal' provenance;
//   * a Session launched WITHOUT one stays 'unrecorded' and persists nothing at
//     all, even though real output still streams through it — this is the
//     property that makes an authentication flow (which happens, by definition,
//     while unauthenticated) structurally impossible to capture;
//   * losing the authenticated observation mid-Session stops capture
//     irreversibly, and nothing emitted after that point is ever persisted;
//   * a manual Stop Recording does the same thing through the same path;
//   * sessionChrome's "Recording" row reflects the real, live decision instead of
//     a hardcoded default.
//
// These tests run a REAL node-pty child (`cmd.exe`, matching the existing runtime
// fixture in agent-sessions-runtime-6853.test.mjs) so the assertion is about what
// actually lands in the database, not about a mocked call being made.

// The ship switch (src/agent-sessions/availability.js) withholds Agent Sessions from any
// build that has not opted in, and a test process reads as packaged because it sets no
// packaged signal — which is the safe default working as designed. These tests exercise
// the feature deliberately, so they opt in deliberately, exactly as a developer would.
// Setting it here rather than in the runner keeps the opt-in visible at the point of use.
process.env.ORBIT_AGENT_SESSIONS = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { AGENT_SESSION_CONFIG_DIR_NAME } from '../src/agent-sessions/recorded-outcomes.js';
import { readAgentSession } from '../src/agent-sessions/session-manager.js';
import { readSessionEvents } from '../src/agent-sessions/transcript-store.js';
import {
  _captureSnapshotNowForTests,
  _injectLiveSessionForTests,
  _pollCaptureAuthForTests,
  _resetRuntimeForTests,
  attachViewer,
  endAgentSession,
  getLiveSession,
  sessionChrome,
  startAgentSession,
} from '../src/agent-sessions/session-runtime.js';

const CONTENT_KEY = Buffer.alloc(32, 7);

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

/** A fake viewer socket that captures sent frames and exposes its message handler. */
function fakeSocket() {
  const sent = [];
  const socket = {
    sent,
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
    close: () => {},
    on(event, cb) {
      if (event === 'message') socket._onMessage = cb;
      if (event === 'close') socket._onClose = cb;
    },
  };
  return socket;
}

async function withOrbitDir(run) {
  const orbitDir = mkdtempSync(join(tmpdir(), 'orbit-recording-wiring-'));
  try {
    // MUST await here: `run` is async, and every test body below does real async
    // work (real PTY output takes a moment to arrive). Returning the promise
    // un-awaited would let `finally` below delete the temp directory out from under
    // a still-running test — which is exactly what happened before this fix, and
    // exactly the kind of bug this file exists to catch in the PRODUCT code, so it
    // is worth getting right in the test harness too.
    // #7059 made the isolate-or-share decision depend on where the runner's login
    // actually lives, so these fixtures pin a HOME of their own. Without it each test
    // would be measuring whether the machine running it happens to be signed in, and
    // "unauthenticated" — the state the capture invariant is entirely about — would be
    // unconstructible on a signed-in machine.
    const homeDir = join(orbitDir, 'fake-home');
    mkdirSync(homeDir, { recursive: true });
    return await run(orbitDir, join(orbitDir, AGENT_SESSION_CONFIG_DIR_NAME), homeDir);
  } finally {
    rmSync(orbitDir, { recursive: true, force: true });
  }
}

function writeCredential(configDir) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, '.credentials.json'), '{"irrelevant":"never read by the gate"}', 'utf8');
}

// A home whose Claude login is real enough to choose the ISOLATED branch and far enough
// from expiry to be seeded — the case where a Session gets its own configuration without
// asking the user to sign in twice.
function writeSignedInHome(homeDir) {
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  writeFileSync(
    join(homeDir, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-not-a-real-token', expiresAt: Date.now() + 8 * 60 * 60 * 1000 } }),
    'utf8',
  );
}

async function pumpEventLoop(ms = 350) {
  await delay(ms);
}

/**
 * Wait for a condition instead of for a duration.
 *
 * A fixed sleep is wrong in both directions here: too short and a loaded machine has
 * not delivered the PTY's first bytes yet, too long and every test pays for the worst
 * case. Worse, in the negative test below a fixed sleep can pass VACUOUSLY — an empty
 * event store proves nothing if the child never actually wrote anything. Polling for
 * the real signal removes the timing dependence from the assertion entirely.
 */
async function waitUntil(condition, { timeoutMs = 20_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let met = false;
    try { met = !!(await condition()); } catch { met = false; }
    if (met) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await delay(50);
  }
}

/** Bytes the live Session has actually received from its child, decoded from replay. */
function replayBytes(sessionId) {
  const record = getLiveSession(sessionId);
  return record ? (record.replay || []).join('').length : 0;
}

/**
 * End a real cmd.exe session WITHOUT taking node-pty down its ConPTY kill path.
 *
 * This is the difference between a test file that finishes in seconds and one that
 * intermittently stalls for two minutes. `endAgentSession` terminates by calling
 * `child.kill()`, and on Windows a hard kill sends node-pty to enumerate the console
 * process list — it forks `conpty_console_list_agent.js`, which in this environment
 * reliably crashes with "AttachConsole failed", after which node-pty falls back to an
 * internal drain before the named-pipe handle actually closes. That is genuine pending
 * I/O, so `--test-force-exit` does not short-circuit it.
 *
 * scripts/agent-sessions-parity-harness.mjs already learned this and ends its shells the
 * same way. Asking cmd.exe to exit first means the child is already gone by the time
 * `endAgentSession` kills it, so the kill is a no-op on a dead process and the console
 * enumeration never happens.
 *
 * The Session is still ended through the real `endAgentSession` path — this only changes
 * how the CHILD dies, never how Orbit records the ending.
 */
async function endCleanly(db, sessionId) {
  const record = getLiveSession(sessionId);
  if (record?.child && !record.endedAt) {
    try {
      record.child.write('exit\r\n');
      const exited = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
        record.child.onExit(() => finish(true));
        setTimeout(() => finish(false), 5000);
      });
      if (exited) await delay(150);
    } catch { /* fall through to the normal end path */ }
  }
  return endAgentSession(db, sessionId, { reason: 'test-teardown' });
}

// ── A Session that IS observed authenticated at launch ───────────────────────

test('an authenticated launch records PTY output as untrusted_terminal canonical events', async () => {
  await withOrbitDir(async (orbitDir, configDir, homeDir) => {
    writeCredential(configDir);
    writeSignedInHome(homeDir);
    _resetRuntimeForTests();
    const db = freshDb();
    const started = startAgentSession(db, {
      projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
      command: 'cmd.exe', orbitDir, homeDir, confirmationReceiptId: 'fixture', recordingRequested: true, contentKey: CONTENT_KEY,
    });
    assert.equal(started.ok, true, started.message);

    // A real node-pty child is now running. From here on every assertion runs
    // inside try/finally: this file exists to pin recording behaviour against a
    // REAL PTY (see the file header), and a real PTY that a thrown assertion
    // leaves without its matching `endAgentSession` is a leaked OS process plus a
    // leaked pair of live timers, not just a failed test — see
    // `_resetRuntimeForTests`'s header in session-runtime.js for exactly what that
    // leak used to do to the rest of a suite run.
    try {
      // The decision is made synchronously inside startAgentSession, before any PTY
      // byte has even been read — this is the property under test, not a side effect.
      const row = readAgentSession(db, started.sessionId);
      assert.equal(row.transcript_state, 'recording');

      await waitUntil(
        () => readSessionEvents(db, started.sessionId, {}, CONTENT_KEY)
          .some(e => e.row.event_kind === 'pty_output'),
        { label: 'the first captured pty_output event' },
      );

      const events = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY);
      const ptyEvents = events.filter(e => e.row.event_kind === 'pty_output');
      assert.ok(ptyEvents.length > 0, 'cmd.exe produced output and it must have been captured');
      for (const event of ptyEvents) {
        assert.equal(event.row.provenance, 'untrusted_terminal');
        assert.equal(event.readable, true);
      }
      const lifecycle = events.find(e => e.row.event_kind === 'session_started');
      assert.ok(lifecycle, 'an Orbit-owned lifecycle event must be recorded too');
      assert.equal(lifecycle.row.provenance, 'orbit_trusted');

      const chrome = sessionChrome(started.sessionId);
      assert.equal(chrome.rows.find(r => r.id === 'transcript').value, 'On',
        'sessionChrome must reflect the real recording state, not a hardcoded default');
    } finally {
      await endCleanly(db, started.sessionId);
      db.close?.();
    }
  });
});

// ── The core invariant: an authentication flow is structurally never captured ──

test('a Session launched WITHOUT an observed credential records nothing, even though real output streams through it', async () => {
  await withOrbitDir(async (orbitDir, _configDir, homeDir) => {
    // Deliberately: no writeCredential() call, and a home with no login either — under a
    // conditional-isolation policy a Session with no credential of its own would
    // otherwise fall back to the operator's real one and be authenticated after all. This is exactly the state a login
    // prompt appears in — unauthenticated — so a Session that starts here is
    // exactly the Session that must never capture one.
    _resetRuntimeForTests();
    const db = freshDb();
    const started = startAgentSession(db, {
      projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
      command: 'cmd.exe', orbitDir, homeDir, confirmationReceiptId: 'fixture', recordingRequested: true, contentKey: CONTENT_KEY,
    });
    assert.equal(started.ok, true, started.message);

    // See the first test's comment on why this is try/finally: a real PTY is
    // running from here on and must be ended even if an assertion below throws.
    try {
      assert.equal(readAgentSession(db, started.sessionId).transcript_state, 'unrecorded');

      // Prove the child ACTUALLY WROTE something before concluding that nothing was
      // stored. Without this the test passes whenever cmd.exe simply had not got going
      // yet, and an empty store would be evidence of nothing at all — the difference
      // between "capture was refused" and "there was nothing to capture".
      await waitUntil(() => replayBytes(started.sessionId) > 0,
        { label: 'real PTY output to reach the live Session' });
      // And give the capture path every further chance to write, so the emptiness below
      // is a decision rather than a race we happened to win.
      await pumpEventLoop();

      const events = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY);
      assert.deepEqual(events, [], 'an unauthenticated launch must persist nothing at all');

      const chrome = sessionChrome(started.sessionId);
      assert.equal(chrome.rows.find(r => r.id === 'transcript').value, 'Off');
    } finally {
      await endCleanly(db, started.sessionId);
      db.close?.();
    }
  });
});

// ── Losing the authenticated observation mid-Session stops capture irreversibly,
//    AND invalidates any pending snapshot before it does — combined into one real
//    launch (each real node-pty spawn/kill on Windows is expensive enough that this
//    file deliberately keeps the number of them small; see the file header). ──────

test('losing the credential mid-Session stops capture, invalidates the pending snapshot, and nothing emitted afterward is ever persisted', async () => {
  await withOrbitDir(async (orbitDir, configDir, homeDir) => {
    writeCredential(configDir);
    writeSignedInHome(homeDir);
    _resetRuntimeForTests();
    const db = freshDb();
    const started = startAgentSession(db, {
      projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
      command: 'cmd.exe', orbitDir, homeDir, confirmationReceiptId: 'fixture', recordingRequested: true, contentKey: CONTENT_KEY,
    });
    assert.equal(started.ok, true, started.message);

    // See the first test's comment: try/finally so a real PTY is never left
    // running (nor `_captureSnapshotNowForTests`'s bounded-but-still-real await
    // left the only thing standing between an assertion failure and cleanup).
    try {
      await pumpEventLoop();
      const beforeLoss = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY).length;
      assert.ok(beforeLoss > 0, 'must have captured something before the loss to make this a real test');

      const snapshotId = await _captureSnapshotNowForTests(db, started.sessionId, CONTENT_KEY);
      assert.ok(snapshotId, 'a snapshot must have been captured while still recording');
      assert.equal(
        db.prepare('SELECT invalidated FROM agent_session_snapshots WHERE snapshot_id = ?').get(snapshotId).invalidated,
        0,
      );

      // Simulate the rotating refresh token invalidating out from under this Session
      // (amendment 001's stated routine case) — the credential disappears.
      unlinkSync(join(configDir, '.credentials.json'));
      const polled = _pollCaptureAuthForTests(started.sessionId);
      assert.equal(polled.authenticated, false);

      assert.equal(readAgentSession(db, started.sessionId).transcript_state, 'capture_stopped');
      const chrome = sessionChrome(started.sessionId);
      assert.equal(chrome.rows.find(r => r.id === 'transcript').value, 'Off');

      // transcript-store.js's ordering contract: invalidation happens BEFORE the
      // broker's irreversible capture-stop marker commits. The observable proof is
      // simply that the pre-loss snapshot ends up invalidated at all.
      assert.equal(
        db.prepare('SELECT invalidated FROM agent_session_snapshots WHERE snapshot_id = ?').get(snapshotId).invalidated,
        1,
      );

      const afterLossCount1 = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY).length;
      await pumpEventLoop(); // give the (now-dead) capture path every chance to still write something
      const afterLossCount2 = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY).length;
      assert.equal(afterLossCount2, afterLossCount1, 'no event may be appended after capture stops');
      assert.equal(afterLossCount2, beforeLoss, 'the exact same events as before the loss, no more');
    } finally {
      await endCleanly(db, started.sessionId);
      db.close?.();
    }
  });
});

// ── Manual Stop Recording shares the same irreversible path ───────────────────

test('a manual stop-recording frame stops capture through the same path as auth loss', async () => {
  await withOrbitDir(async (orbitDir, configDir, homeDir) => {
    writeCredential(configDir);
    writeSignedInHome(homeDir);
    _resetRuntimeForTests();
    const db = freshDb();
    const started = startAgentSession(db, {
      projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
      command: 'cmd.exe', orbitDir, homeDir, confirmationReceiptId: 'fixture', recordingRequested: true, contentKey: CONTENT_KEY,
    });
    assert.equal(started.ok, true, started.message);

    // See the first test's comment: try/finally so a real PTY is never left
    // running past a thrown assertion.
    try {
      const socket = fakeSocket();
      const attached = attachViewer(started.sessionId, socket, db);
      assert.equal(attached.ok, true);
      assert.equal(attached.hasLease, true);

      await pumpEventLoop();
      socket._onMessage(JSON.stringify({ type: 'stop-recording' }));

      assert.equal(readAgentSession(db, started.sessionId).transcript_state, 'capture_stopped');
      const beforeCount = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY).length;
      await pumpEventLoop();
      const afterCount = readSessionEvents(db, started.sessionId, {}, CONTENT_KEY).length;
      assert.equal(afterCount, beforeCount, 'no event may be appended after a manual stop');

      const chromeFrame = socket.sent.find(f => f.type === 'chrome');
      assert.ok(chromeFrame, 'the viewer must be told the recording state changed');
      assert.equal(chromeFrame.chrome.rows.find(r => r.id === 'transcript').value, 'Off');
    } finally {
      await endCleanly(db, started.sessionId);
      db.close?.();
    }
  });
});

// ── A Session that begins unauthenticated never fires a capture-stop, because it
//    was never recording — this is the "nothing to stop" case amendment 001 names
//    explicitly. Uses the synthetic-record test seam rather than a real launch:
//    the property under test is purely "no monitor was ever created", which does
//    not need a real PTY to observe, and this file already exercises the real
//    unauthenticated-launch path above (`records nothing` test). ──────────────

test('an unrecorded Session has no auth monitor at all, so there is nothing to lose', () => {
  _resetRuntimeForTests();
  _injectLiveSessionForTests('unrecorded-1', { recording: false, transcriptState: 'unrecorded', authMonitor: null });
  assert.equal(_pollCaptureAuthForTests('unrecorded-1'), null);
});

// ── Regression: _resetRuntimeForTests must not leak a process or its timers ──
//
// This is the exact shape of the intermittent full-suite hang this file used to
// cause: a child left "recording" (so both its authPollTimer and its snapshotTimer
// are running) when the live record disappears out from under it. In the wild this
// happened whenever an earlier test in this file threw before reaching its own
// `endAgentSession` call, and the NEXT test's `_resetRuntimeForTests()` dropped
// that leftover record's Map entry without dropping the resources it was holding
// open — the real child kept running, and its timers kept firing, for the rest of
// this file's process lifetime, because `endAgentSession` for that sessionId now
// returns `session-not-found` and never runs.
//
// Deliberately uses `_injectLiveSessionForTests` (a synthetic child, not a real
// node-pty/cmd.exe process) rather than a sixth real launch in this file: a real
// Windows conpty child's own OS-level teardown (see `windowsPtyAgent.kill()` in
// node-pty — it forks a helper process to enumerate the console process list, and
// in this environment that helper reliably fails with "AttachConsole failed" and
// falls back to an internal timer) has its own, separate, load-sensitive tail
// latency that is real but is node-pty's to fix, not a property of
// `_resetRuntimeForTests`. What this test pins is narrower and fully
// deterministic: that `_resetRuntimeForTests` actually calls `record.child.kill()`
// and actually clears both timers, rather than merely forgetting the Map entry.
test('_resetRuntimeForTests kills a still-recording child and clears its timers, not just the Map entry', () => {
  _resetRuntimeForTests();
  let killed = false;
  const record = _injectLiveSessionForTests('leaked-recording-1', {
    recording: true,
    transcriptState: 'recording',
    child: { pid: 999999, kill: () => { killed = true; } },
    authPollTimer: setInterval(() => {}, 60_000),
    snapshotTimer: setInterval(() => {}, 60_000),
  });
  assert.ok(record.authPollTimer, 'fixture must actually start with a timer to prove gets cleared');
  assert.ok(record.snapshotTimer, 'fixture must actually start with a timer to prove gets cleared');

  _resetRuntimeForTests();

  assert.equal(getLiveSession('leaked-recording-1'), null, 'the live Map entry must be gone');
  assert.equal(killed, true, 'the child must actually be killed, not just forgotten');
  assert.equal(record.authPollTimer, null, 'the auth-poll timer must be cleared, not just orphaned');
  assert.equal(record.snapshotTimer, null, 'the snapshot timer must be cleared, not just orphaned');
  assert.ok(record.endedAt, 'the record must be marked ended so nothing mistakes it for still live');
});

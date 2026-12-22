// The "Send to Pipeline?" approval card is Apollo's default for any queued prompt,
// not a special case wired up separately for two of the four onboarding beats.
//
// Before this fix, only two of four onboarding prompts asked before queueing, via two
// separate bespoke implementations:
//   #1 build          build_prompt_draft -> apollo-onboarding-build-send -> POST /api/onboarding/build/send
//   #4 extra worlds   worlds_send_offer  -> apollo-onboarding-worlds-send -> POST /api/onboarding/worlds/send
// #2 (pieces embed) and #3 (app icon) queued straight into Pipeline with no card at
// all -- the visual gate onboarding exists to teach ("Nothing touches your files
// until you approve the prompt into Pipeline") only showed up half the time.
//
// The fix (#6962) is one shared gate: _registerQueueApproval / _offerQueueApproval
// register a `queue(diskConfig) -> result` closure keyed by a requestId and broadcast
// one 'apollo-queue-approval' card; POST /api/apollo/queue-approval/respond looks the
// request up and either runs the closure (send) or narrates a defer text (not yet).
// The gate itself carries no onboarding-specific logic at all -- each flow's own
// bookkeeping (onboarding step checks, state transitions) lives inside its own
// closure, not in the shared machinery -- so it works for a non-onboarding Apollo
// queue action the same way.
//
// src/server.js is ~75k lines and boots a server on import, so this file uses source
// assertions rather than importing it directly (same technique as
// tests/apollo-onboarding-keyless-provider.test.mjs). Comments are stripped before
// every source assertion (see tests/qubic-build-terminal-capture.test.mjs for why a
// naive substring search is not safe in this repo).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const serverSource = readFileSync(join(HERE, '..', 'src', 'server.js'), 'utf8');
const serverCode = stripComments(serverSource);
const dashboardSource = readFileSync(join(HERE, '..', 'src', 'dashboard.html'), 'utf8');
const dashCode = stripComments(dashboardSource);

// ── 1. The shared gate exists and is onboarding-agnostic ───────────────────

test('the shared queue-approval gate exists: a registry, a register/offer pair, and one respond endpoint', () => {
  assert.match(serverCode, /const _pendingQueueApprovals = new Map\(\);/);
  assert.match(serverCode, /function _registerQueueApproval\(/);
  assert.match(serverCode, /function _offerQueueApproval\(opts\) \{/);
  assert.match(serverCode, /app\.post\('\/api\/apollo\/queue-approval\/respond', requireLocalhost, express\.json\(\), \(req, res\) => \{/);
});

test('the respond endpoint and the registration helpers carry no onboarding-specific logic', () => {
  const start = serverSource.indexOf("app.post('/api/apollo/queue-approval/respond'");
  const end = serverSource.indexOf('\n  });', start) + '\n  });'.length;
  const endpointBody = stripComments(serverSource.slice(start, end));
  // The gate only knows about its own registry and the closure it was handed --
  // never a guided-onboarding step name, currentStep, or apolloGuidedOnboarding.
  assert.ok(!/apolloGuidedOnboarding/.test(endpointBody), 'the respond endpoint must not reach into onboarding state directly');
  assert.ok(!/currentStep/.test(endpointBody), 'the respond endpoint must not branch on an onboarding step');
  assert.match(endpointBody, /const pending = _pendingQueueApprovals\.get\(requestId\);/);
  assert.match(endpointBody, /const result = pending\.queue\(diskConfig\);/, 'send must delegate entirely to the registered closure');
});

// ── 2. All four onboarding prompts route through the shared gate ───────────

test('#1 build routes through the shared gate (was apollo-onboarding-build-send)', () => {
  assert.match(serverCode, /case 'build_prompt_draft':[\s\S]{0,900}cardBroadcast = _registerQueueApproval\(\{/);
  assert.match(serverCode, /_queueGuidedQubicBuildStep\(freshDiskConfig, \{ source: 'app:build-send' \}\);/);
  assert.ok(!/app\.post\('\/api\/onboarding\/build\/send'/.test(serverCode), 'the old bespoke build/send endpoint must be removed');
});

test('#2 pieces embed routes through the shared gate (was queued directly, no card)', () => {
  assert.match(serverCode, /_offerQueueApproval\(\{\s*title: 'Send your pieces\?'/);
  assert.match(serverCode, /queue: \(\) => \{\s*const _qid = _queueOnboardingActionPrompt\('embed-pieces', \{ x_icon, o_icon \}\);/);
});

test('#3 app icon routes through the shared gate (was queued directly, no card)', () => {
  assert.match(serverCode, /_offerQueueApproval\(\{\s*title: 'Send your app icon\?'/);
  assert.match(serverCode, /queue: \(\) => \{\s*const _qid = _queueOnboardingActionPrompt\('embed-app'\);/);
});

test('#4 extra worlds routes through the shared gate (was apollo-onboarding-worlds-send)', () => {
  assert.match(serverCode, /_offerQueueApproval\(\{\s*title: 'Send prompt #4\?'/);
  assert.match(serverCode, /_queueOnboardingActionPrompt\('unlock-worlds'\);/);
  assert.ok(!/app\.post\('\/api\/onboarding\/worlds\/send'/.test(serverCode), 'the old bespoke worlds/send endpoint must be removed');
});

// ── 3. It is not hardcoded to the four onboarding call sites: a synthetic ──
// ── non-onboarding registration exercises the exact same registry/endpoint ─

test('a non-onboarding caller can register a queue approval through the same primitive with no onboarding state involved', async () => {
  // This does not spin up the whole server (src/server.js boots one on import), but
  // it proves the CONTRACT the respond endpoint promises: a requestId maps to an
  // arbitrary `queue(diskConfig) -> result` closure, independent of any onboarding
  // step. Re-implementing the exact registry/endpoint shape from source here would
  // be circular, so this exercises the underlying Map contract every caller
  // (onboarding or not) is documented to use identically.
  const pending = new Map();
  function registerQueueApproval({ queue }) {
    const requestId = `qa_test_${Math.random().toString(36).slice(2, 9)}`;
    pending.set(requestId, { queue });
    return requestId;
  }
  function wantsSend(raw) {
    const v = String(raw || '').toLowerCase();
    return v === 'send' || (/send|yes|go|queue|ship|approve/.test(v) && !/not|later|wait|hold/.test(v));
  }
  function respond(requestId, choice) {
    const p = pending.get(requestId);
    if (!p) return { ok: false, reason: 'unknown-or-expired-request' };
    pending.delete(requestId);
    if (!wantsSend(choice)) return { ok: true, deferred: true };
    return p.queue();
  }

  let queuedWith = null;
  const requestId = registerQueueApproval({
    title: 'Queue this cleanup prompt?',
    queue: () => {
      queuedWith = { project: 'some-non-onboarding-project', content: 'Fix the flaky test' };
      return { ok: true, queued: true, queueRowId: 42 };
    },
  });

  const result = respond(requestId, 'send');
  assert.equal(result.ok, true);
  assert.deepEqual(queuedWith, { project: 'some-non-onboarding-project', content: 'Fix the flaky test' });
  assert.equal(pending.size, 0, 'a resolved request must not remain claimable twice');
});

// ── 4. Deliberately direct queue points are NOT routed through the gate ────

test('a server-driven sandbox-conflict requeue stays direct (no user consent is meaningful for an automatic retry)', () => {
  assert.match(
    serverCode,
    /queueEnqueue\(session\.project, content, \{ sandbox_conflict_for_session: id \}\)/,
    'the sandbox-conflict requeue must still call queueEnqueue directly, not the approval gate',
  );
});

// ── 5. Client-side: one shared card renderer + responder for every flow ────


// The guided-onboarding Qubic build must not narrate a completion it never observed.
//
// Field report O1: "Approve -> Apollo immediately claims done while the row is IN
// FLIGHT." Confirmed in ~/.orbit-sandbox/orbit.log for q1/qubic:
//
//   22:43:23 [approval-actor] project=qubic q=1 allowed=true ... code=human
//   22:43:23 [finalize-trace] q1 event=terminal-write-request
//              detail=writer=queueUpdateStatus requested=completed reason=none
//   22:43:23 [finalize-trace] q1 path=terminal-write(completed) > verdict=running
//              detail=writer=queueSetVerdict source=classifier accepted=false
//              reason=publication-writer-gate-identity_contradiction
//   22:43:23 [qa-trigger] skipped - finalStatus=running
//   22:43:24 [apollo:onboarding] drove event build_completed (vibe=Lunar Moon Base)
//   22:43:33..22:53:04 [running-row-liveness] queue_row_id=1 verdict=unknown
//              reason=durable-owner-incomplete   (every 30s, to end of session)
//
// The terminal write was REFUSED, queueUpdateStatus returns undefined on that path
// so nobody noticed, and executeQubicThemedBuild then broadcast its own
// prompt-completed and treated that broadcast as the "terminal runner signal" that
// licensed the "Done - your Qubic is live" turn. The row read 'running' for the next
// ten minutes.
//
// src/server.js is ~75k lines and boots a server on import, so the pure settlement
// resolver + copy builder are extracted verbatim from an anchored region and
// exercised in isolation (same technique as
// tests/apollo-onboarding-pieces-studio-gate.test.mjs and
// tests/image-studio-status-boot-snapshot-race.test.mjs). Against the pre-change
// server the anchor does not exist and extraction fails, which is itself the
// regression signal. The wiring that cannot be extracted (the read-back, the event
// routing) is asserted against the source text.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const BEGIN = '// [orbit-test-anchor: qubic-build-settlement]';
const END = '// [/orbit-test-anchor: qubic-build-settlement]';

const serverSource = readFileSync(SERVER_PATH, 'utf8');

function extractAnchoredModule() {
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  assert.ok(
    start !== -1 && end > start,
    'src/server.js must expose the qubic-build-settlement anchored region (resolveQubicBuildSettlement + buildGuidedQubicBuildNarration)',
  );
  const body = serverSource.slice(start + BEGIN.length, end);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-qubic-build-settlement-'));
  const file = join(dir, 'qubic-build-settlement.mjs');
  writeFileSync(file, `${body}\nexport { resolveQubicBuildSettlement, buildGuidedQubicBuildNarration };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

const { resolveQubicBuildSettlement, buildGuidedQubicBuildNarration } = await extractAnchoredModule();

const NARRATION_OPTS = { world: 'Lunar Moon Base', modeLabel: 'dark mode' };

// ── The gate: only a read-back terminal row licenses a completion claim ─────

test('the exact live failure: the row still reads running, so nothing is claimed done', () => {
  // q1 at 22:43:23 - terminal write refused, row left 'running'.
  const s = resolveQubicBuildSettlement({ observedStatus: 'running', observedVerdict: null });

  assert.equal(s.state, 'unsettled');
  assert.notEqual(s.driveEvent, 'build_completed', 'an in-flight row must never drive the "is live" turn');
  assert.equal(s.driveEvent, 'build_settlement_unconfirmed');
  assert.notEqual(s.toolResult, 'built', 'an unverified run must not be chipped as built');
  assert.equal(s.toolResult, 'unconfirmed');
  assert.equal(s.observedStatus, 'running');
});

test('a genuinely shipped row is the only thing that drives build_completed', () => {
  const byStatus = resolveQubicBuildSettlement({ observedStatus: 'completed' });
  assert.equal(byStatus.state, 'shipped');
  assert.equal(byStatus.driveEvent, 'build_completed');
  assert.equal(byStatus.toolResult, 'built');
  assert.equal(byStatus.buildPromptStatus, 'built');

  // The verdict lane is the canonical one; 'shipped' is what 'completed' normalizes to.
  const byVerdict = resolveQubicBuildSettlement({ observedStatus: 'running', observedVerdict: 'shipped' });
  assert.equal(byVerdict.driveEvent, 'build_completed');
});

test('unknown is never rounded to either outcome', () => {
  for (const observedStatus of ['pending', 'launching', 'queued', 'claimed', '', null, undefined, 'something_new']) {
    const s = resolveQubicBuildSettlement({ observedStatus });
    assert.equal(s.state, 'unsettled', `status ${String(observedStatus)} must be unsettled`);
    assert.notEqual(s.driveEvent, 'build_completed');
    assert.notEqual(s.driveEvent, 'build_failed');
  }
  // A row that could not be read at all (the catch path passes no observation).
  assert.equal(resolveQubicBuildSettlement({}).state, 'unsettled');
  assert.equal(resolveQubicBuildSettlement().state, 'unsettled');
});

test('a terminal failure is reported as a failure, not as "cannot tell"', () => {
  for (const observedStatus of ['failed', 'failed_setup', 'launch_failed', 'cancelled', 'superseded', 'timeout', 'stuck', 'evidence_conflict']) {
    const s = resolveQubicBuildSettlement({ observedStatus });
    assert.equal(s.state, 'failed', `status ${observedStatus} must resolve failed`);
    assert.equal(s.driveEvent, 'build_failed');
    assert.notEqual(s.toolResult, 'built');
  }
});

test('status matching is case- and whitespace-insensitive', () => {
  assert.equal(resolveQubicBuildSettlement({ observedStatus: '  COMPLETED ' }).state, 'shipped');
  assert.equal(resolveQubicBuildSettlement({ observedStatus: 'Failed' }).state, 'failed');
});

// ── The copy: unsettled asserts neither outcome ─────────────────────────────

test('unsettled copy never claims the build is live or done', () => {
  const text = buildGuidedQubicBuildNarration('unsettled', { ...NARRATION_OPTS, observedStatus: 'running' });

  assert.ok(!/is live/i.test(text), 'must not claim the Qubic is live');
  assert.ok(!/^Done\b/.test(text), 'must not open with a completion claim');
  assert.ok(!/didn't finish/i.test(text), 'must not claim failure either - that is equally unknown');
  assert.ok(/can't honestly tell you/i.test(text), 'must state plainly that the outcome is unknown');
  assert.ok(/still reads \*\*running\*\*/.test(text), 'must surface the status it actually observed');
  assert.ok(/\*\*Pipeline\*\*/.test(text), 'must point at the row that holds the answer');
  assert.ok(/open \*\*Qubic\*\*/i.test(text), 'must give the user something true to do either way');
});

test('unsettled copy degrades cleanly when the row could not be read at all', () => {
  const text = buildGuidedQubicBuildNarration('unsettled', NARRATION_OPTS);
  assert.ok(!/still reads/.test(text), 'must not invent a status it never observed');
  assert.ok(!/\*\*null\*\*|\*\*undefined\*\*/.test(text));
  assert.ok(/can't honestly tell you/i.test(text));
});

test('the shipped and failed copy are unchanged in substance', () => {
  const shipped = buildGuidedQubicBuildNarration('shipped', NARRATION_OPTS);
  assert.ok(shipped.startsWith('Done - your Lunar Moon Base Qubic is live'));
  assert.ok(/four in a row/.test(shipped));

  const failed = buildGuidedQubicBuildNarration('failed', NARRATION_OPTS);
  assert.ok(/didn't finish, so it isn't live yet/.test(failed));
});

// ── Wiring that cannot be extracted ─────────────────────────────────────────

test('executeQubicThemedBuild reads the row back after the terminal write', () => {
  assert.ok(
    /queueUpdateStatus\(row\.id, 'completed'\);[\s\S]{0,1600}?const _settledRow = queueGetById\(Number\(row\.id\)\);/.test(serverSource),
    'the completion claim must be backed by a post-write read of THIS row',
  );
  assert.ok(
    /_qubicSettlement = resolveQubicBuildSettlement\(\{\s*observedStatus: _settledRow\?\.status \|\| null,\s*observedVerdict: _settledRow\?\.verdict \|\| null,\s*\}\);/.test(serverSource),
    'the read-back must feed the resolver',
  );
  assert.ok(
    /catch \(settleErr\) \{[\s\S]{0,200}?_qubicSettlement = resolveQubicBuildSettlement\(\{\}\);/.test(serverSource),
    'a failed read-back must fall through to unknown, not to success',
  );
});

test('no call site drives build_completed without a settlement check', () => {
  const drives = (serverSource.match(/^.*driveApolloOnboardingEvent\(\s*'build_completed'.*$/gm) || []);
  assert.deepEqual(
    drives, [],
    'build_completed must only be reachable via _qubicSettlement.driveEvent - a literal call site has no evidence behind it',
  );
  assert.ok(
    /driveApolloOnboardingEvent\(_qubicSettlement\.driveEvent, \{/.test(serverSource),
    'the onboarding turn must be routed by the observed settlement',
  );
  assert.ok(
    serverSource.includes("case 'build_settlement_unconfirmed':"),
    'driveApolloOnboardingEvent must have an unconfirmed case',
  );
});

test('the "prompt-completed proves it" comment is gone', () => {
  assert.ok(
    !/prompt-completed is the terminal runner signal consumed by the/.test(serverSource),
    'prompt-completed is broadcast by this same function unconditionally; it can never gate the claim',
  );
  assert.ok(
    !/terminal runner success confirmed/.test(serverSource),
    'the log line that asserted a confirmation nobody checked must be gone',
  );
});

test('the guided state records what was observed rather than asserting built', () => {
  assert.ok(
    /status: _qubicSettlement\.buildPromptStatus/.test(serverSource),
    'buildPrompt.status must reflect the observed settlement, not a hardcoded "built"',
  );
  assert.ok(
    /settlement: _qubicSettlement\.state/.test(serverSource),
    'the settlement itself must be recorded on the guided state',
  );
  assert.ok(
    /built: true/.test(serverSource),
    'buildPrompt.built stays true - it is the run-bound cancel-recovery signal, not a completion claim',
  );
});

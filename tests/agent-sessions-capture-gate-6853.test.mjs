// Agent Sessions — capture admission gate and the recorded outcome set.
//
// Pins spec amendment 001 (context/specs/apollo-agent-sessions-spec-v0.4-amendment-001.md),
// recorded 2026-08-31: invariant I2 is split into render (permitted), persist (gated
// on an observed authenticated state), and export (forbidden absolutely).
//
// The point of the gate is that it needs NO signal that an authentication flow has
// started. A flow happens while unauthenticated by definition, so gating capture on
// being authenticated means a login can never be captured — with no mid-stream
// detection and no race to lose.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CAPTURE_ADMISSION,
  createCaptureAuthMonitor,
  evaluateCaptureAdmission,
} from '../src/agent-sessions/auth-boundary.js';

import {
  AGENT_SESSION_CONFIG_DIR_NAME,
  RECORDED_ACCEPTED_RISKS,
  RECORDED_AXES,
  RECORDED_IMPLEMENTATION_GATES,
  RECORDED_TUPLE,
  RECORDED_SETS,
  STANDING_EMBEDDING_POLICY,
  CONFIG_ISOLATION,
  configIsolationFor,
  recordedSetFor,
  recordedLaunchEnvironment,
  runnerReadiness,
  vendorPolicyFor,
  MEASURED_INTERACTION_CHANNELS,
  STRUCTURED_MODE_ARGS,
  measuredAcpChannelFor,
  measuredAppServerChannelFor,
  measuredPrintModeChannelFor,
  structuredModeSupportFor,
} from '../src/agent-sessions/recorded-outcomes.js';

import { AXES, PRODUCT_LABELS, recomputeOutcome } from '../src/agent-sessions/outcome-matrix.js';

function withTempCredential(run) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-capture-gate-'));
  try {
    return run(dir, join(dir, '.credentials.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── The gate ─────────────────────────────────────────────────

test('capture is refused while unauthenticated, which is when a login happens', () => {
  withTempCredential((dir, credentialPath) => {
    const decision = evaluateCaptureAdmission({ credentialPath });
    assert.equal(decision.admission, CAPTURE_ADMISSION.REFUSED);
    assert.equal(decision.authenticated, false);
    assert.equal(decision.reason, 'capture-refused-unauthenticated');
  });
});

test('capture is admitted once a credential is observed present', () => {
  withTempCredential((dir, credentialPath) => {
    writeFileSync(credentialPath, '{"irrelevant":"never read"}', 'utf8');
    const decision = evaluateCaptureAdmission({ credentialPath });
    assert.equal(decision.admission, CAPTURE_ADMISSION.ADMITTED);
    assert.equal(decision.authenticated, true);
    assert.equal(typeof decision.mtimeMs, 'number');
  });
});

test('the gate never reads credential content — only stat is consulted', () => {
  withTempCredential((dir, credentialPath) => {
    const secret = 'sk-ant-oat01-THIS-MUST-NEVER-BE-READ';
    writeFileSync(credentialPath, JSON.stringify({ token: secret }), 'utf8');

    let statCalls = 0;
    const decision = evaluateCaptureAdmission({
      credentialPath,
      statImpl: (path) => { statCalls += 1; return { mtimeMs: 1234 }; },
    });
    assert.equal(statCalls, 1);
    assert.equal(decision.admission, CAPTURE_ADMISSION.ADMITTED);
    // Nothing the gate returns can carry file content.
    assert.equal(JSON.stringify(decision).includes(secret), false);
  });
});

test('capture fails CLOSED when the authenticated state cannot be established', () => {
  // A stat error that is not a proved absence means we do not KNOW. The cost of a
  // false refusal is an unrecorded Session, which is a supported product state; the
  // cost of a false admission is a login prompt in a durable store.
  const decision = evaluateCaptureAdmission({
    credentialPath: 'C:/nowhere/real',
    statImpl: () => { throw Object.assign(new Error('io'), { code: 'SQLITE_IOERR' }); },
  });
  assert.equal(decision.admission, CAPTURE_ADMISSION.REFUSED);
  assert.equal(decision.failedClosed, true);
  assert.match(decision.reason, /capture-refused-unestablished/);
});

// ── The monitor ──────────────────────────────────────────────

test('losing authentication mid-Session stops capture exactly once', () => {
  withTempCredential((dir, credentialPath) => {
    writeFileSync(credentialPath, '{}', 'utf8');
    const stops = [];
    const monitor = createCaptureAuthMonitor({
      credentialPath,
      onLostAuthentication: (decision) => stops.push(decision.reason),
    });

    assert.equal(monitor.poll().authenticated, true);
    assert.deepEqual(stops, [], 'no stop while still authenticated');

    unlinkSync(credentialPath); // the token rotated out from under this Session
    assert.equal(monitor.poll().authenticated, false);
    assert.equal(stops.length, 1, 'capture stop fired once');

    // Repeated polls, and even authentication returning, never fire it again —
    // capture stop is irreversible for the epoch (invariant I9).
    monitor.poll();
    writeFileSync(credentialPath, '{}', 'utf8');
    monitor.poll();
    assert.equal(stops.length, 1);
    assert.equal(monitor.state.lossReported, true);
  });
});

test('a Session that begins unauthenticated never fires a capture stop', () => {
  withTempCredential((dir, credentialPath) => {
    const stops = [];
    const monitor = createCaptureAuthMonitor({
      credentialPath,
      onLostAuthentication: () => stops.push('stopped'),
    });
    // It was never recording, so there is nothing to stop — this is the ordinary
    // "you need to log in first" case, and it must not look like an incident.
    assert.equal(monitor.poll().authenticated, false);
    assert.equal(monitor.poll().authenticated, false);
    assert.deepEqual(stops, []);
  });
});

test('a throwing stop notifier cannot make the gate report capture as admitted', () => {
  withTempCredential((dir, credentialPath) => {
    writeFileSync(credentialPath, '{}', 'utf8');
    const monitor = createCaptureAuthMonitor({
      credentialPath,
      onLostAuthentication: () => { throw new Error('notifier exploded'); },
    });
    monitor.poll();
    unlinkSync(credentialPath);
    const decision = monitor.poll();
    assert.equal(decision.admission, CAPTURE_ADMISSION.REFUSED);
    assert.equal(decision.authenticated, false);
  });
});

// ── Isolated CLI configuration (amendment 001 requirement) ───

test('an isolated Session launches with its own config directory, not the user home config', () => {
  // #7059 made isolation conditional, so this fixture pins the ISOLATED branch by naming
  // the case that produces it: the debug override. Leaving it dependent on whatever
  // credential happens to exist on the machine running the tests would make it a
  // measurement of the machine rather than of the rule.
  const built = recordedLaunchEnvironment({
    orbitDir: 'C:/Users/example/.orbit',
    baseEnv: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: 'C:/Users/example/.claude', ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' },
  });
  assert.equal(built.isolated, true);
  assert.equal(built.env.CLAUDE_CONFIG_DIR, `C:/Users/example/.orbit/${AGENT_SESSION_CONFIG_DIR_NAME}`);
  assert.notEqual(built.env.CLAUDE_CONFIG_DIR, 'C:/Users/example/.claude');
  assert.equal(built.env.PATH, '/usr/bin', 'unrelated environment is preserved');
  assert.match(built.disclosure, /separate from your terminal login/i);
});

test('a trailing separator on the orbit directory does not produce a doubled path', () => {
  const built = recordedLaunchEnvironment({
    orbitDir: 'C:/Users/example/.orbit/',
    baseEnv: { ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' },
  });
  assert.equal(built.env.CLAUDE_CONFIG_DIR, `C:/Users/example/.orbit/${AGENT_SESSION_CONFIG_DIR_NAME}`);
  assert.throws(() => recordedLaunchEnvironment({}), /orbit-dir-required/);
});

// ── The recorded set ─────────────────────────────────────────

test('the recorded set now admits Developer V1, with the axis flip proved by audit-045', () => {
  const outcome = recomputeOutcome({
    recorded: RECORDED_AXES,
    gates: RECORDED_IMPLEMENTATION_GATES,
  });
  // Nothing blocks the foundation any more: the renderer gate passed in audit-013 and
  // the parity suite was measured in audit-015. audit-045 (2026-09-09) then proved the
  // candidate routes across a restart on the real page and fixed the one bug it found
  // (Finding 1, an unregistered/pathless destination reaching pipeline_owned) in Prompt
  // #7315 — closing the last release blocker, `pipelineCandidateUi`.
  assert.equal(outcome.canLaunch, true);
  assert.equal(outcome.label, PRODUCT_LABELS.DEVELOPER_V1);
  assert.deepEqual([...outcome.failures.rawParityFoundation], []);

  // The release aggregate now passes, with nothing left unnamed.
  assert.equal(outcome.aggregates.DEVELOPER_V1_RELEASE, true);
  assert.deepEqual([...outcome.failures.developerV1Release], []);
  assert.equal(outcome.axes[AXES.PIPELINE_CANDIDATE_UI], 'UI_CANDIDATE_APPROVED');

  // Project Access remains unproved; local transcript recording is approved.
  assert.equal(outcome.projectAccessOffered, false);
  assert.equal(outcome.transcriptRecorded, true);
});

test('disabling the candidate UI flag degrades the release back to a truthful preview', () => {
  // Proves the flip is real feature gating, not a constant: the feature flag can
  // still make the axis MORE restrictive, and doing so must demote the label rather
  // than silently keep claiming Developer V1.
  const outcome = recomputeOutcome({
    recorded: RECORDED_AXES,
    gates: RECORDED_IMPLEMENTATION_GATES,
    flags: { pipelineCandidateUiDisabled: true },
  });
  assert.equal(outcome.canLaunch, true);
  assert.equal(outcome.label, PRODUCT_LABELS.RAW_FOUNDATION_PREVIEW);
  assert.equal(outcome.aggregates.DEVELOPER_V1_RELEASE, false, 'flag-degraded, not Developer V1');
  assert.match(outcome.failures.developerV1Release.join('|'), /pipelineCandidateUi:BLOCKED/);
});

test('the recorded tuple names the spec digest and its amendment', () => {
  assert.equal(RECORDED_TUPLE.specDigest.length, 64);
  assert.ok(RECORDED_TUPLE.amendments.includes('apollo-agent-sessions-spec-v0.4-amendment-001.md'));
});

test('every accepted risk carries a precise exposure, disclosure, trigger and owner', () => {
  assert.ok(RECORDED_ACCEPTED_RISKS.length >= 2);
  for (const risk of RECORDED_ACCEPTED_RISKS) {
    // Every field must be present; the prose fields must additionally be specific
    // enough to act on. `id` and `owner` are identifiers, not prose — a real name
    // can be short, so only require them to be non-empty.
    for (const field of ['id', 'owner', 'recordedIn']) {
      assert.equal(typeof risk[field], 'string', `${risk.id}: ${field} missing`);
      assert.ok(risk[field].length > 0, `${risk.id}: ${field} is empty`);
    }
    for (const field of ['exposure', 'compensating', 'disclosure', 'reopensWhen']) {
      assert.equal(typeof risk[field], 'string', `${risk.id}: ${field} missing`);
      assert.ok(risk[field].length > 40, `${risk.id}: ${field} is not specific enough to act on`);
    }
  }
  // The vendor acceptance must say plainly that it is not a vendor confirmation.
  const vendor = RECORDED_ACCEPTED_RISKS.find(risk => risk.id === 'vendor-embedding-unconfirmed');
  assert.match(vendor.exposure, /No Anthropic source affirmatively permits/);
  assert.match(vendor.reopensWhen, /suspension|rate-limit/i);
});


// ── The standing embedding policy (audit-014) ────────────────

test('the standing policy covers a runner that meets every condition', () => {
  const decision = vendorPolicyFor('some-cli-nobody-has-chosen-yet');
  assert.equal(decision.value, 'EMBED_ALLOWED');
  assert.deepEqual([...decision.missing], []);
});

test('a runner that cannot meet the conditions is refused, and told which one', () => {
  // A CLI needing a patched binary, or driven by synthesised turns, is exactly what the
  // policy does not cover. It must refuse rather than fall through to allowed.
  const decision = vendorPolicyFor('patched-fork', {
    conditionsMet: STANDING_EMBEDDING_POLICY.conditions.filter(c => c !== 'official-binary-unmodified'),
  });
  assert.equal(decision.value, 'BLOCKED');
  assert.deepEqual([...decision.missing], ['official-binary-unmodified']);
});

test('the vendor axis is open for every recorded runner, and nothing else is assumed', () => {
  for (const set of Object.values(RECORDED_SETS)) {
    assert.equal(set.axes[AXES.VENDOR_POLICY], 'EMBED_ALLOWED', `${set.runnerId} vendor axis`);
  }
});

// The fixture that stops the standing vendor policy being mistaken for a launch
// approval. Claude Code launches because its auth boundary was proved and its parity
// suite was MEASURED — not because a vendor decision was recorded. Every other runner
// has the same vendor decision and none of the evidence, so every other runner must
// still refuse. If this ever goes green for a second runner without that runner's own
// audit, someone has recorded their way past the evidence.
test('the vendor decision alone launches nothing; only measured evidence does', () => {
  // CHANGED 2026-09-04 (#7081), and for the same reason the config-isolation test below
  // was changed before it: this asserted a SNAPSHOT — "claude launches, everyone else
  // refuses" — which was true when written and stopped being true the moment three
  // runners finished their nine-row parity evidence and the product owner recorded it.
  //
  // The snapshot was never the property. The property is that launchability follows the
  // RECORDED AXES and nothing else — in particular that no runner ever launches on the
  // strength of the standing vendor policy, which every runner already has. Asserting
  // that directly survives the next runner being proved; a list does not.
  for (const set of Object.values(RECORDED_SETS)) {
    const outcome = recomputeOutcome({ recorded: set.axes, gates: RECORDED_IMPLEMENTATION_GATES });
    const hasBothProofs = set.axes[AXES.AUTH_BOUNDARY] === 'AUTH_BOUNDARY_PROVED'
      && set.axes[AXES.DEVELOPER_PARITY] === 'DEVELOPER_PARITY_PASS';
    assert.equal(outcome.canLaunch, hasBothProofs,
      `${set.runnerId} launchability must follow its recorded proofs, not anything else`);
    // The vendor decision is held by every runner and must never be what refuses one.
    assert.equal(outcome.failures.rawParityFoundation.join('|').includes('vendorPolicy'), false,
      `${set.runnerId} must not refuse on vendor policy`);
  }
});

test('an auth-boundary proof for a shared-login runner rests on never recording it', () => {
  // REPLACES 'every runner except Claude still lacks an auth-boundary proof' (#7081).
  // That assertion pinned a moment, not a rule, and the rule underneath it is far more
  // valuable — because the thing that makes AUTH_BOUNDARY_PROVED true for a shared-login
  // runner is a CONSEQUENCE, and a consequence can be undone by a later edit that looks
  // unrelated.
  //
  // B2 holds for these runners because capture is REFUSED for them outright, so
  // authentication content cannot reach a store. That is only true while the Session is
  // never recorded. If anyone ever gives one of them LOCAL_TRANSCRIPT_APPROVED without
  // first establishing a real authenticated-state signal, the auth-boundary value becomes
  // a claim nothing supports — and this test is what stops that from landing quietly.
  for (const set of Object.values(RECORDED_SETS)) {
    if (set.axes[AXES.AUTH_BOUNDARY] !== 'AUTH_BOUNDARY_PROVED') continue;
    if (set.runnerId === 'claude') continue; // isolated, and its capture gate can open
    assert.equal(set.axes[AXES.TRANSCRIPT], 'RAW_UNRECORDED_ONLY',
      `${set.runnerId} claims an auth-boundary proof while permitting a recorded transcript; `
      + 'the proof rests on capture being refused, so the two cannot both be true');
  }

  // A runner without the proof must still refuse, naming the axis.
  for (const set of Object.values(RECORDED_SETS)) {
    if (set.axes[AXES.AUTH_BOUNDARY] === 'AUTH_BOUNDARY_PROVED') continue;
    const outcome = recomputeOutcome({ recorded: set.axes, gates: RECORDED_IMPLEMENTATION_GATES });
    assert.match(outcome.failures.rawParityFoundation.join('|'), /authBoundary:BLOCKED/);
  }
});

test('Claude\'s recorded set is the same object the single-tuple exports use', () => {
  // Two sources of truth for one runner is how they drift.
  assert.equal(RECORDED_SETS.claude.axes, RECORDED_AXES);
  assert.equal(RECORDED_SETS.claude.tuple, RECORDED_TUPLE);
});

test('config isolation is recorded as unverified wherever it is unverified', () => {
  // CHANGED 2026-09-01 (audit-019 section 3), and worth explaining rather than just
  // editing. This used to assert a SNAPSHOT — "claude is verified, every other runner's
  // mechanism is the literal string 'unknown'". That was true when written and stopped
  // being true when the supported non-Claude CLIs were probed directly: Codex and Grok were
  // each observed honouring a config-directory override, and each is already relied on
  // by shipped Orbit code (server.js, codewhale-runner.js, runner-permission-preflight.js)
  // while this record still called it unknown.
  //
  // The snapshot was not the point. The SAFETY PROPERTY underneath it was "never claim
  // verification you do not have", and asserting that directly is stronger than asserting
  // a list that has to be edited every time a measurement lands. All four invariants
  // below are new; none of them can be satisfied by flipping a flag.
  assert.equal(CONFIG_ISOLATION.claude.verified, true);
  assert.equal(CONFIG_ISOLATION.claude.mechanism, 'env:CLAUDE_CONFIG_DIR');

  for (const [runnerId, isolation] of Object.entries(CONFIG_ISOLATION)) {
    if (isolation.verified === true) {
      // 1. A verified runner must name a CONCRETE mechanism. 'unknown' plus verified is
      //    the exact combination that would let someone flip a flag and move on.
      assert.notEqual(isolation.mechanism, 'unknown', `${runnerId} claims verified with no mechanism`);
      assert.equal(/^env:[A-Z_,]+$/.test(isolation.mechanism), true, `${runnerId} mechanism must name env vars`);
    } else {
      // 2. An unverified runner must say what would settle it. "Unverified" with no named
      //    next step is how a blocker becomes permanent by nobody knowing what to do.
      assert.equal(typeof isolation.outstandingTest, 'string', `${runnerId} must name its outstanding test`);
      assert.equal(isolation.outstandingTest.length > 20, true, `${runnerId} outstanding test must be specific`);
    }
  }

  // 3. An unknown runner still gets the conservative answer, never a permissive default.
  assert.equal(configIsolationFor('something-new').verified, false);

  // 4. THE ONE THAT MATTERS MOST: verified config isolation gates no launch on its own.
  //    Restated 2026-09-04 (#7081) because the old form said it by asserting that no
  //    non-Claude runner is launchable, which stopped being true when three of them
  //    finished their parity evidence. The claim was never about which runners launch —
  //    it is that this record is not an input to that decision. Said directly: a runner's
  //    launchability must be unchanged by its config-isolation verification.
  for (const entry of runnerReadiness()) {
    const set = recordedSetFor(entry.runnerId);
    const fromAxes = recomputeOutcome({ recorded: set.axes, gates: RECORDED_IMPLEMENTATION_GATES });
    assert.equal(entry.launchable, fromAxes.canLaunch,
      `${entry.runnerId} readiness must follow the recorded axes`);
    // And the isolation record cannot be what decides it: an unverified runner is
    // launchable here, which is only possible because isolation is not consulted.
    if (entry.launchable) {
      assert.equal(entry.needs.length, 0, `${entry.runnerId} launchable with outstanding needs`);
    } else {
      assert.equal(entry.needs.length > 0, true, `${entry.runnerId} must say what it needs`);
    }
  }
});

test('an unrecorded runner resolves to null rather than to a permissive default', () => {
  assert.equal(recordedSetFor('not-a-runner'), null);
  assert.equal(recordedSetFor(''), null);
  assert.equal(recordedSetFor(undefined), null);
  assert.equal(recordedSetFor('CLAUDE').runnerId, 'claude');
});

test('runnerReadiness names what each runner still needs', () => {
  const readiness = runnerReadiness();
  assert.ok(readiness.length >= 4);
  for (const entry of readiness) {
    assert.equal(entry.vendorPolicy, 'EMBED_ALLOWED');
  }
  const claude = readiness.find(e => e.runnerId === 'claude');
  assert.deepEqual([...claude.needs], [], 'claude needs nothing readiness tracks');
  assert.equal(claude.launchable, true);

  // CHANGED 2026-09-04 (#7081): this used to assert that every non-Claude runner is not
  // launchable and needs an auth-boundary proof. That is a snapshot of who had been
  // measured, and it went stale the moment three runners were. What readiness actually
  // owes the caller is that `needs` and `launchable` never disagree, and that every
  // reason it gives is one the product surface knows how to explain — a need spelled
  // freehand would reach the UI as an untranslated string.
  const KNOWN_NEEDS = new Set(['recorded-credential-model', 'auth-boundary-proof', 'developer-parity-fixtures']);
  for (const entry of readiness) {
    assert.equal(entry.launchable, entry.needs.length === 0,
      `${entry.runnerId}: launchable and needs must agree`);
    for (const need of entry.needs) {
      assert.ok(KNOWN_NEEDS.has(need), `${entry.runnerId} names an unrecognised need: ${need}`);
    }
  }
});

test('the standing policy and the Remote Control finding are carried as disclosed risks', () => {
  const standing = RECORDED_ACCEPTED_RISKS.find(r => r.id === 'standing-embedding-policy');
  assert.ok(standing, 'standing policy risk must be recorded');
  assert.match(standing.disclosure, /vendor/i);
  assert.match(standing.reopensWhen, /ANY vendor|any vendor/);

  const remote = RECORDED_ACCEPTED_RISKS.find(r => r.id === 'remote-control-worker-contention');
  assert.ok(remote, 'Remote Control contention must be recorded');
  // The point of the entry is that the isolated config dir does NOT cover it.
  assert.match(remote.exposure, /isolated configuration directory does NOT prevent this/i);
});

// ── Interaction channel, measured per runner (audit-038-*) ───
//
// The old record answered every non-Claude runner with one string,
// 'structured-mode-unmeasured-for-runner'. That was honest while nobody had looked and
// dishonest once somebody had. These assertions protect the two properties that make the
// new answer worth more than the old one, and neither can be satisfied by editing a label.

test('every measured runner names the structured surfaces it actually has', () => {
  const runners = Object.keys(MEASURED_INTERACTION_CHANNELS);
  assert.equal(runners.length, 4, 'all four supported non-Claude runners are measured');

  for (const [runnerId, channel] of Object.entries(MEASURED_INTERACTION_CHANNELS)) {
    // A measurement that found nothing would be indistinguishable from not looking. Each
    // entry has to say WHAT it found, so the claim "none of these is usable" is checkable.
    assert.ok(channel.structuredSurfaces.length > 0, `${runnerId} must name what it found`);
    for (const surface of channel.structuredSurfaces) {
      assert.equal(typeof surface, 'string', `${runnerId} surface must be described`);
      assert.ok(surface.length > 10, `${runnerId} surface description must be specific`);
    }
    // The finding itself: a structured surface exists, and it is not in interactive mode.
    assert.equal(channel.bidirectionalInInteractiveMode, false, `${runnerId} has no interactive structured channel`);
    assert.match(channel.evidence, /^context\/audits\/audit-038-/, `${runnerId} must cite its audit`);
  }
});

test('a measured runner is refused the conversation surface, and told why by measurement', () => {
  for (const runnerId of Object.keys(MEASURED_INTERACTION_CHANNELS)) {
    const support = structuredModeSupportFor(runnerId);
    // #7150 AMENDED THIS TEST, and the amendment is narrower than it looks. A runner
    // with its OWN measured protocol and its own committed frame samples now gets the
    // conversation surface over that protocol (`measuredAcpChannelFor`). What the test
    // still forbids, for every runner, is the thing it was written to forbid: inheriting
    // CLAUDE'S invocation. A conversation over a channel nobody proved is the failure
    // this record exists to prevent, and it is unchanged.
    const acp = measuredAcpChannelFor(runnerId);
    // #7641 AMENDED THIS TEST AGAIN, on exactly the #7150 grain. `codex app-server` is a
    // second measured protocol with its own committed frames, so the runner that has them
    // gets the conversation over that protocol. What stays forbidden for every runner is
    // unchanged: inheriting Claude's invocation, and a conversation over a channel nobody
    // proved. The record still has to cite the frames its decoder was written from.
    const appServer = measuredAppServerChannelFor(runnerId);
    assert.notDeepEqual(support.args, [...STRUCTURED_MODE_ARGS],
      `${runnerId} must not inherit Claude's invocation`);
    if (appServer) {
      assert.equal(support.supported, true, `${runnerId} has committed app-server samples`);
      assert.equal(support.transport, 'codex-app-server');
      assert.deepEqual([...support.args], [...appServer.args]);
      assert.ok(Array.isArray(support.samples) && support.samples.length > 0,
        `${runnerId} must cite the frames its decoder was written from`);
      // And the measured finding about its ORDINARY interactive mode is carried forward
      // rather than erased by the second surface.
      assert.equal(support.separateFromInteractiveCli, true);
      assert.equal(support.interactiveModeFinding, MEASURED_INTERACTION_CHANNELS[runnerId].reason);
      continue;
    }
    if (acp) {
      assert.equal(support.supported, true, `${runnerId} has committed ACP samples`);
      assert.equal(support.transport, 'acp');
      assert.deepEqual([...support.args], [...acp.args]);
      assert.ok(Array.isArray(support.samples) && support.samples.length > 0,
        `${runnerId} must cite the frames its decoder was written from`);
      continue;
    }
    assert.equal(support.supported, false, `${runnerId} must not claim structured support`);
    assert.equal(support.args, null, `${runnerId} must not inherit Claude's invocation`);
    assert.notEqual(support.reason, 'structured-mode-unmeasured-for-runner', `${runnerId} was measured`);
    // #7642 AMENDED THIS LINE, and only this line. A refused runner may be RE-MEASURED
    // later — AGY's print/stream-json mode was, on 2026-09-18 — and the refusal then
    // carries the newer date and the newer evidence. What the amendment does not touch is
    // the branch above it: the runner is still refused, still gets no args, and still has
    // to cite evidence. A refusal that silently kept the 2026-09-03 date after a second
    // measurement would point the next reader at the wrong audit.
    const printMode = measuredPrintModeChannelFor(runnerId);
    assert.equal(support.measuredOn, printMode ? printMode.measuredOn : '2026-09-03');
    if (printMode) {
      assert.equal(printMode.conversationSurfaceAuthorised, false,
        `${runnerId} has a print-mode record, which must never authorise a surface`);
      assert.ok(support.refusalNote, `${runnerId} must say in plain English why it was refused`);
      // The older finding is carried rather than replaced, the same way the app-server
      // branch above carries it.
      assert.equal(support.interactiveModeFinding, MEASURED_INTERACTION_CHANNELS[runnerId].reason);
    }
    assert.ok(support.evidence, `${runnerId} must cite evidence for the refusal`);
  }

  // A runner nobody has looked at keeps the honest answer rather than inheriting one.
  const unknown = structuredModeSupportFor('something-new');
  assert.equal(unknown.supported, false);
  assert.equal(unknown.reason, 'structured-mode-unmeasured-for-runner');
  assert.equal(unknown.evidence, undefined);

  // Claude is unaffected by any of this.
  assert.equal(structuredModeSupportFor('claude').supported, true);
});

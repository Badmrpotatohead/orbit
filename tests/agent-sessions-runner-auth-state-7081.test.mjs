// Agent Sessions — the per-runner authenticated-state signal (#7081).
//
// WHAT THIS FILE PINS, and why it is a separate file from
// agent-sessions-capture-gate-6853.test.mjs rather than more cases inside it.
//
// That file pins the ORIGINAL gate: capture is admitted while a credential file is
// present, refused while it is absent, and refused on any ambiguity. Every one of
// those cases is still correct and still passes — for a Session that OWNS the
// directory it is statting.
//
// #7059 removed that premise for four of the five non-Claude runners. Codex, Grok,
// OpenCode and AGY now reuse the operator's real store. There the credential file
// pre-exists the Session and always will, so the original gate returns "authenticated"
// unconditionally and gates nothing. These tests pin the replacement: an explicit,
// recorded per-runner answer to whether the available signal establishes an
// authenticated STATE, and a refusal whenever it does not.
//
// The tests deliberately assert REFUSALS for every shared-login runner. That is not a
// placeholder waiting to be relaxed — it is the measured state of this machine, and
// the reason each refuses is recorded per runner in RUNNER_AUTH_STATE_SIGNALS. A
// future measurement that establishes one runner's signal flips one flag, one reason
// string and one test, and has to say what it measured to do it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CAPTURE_ADMISSION,
  RUNNER_AUTH_STATE_SIGNALS,
  evaluateRunnerCaptureAdmission,
  runnerAuthStateSignal,
  runnerCredentialPath,
} from '../src/agent-sessions/auth-boundary.js';

import {
  RUNNER_CREDENTIAL_MODEL,
  credentialAvailability,
  resolveConfigIsolation,
} from '../src/agent-config-isolation.js';

const SESSION_RUNNERS = ['claude', 'codex', 'grok', 'opencode', 'antigravity'];
const SHARED_RUNNERS = ['codex', 'grok', 'opencode', 'antigravity'];

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-runner-auth-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A shared decision for one runner, without touching the real home directory. */
function sharedDecision(runnerId, homeDir) {
  return resolveConfigIsolation({ runnerId, homeDir, env: {} });
}

// ── The registry itself ──────────────────────────────────────

test('every runner with a credential model has a recorded authenticated-state signal', () => {
  for (const runnerId of SESSION_RUNNERS) {
    const signal = runnerAuthStateSignal(runnerId);
    assert.ok(signal, `no recorded auth-state signal for ${runnerId}`);
    // Every entry must SAY what it measured. An empty evidence string is how an
    // unproved runner would quietly acquire the appearance of a proof.
    assert.ok(signal.evidence && signal.evidence.length > 20, `${runnerId} records no evidence`);
    assert.equal(typeof signal.sharedStateEstablished, 'boolean');
  }
});

test('the signal registry agrees with the credential model about who keeps a file', () => {
  for (const runnerId of SESSION_RUNNERS) {
    const model = RUNNER_CREDENTIAL_MODEL[runnerId];
    const signal = runnerAuthStateSignal(runnerId);
    const modelHasFile = model.credentialKind === 'file';
    assert.equal(
      Boolean(signal.credentialFileName), modelHasFile,
      `${runnerId}: credential model says file=${modelHasFile}, signal says ${signal.credentialFileName}`,
    );
  }
});

test('the credential path is the runner\'s own file name, never a Claude-shaped guess', () => {
  assert.equal(runnerCredentialPath('claude', '/cfg'), join('/cfg', '.credentials.json'));
  assert.equal(runnerCredentialPath('codex', '/cfg'), join('/cfg', 'auth.json'));
  assert.equal(runnerCredentialPath('grok', '/cfg'), join('/cfg', 'auth.json'));
  assert.equal(runnerCredentialPath('opencode', '/cfg'), join('/cfg', 'auth.json'));
  // AGY keeps no file, so there is nothing to name. Null becomes a refusal upstream;
  // returning a plausible path would have made the gate stat something that cannot exist.
  assert.equal(runnerCredentialPath('agy', '/cfg'), null);
  assert.equal(runnerCredentialPath('antigravity', '/cfg'), null);
});

// ── THE regression this whole change exists to prevent ───────

test('a pre-existing credential file in a SHARED store never admits capture', () => {
  withTempDir((home) => {
    // Give every shared runner exactly what the operator's real machine has: the
    // credential file already sitting there before the Session starts. Under the old
    // gate this is the always-open door — six stats, six admissions, nothing gated.
    for (const runnerId of SHARED_RUNNERS) {
      const model = RUNNER_CREDENTIAL_MODEL[runnerId];
      if (!model.credentialFile) continue;
      const path = join(home, ...model.credentialFile);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '{"pretend":"credential"}');
    }

    for (const runnerId of SHARED_RUNNERS) {
      const decision = sharedDecision(runnerId, home);
      assert.equal(decision.isolate, false, `${runnerId} should be sharing after #7059`);
      const availability = credentialAvailability({ decision, envBefore: {}, envAfter: {} });
      const verdict = evaluateRunnerCaptureAdmission({
        runnerId, decision, availability, configDir: decision.sharedConfigDir,
      });
      assert.equal(
        verdict.admission, CAPTURE_ADMISSION.REFUSED,
        `${runnerId} admitted capture off a file that pre-exists the Session`,
      );
      assert.equal(verdict.authenticated, false);
      assert.equal(verdict.plan, 'shared');
    }
  });
});

test('a shared runner refuses for a reason that names the runner and its signal kind', () => {
  withTempDir((home) => {
    // Codex: the file is present, so availability is satisfied — and it STILL refuses,
    // because file presence in a shared store establishes nothing about the Session.
    const path = join(home, ...RUNNER_CREDENTIAL_MODEL.codex.credentialFile);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{}');
    const decision = sharedDecision('codex', home);
    const availability = credentialAvailability({ decision, envBefore: {}, envAfter: {} });
    assert.equal(availability.hasCredential, true, 'the file should satisfy availability');
    const verdict = evaluateRunnerCaptureAdmission({
      runnerId: 'codex', decision, availability, configDir: decision.sharedConfigDir,
    });
    assert.equal(verdict.reason, 'capture-refused-shared-login-state-unestablished:codex:file-presence');
    assert.equal(verdict.failedClosed, true);
  });
});

test('AGY refuses on the keyring signal, not on a missing file it was never going to have', () => {
  withTempDir((home) => {
    const decision = sharedDecision('antigravity', home);
    const availability = credentialAvailability({ decision, envBefore: {}, envAfter: {} });
    // The keyring credential really is there and really is the operator's — that half
    // is true, and it is why the refusal must not claim the Session is signed out.
    assert.deepEqual([...availability.sources], ['os-keyring']);
    const verdict = evaluateRunnerCaptureAdmission({
      runnerId: 'antigravity', decision, availability, configDir: null,
    });
    assert.equal(verdict.reason, 'capture-refused-shared-login-state-unestablished:antigravity:os-keyring');
  });
});

test('a runner whose only credential was neutralised refuses as unauthenticated', () => {
  withTempDir((home) => {
    // OpenCode with no stored file: credential is DEEPSEEK_API_KEY,
    // and NEUTRALISED_SESSION_ENV removes it. The Session has no login at all, which is
    // a different refusal from "the signal is unestablished" and must read differently.
    const decision = sharedDecision('opencode', home);
    const availability = credentialAvailability({
      decision,
      envBefore: { DEEPSEEK_API_KEY: 'sk-not-a-real-key' },
      envAfter: {},
    });
    assert.equal(availability.hasCredential, false);
    const verdict = evaluateRunnerCaptureAdmission({
      runnerId: 'opencode', decision, availability, configDir: decision.sharedConfigDir,
    });
    assert.equal(verdict.reason, 'capture-refused-unauthenticated:only-credential-was-neutralised');
    // A proved absence is not a failure to establish anything. Collapsing the two would
    // hide the one case where Orbit itself removed the login it then complained about.
    assert.equal(verdict.failedClosed, false);
  });
});

// ── The isolated path is unchanged ───────────────────────────

test('an isolated Session still admits capture on its own credential file', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, '.credentials.json'), '{}');
    const verdict = evaluateRunnerCaptureAdmission({
      runnerId: 'claude',
      decision: { isolate: true, runnerId: 'claude' },
      availability: { hasCredential: true, sources: ['file'] },
      configDir: dir,
    });
    assert.equal(verdict.admission, CAPTURE_ADMISSION.ADMITTED);
    assert.equal(verdict.plan, 'isolated');
  });
});

test('an isolated Session with no credential yet refuses, which is when a login happens', () => {
  withTempDir((dir) => {
    const verdict = evaluateRunnerCaptureAdmission({
      runnerId: 'claude',
      decision: { isolate: true, runnerId: 'claude' },
      availability: { hasCredential: false, sources: [] },
      configDir: dir,
    });
    assert.equal(verdict.admission, CAPTURE_ADMISSION.REFUSED);
    assert.equal(verdict.reason, 'capture-refused-unauthenticated');
  });
});

test('an isolated plan for a runner with no credential file refuses rather than guessing', () => {
  withTempDir((dir) => {
    const verdict = evaluateRunnerCaptureAdmission({
      runnerId: 'antigravity',
      decision: { isolate: true, runnerId: 'antigravity' },
      availability: { hasCredential: true, sources: ['os-keyring'] },
      configDir: dir,
    });
    assert.equal(verdict.admission, CAPTURE_ADMISSION.REFUSED);
    assert.equal(verdict.reason, 'capture-refused-isolated-state-unestablished:antigravity');
  });
});

// ── Fail-closed on everything unrecognised ───────────────────

test('an unrecorded runner refuses, and says it has no recorded signal', () => {
  const verdict = evaluateRunnerCaptureAdmission({
    runnerId: 'some-cli-nobody-measured',
    decision: { isolate: false },
    availability: { hasCredential: true, sources: ['file'] },
    configDir: '/cfg',
  });
  assert.equal(verdict.admission, CAPTURE_ADMISSION.REFUSED);
  assert.equal(verdict.failedClosed, true);
  assert.match(verdict.reason, /^capture-refused-no-recorded-auth-state-signal:/);
});

test('a missing isolation decision refuses rather than defaulting to either plan', () => {
  const verdict = evaluateRunnerCaptureAdmission({ runnerId: 'claude' });
  assert.equal(verdict.admission, CAPTURE_ADMISSION.REFUSED);
  assert.equal(verdict.reason, 'capture-refused-no-isolation-decision');
});

test('a shared runner with no availability answer at all refuses', () => {
  const verdict = evaluateRunnerCaptureAdmission({
    runnerId: 'grok', decision: { isolate: false, runnerId: 'grok' }, configDir: '/cfg',
  });
  assert.equal(verdict.admission, CAPTURE_ADMISSION.REFUSED);
  assert.equal(verdict.reason, 'capture-refused-unauthenticated:no-availability');
});

// ── The measured facts these values rest on ──────────────────

test('Grok records the disproof that file presence does not mean authenticated', () => {
  // The single measurement that settles the whole design: on the probe machine
  // ~/.grok/auth.json exists and `grok models` reports "You are not authenticated."
  const signal = RUNNER_AUTH_STATE_SIGNALS.grok;
  assert.equal(signal.sharedStateEstablished, false);
  assert.match(signal.evidence, /DISPROVED/);
  assert.match(signal.evidence, /not authenticated/);
});

test('no runner claims an established shared-login signal without one being recorded', () => {
  for (const [runnerId, signal] of Object.entries(RUNNER_AUTH_STATE_SIGNALS)) {
    if (!signal.sharedStateEstablished) continue;
    // If this ever fires, someone flipped a flag without recording what they measured.
    assert.match(
      signal.evidence, /MEASURED|PROVED/,
      `${runnerId} claims an established shared signal without recording a measurement`,
    );
  }
});

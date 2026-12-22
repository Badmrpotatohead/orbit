// tests/agent-sessions-auth-boundary-6853.test.mjs
//
// Coverage for src/agent-sessions/auth-boundary.js — the causal-ordering
// authentication boundary required by spec v0.4 invariant I2 and section 8.
// See that module's header for the full rationale; this file exists to prove,
// not merely assert, the properties the spec calls non-negotiable:
//
//   - an untrusted (text-sniffed) source can never close the gate;
//   - PTY output admission closes SYNCHRONOUSLY, with no scheduling gap a race
//     could land in;
//   - every surface the spec names as "must close" actually does;
//   - an unprovable ordering blocks the WHOLE tuple, including raw-unrecorded;
//   - the content-free preflight truly never returns (or reads) child output;
//   - the external-auth-terminal request never carries a piped stdio; and
//   - version drift never silently promotes 'unknown' to 'raw_compatible'.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTH_BOUNDARY_SURFACES,
  AUTH_SIGNAL_SOURCES,
  assertAuthOrderingProvable,
  authBoundaryInventory,
  buildExternalAuthTerminalRequest,
  classifyVersionDrift,
  createAuthGate,
  observeCredentialFileSignal,
  runContentFreePreflight,
} from '../src/agent-sessions/auth-boundary.js';

// ── test doubles ─────────────────────────────────────────────────────────────

/** A fake node:child_process-shaped spawn that records every call it receives. */
function makeRecordingSpawn({ exitCode = 0 } = {}) {
  const calls = [];
  function spawnImpl(command, args, options) {
    calls.push({ command, args, options });
    const child = {
      on(event, cb) {
        if (event === 'exit') setImmediate(() => cb(exitCode, null));
        return child;
      },
      kill() {},
    };
    return child;
  }
  return { spawnImpl, calls };
}

/** A fake spawn whose child never emits 'exit' — used to exercise the timeout path. */
function makeHangingSpawn() {
  const calls = [];
  function spawnImpl(command, args, options) {
    calls.push({ command, args, options });
    return { on() { return this; }, kill() {} };
  }
  return { spawnImpl, calls };
}

// ── 1. runContentFreePreflight — content-free by construction ───────────────

test('preflight never captures, buffers, or returns child output, and wires stdout/stderr to ignore', async () => {
  const { spawnImpl, calls } = makeRecordingSpawn({ exitCode: 0 });
  const result = await runContentFreePreflight({
    cliPath: 'C:\\fake\\claude.exe',
    spawnImpl,
    timeoutMs: 1000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
  assert.equal(result.cliVersion, 'unknown');

  // The returned object carries no field that could plausibly hold captured
  // stream content — only closed, small, non-textual-output fields.
  const keys = Object.keys(result).sort();
  assert.deepEqual(keys, ['cliIdentity', 'cliVersion', 'ok', 'reason', 'signedIn']);
  for (const key of keys) {
    assert.doesNotMatch(key.toLowerCase(), /stdout|stderr|output|text|raw|buffer/);
  }
  if (result.cliIdentity) {
    // Identity is file metadata about the executable only — never anything
    // content-derived from running it.
    // `unreadable` carries an errno CODE only (ENOENT/EACCES/null), never a
    // message — on Windows an fs error message embeds the full path, which is
    // exactly the kind of content this boundary exists to keep out.
    assert.deepEqual(Object.keys(result.cliIdentity).sort(), ['mtimeMs', 'path', 'sizeBytes', 'unreadable']);
    if (result.cliIdentity.unreadable !== null) {
      assert.match(String(result.cliIdentity.unreadable), /^[A-Z_]+$/);
    }
  }

  assert.ok(calls.length >= 1, 'spawnImpl should have been invoked at least once');
  for (const call of calls) {
    assert.deepEqual(call.options.stdio, ['ignore', 'ignore', 'ignore']);
  }
  assert.ok(calls.some((c) => JSON.stringify(c.args) === JSON.stringify(['auth', 'status'])));
  assert.ok(calls.some((c) => JSON.stringify(c.args) === JSON.stringify(['--version'])));
});

test('preflight honors a caller-supplied discard-sink fd on both stream positions', async () => {
  const { spawnImpl, calls } = makeRecordingSpawn({ exitCode: 0 });
  await runContentFreePreflight({ cliPath: 'C:\\fake\\claude.exe', spawnImpl, discardSink: 7, timeoutMs: 1000 });
  assert.ok(calls.length >= 1);
  for (const call of calls) {
    assert.deepEqual(call.options.stdio, ['ignore', 7, 7]);
  }
});

test('preflight reports signedIn false on a nonzero exit code and still returns no content', async () => {
  const { spawnImpl } = makeRecordingSpawn({ exitCode: 1 });
  const result = await runContentFreePreflight({ cliPath: 'C:\\fake\\claude.exe', spawnImpl, timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, false);
  assert.equal(result.cliVersion, 'unknown');
});

test('preflight requires a cli path and fails closed without spawning anything', async () => {
  const { spawnImpl, calls } = makeRecordingSpawn();
  const result = await runContentFreePreflight({ cliPath: '', spawnImpl });
  assert.equal(result.ok, false);
  assert.equal(result.signedIn, false);
  assert.equal(result.cliVersion, 'unknown');
  assert.equal(calls.length, 0);
});

test('preflight fails closed when spawn itself throws (e.g. ENOENT)', async () => {
  const spawnImpl = () => { throw Object.assign(new Error('boom'), { code: 'ENOENT' }); };
  const result = await runContentFreePreflight({ cliPath: 'C:\\fake\\claude.exe', spawnImpl, timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.signedIn, false);
  assert.match(result.reason, /preflight-spawn-error/);
});

test('preflight fails closed on timeout without ever reading output', async () => {
  const { spawnImpl } = makeHangingSpawn();
  const result = await runContentFreePreflight({ cliPath: 'C:\\fake\\claude.exe', spawnImpl, timeoutMs: 50 });
  assert.equal(result.ok, false);
  assert.equal(result.signedIn, false);
  assert.match(result.reason, /preflight-timeout/);
});

// ── 2. observeCredentialFileSignal — the trusted, content-free alternative ──

test('observeCredentialFileSignal reads only stat metadata, never file content', () => {
  const statImpl = (p) => {
    assert.equal(p, 'C:\\fake\\.credentials.json');
    return { mtimeMs: 12345 };
  };
  const result = observeCredentialFileSignal({
    credentialPath: 'C:\\fake\\.credentials.json',
    statImpl,
    now: () => 12345 + 5000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.present, true);
  assert.equal(result.mtimeMs, 12345);
  assert.equal(result.ageMs, 5000);
  assert.ok(!('content' in result));
});

test('observeCredentialFileSignal reports absence on ENOENT without throwing', () => {
  const statImpl = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const result = observeCredentialFileSignal({ credentialPath: 'C:\\fake\\.credentials.json', statImpl });
  assert.equal(result.ok, true);
  assert.equal(result.present, false);
});

test('observeCredentialFileSignal requires a path', () => {
  const result = observeCredentialFileSignal({});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'credential-path-required');
});

// ── 3. createAuthGate — the causal-ordering control ─────────────────────────

test('untrusted_terminal_hint is rejected by signalAuthLoss and closes nothing', () => {
  const gate = createAuthGate();
  const result = gate.signalAuthLoss({
    source: AUTH_SIGNAL_SOURCES.UNTRUSTED_TERMINAL_HINT,
    epochId: 'epoch-1',
    authGeneration: 0,
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /auth-signal-source-untrusted/);
  assert.equal(gate.admitOutput(), true);
  assert.equal(gate.state.authBlocked, false);
  assert.deepEqual(gate.state.closedSurfaces, []);
});

test('an unrecognised source string is rejected the same way as the untrusted hint', () => {
  const gate = createAuthGate();
  const result = gate.signalAuthLoss({ source: 'literally_anything_else', epochId: 'epoch-1', authGeneration: 0 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /auth-signal-source-untrusted/);
});

test('signalAuthLoss requires an epoch id and a valid non-negative generation', () => {
  const gate = createAuthGate();
  const noEpoch = gate.signalAuthLoss({ source: AUTH_SIGNAL_SOURCES.CONTENT_FREE_PREFLIGHT, authGeneration: 0 });
  assert.equal(noEpoch.ok, false);
  const badGeneration = gate.signalAuthLoss({
    source: AUTH_SIGNAL_SOURCES.CONTENT_FREE_PREFLIGHT, epochId: 'epoch-1', authGeneration: -1,
  });
  assert.equal(badGeneration.ok, false);
  // Neither malformed call was accepted — admission is still open.
  assert.equal(gate.admitOutput(), true);
});

for (const source of Object.values(AUTH_SIGNAL_SOURCES)) {
  if (source === AUTH_SIGNAL_SOURCES.UNTRUSTED_TERMINAL_HINT) continue;
  test(`trusted source "${source}" is accepted and closes admission`, () => {
    const gate = createAuthGate();
    const result = gate.signalAuthLoss({ source, epochId: 'epoch-1', authGeneration: 3 });
    assert.equal(result.ok, true);
    assert.equal(gate.admitOutput(), false);
  });
}

test('admitOutput returns false on the very next call after signalAuthLoss, with no awaits in between', () => {
  const gate = createAuthGate();
  assert.equal(gate.admitOutput(), true);

  // These two calls are back-to-back synchronous statements — nothing async,
  // nothing microtask-queued, between them. This is the property the spec
  // requires: no scheduling gap for a race to land in.
  const signalResult = gate.signalAuthLoss({
    source: AUTH_SIGNAL_SOURCES.CREDENTIAL_FILE_OBSERVATION,
    epochId: 'epoch-9',
    authGeneration: 1,
  });
  const admitResult = gate.admitOutput();

  assert.equal(signalResult.ok, true);
  assert.equal(admitResult, false);
});

test('every surface in authBoundaryInventory() appears in closedSurfaces after a loss', () => {
  const closedViaCallback = [];
  const gate = createAuthGate({ onCloseAdmission: (surface) => closedViaCallback.push(surface) });
  gate.signalAuthLoss({ source: AUTH_SIGNAL_SOURCES.CONTENT_FREE_PREFLIGHT, epochId: 'e1', authGeneration: 0 });

  const inventory = authBoundaryInventory();
  const { closedSurfaces } = gate.state;
  for (const surface of inventory) {
    assert.ok(closedSurfaces.includes(surface), `inventory surface "${surface}" never closed`);
  }
  assert.deepEqual(closedSurfaces, inventory);
  // The per-surface callback fires for every surface except the boolean-only
  // pty_output_admission gate, which has no separate "closer" to call back.
  assert.deepEqual(closedViaCallback, inventory.filter((s) => s !== 'pty_output_admission'));
});

test('surfaces close in the exact order section 8.2 specifies', () => {
  const gate = createAuthGate();
  gate.signalAuthLoss({ source: AUTH_SIGNAL_SOURCES.CREDENTIAL_FILE_OBSERVATION, epochId: 'e1', authGeneration: 0 });
  assert.deepEqual(gate.state.closedSurfaces, [
    'pty_output_admission',
    'composer',
    'human_input',
    'terminal_replies',
    'renderer',
    'transcript',
    'snapshot_scrollback',
    'search',
    'clipboard_integration',
    'logs',
    'diagnostics',
  ]);
  assert.deepEqual(AUTH_BOUNDARY_SURFACES, gate.state.closedSurfaces);
});

test('a second trusted signal after the gate is already blocked is an idempotent no-op', () => {
  const gate = createAuthGate();
  gate.signalAuthLoss({ source: AUTH_SIGNAL_SOURCES.CONTENT_FREE_PREFLIGHT, epochId: 'e1', authGeneration: 0 });
  const before = gate.state.closedSurfaces.length;

  const second = gate.signalAuthLoss({
    source: AUTH_SIGNAL_SOURCES.CREDENTIAL_FILE_OBSERVATION, epochId: 'e2', authGeneration: 1,
  });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyBlocked, true);
  assert.equal(gate.state.closedSurfaces.length, before);
  assert.equal(gate.admitOutput(), false);
});

test('a throwing per-surface closer does not stop remaining closers or reopen admission', () => {
  let calls = 0;
  const gate = createAuthGate({ onCloseAdmission: () => { calls += 1; throw new Error('closer exploded'); } });
  const result = gate.signalAuthLoss({ source: AUTH_SIGNAL_SOURCES.CONTENT_FREE_PREFLIGHT, epochId: 'e1', authGeneration: 0 });
  assert.equal(result.ok, true);
  assert.equal(calls, AUTH_BOUNDARY_SURFACES.length - 1); // every surface but the boolean-only one
  assert.equal(gate.admitOutput(), false);
  assert.deepEqual(gate.state.closedSurfaces, AUTH_BOUNDARY_SURFACES);
});

test('state getter reflects epoch and generation of the loss that closed the gate', () => {
  const gate = createAuthGate();
  assert.equal(gate.state.closedEpochId, null);
  gate.signalAuthLoss({ source: AUTH_SIGNAL_SOURCES.AUTHENTICATED_PROCESS_CHANNEL, epochId: 'epoch-42', authGeneration: 7 });
  assert.equal(gate.state.closedEpochId, 'epoch-42');
  assert.equal(gate.state.closedAuthGeneration, 7);
  assert.equal(typeof gate.state.closedAt, 'string');
});

// ── 4. assertAuthOrderingProvable — blocks the WHOLE tuple, no partial credit ─

test('assertAuthOrderingProvable is provable only when all three properties hold', () => {
  const allTrue = assertAuthOrderingProvable({
    signalIsAuthenticated: true,
    signalIsEpochBound: true,
    signalIsSynchronousWithAdmission: true,
  });
  assert.equal(allTrue.provable, true);
  assert.equal(allTrue.blockedTuple, false);
});

test('assertAuthOrderingProvable returns blockedTuple:true when any single property is false', () => {
  const combos = [
    { signalIsAuthenticated: false, signalIsEpochBound: true, signalIsSynchronousWithAdmission: true },
    { signalIsAuthenticated: true, signalIsEpochBound: false, signalIsSynchronousWithAdmission: true },
    { signalIsAuthenticated: true, signalIsEpochBound: true, signalIsSynchronousWithAdmission: false },
    {},
  ];
  for (const combo of combos) {
    const result = assertAuthOrderingProvable(combo);
    assert.equal(result.provable, false, `expected not provable for ${JSON.stringify(combo)}`);
    // This must never soften to "block just composer" or "block just raw" —
    // the whole embedded tuple, including raw-unrecorded mode, is blocked.
    assert.equal(result.blockedTuple, true, `expected blockedTuple for ${JSON.stringify(combo)}`);
  }
});

// ── 5. buildExternalAuthTerminalRequest — request only, never piped stdio ───

test('buildExternalAuthTerminalRequest never yields piped stdio for any supported platform', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const result = buildExternalAuthTerminalRequest({ cliPath: 'C:\\fake\\claude.exe', platform });
    assert.equal(result.ok, true);
    assert.equal(typeof result.command, 'string');
    assert.ok(result.command.length > 0);
    assert.ok(Array.isArray(result.args));
    assert.ok(!('stdio' in result));
    assert.ok(!('stdout' in result));
    assert.ok(!('stderr' in result));
    assert.ok(!('pty' in result));
    assert.equal(typeof result.disclosure, 'string');
    assert.ok(result.disclosure.length > 0);
  }
});

test('buildExternalAuthTerminalRequest requires a cli path', () => {
  const result = buildExternalAuthTerminalRequest({ platform: 'win32' });
  assert.equal(result.ok, false);
  assert.equal(result.command, null);
});

// ── 6. classifyVersionDrift — unknown never silently becomes raw_compatible ──

const RANGES = Object.freeze({
  trustedIntegrationRange: { min: '1.5.0', max: '1.9.99' },
  rawCompatibleRange: { min: '1.0.0', max: '1.4.99' },
  blockedRange: { min: '0.0.0', max: '0.9.99' },
});

test('classifyVersionDrift: trusted-integration range allows composer and raw', () => {
  const result = classifyVersionDrift({ version: '1.7.2', ...RANGES });
  assert.equal(result.tier, 'trusted_integration');
  assert.equal(result.composerAllowed, true);
  assert.equal(result.rawAllowed, true);
});

test('classifyVersionDrift: raw-compatible range allows raw only', () => {
  const result = classifyVersionDrift({ version: '1.2.0', ...RANGES });
  assert.equal(result.tier, 'raw_compatible');
  assert.equal(result.composerAllowed, false);
  assert.equal(result.rawAllowed, true);
});

test('classifyVersionDrift: blocked range allows neither composer nor raw', () => {
  const result = classifyVersionDrift({ version: '0.5.0', ...RANGES });
  assert.equal(result.tier, 'blocked');
  assert.equal(result.composerAllowed, false);
  assert.equal(result.rawAllowed, false);
});

test('classifyVersionDrift: a version outside every approved range fails closed as blocked', () => {
  const result = classifyVersionDrift({ version: '9.9.9', ...RANGES });
  assert.equal(result.tier, 'blocked');
  assert.equal(result.composerAllowed, false);
  assert.equal(result.rawAllowed, false);
});

test('classifyVersionDrift: unknown version never silently becomes raw_compatible', () => {
  const defaultResult = classifyVersionDrift({ version: null, ...RANGES });
  assert.equal(defaultResult.tier, 'unknown');
  assert.equal(defaultResult.rawAllowed, false);
  assert.equal(defaultResult.composerAllowed, false);
  assert.equal(defaultResult.label, null);

  const emptyStringResult = classifyVersionDrift({ version: '', ...RANGES });
  assert.equal(emptyStringResult.tier, 'unknown');
  assert.equal(emptyStringResult.rawAllowed, false);
});

test('classifyVersionDrift: unknown-as-raw requires the explicit flag and carries the exact 2.2 label', () => {
  const withoutFlag = classifyVersionDrift({ version: 'unknown', ...RANGES });
  assert.equal(withoutFlag.rawAllowed, false);
  assert.equal(withoutFlag.label, null);

  const withFlag = classifyVersionDrift({ version: 'unknown', ...RANGES, allowUnknownAsRaw: true });
  assert.equal(withFlag.tier, 'unknown');
  assert.equal(withFlag.rawAllowed, true);
  assert.equal(withFlag.composerAllowed, false);
  assert.equal(withFlag.label, 'Unverified raw compatibility');
});

// ── 7. authBoundaryInventory — the privacy-acceptance oracle ────────────────

test('authBoundaryInventory is frozen and matches AUTH_BOUNDARY_SURFACES exactly', () => {
  const inventory = authBoundaryInventory();
  assert.deepEqual(inventory, AUTH_BOUNDARY_SURFACES);
  assert.ok(Object.isFrozen(inventory));
  assert.ok(inventory.length >= 10, 'inventory should be exhaustive, not a token subset');
});

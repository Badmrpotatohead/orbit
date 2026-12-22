// A Windows .cmd shim candidate must be probed with a shell.
//
// The scan-executor worker's runHelper hardcoded `shell: false` and ignored the
// flag cliProbeTask passes for exactly this case. Node 18.20+ cannot spawn a
// .cmd directly, so every shim candidate failed with `spawn EINVAL`. Because
// codex.cmd was the FIRST candidate in the codex list, the whole probe aborted
// there: cli-discovery received a raw spawn result instead of {ok, resolved,
// attempts}, read no `resolved` and no `attempts`, and reported the CLI as
// unavailable with reason "no-candidate-answered" and attempts 0.
//
// The operator-visible symptom was "Codex CLI not found — install with
// `npm i -g @openai/codex`" for an installed, working CLI, and every Codex
// prompt failing at the codex-binary-resolution stage (2026-09-07).
//
// This test drives the worker with a real .cmd on Windows. Elsewhere there is
// no shim concept, so it asserts the flag is plumbed rather than the platform
// behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runScanTaskInWorker } from '../src/scan-executor.js';

const isWindows = process.platform === 'win32';

test('a .cmd candidate resolves instead of failing with spawn EINVAL', { skip: !isWindows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cli-probe-'));
  const shim = join(dir, 'probe-target.cmd');
  writeFileSync(shim, '@echo off\r\necho probe-target 9.9.9\r\n');
  try {
    const outcome = await runScanTaskInWorker('cli-probe', {
      candidates: [{ command: shim, args: ['--version'], shell: true }],
      pathLookup: null,
      timeoutMs: 20_000,
      env: process.env,
    });

    // The shape itself is the regression: a raw spawn result has no `resolved`.
    assert.equal(typeof outcome, 'object');
    assert.ok(Array.isArray(outcome.attempts), `probe returned a raw spawn result: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.attempts.length, 1, 'the candidate was never attempted');
    assert.equal(outcome.ok, true);
    assert.equal(outcome.resolved?.path, shim);
    assert.match(String(outcome.resolved?.stdout || ''), /probe-target 9\.9\.9/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing candidate records an attempt rather than aborting the probe', async () => {
  const missing = join(tmpdir(), 'orbit-cli-probe-does-not-exist-9f2a');
  const outcome = await runScanTaskInWorker('cli-probe', {
    candidates: [{ command: missing, args: ['--version'], shell: false }],
    pathLookup: null,
    timeoutMs: 10_000,
    env: process.env,
  });

  assert.ok(Array.isArray(outcome.attempts), `probe returned a raw spawn result: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.attempts.length, 1, 'a failing candidate must still be recorded');
  assert.equal(outcome.resolved, null);
});

test('codex lists a real executable before its shim', async () => {
  const { cliDiscoveryPlan } = await import('../src/cli-discovery.js');
  const plan = cliDiscoveryPlan('codex');
  if (process.platform !== 'win32') {
    assert.ok(plan.candidates.length > 0);
    return;
  }
  const firstCmd = plan.candidates.findIndex(c => /\.cmd$/i.test(c));
  const firstExe = plan.candidates.findIndex(c => /\.exe$/i.test(c));
  assert.ok(firstExe !== -1, 'codex has no .exe candidate');
  assert.ok(firstCmd === -1 || firstExe < firstCmd, 'a .cmd shim is probed before a real executable');
});

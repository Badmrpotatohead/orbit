import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildResult } from '../src/run-result.js';
import { sessionClaimsDispatchSlot } from '../src/queue-live-slot-accounting.js';
import { resolveAuthoritativeExitObservation } from '../src/server.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const handlerStart = serverSource.indexOf(
  'async function handleProcessExit(exitCtx, observedCode, observedSignal)',
);
const handlerEnd = serverSource.indexOf('\n  let _spawnClaudeCodeImplementation', handlerStart);
const handlerSource = serverSource.slice(handlerStart, handlerEnd);

test('clean and failed agent markers remain identical across finalizer, PTY, and session consumers', () => {
  for (const expectedCode of [0, 23]) {
    const observation = resolveAuthoritativeExitObservation({
      wrapperExitCode: expectedCode === 0 ? 1 : 23,
      wrapperSignal: null,
      markerExitCode: expectedCode,
      ptyMode: true,
      completionEvidenceClose: expectedCode === 0,
    });
    assert.equal(observation.code, expectedCode);
    assert.equal(observation.signal, null);
    assert.equal(observation.layer, 'agent-command-marker');
  }

  assert.match(handlerSource, /_recordFinalizationTrace\([^\n]*code=\$\{code\}[^\n]*layer=\$\{exitObservation\.layer\}/);
  assert.match(handlerSource, /\[codex-pty-exit\][^\n]*code=\$\{code\}[^\n]*layer=\$\{exitObservation\.layer\}/);
  assert.match(handlerSource, /\[code\][^\n]*exited code=\$\{code\}[^\n]*layer=\$\{exitObservation\.layer\}/);
});

test('verification still requires authoritative success and never accepts nonzero', () => {
  assert.match(
    handlerSource,
    /const _verificationEligible = !_postExitFailure && \(\(code === 0 && !signal\)\s*\|\| exitCtx\._sentinelDetected\);/,
  );
  assert.match(handlerSource, /\[prompt-verification\][^\n]*starting[^\n]*authoritative exit code=\$\{code\} layer=\$\{exitObservation\.layer\}/);
  const failed = resolveAuthoritativeExitObservation({
    wrapperExitCode: 5,
    markerExitCode: 5,
    ptyMode: true,
  });
  assert.notEqual(failed.code, 0);
});

test('one immutable observation is persisted in the result and releases live session capacity', () => {
  const observation = resolveAuthoritativeExitObservation({
    wrapperExitCode: 1,
    markerExitCode: 0,
    ptyMode: true,
    completionEvidenceClose: true,
  });
  const result = buildResult({
    queueRowId: 6203,
    exitCode: observation.code,
    signal: observation.signal,
    exitObservation: observation,
  });
  assert.deepEqual(result.exitObservation, observation);
  assert.equal(sessionClaimsDispatchSlot({
    source: 'queue',
    pid: null,
    exitCode: observation.code,
    exitObservation: observation,
  }), false);
});

test('disagreements are loud and post-exit failures cannot rewrite the exit variables', () => {
  assert.match(handlerSource, /\[exit-observation-disagreement\] ERROR/);
  assert.doesNotMatch(handlerSource, /^\s*code\s*=/m);
  assert.doesNotMatch(handlerSource, /^\s*signal\s*=/m);
  assert.match(handlerSource, /_postExitFailure = 'isolated-run-integration-failed'/);
});

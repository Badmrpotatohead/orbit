import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function blockBetween(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = serverSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return serverSource.slice(start, end);
}

test('the eager generic PTY onData path ticks activity before forwarding bytes', () => {
  const wrapper = blockBetween('function wrapPtyAsChild(ptyChild, opts = {})', 'function spawnProbePtyDirect(');
  const onData = wrapper.indexOf('ptyChild.onData(data => {');
  const activity = wrapper.indexOf('opts.onActivity(data, ptyChild)', onData);
  const forward = wrapper.indexOf("typeof opts.onData === 'function'", onData);
  assert.ok(onData >= 0 && activity > onData && forward > activity);
});

test('all agent PTY runners bind the raw activity callback and preserve pre-registration output', () => {
  const spawn = blockBetween('async function spawnAgentPtyAsChild(', 'function _normalizeValidationPromptLabel');
  assert.match(spawn, /ptyProc\.onData\(async \(data\) => \{\s*_touchPtyChunkActivity\(\);\s*if \(_completionSignalFired\) return;/);
  assert.match(spawn, /onActivity:\s*_touchPtyChunkActivity/);
  assert.match(spawn, /_preRegistrationPtyHadOutput = true/);
  assert.match(spawn, /wrapped\._ptyActivitySnapshot/);

  const registration = blockBetween('activeCodeProcesses.set(sessionId, { slug, pid: child.pid', '// Interactive Codex emits its readable event stream');
  assert.match(registration, /child\?\._ptyActivitySnapshot/);
  assert.match(registration, /_touchRunningRowOutput\(_spawnedEntry, row\.id/);
});

test('stall sweep requires explicit zero-output authorization before killing a live process', () => {
  const sweep = blockBetween('async function sweepStalledRunningRows(', '/** Count running queue sessions.');
  assert.match(sweep, /liveRecoveryEligible === true/);
  assert.match(sweep, /recoveryDecision\.source === 'live-zero-output-timeout'/);
  assert.match(sweep, /refusing live-process recovery without zero-output authorization/);
  assert.match(sweep, /killLiveProcess: liveKillAuthorized && !!sessionId/);

  const recover = blockBetween('async function _recoverStalledRunningRow(', 'function _supersedeStaleShippedRow');
  assert.match(recover, /if \(killLiveProcess\) \{/);
  assert.doesNotMatch(recover, /killLiveProcess \|\|/);
});

test('manual runner stdout and stderr use the same durable activity path', () => {
  const manual = blockBetween('const sessionEntry = {', "child.on('close', async (code) => {");
  assert.match(manual, /lastActivityTime: Date\.now\(\)/);
  assert.match(manual, /_hadOutput: false/);
  assert.equal((manual.match(/_touchRunningRowOutput\(sessionEntry, manualQueueRow\.id\)/g) || []).length, 2);
});

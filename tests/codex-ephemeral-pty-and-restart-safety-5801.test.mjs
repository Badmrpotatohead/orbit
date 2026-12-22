import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('Codex PTY queue runs use the native interactive argv, not ephemeral JSONL exec', () => {
  assert.match(serverSource, /const _ptyCodexInteractiveArgs = \['--no-alt-screen', '--yolo', '--cd', codexCwd\]/);
  assert.match(serverSource, /const _ptyCodexArgs = _codexSpawnBin !== codexBin/);
  assert.doesNotMatch(serverSource, /const _ptyCodexArgs = \[\.\.\._codexSpawnArgs\]/);
  assert.doesNotMatch(serverSource, /ephemeralExec: true/);
  assert.doesNotMatch(serverSource, /_codexPtySpawnTrace\?\.ephemeralExec \? 'deferred'/);
});

test('startup recovery never scans generic Codex or ChatGPT process candidates', () => {
  const start = serverSource.indexOf('(async function startupOrphanSweep()');
  const end = serverSource.indexOf('// Coordinator recovery:', start);
  assert.ok(start >= 0 && end > start);
  const sweep = serverSource.slice(start, end);
  assert.doesNotMatch(sweep, /Name = 'codex\.exe'/i);
  assert.doesNotMatch(sweep, /--dangerously-bypass-approvals-and-sandbox/);
  assert.match(sweep, /_readActivePidsFile\(\)/);
  assert.match(sweep, /_terminateExpectedAgentCliProcess/);
});

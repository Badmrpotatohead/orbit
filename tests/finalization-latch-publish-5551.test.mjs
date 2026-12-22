import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('mid-stream latch publishes before report evidence persistence and recovery-cache prime', async () => {
  const source = await readFile(path.join(root, 'src', 'server.js'), 'utf8');
  const start = source.indexOf('const _latchPublishState = await _publishVerifiedAgentFinalization');
  const verdict = source.indexOf('const _res = _applyAgentReportVerdict', start);
  const prime = source.indexOf('_terminalReportRecoveryGate.prime', verdict);
  const end = source.indexOf("_fireCompletionSignal('pty-completion-report')", prime);
  const latch = source.slice(start, end);

  assert.ok(start >= 0, 'latch must route through the existing verified-agent publisher');
  assert.ok(start < verdict, 'publish must finish before the latch persists report evidence');
  assert.ok(verdict < prime, 'report evidence must be persisted before the recovery result is cached');
  assert.match(latch, /publish:\s*_latchPublishState/);
  assert.match(latch, /publishReached=true/);
  assert.doesNotMatch(latch, /_publishAttributedFinalizationCommit\s*\(/,
    'latch must not add another low-level publish call site');
});

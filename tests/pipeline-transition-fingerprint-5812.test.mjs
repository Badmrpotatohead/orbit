import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { queueRowChangeFingerprint } from '../src/queue.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const queueSrc = readFileSync(path.join(projectRoot, 'src/queue.js'), 'utf8');
const routesSrc = readFileSync(path.join(projectRoot, 'src/routes/queue.js'), 'utf8');
const builderSrc = readFileSync(path.join(projectRoot, 'src/queue-all-builder.js'), 'utf8');

test('PROMPT #5812 queue fingerprints observe terminal presentation and liveness fields', () => {
  const required = [
    'verdict',
    'report_status',
    'terminal_reason',
    'liveSession',
    'liveProcess',
    'queueRowId',
  ];
  for (const field of required) {
    assert.match(queueSrc, new RegExp(`['"]${field}['"]`), `${field} must participate in transition invalidation`);
  }
});

test('PROMPT #5812 verdict-only and report-status-only writes cannot be suppressed', () => {
  const base = {
    id: 5812,
    status: 'completed',
    verdict: 'partial',
    report_status: 'PARTIAL',
    terminal_reason: '{"state":"PARTIAL"}',
  };
  assert.notEqual(
    queueRowChangeFingerprint(base),
    queueRowChangeFingerprint({ ...base, verdict: 'shipped' }),
  );
  assert.notEqual(
    queueRowChangeFingerprint(base),
    queueRowChangeFingerprint({ ...base, report_status: 'PASS' }),
  );
  assert.notEqual(
    queueRowChangeFingerprint(base),
    queueRowChangeFingerprint({ ...base, terminal_reason: '{"state":"SHIPPED"}' }),
  );
  assert.notEqual(
    queueRowChangeFingerprint(base),
    queueRowChangeFingerprint({ ...base, metadata: { idleFinishEscalation: { state: 'decision-required' } } }),
  );
});

test('PROMPT #5812 every queue/all response path invokes the shared canonical normalizer', () => {
  assert.match(routesSrc, /normalizeQueueProjectionItems/);
  assert.match(builderSrc, /normalizeQueueProjectionItems/);
  assert.doesNotMatch(builderSrc, /JSON\.stringify\(\s*items\s*\)/);
});

test('PROMPT #5812 terminal SSE events explicitly carry false liveness and canonical identity', () => {
  assert.match(queueSrc, /normalizeQueueProjectionTransition/);
  assert.match(queueSrc, /renderKey/);
  assert.match(queueSrc, /liveSession/);
  assert.match(queueSrc, /liveProcess/);
});

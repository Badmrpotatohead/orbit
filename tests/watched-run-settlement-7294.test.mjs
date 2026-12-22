import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import { scanPtyCompletionReportTail } from '../src/pty-completion-report-scanner.js';
import { planPtyCompletionReportObservation } from '../src/pty-completion-observer-policy.js';
import { createPtySession } from '../src/server.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const report = '<completion_report>\nSTATUS: Shipped\nSUMMARY: finished work\nFILES: src/server.js\nCOMMIT: abcdef1234567\nNOTES: none\nVERIFICATION: none declared\nTOKENS: unknown\n</completion_report>';
const work = 'esc to interrupt\nthinking with high effort\n';
const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('source provenance suppresses viewer and recovery activity while recovering complete reports', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'source' });
  assert.deepEqual(scanner.push(work + report, 1, { source: 'viewer' }), []);
  const recovery = scanner.push(work + report, 2, { source: 'recovery' });
  assert.ok(recovery.some(e => e.metadata.kind === 'completion_report'));
  assert.ok(!recovery.some(e => e.metadata.kind === 'turn_activity'));
  assert.ok(!scanner.resetFromTail(work, 3).some(e => e.metadata.kind === 'turn_activity'));
  const fresh = scanner.push(work, 4);
  assert.ok(fresh.some(e => e.metadata.kind === 'turn_activity' && e.metadata.source === 'agent'));
});

test('card work duration is stable at report time and uses the CLI reported duration', () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(readFileSync(new URL('../src/modules/pipeline-store.js', import.meta.url), 'utf8'), ctx);
  const store = ctx.window.OrbitPipelineStore || ctx.OrbitPipelineStore;
  const item = { status: 'running', liveProcess: true, startedAt: '2026-01-01T00:00:00Z', reportSeenAt: '2026-01-01T00:32:23Z', elapsed: 5640 };
  assert.equal(store.resolveWorkElapsedSeconds(item, 9999999999999), 1943);
  assert.equal(store.derivePresentation(item).elapsedLiveEligible, false);
  assert.equal(store.resolveWorkElapsedSeconds({ ...item, reportedDurationSeconds: 1943, reportSeenAt: '2026-01-01T01:34:00Z' }), 1943);
  assert.equal(store.resolveWorkElapsedSeconds({ ...item, status: 'completed', reportedDurationSeconds: 1943 }), 1943);
  const scanner = createIncrementalPtyScanner({ sessionId: 'duration' });
  assert.ok(!scanner.push(report + '\nWorked for 32m ', 1).some(e => e.metadata.kind === 'reported_duration'));
  const events = scanner.push('23s\n', 2);
  assert.equal(events.find(e => e.metadata.kind === 'reported_duration')?.metadata.seconds, 1943);
  const ui = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(ui, /_presentation\.elapsedLiveEligible && \(item.startedAt \|\| item.started_at\)/);
});

test('queue projection keeps timing for its own attempt and rejects stale retry timing', () => {
  for (const attempt of ['attempt', 'retry']) {
    const row = { id: 7294, project: 'orbit', prompt_number: 7294, status: 'running',
      content: '[Orbit] Prompt #7294 — fixture', launch_attempt_id: attempt,
      metadata: JSON.stringify({ reportWorkTiming: { launchAttemptId: 'attempt', endedAt: '2026-01-01T00:32:23Z', durationSeconds: 1943 } }),
    };
    const result = buildQueueAllPayload({
      dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
      config: { projects: { orbit: {} } }, nowMs: 1800000000000,
    });
    const item = JSON.parse(result.body).items.find(item => item.queueRowId === 7294);
    assert.equal(item.reportedDurationSeconds, attempt === 'attempt' ? 1943 : null);
    assert.equal(item.reportWorkEndedAt, attempt === 'attempt' ? '2026-01-01T00:32:23Z' : null);
  }
});

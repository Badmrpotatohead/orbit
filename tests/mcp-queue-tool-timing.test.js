import test from 'node:test';
import assert from 'node:assert/strict';

import {
  attachMcpQueueToolTimingToErrorResult,
  buildMcpQueueToolTimeoutResult,
  createMcpQueueToolTiming,
  shouldInstrumentMcpQueueTool,
} from '../src/mcp-queue-tool-timing.js';

test('queue tool phase-breakdown log line includes tool, duration, and classification fields', () => {
  const timing = createMcpQueueToolTiming('orbit_queue_list', { timeoutMs: 90_000 });

  for (let i = 0; i < 5; i += 1) {
    timing.measureDb(`synthetic-read-${i}`, () => i);
  }

  const line = timing.logLine('success');
  assert.match(line, /\[mcp\/queue-tools\] phase-breakdown/);
  assert.match(line, /tool=orbit_queue_list/);
  assert.match(line, /classification=success/);
  assert.match(line, /durationMs=/);
  assert.match(line, /queueDbMs=/);
  assert.match(line, /queueDbLockWaitMs=/);
  assert.match(line, /projectionWaitMs=/);
  assert.match(line, /gitTagPrimeMs=/);
  assert.match(line, /authorityEvidenceMs=/);
  assert.match(line, /mcpResponseTimeoutBoundaryMs=90000/);
});

test('projection wait timing is recorded around awaited snapshot work', async () => {
  const timing = createMcpQueueToolTiming('orbit_queue_prompt', { timeoutMs: 90_000 });
  const result = await timing.measureProjection('queue-status-snapshot', async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return { ok: true };
  });

  assert.deepEqual(result, { ok: true });
  const snapshot = timing.snapshot('success');
  assert.equal(snapshot.tool, 'orbit_queue_prompt');
  assert.equal(snapshot.classification, 'success');
  assert.ok(snapshot.timings.projectionWaitMs > 0);
  assert.equal(snapshot.phases[0].phase, 'queue-status-snapshot');
});

test('forced timeout path returns structured classification and measured durations', () => {
  const timing = createMcpQueueToolTiming('orbit_server_logs', { timeoutMs: 1 });
  const result = buildMcpQueueToolTimeoutResult(timing);
  const payload = JSON.parse(result.content[0].text);

  assert.equal(result.isError, true);
  assert.equal(payload.tool, 'orbit_server_logs');
  assert.equal(payload.classification, 'timeout');
  assert.equal(payload.timings.mcpResponseTimeoutBoundaryMs, 1);
  assert.equal(typeof payload.timings.durationMs, 'number');
});

test('handler error results are enriched with classification and timings', () => {
  const timing = createMcpQueueToolTiming('orbit_queue_prompt', { timeoutMs: 90_000 });
  const result = attachMcpQueueToolTimingToErrorResult({
    content: [{ type: 'text', text: 'content is required' }],
    isError: true,
  }, timing, 'handler_exception');
  const payload = JSON.parse(result.content[0].text);

  assert.equal(payload.tool, 'orbit_queue_prompt');
  assert.equal(payload.classification, 'handler_exception');
  assert.equal(typeof payload.timings.durationMs, 'number');
});

test('instrumentation is scoped to queue-load tools', () => {
  assert.equal(shouldInstrumentMcpQueueTool('orbit_queue_prompt'), true);
  assert.equal(shouldInstrumentMcpQueueTool('orbit_queue_list'), true);
  assert.equal(shouldInstrumentMcpQueueTool('orbit_server_logs'), true);
  assert.equal(shouldInstrumentMcpQueueTool('orbit_status'), false);
});

test('Git timing includes shared-promise wait, even at an MCP timeout boundary', async () => {
  const timing = createMcpQueueToolTiming('orbit_queue_prompt', { timeoutMs: 90_000 });
  let release;
  const shared = new Promise(resolve => { release = resolve; });
  const measured = timing.measureGit('authorityEvidenceMs', () => shared);
  await new Promise(resolve => setTimeout(resolve, 10));
  const timeout = JSON.parse(buildMcpQueueToolTimeoutResult(timing, {
    idempotency_key: 'retry-me', rowCreated: true, rowMayStillBeCreated: false, id: 123,
  }).content[0].text);
  assert.ok(timeout.timings.authorityEvidenceMs >= 5);
  assert.equal(timeout.idempotency_key, 'retry-me');
  assert.equal(timeout.id, 123);
  assert.match(timeout.error, /row was already created/);
  release();
  await measured;
  assert.ok(timing.snapshot().timings.authorityEvidenceMs >= timeout.timings.authorityEvidenceMs);
});

// ============================================================
// Orbit — Apollo envelope tests (Phase 0)
// ============================================================
// Run via: node --test src/apollo/envelope.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { ok, pending, failedRecoverable, failedTerminal, isEnvelope } from './envelope.js';

// ── Constructor shape tests ────────────────────────────────────────────────

test('ok() produces correct shape', () => {
  const result = ok({ id: 1 }, 'Done');
  assert.deepEqual(result, { status: 'ok', data: { id: 1 }, summary: 'Done' });
});

test('pending() produces correct shape', () => {
  const result = pending('op_123', 'Build started');
  assert.deepEqual(result, { status: 'pending', operationId: 'op_123', summary: 'Build started' });
});

test('failedRecoverable() produces correct shape without suggestedAction', () => {
  const result = failedRecoverable('Network error', 'Failed to connect');
  assert.deepEqual(result, { status: 'failed_recoverable', reason: 'Network error', summary: 'Failed to connect' });
  assert.ok(!('suggestedAction' in result), 'suggestedAction key must be absent when not provided');
});

test('failedRecoverable() includes suggestedAction when provided', () => {
  const result = failedRecoverable('Network error', 'Failed to connect', 'Retry in 30s');
  assert.deepEqual(result, {
    status: 'failed_recoverable',
    reason: 'Network error',
    summary: 'Failed to connect',
    suggestedAction: 'Retry in 30s',
  });
});

test('failedTerminal() produces correct shape', () => {
  const result = failedTerminal('Permission denied', 'Cannot read file');
  assert.deepEqual(result, { status: 'failed_terminal', reason: 'Permission denied', summary: 'Cannot read file' });
});

// ── Summary validation: ok() ───────────────────────────────────────────────

test('ok() throws on missing summary', () => {
  assert.throws(() => ok({ id: 1 }, undefined), TypeError);
});

test('ok() throws on empty summary', () => {
  assert.throws(() => ok({ id: 1 }, ''), TypeError);
  assert.throws(() => ok({ id: 1 }, '   '), TypeError);
});

test('ok() throws on non-string summary', () => {
  assert.throws(() => ok({ id: 1 }, 42), TypeError);
  assert.throws(() => ok({ id: 1 }, null), TypeError);
});

// ── Summary validation: pending() ─────────────────────────────────────────

test('pending() throws on missing summary', () => {
  assert.throws(() => pending('op_1', undefined), TypeError);
});

test('pending() throws on empty summary', () => {
  assert.throws(() => pending('op_1', ''), TypeError);
  assert.throws(() => pending('op_1', '  '), TypeError);
});

test('pending() throws on non-string summary', () => {
  assert.throws(() => pending('op_1', 0), TypeError);
});

// ── Summary validation: failedRecoverable() ───────────────────────────────

test('failedRecoverable() throws on missing summary', () => {
  assert.throws(() => failedRecoverable('reason', undefined), TypeError);
});

test('failedRecoverable() throws on empty summary', () => {
  assert.throws(() => failedRecoverable('reason', ''), TypeError);
});

test('failedRecoverable() throws on non-string summary', () => {
  assert.throws(() => failedRecoverable('reason', true), TypeError);
});

// ── Summary validation: failedTerminal() ──────────────────────────────────

test('failedTerminal() throws on missing summary', () => {
  assert.throws(() => failedTerminal('reason', undefined), TypeError);
});

test('failedTerminal() throws on empty summary', () => {
  assert.throws(() => failedTerminal('reason', ''), TypeError);
});

test('failedTerminal() throws on non-string summary', () => {
  assert.throws(() => failedTerminal('reason', {}), TypeError);
});

// ── isEnvelope: accepts valid shapes ──────────────────────────────────────

test('isEnvelope accepts ok shape', () => {
  assert.ok(isEnvelope({ status: 'ok', data: 42, summary: 'done' }));
});

test('isEnvelope accepts ok shape with null data', () => {
  assert.ok(isEnvelope({ status: 'ok', data: null, summary: 'done' }));
});

test('isEnvelope accepts pending shape', () => {
  assert.ok(isEnvelope({ status: 'pending', operationId: 'op_1', summary: 'started' }));
});

test('isEnvelope accepts failed_recoverable shape', () => {
  assert.ok(isEnvelope({ status: 'failed_recoverable', reason: 'err', summary: 'failed' }));
});

test('isEnvelope accepts failed_terminal shape', () => {
  assert.ok(isEnvelope({ status: 'failed_terminal', reason: 'err', summary: 'failed' }));
});

// ── isEnvelope: rejects invalid shapes ────────────────────────────────────

test('isEnvelope rejects ok shape with no data key', () => {
  // Has summary but the 'data' key is entirely absent
  assert.ok(!isEnvelope({ status: 'ok', summary: 'done' }));
});

test('isEnvelope rejects {status:"unknown"}', () => {
  assert.ok(!isEnvelope({ status: 'unknown', summary: 'x' }));
});

test('isEnvelope rejects null', () => {
  assert.ok(!isEnvelope(null));
});

test('isEnvelope rejects non-objects', () => {
  assert.ok(!isEnvelope(42));
  assert.ok(!isEnvelope('string'));
  assert.ok(!isEnvelope(undefined));
});

test('isEnvelope rejects envelope with missing summary', () => {
  assert.ok(!isEnvelope({ status: 'ok', data: 1 }));
});

test('isEnvelope rejects envelope with empty summary', () => {
  assert.ok(!isEnvelope({ status: 'ok', data: 1, summary: '' }));
  assert.ok(!isEnvelope({ status: 'ok', data: 1, summary: '   ' }));
});

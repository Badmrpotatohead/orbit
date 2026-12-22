// Orbit â€” Apollo tool failure classification tests

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyToolFailure, isToolConfirmationGate } from './chat.js';

test('classifyToolFailure marks confirmation gates explicitly', () => {
  const failure = classifyToolFailure({
    confirmation_required: true,
    approvalId: 'apollo:123',
    summary: 'Needs approval',
  });

  assert.ok(failure);
  assert.equal(failure.kind, 'confirmation_gate');
  assert.equal(failure.retryable, false);
  assert.match(failure.guidance, /Do not retry/);
});

test('isToolConfirmationGate detects staged approvals and deferred confirmations', () => {
  assert.equal(isToolConfirmationGate({ confirmation_required: true }), true);
  assert.equal(isToolConfirmationGate({ approvalId: 'apollo:123' }), true);
  assert.equal(isToolConfirmationGate({ deferred: true }), true);
  assert.equal(isToolConfirmationGate({ status: 'pending_approval' }), true);
  assert.equal(isToolConfirmationGate({ ok: true }), false);
});

test('classifyToolFailure marks auth rejections explicitly', () => {
  const failure = classifyToolFailure({ error: 'Unauthorized: missing token' }, { responseStatus: 401 });

  assert.ok(failure);
  assert.equal(failure.kind, 'authorization_required');
  assert.equal(failure.retryable, false);
});

test('classifyToolFailure marks recoverable tool failures explicitly', () => {
  const failure = classifyToolFailure({
    status: 'failed_recoverable',
    message: 'Temporary outage',
  });

  assert.ok(failure);
  assert.equal(failure.kind, 'failed_recoverable');
  assert.equal(failure.retryable, false);
});

test('classifyToolFailure marks timeouts explicitly', () => {
  const failure = classifyToolFailure({
    error: 'Tool timed out after 30s',
  });

  assert.ok(failure);
  assert.equal(failure.kind, 'crashed_timed_out');
  assert.equal(failure.retryable, false);
});

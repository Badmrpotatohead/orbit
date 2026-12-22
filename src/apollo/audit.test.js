// ============================================================
// Orbit — Apollo audit log tests (Phase 0)
// ============================================================
// Run via: node --test src/apollo/audit.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { logApolloAction } from './audit.js';
import { ok as makeOk, pending as makePending, failedRecoverable as makeFailedRecoverable } from './envelope.js';

function captureLog() {
  const lines = [];
  return {
    lines,
    fn: (msg) => lines.push(msg),
  };
}

const BASE_ENTRY = {
  binding: 'orbit.queuePrompt',
  projectSlug: 'orbit',
  parameters: { complexity: 'medium' },
  durationMs: 42,
  conversationId: 'apollo_2026-05-08_x7',
  turnId: 't_3',
};

// ── ok envelope ───────────────────────────────────────────────────────────

test('ok envelope logs [apollo-action] prefix', () => {
  const { lines, fn } = captureLog();
  const envelope = makeOk({ huge: 'payload that must not be logged' }, 'Queued prompt #1799');
  logApolloAction({ ...BASE_ENTRY, envelope }, fn);

  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[apollo-action] '), `Expected [apollo-action] prefix, got: ${lines[0]}`);
});

test('ok envelope JSON payload omits data field', () => {
  const { lines, fn } = captureLog();
  const envelope = makeOk({ secret: 'should not appear' }, 'Queued prompt #1799');
  logApolloAction({ ...BASE_ENTRY, envelope }, fn);

  const payload = JSON.parse(lines[0].slice('[apollo-action] '.length));
  assert.equal(payload.envelope.status, 'ok');
  assert.equal(payload.envelope.summary, 'Queued prompt #1799');
  assert.ok(!('data' in payload.envelope), 'data must not appear in logged envelope');
});

test('ok envelope includes binding, projectSlug, durationMs, conversationId, turnId', () => {
  const { lines, fn } = captureLog();
  const envelope = makeOk({}, 'Done');
  logApolloAction({ ...BASE_ENTRY, envelope }, fn);

  const payload = JSON.parse(lines[0].slice('[apollo-action] '.length));
  assert.equal(payload.binding, 'orbit.queuePrompt');
  assert.equal(payload.projectSlug, 'orbit');
  assert.equal(payload.durationMs, 42);
  assert.equal(payload.conversationId, 'apollo_2026-05-08_x7');
  assert.equal(payload.turnId, 't_3');
});

// ── pending envelope ──────────────────────────────────────────────────────

test('pending envelope logs operationId and summary', () => {
  const { lines, fn } = captureLog();
  const envelope = makePending('build_abc', 'Build started');
  logApolloAction({ ...BASE_ENTRY, envelope }, fn);

  const payload = JSON.parse(lines[0].slice('[apollo-action] '.length));
  assert.equal(payload.envelope.status, 'pending');
  assert.equal(payload.envelope.operationId, 'build_abc');
  assert.equal(payload.envelope.summary, 'Build started');
});

// ── failed_recoverable envelope ───────────────────────────────────────────

test('failed_recoverable envelope logs reason and summary', () => {
  const { lines, fn } = captureLog();
  const envelope = makeFailedRecoverable('Timeout', 'Build timed out', 'Retry with longer timeout');
  logApolloAction({ ...BASE_ENTRY, envelope }, fn);

  const payload = JSON.parse(lines[0].slice('[apollo-action] '.length));
  assert.equal(payload.envelope.status, 'failed_recoverable');
  assert.equal(payload.envelope.reason, 'Timeout');
  assert.equal(payload.envelope.summary, 'Build timed out');
  assert.equal(payload.envelope.suggestedAction, 'Retry with longer timeout');
});

// ── Parameter redaction ───────────────────────────────────────────────────

test('parameter redaction: secret/token/key/password/credential are redacted', () => {
  const { lines, fn } = captureLog();
  const envelope = makeOk({}, 'Done');
  logApolloAction({
    ...BASE_ENTRY,
    parameters: {
      apiKey: 'sk-abc',
      token: 'xyz',
      TOKEN: 'AAA',
      SECRET: 'bbb',
      password: 'hunter2',
      credential: 'cred',
      safe: 'visible',
    },
    envelope,
  }, fn);

  const payload = JSON.parse(lines[0].slice('[apollo-action] '.length));
  assert.equal(payload.parameters.apiKey, '[REDACTED]', 'apiKey (contains "key") must be redacted');
  assert.equal(payload.parameters.token, '[REDACTED]', 'token must be redacted');
  assert.equal(payload.parameters.TOKEN, '[REDACTED]', 'TOKEN (case-insensitive) must be redacted');
  assert.equal(payload.parameters.SECRET, '[REDACTED]', 'SECRET (case-insensitive) must be redacted');
  assert.equal(payload.parameters.password, '[REDACTED]', 'password must be redacted');
  assert.equal(payload.parameters.credential, '[REDACTED]', 'credential must be redacted');
  assert.equal(payload.parameters.safe, 'visible', 'safe key must not be redacted');
});

// ── Invalid envelope → [apollo-action-error] ──────────────────────────────

test('invalid envelope (missing summary) logs [apollo-action-error]', () => {
  const { lines, fn } = captureLog();
  const badEnvelope = { status: 'ok', data: 1 }; // no summary
  logApolloAction({ ...BASE_ENTRY, envelope: badEnvelope }, fn);

  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[apollo-action-error] '), `Expected error prefix, got: ${lines[0]}`);
});

test('invalid envelope ({status:"bogus"}) logs [apollo-action-error]', () => {
  const { lines, fn } = captureLog();
  const badEnvelope = { status: 'bogus', summary: 'something' };
  logApolloAction({ ...BASE_ENTRY, envelope: badEnvelope }, fn);

  assert.ok(lines[0].startsWith('[apollo-action-error] '));
});

// ── Required field validation ──────────────────────────────────────────────

test('missing binding logs [apollo-action-error]', () => {
  const { lines, fn } = captureLog();
  const envelope = makeOk({}, 'Done');
  logApolloAction({ ...BASE_ENTRY, binding: undefined, envelope }, fn);

  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[apollo-action-error] '));
});

test('missing envelope logs [apollo-action-error]', () => {
  const { lines, fn } = captureLog();
  logApolloAction({ ...BASE_ENTRY, envelope: undefined }, fn);

  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[apollo-action-error] '));
});

test('missing conversationId logs [apollo-action-error]', () => {
  const { lines, fn } = captureLog();
  const envelope = makeOk({}, 'Done');
  logApolloAction({ ...BASE_ENTRY, conversationId: undefined, envelope }, fn);

  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[apollo-action-error] '));
});

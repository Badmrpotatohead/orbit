import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  classifyProjectionInvalidationPath,
  createProjectionBackpressure,
  maybeLogDuplicatePromptTagWarning,
  getDuplicatePromptTagWarningDiagnostics,
} from '../src/projection-backpressure.js';

const project = {
  path: 'C:/tmp/orbit-project',
  completion_log: 'COMPLETION_LOG.md',
};

test('classifies only exact completion and audit artifact paths as low priority', () => {
  assert.equal(classifyProjectionInvalidationPath(project, join(project.path, 'COMPLETION_LOG.md')).priority, 'low');
  assert.equal(classifyProjectionInvalidationPath(project, join(project.path, 'COMPLETION_LOG.archive.md')).priority, 'low');
  assert.equal(classifyProjectionInvalidationPath(project, join(project.path, 'context', 'audits', 'audit-4631.md')).priority, 'low');
  assert.equal(classifyProjectionInvalidationPath(project, join(project.path, 'context', 'notes.md')).priority, 'normal');
  assert.equal(classifyProjectionInvalidationPath(project, join(project.path, 'src', 'server.js')).priority, 'normal');
  assert.equal(classifyProjectionInvalidationPath(project, join(project.path, 'context', 'audits', 'nested', 'audit.md')).priority, 'normal');
});

test('classifies the generated projection cache file for the matching slug only', () => {
  const cacheDir = 'C:/tmp/orbit-home/completion-projection';
  assert.equal(
    classifyProjectionInvalidationPath(project, join(cacheDir, 'orbit.json'), { slug: 'orbit', cacheDir }).priority,
    'low',
  );
  assert.equal(
    classifyProjectionInvalidationPath(project, join(cacheDir, 'other.json'), { slug: 'orbit', cacheDir }).priority,
    'normal',
  );
});

test('low-priority projection invalidations are coalesced and minimum-interval limited', () => {
  let t = 1000;
  const bp = createProjectionBackpressure({
    now: () => t,
    getHealth: () => ({ status: 'ok' }),
    minIntervalMs: 8000,
    degradedDelayMs: 12000,
  });
  bp.noteInvalidation('orbit', { priority: 'low', reason: 'completion-log' });
  assert.equal(bp.delayFor('orbit', { priority: 'low', baseDelayMs: 2000 }), 2000);
  bp.markRunStart('orbit');
  t += 1000;
  bp.markRunEnd('orbit', 1000);

  t += 1000;
  bp.noteInvalidation('orbit', { priority: 'low', reason: 'completion-log' });
  bp.noteInvalidation('orbit', { priority: 'low', reason: 'completion-log' });
  const delay = bp.delayFor('orbit', { priority: 'low', baseDelayMs: 2000 });
  assert.equal(delay, 7000);
  const diag = bp.diagnostics().projects.orbit;
  assert.equal(diag.pendingInvalidations, 2);
  assert.equal(diag.coalescedInvalidations, 1);
  assert.match(diag.lastDelayedReason, /minimum interval/);
});

test('degraded health delays low-priority projection work', () => {
  const bp = createProjectionBackpressure({
    now: () => 5000,
    getHealth: () => ({ status: 'degraded', currentHeavyOp: { label: '/queue/all:build' } }),
    minIntervalMs: 8000,
    degradedDelayMs: 12000,
  });
  bp.noteInvalidation('orbit', { priority: 'low', reason: 'audit-markdown' });
  assert.equal(bp.delayFor('orbit', { priority: 'low', baseDelayMs: 2000 }), 12000);
  const diag = bp.diagnostics().projects.orbit;
  assert.equal(diag.delayedByHealth, true);
  assert.match(diag.lastDelayedReason, /health degraded/);
});

test('duplicate prompt tag warnings are cooldown limited', () => {
  const messages = [];
  const conflicts = [{ number: '1', count: 2 }, { number: '2', count: 3 }];
  const first = maybeLogDuplicatePromptTagWarning({
    slug: 'unit-dup',
    conflicts,
    log: (msg) => messages.push(msg),
    now: 10_000,
    cooldownMs: 60_000,
  });
  const second = maybeLogDuplicatePromptTagWarning({
    slug: 'unit-dup',
    conflicts,
    log: (msg) => messages.push(msg),
    now: 20_000,
    cooldownMs: 60_000,
  });
  assert.equal(first.emitted, true);
  assert.equal(second.emitted, false);
  assert.equal(messages.length, 1);
  const diag = getDuplicatePromptTagWarningDiagnostics(20_000)['unit-dup'];
  assert.equal(diag.suppressed, 1);
  assert.equal(diag.summary.count, 2);
});


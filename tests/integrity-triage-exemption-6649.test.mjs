import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { completionLogMissingFlag } from '../src/completion-log-accounting.js';
import {
  INTEGRITY_TRIAGE_EXEMPT_CLASSES,
  integrityFlagsEligibleForLlmTriage,
} from '../src/integrity-triage-policy.js';

test('self-describing completion-log flags remain deterministic but never dispatch paid triage', () => {
  const completionLogFlag = completionLogMissingFlag({
    reason: 'Configured completion log does not contain this prompt number.',
    project: 'orbit',
    promptNumber: '6432',
    queueRowId: 6432,
    trigger: 'test',
  });
  const interpretiveFlag = {
    class: 'GHOST_SHIP',
    severity: 'high',
    detail: 'Needs interpretation.',
  };
  const dispatched = [];

  for (const flag of integrityFlagsEligibleForLlmTriage([completionLogFlag, interpretiveFlag])) {
    dispatched.push(flag.class);
  }

  assert.deepEqual(INTEGRITY_TRIAGE_EXEMPT_CLASSES, ['completion_log_missing_entry']);
  assert.equal(completionLogFlag.class, 'completion_log_missing_entry');
  assert.equal(completionLogFlag.severity, 'high');
  assert.match(completionLogFlag.detail, /reached a terminal state without an entry/);
  assert.deepEqual(dispatched, ['GHOST_SHIP']);
});

test('the production triage pass filters exemptions before preserving the twelve-call cap', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('async function _runIntegrityTriagePass');
  const end = server.indexOf('const _scheduledReconcileGate', start);
  const triagePass = server.slice(start, end);

  assert.match(triagePass, /integrityFlagsEligibleForLlmTriage\(pending\)/);
  assert.match(triagePass, /eligible\.slice\(0, INTEGRITY_TRIAGE_MAX_PER_SWEEP\)/);
  assert.match(triagePass, /callIntegrityTriage\(flag\)/);
});

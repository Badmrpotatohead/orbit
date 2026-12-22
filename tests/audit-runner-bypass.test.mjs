import assert from 'node:assert/strict';
import test from 'node:test';
import { isAuditBypassQueueRow } from '../src/audit-runner-bypass.js';

test('audit bypass accepts read-only expected outcome', () => {
  assert.equal(isAuditBypassQueueRow({
    expected_outcome: 'none',
    content: '[Orbit] Prompt #10 — Inspect status only',
  }), true);
});

test('audit bypass accepts audit artifact file_write rows', () => {
  assert.equal(isAuditBypassQueueRow({
    expected_outcome: 'file_write',
    outcome_paths: JSON.stringify(['context/audits/audit-123-example.md']),
    content: '[Orbit] Prompt #123 — Audit queue startup\nWrite full output to: context/audits/audit-123-example.md',
  }), true);
});

test('audit bypass rejects normal file writes and commits', () => {
  assert.equal(isAuditBypassQueueRow({
    expected_outcome: 'file_write',
    outcome_paths: JSON.stringify(['context/specs/plan.md']),
    content: '[Orbit] Prompt #124 — Write implementation plan',
  }), false);

  assert.equal(isAuditBypassQueueRow({
    expected_outcome: 'commit',
    content: '[Orbit] Prompt #125 — Fix queue runner',
  }), false);
});

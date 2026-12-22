import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditDispositionFromCommit, auditRecordOrigin } from '../src/audit-auto-queue.js';

test('#5653 stamps origin only from an explicit producing-prompt declaration', () => {
  assert.equal(auditRecordOrigin('[Orbit] Prompt #5653 — AUDIT: inspect queue\ncomplexity: low\naudit: true'), 'commissioned');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #5653 — Fix queue', { auditInjected: true }), 'auto-injected');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #5653 — Fix queue'), null, 'non-audit prompts cannot self-register');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6592 — Fix queue', null, {
    changedFiles: ['context/audits/audit-6592-agent-notes.md'],
  }), 'agent-volunteered', 'an audit artifact cannot commission itself');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6592 — Fix queue', null, {
    sessionResult: 'Wrote context\\audits\\audit-6592-agent-notes.md',
  }), 'agent-volunteered', 'session output is artifact evidence, not prompt intent');
});

test('#6929 accepts explicit audit declarations and rejects wording as provenance', () => {
  const undeclared = [
    '[Orbit] Prompt #6601 — AUDIT: inspect queue',
    '[Orbit] Prompt #6601 — Audit inspect queue',
    'PROMPT — Diagnostic: inspect queue',
    'Board #6601 - Probe: inspect queue',
    'Board #6601 — Investigation: inspect queue',
    '[Orbit] Prompt #6601 — Inspect queue registration',
    '[Orbit] Prompt #6601 — Queue safety AUDIT: registration',
  ];
  for (const title of undeclared) assert.equal(auditRecordOrigin(title), null, title);
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Queue work\nAudit-only: inspect registration'), null);
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Queue work\nTask: Audit queue registration'), null);
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Queue work\ncomplexity: low\naudit: true'), 'commissioned');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Audit Center work\ncomplexity: low\naudit: false'), null);
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Queue work', { promptType: 'audit' }), 'commissioned');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Queue work', null, {
    expectedOutcome: 'file_write',
    outcomePaths: '["context/audits/audit-6601-registration.md"]',
  }), 'commissioned');
  assert.equal(auditRecordOrigin('[Orbit] Prompt #6601 — Queue work', {
    expected_outcome: 'file_write',
    outcome_paths: ['context/audits/audit-6601-registration.md'],
  }), 'commissioned');
});

test('#5653 derives disposition from reachable commit contents, never agent report text', () => {
  assert.equal(auditDispositionFromCommit({
    commitReachable: true,
    commitFiles: ['context/audits/audit-5653-proof.md', 'COMPLETION_LOG.md'],
  }), 'pending');
  assert.equal(auditDispositionFromCommit({
    commitReachable: true,
    commitFiles: ['context/audits/audit-5653-proof.md', 'src/queue.js'],
  }), 'resolved');
  assert.equal(auditDispositionFromCommit({
    commitReachable: false,
    commitFiles: ['src/queue.js'],
  }), 'pending');
});

test('#5653 keeps the Audit Center default restricted and exposes both toggles', () => {
  const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(queue, /origin = 'commissioned'/);
  assert.match(queue, /origin IN \('commissioned', 'auto-injected', 'agent-volunteered'\)/);
  assert.match(queue, /disposition = 'pending'/);
  assert.match(dashboard, /Show resolved/);
  assert.match(dashboard, /Show unrequested/);
  assert.match(dashboard, /var _auditShowResolved = false/);
  assert.match(dashboard, /localStorage\.getItem\('orbit-audit-show-unrequested'\)/);
  assert.match(dashboard, /if \(!_auditShowUnrequested \|\| !rows\.length\) return ''/);
  assert.match(dashboard, /localStorage\.setItem\('orbit-audit-show-unrequested', String\(_auditShowUnrequested\)\)/);
  assert.match(dashboard, /data\.statusCounts\?\.reviewed/);
});

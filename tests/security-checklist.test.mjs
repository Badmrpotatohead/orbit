import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ASVS_SOURCE_URL,
  ASVS_VERSION,
  getChecklistForFinding,
  securityChecklistInternals,
} from '../src/security/checklist.js';
import { securityFindingDto } from '../src/security/service.js';

test('catalog is pinned to ASVS 5.0.0 and every mapped control is unassessed', () => {
  assert.equal(ASVS_VERSION, '5.0.0');
  assert.match(ASVS_SOURCE_URL, /OWASP\/ASVS\/v5\.0\.0\/5\.0\/docs_en/);
  for (const control of Object.values(securityChecklistInternals.controls)) {
    assert.equal(typeof control.manualEvidence, 'string');
  }
  const checklist = getChecklistForFinding({ type: 'secret', ruleId: 'aws-access-key' });
  assert.equal(checklist.status, 'unassessed');
  assert.deepEqual(checklist.references.map(item => item.id), ['v5.0.0-13.3.1', 'v5.0.0-13.3.4']);
  assert.ok(checklist.references.every(item => item.url === ASVS_SOURCE_URL && item.controlId.startsWith('V')));
  assert.ok(checklist.references.every(item => item.status === 'unassessed'));
  assert.match(checklist.note, /manual evidence/i);
});

test('deterministic scanner families map to bounded ASVS context', () => {
  assert.deepEqual(getChecklistForFinding({ type: 'cve', ruleId: 'npm:GHSA-example' }).references.map(item => item.id), ['v5.0.0-15.2.1']);
  assert.deepEqual(getChecklistForFinding({ type: 'cve', ruleId: 'pypi:PYSEC-2026-1' }).references.map(item => item.id), ['v5.0.0-15.2.1']);
  assert.deepEqual(getChecklistForFinding({ type: 'code', ruleId: 'orbit.security.eval' }).references.map(item => item.id), ['v5.0.0-1.3.2']);
  assert.deepEqual(getChecklistForFinding({ type: 'code', ruleId: 'orbit.security.innerhtml' }).references.map(item => item.id), ['v5.0.0-1.3.1']);
});

test('unknown and model findings remain explicitly unassessed without inferred controls', () => {
  const checklist = getChecklistForFinding({ type: 'code', ruleId: 'model:authorization' });
  assert.equal(checklist.status, 'unassessed');
  assert.deepEqual(checklist.references, []);
  assert.match(checklist.note, /No deterministic ASVS mapping/);
});

test('finding DTO exposes checklist metadata without changing lifecycle status', () => {
  const finding = securityFindingDto({
    id: 'finding-1', project: 'demo', type: 'secret', ruleId: 'github-pat', scanner: 'secrets',
    title: 'Credential', impact: 'Exposure', severity: 'urgent', path: 'config.js', container: 'module',
    state: 'open', occurrences: [], history: [], remediation: null,
  });
  assert.equal(finding.state, 'open');
  assert.equal(finding.checklist.status, 'unassessed');
  assert.deepEqual(finding.checklist.references.map(item => item.id), ['v5.0.0-13.3.1', 'v5.0.0-13.3.4']);
  assert.match(JSON.stringify(finding), /Reference mapping only/);
});

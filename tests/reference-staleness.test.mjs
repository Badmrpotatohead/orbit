import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getMissingScaffoldFiles, migrateLegacyReferenceDeltaFile, scaffoldProject } from '../src/project-scaffold.js';
import {
  checkReferenceStaleness,
  countPendingReferenceEntries,
  describeReferenceCurationDrift,
  renderReferenceDeltaTemplate,
  renderReferenceRegistryTemplate,
} from '../src/reference-staleness.js';

const ROOT = 'C:\\Sivants Projects\\Orbit';
const TMP = join(ROOT, '.tmp-reference-staleness-tests');

function resetDir(name) {
  const dir = join(TMP, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeCompletionLog(projectPath, entries) {
  const body = entries.map((entry) => [
    `## PROMPT #${entry.number} - ${entry.title || 'Test'}`,
    `**Status:** ${entry.status || 'Shipped'}`,
    `**Date:** ${entry.date}`,
    '**Commit:** abc1234',
    '**Model:** test',
    '**Notes:** test',
    '',
  ].join('\n')).join('\n');
  writeFileSync(join(projectPath, 'COMPLETION_LOG.md'), body, 'utf8');
}

test.after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

test('scaffoldProject migrates a legacy delta byte-for-byte and does not scaffold a registry', () => {
  const projectPath = resetDir('scaffold');
  const coreDir = join(projectPath, 'context', 'core');
  mkdirSync(coreDir, { recursive: true });
  const legacyBytes = Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x20, 0x44, 0x65, 0x6c, 0x74, 0x61, 0x0d, 0x0a]);
  writeFileSync(join(coreDir, 'orbit-reference-delta.md'), legacyBytes);

  const result = scaffoldProject(projectPath, 'Test Project', 'test-project', { mode: 'repair' });

  assert.deepEqual(readFileSync(join(coreDir, 'test-project-reference-delta.md')), legacyBytes);
  assert.equal(existsSync(join(coreDir, 'orbit-reference-delta.md')), false);
  assert.ok(result.filesWritten.includes('context/core/test-project-reference-delta.md'));
  assert.equal(existsSync(join(coreDir, 'test-project-reference-v1.md')), false);
});

test('legacy migration is idempotent, skips an existing destination, and leaves orbit untouched', () => {
  const projectPath = resetDir('migration-idempotent');
  const coreDir = join(projectPath, 'context', 'core');
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(join(coreDir, 'orbit-reference-delta.md'), 'legacy', 'utf8');
  writeFileSync(join(coreDir, 'sample-reference-delta.md'), 'correct', 'utf8');

  assert.equal(migrateLegacyReferenceDeltaFile(projectPath, 'sample').renamed, false);
  assert.equal(readFileSync(join(coreDir, 'orbit-reference-delta.md'), 'utf8'), 'legacy');
  assert.equal(readFileSync(join(coreDir, 'sample-reference-delta.md'), 'utf8'), 'correct');
  assert.equal(migrateLegacyReferenceDeltaFile(projectPath, 'orbit').renamed, false);
  assert.equal(readFileSync(join(coreDir, 'orbit-reference-delta.md'), 'utf8'), 'legacy');
});

test('scaffoldProject creates only the correctly named delta for a new project', () => {
  const projectPath = resetDir('new-project');
  const result = scaffoldProject(projectPath, 'Versioned Project', 'versioned-project', { mode: 'repair' });
  const coreDir = join(projectPath, 'context', 'core');

  assert.ok(result.filesWritten.includes('context/core/versioned-project-reference-delta.md'));
  assert.equal(existsSync(join(coreDir, 'versioned-project-reference-delta.md')), true);
  assert.equal(existsSync(join(coreDir, 'versioned-project-reference-v1.md')), false);
  assert.equal(getMissingScaffoldFiles(projectPath, 'versioned-project').includes('context/core/versioned-project-reference-delta.md'), false);
});

test('checkReferenceStaleness reports not stale for current empty reference docs', () => {
  const projectPath = resetDir('fresh');
  const coreDir = join(projectPath, 'context', 'core');
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(join(coreDir, 'fresh-reference-v1.md'), renderReferenceRegistryTemplate('Fresh', 'fresh', new Date('2026-06-30T00:00:00.000Z')), 'utf8');
  writeFileSync(join(coreDir, 'fresh-reference-delta.md'), renderReferenceDeltaTemplate('Fresh', 'fresh'), 'utf8');
  writeCompletionLog(projectPath, [
    { number: 1, date: '2026-06-29' },
  ]);

  const result = checkReferenceStaleness({ path: projectPath, slug: 'fresh' }, { now: '2026-06-30T12:00:00.000Z' });

  assert.equal(result.stale, false);
  assert.equal(result.pendingDeltaEntries, 0);
});

test('checkReferenceStaleness treats a date-only reconciliation as covering that calendar day', () => {
  const projectPath = resetDir('same-day');
  const coreDir = join(projectPath, 'context', 'core');
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(join(coreDir, 'same-day-reference-v1.md'), renderReferenceRegistryTemplate('Same Day', 'same-day', new Date('2026-06-30T00:00:00.000Z')), 'utf8');
  writeFileSync(join(coreDir, 'same-day-reference-delta.md'), renderReferenceDeltaTemplate('Same Day', 'same-day'), 'utf8');
  writeCompletionLog(projectPath, Array.from({ length: 21 }, (_, index) => ({
    number: index + 1,
    date: '2026-06-30T18:00:00.000Z',
  })));

  const result = checkReferenceStaleness({ path: projectPath, slug: 'same-day' }, { now: '2026-06-30T20:00:00.000Z' });

  assert.equal(result.stale, false);
  assert.equal(result.shippedSinceReconciled, 0);
});

test('checkReferenceStaleness flags old reconciliation date', () => {
  const projectPath = resetDir('old-date');
  const coreDir = join(projectPath, 'context', 'core');
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(join(coreDir, 'old-reference-v1.md'), renderReferenceRegistryTemplate('Old', 'old', new Date('2026-03-01T00:00:00.000Z')), 'utf8');
  writeFileSync(join(coreDir, 'old-reference-delta.md'), renderReferenceDeltaTemplate('Old', 'old'), 'utf8');
  writeCompletionLog(projectPath, []);

  const result = checkReferenceStaleness({ path: projectPath, slug: 'old' }, { now: '2026-06-30T12:00:00.000Z' });

  assert.equal(result.stale, true);
  assert.match(result.reasons.join('\n'), /days ago/);
});

test('checkReferenceStaleness flags shipped prompt and pending delta thresholds', () => {
  const projectPath = resetDir('thresholds');
  const coreDir = join(projectPath, 'context', 'core');
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(join(coreDir, 'thresholds-reference-v1.md'), renderReferenceRegistryTemplate('Thresholds', 'thresholds', new Date('2026-06-01T00:00:00.000Z')), 'utf8');
  const pending = Array.from({ length: 15 }, (_, index) => `### Feature ${index + 1}\n- **Status:** Shipped (#${index + 1})`).join('\n\n');
  writeFileSync(join(coreDir, 'thresholds-reference-delta.md'), `${renderReferenceDeltaTemplate('Thresholds', 'thresholds')}\n${pending}\n`, 'utf8');
  writeCompletionLog(projectPath, Array.from({ length: 21 }, (_, index) => ({
    number: index + 1,
    date: '2026-06-15',
  })));

  const result = checkReferenceStaleness({ path: projectPath, slug: 'thresholds' }, { now: '2026-06-30T12:00:00.000Z' });

  assert.equal(result.stale, true);
  assert.equal(result.pendingDeltaEntries, 15);
  assert.equal(result.shippedSinceReconciled, 21);
  assert.match(result.reasons.join('\n'), /pending delta entries/);
  assert.match(result.reasons.join('\n'), /shipped prompts/);
});

test('countPendingReferenceEntries only counts feature headings under pending entries', () => {
  const content = [
    'Entry schema:',
    '```md',
    '### [Feature Name]',
    '- **Status:** Shipped (#NNNN)',
    '```',
    '## Pending entries',
    '```md',
    '### [Template Under Pending]',
    '- **Status:** Shipped (#NNNN)',
    '```',
    '### One',
    '### Two',
    '## Rejected (not reference-worthy)',
    '### Rejected feature',
  ].join('\n');

  assert.equal(countPendingReferenceEntries(content), 2);
});

// ── describeReferenceCurationDrift (Reference tab staleness nudge) ─────────

test('describeReferenceCurationDrift returns null when nothing is pending', () => {
  assert.equal(describeReferenceCurationDrift({ slug: 'cadenze', pendingCount: 0, lastSuccessAt: null }), null);
  assert.equal(describeReferenceCurationDrift({ slug: 'cadenze', pendingCount: -1, lastSuccessAt: null }), null);
});

test('describeReferenceCurationDrift returns null without a project slug', () => {
  assert.equal(describeReferenceCurationDrift({ slug: '', pendingCount: 5 }), null);
});

test('describeReferenceCurationDrift names the project, the pending count, and "never" when lastSuccessAt is null', () => {
  const warning = describeReferenceCurationDrift({
    slug: 'cadenze',
    projectName: 'Cadenze',
    pendingCount: 115,
    lastSuccessAt: null,
    now: '2026-09-11T00:00:00.000Z',
  });
  assert.ok(warning);
  assert.equal(warning.project, 'cadenze');
  assert.equal(warning.policyKey, 'reference-curation-drift');
  assert.equal(warning.conditionId, 'reference-curation-drift');
  assert.match(warning.reason, /Cadenze/);
  assert.match(warning.reason, /115 pending reference entries/);
  assert.match(warning.reason, /never been reconciled/);
});

test('describeReferenceCurationDrift reports elapsed days since the last successful reconcile', () => {
  const warning = describeReferenceCurationDrift({
    slug: 'orbit',
    projectName: 'Orbit',
    pendingCount: 3,
    lastSuccessAt: '2026-08-01T00:00:00.000Z',
    now: '2026-09-11T00:00:00.000Z',
  });
  assert.ok(warning);
  assert.match(warning.reason, /3 pending reference entries/);
  assert.match(warning.reason, /last reconciled 41 days ago/);
});

test('describeReferenceCurationDrift uses singular wording for exactly one pending entry', () => {
  const warning = describeReferenceCurationDrift({
    slug: 'orbit',
    pendingCount: 1,
    lastSuccessAt: '2026-09-10T00:00:00.000Z',
    now: '2026-09-11T00:00:00.000Z',
  });
  assert.ok(warning);
  assert.match(warning.reason, /1 pending reference entry\b/);
  assert.doesNotMatch(warning.reason, /1 pending reference entries/);
  assert.match(warning.reason, /last reconciled 1 day ago/);
});

test('describeReferenceCurationDrift falls back to the slug when no project name is given', () => {
  const warning = describeReferenceCurationDrift({ slug: 'cadenze', pendingCount: 4, lastSuccessAt: null });
  assert.match(warning.title, /^cadenze/);
});

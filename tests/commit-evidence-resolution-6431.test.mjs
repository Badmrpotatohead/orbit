import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { resolveCommitEvidenceAtRecord } from '../src/commit-evidence-resolution.js';
import { runCommitEvidenceRecordGoldenFixtures } from '../scripts/verdict-integrity-scan.mjs';
import { auditCommitEvidenceRows, renderAudit } from '../scripts/audit-unresolvable-commit-evidence-6431.mjs';

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createRepository(root) {
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.email', 'orbit-test@sivants.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'proof.txt'), 'real commit evidence\n');
  git(root, ['add', '--', 'proof.txt']);
  git(root, ['commit', '-m', '[Orbit] Prompt #6431 — real short hash fixture']);
  return git(root, ['rev-parse', 'HEAD']);
}

test('#6431 record-time resolver refuses 8a4b2c1d and accepts a real short hash by Git object resolution', () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const repo = mkdtempSync(join(scratchRoot, 'commit-evidence-resolution-6431-'));
  try {
    const fullHash = createRepository(repo);
    const fabricated = resolveCommitEvidenceAtRecord({ projectRoot: repo, hash: '8a4b2c1d' });
    assert.equal(fabricated.state, 'unverified');
    assert.equal(fabricated.accepted, false);
    assert.equal(fabricated.recordOnly, true);
    assert.match(fabricated.message, /Commit evidence refused as verified settlement evidence: 8a4b2c1d/);
    assert.match(fabricated.message, /terminal outcome was recorded.*run was not blocked or failed/i);

    const realShort = resolveCommitEvidenceAtRecord({ projectRoot: repo, hash: fullHash.slice(0, 8) });
    assert.equal(realShort.state, 'verified');
    assert.equal(realShort.accepted, true);
    assert.equal(realShort.resolvedHash, fullHash);

    const fabricatedFull = resolveCommitEvidenceAtRecord({ projectRoot: repo, hash: 'f'.repeat(40) });
    assert.equal(fabricatedFull.state, 'unverified', 'length is never acceptance evidence');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('#6431 verdict-integrity gate pins the fabricated and real-short fixtures', () => {
  const result = runCommitEvidenceRecordGoldenFixtures();
  assert.equal(result.fixtureCount, 2);
  assert.equal(result.passed, true);
  assert.equal(result.fabricated.hash, '8a4b2c1d');
  assert.equal(result.fabricated.accepted, false);
  assert.match(result.fabricated.message, /Commit evidence refused as verified settlement evidence: 8a4b2c1d/);
  assert.equal(result.legitimateShort.accepted, true);
});

test('#6431 read-only audit finds exact prompt-tagged work and reports missing work', () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const repo = mkdtempSync(join(scratchRoot, 'commit-evidence-audit-6431-'));
  try {
    createRepository(repo);
    const rows = auditCommitEvidenceRows({
      projects: { orbit: { path: repo } },
      rows: [
        { id: 1, project: 'orbit', prompt_number: '6431', status: 'completed', verdict: 'shipped' },
        { id: 2, project: 'orbit', prompt_number: '6432', status: 'completed', verdict: 'shipped' },
      ],
    });
    assert.equal(rows[0].workExists, true);
    assert.equal(rows[1].workExists, false);
    const report = renderAudit(rows, { dbPath: '/fixture/queue.db', generatedAt: '2026-08-16T00:00:00.000Z' });
    assert.match(report, /Completed\/Shipped with prompt-tagged work in project history: 1/);
    assert.match(report, /\| 2 \| #6432 \| orbit \| completed \| shipped \| no \|/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

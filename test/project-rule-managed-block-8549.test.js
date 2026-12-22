import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ORBIT_RULE_CONTRACT_VERSION,
  applyManagedBlock,
  managedBlockIsCurrent,
  parseManagedBlock,
} from '../src/project-rule-file-contract.js';
import {
  auditProjectRuleFiles,
  auditRuleContractCoverage,
} from '../src/project-rule-file-service.js';

function makeProject(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-rules-8549-'));
  mkdirSync(join(dir, 'context'), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

const HAND_WRITTEN = '# Hand-written rules\r\n\r\n- keep this line\r\n- and this one\r\n\r\n## Section\r\nz line\r\n';

test('applyManagedBlock keeps every hand-written byte and is idempotent', () => {
  const once = applyManagedBlock(HAND_WRITTEN);
  assert.ok(once.startsWith(HAND_WRITTEN), 'hand-written prefix must be byte-identical');
  assert.equal(managedBlockIsCurrent(once), true);
  assert.equal(parseManagedBlock(once).hasWiki, true);
  assert.equal(applyManagedBlock(once), once);
});

test('applyManagedBlock only adds a newline when the file lacks a final one', () => {
  const out = applyManagedBlock('no trailing newline');
  assert.ok(out.startsWith('no trailing newline\n\n'));
});

test('a stale block is refreshed in place without touching text around it', () => {
  const stale = `before\n<!-- ORBIT-MANAGED-BLOCK BEGIN v3 | old -->\nold body\n<!-- ORBIT-MANAGED-BLOCK END -->\nafter hand-written\n`;
  const out = applyManagedBlock(stale);
  assert.ok(out.startsWith('before\n'));
  assert.ok(out.endsWith('\nafter hand-written\n'));
  assert.equal(managedBlockIsCurrent(out), true);
  assert.ok(!out.includes('old body'));
});

test('fleet audit augments hand-written CLAUDE.md, creates missing files, and reports coverage', () => {
  const dir = makeProject({ 'CLAUDE.md': HAND_WRITTEN });
  try {
    const projects = { demo: { path: dir, display_name: 'Demo' } };

    const before = auditRuleContractCoverage({ projects });
    const claudeBefore = before.rows.find((r) => r.file === 'CLAUDE.md');
    assert.equal(claudeBefore.version, null);
    assert.equal(claudeBefore.hasWiki, false);
    assert.ok(before.flagged.some((f) => f.file === 'CLAUDE.md'));

    // Without augmentCustom the hand-written file is preserved untouched.
    auditProjectRuleFiles({ projects, dryRun: false });
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), HAND_WRITTEN);

    const fixed = auditProjectRuleFiles({ projects, dryRun: false, augmentCustom: true });
    assert.equal(fixed.projects[0].error, undefined);
    const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(claude.startsWith(HAND_WRITTEN));
    assert.equal(managedBlockIsCurrent(claude), true);

    const after = auditRuleContractCoverage({ projects });
    assert.deepEqual(after.flagged, []);
    for (const row of after.rows) {
      assert.equal(row.version, ORBIT_RULE_CONTRACT_VERSION);
      assert.equal(row.hasWiki, true);
    }

    // Second run changes nothing.
    const again = auditProjectRuleFiles({ projects, dryRun: false, augmentCustom: true });
    assert.deepEqual(again.projects[0].changedPaths, []);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), claude);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a generated file at the current version but missing PROJECT WIKI is flagged and regenerated', () => {
  const dir = makeProject({});
  try {
    const projects = { demo: { path: dir, display_name: 'Demo' } };
    auditProjectRuleFiles({ projects, dryRun: false });
    const path = join(dir, 'CLAUDE.md');
    const full = readFileSync(path, 'utf8');
    const stripped = full.slice(0, full.indexOf('## PROJECT WIKI')).trimEnd() + '\n';
    writeFileSync(path, stripped);

    const flagged = auditRuleContractCoverage({ projects }).flagged;
    assert.ok(flagged.some((f) => f.file === 'CLAUDE.md' && /PROJECT WIKI/.test(f.reason)));

    auditProjectRuleFiles({ projects, dryRun: false });
    assert.deepEqual(auditRuleContractCoverage({ projects }).flagged, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

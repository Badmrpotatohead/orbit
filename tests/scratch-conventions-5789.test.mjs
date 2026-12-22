import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './helpers/git.mjs';

import { generateScaffold } from '../src/project-templates.js';
import { buildProjectScaffoldPlan, getScaffoldFileEntries } from '../src/project-scaffold.js';
import { _buildProjectRuleContent } from '../src/project-rule-files.js';
import {
  ORBIT_ROOT_IGNORE_CANDIDATES,
  ORBIT_SCRATCH_CONTRACT,
  ORBIT_TMP_GITIGNORE_BLOCK,
  migrateOrbitTmpGitignores,
  mergeOrbitTmpGitignore,
} from '../src/scratch-conventions.js';

const PROJECT_ROOT = process.cwd();

function makeRoot() {
  const testRoot = join(PROJECT_ROOT, '.tmp-tests');
  mkdirSync(testRoot, { recursive: true });
  return mkdtempSync(join(testRoot, 'orbit-scratch-5789-'));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

test('scaffolded rules and fresh scaffold defaults contain the scratch contract', () => {
  const generated = generateScaffold({ projectName: 'Sample', slug: 'sample', type: 'other' });
  const claude = generated.find((file) => file.path === 'CLAUDE.md')?.content;
  const generatedIgnore = generated.find((file) => file.path === '.gitignore')?.content;
  const plan = buildProjectScaffoldPlan({ projectName: 'Sample', projectSlug: 'sample', projectPath: 'C:\\Projects\\Sample' });
  const planOrbit = plan.files.find((file) => file.path === 'ORBIT.md')?.content;
  const planIgnore = plan.files.find((file) => file.path === '.gitignore')?.content;
  const ruleContent = _buildProjectRuleContent({ display_name: 'Sample', path: PROJECT_ROOT }, PROJECT_ROOT, 'sample');
  const defaultOrbit = readFileSync(join(PROJECT_ROOT, 'defaults', 'ORBIT.md.template'), 'utf8');
  const projectOrbit = readFileSync(join(PROJECT_ROOT, 'defaults', 'project', 'ORBIT.md.template'), 'utf8');

  for (const content of [claude, planOrbit, ruleContent, defaultOrbit, projectOrbit]) {
    assert.match(content, /Put probe and diagnostic files in `\.orbit\/tmp\/`; this keeps generated scratch out of the project root\./);
  }
  for (const content of [generatedIgnore, planIgnore]) {
    assert.match(content, /^\.orbit\/$/m);
    assert.match(content, /^\.DS_Store$/m);
    assert.match(content, /BEGIN ORBIT MANAGED SCRATCH RULES/);
  }
  assert.equal(getScaffoldFileEntries('sample').find((entry) => entry.path === '.gitignore')?.defaultIncluded, true);
  assert.equal(ORBIT_SCRATCH_CONTRACT.includes('\n'), false);
});

test('scratch migration is dry-run safe, append-only, idempotent, and reports modified files', () => {
  const root = makeRoot();
  try {
    const original = '# user rule\ncustom-cache/\n';
    writeFileSync(join(root, '.gitignore'), original, 'utf8');
    const dryRun = mergeOrbitTmpGitignore(root, { dryRun: true });
    assert.equal(dryRun.status, 'would_modify');
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), original);
    assert.equal(dryRun.appendedBlock, `${ORBIT_TMP_GITIGNORE_BLOCK}\n`);

    const applied = migrateOrbitTmpGitignores({ sample: { path: root } });
    assert.deepEqual(applied.modifiedFiles, [join(root, '.gitignore')]);
    const merged = readFileSync(join(root, '.gitignore'), 'utf8');
    assert.equal(merged.startsWith(original), true);
    assert.equal(merged.endsWith(`${ORBIT_TMP_GITIGNORE_BLOCK}\n`), true);

    const second = mergeOrbitTmpGitignore(root);
    assert.equal(second.status, 'already_covered');
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), merged);
  } finally {
    cleanup(root);
  }
});

test('scratch migration skips conflicting user unignore rules without changing them', () => {
  const root = makeRoot();
  try {
    const original = '# user-owned exception\n!.orbit/tmp/\n';
    writeFileSync(join(root, '.gitignore'), original, 'utf8');
    const result = mergeOrbitTmpGitignore(root);
    assert.equal(result.status, 'conflict');
    assert.match(result.reason, /unignores/);
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), original);
  } finally {
    cleanup(root);
  }
});

test('scratch migration creates a missing .gitignore only when explicitly applied', () => {
  const root = makeRoot();
  try {
    const dryRun = mergeOrbitTmpGitignore(root, { dryRun: true });
    assert.equal(dryRun.status, 'would_modify');
    assert.equal(existsSync(join(root, '.gitignore')), false);
    const applied = mergeOrbitTmpGitignore(root);
    assert.equal(applied.status, 'modified');
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), `${ORBIT_TMP_GITIGNORE_BLOCK}\n`);
  } finally {
    cleanup(root);
  }
});

test('scratch migration append-upgrades the legacy Orbit block', () => {
  const root = makeRoot();
  try {
    const legacy = [
      '# BEGIN ORBIT MANAGED SCRATCH RULES',
      '# Probe and diagnostic files go in .orbit/tmp/.',
      '.orbit/tmp/',
      '# END ORBIT MANAGED SCRATCH RULES',
      '',
    ].join('\n');
    writeFileSync(join(root, '.gitignore'), legacy, 'utf8');
    const result = mergeOrbitTmpGitignore(root);
    const upgraded = readFileSync(join(root, '.gitignore'), 'utf8');
    assert.equal(result.status, 'modified');
    assert.equal(upgraded.startsWith(legacy), true);
    assert.match(upgraded, /^\.orbit\/$/m);
    assert.match(upgraded, /^\.DS_Store$/m);
    assert.equal(mergeOrbitTmpGitignore(root).status, 'already_covered');
  } finally {
    cleanup(root);
  }
});

test('Orbit root ignore candidates are exact-root anchored and have no tracked matches', () => {
  const rootIgnore = readFileSync(join(PROJECT_ROOT, '.gitignore'), 'utf8');
  for (const candidate of ORBIT_ROOT_IGNORE_CANDIDATES) {
    assert.match(candidate.pattern, /^\//);
    assert.match(rootIgnore, new RegExp(`^${candidate.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    const output = git(PROJECT_ROOT, ['ls-files', '--', `:(top,glob)${candidate.pattern}`]);
    assert.equal(output, '', `tracked match found for ${candidate.pattern}`);
    assert.match(candidate.reason, /always-generated/);
  }
});

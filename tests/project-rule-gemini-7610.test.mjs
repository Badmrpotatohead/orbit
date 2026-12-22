// Prompt #7610, task 2 — GEMINI.md is generated from the same canonical contract
// as ORBIT.md / AGENTS.md / CLAUDE.md, from the same single authority.
//
// The commit that decided the generated set was #6850 (4a0480828, 2026-08-31,
// landed 8f2daa038): it fixed the set at ORBIT.md + AGENTS.md + CLAUDE.md and
// left GEMINI.md out. #6841 (299227248) had first named the written paths. See
// context/project-rule-files.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ORBIT_RULE_CONTRACT_VERSION,
  REQUIRED_PROJECT_RULE_FILES,
  RUNNER_AUTO_LOADED_RULE_FILE,
  RULE_FILE_READ_ORDER,
  RUN_CONTRACT_PRECEDENCE_SECTION,
  buildRuleContractMarker,
} from '../src/project-rule-file-contract.js';
import {
  inspectProjectRuleFiles,
  reconcileProjectRuleFiles,
  resolveRuntimeRuleContract,
} from '../src/project-rule-file-service.js';

const RULE_FILES = ['ORBIT.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
const SLUG = 'gemini-rule-fixture-7610';

function makeFixture(t, { files = null } = {}) {
  const projectPath = mkdtempSync(join(tmpdir(), 'orbit-gemini-7610-'));
  t.after(() => rmSync(projectPath, { recursive: true, force: true }));
  mkdirSync(join(projectPath, 'context'), { recursive: true });
  for (const [name, content] of Object.entries(files || {})) {
    writeFileSync(join(projectPath, name), content, 'utf8');
  }
  return {
    projectPath,
    projectConfig: { display_name: 'Gemini Rule Fixture', path: projectPath, context_dir: 'context' },
  };
}

function converge(fixture) {
  return reconcileProjectRuleFiles({
    projectConfig: fixture.projectConfig,
    projectPath: fixture.projectPath,
    slug: SLUG,
  });
}

function readRule(fixture, name) {
  const path = join(fixture.projectPath, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

test('GEMINI.md is part of the written, read, and required rule-file set', () => {
  assert.ok(REQUIRED_PROJECT_RULE_FILES.includes('GEMINI.md'), 'GEMINI.md must be a required generated file');
  assert.ok(RULE_FILE_READ_ORDER.includes('GEMINI.md'), 'a verified GEMINI.md may supply the contract');
  assert.equal(REQUIRED_PROJECT_RULE_FILES.length, 4);
  // Antigravity stays out of the auto-load map on purpose: nothing measured
  // confirms the AGY CLI loads a PROJECT GEMINI.md from cwd, and claiming it
  // would make prompt composition skip the inline contract. Its global
  // ~/.gemini/GEMINI.md IS loaded (measured 2026-09-17, #7602).
  assert.equal(Object.hasOwn(RUNNER_AUTO_LOADED_RULE_FILE, 'antigravity'), false);
});

test('a fresh project gets four generated files and GEMINI.md carries the run contract', (t) => {
  const fixture = makeFixture(t);
  const result = converge(fixture);

  assert.deepEqual(result.changedPaths.map(path => path.split(/[\\/]/).pop()).sort(), [...RULE_FILES].sort());
  assert.ok(existsSync(join(fixture.projectPath, 'GEMINI.md')));

  const gemini = readRule(fixture, 'GEMINI.md');
  assert.ok(gemini.startsWith(buildRuleContractMarker()), 'GEMINI.md must carry the versioned marker');
  assert.equal(ORBIT_RULE_CONTRACT_VERSION, 5);
  // The run contract itself: finish steps, the completion-report template, and
  // the queued-execution prompt contract.
  assert.match(gemini, /<completion_report>/);
  assert.match(gemini, /## Prompt contract/);
  // And the statement that a prompt's run contract beats a user-level rule file.
  assert.ok(gemini.includes(RUN_CONTRACT_PRECEDENCE_SECTION));
  assert.match(gemini, /~\/\.gemini\/GEMINI\.md/);
  assert.match(gemini, /--no-verify/);
  assert.match(gemini, /COMPLETION_LOG\.md/);

  // The execution contract carries it too.
  assert.ok(readRule(fixture, 'ORBIT.md').includes(RUN_CONTRACT_PRECEDENCE_SECTION));
  assert.match(readRule(fixture, 'ORBIT.md'), /ORBIT EXECUTION RULES/);
});

test('regeneration keeps all four files in sync', (t) => {
  const fixture = makeFixture(t);
  converge(fixture);
  const first = RULE_FILES.map(name => readRule(fixture, name));
  assert.notEqual(first[0], first[1], 'ORBIT.md is the lean execution contract');
  for (const name of ['CLAUDE.md', 'GEMINI.md']) {
    assert.equal(readRule(fixture, name), first[1], `${name} must equal AGENTS.md byte-for-byte`);
  }
  assert.equal(inspectProjectRuleFiles({
    projectConfig: fixture.projectConfig, projectPath: fixture.projectPath, slug: SLUG,
  }).overall, 'current');

  // A context change regenerates every interactive file — including GEMINI.md —
  // and leaves the execution contract alone.
  writeFileSync(join(fixture.projectPath, 'context', 'tech-stack.md'), '# Stack\n\nNode 22.\n', 'utf8');
  const second = converge(fixture);
  assert.equal(second.changedPaths.length, 3, 'only the interactive files regenerate');
  const bodies = RULE_FILES.map(name => readRule(fixture, name));
  assert.equal(bodies[0], first[0], 'ORBIT.md is unchanged by a context-only edit');
  assert.equal(bodies[1], bodies[2]);
  assert.equal(bodies[1], bodies[3]);
  assert.equal(inspectProjectRuleFiles({
    projectConfig: fixture.projectConfig, projectPath: fixture.projectPath, slug: SLUG,
  }).overall, 'current', 'a converged set must not report drift');
});

test('a hand-written GEMINI.md is preserved, and agy still receives the contract inline', (t) => {
  const custom = '# House Gemini rules\n\nAsk before running tests.\n';
  const fixture = makeFixture(t, { files: { 'GEMINI.md': custom } });
  const result = converge(fixture);

  assert.equal(readRule(fixture, 'GEMINI.md'), custom, 'custom content is never overwritten');
  assert.ok(result.preservedPaths.some(path => path.endsWith('GEMINI.md')));

  const runtime = resolveRuntimeRuleContract({
    projectConfig: fixture.projectConfig,
    projectPath: fixture.projectPath,
    slug: SLUG,
    runner: 'antigravity',
  });
  assert.equal(runtime.autoLoadedRulesFile, null, 'no verified auto-load contract exists for AGY');
  assert.equal(runtime.autoLoadedVerified, false);
  assert.ok(runtime.injectedBlock, 'Orbit must still inject the contract for an AGY run');
  assert.ok(runtime.injectedBlock.content.indexOf(RUN_CONTRACT_PRECEDENCE_SECTION) !== -1);
});

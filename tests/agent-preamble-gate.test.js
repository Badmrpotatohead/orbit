// tests/agent-preamble-gate.test.js
//
// Verifies that the agent commit protocol injection in applyAgentPreamble
// is gated on ORBIT_COMMIT_MODE=runner (per #NEXT-gate / audit #1882).
//
// Two cases:
//   1. ORBIT_COMMIT_MODE=runner  → preamble includes ORBIT_HANDOFF_BEGIN v1
//   2. ORBIT_COMMIT_MODE unset   → preamble does NOT include ORBIT_HANDOFF_BEGIN v1
//                                  or last-commit-manifest.json
//
// The gate is evaluated at call-time inside applyAgentPreamble, so both
// cases can be tested in the same process by mutating the env var.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAgentPreamble, sanitizeCodeSessionPreamble } from '../src/server.js';
import { buildRuleContractMarker } from '../src/project-rule-file-contract.js';
import { reconcileProjectRuleFiles } from '../src/project-rule-file-service.js';

const FAKE_PATH = '/fake/project';
const FAKE_PROMPT = 'do the thing';
const CONTRACT_MARKER = buildRuleContractMarker();

// #6850: rule-file CONTENT, not the filename, decides what composition does.
// These fixtures therefore materialize the real canonical contract instead of
// standing in placeholder text that the old code would have trusted blindly.
function canonicalRuleFixture(prefix, projectConfig, slug = 'orbit') {
  const projectPath = mkdtempSync(join(tmpdir(), prefix));
  reconcileProjectRuleFiles({ projectConfig, projectPath, slug });
  return projectPath;
}

function countCanonicalContracts(payload) {
  return payload.split(CONTRACT_MARKER).length - 1;
}

test('ORBIT_COMMIT_MODE=runner — preamble contains protocol block', () => {
  const saved = process.env.ORBIT_COMMIT_MODE;
  process.env.ORBIT_COMMIT_MODE = 'runner';
  try {
    const result = applyAgentPreamble({}, FAKE_PATH, FAKE_PROMPT);
    assert.ok(
      result.includes('ORBIT_HANDOFF_BEGIN v1'),
      'Expected ORBIT_HANDOFF_BEGIN v1 in preamble when ORBIT_COMMIT_MODE=runner'
    );
    assert.ok(
      result.includes('last-commit-manifest.json'),
      'Expected last-commit-manifest.json in preamble when ORBIT_COMMIT_MODE=runner'
    );
  } finally {
    if (saved === undefined) delete process.env.ORBIT_COMMIT_MODE;
    else process.env.ORBIT_COMMIT_MODE = saved;
  }
});

test('ORBIT_COMMIT_MODE unset — preamble does not contain protocol block', () => {
  const saved = process.env.ORBIT_COMMIT_MODE;
  delete process.env.ORBIT_COMMIT_MODE;
  try {
    const result = applyAgentPreamble({}, FAKE_PATH, FAKE_PROMPT);
    assert.ok(
      !result.includes('ORBIT_HANDOFF_BEGIN v1'),
      'Expected ORBIT_HANDOFF_BEGIN v1 to be absent when ORBIT_COMMIT_MODE is unset'
    );
    assert.ok(
      !result.includes('last-commit-manifest.json'),
      'Expected last-commit-manifest.json to be absent when ORBIT_COMMIT_MODE is unset'
    );
  } finally {
    if (saved === undefined) delete process.env.ORBIT_COMMIT_MODE;
    else process.env.ORBIT_COMMIT_MODE = saved;
  }
});

test('non-auto-loading API executor receives one project rules source', () => {
  const projectConfig = { agentPreamble: 'AGENT PREAMBLE {projectPath}' };
  const projectPath = canonicalRuleFixture('orbit-agent-preamble-', projectConfig);
  try {
    const result = applyAgentPreamble(projectConfig, projectPath, FAKE_PROMPT, 'orbit');

    const lines = result.split('\n');
    assert.equal(lines[1], `ACTIVE PROJECT: orbit | PATH: ${projectPath}`);
    assert.equal(countCanonicalContracts(result), 1, 'AGENTS.md/CLAUDE.md must not duplicate the ORBIT.md contract');

    const contractIndex = result.indexOf(CONTRACT_MARKER);
    const preambleIndex = result.indexOf(`AGENT PREAMBLE ${projectPath}`);
    assert.ok(contractIndex > -1, 'Expected the canonical contract');
    assert.ok(preambleIndex > contractIndex, 'Expected configured agent preamble after the contract');
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test('code session preamble injects the contract once, not once per rule file', () => {
  const projectConfig = { agentPreamble: 'AGENT PREAMBLE {projectPath}' };
  const projectPath = canonicalRuleFixture('orbit-code-preamble-', projectConfig);
  try {
    const result = applyAgentPreamble(
      projectConfig,
      projectPath,
      FAKE_PROMPT,
      'orbit',
      { isCodeSession: true },
    );

    assert.equal(countCanonicalContracts(result), 1, 'Expected exactly one canonical contract for code sessions');
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test('identical ORBIT.md and AGENTS.md content is injected at most once', () => {
  const projectConfig = { agentPreamble: 'AGENT PREAMBLE {projectPath}' };
  const projectPath = canonicalRuleFixture('orbit-identical-rules-', projectConfig);
  try {
    const result = applyAgentPreamble(
      projectConfig,
      projectPath,
      FAKE_PROMPT,
      'orbit',
      { isCodeSession: false, isApiCodingExecutor: true },
    );

    assert.equal(countCanonicalContracts(result), 1);
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test('queued codex composition injects the execution contract exactly once', () => {
  // #7182: a queued launch suppresses interactive root auto-discovery, so the
  // interactive AGENTS.md body is neither loaded by the CLI nor inlined here.
  // The execution contract is the one and only contract in the payload.
  const projectConfig = { agentPreamble: 'AGENT PREAMBLE {projectPath}' };
  const projectPath = canonicalRuleFixture('orbit-codex-rules-', projectConfig);
  const compositionMetadata = {};
  try {
    const result = applyAgentPreamble(
      projectConfig,
      projectPath,
      FAKE_PROMPT,
      'orbit',
      { isCodeSession: true, runner: 'codex', compositionMetadata },
    );

    assert.equal(countCanonicalContracts(result), 1, 'queued launches carry one execution contract');
    assert.match(result, /queued execution contract/);
    assert.match(result, /# ORBIT EXECUTION RULES/);
    assert.doesNotMatch(result, /Your project rules are in AGENTS\.md/);
    assert.deepEqual(compositionMetadata.skippedRuleBlocks, []);
    assert.equal(compositionMetadata.autoLoadedRulesFile, 'AGENTS.md');
    assert.equal(compositionMetadata.ruleContract.decision, 'execution-only');
    assert.equal(compositionMetadata.ruleContract.autoLoadedStatus, 'disabled-for-execution');
    assert.equal(compositionMetadata.ruleContract.effectiveCanonicalContracts, 1);
    assert.ok(compositionMetadata.finalPayloadBytes || compositionMetadata.totalBytes);
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test('a custom AGENTS.md is neither trusted nor rewritten by a queued launch', () => {
  const projectConfig = { agentPreamble: 'AGENT PREAMBLE {projectPath}' };
  const projectPath = mkdtempSync(join(tmpdir(), 'orbit-codex-custom-rules-'));
  const compositionMetadata = {};
  try {
    // Exactly the shape that used to produce a false "the CLI has loaded them"
    // notice: a file that exists but carries no Orbit contract at all.
    writeFileSync(join(projectPath, 'AGENTS.md'), '# House rules\n\nAlways run the linter.\n', 'utf8');

    const result = applyAgentPreamble(
      projectConfig,
      projectPath,
      FAKE_PROMPT,
      'orbit',
      { isCodeSession: true, runner: 'codex', compositionMetadata },
    );

    assert.equal(countCanonicalContracts(result), 1);
    assert.doesNotMatch(result, /the CLI has (?:already )?loaded/);
    assert.equal(compositionMetadata.ruleContract.autoLoadedVerified, false);
    assert.equal(compositionMetadata.ruleContract.autoLoadedStatus, 'disabled-for-execution');
    assert.equal(compositionMetadata.ruleContract.canonicalInjected, true);
    assert.equal(compositionMetadata.ruleContract.effectiveCanonicalContracts, 1);
    assert.deepEqual(compositionMetadata.skippedRuleBlocks, []);
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test('code-session preamble is rewritten for the executing POSIX node', () => {
  const imported = 'Shell: Windows PowerShell.\nNEVER use bash date syntax on this node.\nKeep this portable rule.';
  const result = sanitizeCodeSessionPreamble(imported, 'darwin');
  assert.match(result, /Shell: POSIX shell \(zsh\/bash\)\./);
  assert.doesNotMatch(result, /Windows PowerShell|NEVER use bash date syntax/i);
  assert.match(result, /Keep this portable rule\./);
});

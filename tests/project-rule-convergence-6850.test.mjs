// tests/project-rule-convergence-6850.test.mjs
//
// Prompt #6850 — fleet-safe, convergent project rule-file scaffolding.
//
// Every fixture here is a throwaway temp directory. Nothing in this file may
// touch a registered project repository.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  ORBIT_RULE_CONTRACT_VERSION,
  PROJECT_RULES_BEGIN,
  PROJECT_RULES_END,
  RULE_FILE_ACTION,
  RULE_FILE_STATUS,
  buildRuleContractMarker,
} from '../src/project-rule-file-contract.js';
import {
  auditProjectRuleFiles,
  inspectProjectRuleFiles,
  reconcileProjectRuleFiles,
  resolveRuntimeRuleContract,
} from '../src/project-rule-file-service.js';
import { _assertNoOtherProjectPaths } from '../src/project-rule-files.js';
import { applyAgentPreamble } from '../src/server.js';

const RULE_FILES = ['ORBIT.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
const CONTRACT_MARKER = buildRuleContractMarker();
const SLUG = 'rule-fixture-6850';

const SWEEP_RULES = `# Project rules

## Visual verification (Sweep)

Every prompt that touches a user-facing surface must:

1. Launch the app at \`http://localhost:5173\`.
2. Capture the affected route at 1440x900 **and** 390x844.
3. Attach both captures to the completion report.

\`\`\`sh
npm run sweep -- --route /dashboard --viewport 1440x900
npm run sweep -- --route /dashboard --viewport 390x844
\`\`\`

If Sweep cannot start, say so explicitly. Do not silently skip the capture —
a missing screenshot is a failed verification, not an absent one.

## Commit style

Imperative mood, prompt number in the subject.
`;

function makeFixture({ rules = null, files = null } = {}) {
  const projectPath = mkdtempSync(join(tmpdir(), 'orbit-rule-6850-'));
  mkdirSync(join(projectPath, 'context'), { recursive: true });
  if (rules !== null) writeFileSync(join(projectPath, 'context', 'rules.md'), rules, 'utf8');
  for (const [name, content] of Object.entries(files || {})) {
    writeFileSync(join(projectPath, name), content, 'utf8');
  }
  return {
    projectPath,
    projectConfig: { display_name: 'Rule Fixture', path: projectPath, context_dir: 'context' },
    cleanup: () => rmSync(projectPath, { recursive: true, force: true }),
  };
}

function converge(fixture, options = {}) {
  return reconcileProjectRuleFiles({
    projectConfig: fixture.projectConfig,
    projectPath: fixture.projectPath,
    slug: SLUG,
    ...options,
  });
}

function inspect(fixture) {
  return inspectProjectRuleFiles({
    projectConfig: fixture.projectConfig,
    projectPath: fixture.projectPath,
    slug: SLUG,
  });
}

function statusOf(inspection, name) {
  return inspection.files.find((file) => file.name === name)?.status;
}

function actionFor(result, name) {
  return result.actions.find((action) => action.name === name);
}

function readRule(fixture, name) {
  const path = join(fixture.projectPath, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function snapshotBytes(fixture) {
  const snapshot = {};
  for (const name of readdirSync(fixture.projectPath)) {
    const path = join(fixture.projectPath, name);
    try { snapshot[name] = readFileSync(path, 'utf8'); } catch { /* directories */ }
  }
  return snapshot;
}

function durableRegion(content) {
  const start = content.indexOf(PROJECT_RULES_BEGIN);
  const end = content.indexOf(PROJECT_RULES_END);
  if (start === -1 || end === -1) return null;
  return content.slice(start + PROJECT_RULES_BEGIN.length, end).replace(/^\n/, '').replace(/\n$/, '');
}

function countContracts(payload) {
  return payload.split(CONTRACT_MARKER).length - 1;
}

// 1 ---------------------------------------------------------------------------
test('a fresh project produces the complete canonical runner-file set', () => {
  const fixture = makeFixture();
  try {
    const result = converge(fixture);

    assert.deepEqual(result.changedPaths.map((filePath) => basename(filePath)).sort(), [...RULE_FILES].sort());
    const bodies = RULE_FILES.map((name) => readRule(fixture, name));
    for (const [index, body] of bodies.entries()) {
      assert.ok(body, `${RULE_FILES[index]} must exist`);
      assert.ok(body.startsWith(CONTRACT_MARKER), `${RULE_FILES[index]} must carry the versioned marker`);
      assert.match(body, /~\/\.orbit\/global\/testing-standard\.md/);
    }
    assert.notEqual(bodies[0], bodies[1], 'execution and interactive contracts must differ');
    assert.equal(bodies[1], bodies[2], 'AGENTS.md and CLAUDE.md must be the same contract');
    assert.equal(bodies[1], bodies[3], 'GEMINI.md must be the same contract as AGENTS.md and CLAUDE.md');
    assert.equal(inspect(fixture).overall, 'current');
  } finally {
    fixture.cleanup();
  }
});

// 2 ---------------------------------------------------------------------------
test('reconciliation run twice produces no second-run changes', () => {
  const fixture = makeFixture({ rules: SWEEP_RULES });
  try {
    const first = converge(fixture);
    assert.equal(first.changedPaths.length, 4);
    const afterFirst = snapshotBytes(fixture);

    const second = converge(fixture);
    assert.deepEqual(second.changedPaths, [], 'a converged project must be left alone');
    assert.equal(second.overall, 'current');
    assert.equal(second.backupDir, null, 'an idempotent run must not create a backup');
    assert.deepEqual(snapshotBytes(fixture), afterFirst);
  } finally {
    fixture.cleanup();
  }
});

// 3 ---------------------------------------------------------------------------
test('a project missing ORBIT.md is safely repaired', () => {
  const fixture = makeFixture();
  try {
    converge(fixture);
    const untouched = { agents: readRule(fixture, 'AGENTS.md'), claude: readRule(fixture, 'CLAUDE.md') };
    rmSync(join(fixture.projectPath, 'ORBIT.md'));

    assert.equal(statusOf(inspect(fixture), 'ORBIT.md'), RULE_FILE_STATUS.MISSING);
    const result = converge(fixture);

    assert.deepEqual(result.changedPaths.map((filePath) => basename(filePath)), ['ORBIT.md']);
    assert.equal(actionFor(result, 'ORBIT.md').action, RULE_FILE_ACTION.CREATE);
    assert.match(readRule(fixture, 'ORBIT.md'), /ORBIT EXECUTION RULES/);
    assert.equal(readRule(fixture, 'AGENTS.md'), untouched.agents, 'repairing one file must not rewrite the others');
    assert.equal(readRule(fixture, 'CLAUDE.md'), untouched.claude);
  } finally {
    fixture.cleanup();
  }
});

// 4 ---------------------------------------------------------------------------
test('a light custom AGENTS.md keeps its content and still receives the canonical contract', () => {
  const custom = '# House rules\n\nAlways run the linter before committing.\n';
  const fixture = makeFixture({ files: { 'AGENTS.md': custom } });
  try {
    assert.equal(statusOf(inspect(fixture), 'AGENTS.md'), RULE_FILE_STATUS.CUSTOM);

    const result = converge(fixture);
    assert.equal(readRule(fixture, 'AGENTS.md'), custom, 'custom AGENTS.md must survive byte-for-byte');
    assert.equal(actionFor(result, 'AGENTS.md').action, RULE_FILE_ACTION.PRESERVE);
    assert.ok(result.preservedPaths.some((path) => basename(path) === 'AGENTS.md'));
    assert.equal(result.overall, 'custom-drift');

    // Codex reads AGENTS.md, so Orbit must supply the contract another way.
    const runtime = resolveRuntimeRuleContract({
      projectConfig: fixture.projectConfig, projectPath: fixture.projectPath, slug: SLUG, runner: 'codex',
    });
    assert.equal(runtime.autoLoadedVerified, false);
    assert.ok(runtime.injectedBlock, 'the canonical contract must be injected');
    assert.ok(runtime.injectedBlock.content.startsWith(CONTRACT_MARKER));

    // Opting in migrates it losslessly, with a backup and a durable source.
    const adopted = converge(fixture, { adoptCustom: true });
    assert.ok(adopted.backupDir && existsSync(join(adopted.backupDir, 'AGENTS.md.bak')));
    assert.equal(readFileSync(join(adopted.backupDir, 'AGENTS.md.bak'), 'utf8'), custom);
    const durable = readFileSync(join(fixture.projectPath, 'context', 'rules.md'), 'utf8');
    assert.ok(durable.includes('Always run the linter before committing.'));
    assert.ok(readRule(fixture, 'AGENTS.md').includes('Always run the linter before committing.'));
    assert.equal(inspect(fixture).overall, 'current');
  } finally {
    fixture.cleanup();
  }
});

// 5 ---------------------------------------------------------------------------
test('a divergent CLAUDE.md is handled losslessly and Claude still receives the current contract', () => {
  const divergent = `${buildRuleContractMarker(ORBIT_RULE_CONTRACT_VERSION)}\n\n# ORBIT AGENT RULES — Rule Fixture\n\nStale generated body from an older context snapshot.\n`;
  const fixture = makeFixture({ files: { 'CLAUDE.md': divergent } });
  try {
    assert.equal(statusOf(inspect(fixture), 'CLAUDE.md'), RULE_FILE_STATUS.GENERATED_DRIFT);
    const result = converge(fixture);
    assert.equal(actionFor(result, 'CLAUDE.md').action, RULE_FILE_ACTION.REGENERATE);
    assert.ok(result.backupDir, 'a rewrite of existing bytes must leave a backup');
    assert.equal(readFileSync(join(result.backupDir, 'CLAUDE.md.bak'), 'utf8'), divergent);

    const runtime = resolveRuntimeRuleContract({
      projectConfig: fixture.projectConfig, projectPath: fixture.projectPath, slug: SLUG, runner: 'claude',
    });
    assert.equal(runtime.autoLoadedVerified, true);
    assert.equal(runtime.contractVersion, ORBIT_RULE_CONTRACT_VERSION);
    assert.equal(runtime.injectedBlock, null, 'the CLI already loaded the verified contract');
  } finally {
    fixture.cleanup();
  }
});

// 6 ---------------------------------------------------------------------------
test('older recognizable generated files upgrade automatically', () => {
  const markedV1 = '<!-- ORBIT-MANAGED-RULES v1 -->\n\n# ORBIT AGENT RULES — Rule Fixture\n\nold body\n';
  const unmarkedV1 = '# ORBIT AGENT RULES — Rule Fixture\n\n## ACTIVE PROJECT\nSlug: rule-fixture-6850\n\nold generator output\n';
  const fixture = makeFixture({ files: { 'ORBIT.md': markedV1, 'AGENTS.md': unmarkedV1 } });
  try {
    const before = inspect(fixture);
    assert.equal(statusOf(before, 'ORBIT.md'), RULE_FILE_STATUS.GENERATED_LEGACY);
    assert.equal(statusOf(before, 'AGENTS.md'), RULE_FILE_STATUS.GENERATED_LEGACY);

    const result = converge(fixture);
    assert.equal(actionFor(result, 'ORBIT.md').action, RULE_FILE_ACTION.UPGRADE);
    assert.equal(actionFor(result, 'AGENTS.md').action, RULE_FILE_ACTION.UPGRADE);
    assert.deepEqual(result.preservedPaths, [], 'recognizable generated output is not custom drift');
    for (const name of RULE_FILES) assert.ok(readRule(fixture, name).startsWith(CONTRACT_MARKER));
    // The pre-upgrade bytes are still recoverable.
    assert.equal(readFileSync(join(result.backupDir, 'ORBIT.md.bak'), 'utf8'), markedV1);
    assert.equal(readFileSync(join(result.backupDir, 'AGENTS.md.bak'), 'utf8'), unmarkedV1);
  } finally {
    fixture.cleanup();
  }
});

// 7 ---------------------------------------------------------------------------
test('ambiguous custom legacy files are classified without destructive rewriting', () => {
  // Mentions Orbit and looks rule-ish, but is not recognizably generated.
  const ambiguous = '# Rule Fixture — Orbit Agent Rules\n\n## Active project\n\nHand-maintained. Do not regenerate.\n';
  const fixture = makeFixture({ files: { 'ORBIT.md': ambiguous, 'AGENTS.md': ambiguous, 'CLAUDE.md': ambiguous, 'GEMINI.md': ambiguous } });
  try {
    const before = inspect(fixture);
    for (const name of RULE_FILES) assert.equal(statusOf(before, name), RULE_FILE_STATUS.CUSTOM);
    assert.equal(before.overall, 'custom-drift');

    const snapshot = snapshotBytes(fixture);
    const result = converge(fixture);

    assert.deepEqual(result.changedPaths, [], 'ambiguous custom content is never auto-normalized');
    assert.equal(result.preservedPaths.length, 4);
    assert.deepEqual(snapshotBytes(fixture), snapshot);
    for (const name of RULE_FILES) {
      assert.equal(actionFor(result, name).action, RULE_FILE_ACTION.PRESERVE);
      assert.match(actionFor(result, name).detail, /adoptCustom/);
    }
  } finally {
    fixture.cleanup();
  }
});

// 8 ---------------------------------------------------------------------------
test('durable project rules survive regeneration exactly, including a multiline Sweep section', () => {
  const fixture = makeFixture({ rules: SWEEP_RULES });
  try {
    converge(fixture);
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      assert.equal(durableRegion(readRule(fixture, name)), SWEEP_RULES.trim(), `${name} must embed rules.md verbatim`);
    }

    // Regenerate against changed context and confirm the durable block is
    // still byte-exact — including fences, blank lines, and the 390x844 line.
    writeFileSync(join(fixture.projectPath, 'context', 'tech-stack.md'), '# Stack\n\nNode 22.\n', 'utf8');
    const second = converge(fixture);
    assert.equal(second.changedPaths.length, 3, 'context changes only regenerate interactive files');
    assert.match(readRule(fixture, 'ORBIT.md'), /read context\/rules\.md/);
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      const body = readRule(fixture, name);
      assert.equal(durableRegion(body), SWEEP_RULES.trim());
      assert.ok(body.includes('npm run sweep -- --route /dashboard --viewport 390x844'));
      assert.ok(body.includes('a missing screenshot is a failed verification, not an absent one.'));
    }
    assert.equal(readFileSync(join(fixture.projectPath, 'context', 'rules.md'), 'utf8'), SWEEP_RULES);
  } finally {
    fixture.cleanup();
  }
});

// 9 ---------------------------------------------------------------------------
test('Codex prompt composition loads exactly one effective canonical contract', () => {
  const fixture = makeFixture({ rules: SWEEP_RULES });
  const compositionMetadata = {};
  try {
    converge(fixture);
    const payload = applyAgentPreamble(fixture.projectConfig, fixture.projectPath, 'do the thing', SLUG, {
      isCodeSession: true, runner: 'codex', compositionMetadata,
    });

    assert.equal(countContracts(payload), 1, 'queued launches inject one execution contract');
    assert.equal(compositionMetadata.ruleContract.decision, 'execution-only');
    assert.equal(compositionMetadata.ruleContract.autoLoadedRulesFile, 'AGENTS.md');
    assert.equal(compositionMetadata.ruleContract.contractVersion, ORBIT_RULE_CONTRACT_VERSION);
    assert.equal(compositionMetadata.ruleContract.effectiveCanonicalContracts, 1);
  } finally {
    fixture.cleanup();
  }
});

// 10 --------------------------------------------------------------------------
test('Claude prompt composition loads exactly one effective canonical contract', () => {
  const fixture = makeFixture({ rules: SWEEP_RULES });
  const compositionMetadata = {};
  try {
    converge(fixture);
    const payload = applyAgentPreamble(fixture.projectConfig, fixture.projectPath, 'do the thing', SLUG, {
      isCodeSession: true, runner: 'claude', compositionMetadata,
    });

    assert.equal(countContracts(payload), 1);
    assert.equal(compositionMetadata.ruleContract.decision, 'execution-only');
    assert.equal(compositionMetadata.ruleContract.autoLoadedRulesFile, 'CLAUDE.md');
    assert.equal(compositionMetadata.ruleContract.effectiveCanonicalContracts, 1);
    assert.match(payload, /queued execution contract/);
  } finally {
    fixture.cleanup();
  }
});

// 11 --------------------------------------------------------------------------
test('a runner without an auto-load contract receives the ORBIT.md fallback', () => {
  const fixture = makeFixture({ rules: SWEEP_RULES });
  const compositionMetadata = {};
  try {
    converge(fixture);
    const runtime = resolveRuntimeRuleContract({
      projectConfig: fixture.projectConfig, projectPath: fixture.projectPath, slug: SLUG, runner: 'antigravity', executionOnly: true,
    });
    assert.equal(runtime.autoLoadedRulesFile, null);
    assert.equal(runtime.canonicalSource, 'generated-execution');
    assert.equal(runtime.injectedBlock.name, 'ORBIT.md');
    assert.equal(runtime.injectedBlock.content, readRule(fixture, 'ORBIT.md').trim());

    const payload = applyAgentPreamble(fixture.projectConfig, fixture.projectPath, 'do the thing', SLUG, {
      isCodeSession: true, runner: 'antigravity', compositionMetadata,
    });
    assert.equal(countContracts(payload), 1);
    assert.equal(compositionMetadata.ruleContract.effectiveCanonicalContracts, 1);
    assert.match(payload, /read context\/rules\.md/);
    assert.equal(readFileSync(join(fixture.projectPath, 'context/rules.md'), 'utf8'), SWEEP_RULES);
  } finally {
    fixture.cleanup();
  }
});

// 12 --------------------------------------------------------------------------
test('an unverified auto-loaded file does not cause Orbit to skip canonical injection', () => {
  const custom = '# Team notes\n\nDeploy on Fridays at your own risk.\n';
  const fixture = makeFixture({ files: { 'CLAUDE.md': custom } });
  const compositionMetadata = {};
  try {
    const payload = applyAgentPreamble(fixture.projectConfig, fixture.projectPath, 'do the thing', SLUG, {
      isCodeSession: true, runner: 'claude', compositionMetadata,
    });

    assert.equal(countContracts(payload), 1, 'a custom CLAUDE.md must not suppress the contract');
    assert.doesNotMatch(payload, /the CLI has (?:already )?loaded/);
    assert.equal(compositionMetadata.ruleContract.autoLoadedStatus, 'disabled-for-execution');
    assert.equal(compositionMetadata.ruleContract.autoLoadedVerified, false);
    assert.equal(compositionMetadata.ruleContract.canonicalInjected, true);
    assert.deepEqual(compositionMetadata.skippedRuleBlocks, []);
    assert.equal(readRule(fixture, 'CLAUDE.md'), custom, 'composition must never rewrite the custom file');
  } finally {
    fixture.cleanup();
  }
});

// 13 --------------------------------------------------------------------------
test('dry-run reports proposed changes while leaving all fixture bytes unchanged', () => {
  const legacy = '# ORBIT AGENT RULES — Rule Fixture\n\n## ACTIVE PROJECT\nSlug: rule-fixture-6850\n';
  const fixture = makeFixture({ files: { 'ORBIT.md': legacy } });
  try {
    const snapshot = snapshotBytes(fixture);
    const result = converge(fixture, { dryRun: true });

    assert.equal(result.dryRun, true);
    assert.deepEqual(result.wouldChangePaths.map((filePath) => basename(filePath)).sort(), [...RULE_FILES].sort());
    assert.deepEqual(result.changedPaths, []);
    assert.equal(actionFor(result, 'ORBIT.md').action, RULE_FILE_ACTION.UPGRADE);
    assert.deepEqual(snapshotBytes(fixture), snapshot, 'dry-run must be strictly non-mutating');
    assert.equal(existsSync(join(fixture.projectPath, 'AGENTS.md')), false);
    assert.equal(existsSync(join(fixture.projectPath, '.orbit')), false, 'dry-run must not create a backup dir');

    // The fleet-level entry point defaults to the same non-mutating behavior.
    const audit = auditProjectRuleFiles({
      projects: { [SLUG]: fixture.projectConfig },
    });
    assert.equal(audit.dryRun, true);
    assert.equal(audit.totals.wouldChangeFiles, 4);
    assert.equal(audit.totals.changedFiles, 0);
    assert.deepEqual(snapshotBytes(fixture), snapshot);
  } finally {
    fixture.cleanup();
  }
});

// 14 --------------------------------------------------------------------------
test('a simulated write failure leaves the prior rule-file set recoverable and consistent', () => {
  const fixture = makeFixture({ rules: SWEEP_RULES });
  try {
    converge(fixture);
    const before = snapshotBytes(fixture);

    // Force regeneration, then fail partway through the rename phase.
    writeFileSync(join(fixture.projectPath, 'context', 'tech-stack.md'), '# Stack\n\nNode 22.\n', 'utf8');
    let renames = 0;
    assert.throws(
      () => converge(fixture, {
        io: {
          renameSync: (from, to) => {
            renames += 1;
            if (renames === 2) throw new Error('simulated disk failure');
            return renameSync(from, to);
          },
        },
      }),
      /simulated disk failure/,
    );

    // Every rule file is back to its pre-write bytes: no half-migrated set.
    for (const name of RULE_FILES) {
      assert.equal(readRule(fixture, name), before[name], `${name} must be restored`);
    }
    const bodies = RULE_FILES.map((name) => readRule(fixture, name));
    assert.notEqual(bodies[0], bodies[1]);
    assert.equal(bodies[1], bodies[2]);
    assert.equal(bodies[1], bodies[3]);
    // No temp files survive the rollback.
    assert.deepEqual(readdirSync(fixture.projectPath).filter((n) => n.includes('orbit-rules-tmp')), []);

    // And the project still converges cleanly once the disk cooperates.
    const recovered = converge(fixture);
    assert.equal(recovered.changedPaths.length, 3);
    assert.equal(inspect(fixture).overall, 'current');
  } finally {
    fixture.cleanup();
  }
});

// Supporting requirement: distinguish "unreadable or otherwise blocked files".
test('blocked rule files are reported and never rewritten', () => {
  const fromTheFuture = `<!-- ORBIT-MANAGED-RULES v${ORBIT_RULE_CONTRACT_VERSION + 1} -->\n\n# Newer contract\n`;
  const fixture = makeFixture({ files: { 'AGENTS.md': fromTheFuture } });
  try {
    // A directory where a rule file belongs is unreadable, not custom.
    mkdirSync(join(fixture.projectPath, 'CLAUDE.md'), { recursive: true });

    const before = inspect(fixture);
    assert.equal(statusOf(before, 'AGENTS.md'), RULE_FILE_STATUS.BLOCKED);
    assert.equal(statusOf(before, 'CLAUDE.md'), RULE_FILE_STATUS.BLOCKED);
    assert.equal(before.overall, 'blocked');

    const result = converge(fixture);
    assert.equal(actionFor(result, 'AGENTS.md').action, RULE_FILE_ACTION.BLOCKED);
    assert.match(actionFor(result, 'AGENTS.md').detail, /newer Orbit rule contract/);
    assert.equal(result.blockedPaths.length, 2);
    assert.equal(readRule(fixture, 'AGENTS.md'), fromTheFuture, 'a newer contract must not be downgraded');
    // The repairable siblings are still repaired: one blocked file does not
    // strand the whole project.
    assert.deepEqual(result.changedPaths.map((filePath) => basename(filePath)), ['ORBIT.md', 'GEMINI.md']);
  } finally {
    fixture.cleanup();
  }
});

// Supporting requirement: "existing rules can be migrated without silent loss".
test('adopting custom rule files migrates every distinct body exactly once', () => {
  const shared = '# Shared\n\nRule A.\n';
  const codexOnly = '# Codex only\n\nRule B.\n';
  const fixture = makeFixture({
    files: { 'ORBIT.md': shared, 'CLAUDE.md': shared, 'AGENTS.md': codexOnly },
  });
  try {
    const result = converge(fixture, { adoptCustom: true });
    const durable = readFileSync(join(fixture.projectPath, 'context', 'rules.md'), 'utf8');

    assert.equal(durable.split('Rule A.').length - 1, 1, 'one shared body migrates once, not per file');
    assert.equal(durable.split('Rule B.').length - 1, 1);
    assert.match(durable, /## Migrated from ORBIT\.md, CLAUDE\.md/);
    assert.match(durable, /## Migrated from AGENTS\.md/);
    assert.deepEqual(readdirSync(result.backupDir).sort(), ['AGENTS.md.bak', 'CLAUDE.md.bak', 'ORBIT.md.bak']);
    assert.equal(inspect(fixture).overall, 'current');

    // Re-adopting must not append the same rules a second time.
    const again = converge(fixture, { adoptCustom: true });
    assert.deepEqual(again.changedPaths, []);
    assert.equal(readFileSync(join(fixture.projectPath, 'context', 'rules.md'), 'utf8'), durable);
  } finally {
    fixture.cleanup();
  }
});

// 15 --------------------------------------------------------------------------
test('Windows path handling cannot leak another registered project path', () => {
  const own = 'C:\\Sivants Projects\\Fixture';
  const sibling = 'C:\\Sivants Projects\\Fixture Canary';
  const projects = { fixture: { path: own }, 'fixture-canary': { path: sibling } };

  // A longer sibling path that merely starts with this project's path is not a leak.
  assert.doesNotThrow(() => _assertNoOtherProjectPaths(
    [`Path: ${sibling}`, `All tool calls must use paths under ${sibling}.`].join('\n'),
    sibling, 'fixture-canary', projects,
  ));
  // Forward slashes get the same prefix-safe treatment.
  assert.doesNotThrow(() => _assertNoOtherProjectPaths(
    `Path: ${sibling.replaceAll('\\', '/')}`, sibling, 'fixture-canary', projects,
  ));
  // A genuinely foreign path still fails closed, in either separator form.
  for (const leak of [own, own.replaceAll('\\', '/')]) {
    assert.throws(
      () => _assertNoOtherProjectPaths(
        `Path: ${sibling}\nLegacy checkout: ${leak}`, sibling, 'fixture-canary', projects,
      ),
      /includes another project path: fixture/,
    );
  }

  // Durable project rules are content like any other: a sibling path smuggled
  // in through context/rules.md hits the same guard rather than being embedded.
  const clean = makeFixture({ rules: '# Rules\n\nRun the linter.\n' });
  const leaky = makeFixture({ rules: `# Rules\n\nSee also ${sibling}\n` });
  try {
    const cleanContent = inspectProjectRuleFiles({
      projectConfig: clean.projectConfig, projectPath: clean.projectPath, slug: 'fixture',
    }).expectedContent;
    assert.ok(cleanContent, 'a clean fixture must generate');
    assert.doesNotThrow(() => _assertNoOtherProjectPaths(cleanContent, clean.projectPath, 'fixture', projects));
    assert.ok(!cleanContent.includes(own), 'generated rules must not carry a foreign project path');

    const leakyContent = inspectProjectRuleFiles({
      projectConfig: leaky.projectConfig, projectPath: leaky.projectPath, slug: 'fixture',
    }).expectedContent;
    assert.ok(leakyContent.includes(sibling), 'the fixture embeds its own rules.md verbatim');
    assert.throws(
      () => _assertNoOtherProjectPaths(leakyContent, leaky.projectPath, 'fixture', projects),
      /includes another project path: fixture-canary/,
      'a registered sibling path reaching the generated contract must fail closed',
    );
  } finally {
    clean.cleanup();
    leaky.cleanup();
  }
});

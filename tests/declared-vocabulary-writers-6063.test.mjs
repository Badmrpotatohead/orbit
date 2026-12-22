// #6063 — cleanup S1.4: declared-vocabulary-has-a-writer safety net.
//
// Applies tests/helpers/declared-vocabulary-writers.mjs to the two worktree /
// chain lifecycle vocabularies. Members with a known-missing writer are listed
// in EXPECTED_* below so the suite is green today while the gap stays visible
// and cannot grow. Fixing those states is cleanup Series 5's job, NOT this
// prompt's — writing the missing transition here would be a behaviour change.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEPENDENCY_MODES, RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { CHAIN_WORKSPACE_STATES } from '../src/chain-eligibility.js';
import { buildProjectWorktreeScaffold } from '../src/project-worktree-scaffolding.js';
import { SUPPORTED_DEPENDENCY_MODES } from '../src/worktree-run-isolation.js';
import {
  auditVocabularyWriters, formatWriterAudit, resolveSourceFiles, findWriteSites,
} from './helpers/declared-vocabulary-writers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_GLOBS = ['src/**/*.js', 'src/**/*.mjs', 'src/**/*.cjs'];
const FILES = resolveSourceFiles(SOURCE_GLOBS, { root: ROOT });

const esc = value => String(value).replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

// ── RUN_LIFECYCLE_STATES ─────────────────────────────────────────────────────
//
// The one legitimate writer is transitionRunLifecycle(db, rowId, STATE, …);
// the provisioning row is inserted directly, so a bound .run(…, STATE, …) and
// an explicit `state = STATE` assignment also count. Everything else that
// mentions a state (=== comparisons, .includes(...) membership tests, the
// transition table itself) is a READ and must not satisfy the assertion.
const runLifecycleWrites = ({ key, value }) => [
  new RegExp(`transitionRunLifecycle\\s*\\([^;]{0,240}?RUN_LIFECYCLE_STATES\\.${esc(key)}\\b`, 'g'),
  new RegExp(`\\.run\\((?:[^;]){0,300}?RUN_LIFECYCLE_STATES\\.${esc(key)}\\b`, 'g'),
  new RegExp(`\\bstate\\s*[:=]\\s*RUN_LIFECYCLE_STATES\\.${esc(key)}\\b`, 'g'),
  // SQL literal writes — table-scoped on purpose. `state` is a column name in
  // half a dozen unrelated tables (antigravity_isolation.state is literally
  // set to 'running'), and an unscoped literal match would credit this
  // vocabulary with another subsystem's write.
  new RegExp(`(?:UPDATE|INSERT INTO)\\s+worktree_run_lifecycle[^;]{0,400}?\\bstate\\s*=\\s*'${esc(value)}'`, 'gi'),
];

const runLifecycleReads = ({ key }) => [
  new RegExp(`(?:===|!==|==|!=)\\s*RUN_LIFECYCLE_STATES\\.${esc(key)}\\b`, 'g'),
  new RegExp(`\\[[^\\]]{0,240}?RUN_LIFECYCLE_STATES\\.${esc(key)}\\b[^\\]]{0,240}?\\]\\s*\\.includes\\s*\\(`, 'g'),
];

const RUN_LIFECYCLE_DECLARATIONS = [
  /export const RUN_LIFECYCLE_STATES = Object\.freeze\(\{[\s\S]*?\}\);/,
  /export const RUN_LIFECYCLE_TRANSITIONS = Object\.freeze\(\{[\s\S]*?\}\);/,
  /export const SWEEP_CANDIDATE_STATES = Object\.freeze\(\[[\s\S]*?\]\);/,
];

// Known-failing. Cleanup Series 5 owns the fix (make the executor mark a run
// RUNNING at launch); until then every isolated run goes ready -> finalizing,
// which is not a declared transition.
const EXPECTED_RUN_LIFECYCLE_FAILURES = {
  RUNNING: 'no writer repo-wide — runs never leave READY; Series 5 (see context/design-worktree-isolation.md)',
};

// ── CHAIN_WORKSPACE_STATES ───────────────────────────────────────────────────
//
// A flat string array persisted in chain_workspaces.state. Writes are SQL:
// `SET … state = 'x'` or an INSERT that supplies the literal. Reads to strip
// first: `state IN (…)` (including the CHECK constraint) and the `CASE WHEN
// state = 'x' THEN …` guard, which reads the old value before writing a new one.
const chainWorkspaceWrites = ({ value }) => [
  new RegExp(`UPDATE chain_workspaces\\s+SET[^;]{0,400}?\\bstate\\s*=\\s*'${esc(value)}'`, 'gi'),
  new RegExp(`INSERT INTO chain_workspaces[\\s\\S]{0,400}?VALUES[^;]{0,300}?'${esc(value)}'`, 'gi'),
];

const chainWorkspaceReads = ({ value }) => [
  /\bstate\s+IN\s*\([^)]*\)/gi,
  new RegExp(`CASE\\s+WHEN\\s+state\\s*=\\s*'${esc(value)}'`, 'gi'),
];

const CHAIN_WORKSPACE_DECLARATIONS = [
  /export const CHAIN_WORKSPACE_STATES = Object\.freeze\(\[[\s\S]*?\]\);/,
];

// Every remaining chain workspace state has an enforced writer. The retired
// legacy `paused` state is intentionally absent from the vocabulary.
const EXPECTED_CHAIN_WORKSPACE_FAILURES = {};

const VOCABULARIES = [
  {
    vocabularyName: 'RUN_LIFECYCLE_STATES',
    vocabulary: RUN_LIFECYCLE_STATES,
    writePatterns: runLifecycleWrites,
    ignorePatterns: runLifecycleReads,
    declarationPatterns: RUN_LIFECYCLE_DECLARATIONS,
    expectedFailures: EXPECTED_RUN_LIFECYCLE_FAILURES,
  },
  {
    vocabularyName: 'CHAIN_WORKSPACE_STATES',
    vocabulary: CHAIN_WORKSPACE_STATES,
    writePatterns: chainWorkspaceWrites,
    ignorePatterns: chainWorkspaceReads,
    declarationPatterns: CHAIN_WORKSPACE_DECLARATIONS,
    expectedFailures: EXPECTED_CHAIN_WORKSPACE_FAILURES,
  },
];

test('DEPENDENCY_MODES: every runtime-supported validator member is emittable by the scaffolder', () => {
  const acceptedModes = SUPPORTED_DEPENDENCY_MODES
    .filter(mode => DEPENDENCY_MODES.includes(mode));
  const deterministicNpmProject = ROOT;
  const sourceOnlyProject = path.join(ROOT, '.fixture-does-not-exist');
  const emittedModes = new Set();
  for (const dependencyMode of acceptedModes) {
    const existing = { dependencyMode, managedByOrbit: true };
    emittedModes.add(buildProjectWorktreeScaffold(deterministicNpmProject, existing).dependencyMode);
    emittedModes.add(buildProjectWorktreeScaffold(sourceOnlyProject, existing).dependencyMode);
  }
  const missing = acceptedModes.filter(mode => !emittedModes.has(mode));
  assert.deepEqual(
    missing,
    [],
    `runtime-supported dependencyMode values have no scaffolder emission path: ${missing.join(', ')}`,
  );
});

for (const spec of VOCABULARIES) {
  test(`${spec.vocabularyName}: every declared member has a write site`, () => {
    const report = auditVocabularyWriters({ ...spec, root: ROOT, files: FILES });
    for (const [key, reason] of Object.entries(spec.expectedFailures)) {
      // Surfaced on every run so the debt is never invisible.
      console.log(`  KNOWN-FAILING (expected): ${spec.vocabularyName}.${key} — ${reason}`);
    }
    assert.deepEqual(
      { unexpected: report.unexpectedUnwritten, stale: report.staleExpectations },
      { unexpected: [], stale: [] },
      `\n${formatWriterAudit(report)}\n`,
    );
    assert.deepEqual(
      report.expectedUnwritten.sort(),
      Object.keys(spec.expectedFailures).sort(),
      'expected-failure list must match the members that are actually unwritten',
    );
  });
}

// The harness is only worth anything if it DETECTS. These two guards prove it
// on real repo sources rather than on a fixture: drop the expected-failure
// entry and the audit must report the gap.
test('harness detects the gap when a known-failing member is removed from the list', () => {
  const [runSpec] = VOCABULARIES;
  const report = auditVocabularyWriters({ ...runSpec, root: ROOT, files: FILES, expectedFailures: {} });
  assert.deepEqual(report.unexpectedUnwritten, ['RUNNING']);
  assert.match(formatWriterAudit(report), /RUN_LIFECYCLE_STATES\.RUNNING — declared but NO write site/);

});

test('harness flags a stale expected-failure entry once the gap is closed', () => {
  const [runSpec] = VOCABULARIES;
  const report = auditVocabularyWriters({
    ...runSpec, root: ROOT, files: FILES,
    expectedFailures: { ...runSpec.expectedFailures, CLEANED: 'not actually missing' },
  });
  assert.deepEqual(report.staleExpectations, ['CLEANED']);
  assert.match(formatWriterAudit(report), /CLEANED — listed as known-failing but now written at/);
});

test('a bare mention of a member does not count as a writer', () => {
  // The trivially-passing harness this replaces would have accepted these.
  const readOnly = findWriteSites({
    member: { key: 'RUNNING', value: 'running' },
    root: ROOT,
    files: ['src/worktree-run-integration.js'], // contains RUNNING only in read positions
    writePatterns: runLifecycleWrites,
    ignorePatterns: runLifecycleReads,
    declarationPatterns: RUN_LIFECYCLE_DECLARATIONS,
  });
  assert.equal(readOnly.sites.length, 0);

  const written = findWriteSites({
    member: { key: 'FINALIZING', value: 'finalizing' },
    root: ROOT,
    files: ['src/worktree-run-integration.js'],
    writePatterns: runLifecycleWrites,
    ignorePatterns: runLifecycleReads,
    declarationPatterns: RUN_LIFECYCLE_DECLARATIONS,
  });
  assert.ok(written.sites.length > 0, 'FINALIZING is written via transitionRunLifecycle');
});

test('resolveSourceFiles honours globs and skips vendored trees', () => {
  assert.ok(FILES.includes('src/worktree-isolation-contracts.js'));
  assert.ok(FILES.includes('src/chain-eligibility.js'));
  assert.ok(FILES.every(file => file.startsWith('src/')));
  assert.ok(!FILES.some(file => file.includes('node_modules/')));
  assert.throws(() => resolveSourceFiles(['src/**/*.nope'], { root: ROOT }), /matched no files/);
});

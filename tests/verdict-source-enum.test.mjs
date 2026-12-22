// ============================================================================
// Orbit — Honest verdict sources
// ----------------------------------------------------------------------------
// COMPLETION_VERDICT_SOURCES in completion-verdict-authority.js was smaller
// than the vocabulary queue.js's own setVerdict/applyCanonicalVerdict `source`
// option already enforces (VERDICT_SOURCE_PRECEDENCE / _normalizeVerdictSource),
// so several call sites (git_commit, classifier, result_file_recovery,
// evidence_timeout, stall_sweep, phantom_reconcile, plus the descriptive
// sub-labels 'session-death-with-verified-commit', 'coordinator-merge',
// 'coordinator-terminal') used strings the authority module's assertion did
// not recognize. This suite pins:
//
//  1. assertCompletionVerdictSource rejects anything outside the closed
//     (enum ∪ documented alias) vocabulary, and accepts every canonical member
//     and every alias observed at a real call site.
//  2. A real, git-evidence-verified settle in queue.js (the
//     legacy-compatibility-import-repair path, which runs an actual git
//     reachability check before writing 'shipped') records a canonical source
//     that is NOT 'inferred' in the new verdict_source_canonical column, while
//     the legacy verdict_source column is untouched (still 'inferred' — the
//     CHECK-constrained legacy vocabulary and its values are unchanged, this
//     is additive-only).
//  3. A genuinely non-git settle (classifier-sourced) still records 'inferred'
//     in the new column too — 'inferred' must mean "no git evidence was
//     consulted", not "we didn't bother labeling it".
//
// Run with:
//   node scripts/run-electron-node-test-globs.mjs --test-force-exit --test-timeout=120000 tests/verdict-source-enum.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  COMPLETION_VERDICT_SOURCES,
  assertCompletionVerdictSource,
  canonicalizeVerdictSource,
  deriveCanonicalVerdictSource,
} from '../src/completion-verdict-authority.js';

// ---------------------------------------------------------------------------
// Part A — the assertion is a closed gate over the real production vocabulary
// ---------------------------------------------------------------------------

test('assertCompletionVerdictSource rejects a value outside the enum/alias vocabulary', () => {
  assert.throws(() => assertCompletionVerdictSource('not-a-real-source'), /Invalid completion verdict source/);
  assert.throws(() => assertCompletionVerdictSource(''), /Invalid completion verdict source/);
  assert.throws(() => assertCompletionVerdictSource(null), /Invalid completion verdict source/);
  assert.throws(() => assertCompletionVerdictSource(undefined), /Invalid completion verdict source/);
});

test('assertCompletionVerdictSource accepts every canonical COMPLETION_VERDICT_SOURCES member', () => {
  for (const value of Object.values(COMPLETION_VERDICT_SOURCES)) {
    assert.equal(assertCompletionVerdictSource(value), value);
    // Case-insensitive, like every other verdict-source consumer in queue.js.
    assert.equal(assertCompletionVerdictSource(value.toUpperCase()), value);
  }
});

// Every literal actually observed as the top-level `source` option passed to
// setVerdict/applyCanonicalVerdict across src/ (see queue.js's
// VERDICT_SOURCE_PRECEDENCE, which already enforces this same set via
// _normalizeVerdictSource) must resolve to a canonical member here too.
test('assertCompletionVerdictSource recognizes every operational source literal queue.js already accepts', () => {
  const operationalLiterals = {
    manual: COMPLETION_VERDICT_SOURCES.MANUAL,
    git_truth_reconciler: COMPLETION_VERDICT_SOURCES.GIT_TRUTH_RECONCILER,
    integration_evidence: COMPLETION_VERDICT_SOURCES.INTEGRATION_EVIDENCE,
    git_commit: COMPLETION_VERDICT_SOURCES.CANONICAL_GIT_EVIDENCE,
    phantom_reconcile: COMPLETION_VERDICT_SOURCES.CANONICAL_GIT_EVIDENCE,
    agent_report: COMPLETION_VERDICT_SOURCES.AGENT_REPORT,
    result_file_recovery: COMPLETION_VERDICT_SOURCES.RESULT_FILE_RECOVERY,
    evidence_timeout: COMPLETION_VERDICT_SOURCES.EVIDENCE_TIMEOUT,
    classifier: COMPLETION_VERDICT_SOURCES.INFERRED,
    completion_log: COMPLETION_VERDICT_SOURCES.COMPLETION_LOG,
    stall_sweep: COMPLETION_VERDICT_SOURCES.INFERRED,
  };
  for (const [literal, expectedCanonical] of Object.entries(operationalLiterals)) {
    assert.equal(assertCompletionVerdictSource(literal), expectedCanonical, `literal '${literal}'`);
  }
});

// Descriptive evidence sub-labels (never a top-level `source` option, but
// recorded inside evidence/terminalReason alongside one) must also resolve,
// so nothing in this vocabulary can silently fall outside the closed set.
test('assertCompletionVerdictSource resolves the descriptive evidence sub-labels to their canonical source', () => {
  assert.equal(assertCompletionVerdictSource('session-death-with-verified-commit'), COMPLETION_VERDICT_SOURCES.CANONICAL_GIT_EVIDENCE);
  assert.equal(assertCompletionVerdictSource('coordinator-merge'), COMPLETION_VERDICT_SOURCES.CANONICAL_GIT_EVIDENCE);
  assert.equal(assertCompletionVerdictSource('coordinator-terminal'), COMPLETION_VERDICT_SOURCES.INFERRED);
});

test('canonicalizeVerdictSource never throws and returns null for an unrecognized source', () => {
  assert.equal(canonicalizeVerdictSource('totally-unknown'), null);
  assert.equal(canonicalizeVerdictSource(''), null);
  assert.equal(canonicalizeVerdictSource(null), null);
});

// ---------------------------------------------------------------------------
// deriveCanonicalVerdictSource — the row-reader fallback for pre-existing rows
// ---------------------------------------------------------------------------

test('deriveCanonicalVerdictSource prefers the explicit column, then falls back by rank, then null', () => {
  assert.equal(
    deriveCanonicalVerdictSource({ verdict_source_canonical: 'git_truth_reconciler', verdict_rank: 1 }),
    'git_truth_reconciler',
  );
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 50 }), COMPLETION_VERDICT_SOURCES.MANUAL);
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 44 }), COMPLETION_VERDICT_SOURCES.CANONICAL_GIT_EVIDENCE);
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 40 }), COMPLETION_VERDICT_SOURCES.AGENT_REPORT);
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 35 }), COMPLETION_VERDICT_SOURCES.RESULT_FILE_RECOVERY);
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 15 }), COMPLETION_VERDICT_SOURCES.EVIDENCE_TIMEOUT);
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 10 }), COMPLETION_VERDICT_SOURCES.INFERRED);
  assert.equal(deriveCanonicalVerdictSource({ verdict_rank: 0 }), null);
  assert.equal(deriveCanonicalVerdictSource({}), null);
});

// ---------------------------------------------------------------------------
// Part B — a real git-derived settle in queue.js must not read 'inferred' in
// the new canonical column, and a real non-git settle must.
// ---------------------------------------------------------------------------

const execFileAsync = promisify(execFile);
const electronDist = join(process.cwd(), 'node_modules', 'electron', 'dist');
const electronNode = existsSync(join(electronDist, 'electron.exe'))
  ? join(electronDist, 'electron.exe')
  : join(electronDist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;

async function runQueueFixture(script) {
  const configDir = join(process.cwd(), '.orbit', 'tmp', `verdict-source-enum-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      ${script}
    `], { cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

test('a git-truth-verified settle records a non-inferred canonical source while the legacy column is unchanged', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();
    // git_truth_reconciler is a CORRECTION source: the gate only accepts it
    // against a row already eligible for git-truth re-adjudication (a stored
    // failed/partial/evidence_incomplete verdict) — mirrors the real
    // legacy-compatibility-import-repair precondition (it only ever repairs
    // already-failed legacy rows).
    const row = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, push_result, verdict, verdict_source, report_status) VALUES ('orbit', 'git-verified settle', 'failed', 'verdict-enum-git', CURRENT_TIMESTAMP, 'not-required-for-test', 'failed', 'inferred', 'Failed')").run();
    const id = row.lastInsertRowid;
    const HASH = 'a'.repeat(40);
    const written = queue.applyCanonicalVerdict(id, {
      verdict: 'shipped',
      source: 'git_truth_reconciler',
      // Mirrors legacy-compatibility-import-repair's explicit (and, pre-fix,
      // misleading) legacy-column override — the point of this test is that
      // the NEW canonical column is not fooled by it.
      verdictSource: 'inferred',
      correctionReason: 'late_commit_attribution',
      evidence: {
        writer: 'test-git-truth-verified',
        commit: HASH,
        // Shape required by isFreshGitTruthVerificationEvidence — mirrors the
        // real legacy-compatibility-import-repair call site exactly.
        gitTruthVerification: {
          projectRoot: '/tmp/fixture-project',
          canonicalRef: 'refs/heads/master',
          attribution: { proven: true, queueRowId: id, source: 'test-git-truth-verified' },
          fullHashReachability: { hash: HASH, reachable: true },
          canonicalTip: HASH,
          verifiedAt: new Date().toISOString(),
        },
      },
      terminalReason: { state: 'SHIPPED', headline: 'test', evidence: { source: 'legacy-compatibility-import-repair' } },
    });
    const after = db.prepare('SELECT verdict, verdict_source, verdict_source_canonical FROM prompts WHERE id = ?').get(id);
    console.log(JSON.stringify({ changed: written?.changed === true, after }));
  `);
  assert.equal(result.changed, true);
  assert.equal(result.after.verdict, 'shipped');
  // Legacy column: untouched, exactly what it was before this project (additive-only).
  assert.equal(result.after.verdict_source, 'inferred');
  // New canonical column: honest — this settle DID consult git evidence, so it
  // must not read 'inferred'.
  assert.notEqual(result.after.verdict_source_canonical, 'inferred');
  assert.equal(result.after.verdict_source_canonical, 'git_truth_reconciler');
});

test('a classifier-sourced (non-git) settle records inferred in both columns', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();
    const row = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at) VALUES ('orbit', 'classifier settle', 'running', 'verdict-enum-classifier', CURRENT_TIMESTAMP)").run();
    const id = row.lastInsertRowid;
    const written = queue.applyCanonicalVerdict(id, {
      verdict: 'failed',
      source: 'classifier',
      evidence: { writer: 'test-classifier' },
      terminalReason: { state: 'FAILED', headline: 'test', evidence: { source: 'classifier' } },
      error: 'test failure',
    });
    const after = db.prepare('SELECT verdict, verdict_source, verdict_source_canonical FROM prompts WHERE id = ?').get(id);
    console.log(JSON.stringify({ changed: written?.changed === true, after }));
  `);
  assert.equal(result.changed, true);
  assert.equal(result.after.verdict, 'failed');
  assert.equal(result.after.verdict_source, 'inferred');
  // No git evidence was consulted for this settle — 'inferred' is honest here.
  assert.equal(result.after.verdict_source_canonical, 'inferred');
});

test('a git_commit-sourced settle records canonical_git_evidence, not inferred', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();
    const row = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, push_result) VALUES ('orbit', 'git_commit settle', 'running', 'verdict-enum-git-commit', CURRENT_TIMESTAMP, 'not-required-for-test')").run();
    const id = row.lastInsertRowid;
    const written = queue.applyCanonicalVerdict(id, {
      verdict: 'shipped',
      source: 'git_commit',
      evidence: { writer: 'test-git-commit', commit: 'b'.repeat(40) },
      terminalReason: { state: 'SHIPPED', headline: 'test', evidence: { source: 'git_commit', commit: 'b'.repeat(40) } },
    });
    const after = db.prepare('SELECT verdict, verdict_source, verdict_source_canonical FROM prompts WHERE id = ?').get(id);
    console.log(JSON.stringify({ changed: written?.changed === true, after }));
  `);
  assert.equal(result.changed, true);
  assert.equal(result.after.verdict, 'shipped');
  // Legacy column collapses git_commit to 'inferred' (unchanged behavior).
  assert.equal(result.after.verdict_source, 'inferred');
  assert.equal(result.after.verdict_source_canonical, 'canonical_git_evidence');
});

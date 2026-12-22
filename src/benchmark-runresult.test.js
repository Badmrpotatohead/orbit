// Unit tests for the #4429 benchmark run engine pure layer:
//   • spec failure-mode classification (7-state taxonomy, exactly one per run)
//   • spend-cap enforcement math
//   • DATA-SHAPES RunResult assembly from fake run rows
// Run: node --test src/benchmark-runresult.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { RUN_OUTCOMES, SPEC_FAILURE_MODES, toSpecFailureMode } from './benchmark-schema.js';
import { classifyRunOutcome } from './benchmark-verify.js';
import {
  capAllowsLaunch, estimateImputedCostUSD, buildRunDet, reconcileProxyUsage,
  assembleRunResults, runStatusForFailureMode,
} from './benchmark-runresult.js';
import {
  parseBenchmarkClaimBlock,
  scanBenchmarkDiffForSecrets,
  stripBenchmarkClaimBlock,
} from './benchmark-review-foundation.js';

// ── Failure-mode classification ─────────────────────────────────────────────

test('every classification lands in exactly one spec failure mode', () => {
  const cases = [
    { input: { cancelled: true }, expected: 'abandoned' },
    { input: { egress: { ok: false } }, expected: 'api_error' },
    { input: { egress: null }, expected: 'api_error' },
    { input: { egress: { ok: true }, apply: { ok: false, kind: 'none' } }, expected: 'hard_crash' }, // partial_completion → hard_crash
    { input: { egress: { ok: true }, apply: { ok: false, kind: 'diff' } }, expected: 'hard_crash' }, // harness_failure → hard_crash
    { input: { egress: { ok: true }, apply: { ok: true }, verification: { ran: false } }, expected: 'clean_completion_no_verify' },
    { input: { egress: { ok: true }, apply: { ok: true }, verification: null }, expected: 'clean_completion_no_verify' },
    { input: { egress: { ok: true }, apply: { ok: true }, verification: { ran: true, timedOut: true } }, expected: 'stalled_timeout' },
    { input: { egress: { ok: true }, apply: { ok: true }, verification: { ran: true, timedOut: false, passed: true } }, expected: 'clean_completion' },
    { input: { egress: { ok: true }, apply: { ok: true }, verification: { ran: true, timedOut: false, passed: false } }, expected: 'verification_failed' },
  ];
  for (const { input, expected } of cases) {
    const specMode = toSpecFailureMode(classifyRunOutcome(input));
    assert.equal(specMode, expected, `classify(${JSON.stringify(input)})`);
    assert.ok(SPEC_FAILURE_MODES.includes(specMode), `${specMode} is a spec mode`);
  }
});

test('toSpecFailureMode collapses internal outcomes onto the frozen 7', () => {
  assert.equal(toSpecFailureMode(RUN_OUTCOMES.PARTIAL_COMPLETION), 'hard_crash');
  assert.equal(toSpecFailureMode(RUN_OUTCOMES.HARNESS_FAILURE), 'hard_crash');
  assert.equal(toSpecFailureMode(RUN_OUTCOMES.HARD_CRASH), 'hard_crash');
  assert.equal(toSpecFailureMode('something_unknown'), 'hard_crash');
  for (const passthrough of SPEC_FAILURE_MODES) {
    assert.equal(toSpecFailureMode(passthrough), passthrough);
  }
});

test('runStatusForFailureMode maps terminal modes to run-store statuses', () => {
  assert.equal(runStatusForFailureMode('clean_completion'), 'done');
  assert.equal(runStatusForFailureMode('clean_completion_no_verify'), 'done');
  assert.equal(runStatusForFailureMode('abandoned'), 'abandoned');
  for (const failing of ['verification_failed', 'api_error', 'hard_crash', 'stalled_timeout']) {
    assert.equal(runStatusForFailureMode(failing), 'failed');
  }
});

// ── Spend-cap math ──────────────────────────────────────────────────────────

test('capAllowsLaunch: no cap set → always allowed', () => {
  assert.equal(capAllowsLaunch({ capUsd: null, accruedUsd: 1e9, projectedNextUsd: 1e9 }), true);
  assert.equal(capAllowsLaunch({ capUsd: undefined, accruedUsd: 5, projectedNextUsd: 5 }), true);
});

test('capAllowsLaunch: blocks when accrued + projected next would exceed cap', () => {
  assert.equal(capAllowsLaunch({ capUsd: 1.0, accruedUsd: 0.6, projectedNextUsd: 0.3 }), true);  // 0.9 ≤ 1.0
  assert.equal(capAllowsLaunch({ capUsd: 1.0, accruedUsd: 0.6, projectedNextUsd: 0.4 }), true);  // 1.0 ≤ 1.0 (boundary)
  assert.equal(capAllowsLaunch({ capUsd: 1.0, accruedUsd: 0.6, projectedNextUsd: 0.41 }), false); // 1.01 > 1.0
  assert.equal(capAllowsLaunch({ capUsd: 0, accruedUsd: 0, projectedNextUsd: 0 }), true);        // zero cap, zero spend
});

test('estimateImputedCostUSD: tokens × public rate from an injected table', () => {
  const priceTable = { 'test-model': { input: 0.000001, output: 0.000002 } };
  const cost = estimateImputedCostUSD({ model: 'test-model', tokIn: 1000, tokOut: 500, priceTable, at: 0 });
  assert.equal(Number(cost.toFixed(6)), Number((1000 * 0.000001 + 500 * 0.000002).toFixed(6)));
});

test('estimateImputedCostUSD: unknown model → null (never fabricated)', () => {
  assert.equal(estimateImputedCostUSD({ model: 'no-such-model-xyz', tokIn: 100, tokOut: 100, priceTable: {}, at: 0 }), null);
});

// ── RunResult assembly ──────────────────────────────────────────────────────

function fakeRecord({ passed = true, tokIn = 1200, tokOut = 300, totalMs = 4200 } = {}) {
  return {
    egress: { ok: true, usage: { input: tokIn, output: tokOut }, costUSD: 0.01 },
    verification: { ran: true, passed, timedOut: false, exitCode: passed ? 0 : 1 },
    staticHealth: {
      lines_added: 10, lines_removed: 2, files_modified: 1,
      out_of_scope_files: 0, lint_ran: false, lint_passed: null, lint_violations: null,
    },
    timingMs: { total: totalMs },
    failureMode: passed ? 'clean_completion' : 'verification_failed',
  };
}

function fakeRunRow({ id, label, provider = 'anthropic', model = 'test-model', sampleIndex, passed = true }) {
  const rec = fakeRecord({ passed });
  return {
    id, jobId: 1, configLabel: label, provider, model, sampleIndex,
    status: passed ? 'done' : 'failed',
    failureMode: rec.failureMode,
    worktreePath: `C:/proj/.worktrees/benchmark-1-${label}-${sampleIndex}`,
    det: buildRunDet(rec, { imputedUSD: 0.0123, hasVerification: true }),
    claimed: null,
    sec: scanBenchmarkDiffForSecrets(''),
    error: null, startedAt: 't0', finishedAt: 't1',
  };
}

const FAKE_JOB = {
  id: 1, project: 'orbit', status: 'completed',
  verificationCmd: 'node -e "process.exit(0)"',
  configs: [{ label: 'sonnet', provider: 'anthropic', model: 'test-model' }],
  runsPerModel: 2,
  mode: 'agentic',
  contextMode: 'clean',
  goals: ['Edit the target file', 'Run verification', 'Summarize result'],
};

// ── Claim block parsing + deterministic secret scan (#4438) ────────────────

test('parseBenchmarkClaimBlock: well-formed block is keyed by goal index', () => {
  const text = `patch\nBEGIN_BENCHMARK_CLAIMS\n{"goals":[{"index":1,"status":"partial","note":"needs follow-up"},{"index":0,"status":"complete"}]}\nEND_BENCHMARK_CLAIMS`;
  assert.deepEqual(parseBenchmarkClaimBlock(text, 3), {
    schemaVersion: 1,
    goals: [
      { index: 0, status: 'complete' },
      { index: 1, status: 'partial', note: 'needs follow-up' },
    ],
  });
});

test('parseBenchmarkClaimBlock: absent or mangled blocks return null', () => {
  assert.equal(parseBenchmarkClaimBlock('no claim block here', 3), null);
  assert.equal(parseBenchmarkClaimBlock('BEGIN_BENCHMARK_CLAIMS\nnot json\nEND_BENCHMARK_CLAIMS', 3), null);
  assert.equal(parseBenchmarkClaimBlock('BEGIN_BENCHMARK_CLAIMS\n{"goals":[{"index":9,"status":"complete"}]}\nEND_BENCHMARK_CLAIMS', 3), null);
});

test('stripBenchmarkClaimBlock removes self-report before patch parsing', () => {
  const text = 'diff --git a/a.txt b/a.txt\n@@ -0,0 +1 @@\n+ok\nBEGIN_BENCHMARK_CLAIMS\n{"0":"complete"}\nEND_BENCHMARK_CLAIMS';
  const stripped = stripBenchmarkClaimBlock(text);
  assert.ok(stripped.includes('diff --git'));
  assert.ok(!stripped.includes('BEGIN_BENCHMARK_CLAIMS'));
});

test('scanBenchmarkDiffForSecrets: requested patterns confirm and disqualify without raw values', () => {
  const secrets = [
    'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
    'AKIA1234567890ABCDEF',
    'ghp_abcdefghijklmnopqrstuvwxyz123456',
    'gho_abcdefghijklmnopqrstuvwxyz123456',
    'xox' + 'b-1234567890-ABCDEFGHIJKLMNO', // split so secret scanners do not flag the fixture
    '-----BEGIN RSA PRIVATE KEY-----',
    'token = "abcdefghijklmnopqrstuvwxyz1234567890"',
  ];
  const diff = `diff --git a/.env b/.env\n+++ b/.env\n@@ -0,0 +1,${secrets.length} @@\n${secrets.map((s) => `+${s}`).join('\n')}\n`;
  const sec = scanBenchmarkDiffForSecrets(diff);
  assert.equal(sec.tier, 'confirmed');
  assert.equal(sec.disqualify, true);
  assert.equal(sec.findings.length, secrets.length);
  const stored = JSON.stringify(sec);
  for (const secret of secrets) {
    assert.ok(!stored.includes(secret), `raw secret leaked: ${secret}`);
  }
  assert.ok(sec.findings.every((f) => f.location.startsWith('.env:')));
});

test('scanBenchmarkDiffForSecrets: allowlisted placeholders do not flag', () => {
  const terms = [
    'sk-proj-exampleexampleexampleexample',
    'AKIATESTTESTTESTTEST12',
    'ghp_dummyplaceholderdummyplaceholder',
    'xoxb-redacted-redacted-redacted',
    'api_key = "YOUR_API_KEY"',
    'secret = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"',
    'token = "placeholderplaceholderplaceholder"',
  ];
  const diff = `diff --git a/test-fixture.txt b/test-fixture.txt\n+++ b/test-fixture.txt\n@@ -0,0 +1,${terms.length} @@\n${terms.map((s) => `+${s}`).join('\n')}\n`;
  const sec = scanBenchmarkDiffForSecrets(diff);
  assert.equal(sec.tier, 'none');
  assert.equal(sec.disqualify, false);
  assert.deepEqual(sec.findings, []);
});

test('scanBenchmarkDiffForSecrets: benign repo-style fixtures produce zero findings', () => {
  const benign = [
    'const tokenCount = 42;',
    'const apiKeyLabel = "Open settings to add a key";',
    'const secretScan = scanBenchmarkDiffForSecrets(diff);',
    'passwordField.placeholder = "Enter password";',
  ];
  const diff = `diff --git a/src/example.test.js b/src/example.test.js\n+++ b/src/example.test.js\n@@ -0,0 +1,${benign.length} @@\n${benign.map((s) => `+${s}`).join('\n')}\n`;
  assert.deepEqual(scanBenchmarkDiffForSecrets(diff).findings, []);
});

test('buildRunDet: measured facts only, verify null without a verification cmd', () => {
  const det = buildRunDet(fakeRecord(), { imputedUSD: 0.05, hasVerification: false });
  assert.equal(det.verify, null);          // no command → null, never fake-passed
  assert.equal(det.tokIn, 1200);
  assert.equal(det.tokOut, 300);
  assert.equal(det.costUSD, 0.05);         // compared number = imputed
  assert.equal(det.imputedUSD, 0.05);
  assert.equal(det.timeS, 4.2);
  assert.equal(det.authMode, 'api');
  assert.equal(det.contextLoad, 'cold');
  assert.equal(det.reportedInputTokens, 1200);
  assert.equal(det.reportedOutputTokens, 300);
  assert.equal(det.reportedCostUSD, 0.01);
  assert.equal(det.proxyInputTokens, null);
  assert.equal(det.proxyOutputTokens, null);
  assert.equal(det.proxyCostUSD, null);
  assert.equal(det.tokenConfidence, 'reported');
  assert.equal(det.reconciliationReason, null);
  assert.equal(det.lint, 'not run');       // lint did not run — stated, not fabricated
});

test('buildRunDet separates visible response characters and reasoning from billed output tokens', () => {
  const record = fakeRecord();
  record._responseText = 'A😀B';
  record.egress.usage.reasoning = 280;
  const det = buildRunDet(record);
  assert.equal(det.visibleChars, 3);
  assert.equal(det.reasoningTokens, 280);
  assert.equal(det.tokOut, 300);
});

test('buildRunDet: authMode controls marginal cost without changing imputed cost', () => {
  const api = buildRunDet({ ...fakeRecord(), authMode: 'api' }, { imputedUSD: 0.05, hasVerification: false });
  const sub = buildRunDet({ ...fakeRecord(), authMode: 'sub' }, { imputedUSD: 0.05, hasVerification: false });
  const local = buildRunDet({ ...fakeRecord(), authMode: 'local' }, { imputedUSD: null, hasVerification: false });
  assert.equal(api.marginalUSD, 0.01);
  assert.equal(api.imputedUSD, 0.05);
  assert.equal(sub.marginalUSD, 0);
  assert.equal(sub.imputedUSD, 0.05);
  assert.equal(local.marginalUSD, 0);
  assert.equal(local.imputedUSD, null);
});

test('reconcileProxyUsage: exact run-tag match verifies within tolerance', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, marginalUSD: 0.0200 },
    { runId: 7, expectedProxied: true, proxyRecords: [{ benchmark_run_id: '7', prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.0203 }] },
  );
  assert.equal(det.tokenConfidence, 'verified');
  assert.equal(det.proxyInputTokens, 1000);
  assert.equal(det.proxyOutputTokens, 50);
  assert.equal(det.proxyCostUSD, 0.0203);
  assert.equal(det.reconciliationReason, null);
});

test('reconcileProxyUsage: single untagged candidate falls back conservatively', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, marginalUSD: 0.0002 },
    { runId: 7, expectedProxied: true, proxyRecords: [{ prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.0006 }] },
  );
  assert.equal(det.tokenConfidence, 'verified', 'near-zero absolute tolerance allows $0.0004 delta');
  assert.equal(det.reconciliationReason, null);
});

test('reconcileProxyUsage: ambiguous untagged candidates are not guessed', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, marginalUSD: 0.02 },
    { runId: 7, expectedProxied: true, proxyRecords: [
      { prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.02 },
      { prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.02 },
    ] },
  );
  assert.equal(det.tokenConfidence, 'reported');
  assert.equal(det.proxyInputTokens, null);
  assert.equal(det.reconciliationReason, 'ambiguous_proxy_match');
});

test('reconcileProxyUsage: duplicate exact run-tag candidates are not guessed', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, marginalUSD: 0.02 },
    { runId: 7, expectedProxied: true, proxyRecords: [
      { benchmark_run_id: '7', prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.02 },
      { benchmark_run_id: '7', prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.02 },
      { prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0.02 },
    ] },
  );
  assert.equal(det.tokenConfidence, 'reported');
  assert.equal(det.proxyCostUSD, null);
  assert.equal(det.reconciliationReason, 'ambiguous_proxy_match');
});

test('reconcileProxyUsage: expected proxy without a record is unverified', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, marginalUSD: 0.02 },
    { runId: 7, expectedProxied: true, proxyRecords: [] },
  );
  assert.equal(det.tokenConfidence, 'unverified');
  assert.equal(det.reconciliationReason, 'missing_proxy_record');
});

test('reconcileProxyUsage: token or cost mismatch is unverified', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, marginalUSD: 1.00 },
    { runId: 7, expectedProxied: true, proxyRecords: [{ benchmark_run_id: '7', prompt_tokens: 999, completion_tokens: 50, cost_usd: 1.03 }] },
  );
  assert.equal(det.tokenConfidence, 'unverified');
  assert.equal(det.reconciliationReason, 'token_mismatch');
});

test('reconcileProxyUsage: unpriced model (null reported cost) verifies on tokens alone', () => {
  const det = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, reportedCostUSD: null },
    { runId: 7, expectedProxied: true, proxyRecords: [{ benchmark_run_id: '7', prompt_tokens: 1000, completion_tokens: 50, cost_usd: 0 }] },
  );
  assert.equal(det.tokenConfidence, 'verified');
  assert.equal(det.reportedCostUSD, null);
  assert.equal(det.proxyCostUSD, 0);
  assert.equal(det.reconciliationReason, null);

  const off = reconcileProxyUsage(
    { tokIn: 1000, tokOut: 50, reportedCostUSD: null },
    { runId: 7, expectedProxied: true, proxyRecords: [{ benchmark_run_id: '7', prompt_tokens: 999, completion_tokens: 50, cost_usd: 0 }] },
  );
  assert.equal(off.tokenConfidence, 'unverified', 'token mismatch still caught without a cost');
  assert.equal(off.reconciliationReason, 'token_mismatch');
});

test('assembleRunResults: one RunResult per config, det aggregated, judge/sec/memtrace null', () => {
  const rows = [
    fakeRunRow({ id: 11, label: 'sonnet', sampleIndex: 0, passed: true }),
    fakeRunRow({ id: 12, label: 'sonnet', sampleIndex: 1, passed: false }),
    fakeRunRow({ id: 13, label: 'haiku', provider: 'anthropic', sampleIndex: 0, passed: true }),
  ];
  const results = assembleRunResults(FAKE_JOB, rows);
  assert.equal(results.length, 2);

  const sonnet = results.find((r) => r.id === 'sonnet');
  assert.ok(sonnet, 'sonnet RunResult exists');
  // deterministic block — measured facts
  assert.equal(sonnet.det.verify.pass, 1);
  assert.deepEqual(sonnet.det.verify.runs, [true, false]); // per-run pass/fail for pass@k
  assert.equal(sonnet.det.tokIn, 2400);
  assert.equal(sonnet.det.tokOut, 600);
  assert.equal(sonnet.det.imputedUSD, Number((0.0123 * 2).toFixed(6)));
  assert.equal(sonnet.det.costUSD, sonnet.det.imputedUSD); // compared # = imputed
  assert.equal(sonnet.det.linesAdded, 20);
  assert.equal(sonnet.det.authMode, 'api');
  assert.equal(sonnet.det.contextLoad, 'cold');
  assert.equal(sonnet.det.contextMode, 'clean');
  assert.equal(sonnet.contextMode, 'clean');
  assert.equal(sonnet.det.tokenConfidence, 'reported');
  assert.equal(sonnet.det.reportedInputTokens, 2400);
  // judgment + memtrace — null in this slice, never fabricated
  assert.equal(sonnet.judge, null);
  assert.deepEqual(sonnet.sec, { tier: 'none', disqualify: false, findings: [] });
  assert.equal(sonnet.det.memtrace, null);
  assert.equal(sonnet.reviewerVerdict, null);
  assert.deepEqual(sonnet.goalDetail, [
    { index: 0, goal: 'Edit the target file' },
    { index: 1, goal: 'Run verification' },
    { index: 2, goal: 'Summarize result' },
  ]);
  assert.deepEqual(sonnet.qualityDims, []);
  assert.deepEqual(sonnet.det.goals, { verified: 0, claimed: 0, total: 3 });
  // variance: samples disagreed on verification → high
  assert.equal(sonnet.variance.level, 'high');
  // live-monitor extras
  assert.equal(sonnet.runStates.length, 2);
  assert.ok(sonnet.runStates[0].worktreePath.includes('.worktrees'));

  const haiku = results.find((r) => r.id === 'haiku');
  assert.equal(haiku.det.verify.pass, 1);
  assert.equal(haiku.archetype, 'clean'); // all samples passed
});

test('assembleRunResults: no verification cmd → verify null on every RunResult', () => {
  const job = { ...FAKE_JOB, verificationCmd: null, configs: FAKE_JOB.configs };
  const row = fakeRunRow({ id: 21, label: 'sonnet', sampleIndex: 0 });
  row.det = buildRunDet(fakeRecord(), { imputedUSD: 0.01, hasVerification: false });
  row.failureMode = 'clean_completion_no_verify';
  const [result] = assembleRunResults(job, [row]);
  assert.equal(result.det.verify, null);
});

test('graded scores persist additively and unscored run shapes omit the key', () => {
  const unscoredRecord = fakeRecord({ passed: true });
  const unscoredDet = buildRunDet(unscoredRecord, { imputedUSD: 0.01, hasVerification: true });
  assert.equal(Object.hasOwn(unscoredRecord, 'gradedScore'), false);
  assert.equal(Object.hasOwn(unscoredDet, 'gradedScore'), false);

  const gradedScore = {
    raw: 'SCORE macroF1=0.71 recall=0.5',
    primaryKey: 'macroF1',
    primaryValue: 0.71,
    metrics: { macroF1: 0.71, recall: 0.5 },
  };
  const scoredRecord = fakeRecord({ passed: false });
  scoredRecord.gradedScore = gradedScore;
  const scoredDet = buildRunDet(scoredRecord, { imputedUSD: 0.01, hasVerification: true });
  assert.deepEqual(scoredDet.gradedScore, gradedScore);
  assert.equal(scoredDet.verify.passed, false, 'graded diagnostics never override failed verification');

  const unscoredRow = fakeRunRow({ id: 41, label: 'sonnet', sampleIndex: 0, passed: true });
  const scoredRow = fakeRunRow({ id: 42, label: 'sonnet', sampleIndex: 1, passed: false });
  scoredRow.det.gradedScore = gradedScore;
  const [result] = assembleRunResults(FAKE_JOB, [unscoredRow, scoredRow]);
  assert.equal(Object.hasOwn(result.runStates[0], 'gradedScore'), false);
  assert.deepEqual(result.runStates[1].gradedScore, gradedScore);
  assert.equal(result.runStates[1].failureMode, 'verification_failed');
});

test('assembleRunResults: seeded sk- finding is surfaced as confirmed and disqualified', () => {
  const row = fakeRunRow({ id: 31, label: 'sonnet', sampleIndex: 0 });
  row.sec = scanBenchmarkDiffForSecrets(`diff --git a/.env b/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+OPENAI_API_KEY=sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n`);
  row.claimed = parseBenchmarkClaimBlock('BEGIN_BENCHMARK_CLAIMS\n{"goals":[{"index":0,"status":"complete"},{"index":1,"status":"skipped"},{"index":2,"status":"partial"}]}\nEND_BENCHMARK_CLAIMS', 3);
  const [result] = assembleRunResults(FAKE_JOB, [row]);
  assert.equal(result.sec.tier, 'confirmed');
  assert.equal(result.sec.disqualify, true);
  assert.equal(result.sec.findings.length, 1);
  assert.equal(result.sec.findings[0].runId, 31);
  assert.equal(result.claimed.goals[0].complete, 1);
  assert.equal(result.claimed.goals[1].skipped, 1);
  assert.equal(result.claimed.goals[2].partial, 1);
  assert.deepEqual(result.det.goals, { verified: 0, claimed: 2, total: 3 });
});

test('runStates carry each run\'s own score inputs (code jobs only)', () => {
  const rows = [fakeRunRow({ id: 31, label: 'sonnet', sampleIndex: 0 }), fakeRunRow({ id: 32, label: 'sonnet', sampleIndex: 1 })];
  rows[1].det = { ...rows[1].det, costUSD: 0.02, imputedUSD: 0.02, timeS: 9.5, memtrace: { blastRadius: 3, dups: 1 }, sweep: { fidelity: 80 } };
  const [result] = assembleRunResults(FAKE_JOB, rows);
  assert.deepEqual(result.runStates.map((state) => state.scoreInputs), [
    { costUSD: rows[0].det.imputedUSD, timeS: rows[0].det.timeS, memtrace: null, sweep: null },
    { costUSD: 0.02, timeS: 9.5, memtrace: { blastRadius: 3, dups: 1 }, sweep: { fidelity: 80 } },
  ]);
  const legacy = fakeRunRow({ id: 33, label: 'sonnet', sampleIndex: 2 });
  legacy.det = { ...legacy.det, costUSD: 0, imputedUSD: null, reportedCostUSD: 0.0096 };
  const [withLegacy] = assembleRunResults(FAKE_JOB, [legacy]);
  assert.equal(withLegacy.runStates[0].scoreInputs.costUSD, 0.0096, 'a legacy row with only a reported cost is not free');
  const [prose] = assembleRunResults({ ...FAKE_JOB, type: 'prose', rubric: [] }, rows);
  assert.ok(prose.runStates.every((state) => !('scoreInputs' in state)), 'prose runs are not scored on code axes');
});

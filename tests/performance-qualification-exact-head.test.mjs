import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  computeCoveredSourceManifest,
  digestJson,
  PERFORMANCE_QUALIFICATION_SCHEMA,
  REQUIRED_INTEGRATED_GATE_LABELS,
  REQUIRED_TIER_A_CHECKS,
  validateQualificationEvidence,
} from '../scripts/performance-qualification-core.mjs';
import { composeQualificationEvidence } from '../scripts/performance-qualification-runtime.mjs';
import { runTierA } from '../scripts/performance-qualification-tier-a.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEMORY_SCENARIOS = [
  'successful',
  'failed',
  'cancelled',
  'retry',
  'timeout',
  'forced-exit',
  'disconnect-reconnect',
  'large-noisy-output',
  'completion-harvest',
  'worktree-process-cleanup',
];
const ACTIONS = ['approval', 'retry', 'dismissal', 'cancel', 'manual-refresh', 'pipeline-navigation'];

function candidate(overrides = {}) {
  return {
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    branch: 'master',
    clean: true,
    dirtyEntries: [],
    sourceDigest: 'b'.repeat(64),
    sourceDigestAlgorithm: 'sha256:path-null-size-null-content:v1',
    coveredFileCount: 100,
    coveredFiles: [],
    ...overrides,
  };
}

function authority(candidateIdentity, tier = 'C', startMode = 'cold', predecessorEvidenceSha256 = null) {
  const modeName = tier === 'C' ? 'release' : 'routine';
  const durationMs = tier === 'C' ? 30 * 60_000 : 5 * 60_000;
  const minimumCycles = tier === 'C' ? 30 : 5;
  const assertions = Object.fromEntries(Array.from({ length: 18 }, (_, index) => ['assertion-' + index, true]));
  const renderer = {
    schemaVersion: 2,
    scenarioVersion: 'test-three-agent-v1',
    authority: { publicationState: 'parent-acknowledged' },
    fixture: {
      workloadComplete: true,
      concurrentRunningPrompts: 3,
      workloadErrors: [],
      sequenceRecoveries: 1,
      postTerminalCleanup: {
        stream: { aliveAfter30s: false },
        cpu: { aliveAfter30s: false },
        git: { aliveAfter30s: false },
      },
    },
    lifecycle: { cycles: 50, ownerFailures: [] },
    preserved: {
      selectionPreserved: true,
      interactionLockObserved: true,
      pinnedLayoutObserved: true,
    },
    renderer: {
      actionLatencies: ACTIONS.map(name => ({ name, durationMs: 10 })),
      longTasks: { p95Ms: 20, maxMs: 40 },
    },
    browser: { samples: [{}, {}] },
  };
  const launch = {
    fixture: {
      realDisposableGitWorktrees: true,
      realLinkedDependencyProvisioning: true,
    },
    eventLoop: { sampleCount: 20, p95Ms: 15 },
    requests: { records: [{ durationMs: 5 }], outcomes: { successful: 1, failed: 0, timedOut: 0 } },
    assertions,
  };
  const memory = {
    ok: true,
    mode: tier === 'C' ? 'release' : 'focused',
    cycles: 30,
    scenarios: [...MEMORY_SCENARIOS],
    failures: [],
    metrics: { samples: Array.from({ length: 30 }, (_, index) => ({ cycle: index })) },
  };
  const qualification = {
    passed: true,
    durationMs,
    workloadCycles: minimumCycles,
    gates: REQUIRED_INTEGRATED_GATE_LABELS.map(label => ({
      label,
      status: 'PASS',
      passed: true,
    })),
    failedGates: [],
  };
  return {
    schemaVersion: 1,
    qualificationStartMode: startMode,
    qualificationPredecessorEvidenceSha256: predecessorEvidenceSha256,
    candidate: { commit: candidateIdentity.head },
    overall: { status: 'PASS' },
    modes: {
      [modeName]: {
        qualification,
        laneResults: {
          renderer: { status: 'passed' },
          launch: { status: 'passed' },
          memory: { status: 'passed' },
        },
        renderer,
        launch,
        memory,
      },
    },
  };
}

function run(startMode, candidateIdentity, tier = 'C', predecessorEvidenceSha256 = null) {
  const nested = authority(candidateIdentity, tier, startMode, predecessorEvidenceSha256);
  return {
    startMode,
    predecessorEvidenceSha256,
    status: 'PASS',
    exitCode: 0,
    signal: null,
    skipped: false,
    durationMs: tier === 'C' ? 30 * 60_000 : 5 * 60_000,
    candidateBefore: candidateIdentity,
    candidateAfter: candidateIdentity,
    candidateStable: true,
    evidenceSha256: digestJson(nested),
    authority: nested,
  };
}

function validEvidence(tier = 'C') {
  const identity = candidate();
  const coldRun = run('cold', identity, tier);
  const warmRun = run('warm', identity, tier, coldRun.evidenceSha256);
  return composeQualificationEvidence({
    tier,
    candidate: identity,
    tierA: {
      schema: PERFORMANCE_QUALIFICATION_SCHEMA,
      tier: 'A',
      fixture: false,
      candidate: identity,
      finalCandidate: identity,
      checks: REQUIRED_TIER_A_CHECKS.map(name => ({ name, passed: true })),
      passed: true,
    },
    runs: [coldRun, warmRun],
  });
}

test('exact-head Tier C evidence passes only with complete cold and warm authorities', () => {
  const evidence = validEvidence();
  const result = validateQualificationEvidence(evidence, candidate(), { requiredTier: 'C' });
  assert.equal(result.passed, true, result.failures.join('\n'));
  assert.equal(evidence.status, 'PASS');
});

test('Tier B uses the five-minute routine authority twice without invoking Tier C', () => {
  const evidence = validEvidence('B');
  const result = validateQualificationEvidence(evidence, candidate(), { requiredTier: 'B' });
  assert.equal(result.passed, true, result.failures.join('\n'));
  assert.equal(evidence.requirements.authorityMode, 'routine');
  assert.equal(evidence.runs.every(entry => entry.durationMs === 5 * 60_000), true);
});

test('wrong head, dirty candidate, and covered-source drift each fail closed', () => {
  const evidence = validEvidence();
  const wrongHead = validateQualificationEvidence(evidence, candidate({ head: 'c'.repeat(40) }), { requiredTier: 'C' });
  assert.equal(wrongHead.passed, false);
  assert.match(wrongHead.failures.join('\n'), /Git HEAD/);

  const dirty = validateQualificationEvidence(evidence, candidate({ clean: false, dirtyEntries: [' M src/server.js'] }), { requiredTier: 'C' });
  assert.equal(dirty.passed, false);
  assert.match(dirty.failures.join('\n'), /worktree is dirty/);

  const stale = validateQualificationEvidence(evidence, candidate({ sourceDigest: 'd'.repeat(64) }), { requiredTier: 'C' });
  assert.equal(stale.passed, false);
  assert.match(stale.failures.join('\n'), /digest is stale/);
});

test('fixture, partial, skipped, and failed evidence cannot authorize release', () => {
  for (const mutate of [
    evidence => { evidence.fixture = true; },
    evidence => { evidence.partial = true; },
    evidence => { evidence.skipped = true; },
    evidence => { evidence.status = 'FAIL'; },
    evidence => { evidence.tierA.fixture = true; },
  ]) {
    const evidence = validEvidence();
    mutate(evidence);
    assert.equal(validateQualificationEvidence(evidence, candidate(), { requiredTier: 'C' }).passed, false);
  }
});

test('missing warm run, short duration, evidence digest mismatch, and failed lane fail closed', () => {
  const missingWarm = validEvidence();
  missingWarm.runs.pop();
  assert.equal(validateQualificationEvidence(missingWarm, candidate(), { requiredTier: 'C' }).passed, false);

  const short = validEvidence();
  short.runs[0].durationMs = 29 * 60_000;
  assert.match(
    validateQualificationEvidence(short, candidate(), { requiredTier: 'C' }).failures.join('\n'),
    /wall duration/,
  );

  const digestMismatch = validEvidence();
  digestMismatch.runs[0].evidenceSha256 = '0'.repeat(64);
  assert.match(
    validateQualificationEvidence(digestMismatch, candidate(), { requiredTier: 'C' }).failures.join('\n'),
    /evidence digest/,
  );

  const failedLane = validEvidence();
  failedLane.runs[0].authority.modes.release.laneResults.memory.status = 'failed';
  failedLane.runs[0].evidenceSha256 = digestJson(failedLane.runs[0].authority);
  assert.match(
    validateQualificationEvidence(failedLane, candidate(), { requiredTier: 'C' }).failures.join('\n'),
    /memory lane/,
  );

  const changedDuringRun = validEvidence();
  changedDuringRun.runs[1].candidateStable = false;
  changedDuringRun.runs[1].candidateAfter = candidate({ sourceDigest: 'e'.repeat(64) });
  const changedResult = validateQualificationEvidence(changedDuringRun, candidate(), { requiredTier: 'C' });
  assert.match(changedResult.failures.join('\n'), /candidate changed while the authority was running/);
});

test('warm qualification must be nested and chained to the successful cold authority', () => {
  const missingChain = validEvidence();
  missingChain.runs[1].predecessorEvidenceSha256 = null;
  missingChain.runs[1].authority.qualificationPredecessorEvidenceSha256 = null;
  missingChain.runs[1].evidenceSha256 = digestJson(missingChain.runs[1].authority);
  assert.match(
    validateQualificationEvidence(missingChain, candidate(), { requiredTier: 'C' }).failures.join('\n'),
    /not chained/,
  );

  const mislabeled = validEvidence();
  mislabeled.runs[1].authority.qualificationStartMode = 'cold';
  mislabeled.runs[1].evidenceSha256 = digestJson(mislabeled.runs[1].authority);
  assert.match(
    validateQualificationEvidence(mislabeled, candidate(), { requiredTier: 'C' }).failures.join('\n'),
    /nested start mode differs/,
  );
});

test('missing scenario, metric, action, or cleanup evidence fails closed', () => {
  const cases = [
    {
      pattern: /missing terminal\/memory scenario/,
      mutate: mode => { mode.memory.scenarios = mode.memory.scenarios.filter(value => value !== 'timeout'); },
    },
    {
      pattern: /long-task p95 metric/,
      mutate: mode => { delete mode.renderer.renderer.longTasks.p95Ms; },
    },
    {
      pattern: /missing action coverage/,
      mutate: mode => { mode.renderer.renderer.actionLatencies = mode.renderer.renderer.actionLatencies.filter(value => value.name !== 'dismissal'); },
    },
    {
      pattern: /terminal cleanup records/,
      mutate: mode => { delete mode.renderer.fixture.postTerminalCleanup.git; },
    },
  ];
  for (const row of cases) {
    const evidence = validEvidence();
    const runRecord = evidence.runs[0];
    row.mutate(runRecord.authority.modes.release);
    runRecord.evidenceSha256 = digestJson(runRecord.authority);
    const result = validateQualificationEvidence(evidence, candidate(), { requiredTier: 'C' });
    assert.equal(result.passed, false);
    assert.match(result.failures.join('\n'), row.pattern);
  }
});

test('covered-source digest changes deterministically when covered bytes change', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'orbit-performance-manifest-'));
  try {
    mkdirSync(path.join(scratch, 'src'), { recursive: true });
    writeFileSync(path.join(scratch, 'src', 'sample.js'), 'export const value = 1;\n');
    const first = computeCoveredSourceManifest({ root: scratch, files: ['src/sample.js'] });
    const repeat = computeCoveredSourceManifest({ root: scratch, files: ['src/sample.js'] });
    assert.equal(first.sourceDigest, repeat.sourceDigest);
    writeFileSync(path.join(scratch, 'src', 'sample.js'), 'export const value = 2;\n');
    const changed = computeCoveredSourceManifest({ root: scratch, files: ['src/sample.js'] });
    assert.notEqual(changed.sourceDigest, first.sourceDigest);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Tier A reuses the static hot-path contract and release wiring without a long run', () => {
  const evidence = runTierA({
    root,
    candidate: candidate(),
    skipHotpath: true,
    fixture: true,
  });
  assert.equal(evidence.passed, true, JSON.stringify(evidence.checks.filter(row => !row.passed), null, 2));
  assert.equal(evidence.checks.some(row => row.name === 'qualification-duration-floors'), true);
  assert.equal(evidence.checks.some(row => row.name === 'release-gate-wiring'), true);
});

test('release verifier rejects missing and truncated evidence before publication', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'orbit-performance-release-gate-'));
  try {
    const missing = spawnSync(process.execPath, [
      path.join(root, 'scripts', 'performance-release-authority-gate.mjs'),
      '--evidence',
      path.join(scratch, 'missing.json'),
    ], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /evidence is missing/);

    const truncatedPath = path.join(scratch, 'truncated.json');
    writeFileSync(truncatedPath, '{"schema":');
    const truncated = spawnSync(process.execPath, [
      path.join(root, 'scripts', 'performance-release-authority-gate.mjs'),
      '--evidence',
      truncatedPath,
    ], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.notEqual(truncated.status, 0);
    assert.match(truncated.stderr, /unreadable or truncated/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('normal unit tests remain separate while Windows release and publication are gated', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.doesNotMatch(pkg.scripts.test, /qualify:release|gate:performance:release/);
  assert.match(pkg.scripts['prepublish:release'], /gate:performance:release/);
  const release = readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  const authorityWorkflow = readFileSync(path.join(root, '.github', 'workflows', 'performance-release-authority.yml'), 'utf8');
  assert.match(release, /performance_run_id/);
  assert.match(release, /performance-release-authority-gate\.mjs/);
  assert.match(release, /--candidate-root/);
  assert.match(release, /full-suite-authority:[\s\S]*actions: write/);
  assert.match(authorityWorkflow, /npm run performance:qualify:release/);
  assert.match(authorityWorkflow, /npm run gate:performance:release/);
  assert.match(authorityWorkflow, /trusted-revalidation:/);
});

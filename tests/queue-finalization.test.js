import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  commitBelongsToPrompt,
  completionLogFailureMessage,
  computeFinalizeRunVerdict,
  computeFinalVerdict,
  deriveCompletionStatus,
  detectGeminiLoopTermination,
  evaluateResultFileTerminalReportEvidence,
  finalizeRun,
  applyRouteAwareCommitGuard,
  isUsableSummary,
  normalizeCompletionReportStatus,
  verifyAuditArtifactForPrompt,
} from '../src/queue-finalization.js';
import { summarizePushStatus } from '../src/completion-log.js';
import { createRepositorySnapshot } from '../src/repository-snapshot.js';
import { deriveCompletionDecision } from '../src/completion-decision.js';
import { EVIDENCE_KEYS, FACT_STATUS } from '../src/completion-fact-ledger.js';

function makeTmpDir() {
  const dir = join(tmpdir(), `orbit-finalization-test-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('Gemini loop detection makes exit-code-zero output non-clean', () => {
  assert.equal(detectGeminiLoopTermination('{"type":"result","status":"success"}'), false);
  assert.equal(
    detectGeminiLoopTermination('{"type":"error","message":"Loop detected, stopping execution"}'),
    true,
  );
});

test('audit prompt requires an existing audit artifact before clean completion', () => {
  const dir = makeTmpDir();
  try {
    const promptContent = `[Orbit] Prompt #1898 — Audit transcript regression
complexity: low

## Goal
Read-only diagnostic. Write full output to: context/audits/audit-1898-transcript.md`;

    const missing = verifyAuditArtifactForPrompt({
      promptContent,
      sessionResult: 'Audit complete. See context/audits/audit-1898-transcript.md',
      projectPath: dir,
    });
    assert.equal(missing.required, true);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.missing, ['context/audits/audit-1898-transcript.md']);

    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-1898-transcript.md'), '# audit\n');

    const present = verifyAuditArtifactForPrompt({
      promptContent,
      sessionResult: 'Audit complete. See context/audits/audit-1898-transcript.md',
      projectPath: dir,
    });
    assert.equal(present.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit placeholder ref resolves to file under assigned prompt number', () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-4734-chat-raw-json.md'), '# audit\n');

    const result = verifyAuditArtifactForPrompt({
      promptContent: `[Orbit] Prompt #4745 — Audit raw JSON
complexity: low

Write into context/audits/audit-XXXX-chat-raw-json.md`,
      sessionResult: 'Completed audit.',
      projectPath: dir,
      promptNumber: '4734',
    });

    assert.equal(result.required, true);
    assert.equal(result.ok, true);
    assert.deepEqual(result.refs, ['context/audits/audit-4734-chat-raw-json.md']);
    assert.deepEqual(result.missing, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit placeholder ref resolves by trailing slug when assigned-number file is missing', () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-8420-viewport-zoom.md'), '# audit\n');

    const result = verifyAuditArtifactForPrompt({
      promptContent: `[Orbit] Prompt #4745 — Audit viewport zoom
complexity: low

Write into context/audits/audit-NEXT-viewport-zoom.md`,
      sessionResult: 'Completed audit.',
      projectPath: dir,
      promptNumber: '4735',
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.refs, ['context/audits/audit-8420-viewport-zoom.md']);
    assert.deepEqual(result.missing, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit placeholder ref fails when no substituted, slug, or session artifact exists', () => {
  const dir = makeTmpDir();
  try {
    const result = verifyAuditArtifactForPrompt({
      promptContent: `[Orbit] Prompt #4745 — Audit missing artifact
complexity: low

Write into context/audits/audit-NNNN-missing-artifact.md`,
      sessionResult: 'Completed audit.',
      projectPath: dir,
      promptNumber: '4745',
    });

    assert.equal(result.required, true);
    assert.equal(result.ok, false);
    assert.deepEqual(result.refs, ['context/audits/audit-NNNN-missing-artifact.md']);
    assert.deepEqual(result.missing, ['context/audits/audit-NNNN-missing-artifact.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit non-placeholder prompt ref still requires exact file even when session reports another artifact', () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-4734-chat-raw-json.md'), '# audit\n');

    const result = verifyAuditArtifactForPrompt({
      promptContent: `[Orbit] Prompt #4745 — Audit exact behavior
complexity: low

Write into context/audits/audit-9999-chat-raw-json.md`,
      sessionResult: 'Completed audit. See context/audits/audit-4734-chat-raw-json.md',
      projectPath: dir,
      promptNumber: '4734',
    });

    assert.equal(result.required, true);
    assert.equal(result.ok, false);
    assert.deepEqual(result.refs, ['context/audits/audit-9999-chat-raw-json.md']);
    assert.deepEqual(result.missing, ['context/audits/audit-9999-chat-raw-json.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit prompt with prose-only Gemini output is not enough', () => {
  const result = verifyAuditArtifactForPrompt({
    promptContent: '[Orbit] Prompt #1896a — Audit missing completion log\ncomplexity: low\n\nRead-only diagnostic. Write full output to: context/audits/',
    sessionResult: 'Here are the findings in prose, but no file path was written.',
    projectPath: makeTmpDir(),
  });
  assert.equal(result.required, true);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['context/audits/*.md']);
});

test('concurrent commit from another prompt does not satisfy this prompt gate', () => {
  const spawnTimeIso = '2026-05-12T00:42:30.000Z';
  assert.equal(commitBelongsToPrompt({
    hashBefore: 'aaa1111',
    hashAfter: 'bbb2222',
    committedAt: '2026-05-12T00:43:01.000Z',
    spawnTimeIso,
    promptNumber: '1896a',
    message: 'docs(orbit): record Apollo Phase 2c completion (#1897)',
  }), false);

  assert.equal(commitBelongsToPrompt({
    hashBefore: 'aaa1111',
    hashAfter: 'bbb2222',
    committedAt: '2026-05-12T00:43:01.000Z',
    spawnTimeIso,
    promptNumber: '1896a',
    message: '[Orbit] Prompt #1896a — Audit missing completion log',
  }), true);
});

test('completion-log append failure is labeled as non-blocking bookkeeping', () => {
  const err = new Error('Refusing to write merge markers to COMPLETION_LOG.archive.md');
  assert.match(completionLogFailureMessage(err), /^Completion-log bookkeeping concern \(non-blocking\):/);
  assert.match(completionLogFailureMessage(err), /merge markers/);
});

test('deriveCompletionStatus fails monitor-killed completed runs when no commit exists', () => {
  assert.equal(
    deriveCompletionStatus({
      status: 'completed',
      hasResolvedCommit: false,
      hasUsableSummary: false,
      killedByMonitor: true,
      expectsCommit: true,
    }),
    'failed',
  );
});

test('safeFinalizeGitPush wording is push-only, not commit creation', () => {
  assert.equal(
    summarizePushStatus({ status: 'pushed', branch: 'master' }),
    'Pushed current branch to origin/master',
  );
  assert.equal(
    summarizePushStatus({ status: 'already_up_to_date', branch: 'master' }),
    'Already up to date with origin/master; nothing to push',
  );
});

test('isUsableSummary rejects sentinels and short text', () => {
  assert.equal(isUsableSummary('N/A'), false);
  assert.equal(isUsableSummary('none'), false);
  assert.equal(isUsableSummary('pending'), false);
  assert.equal(isUsableSummary('short'), false);
  assert.equal(isUsableSummary('Completed the queue finalization summary parsing.'), true);
});

function verdictFixture(overrides = {}) {
  return {
    prompt: {
      number: '2983',
      content: '[Orbit] Prompt #2983 — Fix finalization',
      started_at: '2026-06-03T12:00:00.000Z',
      projectPath: tmpdir(),
      expectsCommit: true,
      ...overrides.prompt,
    },
    result: {
      exitCode: 0,
      signal: null,
      agentSummary: 'Implemented finalization changes.',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Fix finalization',
        files: ['src/queue-finalization.js'],
      }],
      ...overrides.result,
    },
    isCommitReachable: () => true,
    ...overrides.options,
  };
}

function writeResultFile(dir, result) {
  const resultFilePath = join(dir, 'run.result.json');
  writeFileSync(resultFilePath, JSON.stringify(result), 'utf8');
  return resultFilePath;
}

function writePromptLog(dir, content = 'normal prompt output without transport failure\n') {
  const promptLogPath = join(dir, '3062-orbit--q3062.log');
  writeFileSync(promptLogPath, content, 'utf8');
  return promptLogPath;
}

function writeCompletionLog(dir, content) {
  writeFileSync(join(dir, 'COMPLETION_LOG.md'), content, 'utf8');
}

function finalizeCtx(overrides = {}) {
  return {
    slug: 'orbit',
    projectRoot: tmpdir(),
    row: {
      promptNumber: '3062',
      content: '[Orbit] Prompt #3062 — Finalize run wrapper',
      startedAt: '2026-06-04T12:00:00.000Z',
      runner: 'codex',
      model: 'gpt-5',
    },
    isClaimedByOther: () => false,
    isTagOwnerKnown: () => false,
    isCommitReachable: () => true,
    ...overrides,
  };
}

function resultFileFixture(overrides = {}) {
  return {
    schemaVersion: 1,
    exitCode: 0,
    signal: null,
    killedByMonitor: false,
    headBefore: 'aaaa',
    headAfter: 'bbbb',
    commits: [{
      hash: 'abc3062',
      committedAt: '2026-06-04T12:01:00.000Z',
      message: '[Orbit] Prompt #3062 — Finalize run wrapper',
      files: ['src/queue-finalization.js'],
    }],
    agentSummary: 'Built finalizeRun.',
    needsInput: null,
    expectsCommit: true,
    ...overrides,
  };
}

test('computeFinalVerdict fixture cases derive canonical status from result files', async () => {
  const falseComplete = verdictFixture({
    result: { exitCode: 0, agentSummary: 'Implemented finalization changes.', commits: [] },
  });
  assert.deepEqual(
    await computeFinalVerdict(falseComplete),
    {
      status: 'partial',
      attributedCommit: 'none',
      summary: 'Implemented finalization changes.',
      category: 'no_commit',
      reasons: ['expected-commit-missing'],
      missingVisualEvidence: false,
      visualEvidence: null,
    },
  );

  const vanishedPromptInput = verdictFixture({
    result: { exitCode: 0, needsInput: { pending: true } },
  });
  assert.equal((await computeFinalVerdict(vanishedPromptInput)).status, 'completed');
  assert.equal((await computeFinalVerdict(vanishedPromptInput)).category, 'shipped');
  assert.equal((await computeFinalVerdict(vanishedPromptInput)).attributedCommit, 'abc1234');
  assert.deepEqual((await computeFinalVerdict(vanishedPromptInput)).reasons, ['attributed-tag']);

  const templateEchoedSummary = verdictFixture({
    result: {
      agentSummary: 'template/echoed summary',
      commits: [{
        hash: 'def5678',
        committedAt: '2026-06-03T12:02:00.000Z',
        message: '[Orbit] Prompt #2983 — Real shipped summary',
        files: ['src/server.js'],
      }],
    },
  });
  assert.equal((await computeFinalVerdict(templateEchoedSummary)).status, 'completed');
  assert.equal((await computeFinalVerdict(templateEchoedSummary)).summary, '[Orbit] Prompt #2983 — Real shipped summary');

  const prematureFinalize = verdictFixture({
    result: { exitCode: 0, agentSummary: '', commits: [] },
  });
  assert.equal((await computeFinalVerdict(prematureFinalize)).status, 'partial');
  assert.equal((await computeFinalVerdict(prematureFinalize)).attributedCommit, 'none');

  const killedNoCommitCleanExit = verdictFixture({
    result: { exitCode: 0, killedByMonitor: true, agentSummary: '', commits: [] },
  });
  const killedNoCommitVerdict = await computeFinalVerdict(killedNoCommitCleanExit);
  assert.equal(killedNoCommitVerdict.status, 'failed');
  assert.equal(killedNoCommitVerdict.category, 'session_failed');
  assert.equal(killedNoCommitVerdict.summary, 'Session ended unexpectedly - needs re-run');
  assert.deepEqual(killedNoCommitVerdict.reasons, ['expected-commit-missing', 'killed-by-monitor-no-commit']);

  const cleanNoCommitLogDir = makeTmpDir();
  try {
    const cleanLogPath = join(cleanNoCommitLogDir, '2983-orbit--q5804.log');
    writeFileSync(cleanLogPath, 'normal clean output with no transport error\n', 'utf8');
    const cleanNoCommit = verdictFixture({
      result: { exitCode: 0, agentSummary: '', commits: [], promptLogPath: cleanLogPath },
    });
    const cleanNoCommitVerdict = await computeFinalVerdict(cleanNoCommit);
    assert.equal(cleanNoCommitVerdict.status, 'partial');
    assert.equal(cleanNoCommitVerdict.category, 'no_commit');
  } finally {
    rmSync(cleanNoCommitLogDir, { recursive: true, force: true });
  }

  const revokedLogDir = makeTmpDir();
  try {
    const revokedLogPath = join(revokedLogDir, '2983-orbit--q5804.log');
    writeFileSync(revokedLogPath, 'transport ended: token_revoked\n', 'utf8');
    const revokedTokenRun = verdictFixture({
      result: { exitCode: 0, agentSummary: '', commits: [], promptLogPath: revokedLogPath },
    });
    const revokedVerdict = await computeFinalVerdict(revokedTokenRun);
    assert.equal(revokedVerdict.status, 'failed');
    assert.equal(revokedVerdict.category, 'session_failed');
    assert.equal(revokedVerdict.summary, 'Session ended unexpectedly - needs re-run');
    assert.equal(revokedVerdict.reasons.includes('session-failure-signature'), true);
    assert.equal(revokedVerdict.summary.includes('token_revoked'), false);
  } finally {
    rmSync(revokedLogDir, { recursive: true, force: true });
  }

  const crashBannerSuccess = verdictFixture({
    result: { exitCode: 1, agentSummary: 'STATUS: Shipped', commits: [] },
  });
  assert.equal((await computeFinalVerdict(crashBannerSuccess)).status, 'failed');
  assert.equal((await computeFinalVerdict(crashBannerSuccess)).category, 'process_failed');

  const nonzeroButCommitted = verdictFixture({
    result: { exitCode: 1 },
  });
  const nonzeroButCommittedVerdict = await computeFinalVerdict(nonzeroButCommitted);
  assert.equal(nonzeroButCommittedVerdict.status, 'partial');
  assert.equal(nonzeroButCommittedVerdict.category, 'partial');
  assert.equal(nonzeroButCommittedVerdict.attributedCommit, 'abc1234');
  assert.equal(nonzeroButCommittedVerdict.reasons.includes('exit-code-1'), true);

  const noReportMaskingShip = verdictFixture({
    result: { exitCode: 0, agentSummary: '', commits: [{
      hash: 'fedcba9',
      committedAt: '2026-06-03T12:03:00.000Z',
      message: '[Orbit] Prompt #2983 — Ship despite no report',
      files: ['src/finalize-recon.js'],
    }] },
  });
  assert.equal((await computeFinalVerdict(noReportMaskingShip)).status, 'completed');
  assert.equal((await computeFinalVerdict(noReportMaskingShip)).summary, '[Orbit] Prompt #2983 — Ship despite no report');
});

test('computeFinalVerdict flags missing_visual_evidence for UI-changing ship without a visual report', async () => {
  const uiShipNoEvidence = verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Reskin the settings panel' },
    result: {
      exitCode: 0,
      agentSummary: 'Reskinned the settings panel.',
      completionReport: 'STATUS: Shipped\nSUMMARY: Reskinned the settings panel.\nFILES: src/dashboard.html',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Reskin the settings panel',
        files: ['src/dashboard.html'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(uiShipNoEvidence);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.missingVisualEvidence, true);
  assert.equal(verdict.reasons.includes('missing_visual_evidence'), true);
});

test('computeFinalVerdict accepts a UI ship with a concrete visual skip reason', async () => {
  const uiShipWithSkip = verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Reskin the settings panel' },
    result: {
      exitCode: 0,
      completionReport: [
        'STATUS: Shipped',
        'SUMMARY: Reskinned the settings panel.',
        'FILES: src/dashboard.html',
        'VISUAL_CHECK: skipped',
        'VISUAL_NOTES:',
        '- notes: no runnable dev server command in package.json',
      ].join('\n'),
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Reskin the settings panel',
        files: ['src/dashboard.html'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(uiShipWithSkip);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.missingVisualEvidence, false);
  assert.equal(verdict.reasons.includes('missing_visual_evidence'), false);
});

test('computeFinalVerdict accepts configured static UI verification fallback', async () => {
  const uiShipWithStaticFallback = verdictFixture({
    prompt: {
      content: '[Orbit] Prompt #2983 — Reskin the settings panel',
      projectMeta: { settings: { skipLiveVisualVerification: true } },
    },
    result: {
      exitCode: 0,
      completionReport: [
        'STATUS: Shipped',
        'SUMMARY: Reskinned the settings panel.',
        'FILES: src/dashboard.html',
        'VISUAL_CHECK: skipped',
        'VISUAL_NOTES:',
        '- state: project setting skipLiveVisualVerification active',
        '- notes: Static UI verification performed: node --check src/visual-verification.js',
      ].join('\n'),
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Reskin the settings panel',
        files: ['src/dashboard.html'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(uiShipWithStaticFallback);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.missingVisualEvidence, false);
  assert.equal(verdict.reasons.includes('missing_visual_evidence'), false);
});

test('computeFinalVerdict does not burden backend-only ships with visual evidence', async () => {
  const backendShip = verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Fix the queue finalization resolver' },
    result: {
      exitCode: 0,
      completionReport: 'STATUS: Shipped\nSUMMARY: Fixed resolver.\nFILES: src/queue-finalization.js',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Fix the queue finalization resolver',
        files: ['src/queue-finalization.js'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(backendShip);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.missingVisualEvidence, false);
  assert.equal(verdict.visualEvidence, null);
});

// ── #4998 built-bundle freshness ────────────────────────────────────────────
test('computeFinalVerdict withholds SHIPPED when orbit-mobile/src changed without dist', async () => {
  const staleBundleShip = verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Tweak the mobile pipeline card' },
    result: {
      exitCode: 0,
      agentSummary: 'Updated the mobile pipeline card.',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Tweak the mobile pipeline card',
        files: ['orbit-mobile/src/components/Pipeline.tsx'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(staleBundleShip);
  // #7173 re-promotes gate #57. The 2026-08-04 demotion reasoned that the commit
  // is real, which is true and not the question: SHIPPED is a claim about what
  // users can run, and a mobile source change that never reached a bundle is not
  // runnable. The commit stays attributed as evidence; the verdict does not.
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.category, 'needs_rebuild');
  assert.equal(verdict.attributedCommit, 'abc1234');
  assert.equal(verdict.bundleFreshness?.stale, true);
  assert.equal(verdict.bundleFreshness.bundles[0].distDir, 'orbit-mobile/dist');
  assert.ok(verdict.reasons.includes('needs_rebuild'));
});

test('computeFinalVerdict ships normally when the mobile dist bundle was rebuilt', async () => {
  const rebuiltShip = verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Tweak the mobile pipeline card and rebuild' },
    result: {
      exitCode: 0,
      agentSummary: 'Updated the card and rebuilt dist.',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Tweak the mobile pipeline card and rebuild',
        files: ['orbit-mobile/src/components/Pipeline.tsx', 'orbit-mobile/dist/assets/index-Xy.js'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(rebuiltShip);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.category, 'shipped');
  assert.equal(verdict.attributedCommit, 'abc1234');
  assert.equal(verdict.bundleFreshness, undefined);
  assert.equal(verdict.reasons.includes('needs_rebuild'), false);
});

test('computeFinalVerdict does not impose a rebuild requirement on non-mobile ships', async () => {
  const backendShip = verdictFixture({
    result: {
      exitCode: 0,
      agentSummary: 'Backend change only.',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Backend only',
        files: ['src/server.js', 'src/dashboard.html'],
      }],
    },
  });
  const verdict = await computeFinalVerdict(backendShip);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.category, 'shipped');
  assert.equal(verdict.bundleFreshness, undefined);
  assert.equal(verdict.reasons.includes('needs_rebuild'), false);
});

test('computeFinalizeRunVerdict stamps NEEDS_REBUILD (not SHIPPED) for a stale mobile bundle', async () => {
  const dir = makeTmpDir();
  try {
    const result = resultFileFixture({
      commits: [{
        hash: 'abc3062',
        committedAt: '2026-06-04T12:01:00.000Z',
        message: '[Orbit] Prompt #3062 — Tweak the mobile pipeline card',
        files: ['orbit-mobile/src/components/Pipeline.tsx'],
      }],
      agentSummary: 'Updated the mobile pipeline card.',
    });
    const resultFilePath = writeResultFile(dir, result);
    const ctx = finalizeCtx({
      projectRoot: dir,
      row: {
        promptNumber: '3062',
        content: '[Orbit] Prompt #3062 — Tweak the mobile pipeline card',
        startedAt: '2026-06-04T12:00:00.000Z',
        runner: 'codex',
        model: 'gpt-5',
      },
    });
    const computed = await computeFinalizeRunVerdict('3062', resultFilePath, ctx);
    // #7173 — the row reads NEEDS_REBUILD, keeps the real commit as evidence, and
    // carries the one recovery action. It never reads SHIPPED off a stale bundle.
    assert.equal(computed.finalState, 'NEEDS_REBUILD');
    assert.equal(computed.displayStatus, 'partial');
    assert.equal(computed.commit, 'abc3062');
    assert.ok((computed.reasons || []).includes('needs_rebuild'));
    assert.equal(
      computed.terminalReason?.nextStep,
      'Run `npm run build` in orbit-mobile/ and commit orbit-mobile/dist.',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalVerdict prefers completion_report SUMMARY over NOTES and prompt title', async () => {
  const reportSummary = 'Persisted the agent summary into report_summary.';
  const noteText = 'Tests passed; unrelated pre-existing worktree changes remain.';
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Fix Apollo mobile TTS voice' },
    result: {
      exitCode: 0,
      completionReport: [
        '<completion_report>',
        'STATUS: Shipped',
        `SUMMARY: ${reportSummary}`,
        'FILES: src/server.js',
        'COMMIT: abc1234',
        `NOTES: ${noteText}`,
        '</completion_report>',
      ].join('\n'),
      agentSummary: noteText,
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Fix Apollo mobile TTS voice',
        files: ['src/server.js'],
      }],
    },
  }));

  assert.equal(verdict.summary, reportSummary);
  assert.notEqual(verdict.summary, noteText);
  assert.notEqual(verdict.summary, 'Fix Apollo mobile TTS voice');
});

test('computeFinalizeRunVerdict persists completion_report SUMMARY when agentSummary contains NOTES', async () => {
  const dir = makeTmpDir();
  const resultPath = join(dir, '8437.result.json');
  try {
    writeFileSync(resultPath, JSON.stringify({
      queueRowId: 8437,
      promptNumber: '2983',
      exitCode: 0,
      completionReport: [
        '<completion_report>',
        'STATUS: Shipped',
        'SUMMARY: Wrote the report SUMMARY to persisted finalization fields.',
        'FILES: src/server.js',
        'COMMIT: abc1234',
        'NOTES: Tests passed; unrelated worktree changes remain.',
        '</completion_report>',
      ].join('\n'),
      agentSummary: 'Tests passed; unrelated worktree changes remain.',
      commits: [{
        hash: 'abc1234',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — Fix Apollo mobile TTS voice',
        files: ['src/server.js'],
      }],
      expectsCommit: true,
    }), 'utf8');

    const computed = await computeFinalizeRunVerdict(8437, resultPath, {
      row: {
        id: 8437,
        project: 'orbit',
        prompt_number: '2983',
        content: '[Orbit] Prompt #2983 — Fix Apollo mobile TTS voice',
      },
      projectRoot: dir,
      isCommitReachable: () => true,
    });

    assert.equal(computed.summary, 'Wrote the report SUMMARY to persisted finalization fields.');
    assert.equal(computed.normalized.persistence.report_summary, 'Wrote the report SUMMARY to persisted finalization fields.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalVerdict gates shipped verdict on active-branch reachability', async () => {
  const danglingTaggedCommit = verdictFixture({
    result: {
      commits: [{
        hash: 'eecf5a65a555',
        committedAt: '2026-06-03T12:01:00.000Z',
        message: '[Orbit] Prompt #2983 — dangling tagged work',
        files: ['src/queue-finalization.js'],
      }],
    },
    options: { isCommitReachable: () => false },
  });
  const verdict = await computeFinalVerdict(danglingTaggedCommit);
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.attributedCommit, 'none');
  assert.equal(verdict.category, 'no_commit');
  assert.deepEqual(verdict.reasons, ['expected-commit-missing', 'attributed-unreachable']);
});

test('computeFinalVerdict prefers usable COMPLETION_LOG summary over scrollback and commit subject', async () => {
  const dir = makeTmpDir();
  try {
    writeCompletionLog(dir, `| #2983 | ✅ | Use completion log description as the final user summary | abc1234 | 2026-06-03T12:05:00-04:00 |\n`);
    const verdict = await computeFinalVerdict(verdictFixture({
      prompt: { projectPath: dir },
      result: {
        agentSummary: 'worktree is not clean, refusing to complete',
      },
    }));
    assert.equal(verdict.summary, 'Use completion log description as the final user summary');
    assert.equal(verdict.reasons.includes('summary-from-agent-completion-log'), true);
    assert.equal(verdict.reasons.includes('summary-from-commit-message'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalVerdict ignores unusable or malformed COMPLETION_LOG rows and falls back', async () => {
  const unusableDir = makeTmpDir();
  try {
    writeCompletionLog(unusableDir, `| #2983 | ✅ | N/A | abc1234 | 2026-06-03T12:05:00-04:00 |\n| malformed\n`);
    const verdict = await computeFinalVerdict(verdictFixture({
      prompt: { projectPath: unusableDir },
      result: {
        agentSummary: 'PTY scrollback summary remains the fallback.',
      },
    }));
    assert.equal(verdict.summary, 'PTY scrollback summary remains the fallback.');
    assert.equal(verdict.reasons.includes('summary-from-agent-completion-log'), false);
  } finally {
    rmSync(unusableDir, { recursive: true, force: true });
  }

  const absentDir = makeTmpDir();
  try {
    const verdict = await computeFinalVerdict(verdictFixture({
      prompt: { projectPath: absentDir },
      result: {
        agentSummary: '',
      },
    }));
    assert.equal(verdict.summary, '[Orbit] Prompt #2983 — Fix finalization');
    assert.equal(verdict.reasons.includes('summary-from-commit-message'), true);
  } finally {
    rmSync(absentDir, { recursive: true, force: true });
  }
});

test('computeFinalVerdict completes audit prompts with verified artifact and no commit', async () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-2983-finalization.md'), '# audit\n');
    const promptLogPath = join(dir, '2983-orbit--q5804.log');
    writeFileSync(promptLogPath, 'audit completed without transport failure\n', 'utf8');
    const auditNoCommit = verdictFixture({
      prompt: {
        projectPath: dir,
        expectsCommit: false,
        content: `[Orbit] Prompt #2983 — Audit finalization
complexity: low

Read-only diagnostic. Write full output to: context/audits/audit-2983-finalization.md`,
      },
      result: {
        exitCode: 0,
        agentSummary: 'Audit complete. See context/audits/audit-2983-finalization.md',
        commits: [],
        promptLogPath,
      },
    });
    const verdict = await computeFinalVerdict(auditNoCommit);
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.category, 'artifact');
    assert.notEqual(verdict.status, 'failed');
    assert.equal(verdict.attributedCommit, 'none');
    assert.deepEqual(verdict.reasons, ['audit-artifact-verified']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalVerdict #2983 regression does not attribute housekeeping commits on failure', async () => {
  const noCommitFailure = verdictFixture({
    result: {
      exitCode: 1,
      headBefore: 'aaa1111',
      headAfter: 'aaa1111',
      commits: [],
      agentSummary: 'STATUS: Shipped',
    },
  });
  assert.equal((await computeFinalVerdict(noCommitFailure)).status, 'failed');
  assert.equal((await computeFinalVerdict(noCommitFailure)).attributedCommit, 'none');

  const housekeepingOnlyFailure = verdictFixture({
    result: {
      exitCode: 1,
      commits: [{
        hash: 'log9999',
        committedAt: '2026-06-03T12:04:00.000Z',
        message: '[Orbit] Prompt #2983 — Completion log entry',
        files: ['COMPLETION_LOG.md'],
      }],
      agentSummary: 'STATUS: Shipped',
    },
  });
  const verdict = await computeFinalVerdict(housekeepingOnlyFailure);
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.attributedCommit, 'none');
  assert.deepEqual(verdict.reasons, ['bookkeeping-commit-excluded', 'exit-code-1']);
});

test('computeFinalVerdict excludes completion-log-only commits from successful attribution', async () => {
  const logOnlySuccess = verdictFixture({
    result: {
      exitCode: 0,
      commits: [{
        hash: 'log1111',
        committedAt: '2026-06-03T12:04:00.000Z',
        message: '[Orbit] Prompt #2983 — Completion log entry',
        files: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
      }],
      agentSummary: 'Implemented finalization changes.',
    },
  });
  const logOnlyVerdict = await computeFinalVerdict(logOnlySuccess);
  assert.equal(logOnlyVerdict.status, 'partial');
  assert.equal(logOnlyVerdict.attributedCommit, 'none');
  assert.deepEqual(logOnlyVerdict.reasons, ['bookkeeping-commit-excluded', 'expected-commit-missing']);

  const mixedSuccess = verdictFixture({
    result: {
      exitCode: 0,
      commits: [
        {
          hash: 'real222',
          committedAt: '2026-06-03T12:04:00.000Z',
          message: '[Orbit] Prompt #2983 — Fix QA finalization',
          files: ['src/server.js'],
        },
        {
          hash: 'log2222',
          committedAt: '2026-06-03T12:05:00.000Z',
          message: '[Orbit] Prompt #2983 — Completion log entry',
          files: ['COMPLETION_LOG.md'],
        },
      ],
      agentSummary: 'Implemented finalization changes.',
    },
  });
  const mixedVerdict = await computeFinalVerdict(mixedSuccess);
  assert.equal(mixedVerdict.status, 'completed');
  assert.equal(mixedVerdict.attributedCommit, 'real222');
  assert.deepEqual(mixedVerdict.reasons, ['bookkeeping-commit-excluded', 'attributed-tag']);
});

test('computeFinalVerdict excludes artifact-only audit commits from commit-expected ships', async () => {
  const artifactOnly = verdictFixture({
    result: {
      exitCode: 0,
      commits: [{
        hash: 'audit4631',
        committedAt: '2026-06-03T12:04:00.000Z',
        message: '[Orbit] Prompt #2983 — Completion audit stop',
        files: ['context/audits/audit-2983-completion-stop.md'],
      }],
      agentSummary: 'Stopped before implementation due to overlap stop conditions.',
    },
  });
  const verdict = await computeFinalVerdict(artifactOnly);
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.attributedCommit, 'none');
  assert.equal(verdict.category, 'no_commit');
  assert.deepEqual(verdict.reasons, ['artifact-only-commit-excluded', 'expected-commit-missing']);
});

test('computeFinalVerdict accepts a declared read-only audit report commit only under context/audits', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: { promptType: 'audit', expectedOutcome: 'none', expectsCommit: false },
    result: {
      exitCode: 0,
      expectedOutcome: 'none',
      expectsCommit: false,
      commits: [{
        hash: 'audit947', committedAt: '2026-07-10T12:04:00.000Z',
        message: '[Orbit] Prompt #2983 — portal interaction report',
        files: ['context/audits/prompt-947-portal-interaction-audit.md'],
      }],
    },
  }));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'audit947');
  assert.equal(verdict.category, 'artifact');
});

// Projection's existing #4631 fixture in src/completion-projection.test.js covers
// the log side. These cases cover recorded finalization and decision delivery.
test('recorded commits classify implementation before deriving delivery, including the #28 failure shape', async () => {
  for (const scenario of [
    { files: ['context/audits/prompt-28-missing-reference-inputs.md'], shipped: false },
    { files: ['COMPLETION_LOG.md'], shipped: false },
    { files: ['src/feature.js', 'context/audits/report.md'], shipped: true },
    { files: ['context/audits/report.md'], audit: true, shipped: true },
  ]) {
    const commit = { hash: '585d0056', message: '[Orbit] Prompt #28 — recorded work', files: scenario.files };
    const verdict = await computeFinalVerdict(verdictFixture({
      prompt: { number: '28', expectedOutcome: scenario.audit ? 'none' : 'commit',
        promptType: scenario.audit ? 'audit' : 'standard', expectsCommit: !scenario.audit,
        report_status: scenario.shipped ? 'Shipped' : 'Failed' },
      result: { commits: [commit], confirmedCommitHash: commit.hash,
        exitCode: scenario.shipped ? 0 : 1,
        agentSummary: scenario.shipped ? 'Completed the requested work.' : 'Stopped before implementation.' },
      options: { recordedRunCommits: [commit], attributionRecordExpected: true },
    }));
    assert.equal(verdict.attributedCommit, scenario.shipped ? commit.hash : 'none');
    assert.equal(verdict.primaryCommit, scenario.shipped ? commit.hash : null);
    assert.deepEqual(verdict.recordedCommits, [commit]);
    const decision = deriveCompletionDecision({
      row: { expected_outcome: scenario.audit ? 'none' : 'commit',
        report_status: scenario.shipped ? 'Shipped' : 'Failed',
        implementation_completeness: scenario.shipped ? 'complete' : 'none' },
      destination: { pushRequired: true, remoteRef: 'refs/remotes/origin/master' },
      facts: {
        [EVIDENCE_KEYS.IMPLEMENTATION]: { status: verdict.attributedCommit === 'none' ? FACT_STATUS.ABSENT : FACT_STATUS.PRESENT,
          sourceCommit: verdict.attributedCommit === 'none' ? null : verdict.attributedCommit },
        [EVIDENCE_KEYS.INTEGRATION]: { status: FACT_STATUS.PRESENT, sourceCommit: commit.hash },
        [EVIDENCE_KEYS.PUBLICATION]: { status: FACT_STATUS.PRESENT, sourceCommit: commit.hash },
      },
    });
    assert.equal(decision.verdict, scenario.shipped ? 'shipped' : 'failed');
    assert.equal(decision.deliveryStatus, scenario.shipped ? 'shipped' : 'not_shipped');
    assert.equal(decision.deliveryLabel, scenario.shipped ? 'Shipped' : 'Not shipped');
  }
});

test('recorded implementation remains primary when followed by an audit-only commit', async () => {
  const implementation = { hash: 'abc1234', files: ['src/feature.js'] };
  const artifact = { hash: '585d0056', files: ['context/audits/report.md'] };
  const verdict = await computeFinalVerdict(verdictFixture({
    options: { recordedRunCommits: [implementation, artifact] },
    result: { commits: [], confirmedCommitHash: artifact.hash },
  }));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, implementation.hash);
  assert.equal(verdict.primaryCommit, implementation.hash);
  assert.deepEqual(verdict.secondaryCommits, [artifact.hash]);
  assert.deepEqual(verdict.recordedCommits, [implementation, artifact]);
});

test('#5620: an expected-none audit stays shipped when legacy runner evidence says expectsCommit', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: {
      number: '9841',
      content: '[Orbit] Prompt #9841 — AUDIT: completion taxonomy',
      expectedOutcome: 'none',
      metadata: { expectedOutcomeSource: 'inferred' },
      expectsCommit: true,
      report_status: 'Shipped',
      report_summary: 'Audit completed; no changes were needed.',
    },
    result: {
      exitCode: 0,
      // Older result files default this to true. The approved row contract wins.
      expectsCommit: true,
      commits: [{
        hash: 'abc9841', committedAt: '2026-07-20T12:04:00.000Z',
        message: '[Orbit] Prompt #9841 — audit report',
        files: ['COMPLETION_LOG.archive.md'],
      }],
    },
  }));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'abc9841');
  assert.equal(verdict.category, 'shipped');
  assert.equal(verdict.reasons.includes('expected-outcome-mismatch'), false);
});

test('#5620: an expected-none audit with an explicit Failed report remains failed', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: {
      expectedOutcome: 'none',
      metadata: { expectedOutcomeSource: 'inferred' },
      report_status: 'Failed',
      report_summary: 'Audit could not start.',
    },
    result: { exitCode: 0, expectsCommit: true, commits: [] },
  }));
  assert.equal(verdict.status, 'failed');
});

test('computeFinalVerdict keeps a commit-expected code prompt with only an audit report not shipped', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    result: {
      exitCode: 0,
      commits: [{ hash: 'audit-code', committedAt: '2026-07-10T12:04:00.000Z', message: '[Orbit] Prompt #2983 — report', files: ['context/audits/report.md'] }],
    },
  }));
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.attributedCommit, 'none');
});

test('computeFinalVerdict treats an inferred db_change with a reachable owned implementation commit as shipped', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: {
      expectedOutcome: 'db_change',
      metadata: { expectedOutcomeSource: 'inferred' },
    },
    result: {
      exitCode: 0,
      commits: [{ hash: 'inferred-db', committedAt: '2026-07-10T12:04:00.000Z', message: '[Orbit] Prompt #2983 — implement worldgen', files: ['src/worldgen.js'] }],
    },
  }));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'inferred-db');
  assert.equal(verdict.category, 'shipped');
});

test('computeFinalVerdict treats a shipped report as success for an inferred non-commit outcome', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: {
      expectedOutcome: 'db_change',
      metadata: { expectedOutcomeSource: 'inferred' },
      expectsCommit: true,
      report_status: 'Shipped',
      report_summary: 'Generated the requested world successfully.',
    },
    result: { exitCode: 1, commits: [] },
  }));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'none');
  assert.equal(verdict.category, 'shipped');
  assert.match(verdict.reasons.join(','), /inferred-outcome-success-report/);
});

test('computeFinalVerdict does not let a commit satisfy an explicit db_change without DB artifact evidence', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: {
      expectedOutcome: 'db_change',
      metadata: { expectedOutcomeSource: 'explicit' },
    },
    result: {
      exitCode: 0,
      commits: [{ hash: 'explicit-db', committedAt: '2026-07-10T12:04:00.000Z', message: '[Orbit] Prompt #2983 — unrelated code', files: ['src/code.js'] }],
    },
  }));
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.attributedCommit, 'none');
  assert.match(verdict.reasons.join(','), /db-change-artifact-missing/);
});

test('computeFinalVerdict keeps an inferred commit outcome failed without a commit or shipped report', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: { expectedOutcome: 'commit', metadata: { expectedOutcomeSource: 'inferred' } },
    result: { exitCode: 1, commits: [] },
  }));
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.attributedCommit, 'none');
});

test('computeFinalVerdict does not infer read-only audit status from the title', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: { content: '[Orbit] Prompt #2983 — Audit the implementation', expectedOutcome: 'commit' },
    result: {
      exitCode: 0,
      commits: [{ hash: 'title-audit', committedAt: '2026-07-10T12:04:00.000Z', message: '[Orbit] Prompt #2983 — report', files: ['context/audits/report.md'] }],
    },
  }));
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.attributedCommit, 'none');
});

test('computeFinalVerdict does not use the audit-artifact path when an audit also changes implementation', async () => {
  const verdict = await computeFinalVerdict(verdictFixture({
    prompt: { promptType: 'audit', expectedOutcome: 'commit' },
    result: {
      exitCode: 0,
      expectedOutcome: 'commit',
      commits: [{ hash: 'audit-mixed', committedAt: '2026-07-10T12:04:00.000Z', message: '[Orbit] Prompt #2983 — mixed audit', files: ['context/audits/report.md', 'src/fix.js'] }],
    },
  }));
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'audit-mixed');
  assert.equal(verdict.category, 'shipped');
});

test('computeFinalVerdict accepts matching expected file_write artifact commit', async () => {
  const fileWrite = verdictFixture({
    prompt: {
      expectsCommit: false,
      expectedOutcome: 'file_write',
      outcomePaths: ['context/audits/audit-2983-completion-stop.md'],
    },
    result: {
      exitCode: 0,
      expectedOutcome: 'file_write',
      outcomePaths: ['context/audits/audit-2983-completion-stop.md'],
      commits: [{
        hash: 'audit2983',
        committedAt: '2026-06-03T12:04:00.000Z',
        message: '[Orbit] Prompt #2983 — Completion audit artifact',
        files: ['context/audits/audit-2983-completion-stop.md'],
      }],
      agentSummary: 'Wrote the requested audit artifact.',
    },
  });
  const verdict = await computeFinalVerdict(fileWrite);
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'audit2983');
  assert.equal(verdict.category, 'artifact');
  assert.deepEqual(verdict.reasons, ['attributed-tag']);
});

test('computeFinalVerdict excludes orbit-auto bookkeeping commits from ship attribution', async () => {
  const bookkeepingOnly = verdictFixture({
    result: {
      exitCode: 0,
      commits: [{
        hash: 'auto9999',
        committedAt: '2026-06-03T12:04:00.000Z',
        message: '[orbit-auto] chore: completion_log for prompt #2983 [vercel skip]',
        files: ['COMPLETION_LOG.md'],
      }],
      agentSummary: 'Implemented finalization changes.',
    },
  });
  const verdict = await computeFinalVerdict(bookkeepingOnly);
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.attributedCommit, 'none');
  assert.equal(verdict.category, 'no_commit');
  assert.deepEqual(verdict.reasons, ['bookkeeping-commit-excluded', 'expected-commit-missing']);
});

test('computeFinalizeRunVerdict returns completed for exit 0 with attributed commit', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.source, 'result-file');
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.commit, 'abc3062');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict completes audit result with no commit when expectsCommit is false', async () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-3062-finalize.md'), '# audit\n');
    const promptLogPath = writePromptLog(dir);
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      commits: [],
      agentSummary: 'Audit complete. See context/audits/audit-3062-finalize.md',
      expectsCommit: false,
      promptLogPath,
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx({
      projectRoot: dir,
      row: {
        promptNumber: '3062',
        content: `[Orbit] Prompt #3062 — Audit finalization
complexity: low

Read-only diagnostic. Write full output to: context/audits/audit-3062-finalize.md`,
        startedAt: '2026-06-04T12:00:00.000Z',
      },
    }));
    assert.equal(verdict.source, 'result-file');
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.commit, 'none');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('q8302-shaped result-file success becomes completed with diagnostic nonzero exit', async () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-4602-registry-reconciliation.md'), '# audit\n');
    writeFileSync(join(dir, 'COMPLETION_LOG.archive.md'), '## PROMPT #4643\n');
    const completionReport = `<completion_report>
STATUS: Shipped
SUMMARY: Completed the read-only feature registry reconciliation audit.
FILES: context/audits/audit-4602-registry-reconciliation.md, COMPLETION_LOG.archive.md
COMMIT: 24505915
NOTES: Completion archive committed separately as dd59aa34.
</completion_report>`;
    const verdict = await computeFinalVerdict({
      prompt: {
        number: '4643',
        queueRowId: 8302,
        projectPath: dir,
        expectedOutcome: 'commit',
        expectsCommit: true,
        content: '[Orbit] Prompt #4643 - Registry reconciliation audit',
      },
      result: {
        queueRowId: 8302,
        promptNumber: '4643',
        exitCode: 1,
        expectsCommit: false,
        needsInput: { pending: false, question: null },
        completionReport,
        commits: [
          { hash: '24505915634152fe56dbf6dffab88c3e0ca85e0a', message: '[Orbit] Prompt #4643 - registry reconciliation audit' },
          { hash: 'dd59aa34fd2df6d1a54efbf013f3235a12c6a815', message: '[Orbit] Prompt #4643 - completion archive entry' },
        ],
      },
      isCommitReachable: () => true,
    });

    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.category, 'artifact');
    assert.equal(verdict.attributedCommit, 'none');
    assert.ok(verdict.reasons.includes('diagnostic-exit-code-1'));
    assert.ok(verdict.reasons.includes('terminal-report-artifact-verified'));
    assert.doesNotMatch(verdict.summary, /no live agent process|no commit landed/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completion report success statuses normalize consistently', () => {
  assert.equal(normalizeCompletionReportStatus('Shipped'), 'completed');
  assert.equal(normalizeCompletionReportStatus('Completed'), 'completed');
  assert.equal(normalizeCompletionReportStatus('✅ Shipped'), 'completed');
  assert.equal(normalizeCompletionReportStatus('[Shipped | Partial | Failed]'), null);
});

test('an attributed commit does not upgrade Partial or Failed completion reports to completed', async () => {
  const commit = {
    hash: 'abcdef1234567890abcdef1234567890abcdef12',
    message: '[Orbit] Prompt #5103 — preserve terminal report status',
    files: ['src/server.js'],
  };

  for (const [reportedStatus, expectedStatus, reason] of [
    ['Partial', 'partial', 'agent-reported-partial'],
    ['Failed', 'failed', 'agent-reported-failed'],
  ]) {
    const completionReport = `<completion_report>
STATUS: ${reportedStatus}
SUMMARY: The agent explicitly reported ${reportedStatus}.
FILES: src/server.js
COMMIT: ${commit.hash}
NOTES: none
TOKENS: unknown
</completion_report>`;
    const verdict = await computeFinalVerdict({
      prompt: {
        number: '5103',
        queueRowId: 9010,
        expectedOutcome: 'commit',
        expectsCommit: true,
        content: '[Orbit] Prompt #5103 — preserve terminal report status',
      },
      result: {
        queueRowId: 9010,
        promptNumber: '5103',
        exitCode: 0,
        expectsCommit: true,
        completionReport,
        commits: [commit],
      },
      isCommitReachable: () => true,
    });

    assert.equal(verdict.status, expectedStatus);
    assert.equal(verdict.attributedCommit, commit.hash);
    assert.ok(verdict.reasons.includes(reason));
  }
});

test('removed isolated worktree snapshot cannot overwrite a recorded Partial report', async () => {
  const dir = makeTmpDir();
  try {
    const isolatedRoot = join(dir, 'run-q1174');
    const canonicalRoot = join(dir, 'Store');
    const snapshotsDir = join(dir, 'snapshots');
    mkdirSync(isolatedRoot, { recursive: true });
    mkdirSync(canonicalRoot, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: isolatedRoot });
    execFileSync('git', ['init', '-q'], { cwd: canonicalRoot });
    const snapshot = await createRepositorySnapshot({
      repositoryRoot: isolatedRoot,
      snapshotsDir,
      rootQueueRowId: 1174,
      authoritativePromptNumber: '243a',
    });
    rmSync(isolatedRoot, { recursive: true, force: true });
    const commit = {
      hash: '4e08e31ec8a2424942998b4ad8abb5f7f2fc5c75',
      message: '[Orbit] Prompt #243a — finish Store import recovery',
      files: ['src/import-recovery.js'],
    };
    const verdict = await computeFinalVerdict({
      prompt: {
        number: '243a',
        queueRowId: 1174,
        projectPath: canonicalRoot,
        repositorySnapshotsDir: snapshotsDir,
        initialSnapshotId: snapshot.snapshotId,
        expectedOutcome: 'commit',
        expectsCommit: true,
        content: '[Orbit] Prompt #243a — finish Store import recovery',
        metadata: {
          worktreeRunIsolation: {
            worktreePath: isolatedRoot,
            runBranch: 'run/q1174',
            baselineCommit: '8343269000000000000000000000000000000000',
          },
        },
      },
      result: {
        queueRowId: 1174,
        promptNumber: '243a',
        exitCode: 0,
        expectsCommit: true,
        completionReport: [
          '<completion_report>',
          'STATUS: Partial',
          'SUMMARY: Store work shipped; upstream Foundation and Reach changes remain.',
          'FILES: src/import-recovery.js',
          `COMMIT: ${commit.hash}`,
          'NOTES: Foundation PR #3 and Reach PR #10 remain unmerged.',
          '</completion_report>',
        ].join('\n'),
        commits: [],
      },
      recordedRunCommits: [commit],
      isCommitReachable: () => false,
      findPatchEquivalent: async () => null,
    });

    assert.equal(verdict.status, 'partial');
    assert.equal(verdict.category, 'no_commit');
    assert.equal(verdict.attributedCommit, 'none');
    assert.equal(verdict.repositoryOwnership?.outcome, 'SNAPSHOT_CORRUPT');
    assert.ok(verdict.reasons.includes('SNAPSHOT_CAPTURE_FAILED_ADVISORY'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot failure still blocks a run without an agent report or recorded commit evidence', async () => {
  const dir = makeTmpDir();
  try {
    const verdict = await computeFinalVerdict({
      prompt: {
        number: '243a',
        queueRowId: 1174,
        projectPath: dir,
        repositorySnapshotsDir: dir,
        initialSnapshotId: 'missing-snapshot',
        expectedOutcome: 'commit',
        expectsCommit: true,
        content: '[Orbit] Prompt #243a — finish Store import recovery',
      },
      result: {
        queueRowId: 1174,
        promptNumber: '243a',
        exitCode: 0,
        expectsCommit: true,
        commits: [],
      },
      recordedRunCommits: [],
      isCommitReachable: () => false,
    });

    assert.equal(verdict.status, 'failed');
    assert.equal(verdict.category, 'overlap_blocked');
    assert.equal(verdict.reasons.includes('SNAPSHOT_CAPTURE_FAILED_ADVISORY'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result-file expectsCommit false overrides queue commit metadata only with terminal report and artifact', async () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'context', 'audits'), { recursive: true });
    writeFileSync(join(dir, 'context', 'audits', 'audit-4643-result.md'), '# audit\n');
    const goodReport = `<completion_report>
STATUS: Completed
SUMMARY: Wrote the audit artifact.
FILES: context/audits/audit-4643-result.md
COMMIT: none
NOTES: none
</completion_report>`;
    const good = evaluateResultFileTerminalReportEvidence({
      result: { queueRowId: 8302, promptNumber: '4643', expectsCommit: false, completionReport: goodReport },
      prompt: { queueRowId: 8302, promptNumber: '4643', content: '[Orbit] Prompt #4643 - Audit', expectedOutcome: 'commit' },
      projectPath: dir,
      queueRowId: 8302,
      promptNumber: '4643',
    });
    assert.equal(good.ok, true);

    const missingArtifact = evaluateResultFileTerminalReportEvidence({
      result: { queueRowId: 8302, promptNumber: '4643', expectsCommit: false, completionReport: goodReport.replace('audit-4643-result.md', 'missing.md') },
      prompt: { queueRowId: 8302, promptNumber: '4643', content: '[Orbit] Prompt #4643 - Audit', expectedOutcome: 'commit' },
      projectPath: dir,
      queueRowId: 8302,
      promptNumber: '4643',
    });
    assert.equal(missingArtifact.ok, false);

    const template = evaluateResultFileTerminalReportEvidence({
      result: {
        queueRowId: 8302,
        promptNumber: '4643',
        completionReport: `<completion_report>
STATUS: [Shipped | Partial | Failed]
SUMMARY: Implement feature X and fix bug Y.
FILES: src/components/Button.jsx, src/utils/helpers.js
COMMIT: 8a4b2c1d
NOTES: none
</completion_report>`,
      },
      prompt: { queueRowId: 8302, promptNumber: '4643', content: '[Orbit] Prompt #4643 - Audit' },
      projectPath: dir,
      queueRowId: 8302,
      promptNumber: '4643',
    });
    assert.equal(template.ok, false);
    assert.equal(template.reason, 'template-report');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict returns failed for nonzero exit without commit', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      exitCode: 1,
      commits: [],
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.status, 'failed');
    assert.equal(verdict.commit, 'none');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict uses run-window commits when result file missed commits', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      commits: [],
      agentSummary: 'Implemented finalization changes.',
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx({
      runWindowCommits: [{
        hash: 'win3062',
        committedAt: '2026-06-04T12:02:00.000Z',
        message: '[Orbit] Prompt #3062 — Finalize run wrapper',
        files: ['src/server.js'],
      }],
    }));
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.commit, 'win3062');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict preserves applied work as partial when a monitor killed the run', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      exitCode: 1,
      killedByMonitor: true,
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.status, 'partial');
    assert.equal(verdict.commit, 'abc3062');
    assert.equal(verdict.verdict.category, 'killed_by_monitor');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict returns completed when needsInput is stale and a commit exists', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      needsInput: { question: 'Which branch should this use?' },
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.verdict.category, 'shipped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict degrades to legacy when result file is missing', async () => {
  const verdict = await computeFinalizeRunVerdict(
    3062,
    join(tmpdir(), `missing-${randomUUID()}.result.json`),
    finalizeCtx(),
  );
  assert.deepEqual(verdict, { source: 'legacy', verdict: null });
});

test('computeFinalizeRunVerdict derives summary from attributed commit message when agentSummary is absent', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      agentSummary: null,
      commits: [{
        hash: 'def3062',
        committedAt: '2026-06-04T12:01:00.000Z',
        message: '[Orbit] Prompt #3062 — Commit-derived summary',
        files: ['src/queue-finalization.js'],
      }],
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.summary, '[Orbit] Prompt #3062 — Commit-derived summary');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result-file git truth ships without completion report or changed-file markers', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      completionReport: null,
      agentSummary: null,
      commits: [
        {
          hash: 'work3062',
          committedAt: '2026-06-04T12:01:00.000Z',
          message: '[Orbit] Prompt #3062 — implementation from git truth',
        },
        {
          hash: 'log3062',
          committedAt: '2026-06-04T12:02:00.000Z',
          message: 'chore: completion log for prompt #3062 [orbit-auto]',
        },
      ],
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.finalState, 'SHIPPED');
    assert.equal(verdict.commit, 'work3062');
    assert.equal(verdict.normalized.persistence.reported_commit_hash, 'work3062');
    assert.equal(verdict.summary, '[Orbit] Prompt #3062 — implementation from git truth');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result-file git truth prefers a matching prompt tag over a newer untagged commit', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      completionReport: null,
      agentSummary: null,
      commits: [
        { hash: 'tag3062', committedAt: '2026-06-04T12:01:00.000Z', message: '[Orbit] Prompt #3062 — owned work' },
        { hash: 'newest01', committedAt: '2026-06-04T12:02:00.000Z', message: 'Implement adjacent cleanup' },
      ],
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx());
    assert.equal(verdict.commit, 'tag3062');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result-file git truth accepts the newest reachable untagged substantive commit', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      completionReport: null,
      agentSummary: null,
      commits: [
        { hash: 'reachable1', committedAt: '2026-06-04T12:01:00.000Z', message: 'Implement finalization fallback' },
        { hash: 'dangling02', committedAt: '2026-06-04T12:02:00.000Z', message: 'Implement unreachable follow-up' },
      ],
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx({
      isCommitReachable: hash => hash === 'reachable1',
    }));
    assert.equal(verdict.commit, 'reachable1');
    assert.equal(verdict.finalState, 'SHIPPED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result-file commit reachable from headAfter can ship when current HEAD cannot reach it', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      headAfter: 'bbbb',
      completionReport: null,
      agentSummary: null,
      commits: [{ hash: 'branch3062', committedAt: '2026-06-04T12:01:00.000Z', message: '[Orbit] Prompt #3062 — branch work' }],
    }));
    const verdict = await computeFinalizeRunVerdict(3062, resultFilePath, finalizeCtx({
      isCommitReachable: (_hash, ref) => ref === 'bbbb',
    }));
    assert.equal(verdict.commit, 'branch3062');
    assert.equal(verdict.finalState, 'SHIPPED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result-file git truth does not ship chore-only or non-zero runs', async () => {
  const dir = makeTmpDir();
  try {
    const promptLogPath = writePromptLog(dir);
    const chorePath = writeResultFile(dir, resultFileFixture({
      completionReport: null,
      agentSummary: null,
      promptLogPath,
      commits: [{ hash: 'chore3062', committedAt: '2026-06-04T12:01:00.000Z', message: 'chore: refresh metadata' }],
    }));
    const choreVerdict = await computeFinalizeRunVerdict(3062, chorePath, finalizeCtx());
    assert.equal(choreVerdict.status, 'partial');
    assert.equal(choreVerdict.commit, 'none');

    const failedPath = writeResultFile(dir, resultFileFixture({
      exitCode: 1,
      completionReport: null,
      agentSummary: null,
      commits: [{ hash: 'work3062', committedAt: '2026-06-04T12:01:00.000Z', message: '[Orbit] Prompt #3062 — incomplete work' }],
    }));
    const failedVerdict = await computeFinalizeRunVerdict(3062, failedPath, finalizeCtx());
    assert.equal(failedVerdict.status, 'partial');
    assert.notEqual(failedVerdict.finalState, 'SHIPPED');

    const noCommitPath = writeResultFile(dir, resultFileFixture({ exitCode: 1, commits: [], promptLogPath }));
    const noCommitVerdict = await computeFinalizeRunVerdict(3062, noCommitPath, finalizeCtx());
    assert.equal(noCommitVerdict.status, 'failed');
    assert.equal(noCommitVerdict.commit, 'none');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route-aware commit guard preserves API executor success without a commit', () => {
  const status = applyRouteAwareCommitGuard({
    status: 'completed',
    commitConfirmed: false,
    expectsCommit: true,
    label: 'api-executor',
  });
  assert.equal(status, 'completed');
});

test('route-aware commit guard still fails PTY completions that expect a missing commit', () => {
  const status = applyRouteAwareCommitGuard({
    status: 'completed',
    commitConfirmed: false,
    expectsCommit: true,
    label: 'pty-finalize',
  });
  assert.equal(status, 'failed');
});

test('route-aware commit guard keeps PTY completions with verified commits completed', () => {
  const status = applyRouteAwareCommitGuard({
    status: 'completed',
    commitConfirmed: true,
    expectsCommit: true,
    label: 'pty-finalize',
  });
  assert.equal(status, 'completed');
});

test('computeFinalizeRunVerdict completes API-mode success with no commit when commitless evidence is present', async () => {
  const dir = makeTmpDir();
  try {
    const promptLogPath = writePromptLog(dir);
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      queueRowId: 4830,
      promptNumber: '4830',
      commits: [],
      expectsCommit: false,
      agentSummary: 'API executor completed successfully.',
      promptLogPath,
    }));
    const verdict = await computeFinalizeRunVerdict(4830, resultFilePath, finalizeCtx({
      projectRoot: dir,
      row: {
        id: 4830,
        promptNumber: '4830',
        content: '[Orbit] Prompt #4830 — API executor route',
        startedAt: '2026-07-08T12:00:00.000Z',
        expectedOutcome: 'none',
      },
    }));
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.commit, 'none');
    assert.equal(verdict.verdict.category, 'artifact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFinalizeRunVerdict completes artifact-free onboarding embed success with no commit', async () => {
  const dir = makeTmpDir();
  try {
    const promptLogPath = writePromptLog(dir);
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      queueRowId: 4831,
      promptNumber: '4830',
      commits: [],
      expectsCommit: false,
      agentSummary: 'Onboarding embed action completed successfully.',
      promptLogPath,
    }));
    const verdict = await computeFinalizeRunVerdict(4831, resultFilePath, finalizeCtx({
      projectRoot: dir,
      row: {
        id: 4831,
        promptNumber: '4830',
        content: JSON.stringify({ project: 'qubic', onboardingAction: 'embed-app' }),
        startedAt: '2026-07-08T12:00:00.000Z',
        expectedOutcome: 'none',
      },
    }));
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.commit, 'none');
    assert.equal(verdict.verdict.category, 'artifact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun records canonical evidence even when Markdown already contains the row', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    let appendCalls = 0;
    const messages = [];
    const result = await finalizeRun(3062, resultFilePath, finalizeCtx({
      completionLogEntries: [
        { number: '3062', queueRowId: '3062', commit: 'newer-duplicate' },
        { promptNumber: '3062', queueRowId: '3062', commit: 'oldest-authoritative' },
      ],
      log: (message) => messages.push(message),
      recordCompletionEvidence: () => {
        appendCalls++;
        return { alreadyPresent: true, appendSatisfied: true, status: 'completed' };
      },
    }));
    assert.equal(result.source, 'result-file');
    assert.equal(result.status, 'completed');
    assert.equal(result.skipped, false);
    assert.equal(result.appendSatisfied, true);
    assert.equal(appendCalls, 1);
    assert.equal(messages.some(message => /already finalized.*skipping/i.test(message)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun writes a clean result through the injected completion writer', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    const calls = [];
    const pushCalls = [];
    const result = await finalizeRun(3062, resultFilePath, finalizeCtx({
      appendCompletionEntry: (...args) => {
        calls.push(args);
        return true;
      },
      sendPush: async (...args) => { pushCalls.push(args); },
    }));
    assert.equal(result.source, 'result-file');
    assert.equal(result.status, 'completed');
    assert.equal(result.commit, 'abc3062');
    assert.equal(calls.length, 1);
    assert.deepEqual(pushCalls, [[
      'prompt_completed',
      {
        version: 1,
        category: 'prompt_completed',
        title: 'Prompt shipped',
        body: 'Prompt #3062 in orbit shipped successfully.',
        url: '/mobile/#pipeline',
        tag: 'orbit-prompt-completed-3062',
        data: { project: 'orbit', promptId: '3062' },
      },
    ]]);
    assert.deepEqual(calls[0], [
      'orbit',
      '[Orbit] Prompt #3062 — Finalize run wrapper',
      'completed',
      'Built finalizeRun.',
      'codex',
      'gpt-5',
      3062,
      {
        promptNumber: '3062',
        commitHash: 'abc3062',
        commitConfirmed: true,
        remoteConfirmation: null,
        remoteConfirmed: false,
        completionLogClaimed: false,
        reasons: ['attributed-tag'],
        terminalReason: {
          state: 'SHIPPED',
          headline: 'Shipped · abc3062',
          evidence: {
            commit: 'abc3062',
            shortHash: 'abc3062',
            subject: null,
            source: 'finalize-run-verdict',
            exitCode: 0,
            signal: null,
            processEvidenceSource: 'result-file',
            attribution: {
              source: 'inferred',
              primaryCommit: 'abc3062',
              secondaryCommits: [],
              commits: [],
              primaryPolicy: 'legacy-heuristic',
              runToken: null,
              launchAttemptId: null,
              branch: null,
              baselineCommit: null,
              bug: null,
            },
          },
        },
        finalState: 'SHIPPED',
        expectedOutcome: null,
        launchAttemptId: null,
        category: 'shipped',
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun projects the settled Partial row when the result file inferred Shipped', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    const calls = [];
    const reason = { state: 'PARTIAL', headline: 'The published work retains the agent-reported Partial verdict', evidence: {} };
    const base = finalizeCtx();
    const result = await finalizeRun(3062, resultFilePath, finalizeCtx({
      row: {
        ...base.row,
        status: 'partial',
        verdict: 'partial',
        commit_verified_hash: 'abc3062',
        terminal_reason: JSON.stringify(reason),
      },
      appendCompletionEntry: (...args) => { calls.push(args); return true; },
    }));
    assert.equal(result.status, 'partial');
    assert.equal(calls[0][2], 'partial');
    assert.deepEqual(calls[0][7].terminalReason, reason);
    assert.equal(calls[0][7].category, 'partial');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#6483 finalizeRun passes configured workspace ownership to settlement cleanup', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    const projectConfig = {
      path: dir,
      gitPublish: { branch: 'main' },
      settings: { worktree: { canonicalBranch: 'main', workspaceBranch: 'orbit/workspace' } },
    };
    const calls = [];
    const result = await finalizeRun(3062, resultFilePath, finalizeCtx({
      projectRoot: dir,
      projectConfig,
      appendCompletionEntry: () => true,
      sendPush: async () => {},
      cleanSettledIndex: async options => {
        calls.push(options);
        return { ok: true, skipped: true, reason: 'configured-workspace-operator-owned' };
      },
    }));

    assert.equal(result.status, 'completed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].projectRoot, dir);
    assert.equal(calls[0].projectConfig, projectConfig);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun reports skipped when completion log append fails', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    const messages = [];
    const result = await finalizeRun(3062, resultFilePath, finalizeCtx({
      log: (message) => messages.push(message),
      appendCompletionEntry: () => false,
    }));
    assert.equal(result.source, 'result-file');
    assert.equal(result.status, 'completed');
    assert.equal(result.commit, 'abc3062');
    assert.equal(result.skipped, true);
    assert.equal(result.appendFailed, true);
    assert.equal(messages.at(-1), '[finalizeRun] append failed row=3062 status=completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun auto-validates a real commit as validated', async () => {
  const dir = makeTmpDir();
  try {
    const resultFilePath = writeResultFile(dir, resultFileFixture());
    const validationCalls = [];
    await finalizeRun(3062, resultFilePath, finalizeCtx({
      appendCompletionEntry: () => true,
      saveAutoValidation: (...args) => validationCalls.push(args),
      isCompletionLogOnlyCommit: () => false,
    }));
    assert.deepEqual(validationCalls, [[
      'orbit',
      3062,
      '3062',
      1,
      'auto',
      'real code commit detected',
    ]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun auto-validates a completion-log-only commit as no real commit', async () => {
  const dir = makeTmpDir();
  try {
    const promptLogPath = writePromptLog(dir);
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      commits: [{
        hash: 'log3062',
        committedAt: '2026-06-04T12:01:00.000Z',
        message: '[Orbit] Prompt #3062 — Completion log entry',
        files: ['COMPLETION_LOG.md'],
      }],
      promptLogPath,
    }));
    const validationCalls = [];
    await finalizeRun(3062, resultFilePath, finalizeCtx({
      row: {
        promptNumber: '3062',
        content: '[Orbit] Prompt #3062 — Finalize run wrapper',
        startedAt: '2026-06-04T12:00:00.000Z',
        runner: 'codex',
        model: 'gpt-5',
      },
      appendCompletionEntry: () => true,
      saveAutoValidation: (...args) => validationCalls.push(args),
      runWindowCommits: [],
    }));
    assert.deepEqual(validationCalls, [[
      'orbit',
      3062,
      '3062',
      -1,
      'auto',
      'no commit found',
    ]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun auto-validates no commit as ghost ship', async () => {
  const dir = makeTmpDir();
  try {
    const promptLogPath = writePromptLog(dir);
    const resultFilePath = writeResultFile(dir, resultFileFixture({
      headBefore: 'aaaa',
      headAfter: 'aaaa',
      commits: [],
      agentSummary: 'No commit produced.',
      promptLogPath,
    }));
    const validationCalls = [];
    await finalizeRun(3062, resultFilePath, finalizeCtx({
      appendCompletionEntry: () => true,
      saveAutoValidation: (...args) => validationCalls.push(args),
      isCompletionLogOnlyCommit: () => false,
    }));
    assert.deepEqual(validationCalls, [[
      'orbit',
      3062,
      '3062',
      -1,
      'auto',
      'no commit found',
    ]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeRun returns legacy and does not write when result file is missing', async () => {
  let appendCalls = 0;
  const result = await finalizeRun(
    3062,
    join(tmpdir(), `missing-${randomUUID()}.result.json`),
    finalizeCtx({ appendCompletionEntry: () => { appendCalls++; } }),
  );
  assert.deepEqual(result, { source: 'legacy' });
  assert.equal(appendCalls, 0);
});

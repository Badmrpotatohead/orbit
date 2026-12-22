import test from 'node:test';
import assert from 'node:assert/strict';

import { lintPromptReviewStructure, performQueuedPromptReview, promptReviewTierForComplexity, recordPromptReviewAudit, resolvePromptReviewPolicy, resolveRetryReviewDispatch } from './prompt-review-flow.js';

const VALID_PROMPT = 'Fix prompt body\n\n## Verification\nRun tests.\n\n## FAILURE CONDITIONS\n- Tests fail.';

test('included review never invokes fallback after provider failure', async () => {
  let attempts = 0;
  await performQueuedPromptReview({
    promptId: 1, project: 'orbit', promptContent: VALID_PROMPT,
    callGeminiReview: async () => { attempts++; throw new Error('unavailable'); },
    callReviewFallback: async () => assert.fail('A second included invocation is forbidden'),
    queueUpdateStatus() {}, updatePromptReview() {},
  });
  assert.equal(attempts, 1);
});

test('review cannot attach its result after an edit that keeps the same queue status', async () => {
  await performQueuedPromptReview({
    promptId: 1, project: 'orbit', promptContent: VALID_PROMPT,
    getQueueEntry: () => ({ status: 'pending_review', content: VALID_PROMPT + '\nAn edit' }),
    callGeminiReview: async () => ({ verdict: 'READY', fullText: 'Original revision review' }),
    queueUpdateStatus: () => assert.fail('Must not move the edited prompt'),
    updatePromptReview: () => assert.fail('Must not attach evidence to another revision'),
  });
});

test('lintPromptReviewStructure checks only Verification and FAILURE CONDITIONS headings', () => {
  assert.deepEqual(lintPromptReviewStructure('## Verification\nRun tests.\n\n## FAILURE CONDITIONS\n- Test fails.'), {
    hasVerificationSection: true,
    hasFailureConditionsSection: true,
    missingFailureConditionsEscalated: false,
  });
  assert.deepEqual(lintPromptReviewStructure('Verification is mentioned but not a section.'), {
    hasVerificationSection: false,
    hasFailureConditionsSection: false,
    missingFailureConditionsEscalated: true,
  });
});

test('performQueuedPromptReview surfaces a missing FAILURE CONDITIONS heading as an advisory finding, not a verdict override', async () => {
  const calls = [];
  await performQueuedPromptReview({
    promptId: 5841,
    promptContent: '## Verification\nRun tests.',
    project: 'orbit',
    callGeminiReview: async () => ({ verdict: 'READY', findings: [], patches: [], fullText: 'No issues found.' }),
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  // Demoted 2026-08-05: the review's own verdict stands; the lint is a finding.
  assert.equal(calls[0][2], 'READY');
  const payload = JSON.parse(calls[0][3]);
  assert.equal(payload.findings.length, 1);
  assert.equal(payload.findings[0].source, 'structural-lint');
  assert.deepEqual(payload.structuralLint, {
    hasVerificationSection: true,
    hasFailureConditionsSection: false,
    missingFailureConditionsEscalated: true,
  });
});

test('performQueuedPromptReview promotes reviewed prompts to pending_approval', async () => {
  const calls = [];
  let reviewOptions;

  const result = await performQueuedPromptReview({
    promptId: 42,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    promptNumber: '1973',
    reviewCfg: { model: 'gemini-3.1-flash-lite' },
    callGeminiReview: async (_content, _cfg, opts) => {
      reviewOptions = opts;
      return { verdict: 'READY', fullText: 'Looks good.' };
    },
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
    broadcastDeployEvent: evt => calls.push(['event', evt.type, evt.id || null, evt.promptNumber || null]),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(reviewOptions, {
    project: 'orbit',
    sessionId: 'orbit--q42',
    isDeepReview: false,
    timeoutMs: 150_000,
  });
  assert.deepEqual(calls, [
    ['review', 42, 'READY', 'Looks good.'],
    ['status', 42, 'pending_approval'],
    ['event', 'queue-updated', null, null],
    ['event', 'queue:approval', 42, '1973'],
  ]);
});

test('performQueuedPromptReview keeps prompts in pending_approval when review fails', async () => {
  const calls = [];

  const result = await performQueuedPromptReview({
    promptId: 7,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    callGeminiReview: async () => { throw new Error('review timeout'); },
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
    broadcastDeployEvent: evt => calls.push(['event', evt.type, evt.id || null]),
  });

  assert.equal(result.ok, false);
  assert.equal(calls[0][0], 'review');
  assert.equal(calls[0][2], 'REVIEW_UNAVAILABLE');
  assert.equal(JSON.parse(calls[0][3]).fullText, 'Review service temporarily unavailable. Your prompt is safe. Retry the review.');
  assert.equal(JSON.parse(calls[0][3]).recoveryAction, 'retry');
  assert.equal(JSON.parse(calls[0][3]).retryable, true);
  assert.deepEqual(calls.slice(1), [
    ['status', 7, 'pending_approval'],
    ['event', 'queue-updated', null],
    ['event', 'queue:approval', 7],
  ]);
});

test('performQueuedPromptReview skips stale result when prompt was cancelled', async () => {
  const calls = [];

  const result = await performQueuedPromptReview({
    promptId: 9,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    callGeminiReview: async () => ({ verdict: 'READY', fullText: 'Looks good.' }),
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
    getQueueEntry: () => ({ id: 9, status: 'cancelled' }),
  });

  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'status_changed');
  assert.deepEqual(calls, []);
});

test('legacy deep review keeps Flash-Lite fallback in fused review format', async () => {
  const calls = [];
  let fallbackArgs = null;

  const result = await performQueuedPromptReview({
    promptId: 73,
    isDeepReview: true,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: { model: 'deepseek-v4-pro' },
    callGeminiReview: async () => ({
      verdict: 'REVIEW_UNAVAILABLE',
      fullText: 'Review unavailable: DeepSeek upstream was down',
    }),
    callReviewFallback: async (...args) => {
      fallbackArgs = args;
      return {
        verdict: 'NEEDS_FIX',
        findings: [{
          severity: 'IMPORTANT',
          category: 'failure_condition',
          message: 'Add a failure condition for fallback review rendering.',
          anchor: 'Fix prompt body',
        }],
        patches: [{
          operation: 'insert_after',
          anchor: 'Fix prompt body',
          replacement: '\n\nFAILURE CONDITIONS:\n- Fallback renders fused review card.',
          reason: 'Add verifiable failure condition.',
          findingIndex: 0,
        }],
        fullText: '1. Add a failure condition for fallback review rendering.',
        model: 'gemini-3.1-flash-lite',
      };
    },
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0][0], 'review');
  assert.equal(calls[0][2], 'NEEDS_FIX');
  assert.equal(calls[0][3].trimStart()[0], '{');
  assert.doesNotMatch(calls[0][3], /Reconcile with Apollo/);

  const payload = JSON.parse(calls[0][3]);
  assert.equal(payload.findings[0].message, 'Add a failure condition for fallback review rendering.');
  assert.equal(payload.patches[0].operation, 'insert_after');
  assert.equal(payload.rewrittenPrompt, undefined);
  assert.equal(payload.reviewAttribution, 'Reviewed on gemini-3.1-flash-lite fallback after the primary review did not complete.');
  assert.deepEqual(fallbackArgs, [VALID_PROMPT, 'orbit--q73', { project: 'orbit' }]);
});

test('performQueuedPromptReview accepts DeepSeek completion after 30s when within configured budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const calls = [];
  let fallbackCalled = false;

  const reviewPromise = performQueuedPromptReview({
    promptId: 74,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: { model: 'deepseek-v4-pro' },
    callGeminiReview: async () => new Promise((resolve) => {
      setTimeout(() => {
        resolve({
          verdict: 'READY',
          findings: [],
          patches: [],
          fullText: 'No issues found.',
          model: 'deepseek-v4-pro',
        });
      }, 31_000);
    }),
    callReviewFallback: async () => {
      fallbackCalled = true;
      return {
        verdict: 'READY',
        findings: [],
        patches: [],
        fullText: 'No issues found.',
      };
    },
    reviewDeepseekTimeoutMs: 60_000,
    reviewOverallTimeoutMs: 90_000,
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  await Promise.resolve();
  t.mock.timers.tick(31_000);
  const result = await reviewPromise;

  assert.equal(result.ok, true);
  assert.equal(fallbackCalled, false);
  assert.equal(calls[0][2], 'READY');
  assert.equal(JSON.parse(calls[0][3]).reviewAttribution, null);
});

test('legacy deep review stores attribution for READY fallback after immediate primary unavailability', async () => {
  const calls = [];

  const result = await performQueuedPromptReview({
    promptId: 75,
    isDeepReview: true,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: { model: 'deepseek-v4-pro' },
    callGeminiReview: async () => ({
      verdict: 'REVIEW_UNAVAILABLE',
      fullText: 'Review unavailable: upstream returned 503',
    }),
    callReviewFallback: async () => ({
      verdict: 'READY',
      findings: [],
      patches: [],
      fullText: 'No issues found.',
      model: 'gemini-3.1-flash-lite',
    }),
    reviewDeepseekTimeoutMs: 60_000,
    reviewOverallTimeoutMs: 90_000,
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0][2], 'READY');
  const payload = JSON.parse(calls[0][3]);
  assert.deepEqual(payload.findings, []);
  assert.equal(payload.reviewAttribution, 'Reviewed on gemini-3.1-flash-lite fallback after the primary review did not complete.');
});

test('performQueuedPromptReview persists rubricChecks in fused READY review text', async () => {
  const calls = [];
  const rubricChecks = {
    TASK_CLEAR: 'PASS — "Surface rubricChecks" identifies the parsed review output.',
    SELF_CONSISTENT: 'PASS — "Surface rubricChecks" contains no conflicting instruction.',
    EXPOSURE: 'PASS — "Surface rubricChecks" does not describe a risky action.',
    PLAIN_LANGUAGE: 'NOT_APPLICABLE',
  };

  const result = await performQueuedPromptReview({
    promptId: 4899,
    promptContent: `${VALID_PROMPT}\n\nSurface rubricChecks in parsed review output.`,
    project: 'orbit',
    callGeminiReview: async () => ({
      verdict: 'READY',
      findings: [],
      patches: [],
      rubricChecks,
      fullText: 'Rubric checks:\nCALLER_IMPACT: The prompt names the relevant parser.',
    }),
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0][2], 'READY');
  const payload = JSON.parse(calls[0][3]);
  assert.deepEqual(payload.findings, []);
  assert.deepEqual(payload.rubricChecks, rubricChecks);
});

test('performQueuedPromptReview persists review recovery provenance in fused review text', async () => {
  const calls = [];
  const recovery = {
    status: 'recovered',
    parseError: 'Expected double-quoted property name at position 3487',
    repairedDefects: ['1 trailing comma'],
    recoveredParts: ['complete review'],
    lostParts: [],
  };
  const result = await performQueuedPromptReview({
    promptId: 6209,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    callGeminiReview: async () => ({
      verdict: 'READY',
      findings: [],
      patches: [],
      recovery,
      fullText: 'RECOVERED REVIEW — malformed model JSON was repaired.',
    }),
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(calls[0][3]).recovery, recovery);
});

test('performQueuedPromptReview stores OPTIONAL-only findings as READY for approval gating', async () => {
  const calls = [];

  const result = await performQueuedPromptReview({
    promptId: 76,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    callGeminiReview: async () => ({
      verdict: 'READY',
      findings: [{
        severity: 'OPTIONAL',
        category: 'ux',
        message: 'Consider friendlier wording.',
        anchor: 'Fix prompt body',
      }],
      patches: [],
      fullText: '1. [OPTIONAL] Consider friendlier wording.',
    }),
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0][2], 'READY');
  const payload = JSON.parse(calls[0][3]);
  assert.equal(payload.findings[0].severity, 'OPTIONAL');
  assert.deepEqual(payload.patches, []);
  assert.equal(payload.rewrittenPrompt, undefined);
  assert.deepEqual(calls[1], ['status', 76, 'pending_approval']);
});

test('performQueuedPromptReview skips unavailable result when prompt was approved', async () => {
  const calls = [];

  const result = await performQueuedPromptReview({
    promptId: 10,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    callGeminiReview: async () => { throw new Error('review timeout'); },
    queueUpdateStatus: (id, status) => calls.push(['status', id, status]),
    updatePromptReview: (id, verdict, text) => calls.push(['review', id, verdict, text]),
    getQueueEntry: () => ({ id: 10, status: 'pending' }),
  });

  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'status_changed');
  assert.deepEqual(calls, []);
});

test('resolvePromptReviewPolicy bypasses review and records global skip audit', () => {
  const calls = [];
  const policy = resolvePromptReviewPolicy({
    reviewCfg: { enabled: false, modes: { high: 'auto' } },
    tier: 'high',
    needsApproval: false,
  });

  assert.equal(policy.shouldRunReview, false);
  assert.equal(policy.status, 'pending');
  assert.equal(policy.auditStatus, 'skipped_by_global_config');

  recordPromptReviewAudit({
    promptId: 55,
    policy,
    updatePromptReview: (id, verdict, text, options) => calls.push(['review', id, verdict, text, options]),
    setReviewSkipped: id => calls.push(['skipped', id]),
  });

  assert.equal(calls[0][2], 'skipped_by_global_config');
  assert.equal(calls[1][0], 'skipped');
});

test('promptReviewTierForComplexity gives Ludicrous its own tier instead of folding it into High', () => {
  assert.equal(promptReviewTierForComplexity('ludicrous'), 'ludicrous');
  assert.equal(promptReviewTierForComplexity('high'), 'high');
  assert.equal(promptReviewTierForComplexity('low'), 'low');
  assert.equal(promptReviewTierForComplexity('medium'), 'medium');
});

test('resolvePromptReviewPolicy resolves an unsaved ludicrous mode from High, additive with no migration', () => {
  // No modes.ludicrous saved at all: existing installs keep whatever they
  // already configured for High instead of a fresh 'manual' default.
  const inheritsHigh = resolvePromptReviewPolicy({
    reviewCfg: { modes: { high: 'auto' } },
    tier: 'ludicrous',
  });
  assert.equal(inheritsHigh.mode, 'auto');
  assert.equal(inheritsHigh.shouldRunReview, true);

  // modes.ludicrous, once saved, wins over modes.high.
  const explicitLudicrous = resolvePromptReviewPolicy({
    reviewCfg: { modes: { high: 'auto', ludicrous: 'skip' } },
    tier: 'ludicrous',
  });
  assert.equal(explicitLudicrous.mode, 'skip');

  // Neither saved: falls back to 'manual'.
  const noneSaved = resolvePromptReviewPolicy({ reviewCfg: { modes: {} }, tier: 'ludicrous' });
  assert.equal(noneSaved.mode, 'manual');
});

test('resolvePromptReviewPolicy forces manual when security flag is present', () => {
  const policy = resolvePromptReviewPolicy({
    reviewCfg: { enabled: false, modes: { low: 'skip' } },
    tier: 'low',
    needsApproval: false,
    securityFlag: true,
  });

  assert.equal(policy.shouldRunReview, false);
  assert.equal(policy.mode, 'manual');
  assert.equal(policy.status, 'pending_approval');
  assert.equal(policy.auditStatus, 'manual_security_required');
});

// ── #4704 — Retry-review dispatch: plain retry uses the primary review, only ───
// an explicit Deep Review changes the primary dispatch.
test('resolveRetryReviewDispatch: plain retry stays non-deep', () => {
  assert.deepEqual(resolveRetryReviewDispatch(false), { isDeepReview: false });
  assert.deepEqual(resolveRetryReviewDispatch(undefined), { isDeepReview: false });
  assert.deepEqual(resolveRetryReviewDispatch('true'), { isDeepReview: false });
});

test('resolveRetryReviewDispatch: explicit deep retry routes to DeepSeek', () => {
  assert.deepEqual(resolveRetryReviewDispatch(true), { isDeepReview: true });
});

test('#4704 plain retry-review runs a primary attempt, not a DeepSeek-primary race', async () => {
  // Simulate the retry endpoint dispatch for a REVIEW_UNAVAILABLE entry with no deep flag.
  const isDeep = false;
  const { isDeepReview } = resolveRetryReviewDispatch(isDeep);

  const geminiCalls = [];

  const result = await performQueuedPromptReview({
    promptId: 4704,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: {},
    allowedStatuses: ['pending_review'],
    // Mirror the endpoint wiring exactly:
    callGeminiReview: async (content, cfg, opts) => {
      geminiCalls.push(opts.isDeepReview);
      return { verdict: 'READY', fullText: 'Looks good.' };
    },
    isDeepReview,
    getQueueEntry: () => ({ id: 4704, status: 'pending_review' }),
    queueUpdateStatus: () => {},
    updatePromptReview: () => {},
  });

  assert.equal(result.ok, true);
  // The single primary attempt ran with isDeepReview=false via the configured model.
  assert.deepEqual(geminiCalls, [false]);
});

test('#4704 explicit deep retry-review routes the primary call to DeepSeek', async () => {
  const isDeep = true;
  const { isDeepReview } = resolveRetryReviewDispatch(isDeep);

  const geminiCalls = [];

  const result = await performQueuedPromptReview({
    promptId: 4705,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: {},
    allowedStatuses: ['pending_review'],
    callGeminiReview: async (content, cfg, opts) => {
      geminiCalls.push(opts.isDeepReview);
      return { verdict: 'READY', fullText: 'Looks good.' };
    },
    isDeepReview,
    getQueueEntry: () => ({ id: 4705, status: 'pending_review' }),
    queueUpdateStatus: () => {},
    updatePromptReview: () => {},
  });

  assert.equal(result.ok, true);
  // isDeepReview=true is forwarded to callGeminiReview, which coerces the model to deepseek-v4-pro.
  assert.deepEqual(geminiCalls, [true]);
});

test('performQueuedPromptReview keeps reviewSessionId available in the single-model path', async () => {
  const calls = [];

  const result = await performQueuedPromptReview({
    promptId: 4878,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: {},
    callGeminiReview: async (content, cfg, opts) => {
      calls.push(opts.sessionId);
      return { verdict: 'READY', fullText: 'Looks good.' };
    },
    queueUpdateStatus: () => {},
    updatePromptReview: () => {},
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['orbit--q4878']);
});

test('performQueuedPromptReview forwards the DeepSeek timeout and isDeepReview to callGeminiReview', async () => {
  const calls = [];
  const result = await performQueuedPromptReview({
    promptId: 77,
    promptContent: VALID_PROMPT,
    project: 'orbit',
    reviewCfg: {},
    callGeminiReview: async (content, cfg, opts) => {
      calls.push({ timeoutMs: opts.timeoutMs, isDeepReview: opts.isDeepReview });
      return { verdict: 'READY', fullText: 'Looks good.' };
    },
    reviewDeepseekTimeoutMs: 120_000,
    isDeepReview: true,
    queueUpdateStatus: () => {},
    updatePromptReview: () => {},
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ timeoutMs: 120_000, isDeepReview: true }]);
});

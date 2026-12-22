import test from 'node:test';
import assert from 'node:assert/strict';

import { __sivantsDispatcherTest } from '../src/server.js';
import { performQueuedPromptReview } from '../src/prompt-review-flow.js';

const {
  buildReviewPrompt,
  generatePromptReview,
  callReviewFallback,
  parseReviewResponse,
  resolveDeclaredNonterminalDependencies,
} = __sivantsDispatcherTest;

const prompt = `[Orbit] PROMPT #6823 — dependent review\ncomplexity: medium\ndepends_on: #6818\n\n## Task\nUse the capability #6818 will provide after it ships.\n\n## FAILURE CONDITIONS\n- The dependency gate is bypassed.`;
const queuedDependency = [{ project: 'orbit', number: '6818', status: 'waiting' }];
const rubricChecks = Object.fromEntries([
  'TASK_CLEAR',
  'SELF_CONSISTENT',
  'EXPOSURE',
  'PLAIN_LANGUAGE',
].map(key => [key, `PASS — ${key} is addressed by the task.`]));

function dependencyAvailabilityResponse(extraFindings = []) {
  return JSON.stringify({
    verdict: 'NEEDS_FIX',
    findings: [{
      severity: 'IMPORTANT',
      category: 'contradiction',
      message: 'Declared dependency #6818 is waiting and has not shipped, so its capability cannot yet be exercised.',
      anchor: 'depends_on: #6818',
    }, ...extraFindings],
    patches: [{
      operation: 'replace_text',
      anchor: 'depends_on: #6818',
      replacement: '',
      reason: 'Wait for the dependency to ship.',
      findingIndex: 0,
    }],
    rubricChecks,
  });
}

test('declared pending dependencies are model-directed as expected future state', () => {
  const resolved = resolveDeclaredNonterminalDependencies(prompt, 'orbit', (_project, numbers) => (
    [{ prompt_number: numbers[0], status: 'pending' }]
  ));
  assert.deepEqual(resolved, [{ project: 'orbit', number: '6818', status: 'pending' }]);

  const reviewPrompt = buildReviewPrompt(prompt, 'test-model', {
    declaredNonterminalDependencies: resolved,
  });
  assert.match(reviewPrompt, /Declared queued dependencies: #6818/);
  assert.match(reviewPrompt, /Never file a finding, patch, or verdict escalation/);
  assert.match(reviewPrompt, /Continue to review all other task-text issues normally/);
});

test('a sole queued-dependency availability finding and patch stores as READY', async () => {
  const review = parseReviewResponse(
    dependencyAvailabilityResponse(),
    'test-model',
    prompt,
    () => {},
    { declaredQueuedDependencies: queuedDependency },
  );
  assert.equal(review.verdict, 'READY');
  assert.deepEqual(review.findings, []);
  assert.deepEqual(review.patches, []);

  const stored = [];
  await performQueuedPromptReview({
    promptId: 6823,
    promptContent: prompt,
    project: 'orbit',
    callGeminiReview: async () => review,
    queueUpdateStatus: () => {},
    updatePromptReview: (_id, verdict, text) => stored.push({ verdict, payload: JSON.parse(text) }),
  });
  assert.equal(stored[0].verdict, 'READY');
  assert.deepEqual(stored[0].payload.findings, []);
  assert.deepEqual(stored[0].payload.patches, []);
});

test('a legitimate finding remains after queued-dependency filtering', () => {
  const review = parseReviewResponse(
    dependencyAvailabilityResponse([{
      severity: 'IMPORTANT',
      category: 'security',
      message: 'The task says to store an API token in config.',
      anchor: '## Task',
    }]),
    'test-model',
    prompt,
    () => {},
    { declaredQueuedDependencies: queuedDependency },
  );
  assert.equal(review.verdict, 'HIGH_RISK');
  assert.deepEqual(review.findings.map(finding => finding.message), ['The task says to store an API token in config.']);
  assert.deepEqual(review.patches, []);
});

test('undeclared queued citations and shipped facts remain reviewable', () => {
  const undeclared = parseReviewResponse(
    dependencyAvailabilityResponse(),
    'test-model',
    'Task cites #6818 but has no depends_on declaration.',
    () => {},
    { declaredQueuedDependencies: [] },
  );
  assert.equal(undeclared.verdict, 'NEEDS_FIX');

  const shipped = resolveDeclaredNonterminalDependencies(prompt, 'orbit', () => ([{ prompt_number: '6818', status: 'completed' }]));
  assert.deepEqual(shipped, []);
  const contradiction = parseReviewResponse(JSON.stringify({
    verdict: 'NEEDS_FIX',
    findings: [{ severity: 'IMPORTANT', category: 'contradiction', message: 'The shipped completion fact for #6818 contradicts the task claim.', anchor: '## Task' }],
    patches: [],
    rubricChecks,
  }), 'test-model', prompt, () => {}, { declaredQueuedDependencies: shipped });
  assert.equal(contradiction.verdict, 'NEEDS_FIX');
  assert.equal(contradiction.findings.length, 1);
});

test('primary and fallback reviewers apply the same queued-dependency filter', async () => {
  const callSivantsFn = async () => ({
    candidates: [{ content: { parts: [{ text: dependencyAvailabilityResponse() }] } }],
  });
  // Included queued review now requires a persisted prompt identity. Exercise
  // generation directly, as the fallback below does, without creating a row.
  const primary = await generatePromptReview(prompt, { model: 'deepseek-v4-pro' }, {
    callSivantsFn,
    resolvePromptReviewModelFn: () => 'deepseek-v4-pro',
    resolvePromptReviewApiKeyFn: () => null,
    declaredNonterminalDependencies: queuedDependency,
  });
  const fallback = await callReviewFallback(prompt, null, {
    callSivantsFn,
    declaredNonterminalDependencies: queuedDependency,
  });

  for (const review of [primary, fallback]) {
    assert.equal(review.verdict, 'READY');
    assert.deepEqual(review.findings, []);
    assert.deepEqual(review.patches, []);
  }
});

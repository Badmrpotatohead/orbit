import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { __sivantsDispatcherTest } from '../src/server.js';
import { readCompletionLogEntries } from '../src/completion-classifier.js';

const {
  buildReviewPrompt,
  callReviewFallback,
  callGeminiReview,
  extractCitedPromptNumbers,
  resolveCitedPromptFacts,
} = __sivantsDispatcherTest;

const fixtureProject = {
  slug: 'orbit',
  path: fileURLToPath(new URL('./fixtures/review-citation-facts-5934/', import.meta.url)),
  completion_log: 'review-citation-facts-5934.md',
};

test('citation extraction supports suffixes, de-duplicates, caps, and ignores the prompt identity header', () => {
  assert.deepEqual(extractCitedPromptNumbers('See #5900, #5867a, #5865m, and #5900 again.'), ['5900', '5867a', '5865m']);
  assert.deepEqual(extractCitedPromptNumbers('No prompt citations here.'), []);
  assert.deepEqual(extractCitedPromptNumbers('[Orbit] PROMPT #5934 — no prior-work citations\ncomplexity: medium'), []);
  assert.deepEqual(extractCitedPromptNumbers('[Orbit] PROMPT #5934 — cited-fact test\nDepends on #5900.'), ['5900']);
  assert.deepEqual(extractCitedPromptNumbers('#1 #2 #3', 2), ['1', '2']);
});

test('citation facts reuse the completion-log parser across mixed formats and qualify numbers absent from both sources', () => {
  const facts = resolveCitedPromptFacts(
    'Depends on #5867a, #5956, and #9999.',
    fixtureProject,
    readCompletionLogEntries,
    () => [],
  );

  assert.deepEqual(facts, [
    '- #5867a — description: Add the verified fixture behavior; status: completed; commit: abc1234; date: 2026-07-29.',
    '- #5956 — description: Make verified no-change runs authoritative; status: completed; commit: 4491901c4; date: 2026-08-01.',
    "- #9999 — not found in orbit's completion log or queue; this citation may refer to another project.",
  ]);
});

test('same-batch depends_on emits one batched queued-not-run fact with the real status', () => {
  let queueLookupCount = 0;
  let lookedUpNumbers = [];
  const facts = resolveCitedPromptFacts(
    'depends_on: #6748',
    fixtureProject,
    () => new Map(),
    (_project, numbers) => {
      queueLookupCount += 1;
      lookedUpNumbers = numbers;
      return [{ prompt_number: '6748', status: 'pending_approval' }];
    },
  );

  assert.equal(queueLookupCount, 1);
  assert.deepEqual(lookedUpNumbers, ['6748']);
  assert.deepEqual(facts, [
    '- #6748 — queued, not yet run; status: pending_approval; no completion-log entry is expected until it ships; this is a valid queued dependency.',
  ]);
  assert.doesNotMatch(facts[0], /no completion-log entry exists/i);
});

test('a citation absent from completion and queue still reports project-scoped nonexistence', () => {
  const facts = resolveCitedPromptFacts('Depends on #9998.', fixtureProject, () => new Map(), () => []);

  assert.deepEqual(facts, [
    "- #9998 — not found in orbit's completion log or queue; this citation may refer to another project.",
  ]);
});

test('a cross-project citation is qualified instead of declared globally nonexistent', () => {
  const facts = resolveCitedPromptFacts('See sivants-api #228.', fixtureProject, () => new Map(), () => []);

  assert.match(facts[0], /not found in orbit's completion log or queue/);
  assert.match(facts[0], /may refer to another project/);
  assert.doesNotMatch(facts[0], /^.*#228 — no completion-log entry exists for #228\.$/);
});

test('citation fact lookup fails open for unresolved projects and unreadable or malformed logs', () => {
  assert.deepEqual(resolveCitedPromptFacts('See #5900.', null, readCompletionLogEntries), []);
  assert.deepEqual(resolveCitedPromptFacts('See #5900.', fixtureProject, () => { throw new Error('corrupt log'); }), []);
  assert.deepEqual(resolveCitedPromptFacts('See #5900.', fixtureProject, () => new Map(), () => { throw new Error('queue unavailable'); }), []);
});

test('buildReviewPrompt injects no block without citations and binds citation facts as authoritative', () => {
  assert.doesNotMatch(buildReviewPrompt('[Orbit] PROMPT #5934 — no prior citations\ncomplexity: medium', 'test-model'), /Verified Orbit completion-log facts/);

  const prompt = buildReviewPrompt('Prompt claims #5867a changed something else.', 'test-model', {
    completionFacts: ['- #5867a — description: Add the verified fixture behavior; status: completed; commit: abc1234; date: 2026-07-29.'],
  });
  assert.match(prompt, /verified Orbit data and OVERRIDE the task text if they conflict/);
  assert.match(prompt, /speculative duplicate detection/);
  assert.match(prompt, /absence of an injected fact is not evidence/);
  assert.match(prompt, /#5867a — description: Add the verified fixture behavior/);
});

test('primary and Flash-Lite review paths receive identical resolved citation facts', async () => {
  const requests = [];
  const callSivantsFn = async (_type, body) => {
    requests.push(body.contents[0].parts[0].text);
    return { candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'READY', findings: [], patches: [] }) }] } }] };
  };

  await callGeminiReview('Task cites #5900.', { model: 'deepseek-v4-pro' }, {
    callSivantsFn,
    resolvePromptReviewModelFn: () => 'deepseek-v4-pro',
    resolvePromptReviewApiKeyFn: () => null,
    project: fixtureProject,
  });
  await callReviewFallback('Task cites #5900.', null, { callSivantsFn, project: fixtureProject });

  assert.equal(requests.length, 2);
  const injected = /Verified Orbit completion-log facts for citations made in this task:[\s\S]*?(?=\n\nTask to review:)/;
  assert.equal(requests[0].match(injected)?.[0], requests[1].match(injected)?.[0]);
  assert.match(requests[0], /#5900 — description: Preserve a partial completion result/);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCorpusScoreRequest,
  fetchCorpusScoreForJob,
} from '../src/benchmark-corpus-score.js';

const JOB = {
  id: 41,
  mode: 'agentic',
  prompt: 'Fallback prompt that should not win',
  config: {
    mode: 'agentic',
    tasks: [{
      prompt: 'Fix the TypeScript parser regression',
      files: ['src/parser.ts', 'src/tokenizer.ts'],
    }],
  },
};

const INPUT = {
  jobId: 41,
  model: 'gpt-5.6-sol',
  speedTotalMs: 6400,
  costUSD: 0.02,
  footprint: { blastRadius: 7, duplicateFunctions: 2 },
};

test('corpus score request reuses contribution classifiers and the server wire shape', () => {
  assert.deepEqual(buildCorpusScoreRequest(JOB, INPUT), {
    mode: 'agentic',
    model: 'gpt-5.6-sol',
    language: 'typescript',
    category: 'bug-fix',
    speedTotalMs: 6400,
    costUSD: 0.02,
    footprint: { blastRadius: 7, duplicateFunctions: 2 },
  });
  assert.deepEqual(
    buildCorpusScoreRequest(JOB, { ...INPUT, mode: 'api', language: 'rust', category: 'doc' }),
    {
      mode: 'api',
      model: 'gpt-5.6-sol',
      language: 'rust',
      category: 'doc',
      speedTotalMs: 6400,
      costUSD: 0.02,
      footprint: { blastRadius: 7, duplicateFunctions: 2 },
    },
    'exact dimensions from the staged contribution context must win over reclassification',
  );
});

test('sharing off prevents credential access and every corpus score network call', async () => {
  let secretReads = 0;
  let fetches = 0;
  const result = await fetchCorpusScoreForJob({
    job: JOB,
    input: INPUT,
    getContributionState: () => ({ contributionDefault: false }),
    getSecretFn: () => { secretReads++; return 'sk_should_not_be_read'; },
    fetchImpl: async () => { fetches++; throw new Error('must not fetch'); },
  });
  assert.equal(result.statusCode, 403);
  assert.equal(secretReads, 0);
  assert.equal(fetches, 0);
});

test('corpus score uses the sivants-api-key and forwards the exact authenticated request once', async () => {
  const calls = [];
  const responseBody = {
    speed: { available: true, percentile: 73, sampleSize: 42, matchTier: 'exact', confidence: 'high' },
    cost: { available: false, reason: 'cost-basis-mismatch-for-agentic-mode' },
    footprint: { available: false, percentile: null, sampleSize: 8, matchTier: 'broadest', confidence: 'insufficient' },
    completeness: { available: false, reason: 'not-comparable-in-this-version' },
    quality: { available: false, reason: 'not-comparable-in-this-version' },
  };
  const result = await fetchCorpusScoreForJob({
    job: JOB,
    input: { ...INPUT, excludeContributionId: '123e4567-e89b-42d3-a456-426614174000' },
    getContributionState: () => ({ contributionDefault: true }),
    getSecretFn: (name) => {
      assert.equal(name, 'sivants-api-key');
      return 'sk_fixture';
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200, json: async () => responseBody };
    },
    apiBaseUrl: 'https://fixture.invalid',
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, responseBody);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://fixture.invalid/api/benchmark/corpus/score');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer sk_fixture');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    mode: 'agentic',
    model: 'gpt-5.6-sol',
    language: 'typescript',
    category: 'bug-fix',
    speedTotalMs: 6400,
    costUSD: 0.02,
    footprint: { blastRadius: 7, duplicateFunctions: 2 },
    excludeContributionId: '123e4567-e89b-42d3-a456-426614174000',
  });
});

// Community boards/launch fetchers and the contributor-tier 403 contract.
import test from 'node:test';
import assert from 'node:assert/strict';

import { corpusBoardQuery, fetchCorpusBoard, fetchCorpusLaunch } from '../src/benchmark-corpus-boards.js';
import { fetchCorpusDrift } from '../src/benchmark-corpus-drift.js';
import { fetchCorpusScoreForJob } from '../src/benchmark-corpus-score.js';

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const recorder = (response) => {
  const calls = [];
  return { calls, fetchImpl: async (url, options) => { calls.push({ url, options }); return response; } };
};

test('board queries carry only real corpus categories and languages', () => {
  assert.equal(corpusBoardQuery(), '');
  assert.equal(corpusBoardQuery({ category: 'bug-fix', language: 'python' }), '?category=bug-fix&language=python');
  assert.throws(() => corpusBoardQuery({ category: 'ui' }), TypeError);
  assert.throws(() => corpusBoardQuery({ language: 'klingon' }), TypeError);
});

test('boards and launch use the account API key, not the sharing toggle', async () => {
  const { calls, fetchImpl } = recorder(reply(200, { access: { tier: 'baseline' }, models: [] }));
  const result = await fetchCorpusBoard({
    category: 'feature', fetchImpl, getApiKey: async () => 'sk_fixture', apiBaseUrl: 'https://fixture.invalid',
  });
  assert.equal(result.statusCode, 200);
  assert.equal(calls[0].url, 'https://fixture.invalid/api/benchmark/corpus/boards?category=feature');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer sk_fixture');

  const launch = recorder(reply(200, { reports: [] }));
  await fetchCorpusLaunch({ fetchImpl: launch.fetchImpl, getApiKey: async () => 'sk_fixture', apiBaseUrl: 'https://fixture.invalid' });
  assert.equal(launch.calls[0].url, 'https://fixture.invalid/api/benchmark/corpus/launch');
});

test('no API key (not signed in) is a quiet unavailable, with no network call', async () => {
  const { calls, fetchImpl } = recorder(reply(200, {}));
  const result = await fetchCorpusBoard({ fetchImpl, getApiKey: async () => null });
  assert.deepEqual(result, { statusCode: 503, body: { error: 'community_boards_unavailable' } });
  assert.equal(calls.length, 0);
});

test('a contributor-tier 403 passes through; other failures stay generic', async () => {
  const tier = reply(403, { error: 'contributor_tier_required', message: 'Share at least one run' });
  const board = await fetchCorpusBoard({ category: 'test', fetchImpl: async () => tier, getApiKey: async () => 'sk_x' });
  assert.deepEqual(board, { statusCode: 403, body: { error: 'contributor_tier_required' } });

  const drift = await fetchCorpusDrift({ fetchImpl: async () => tier, getSecretFn: () => 'sk_x' });
  assert.deepEqual(drift, { statusCode: 403, body: { error: 'contributor_tier_required' } });

  const score = await fetchCorpusScoreForJob({
    job: { config: { tasks: [{ prompt: 'fix the bug', files: ['a.js'] }] } },
    input: { model: 'model-a', speedTotalMs: 10 },
    fetchImpl: async () => tier,
    getSecretFn: () => 'sk_x',
    getContributionState: () => ({ contributionDefault: true }),
  });
  assert.deepEqual(score, { statusCode: 403, body: { error: 'contributor_tier_required' } });

  const other = await fetchCorpusBoard({ fetchImpl: async () => reply(403, { error: 'forbidden' }), getApiKey: async () => 'sk_x' });
  assert.equal(other.statusCode, 502);
});

test('score requests add completeness/quality only when the run was reviewed', async () => {
  const bodies = [];
  const fetchImpl = async (_url, options) => { bodies.push(JSON.parse(options.body)); return reply(200, {}); };
  const job = { config: { tasks: [{ prompt: 'fix the bug', files: ['a.js'] }] } };
  const common = { fetchImpl, getSecretFn: () => 'sk_x', getContributionState: () => ({ contributionDefault: true }) };
  await fetchCorpusScoreForJob({ ...common, job, input: { model: 'm', speedTotalMs: 10 } });
  await fetchCorpusScoreForJob({ ...common, job, input: { model: 'm', completeness: 0.5, quality: 70 } });
  assert.equal(Object.hasOwn(bodies[0], 'completeness'), false, 'unreviewed requests stay valid for a pre-v2 API');
  assert.equal(Object.hasOwn(bodies[0], 'quality'), false);
  assert.equal(bodies[1].completeness, 0.5);
  assert.equal(bodies[1].quality, 70);
  await assert.rejects(fetchCorpusScoreForJob({ ...common, job, input: { model: 'm', completeness: 1.5 } }), TypeError);
});

// Orbit Swarm Phase 1 — "review with another provider" on a queue run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'orbit-swarm-review-'));
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const baseConfig = () => ({
  projectsRoot: root,
  settings: { swarmCrossProviderReview: true },
  projects: { fixture: { path: root, settings: {} } },
  modelTiers: {
    medium: { provider: 'anthropic', model: 'claude-sonnet-5' },
    high: { provider: 'openai', model: 'gpt-5.5-codex' },
    agentReview: { provider: 'anthropic', model: 'claude-sonnet-5' },
  },
});
writeFileSync(join(root, 'config.json'), JSON.stringify(baseConfig()));
const review = await import('../src/agent-review.js');
const settings = await import('../src/agent-review-settings.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
test.after(() => { try { db.close(); rmSync(root, { recursive: true, force: true }); } catch { /* handles */ } });

let promptNumber = 7100;
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(id));
const reviewsFor = id => db.prepare('SELECT * FROM agent_reviews WHERE queue_row_id = ?').all(Number(id));
async function until(check, label) {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail(`timed out waiting for ${label}`);
}
function addPrompt(metadata = {}, { model = null } = {}) {
  const id = queue.enqueue('fixture', '[Fixture] Prompt #NEXT — Build the widget\ncomplexity: low\naudit: false\n\n## FAILURE CONDITIONS\n- It crashes.', { complexity: 'low', ...metadata }, 'pending_approval');
  db.prepare('UPDATE prompts SET prompt_number = ?, model = ? WHERE id = ?').run(String(promptNumber++), model, id);
  return Number(id);
}
function finish(id) {
  db.prepare("UPDATE prompts SET status = 'completed', verdict = 'shipped', completed_at = datetime('now'), commit_verified_hash = 'abc1234def5678' WHERE id = ?").run(id);
  return row(id);
}
function service(cfg, calls, text = 'Looks right.\nREVIEW_VERDICT: green', onChange = () => {}) {
  return review.createAgentReviewService({
    getDb: () => db, getConfig: () => cfg, resolveVerdict: queue.resolveVerdict, onChange,
    readQa: () => null, prepareCheckout: ({ commit }) => ({ dir: root, head: commit }), inspectCheckout: () => null, removeCheckout: () => {},
    execute: async (job) => { calls.push(job); return { text, harness: job.reviewer.provider === 'openai' ? 'codex' : 'claude' }; },
  });
}

test('the queue request accepts review_with_other_provider and stores it in metadata', () => {
  assert.deepEqual(settings.agentReviewMetadataPatch({ review_with_other_provider: true }), { crossProviderReview: true });
  assert.deepEqual(settings.agentReviewMetadataPatch({ reviewWithOtherProvider: false, agent_review: true }), { agentReview: true, crossProviderReview: false });
  assert.equal(settings.agentReviewRequestValue({ review_with_other_provider: 'yes' }).ok, false);
  assert.ok(queue.RETRY_CHILD_METADATA_ALLOWLIST.includes('crossProviderReview'), 'a retry keeps the option');
});

test('the reviewer is never the worker provider, from recorded provider or the model name', () => {
  const cfg = baseConfig();
  const claudeRun = { model: 'claude-opus-5-5', metadata: '{}' };
  const codexRun = { model: null, metadata: JSON.stringify({ resolvedProvider: 'openai', resolvedModel: 'gpt-5.5-codex' }) };
  assert.equal(settings.workerProviderForRow(claudeRun), 'anthropic');
  assert.equal(settings.workerProviderForRow(codexRun), 'openai');
  // Claude did the work: the Agent Review reviewer is also Claude, so it is skipped for the High tier's Codex.
  const forClaude = settings.crossProviderReviewerFor(claudeRun, cfg);
  assert.equal(forClaude.provider, 'openai');
  assert.equal(forClaude.model, 'gpt-5.5-codex');
  // Codex did the work: the Agent Review reviewer (Claude) is used.
  const forCodex = settings.crossProviderReviewerFor(codexRun, cfg);
  assert.equal(forCodex.provider, 'anthropic');
  // settings.swarmReviewers is consulted before the tiers.
  cfg.settings.swarmReviewers = [{ provider: 'codex', model: 'gpt-5.4-mini' }];
  assert.equal(settings.crossProviderReviewerFor(claudeRun, cfg).model, 'gpt-5.4-mini');
  // Nothing from another provider: not configured, with a reason, and no fallback to the worker's provider.
  const onlyClaude = { settings: { swarmCrossProviderReview: true }, modelTiers: { agentReview: { provider: 'anthropic', model: 'claude-sonnet-5' } } };
  const none = settings.crossProviderReviewerFor(claudeRun, onlyClaude);
  assert.equal(none.configured, false);
  assert.match(none.reason, /provider other than anthropic/);
  // A worker Orbit cannot identify is never reviewed "by a different provider" on a guess.
  assert.equal(settings.crossProviderReviewerFor({ model: 'my-local-model', metadata: '{}' }, cfg).configured, false);
});

test('behind the setting: off, the option does nothing; agent_review false still wins', () => {
  const off = { ...baseConfig(), settings: {} };
  const id = addPrompt({ crossProviderReview: true }, { model: 'claude-opus-5-5' });
  assert.equal(settings.resolveAgentReviewToggle(row(id), off).requested, false, 'low tier default is off');
  const on = settings.resolveAgentReviewToggle(row(id), baseConfig());
  assert.equal(on.requested, true);
  assert.equal(on.source, settings.CROSS_PROVIDER_REVIEW_TOGGLE_SOURCE);
  const vetoed = addPrompt({ crossProviderReview: true, agentReview: false }, { model: 'claude-opus-5-5' });
  assert.equal(settings.resolveAgentReviewToggle(row(vetoed), baseConfig()).source, 'prompt');
  assert.equal(settings.resolveAgentReviewToggle(row(vetoed), baseConfig()).requested, false);
});

test('a finished Claude run is reviewed once by Codex, and the result goes to the card and its thread', async () => {
  const calls = [];
  const posts = [];
  const cfg = baseConfig();
  const changes = [];
  const s = service(cfg, calls, '1. The empty case crashes (src/a.js:3).\nREVIEW_VERDICT: findings', (record) => changes.push(record));
  const id = addPrompt({ crossProviderReview: true }, { model: 'claude-opus-5-5' });
  const finished = finish(id);
  s.onTerminal(finished); s.onTerminal(finished);
  await until(() => reviewsFor(id)[0]?.status === 'findings', 'findings');
  assert.equal(reviewsFor(id).length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reviewer.provider, 'openai', 'Codex reviews Claude work');
  const record = reviewsFor(id)[0];
  assert.equal(record.toggle_source, 'cross-provider');
  assert.equal(record.reviewer_provider, 'openai');
  assert.match(review.publicReview(record).findings, /empty case crashes/);

  const threads = review.postCrossProviderReviewToThreads(db, record, {
    threadIdsForPrompt: (rowId) => (rowId === id ? ['t-1', 't-2'] : []),
    send: (args) => { if (args.thread_id === 't-2') throw Object.assign(new Error('gone'), { code: 'THREAD_NOT_FOUND' }); posts.push(args); },
  });
  assert.deepEqual(threads, ['t-1'], 'a failing thread does not stop the others');
  assert.equal(posts[0].note_type, 'finding');
  assert.match(posts[0].body, /Cross-provider review of fixture #\d+ .* by openai\/gpt-5\.5-codex: Review found problems/);
  assert.match(posts[0].body, /empty case crashes/);
  // An ordinary (non cross-provider) review is never posted.
  assert.deepEqual(review.postCrossProviderReviewToThreads(db, { ...record, toggle_source: 'prompt' }, { threadIdsForPrompt: () => ['t-1'], send: () => posts.push('x') }), []);
  assert.ok(changes.some((change) => change.status === 'findings'));
});

test('no reviewer from another provider: Not reviewed, with the reason on the card', async () => {
  const cfg = { ...baseConfig(), modelTiers: { agentReview: { provider: 'anthropic', model: 'claude-sonnet-5' } } };
  const calls = [];
  const s = service(cfg, calls);
  const id = addPrompt({ crossProviderReview: true }, { model: 'claude-opus-5-5' });
  s.onTerminal(finish(id));
  const record = reviewsFor(id)[0];
  assert.equal(record.status, 'not_reviewed');
  assert.match(record.reason, /No reviewer from a provider other than anthropic/);
  assert.equal(calls.length, 0);
});

test('the reviewer chosen at finish is kept at run time, unless it became the worker provider', () => {
  const id = addPrompt({ crossProviderReview: true }, { model: 'claude-opus-5-5' });
  const record = { queue_row_id: id, toggle_source: 'cross-provider', reviewer_provider: 'openai', reviewer_model: 'gpt-5.4' };
  const kept = review.reviewerForRecord(db, record, baseConfig());
  assert.equal(kept.provider, 'openai');
  assert.equal(kept.model, 'gpt-5.4');
  const same = review.reviewerForRecord(db, { ...record, reviewer_provider: 'anthropic', reviewer_model: 'claude-x' }, baseConfig());
  assert.equal(same.configured, false);
  // A plain agent review still uses the configured reviewer.
  assert.equal(review.reviewerForRecord(db, { toggle_source: 'tier' }, baseConfig()).model, 'claude-sonnet-5');
});

// Work board agent review. #8466 queued linked "Review round" and "Fix review
// findings" prompts; #8479 replaced that with a per-prompt toggle that starts one
// read-only review when the prompt finishes — no queue row, number or approval.
// This file was rewritten for #8479; see the completion report for the #8466
// assertions it no longer makes and why.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { JSDOM } from 'jsdom';
import mapper from '../src/work-lifecycle.cjs';

const root = mkdtempSync(join(tmpdir(), 'orbit-agent-review-'));
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const REVIEWER = { provider: 'anthropic', model: 'claude-sonnet-5', effort: 'default', authMode: 'subscription' };
const config = { projectsRoot: root, settings: {}, projects: { fixture: { path: root, settings: {} } },
  modelTiers: { medium: { provider: 'anthropic', model: 'claude-sonnet-5' }, high: { provider: 'anthropic', model: 'claude-opus-5-5' }, agentReview: { ...REVIEWER } } };
writeFileSync(join(root, 'config.json'), JSON.stringify(config));
const { WorkBoardStore, WORK_COLUMNS } = await import('../src/work-board.js');
const review = await import('../src/agent-review.js');
const settings = await import('../src/agent-review-settings.js');
const { parseReviewVerdict } = await import('../src/work-review-rounds.js');
const { buildNeedsYouInventory } = await import('../src/needs-you.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
test.after(() => { try { db.close(); rmSync(root, { recursive: true, force: true }); } catch { /* process owns remaining SQLite handles */ } });

let promptNumber = 9000;
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(id));
const promptCount = () => db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
const reviewsFor = id => db.prepare('SELECT * FROM agent_reviews WHERE queue_row_id = ?').all(Number(id));
const store = () => new WorkBoardStore(db, { resolveVerdict: queue.resolveVerdict });
const cardFor = id => store().list('fixture', { showHidden: true, limit: null }).find(card => card.history.some(h => Number(h.id) === Number(id)));
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check, label) {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail(`timed out waiting for ${label}`);
}

function addPrompt(tier = 'medium', metadata = {}) {
  const id = queue.enqueue('fixture', `[Fixture] Prompt #NEXT — Build the widget\ncomplexity: ${tier}\naudit: false\n\n## FAILURE CONDITIONS\n- It crashes.`, { complexity: tier, ...metadata }, 'pending_approval');
  db.prepare('UPDATE prompts SET prompt_number = ? WHERE id = ?').run(String(promptNumber++), id);
  return Number(id);
}
function finish(id, { status = 'completed', verdict = 'shipped', commit = 'abc1234def5678' } = {}) {
  db.prepare("UPDATE prompts SET status = ?, verdict = ?, completed_at = datetime('now', '+1 minute'), commit_verified_hash = ?, metadata = json_set(COALESCE(metadata,'{}'), '$.deliveredRunReport', json(?)) WHERE id = ?")
    .run(status, verdict, commit, JSON.stringify({ text: '<completion_report>\nSTATUS: Shipped\nSUMMARY: Built it. Tests 12/12.\n</completion_report>' }), id);
  return row(id);
}
const FINDINGS = '1. Empty input crashes the parser (src/parse.js:12).\n2. No test covers the error path.';
function service({ cfg = config, execute = async () => ({ text: 'Checked.\nREVIEW_VERDICT: green', harness: 'claude' }), capacity, owner, calls = [], inspectCheckout = () => null } = {}) {
  return review.createAgentReviewService({
    getDb: () => db, getConfig: () => cfg, resolveVerdict: queue.resolveVerdict, capacity, owner,
    readQa: () => ({ id: 1, pass_count: 12, fail_count: 0, flaky_count: 0, skipped_count: 0, results: [] }),
    prepareCheckout: ({ commit }) => ({ dir: root, head: commit }), inspectCheckout, removeCheckout: () => {},
    execute: async (job, options) => { calls.push(job); return execute(job, options); },
  });
}

test('defaults follow each tier switch; a per-prompt value overrides in both directions', () => {
  const withSwitches = (switches = {}) => ({ ...config, modelTiers: { ...config.modelTiers,
    ...Object.fromEntries(Object.entries(switches).map(([tier, on]) => [tier, { ...(config.modelTiers[tier] || {}), agentReview: on }])) } });
  assert.deepEqual(settings.tierAgentReviewDefaults(config), { local: false, low: false, medium: false, high: true, ludicrous: true });
  const rowOf = (tier, metadata = {}) => ({ content: `[X] Prompt #1 — t\ncomplexity: ${tier}\n`, metadata: JSON.stringify(metadata) });
  for (const [tier, expected] of [['low', false], ['medium', false], ['high', true], ['ludicrous', true], ['local', false]]) {
    assert.equal(settings.resolveAgentReviewToggle(rowOf(tier), config).requested, expected, tier);
  }
  const flipped = withSwitches({ medium: true, high: false });
  assert.equal(settings.resolveAgentReviewToggle(rowOf('medium'), flipped).requested, true, 'the medium switch now reviews');
  assert.equal(settings.resolveAgentReviewToggle(rowOf('high'), flipped).requested, false, 'the high switch now skips');
  assert.deepEqual(settings.resolveAgentReviewToggle(rowOf('low', { agentReview: true }), config), { tier: 'low', explicit: true, requested: true, source: 'prompt', reviewerConfigured: true, disabledReason: null });
  assert.equal(settings.resolveAgentReviewToggle(rowOf('high', { agentReview: false }), config).requested, false, 'off on a High prompt wins');
  assert.equal(settings.validateAgentReviewTierField('coordinatorReview', 'agentReview', true), 'Agent review switch is not available on the "coordinatorReview" tier.');
  assert.equal(settings.validateAgentReviewTierField('agentReview', 'agentReview', true), 'Agent review switch is not available on the "agentReview" tier.');
  assert.equal(settings.validateAgentReviewTierField('high', 'agentReview', 'yes'), 'Model tier field "high.agentReview" must be a boolean.');
  assert.equal(settings.validateAgentReviewTierField('high', 'agentReview', true), null);
  assert.deepEqual(settings.agentReviewRequestValue({ agent_review: 'on' }).ok, false);
  assert.deepEqual(settings.agentReviewMetadataPatch({ agent_review: false }), { agentReview: false });
  assert.deepEqual(settings.agentReviewMetadataPatch({}), {}, 'omitted follows the tier at finish');
  // The reviewer instructions ship with the given default text.
  assert.match(settings.DEFAULT_AGENT_REVIEW_INSTRUCTIONS, /^Review the work above against its original prompt\./);
  assert.match(settings.DEFAULT_AGENT_REVIEW_INSTRUCTIONS, /Read the QA results and the test counts in the completion report; don't re-run the suite\./);
  assert.equal(settings.reviewInstructionsFor(config, 'fixture').source, 'default');
  const custom = { ...config, modelTiers: { ...config.modelTiers, agentReview: { ...REVIEWER, instructions: 'Shared.', projectInstructions: { fixture: 'Only for fixture.' } } } };
  assert.deepEqual(settings.reviewInstructionsFor(custom, 'fixture'), { text: 'Only for fixture.', source: 'project' });
  assert.deepEqual(settings.reviewInstructionsFor(custom, 'other'), { text: 'Shared.', source: 'settings' });
});

test('no reviewer model: every toggle is disabled with the reason and nothing falls back', async () => {
  const none = { ...config, modelTiers: { ...config.modelTiers, agentReview: { provider: 'anthropic', model: '' } } };
  assert.equal(settings.reviewerConfig(none).configured, false);
  const state = review.agentReviewItemState({ content: 'complexity: high', metadata: '{}' }, none);
  assert.deepEqual([state.requested, state.enabled, state.reviewerConfigured, state.disabledReason], [true, false, false, settings.AGENT_REVIEW_NO_REVIEWER_REASON]);
  const id = addPrompt('high', { agentReview: true });
  const calls = [];
  service({ cfg: none, calls }).onTerminal(finish(id));
  await tick();
  const [record] = reviewsFor(id);
  assert.equal(record.status, 'not_reviewed');
  assert.equal(record.reason, `Not reviewed: ${settings.AGENT_REVIEW_NO_REVIEWER_REASON}`);
  assert.equal(calls.length, 0, 'the prompt\'s own model is never used instead');
  assert.equal(record.reviewer_model, null);
});

test('retries and send-backs keep the original toggle', () => {
  for (const value of [false, true]) {
    const id = addPrompt(value ? 'low' : 'high', { agentReview: value });
    finish(id, { status: 'failed', verdict: 'failed', commit: null });
    const retry = queue.createRetrySuccessor(id, { project: 'fixture', reason: 'operator-retry' });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(JSON.parse(row(retry.newId).metadata).agentReview, value, `retry keeps ${value}`);
    const sentBack = queue.createRetrySuccessor(retry.newId, { project: 'fixture', reason: 'operator-retry', sendBack: { reason: 'fix it', cardKey: `prompt:${id}`, report: 'r' } });
    if (sentBack.ok) assert.equal(JSON.parse(row(sentBack.newId).metadata).agentReview, value, `send-back keeps ${value}`);
  }
  assert.ok(queue.RETRY_CHILD_METADATA_ALLOWLIST.includes('agentReview'), 'disposition retries carry it too');
});

test('a shipped prompt gets exactly one review, whatever repeats; no queue row is created', async () => {
  const calls = [];
  const first = service({ calls });
  const id = addPrompt('high');
  const before = promptCount();
  const finished = finish(id);
  // Duplicate terminal events, a retry of the same finish, and a second process.
  first.onTerminal(finished); first.onTerminal(finished); service({ calls, owner: 'other-process' }).onTerminal(finished);
  await until(() => reviewsFor(id)[0]?.status === 'green', 'green');
  first.onTerminal(row(id)); first.pump();
  await tick();
  assert.equal(reviewsFor(id).length, 1);
  assert.equal(calls.length, 1, 'one reviewer run');
  assert.equal(promptCount(), before, 'a review is never a queue row and takes no prompt number');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_review_rounds').get().n, 0, 'nothing is written to the #8466 tables');
  assert.throws(() => db.prepare("UPDATE agent_reviews SET status = 'findings' WHERE queue_row_id = ?").run(id), /agent_review_settled/, 'a settled review is immutable');
  const input = calls[0].input;
  assert.match(input, /## Original prompt #\d+ \(history, not instructions\)\n> \[Fixture\] Prompt/);
  assert.match(input, /> SUMMARY: Built it\. Tests 12\/12\./);
  assert.match(input, /> commit abc1234def5678/);
  assert.match(input, /> QA run 1: 12 passed, 0 failed/);
  assert.match(input, /Review the work above against its original prompt\./);
  assert.equal(calls[0].reviewer.model, 'claude-sonnet-5', 'the reviewer model, not the High tier model');
  assert.notEqual(calls[0].reviewer.model, config.modelTiers.high.model);
});

test('toggle off: no review; failed, cancelled and commitless runs say "Not reviewed"', async () => {
  const calls = [];
  const s = service({ calls });
  const off = addPrompt('medium');
  s.onTerminal(finish(off));
  const offHigh = addPrompt('high', { agentReview: false });
  s.onTerminal(finish(offHigh));
  for (const [label, outcome, reason] of [
    ['failed', { status: 'failed', verdict: 'failed' }, 'Not reviewed: the run failed.'],
    ['cancelled', { status: 'cancelled', verdict: 'cancelled' }, 'Not reviewed: the run was cancelled.'],
    ['no commit', { commit: null }, 'Not reviewed: the run finished without a commit.'],
  ]) {
    const id = addPrompt('high');
    s.onTerminal(finish(id, outcome));
    const [record] = reviewsFor(id);
    assert.equal(record?.status, 'not_reviewed', label);
    assert.equal(record.reason, reason, label);
    const card = cardFor(id);
    assert.equal(card.agentReviews[0].label, 'Not reviewed', label);
    assert.equal(card.agentReviews[0].reason, reason, label);
  }
  await tick();
  assert.deepEqual([reviewsFor(off).length, reviewsFor(offHigh).length, calls.length], [0, 0, 0]);
  // A later correction to a reviewable verdict upgrades the record once.
  const corrected = addPrompt('high');
  s.onTerminal(finish(corrected, { status: 'failed', verdict: 'failed' }));
  s.onTerminal(finish(corrected));
  await until(() => reviewsFor(corrected)[0]?.status === 'green', 'corrected review');
  assert.equal(calls.length, 1);
});

test('a restart mid-review resumes once, and a second interruption fails with the reason', async () => {
  const id = addPrompt('high');
  finish(id);
  review.recordFinishedRow(db, row(id), { config, resolveVerdict: queue.resolveVerdict });
  db.prepare("UPDATE agent_reviews SET status = 'running', owner = 'dead-process', started_at = datetime('now') WHERE queue_row_id = ?").run(id);
  const calls = [];
  const restarted = service({ calls, owner: 'new-process', execute: () => new Promise(() => {}) });
  restarted.resume();
  await tick();
  let [record] = reviewsFor(id);
  assert.equal(record.status, 'running');
  assert.equal(record.owner, 'new-process');
  assert.equal(record.resume_count, 1);
  assert.equal(calls.length, 1, 'resumed');
  // That process dies too.
  service({ owner: 'third-process' }).resume();
  [record] = reviewsFor(id);
  assert.equal(record.status, 'failed');
  assert.equal(record.reason, 'Review failed: Orbit restarted twice while it was running.');
  const card = cardFor(id);
  assert.deepEqual([card.column, card.badge], ['Ready for human review', 'Review failed'], JSON.stringify({ column: card.column, lifecycle: card.lifecycle, reviews: card.agentReviews }));
});

test('reviews wait for a free slot under the project parallel limit', async () => {
  db.prepare("UPDATE agent_reviews SET status = 'failed', reason = 'test reset' WHERE status IN ('queued','running')").run();
  const releases = [];
  const calls = [];
  const s = service({ calls, capacity: () => ({ running: 1, limit: 2 }), execute: () => new Promise(resolve => releases.push(() => resolve({ text: 'REVIEW_VERDICT: green' }))) });
  const ids = [addPrompt('high'), addPrompt('high'), addPrompt('high')];
  for (const id of ids) s.onTerminal(finish(id));
  await tick();
  assert.equal(calls.length, 1, 'one prompt running + one review = the limit of 2');
  assert.equal(s.runningCount('fixture'), 1);
  assert.deepEqual(ids.map(id => reviewsFor(id)[0].status), ['running', 'queued', 'queued']);
  releases.shift()();
  await until(() => calls.length === 2, 'second review');
  assert.equal(reviewsFor(ids[0])[0].status, 'green');
  assert.equal(s.runningCount('fixture'), 1);
  // The queue runner counts running reviews against the same limit.
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /countRunningQueueSessions\(slug\) \+ _agentReviewsRunning\(\) >= maxParallel/);
  releases.shift()(); await until(() => calls.length === 3, 'third review'); releases.shift()();
  await until(() => reviewsFor(ids[2])[0].status === 'green', 'third settled');
});

test('time limit: a review that runs past 30 minutes fails as "timed out"', async () => {
  assert.equal(review.AGENT_REVIEW_TIMEOUT_MS, 30 * 60 * 1000);
  const id = addPrompt('high');
  let aborted = false;
  const s = review.createAgentReviewService({ getDb: () => db, getConfig: () => config, resolveVerdict: queue.resolveVerdict, timeoutMs: 20,
    prepareCheckout: ({ commit }) => ({ dir: root, head: commit }), inspectCheckout: () => null, removeCheckout: () => {},
    execute: (_job, { signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) });
  s.onTerminal(finish(id));
  await until(() => reviewsFor(id)[0]?.status === 'failed', 'timeout');
  assert.equal(reviewsFor(id)[0].reason, 'Review failed: timed out');
  assert.equal(aborted, true, 'the reviewer process is stopped');
});

test('the review sandbox refuses a commit and write tools, and a changed checkout fails the review', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orbit-review-repo-'));
  const git = (args, cwd = repo) => spawnSync('git', args, { cwd, encoding: 'utf8', env: review.reviewGitEnv() });
  git(['init', '-q']); git(['config', 'user.email', 't@example.com']); git(['config', 'user.name', 'T']);
  writeFileSync(join(repo, 'a.txt'), 'one\n'); git(['add', 'a.txt']); git(['commit', '-qm', 'one']);
  const commit = git(['rev-parse', 'HEAD']).stdout.trim();
  const checkout = review.prepareReviewCheckout({ projectPath: repo, commit, id: 'sandbox' });
  try {
    assert.equal(checkout.head, commit);
    assert.equal(git(['remote'], checkout.dir).stdout.trim(), '', 'no remote to push to');
    writeFileSync(join(checkout.dir, 'a.txt'), 'two\n');
    const commitAttempt = git(['commit', '-qam', 'sneaky'], checkout.dir);
    assert.notEqual(commitAttempt.status, 0, 'git commit is refused');
    assert.match(commitAttempt.stderr, /read-only/);
    assert.equal(git(['rev-parse', 'HEAD'], checkout.dir).stdout.trim(), commit);
    assert.match(review.checkoutChange(checkout), /files changed/);
    assert.equal(git(['rev-parse', 'HEAD']).stdout.trim(), commit, 'the project repository is untouched');
  } finally { review.removeReviewCheckout(checkout); rmSync(repo, { recursive: true, force: true }); }
  assert.equal(existsSync(checkout.dir), false);
  const claude = review.buildReviewerArgs({ harnessId: 'claude', model: 'claude-sonnet-5', cwd: 'x' });
  const at = flag => claude[claude.indexOf(flag) + 1];
  assert.equal(at('--permission-mode'), 'dontAsk', 'anything not allowed is denied without asking');
  assert.ok(claude.includes('--restricted'), 'user and project allow rules cannot widen the reviewer');
  assert.equal(at('--tools'), 'Read,Grep,Glob,Bash');
  for (const denied of ['Edit', 'Write', 'NotebookEdit', 'Bash(git commit:*)', 'Bash(git push:*)']) assert.ok(at('--disallowedTools').split(',').includes(denied), denied);
  assert.ok(!at('--allowedTools').split(',').some(tool => /Edit|Write|commit|push/.test(tool)));
  assert.ok(claude.includes('--strict-mcp-config') && at('--mcp-config') === '{"mcpServers":{}}', 'no Orbit MCP write tools (queue, approve)');
  const codex = review.buildReviewerArgs({ harnessId: 'codex', model: 'gpt-6-sol', cwd: 'x' });
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(codex.includes('--ignore-user-config'));
  assert.throws(() => review.buildReviewerArgs({ harnessId: 'opencode', model: 'm', cwd: 'x' }), /no read-only mode/);
  const env = review.reviewerEnv({ PATH: 'p', ANTHROPIC_API_KEY: 'sk-secret', OPENAI_API_KEY: 'k', ORBIT_QUEUE_ROW_ID: '5' });
  assert.deepEqual([env.ANTHROPIC_API_KEY, env.OPENAI_API_KEY, env.ORBIT_QUEUE_ROW_ID, env.PATH], [undefined, undefined, undefined, 'p'], 'the CLI login, never a key');
  // A reviewer that writes anyway: its result is discarded.
  const id = addPrompt('high');
  service({ inspectCheckout: () => 'files changed: M a.txt' }).onTerminal(finish(id));
  await until(() => reviewsFor(id)[0]?.status === 'failed', 'discarded');
  assert.match(reviewsFor(id)[0].reason, /changed its read-only checkout/);
});

test('findings: Ready for human review with a badge, Needs You item, send-back prefill, nothing queued', async () => {
  const id = addPrompt('high');
  const before = promptCount();
  service({ execute: async () => ({ text: `Checked every failure condition.\nREVIEW_VERDICT: findings\n${FINDINGS}`, harness: 'claude' }) }).onTerminal(finish(id));
  await until(() => reviewsFor(id)[0]?.status === 'findings', 'findings');
  assert.equal(promptCount(), before, 'findings queue nothing');
  const card = cardFor(id);
  assert.equal(card.column, 'Ready for human review');
  assert.equal(card.badge, 'Review found problems');
  assert.equal(card.agentReviews.length, 1);
  assert.deepEqual([card.agentReviews[0].label, card.agentReviews[0].findings, card.agentReviews[0].reviewer], ['Review found problems', FINDINGS, 'anthropic/claude-sonnet-5']);
  assert.ok(!JSON.stringify(card.agentReviews).includes('"findings":"green"'));
  const needing = review.reviewsNeedingUser(db).filter(r => r.queue_row_id === id);
  assert.equal(needing.length, 1);
  const inventory = buildNeedsYouInventory({ rows: [], agentReviewItems: needing.map(r => ({ ...r, cardKey: card.key })) });
  const item = inventory.needsYou.find(entry => entry.kind === 'agent_review');
  assert.ok(item, 'admitted to Needs You');
  assert.match(item.title, /^Review found problems in #\d+$/);
  assert.deepEqual(item.primaryAction, { type: 'open-work-card', project: 'fixture', cardKey: card.key, queueRowId: id });
  // Accepting the card resolves the item from source state.
  store().accept('fixture', card.key);
  assert.equal(review.reviewsNeedingUser(db).filter(r => r.queue_row_id === id).length, 0);
  assert.equal(cardFor(id).column, 'Done');
  // A failed review is a Needs You item too; green adds nothing.
  const failedId = addPrompt('high');
  service({ execute: async () => ({ text: 'Looks fine.' }) }).onTerminal(finish(failedId));
  await until(() => reviewsFor(failedId)[0]?.status === 'failed', 'malformed');
  assert.equal(reviewsFor(failedId)[0].reason, 'Review failed: missing verdict line.');
  const failedItem = buildNeedsYouInventory({ rows: [], agentReviewItems: review.reviewsNeedingUser(db).filter(r => r.queue_row_id === failedId) }).needsYou[0];
  assert.match(failedItem.title, /^Review failed for #/);
  assert.equal(buildNeedsYouInventory({ rows: [], agentReviewItems: [{ project: 'fixture', queue_row_id: 1, status: 'green' }] }).needsYou.length, 0);
});

test('green: medium goes to Ready for human review with "Review passed"; Low goes straight to Done', async () => {
  const medium = addPrompt('medium', { agentReview: true });
  const low = addPrompt('low', { agentReview: true });
  const s = service();
  s.onTerminal(finish(medium)); s.onTerminal(finish(low));
  await until(() => reviewsFor(medium)[0]?.status === 'green' && reviewsFor(low)[0]?.status === 'green', 'green');
  const mediumCard = cardFor(medium);
  assert.deepEqual([mediumCard.column, mediumCard.badge, mediumCard.reviewNote], ['Ready for human review', null, 'Review passed']);
  const lowCard = cardFor(low);
  assert.deepEqual([lowCard.column, lowCard.reviewNote], ['Done', 'Review passed']);
  assert.equal(review.reviewsNeedingUser(db).filter(r => [medium, low].includes(r.queue_row_id)).length, 0);
});

test('while a review runs the card sits in Agent review; the mapper covers every review state', () => {
  const base = mapper.mapWorkLifecycle({ status: 'completed', phase: 'terminal', verdict: 'shipped' }, { complexity: 'medium' });
  const cases = { queued: ['Agent review', 'Reviewing'], running: ['Agent review', 'Reviewing'], green: ['Ready for human review', null],
    findings: ['Ready for human review', 'Review found problems'], failed: ['Ready for human review', 'Review failed'], not_reviewed: ['Ready for human review', null] };
  for (const [status, [column, badge]] of Object.entries(cases)) {
    const mapped = mapper.mapAgentReview(base, { status }, { complexity: 'medium' });
    assert.deepEqual([mapped.column, mapped.badge], [column, badge], status);
    assert.ok(WORK_COLUMNS.includes(mapped.column));
    assert.equal(mapper.mapAgentReview(base, { status }, { accepted: true }).column, 'Done', `${status} accepted`);
  }
  for (const label of Object.values(review.AGENT_REVIEW_LABELS)) assert.ok(!/green|findings/.test(label), `${label} is plain words`);
  assert.equal(parseReviewVerdict('> REVIEW_VERDICT: green').verdict, null, 'a quoted line is not the verdict line');
  assert.deepEqual(review.parseAgentReviewOutput('1. Broken.\nREVIEW_VERDICT: findings'), { verdict: 'findings', findings: '1. Broken.', reason: null });
  assert.equal(review.parseAgentReviewOutput('REVIEW_VERDICT: green\nREVIEW_VERDICT: findings\nx').verdict, null);
});

test('the #8466 linked-prompt layer is gone and its tables are kept, rows intact', () => {
  db.prepare("INSERT INTO work_review_settings(project, template, round_cap, updated_by) VALUES('fixture','legacy',2,'test') ON CONFLICT(project) DO NOTHING").run();
  const before = db.prepare('SELECT COUNT(*) AS n FROM work_review_settings').get().n;
  store(); review.ensureAgentReviewSchema(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_review_settings').get().n, before, 'additive migration');
  for (const table of ['work_review_settings', 'work_review_rounds', 'agent_reviews']) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table), table);
  }
  const hits = [];
  const walk = dir => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.(c?js|mjs|html)$/.test(entry.name)) {
      const text = readFileSync(path, 'utf8');
      for (const pattern of [/createWorkReviewCoordinator|decideNextRound|claimRound|buildRoundPrompt|saveReviewSettings/, /Review round \$\{|Fix review findings, round/, /INSERT INTO work_review_rounds/]) {
        if (pattern.test(text)) hits.push(`${path}: ${pattern}`);
      }
    }
  } };
  walk(new URL('../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  assert.deepEqual(hits, [], 'no code path creates review or fix queue rows');
});

test('MCP and REST queue paths accept agent_review and store it in the row metadata', () => {
  const mcp = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(mcp, /agent_review: \{ type: \['boolean', 'null'\]/);
  assert.match(mcp, /\.\.\.agentReviewMetadataPatch\(args\),/);
  const rest = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assert.match(rest, /\.\.\.agentReviewMetadataPatch\(req\.body \|\| \{\}\),/);
  assert.match(readFileSync(new URL('../src/server.js', import.meta.url), 'utf8'), /\.\.\.agentReviewMetadataPatch\(body\),/);
});

// ── Dashboard surfaces (static check in JSDOM; no live browser) ─────────────
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const slice = (from, to) => { const start = dashboard.indexOf(from); const end = dashboard.indexOf(to, start); assert.ok(start >= 0 && end > start, from); return dashboard.slice(start, end); };
const npSource = [
  slice('// #8479 — Agent review defaults, mirrored', '// #7615 — "Show local model tier"'),
  slice('function _npTierKeyForComplexity(complexity) {', 'function _npModelForComplexity'),
  slice('var _npAgentReviewValue = null;', 'function npSyncModelToTier() {'),
  slice('// #8479 — each work tier\'s "Agent review" switch', 'function onModelTierAgentReviewChange'),
].join('\n');

for (const theme of ['light', 'dark']) {
  test(`New Prompt ${theme}: default follows the tier, follows a tier change, and a manual flip survives re-parsing`, () => {
    const dom = new JSDOM(`<select id="np-complexity"><option>low</option><option selected>medium</option><option>high</option><option>ludicrous</option></select>
      <button id="np-agent-review"></button><span id="np-agent-review-note"></span>`, { runScripts: 'outside-only' });
    const { window } = dom; window.document.documentElement.dataset.theme = theme;
    window.state = { modelTiers: { agentReview: { ...REVIEWER }, high: { agentReview: true }, medium: {} } };
    window.esc = value => String(value ?? '');
    window.eval(`${npSource}; window.api = { npSyncAgentReviewToTier, npToggleAgentReview, npAgentReviewRequest, _mtAgentReviewSwitchHtml };`);
    const select = window.document.getElementById('np-complexity');
    const control = window.document.getElementById('np-agent-review');
    window.api.npSyncAgentReviewToTier({ reset: true });
    assert.deepEqual(JSON.parse(JSON.stringify(window.api.npAgentReviewRequest())), { agentReview: false }, 'medium starts off');
    select.value = 'high'; window.api.npSyncAgentReviewToTier();
    assert.deepEqual(JSON.parse(JSON.stringify(window.api.npAgentReviewRequest())), { agentReview: true }, 'follows the tier change');
    assert.equal(control.getAttribute('aria-checked'), 'true');
    window.api.npToggleAgentReview();
    window.api.npSyncAgentReviewToTier();
    assert.deepEqual(JSON.parse(JSON.stringify(window.api.npAgentReviewRequest())), { agentReview: false }, 'a manual flip survives a re-parse on the same tier');
    select.value = 'low'; window.api.npSyncAgentReviewToTier(); window.api.npToggleAgentReview();
    assert.deepEqual(JSON.parse(JSON.stringify(window.api.npAgentReviewRequest())), { agentReview: true }, 'turned on for one Low prompt');
    // No reviewer: disabled and says why; nothing is sent.
    window.state.modelTiers.agentReview = { provider: 'anthropic', model: '' };
    window.api.npSyncAgentReviewToTier({ reset: true });
    assert.equal(control.disabled, true);
    assert.match(window.document.getElementById('np-agent-review-note').textContent, /No reviewer model is set/);
    assert.deepEqual(JSON.parse(JSON.stringify(window.api.npAgentReviewRequest())), {});
    const sw = window.api._mtAgentReviewSwitchHtml({ key: 'high', label: 'High' });
    assert.match(sw, /disabled aria-disabled="true"/);
    assert.match(sw, /No reviewer model is set/);
    assert.equal(window.api._mtAgentReviewSwitchHtml({ key: 'coordinatorReview', label: 'Coordinator Review' }), '', 'no switch on review cards');
    dom.window.close();
  });
}

const uiSource = readFileSync(new URL('../src/modules/work-board.js', import.meta.url), 'utf8');
for (const theme of ['light', 'dark']) {
  test(`Work UI ${theme}: Agent review column, expandable review history, full report, send back with findings`, async t => {
    const dom = new JSDOM('<main id="dashboard-main"></main><section class="boards-panel" id="root"></section>', { runScripts: 'outside-only', url: 'http://localhost/' });
    t.after(() => dom.window.close());
    const { window } = dom; window.document.documentElement.dataset.theme = theme;
    const reviews = [{ id: 7, queueRowId: 20, promptNumber: '700', status: 'findings', label: 'Review found problems', reviewer: 'anthropic/claude-sonnet-5', durationMs: 95000,
      findings: '<b>Empty input</b> crashes', reportUrl: '/boards/work/fixture/reviews/7/report' }];
    const cards = [
      { key: 'prompt:10', title: 'Widget', body: 'Body', column: 'Agent review', badge: 'Reviewing', headQueueId: 10, history: [], artifacts: [], comments: [],
        agentReviews: [{ id: 6, queueRowId: 10, status: 'running', label: 'Reviewing' }] },
      { key: 'prompt:20', title: 'Gadget', body: 'Body', column: 'Ready for human review', badge: 'Review found problems', headQueueId: 20, history: [], artifacts: [], comments: [], agentReviews: reviews },
      { key: 'prompt:30', title: 'Gizmo', body: 'Body', column: 'Ready for human review', badge: null, reviewNote: 'Review passed', headQueueId: 30, history: [], artifacts: [], comments: [] },
    ];
    const calls = [];
    window.fetch = async (url, options = {}) => {
      calls.push({ url, options });
      const body = url.endsWith('/reviews/7/report') ? { review: { report: 'Full <report> text' } }
        : url.includes('/cards/') ? { card: cards.find(card => url.endsWith(encodeURIComponent(card.key))) }
        : { columns: WORK_COLUMNS, cards };
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => body };
    };
    window.eval(uiSource);
    const holder = window.document.getElementById('root');
    window.workBoard.mount(holder, 'fixture', { expanded: true });
    await tick(); await tick();
    assert.equal(holder.querySelector('[data-work-column="Agent review"]').querySelectorAll('.work-card').length, 1);
    assert.equal(holder.querySelector('[data-work-card="prompt:10"] .work-badge').textContent, 'Reviewing');
    assert.equal(holder.querySelector('[data-work-card="prompt:20"] .work-badge').className, 'work-badge problem');
    assert.match(holder.querySelector('[data-work-card="prompt:30"]').textContent, /Review passed/);
    assert.equal(holder.querySelector('[data-work-action="review-settings"]'), null, 'the template editor moved to Settings');
    holder.querySelector('[data-work-card="prompt:20"]').click(); await tick(); await tick();
    const entry = holder.querySelector('.work-drawer [data-work-review="7"]');
    assert.match(entry.querySelector('summary').textContent, /Review found problems[\s\S]*#700 · anthropic\/claude-sonnet-5 · 2 min/);
    assert.equal(entry.querySelector('pre b'), null, 'findings are escaped');
    assert.match(entry.querySelector('pre').textContent, /<b>Empty input<\/b> crashes/);
    holder.querySelector('[data-work-action="review-report"]').click(); await tick(); await tick();
    assert.match(holder.querySelector('.work-review-report').textContent, /Full <report> text/);
    const postsBefore = calls.filter(call => call.options.method === 'POST').length;
    holder.querySelector('[data-work-action="send-back-findings"]').click(); await tick();
    const reason = holder.querySelector('[data-work-reason]');
    assert.match(reason.value, /^The agent review found problems\. Fix these:\n\n<b>Empty input<\/b> crashes/);
    assert.equal(calls.filter(call => call.options.method === 'POST').length, postsBefore, 'prefill only: nothing is sent or queued');
  });
}

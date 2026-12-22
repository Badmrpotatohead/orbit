// #8587 — Agent Scorecard 4: everyday-run rows through the corpus pipeline.
//
// FIRST: nothing is sent without everyday consent. The consent matrix (both off,
// both on, benchmark on with everyday off, everyday on with benchmark off) is
// checked against the actual outbound request bodies of the real delivery code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/corpus-everyday-8587-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ settings: {}, projects: {}, tokens: [] }));

const { createCorpusConsentService } = await import('../src/benchmark-corpus-consent.js');
const { createCorpusContributionOutbox } = await import('../src/benchmark-corpus-outbox.js');
const { createCorpusContributionDelivery } = await import('../src/benchmark-corpus-delivery.js');
const { everydayDurationBucket, extractEverydayContribution, countRunToolErrors } = await import('../src/benchmark-corpus-everyday.js');
const { EVERYDAY_EXACT_KEYS, validateEverydayContribution, validateAnyCorpusContribution } = await import('../src/benchmark-corpus-schema.js');
const { corpusBoardQuery, fetchCorpusBoard } = await import('../src/benchmark-corpus-boards.js');
const { buildRunScorecard, recordRunScorecardForRow } = await import('../src/agent-scorecard/runs.js');
const { ensureAgentScorecardSchema } = await import('../src/agent-scorecard/record.js');

const clone = (value) => structuredClone(value);
const SECRET_PROMPT = 'Fix the bug in D:\\Secret\\ProjectZebra\\payroll.py using password hunter2';
const EMPTY_STATE = { version: 3, contributionDefault: false, pendingRemoteRevoke: null, remoteRevokeCompleted: false, entries: [], pendingConsent: [] };

function memoryOutbox() {
  let persisted = null;
  const outbox = createCorpusContributionOutbox({
    load: () => clone(persisted ?? EMPTY_STATE),
    save: (next) => { persisted = clone(next); },
  });
  return { outbox, persisted: () => clone(persisted) };
}

function reply(status, body = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => clone(body) };
}

// The consent service talks to the outbox through this adapter (the same shape as
// its default one); every method is the real outbox's.
const adapter = (outbox) => ({
  getContributionDefault: () => outbox.getContributionDefault(),
  getStatus: () => outbox.getStatus(),
  listPending: () => outbox.listPendingCorpusContributions(),
  writeMany: (entries, options) => outbox.writeCorpusContributions(entries, options),
  setContributionDefault: (enabled) => outbox.setContributionDefault(enabled),
  getEverydayDefault: () => outbox.getEverydayDefault(),
  setEverydayDefault: (enabled) => outbox.setEverydayDefault(enabled),
  writeEveryday: (contribution, runId) => outbox.writeEverydayContribution(contribution, runId),
  revoke: () => outbox.beginRemoteRevoke(),
  attachReview: (options) => outbox.attachReview(options),
  stagePendingConsent: (options) => outbox.stagePendingConsent(options),
  listPendingConsent: (jobId) => outbox.listPendingConsent(jobId),
  attachPendingConsentReview: (options) => outbox.attachPendingConsentReview(options),
  resolvePendingConsent: (jobId, options) => outbox.resolvePendingConsent(jobId, options),
});

// The real consent service, outbox and delivery, with only the network replaced.
function pipeline({ responder = () => reply(201, { accepted: 1 }) } = {}) {
  const { outbox, persisted } = memoryOutbox();
  const requests = [];
  const delivery = createCorpusContributionDelivery({
    outbox,
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
      return responder(requests.length);
    },
    getApiKey: async () => 'sk_fixture',
    setTimer: () => ({ unref() {} }),
  });
  const service = createCorpusConsentService({ outbox: adapter(outbox), onQueued: () => delivery.flush() });
  const quiet = createCorpusConsentService({ outbox: adapter(outbox), onQueued: () => {} });
  return { outbox, persisted, delivery, service, quiet, requests };
}

const queueRow = (over = {}) => ({
  id: 41, project: 'secret-project', status: 'completed', verdict: 'shipped', terminal_reason: null,
  metadata: JSON.stringify({ resolvedProvider: 'anthropic', resolvedModel: 'claude-sonnet-5-5', resolvedRunner: 'claude-code', requestedComplexity: 'medium' }),
  model: 'claude-sonnet-5-5', created_at: '2026-11-27 11:00:00', started_at: '2026-11-27 11:00:10',
  completed_at: '2026-11-27 11:08:10', entry_type: 'prompt', ...over,
});
const scorecard = (row = queueRow()) =>
  buildRunScorecard({ ...row, content: SECRET_PROMPT }, { recordsStartedAt: '2026-11-01T00:00:00.000Z' });
const OPTIONS = { toolErrorCount: 2, orbitVersion: '2.163.77' };
const finishRun = (service, row = queueRow()) => service.contributeEverydayRun(row, scorecard(row), OPTIONS);
const stageBenchmarkRun = (service) => service.stageCompletedRun(
  { timingMs: { total: 10 }, provider: 'anthropic', model: 'claude-sonnet-5-5' },
  { consentKey: 'job-1', prompt: 'fix a bug', runId: '7' },
);
const settle = () => new Promise((resolve) => setImmediate(resolve));
const posts = (requests) => requests.filter((request) => request.method === 'POST');

// ── FIRST: the consent matrix, on the outbound request ─────────────────────

test('both consents off: nothing is queued and no request is made', async () => {
  const { service, requests, persisted, delivery } = pipeline();
  assert.equal(finishRun(service), null);
  stageBenchmarkRun(service);
  await delivery.flush();
  await settle();
  assert.equal(requests.length, 0);
  assert.equal(persisted()?.entries?.length ?? 0, 0);
});

test('both consents on: the benchmark row and the everyday row are both sent, each as its own type', async () => {
  const { service, requests, delivery } = pipeline();
  service.updateDefault(true);
  service.updateEverydayDefault(true);
  assert.ok(stageBenchmarkRun(service));
  assert.ok(finishRun(service));
  await delivery.flush();
  await settle();
  await delivery.flush();
  const sent = posts(requests);
  assert.equal(sent.length, 2);
  assert.equal(sent.filter((request) => request.body.contributionType === 'everyday').length, 1);
  const benchmark = sent.filter((request) => !('contributionType' in request.body));
  assert.equal(benchmark.length, 1);
  assert.equal(benchmark[0].body.mode, 'api');
});

test('benchmark consent on, everyday off: only the benchmark row is sent', async () => {
  const { service, requests, delivery } = pipeline();
  service.updateDefault(true);
  assert.ok(stageBenchmarkRun(service));
  assert.equal(finishRun(service), null);
  await delivery.flush();
  await settle();
  const sent = posts(requests);
  assert.equal(sent.length, 1);
  assert.equal('contributionType' in sent[0].body, false);
});

test('everyday consent on, benchmark off: only the everyday row is sent and the benchmark run still waits for its own choice', async () => {
  const { service, requests, delivery } = pipeline();
  service.updateEverydayDefault(true);
  stageBenchmarkRun(service);
  assert.ok(finishRun(service));
  await delivery.flush();
  await settle();
  const sent = posts(requests);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.contributionType, 'everyday');
  assert.equal(service.getState('job-1').awaitingChoice, true);
});

test('the outbox refuses an everyday row itself when consent is off', () => {
  const { outbox } = memoryOutbox();
  const contribution = extractEverydayContribution(queueRow(), scorecard(), { orbitVersion: '2.163.77' });
  assert.equal(outbox.writeEverydayContribution(contribution, 41), 0);
  assert.equal(outbox.getStatus().savedCount, 0);
});

test('turning everyday consent off withdraws rows that have not been sent', () => {
  const { quiet, outbox } = pipeline();
  quiet.updateEverydayDefault(true);
  assert.ok(finishRun(quiet));
  assert.equal(outbox.getStatus().savedCount, 1);
  quiet.updateEverydayDefault(false);
  assert.equal(outbox.getStatus().savedCount, 0);
  assert.equal(outbox.getStatus().everydayDefault, false);
});

// ── the row has only allowed fields ────────────────────────────────────────

test('an everyday row has exactly the defined fields and carries no prompt, path or project text', () => {
  const row = queueRow({
    terminal_reason: JSON.stringify({ state: 'VERIFICATION_FAILED', failureClass: 'timeout' }),
    verdict: 'failed', status: 'failed',
  });
  const contribution = extractEverydayContribution(row, scorecard(row), { toolErrorCount: 3, orbitVersion: '2.163.77' });
  assert.deepEqual(Object.keys(contribution).sort(), [...EVERYDAY_EXACT_KEYS].sort());
  assert.equal(contribution.contributionType, 'everyday');
  assert.equal(contribution.outcome, 'failed');
  assert.equal(contribution.stuck, true);
  assert.equal(contribution.toolErrorCount, 3);
  assert.equal(contribution.durationBucket, '5-15m');
  assert.equal(contribution.complexity, 'medium');
  const text = JSON.stringify(contribution);
  for (const leaked of ['Secret', 'ProjectZebra', 'payroll', 'hunter2', 'secret-project', 'D:\\']) {
    assert.equal(text.includes(leaked), false, `${leaked} must not appear in the row`);
  }
});

test('the schema rejects extra fields, free text and out-of-enum values', () => {
  const good = extractEverydayContribution(queueRow(), scorecard(), { orbitVersion: '2.163.77' });
  assert.doesNotThrow(() => validateEverydayContribution(good));
  assert.doesNotThrow(() => validateAnyCorpusContribution(good));
  const bad = (change) => ({ ...clone(good), ...change });
  assert.throws(() => validateEverydayContribution(bad({ prompt: 'x' })), /unknown key/);
  assert.throws(() => validateEverydayContribution(bad({ project: 'secret-project' })), /unknown key/);
  assert.throws(() => validateEverydayContribution(bad({ intent: 'x' })), /unknown key/);
  assert.throws(() => validateEverydayContribution(bad({ model: 'a model name with spaces and a path D:\\x' })), /identifier token/);
  assert.throws(() => validateEverydayContribution(bad({ taskCategory: 'payroll' })), /out-of-enum/);
  assert.throws(() => validateEverydayContribution(bad({ fault: 'me' })), /out-of-enum/);
  assert.throws(() => validateEverydayContribution(bad({ outcome: 'shipped', fault: 'agent' })), /shipped run has no fault/);
  assert.throws(() => validateEverydayContribution(bad({ stuck: 'yes' })), /boolean/);
  assert.throws(() => validateEverydayContribution(bad({ toolErrorCount: -1 })), /non-negative/);
  assert.throws(() => validateEverydayContribution(bad({ orbitVersion: 'secret' })), /version/);
  const missing = clone(good);
  delete missing.harness;
  assert.throws(() => validateEverydayContribution(missing), /missing key/);
  assert.throws(() => validateEverydayContribution(bad({ contributionType: 'benchmark' })), /out-of-enum/);
});

test('duration buckets, unknown labels and unusual complexity are normalised, never passed through', () => {
  assert.equal(everydayDurationBucket('2026-11-27 11:00:00', '2026-11-27 11:00:30'), '<1m');
  assert.equal(everydayDurationBucket('2026-11-27 11:00:00', '2026-11-27 11:03:00'), '1-5m');
  assert.equal(everydayDurationBucket('2026-11-27 11:00:00', '2026-11-27 11:30:00'), '15-60m');
  assert.equal(everydayDurationBucket('2026-11-27 11:00:00', '2026-11-27 13:00:00'), '1-4h');
  assert.equal(everydayDurationBucket('2026-11-27 11:00:00', '2026-11-27 16:00:00'), '4h+');
  assert.equal(everydayDurationBucket(null, null), 'unknown');
  const row = queueRow({ metadata: JSON.stringify({ resolvedProvider: 'my secret provider!', requestedComplexity: 'enormous' }) });
  const contribution = extractEverydayContribution(row, scorecard(row), { orbitVersion: '2.163.77' });
  assert.equal(contribution.provider, 'unknown');
  assert.equal(contribution.complexity, 'unknown');
});

test('an unshipped run carries its fault and a shipped run carries none', () => {
  const failed = queueRow({ status: 'failed', verdict: 'failed', terminal_reason: JSON.stringify({ state: 'AUTH_FAILED' }) });
  assert.equal(extractEverydayContribution(failed, scorecard(failed), { orbitVersion: '2.163.77' }).fault, 'external');
  assert.equal(extractEverydayContribution(queueRow(), scorecard(), { orbitVersion: '2.163.77' }).fault, null);
});

// ── outbox, delivery retry, de-duplication ─────────────────────────────────

test('one row per run: the same run finishing twice is queued once', () => {
  const { quiet, outbox } = pipeline();
  quiet.updateEverydayDefault(true);
  assert.ok(finishRun(quiet));
  assert.equal(finishRun(quiet), null);
  assert.equal(outbox.getStatus().savedCount, 1);
});

test('a server error keeps the row and a later attempt sends it', async () => {
  const { service, outbox, delivery, requests } = pipeline({
    responder: (n) => (n === 1 ? reply(500, { error: 'boom' }) : reply(201, { accepted: 1 })),
  });
  service.updateEverydayDefault(true);
  assert.ok(finishRun(service));
  await delivery.flush();
  await settle();
  assert.equal(outbox.getStatus().pendingCount, 1);
  assert.equal(outbox.getStatus().sentCount, 0);
  assert.equal(outbox.getStatus().lastDeliveryError.code, 'server');
  assert.ok(outbox.getState().entries[0].delivery.nextAttemptAt, 'a backoff time is recorded');
  // Skip the backoff: claim the row as if it were due, then hand it back untouched.
  const claim = outbox.claimPending({ attemptId: 'due', now: '2999-01-01T00:00:00.000Z' });
  assert.equal(claim.contribution.contributionType, 'everyday');
  outbox.releaseClaim({ contributionId: claim.contribution.id, attemptId: 'due', state: 'pending', restoreAttempt: true });
  await delivery.flush();
  assert.equal(outbox.getStatus().sentCount, 1);
  assert.equal(posts(requests).length, 2);
});

test('a server that does not know everyday rows yet keeps them for later instead of discarding them', async () => {
  const { service, outbox, delivery } = pipeline({
    responder: () => reply(400, { error: 'invalid', message: 'contribution.contributionType: unknown key' }),
  });
  service.updateEverydayDefault(true);
  assert.ok(finishRun(service));
  await delivery.flush();
  await settle();
  assert.equal(outbox.getStatus().failedCount, 0);
  assert.equal(outbox.getStatus().pendingCount, 1);
  assert.equal(outbox.getStatus().lastDeliveryError.code, 'deployment_mismatch');
});

test('a genuine schema rejection is permanent and the row is not sent again', async () => {
  const { service, outbox, delivery, requests } = pipeline({
    responder: () => reply(422, { error: 'invalid', message: 'contribution.outcome: out-of-enum value' }),
  });
  service.updateEverydayDefault(true);
  assert.ok(finishRun(service));
  await delivery.flush();
  await settle();
  assert.equal(outbox.getStatus().failedCount, 1);
  await delivery.flush();
  assert.equal(posts(requests).length, 1);
});

test('an everyday row never gets a review, even when a benchmark review arrives for the same ids', () => {
  const { quiet, outbox } = pipeline();
  quiet.updateEverydayDefault(true);
  finishRun(quiet);
  const review = { gradeStatus: 'graded', goalsVerified: 1, goalsTotal: 1, quality: 90 };
  assert.equal(outbox.attachReview({ jobId: 'everyday', runId: '41', review }), 0);
  assert.equal('review' in outbox.getState().entries[0].contribution, false);
});

test('state written before everyday consent existed loads with everyday off', () => {
  const { outbox } = memoryOutbox();
  assert.equal(outbox.getStatus().everydayDefault, false);
  assert.equal(outbox.getEverydayDefault(), false);
});

// ── revoke ─────────────────────────────────────────────────────────────────

test('revoking removes queued everyday rows, turns both consents off and asks the server to delete sent rows', async () => {
  const { service, quiet, outbox, delivery, requests } = pipeline();
  service.updateEverydayDefault(true);
  assert.ok(finishRun(service));
  await delivery.flush();
  await settle();
  assert.equal(outbox.getStatus().sentCount, 1);
  assert.ok(finishRun(quiet, queueRow({ id: 42 })));
  const result = service.revoke();
  assert.equal(result.removed, 2);
  assert.equal(outbox.getStatus().savedCount, 0);
  assert.equal(outbox.getStatus().everydayDefault, false);
  assert.equal(outbox.getStatus().contributionDefault, false);
  await delivery.requestRemoteRevoke();
  assert.equal(requests.at(-1).method, 'DELETE');
  assert.match(requests.at(-1).url, /\/api\/benchmark\/corpus\/contributions$/);
  assert.equal(outbox.getStatus().remoteRevokeCompleted, true);
  assert.equal(finishRun(service), null, 'after a revoke nothing is queued until consent is given again');
});

// ── the real run-finish path, and the community board source filter ────────

function scorecardDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT, verdict TEXT, terminal_reason TEXT,
    metadata TEXT, model TEXT, created_at TEXT, started_at TEXT, completed_at TEXT, entry_type TEXT DEFAULT 'prompt')`);
  ensureAgentScorecardSchema(db, { now: Date.parse('2026-11-01T00:00:00Z') });
  return db;
}

test('a finished run reaches the corpus through the scorecard recorder only with consent; tool errors are a count', async () => {
  const db = scorecardDb();
  const row = queueRow();
  db.prepare(`INSERT INTO prompts (id, project, content, status, verdict, terminal_reason, metadata, model, created_at, started_at, completed_at)
    VALUES (@id, @project, @content, @status, @verdict, @terminal_reason, @metadata, @model, @created_at, @started_at, @completed_at)`)
    .run({ ...row, content: SECRET_PROMPT });
  const insertCall = db.prepare(`INSERT INTO agent_tool_calls (started_at, finished_at, duration_ms, transport, tool, result, run_id, logging, intent, args_value)
    VALUES ('2026-11-27T11:01:00Z', '2026-11-27T11:01:01Z', 1, 'local', 'orbit_read_file', ?, 41, 'shape', 'read the payroll file', '{"path":"Secret"}')`);
  insertCall.run('error');
  insertCall.run('ok');
  insertCall.run('refused');
  assert.equal(countRunToolErrors(db, 41), 2);

  const hook = (service) => (r, c) => service.contributeEverydayRun(r, c, { toolErrorCount: countRunToolErrors(db, r.id), orbitVersion: '2.163.77' });

  const off = pipeline();
  recordRunScorecardForRow(db, 41, { onRecorded: hook(off.service) });
  assert.equal(off.outbox.getStatus().savedCount, 0, 'consent off: nothing queued');

  const on = pipeline();
  on.service.updateEverydayDefault(true);
  recordRunScorecardForRow(db, 41, { onRecorded: hook(on.service) });
  await on.delivery.flush();
  await settle();
  const sent = posts(on.requests);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.toolErrorCount, 2);
  assert.equal(sent[0].body.durationBucket, '5-15m');
  const text = JSON.stringify(sent[0].body);
  for (const leaked of ['Secret', 'payroll', 'hunter2', 'secret-project', 'orbit_read_file']) assert.equal(text.includes(leaked), false);
});

test('a failing corpus step never fails the scorecard write', () => {
  const db = scorecardDb();
  db.prepare(`INSERT INTO prompts (id, project, content, status, verdict, metadata, created_at)
    VALUES (1, 'p', 'c', 'completed', 'shipped', '{}', '2026-11-27 11:00:00')`).run();
  assert.equal(recordRunScorecardForRow(db, 1, { onRecorded: () => { throw new Error('corpus down'); } }), true);
});

test('the community board filters by source: benchmark, everyday or all', async () => {
  assert.equal(corpusBoardQuery(), '', 'a call that names no source sends none');
  assert.equal(corpusBoardQuery({ source: 'everyday' }), '?source=everyday');
  assert.equal(corpusBoardQuery({ source: 'all', category: 'bug-fix' }), '?source=all&category=bug-fix');
  assert.throws(() => corpusBoardQuery({ source: 'private' }), TypeError);
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return reply(200, { access: { tier: 'baseline' }, models: [] }); };
  for (const source of ['benchmark', 'everyday', 'all']) {
    await fetchCorpusBoard({ source, fetchImpl, getApiKey: async () => 'sk_fixture', apiBaseUrl: 'https://fixture.invalid' });
  }
  assert.deepEqual(calls, [
    'https://fixture.invalid/api/benchmark/corpus/boards?source=benchmark',
    'https://fixture.invalid/api/benchmark/corpus/boards?source=everyday',
    'https://fixture.invalid/api/benchmark/corpus/boards?source=all',
  ]);
});

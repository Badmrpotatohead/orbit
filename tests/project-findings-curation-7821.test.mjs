import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { markProjectFinding } from '../src/project-findings.js';
import {
  WIKI_CURATOR_BILLING_ENABLED, buildWikiCurationInput, cancelWikiCurationPass,
  buildWikiCurationSystemPrompt, WIKI_CURATOR_PROPOSAL_SCHEMA,
  WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS, WIKI_CURATOR_TYPES,
  createWikiCurationEstimateController,
  createWikiCurationJobController, estimateWikiCurationCost,
  applyPendingWikiCurationProposals, applyWikiCurationProposal, curatorFailure, ensureProjectFindingsCurationSchema,
  evaluateWikiCurationGate, listWikiCuration, recordMonthlyWikiCurationSkip,
  runManualWikiCurationPass, runMonthlyWikiCurationPass, storeWikiCurationProposals, undoWikiCurationEvent,
} from '../src/project-findings-curation.js';

const commit = 'a'.repeat(40);
const evidence = id => JSON.stringify([{ path: `src/${id}.js`, commit }]);

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT)`);
  ensureProjectFindingsCurationSchema(db);
  const add = (id, assertion, { project = 'orbit', citeCount = 0, status = 'confirmed' } = {}) => {
    db.prepare(`INSERT INTO project_findings
      (id, project, assertion, kind, scope, evidence, status, fingerprint, cite_count)
      VALUES (?, ?, ?, 'constraint', 'project', ?, ?, ?, ?)`).run(id, project, assertion, evidence(id), status, id, citeCount);
  };
  const row = id => db.prepare('SELECT * FROM project_findings WHERE id = ?').get(id);
  const propose = (type, ids, action = {}, reason = 'Curator explanation') => {
    const result = storeWikiCurationProposals(db, { project: 'orbit', proposals: [{ type, finding_ids: ids, action, reason }] });
    assert.equal(result.proposals[0].error, undefined);
    return result.proposals[0].id;
  };
  return { db, add, row, propose };
}

test('automatic merge keeps the most-cited survivor verbatim, carries citations, and undoes in one step', () => {
  const { db, add, row, propose } = fixture();
  add('a', 'Git push denied', { citeCount: 2 });
  add('b', 'The session denies git push', { citeCount: 4 });
  db.prepare("UPDATE project_findings SET detail = 'Original survivor detail' WHERE id = 'b'").run();
  db.prepare(`INSERT INTO project_findings_events (finding_id, project, action, actor)
    VALUES ('b', 'orbit', 'cited', 'agent')`).run();
  const id = propose('merge', ['a', 'b'], { survivor_id: 'a', wording: 'Git push is denied in this session.' });
  assert.equal(applyWikiCurationProposal(db, { project: 'orbit', id, passId: 'pass-1' }).status, 'applied');
  assert.equal(row('b').assertion, 'The session denies git push');
  assert.equal(row('b').detail, 'Original survivor detail');
  assert.equal(row('a').status, 'retired');
  assert.match(row('a').status_reason, /Merged into b/);
  assert.equal(row('b').cite_count, 6);
  assert.equal(db.prepare("SELECT count(*) AS n FROM project_findings_events WHERE finding_id = 'b' AND action = 'cited'").get().n, 1);
  const event = db.prepare('SELECT * FROM project_findings_curation_events WHERE proposal_id = ?').get(id);
  assert.equal(event.action, 'applied');
  assert.equal(event.pass_id, 'pass-1');
  assert.equal(undoWikiCurationEvent(db, { project: 'orbit', id: event.id }).status, 'undone');
  assert.equal(row('a').status, 'confirmed');
  assert.equal(row('b').cite_count, 4);
  db.close();
});

test('automatic archive, move, contradiction, and unavailable target have the required outcomes and undo', () => {
  const { db, add, row, propose } = fixture();
  add('archive', 'Old HEAD snapshot'); add('move', 'Wrong project finding'); add('left', 'Contradiction one'); add('right', 'Contradiction two'); add('topic-left', 'Topic one'); add('topic-right', 'Topic two'); add('skip', 'No target');
  const archived = propose('expired_snapshot', ['archive'], {});
  const moved = propose('wrong_project', ['move'], { target_project: 'other' });
  const contradiction = propose('contradiction', ['left', 'right'], {});
  const topic = propose('topic_group', ['topic-left', 'topic-right'], { topic: 'Git' });
  const skipped = propose('wrong_project', ['skip'], { target_project: 'missing' });
  const results = applyPendingWikiCurationProposals(db, { project: 'orbit', passId: 'pass-2', projects: { other: { id: 'other-id' } } });
  assert.equal(results.filter(result => result.status === 'applied').length, 4);
  assert.ok(row('archive').archived_at);
  markProjectFinding(db, { project: 'orbit', id: 'archive', action: 'cited', runId: 42, actor: 'agent' });
  assert.equal(row('archive').archived_at, null, 'citation unarchives an automatic snapshot archive');
  assert.equal(row('move').project, 'other');
  assert.equal(row('move').status, 'lead');
  assert.equal(row('left').status, 'confirmed');
  assert.equal(row('right').status, 'confirmed');
  assert.equal(row('topic-left').status, 'confirmed');
  assert.equal(db.prepare('SELECT action FROM project_findings_curation_events WHERE proposal_id = ?').get(topic).action, 'recorded');
  assert.equal(db.prepare('SELECT status FROM project_findings_curation_proposals WHERE id = ?').get(skipped).status, 'skipped');
  const archiveEvent = db.prepare('SELECT id FROM project_findings_curation_events WHERE proposal_id = ? AND action = ?').get(archived, 'applied');
  const moveEvent = db.prepare('SELECT id FROM project_findings_curation_events WHERE proposal_id = ? AND action = ?').get(moved, 'applied');
  assert.equal(undoWikiCurationEvent(db, { project: 'orbit', id: archiveEvent.id }).status, 'undone');
  assert.equal(undoWikiCurationEvent(db, { project: 'orbit', id: moveEvent.id }).status, 'undone');
  assert.equal(row('archive').archived_at, null);
  assert.equal(row('move').project, 'orbit');
  db.close();
});

test('activity and corpus gate records monthly skips with counts; confirmed count is irrelevant', () => {
  const { db, add } = fixture();
  for (let i = 0; i < 20; i += 1) db.prepare(`INSERT INTO project_findings_runs (project, run_id, mode) VALUES ('orbit', ?, 'on')`).run(i + 1);
  for (let i = 0; i < 11; i += 1) add(`f${i}`, `Topic${i}`);
  let gate = evaluateWikiCurationGate(db, { project: 'orbit' });
  assert.equal(gate.counts.dispatchedRuns, 20);
  assert.equal(gate.counts.findingChanges, 11);
  assert.equal(gate.due, false);
  assert.equal(gate.reason, 'corpus_below_need_gate');
  const skip = recordMonthlyWikiCurationSkip(db, { project: 'orbit', now: new Date('2026-09-23T00:00:00Z') });
  assert.equal(skip.recorded, true);
  assert.equal(recordMonthlyWikiCurationSkip(db, { project: 'orbit', now: new Date('2026-09-24T00:00:00Z') }).recorded, false);
  assert.equal(listWikiCuration(db, { project: 'orbit' }).passes[0].counts.liveFindings, 11);
  for (let i = 11; i < 101; i += 1) add(`f${i}`, `Topic${i}`);
  gate = evaluateWikiCurationGate(db, { project: 'orbit' });
  assert.equal(gate.due, true);
  assert.equal(gate.reason, 'eligible');
  assert.equal(typeof gate.counts.nearDuplicatePairs, 'number');
  assert.equal(WIKI_CURATOR_BILLING_ENABLED, true);
  db.close();
});

test('a scheduled gate skip still applies proposals pending from the former review queue', async () => {
  const { db, add, row, propose } = fixture();
  add('old-snapshot', 'Fails at HEAD in this session');
  propose('expired_snapshot', ['old-snapshot'], {});
  const result = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-10-05T00:00:00Z'), generate: async () => assert.fail('gate skip must not call the model'),
  });
  assert.equal(result.recorded, true);
  assert.equal(result.applications[0].status, 'applied');
  assert.ok(row('old-snapshot').archived_at);
  assert.equal(db.prepare('SELECT pass_id FROM project_findings_curation_events LIMIT 1').get().pass_id, result.id);
  db.close();
});

test('five scorer pairs make a small live corpus eligible and citations alone do not count as changes', () => {
  const { db, add } = fixture();
  for (let i = 0; i < 20; i += 1) db.prepare(`INSERT INTO project_findings_runs (project, run_id, mode) VALUES ('orbit', ?, 'on')`).run(i + 1);
  for (let i = 0; i < 4; i += 1) add(`dup${i}`, `The queued git push command is denied by the session guard, variant ${i}.`);
  for (let i = 0; i < 7; i += 1) add(`unique${i}`, `IndependentTopic${i}`);
  const gate = evaluateWikiCurationGate(db, { project: 'orbit' });
  assert.equal(gate.counts.liveFindings, 11);
  assert.ok(gate.counts.nearDuplicatePairs >= 5);
  assert.equal(gate.due, true);
  db.prepare(`INSERT INTO project_findings_curation_passes
    (id, project, cycle, trigger, status, counts) VALUES ('pass', 'orbit', '2026-09', 'manual', 'completed', '{}')`).run();
  db.prepare("UPDATE project_findings SET cite_count = cite_count + 1, updated_at = '2099-01-01' WHERE id = 'dup0'").run();
  assert.equal(evaluateWikiCurationGate(db, { project: 'orbit' }).counts.findingChanges, 0);
  db.close();
});

function eligibleFixture() {
  const state = fixture();
  for (let i = 0; i < 20; i += 1) state.db.prepare(`INSERT INTO project_findings_runs
    (project, run_id, mode) VALUES ('orbit', ?, 'on')`).run(i + 1);
  for (let i = 0; i < 101; i += 1) state.add(`f${i}`, `Alpha${i} bravo${i} charlie${i} delta${i} echo${i}`);
  return state;
}

test('monthly covered pass applies proposals and records its subscription run', async () => {
  const { db } = eligibleFixture();
  let called = 0;
  const result = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T00:00:00Z'),
    generate: async ({ findings, passId }) => {
      called += 1;
      assert.equal(findings.length, 101);
      assert.ok(passId);
      return [{ type: 'contradiction', finding_ids: ['f0', 'f1'], action: {}, reason: 'Conflicting evidence' }];
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(called, 1);
  assert.equal(db.prepare('SELECT cost_usd FROM project_findings_curation_passes WHERE id = ?').get(result.id).cost_usd, 0);
  assert.equal(db.prepare('SELECT pass_id FROM project_findings_curation_proposals LIMIT 1').get().pass_id, result.id);
  assert.equal(db.prepare('SELECT status FROM project_findings_curation_proposals LIMIT 1').get().status, 'applied');
  assert.equal(db.prepare('SELECT action FROM project_findings_curation_events LIMIT 1').get().action, 'recorded');
  assert.equal((await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T01:00:00Z'), generate: () => { called += 1; },
  })).recorded, false);
  assert.equal(called, 1);
  db.close();
});

test('curator prompt is generated from the validator proposal schema', () => {
  const prompt = buildWikiCurationSystemPrompt();
  assert.match(prompt, /Return JSON only/);
  assert.match(prompt, /live finding whose status is lead or confirmed/);
  assert.deepEqual(WIKI_CURATOR_TYPES, Object.keys(WIKI_CURATOR_PROPOSAL_SCHEMA));
  for (const [type, schema] of Object.entries(WIKI_CURATOR_PROPOSAL_SCHEMA)) {
    assert.match(prompt, new RegExp(`- ${type}:`));
    assert.match(prompt, new RegExp(`"type":"${type}"`));
    assert.ok(prompt.includes(JSON.stringify(schema.example.finding_ids)));
    for (const rule of Object.values(schema.action)) {
      if (rule.maxLength) assert.match(prompt, new RegExp(`at most ${rule.maxLength} characters`));
    }
  }
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /systemInstruction: \{ parts: \[\{ text: buildWikiCurationSystemPrompt\(\) \}\] \}/);
});

test('soft-cap exhaustion is a recorded skip and can retry when coverage returns', async () => {
  const { db } = eligibleFixture();
  const unavailable = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T00:00:00Z'),
    generate: async () => {
      throw Object.assign(new Error('covered path unavailable'),
        { code: 'CURATOR_COVERED_UNAVAILABLE', reason: 'soft_cap_exhausted' });
    },
  });
  assert.deepEqual({ status: unavailable.status, reason: unavailable.reason },
    { status: 'skipped', reason: 'soft_cap_exhausted' });
  assert.equal(db.prepare('SELECT reason FROM project_findings_curation_passes WHERE id = ?').get(unavailable.id).reason,
    'soft_cap_exhausted');
  assert.equal(db.prepare('SELECT failure_code FROM project_findings_curation_passes WHERE id = ?').get(unavailable.id).failure_code,
    'CURATOR_COVERED_UNAVAILABLE');
  const retry = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-24T00:00:00Z'), generate: async () => [],
  });
  assert.notEqual(retry.id, unavailable.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_curation_passes WHERE project = ?').get('orbit').n, 2);
  assert.equal(retry.status, 'completed');
  db.close();
});

test('failed pass preserves a safe code and HTTP status without leaking raw proxy details', async () => {
  const { db } = eligibleFixture();
  const lines = [];
  const result = await runMonthlyWikiCurationPass(db, { project: 'orbit', log: line => lines.push(line),
    generate: async () => { throw Object.assign(new Error('Bearer sk-secret?token=private body=jane@example.com'),
      { reasonCode: 'REVIEW_PROXY_REJECTED', httpStatus: 400, providerMessage: 'private body' }); },
  });
  const row = db.prepare('SELECT * FROM project_findings_curation_passes WHERE id = ?').get(result.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.failure_code, 'REVIEW_PROXY_REJECTED');
  assert.equal(row.failure_http_status, 400);
  assert.equal(row.failure_diagnostic, 'REVIEW_PROXY_REJECTED (HTTP 400)');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /secret|private|jane/);
  assert.equal(listWikiCuration(db, { project: 'orbit' }).passes[0].failure_diagnostic, undefined);
  assert.equal(listWikiCuration(db, { project: 'orbit', operator: true }).passes[0].failure_diagnostic,
    'REVIEW_PROXY_REJECTED (HTTP 400)');
  assert.equal(curatorFailure(new Error('request body with personal data')).code, 'CURATOR_UNEXPECTED_ERROR');
  db.close();
});

test('manual passes share single flight with monthly work and can be cancelled', async () => {
  const { db } = eligibleFixture();
  let finish;
  const first = runManualWikiCurationPass(db, { project: 'orbit', generate: () => new Promise(resolve => { finish = resolve; }) });
  assert.equal((await runMonthlyWikiCurationPass(db, { project: 'orbit', generate: async () => [] })).error,
    'job_already_running');
  finish([]);
  assert.equal((await first).status, 'completed');
  assert.equal(db.prepare("SELECT trigger FROM project_findings_curation_passes WHERE status = 'completed'").get().trigger, 'manual');
  const second = runManualWikiCurationPass(db, { project: 'orbit', generate: () => new Promise(resolve => { finish = resolve; }) });
  assert.equal(cancelWikiCurationPass('orbit'), true);
  finish([]);
  assert.equal((await second).status, 'cancelled');
  db.close();
});

test('manual run confirmation consumes the exact preview once and rejects changed findings', () => {
  const { db, add } = fixture();
  add('a', 'First');
  const confirmations = createWikiCurationEstimateController();
  const initial = estimateWikiCurationCost(db, { project: 'orbit' });
  const preview = confirmations.preview('orbit', initial);
  assert.equal(preview.confirmationRequired, true);
  assert.equal(preview.estimate.userChargeUsd, 0);
  assert.equal(confirmations.confirm('orbit', 'wrong-id', initial), false);
  add('b', 'Another finding');
  assert.equal(confirmations.confirm('orbit', preview.estimateId,
    estimateWikiCurationCost(db, { project: 'orbit' })), false);
  const refreshed = confirmations.preview('orbit', estimateWikiCurationCost(db, { project: 'orbit' }));
  assert.equal(confirmations.confirm('orbit', refreshed.estimateId, refreshed.estimate), true);
  assert.equal(confirmations.confirm('orbit', refreshed.estimateId, refreshed.estimate), false);
  db.close();
});

test('mixed curator output keeps valid proposals and records rejected proposal errors', async () => {
  const { db } = eligibleFixture();
  const result = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', generate: async () => [
      { type: 'contradiction', finding_ids: ['f0', 'f1'], action: {}, reason: 'Valid suggestion' },
      { type: 'merge', finding_ids: ['f2'], action: {}, reason: 'Invalid suggestion' },
    ],
  });
  assert.equal(result.status, 'completed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_curation_proposals').get().n, 1);
  const pass = db.prepare('SELECT * FROM project_findings_curation_passes WHERE id = ?').get(result.id);
  assert.equal(pass.attempt_count, 1);
  assert.deepEqual(JSON.parse(pass.rejections), [{ index: 1, type: 'merge', finding_ids: ['f2'], error: 'invalid_findings' }]);
  assert.deepEqual(listWikiCuration(db, { project: 'orbit' }).passes[0].rejections,
    [{ index: 1, type: 'merge', finding_ids: ['f2'], error: 'invalid_findings' }]);
  db.close();
});

test('a failed scheduled cycle uses its pass row for two backoff retries then stops', async () => {
  const { db } = eligibleFixture();
  const firstAttempt = new Date('2026-09-23T00:00:00Z');
  let calls = 0;
  const fail = async () => { calls += 1; throw new Error('model request failed'); };
  const first = await runMonthlyWikiCurationPass(db, { project: 'orbit', now: firstAttempt, generate: fail });
  assert.equal(first.status, 'failed');
  const rowAfterFirst = db.prepare('SELECT * FROM project_findings_curation_passes WHERE id = ?').get(first.id);
  assert.equal(rowAfterFirst.attempt_count, 1);
  assert.equal(rowAfterFirst.retry_after, '2026-09-23T01:00:00.000Z');
  assert.equal((await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T00:30:00Z'), generate: fail,
  })).reason, 'retry_backoff');
  assert.equal((await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T01:00:00Z'), generate: fail,
  })).status, 'failed');
  const rowAfterSecond = db.prepare('SELECT * FROM project_findings_curation_passes WHERE id = ?').get(first.id);
  assert.equal(rowAfterSecond.attempt_count, 2);
  assert.equal(rowAfterSecond.retry_after, '2026-09-23T05:00:00.000Z');
  assert.equal((await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T05:00:00Z'), generate: fail,
  })).status, 'failed');
  const stopped = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-09-23T12:00:00Z'), generate: fail,
  });
  assert.deepEqual({ id: stopped.id, reason: stopped.reason, attempts: stopped.attempts },
    { id: first.id, reason: 'retry_limit_reached', attempts: WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS });
  assert.equal(calls, WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_curation_passes').get().n, 1);
  assert.equal(db.prepare('SELECT attempt_count FROM project_findings_curation_passes WHERE id = ?').get(first.id).attempt_count,
    WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS);
  const manual = await runManualWikiCurationPass(db, {
    project: 'orbit', generate: async () => [],
  });
  assert.equal(manual.status, 'completed');
  assert.equal(db.prepare("SELECT trigger FROM project_findings_curation_passes WHERE id = ?").get(manual.id).trigger, 'manual');
  db.close();
});

test('single-flight job cancellation discards returned proposals', async () => {
  const jobs = createWikiCurationJobController();
  let finish;
  const first = jobs.run('orbit', () => new Promise(resolve => { finish = resolve; }), []);
  assert.equal(jobs.active('orbit'), true);
  assert.equal((await jobs.run('orbit', async () => [], [])).error, 'job_already_running');
  assert.equal(jobs.cancel('orbit'), true);
  finish([{ type: 'merge' }]);
  assert.deepEqual(await first, { error: 'cancelled' });
  assert.equal(jobs.active('orbit'), false);
});

test('fixture corpus from the three Orbit noise groups yields three bounded merge proposals', async () => {
  const { db, add } = fixture();
  const groups = [
    ['git-push', [
      'In this run\'s session, `git push` is denied by harness permission rules, so an isolated-worktree agent cannot complete the STEP 3 integration push itself; the commit stays on the run branch and publication must be left to Orbit settlement.',
      'In a dependency-pool slot session the bash tool policy denies `git push` outright, so a queued run cannot complete STEP 3\'s push; the work commit stays on the run branch for Orbit to integrate.',
      "Dependency-pool slot runs cannot `git push`: the harness denies bash pattern 'git push*', so isolated-worktree work stays one fast-forward commit ahead on the run branch for Orbit's integration step.",
      'This opencode session\'s permission config hard-denies `git push` (pattern `bash: git push*`), so an isolated-worktree Orbit run cannot complete STEP 3 integration; Orbit exposes no push-capable MCP tool (orbit_exec_shell allows read-only git subcommands only).',
      'A queued agent session cannot complete STEP 3\'s push: bash denies every `git push*` command and no Orbit MCP tool exposes a push, so a verified commit can remain reachable only from its run branch.',
      'This opencode runner session denies any bash call containing `git push`, so queued Orbit prompts that finish with `git push origin HEAD:master` cannot be pushed by the agent; isolated-run integration must go through Orbit\'s own transaction.',
    ]],
    ['sqlite-abi', [
      "better-sqlite3 (queue.db / agent-sessions.db) is built against Electron's ABI here, so plain `node script.js` requiring it throws a NODE_MODULE_VERSION mismatch (130 vs 137 observed).",
      "node_modules/better-sqlite3's native binary in this worktree targets NODE_MODULE_VERSION 130 but the running Node needs 137, so tests opening a real better-sqlite3 Database (e.g. tests/retained-review.test.mjs fixture()) fail with ERR_DLOPEN_FAILED regardless of source changes.",
      'SQLite-backed prompt-number tests in this worktree require the Electron test harness because plain Node loads the better-sqlite3 binary with an incompatible NODE_MODULE_VERSION.',
      "The dependency-pool run worktree's better-sqlite3 native addon is ABI 130 while the active Node runtime requires ABI 137, so DB-backed tests cannot run without rebuilding dependencies.",
      'In this dependency-pool worktree, plain `node --test` fails any test importing better-sqlite3 (NODE_MODULE_VERSION 130 vs required 137, ERR_DLOPEN_FAILED) since native modules are built for the pinned Electron runtime, not the CLI Node ABI.',
    ]],
    ['suffixed-ledger', [
      'A commit citing a suffixed prompt tag (e.g. "Prompt #7219a") is blocked at `git push` by the pre-push ledger gate unless that exact label has its own ledger row, even when the base integer (#7219) is already allocated.',
      "Pushing a commit whose subject cites 'Prompt #NNNNa' fails the pre-push 'Prompt-number ledger gate' unless that exact suffixed label was pre-allocated.",
      "A commit tagged with a collision-suffixed prompt number (#NNNNb) is blocked by the pre-push prompt-number ledger gate because Orbit's queue mints no ledger assignment for the suffixed label; the remedy is `npm run git:claim -- --project <p> --number <NNNNb>` before pushing.",
    ]],
  ];
  for (const [prefix, assertions] of groups) {
    for (let i = 0; i < assertions.length; i += 1) add(`${prefix}-${i}`, assertions[i], { citeCount: assertions.length - i });
  }
  const input = buildWikiCurationInput(db, { project: 'orbit' });
  assert.equal(input.length, 14);
  const jobs = createWikiCurationJobController();
  const pass = await jobs.run('orbit', async findings => groups.map(([prefix, assertions]) => ({
    type: 'merge', finding_ids: Array.from({ length: assertions.length }, (_, i) => `${prefix}-${i}`),
    action: { survivor_id: `${prefix}-0`, wording: assertions[0] }, reason: `Repeated ${prefix} finding`,
  })), input);
  const stored = storeWikiCurationProposals(db, { project: 'orbit', proposals: pass.proposals });
  assert.equal(stored.proposals.length, 3);
  assert.ok(stored.proposals.every(p => p.status === 'pending'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM project_findings WHERE status = 'retired'").get().n, 0);
  db.close();
});

test('Wiki static surface displays curator activity, undo, and subscription-covered monthly status', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const view = html.slice(html.indexOf('function _wikiCurationSectionHtml'), html.indexOf('function _wikiFindingRowHtml'));
  assert.match(view, /Curator changes/);
  assert.match(view, /_wikiUndoCuration/);
  assert.match(view, /Automatic capture and curation/);
  assert.doesNotMatch(view, /Waiting for your connected agent/);
  assert.match(view, /Undo/);
  assert.doesNotMatch(view, /_wikiDecideCuration/);
  assert.match(view, /Monthly curation runs automatically/);
  assert.match(view, /Covered by the Sivants subscription/);
  assert.match(view, /Run curation now/);
  assert.match(view, /Estimated service cost/);
  assert.match(view, /Confirm run/);
  assert.match(view, /Operator details/);
  assert.match(html, /had too few findings to merge/);
  assert.match(html, /referenced a finding that is no longer live/);
  const route = server.slice(server.indexOf("app.post('/api/findings/:project/curation/run'"), server.indexOf('// GET /api/context/:project'));
  assert.match(route, /authority\.authority !== 'operator'/);
  assert.match(route, /_wikiCurationEstimates\.preview/);
  assert.match(route, /!_wikiCuratorEnabled\(slug\)/);
  assert.match(route, /req\.body\?\.confirm !== true/);
  assert.match(route, /_wikiCurationEstimates\.confirm/);
  assert.match(route, /home\.homeNodeId\(\) !== home\.nodeId/);
  assert.match(route, /home\._mode\(\) !== 'active'/);
});

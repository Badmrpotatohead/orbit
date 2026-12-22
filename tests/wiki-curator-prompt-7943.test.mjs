import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  WIKI_CURATOR_MAX_OUTPUT_TOKENS, WIKI_CURATOR_REASONING_EFFORT, WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS,
  WIKI_CURATOR_TASK, WIKI_CURATOR_VERSION, buildWikiCurationRequest, buildWikiCurationUserText,
  ensureProjectFindingsCurationSchema, listWikiCuration, runManualWikiCurationPass,
  runMonthlyWikiCurationPass, storeWikiCurationProposals, wikiCuratorOutputWasTruncated,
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
  return { db, add };
}

function makeEligible(db, add) {
  for (let i = 0; i < 20; i += 1) db.prepare(`INSERT INTO project_findings_runs (project, run_id, mode) VALUES ('orbit', ?, 'on')`).run(i + 1);
  for (let i = 0; i < 4; i += 1) add(`git-${i}`, `The queued git push command is denied by the session guard, variant ${i}.`);
  for (let i = 0; i < 7; i += 1) add(`unique-${i}`, `Release checklist widget stores its own note ${i}.`);
}

test('candidate groups with ids and assertions are in the model input, and the task is explicit', () => {
  const { db, add } = fixture();
  makeEligible(db, add);
  add('sql-0', 'better-sqlite3 native addon NODE_MODULE_VERSION 130 vs 137 fails plain node, copy 0.');
  add('sql-1', 'better-sqlite3 native addon NODE_MODULE_VERSION 130 vs 137 fails plain node, copy 1.');
  const request = buildWikiCurationRequest(db, { project: 'orbit' });
  const text = buildWikiCurationUserText({ project: 'orbit', ...request });
  assert.match(text, /Review each candidate group for a merge/);
  assert.match(text, /wrong-project findings/);
  assert.match(text, /expired snapshots/);
  assert.match(text, /fails at HEAD/);
  assert.match(text, /in this session/);
  assert.match(text, /contradictions/);
  assert.equal(WIKI_CURATOR_TASK.includes('Review each candidate group for a merge'), true);
  const payload = JSON.parse(text.slice(text.lastIndexOf('\n{')));
  const git = payload.candidateGroups.find(group => group.ids.includes('git-0'));
  const sqlite = payload.candidateGroups.find(group => group.ids.includes('sql-0'));
  assert.ok(git.ids.length >= 2);
  assert.ok(git.findings.every(item => item.id && item.assertion.includes('git push')));
  assert.ok(sqlite.findings.every(item => item.id && item.assertion.includes('NODE_MODULE_VERSION')));
  assert.equal(payload.task, WIKI_CURATOR_TASK);
  db.close();
});

test('an empty result with candidates is empty_with_candidates and keeps redacted raw output', async () => {
  const { db, add } = fixture();
  makeEligible(db, add);
  const result = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-10-03T00:00:00Z'),
    generate: async ({ candidateGroups }) => {
      assert.ok(candidateGroups.some(group => group.ids.includes('git-0') && group.findings[0].assertion));
      return {
        proposals: [],
        rawOutput: '{"proposals":[]} jane@example.com token=plain-session-marker',
        outputTokens: 20,
        reasoningTokens: 800,
      };
    },
  });
  assert.equal(result.status, 'empty_with_candidates');
  assert.notEqual(result.status, 'completed');
  const row = db.prepare('SELECT * FROM project_findings_curation_passes WHERE id = ?').get(result.id);
  assert.equal(row.status, 'empty_with_candidates');
  assert.equal(row.reason, 'empty_with_candidates');
  assert.equal(row.output_tokens, 20);
  assert.equal(row.reasoning_tokens, 800);
  assert.match(row.raw_output, /\{"proposals":\[\]\}/);
  assert.doesNotMatch(row.raw_output, /plain-session-marker|jane@example.com/);
  assert.match(row.raw_output, /token=\[REDACTED\]/);
  assert.match(row.raw_output, /\[redacted-email\]/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_curation_proposals').get().n, 0);
  const listed = listWikiCuration(db, { project: 'orbit' }).passes[0];
  assert.equal(listed.raw_output, row.raw_output);
  assert.equal(listed.output_tokens, 20);
  assert.equal(listed.reasoning_tokens, 800);
  const again = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-10-03T05:00:00Z'),
    generate: () => { throw new Error('scheduled pass must not repeat an empty candidate result'); },
  });
  assert.equal(again.recorded, false);
  db.close();
});

test('an empty result without candidates stays completed', async () => {
  const { db, add } = fixture();
  add('only', 'The release checklist widget stores a single operator note.');
  const result = await runManualWikiCurationPass(db, {
    project: 'orbit',
    generate: async ({ candidateGroups }) => {
      assert.deepEqual(candidateGroups, []);
      return [];
    },
  });
  assert.equal(result.status, 'completed');
  db.close();
});

test('a truncated curator output is output_truncated and is not invalid_model_output', async () => {
  const { db, add } = fixture();
  add('a', 'First finding about the release widget.');
  add('b', 'Second finding about the dispatch ledger.');
  const result = await runManualWikiCurationPass(db, {
    project: 'orbit',
    generate: async () => ({
      proposals: [{ type: 'merge', finding_ids: ['a'], action: {}, reason: 'cut off' }],
      rawOutput: '{"proposals":[{"type":"merge"',
      outputTokens: 16000,
      reasoningTokens: 1500,
      truncated: true,
    }),
  });
  assert.equal(result.status, 'output_truncated');
  assert.equal(result.reason, 'output_limit');
  assert.notEqual(result.reason, 'invalid_model_output');
  const row = db.prepare('SELECT status, reason, failure_code, output_tokens, reasoning_tokens, raw_output FROM project_findings_curation_passes WHERE id = ?').get(result.id);
  assert.equal(row.status, 'output_truncated');
  assert.equal(row.failure_code, null);
  assert.equal(row.output_tokens, 16000);
  assert.equal(row.reasoning_tokens, 1500);
  assert.match(row.raw_output, /"type":"merge"/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_curation_proposals').get().n, 0);
  assert.equal(wikiCuratorOutputWasTruncated({ finishReason: 'length' }), true);
  assert.equal(wikiCuratorOutputWasTruncated({ finishReason: 'MAX_TOKENS' }), true);
  assert.equal(wikiCuratorOutputWasTruncated({ finishReason: 'stop', outputTokens: 16000 }), false);
  assert.equal(wikiCuratorOutputWasTruncated({ outputTokens: WIKI_CURATOR_MAX_OUTPUT_TOKENS }), true);
  db.close();
});

test('the monthly attempt cap counts only the current curator version', async () => {
  const { db, add } = fixture();
  makeEligible(db, add);
  db.prepare(`INSERT INTO project_findings_curation_passes
    (id, project, cycle, trigger, status, reason, counts, attempt_count, curator_version)
    VALUES ('old-failures', 'orbit', '2026-10', 'scheduled', 'failed', 'curator_failed', '{}', 18, 1)`).run();
  let calls = 0;
  const result = await runMonthlyWikiCurationPass(db, {
    project: 'orbit', now: new Date('2026-10-03T00:00:00Z'),
    generate: async () => {
      calls += 1;
      return [{ type: 'contradiction', finding_ids: ['unique-0', 'unique-1'], action: {}, reason: 'These notes disagree.' }];
    },
  });
  assert.equal(result.status, 'completed');
  assert.notEqual(result.reason, 'retry_limit_reached');
  assert.equal(calls, 1);
  const row = db.prepare('SELECT curator_version, attempt_count FROM project_findings_curation_passes WHERE id = ?').get(result.id);
  assert.equal(row.curator_version, WIKI_CURATOR_VERSION);
  assert.equal(row.attempt_count, 1);
  db.close();

  const capped = fixture();
  capped.db.prepare(`INSERT INTO project_findings_curation_passes
    (id, project, cycle, trigger, status, reason, counts, attempt_count, curator_version, retry_after)
    VALUES ('current-failures', 'orbit', '2026-10', 'scheduled', 'failed', 'curator_failed', '{}', ?, ?, '2026-10-01T00:00:00.000Z')`)
    .run(WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS, WIKI_CURATOR_VERSION);
  const stopped = await runMonthlyWikiCurationPass(capped.db, {
    project: 'orbit', now: new Date('2026-10-03T00:00:00Z'),
    generate: async () => { throw new Error('current version is already at the cap'); },
  });
  assert.equal(stopped.reason, 'retry_limit_reached');
  assert.equal(stopped.attempts, WIKI_CURATOR_SCHEDULED_MAX_ATTEMPTS);
  capped.db.close();
});

test('an existing pass table gains the new statuses without dropping earlier attempts', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT)`);
  db.exec(`CREATE TABLE project_findings_curation_passes (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, project_id TEXT,
    cycle TEXT NOT NULL, trigger TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('skipped','running','completed','cancelled','failed')),
    reason TEXT, counts TEXT NOT NULL, model TEXT, cost_estimate_usd REAL,
    cost_usd REAL, failure_code TEXT, failure_http_status INTEGER, failure_diagnostic TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 1, retry_after TEXT, rejections TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    finished_at TEXT
  )`);
  db.prepare(`INSERT INTO project_findings_curation_passes
    (id, project, cycle, trigger, status, counts, attempt_count)
    VALUES ('legacy', 'orbit', '2026-10', 'scheduled', 'failed', '{}', 18)`).run();
  ensureProjectFindingsCurationSchema(db);
  const legacy = db.prepare('SELECT status, attempt_count, curator_version FROM project_findings_curation_passes WHERE id = ?').get('legacy');
  assert.equal(legacy.status, 'failed');
  assert.equal(legacy.attempt_count, 18);
  assert.equal(legacy.curator_version, null);
  db.prepare(`INSERT INTO project_findings_curation_passes
    (id, project, cycle, trigger, status, counts) VALUES ('fresh', 'orbit', '2026-10', 'manual', 'empty_with_candidates', '{}')`).run();
  db.prepare(`INSERT INTO project_findings_curation_passes
    (id, project, cycle, trigger, status, counts) VALUES ('cut', 'orbit', '2026-10', 'manual', 'output_truncated', '{}')`).run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_findings_curation_passes').get().n, 3);
  db.close();
});

test('validateProposal still rejects a merge that does not meet the action schema', () => {
  const { db, add } = fixture();
  add('a', 'First finding');
  const result = storeWikiCurationProposals(db, {
    project: 'orbit',
    proposals: [{ type: 'merge', finding_ids: ['a'], action: {}, reason: 'Too small' }],
  });
  assert.equal(result.proposals[0].error, 'invalid_findings');
  db.close();
});

test('the curator request uses high effort, a 16000 token limit, and subscription billing', () => {
  assert.equal(WIKI_CURATOR_REASONING_EFFORT, 'high');
  assert.equal(WIKI_CURATOR_MAX_OUTPUT_TOKENS, 16000);
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('const _generateWikiCuration');
  const slice = server.slice(start, server.indexOf("app.get('/api/findings/:project/curation'", start));
  assert.match(slice, /buildWikiCurationUserText\(\{/);
  assert.match(slice, /candidateGroups/);
  assert.match(slice, /maxOutputTokens: WIKI_CURATOR_MAX_OUTPUT_TOKENS/);
  assert.match(slice, /reasoningEffort: WIKI_CURATOR_REASONING_EFFORT/);
  assert.match(slice, /callType: 'wiki_curator'/);
  assert.match(slice, /disableOpenAiFallback: true/);
  assert.match(slice, /wikiCuratorOutputWasTruncated/);
  assert.doesNotMatch(slice, /maxOutputTokens:\s*4000/);
  assert.doesNotMatch(slice, /reasoningEffort:\s*'low'/);
  const dispatch = server.slice(server.indexOf('async function _dispatchCoveredWikiCurator('));
  assert.match(dispatch, /billingSource: 'subscription'/);
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const view = html.slice(html.indexOf('function _wikiCurationSectionHtml'), html.indexOf('function _wikiFindingRowHtml'));
  assert.match(view, /empty_with_candidates/);
  assert.match(view, /The curator returned no proposals while near-duplicate candidates were present/);
  assert.match(view, /output_truncated/);
  assert.match(view, /The curator hit its output token limit/);
  assert.match(view, /pass\.raw_output/);
  assert.match(view, /Curator output/);
  assert.match(view, /output tokens/);
  assert.match(view, /reasoning tokens/);
  const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
  assert.match(css, /\.wiki-curation-raw/);
});

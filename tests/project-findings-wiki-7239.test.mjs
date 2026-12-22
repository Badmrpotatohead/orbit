import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { addProjectFinding, ensureProjectFindingsSchema, markProjectFinding } from '../src/project-findings.js';
import {
  computeProjectFindingsPilotSummary,
  ensureProjectFindingsWikiSchema,
  getProjectFindingsActivityPage,
  getProjectFindingsPilotSummary,
  invalidateProjectFindingsPilotCache,
  recordProjectFindingsRunActivity,
  recordProjectFindingsToolCall,
} from '../src/project-findings-wiki.js';

function promptsFixture(db) {
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    status TEXT,
    entry_type TEXT DEFAULT 'prompt',
    metadata TEXT,
    created_at TEXT NOT NULL
  )`);
}

function insertRun(db, id, createdAt, runner = 'claude') {
  db.prepare('INSERT INTO prompts (id, project, status, entry_type, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, 'orbit', 'completed', 'prompt', JSON.stringify({ agentPromptComposition: { runner } }), createdAt);
}

function seedFinding(db, { id, originRun, originRunner = null, status = 'confirmed' }) {
  db.prepare(`INSERT INTO project_findings (id, project, assertion, kind, scope, evidence, status, origin_run, origin_runner, fingerprint)
    VALUES (?, 'orbit', ?, 'behavior', 'project', '[]', ?, ?, ?, ?)`)
    .run(id, `${id} assertion`, status, originRun, originRunner, id);
}

test('required indexes exist on project_findings and project_findings_events', () => {
  const db = new DatabaseSync(':memory:');
  ensureProjectFindingsWikiSchema(db);
  const indexSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index'").all().map(row => row.sql).join('\n');
  assert.match(indexSql, /project_findings\(origin_run\)/);
  assert.match(indexSql, /project_findings_events\(run_id\)/);
  assert.match(indexSql, /project_findings_events\(finding_id/);
  db.close();
});

test('activity page returns one row per recorded run, newest first, with shown/cited/recorded facts', () => {
  const db = new DatabaseSync(':memory:');
  ensureProjectFindingsSchema(db);
  seedFinding(db, { id: 'origin-of-10', originRun: 10 });
  promptsFixture(db);
  insertRun(db, 10, '2026-01-01', 'codex');
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = 10').run(JSON.stringify({ orbitMcp: { status: 'Local connection', url: 'private-technical-url' } }));
  recordProjectFindingsRunActivity(db, {
    project: 'orbit', runId: 10, mode: 'on', shownIds: ['origin-of-10'], tokenCount: 120,
    blobHashes: [{ findingId: 'origin-of-10', path: 'src/example.js', checkedBlobHash: 'a'.repeat(40), canonicalBlobHash: 'b'.repeat(40), changed: true }],
  });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 11, mode: 'off' });
  markProjectFinding(db, { project: 'orbit', id: 'origin-of-10', action: 'cited', runId: 10, actor: 'test' });
  markProjectFinding(db, { project: 'orbit', id: 'origin-of-10', action: 'cited', runId: 11, actor: 'test' });

  const page = getProjectFindingsActivityPage(db, { project: 'orbit', limit: 50 });
  assert.deepEqual(page.rows.map(r => r.run_id), [11, 10]);
  const run10 = page.rows.find(r => r.run_id === 10);
  assert.deepEqual(run10.shown_finding_ids, ['origin-of-10']);
  assert.equal(run10.recorded_count, 1);
  assert.equal(run10.mode, 'on');
  assert.equal(run10.orbit_mcp_status, 'Local connection');
  assert.deepEqual(run10.blob_hashes, [{ findingId: 'origin-of-10', path: 'src/example.js', checkedBlobHash: 'a'.repeat(40), canonicalBlobHash: 'b'.repeat(40), changed: true }]);
  assert.doesNotMatch(JSON.stringify(run10), /private-technical-url/);
  const run11 = page.rows.find(r => r.run_id === 11);
  assert.deepEqual(run11.cited_finding_ids, ['origin-of-10']);
  assert.deepEqual(run10.cited_finding_ids, []);
  assert.equal(run11.mode, 'off');

  const single = getProjectFindingsActivityPage(db, { project: 'orbit', runId: 10 });
  assert.equal(single.rows.length, 1);
  assert.equal(single.rows[0].run_id, 10);
  db.close();
});

test('pilot summary computes mode counts, real vs self citation split, and status counts', () => {
  const db = new DatabaseSync(':memory:');
  promptsFixture(db);
  ensureProjectFindingsSchema(db);
  const start = '2026-01-01T00:00:00.000Z';
  insertRun(db, 1, start);
  insertRun(db, 2, '2026-01-02T00:00:00.000Z');
  insertRun(db, 3, '2026-01-03T00:00:00.000Z');
  insertRun(db, 4, '2026-01-04T00:00:00.000Z');
  insertRun(db, 5, '2026-01-05T00:00:00.000Z');

  seedFinding(db, { id: 'f-real', originRun: 1 });
  seedFinding(db, { id: 'f-self', originRun: 2 });
  seedFinding(db, { id: 'f-self-only', originRun: 5 });

  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 1, mode: 'on', shownIds: [], tokenCount: 0 });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 2, mode: 'on', shownIds: ['f-real', 'f-self'], tokenCount: 400 });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 3, mode: 'off' });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 5, mode: 'on', shownIds: ['f-self-only'], tokenCount: 400 });
  // run 4 has no activity row at all -> counts as "none"

  // real citation: run 2 cites a finding whose origin is run 1 (different run)
  markProjectFinding(db, { project: 'orbit', id: 'f-real', action: 'cited', runId: 2, actor: 'test' });
  // self citation: run 2 cites a finding whose origin is run 2 (same run)
  markProjectFinding(db, { project: 'orbit', id: 'f-self', action: 'cited', runId: 2, actor: 'test' });
  markProjectFinding(db, { project: 'orbit', id: 'f-self-only', action: 'cited', runId: 5, actor: 'test' });

  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit', projectConfig: { settings: { 'findings.pilotStartDate': start } } });
  assert.equal(summary.modeCounts.on, 3);
  assert.equal(summary.modeCounts.off, 1);
  assert.equal(summary.modeCounts.none, 1);
  assert.equal(summary.totalRuns, 5);
  assert.equal(summary.citations.real, 1);
  assert.equal(summary.citations.self, 2);
  assert.equal(summary.findingsByStatus.confirmed, 3);
  assert.equal(summary.findingsRecorded, 3);
  assert.equal(summary.briefingsWithAtLeastOneFinding, 2);

  assert.equal(summary.goNoGo.citedRate.current, 50);
  assert.equal(summary.goNoGo.citedRate.threshold, 40);
  assert.equal(summary.goNoGo.citedRate.pass, true);
  assert.equal(summary.goNoGo.realCitation.current, 1);
  assert.equal(summary.goNoGo.realCitation.pass, true);
  assert.equal(summary.goNoGo.harmEvents.current, 0);
  assert.equal(summary.goNoGo.harmEvents.pass, true);
  assert.equal(summary.goNoGo.medianTokens.current, 400);
  assert.equal(summary.goNoGo.medianTokens.pass, true);
  assert.equal(summary.goNoGo.repeatedInvestigation.manual, true);
  assert.equal(db.prepare("SELECT self FROM project_findings_events WHERE finding_id = 'f-self'").get().self, 1);
  assert.equal(db.prepare("SELECT cite_count FROM project_findings WHERE id IN ('f-self', 'f-self-only') ORDER BY id").all().every(row => row.cite_count === 0), true);
  db.close();
});

test('pilot summary reports seven-day Wiki and findings tool usage', () => {
  const db = new DatabaseSync(':memory:');
  promptsFixture(db);
  ensureProjectFindingsSchema(db);
  const now = Date.now();
  const recent = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
  const old = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
  insertRun(db, 31, recent, 'codex');
  seedFinding(db, { id: 'recent-citation', originRun: 1 });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 31, mode: 'on', shownIds: ['recent-citation'] });
  db.prepare('UPDATE project_findings_runs SET created_at = ? WHERE run_id = 31').run(recent);

  const call = (tool, outcome, runId, resultCount = null, rejectionReason = null) => recordProjectFindingsToolCall(db, {
    project: 'orbit', tool, outcome, runId, runner: 'codex', resultCount, rejectionReason,
  });
  call('orbit_findings_search', 'ok', 31, 0);
  call('orbit_findings_search', 'ok', 30, 2);
  call('orbit_findings_add', 'ok', 31);
  call('orbit_findings_add', 'duplicate_of', 31, null, 'Finding is a near duplicate.');
  call('orbit_findings_add', 'wrong_project', 31, null, 'evidence must belong to the authenticated project.');
  call('orbit_findings_add', 'invalid', 31, null, 'assertion must be non-empty text of at most 300 characters.');
  call('orbit_findings_search', 'ok', 29, 0);
  db.prepare('UPDATE project_findings_tool_calls SET created_at = ? WHERE run_id = 29').run(old);
  markProjectFinding(db, { project: 'orbit', id: 'recent-citation', action: 'cited', runId: 31, actor: 'test' });
  db.prepare('UPDATE project_findings_events SET created_at = ? WHERE finding_id = ?').run(recent, 'recent-citation');

  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit', now });
  assert.deepEqual(summary.recentUsage, {
    windowDays: 7,
    windowStart: new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString(),
    runsShownContent: 1,
    runsSearched: 2,
    searchesWithZeroResults: 1,
    runsWithEmptySearchAndAcceptedAdd: 1,
    addsAccepted: 1,
    addsRefusedByReason: { duplicate_of: 1, wrong_project: 1, invalid: 1, error: 0 },
    topRejectionReasons: [
      { reason: 'assertion must be non-empty text of at most 300 characters.', count: 1 },
      { reason: 'evidence must belong to the authenticated project.', count: 1 },
      { reason: 'Finding is a near duplicate.', count: 1 },
    ],
    citations: 1,
  });
  db.close();
});

test('pilot cited rate excludes a run that only self-cited its own finding', () => {
  const db = new DatabaseSync(':memory:');
  promptsFixture(db);
  ensureProjectFindingsSchema(db);
  insertRun(db, 1, '2026-01-01T00:00:00.000Z');
  seedFinding(db, { id: 'self-only', originRun: 1 });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 1, mode: 'on', shownIds: ['self-only'], tokenCount: 100 });
  markProjectFinding(db, { project: 'orbit', id: 'self-only', action: 'cited', runId: 1, actor: 'test' });
  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit' });
  assert.equal(summary.citations.self, 1);
  assert.equal(summary.citations.real, 0);
  assert.equal(summary.goNoGo.citedRate.current, 0);
  db.close();
});

test('pilot summary exposes capture and citation metrics by runner', () => {
  const db = new DatabaseSync(':memory:');
  promptsFixture(db);
  ensureProjectFindingsSchema(db);
  const start = '2026-01-01T00:00:00.000Z';
  insertRun(db, 1, start, 'codex');
  insertRun(db, 2, '2026-01-02T00:00:00.000Z', 'codex');
  insertRun(db, 3, '2026-01-03T00:00:00.000Z', 'claude');

  seedFinding(db, { id: 'codex-one', originRun: 1, originRunner: 'codex' });
  seedFinding(db, { id: 'codex-two', originRun: 2, originRunner: 'codex' });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 1, mode: 'on', shownIds: [] });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 2, mode: 'on', shownIds: ['codex-one', 'codex-two'] });
  markProjectFinding(db, { project: 'orbit', id: 'codex-one', action: 'cited', runId: 2, actor: 'test' });
  markProjectFinding(db, { project: 'orbit', id: 'codex-two', action: 'cited', runId: 2, actor: 'test' });

  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit', projectConfig: { settings: { 'findings.pilotStartDate': start } } });
  assert.deepEqual(summary.byRunner, [
    { runner: 'claude', runs: 1, recordedRuns: 0, findings: 0, briefedRuns: 0, realCitations: 0, citeRatePercent: 0 },
    { runner: 'codex', runs: 2, recordedRuns: 2, findings: 2, briefedRuns: 2, realCitations: 1, citeRatePercent: 50 },
  ]);
  db.close();
});

test('pilot folds untagged runners into legacy and backfills old finding origin labels from prompt composition', () => {
  const db = new DatabaseSync(':memory:');
  promptsFixture(db);
  ensureProjectFindingsSchema(db);
  insertRun(db, 1, '2026-01-01', 'codex');
  insertRun(db, 2, '2026-01-02', 'unknown');
  seedFinding(db, { id: 'old-pid', originRun: 1, originRunner: '33008:queue' });
  seedFinding(db, { id: 'old-unknown', originRun: 2, originRunner: 'unknown' });
  seedFinding(db, { id: 'orphan', originRun: 99, originRunner: '4312:queue' });
  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit', projectConfig: { settings: { 'findings.pilotStartDate': '2026-01-01' } } });
  assert.equal(db.prepare("SELECT origin_runner FROM project_findings WHERE id = 'old-pid'").get().origin_runner, 'codex');
  assert.equal(db.prepare("SELECT origin_runner FROM project_findings WHERE id = 'orphan'").get().origin_runner, '4312:queue');
  assert.deepEqual(summary.byRunner.map(row => row.runner), ['codex', 'legacy (before runner tagging)']);
  assert.equal(summary.byRunner[0].findings, 1);
  assert.equal(summary.byRunner[1].findings, 2);
  db.close();
});

test('unavailable pilot modes are counted by degraded reason with unrecorded for old rows', () => {
  const db = new DatabaseSync(':memory:');
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 1, mode: 'unavailable', degradedReason: 'missing metadata' });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 2, mode: 'unavailable', degradedReason: 'missing metadata' });
  recordProjectFindingsRunActivity(db, { project: 'orbit', runId: 3, mode: 'unavailable' });
  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit' });
  assert.equal(summary.modeCounts.unavailable, 3);
  assert.deepEqual(summary.unavailableByReason, [{ reason: 'missing metadata', count: 2 }, { reason: 'unrecorded', count: 1 }]);
  db.close();
});

test('a retirement reason naming harm counts as a harm event for the go/no-go row', () => {
  const db = new DatabaseSync(':memory:');
  ensureProjectFindingsSchema(db);
  seedFinding(db, { id: 'harmful-finding', originRun: 1, status: 'lead' });
  markProjectFinding(db, { project: 'orbit', id: 'harmful-finding', action: 'retired', reason: 'Caused real harm to the run.', runId: null, actor: 'test' });
  const summary = computeProjectFindingsPilotSummary(db, { project: 'orbit' });
  assert.equal(summary.goNoGo.harmEvents.current, 1);
  assert.equal(summary.goNoGo.harmEvents.pass, false);
  db.close();
});

test('pilot summary is cached for the TTL and invalidated by any findings write', () => {
  const db = new DatabaseSync(':memory:');
  promptsFixture(db);
  ensureProjectFindingsSchema(db);
  insertRun(db, 1, '2026-01-01T00:00:00.000Z');
  invalidateProjectFindingsPilotCache('orbit');

  let now = 1_000_000;
  const first = getProjectFindingsPilotSummary(db, { project: 'orbit', now });
  assert.equal(first.findingsRecorded, 0);

  // A write lands directly against the db without going through the cached
  // getter — a second call within the TTL must still see the stale value if
  // invalidation did not fire, so seed the finding through the real write path.
  addProjectFinding(db, {
    project: 'orbit',
    finding: { assertion: 'New finding', detail: null, kind: 'behavior', scope: 'project', evidence: [{ prompt_number: 1 }] },
    run: { id: 1 },
    actor: 'test',
  });

  const secondSameTick = getProjectFindingsPilotSummary(db, { project: 'orbit', now: now + 1 });
  assert.equal(secondSameTick.findingsRecorded, 1, 'a findings write must invalidate the cache immediately');

  invalidateProjectFindingsPilotCache('orbit');
  const cached = getProjectFindingsPilotSummary(db, { project: 'orbit', now: now + 2 });
  assert.equal(cached.findingsRecorded, 1);
  // Mutate the db directly (bypassing the write-notification hook) to prove
  // the second call within the TTL window returns the cached value.
  db.prepare("UPDATE project_findings SET status = 'retired' WHERE project = 'orbit'").run();
  const withinTtl = getProjectFindingsPilotSummary(db, { project: 'orbit', now: now + 3 });
  assert.deepEqual(withinTtl, cached);

  const afterTtl = getProjectFindingsPilotSummary(db, { project: 'orbit', now: now + 61_000 });
  assert.equal(afterTtl.findingsByStatus.retired, 1);
  db.close();
});

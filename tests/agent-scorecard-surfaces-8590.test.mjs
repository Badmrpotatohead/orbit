// #8590 — Agent Scorecard 7: scorecard lines on the model picker, completion
// cards, agent session context, the daily summary and the Discord digest, and
// the "Run a benchmark…" offer.
//
// FIRST: a line appears only when every model it names has at least 5 runs in
// that task category on the project, counting a failure only when its fault is
// 'agent'. Tested below and above the floor, with Orbit/external faults that
// must never count toward it. Then: the fault wording on completion cards, the
// picker never changing the selection, the suggestion thresholds with its weekly
// limit and 30-day dismissal, and the digest line.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import express from 'express';
import Database from 'better-sqlite3';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/agent-scorecard-8590-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ settings: {}, projects: {}, tokens: [], projectsRoot: join(root, 'projects') }));

const { ensureAgentScorecardSchema } = await import('../src/agent-scorecard/record.js');
const { SCORECARD_RUN_FLOOR } = await import('../src/agent-scorecard/activity.js');
const surfaces = await import('../src/agent-scorecard/surfaces.js');
const { setActiveUsageSender } = await import('../src/agent-scorecard/usage-sender.js');
const { mountAgentScorecardRoutes } = await import('../src/routes/agent-scorecard.js');
const { formatBuildNotes, digestScorecardLines } = await import('../src/discord-build-digest.js');
const { composeQueuedAgentPrompt, composeQueuedAgentPromptWithinBudget } = await import('../src/queued-prompt-composer.js');

const {
  SUGGESTION_DISMISS_MS, SUGGESTION_INTERVAL_MS, completionLine, dailyScorecard, dismissSuggestion, evaluateSuggestion,
  offerSuggestion, pickerLine, sessionContext,
} = surfaces;

const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, content TEXT, status TEXT, verdict TEXT, terminal_reason TEXT,
    metadata TEXT, model TEXT, created_at TEXT, started_at TEXT, completed_at TEXT, entry_type TEXT DEFAULT 'prompt')`);
  ensureAgentScorecardSchema(db, { now: NOW - 400 * DAY });
  return db;
}

let nextRunId = 1;
function addRun(db, { project = 'demo', provider = 'codex', model = 'gpt-6.1-sol', outcome, fault = null, faultReason = null,
  category = 'feature', at = NOW - DAY } = {}) {
  const id = nextRunId++;
  db.prepare('INSERT INTO prompts (id, project, prompt_number, content, status, verdict, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, project, String(1000 + id), 'task', outcome === 'shipped' ? 'done' : 'failed', outcome, iso(at));
  db.prepare(`INSERT INTO agent_run_scorecard (run_id, project, outcome, fault, fault_reason, task_category, complexity,
    provider, model, harness, recorded_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, project, outcome, outcome === 'shipped' ? null : fault, faultReason, category, 'medium', provider, model, null, iso(at), iso(at));
  return id;
}
const addRuns = (db, count, options) => { for (let i = 0; i < count; i++) addRun(db, options); };

let nextCallId = 1;
function addCall(db, { project = 'demo', session = 's1', runId = null, model = 'gpt-6.1-sol', tool = 'orbit_read_file', result = 'ok',
  argKeys = ['path'], at = NOW - DAY } = {}) {
  db.prepare(`INSERT INTO agent_tool_calls (id, started_at, finished_at, duration_ms, project, session_id, client_name, server, transport,
    provider, model, run_id, tool, result, arg_keys, logging)
    VALUES (?,?,?,?,?,?,?,'orbit','local','codex',?,?,?,?,?,'shape')`)
    .run(nextCallId++, iso(at), iso(at + 100), 100, project, session, 'codex-cli', model, runId, tool, result, JSON.stringify(argKeys));
}

// ── 1. FIRST: the floor ───────────────────────────────────────────────────

test('FIRST: the picker line needs 5 agent-attributed runs from every model it names, per category', () => {
  const db = freshDb();
  addRuns(db, 4, { model: 'model-a', outcome: 'shipped' });
  addRuns(db, 5, { model: 'model-b', outcome: 'shipped' });
  assert.equal(pickerLine(db, { project: 'demo', category: 'feature' }), null, 'model-a has 4 runs: below the floor, nothing shown');

  addRun(db, { model: 'model-a', outcome: 'shipped' });
  const line = pickerLine(db, { project: 'demo', category: 'feature' });
  assert.equal(line.line, 'On this project, feature: model-a shipped 5 of 5, model-b shipped 5 of 5.');

  // The floor is per task category and per project.
  assert.equal(pickerLine(db, { project: 'demo', category: 'bug-fix' }), null, 'no bug-fix runs');
  assert.equal(pickerLine(db, { project: 'other', category: 'feature' }), null, 'another project has no runs');
  addRuns(db, 3, { model: 'model-c', outcome: 'shipped' });
  assert.deepEqual(pickerLine(db, { project: 'demo', category: 'feature' }).models.map((m) => m.model).sort(), ['model-a', 'model-b'],
    'a model under the floor is not named');
});

test('FIRST: Orbit, external and unknown faults never count toward the floor or against a model', () => {
  const db = freshDb();
  addRuns(db, 4, { model: 'model-a', outcome: 'shipped' });
  addRuns(db, 12, { model: 'model-a', outcome: 'failed', fault: 'orbit' });
  addRuns(db, 3, { model: 'model-a', outcome: 'failed', fault: 'external' });
  addRuns(db, 3, { model: 'model-a', outcome: 'partial', fault: 'unknown' });
  addRuns(db, 6, { model: 'model-b', outcome: 'shipped' });
  assert.equal(pickerLine(db, { project: 'demo', category: 'feature' }), null,
    '22 runs, but only 4 are the agent\'s: below the floor');

  addRun(db, { model: 'model-a', outcome: 'failed', fault: 'agent' }); // 5th attributed run
  const line = pickerLine(db, { project: 'demo', category: 'feature' });
  assert.match(line.line, /model-a shipped 4 of 5/, 'the 18 non-agent failures stay out of the denominator');
  assert.match(line.line, /model-b shipped 6 of 6/);
  assert.equal(SCORECARD_RUN_FLOOR, 5);
});

test('FIRST: session context, completion, daily and digest lines stay silent below the floor', () => {
  const db = freshDb();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(addRun(db, { model: 'model-a', outcome: 'shipped' }));
  assert.equal(sessionContext(db, { project: 'demo', model: 'model-a', category: 'feature', now: NOW }), null);
  assert.equal(completionLine(db, { runId: ids[3] }), null);
  assert.equal(completionLine(db, { project: 'demo', promptNumber: '1004' }), null);
  assert.deepEqual(dailyScorecard(db, { now: NOW }).lines, []);
  assert.equal(formatBuildNotes([], digestScorecardLines(db)), null);

  addRun(db, { model: 'model-a', outcome: 'shipped' });
  assert.ok(sessionContext(db, { project: 'demo', model: 'model-a', category: 'feature', now: NOW }));
  assert.ok(completionLine(db, { runId: ids[3] }));
  assert.equal(dailyScorecard(db, { now: NOW }).scorecardLine, 'Agent scorecard, last 7 days: model-a shipped 5 of 5.');
});

// ── 2. completion card ────────────────────────────────────────────────────

test('completion card: Nth run, shipped %, outcome and stuck loops', () => {
  const db = freshDb();
  addRuns(db, 5, { model: 'model-a', outcome: 'shipped' });
  const id = addRun(db, { model: 'model-a', outcome: 'failed', fault: 'agent' });
  for (let i = 0; i < 5; i++) addCall(db, { runId: id, session: 'loop', tool: 'orbit_git_status', argKeys: ['project'], at: NOW - DAY + i * 1000 });
  addCall(db, { runId: id, session: 'loop', tool: 'orbit_read_file', at: NOW - DAY + 9000 });

  const card = completionLine(db, { runId: id });
  assert.equal(card.line, "model-a's 6th run here; 83% shipped. This run: failed, 1 stuck loop.");
  assert.equal(card.notCounted, null, 'an agent-fault failure is counted against the agent: no "not counted" note');
  assert.equal(completionLine(db, { project: 'demo', promptNumber: String(1000 + id) }).runId, id, 'found by prompt number');
  assert.equal(completionLine(db, { project: 'demo', promptNumber: `#${1000 + id}` }).runId, id);
});

test('completion card fault wording: Orbit and external failures say "Not counted against <Model>: <reason>"', () => {
  const db = freshDb();
  addRuns(db, 6, { model: 'model-a', outcome: 'shipped' });
  const orbit = addRun(db, { model: 'model-a', outcome: 'failed', fault: 'orbit', faultReason: 'terminalState:INTEGRATED_NOT_PUBLISHED' });
  const external = addRun(db, { model: 'model-a', outcome: 'failed', fault: 'external', faultReason: 'failureReason:rate_limit' });
  const unknown = addRun(db, { model: 'model-a', outcome: 'partial', fault: 'unknown', faultReason: 'none' });
  const shipped = addRun(db, { model: 'model-a', outcome: 'shipped' });

  const a = completionLine(db, { runId: orbit });
  assert.match(a.line, /This run: failed, 0 stuck loops\. Not counted against model-a: Orbit failed \(integrated not published\)\.$/);
  assert.equal(a.notCounted, 'Not counted against model-a: Orbit failed (integrated not published).');
  const b = completionLine(db, { runId: external });
  assert.equal(b.notCounted, 'Not counted against model-a: the provider failed (rate limit).');
  assert.equal(completionLine(db, { runId: unknown }).notCounted, null, 'unknown faults are not claimed to be Orbit\'s or the provider\'s');
  assert.equal(completionLine(db, { runId: shipped }).notCounted, null);
  assert.match(completionLine(db, { runId: shipped }).line, /This run: shipped, 0 stuck loops\.$/);
  // 3rd..: the failed % shown is over attributed runs, so the 2 non-agent failures do not lower it.
  assert.match(a.line, /^model-a's 7th run here; 100% shipped\./);
});

// ── 3. session context ────────────────────────────────────────────────────

test('session context: shipped rate for the category and the tool stalled on most recently', () => {
  const db = freshDb();
  addRuns(db, 4, { model: 'model-a', outcome: 'shipped', category: 'bug-fix' });
  addRuns(db, 2, { model: 'model-a', outcome: 'failed', fault: 'agent', category: 'bug-fix' });
  addRuns(db, 9, { model: 'model-a', outcome: 'shipped', category: 'feature' });
  for (let i = 0; i < 4; i++) addCall(db, { session: 'old', model: 'model-a', tool: 'orbit_old_tool', argKeys: ['x'], at: NOW - 3 * DAY + i * 1000 });
  for (let i = 0; i < 4; i++) addCall(db, { session: 'new', model: 'model-a', tool: 'orbit_new_tool', argKeys: ['x'], at: NOW - DAY + i * 1000 });
  addCall(db, { session: 'other-model', model: 'model-z', tool: 'orbit_other', at: NOW - 1000 });

  const context = sessionContext(db, { project: 'demo', model: 'model-a', content: 'Fix the crash in the parser', now: NOW });
  assert.equal(context.category, 'bug-fix');
  assert.equal(context.lines.length, 2);
  assert.equal(context.lines[0], 'On this project you (model-a) shipped 4 of 6 bug-fix runs (67%).');
  assert.match(context.lines[1], /^The tool you stalled on most recently on this project: orbit_new_tool \(2026-11-26\)\.$/);
  assert.match(context.block, /^## Orbit scorecard\n\n/);

  const noStall = sessionContext(db, { project: 'demo', model: 'model-a', category: 'feature', now: NOW + 40 * DAY });
  assert.equal(noStall.lines.length, 1, 'a stall older than 30 days is not mentioned; the rate line remains');
  assert.equal(sessionContext(db, { project: 'demo', model: 'model-q', category: 'feature', now: NOW }), null, 'nothing to say about an unseen model');
});

test('the composer places the scorecard context, drops it first when over budget, and is unchanged without it', () => {
  const applyAgentPreamble = (_c, _r, prompt) => prompt;
  const base = { applyAgentPreamble, projectConfig: {}, executionRoot: '.', promptContent: 'TASK', projectSlug: 'demo' };
  const without = composeQueuedAgentPrompt({ ...base, options: { boardDigest: 'BOARD' } });
  assert.equal(without.payload, composeQueuedAgentPrompt({ ...base, options: { boardDigest: 'BOARD', scorecardContext: null } }).payload,
    'no scorecard context: the prompt is byte-identical');
  const withContext = composeQueuedAgentPrompt({ ...base, options: { boardDigest: 'BOARD', scorecardContext: '## Orbit scorecard\n\nLINE' } });
  assert.ok(withContext.payload.includes('## Orbit scorecard\n\nLINE'));
  assert.ok(withContext.payload.indexOf('BOARD') < withContext.payload.indexOf('## Orbit scorecard'));
  assert.ok(withContext.compositionMetadata.scorecardContextBytes > 0);

  const options = { boardDigest: 'BOARD', scorecardContext: '## Orbit scorecard\n\nLINE' };
  const ceiling = Buffer.byteLength(without.payload, 'utf8') + 4;
  const fitted = composeQueuedAgentPromptWithinBudget({ ...base, options }, { byteCeiling: ceiling });
  assert.ok(!fitted.payload.includes('Orbit scorecard'), 'two lines go first');
  assert.ok(fitted.payload.includes('BOARD'), 'the board digest survives when dropping the scorecard is enough');
  assert.equal(fitted.compositionMetadata.scorecardContextOmittedForBudget, true);
  assert.equal(fitted.compositionMetadata.boardDigestOmittedForBudget, undefined);
});

// ── 4. daily summary and digest ───────────────────────────────────────────

test('daily summary and Discord digest: one scorecard line and the week\'s worst tool', () => {
  const db = freshDb();
  addRuns(db, 6, { model: 'model-a', outcome: 'shipped', at: NOW - 2 * DAY });
  addRuns(db, 5, { model: 'model-b', outcome: 'shipped', at: NOW - 2 * DAY });
  addRuns(db, 8, { model: 'model-b', outcome: 'failed', fault: 'orbit', at: NOW - 2 * DAY });
  addRuns(db, 9, { model: 'model-c', outcome: 'shipped', at: NOW - 20 * DAY }); // outside the week
  for (let i = 0; i < 10; i++) addCall(db, { tool: 'orbit_flaky', result: i < 4 ? 'error' : 'ok', session: `f${i}`, at: NOW - 2 * DAY + i * 5000 });
  for (let i = 0; i < 12; i++) addCall(db, { tool: 'orbit_fine', result: i < 1 ? 'error' : 'ok', session: `g${i}`, at: NOW - 2 * DAY + i * 5000 });
  for (let i = 0; i < 3; i++) addCall(db, { tool: 'orbit_rare', result: 'error', session: `r${i}`, at: NOW - 2 * DAY + i * 5000 }); // under 5 calls

  const daily = dailyScorecard(db, { now: NOW });
  assert.equal(daily.scorecardLine, 'Agent scorecard, last 7 days: model-a shipped 6 of 6, model-b shipped 5 of 5.');
  assert.equal(daily.worstToolLine, 'Worst tool this week: orbit_flaky, 4 of 10 calls failed.');
  assert.deepEqual(daily.lines, [daily.scorecardLine, daily.worstToolLine]);

  const rows = [{ description: 'Faster pipeline', prompt_number: '8590' }];
  const notes = formatBuildNotes(rows, daily.lines);
  assert.equal(notes, ['🛠️ **Build notes**', '• Faster pipeline (#8590)', ...daily.lines].join('\n'));
  assert.equal(formatBuildNotes(rows), formatBuildNotes(rows, []), 'no scorecard lines: the digest is exactly what it was');
  assert.equal(formatBuildNotes([], daily.lines), null, 'scorecard lines never make an empty digest worth posting');
  assert.deepEqual(digestScorecardLines(db), daily.lines);
});

// ── 5. benchmark suggestion ───────────────────────────────────────────────

test('suggestion thresholds: two models within 10 points on 10+ runs each, or one above 40% agent-fault failures', () => {
  const close = freshDb();
  addRuns(close, 8, { model: 'model-a', outcome: 'shipped', category: 'refactor' });
  addRuns(close, 2, { model: 'model-a', outcome: 'failed', fault: 'agent', category: 'refactor' }); // 80%
  addRuns(close, 7, { model: 'model-b', outcome: 'shipped', category: 'refactor' });
  addRuns(close, 3, { model: 'model-b', outcome: 'failed', fault: 'agent', category: 'refactor' }); // 70%: exactly 10 points
  const hit = evaluateSuggestion(close, { project: 'demo' });
  assert.equal(hit.category, 'refactor');
  assert.equal(hit.reason, 'close');
  assert.equal(hit.text, 'Run a benchmark on your next refactor prompt?');
  assert.deepEqual(hit.models.sort(), ['model-a', 'model-b']);

  const wide = freshDb();
  addRuns(wide, 8, { model: 'model-a', outcome: 'shipped' });
  addRuns(wide, 2, { model: 'model-a', outcome: 'failed', fault: 'agent' }); // 80%
  addRuns(wide, 6, { model: 'model-b', outcome: 'shipped' });
  addRuns(wide, 4, { model: 'model-b', outcome: 'failed', fault: 'agent' }); // 60%: 20 points, and 40% is not above 40%
  assert.equal(evaluateSuggestion(wide, { project: 'demo' }), null, '20 points apart, and a 40% failure rate is not above 40%');

  const fewRuns = freshDb();
  addRuns(fewRuns, 5, { model: 'model-a', outcome: 'shipped' });
  addRuns(fewRuns, 4, { model: 'model-b', outcome: 'shipped' });
  addRuns(fewRuns, 5, { model: 'model-b', outcome: 'shipped', category: 'doc' });
  assert.equal(evaluateSuggestion(fewRuns, { project: 'demo' }), null, 'under 10 runs each: no "close" suggestion');

  const nineEach = freshDb();
  addRuns(nineEach, 9, { model: 'model-a', outcome: 'shipped' });
  addRuns(nineEach, 9, { model: 'model-b', outcome: 'shipped' });
  assert.equal(evaluateSuggestion(nineEach, { project: 'demo' }), null, '9 runs each is one short');

  const failing = freshDb();
  addRuns(failing, 2, { model: 'model-a', outcome: 'shipped', category: 'test' });
  addRuns(failing, 3, { model: 'model-a', outcome: 'failed', fault: 'agent', category: 'test' }); // 60% agent-fault failures
  const failingHit = evaluateSuggestion(failing, { project: 'demo' });
  assert.equal(failingHit.reason, 'failing');
  assert.equal(failingHit.category, 'test');

  const notAgent = freshDb();
  addRuns(notAgent, 5, { model: 'model-a', outcome: 'shipped' });
  addRuns(notAgent, 20, { model: 'model-a', outcome: 'failed', fault: 'orbit' });
  assert.equal(evaluateSuggestion(notAgent, { project: 'demo' }), null, 'Orbit-fault failures are not the agent\'s failure rate');

  const underFloor = freshDb();
  addRuns(underFloor, 1, { model: 'model-a', outcome: 'shipped' });
  addRuns(underFloor, 3, { model: 'model-a', outcome: 'failed', fault: 'agent' }); // 75% failing but only 4 attributed runs
  assert.equal(evaluateSuggestion(underFloor, { project: 'demo' }), null, 'the 5-run floor applies to the failure-rate offer too');
});

test('suggestion: at most once a week per project, hidden for 30 days after a dismissal', () => {
  const db = freshDb();
  addRuns(db, 2, { model: 'model-a', outcome: 'shipped' });
  addRuns(db, 3, { model: 'model-a', outcome: 'failed', fault: 'agent' });
  addRuns(db, 3, { project: 'second', model: 'model-a', outcome: 'shipped' });
  addRuns(db, 5, { project: 'second', model: 'model-a', outcome: 'failed', fault: 'agent' });

  assert.ok(offerSuggestion(db, { project: 'demo', now: NOW }), 'first offer');
  assert.equal(offerSuggestion(db, { project: 'demo', now: NOW + 3 * DAY }), null, 'not again within a week');
  assert.equal(offerSuggestion(db, { project: 'demo', now: NOW + SUGGESTION_INTERVAL_MS - 1 }), null, 'a week less a millisecond');
  assert.ok(offerSuggestion(db, { project: 'second', now: NOW + 3 * DAY }), 'the limit is per project');
  assert.ok(offerSuggestion(db, { project: 'demo', now: NOW + SUGGESTION_INTERVAL_MS }), 'offered again after a week');

  const later = NOW + 20 * DAY;
  assert.equal(dismissSuggestion(db, { project: 'demo', now: later }), true);
  assert.equal(offerSuggestion(db, { project: 'demo', now: later + 8 * DAY }), null, 'a week on, still hidden');
  assert.equal(offerSuggestion(db, { project: 'demo', now: later + SUGGESTION_DISMISS_MS - 1 }), null, '30 days less a millisecond');
  assert.ok(offerSuggestion(db, { project: 'demo', now: later + SUGGESTION_DISMISS_MS }), 'back after 30 days');
  assert.equal(offerSuggestion(db, { project: 'second', now: later + 8 * DAY }) != null, true, 'dismissal is per project');
});

// ── usage hook ────────────────────────────────────────────────────────────

test('each surface reports shown / followed / dismissed through the #8588 usage hook', async () => {
  const events = [];
  setActiveUsageSender({ recordSurfaceEvent: (surface, action) => { events.push(`${surface}:${action}`); return true; } });
  try {
    const db = freshDb();
    addRuns(db, 2, { model: 'model-a', outcome: 'shipped' });
    addRuns(db, 4, { model: 'model-a', outcome: 'failed', fault: 'agent' });
    const runId = addRun(db, { model: 'model-a', outcome: 'shipped' });
    const app = express();
    app.use(express.json());
    mountAgentScorecardRoutes({ app, requireLocalhost: (_req, _res, next) => next(), getDb: () => db });
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    try {
      const completion = await fetch(`${base}/api/agent-scorecard/surface/completion?project=demo&number=${1000 + runId}`).then((r) => r.json());
      assert.match(completion.completion.line, /^model-a's 7th run here; 43% shipped\. This run: shipped, 0 stuck loops\.$/);
      const daily = await fetch(`${base}/api/agent-scorecard/surface/daily`).then((r) => r.json());
      assert.match(daily.daily.scorecardLine, /^Agent scorecard, last 7 days: model-a shipped 3 of 7\.$/);
      const suggestion = await post('/api/agent-scorecard/surface/suggestion', { project: 'demo' });
      assert.equal(suggestion.suggestion.text, 'Run a benchmark on your next feature prompt?');
      assert.equal((await post('/api/agent-scorecard/surface/suggestion', { project: 'demo' })).suggestion, null, 'weekly limit holds over HTTP');
      assert.equal((await post('/api/agent-scorecard/surface/suggestion/dismiss', { project: 'demo' })).dismissed, true);
      const picker = await post('/api/agent-scorecard/surface/picker', { project: 'demo', content: 'Add a feature', model: 'model-a' });
      assert.equal(picker.picker, null, 'a single model never makes a comparison');
    } finally { await new Promise((resolve) => server.close(resolve)); }
    assert.deepEqual(events, ['completion-card:shown', 'daily-summary:shown', 'benchmark-suggestion:shown', 'benchmark-suggestion:dismissed']);
  } finally { setActiveUsageSender(null); }
});

test('surfaces work with no usage sender installed (the hook is optional)', () => {
  setActiveUsageSender(null);
  const db = freshDb();
  addRuns(db, 5, { model: 'model-a', outcome: 'failed', fault: 'agent' });
  assert.doesNotThrow(() => offerSuggestion(db, { project: 'demo', now: NOW }));
});

// ── the picker never changes the selection ────────────────────────────────

function loadClient({ responses = {} } = {}) {
  const posts = [];
  const elements = {
    'np-project': { value: 'demo' }, 'np-content': { value: 'Add a feature' }, 'np-model': { value: 'model-picked', options: [{ value: 'model-picked' }, { value: 'model-a' }] },
    'np-scorecard-line': { textContent: '', style: {} }, 'np-scorecard-suggestion': { innerHTML: '', style: {} },
  };
  const calls = { entered: 0, closed: 0, prefill: null };
  const window = { _benchPrefill: (value) => { calls.prefill = value; } };
  const context = vm.createContext({
    window, document: { getElementById: (id) => elements[id] || null }, setTimeout, clearTimeout, Promise, console,
    safeFetch: async (path, _timeout, options = {}) => { posts.push({ path, body: options.body ? JSON.parse(options.body) : null }); return responses[path] ?? { ok: true }; },
    closeNewPromptModal: () => { calls.closed += 1; }, enterBenchmarkMode: () => { calls.entered += 1; },
  });
  vm.runInContext(readFileSync('src/modules/scorecard-surfaces.js', 'utf8'), context);
  return { surfaces: window.OrbitScorecardSurfaces, elements, posts, calls };
}

test('the picker line informs only: it never writes to the model select', async () => {
  const { surfaces: client, elements, posts } = loadClient({ responses: {
    '/api/agent-scorecard/surface/picker': { ok: true, picker: { line: 'On this project, feature: model-a shipped 8 of 9, model-b shipped 5 of 9.', models: [{ model: 'model-a' }] } },
  } });
  const before = JSON.stringify(elements['np-model']);
  await client.refreshPicker();
  assert.equal(elements['np-scorecard-line'].textContent, 'On this project, feature: model-a shipped 8 of 9, model-b shipped 5 of 9.');
  assert.equal(elements['np-model'].value, 'model-picked', 'the selected model is untouched');
  assert.equal(JSON.stringify(elements['np-model']), before, 'neither value nor options changed');
  assert.deepEqual(posts[0].body, { project: 'demo', content: 'Add a feature', model: 'model-picked' });
  assert.ok(posts.some((p) => p.path === '/api/usage-sharing/surface-event' && p.body.surface === 'model-picker' && p.body.action === 'shown'));
  await client.refreshPicker();
  assert.equal(posts.filter((p) => p.body?.action === 'shown').length, 1, 'the same line is reported shown once');
});

test('no line below the floor: the picker element is hidden, never a placeholder', async () => {
  const { surfaces: client, elements } = loadClient({ responses: { '/api/agent-scorecard/surface/picker': { ok: true, picker: null } } });
  await client.refreshPicker();
  assert.equal(elements['np-scorecard-line'].textContent, '');
  assert.equal(elements['np-scorecard-line'].style.display, 'none');
});

test('suggestion offer: following pre-fills Benchmark Mode, dismissing hides it, neither opens a pop-up', async () => {
  const suggestion = { project: 'demo', category: 'refactor', reason: 'close', models: ['model-a', 'model-b'], text: 'Run a benchmark on your next refactor prompt?' };
  const { surfaces: client, elements, posts, calls } = loadClient({ responses: { '/api/agent-scorecard/surface/suggestion': { ok: true, suggestion } } });
  await client.offerSuggestion();
  assert.match(elements['np-scorecard-suggestion'].innerHTML, /Run a benchmark on your next refactor prompt\?/);
  assert.equal(elements['np-model'].value, 'model-picked', 'the offer does not touch the selection');

  client.followSuggestion();
  assert.equal(calls.entered, 1);
  assert.equal(JSON.stringify(calls.prefill), JSON.stringify({ category: 'refactor', models: ['model-a', 'model-b'], project: 'demo' }));
  assert.ok(posts.some((p) => p.body?.surface === 'benchmark-suggestion' && p.body.action === 'followed'));
  assert.equal(elements['np-scorecard-suggestion'].style.display, 'none');

  const second = loadClient({ responses: { '/api/agent-scorecard/surface/suggestion': { ok: true, suggestion } } });
  await second.surfaces.offerSuggestion();
  second.surfaces.dismissSuggestion();
  assert.ok(second.posts.some((p) => p.path === '/api/agent-scorecard/surface/suggestion/dismiss' && p.body.project === 'demo'));
  assert.equal(second.elements['np-scorecard-suggestion'].style.display, 'none');
});

test('no pop-ups: the scorecard module and its dashboard hooks use no alert, confirm, prompt or dialog', () => {
  const source = readFileSync('src/modules/scorecard-surfaces.js', 'utf8');
  assert.doesNotMatch(source, /\b(alert|confirm|prompt)\s*\(|showModal|openModal|window\.open/);
  assert.doesNotMatch(readFileSync('src/agent-scorecard/surfaces.js', 'utf8'), /fetch\(|callSivants|anthropic/i, 'no model call');
});

test('the dashboard wires each surface exactly where the existing line is added', () => {
  const html = readFileSync('src/dashboard.html', 'utf8');
  assert.match(html, /<script src="modules\/scorecard-surfaces\.js"><\/script>/);
  assert.match(html, /id="np-scorecard-line"/);
  assert.match(html, /id="np-scorecard-suggestion"/);
  assert.match(html, /OrbitScorecardSurfaces\.completionHtml\(slug, promptNumber\)/);
  assert.match(html, /OrbitScorecardSurfaces\.dailyHtml\(/);
  assert.match(readFileSync('src/modules/modals.js', 'utf8'), /OrbitScorecardSurfaces\.onPromptModalOpen\(\)/);
  assert.match(readFileSync('src/modules/benchmark-mode.js', 'utf8'), /window\._benchPrefill = _benchPrefill/);
});

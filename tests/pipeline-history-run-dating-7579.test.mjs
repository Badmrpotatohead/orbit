// #7579 — Pipeline History dates rows by when the work ended.
//
// Measured 2026-09-16: orbit #7259 (q11818) stalled on 2026-09-07 with
// completed_at NULL. `/queue/all` still placed it in section 'history' with
// status 'completed', because git evidence resolved the verdict in JS while the
// SQL row was still `stalled` — a status the classifier deliberately lets bypass
// the date window. Nothing re-checked the window after that promotion, so a
// nine-day-old row matched every window including "Today".
//
// The second half is the operator repair. `POST /api/queue/11818/resolve-shipped`
// wrote `completed_at = COALESCE(completed_at, verdictWrittenAt)` — the repair
// moment — so an old run read as finished today.
//
// The rule under test: a History window places a row by when its work ended
// (completed_at when it reflects the run, else last stream activity / report
// time / verified commit time), a row with no determinable end time falls back to
// its best run timestamp instead of matching everything, and a repair records its
// own resolution time without re-dating the run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { createQueueAllDbReader } from '../src/queue-all-worker-db.js';
import Database from './helpers/sqlite.mjs';

const NOW_MS = Date.parse('2026-09-16T22:00:00.000Z');
const RUN_DAY = '2026-09-07';
const RUN_STARTED_AT = '2026-09-07 18:30:00';
const RUN_LAST_STREAM_AT = '2026-09-07 18:45:00';
const REPAIR_AT = '2026-09-16 21:57:13';
const FINISHED_TODAY_AT = '2026-09-16 20:00:00';
const CONFIG = { projects: { orbit: { display_name: 'Orbit' } } };

// The repair write, as `applyCanonicalVerdict` performs it: completed_at may only
// be filled from the run's own evidence, with the write moment as the last
// resort for a row that never ran.
const REPAIR_COMPLETED_AT_SQL = 'COALESCE(completed_at, last_stream_activity_at, started_at, ?)';

function createFixtureDb(rows) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      prompt_number TEXT,
      content TEXT,
      status TEXT,
      verdict TEXT,
      verdict_source TEXT,
      verdict_source_canonical TEXT,
      verdict_rank INTEGER,
      verdict_evidence TEXT,
      verdict_written_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      cleared_at TEXT,
      last_stream_activity_at TEXT,
      report_seen_at TEXT,
      report_status TEXT,
      report_summary TEXT,
      reported_commit_hash TEXT,
      commit_verified_at TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_push_state TEXT,
      push_confirmed_at TEXT,
      terminal_reason TEXT,
      metadata TEXT,
      launch_attempt_id TEXT,
      root_queue_row_id INTEGER,
      coordinator_id INTEGER
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY,
      project TEXT,
      commit_hash TEXT,
      queue_row_id INTEGER,
      root_queue_row_id INTEGER,
      is_task_commit INTEGER
    );
  `);
  const columns = [
    'id', 'project', 'prompt_number', 'content', 'status', 'verdict', 'verdict_source',
    'verdict_source_canonical', 'verdict_rank', 'verdict_evidence', 'verdict_written_at',
    'created_at', 'updated_at', 'started_at', 'completed_at', 'cleared_at',
    'last_stream_activity_at', 'report_seen_at', 'report_status', 'report_summary',
    'reported_commit_hash', 'commit_verified_at', 'commit_verified_hash', 'run_commit_hash',
    'integrated_commit_hash', 'integration_push_state', 'push_confirmed_at',
    'terminal_reason', 'metadata', 'launch_attempt_id', 'root_queue_row_id', 'coordinator_id',
  ];
  const insert = db.prepare(`INSERT INTO prompts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const source of rows) {
    const row = {
      project: 'orbit',
      prompt_number: String(source.id),
      content: `[Orbit] Prompt #${source.id} — ${source.caseName || source.status}`,
      created_at: RUN_STARTED_AT,
      updated_at: RUN_STARTED_AT,
      ...source,
    };
    insert.run(...columns.map((column) => row[column] ?? null));
  }
  return db;
}

function payloadFor(db, days, params = {}) {
  const dbReader = createQueueAllDbReader(db);
  const payload = JSON.parse(buildQueueAllPayload({
    dbReader,
    nowMs: NOW_MS,
    params: { activeOnly: false, showAll: false, days, tab: null, limit: 200, ...params },
    config: CONFIG,
  }).body);
  return payload.items;
}

function itemByRowId(items, id) {
  return items.find((item) => Number(item.queueRowId) === Number(id)) || null;
}

// The client store is an IIFE over globals, loaded exactly as the browser loads
// it (the loader tests/needs-you-admission-6435.test.mjs uses). `require()` would
// return an empty namespace here: package.json sets `"type": "module"`.
const storeContext = vm.createContext({ console });
storeContext.globalThis = storeContext;
vm.runInContext(readFileSync(new URL('../src/modules/pipeline-item-contract.js', import.meta.url), 'utf8'), storeContext);
vm.runInContext(readFileSync(new URL('../src/modules/pipeline-store.js', import.meta.url), 'utf8'), storeContext);
const store = storeContext.OrbitPipelineStore;

const ONE_DAY_MS = 86_400_000;

function serverHistoryRowIds(items) {
  return items
    .filter((item) => item.section === 'history')
    .map((item) => Number(item.queueRowId))
    .sort((left, right) => left - right);
}

function clientHistoryModels(items, sinceMs) {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items,
    replace: true,
  });
  return store.selectSectionViewModels(state, null, 'history', { sinceMs });
}

function clientHistoryRowIds(items, sinceMs) {
  // Spread into a host-realm array: the store's arrays come from the vm context,
  // and a cross-realm array fails assert.deepEqual on prototype identity alone.
  return [...clientHistoryModels(items, sinceMs)]
    .map((model) => Number(model.item.queueRowId))
    .sort((left, right) => left - right);
}

// The q11818 shape: stalled when the run died, no finish time anywhere on the
// row, but git evidence that proves the work landed.
const STALLED_WITH_GIT_EVIDENCE = Object.freeze({
  id: 11820,
  caseName: 'stalled with landed git evidence',
  status: 'stalled',
  completed_at: null,
  cleared_at: null,
  last_stream_activity_at: RUN_LAST_STREAM_AT,
  commit_verified_at: '2026-09-07 19:30:00',
  integrated_commit_hash: 'b5a1db14',
  integration_push_state: 'pushed',
  push_confirmed_at: '2026-09-07 20:00:00',
  terminal_reason: JSON.stringify({ finalState: 'SHIPPED', state: 'AUTH_OUTAGE', headline: 'stalled during auth outage' }),
});

test('#7579 a stalled row whose work ended nine days ago does not appear in Today', () => {
  const db = createFixtureDb([
    STALLED_WITH_GIT_EVIDENCE,
    // The deliberate age bypass: an actionable row never ages out of the queue.
    // #5954 documented it and this fix must not remove it.
    {
      id: 11818,
      caseName: 'stalled and still actionable',
      status: 'stalled',
      completed_at: null,
      cleared_at: null,
      last_stream_activity_at: RUN_LAST_STREAM_AT,
      error: 'Claude auth expired before the run could finish',
    },
  ]);
  try {
    const today = payloadFor(db, 1);
    assert.equal(
      itemByRowId(today, 11820),
      null,
      'a row whose run ended 2026-09-07 must not be in the Today window',
    );
    assert.ok(
      itemByRowId(today, 11818),
      'an actionable stalled row must keep its documented age bypass',
    );
    assert.equal(itemByRowId(today, 11818).section, 'needs-attention');

    // Wide windows still show it, placed on the day its work ended.
    const wide = payloadFor(db, 30);
    const settled = itemByRowId(wide, 11820);
    assert.ok(settled, 'a wide window must still show the run');
    assert.equal(settled.section, 'history');
    assert.match(String(settled.time), new RegExp(`^${RUN_DAY}`), 'placed on its run-end date');
  } finally {
    db.close();
  }
});

test('#7579 a row with no determinable end time matches no bounded window', () => {
  const db = createFixtureDb([
    {
      // The "missing data" half of the defect: every timestamp is absent, so the
      // build used to hand the row `now` and it matched every window.
      id: 11900,
      caseName: 'no timestamps at all',
      status: 'stalled',
      created_at: null,
      updated_at: null,
      started_at: null,
      completed_at: null,
      cleared_at: null,
      last_stream_activity_at: null,
      integrated_commit_hash: 'b5a1db14',
      integration_push_state: 'pushed',
      push_confirmed_at: '2026-09-07 20:00:00',
      terminal_reason: JSON.stringify({ finalState: 'SHIPPED', state: 'AUTH_OUTAGE', headline: 'stalled' }),
    },
  ]);
  try {
    assert.equal(
      itemByRowId(payloadFor(db, 1), 11900),
      null,
      'no determinable end time must not match a bounded window',
    );
    assert.ok(
      itemByRowId(payloadFor(db, 0, { showAll: true }), 11900),
      'explicit all-history still shows the row',
    );
  } finally {
    db.close();
  }
});

test('#7579 resolve-shipped keeps an old run out of Today and dates it by the run', () => {
  const adjudication = {
    verdict: 'shipped',
    actor: 'dashboard-operator',
    note: null,
    provenance: { route: 'resolve-shipped', resolvedAt: REPAIR_AT, commit: 'b5a1db14' },
  };
  const repairedTerminalReason = JSON.stringify({
    state: 'SHIPPED',
    headline: 'Completed — operator confirmed the commit on origin/master',
    evidence: { source: 'completion-decision', decisionVersion: 1, adjudication },
  });
  const db = createFixtureDb([
    // (a) repaired before this fix landed: the old writer stamped the repair
    // moment into completed_at, so the row reads as finished today.
    {
      id: 11830,
      caseName: 'repaired under the old writer',
      status: 'completed',
      verdict: 'shipped',
      verdict_source: 'manual',
      verdict_source_canonical: 'manual',
      verdict_written_at: REPAIR_AT,
      completed_at: REPAIR_AT,
      last_stream_activity_at: RUN_LAST_STREAM_AT,
      terminal_reason: repairedTerminalReason,
    },
    // (b) repaired after this fix: completed_at carries the run's own end.
    {
      id: 11831,
      caseName: 'repaired under the run-end ladder',
      status: 'completed',
      verdict: 'shipped',
      verdict_source: 'manual',
      verdict_source_canonical: 'manual',
      verdict_written_at: REPAIR_AT,
      completed_at: null,
      last_stream_activity_at: RUN_LAST_STREAM_AT,
      terminal_reason: repairedTerminalReason,
    },
  ]);
  // Emulate the repaired write. Under the fix the ladder fills completed_at from
  // the run's own evidence; before it, `?` (the repair moment) was the whole rule.
  // q11830's fixture already carries the old writer's result (completed_at = the
  // repair moment). q11831 gets the fixed ladder applied to its empty column.
  db.prepare(`UPDATE prompts SET completed_at = ${REPAIR_COMPLETED_AT_SQL} WHERE id = ?`)
    .run(REPAIR_AT, 11831);
  try {
    const today = payloadFor(db, 1);
    assert.equal(itemByRowId(today, 11830), null, 'a repaired old run is not today\'s work');
    assert.equal(itemByRowId(today, 11831), null, 'a repaired old run is not today\'s work');

    const wide = payloadFor(db, 30);
    for (const id of [11830, 11831]) {
      const item = itemByRowId(wide, id);
      assert.ok(item, `q${id} must still appear in a wide window`);
      assert.match(String(item.time), new RegExp(`^${RUN_DAY}`), `q${id} placed on its run-end date`);
      assert.equal(item.verdictSource, 'manual', `q${id} records the repair as its verdict source`);
      assert.equal(
        item.terminalReason?.evidence?.adjudication?.provenance?.resolvedAt,
        REPAIR_AT,
        `q${id} records the resolution time separately`,
      );
    }

    // The repair moment is recorded separately and is NOT the run's end.
    const stored = db.prepare('SELECT completed_at, verdict_written_at FROM prompts WHERE id = 11831').get();
    assert.notEqual(stored.completed_at, REPAIR_AT, 'completed_at must not be the repair moment');
    assert.equal(stored.verdict_written_at, REPAIR_AT, 'the repair time is kept on verdict_written_at');
  } finally {
    db.close();
  }
});

test('#7579 a normal run that finished today still appears in Today', () => {
  const db = createFixtureDb([
    {
      id: 11822,
      caseName: 'finished today',
      status: 'completed',
      verdict: 'shipped',
      verdict_source: 'git_commit',
      verdict_source_canonical: 'canonical_git_evidence',
      created_at: FINISHED_TODAY_AT,
      updated_at: FINISHED_TODAY_AT,
      started_at: '2026-09-16 19:00:00',
      completed_at: FINISHED_TODAY_AT,
      last_stream_activity_at: '2026-09-16 19:59:00',
      report_seen_at: FINISHED_TODAY_AT,
      commit_verified_at: FINISHED_TODAY_AT,
      commit_verified_hash: 'abc12345',
      terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Completed' }),
    },
  ]);
  try {
    const today = payloadFor(db, 1);
    const item = itemByRowId(today, 11822);
    assert.ok(item, 'a run that finished today belongs in Today');
    assert.equal(item.section, 'history');
    assert.match(String(item.time), /^2026-09-16/);
  } finally {
    db.close();
  }
});

test('#7579 the client places a row in the same window the server does', () => {
  // A snapshot that still contains the old rows, which is the situation the
  // client filter exists for: /queue/all answered a wide window and the operator
  // narrowed to Today. The client must drop what the server would have dropped.
  const adjudication = {
    verdict: 'shipped',
    actor: 'dashboard-operator',
    note: null,
    provenance: { route: 'resolve-shipped', resolvedAt: REPAIR_AT, commit: 'b5a1db14' },
  };
  const db = createFixtureDb([
    STALLED_WITH_GIT_EVIDENCE,
    {
      id: 11830,
      caseName: 'repaired old run',
      status: 'completed',
      verdict: 'shipped',
      verdict_source: 'manual',
      verdict_source_canonical: 'manual',
      verdict_written_at: REPAIR_AT,
      completed_at: REPAIR_AT,
      last_stream_activity_at: RUN_LAST_STREAM_AT,
      terminal_reason: JSON.stringify({
        state: 'SHIPPED',
        headline: 'Completed - operator confirmed the commit on origin/master',
        evidence: { source: 'completion-decision', decisionVersion: 1, adjudication },
      }),
    },
    {
      id: 11822,
      caseName: 'finished today',
      status: 'completed',
      verdict: 'shipped',
      verdict_source: 'git_commit',
      verdict_source_canonical: 'canonical_git_evidence',
      created_at: FINISHED_TODAY_AT,
      updated_at: FINISHED_TODAY_AT,
      started_at: '2026-09-16 19:00:00',
      completed_at: FINISHED_TODAY_AT,
      last_stream_activity_at: '2026-09-16 19:59:00',
      report_seen_at: FINISHED_TODAY_AT,
      commit_verified_at: FINISHED_TODAY_AT,
      commit_verified_hash: 'abc12345',
      terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Completed' }),
    },
  ]);
  try {
    const wide = payloadFor(db, 30);

    // Same question, same answer. windowCutoffMs() derives the server's cutoff as
    // nowMs - days*86_400_000, which is the sinceMs the client compares against,
    // so the two selectors must return the identical History rows for days=N.
    for (const days of [1, 30]) {
      assert.deepEqual(
        clientHistoryRowIds(wide, NOW_MS - (days * ONE_DAY_MS)),
        serverHistoryRowIds(payloadFor(db, days)),
        `days=${days}: client and server must agree on the History window`,
      );
    }
    assert.deepEqual(
      clientHistoryRowIds(wide, NOW_MS - ONE_DAY_MS),
      [11822],
      'Today holds the run that ended today and nothing else',
    );

    // The client dates the repaired row by its run's end too, not by the repair.
    const repairedModel = clientHistoryModels(wide, NOW_MS - (30 * ONE_DAY_MS))
      .find((model) => Number(model.item.queueRowId) === 11830);
    assert.ok(repairedModel, 'the wide window still holds the repaired row');
    assert.equal(repairedModel.completion.ms, Date.parse('2026-09-07T18:45:00Z'));
    assert.notEqual(repairedModel.completion.ms, Date.parse('2026-09-16T21:57:13Z'));
  } finally {
    db.close();
  }
});

test('#7579 the client completion resolver keeps the pinned producer contract', () => {
  // Duplicated from tests/pipeline-history-reducer-5821.test.mjs on purpose: that
  // suite cannot run in this environment (ERR_REQUIRE_ESM from html-encoding-sniffer
  // under the runner), and this is the contract the run-dating authority now reads
  // ahead of. A projected record that carries only the producer vocabulary must
  // still resolve, so `pipeline-history-reducer`'s pinned expectations stay pinned.
  const canonical = store.resolveTerminalCompletionTimestamp({
    completedAt: '2026-08-22 12:00:00',
    time: '2026-08-22T13:00:00Z',
  });
  assert.equal(canonical.value, '2026-08-22 12:00:00');
  assert.equal(canonical.ms, Date.parse('2026-08-22T12:00:00Z'));
  assert.equal(
    store.resolveTerminalCompletionTimestamp({ timestamp: '2026-08-22T12:01:00Z' }).ms,
    Date.parse('2026-08-22T12:01:00Z'),
  );
});

// ---------------------------------------------------------------------------
// The writer half of requirement 2. The tests above prove the read side dates a
// repaired row by its run; these prove the write side never gives it a repair
// date to read in the first place. `applyCanonicalVerdict` is the single door
// every repair (resolve-shipped, reverify-settle, the git-evidence settle) goes
// through, so its UPDATE statement is extracted from src/queue.js and executed
// against a fixture table rather than restated here: a change to the ladder that
// is not also a change to the statement cannot silently pass this.
// ---------------------------------------------------------------------------

const WRITE_MOMENT = REPAIR_AT;

function createVerdictWriterDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      status TEXT,
      verdict TEXT,
      verdict_evidence TEXT,
      verdict_written_at TEXT,
      verdict_source TEXT,
      verdict_source_canonical TEXT,
      verdict_rank INTEGER,
      verdict_write_seq INTEGER,
      report_status TEXT,
      terminal_reason TEXT,
      launch_state TEXT,
      claimed_by TEXT,
      lease_started_at TEXT,
      owner_pid INTEGER,
      owner_session_id TEXT,
      state_entered_at TEXT,
      state_deadline_at TEXT,
      next_recheck_at TEXT,
      finalizing_started_at TEXT,
      finalizing_deadline_at TEXT,
      completed_at TEXT,
      last_stream_activity_at TEXT,
      started_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      commit_verified_at TEXT,
      error TEXT,
      stderr TEXT,
      cancelled_by_user INTEGER DEFAULT 0,
      launch_attempt_id TEXT
    );
  `);
  return db;
}

// The canonical verdict UPDATE, read out of src/queue.js and evaluated with the
// real runCompletedAtSql(), so this cannot drift from production. Anchored on SQL
// the statement has always carried.
function verdictWriterSql() {
  const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const marker = source.indexOf('reported_commit_hash = CASE WHEN');
  assert.ok(marker > 0, 'the canonical verdict UPDATE is no longer in src/queue.js');
  const open = source.lastIndexOf('d.prepare(`', marker);
  assert.ok(open > 0, 'the canonical verdict UPDATE is no longer a d.prepare template');
  const start = open + 'd.prepare(`'.length;
  const end = source.indexOf('`', start);
  assert.ok(end > start, 'the canonical verdict UPDATE template is unterminated');
  const template = source.slice(start, end);
  const contract = storeContext.OrbitPipelineItemContract;
  return new Function('runCompletedAtSql', `return \`${template}\`;`)(contract.runCompletedAtSql);
}

// 0-based index of the first `?` appearing after `fragment`.
function placeholderAfter(sql, fragment) {
  const at = sql.indexOf(fragment);
  assert.ok(at > 0, `the verdict UPDATE no longer carries: ${fragment}`);
  return (sql.slice(0, at + fragment.length).match(/\?/g) || []).length;
}

function applyVerdictWrite(db, sql, rowId) {
  const args = new Array((sql.match(/\?/g) || []).length).fill(null);
  // Bound where queue.js binds verdictWrittenAt: into the repair's own record,
  // into state_entered_at, and into the completed_at ladder's last resort.
  args[placeholderAfter(sql, 'verdict_written_at = ')] = WRITE_MOMENT;
  args[placeholderAfter(sql, 'state_entered_at = ')] = WRITE_MOMENT;
  args[placeholderAfter(sql, 'completed_at = ')] = WRITE_MOMENT;
  args[placeholderAfter(sql, 'WHERE id = ')] = rowId;
  assert.equal(db.prepare(sql).run(...args).changes, 1, 'the verdict UPDATE must match the fixture row');
}

test('#7579 the canonical verdict writer dates completed_at by the run, not the repair', () => {
  const sql = verdictWriterSql();
  const db = createVerdictWriterDb();
  try {
    db.prepare(`
      INSERT INTO prompts (id, status, completed_at, last_stream_activity_at, started_at)
      VALUES (1, 'stalled', NULL, ?, ?)
    `).run(RUN_LAST_STREAM_AT, RUN_STARTED_AT);

    applyVerdictWrite(db, sql, 1);

    const row = db.prepare('SELECT completed_at, verdict_written_at FROM prompts WHERE id = 1').get();
    assert.notEqual(
      row.completed_at,
      WRITE_MOMENT,
      'a repair must not re-date the run: completed_at took the write moment',
    );
    assert.equal(
      row.completed_at,
      RUN_LAST_STREAM_AT,
      'completed_at must reflect when the run ended, not when it was repaired',
    );
    // The repair still records its own time, which is requirement 2's other half.
    assert.equal(row.verdict_written_at, WRITE_MOMENT, 'the repair moment is recorded separately');
  } finally {
    db.close();
  }
});

test('#7579 the verdict writer keeps the write moment as the last resort for a row that never ran', () => {
  const sql = verdictWriterSql();
  const db = createVerdictWriterDb();
  try {
    db.prepare(`
      INSERT INTO prompts (id, status, completed_at, last_stream_activity_at, started_at)
      VALUES (1, 'stalled', NULL, NULL, NULL)
    `).run();

    applyVerdictWrite(db, sql, 1);

    assert.equal(
      db.prepare('SELECT completed_at FROM prompts WHERE id = 1').get().completed_at,
      WRITE_MOMENT,
      'a row with no run evidence at all still gets the write moment, as before',
    );
  } finally {
    db.close();
  }
});

test('#7579 the verdict writer never overwrites a completed_at the run already earned', () => {
  const sql = verdictWriterSql();
  const db = createVerdictWriterDb();
  try {
    const original = '2026-09-07 18:50:00';
    db.prepare(`
      INSERT INTO prompts (id, status, completed_at, last_stream_activity_at, started_at)
      VALUES (1, 'stalled', ?, ?, ?)
    `).run(original, RUN_LAST_STREAM_AT, RUN_STARTED_AT);

    applyVerdictWrite(db, sql, 1);

    assert.equal(
      db.prepare('SELECT completed_at FROM prompts WHERE id = 1').get().completed_at,
      original,
      'COALESCE must keep the end the run already recorded',
    );
  } finally {
    db.close();
  }
});


test('#7018 a never-started launch failure appears on its failure day in SQL, server and client History', () => {
  const failure = { failureClass: 'pre_registration_failure', state: 'paused_launch_failed', failedAt: FINISHED_TODAY_AT };
  const db = createFixtureDb([
    { id: 1512, status: 'launch_failed', metadata: JSON.stringify({ launchRetry: failure }) },
    { id: 1513, status: 'launch_failed', updated_at: FINISHED_TODAY_AT, metadata: '{}' },
    { id: 1514, status: 'completed', completed_at: RUN_LAST_STREAM_AT, metadata: JSON.stringify({ launchRetry: failure }) },
    { id: 1515, status: 'launch_failed', metadata: 'broken-json' },
    { id: 1516, status: 'launch_failed', metadata: JSON.stringify({ launchRetry: { ...failure, failedAt: 'not-a-date' } }) },
    { id: 1517, status: 'launch_failed', metadata: JSON.stringify({ launchRetry: { ...failure, state: 'scheduled' } }) },
  ]);
  try {
    const items = payloadFor(db, 1);
    assert.ok(itemByRowId(items, 1512), 'the failed prerequisite must survive SQL date preselection');
    assert.equal(itemByRowId(items, 1512).time, FINISHED_TODAY_AT);
    assert.equal(store.resolveWorkElapsedSeconds(itemByRowId(items, 1512), NOW_MS), 0,
      'queue waiting time is never displayed as work performed by an agent that did not launch');
    assert.deepEqual(serverHistoryRowIds(items), [1512]);
    const client = clientHistoryModels(items, NOW_MS - ONE_DAY_MS);
    assert.equal(client.length, 1);
    assert.equal(Number(client[0].item.queueRowId), 1512);
    assert.equal(db.prepare('SELECT started_at, completed_at FROM prompts WHERE id=1512').get().started_at, null);
    assert.equal(db.prepare('SELECT started_at, completed_at FROM prompts WHERE id=1512').get().completed_at, null);
  } finally { db.close(); }
});

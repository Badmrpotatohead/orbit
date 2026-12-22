import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import Database from 'better-sqlite3';
import { JSDOM } from 'jsdom';
import { PLUGIN_QUEUE_PHASES } from '../src/plugins/plugin-queue-phase.js';
import mapper from '../src/work-lifecycle.cjs';
import { WorkBoardStore, workCardProjection, WORK_COLUMNS, ensureWorkBoardSchema } from '../src/work-board.js';
import privacy from '../defaults/plugins/orbit-itsaplan/privacy.js';
await import('../src/modules/pipeline-item-contract.js');
const { PIPELINE_STATUS_CLASSIFICATIONS } = globalThis.OrbitPipelineItemContract;

const root = mkdtempSync(join(tmpdir(), 'orbit-work-board-'));
process.env.ORBIT_CONFIG_DIR = root;
const config = { projectsRoot: root, settings: {}, projects: { fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } }, other: { path: root } } };
writeFileSync(join(root, 'config.json'), JSON.stringify(config));
const { createWorkBoardToolCategory } = await import('../src/mcp-tools/work-board.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const store = new WorkBoardStore(db, { resolveVerdict: queue.resolveVerdict });
const addPrompt = (status, tier = 'medium') => queue.enqueue('fixture', `[Fixture] Prompt #NEXT — work\ncomplexity: ${tier}\naudit: false\n\nOriginal task text.`, { complexity: tier }, status);
test.after(() => { try { db.close(); rmSync(root, { recursive: true, force: true }); } catch { /* process owns any remaining SQLite handles */ } });

test('the work migration is additive and preserves existing queue data', () => {
  const legacy = new Database(':memory:');
  try {
    legacy.exec("CREATE TABLE prompts(id INTEGER PRIMARY KEY, content TEXT, status TEXT); INSERT INTO prompts VALUES(1,'Original user content','running');");
    const before = legacy.prepare('SELECT * FROM prompts').all();
    new WorkBoardStore(legacy);
    assert.deepEqual(legacy.prepare('SELECT * FROM prompts').all(), before);
    assert.deepEqual(legacy.prepare('PRAGMA table_info(prompts)').all().map(c => c.name), ['id', 'content', 'status']);
    assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('work_cards','work_card_comments')").get().n, 2);
  } finally { legacy.close(); }
});

test('pre-board acceptance uses immutable UTC start time and never writes an acceptance comment', () => {
  const setting = () => db.prepare("SELECT value FROM work_board_settings WHERE key='acceptance_since'").get().value;
  const acceptanceSince = setting();
  const sinceMs = Date.parse(acceptanceSince);
  const beforeSqlite = new Date(sinceMs - 60_000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
  const afterIso = new Date(sinceMs + 60_000).toISOString();
  const beforeId = addPrompt('completed', 'medium');
  const afterId = addPrompt('completed', 'medium');
  const clearId = addPrompt('cleared_error', 'high');
  const failureId = addPrompt('failed', 'high');
  const recentFailureId = addPrompt('launch_failed', 'high');
  db.prepare("UPDATE prompts SET verdict='shipped', completed_at=?, updated_at=? WHERE id=?").run(beforeSqlite, beforeSqlite, beforeId);
  db.prepare("UPDATE prompts SET verdict='shipped', completed_at=?, updated_at=? WHERE id=?").run(afterIso, afterIso, afterId);
  db.prepare('UPDATE prompts SET completed_at=NULL, cleared_at=?, updated_at=? WHERE id=?').run(beforeSqlite, beforeSqlite, clearId);
  db.prepare('UPDATE prompts SET completed_at=?, updated_at=? WHERE id=?').run(beforeSqlite, beforeSqlite, failureId);
  db.prepare('UPDATE prompts SET completed_at=?, updated_at=? WHERE id=?').run(afterIso, afterIso, recentFailureId);

  const before = store.list('fixture', { limit: null }).find(card => card.headQueueId === beforeId);
  const after = store.list('fixture', { limit: null }).find(card => card.headQueueId === afterId);
  const cleared = store.list('fixture', { limit: null }).find(card => card.headQueueId === clearId);
  const recentFailure = store.list('fixture', { limit: null }).find(card => card.headQueueId === recentFailureId);
  assert.equal(before.column, 'Done');
  assert.equal(before.acceptedBeforeBoard, true);
  assert.equal(after.column, 'Ready for human review');
  assert.equal(after.acceptedBeforeBoard, false);
  assert.equal(cleared, undefined, 'old cleared_error is hidden by default');
  assert.equal(store.list('fixture', { showHidden: true, limit: null }).find(card => card.headQueueId === clearId).hidden, true);
  assert.equal(store.list('fixture', { limit: null }).some(card => card.headQueueId === failureId), false,
    'a terminal failed card finished before the board is hidden by default');
  const hiddenFailure = store.list('fixture', { showHidden: true, limit: null }).find(card => card.headQueueId === failureId);
  assert.equal(hiddenFailure.hidden, true);
  assert.equal(hiddenFailure.badge, 'Problem', 'the hidden failure remains inspectable with its Problem badge');
  assert.ok(hiddenFailure.history.some(row => Number(row.id) === failureId), 'the hidden failure retains its history');
  assert.equal(recentFailure.column, 'In development', 'a failure finished after the board start stays visible');
  assert.equal(recentFailure.badge, 'Problem');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_card_comments WHERE decision='accepted'").get().n, 0);

  ensureWorkBoardSchema(db);
  new WorkBoardStore(db, { resolveVerdict: queue.resolveVerdict });
  assert.equal(setting(), acceptanceSince, 'repeat migration and a new store do not move the start date');
});

test('a retry of a hidden pre-board failure is visible while the new head runs', () => {
  const acceptanceSince = db.prepare("SELECT value FROM work_board_settings WHERE key='acceptance_since'").get().value;
  const beforeSqlite = new Date(Date.parse(acceptanceSince) - 60_000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
  const failedId = addPrompt('failed', 'high');
  db.prepare('UPDATE prompts SET completed_at=?, updated_at=? WHERE id=?').run(beforeSqlite, beforeSqlite, failedId);
  assert.equal(store.list('fixture', { limit: null }).some(card => card.headQueueId === failedId), false);
  assert.equal(store.list('fixture', { showHidden: true, limit: null }).find(card => card.headQueueId === failedId).hidden, true);

  const retryId = addPrompt('running', 'high');
  db.prepare('UPDATE prompts SET replaced_by_queue_id=? WHERE id=?').run(retryId, failedId);
  db.prepare('UPDATE prompts SET retry_of_queue_id=? WHERE id=?').run(failedId, retryId);
  const retried = store.list('fixture', { limit: null }).find(card => card.headQueueId === retryId);
  assert.ok(retried, 'the running retry is visible by default');
  assert.equal(retried.hidden, false);
  assert.equal(retried.column, 'In development');
  assert.equal(retried.status, 'running');
  assert.equal(retried.history.length, 2);
});

test('exhaustive: every declared phase and terminal verdict maps, and the bridge uses the same lifecycle', () => {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='prompts'").get().sql;
  const declaration = /verdict TEXT CHECK\s*\(verdict IS NULL OR verdict IN\s*\(([^)]+)\)/i.exec(schema);
  assert.ok(declaration, 'terminal verdict declaration must be discoverable');
  const verdicts = [null, ...[...declaration[1].matchAll(/'([^']+)'/g)].map(m => m[1])];
  for (const [status, phase] of Object.entries(PLUGIN_QUEUE_PHASES)) {
    for (const verdict of verdicts) {
      const row = { status, phase, verdict };
      const mapped = mapper.mapWorkLifecycle(row, { complexity: 'medium' });
      assert.ok(WORK_COLUMNS.includes(mapped.column), `${status}/${phase}/${verdict} has a column`);
      assert.ok(mapped.badge === null || ['Needs you', 'Problem'].includes(mapped.badge));
      assert.equal(typeof mapped.hidden, 'boolean');
      assert.equal(mapped.lifecycle, privacy.lifecycle(row));
    }
  }
  const authoritativeStatuses = Object.entries(PIPELINE_STATUS_CLASSIFICATIONS)
    .filter(([, classification]) => classification.persisted || classification.legacyPersisted)
    .map(([status]) => status);
  for (const status of authoritativeStatuses) {
    assert.ok(Object.hasOwn(PLUGIN_QUEUE_PHASES, status), `Missing plugin phase: ${status}`);
    const phase = PLUGIN_QUEUE_PHASES[status];
    const mapped = workCardProjection({ status, phase, verdict: null });
    assert.ok(WORK_COLUMNS.includes(mapped.column), `${status} has a Work column`);
    assert.ok(mapped.badge === null || ['Needs you', 'Problem'].includes(mapped.badge), `${status} has a Work badge`);
    assert.equal(typeof mapped.hidden, 'boolean', `${status} has a hidden mapping`);
  }
  for (const status of ['archived', 'canceled', 'rejected']) {
    assert.equal(workCardProjection({ status }).hidden, true, `${status} is hidden like cancelled`);
    assert.equal(privacy.lifecycle({ status, phase: 'terminal', verdict: null }), 'cancelled');
  }
  assert.equal(privacy.lifecycle({ status: 'done', phase: 'terminal', verdict: null }), 'completed');
  assert.equal(privacy.lifecycle({ status: 'error', phase: 'terminal', verdict: null }), 'failed');
  assert.equal(workCardProjection({ status: 'error' }).badge, 'Problem');
  assert.equal(privacy.lifecycle({ status: 'completed_with_failures', phase: 'terminal', verdict: null }), 'partial');
  assert.throws(() => mapper.mapWorkLifecycle({ phase: 'new-phase' }), /no Work mapping/);
  assert.equal(workCardProjection({ status: 'unmapped' }).badge, 'Problem');
});

test('acceptance is computed from tier and verdict, with partial/unpublished Low work kept for review', () => {
  for (const tier of ['low', 'medium', 'high']) {
    for (const verdict of ['shipped', 'partial', 'integrated_not_published']) {
      const row = { status: 'completed', verdict, content: `complexity: ${tier}` };
      assert.equal(workCardProjection(row).column, tier === 'low' && verdict === 'shipped' ? 'Done' : 'Ready for human review');
      assert.equal(workCardProjection(row, r => r.verdict, true).column, 'Done');
    }
  }
  for (const table of ['work_cards', 'work_card_comments']) assert.ok(!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === 'column' || c.name === 'stage'));
});

test('agent tools are project-scoped, use session attribution, reject secrets, and create no prompt', async () => {
  const category = createWorkBoardToolCategory({ getDb: () => db, config });
  const runId = addPrompt('running');
  const context = { sessionProjectSlug: 'fixture', options: { queueRowId: runId }, mcpSessionId: 'worker' };
  const decode = value => JSON.parse(value.content[0].text);
  const before = db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
  const added = await category.execute('orbit_backlog_add', { cards: [{ title: 'Follow-up', body: 'Fix the deferred edge case', kind: 'deferred', source_run_id: 123 }], run_id: 999 }, context);
  assert.ok(!added.isError);
  const card = decode(added).cards[0];
  assert.equal(db.prepare('SELECT source_run_id FROM work_cards WHERE id=?').get(card.id).source_run_id, runId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n, before);
  assert.equal((await category.execute('orbit_backlog_add', { project: 'other', cards: [] }, context)).isError, true);
  assert.equal((await category.execute('orbit_backlog_add', { cards: [{ title: 'Secret', body: ['Authorization:', 'Bearer', 'a'.repeat(40)].join(' '), kind: 'issue' }] }, context)).isError, true);
  assert.equal((await category.execute('orbit_backlog_add', { cards: Array(6).fill({}) }, context)).isError, true);
  const key = `card:${card.id}`;
  assert.ok(!(await category.execute('orbit_card_comment', { card_key: key, body: 'Extra context', decision: 'accepted' }, context)).isError);
  assert.equal(db.prepare('SELECT decision, author FROM work_card_comments WHERE card_key=?').get(key).decision, null);
  assert.equal((await category.execute('orbit_card_comment', { card_key: key, body: 'Wrong project' }, { ...context, sessionProjectSlug: 'other', options: {} })).isError, true);
  const count = db.prepare('SELECT COUNT(*) AS n FROM work_card_comments').get().n;
  await category.execute('orbit_backlog_list', {}, context);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_card_comments').get().n, count, 'list is read-only');
});

test('every authority status lists successfully and an unknown row remains a Problem card', async () => {
  const memory = new Database(':memory:');
  memory.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT, prompt_number TEXT, entry_type TEXT,
    created_at TEXT, updated_at TEXT, started_at TEXT, completed_at TEXT, metadata TEXT, verdict TEXT,
    root_queue_row_id INTEGER, retry_of_queue_id INTEGER, replaced_by_queue_id INTEGER,
    report_summary TEXT, review_text TEXT, commit_verified_hash TEXT, integrated_commit_hash TEXT
  )`);
  const statuses = Object.entries(PIPELINE_STATUS_CLASSIFICATIONS)
    .filter(([, classification]) => classification.persisted || classification.legacyPersisted)
    .map(([status]) => status);
  const insert = memory.prepare('INSERT INTO prompts (project, content, status, prompt_number, created_at) VALUES (?, ?, ?, ?, ?)');
  statuses.forEach((status, index) => insert.run('fixture', `Prompt ${status}`, status, String(index), `2026-01-${String(index % 28 + 1).padStart(2, '0')}`));
  const memoryStore = new WorkBoardStore(memory, { resolveVerdict: () => null });
  const category = createWorkBoardToolCategory({ getDb: () => memory, config });
  const context = { sessionProjectSlug: 'fixture', mcpSessionId: 'status-regression' };
  const decode = value => JSON.parse(value.content[0].text);
  try {
    const cards = memoryStore.list('fixture', { showHidden: true, limit: null });
    assert.equal(cards.length, statuses.length);
    assert.equal(cards.some(card => card.status === 'archived'), true);
    const listed = await category.execute('orbit_backlog_list', {}, context);
    assert.equal(listed.isError, undefined);
    assert.ok(Array.isArray(decode(listed).cards));

    insert.run('fixture', 'Prompt known', 'running', 'known', '2026-11-01');
    insert.run('fixture', 'Prompt future', 'future_fixture_status', 'future', '2026-11-02');
    const warnings = [];
    const warn = console.warn;
    console.warn = message => warnings.push(message);
    try {
      const unknownCards = memoryStore.list('fixture', { showHidden: true, limit: null });
      const unknown = unknownCards.find(card => card.status === 'future_fixture_status');
      assert.ok(unknown);
      assert.equal(unknown.title, 'Unknown status: future_fixture_status');
      assert.equal(unknown.badge, 'Problem');
      assert.ok(unknownCards.some(card => card.status === 'running'), 'known cards remain visible');
      memoryStore.list('fixture', { showHidden: true, limit: null });
      assert.deepEqual(warnings, ['[work-board] Unknown queue status: future_fixture_status']);

      const toolResult = await category.execute('orbit_backlog_list', {}, context);
      assert.equal(toolResult.isError, undefined);
      const toolCards = decode(toolResult).cards;
      assert.ok(toolCards.some(card => card.title === 'Unknown status: future_fixture_status' && card.badge === 'Problem'));
      assert.ok(toolCards.some(card => card.title === 'Prompt known'));
    } finally { console.warn = warn; }
  } finally { memory.close(); }
});

test('existing retry HTTP route carries the original prompt, complete prior report and required reason; acceptance stays on the old attempt', async t => {
  const { mountQueueRoutes } = await import('../src/routes/queue.js');
  const { registerWorkBoardRoutes } = await import('../src/routes/work-board.js');
  const app = express(); app.use(express.json());
  const allow = (_req, _res, next) => next();
  mountQueueRoutes({ app, config, requireLocalhost: allow, requireLocalhostOrToken: allow, requireLocalhostOrTokenOrSivantsJwt: allow,
    activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(), broadcastDeployEvent() {}, spawnClaudeCode() {},
    shouldEscalateLowPromptReview: () => false, getExecutionSlotStatus: () => ({ available: true }),
    _kickOffMemtracePreflight() {}, normalizePromptReviewSettings: () => ({}), getLocalNodeName: () => 'fixture-node',
    queuePromptWithAtomicNumber: async (project, content, status, model, metadata) => {
      const id = queue.enqueue(project, content, metadata, status, model);
      return { success: true, id, status, content };
    },
  });
  registerWorkBoardRoutes(app, allow, { getDb: () => db, resolveVerdict: queue.resolveVerdict, config });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = addPrompt('completed');
  const report = '<completion_report>\nSTATUS: Shipped\nSUMMARY: Previous detailed report\nNOTES: Prior failure evidence retained\n</completion_report>';
  db.prepare("UPDATE prompts SET verdict='shipped', report_summary='short summary', metadata=? WHERE id=?").run(JSON.stringify({ complexity: 'medium', deliveredRunReport: { text: report } }), id);
  const card = store.list('fixture', { limit: 200 }).find(card => card.headQueueId === id);
  const boardResponse = await fetch(`${base}/boards/work/fixture`);
  const cookie = boardResponse.headers.get('set-cookie').split(';')[0]; await boardResponse.json();
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  async function action(path, body) {
    const proof = await (await post('/boards/work/acceptance', { method: 'POST', path })).json();
    return post(path, body, { 'x-orbit-board-acceptance': proof.acceptance });
  }
  const backlog = store.add('fixture', [{ title: 'User queue', body: 'Backlog body', kind: 'idea' }])[0];
  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
  assert.equal((await post('/prompt/fixture', { workCardId: backlog.id }, { 'x-orbit-surface': 'mcp' })).status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n, countBefore);
  const queuedResponse = await action('/prompt/fixture', { workCardId: backlog.id, complexity: 'low' });
  assert.equal(queuedResponse.status, 200);
  const queued = await queuedResponse.json();
  assert.equal(store.get('fixture', `card:${backlog.id}`).headQueueId, queued.id);
  assert.equal(store.get('fixture', `card:${backlog.id}`).column, 'Ready for approval');
  assert.equal(JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id=?').get(queued.id).metadata).requiresHumanReceipt, true);
  const againQueued = await action('/prompt/fixture', { workCardId: backlog.id });
  assert.equal(againQueued.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n, countBefore + 1);
  db.prepare("UPDATE prompts SET status='pending' WHERE id=?").run(queued.id);
  assert.equal(queue.unqueuePrompt(queued.id).ok, true);
  assert.equal(store.get('fixture', `card:${backlog.id}`).column, 'Backlog');
  assert.equal((await action('/prompt/fixture', { workQueueRowId: queued.id })).status, 200);
  assert.equal(store.get('fixture', `card:${backlog.id}`).column, 'Ready for approval');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n, countBefore + 1, 'returning from Launchpad never duplicates a prompt');
  const acceptPath = `/boards/work/fixture/cards/${encodeURIComponent(card.key)}/accept`;
  assert.equal((await post(acceptPath, {}, { 'x-orbit-surface': 'mcp' })).status, 403);
  assert.equal((await post(`/queue/fixture/${id}/retry`, { sendBack: true, cardKey: card.key, reason: 'Forged agent action' }, { 'x-orbit-surface': 'mcp' })).status, 403);
  const missing = await action(`/queue/fixture/${id}/retry`, { sendBack: true, cardKey: card.key });
  assert.equal(missing.status, 400);
  assert.equal((await action(acceptPath, {})).status, 200);
  assert.equal(store.get('fixture', card.key).column, 'Done');
  // A second card is sent back; acceptance on any earlier row must not apply
  // to a retry head, even when the retry later ships.
  db.prepare('DELETE FROM work_card_comments WHERE card_key=? AND decision IS NOT NULL').run(card.key);
  const response = await action(`/queue/fixture/${id}/retry`, { sendBack: true, cardKey: card.key, reason: 'Please handle empty inputs' });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  const successor = db.prepare('SELECT * FROM prompts WHERE id=?').get(result.successorQueueRowId);
  assert.match(successor.content, /Original task text/);
  assert.match(successor.content, /Please handle empty inputs/);
  assert.ok(successor.content.includes(report));
  assert.equal(successor.status, 'pending_approval');
  assert.equal(JSON.parse(successor.metadata).requiresHumanReceipt, true);
  assert.equal(successor.review_ack, 0);
  const updated = store.get('fixture', card.key);
  assert.equal(updated.headQueueId, successor.id);
  assert.equal(updated.history.length, 2);
  assert.ok(updated.history.every(row => !('run_token' in row) && !('metadata' in row)), 'history does not expose host/run credentials');
  assert.equal(updated.column, 'Ready for approval');
  assert.ok(updated.comments.some(comment => comment.body === 'Please handle empty inputs'));
  assert.equal(store.list('fixture', { limit: 200 }).filter(c => c.history.some(row => row.id === id)).length, 1);
  const again = await action(`/queue/fixture/${id}/retry`, { sendBack: true, cardKey: card.key, reason: 'Duplicate click' });
  assert.equal(again.status, 409);

  const oldId = addPrompt('completed', 'medium');
  const start = Date.parse(db.prepare("SELECT value FROM work_board_settings WHERE key='acceptance_since'").get().value);
  const oldSqliteTime = new Date(start - 120_000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
  const finishedAfterBoard = new Date(start + 120_000).toISOString();
  db.prepare("UPDATE prompts SET verdict='shipped', created_at=?, completed_at=?, updated_at=? WHERE id=?").run(oldSqliteTime, finishedAfterBoard, finishedAfterBoard, oldId);
  const oldCard = store.list('fixture', { limit: null }).find(item => item.headQueueId === oldId);
  assert.equal(oldCard.column, 'Ready for human review', 'a card created before the board but finished after it still needs acceptance');
  const sentBack = await action(`/queue/fixture/${oldId}/retry`, { sendBack: true, cardKey: oldCard.key, reason: 'Please revisit this completed task' });
  assert.equal(sentBack.status, 200);
  const newHeadId = (await sentBack.json()).successorQueueRowId;
  const newHeadTime = new Date(start + 240_000).toISOString();
  db.prepare("UPDATE prompts SET status='completed', verdict='shipped', completed_at=?, updated_at=? WHERE id=?").run(newHeadTime, newHeadTime, newHeadId);
  const retriedCard = store.get('fixture', oldCard.key);
  assert.equal(retriedCard.headQueueId, newHeadId);
  assert.equal(retriedCard.column, 'Ready for human review', 'a new head waits for acceptance after it ships');
  assert.equal(retriedCard.acceptedBeforeBoard, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_card_comments WHERE card_key=? AND decision='accepted'").get(oldCard.key).n, 0);
});

const uiSource = readFileSync(new URL('../src/modules/work-board.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../src/modules/boards-panel.js', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
for (const theme of ['light', 'dark']) {
  test(`Boards UI ${theme}: pinned Work, compact rows, Expand, refused drag and mandatory send-back reason`, async t => {
    const dom = new JSDOM(`<main id="dashboard-main"></main><section class="boards-panel" id="root"></section>`, { runScripts: 'outside-only', url: 'http://localhost/' });
    t.after(() => dom.window.close());
    const { window } = dom; window.document.documentElement.dataset.theme = theme;
    const cards = [{ key: 'prompt:1', title: '<script>Task</script>', body: 'Body', column: 'Ready for human review', acceptedBeforeBoard: true, headQueueId: 1, history: [], artifacts: [], comments: [] }];
    const calls = [];
    window.getActiveProjectForHighlight = () => 'fixture';
    window.fetch = async (url, options = {}) => {
      calls.push({ url, options });
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => url.includes('/cards/') ? { card: cards[0] } : url.startsWith('/boards/work/') ? { columns: WORK_COLUMNS, cards } : [] };
    };
    window.eval(uiSource); window.eval(panelSource); window.boardsPanel.init(window.document.getElementById('root'));
    await settle();
    const pinned = window.document.querySelector('[data-work-pinned]');
    assert.ok(pinned);
    assert.equal(pinned.querySelectorAll('button').length, 1, 'no rename/delete/document edit on built-in Work');
    pinned.querySelector('button').click(); await settle();
    assert.equal(window.document.querySelectorAll('.work-columns.compact .work-column').length, 7);
    assert.equal(window.document.querySelectorAll('.work-card').length, 1);
    assert.equal(window.document.querySelectorAll('.work-card script').length, 0);
    assert.match(window.document.querySelector('.work-card').textContent, /Before Work board/);
    window.document.querySelector('[data-work-action="expand"]').click();
    const wide = window.document.querySelector('#dashboard-main > .work-board-wide'); assert.ok(wide);
    assert.equal(wide.querySelectorAll('.work-columns.full .work-column').length, 7);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = { getData: () => 'prompt:1' };
    wide.querySelector('[data-work-column="Approved"]').dispatchEvent(drop);
    assert.match(wide.querySelector('[role="status"]').textContent, /no queue action/);
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 0);
    wide.querySelector('[data-work-card]').click(); await settle();
    assert.match(wide.querySelector('.work-drawer').textContent, /Before Work board/);
    wide.querySelector('[data-work-action="send-back"]').click(); await settle();
    assert.match(wide.querySelector('[role="status"]').textContent, /send-back reason/);
    assert.equal(window.document.activeElement, wide.querySelector('[data-work-reason]'));
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 0);
    assert.equal(window.workBoard.moveAction({ column: 'In development', canUnqueue: false }, 'Backlog'), null);
    window.boardsPanel.close();
    assert.equal(window.document.querySelector('.work-board-wide'), null);
  });
}

test('the existing Boards window picker pins Work for projects without plan boards', async t => {
  const { boardsWindowHtml } = await import('../src/routes/boards-window.js');
  const dom = new JSDOM(boardsWindowHtml('', ['fixture']), { runScripts: 'outside-only', url: 'http://localhost/boards/window' });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.fetch = async url => ({ ok: true, json: async () => url === '/boards' ? [] : { columns: WORK_COLUMNS, cards: [] } });
  window.eval(uiSource);
  // The window loads the shared checklist module by <script src>; its inline scripts are the theme resolver, then the window itself.
  window.eval(readFileSync(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8'));
  for (const script of [...window.document.scripts].filter(script => !script.src)) window.eval(script.textContent);
  await settle();
  const picker = window.document.querySelector('#boards-window-picker');
  assert.equal(picker.options[1].value, 'work:fixture');
  picker.value = 'work:fixture'; picker.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(window.document.querySelectorAll('.work-columns.full .work-column').length, 7);
  window.document.querySelector('[data-work-action="back"]').click();
  assert.equal(window.document.querySelector('[data-work-holder]'), null);
});

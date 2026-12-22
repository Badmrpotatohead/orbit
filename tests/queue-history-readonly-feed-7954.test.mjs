// #7954 — /queue/all returned 503 queue_temporarily_unavailable after #7939
// installed retained-history reads lazily. The worker enables PRAGMA query_only
// before the first SELECT, and that SELECT's CREATE TEMP VIEW is a write.
// Pending approvals were still in the queue. The global board then kept a
// stale or empty list with no failure banner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { getDatabase } from '../src/db-driver.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { createQueueAllDbReader, openQueueAllReadOnlyDb } from '../src/queue-all-worker-db.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const historySource = readFileSync(new URL('../src/queue-history.js', import.meta.url), 'utf8');
const workerDbSource = readFileSync(new URL('../src/queue-all-worker-db.js', import.meta.url), 'utf8');
const NOW = Date.parse('2026-10-03T15:00:00.000Z');
const APPROVALS = [
  [7954, 'Restore the global Queue feed'],
  [7955, 'Show the second queued approval'],
  [7956, 'Show the third queued approval'],
  [7957, 'Show the fourth queued approval'],
  [7958, 'Show the fifth queued approval'],
  [7959, 'Show the sixth queued approval'],
  [7960, 'Show the seventh queued approval'],
  [7961, 'Show the eighth queued approval'],
  [7963, 'Show the ninth queued approval'],
];

function extractUntilNextFunction(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`function ${nextName}(`, start + 1);
  assert.ok(start >= 0 && end > start, `${name} must sit before ${nextName}`);
  return source.slice(start, end);
}

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const paramsClose = source.indexOf(')', match.index);
  const open = source.indexOf('{', paramsClose);
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) {
      if (char === '*' && source[index + 1] === '/') { blockComment = false; index += 1; }
      continue;
    }
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') { lineComment = true; index += 1; continue; }
    if (char === '/' && source[index + 1] === '*') { blockComment = true; index += 1; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth === 0) return source.slice(match.index, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const promptSchema = `
  CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number INTEGER, content TEXT, status TEXT,
    created_at TEXT, updated_at TEXT, started_at TEXT, completed_at TEXT, coordinator_id INTEGER,
    cleared_at TEXT, replaced_by_queue_id INTEGER, retry_of_queue_id INTEGER,
    verdict_source_canonical TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
    next_recheck_at TEXT, approval_requirement TEXT, approval_policy_version TEXT,
    approval_receipt_id TEXT, approval_subject_hash TEXT, integration_content_state TEXT,
    integration_content_checked_at TEXT, integration_content_target_ref TEXT,
    integration_content_target_hash TEXT, integration_content_input_hash TEXT, integration_content_evidence TEXT,
    metadata TEXT, terminal_reason TEXT, preflight_json TEXT, pre_approved INTEGER, depends_on TEXT,
    retries INTEGER, launch_failure_count INTEGER, initial_head TEXT, initial_snapshot_id TEXT,
    attempt_launch_snapshot_id TEXT, commit_verified_hash TEXT, review_reconcile_original TEXT,
    sandbox_diff_stat TEXT, verdict TEXT, verdict_source TEXT, error TEXT, model TEXT, log_path TEXT,
    expected_outcome TEXT, outcome_paths TEXT, launch_state TEXT, report_seen_at TEXT,
    reported_commit_hash TEXT, report_status TEXT, report_summary TEXT, commit_verified_at TEXT,
    is_fallback INTEGER, fallback_from INTEGER, root_queue_row_id INTEGER, parent_queue_row_id INTEGER,
    fallback_attempt INTEGER, authoritative_prompt_number TEXT, entry_type TEXT, build_type TEXT,
    build_track TEXT, build_version TEXT, build_number TEXT, review_verdict TEXT, review_text TEXT,
    review_ack INTEGER, review_skipped INTEGER, review_ack_suggested INTEGER, sandbox_session_id TEXT,
    apollo_autopsy TEXT, needs_input_question TEXT, resumed_from_id INTEGER
  );
  CREATE TABLE prompt_commit_ownership (
    id INTEGER PRIMARY KEY, project TEXT, commit_hash TEXT, queue_row_id INTEGER,
    root_queue_row_id INTEGER, is_task_commit INTEGER
  );
`;

function promptContent(number, title) {
  return `[Orbit] Prompt #${number} — ${title}\ncomplexity: medium\n\n## Task\n${'Keep this approval visible. '.repeat(80)}`;
}

function seed(directory, { history = true } = {}) {
  const dbPath = join(directory, 'queue.db');
  const writer = getDatabase(dbPath, { queueHistory: false });
  writer.exec(promptSchema);
  writer.exec(archiveDdl);
  const insert = writer.prepare(`INSERT INTO prompts (
    id, project, prompt_number, content, status, created_at, updated_at, coordinator_id,
    parent_queue_row_id, retry_of_queue_id, entry_type
  ) VALUES (?, 'orbit', ?, ?, ?, '2026-10-03 14:00:00', '2026-10-03 14:00:00', ?, ?, ?, ?)`);
  APPROVALS.forEach(([number, title], index) => {
    insert.run(index + 1, number, promptContent(number, title), 'pending_approval', null, null, null, 'prompt');
  });
  insert.run(
    50, 7954, promptContent(7954, 'Nested coordinator child must not replace the approval'),
    'running', 7, 1, 1, 'coordinator-child',
  );
  if (history) {
    const cold = getDatabase(join(directory, 'queue-history.db'), { queueHistory: false });
    cold.exec(archiveDdl);
    cold.prepare(`INSERT INTO prompts_archive (
      id, project, prompt_number, content, status, created_at, updated_at, completed_at
    ) VALUES (9000, 'orbit', 7900, ?, 'completed', '2026-10-03 14:00:00', '2026-10-03 14:30:00', '2026-10-03 14:30:00')`)
      .run(promptContent(7900, 'Retained history stays visible'));
    cold.close();
  }
  const statuses = writer.prepare('SELECT id, status, prompt_number FROM prompts ORDER BY id').all();
  return { dbPath, writer, statuses };
}

function payloadItems(result) {
  return JSON.parse(result.body).items;
}

function approvalItems(items) {
  return items.filter(item => item.status === 'pending_approval' && item.project === 'orbit');
}

const archiveDdl = promptSchema.match(/CREATE TABLE prompts \([\s\S]*?\);/)[0].replace('CREATE TABLE prompts', 'CREATE TABLE prompts_archive');

function assertApprovals(items) {
  assert.equal(items.length, 9, 'all nine top-level pending approvals stay listed');
  assert.deepEqual(items.map(item => Number(item.promptNumber)).sort((a, b) => a - b), APPROVALS.map(([number]) => number));
  for (const [number, title] of APPROVALS) {
    const item = items.find(candidate => Number(candidate.promptNumber) === number);
    assert.equal(item.description, title);
    assert.equal(item.status, 'pending_approval');
    assert.equal(items.filter(candidate => candidate.queueRowId === item.queueRowId).length, 1);
  }
  assert.equal(items.some(item => item.queueRowId === 50), false, 'the coordinator child does not replace an approval');
}

test('read-only queue/all keeps retained history and every pending approval', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-7954-history-'));
  const readers = [];
  const seeded = seed(directory, { history: true });
  try {
    const open = () => {
      const db = openQueueAllReadOnlyDb(seeded.dbPath);
      readers.push(db);
      assert.equal(db.pragma('query_only', { simple: true }), 1);
      assert.throws(() => createQueueAllDbReader(db).attemptWriteForTest(), /readonly/i);
      return createQueueAllDbReader(db);
    };
    const today = open();
    const fresh = open();
    const first = today.readSnapshot({ activeOnly: false, days: 1, nowMs: NOW, includeTotal: false });
    const second = today.readSnapshot({ activeOnly: false, days: 1, nowMs: NOW, includeTotal: false });
    const lean = fresh.readSnapshot({ activeOnly: true, days: 1, nowMs: NOW, includeTotal: false });
    assert.deepEqual(first.rows.map(row => row.id), second.rows.map(row => row.id), 'a repeated read returns the same rows');
    assert.ok(first.rows.some(row => row.id === 9000), 'retained history is visible on the Today read');
    assert.equal(first.rows.some(row => row.id === 50), true, 'the child row is still stored');
    assert.equal(lean.rows.filter(row => row.status === 'pending_approval').length, 9);
    assert.equal(lean.rows.some(row => row.id === 9000), false, 'the lean active read does not pretend history is hot');

    const config = { projects: { orbit: { display_name: 'Orbit' } } };
    const todayItems = payloadItems(buildQueueAllPayload({
      dbReader: today, nowMs: NOW, params: { activeOnly: false, days: 1 }, config,
    }));
    const freshItems = payloadItems(buildQueueAllPayload({
      dbReader: fresh, nowMs: NOW, params: { activeOnly: true, days: 1 }, config,
    }));
    assertApprovals(approvalItems(todayItems));
    assertApprovals(approvalItems(freshItems));
    assert.ok(todayItems.some(item => item.queueRowId === 9000), 'the Today payload still lists retained history');
    assert.equal(todayItems.some(item => item.queueRowId === 50), false);
    assert.equal(freshItems.some(item => item.queueRowId === 50), false);
    assert.deepEqual(seeded.writer.prepare('SELECT id, status, prompt_number FROM prompts ORDER BY id').all(), seeded.statuses);
  } finally {
    for (const db of readers) { try { db.close(); } catch { /* already closed */ } }
    try { seeded.writer.close(); } catch { /* already closed */ }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a queue with no history file still lists the approvals under query_only', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-7954-no-history-'));
  const seeded = seed(directory, { history: false });
  let db = null;
  try {
    db = openQueueAllReadOnlyDb(seeded.dbPath);
    const reader = createQueueAllDbReader(db);
    const snapshot = reader.readSnapshot({ activeOnly: false, days: 1, nowMs: NOW, includeTotal: false });
    const items = payloadItems(buildQueueAllPayload({
      dbReader: reader, nowMs: NOW, params: { activeOnly: false, days: 1 },
      config: { projects: { orbit: { display_name: 'Orbit' } } },
    }));
    assert.equal(snapshot.rows.filter(row => row.status === 'pending_approval').length, 9);
    assertApprovals(approvalItems(items));
    assert.throws(() => reader.attemptWriteForTest(), /readonly/i);
    assert.deepEqual(seeded.writer.prepare('SELECT id, status, prompt_number FROM prompts ORDER BY id').all(), seeded.statuses);
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    try { seeded.writer.close(); } catch { /* already closed */ }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the project queue and the global board keep the nine approvals visible when the feed fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-7954-dom-'));
  const seeded = seed(directory, { history: true });
  let db = null;
  try {
    db = openQueueAllReadOnlyDb(seeded.dbPath);
    const items = payloadItems(buildQueueAllPayload({
      dbReader: createQueueAllDbReader(db), nowMs: NOW, params: { activeOnly: false, days: 1 },
      config: { projects: { orbit: { display_name: 'Orbit' } } },
    }));
    const approvals = approvalItems(items);
    assertApprovals(approvals);

    const dom = new JSDOM('<!doctype html><body><div id="pd-queue-list-orbit"></div><div id="rp-pipeline-content"></div></body></html>');
    const context = vm.createContext({
      console: { warn() {}, log() {}, error() {} },
      document: dom.window.document,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      Map, Set, Object, Array, Number, String, WeakMap, Error, Date, Math,
    });
    context.globalThis = context;
    context.window = context;
    context._pdQueueExpandedItem = new Map();
    context._pdQueueSelected = new Map();
    context._pdQueueWaitPresentation = () => null;
    context._pdRetrySupersededCompact = () => '';
    context._pdQueueIsIntegrationBlocked = () => false;
    context._pdQueueFinalizingExpired = () => false;
    context._pdQueueAllowsRetry = () => false;
    context._pdDisplayContentWithAuthoritativePromptNumber = (content) => String(content || '');
    context.fmtDate = () => '';
    context._pdQueueHeldByPauseHtml = () => '';
    context._apvApprovalInFlight = () => false;
    context.esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    context.escJsAttr = context.esc;
    context._pdQueueRetryHiddenNotice = () => '';
    context._pdQueueOperatorRowActionsHtml = () => '';
    context.orbitVerificationActionsHtml = () => '';
    context._pdQueueMigrationReleaseNoticeHtml = () => '';
    context._pdQueueWaitDetailHtml = () => '';
    context._pdQueuePendingDependencyNoticeHtml = () => '';
    context._pdQueueBrowserAutomationHtml = () => '';
    context.rpDependencyTokens = () => [];
    for (const name of ['pdQueuePromptIsEditable', 'pdQueuePromptCanRemoveDependencies', 'pdQueueClearDependencyButton', '_pdQueueVisibleRows', 'renderPdQueueHTML']) {
      vm.runInContext(extractFunction(dashboardSource, name), context, { filename: `${name}.js` });
    }
    vm.runInContext(extractUntilNextFunction(dashboardSource, '_renderPdQueueItem', '_renderPdQueueFailureStrip'), context, { filename: '_renderPdQueueItem.js' });
    const queueRows = approvals.map(item => ({
      id: item.queueRowId,
      queueRowId: item.queueRowId,
      project: 'orbit',
      promptNumber: item.promptNumber,
      promptNumberParsed: true,
      status: item.status,
      content: item.description,
    }));
    dom.window.document.getElementById('pd-queue-list-orbit').innerHTML = context.renderPdQueueHTML(queueRows, false, 'orbit');
    const queueList = dom.window.document.getElementById('pd-queue-list-orbit');
    for (const item of approvals) {
      const card = queueList.querySelector(`#pd-queue-row-${item.queueRowId}`);
      assert.ok(card, `project queue lists #${item.promptNumber}`);
      assert.match(card.textContent, new RegExp(`#${item.promptNumber}`));
      assert.ok(card.textContent.includes(item.description), item.description);
      assert.match(card.innerHTML, /pd-badge-pending_approval/);
      assert.match(card.textContent, /Launchpad/);
      const approve = card.querySelector(`#approve-btn-${item.queueRowId}`);
      assert.equal(approve?.textContent?.includes('Approve'), true);
      assert.match(approve.getAttribute('onclick') || '', /pdQueueApproveItem/);
    }
    assert.equal(queueList.querySelector('#pd-queue-row-50'), null);

    const pipeline = dom.window.document.getElementById('rp-pipeline-content');
    pipeline.innerHTML = approvals.map(item => `<article class="rp-pipeline-card" data-render-key="queue:${item.queueRowId}" data-rp-reducer-owned="approval" data-queue-row-id="${item.queueRowId}">
      <span class="rp-card-number">#${item.promptNumber}</span>
      <span class="rp-card-title">${item.description}</span>
      <span class="rp-card-status">${item.status}</span>
      <button id="approve-btn-${item.queueRowId}" title="Approve">Approve</button>
    </article>`).join('');
    context._rpPipelineData = approvals;
    context._dirtyHashes = new Map([['rp-pipeline', 'last-good']]);
    context._rpPipelineErrorPresentationActive = false;
    context._rpRetryLabel = () => 'Retrying in 1s';
    vm.runInContext(extractFunction(dashboardSource, '_rpRenderPipelineRetrying'), context, { filename: 'retry.js' });
    const cardBefore = pipeline.querySelector('[data-render-key="queue:1"]').outerHTML;
    context._rpRenderPipelineRetrying('Queue feed unavailable', 1);
    assert.equal(pipeline.querySelector('[data-render-key="queue:1"]').outerHTML, cardBefore, 'a 503 keeps the last loaded card');
    assert.equal(pipeline.querySelectorAll('.rp-pipeline-card').length, 9);
    const banner = pipeline.querySelector('#rp-pipeline-feed-degraded');
    assert.ok(banner, 'the failed feed is visible');
    assert.match(banner.textContent, /Queue feed unavailable/);
    assert.match(banner.textContent, /last loaded board is still showing/);
    assert.match(banner.textContent, /not an empty queue/);
    const retry = banner.querySelector('button');
    assert.match(retry.getAttribute('onclick') || '', /rpPipelineRefresh\(\{ force: true, manualRetry: true \}\)/);
    assert.equal(context._rpPipelineErrorPresentationActive, true);
    assert.equal(context._dirtyHashes.has('rp-pipeline'), false);
    for (const item of approvals) {
      const card = pipeline.querySelector(`[data-queue-row-id="${item.queueRowId}"]`);
      assert.match(card.textContent, new RegExp(`#${item.promptNumber}`));
      assert.ok(card.textContent.includes(item.description), item.description);
      assert.match(card.textContent, /pending_approval/);
      assert.equal(card.querySelector(`#approve-btn-${item.queueRowId}`).textContent, 'Approve');
    }

    context._rpPipelineData = [];
    context._rpPipelineDrainMountedIndex = () => {};
    context._rpRenderPipelineRetrying('Pipeline unavailable', 2);
    assert.equal(pipeline.querySelector('.rp-pipeline-card'), null, 'an empty board uses the failure overlay');
    assert.match(pipeline.textContent, /Pipeline unavailable/);
    assert.match(pipeline.innerHTML, /rpPipelineRefresh\(\{ force: true, manualRetry: true \}\)/);
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    try { seeded.writer.close(); } catch { /* already closed */ }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a terminal dimensions exception repaints the board and does not become a feed failure', () => {
  const dom = new JSDOM('<!doctype html><body><div id="rp-pipeline-content"><article class="rp-pipeline-card" data-render-key="queue:1" data-rp-reducer-owned="approval">#7954<button id="approve-btn-1">Approve</button></article></div></body></html>');
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    document: dom.window.document,
  });
  context.globalThis = context;
  context.window = context;
  context._rpPipelineLastFetchOk = true;
  context.renders = [];
  context.rpPipelineRender = (options) => { context.renders.push(options); };
  vm.runInContext(extractFunction(dashboardSource, '_rpIsTerminalDimensionsException'), context);
  vm.runInContext(extractFunction(dashboardSource, '_rpContainTerminalRefreshException'), context);
  const before = dom.window.document.getElementById('rp-pipeline-content').innerHTML;
  assert.equal(context._rpContainTerminalRefreshException(new TypeError("Cannot read properties of undefined (reading 'dimensions')")), true);
  assert.equal(context.renders.length, 1);
  assert.equal(context.renders[0].force, true);
  assert.equal(context.renders[0].reason, 'terminal-exception-contained');
  assert.equal(dom.window.document.getElementById('rp-pipeline-content').innerHTML, before);
  assert.equal(context._rpContainTerminalRefreshException(new Error('queue_temporarily_unavailable')), false);
  assert.match(dashboardSource, /if \(_rpContainTerminalRefreshException\(err\)\)/);
  assert.match(dashboardSource, /if \(_rpPipelineLastFetchOk === false\) _scheduleRpPipelineRetry\('Pipeline unavailable'\)/);
  assert.match(dashboardSource, /try \{ tab\.term\.dispose\(\); \}/);
  assert.match(dashboardSource, /proposeDimensions failed/);
});

test('history reads are initialized before query_only and the read-only pragma stays on', () => {
  assert.match(workerDbSource, /query_only = ON/);
  assert.match(historySource, /for \(const table of HISTORY_TABLES\) view\(table\)/);
  assert.match(historySource, /queue history read was not initialized before query_only/);
  assert.match(pipelineSource, /id="approve-btn-\$\{item\.queueRowId\}"/);
  assert.match(pipelineSource, /title="Approve"/);
});

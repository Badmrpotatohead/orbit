import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { createRetainedReviewCoordinator } from '../src/retained-review.js';
import { REVIEW_API_RUNNER } from '../src/agent-sessions/review-api-adapter.js';
import { computeApprovalSubjectHash } from '../src/dispatch-approval-authority.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { createQueueAllDbReader, openQueueAllReadOnlyDb } from '../src/queue-all-worker-db.js';
import { ensurePromptArchiveSchema } from '../src/queue.js';
import {
  DEEP_REVIEW_CHIP_STATES,
  DEEP_REVIEW_DISPOSITIONS,
  DEEP_REVIEW_SESSION_STATES,
  deepReviewChipState,
  deepReviewFindingCounts,
  deepReviewItemSummary,
} from '../src/deep-review-summary.js';

// #7586 — a pipeline card must say what a retained Deep Review already did to
// its prompt, and it must keep saying it after a full dashboard reload and after
// the prompt is approved.
//
// Both halves run against the real thing, never a reconstruction of it:
//   * src/retained-review.js + src/prompt-review-store.js write the sessions;
//   * src/queue-all-builder.js reads them through the same db reader the
//     /queue/all worker uses, and the item field it produces is the only input
//     the renderer gets (src/modules/pipeline.js).
//
// The failure this file exists to catch is a chip derived from renderer memory:
// every rendering assertion starts from a payload built off the stored session,
// in a fresh vm context, with no client state carried over.

const pipelineSource = new URL('../src/modules/pipeline.js', import.meta.url);
const pipelineCode = readFileSync(pipelineSource, 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');
const NOW = Date.parse('2026-09-16T12:00:00.000Z');
const FINDINGS = [
  { id: 'f1', message: 'Missing verification', evidence: 'Task omits a check', correction: 'Add a verification step' },
  { id: 'f2', message: 'Ambiguous target file', evidence: 'No path given', correction: 'Name the file' },
];

const promptText = number => `[Orbit] Prompt #${number} — Chip fixture\ncomplexity: high\n\n## Task\nDo the work.`;

function fixturePromptSchema() {
  return `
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
    CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;
    ALTER TABLE prompts_archive DROP COLUMN review_ack_suggested;
    ALTER TABLE prompts_archive ADD COLUMN requires_review_ack INTEGER;
    ALTER TABLE prompts_archive ADD COLUMN obsolete_archive_only TEXT;
    CREATE TABLE revisions (id INTEGER PRIMARY KEY, content TEXT);
    CREATE TABLE prompt_content_revisions (queue_row_id INTEGER, revision INTEGER);
  `;
}

// The prompts, the retained review store and the payload reader share one
// database, exactly as the running server's queue DB carries both tables.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-deep-review-chip-7586-'));
  const dbPath = join(root, `queue-${randomUUID()}.db`);
  const db = new Database(dbPath);
  const readers = [];
  const openReader = () => {
    const handle = openQueueAllReadOnlyDb(dbPath);
    readers.push(handle);
    return createQueueAllDbReader(handle);
  };
  t.after(() => {
    // Windows keeps the file locked until every handle is closed, so the
    // readers (opened per assertion) close before the writer and the directory.
    for (const handle of readers) { try { handle.close(); } catch { /* already closed */ } }
    try { db.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(fixturePromptSchema());
  ensurePromptArchiveSchema(db);

  let nextId = 1;
  const created = [];
  const addPrompt = ({ status = 'pending_approval' } = {}) => {
    const id = nextId;
    nextId += 1;
    const promptNumber = 7500 + id;
    db.prepare(`INSERT INTO prompts (id, project, prompt_number, content, status, created_at, updated_at, model, approval_policy_version)
      VALUES (?, 'orbit', ?, ?, ?, '2026-09-16 10:00:00', '2026-09-16 10:00:00', 'claude-sonnet-4-5', 2)`)
      .run(id, promptNumber, promptText(promptNumber), status);
    created.push(id);
    return { id, promptNumber };
  };

  const sent = [];
  const notifications = [];
  const bindings = new Map(); // review session id → its result callback
  const coordinator = createRetainedReviewCoordinator({
    db,
    settings: () => ({ runnerId: REVIEW_API_RUNNER, model: 'claude-review', authSource: 'byok_api' }),
    readiness: () => ({ supported: true }),
    launch: async ({ session }) => ({ ok: true, sessionId: `agent-${session.id}` }),
    bind: (agentSessionId, reviewSessionId, callbacks) => {
      bindings.set(reviewSessionId, callbacks.onResult);
      return { send: text => sent.push({ reviewSessionId, ...JSON.parse(text) }), detach() {} };
    },
    end: async () => ({ ok: true }),
    isLive: () => true,
    notify: (promptId, deepReview) => notifications.push({ promptId, deepReview }),
    editPrompt: edit => {
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(edit.id);
      if (hash(row.content) !== edit.expectedContentHash) return { ok: false, code: 'REVIEW_REVISION_CONFLICT' };
      db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run(edit.content, edit.id);
      const revision = db.prepare('INSERT INTO revisions (content) VALUES (?)').run(edit.content);
      db.prepare('INSERT INTO prompt_content_revisions (queue_row_id, revision) VALUES (?, ?)').run(edit.id, Number(revision.lastInsertRowid));
      return { ok: true, currentContentHash: hash(edit.content), currentContentRevision: Number(revision.lastInsertRowid) };
    },
  });

  const promptContent = promptId => db.prepare('SELECT content FROM prompts WHERE id = ?').get(promptId).content;
  const stored = promptId => db.prepare(
    'SELECT * FROM prompt_deep_review_sessions WHERE prompt_id = ? ORDER BY rowid DESC LIMIT 1',
  ).get(promptId);

  const deliver = (message, structuredOutput) => {
    const onResult = bindings.get(message.reviewSessionId);
    assert.ok(onResult, `no bound review session for ${message.reviewSessionId}`);
    onResult({ turn_id: message.turnId, structured_output: structuredOutput });
  };

  // Drive one prompt's retained review through the real coordinator.
  // findings → a finished review; integrate → an applied selection; close → a
  // disposition ('dismissed' | 'cancelled' | 'keep_findings').
  const reviewTo = async (promptId, { findings = [], integrate = [], close = null } = {}) => {
    await coordinator.start(promptId);
    const reviewSessionId = stored(promptId).id;
    if (findings.length > 0) {
      const opened = sent.find(message => message.reviewSessionId === reviewSessionId && message.kind === 'review');
      deliver(opened, { reviewedContentHash: hash(promptContent(promptId)), verdict: 'NEEDS_CHANGES', findings });
    }
    if (integrate.length > 0) {
      const actionKey = `integration-${promptId}`;
      await coordinator.action(promptId, { action: 'integration', actionKey });
      const turn = sent.find(message => message.reviewSessionId === reviewSessionId && message.kind === 'integration');
      const integrated = findings.filter(finding => integrate.includes(finding.id));
      deliver(turn, {
        baseContentHash: hash(promptContent(promptId)), integrationNonce: turn.turnId,
        finalPrompt: `${promptContent(promptId)}\n${integrated.map(finding => finding.correction).join('\n')}`,
        integratedFindingIds: integrated.map(finding => finding.id),
        unresolvedFindingIds: findings.filter(finding => !integrate.includes(finding.id)).map(finding => finding.id),
        summary: 'Applied the selected findings.',
      });
    }
    if (close) await coordinator.action(promptId, { action: close });
    return reviewSessionId;
  };

  return { db, dbPath, openReader, coordinator, addPrompt, created, deliver, reviewTo, promptContent, stored, notifications, sent };
}

// One payload build off the stored rows, through the reader the worker uses.
function buildItems(f, { activeProcesses = [] } = {}) {
  const payload = JSON.parse(buildQueueAllPayload({
    dbReader: f.openReader(),
    params: { showAll: true, days: 0, limit: 100, activeOnly: false },
    nowMs: NOW,
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    activeProcesses,
    dismissedIds: [],
  }).body);
  return payload.items;
}

const itemFor = (items, queueRowId) => items.find(item => Number(item.queueRowId) === Number(queueRowId));

// ── renderer, evaluated fresh for every assertion ─────────────────────────────

function functionSource(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in src/modules/pipeline.js`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = brace; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

const esc = value => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// A fresh context per call: this is the "full dashboard reload" half of the
// failure condition — nothing survives from a previous render.
function chipHtml(item) {
  const sandbox = { esc };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(pipelineCode, '_rpDeepReviewChipHtml'), sandbox);
  return sandbox._rpDeepReviewChipHtml(item);
}

function buttonHtml(item) {
  const sandbox = {
    esc,
    state: { settings: { deepReview: { runnerId: REVIEW_API_RUNNER } } },
    _rpActionPolicy: () => ({ allowed: true }),
    _rpGetPromptReviewRetryState: () => null,
  };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(pipelineCode, '_rpDeepReviewButtonHtml'), sandbox);
  return sandbox._rpDeepReviewButtonHtml(item);
}

// Label text only: icon ligatures are decorative glyph names, never words the
// operator reads, so the icon span is removed before the text is compared.
const chipText = html => html
  .replace(/<span class="material-symbols-outlined[^"]*"[^>]*>[^<]*<\/span>/g, '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// ── 1. the payload field, from each stored state ──────────────────────────────

test('every stored review state produces the pipeline item field, end to end', async t => {
  const f = fixture(t);
  const reviewing = f.addPrompt();
  const awaitingDecision = f.addPrompt();
  const applied = f.addPrompt();
  const dismissed = f.addPrompt();
  const noReview = f.addPrompt();

  await f.coordinator.start(reviewing.id);
  await f.reviewTo(awaitingDecision.id, { findings: [...FINDINGS, { id: 'f3', message: 'Three', evidence: 'e3', correction: 'c3' }] });
  await f.reviewTo(applied.id, { findings: [...FINDINGS, { id: 'f3', message: 'Three', evidence: 'e3', correction: 'c3' }], integrate: ['f1', 'f2'] });
  await f.reviewTo(dismissed.id, { findings: FINDINGS, close: 'dismissed' });

  const items = buildItems(f);

  const reviewingField = itemFor(items, reviewing.id).deepReview;
  assert.equal(reviewingField.state, 'reviewing');
  assert.equal(reviewingField.findingsTotal, 0);
  assert.equal(reviewingField.appliedCount, 0);
  assert.equal(reviewingField.model, 'claude-review');
  assert.match(reviewingField.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
    'the session carries its own last-change time, stamped by the schema trigger');

  const decisionField = itemFor(items, awaitingDecision.id).deepReview;
  assert.equal(decisionField.state, 'awaiting_decision');
  assert.equal(decisionField.findingsTotal, 3);
  assert.equal(decisionField.appliedCount, 0);
  assert.equal(decisionField.unresolvedCount, 3);

  const appliedField = itemFor(items, applied.id).deepReview;
  assert.equal(appliedField.state, 'applied');
  assert.equal(appliedField.findingsTotal, 3);
  assert.equal(appliedField.appliedCount, 2, 'appliedCount is the integration receipt, not a guess');
  assert.equal(appliedField.unresolvedCount, 1);
  assert.equal(
    appliedField.appliedCount,
    JSON.parse(f.stored(applied.id).integration_json).integratedFindingIds.length,
    'the chip count can never disagree with integratedFindingIds',
  );

  const dismissedField = itemFor(items, dismissed.id).deepReview;
  assert.equal(dismissedField.state, 'kept');
  assert.equal(dismissedField.findingsTotal, 2);
  assert.equal(dismissedField.appliedCount, 0);

  assert.equal(itemFor(items, noReview.id).deepReview, null, 'a prompt with no review carries no claim');
});

test('the worker-side read and the JavaScript derivation agree for every state', async t => {
  const f = fixture(t);
  const plain = f.addPrompt();
  const applied = f.addPrompt();
  const partial = f.addPrompt();
  await f.reviewTo(plain.id, { findings: FINDINGS, close: 'cancelled' });
  await f.reviewTo(applied.id, { findings: FINDINGS, integrate: ['f1', 'f2'] });
  await f.reviewTo(partial.id, { findings: FINDINGS, integrate: ['f2'] });

  const openReader = f.openReader();
  const rows = openReader.readDeepReviewSessions({ promptIds: f.created });
  assert.equal(rows.length, 3, 'one row per reviewed prompt');

  for (const row of rows) {
    const session = f.stored(Number(row.prompt_id));
    // Both derivations run through the same function: one reads the counts SQL
    // computed for the hot path, the other parses the stored JSON the way any
    // in-process caller does. A wrong number on either side fails here.
    assert.deepEqual(deepReviewFindingCounts(row), deepReviewFindingCounts(session),
      `SQL counts and JSON counts agree for prompt ${row.prompt_id}`);
    assert.deepEqual(deepReviewItemSummary(row), deepReviewItemSummary(session));
  }

  // The read is scoped by the payload: no ids, no scan.
  assert.deepEqual(openReader.readDeepReviewSessions({ promptIds: [] }), []);
});

test('a session stamps its own last-change time, on write and on every state change', async t => {
  const f = fixture(t);
  const prompt = f.addPrompt();
  await f.coordinator.start(prompt.id);
  const atStart = f.stored(prompt.id).updated_at;
  assert.match(atStart, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'the insert trigger stamps a new session');

  // One second of slack: the stamp has second precision, and a state change in
  // the same second is not evidence the update trigger ran.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const opened = f.sent.find(message => message.reviewSessionId === f.stored(prompt.id).id && message.kind === 'review');
  f.deliver(opened, { reviewedContentHash: hash(f.promptContent(prompt.id)), verdict: 'NEEDS_CHANGES', findings: FINDINGS });
  const afterReview = f.stored(prompt.id).updated_at;
  assert.equal(f.stored(prompt.id).state, 'awaiting_user_decision');
  assert.ok(Date.parse(afterReview) > Date.parse(atStart),
    `a state change moves the stamp forward (${atStart} → ${afterReview})`);
});

test('the latest session wins when a prompt has more than one review', async t => {
  const f = fixture(t);
  const prompt = f.addPrompt();
  await f.reviewTo(prompt.id, { findings: FINDINGS, close: 'dismissed' });

  const reader = f.openReader();
  assert.equal(deepReviewItemSummary(reader.readDeepReviewSessions({ promptIds: [prompt.id] })[0]).state, 'kept');

  await f.coordinator.start(prompt.id);
  const rows = reader.readDeepReviewSessions({ promptIds: [prompt.id] });
  assert.equal(rows.length, 1, 'the reader names the same single session forPrompt() does');
  assert.equal(rows[0].state, f.stored(prompt.id).state);
  assert.equal(deepReviewItemSummary(rows[0]).state, 'reviewing');
});

// ── 2. chip text, per state, from the payload alone ───────────────────────────

test('the chip renders one label per state, from the item payload only', () => {
  const labels = {
    reviewing: 'Deep Review running',
    awaiting_decision: 'Deep Review: 12 findings to decide',
    applied: 'Deep Review applied · 9 of 12 findings',
    previous: 'Deep Review: previous revision',
    kept: 'Deep Review: kept current prompt',
    cancelled: 'Deep Review cancelled',
    failed: 'Deep Review failed',
  };
  const field = state => ({
    state,
    findingsTotal: 12,
    appliedCount: state === 'applied' ? 9 : 0,
    unresolvedCount: state === 'applied' ? 3 : 12,
    model: 'claude-review',
    updatedAt: '2026-09-16T11:00:00Z',
  });

  for (const state of DEEP_REVIEW_CHIP_STATES) {
    const html = chipHtml({ queueRowId: 41, deepReview: field(state) });
    assert.equal(chipText(html), labels[state], `${state} label`);
    assert.match(html, new RegExp(`data-rp-deep-review-chip="${state}"`), `${state} is the markup contract`);
    assert.match(html, /id="rp-deep-review-chip-41"/);
  }

  assert.equal(chipHtml({ queueRowId: 41, deepReview: null }), '', 'no review, no chip');
  assert.equal(chipHtml({ queueRowId: 41 }), '', 'absent field renders nothing rather than a default');
  assert.equal(
    chipHtml({ queueRowId: 41, deepReview: { ...field('reviewing'), state: 'something-new' } }), '',
    'an unmapped state renders nothing — a wrong label is worse than no label',
  );
});

test('the chip is muted for a dismissed review and reads as a control otherwise', () => {
  const dismissed = chipHtml({ queueRowId: 7, deepReview: { state: 'kept', findingsTotal: 2, appliedCount: 0 } });
  const applied = chipHtml({ queueRowId: 7, deepReview: { state: 'applied', findingsTotal: 2, appliedCount: 2 } });
  assert.match(dismissed, /opacity:0\.72/, 'dismissed is the muted presentation');
  assert.doesNotMatch(applied, /opacity:0\.72/);
  assert.match(applied, /<button /, 'both are buttons');
});

test('the chip is built from the item payload and reads no client-side review state', () => {
  const source = functionSource(pipelineCode, '_rpDeepReviewChipHtml');
  for (const forbidden of ['fetch(', 'localStorage', 'document.', '_retainedReview', 'await ']) {
    assert.equal(source.includes(forbidden), false, `the chip renderer must not reach ${forbidden}`);
  }
  assert.match(source, /item\.deepReview/, 'the only input is the item field the server derived');
});

// ── 3. clicking the chip opens the review panel ───────────────────────────────

test('clicking the chip opens the same review panel entry point as the button', async () => {
  const html = chipHtml({ queueRowId: 42, deepReview: { state: 'applied', findingsTotal: 3, appliedCount: 1 } });
  const onclick = html.match(/onclick="([^"]+)"/)[1];
  assert.equal(onclick.replaceAll('&quot;', '"'), 'event.stopPropagation();rpRunDeepPromptReview(42)');

  const opened = [];
  const sandbox = { openRetainedReview: async queueRowId => { opened.push(queueRowId); } };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(pipelineCode, 'rpRunDeepPromptReview'), sandbox);
  await sandbox.rpRunDeepPromptReview(42);
  assert.deepEqual(opened, [42], 'the chip and the review button share one entry point');
});

// ── 4. survives a full reload and survives approval ───────────────────────────

test('the chip survives approval and a full dashboard reload', async t => {
  const f = fixture(t);
  const prompt = f.addPrompt();
  const threeFindings = [...FINDINGS, { id: 'f3', message: 'No rollback note', evidence: 'e3', correction: 'Document rollback' }];
  await f.reviewTo(prompt.id, { findings: threeFindings, integrate: ['f1', 'f2'] });

  const beforeApproval = itemFor(buildItems(f), prompt.id);
  assert.equal(beforeApproval.deepReview.state, 'applied');
  assert.equal(chipText(chipHtml(beforeApproval)), 'Deep Review applied · 2 of 3 findings');

  // The operator approves the prompt: the queue authority records the receipt,
  // and the coordinator closes the session with disposition 'approved' on its
  // next reconcile pass. `approval_policy_version` is a real (non-grandfathered)
  // row, so the durable receipt is the only thing authorising the close.
  const row = f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(prompt.id);
  f.db.prepare('UPDATE prompts SET approval_receipt_id = ?, approval_subject_hash = ? WHERE id = ?')
    .run('receipt-7586', computeApprovalSubjectHash(row), prompt.id);
  await f.coordinator.reconcile();
  const closed = f.stored(prompt.id);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.active, 0);
  assert.equal(closed.disposition, 'approved');

  // Reload: a brand-new reader, a brand-new payload, a brand-new renderer
  // context. Nothing is carried over from the assertions above.
  const afterApproval = itemFor(buildItems(f), prompt.id);
  assert.equal(afterApproval.deepReview.state, 'applied');
  assert.equal(afterApproval.deepReview.findingsTotal, 3);
  assert.equal(afterApproval.deepReview.appliedCount, 2);
  assert.equal(afterApproval.deepReview.unresolvedCount, 1);
  assert.equal(
    chipText(chipHtml(afterApproval)),
    'Deep Review applied · 2 of 3 findings',
    'the chip is rebuilt from the stored session, not from renderer memory',
  );
  assert.ok(afterApproval.deepReview.updatedAt, 'the closed session still carries when it last changed');
});

test('a dismissed review stays dismissed on a running and a completed card after reload', async t => {
  const f = fixture(t);
  const prompt = f.addPrompt();
  await f.reviewTo(prompt.id, { findings: FINDINGS, close: 'dismissed' });

  const live = {
    sessionId: 'session-1', queueRowId: prompt.id, pid: 4242, exitCode: null, slug: 'orbit',
    startedAt: '2026-09-16T11:59:00.000Z', elapsed: 60, error: null,
  };
  f.db.prepare("UPDATE prompts SET status = 'running', started_at = '2026-09-16 11:59:00' WHERE id = ?").run(prompt.id);
  const runningItem = itemFor(buildItems(f, { activeProcesses: [live] }), prompt.id);
  assert.equal(runningItem.status, 'running');
  assert.equal(chipText(chipHtml(runningItem)), 'Deep Review: kept current prompt', 'chip on a running card');

  f.db.prepare("UPDATE prompts SET status = 'completed', completed_at = '2026-09-16 11:00:00' WHERE id = ?").run(prompt.id);
  const completedItem = itemFor(buildItems(f), prompt.id);
  assert.equal(chipText(chipHtml(completedItem)), 'Deep Review: kept current prompt', 'chip on a completed card');
});

test('three consecutive reviews on one pending row settle without accumulating active sessions or revisions', async t => {
  const f = fixture(t);
  const prompt = f.addPrompt();
  const original = f.promptContent(prompt.id);
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const applied = cycle === 2;
    await f.reviewTo(prompt.id, { findings: FINDINGS, ...(applied ? { integrate: ['f1'] } : { close: 'keep_findings' }) });
    const reloaded = itemFor(buildItems(f), prompt.id);
    assert.equal(reloaded.deepReview.state, applied ? 'applied' : 'kept');
    assert.equal(reloaded.status, 'pending_approval');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM prompt_deep_review_sessions WHERE prompt_id = ? AND active = 1').get(prompt.id).n,
      applied ? 1 : 0, 'only the applied session stays open for normal approval');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM prompt_content_revisions WHERE queue_row_id = ?').get(prompt.id).n,
      applied ? 1 : 0, 'keeping a prompt never creates a revision');
    assert.equal(f.db.prepare('SELECT approval_receipt_id FROM prompts WHERE id = ?').get(prompt.id).approval_receipt_id, null,
      'Deep Review does not approve the queue row');
    assert.equal(f.promptContent(prompt.id) === original, !applied);
    assert.match(chipText(chipHtml(reloaded)), applied ? /Deep Review applied/ : /kept current prompt/);
  }
  f.db.prepare('INSERT INTO prompt_content_revisions (queue_row_id, revision) VALUES (?, 2)').run(prompt.id);
  assert.equal(itemFor(buildItems(f), prompt.id).deepReview.state, 'previous',
    'a later prompt edit moves the applied receipt out of the current revision');
});

// ── 5. precedence and exhaustiveness ──────────────────────────────────────────

test('every store state and disposition maps to exactly one chip state', () => {
  const reviewJson = JSON.stringify({ verdict: 'NEEDS_CHANGES', findings: FINDINGS });
  const integration = JSON.stringify({ integratedFindingIds: ['f1'], unresolvedFindingIds: ['f2'] });

  for (const state of DEEP_REVIEW_SESSION_STATES) {
    for (const disposition of [null, ...DEEP_REVIEW_DISPOSITIONS]) {
      const chip = deepReviewChipState({ state, disposition, review_json: reviewJson, integration_json: integration, model: 'm', updated_at: null });
      assert.ok(DEEP_REVIEW_CHIP_STATES.includes(chip), `${state}/${disposition} must map to a chip state, got ${chip}`);
    }
  }

  // Precedence, one line each.
  const base = { review_json: reviewJson, integration_json: integration, model: 'm', updated_at: null };
  assert.equal(deepReviewChipState({ ...base, state: 'starting' }), 'reviewing');
  assert.equal(deepReviewChipState({ ...base, state: 'reviewing' }), 'reviewing');
  assert.equal(deepReviewChipState({ ...base, state: 'integrating' }), 'reviewing');
  assert.equal(deepReviewChipState({ ...base, state: 'awaiting_user_decision' }), 'awaiting_decision');
  assert.equal(deepReviewChipState({ ...base, state: 'awaiting_prompt_approval' }), 'applied');
  assert.equal(deepReviewChipState({ ...base, state: 'format_error' }), 'failed',
    'a failed turn is visibly failed even when findings remain available');
  assert.equal(deepReviewChipState({ ...base, state: 'format_error', review_json: null, integration_json: null }), 'failed',
    'a failed first turn is not shown as still running');
  assert.equal(deepReviewChipState({ ...base, state: 'closing', disposition: 'approved' }), 'applied');
  assert.equal(deepReviewChipState({ ...base, state: 'closed', disposition: 'approved' }), 'applied');

  // Applied needs an accepted integration AND at least one incorporated finding.
  const nothingIntegrated = JSON.stringify({ integratedFindingIds: [], unresolvedFindingIds: ['f1', 'f2'] });
  assert.equal(deepReviewChipState({ ...base, state: 'awaiting_prompt_approval', integration_json: nothingIntegrated }), 'awaiting_decision',
    'an integration turn that rewrote nothing is not a change');
  assert.equal(deepReviewChipState({ ...base, state: 'closed', disposition: 'approved', integration_json: nothingIntegrated }), 'cancelled',
    'closed with no integration renders dismissed, whatever the disposition says');
  for (const disposition of DEEP_REVIEW_DISPOSITIONS) {
    assert.equal(deepReviewChipState({ ...base, state: 'closed', disposition }),
      'applied', `a stored integration remains applied after session closure (${disposition})`);
  }
  assert.equal(deepReviewChipState(null), null, 'no session, no claim');

  // Counts come from the receipt, never from the chip state.
  assert.deepEqual(deepReviewFindingCounts({ review_json: reviewJson, integration_json: integration }),
    { findingsTotal: 2, appliedCount: 1, unresolvedCount: 1 });
  assert.deepEqual(
    deepReviewFindingCounts({
      findings_total: 2, applied_count: 1, unresolved_count: 1,
      review_json: '{ "malformed"', integration_json: 'not json at all',
    }),
    { findingsTotal: 2, appliedCount: 1, unresolvedCount: 1 },
    'SQL-computed counts survive JSON the JavaScript fallback cannot read',
  );
});

// ── 6. the button stops reading as though nothing happened ────────────────────

test('the Deep Review button offers a re-run once a review exists', () => {
  const fresh = buttonHtml({ queueRowId: 9, status: 'pending_approval' });
  assert.match(chipText(fresh), /Deep Review — new review/);
  assert.equal(fresh.includes('Run Deep Review again'), false);

  for (const state of DEEP_REVIEW_CHIP_STATES) {
    const rerun = buttonHtml({ queueRowId: 9, status: 'pending_approval', deepReview: { state, findingsTotal: 2, appliedCount: 1 } });
    assert.match(chipText(rerun), /Open Deep Review/, `${state} reopens the retained panel`);
    assert.equal(rerun.includes('Deep Review — new review'), false);
    assert.match(rerun, /rpRunDeepPromptReview\(9\)/, 'the re-run opens the same panel');
  }
});

// ── 7. the chip is in the card header row, and the change is published ────────

test('the chip sits beside the tier and cost chips in every card header', () => {
  const occurrences = pipelineCode.split('${_rpDeepReviewChipHtml(item)}').length - 1;
  assert.ok(occurrences >= 5, `expected the chip in every card header, found ${occurrences}`);
  const lines = pipelineCode.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes('${_rpDeepReviewChipHtml(item)}')) continue;
    assert.match(lines[index - 1] || '', /_costBadgeHtml/, 'the chip is placed with the tier/cost chips, not somewhere else');
  }
});

test('every pipeline item producer attaches the field, not only the row path', () => {
  // A prompt can reach the board as a row item, a completion-log overlay item or
  // a projection-cache item, and dedupe keeps whichever ranks highest. A producer
  // that forgets the field would drop the chip for that prompt, so all three are
  // pinned here.
  const builder = readFileSync(new URL('../src/queue-all-builder.js', import.meta.url), 'utf8');
  const attachments = builder.split('deepReview: deepReviewItemSummary(').length - 1;
  assert.equal(attachments, 3, 'row, completion-log overlay and projection-cache producers all carry the field');
});

test('a review state change is published on the existing queue item update path', async t => {
  const f = fixture(t);
  const prompt = f.addPrompt();
  await f.reviewTo(prompt.id, { findings: FINDINGS, integrate: ['f1'] });

  const published = f.notifications.filter(entry => entry.promptId === prompt.id);
  const states = published.map(entry => entry.deepReview?.state);
  assert.ok(states.includes('reviewing'), `a started review is published: ${states.join(',')}`);
  assert.ok(states.includes('awaiting_decision'), `a finished review is published: ${states.join(',')}`);
  assert.ok(states.includes('applied'), `an applied integration is published: ${states.join(',')}`);
  for (const entry of published) {
    assert.equal(Object.keys(entry.deepReview).sort().join(','),
      'appliedCount,findingsTotal,model,state,unresolvedCount,updatedAt',
      'the published field is exactly the item field');
  }

  // The transport is the queue's own broadcast (cache invalidation + SSE), and
  // the client applies the field through the same queue:changed whitelist every
  // other row field uses.
  const routes = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  assert.match(routes, /notify: \(promptId, deepReview\) =>/, 'the coordinator publishes through the queue mutation path');
  assert.match(routes, /type: 'queue:changed'[^}]*deepReview/, 'the published event carries the field');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /updates\.deepReview = e\.deepReview/, 'the existing queue:changed patch applies the field in place');
});

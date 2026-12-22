import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from './helpers/sqlite.mjs';

const {
  QUEUE_ACTIVE_FEED_STATUSES,
  QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS,
  QUEUE_ROW_STATUSES,
  queueActiveFeedCoverageErrors,
  queueActiveFeedRowsSql,
  queueAllActiveRowsSql,
} = await import('../src/queue-all-row-schema.js');
const { RETRYABLE_EXECUTION_STATUSES } = await import('../src/retry-identity.js');
const { mechanicallyEnumeratePromptStatusWriters } = await import('./helpers/prompt-status-writer-statuses.mjs');

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  prompt_number TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  started_at TEXT,
  completed_at TEXT
)`);
const root = resolve(import.meta.dirname, '..');
const queueSource = readFileSync(join(root, 'src/queue.js'), 'utf8');
const agentRouteSource = readFileSync(join(root, 'src/routes/agent.js'), 'utf8');
const contractSource = readFileSync(join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = readFileSync(join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
const mobileApiSource = readFileSync(join(root, 'orbit-mobile/src/services/api.ts'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

function insertRow(project, promptNumber, status = 'running') {
  return Number(db.prepare(`
    INSERT INTO prompts (project, prompt_number, content, status, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    project,
    String(promptNumber),
    `[Orbit] Prompt #${promptNumber} -- active feed fixture`,
    status,
    '2026-08-16T01:43:00.000Z',
  ).lastInsertRowid);
}

function pipelineItem(row, updatedAt = '2026-08-16T01:44:04.000Z') {
  return {
    id: `queued-${row.project}-${row.id}`,
    queueRowId: row.id,
    project: row.project,
    promptNumber: row.prompt_number,
    status: row.status,
    placementStatus: row.status,
    updatedAt,
    ...(['partial', 'finalizing_blocked'].includes(row.status) ? {
      needsYouAdmission: { admitted: true, actionable: true, blocking: true, notSelfResolving: true },
    } : {}),
  };
}

function sectionCounts(state) {
  return Object.fromEntries(store.PIPELINE_SECTIONS.map(section => [
    section,
    store.selectSectionViewModels(state, store.createOverlayState(), section).length,
  ]));
}

test('#6418 every writable prompt status has an active-feed or reasoned terminal decision', () => {
  const writers = mechanicallyEnumeratePromptStatusWriters(root, QUEUE_ROW_STATUSES);
  const errors = queueActiveFeedCoverageErrors(writers.keys());
  assert.deepEqual(errors, [], errors.join('\n'));
  assert.equal(QUEUE_ACTIVE_FEED_STATUSES.includes('partial'), true);
  assert.equal(QUEUE_ACTIVE_FEED_STATUSES.includes('finalizing_blocked'), true);
  assert.equal(Object.hasOwn(QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS, 'partial'), false);
  assert.equal(Object.hasOwn(QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS, 'finalizing_blocked'), false);
  assert.match(queueSource, /getDb\(\)\.prepare\(queueActiveFeedRowsSql\(\)\)\.all\(\)/);
  assert.match(agentRouteSource, /status:\s*row\.status,/);
});

test('#6418 coverage gate fails by name for an undecided writable status', () => {
  const undecided = 'future_writer_status_without_feed_decision';
  const errors = queueActiveFeedCoverageErrors([...QUEUE_ROW_STATUSES, undecided]);
  assert.deepEqual(errors, [
    `${undecided} is writable but is neither returned by the authoritative active queue feed nor explicitly terminal-and-excluded with a reason`,
  ]);
  console.log(`[active-feed coverage expected failure] ${errors[0]}`);
});

test('#7263 every prompts.status writer has a rendered, retryable, or reasoned-terminal home', () => {
  const writers = mechanicallyEnumeratePromptStatusWriters(root, QUEUE_ROW_STATUSES);
  const active = new Set(QUEUE_ACTIVE_FEED_STATUSES);
  const retryable = new Set(RETRYABLE_EXECUTION_STATUSES);
  const terminalReasons = new Map(Object.entries(QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS));
  const withoutHome = [...writers.keys()].filter((status) => (
    !active.has(status) && !retryable.has(status) && !String(terminalReasons.get(status) || '').trim()
  ));

  assert.deepEqual(withoutHome, [], `Prompt statuses without a UI or recovery home: ${withoutHome.join(', ')}`);
  assert.equal(active.has('stalled'), true, 'stalled rows must remain in the rendered active feed');
  assert.equal(retryable.has('stalled'), true, 'stalled rows must be recoverable after authentication is restored');
});

test('#7263 coverage fails when a new literal prompts.status writer has no home', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-status-home-'));
  const status = 'future_writer_status_without_home';
  try {
    const sourceRoot = join(fixtureRoot, 'src');
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(join(sourceRoot, 'writer.js'), `export function write(db) { db.prepare("UPDATE prompts SET status = '${status}' WHERE id = ?").run(1); }\n`);
    const writers = mechanicallyEnumeratePromptStatusWriters(fixtureRoot, []);
    const errors = queueActiveFeedCoverageErrors(writers.keys());
    assert.deepEqual(errors, [
      `${status} is writable but is neither returned by the authoritative active queue feed nor explicitly terminal-and-excluded with a reason`,
    ]);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('#7263 stalled cards retain their credential reason and expose retry on desktop and mobile', () => {
  assert.match(pipelineSource, /stalled: 'Stalled'/);
  assert.match(pipelineSource, /stalled: item\.error \|\| 'Claude authentication did not recover\. Sign in, then retry this prompt\.'/);
  const stalledCardStart = pipelineSource.indexOf("} else if (item.status === 'stalled' && item.queueRowId) {");
  const stalledCardEnd = pipelineSource.indexOf("} else if (item.status === 'stuck'", stalledCardStart);
  assert.ok(stalledCardStart >= 0 && stalledCardEnd > stalledCardStart, 'stalled card branch must remain explicit');
  const stalledCard = pipelineSource.slice(stalledCardStart, stalledCardEnd);
  assert.match(stalledCard, /_rpActionPolicy\('retry', item\)/);
  assert.match(stalledCard, /rpPipelineRetryPrompt\(/);
  assert.doesNotMatch(stalledCard, /Remove stale prompt/);
  assert.match(mobileApiSource, /return status === 'stalled'\s*\|\|\s*status === 'failed'/);
});

test('#6418 the getQueue SQL reports transitions into finalizing_blocked and partial verbatim', () => {
  const blockedId = insertRow('orbit', 6418);
  const partialId = insertRow('studioanchor-store', 129);
  db.prepare(`UPDATE prompts SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
    .run('finalizing_blocked', '2026-08-16T01:44:04Z', '2026-08-16T01:44:04.000Z', blockedId);
  db.prepare(`UPDATE prompts SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
    .run('partial', '2026-08-16T01:44:04Z', '2026-08-16T01:44:04.000Z', partialId);

  const rows = new Map(db.prepare(queueActiveFeedRowsSql()).all().map(row => [Number(row.id), row]));
  assert.equal(rows.get(blockedId)?.status, 'finalizing_blocked');
  assert.equal(rows.get(partialId)?.status, 'partial');

  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      pipelineItem({ ...rows.get(blockedId), status: 'completed' }, '2026-08-16T01:43:00.000Z'),
      pipelineItem({ ...rows.get(partialId), status: 'completed' }, '2026-08-16T01:43:00.000Z'),
    ],
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [pipelineItem(rows.get(blockedId)), pipelineItem(rows.get(partialId))],
    authoritativeForNonTerminal: true,
  });
  assert.equal(state.itemsByKey[`queue:${blockedId}`].status, 'finalizing_blocked');
  assert.equal(store.derivePresentation(state.itemsByKey[`queue:${blockedId}`]).section, 'needs-attention');
  assert.equal(state.itemsByKey[`queue:${partialId}`].status, 'partial');
  assert.equal(store.derivePresentation(state.itemsByKey[`queue:${partialId}`]).section, 'needs-attention');
});

test('#6418 all 3 blocked and 25 partial fixtures are unbounded active rows and move from History to Needs attention', () => {
  const ids = [];
  for (let index = 0; index < 3; index += 1) ids.push(insertRow('orbit', `6418-b${index}`, 'finalizing_blocked'));
  for (let index = 0; index < 25; index += 1) ids.push(insertRow('orbit', `6418-p${index}`, 'partial'));

  const rows = db.prepare(queueAllActiveRowsSql('id, project, prompt_number, status, created_at, updated_at')).all()
    .filter(row => ids.includes(Number(row.id)));
  assert.equal(rows.filter(row => row.status === 'finalizing_blocked').length, 3);
  assert.equal(rows.filter(row => row.status === 'partial').length, 25);

  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: rows.map(row => pipelineItem({ ...row, status: 'completed' }, '2026-08-16T01:43:00.000Z')),
  });
  const before = sectionCounts(state);
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: rows.map(row => pipelineItem(row)),
    authoritativeForNonTerminal: true,
  });
  const afterCounts = sectionCounts(state);
  assert.deepEqual(
    { history: before.history, needsAttention: before['needs-attention'] },
    { history: 28, needsAttention: 0 },
  );
  assert.deepEqual(
    { history: afterCounts.history, needsAttention: afterCounts['needs-attention'] },
    { history: 0, needsAttention: 28 },
  );
  console.log(`[active-feed visibility] before history=${before.history} needs-attention=${before['needs-attention']}; after history=${afterCounts.history} needs-attention=${afterCounts['needs-attention']}; finalizing_blocked=3 partial=25`);
});

test('#6418 only an authoritative active snapshot retires an omitted active row', () => {
  const tracked = pipelineItem({ id: 99991, project: 'orbit', prompt_number: '6418', status: 'partial' });
  let state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [tracked] });
  const windowed = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [] });
  assert.ok(windowed.itemsByKey['queue:99991'], 'windowed omission retains the row (#5912)');
  state = store.reducePipeline(windowed, {
    type: 'POLL_SNAPSHOT',
    items: [],
    authoritativeForNonTerminal: true,
  });
  assert.equal(state.itemsByKey['queue:99991'], undefined, 'complete active-feed omission retires the row');
});

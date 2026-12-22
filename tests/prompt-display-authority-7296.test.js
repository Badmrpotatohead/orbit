import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { parse } from 'acorn';
import policy from '../src/modules/pipeline-action-policy.cjs';
import { rowToItem, buildQueueAllCanonicalPayload } from '../src/queue-all-builder.js';
import { resolvePromptOutcomeRow } from '../src/prompt-outcome-row.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';
import { isClearedRow } from '../src/pipeline-dismissal.js';

const root = path.resolve(import.meta.dirname, '..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const context = vm.createContext({ console });
for (const file of ['pipeline-item-contract.js', 'pipeline-store.js']) {
  vm.runInContext(read(`src/modules/${file}`), context);
}
const store = context.OrbitPipelineStore;
const now = Date.parse('2026-09-08T12:00:00Z');
const config = { projects: { orbit: { path: root } } };

// Like the status-writer inventory, this enumerates writers by containing symbol,
// not source lines. Modules consuming queue-row IDs, pipeline outcomes, cards,
// or the queue feed (including future modules) are scanned. A new writer needs an explicit home; changing an existing writer to
// read a nearby raw field fails too. Coordinator styling is a different entity.
const homes = new Map([
  ['pipeline.js:_rpPipelineSearchResultRowHtml:statusLabel', 'presentation.badge.label'],
  ['pipeline.js:_rpCardHtml:statusClass', '_rpPipelinePresentation(item).badge.className'],
  ['pipeline.js:_rpCardHtml:cardClass', '_presentation.cardClass'],
  ['pipeline.js:_rpCardHtml:statusLabel', '_presentation.badge.label'],
  ['pipeline.js:_rpCardHtml:queueTime', 'item.time'],
  ['pipeline.js:_rpCoordinatorCardHtml:cardClass', "`rp-coordinator-card${isExecuting ? ' rp-coord-executing' : ''}`"],
]);
const diagnosticHomes = new Map([
  ['coordinator.js:_coordModePhaseDiagram:statusLabel', 'Coordinator phase, not a prompt row'],
  ['slot-capacity.js:waitPresentation:statusLabel', 'Slot diagnostic only; cannot override a prompt badge'],
]);
const writerNames = new Set(['statusLabel', 'statusClass', 'cardClass', 'queueTime', 'replacedByQueueId', 'clearedAt']);
function inspectSurface(file, source) {
  const errors = [], writers = [], functions = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const fn = /Function/.test(node.type);
    if (fn) functions.push(node.id?.name || null);
    const symbol = functions.filter(Boolean).at(-1) || '<module>';
    const name = node.type === 'VariableDeclarator' ? node.id?.name
      : node.type === 'AssignmentExpression' ? node.left?.name || node.left?.property?.name : null;
    if (file !== 'pipeline-action-policy.cjs' && /^(?:canApprove|canRetry|canIntegrate|canDeepReview|approvalPolicy|retryPolicy|integratePolicy)$/.test(name || '')) {
      const value = node.init || node.right;
      if (!/^_rpActionPolicy\(/.test(source.slice(value.start, value.end))) errors.push(`independent action decision ${file}:${symbol}:${name}`);
    }
    if (node.type === 'TemplateLiteral' && source.slice(node.start, node.end).includes('data-rp-status-badge')
      && node.expressions.some(value => /item\??\.(?:status|verdict|updatedAt|replacedByQueueId)/.test(source.slice(value.start, value.end)))) errors.push(`raw badge template ${file}:${symbol}`);
    if (writerNames.has(name) && (node.init || node.right)) {
      const key = `${file}:${symbol}:${name}`;
      const value = node.init || node.right;
      writers.push(key);
      if (!diagnosticHomes.has(key) && (!homes.has(key) || source.slice(value.start, value.end) !== homes.get(key))) errors.push(`unowned display writer ${key}`);
    }
    if (node.type === 'MemberExpression' && ['replacedByQueueId', 'replaced_by_queue_id', 'clearedAt', 'cleared_at'].includes(node.property?.name)
      && ['item', 'row'].includes(node.object?.name)) errors.push(`raw outcome/clear decision ${file}:${symbol}`);
    if (file !== 'pipeline-action-policy.cjs' && node.type === 'LogicalExpression' && /item\??\.(?:time|updatedAt|updated_at)/.test(source.slice(node.start, node.end))
      && /item\??\.(?:updatedAt|updated_at)/.test(source.slice(node.start, node.end))
      && /(?:Time|Timestamp|CardHtml|SearchResult)/.test(symbol)) errors.push(`raw card age ${file}:${symbol}`);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
    if (fn) functions.pop();
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return { writers, errors };
}

test('every pipeline display writer has a home and delegates to that authority', () => {
  const writers = [];
  for (const file of readdirSync(path.join(root, 'src/modules')).filter(file => /\.(?:cjs|js)$/.test(file) && /queueRowId|pipelineOutcome|rp-pipeline-card|\/queue\/all/.test(read(`src/modules/${file}`)))) {
    const result = inspectSurface(file, read(`src/modules/${file}`));
    assert.deepEqual(result.errors, [], file);
    writers.push(...result.writers);
  }
  assert.deepEqual([...new Set(writers)].sort(), [...homes.keys(), ...diagnosticHomes.keys()].sort());
  assert.doesNotMatch(read('src/modules/slot-capacity.js'), /function truthfulStatusOverride/);
  const renderer = read('src/modules/pipeline.js');
  assert.doesNotMatch(renderer, /slotStatusOverride|truthfulStatusOverride/);
  assert.match(renderer, /const approvalPolicy = _rpActionPolicy\('approve', item\)/);
  assert.match(renderer, /if \(!_rpActionPolicy\('deep-review', item\)\.allowed\) return ''/);
  assert.doesNotMatch(read('src/pipeline-error-authority.js'), /function isClearedRow|const replacedByQueueId = item/);
  const routes = read('src/routes/queue.js');
  assert.doesNotMatch(routes, /time: row\.(?:completed_at|updated_at|created_at)|clearedAt: row\.cleared_at/);
  assert.doesNotMatch(routes, /rowToItem\(|_legacyQueueAllHandler/);
  assert.match(read('src/queue-all-builder.js'), /assignQueueAllSections\(items\)/);
});

test('conformance rejects deliberately reintroduced derivations, including inside a known writer', () => {
  const mutations = [
    ['pipeline-new.js', 'function card(item) { const statusLabel = item.status; }'],
    ['pipeline.js', 'function _rpCardHtml(item) { const queueTime = item.updatedAt || item.time; }'],
    ['pipeline-new.js', 'function outcome(item) { return item.replacedByQueueId || item.id; }'],
    ['pipeline-new.js', 'function errors(item) { return !item.cleared_at; }'],
    ['pipeline-new.js', "function card(item) { const canRetry = item.status === 'failed'; }"],
    ['pipeline-new.js', 'function card(item) { return `<span data-rp-status-badge>${item.status}</span>`; }'],
  ];
  for (const [file, source] of mutations) assert.ok(inspectSurface(file, source).errors.length, source);
  const production = read('src/modules/pipeline.js');
  const reintroduced = production.replace('const queueTime = item.time;', 'const queueTime = item.updatedAt || item.time;');
  assert.notEqual(reintroduced, production);
  assert.ok(inspectSurface('pipeline.js', reintroduced).errors.length);
  assert.deepEqual(inspectSurface('pipeline.js', production).errors, []);
});

const row = (id, status, extra = {}) => ({ id, project: 'orbit', prompt_number: id,
  content: `[Orbit] Prompt #${id} — fixture`, status,
  created_at: '2026-09-05 12:00:00', ...extra });
const item = source => rowToItem(source, null, config, now);
const actionable = value => value?.pipelineOutcome?.kind === 'actionable_failure' && value.pipelineOutcome.actionAvailable;

test('background writes cannot change card age in any of the four row producers', () => {
  for (const status of ['pending', 'pending_approval', 'cancelled', 'failed']) {
    const original = row(7192, status);
    assert.equal(item(original).time, item({ ...original, updated_at: '2026-09-08 11:59:00' }).time);
  }
  assert.equal(item(row(1, 'failed', { completed_at: '2026-09-06 12:00:00' })).time, '2026-09-06 12:00:00');
});

test('slot cache and a foreign termination pid cannot become the prompt badge or Live state', () => {
  const running = context.OrbitPipelineItemContract.normalizePipelineItem({ ...item(row(11885, 'running')),
    liveProcess: { alive: true, pid: 42 }, startedAt: '2026-09-08 11:00:00' });
  const expected = store.derivePresentation(running);
  for (const slot of ['unavailable', 'stale', 'cleanup-pending']) {
    const actual = store.derivePresentation({ ...running, slotStatus: slot, owner_pid: 62736,
      metadata: { launchRetry: { failureReason: 'terminated pid 62736' } } });
    assert.equal(actual.badge.label, expected.badge.label);
    assert.equal(actual.cardClass, expected.cardClass);
  }
  const queued = store.derivePresentation(context.OrbitPipelineItemContract.normalizePipelineItem(item(row(1, 'pending'))));
  assert.equal(queued.live, false);
  assert.equal(queued.elapsedLiveEligible, false);
  assert.doesNotMatch(queued.badge.label, /live|flight/i);
});

test('exact evidence and review eligibility have identical browser and server policy answers', () => {
  const browser = vm.createContext({});
  vm.runInContext(read('src/modules/pipeline-action-policy.cjs'), browser);
  for (const status of ['pending_approval', 'pending', 'running', 'failed', 'partial', 'completed']) {
    for (const ownership of [false, true]) {
      const candidate = { queueRowId: 1, status, runCommitHash: 'abc123', commitVerifiedHash: 'abc123',
        integrationProjectAvailable: true, hasIntegrationOwnership: ownership };
      for (const action of ['approve', 'integrate', 'retry', 'deep-review']) {
        assert.deepEqual(JSON.parse(JSON.stringify(browser.OrbitPipelineActionPolicy.evaluatePipelineAction(action, candidate))), policy.evaluatePipelineAction(action, candidate));
      }
      assert.equal(policy.evaluatePipelineAction('deep-review', candidate).allowed, status === 'pending_approval');
      assert.equal(policy.evaluatePipelineAction('integrate', candidate).allowed, ownership);
      assert.equal(policy.evaluatePipelineAction('integrate', { ...candidate, commitVerifiedHash: null }).allowed, false);
    }
  }
});

test('successor outcome is shared by dependency release, Errors and History even with string card IDs', () => {
  const original = row(299, 'superseded', { replaced_by_queue_id: 300, verdict: 'failed' });
  const successor = row(300, 'completed', { prompt_number: '299a', commit_verified_hash: 'abc123', verdict: 'shipped' });
  assert.equal(resolvePromptOutcomeRow({ row: original, rows: [original, successor] }).row, successor);
  assert.equal(resolveDependencySatisfaction({ dependency: '299', queueRows: [original, successor] }).satisfied, true);
  const predecessor = item(original), shipped = item(successor);
  assert.equal(resolvePromptOutcomeRow({ row: predecessor, rows: [predecessor, shipped] }).row, shipped);
  predecessor.pipelineOutcome = projectPipelineOutcome(predecessor, [predecessor, shipped]);
  assert.equal(actionable(predecessor), false);
  assert.equal(predecessor.pipelineOutcome.replacedByQueueId, successor.id);
});

test('cleared and dismissed errors use the same outcome and overlay as History and date-window counts', async () => {
  const result = await buildQueueAllCanonicalPayload({
    dbReader: { readSnapshot: () => ({ rows: [row(1, 'failed', { verdict: 'failed', cleared_at: '2026-09-08 10:00:00' }), row(2, 'failed', { verdict: 'failed' })], total: 2 }) },
    readSnapshots: async () => ({ completions: new Map(), projections: new Map(), qa: new Map(), counters: {} }),
    nowMs: now, config, params: { activeOnly: false, showAll: true, days: 0, limit: 100 },
  });
  const items = JSON.parse(result.body).items;
  assert.equal(isClearedRow(items.find(value => value.queueRowId === 1)), true);
  assert.equal(items.filter(actionable).length, 1);
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items });
  const overlay = store.reduceOverlay(store.createOverlayState(), { type: 'SET_DISMISSED', renderKey: 'queue:2', dismissed: true, now: 1 });
  assert.equal(store.selectHistoryViewModels(state, overlay, { feedFilter: 'errors' }).length, 0);
  const refreshed = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', authoritativeForSelectedWindow: true, items: items.filter(value => value.queueRowId === 1) });
  assert.equal(refreshed.order.map(key => refreshed.itemsByKey[key]).filter(actionable).length, 0, 'a fresh Today window cannot retain yesterday’s Errors count');
  assert.equal(store.selectSectionViewModels(state, overlay, 'history').some(model => model.item.queueRowId === 2), false);
});

test('mobile cards, approval controls and Errors consume the desktop authorities', () => {
  const source = read('src/modules/mobile-pipeline.js');
  const declarations = new Map();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration') declarations.set(node.id.name, source.slice(node.start, node.end));
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  const mobile = vm.createContext({
    g: { OrbitPipelineStore: store, OrbitPipelineActionPolicy: policy },
    _esc: String, _icon: () => '', _liveItems: () => [item(row(1, 'pending_approval')), item(row(2, 'running'))],
  });
  for (const name of ['_bucket', '_pillKind', '_pillHtml', '_isRecentError', '_awaitingItems']) vm.runInContext(declarations.get(name), mobile);
  for (const status of ['pending_approval', 'pending', 'running', 'partial', 'failed', 'completed', 'superseded']) {
    const candidate = item(row(1, status));
    candidate.pipelineOutcome = projectPipelineOutcome(candidate);
    const presentation = store.derivePresentation(candidate);
    assert.equal(mobile._bucket(candidate), presentation.filterBucket);
    assert.equal(mobile._pillKind(candidate), presentation.badge.kind);
    assert.ok(mobile._pillHtml(candidate).includes(presentation.badge.label));
    assert.equal(mobile._isRecentError(candidate), !!actionable(candidate));
  }
  assert.equal(mobile._pillKind(item(row(1, 'partial'))), 'review', 'partial work must not acquire the completed style');
  assert.equal(mobile._pillKind(item(row(1, 'launching'))), 'running', 'preserve upstream launch styling on mobile too');
  assert.equal(mobile._awaitingItems().length, 1);
  assert.equal(mobile._isRecentError({ status: 'failed', updatedAt: '2026-09-08', pipelineOutcome: { kind: 'resolved', actionAvailable: false } }), false);
});

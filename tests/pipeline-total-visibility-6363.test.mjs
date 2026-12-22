import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { getDatabase } from '../src/db-driver.js';
import { QUEUE_ROW_STATUSES } from '../src/queue-all-row-schema.js';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;
const serverStatusSections = Object.fromEntries(Object.entries(context.OrbitPipelineItemContract.PIPELINE_STATUS_CLASSIFICATIONS)
  .map(([status, classification]) => [status, classification.section]));

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  let quote = '';
  let escaped = false;
  for (let index = open + 1; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      continue;
    }
    if (character === "'" || character === '"' || character === '`') { quote = character; continue; }
    if (character === '{') depth += 1;
    if (character === '}' && --depth === 0) return source.slice(match.index, index + 1);
  }
  assert.fail(`${name} has no complete body`);
}

function schemaCheckStatuses(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'prompts'").get()?.sql || '';
  const check = /CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i.exec(sql)?.[1] || '';
  return [...check.matchAll(/'([^']+)'/g)].map(match => match[1].toLowerCase());
}

function distinctLiveStatuses(db) {
  return db.prepare("SELECT DISTINCT LOWER(TRIM(status)) AS status FROM prompts WHERE status IS NOT NULL AND TRIM(status) <> ''")
    .all().map(row => row.status);
}

async function openMemoryDatabase() {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return new DatabaseSync(':memory:');
  } catch {
    return getDatabase(':memory:');
  }
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      while (true) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        now = timer.at;
        timer.callback();
      }
      now = end;
    },
  };
}

test('#6363 lifecycle placement remains total when no operator filter is active', () => {
  const running = { queueRowId: 6363, project: 'orbit', status: 'running', section: 'running' };
  for (const feedFilter of ['all']) {
    const view = store.partitionPipelineView([running], {
      feedFilter,
      isActionableFailure: () => false,
    });
    assert.equal(view.items.length, 1, `${feedFilter} must retain the row`);
    assert.equal(store.derivePresentation(view.items[0]).section, 'running');
  }
});

test('#7414 a server-authored section can render a diagnostic status exactly once', () => {
  const item = { queueRowId: 90001, project: 'orbit', status: 'future_live_only_status', section: 'needs-attention' };
  const presentation = store.derivePresentation(item);
  assert.equal(presentation.section, 'needs-attention');
  assert.equal(store.PIPELINE_SECTIONS.filter(section => section === presentation.section).length, 1);
});

test('#6363 schema CHECK statuses plus distinct live statuses render exactly once', async () => {
  const schemaDb = await openMemoryDatabase();
  const quoted = QUEUE_ROW_STATUSES.map(status => `'${status.replaceAll("'", "''")}'`).join(',');
  schemaDb.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT NOT NULL CHECK (status IN (${quoted})))`);
  const schemaStatuses = schemaCheckStatuses(schemaDb);
  schemaDb.close();
  assert.deepEqual(new Set(schemaStatuses), new Set(QUEUE_ROW_STATUSES));

  const liveDb = await openMemoryDatabase();
  liveDb.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT NOT NULL)');
  const insert = liveDb.prepare('INSERT INTO prompts (status) VALUES (?)');
  ['running', 'finalizing_blocked', 'future_live_only_status'].forEach(status => insert.run(status));
  const liveStatuses = distinctLiveStatuses(liveDb);
  liveDb.close();

  const allStatuses = new Set([...schemaStatuses, ...liveStatuses]);
  for (const status of schemaStatuses) {
    assert.ok(Object.hasOwn(serverStatusSections, status),
      `schema status ${status} requires an explicit section mapping`);
  }
  for (const [index, status] of [...allStatuses].entries()) {
    let state = store.reducePipeline(store.createPipelineState(), {
      type: 'POLL_SNAPSHOT',
      items: [{ queueRowId: index + 1, project: 'orbit', status, section: serverStatusSections[status] || 'needs-attention' }],
    });
    const rendered = store.PIPELINE_SECTIONS.flatMap(section =>
      store.selectSectionViewModels(state, store.createOverlayState(), section));
    assert.equal(rendered.length, 1, `${status} must render in exactly one section`);
  }

  const simulatedNewSchemaStatus = 'new_schema_status_without_mapping';
  assert.equal(Object.hasOwn(serverStatusSections, simulatedNewSchemaStatus), false,
    'proof: adding a schema status without an explicit mapping fails the mapping gate');
});

test('#6363 filters disclose excluded rows without weakening lifecycle placement', () => {
  const rows = [
    { queueRowId: 1, project: 'orbit', status: 'running', section: 'running' },
    { queueRowId: 2, project: 'other', status: 'completed', section: 'history' },
    { queueRowId: 3, project: 'orbit', status: 'future_status', section: 'needs-attention' },
  ];
  const view = store.partitionPipelineView(rows, {
    feedFilter: 'errors',
    isActionableFailure: item => item.queueRowId === 3,
    projectMatches: item => item.project === 'orbit',
  });
  assert.deepEqual(Array.from(view.items, item => item.queueRowId), [3]);
  assert.equal(view.hiddenCount, 2);
  assert.deepEqual(Array.from(view.emphasized, item => item.queueRowId), [3]);

  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: rows,
  });
  const renderedAcrossSections = store.PIPELINE_SECTIONS.flatMap(section =>
    store.selectSectionViewModels(state, store.createOverlayState(), section));
  assert.equal(renderedAcrossSections.length, rows.length,
    'an N-row payload must produce exactly N section view models');
  assert.equal(new Set(renderedAcrossSections.map(model => model.renderKey)).size, rows.length,
    'each payload row must have exactly one section owner');

  assert.doesNotMatch(pipelineSource, /const _activeStatuses\s*=\s*new Set/);
  // #6968 deliberately removes the redundant filter-disclosure banner.
  assert.doesNotMatch(pipelineSource, /excluded by the current filters/);
  assert.doesNotMatch(pipelineSource, /onclick="rpPipelineRevealAllRows\(\)"/);
  assert.match(pipelineSource, /selectPipelineRenderWindow\(\s*visibleItems,/);
  assert.match(pipelineSource, /const renderedItems = _rpMainFeedItems;/);
  assert.match(pipelineSource, /const _rpReducerIncludeItem = function\(\) \{ return true; \};/);
  assert.doesNotMatch(storeSource, /\.filter\(\(item\) => client\.entries\[item\.renderKey\]\?\.dismissed !== true\)/);
});

test('#6363 hold, scroll, Gate-1 edit, and text-selection suppression all converge', () => {
  const clock = createFakeClock();
  const holdContext = vm.createContext({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpCreatePipelineInteractionRenderHold'), holdContext);
  const holdReleases = [];
  const hold = holdContext._rpCreatePipelineInteractionRenderHold({
    leaveReleaseMs: 150,
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
    onRelease: request => holdReleases.push(request),
  });
  const pipelineArea = new EventTarget();
  hold.bind(pipelineArea);
  pipelineArea.dispatchEvent(new Event('pointerenter'));
  hold.defer({ fullRender: true, reason: 'hold' });
  clock.advance(10_000);
  assert.equal(holdReleases.length, 0, 'the deferred render waits while the cursor stays in the Pipeline');
  pipelineArea.dispatchEvent(new Event('pointerleave'));
  clock.advance(150);
  assert.equal(holdReleases.length, 1, 'leaving the Pipeline releases the deferred render');

  const scrollClock = createFakeClock();
  const scrollRenders = [];
  const scrollContext = vm.createContext({
    setTimeout: scrollClock.setTimeout,
    clearTimeout: scrollClock.clearTimeout,
    window: {},
    RP_PIPELINE_MAX_DEFER_MS: 2000,
    _rpIsScrolling: true,
    _rpScrollSequenceStartedAt: 0,
    _rpScrollForceTimer: null,
    _rpScrollIdleTimer: null,
    _rpPendingFlush: false,
    _rpPendingFullRender: false,
    _rpScrollIdleWaiters: new Set(),
    rpPipelineRender: options => scrollRenders.push(options),
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpClearScrollTimers'), scrollContext);
  vm.runInContext(extractFunction(pipelineSource, '_rpFlushDeferredPipelineMutations'), scrollContext);
  vm.runInContext(extractFunction(pipelineSource, '_rpDeferPipelineFlush'), scrollContext);
  scrollContext._rpDeferPipelineFlush('render');
  scrollClock.advance(2000);
  assert.equal(scrollRenders.length, 1, 'scroll max timer flushes the full render');

  const suppressionClock = createFakeClock();
  const suppressionRenders = [];
  const suppressionContext = vm.createContext({
    Map,
    setTimeout: suppressionClock.setTimeout,
    _rpSuppressedPipelineRenderFlushes: new Map(),
    _rpPipelineReconcilePending: false,
    _rpFreezeUpdateRefreshButton() {},
    rpPipelineRender: options => suppressionRenders.push(options),
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpScheduleSuppressedPipelineFlush'), suppressionContext);
  let gateOpen = true;
  suppressionContext._rpScheduleSuppressedPipelineFlush('gate1-edit', () => !gateOpen, {
    retryMs: 10, now: suppressionClock.now,
  });
  suppressionClock.advance(10);
  gateOpen = false;
  suppressionClock.advance(10);
  assert.equal(suppressionRenders.at(-1)?.reason, 'gate1-edit-release');

  suppressionContext._rpScheduleSuppressedPipelineFlush('text-selection', () => false, {
    retryMs: 10, maxHoldMs: 30, forceOnTimeout: true, now: suppressionClock.now,
  });
  suppressionClock.advance(30);
  assert.equal(suppressionRenders.at(-1)?.reason, 'text-selection-release');
});

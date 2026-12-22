import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { normalizePipelineItems } from '../src/pipeline-item-contract.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf8');
const pipelineStoreSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline-store.js'), 'utf8');
const dashboardSrc = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');

function extractFn(src, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
  assert.ok(match, `${name} must exist`);
  const open = src.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < src.length && depth) {
    if (src[cursor] === '{') depth += 1;
    if (src[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return src.slice(match.index, cursor);
}

function installPipelinePredicates(win) {
  win.OrbitPipelineItemContract = globalThis.OrbitPipelineItemContract;
  win.eval(pipelineStoreSrc);
  const names = [
    '_rpPipelineHasLiveAgentSession',
    '_rpPipelineIsVerifyingItem',
    '_rpStatusBucket',
    '_rpPipelineIsHistoryItem',
    '_rpPipelineSectionForItem',
    '_rpPipelinePresentation',
    '_rpPipelineReplaceSnapshot',
    '_rpPipelineReducerSectionForItem',
    '_rpPipelineReducerOwnsItem',
    '_rpPipelineLiveItems',
    '_rpPipelineHeaderCounts',
  ];
  win.eval(names.map((name) => extractFn(pipelineSrc, name)).join('\n'));
}

test('PROMPT #5812 q10064 store replacement drives real placement, badge, timer, and count predicates', () => {
  const dom = new JSDOM('<div id="rp-pipeline-content"></div>', { runScripts: 'outside-only' });
  const win = dom.window;
  installPipelinePredicates(win);

  const payload = [{
    id: 'done-10064',
    queueRowId: 10064,
    status: 'completed',
    section: 'history',
    project: 'Orbit',
    promptNumber: 10064,
    sessionId: 'orbit--q10064',
    liveProcess: { alive: false, pid: null },
  }];

  let store = normalizePipelineItems([{
    ...payload[0],
    id: 'running-10064',
    status: 'running',
    section: 'running',
    liveSession: true,
    liveProcess: { alive: true, pid: 10064 },
  }]);
  for (let pass = 0; pass < 3; pass += 1) {
    store = win._rpPipelineReplaceSnapshot(store, payload);
    assert.equal(store.length, 1);
    const presentation = win._rpPipelinePresentation(store[0]);
    assert.equal(presentation.terminal, true);
    assert.equal(presentation.section, 'history');
    assert.equal(presentation.inFlight, false);
    assert.equal(presentation.elapsedLiveEligible, false);
    assert.equal(presentation.liveRunningCountEligible, false);
  }
});

test('PROMPT #5812 q10064 terminal markup has no live badge or ticker eligibility', () => {
  const dom = new JSDOM('<div id="rp-pipeline-content"></div>', { runScripts: 'outside-only' });
  const win = dom.window;
  installPipelinePredicates(win);
  const item = normalizePipelineItems([{
    id: 'done-10064',
    queueRowId: 10064,
    status: 'completed',
    section: 'history',
    sessionId: 'orbit--q10064',
    liveProcess: { alive: false, pid: null },
  }])[0];
  const presentation = win._rpPipelinePresentation(item);
  const card = win.document.createElement('article');
  card.dataset.renderKey = item.renderKey;
  card.dataset.status = item.status;
  card.innerHTML = presentation.inFlight
    ? '<span class="rp-badge">IN FLIGHT</span><span class="rp-elapsed-live" data-started="old">1s</span>'
    : '<span class="rp-badge">COMPLETED</span><span>1s</span>';

  const before = card.textContent;
  for (const elapsed of card.querySelectorAll('.rp-elapsed-live[data-started], .rp-elapsed-live[data-started-at]')) {
    elapsed.textContent = 'advanced';
  }
  assert.equal(card.textContent, before);
  assert.equal(card.textContent.includes('IN FLIGHT'), false);
  assert.equal(card.querySelector('.rp-elapsed-live'), null);
});

test('PROMPT #5812 q10064 contributes zero to the real desktop Live header counter', () => {
  const dom = new JSDOM(
    '<div id="rp-live-counts"></div><span id="rp-pipeline-live-label"></span>',
    { runScripts: 'outside-only' },
  );
  const win = dom.window;
  installPipelinePredicates(win);
  win._rpPipelineData = normalizePipelineItems([{
    id: 'done-10064',
    queueRowId: 10064,
    status: 'completed',
    section: 'history',
    sessionId: 'orbit--q10064',
    liveProcess: { alive: false, pid: null },
  }]);
  win._rpPipelineStoreState = win.OrbitPipelineStore.reducePipeline(
    win.OrbitPipelineStore.createPipelineState(),
    { type: 'POLL_SNAPSHOT', items: win._rpPipelineData },
  );
  win._rpNodeFilter = 'all';
  win._localNodeName = null;
  win._rpPipelineProjectFilter = 'all';
  win.rpPipelineProjectFilterItems = (items) => items;
  win._rpFreezeStatusBucket = (status) => isFinite(status) ? 'waiting' : 'history';
  win._rpPanelCache = {};
  win.eval(extractFn(pipelineSrc, '_rpRenderLiveCounts'));
  win._rpRenderLiveCounts();
  const counts = [...win.document.querySelectorAll('#rp-live-counts strong')].map((node) => node.textContent);
  assert.deepEqual(counts, Array.from(win.OrbitPipelineStore.PIPELINE_HEADER_DISPLAY_BUCKETS, () => '0'));
});

test('PROMPT #5812 desktop ticker remains selector-based and terminal cards cannot become eligible', () => {
  assert.match(dashboardSrc, /querySelectorAll\(['"]\[data-rp-reducer-owned="running"\] \.rp-elapsed-live\[data-started/);
  assert.match(dashboardSrc, /data-rp-elapsed-live-eligible[\s\S]*?_rpPipelineElapsedNodeEligible/);
  assert.match(dashboardSrc, /window\._rpPipelineElapsedNodeEligible\(el\)/);
  assert.doesNotMatch(
    extractFn(pipelineSrc, '_rpPipelineHasLiveAgentSession'),
    /sessionId|queueRowId|prompt|elapsed|item\.id/,
  );
});

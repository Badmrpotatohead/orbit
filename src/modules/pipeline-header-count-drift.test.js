// Run: node --test src/modules/pipeline-header-count-drift.test.js
//
// #5958 — the Pipeline header counts drifted one above the rendered list and
// never came back down. Root cause: a queue row cancelled via
// POST /queue/:project/:id/cancel is deleted server-side outright (no terminal
// transition is ever broadcast for it), but the client reducer's POLL_SNAPSHOT
// path always retained any previously-tracked item absent from the new
// snapshot (#5912 protected against narrowed/windowed/capped polls dropping
// live cards). A genuinely-deleted row had no other way to leave the store.
//
// pipeline-store.js is the one piece of this fix that's a real Node module
// (see its `module.exports` at the bottom), so it gets a real behavioral test.
// pipeline.js is a classic browser <script> and can't be imported in node, so
// its wiring is proven with source-structure regression assertions instead —
// same approach as pipeline-cancelled-feed.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Order matters: pipeline-store.js reads globalThis.OrbitPipelineItemContract
// at load time, so the contract must be required first. This repo runs as ESM
// ("type": "module"), so these UMD-style scripts are require()'d as ESM with no
// `export` bindings — their module.exports assignment silently no-ops under
// `typeof module !== 'undefined'` (false in ESM). They still attach themselves
// to globalThis unconditionally, which is what both the browser and this test
// rely on.
require(join(__dirname, 'pipeline-item-contract.js'));
require(join(__dirname, 'pipeline-store.js'));
const OrbitPipelineStore = globalThis.OrbitPipelineStore;

function poll(state, items, opts = {}) {
  return OrbitPipelineStore.reducePipeline(state, { type: 'POLL_SNAPSHOT', items, ...opts });
}

test('non-authoritative POLL_SNAPSHOT retains a non-terminal item absent from the payload (#5912 protection)', () => {
  let state = poll(OrbitPipelineStore.createPipelineState(), [
    { queueRowId: 203, project: 'orbit', status: 'pending_approval' },
  ]);
  assert.ok(state.itemsByKey['queue:203'], 'row present after first poll');

  // A narrower/windowed poll that simply doesn't mention row 203 must NOT drop it.
  state = poll(state, []);
  assert.ok(state.itemsByKey['queue:203'], 'row survives a non-authoritative snapshot that omits it');
});

test('authoritative POLL_SNAPSHOT drops a non-terminal item that vanished server-side', () => {
  let state = poll(OrbitPipelineStore.createPipelineState(), [
    { queueRowId: 203, project: 'orbit', status: 'pending_approval' },
  ], { authoritativeForNonTerminal: true });
  assert.ok(state.itemsByKey['queue:203'], 'row present after first poll');

  // Row 203 was cancel-and-deleted server-side: an activeOnly, non-capped
  // /queue/all response enumerates every currently non-terminal row, and this
  // one is gone without a terminal transition ever being broadcast for it.
  state = poll(state, [], { authoritativeForNonTerminal: true });
  assert.ok(!state.itemsByKey['queue:203'], 'row is dropped once an authoritative snapshot omits it');
  assert.ok(!state.order.includes('queue:203'), 'dropped row is also removed from order');
});

test('authoritative POLL_SNAPSHOT never drops a terminal/history item merely for being absent', () => {
  let state = poll(OrbitPipelineStore.createPipelineState(), [
    { queueRowId: 55, project: 'orbit', status: 'completed' },
  ], { authoritativeForNonTerminal: true });
  assert.ok(state.itemsByKey['queue:55'], 'history row present after first poll');

  // activeOnly polls never enumerate terminal rows at all, so their absence
  // from an authoritative active-population snapshot proves nothing.
  state = poll(state, [], { authoritativeForNonTerminal: true });
  assert.ok(state.itemsByKey['queue:55'], 'history row is never dropped by POLL_SNAPSHOT absence');
});

test('authoritative POLL_SNAPSHOT still applies normal terminal-regression protection for present items', () => {
  let state = poll(OrbitPipelineStore.createPipelineState(), [
    { queueRowId: 9, project: 'orbit', status: 'completed' },
  ], { authoritativeForNonTerminal: true });
  // A stale re-send of the same row as non-terminal must not regress it.
  state = poll(state, [
    { queueRowId: 9, project: 'orbit', status: 'running' },
  ], { authoritativeForNonTerminal: true });
  assert.equal(state.itemsByKey['queue:9'].status, 'completed', 'terminal status is not regressed by a stale resend');
});

test('header counts and the rendered list share one filtered population (#5958)', async () => {
  const src = await readFile(join(__dirname, 'pipeline.js'), 'utf8');
  assert.match(
    src,
    /function _rpPipelineLiveItems\(\)/,
    'a single shared function must compute the node\\/sandbox\\/ownership\\/project-filtered population',
  );
  assert.match(
    src,
    /const _livePipelineItems = _rpPipelineLiveItems\(\);/,
    'the rendered list must be built from the shared filtered population',
  );
  assert.match(
    src,
    /function _rpPipelineHeaderCounts\(\)[\s\S]{0,400}_rpPipelineLiveItems\(\)/,
    'header counts must bucket the same filtered population the list renders, not the raw unfiltered store',
  );
  assert.match(
    src,
    /var counts = _rpPipelineHeaderCounts\(\);/,
    '_rpRenderLiveCounts must read counts from the filtered population, not OrbitPipelineStore.selectHeaderCounts on the raw store',
  );
});

test('POLL_SNAPSHOT dispatch sites mark authoritativeForNonTerminal when the uncapped active snapshot is complete', async () => {
  const src = await readFile(join(__dirname, 'pipeline.js'), 'utf8');
  assert.match(
    src,
    /authoritativeForNonTerminal:\s*_rpPipelinePollIsAuthoritativeActive\(payload,\s*\{\s*\n\s*historyWarming:/,
    'the main poll must gate authoritativeForNonTerminal on the active queue snapshot being complete',
  );
  assert.match(
    src,
    /_rpApplyFreezeRefreshPayload[\s\S]{0,600}Not marked authoritativeForNonTerminal/,
    'the frozen-poll path (which never re-fetches drafts) must document why it stays non-authoritative',
  );
});

test('date-filtered uncapped polls remain authoritative for active rows', async () => {
  const src = await readFile(join(__dirname, 'pipeline.js'), 'utf8');
  const helper = src.match(/function _rpPipelinePollIsAuthoritativeActive\(payload,[\s\S]*?\n\}/)?.[0];
  assert.ok(helper, 'the active-population authority helper must remain present');

  // `days` filters history only. The server therefore returns activeOnly=false
  // while still including every active queue row. Requiring true here caused
  // deleted rows restored from the startup snapshot to survive forever.
  const evaluate = Function(`${helper}; return _rpPipelinePollIsAuthoritativeActive;`)();
  assert.equal(evaluate({ activeOnly: false, capped: false }), true);
  assert.equal(evaluate({ activeOnly: true, capped: false }), true);
  assert.equal(evaluate({ activeOnly: false, capped: true }), false);
  assert.equal(evaluate({ activeOnly: false, capped: false }, { historyWarming: true }), false);
});

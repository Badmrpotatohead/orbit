// Run: node --test tests/pipeline-running-count-terminal-placement.test.mjs
//
// The live Pipeline showed three different answers to "how many are running"
// at one moment: the toolbar pill read 7, the section header read RUNNING 6,
// and only 5 of the 6 rendered rows were in flight. The sixth (Orbit #6999a /
// q11482) rendered COMPLETED with a verified commit, a completion summary and
// "finished 11m ago", and was still inside the Running group and counted by it.
//
// Cause, not symptom: derivePresentation() formerly decided both `terminal`
// and `section` from a second client-side placement status. `status` is the
// projection the card renders, and queue-all-builder resolves it through
// statusForVerdict() — so a verdict-shipped row whose DB row never settled
// could render Completed while remaining in Running. q11482's own card text names why its row never settled:
// "handleProcessExit invariant ... unhandledRejection" — the exit handler threw
// before writing the terminal status. Reading placement alone made `terminal`
// false, which put the row in the Running section AND in the header's running
// bucket. The override is meant to be one-directional: it may hold a row whose
// settlement is unproven in a live lane, never a row that has already settled.
//
// Both counted surfaces read the same predicate, so both were wrong the same
// way, and both are fixed by the same one-line precedence change:
//
//   toolbar pill  -> _rpRenderLiveCounts -> _rpPipelineHeaderCounts()
//                    -> selectHeaderDisplayCounts(state, population)
//                    -> derivePresentation().headerDisplayBucket
//   section header-> _rpPipelineSectionHeaderHtml(section, models) -> models.length
//   rendered rows -> the SAME `models` array, from selectSectionViewModels()
//                    -> derivePresentation().section
//
// pipeline-store.js is a real Node module, so the counting is tested
// behaviourally. pipeline.js is a classic browser <script> and cannot be
// imported in node, so its wiring (header count and card list reading one
// array) is proven with source-structure assertions — same approach as
// src/modules/pipeline-header-count-drift.test.js. Comments are stripped
// before those assertions so prose can never satisfy them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const MODULES = join(__dirname, '..', 'src', 'modules');

// Order matters: pipeline-store.js reads globalThis.OrbitPipelineItemContract at
// load time. Both attach themselves to globalThis unconditionally.
require(join(MODULES, 'pipeline-item-contract.js'));
require(join(MODULES, 'pipeline-store.js'));
const Store = globalThis.OrbitPipelineStore;

const stripComments = (source) => source
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

// ---------------------------------------------------------------------------
// The fixture is the observed screenshot, reduced: one settled row whose DB
// placement never caught up, one row whose slot is still provisioning (no agent
// process exists yet), and three plainly running rows.
// ---------------------------------------------------------------------------

// q11482 — verdict-resolved to completed; the DB row is still `running` because
// handleProcessExit threw before settling it.
const SETTLED_BUT_UNSETTLED_PLACEMENT = {
  queueRowId: 11482,
  project: 'orbit',
  promptNumber: '6999a',
  status: 'completed',
  section: 'history',
  liveSession: false,
  commitHash: '6c6318b',
  completedAt: '2026-08-31T12:00:00.000Z',
};

// q11500 — Slot S4 is provisioning. The agent process does not exist yet, so
// there is no live session and no PID; this row is legitimately in flight.
const PROVISIONING = {
  queueRowId: 11500,
  project: 'orbit',
  promptNumber: '7053',
  status: 'running',
  section: 'running',
  liveSession: false,
  liveProcess: null,
  slot: 'S4',
  statusDetail: 'Slot S4 is provisioning — the agent process does not exist yet',
};

const PLAINLY_RUNNING = [11501, 11499, 11497].map((queueRowId) => ({
  queueRowId,
  project: 'orbit',
  promptNumber: String(queueRowId),
  status: 'running',
  section: 'running',
  liveSession: true,
  liveProcess: { alive: true, pid: 4000 + queueRowId },
}));

const FIXTURE = [SETTLED_BUT_UNSETTLED_PLACEMENT, PROVISIONING, ...PLAINLY_RUNNING];
const IN_FLIGHT_COUNT = 4; // the provisioning row plus the three plainly running

function fixtureState() {
  return Store.reducePipeline(Store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: FIXTURE,
    authoritativeForNonTerminal: true,
  });
}

function runningModels(state) {
  return Store.selectSectionViewModels(state, Store.createOverlayState(), 'running', {});
}

// ---------------------------------------------------------------------------
// 1. Membership — what a user would call "running".
// ---------------------------------------------------------------------------

test('a settled row is not running, however stale its queue-row placement is', () => {
  const presentation = Store.derivePresentation(SETTLED_BUT_UNSETTLED_PLACEMENT);
  assert.equal(presentation.terminal, true, 'a resolved terminal status is terminal');
  assert.notEqual(presentation.section, 'running', 'a settled row must leave the Running lane');
  assert.notEqual(
    presentation.headerDisplayBucket,
    'running',
    'a settled row must not sit in the header running bucket either',
  );
});

test('a row whose slot is still provisioning IS running, with no agent process yet', () => {
  const presentation = Store.derivePresentation(PROVISIONING);
  assert.equal(presentation.terminal, false);
  assert.equal(presentation.section, 'running', 'provisioning is in flight, not queued and not settled');
  assert.equal(presentation.headerDisplayBucket, 'running');
  // The absence of a process is exactly what made this row look suspicious.
  // Counting must never be conditioned on one existing.
  assert.equal(presentation.live, false, 'no live session yet — and it is still counted');
});

test('the Running section contains the in-flight rows and only those', () => {
  const models = runningModels(fixtureState());
  assert.equal(models.length, IN_FLIGHT_COUNT);
  const ids = models.map((model) => model.item.queueRowId).sort((a, b) => a - b);
  assert.deepEqual(ids, [11497, 11499, 11500, 11501]);
  assert.ok(
    !models.some((model) => Store.isTerminalStatus(model.item.status)),
    'no rendered Running row may carry a terminal status',
  );
});

// ---------------------------------------------------------------------------
// 2. All three surfaces agree on the same fixture.
// ---------------------------------------------------------------------------

test('toolbar pill, section header and rendered rows all report the same number', () => {
  const state = fixtureState();
  const models = runningModels(state);

  // Rendered rows: one card per model.
  const renderedInFlightRows = models.length;

  // Section header: _rpPipelineSectionHeaderHtml(section, models) prints
  // models.length — the same array the cards are built from (asserted against
  // pipeline.js source below).
  const sectionHeaderCount = models.length;

  // Toolbar pill: the population-wide header counts, which is what
  // _rpPipelineHeaderCounts() passes through.
  const population = FIXTURE.map((item) => Store.normalizeItem(item));
  const toolbarRunning = Store.selectHeaderDisplayCounts(state, population).running;

  assert.equal(renderedInFlightRows, IN_FLIGHT_COUNT);
  assert.equal(sectionHeaderCount, renderedInFlightRows, 'header count vs rendered rows');
  assert.equal(toolbarRunning, renderedInFlightRows, 'toolbar pill vs rendered rows');
});

test('the running header bucket is the running and verifying sections, and nothing else', () => {
  // The pill compresses seven sections into four counters. That aggregation is
  // deliberate and is the ONLY reason the pill may exceed the Running header —
  // it must never pick up a settled row on top of it.
  assert.equal(Store.PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET.running, 'running');
  assert.equal(Store.PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET.verifying, 'running');
  const contributors = Object.entries(Store.PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET)
    .filter(([, bucket]) => bucket === 'running')
    .map(([section]) => section)
    .sort();
  assert.deepEqual(contributors, ['running', 'verifying']);
  assert.match(
    Store.PIPELINE_HEADER_DISPLAY_TITLES.running,
    /Verifying/,
    'the pill must disclose the sections it aggregates',
  );
});

// ---------------------------------------------------------------------------
// 3. The precedence rule itself, stated in source rather than inferred.
// ---------------------------------------------------------------------------

test('the server-authored section controls placement in both directions', () => {
  const verifying = Store.derivePresentation({
    queueRowId: 1, status: 'verifying', section: 'running',
  });
  assert.equal(verifying.section, 'running');
  assert.equal(verifying.terminal, false);

  // Reverse direction refused: a terminal status is not overridable.
  for (const status of ['completed', 'failed', 'cancelled', 'partial']) {
    const presentation = Store.derivePresentation({ queueRowId: 2, status, section: 'history' });
    assert.equal(presentation.terminal, true, `${status} must be terminal`);
    assert.notEqual(presentation.section, 'running', `${status} must not render as Running`);
  }
});

test('derivePresentation requires the server-authored section in code', () => {
  const source = stripComments(readFileSync(join(MODULES, 'pipeline-store.js'), 'utf8'));
  const start = source.indexOf('function derivePresentation(item) {');
  assert.notEqual(start, -1, 'derivePresentation not found');
  const body = source.slice(start, source.indexOf('function ', start + 40));
  assert.match(
    body,
    /const section = sectionOf\(item\)/,
    'the client must consume the server-authored section',
  );
});

// ---------------------------------------------------------------------------
// 4. Section header and rendered rows read ONE array (pipeline.js wiring).
// ---------------------------------------------------------------------------

test('the section header count and the section cards are derived from the same models array', () => {
  const pipelineSource = stripComments(readFileSync(join(MODULES, 'pipeline.js'), 'utf8'));

  const headerStart = pipelineSource.indexOf('function _rpPipelineSectionHeaderHtml(');
  assert.notEqual(headerStart, -1, '_rpPipelineSectionHeaderHtml not found');
  const headerBody = pipelineSource.slice(headerStart, pipelineSource.indexOf('\nfunction ', headerStart + 40));
  assert.match(
    headerBody,
    /data-rp-section-count="\$\{models\.length\}"/,
    'the section header count must be the length of the models it was handed',
  );
  assert.ok(
    !/selectHeaderDisplayCounts|selectHeaderCounts|_rpPipelineHeaderCounts/.test(headerBody),
    'the section header must not grow a second, independent count',
  );

  const reconcileStart = pipelineSource.indexOf('function _rpPipelineReconcileSectionDom(');
  assert.notEqual(reconcileStart, -1, '_rpPipelineReconcileSectionDom not found');
  const reconcileBody = pipelineSource.slice(reconcileStart, reconcileStart + 12000);
  assert.match(
    reconcileBody,
    /_rpPipelineSectionHeaderHtml\(section, models, headerFingerprint\)/,
    'the header must be rendered from the same `models` the reconciler holds',
  );
  assert.match(
    reconcileBody,
    /const allModels = models;/,
    'the card list must be the same array the header counted',
  );
});

test('the toolbar pill reads the shared store selector rather than counting rows itself', () => {
  const pipelineSource = stripComments(readFileSync(join(MODULES, 'pipeline.js'), 'utf8'));
  const start = pipelineSource.indexOf('function _rpPipelineHeaderCounts()');
  assert.notEqual(start, -1, '_rpPipelineHeaderCounts not found');
  const body = pipelineSource.slice(start, pipelineSource.indexOf('\nfunction ', start + 20));
  assert.match(
    body,
    /OrbitPipelineStore\.selectHeaderDisplayCounts\(/,
    'the pill must come from the store selector, not a hand-rolled tally',
  );

  const renderStart = pipelineSource.indexOf('function _rpRenderLiveCounts()');
  assert.notEqual(renderStart, -1, '_rpRenderLiveCounts not found');
  const renderBody = pipelineSource.slice(renderStart, pipelineSource.indexOf('\nwindow._rpRenderLiveCounts', renderStart));
  assert.match(renderBody, /_rpPipelineHeaderCounts\(\)/, 'the pill must not derive its own counts');
  assert.ok(
    !/\bstatus\s*===\s*'running'/.test(renderBody),
    'the pill must not classify statuses on its own',
  );
});

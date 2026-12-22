// #7572 — the landed agent partial.
//
// History cards for orbit #7551, cadenze-api #52/#51 and imagestudio #863 read
// "This job didn't produce any work." with Retry as the primary action, directly
// above the commit hash and the agent's own summary of what it did. Retry
// re-dispatches the entire original prompt (src/retry-successor.js) on top of
// work that already landed, so it was the one action that could not be right.
//
// Two independent faults had to coincide, and this suite pins both:
//
//   1. The page evaluated different evidence than the feed. dashboard.html loads
//      `completion-verdict-reader.cjs` from the server root, but src/server.js
//      only ever routed `/modules/:file`, so that request 404'd. The policy then
//      captured no verdict authority at all, `completionOutcome()` returned empty
//      evidence, every evidence-keyed branch of partialOutcome was skipped, and
//      the card fell through to 'no-work'. `/queue/all` is evaluated in Node,
//      where `module.require` does load the reader, which is why the same row
//      reached a commit-positive branch in the feed. src/server.js now serves the
//      root file (#7572), and partialEvidence() no longer depends on the reader
//      having installed itself (the reader still wins on every key it answers).
//      The surfaces below are loaded both ways so the disagreement cannot return
//      silently.
//
//   2. 'published-agent-partial' had been deleted from partialOutcome (516fb0f5e,
//      #7416) after 782121bf4 added it, and 40b0b4956 (#7549) made landed agent
//      partials possible again without restoring the card branch. So even the
//      feed's own evidence landed on 'finished-saved' — wording that calls an
//      agent-reported Partial finished and the Partial word merely cautious.
//
// Everything here is the real production source, loaded the way each surface
// loads it. Nothing is copied into the suite: a duplicated predicate would agree
// with itself while production drifted, which is the defect class #7412 was
// written for.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const policySource = fs.readFileSync(path.join(root, 'src/modules/pipeline-action-policy.cjs'), 'utf8');
const readerSource = fs.readFileSync(path.join(root, 'src/completion-verdict-reader.cjs'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const reader = require('../src/completion-verdict-reader.cjs');

// ---------------------------------------------------------------------------
// Policy surfaces
// ---------------------------------------------------------------------------

// A page loads both files as classic <script> tags: there is no `module`
// binding, and `window.OrbitCompletionVerdictAuthority` exists only if the
// reader's own script actually loaded.
function loadPagePolicy({ withReader }) {
  const context = vm.createContext({ console });
  context.globalThis = context;
  if (withReader) {
    vm.runInContext(readerSource, context, { filename: 'completion-verdict-reader.cjs' });
    assert.equal(typeof context.OrbitCompletionVerdictAuthority, 'object',
      'the reader must install itself on the page global');
  }
  vm.runInContext(policySource, context, { filename: 'pipeline-action-policy.cjs' });
  assert.equal(typeof context.module, 'undefined', 'a classic page script has no module binding');
  return context.OrbitPipelineActionPolicy;
}

const page = loadPagePolicy({ withReader: true });          // after the #7572 root route
const pageWithoutReader = loadPagePolicy({ withReader: false }); // the 404 that route fixed
const feed = require('../src/modules/pipeline-action-policy.cjs'); // Node: module.require loads the reader

const SURFACES = [
  ['page (reader loaded)', page],
  ['page (reader 404 — the pre-#7572 symptom)', pageWithoutReader],
  ['feed (/queue/all in Node)', feed],
];

// ---------------------------------------------------------------------------
// The card rendering path
// ---------------------------------------------------------------------------

function sliceBetween(source, startAnchor, endAnchor, label) {
  const start = source.indexOf(startAnchor);
  assert.ok(start >= 0, `${label} must stay source-loadable (missing "${startAnchor}")`);
  const end = source.indexOf(endAnchor, start);
  assert.ok(end > start, `${label} must stay source-loadable (missing "${endAnchor}")`);
  return source.slice(start, end);
}

// The card's guidance sentence and its action row, lifted out of pipeline.js by
// name so a rename or a reorder fails here instead of drifting.
const guidanceSource = sliceBetween(
  pipelineSource, 'function _rpGuidanceModel(', 'function rpTerminalGuidance(',
  'terminal guidance model',
);
const renderSource = sliceBetween(
  pipelineSource, 'function rpRenderTerminalGuidanceInnerHtml(', 'async function rpCopyTerminalGuidancePaths(',
  'terminal guidance renderer',
);
const actionsSource = sliceBetween(
  pipelineSource, 'function _rpPartialActionButtonsHtml(', 'function _rpCardHtml(',
  'partial action renderer',
);

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
const escapeJsAttr = (value) => String(value ?? '').replace(/[\\'"<>\n\r]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
// esc() writes &#39; for the apostrophe in "didn't", so a literal search of the
// rendered HTML would miss the exact sentence this suite exists to keep out.
const decode = (html) => String(html ?? '')
  .replace(/&#39;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const unreachable = (name) => () => {
  throw new Error(`${name} was reached; a partial card must be decided by partialOutcome alone`);
};

function loadCardRenderer(policy) {
  const context = vm.createContext({
    OrbitPipelineActionPolicy: policy,
    esc: escapeHtml,
    escJsAttr: escapeJsAttr,
    _rpActionPolicy: policy.evaluatePipelineAction,
    _rpViewLogQueueRowArg: (item) => Number(item.queueRowId),
    // These sit further down the same production function. A partial row returns
    // before them, so throwing here proves the decision came from partialOutcome
    // and fails loudly if the branch order ever moves.
    _rpCoordinatorMetadataFromItem: unreachable('_rpCoordinatorMetadataFromItem'),
    _rpStatusPathList: unreachable('_rpStatusPathList'),
  });
  vm.runInContext(
    `${guidanceSource}\n${renderSource}\n${actionsSource}\n`
    + 'this.cardGuidanceHtml = (item) => rpRenderTerminalGuidanceInnerHtml(rpTerminalGuidanceModel(item));\n'
    + 'this.cardActionsHtml = (item) => _rpPartialActionButtonsHtml(item);\n',
    context,
    { filename: 'pipeline-card-guidance-render.js' },
  );
  return context;
}

const cardRenderers = [
  ['page (reader loaded)', loadCardRenderer(page)],
  ['page (reader 404 — the pre-#7572 symptom)', loadCardRenderer(pageWithoutReader)],
];

test('#8001 rowless Partial cards render an enabled Dismiss using their commit identity', () => {
  const item = {
    ...landedAgentPartial(),
    id: `done-orbit-c${COMMIT.slice(0, 12)}`,
    renderKey: `done-orbit-c${COMMIT.slice(0, 12)}`,
    queueRowId: undefined,
  };
  for (const [label, surface] of SURFACES) {
    assert.equal(surface.evaluatePipelineAction('dismiss', item).allowed, true, label);
    assert.equal(surface.evaluatePipelineAction('dismiss', { ...item, commit: OTHER_COMMIT }).allowed, false, label);
  }
  for (const [label, renderer] of cardRenderers) {
    const actions = decode(renderer.cardActionsHtml(item));
    const button = actions.match(/<button[^>]*data-rp-partial-action="dismiss"[^>]*>/)?.[0];
    assert.ok(button, label);
    assert.doesNotMatch(button, / disabled/, label);
    assert.ok(button.includes(`rpPipelineDismissFailed('${item.id}')`), label);
  }
});

// ---------------------------------------------------------------------------
// Fixtures — the shape /queue/all sends the page
// ---------------------------------------------------------------------------

const COMMIT = 'b6744cc385a9b5080f1cc7ae801faed92048c4a9';
const OTHER_COMMIT = '3f1c8a55d0be94c2a77f6120e35ad4b8c9e07146';
const REMAINDER = 'All four prompt-queue call sites now read the shared resolver and the focused suite passes. Two callers in the scheduler still build their own options, and the migration note is unwritten.';

// #7551 as the feed carries it: the settlement writer's evidence envelope under
// terminalReason, flat commit columns beside it, and the agent's own grade.
function landedAgentPartial(overrides = {}) {
  return {
    id: 12176,
    queueRowId: 12176,
    renderKey: 'queue:12176',
    project: 'orbit',
    projectName: 'Orbit',
    promptNumber: '7551',
    status: 'partial',
    verdict: 'partial',
    reportStatus: 'Partial',
    reportSummary: REMAINDER,
    runCommitHash: COMMIT,
    integratedCommitHash: COMMIT,
    commitVerifiedHash: COMMIT,
    commit: COMMIT,
    canonicalCommitReachable: true,
    originCommitReachable: true,
    integrationPushState: 'integrated-awaiting-push',
    pushConfirmedAt: '2026-09-16T09:00:00Z',
    terminalReason: {
      state: 'PARTIAL',
      evidence: {
        commit: COMMIT,
        shortHash: COMMIT.slice(0, 8),
        source: 'queue-all',
        remoteConfirmed: true,
        remoteRef: 'refs/remotes/origin/master',
        agentReportedSettlementVerdict: 'partial',
        agentReportStatus: 'Partial',
        publish: {
          state: 'SHIPPED',
          commit: COMMIT,
          upstream: { ref: 'refs/remotes/origin/master', containsCommit: true },
          authoritativePublication: { verdict: 'shipped', confirmed: true },
        },
      },
    },
    outcomeResolution: { evidence: reader.completionVerdictForRow({ reportStatus: 'Partial', integratedCommitHash: COMMIT, pushConfirmedAt: '2026-09-16T09:00:00Z' }).evidence },
    ...overrides,
  };
}

// `/queue/all` ships the outcome it computed for every row as
// `outcomeResolution` (verified on all 16 live rows, 2026-09-16), so an item
// "exactly as the page receives it" carries it. Wrapping the fixtures in this
// keeps the 404 surface honest: it is fed the same payload the page is.
function asFeedShips(row) {
  return { ...row, outcomeResolution: { evidence: reader.completionVerdictForRow(row).evidence } };
}

// A published partial that is NOT agent-reported: the commit is on the main
// branch and nothing in the record says the agent called its own run incomplete.
const publishedNotAgentPartial = asFeedShips({
  id: 12177,
  queueRowId: 12177,
  renderKey: 'queue:12177',
  project: 'orbit',
  projectName: 'Orbit',
  promptNumber: '7552',
  status: 'partial',
  verdict: 'partial',
  runCommitHash: COMMIT,
  integratedCommitHash: COMMIT,
  commitVerifiedHash: COMMIT,
  commit: COMMIT,
  canonicalCommitReachable: true,
  originCommitReachable: true,
  integrationPushState: 'pushed',
  pushConfirmedAt: '2026-09-16T09:00:00Z',
  terminalReason: { state: 'PARTIAL', evidence: { commit: COMMIT, source: 'queue-all' } },
});

// A partial row with no commit anywhere. Retry is the right action for this one
// and must stay available.
const commitlessPartial = asFeedShips({
  id: 12178,
  queueRowId: 12178,
  renderKey: 'queue:12178',
  project: 'orbit',
  projectName: 'Orbit',
  promptNumber: '7553',
  status: 'partial',
  verdict: 'partial',
  reportStatus: 'Partial',
  reportSummary: 'No committable change was produced before the run stopped.',
  terminalReason: { state: 'WORK_NOT_COMMITTED', headline: 'The work was not committed for this prompt.' },
});

// The shape the card's own commit badge reads (pipeline.js: `commit` is
// queue-all-builder's `commit_verified_hash || reported_commit_hash`). The
// completion reader does not read this key, so before #7572 the page rendered
// "didn't produce any work" directly beneath that badge.
const badgeOnlyCommit = asFeedShips({
  id: 12179,
  queueRowId: 12179,
  renderKey: 'queue:12179',
  project: 'orbit',
  projectName: 'Orbit',
  promptNumber: '7554',
  status: 'partial',
  verdict: 'partial',
  commit: OTHER_COMMIT,
  terminalReason: { state: 'PARTIAL' },
});

const COMMIT_BEARING = [
  ['landed agent partial (#7551)', landedAgentPartial()],
  ['published partial with no agent Partial', publishedNotAgentPartial],
  ['commit badge only', badgeOnlyCommit],
];

const ALL_FIXTURES = [
  ['landed agent partial (#7551)', landedAgentPartial()],
  ['published partial with no agent Partial', publishedNotAgentPartial],
  ['commitless partial', commitlessPartial],
  ['commit badge only', badgeOnlyCommit],
];

// ---------------------------------------------------------------------------
// The fixture is the shape the authority itself names
// ---------------------------------------------------------------------------

test('#7572 the landed-partial fixture is what the completion reader calls verified_remote_integration_agent_partial', () => {
  for (const [label, item] of [['#7551', landedAgentPartial()]]) {
    const resolution = reader.completionVerdictForRow(item);
    assert.equal(resolution.resolution.authority, 'verified_remote_integration_agent_partial', label);
    assert.equal(resolution.verdict, 'partial', label);
    assert.equal(resolution.evidence.agentReportedPartial, true, label);
    assert.equal(resolution.evidence.originReachable, true, label);
    assert.equal(resolution.evidence.runCommit, COMMIT, label);
    assert.equal(resolution.evidence.integratedCommit, COMMIT, label);
    assert.equal(resolution.evidence.hasSavedWork, true, label);
  }
  const notAgent = reader.completionVerdictForRow(publishedNotAgentPartial);
  assert.equal(notAgent.evidence.agentReportedPartial, false,
    'a published partial with no agent report of Partial must not claim one');
  assert.equal(notAgent.evidence.originReachable, true,
    'the contrast fixture must still be a published row or it tests the wrong branch');
});

// ---------------------------------------------------------------------------
// The decision, on every surface
// ---------------------------------------------------------------------------

test('#7572 a landed agent partial reads published-agent-partial with View Log and no Retry', () => {
  for (const [label, surface] of SURFACES) {
    const item = landedAgentPartial();
    const outcome = surface.partialOutcome(item);
    assert.equal(outcome.situation, 'published-agent-partial', label);
    assert.equal(outcome.primaryAction, 'view-log', label);
    assert.equal(outcome.primaryLabel, 'View Log', label);
    assert.deepEqual([...outcome.actionOrder], ['view-log', 'dismiss'], label);
    assert.ok(!outcome.actionOrder.includes('retry'), `${label}: Retry must not be offered for this row`);
    assert.ok(!/follow/i.test(JSON.stringify(outcome)),
      `${label}: planning the remaining work is the operator's, not a card action`);
    // The gate has to agree with the order: the branch that cannot offer Retry
    // must also refuse it if another caller reaches for it.
    const retry = surface.evaluatePipelineAction('retry', item);
    assert.equal(retry.allowed, false, `${label}: retry must be blocked`);
    assert.match(retry.disabledReason, /already saved/i, label);
  }
});

test('a stale publication envelope cannot replace the stored remote confirmation', () => {
  const unstamped = landedAgentPartial({ pushConfirmedAt: null });
  for (const [label, surface] of SURFACES) {
    assert.equal(surface.partialEvidence(unstamped).originReachable, false, label);
    assert.equal(surface.partialOutcome(unstamped).situation, 'awaiting-remote', label);
  }
});

test('#7572 the page reads the same outcome evidence the feed sends', () => {
  const keys = [
    'runCommit', 'integratedCommit', 'pushState', 'canonicalReachable', 'originReachable',
    'verifiedRemoteIntegration', 'hasSavedWork', 'needsSeparateDependencies', 'agentReportedPartial',
  ];
  for (const [label, item] of ALL_FIXTURES) {
    const fromFeed = feed.partialEvidence(item);
    for (const [surfaceLabel, surface] of [['page (reader loaded)', page], ['page (reader 404)', pageWithoutReader]]) {
      const fromPage = surface.partialEvidence(item);
      for (const key of keys) {
        assert.deepEqual(fromPage[key], fromFeed[key], `${label} / ${key} / ${surfaceLabel}`);
      }
    }
    // Wherever the reader can answer, its answer is the one that ships. The
    // row-local half may only add facts the reader never consulted — a bare
    // `commit`, `commitDisplay.hash`, `reportedCommitHash` — which is exactly
    // what keeps a drawn commit badge from sitting above a sentence denying any
    // work. A falsy reader value is silence, not proof of absence.
    const readerEvidence = reader.completionVerdictForRow(item).evidence;
    for (const key of keys) {
      const canonical = readerEvidence[key];
      if (canonical === undefined || canonical === null || canonical === false) continue;
      assert.deepEqual(fromFeed[key], canonical, `${label}: the reader's ${key} must win in the feed`);
    }
  }
});

// ---------------------------------------------------------------------------
// The rendered card
// ---------------------------------------------------------------------------

test('#7572 no commit-bearing partial renders "This job didn\'t produce any work." on any surface', () => {
  for (const [label, renderer] of cardRenderers) {
    for (const [rowLabel, item] of COMMIT_BEARING) {
      const guidance = decode(renderer.cardGuidanceHtml(item));
      const actions = decode(renderer.cardActionsHtml(item));
      assert.notEqual(guidance, '', `${label} / ${rowLabel}: a commit-bearing row has guidance`);
      assert.doesNotMatch(guidance, /didn't produce any work/, `${label} / ${rowLabel}`);
      assert.doesNotMatch(actions, /data-rp-partial-situation="no-work"/, `${label} / ${rowLabel}`);
    }
  }
  // ...and the policy itself never resolves a saved-work row to the final branch.
  for (const [surfaceLabel, surface] of SURFACES) {
    for (const [rowLabel, item] of COMMIT_BEARING) {
      const evidence = surface.partialEvidence(item);
      const outcome = surface.partialOutcome(item);
      assert.equal(evidence.hasSavedWork, true, `${surfaceLabel} / ${rowLabel}: the row carries a commit`);
      assert.notEqual(outcome.situation, 'no-work', `${surfaceLabel} / ${rowLabel}`);
    }
  }
});

test('#7572 the History card shows the landed-partial sentence, View Log primary, and no Retry button', () => {
  for (const [label, renderer] of cardRenderers) {
    const item = landedAgentPartial();
    const guidance = decode(renderer.cardGuidanceHtml(item));
    const actions = decode(renderer.cardActionsHtml(item));
    assert.match(guidance, /This work landed on the main branch, but the agent reported its run incomplete\./, label);
    assert.match(guidance, /What the agent says remains: /, label);
    assert.match(guidance, new RegExp(REMAINDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60)), label);
    assert.doesNotMatch(guidance, /finished/i, `${label}: the agent called this run incomplete`);
    assert.doesNotMatch(guidance, /labelled cautiously/i, `${label}: Partial is the agent's grade, not a cautious label`);
    assert.doesNotMatch(guidance, /produce any work/i, label);
    assert.match(actions, /data-rp-partial-situation="published-agent-partial"/, label);
    assert.match(actions, /data-rp-partial-action="view-log" data-rp-partial-primary="true"/, label);
    assert.doesNotMatch(actions, /data-rp-partial-action="retry"/, label);
    assert.doesNotMatch(actions, /rpPipelineRetryFailedPrompt/, `${label}: no Retry handler may be rendered at all`);
    assert.equal((actions.match(/data-rp-partial-action="[^"]+"/g) || []).length, 2, label);
  }
});

test('#7572 a published partial the agent did not report partial still reads finished-saved', () => {
  for (const [label, surface] of SURFACES) {
    const outcome = surface.partialOutcome(publishedNotAgentPartial);
    assert.equal(outcome.situation, 'finished-saved', label);
    assert.equal(outcome.primaryAction, 'dismiss', label);
  }
  for (const [label, renderer] of cardRenderers) {
    const guidance = decode(renderer.cardGuidanceHtml(publishedNotAgentPartial));
    assert.match(guidance, /landed on the main branch/i, label);
    assert.doesNotMatch(guidance, /agent reported its run incomplete/i, label);
  }
});

test('#7572 a commitless partial still offers Retry', () => {
  for (const [label, surface] of SURFACES) {
    const outcome = surface.partialOutcome(commitlessPartial);
    assert.equal(outcome.situation, 'no-work', label);
    assert.equal(outcome.primaryAction, 'retry', label);
    assert.ok(outcome.actionOrder.includes('retry'), label);
    assert.equal(surface.evaluatePipelineAction('retry', commitlessPartial).allowed, true, label);
  }
  for (const [label, renderer] of cardRenderers) {
    const actions = decode(renderer.cardActionsHtml(commitlessPartial));
    assert.match(actions, /data-rp-partial-action="retry" data-rp-partial-primary="true"/, label);
  }
});

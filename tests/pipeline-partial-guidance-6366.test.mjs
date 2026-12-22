import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const policy = require('../src/modules/pipeline-action-policy.cjs');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

const partialRendererStart = pipelineSource.indexOf('function _rpPartialActionButtonsHtml');
const partialRendererEnd = pipelineSource.indexOf('function _rpCardHtml', partialRendererStart);
const partialRendererSource = pipelineSource.slice(partialRendererStart, partialRendererEnd);
const rendererContext = vm.createContext({
  OrbitPipelineActionPolicy: policy,
  esc: (value) => String(value ?? ''),
  escJsAttr: (value) => String(value ?? ''),
  _rpActionPolicy: policy.evaluatePipelineAction,
  _rpViewLogQueueRowArg: (item) => Number(item.queueRowId),
});
vm.runInContext(`${partialRendererSource}\nthis.renderPartialActions = _rpPartialActionButtonsHtml;`, rendererContext);

const commit = 'f4ceb0733f4ceb0733f4ceb0733f4ceb0733f4ce';
const otherCommit = '6339633963396339633963396339633963396339';

const base = {
  id: 10589,
  queueRowId: 10589,
  renderKey: 'queue:10589',
  project: 'orbit',
  promptNumber: '6366',
  status: 'partial',
  verdict: 'partial',
};

const fixtures = [
  {
    name: '#6359 finished and remotely saved despite cautious headline',
    item: {
      ...base,
      runCommitHash: commit,
      integratedCommitHash: commit,
      integrationPushState: 'pushed',
      pushConfirmedAt: '2026-08-14T20:00:00Z',
      canonicalCommitReachable: true,
      originCommitReachable: true,
      terminalReason: { headline: 'Remote status unavailable — Shipped claim awaiting verification' },
    },
    situation: 'finished-saved',
    sentence: 'This work landed on the main branch.',
    primaryAction: 'dismiss',
    primaryLabel: 'Dismiss',
    actionOrder: ['dismiss', 'view-log'],
    disabled: [],
  },
  {
    name: 'saved locally and awaiting remote delivery',
    item: {
      ...base,
      runCommitHash: commit,
      integratedCommitHash: commit,
      integrationPushState: 'integrated-awaiting-push',
      canonicalCommitReachable: true,
      originCommitReachable: false,
    },
    situation: 'awaiting-remote',
    sentence: "The work is done and saved on this machine, but hasn't been sent to the remote yet.",
    primaryAction: 'push',
    primaryLabel: 'Open Git page',
    actionOrder: ['push', 'retry', 'view-log', 'dismiss'],
    disabled: [['retry', 'This work is already saved - retrying would run it again.']],
  },
  {
    name: 'saved on the run and awaiting addition to the main project',
    item: {
      ...base,
      runCommitHash: otherCommit,
      commitVerifiedHash: otherCommit,
      integratedCommitHash: null,
      integrationPushState: null,
      canonicalCommitReachable: false,
      originCommitReachable: false,
      integrationProjectAvailable: true,
      hasIntegrationOwnership: true,
    },
    situation: 'awaiting-main-project',
    sentence: "The work was written but hasn't been added to the main project yet.",
    primaryAction: 'integrate',
    primaryLabel: 'Add to main project',
    actionOrder: ['integrate', 'retry', 'view-log', 'dismiss'],
    disabled: [['retry', 'This work is already saved - retrying would run it again.']],
  },
  {
    name: 'dependency incompatibility stopped before shared work changed',
    item: {
      ...base,
      terminalReason: {
        state: 'DEPENDENCY_INCOMPATIBLE',
        headline: 'Dependency compatibility stopped this run',
        evidence: { dependencyIsolationRequired: true },
      },
    },
    situation: 'needs-separate-dependencies',
    sentence: "This job needed its own copies of the project's dependencies, so it stopped before changing anything shared.",
    primaryAction: 'retry',
    primaryLabel: 'Retry separately',
    actionOrder: ['retry', 'view-log', 'dismiss'],
    disabled: [],
  },
  {
    name: 'no work produced',
    item: { ...base, terminalReason: { state: 'WORK_NOT_COMMITTED' } },
    situation: 'no-work',
    sentence: "This job didn't produce any work.",
    primaryAction: 'retry',
    primaryLabel: 'Retry',
    actionOrder: ['retry', 'view-log', 'dismiss'],
    disabled: [],
  },
  // #7572 — the landed agent partial. This is the row the History cards
  // mislabelled "This job didn't produce any work." with Retry primary, directly
  // above the commit hash and this same summary. Both readings the older
  // branches produce are wrong here: the commit is on the remote (so not
  // 'no-work', and not 'awaiting-remote'), and the agent graded its own run
  // incomplete (so not 'finished-saved' either).
  {
    name: '#7572 landed agent partial: commit on the main branch, agent reported its own run incomplete',
    item: {
      ...base,
      runCommitHash: commit,
      integratedCommitHash: commit,
      commitVerifiedHash: commit,
      integrationPushState: 'pushed',
      pushConfirmedAt: '2026-08-14T20:00:00Z',
      canonicalCommitReachable: true,
      originCommitReachable: true,
      reportStatus: 'Partial',
      reportSummary: 'Added the compatibility alias and wired it through routing plus focused tests that pass. The old alias table still needs an entry, and the canary check was left unstarted.',
    },
    situation: 'published-agent-partial',
    sentence: 'This work landed on the main branch, but the agent reported its run incomplete. What the agent says remains: Added the compatibility alias and wired it through routing plus focused tests that pass. The old alias table still needs an entry, and the canary check was left unstarted.',
    primaryAction: 'view-log',
    primaryLabel: 'View Log',
    actionOrder: ['view-log', 'dismiss'],
    disabled: [],
  },
];

test('partial evidence fixtures keep the exact sentence and primary action paired', () => {
  for (const fixture of fixtures) {
    const outcome = policy.partialOutcome(fixture.item);
    const html = rendererContext.renderPartialActions(fixture.item);
    assert.equal(outcome.situation, fixture.situation, fixture.name);
    assert.equal(outcome.sentence, fixture.sentence, fixture.name);
    assert.equal(outcome.primaryAction, fixture.primaryAction, fixture.name);
    assert.equal(outcome.primaryLabel, fixture.primaryLabel, fixture.name);
    assert.deepEqual([...outcome.actionOrder], fixture.actionOrder, fixture.name);
    assert.ok(outcome.actionOrder.length > 0, `${fixture.name} must offer an action`);
    assert.equal((html.match(/data-rp-partial-action="[^"]+"/g) || []).length, fixture.actionOrder.length, fixture.name);
    assert.equal((html.match(/data-rp-partial-primary="true"/g) || []).length, 1, fixture.name);
    assert.match(html, new RegExp(`data-rp-partial-action="${fixture.primaryAction}" data-rp-partial-primary="true"`), fixture.name);
  }
});

test('#6359 evidence disables Retry even though the recorded headline was cautious', () => {
  const fixture = fixtures[0];
  assert.deepEqual(policy.evaluatePipelineAction('retry', fixture.item), {
    allowed: false,
    disabledReason: 'This work is already saved - retrying would run it again.',
    confirmationRequired: false,
  });
  assert.equal(policy.partialOutcome(fixture.item).primaryAction, 'dismiss');
});

test('each partial fixture exposes only the expected disabled actions and reasons', () => {
  for (const fixture of fixtures) {
    const outcome = policy.partialOutcome(fixture.item);
    const html = rendererContext.renderPartialActions(fixture.item);
    const disabled = outcome.actionOrder
      .map((action) => [action, policy.evaluatePipelineAction(action, fixture.item)])
      .filter(([, result]) => !result.allowed)
      .map(([action, result]) => [action, result.disabledReason]);
    assert.deepEqual(disabled, fixture.disabled, fixture.name);
    for (const [action, reason] of fixture.disabled) {
      assert.match(html, new RegExp(`data-rp-partial-action="${action}"[^>]* disabled`), fixture.name);
      assert.ok(html.includes(reason), `${fixture.name}: ${reason}`);
    }
  }
});

// #7572 — Retry re-dispatches the entire original prompt over work that already
// landed. For a landed agent partial that is the one action that must never be
// offered, so this checks the rendered card, not only the policy object.
test('#7572 a landed agent partial offers no Retry button and leads with View Log', () => {
  const fixture = fixtures[fixtures.length - 1];
  const outcome = policy.partialOutcome(fixture.item);
  const html = rendererContext.renderPartialActions(fixture.item);
  assert.equal(outcome.situation, 'published-agent-partial');
  assert.ok(!outcome.actionOrder.includes('retry'), 'retry must not be in actionOrder');
  assert.ok(!/data-rp-partial-action="retry"/.test(html), 'the card must not render a Retry button');
  assert.doesNotMatch(html, /rpPipelineRetryFailedPrompt/, 'no retry handler may be wired');
  assert.equal((html.match(/data-rp-partial-action="[^"]+"/g) || []).length, 2);
  assert.match(html, /data-rp-partial-action="view-log" data-rp-partial-primary="true"/);
  assert.match(html, /data-rp-partial-situation="published-agent-partial"/);
});

test('situation 5 keeps Retry enabled, primary, and explicit', () => {
  const fixture = fixtures[4];
  const outcome = policy.partialOutcome(fixture.item);
  assert.equal(policy.evaluatePipelineAction('retry', fixture.item).allowed, true);
  assert.equal(outcome.primaryAction, 'retry');
  assert.equal(outcome.primaryLabel, 'Retry');
});

test('partial copy contains no internal implementation vocabulary', () => {
  const forbidden = /\b(?:integrated|canonical|reachability|verdict|run branch|node_modules)\b/i;
  for (const fixture of fixtures) {
    const outcome = policy.partialOutcome(fixture.item);
    const html = rendererContext.renderPartialActions(fixture.item);
    const visibleButtonCopy = html.replace(/<[^>]+>/g, ' ');
    const tooltipCopy = [...html.matchAll(/title="([^"]*)"/g)].map(match => match[1]).join(' ');
    assert.doesNotMatch(`${outcome.sentence} ${outcome.primaryLabel} ${visibleButtonCopy} ${tooltipCopy}`, forbidden, fixture.name);
  }
});

test('partial action rendering is inert until a button is clicked', () => {
  const start = pipelineSource.indexOf('function _rpPartialActionButtonsHtml');
  const end = pipelineSource.indexOf('function _rpCardHtml', start);
  assert.ok(start >= 0 && end > start, 'partial action renderer must exist');
  const renderer = pipelineSource.slice(start, end);
  const inertHandlerStrings = [
    'dismiss: `rpPipelineDismissFailed(',
    'integrate: `rpPipelineIntegratePendingWork(',
    'push: `rpPipelineOpenGitPage(',
    'retry: `rpPipelineRetryFailedPrompt(',
  ];
  for (const handler of inertHandlerStrings) assert.ok(renderer.includes(handler), handler);
  assert.match(renderer, /disabled \?[^:]+: `onclick="event\.stopPropagation\(\);\$\{handlers\[action\]\}"`/);
});

test('queue projection carries the row evidence required by partial presentation', () => {
  const builderSource = fs.readFileSync(path.join(root, 'src/queue-all-builder.js'), 'utf8');
  for (const mapping of [
    /runCommitHash:\s*row\.run_commit_hash/,
    /integratedCommitHash:\s*row\.integrated_commit_hash/,
    /integrationPushState:\s*row\.integration_push_state/,
    /pushConfirmedAt:\s*row\.push_confirmed_at/,
  ]) assert.match(builderSource, mapping);
});

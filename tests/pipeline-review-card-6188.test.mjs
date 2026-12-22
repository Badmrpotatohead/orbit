import actionPolicy from '../src/modules/pipeline-action-policy.cjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

import { completionReportIntegrity } from '../src/completion-report-integrity.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { promptReviewTierForComplexity } from '../src/prompt-review-flow.js';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function sourceSlice(startMarker, endMarker) {
  const start = pipeline.indexOf(startMarker);
  const end = pipeline.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return pipeline.slice(start, end);
}

function queueItem(promptReview) {
  const row = {
    id: 579,
    project: 'store',
    prompt_number: 103,
    content: '[Store] Prompt #103 — fixture\ncomplexity: high',
    status: 'pending_approval',
  };
  const result = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { store: { display_name: 'Store' } }, promptReview },
    nowMs: Date.parse('2026-08-10T12:00:00.000Z'),
  });
  return JSON.parse(result.body).items[0];
}

function reviewRenderer() {
  const context = {
    _rpReviewDecisionIsInteractive: item => ['pending_approval', 'pending_review'].includes(item?.status)
      && !item?.reviewAck
      && !item?.reviewSkipped,
    _rpHasCompletedApolloReview: item => item.reviewComplete === true,
    _rpSetPromptReviewRetryState() {},
    _rpLoadApolloReview: () => null,
    _rpApolloReviewInFlight: new Set(),
    _rpGetApolloReviewError: () => '',
    _rpApolloReviewErrorTimes: new Map(),
    _rpSetApolloReviewError() {},
    _rpReconcileInFlight: new Set(),
    _rpActionPolicy: actionPolicy.evaluatePipelineAction,
    _rpGetPromptReviewRetryState: () => null,
    _rpApolloReviewIsOpen: () => false,
    // #7234 — Deep Review reads the operator's own configured reviewer from
    // global settings, independent of the per-item Apollo provider label.
    state: { settings: { deepReview: { runnerId: 'anthropic-api' } } },
    esc: value => String(value),
    escJsAttr: value => String(value),
    marked: { parse: value => String(value) },
  };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function rpApolloReviewHtml', 'async function rpReviewWithApollo'), context);
  return { rpApolloReviewHtml: context.rpApolloReviewHtml, rpDeepReviewButtonHtml: context._rpDeepReviewButtonHtml };
}

test('#6188 queue cards consume the single tier mapper and resolved review metadata', () => {
  assert.equal(promptReviewTierForComplexity('ludicrous'), 'ludicrous');
  assert.equal(promptReviewTierForComplexity('medium'), 'medium');
  const luna = queueItem({ enabled: true, modes: { high: 'auto' }, model: 'gpt-5.6-luna', provider: 'openai', providerLabel: 'OpenAI' });
  assert.deepEqual([luna.promptReviewTier, luna.promptReviewMode, luna.promptReviewModel, luna.promptReviewProviderLabel], ['high', 'auto', 'gpt-5.6-luna', 'OpenAI']);
  const changed = queueItem({ enabled: true, modes: { high: 'manual' }, model: 'gemini-review-next', provider: 'google', providerLabel: 'Google' });
  assert.deepEqual([changed.promptReviewMode, changed.promptReviewModel, changed.promptReviewProviderLabel], ['manual', 'gemini-review-next', 'Google']);
});

test('#6188 high-tier auto, manual, and skip modes render their distinct states', () => {
  const { rpApolloReviewHtml } = reviewRenderer();
  const base = { complexity: 'high', queueRowId: 579, id: 'queued-store-579', status: 'pending_approval' };
  const automatic = rpApolloReviewHtml({ ...base, promptReviewMode: 'auto', promptReviewProviderLabel: 'OpenAI' });
  assert.match(automatic, /reviewing this prompt automatically/i);
  assert.doesNotMatch(automatic, /recommends a manual review/i);
  assert.equal(rpApolloReviewHtml({ ...base, promptReviewMode: 'auto', reviewComplete: true }), '');
  assert.equal(rpApolloReviewHtml({ ...base, promptReviewMode: 'skip' }), '');
  assert.equal(rpApolloReviewHtml({ ...base, status: 'pending', promptReviewMode: 'manual' }), '');

  const manualOpenAi = rpApolloReviewHtml({ ...base, promptReviewMode: 'manual', promptReviewProviderLabel: 'OpenAI' });
  assert.match(manualOpenAi, /recommends a manual review/i);
  assert.match(manualOpenAi, /rp-deep-review-btn-/, 'Deep Review is part of the review card');
});

// #7234 — Deep Review must stay discoverable at every complexity and every
// Apollo mode/verdict/acknowledgement state; it is a decoupled, user-initiated
// action, not a section of the Apollo block.
test('#7234 Deep Review action renders independent of complexity and Apollo state', () => {
  const { rpDeepReviewButtonHtml } = reviewRenderer();
  for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
    for (const extra of [{}, { reviewAck: 1 }, { reviewSkipped: 1 }, { promptReviewMode: 'auto' }, { promptReviewMode: 'skip' }, { reviewVerdict: 'REVIEW_UNAVAILABLE' }]) {
      const html = rpDeepReviewButtonHtml({ complexity, queueRowId: 579, status: 'pending_approval', ...extra });
      assert.match(html, /id="rp-deep-review-btn-579"/, `Deep Review button renders for complexity=${complexity}, ${JSON.stringify(extra)}`);
      assert.doesNotMatch(html, /disabled/, 'lifecycle/mode state must not disable the entry point');
    }
  }
  assert.equal(rpDeepReviewButtonHtml({ complexity: 'high', status: 'pending_approval' }), '', 'no queueRowId means nothing to act on');
});

test('#6188 resolution evidence is gated by #6178 report production', () => {
  const neverRunIntegrity = completionReportIntegrity({ status: 'pending_approval' });
  const completedRunIntegrity = completionReportIntegrity({ status: 'partial', report_seen_at: '2026-08-10T12:00:00.000Z', report_status: 'Partial' });
  assert.equal(neverRunIntegrity.reportProduced, false);
  assert.equal(completedRunIntegrity.reportProduced, true);

  const context = {
    _rpNeedsReviewResolution: () => true,
    _rpResolutionEvidence: () => ({ commits: [], reportedStatus: 'Partial', reportedCommit: '', verifiedCommit: '' }),
    _rpHasGitVerifiedShipEvidence: () => false,
    _rpActionPolicy: () => ({ allowed: true, disabledReason: '' }),
    esc: value => String(value),
    escJsAttr: value => String(value),
  };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpNeedsReviewResolutionHtml', 'function _rpQueuePositionForItem'), context);
  assert.equal(context._rpNeedsReviewResolutionHtml({ queueRowId: 579, status: 'evidence_incomplete', reportIntegrity: neverRunIntegrity }), '');
  const rendered = context._rpNeedsReviewResolutionHtml({ queueRowId: 580, id: 'done-store-q580', status: 'evidence_incomplete', reportIntegrity: completedRunIntegrity });
  assert.match(rendered, /Resolution evidence/);
  assert.match(rendered, /Mark shipped/);
});

test('#6188 pipeline UI contains no retired provider name or duplicate tier mapping', () => {
  assert.doesNotMatch(pipeline, /DeepSeek/);
  const builder = readFileSync(new URL('../src/queue-all-builder.js', import.meta.url), 'utf8');
  assert.match(builder, /promptReviewTierForComplexity\(promptComplexity\)/);
  assert.doesNotMatch(builder, /\{\s*high:\s*['"]high['"].*ludicrous/s);
});

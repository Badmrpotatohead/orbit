import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import {
  reviewApplicationConflictMessage,
  staleReviewApplication,
} from '../src/routes/queue.js';
import { promptContentHash } from '../src/prompt-review-revision.js';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function sourceSlice(startMarker, endMarker) {
  const start = pipeline.indexOf(startMarker);
  const end = pipeline.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return pipeline.slice(start, end);
}

test('#6419 acknowledged row 699 renders the compact state with its review reachable', () => {
  const context = {
    esc: value => String(value),
    marked: { parse: value => `<p>${String(value)}</p>` },
  };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpAcknowledgedReviewText', '// Prompt #5961 introduced'), context);

  const html = context._rpAcknowledgedReviewHtml({
    queueRowId: 699,
    project: 'store',
    promptNumber: 135,
    reviewAck: 1,
    reviewSkipped: 0,
    reviewText: 'Six HIGH_RISK findings remain available.',
  });

  assert.match(html, /data-review-acknowledged="true"/);
  assert.match(html, /Review acknowledged/);
  assert.match(html, /View review/);
  assert.match(html, /Six HIGH_RISK findings remain available/);
  assert.doesNotMatch(html, /rpApplyReview|rpSkipReview|Copy Review|Run original/);
});

test('#7058 acknowledged fused Apollo reviews render structured, read-only findings', () => {
  const context = {
    esc: value => String(value),
    escJsAttr: value => String(value),
    marked: { parse: value => `<p>${String(value)}</p>` },
    window: { state: { settings: { promptReview: { model: 'Apollo' } } } },
    _rpComplexityBumpConfirmed: new Map(),
    _rpComplexityBumpInFlight: new Set(),
    _rpApolloRubricIsOpen: () => false,
  };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpParseFusedReview', '// Prompt #5961 introduced'), context);
  vm.runInContext(sourceSlice('var _RP_RUBRIC_KEYS', '// Resolve a fused review'), context);

  const reviewText = JSON.stringify({
    verdict: 'NEEDS_FIX',
    findings: [
      { severity: 'OPTIONAL', message: 'Nice to have.' },
      'Plain text finding.',
      { severity: 'BLOCKER', description: 'Must be resolved first.' },
      { severity: 'IMPORTANT', message: 'Address before shipping.' },
    ],
    rubricChecks: { TASK_CLEAR: 'Clear enough.' },
    reviewAttribution: 'Apollo',
    patches: [{ operation: 'replace_text' }, { operation: 'append_text' }],
  });
  const html = context._rpAcknowledgedReviewHtml({
    queueRowId: 7058,
    reviewAck: 1,
    reviewText,
  });

  assert.match(html, /data-review-acknowledged-structured="true"/);
  assert.match(html, /NEEDS_FIX/);
  assert.match(html, /4 findings/);
  assert.match(html, /\[BLOCKER\][\s\S]*\[IMPORTANT\][\s\S]*Nice to have/);
  assert.match(html, /Rubric checks/);
  assert.match(html, /2 suggested patches/);
  assert.match(html, /max-height:420px;overflow:auto/);
  assert.doesNotMatch(html, /\{&quot;verdict|rpApplyReview|rpSkipReview|rpBumpReviewComplexity/);
  assert.doesNotMatch(html, /<button/);
});

test('#7058 shared findings helper preserves the interactive renderer output', () => {
  const context = { esc: value => String(value) };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpParseFusedReview', '// Mirrors src/apollo-review-decisions.js'), context);
  const findings = [
    { severity: 'BLOCKER', message: 'Must be resolved first.' },
    'Plain text finding.',
    { severity: 'OPTIONAL', description: 'Nice to have.' },
  ];
  const previousInteractiveHtml = `<ul style="margin:0 0 8px 0;padding-left:16px">${findings.map(function(f){return '<li style="font-size:11px;color:rgba(var(--md-on-surface),0.75);margin-bottom:3px;line-height:1.4">'+(typeof f==='string'?String(f):('<span style="font-weight:700;margin-right:4px;color:'+((f.severity==='BLOCKER'||f.severity==='IMPORTANT')?'var(--rp-state-failed)':'rgba(var(--md-on-surface-variant),0.7)')+'">['+String(f.severity||'OPTIONAL')+']</span> '+String(f.message || f.description || '')))+'</li>';}).join('')}</ul>`;

  assert.equal(context._rpReviewFindingsListHtml(findings), previousInteractiveHtml);
});

test('#6419 optimistic review action changes acknowledgement before the request settles', () => {
  const context = { _rpDeepClone: value => structuredClone(value) };
  vm.createContext(context);
  vm.runInContext(sourceSlice('function _rpOptimisticPostActionItem', 'function _rpApplyOptimisticToList'), context);

  const optimistic = context._rpOptimisticPostActionItem({
    queueRowId: 699,
    status: 'pending_approval',
    statusLabel: 'Launchpad',
    reviewAck: 0,
    reviewSkipped: 0,
    reviewVerdict: 'HIGH_RISK',
  }, 'reviewAck');

  assert.equal(optimistic.reviewAck, true);
  assert.equal(optimistic.reviewSkipped, 0);
  assert.equal(optimistic.reviewStatus, 'acknowledged');
  assert.equal(optimistic.status, 'pending_approval');
  assert.equal(optimistic.statusLabel, 'Launchpad');
  assert.equal(optimistic.reconcileStatus, 'done');
  assert.equal(optimistic.reviewVerdict, 'HIGH_RISK');

  const applyBody = sourceSlice('async function rpApplyReview', 'async function rpSkipReview');
  assert.ok(
    applyBody.indexOf("applyOptimisticAction(queueRowId, 'reviewAck')") < applyBody.indexOf('await fetch(url'),
    'the reducer-owned optimistic transition must happen before fetch',
  );
  assert.doesNotMatch(applyBody, /rpPipelineRefresh\(/);
});

test('#6419 server rejection rolls the optimistic card back and surfaces its reason', async () => {
  const events = [];
  const context = {
    AbortController: undefined,
    _rpFusedReviewData: new Map([['699', { patches: [{ operation: 'replace_text' }] }]]),
    document: {
      getElementById: () => null,
      querySelectorAll: () => [],
    },
    applyOptimisticAction() {
      events.push('optimistic');
      return { key: 'queue:699', actionType: 'reviewAck' };
    },
    async fetch() {
      events.push('fetch');
      return {
        ok: false,
        async json() {
          return { error: 'This prompt changed after this review was created. Review it again before applying.' };
        },
      };
    },
    _rpRollbackOptimisticAction() { events.push('rollback'); },
    showToast(message, type) { events.push(`toast:${type}:${message}`); },
    _rpCompleteOptimisticAction() { events.push('complete'); },
    _rpPipelineInteractionRenderHold: { release() {} },
    console,
  };
  vm.createContext(context);
  vm.runInContext(sourceSlice('async function rpApplyReview', 'async function rpSkipReview'), context);

  await context.rpApplyReview(699, 'approve-only');

  assert.deepEqual(events, [
    'optimistic',
    'fetch',
    'rollback',
    'toast:error:This prompt changed after this review was created. Review it again before applying.',
  ]);
});

test('#6419 stale-review guard distinguishes already applied from prompt changed', () => {
  const reviewedContent = '[Store] Prompt #135 — reviewed source';
  const changedContent = `${reviewedContent}\nOperator edit.`;
  const review_text = JSON.stringify({ reviewedContentHash: promptContentHash(reviewedContent) });
  const alreadyApplied = staleReviewApplication({ content: changedContent, review_text, review_ack: 1 });
  const promptChanged = staleReviewApplication({ content: changedContent, review_text, review_ack: 0 });

  assert.equal(alreadyApplied.cause, 'already_applied');
  assert.equal(promptChanged.cause, 'prompt_changed');
  assert.equal(
    reviewApplicationConflictMessage(alreadyApplied),
    'This review was already applied. No further action is needed.',
  );
  assert.equal(
    reviewApplicationConflictMessage(promptChanged),
    'This prompt changed after this review was created. Review it again before applying.',
  );
});

test('#6419 acknowledged and skipped rows gate every review action block', () => {
  assert.match(pipeline, /const _reviewInteractive = _actionMatrix\.reviewInteractive/);
  assert.match(pipeline, /if \(!_reviewInteractive\) \{\s*if \(_rpHasReviewSummary\(item\)\) reviewHtml \+= _rpAcknowledgedReviewHtml\(item\);/);
  assert.match(pipeline, /if \(_reviewInteractive\) reviewHtml \+= rpApolloReviewHtml\(item\);/);
  assert.match(pipeline, /onclick="event\.stopPropagation\(\);rpSkipReview\(/);
  assert.match(pipeline, /async function rpCopyReviewText[\s\S]*rpSetCopiedButtonState\(btn, 'Copy Review'\)/);
});

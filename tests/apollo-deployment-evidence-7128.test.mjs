import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attachDeploymentDraftEvidence,
  buildDeploymentDraftEvidence,
  findDeploymentBreakBoundary,
} from '../src/routes/deploy.js';

const FAILURE_OUTPUT = 'node scripts/build-web.mjs\nPrepared static web assets for Studio production revision 98bb17a...\nError: No Output Directory named "www" found after the Build completed.';
const MODEL_DRAFT = `[Cadenze] Prompt #NEXT — Fix: deployment failure

## Context
Investigate the observed deployment failure.

## Task
Use the observed failure as the starting point.

## Verification
- Confirm the provider deployment is healthy end-to-end.`;

test('Apollo deployment replay hands the drafted prompt evidence instead of a diagnosis', () => {
  const boundary = findDeploymentBreakBoundary([
    { id: 'broken-286', state: 'ERROR', createdAt: '2026-09-04T14:05:00Z', commitSha: '98bb17a', commitMessage: 'follow-up broken deploy' },
    { id: 'broken-285', state: 'ERROR', createdAt: '2026-09-04T14:00:00Z', commitSha: 'a285dead', commitMessage: 'add build command' },
    { id: 'good-284', state: 'READY', createdAt: '2026-09-04T13:55:00Z', commitSha: 'b284cafe', commitMessage: 'last green deploy' },
  ]);
  const draftPrompt = attachDeploymentDraftEvidence(MODEL_DRAFT, buildDeploymentDraftEvidence({
    errorSnippet: FAILURE_OUTPUT,
    boundary,
  }));

  assert.match(draftPrompt, new RegExp(FAILURE_OUTPUT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(draftPrompt, /Last known-good revision: b284cafe \(READY\)/);
  assert.match(draftPrompt, /First broken revision: a285dead \(ERROR\)/);
  assert.match(draftPrompt, /not a confirmed cause/i);
  assert.doesNotMatch(draftPrompt, /Do not change deployment provider configuration unless/i);
  assert.match(draftPrompt, /provider deployment.*production status/i);
});

test('Apollo drafts a failure prompt when logs and deployment history are unavailable', () => {
  const draftPrompt = attachDeploymentDraftEvidence(MODEL_DRAFT, buildDeploymentDraftEvidence({
    errorSnippet: null,
    boundary: { lastKnownGood: null, firstBroken: null },
    historyAvailable: false,
  }));

  assert.match(draftPrompt, /Build logs were unavailable/i);
  assert.match(draftPrompt, /cause is unknown/i);
  assert.match(draftPrompt, /history could not be reached/i);
  assert.match(draftPrompt, /^\[Cadenze\] Prompt #NEXT/m);
});

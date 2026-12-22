// #5443 STEP 3 — policy-correct push gate. Push reachability is a completion
// policy remains useful for push automation, but remote containment is required
// for a Shipped verdict. Replays the frozen Image Studio
// #576 evidence (commit-only project, integrated local commit, upstream does NOT
// contain the commit) and proves it resolves to Shipped once upstream.required is
// derived from policy. Push status is supporting evidence for every policy mode.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { upstreamPushRequired, GIT_PUBLISH_MODES } from '../src/git-publish-state.js';
import { resolveCanonicalCompletionEvidence } from '../src/canonical-completion-resolver.js';

const is576 = JSON.parse(fs.readFileSync(new URL('./fixtures/finalization/imagestudio-576.json', import.meta.url)));
const publishEvidence = JSON.parse(is576.related.completion_registrations[0].publish_evidence);

test('upstreamPushRequired: true only for push-upstream', () => {
  assert.equal(upstreamPushRequired(GIT_PUBLISH_MODES.PUSH_UPSTREAM), true);
  assert.equal(upstreamPushRequired(GIT_PUBLISH_MODES.COMMIT_ONLY), false);
  assert.equal(upstreamPushRequired(GIT_PUBLISH_MODES.DISABLED), false);
  assert.equal(upstreamPushRequired('push-upstream'), true);
  assert.equal(upstreamPushRequired('commit-only'), false);
  assert.equal(upstreamPushRequired({}), false, 'default policy is commit-only ⇒ not required');
  assert.equal(upstreamPushRequired({ mode: 'push-upstream' }), true);
  assert.equal(upstreamPushRequired({ gitPublish: { mode: 'push-upstream' } }), true);
});

// Build a resolver input that models an INTEGRATED local commit (all attribution +
// reachability proven), leaving only the upstream/push stage to decide the verdict.
function resolverInputFor({ pushRequired }) {
  const commit = publishEvidence.commit;
  return {
    identity: {
      project: is576.queueRow.project,
      queueRowId: is576.queueRow.id,
      promptNumber: is576.queueRow.prompt_number,
      canonicalRef: 'refs/heads/main',
      baselineCommit: 'bb59c08993f9cc11cce2dc6773dd700058297d12',
      sourceNode: 'ChrisPC',
      startedAt: '2026-07-18T04:48:19.000Z',
      completedAt: '2026-07-18T04:51:27.000Z',
    },
    candidate: {
      hash: commit,
      exists: true,
      committedAt: '2026-07-18T04:50:00.000Z',
      reachableFromCanonicalRef: true,
      ownedPatchPresentOnCanonicalRef: true,
      reverted: false,
      attribution: {
        promptNumber: '576',
        durableQueueRowAttribution: true,
        timeWindowMatches: true,
        sourceNode: 'ChrisPC',
        ownedPatchMatches: true,
      },
    },
    upstream: {
      // The whole point of STEP 3: this input is derived from policy, not git state.
      required: pushRequired,
      fetchOk: publishEvidence.upstream.fetchOk,          // true in the frozen evidence
      containsCommit: publishEvidence.upstream.containsCommit, // false — not pushed
    },
    runtime: {},
    agent: { status: 'Shipped', summary: is576.queueRow.report_summary },
  };
}

test('sanity: the frozen live row is the WRONG verdict (Partial) this fix targets', () => {
  assert.equal(is576.queueRow.verdict, 'partial');
  assert.equal(publishEvidence.policy.mode, 'commit-only');
  assert.equal(publishEvidence.upstream.containsCommit, false);
});

test('#576 replay: commit-only without remote containment is shipped', () => {
  const policyMode = publishEvidence.policy.mode; // 'commit-only'
  const required = upstreamPushRequired(policyMode);
  assert.equal(required, false);
  const result = resolveCanonicalCompletionEvidence(resolverInputFor({ pushRequired: required }));
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.finalState, 'SHIPPED');
  assert.equal(result.lifecycle.integrated, true);
  assert.equal(result.reason, 'POLICY_LOCAL_DELIVERY');
  assert.equal(result.publishState, 'POLICY_NOT_REQUIRED');
});

test('push-upstream project with an integrated unpushed commit is not Shipped', () => {
  const required = upstreamPushRequired('push-upstream'); // true
  const result = resolveCanonicalCompletionEvidence(resolverInputFor({ pushRequired: required }));
  assert.equal(result.verdict, 'integrated_not_published');
  assert.equal(result.finalState, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(result.publishState, 'COMMITTED_NOT_PUSHED');
});

test('a stale required=true flag cannot turn local reachability into Partial or Shipped', () => {
  const buggy = resolveCanonicalCompletionEvidence(resolverInputFor({ pushRequired: true }));
  assert.equal(buggy.verdict, 'integrated_not_published');
  assert.equal(buggy.finalState, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(buggy.publishState, 'COMMITTED_NOT_PUSHED');
});

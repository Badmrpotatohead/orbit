import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  completionVerdictForRow,
} from '../src/completion-verdict-authority.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';
import { analyzeWaitingDependencyResolution } from '../src/queue.js';
import { rowToItem } from '../src/queue-all-builder.js';
import actionPolicy from '../src/modules/pipeline-action-policy.cjs';

const root = process.cwd();

function browserStore() {
  const context = vm.createContext({ console });
  context.globalThis = context;
  context.window = context;
  for (const file of [
    'completion-verdict-reader.cjs',
    'modules/pipeline-item-contract.js',
    'modules/pipeline-store.js',
  ]) {
    vm.runInContext(readFileSync(path.join(root, 'src', file), 'utf8'), context, { filename: file });
  }
  return context.OrbitPipelineStore;
}

function verdictRow({ status, verdict, evidence = {}, rank = 40, source = 'agent_report' }) {
  return {
    id: verdict === 'partial' ? 226 : 227,
    queueRowId: verdict === 'partial' ? 226 : 227,
    project: 'studioanchor-store',
    prompt_number: verdict === 'partial' ? '226' : '227',
    promptNumber: verdict === 'partial' ? '226' : '227',
    status,
    verdict,
    verdict_rank: rank,
    verdictRank: rank,
    verdict_source_canonical: source,
    verdictSourceCanonical: source,
    verdict_evidence: JSON.stringify({ source, evidence }),
    verdictEvidence: { source, evidence },
    retryable: true,
    section: 'history',
  };
}

const partialRow = verdictRow({
  status: 'completed',
  verdict: 'partial',
  evidence: {
    agentReportedSettlementVerdict: 'partial',
    runCommitHash: 'a'.repeat(40),
  },
});

const publishedContradictionRow = {
  ...verdictRow({ status: 'partial', verdict: 'partial', rank: 44, source: 'canonical_git_evidence' }),
  id: 11951,
  queueRowId: 11951,
  prompt_number: '7340',
  promptNumber: '7340',
  commit_verified_hash: 'ee98db9e3c50658a73d01398026af2c707ea6de9',
  run_commit_hash: 'ee98db9e3c50658a73d01398026af2c707ea6de9',
  integrated_commit_hash: '498814fa654e9185718d64fe1fb4d66c94ac9aaf',
  integration_push_state: 'pushed',
  push_confirmed_at: 'confirmed',
};

const publishedAgentPartialRow = {
  ...publishedContradictionRow,
  id: 12175,
  queueRowId: 12175,
  prompt_number: '7549',
  promptNumber: '7549',
  report_status: 'Partial',
};

const shippedRow = verdictRow({
  status: 'failed',
  verdict: 'shipped',
  rank: 45,
  source: 'git_truth_reconciler',
  evidence: {
    integratedCommitHash: 'b'.repeat(40),
    publish: { state: 'SHIPPED', upstream: { containsCommit: true } },
  },
});
shippedRow.push_confirmed_at = 'confirmed';

test('genuine partial work without integration stays partial on all four surfaces', () => {
  const authority = completionVerdictForRow(partialRow);
  assert.equal(authority.verdict, 'partial');
  assert.equal(authority.rank, 40);
  assert.equal(authority.evidence.agentReportedPartial, true);

  const store = browserStore();
  assert.deepEqual(
    JSON.parse(JSON.stringify(store.derivePresentation(partialRow).badge)),
    { kind: 'review', key: 'outcome:partial', label: 'Partial implementation', className: 'rp-badge-partial' },
  );
  assert.equal(actionPolicy.completionOutcome(partialRow).verdict, 'partial');
  assert.equal(actionPolicy.evaluatePipelineAction('requeue', partialRow).allowed, true);

  const dependency = analyzeWaitingDependencyResolution([{
    id: 227,
    project: 'studioanchor-store',
    prompt_number: '227',
    status: 'waiting',
    depends_on: '226',
    content: '[StudioAnchor Store] Prompt #227 — dependent\ncomplexity: low\ndepends_on: #226',
  }], () => partialRow);
  assert.deepEqual(dependency.releaseIds, []);
  assert.match(dependency.noteUpdates[0].note, /Dependency #226 is partial\/unresolved/);
  assert.equal(projectPipelineOutcome(partialRow).kind, 'review');
});

test('a landed agent-reported Partial stays partial on every outcome surface', () => {
  const authority = completionVerdictForRow(publishedAgentPartialRow);
  assert.equal(authority.verdict, 'partial');
  assert.equal(authority.storedVerdict, 'partial');
  assert.equal(authority.resolution.authority, 'verified_remote_integration_agent_partial');
  assert.match(authority.resolution.reason, /498814fa654e9185718d64fe1fb4d66c94ac9aaf/);
  assert.match(authority.resolution.reason, /agent report/i);

  const store = browserStore();
  const presentation = store.derivePresentation(publishedAgentPartialRow);
  assert.equal(presentation.badge.label, 'Partial implementation');
  assert.equal(presentation.badge.kind, 'review');
  const queueAllItem = rowToItem(publishedAgentPartialRow, null, {
    projects: { 'studioanchor-store': { display_name: 'StudioAnchor Store' } },
  }, 0);
  assert.equal(queueAllItem.status, 'partial');
  assert.equal(queueAllItem.section, 'history');
  assert.equal(actionPolicy.completionOutcome(publishedAgentPartialRow).verdict, 'partial');
  assert.equal(actionPolicy.evaluatePipelineAction('requeue', publishedAgentPartialRow).allowed, true);

  const dependency = analyzeWaitingDependencyResolution([{
    id: 229,
    project: 'studioanchor-store',
    prompt_number: '229',
    status: 'waiting',
    depends_on: '7549',
    content: '[StudioAnchor Store] Prompt #229 — dependent\ncomplexity: low\ndepends_on: #7549',
  }], () => publishedAgentPartialRow);
  assert.deepEqual(dependency.releaseIds, []);
  assert.match(dependency.noteUpdates[0].note, /Dependency #7549 is partial\/unresolved/);
  assert.equal(projectPipelineOutcome(publishedAgentPartialRow).kind, 'review');
});

test('terminal-reason agent Partial and skipped-live-visual fallback stay partial after landing', () => {
  const terminalReasonPartial = {
    ...publishedContradictionRow,
    terminal_reason: JSON.stringify({ evidence: { agentReportedSettlementVerdict: 'partial' } }),
  };
  assert.equal(completionVerdictForRow(terminalReasonPartial).verdict, 'partial');
  assert.equal(completionVerdictForRow(terminalReasonPartial).resolution.authority, 'verified_remote_integration_agent_partial');

  const skippedVisualPartial = {
    ...terminalReasonPartial,
    terminal_reason: JSON.stringify({
      evidence: { agentReportedSettlementVerdict: 'partial' },
      notes: 'project setting skipLiveVisualVerification active',
    }),
  };
  assert.equal(completionVerdictForRow(skippedVisualPartial).verdict, 'partial');
});

test('#7340 resolves from verified remote integration instead of its stale partial cache', () => {
  const authority = completionVerdictForRow(publishedContradictionRow);
  assert.equal(authority.verdict, 'shipped');
  assert.equal(authority.storedVerdict, 'partial');
  assert.equal(authority.resolution.authority, 'verified_remote_integration');
  assert.equal(authority.resolution.overrodeStoredVerdict, true);
  assert.match(authority.resolution.reason, /498814fa654e9185718d64fe1fb4d66c94ac9aaf/);

  const store = browserStore();
  const presentation = store.derivePresentation(publishedContradictionRow);
  assert.equal(presentation.badge.label, 'Shipped');
  assert.equal(presentation.badge.kind, 'completed');
  assert.equal(actionPolicy.completionOutcome(publishedContradictionRow).verdict, 'shipped');
  assert.equal(actionPolicy.evaluatePipelineAction('requeue', publishedContradictionRow).allowed, false);
  assert.doesNotMatch(actionPolicy.partialOutcome(publishedContradictionRow).sentence, /didn't produce any work/i);
});

test('a row with no Git evidence is never promoted', () => {
  const failed = verdictRow({ status: 'failed', verdict: 'failed', evidence: {} });
  const missing = completionVerdictForRow(failed);
  assert.equal(missing.verdict, 'failed');
  assert.equal(missing.storedVerdict, 'failed');
  assert.equal(missing.resolution.authority, 'persisted_verdict');
  assert.equal(missing.evidence.verifiedRemoteIntegration, false);

  const unset = completionVerdictForRow({ status: 'failed' });
  assert.equal(unset.verdict, null);
  assert.equal(unset.resolution.authority, 'persisted_verdict');

  const reportedShippedWithoutGit = verdictRow({ status: 'failed', verdict: 'partial', evidence: {} });
  reportedShippedWithoutGit.report_status = 'Shipped';
  assert.equal(completionVerdictForRow(reportedShippedWithoutGit).verdict, 'partial');
});

test('a stored Shipped verdict with an integrated commit waits for the single remote fact', () => {
  const unstamped = { ...shippedRow, push_confirmed_at: null };
  const outcome = completionVerdictForRow(unstamped);
  assert.equal(outcome.evidence.originReachable, false);
  assert.equal(outcome.verdict, 'integrated_not_published');
});

test('a shipped settlement outranks a non-completed status on all four surfaces', () => {
  const authority = completionVerdictForRow(shippedRow);
  assert.equal(authority.verdict, 'shipped');
  assert.equal(authority.rank, 45);
  assert.equal(authority.evidence.originReachable, true);

  const store = browserStore();
  assert.equal(store.derivePresentation(shippedRow).badge.label, 'Shipped');
  assert.equal(store.derivePresentation(shippedRow).badge.kind, 'completed');
  assert.equal(actionPolicy.completionOutcome(shippedRow).verdict, 'shipped');
  assert.equal(actionPolicy.evaluatePipelineAction('requeue', shippedRow).allowed, false);

  const dependency = analyzeWaitingDependencyResolution([{
    id: 228,
    project: 'studioanchor-store',
    prompt_number: '228',
    status: 'waiting',
    depends_on: '227',
    content: '[StudioAnchor Store] Prompt #228 — dependent\ncomplexity: low\ndepends_on: #227',
  }], () => shippedRow);
  assert.deepEqual(dependency.releaseIds, [228]);
  assert.equal(projectPipelineOutcome(shippedRow).kind, 'resolved');
});

test('the four surfaces delegate outcome reads and frozen snapshots stay inert', () => {
  const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
  const policySource = readFileSync(path.join(root, 'src/modules/pipeline-action-policy.cjs'), 'utf8');
  const queueSource = readFileSync(path.join(root, 'src/queue.js'), 'utf8');
  const errorsSource = readFileSync(path.join(root, 'src/pipeline-error-authority.js'), 'utf8');
  const builderSource = readFileSync(path.join(root, 'src/queue-all-builder.js'), 'utf8');
  const routeSource = readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');
  const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
  const presentationBody = storeSource.slice(
    storeSource.indexOf('function derivePresentation'),
    storeSource.indexOf('\n  function pipelineFilterMatches'),
  );
  const waitingBody = queueSource.slice(
    queueSource.indexOf('export function analyzeWaitingDependencyResolution'),
    queueSource.indexOf('\nfunction parsePromptNumberFromContent'),
  );

  assert.match(presentationBody, /completionOutcome\(item\)/);
  assert.doesNotMatch(presentationBody, /item\?\.(?:verdict|finalState|verdictSource)/);
  assert.doesNotMatch(policySource, /function verdictOf|reportStatus \?\?|report_status \?\?/);
  // #7572 — #7370 pinned the delegation as the literal `return completionOutcome(item).evidence`.
  // The policy now merges that same answer with the copy the feed ships on the row and the
  // row's own commit fields, because a root-level script 404 left the page with an empty reader
  // and every evidence branch fell through to 'no-work' under a rendered commit hash. The
  // delegation itself is unchanged: `completionOutcome` is still the only verdict reader in this
  // file, and the `reportStatus ??` ban above still applies with no exemption in this file.
  assert.match(policySource, /objectValue\(completionOutcome\(item\)\.evidence\)/);
  assert.doesNotMatch(waitingBody, /projectionEntry|resolveDependencySatisfaction|depRow\?\.status/);
  assert.doesNotMatch(errorsSource, /finalStateOf|item\?\.(?:finalState|terminalReason)/);
  assert.doesNotMatch(builderSource, /isGitReconciledShipHeal|PROJECTION_HEAL_TARGET_STATES/);
  assert.doesNotMatch(routeSource, /\/api\/queue\/:queueRowId\/recheck-ship/);
  assert.doesNotMatch(pipelineSource, /rpPipelineRecheckShipStatus|recheck-ship-btn/);
  // #7572 — 516fb0f5e (#7416) deleted the `published-agent-partial` branch because published
  // rows then always resolved Shipped. 40b0b4956 (#7549) made landed agent partials possible
  // again and re-added `evidence.agentReportedPartial`, so #7572 restores the branch. The
  // protection #7416 wanted is behavioural and is asserted where behaviour lives: a published
  // row the agent did not grade Partial still reads 'finished-saved'
  // (tests/pipeline-action-policy-7572.test.mjs).
  assert.match(policySource, /situation: 'published-agent-partial'/);
  assert.match(policySource, /evidence\.originReachable && evidence\.agentReportedPartial/);

  const frozen = /verdict_pre_5575|verdict_source_pre_5575|verdict_pre_5992|verdict_pre_6325|verdict_source_legacy/;
  for (const source of [storeSource, policySource, waitingBody, errorsSource]) assert.doesNotMatch(source, frozen);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import {
  buildCanonicalCheckoutHealthAggregate,
  recordCanonicalCheckoutHealthFailure,
  recordCanonicalCheckoutHealthObservation,
  resetCanonicalCheckoutHealthObservationsForTests,
} from '../src/canonical-checkout-health.js';
import { inspectCanonicalProjectStates } from '../src/autonomy-stall-detector.js';
import { buildNeedsYouInventory, evaluateNeedsYouAdmission } from '../src/needs-you.js';
import { mountCanonicalDependencyIntegrityRoutes } from '../src/routes/dependency-integrity.js';

test.afterEach(() => resetCanonicalCheckoutHealthObservationsForTests());

function projects() {
  return {
    orbit: { path: 'C:\\Orbit', canonicalBranch: 'master' },
    blc: { path: 'C:\\BLC', canonicalBranch: 'main' },
    'sivants-api': { path: 'C:\\Sivants API', canonicalBranch: 'main' },
  };
}

test('#7127 aggregate checkout health names non-Orbit drift, survives a failed peer, and launches zero Git processes', async () => {
  recordCanonicalCheckoutHealthObservation({
    slug: 'orbit', path: 'C:\\Orbit', branch: 'master', currentBranch: 'master',
    upstream: 'origin/master', ahead: 0, behind: 0, dirtyPaths: [], trackedDirtyPaths: [], untrackedPaths: [],
    dependencyStatus: { healthy: true },
  });
  recordCanonicalCheckoutHealthObservation({
    slug: 'blc', path: 'C:\\BLC', branch: 'main', currentBranch: 'main',
    upstream: 'origin/main', ahead: 0, behind: 19, dirtyPaths: ['src/app.js'],
    trackedDirtyPaths: ['src/app.js'], untrackedPaths: [], dependencyStatus: { healthy: true },
  });
  recordCanonicalCheckoutHealthFailure('sivants-api', new Error('fixture inspection failure'));

  const aggregate = buildCanonicalCheckoutHealthAggregate({
    projects: projects(),
    getDependencyStatus: () => ({ healthy: true }),
  });
  assert.equal(aggregate.gitProcessCount, 0);
  assert.equal(aggregate.cacheOnly, true);
  assert.match(aggregate.issues.map(issue => issue.message).join('\n'), /blc:.*19 commits behind/i);
  assert.match(aggregate.issues.map(issue => issue.message).join('\n'), /blc:.*dirty/i);
  assert.deepEqual(aggregate.inspectionErrors.map(item => item.project), ['sivants-api']);

  const routes = new Map();
  let gitCalls = 0;
  mountCanonicalDependencyIntegrityRoutes({
    app: { get(path, ...handlers) { routes.set(path, handlers); }, post() {} },
    requireLocalhost: (_req, _res, next) => next(),
    getProjects: projects,
    runGit: async () => { gitCalls += 1; return { code: 0, stdout: '' }; },
    getDependencyStatus: () => ({ healthy: true }),
  });
  const handlers = routes.get('/api/projects/checkout-health');
  const res = { payload: null, set() { return this; }, json(payload) { this.payload = payload; return this; } };
  let index = 0;
  const next = async () => handlers[index++]?.({}, res, next);
  await next();
  assert.equal(gitCalls, 0, 'a banner poll only reads cached project health');
  assert.match(res.payload.issues.map(issue => issue.message).join('\n'), /blc:/i);
});

test('#7127 the fleet observer caches successful projects even when one project inspection fails', async () => {
  const states = await inspectCanonicalProjectStates({
    broken: { path: '/fixture/broken', canonicalBranch: 'main' },
    healthy: { path: '/fixture/healthy', canonicalBranch: 'main' },
  }, {
    runGit: async (_command, args, { cwd }) => {
      if (cwd.includes('broken')) throw new Error('broken fixture');
      if (args[0] === 'symbolic-ref') return { ok: true, status: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status') return { ok: true, status: 0, stdout: '', stderr: '' };
      if (args[0] === 'for-each-ref') return { ok: true, status: 0, stdout: 'origin/main\n', stderr: '' };
      if (args[0] === 'rev-list') return { ok: true, status: 0, stdout: '0\t0\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--git-path') return { ok: true, status: 0, stdout: '.git/index.lock\n', stderr: '' };
      throw new Error(`unexpected probe ${args.join(' ')}`);
    },
    getDependencyStatus: () => ({ healthy: true }),
  });
  assert.deepEqual(states.map(state => state.slug), ['healthy']);
  const aggregate = buildCanonicalCheckoutHealthAggregate({
    projects: {
      broken: { path: '/fixture/broken', canonicalBranch: 'main' },
      healthy: { path: '/fixture/healthy', canonicalBranch: 'main' },
    },
    getDependencyStatus: () => ({ healthy: true }),
  });
  assert.equal(aggregate.projects.length, 2);
  assert.deepEqual(aggregate.inspectionErrors.map(item => item.project), ['broken']);
});

test('#7127 aggregate construction isolates a failed cached-health read to its project', () => {
  recordCanonicalCheckoutHealthObservation({
    slug: 'blc', path: 'C:\\BLC', branch: 'main', currentBranch: 'main',
    upstream: 'origin/main', ahead: 0, behind: 19, dirtyPaths: ['src/app.js'],
    trackedDirtyPaths: ['src/app.js'], untrackedPaths: [],
  });
  const aggregate = buildCanonicalCheckoutHealthAggregate({
    projects: projects(),
    getObservation(slug) {
      if (slug === 'sivants-api') throw new Error('cache fixture unavailable');
      return slug === 'blc'
        ? { slug, branch: 'main', currentBranch: 'main', behind: 19, dirtyPaths: ['src/app.js'], trackedDirtyPaths: ['src/app.js'] }
        : null;
    },
  });
  assert.match(aggregate.issues.map(issue => issue.message).join('\n'), /blc:.*19 commits behind/i);
  assert.deepEqual(aggregate.inspectionErrors.find(item => item.project === 'sivants-api'), {
    project: 'sivants-api', error: 'cache fixture unavailable',
  });
});

test('#7127 per-prompt outcomes return to Pipeline while drift stays in Needs You and every valid item is classified', () => {
  const rows = [
    { id: 1, project: 'orbit', prompt_number: '1', status: 'pending_approval', content: 'approval' },
    { id: 2, project: 'orbit', prompt_number: '2', status: 'finalizing_blocked', content: 'blocked', terminal_reason: '{}' },
    { id: 3, project: 'orbit', prompt_number: '3', status: 'completed', content: 'partial', report_status: 'Partial' },
    { id: 4, project: 'orbit', prompt_number: '4', status: 'completed', content: 'push', push_error: 'push blocked' },
  ];
  const incidents = [
    { id: 10, condition_id: 'default-branch-ahead', instance_key: 'orbit:main:origin/main', project: 'orbit', entity: 'orbit main', diagnosis: 'ahead', alarmed_at: 'observed', metadata: { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0 } },
    { id: 11, condition_id: 'canonical-worktree-dirty', instance_key: 'orbit:path', project: 'orbit', entity: 'orbit checkout', diagnosis: 'dirty', alarmed_at: 'observed', metadata: { branch: 'main', paths: ['scratch.txt'], trackedPaths: [], untrackedPaths: ['scratch.txt'] } },
  ];
  const inventory = buildNeedsYouInventory({
    rows,
    incidents,
    sessionBranchesByProject: { orbit: { canonicalBranch: 'main', branches: [{ name: 'session/one', safeToDelete: false }] } },
  });
  assert.deepEqual(new Set(inventory.needsYou.map(item => item.conditionId)), new Set([
    'pending-approval', 'finalizing-blocked', 'default-branch-ahead', 'canonical-worktree-dirty',
  ]));
  // #7472: the read-only session backlog is System activity, not a decision.
  assert.ok(inventory.reference.some(item => item.conditionId === 'session-branch-backlog'));
  assert.ok([...inventory.needsYou, ...inventory.reference].every(item => typeof item.conditionId === 'string' && item.conditionId.length > 0));
  for (const conditionId of ['reported-partial', 'push-pending']) {
    const item = inventory.reference.find(candidate => candidate.conditionId === conditionId);
    assert.equal(item.admission.surface, 'pipeline', conditionId);
    assert.equal(item.admission.admitted, false, conditionId);
    assert.ok(item.actions.length > 0, `${conditionId} detection and actions remain present`);
  }
  const verification = evaluateNeedsYouAdmission({
    policyKey: 'queue:verification_unreported',
    actions: [{ type: 'accept-verification' }],
  });
  assert.equal(verification.admitted, false);
  assert.equal(verification.surface, 'pipeline');
});

test('#7127 incomplete Needs You badge is visibly a lower bound', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = dashboard.indexOf('function _needsYouSetBadge(');
  const end = dashboard.indexOf('function _needsYouCoverageWarningMarkup()', start);
  const badge = { textContent: '', style: {} };
  const nav = { title: '', setAttribute(name, value) { this[name] = value; } };
  const context = vm.createContext({ document: { getElementById: id => id === 'needs-you-badge' ? badge : nav } });
  vm.runInContext(`${dashboard.slice(start, end)}; _needsYouSetBadge(64, { countIsComplete: false });`, context);
  assert.equal(badge.textContent, '64+');
  assert.match(nav['aria-label'], /64 known items.*incomplete/i);
});

test('#7127 Pipeline-owned outcome cards retain working row actions without entering the pinned Needs Attention index', () => {
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const start = pipeline.indexOf('function _rpNeedsAttentionActionsHtml(');
  const end = pipeline.indexOf('function _rpNeedsAttentionPanelHtml(', start);
  const context = vm.createContext({
    escJsAttr: value => String(value),
    _rpActionPolicy: () => ({ allowed: true }),
  });
  vm.runInContext(`${pipeline.slice(start, end)}; this.renderActions = _rpNeedsAttentionActionsHtml;`, context);
  const push = context.renderActions({
    id: 'push-row', project: 'blc', queueRowId: 14, status: 'completed',
    needsAttentionActions: [{ type: 'retry-integration' }],
  });
  const partial = context.renderActions({
    id: 'partial-row', project: 'orbit', queueRowId: 18, status: 'completed',
    needsAttentionKind: 'reported_partial', needsAttentionConditionId: 'reported-partial',
    needsAttentionActions: [{ type: 'retry' }, { type: 'supersede' }],
  });
  assert.match(push, /pdQueueRetryIntegration\('blc',14/);
  assert.match(partial, /rpPipelineRetryFailedPrompt\(18\)/);
  assert.match(partial, /rpResolvePartialAsSuperseded\(18/);
  assert.match(pipeline, /_rpPipelineSectionForItem\(item\) === 'needs-attention' && item\.queueRowId/);
});

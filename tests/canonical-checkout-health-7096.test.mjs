import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildCanonicalCheckoutHealth,
  identifyRefusingPushGate,
} from '../src/canonical-checkout-health.js';
import {
  checkCanonicalDependencyIntegrity,
  resetCanonicalDependencyIntegrityForTests,
  startCanonicalDependencyIntegrityMonitor,
} from '../src/canonical-dependency-integrity.js';
import { canonicalCheckoutBranchMutationRefusal } from '../src/routes/git.js';
import { mountCanonicalDependencyIntegrityRoutes } from '../src/routes/dependency-integrity.js';

const roots = [];

function dependencyFixture({ installed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-checkout-health-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { alpha: '1.0.0' } }));
  if (installed) mkdirSync(join(root, 'node_modules', 'alpha'), { recursive: true });
  return root;
}

test.afterEach(() => {
  resetCanonicalDependencyIntegrityForTests();
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

test('Prompt #7096: a non-canonical live branch is named without corrective action', () => {
  const health = buildCanonicalCheckoutHealth({
    slug: 'orbit',
    projectRoot: 'C:\\Orbit',
    canonicalBranch: 'master',
    actualBranch: 'landing/office-hero',
  });
  assert.equal(health.healthy, false);
  assert.equal(health.issues[0].kind, 'branch-drift');
  assert.match(health.issues[0].message, /landing\/office-hero.*master/);
  assert.equal(health.correctiveActionsAttempted, false);
});

test('Prompt #7096: unpushed commits name the refusing gate and its exact cause', () => {
  const rows = [{
    id: 81,
    prompt_number: '#7081d',
    push_error: '[pre-push] prompt-number ledger... FAILED\nPush blocked: #7081d has no allocation',
  }];
  const blocker = identifyRefusingPushGate(rows);
  assert.equal(blocker.gate, 'prompt-number ledger gate');
  assert.match(blocker.message, /#7081d has no allocation/);

  const health = buildCanonicalCheckoutHealth({
    slug: 'orbit',
    canonicalBranch: 'master',
    actualBranch: 'master',
    aheadCount: 16,
    unpushedRows: rows,
  });
  assert.equal(health.aheadCount, 16);
  assert.match(health.summary, /prompt-number ledger gate:.*#7081d has no allocation/);
});

test('Prompt #7096: a tree changing after a healthy read is installing, not damaged', () => {
  const root = dependencyFixture();
  assert.equal(startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    pollIntervalMs: 60_000,
    installQuietMs: 60_000,
  }).healthy, true);

  rmSync(join(root, 'node_modules', 'alpha'), { recursive: true, force: true });
  const status = checkCanonicalDependencyIntegrity(root);
  assert.equal(status.healthy, false);
  assert.equal(status.state, 'installing');
  assert.equal(status.installing, true);
  assert.equal(status.severity, 'warning');
  assert.match(status.message, /dispatch is held/i);
  assert.doesNotMatch(status.message, /detected damage/i);
});

test('Prompt #7096: a tree already short with no observed install is damaged', () => {
  const root = dependencyFixture({ installed: false });
  const status = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, pollIntervalMs: 60_000 });
  assert.equal(status.healthy, false);
  assert.equal(status.state, 'damaged');
  assert.equal(status.installing, false);
  assert.equal(status.severity, 'critical');
  assert.match(status.message, /detected damage/i);
});

test('Prompt #7096: live canonical checkout routes refuse drift but allow operator recovery to master', () => {
  const canonicalRoot = 'C:\\Orbit';
  const refusal = canonicalCheckoutBranchMutationRefusal({
    cwd: canonicalRoot,
    canonicalRoot,
    canonicalBranch: 'master',
    requestedBranch: 'feature/unsafe',
  });
  assert.equal(refusal.code, 'CANONICAL_CHECKOUT_BRANCH_MUTATION_REFUSED');
  assert.match(refusal.error, /isolated worktree/);
  assert.equal(canonicalCheckoutBranchMutationRefusal({
    cwd: canonicalRoot,
    canonicalRoot,
    canonicalBranch: 'master',
    requestedBranch: 'master',
  }), null);
  assert.equal(canonicalCheckoutBranchMutationRefusal({
    cwd: 'C:\\Orbit\\.worktrees\\sessions\\one',
    canonicalRoot,
    canonicalBranch: 'master',
    requestedBranch: 'feature/safe',
  }), null);
});

test('Prompt #7096: the health endpoint performs read-only probes and no corrective action', async () => {
  const routes = new Map();
  const calls = [];
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers); },
    post() {},
  };
  mountCanonicalDependencyIntegrityRoutes({
    app,
    requireLocalhost: (_req, _res, next) => next(),
    getProjects: () => ({ orbit: { path: 'C:\\Orbit', gitPublish: { remote: 'origin', branch: 'master' } } }),
    runGit: async args => {
      calls.push(args);
      if (args[0] === 'symbolic-ref') return { code: 0, stdout: 'master\n' };
      if (args[0] === 'rev-list') return { code: 0, stdout: '2 3\n' };
      if (args[0] === 'status') return { code: 0, stdout: '' };
      return { code: 0, stdout: '.git/index.lock\n' };
    },
    getUnpushedRows: () => [],
    getDependencyStatus: () => ({ healthy: true }),
  });
  const handlers = routes.get('GET /api/projects/:slug/checkout-health');
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    json(payload) { this.payload = payload; return this; },
  };
  let index = 0;
  const next = async () => handlers[index++]?.({ params: { slug: 'orbit' } }, res, next);
  await next();
  assert.deepEqual(calls.map(args => args[0]), ['symbolic-ref', 'rev-list', 'status', 'rev-parse']);
  assert.equal(res.payload.behindCount, 3);
  assert.equal(res.payload.correctiveActionsAttempted, false);
});

test('Prompt #7096: registered-root publication paths do not rebase', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const mcp = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /_runPrePullGit\(\['pull', '--rebase'\]/);
  assert.doesNotMatch(mcp, /cmd: 'git', args: \['pull', '--rebase'\]/);
  assert.match(server, /_runPrePullGit\(\['pull', '--no-rebase'\]/);
  assert.match(mcp, /cmd: 'git', args: \['pull', '--no-rebase'\]/);
});

test('Prompt #7096: the persistent dashboard banner polls the combined health endpoint', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /id="canonical-checkout-health-banner" role="alert"/);
  assert.match(dashboard, /fetch\('\/api\/projects\/checkout-health', \{ cache: 'no-store' \}\)/);
  assert.match(dashboard, /setInterval\(refreshCanonicalCheckoutHealth, 30_000\)/);
  assert.match(dashboard, /health\.issues\.map\(issue => issue\.message\)/);
});

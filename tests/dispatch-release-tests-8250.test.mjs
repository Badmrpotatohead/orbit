import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import express from 'express';
import vm from 'node:vm';
import { recordReleaseTestResult, lookupReleaseTestResult, releaseTestReadiness, releaseBuildFailure, releaseTestAncestors } from '../scripts/lib/release-test-results.mjs';
import { dispatchNodeReadiness, remoteDispatchReadiness, runDispatchReleaseTests } from '../src/dispatch-release-tests.js';
import { analyzeReleaseSourceMaster, mountReleaseRoutes, serializeBuild } from '../src/routes/release.js';
import { __handleRemoteBuildMessageForTests, requestRemoteReleasePreflight } from '../src/modules/remote-build-client.js';
import { __setPromptNumberBlockRelayTestHooks } from '../src/relay-client.js';
import { buildNodeMetadataV1 } from '../src/node-capabilities.js';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const roots = [];
test.after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
function temporary() { const root = mkdtempSync(join(scratch, 'dispatch-tests-8250-')); roots.push(root); return root; }
function git(root, args) { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).trim(); }
function fixture() {
  const root = temporary();
  git(root, ['init', '--initial-branch=master']);
  git(root, ['config', 'user.name', 'Dispatch fixture']);
  git(root, ['config', 'user.email', 'dispatch@example.invalid']);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  writeFileSync(join(root, 'orbit-release.json'), JSON.stringify({
    displayName: 'Fixture', platforms: { win: { buildCommand: 'node scripts/build.mjs', artifacts: ['dist/*.zip'] } },
    verifyCommand: 'node scripts/verify.mjs', versionCommand: 'node scripts/version.mjs',
    releaseNotesCommand: 'node scripts/notes.mjs', publish: { provider: 'github', repo: 'example/demo', draft: true },
  }));
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'scripts/release-test-gate.mjs'), '// fixture gate\n');
  git(root, ['add', '.']);
  const tree = git(root, ['write-tree']);
  const commit = git(root, ['commit-tree', tree, '-m', 'fixture']);
  git(root, ['update-ref', 'refs/heads/master', commit]);
  git(root, ['remote', 'add', 'origin', root]);
  return { root, commit, common: join(root, '.git') };
}
const failing = { ok: false, passed: 19, failed: 2, newFailures: [{ file: 'test/demo.test.js', name: 'new failure' }], wedgedBatches: [], problems: [] };
const passing = { ok: true, passed: 21, failed: 1, newFailures: [], baselinedFailures: [{ file: 'old', name: 'known' }], wedgedBatches: [], problems: [] };

test('node metadata advertises dispatch inspection and release-test support', () => {
  assert.equal(buildNodeMetadataV1().capabilityVersions['dispatch-readiness'], 1);
});

test('result files preserve per-node counts and failures, nearest ancestor and replacement semantics', () => {
  const common = temporary(), old = 'a'.repeat(40), tip = 'b'.repeat(40), unrelated = 'c'.repeat(40);
  recordReleaseTestResult(common, { ...failing, commit: old, node: 'Mac' });
  recordReleaseTestResult(common, { ...passing, commit: unrelated, node: 'Mac' });
  recordReleaseTestResult(common, { ...passing, commit: tip, node: 'PC' });
  const result = lookupReleaseTestResult(common, [tip, old], 'Mac');
  assert.equal(result.commit, old);
  assert.equal(result.passed, 19);
  assert.equal(result.failed, 2);
  assert.deepEqual(result.newFailures, failing.newFailures);
  assert.equal(result.stale, true);
  assert.deepEqual(releaseTestReadiness(result).blockers, []);
  assert.equal(releaseTestReadiness(result).warnings[0].code, 'release_tests_stale');
  assert.equal(releaseTestReadiness(result).warnings[0].message, 'Last test run (aaaaaaa) had 1 failure. Newer code will be tested during the build.');
  recordReleaseTestResult(common, { ...passing, commit: tip, node: 'Mac' });
  const current = lookupReleaseTestResult(common, [tip, old], 'Mac');
  assert.equal(current.stale, false);
  assert.deepEqual(releaseTestReadiness(current), { blockers: [], warnings: [] });
  recordReleaseTestResult(common, { ...failing, commit: tip, node: 'Mac' });
  const currentFailure = lookupReleaseTestResult(common, [tip, old], 'Mac');
  assert.equal(currentFailure.stale, false);
  assert.deepEqual(releaseTestReadiness(currentFailure).blockers, []);
  assert.equal(releaseTestReadiness(currentFailure).warnings[0].code, 'release_tests_failed');
  assert.equal(lookupReleaseTestResult(common, [unrelated], 'PC'), null);
  assert.deepEqual(releaseTestReadiness(passing), { blockers: [], warnings: [] });
  assert.equal(releaseTestReadiness(null).warnings[0].code, 'release_tests_stale');
  assert.deepEqual(releaseTestAncestors('tip main side\nmain old\nold\nside\n'), ['tip', 'main', 'side', 'old']);
});

test('readiness uses master ancestry, persists outside disposable worktrees and never invokes the gate', async () => {
  const { root, common, commit } = fixture();
  recordReleaseTestResult(common, { ...failing, commit });
  const tree = git(root, ['write-tree']);
  const tip = git(root, ['commit-tree', tree, '-p', commit, '-m', 'new source']);
  git(root, ['update-ref', 'refs/heads/master', tip]);
  const report = await dispatchNodeReadiness({ projectRoot: root, analyze: analyzeReleaseSourceMaster });
  assert.equal(report.tests.commit, commit);
  assert.equal(report.tests.stale, true);
  assert.deepEqual(report.blockers, []);
  assert.equal(report.warnings[0].code, 'release_tests_stale');
  assert.match(report.warnings[0].message, /Last test run \([a-f0-9]{7}\) had 1 failure\. Newer code will be tested during the build\./);
  assert.deepEqual(report.source, { tip }, 'readiness reports the pinned tip, not the checkout');
  const worktree = join(root, 'disposable');
  git(root, ['worktree', 'add', '--detach', worktree, tip]);
  const worktreeCommon = resolve(worktree, git(worktree, ['rev-parse', '--git-common-dir']));
  recordReleaseTestResult(worktreeCommon, { ...passing, commit: tip });
  git(root, ['worktree', 'remove', worktree]);
  const clean = await dispatchNodeReadiness({ projectRoot: root, analyze: analyzeReleaseSourceMaster });
  assert.equal(clean.tests.commit, tip);
  assert.deepEqual(clean.blockers, []);
});

test('readiness relays to a fake node; a node 17 behind and dirty has no blocker', async () => {
  const sent = [];
  __setPromptNumberBlockRelayTestHooks({ currentNodeId: 'pc-node-id', nodes: [{ nodeId: 'mac-node-id', nodeLabel: 'Mac', online: true, capabilityVersions: { 'dispatch-readiness': 1 } }],
    send: message => {
      sent.push(message);
      queueMicrotask(() => __handleRemoteBuildMessageForTests('build:preflight:response', {
        requestId: message.requestId, targetNodeId: 'mac-node-id', ok: true,
        source: { tip: 'a'.repeat(40), dirty: true, dirtyFiles: [' M changed.js'], behind: 17, ahead: 0, syncBlocked: 'local changes overlap' },
        tests: { ...failing, node: 'Mac', commit: 'a'.repeat(40), stale: true }, ...releaseTestReadiness({ ...failing, node: 'Mac', commit: 'a'.repeat(40), stale: true }),
      }));
      return true;
    } });
  try {
    const [report] = await remoteDispatchReadiness([{ nodeId: 'mac-node-id', nodeLabel: 'Mac', capabilityVersions: { 'dispatch-readiness': 1 } }], 'demo', requestRemoteReleasePreflight);
    assert.equal(sent[0].type, 'build:preflight:request');
    assert.equal(sent[0].operation, 'readiness');
    assert.equal(sent[0].project, 'demo');
    assert.equal(sent[0].intendedAuthority, 'mac-node-id');
    assert.equal(report.state, 'ready', 'a node working copy never blocks; only the node and its tests can');
    assert.equal(report.tests.failed, 2);
    assert.deepEqual(report.blockers, []);
    assert.match(report.warnings[0].message, /Last test run/);
    assert.equal(report.warnings[0].code, 'release_tests_stale');
  } finally { __setPromptNumberBlockRelayTestHooks(null); }
  const [unsupported] = await remoteDispatchReadiness([{ nodeId: 'old', nodeLabel: 'Old Mac' }], 'demo', async () => ({ checks: [] }));
  assert.equal(unsupported.blockers[0].code, 'remote_readiness_failed');
});

test('HTTP readiness blocks on local gate failures and warns for untested source', async () => {
  const { root, common, commit } = fixture();
  const app = express();
  mountReleaseRoutes({ app, config: { projects: { demo: { path: root, git: { remote: 'origin', branch: 'master' } } } }, requireLocalhost: (_req, _res, next) => next() });
  const server = app.listen(0);
  try {
    const url = `http://127.0.0.1:${server.address().port}/release/readiness/demo?version=1.2.3`;
    let report = await (await fetch(url)).json();
    assert.equal(report.ready, true, JSON.stringify(report));
    assert.equal(report.warnings[0].code, 'release_tests_stale');
    recordReleaseTestResult(common, { ...failing, commit });
    report = await (await fetch(url)).json();
    // #8455: a failing result warns but never disables Build.
    assert.equal(report.ready, true);
    assert.deepEqual(report.blockers, []);
    assert.equal(report.warnings[0].code, 'release_tests_failed');
    assert.equal(report.tests.failed, 2);
    recordReleaseTestResult(common, { ...passing, commit });
    report = await (await fetch(url)).json();
    assert.equal(report.ready, true);
    assert.deepEqual(report.warnings, []);
  } finally { await new Promise(done => server.close(done)); }
});

test('old and offline nodes are not queried and cannot block HTTP local readiness', async () => {
  const { root } = fixture();
  const nodes = [
    { nodeId: 'old-mac', nodeLabel: 'Old Mac', online: true, platform: 'darwin', applicationVersion: '2.163.65' },
    { nodeId: 'offline-mac', nodeLabel: 'Offline Mac', online: false, platform: 'darwin', capabilityVersions: { 'dispatch-readiness': 1 } },
  ];
  let sends = 0;
  __setPromptNumberBlockRelayTestHooks({ currentNodeId: 'pc-node-id', nodes, send: () => { sends++; return true; } });
  const app = express();
  mountReleaseRoutes({ app, config: { projects: { demo: { path: root, git: { remote: 'origin', branch: 'master' } } } }, requireLocalhost: (_req, _res, next) => next() });
  const server = app.listen(0);
  try {
    const report = await (await fetch(`http://127.0.0.1:${server.address().port}/release/readiness/demo?version=1.2.3&nodes=old-mac,offline-mac`)).json();
    assert.equal(report.ready, true, JSON.stringify(report));
    assert.deepEqual(report.blockers, []);
    assert.deepEqual(report.remote.map(node => node.state), ['unknown', 'unknown']);
    assert.match(report.remote[0].blockers[0].message, /2.163.65.*not supported by this node's version/);
    assert.match(report.remote[1].blockers[0].message, /offline/);
    await assert.rejects(requestRemoteReleasePreflight('old-mac', 'demo', { operation: 'release-tests' }), /not supported/);
    assert.equal(sends, 0);
  } finally { __setPromptNumberBlockRelayTestHooks(null); await new Promise(done => server.close(done)); }
});

test('a capable silent peer settles as unknown at the existing preflight timeout', async t => {
  const node = { nodeId: 'silent-mac', nodeLabel: 'Silent Mac', online: true, capabilityVersions: { 'dispatch-readiness': 1 } };
  let sends = 0;
  __setPromptNumberBlockRelayTestHooks({ currentNodeId: 'pc-node-id', nodes: [node], send: () => { sends++; return true; } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = remoteDispatchReadiness([node], 'demo', requestRemoteReleasePreflight);
    assert.equal(sends, 1);
    t.mock.timers.tick(15_000);
    const [report] = await pending;
    assert.equal(report.state, 'unknown');
    assert.match(report.blockers[0].message, /Silent Mac.*timed out/);
  } finally { t.mock.timers.reset(); __setPromptNumberBlockRelayTestHooks(null); }
});

test('manual action reuses the isolated runner without attribution or packaging and deduplicates clicks', async () => {
  const { root, common, commit } = fixture();
  let release, calls = 0;
  const run = options => {
    calls++;
    assert.equal(options.attribute, false);
    return new Promise(done => { release = () => done({ commit, verdict: failing }); });
  };
  const first = runDispatchReleaseTests({ projectRoot: root, project: 'demo', run });
  const second = runDispatchReleaseTests({ projectRoot: root, project: 'demo', run });
  assert.equal(first, second);
  assert.equal(calls, 1);
  release();
  await first;
  assert.deepEqual(lookupReleaseTestResult(common, [commit]).newFailures, failing.newFailures);
});

test('remote history and completion serialization expose a bounded redacted diagnostic for failed builds', () => {
  const root = temporary(), log = join(root, 'build.log');
  writeFileSync(log, 'begin\nUNBASELINED FAILURE first <test>\nUNBASELINED FAILURE second token=secretvalue\nError: packaging stopped\n');
  const row = serializeBuild({ id: 8250, status: 'failed', log_path: log });
  assert.match(row.failure_reason, /UNBASELINED FAILURE first/);
  assert.match(row.failure_reason, /token=\[redacted\]/);
  assert.doesNotMatch(row.failure_reason, /secretvalue/);
  assert.equal(releaseBuildFailure('start\nError: bad install\nnoise\n'), 'Error: bad install');
  assert.equal(releaseBuildFailure(''), 'Build failed without diagnostic output.');
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8'), /data-pb-first-failure/);
  assert.ok(!html.includes('data-pb-build-failure'));
  assert.match(html, /aria-label="Release test node"/);
  assert.match(html, /finally \{\s*st.releaseTestsPending = false;\s*await _pbRefreshReadiness/);
});

test('remote-node handler reuses the analysis and completes explicit tests on the existing replayable build stream', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function _handleRelayBuildPreflightRequest(');
  const end = source.indexOf('  async function _handleRelayBuildSend(', start);
  assert.ok(start > 0 && end > start);
  const sent = [], rings = new Map();
  let analyses = 0, gates = 0;
  const context = vm.createContext({
    _localRelayBuildNodeId: () => 'mac-node-id', _sendBuildMessage: (_node, message) => sent.push(message),
    loadConfig: () => ({ projects: { demo: { path: '/fixture' } } }), existsSync: () => true,
    readReleaseConfig: () => ({ enabled: true, config: { targets: {} } }),
    analyzeReleaseSourceMaster: () => {},
    dispatchNodeReadiness: async options => { analyses++; assert.equal(options.projectRoot, '/fixture'); return { source: { tip: 'b'.repeat(40) }, ...releaseTestReadiness(null) }; },
    runDispatchReleaseTests: async options => { gates++; assert.equal(options.project, 'demo'); return { verdict: failing }; },
    randomUUID: () => 'fixture-id', relayRingBuffers: rings, _buildRelayKey: (node, id) => `${node}:${id}`,
    redactReleaseIntentText: String,
  });
  vm.runInContext(source.slice(start, end), context);
  const message = { requestId: 'request-fixture-id', sourceNodeId: 'pc-node-id', intendedAuthority: 'mac-node-id', project: 'demo' };
  await context._handleRelayBuildPreflightRequest({ ...message, operation: 'readiness' });
  assert.equal(analyses, 1);
  assert.equal(gates, 0, 'inspection must never run tests');
  assert.equal(sent[0].source.tip, 'b'.repeat(40));
  await context._handleRelayBuildPreflightRequest({ ...message, operation: 'release-tests' });
  await Promise.resolve();
  assert.equal(gates, 1);
  assert.equal(sent[1].buildId, 'release-tests-fixture-id');
  assert.equal(sent[2].type, 'build:complete');
  assert.equal(sent[2].status, 'failed');
  assert.equal(rings.get('mac-node-id:release-tests-fixture-id').complete.releaseTestResult.verdict.failed, 2);
  await context._handleRelayBuildPreflightRequest({ ...message, intendedAuthority: 'wrong-node', operation: 'release-tests' });
  assert.equal(gates, 1, 'wrong authority cannot launch the gate');
});

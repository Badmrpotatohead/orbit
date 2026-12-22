import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  classifyNodeSyncStatus,
  createNodeSyncStatusTracker,
  normalizeNodeSyncStatus,
} from '../src/node-sync-status.js';

const NOW = Date.parse('2026-08-09T12:00:00.000Z');

function fakeGit(refs) {
  const calls = [];
  const runGit = async (args) => {
    calls.push(args);
    const command = args.join(' ');
    if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return { code: 0, stdout: 'origin/master\n' };
    if (command === 'rev-parse --revs-only HEAD origin/master') return { code: 0, stdout: `${refs.head}\n${refs.origin}\n` };
    if (command === `rev-list --count ${refs.head}..${refs.origin}`) return { code: 0, stdout: `${refs.behind}\n` };
    if (command === `show -s --format=%cI ${refs.head}`) return { code: 0, stdout: `${refs.committedAt || '2026-08-09T11:00:00Z'}\n` };
    throw new Error(`unexpected git command: ${command}`);
  };
  return { calls, runGit };
}

test('reports the cached origin behind count without fetching', async () => {
  const git = fakeGit({ head: 'a'.repeat(40), origin: 'c'.repeat(40), behind: 2 });
  const tracker = createNodeSyncStatusTracker({ cwd: process.cwd(), runGit: git.runGit, now: () => NOW });
  const status = await tracker.refresh();

  assert.equal(status.state, 'behind');
  assert.equal(status.behind, 2);
  assert.equal(status.currentHead, 'a'.repeat(40));
  assert.equal(status.currentHeadCommittedAt, '2026-08-09T11:00:00.000Z');
  assert.deepEqual(git.calls.map(args => args[0]), ['rev-parse', 'rev-parse', 'rev-list', 'show']);
  assert.equal(git.calls.some(args => ['fetch', 'pull'].includes(args[0])), false);
});

test('idle nodes keep sync reports fresh without repository activity', async () => {
  const git = fakeGit({ head: 'a'.repeat(40), origin: 'a'.repeat(40), behind: 0 });
  let now = NOW;
  const tracker = createNodeSyncStatusTracker({
    cwd: process.cwd(),
    runGit: git.runGit,
    now: () => now,
  });

  assert.equal((await tracker.refresh()).state, 'current', 'cold idle startup samples Git');
  for (let tick = 0; tick < 8; tick++) {
    now += 15_000;
    assert.equal((await tracker.refresh()).state, 'current');
    assert.equal(tracker.getStatus().reportedAt, new Date(now).toISOString());
  }
  assert.equal(git.calls.length, 20, 'steady idle polls reuse derived facts');
  assert.equal(git.calls.some(args => ['fetch', 'pull'].includes(args[0])), false);
  now += 90_001;
  assert.equal(tracker.getStatus().state, 'not_running', 'stopped sampling still expires');
});

test('server starts node sync tracking independently of project activity', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const startup = source.match(/const _nodeSyncTracker = startNodeSyncStatusTracking\(\{([\s\S]*?)\}\);/);
  assert.ok(startup);
  assert.doesNotMatch(startup[1], /shouldRefresh|_shouldPollRepository/);
});

test('configured canonical branch produces a red divergence state instead of comparing the workspace upstream', async () => {
  const calls = [];
  const runGit = async (args) => {
    calls.push(args);
    const command = args.join(' ');
    if (command === 'rev-parse --revs-only HEAD refs/heads/published/main') return { code: 0, stdout: `${'a'.repeat(40)}\n${'c'.repeat(40)}\n` };
    if (command === `rev-list --count ${'a'.repeat(40)}..${'c'.repeat(40)}`) return { code: 0, stdout: '19\n' };
    if (command === `show -s --format=%cI ${'a'.repeat(40)}`) return { code: 0, stdout: '2026-08-09T11:00:00Z\n' };
    throw new Error(`unexpected git command: ${command}`);
  };
  const tracker = createNodeSyncStatusTracker({
    cwd: process.cwd(),
    runGit,
    now: () => NOW,
    canonicalBranch: 'published/main',
  });
  const status = await tracker.refresh();

  assert.equal(status.state, 'divergence');
  assert.equal(status.behind, 19);
  assert.equal(status.comparisonKind, 'canonical');
  assert.equal(status.canonicalBranch, 'published/main');
  assert.equal(status.comparisonRef, 'refs/heads/published/main');
  assert.equal(calls.some(args => args.includes('@{upstream}')), false);
});

test('distinguishes a pulled checkout from the older running process', async () => {
  const refs = { head: 'a'.repeat(40), origin: 'a'.repeat(40), behind: 0 };
  const git = fakeGit(refs);
  const tracker = createNodeSyncStatusTracker({ cwd: process.cwd(), runGit: git.runGit, now: () => NOW });
  assert.equal((await tracker.refresh()).state, 'current');

  refs.head = 'b'.repeat(40);
  const pulled = await tracker.refresh();
  assert.equal(pulled.state, 'pulled_not_restarted');
  assert.equal(pulled.behind, 0);
  assert.equal(pulled.processHead, 'a'.repeat(40));
});

test('a newly started tracker reports the pulled checkout as current', async () => {
  const git = fakeGit({ head: 'b'.repeat(40), origin: 'b'.repeat(40), behind: 0 });
  const tracker = createNodeSyncStatusTracker({ cwd: process.cwd(), runGit: git.runGit, now: () => NOW });
  assert.equal((await tracker.refresh()).state, 'current');
});

test('missing or old reports are not running, which is distinct from a sync warning', () => {
  assert.equal(classifyNodeSyncStatus({}), 'not_running');
  assert.equal(classifyNodeSyncStatus({
    currentHead: 'a'.repeat(40),
    originHead: 'a'.repeat(40),
    processHead: 'a'.repeat(40),
    behind: 0,
    reportedAt: '2026-08-09T11:57:00.000Z',
  }, { now: NOW }), 'not_running');
  assert.equal(normalizeNodeSyncStatus({
    currentHead: 'a'.repeat(40),
    originHead: 'a'.repeat(40),
    processHead: 'a'.repeat(40),
    behind: 0,
    reportedAt: '2026-08-09T12:00:00.000Z',
  }, { now: NOW }).state, 'current');
});

test('dashboard places node sync detail in Account > Network and filters sidebar warnings', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const sidebarStart = dashboard.indexOf('<div id="server-status-bar"');
  const sidebarEnd = dashboard.indexOf('<!-- Sidebar collapse/expand toggle', sidebarStart);
  const sidebar = dashboard.slice(sidebarStart, sidebarEnd);
  const accountStart = dashboard.indexOf("${panel('network', `");
  const accountEnd = dashboard.indexOf("${panel('billing', `", accountStart);
  const accountNetwork = dashboard.slice(accountStart, accountEnd);
  const rendererStart = dashboard.indexOf('function _renderNodeSyncStatusIndicator()');
  const rendererEnd = dashboard.indexOf('async function _pollRelayStatus()', rendererStart);
  const renderer = dashboard.slice(rendererStart, rendererEnd);

  assert.doesNotMatch(sidebar, /node-sync-settings-detail|Node sync<\/div>/i);
  assert.doesNotMatch(sidebar, /id="node-sync-sidebar-warning"/);
  assert.match(accountNetwork, /id="node-sync-settings-detail"/);
  assert.match(dashboard, /current: Object\.freeze\(\{ label: 'CURRENT', color: '#4d9b62'/);
  assert.match(dashboard, /not_running: Object\.freeze\(\{ label: 'NOT RUNNING'/);
  assert.match(dashboard, /behind: Object\.freeze\(\{ label: 'BEHIND'/);
  assert.match(dashboard, /pulled_not_restarted: Object\.freeze\(\{ label: 'PULLED, NOT RESTARTED'/);
  assert.match(dashboard, /divergence: Object\.freeze\(\{ label: 'BRANCH DIVERGENCE', color: '#b91c1c'/);
  assert.match(dashboard, /not_running: Object\.freeze\(\{ label: 'NOT RUNNING', color: '#8f8178'/);
  assert.match(renderer, /if \(!_devModeEnabled\)\s*\{\s*return;/);
  assert.match(renderer, /node-sync-settings-detail/);
  assert.doesNotMatch(renderer, /sidebar-warning|warningHost/);
});

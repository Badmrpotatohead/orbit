import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repoRoot = resolve(import.meta.dirname, '..');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadSource() {
  return readFileSync(resolve(repoRoot, 'src/relay-client.js'), 'utf8');
}

function loadRequester() {
  const sent = [];
  const logs = [];
  const pending = new Map();
  const context = {
    WebSocket: { OPEN: 1 },
    _ws: { readyState: 1 },
    _nodeName: 'requester-label',
    _pendingGitInfoRequests: pending,
    GITINFO_REQUEST_MAX_TIMEOUT_MS: 60_000,
    GITINFO_REQUEST_BASE_TIMEOUT_MS: 5_000,
    GITINFO_REQUEST_PER_SLUG_TIMEOUT_MS: 2_000,
    getSivantsNodeId: () => 'requester-node-id',
    setTimeout,
    clearTimeout,
    sendRelayMessage: message => {
      sent.push(message);
      return true;
    },
    log: message => logs.push(message),
  };
  const code = [extractFunction(loadSource(), 'requestProjectsGitInfo'), '({ requestProjectsGitInfo });'].join('\n');
  const { requestProjectsGitInfo } = vm.runInNewContext(code, context);
  return { requestProjectsGitInfo, pending, sent, logs };
}

function loadResponder() {
  const sent = [];
  const logs = [];
  const context = {
    _gitInfoForSlug: async slug => ({ slug, gitRemote: `https://${slug}.git`, gitBranch: 'main', dirty: false, exists: true }),
    sendRelayMessage: message => {
      sent.push(message);
      return true;
    },
    log: message => logs.push(message),
  };
  const code = [extractFunction(loadSource(), '_handleProjectsGitInfoRequest'), '({ _handleProjectsGitInfoRequest });'].join('\n');
  const { _handleProjectsGitInfoRequest } = vm.runInNewContext(code, context);
  return { _handleProjectsGitInfoRequest, sent, logs };
}

test('git-info requester includes label and stable sender identity', async () => {
  const harness = loadRequester();
  const resultPromise = harness.requestProjectsGitInfo('responder-id', ['orbit'], { timeoutMs: 1_000 });

  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].sourceNode, 'requester-label');
  assert.equal(harness.sent[0].sourceNodeId, 'requester-node-id');
  assert.equal(harness.sent[0].targetNode, 'responder-id');

  const pending = harness.pending.get(harness.sent[0].correlationId);
  clearTimeout(pending.timer);
  pending.resolve([{ slug: 'orbit', gitRemote: 'https://orbit.git', gitBranch: 'main', dirty: false, exists: true }]);
  assert.deepEqual(await resultPromise, [{ slug: 'orbit', gitRemote: 'https://orbit.git', gitBranch: 'main', dirty: false, exists: true }]);
});

test('git-info responder routes by sender id and logs the resolved target', async () => {
  const harness = loadResponder();

  await harness._handleProjectsGitInfoRequest({
    target: 'responder-self',
    sourceNode: 'requester-label',
    sourceNodeId: 'requester-node-id',
    correlationId: 'corr-1',
    slugs: ['orbit', 'other'],
  });

  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].target, 'requester-node-id');
  assert.equal(harness.sent[0].targetNode, 'requester-node-id');
  assert.match(harness.logs.at(-1), /result sent to requester-node-id for 2 slug\(s\)/);
});

test('git-info responder drops requests without sender identity', async () => {
  const harness = loadResponder();

  await harness._handleProjectsGitInfoRequest({
    target: 'responder-self',
    correlationId: 'corr-forged',
    slugs: ['orbit'],
  });

  assert.deepEqual(harness.sent, []);
  assert.match(harness.logs[0], /missing sender identity; dropping request/);
});

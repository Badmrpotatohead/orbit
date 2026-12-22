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
  const source = loadSource();
  const sent = [];
  const pendingLists = new Map();
  const pendingImports = new Map();
  const context = {
    _nodeName: 'requester-label',
    _pendingVaultLists: pendingLists,
    _pendingVaultImports: pendingImports,
    _vaultPullHooks: null,
    _vaultRequesterHooks: {
      send: message => sent.push(message),
      generateEphemeralKeypair: () => ({ publicKeySpkiB64: 'requester-pub' }),
    },
    getSivantsNodeId: () => 'requester-node-id',
    setTimeout,
    clearTimeout,
  };
  const code = [
    extractFunction(source, '_vaultSend'),
    extractFunction(source, '_relaySenderIdentity'),
    extractFunction(source, '_vaultTranscriptNodeIdentity'),
    extractFunction(source, '_newRelayCorrelationId'),
    extractFunction(source, '_vaultRequesterDeps'),
    extractFunction(source, 'requestVaultList'),
    extractFunction(source, 'importVaultKeys'),
    '({ requestVaultList, importVaultKeys });',
  ].join('\n');
  const { requestVaultList, importVaultKeys } = vm.runInNewContext(code, context);
  return { requestVaultList, importVaultKeys, pendingLists, pendingImports, sent };
}

function loadResponder() {
  const source = loadSource();
  const sent = [];
  const logs = [];
  const context = {
    _nodeName: 'responder-label',
    _vaultPullHooks: {
      send: message => sent.push(message),
      listSecrets: () => [{ service: 'github', label: 'GitHub', project_id: null }],
      importPublicSpkiB64: key => key,
      generateEphemeralKeypair: () => ({ publicKeySpkiB64: 'responder-pub' }),
      verificationCode: () => '123456',
      requestUserApproval: async () => true,
      getSecret: () => 'secret-value',
      seal: () => ({ sealed: true }),
      log: message => logs.push(message),
    },
    _vaultRequesterHooks: null,
    _activeVaultPulls: new Set(),
    _getRelayAccountId: () => 'account-1',
    getSivantsNodeId: () => 'responder-node-id',
    _ws: null,
    listSecrets: () => [{ service: 'github', label: 'GitHub', project_id: null }],
    log: message => logs.push(message),
  };
  const code = [
    extractFunction(source, '_vaultSend'),
    extractFunction(source, '_relaySenderIdentity'),
    extractFunction(source, '_relayReplyTarget'),
    extractFunction(source, '_vaultTranscriptNodeIdentity'),
    extractFunction(source, '_vaultDisplayNodeLabel'),
    extractFunction(source, '_respondVaultList'),
    extractFunction(source, '_handleVaultPull'),
    '({ _respondVaultList, _handleVaultPull });',
  ].join('\n');
  const handlers = vm.runInNewContext(code, context);
  return { ...handlers, context, sent, logs };
}

test('vault requester includes stable sender identity on list and pull', async () => {
  const harness = loadRequester();

  const listPromise = harness.requestVaultList('responder-node');
  const listMessage = harness.sent[0];
  assert.equal(listMessage.sourceNode, 'requester-label');
  assert.equal(listMessage.sourceNodeId, 'requester-node-id');
  assert.equal(listMessage.target, 'responder-node');
  const listPending = harness.pendingLists.get(listMessage.correlationId);
  clearTimeout(listPending.timer);
  listPending.resolve([]);
  await listPromise;

  const importPromise = harness.importVaultKeys('responder-node', ['github']);
  const pullMessage = harness.sent[1];
  assert.equal(pullMessage.type, 'vault:pull');
  assert.equal(pullMessage.sourceNode, 'requester-label');
  assert.equal(pullMessage.sourceNodeId, 'requester-node-id');
  assert.equal(pullMessage.target, 'responder-node');
  const importPending = harness.pendingImports.get(pullMessage.correlationId);
  clearTimeout(importPending.timer);
  importPending.reject(new Error('test-complete'));
  await assert.rejects(importPromise, /test-complete/);
});

test('vault responder routes list and import replies by sender identity', async () => {
  const harness = loadResponder();
  const request = {
    target: 'responder-node-id',
    sourceNode: 'requester-label',
    sourceNodeId: 'requester-node-id',
    correlationId: 'corr-1',
    ephPubKey: 'requester-pub',
    services: ['github'],
  };

  harness._respondVaultList({ ...request, type: 'vault:list' });
  assert.equal(harness.sent[0].type, 'vault:list:result');
  assert.equal(harness.sent[0].target, 'requester-node-id');
  assert.notEqual(harness.sent[0].target, request.target);

  await harness._handleVaultPull({ ...request, type: 'vault:pull', correlationId: 'corr-2' });
  assert.deepEqual(harness.sent.slice(1).map(message => [message.type, message.target]), [
    ['vault:pull:ack', 'requester-node-id'],
    ['vault:push', 'requester-node-id'],
  ]);

  harness.context._vaultPullHooks.requestUserApproval = async () => false;
  await harness._handleVaultPull({ ...request, type: 'vault:pull', correlationId: 'corr-3' });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.sent.at(-1))), {
    type: 'vault:cancel',
    target: 'requester-node-id',
    correlationId: 'corr-3',
    reason: 'DENIED',
  });

  harness.context._vaultPullHooks.importPublicSpkiB64 = () => { throw new Error('bad key'); };
  await harness._handleVaultPull({ ...request, type: 'vault:pull', correlationId: 'corr-4' });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.sent.at(-1))), {
    type: 'vault:error',
    target: 'requester-node-id',
    correlationId: 'corr-4',
    code: 'BAD_REQUEST',
  });
});

test('vault responder warns and drops requests without sender identity', () => {
  const harness = loadResponder();
  harness._respondVaultList({ type: 'vault:list', target: 'responder-self', correlationId: 'corr-missing' });
  assert.deepEqual(harness.sent, []);
  assert.match(harness.logs[0], /WARN: vault:list ignored — missing sender identity/);
  assert.match(harness.logs[0], /correlationId=corr-missing/);
});

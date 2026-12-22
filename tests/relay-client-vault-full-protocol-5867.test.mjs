import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { isMachineSpecificVaultService } from '../src/vault-transfer-policy.js';
import { isSystemVaultService } from '../src/vault.js';
import {
  generateEphemeralKeypair,
  importPublicSpkiB64,
  open,
  seal,
  verificationCode,
} from '../src/vault-transfer-crypto.js';

const repoRoot = resolve(import.meta.dirname, '..');
const relaySource = readFileSync(resolve(repoRoot, 'src/relay-client.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(relaySource);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const openBrace = relaySource.indexOf('{', relaySource.indexOf(')', start));
  let depth = 0;
  for (let i = openBrace; i < relaySource.length; i += 1) {
    if (relaySource[i] === '{') depth += 1;
    if (relaySource[i] === '}') {
      depth -= 1;
      if (depth === 0) return relaySource.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function loadRequester({ nodeLabel, nodeId, accountId, sent, writes }) {
  const context = {
    isMachineSpecificVaultService, isSystemVaultService,
    _nodeName: nodeLabel,
    _testSenderNodeId: nodeId,
    _pendingVaultImports: new Map(),
    _vaultPullHooks: null,
    _vaultRequesterHooks: {
      nodeName: nodeLabel,
      generateEphemeralKeypair,
      verificationCode,
      open,
      setSecret: (service, value, label, scope) => {
        assert.equal(typeof value, 'string');
        writes.push({ service, label, scope });
      },
      listSecrets: () => [],
      getSecretStatus: () => ({ status: 'not_found' }),
      send: message => sent.push(structuredClone(message)),
    },
    _getRelayAccountId: () => accountId,
    getSivantsNodeId: () => nodeId,
    setTimeout,
    clearTimeout,
  };
  const code = [
    '_pendingVaultLists = new Map();',
    extractFunction('_vaultSend'),
    extractFunction('_relaySenderIdentity'),
    extractFunction('_vaultTranscriptNodeIdentity'),
    extractFunction('_newRelayCorrelationId'),
    extractFunction('_vaultRequesterDeps'),
    extractFunction('_sameVaultSource'),
    extractFunction('_validVaultImportBundle'),
    extractFunction('_vaultServiceExists'),
    extractFunction('_failImport'),
    extractFunction('_finishImport'),
    extractFunction('_handleVaultPullAck'),
    extractFunction('_handleVaultPush'),
    extractFunction('importVaultKeys'),
    '({ importVaultKeys, _handleVaultPullAck, _handleVaultPush });',
  ].join('\n');
  return vm.runInNewContext(code, context);
}

function loadResponder({ nodeLabel, nodeId, accountId, sent, approvals, logs, secretValue }) {
  const context = {
    isMachineSpecificVaultService, isSystemVaultService,
    _nodeName: nodeLabel,
    _testSenderNodeId: nodeId,
    _vaultRequesterHooks: null,
    _activeVaultPulls: new Set(),
    _getRelayAccountId: () => accountId,
    getSivantsNodeId: () => nodeId,
    _ws: null,
    _vaultPullHooks: {
      send: message => sent.push(structuredClone(message)),
      listSecrets: () => [{ service: 'github', label: 'GitHub', project_id: 'orbit' }],
      getSecret: (_service, projectId) => projectId === 'orbit' ? secretValue : null,
      requestUserApproval: async payload => {
        approvals.push(structuredClone(payload));
        return true;
      },
      generateEphemeralKeypair,
      importPublicSpkiB64,
      verificationCode,
      seal,
      log: message => logs.push(message),
    },
    log: message => logs.push(message),
  };
  const code = [
    extractFunction('_vaultSend'),
    extractFunction('_relaySenderIdentity'),
    extractFunction('_relayReplyTarget'),
    extractFunction('_vaultTranscriptNodeIdentity'),
    extractFunction('_vaultDisplayNodeLabel'),
    extractFunction('_handleVaultPull'),
    '_handleVaultPull;',
  ].join('\n');
  return vm.runInNewContext(code, context);
}

test('stable relay IDs and human labels share one real vault-transfer transcript', async () => {
  const requesterLabel = 'Requester Workstation';
  const requesterId = '11111111-1111-4111-8111-111111111111';
  const sourceLabel = 'Source Desktop';
  const sourceId = '22222222-2222-4222-8222-222222222222';
  const accountId = 'account-full-protocol';
  const secretValue = randomBytes(32).toString('base64url');
  const requesterSent = [];
  const responderSent = [];
  const approvals = [];
  const writes = [];
  const logs = [];
  let requesterCode = null;

  const requester = loadRequester({
    nodeLabel: requesterLabel,
    nodeId: requesterId,
    accountId,
    sent: requesterSent,
    writes,
  });
  const responder = loadResponder({
    nodeLabel: sourceLabel,
    nodeId: sourceId,
    accountId,
    sent: responderSent,
    approvals,
    logs,
    secretValue,
  });

  const importPromise = requester.importVaultKeys(sourceId, ['github'], {
    timeoutMs: 1_000,
    onCode: code => { requesterCode = code; },
  });
  const pull = requesterSent[0];
  assert.equal(pull.target, sourceId);
  assert.equal(pull.sourceNode, requesterLabel);
  assert.equal(pull.sourceNodeId, requesterId);
  assert.notEqual(pull.sourceNode, pull.sourceNodeId);

  await responder(structuredClone(pull));
  const ack = responderSent.find(message => message.type === 'vault:pull:ack');
  const push = responderSent.find(message => message.type === 'vault:push');
  assert.ok(ack, logs.join('\n'));
  assert.ok(push, logs.join('\n'));
  assert.equal(ack.target, requesterId);
  assert.equal(push.target, requesterId);
  assert.equal(ack.sourceNode, sourceLabel);
  assert.equal(ack.sourceNodeId, sourceId);
  assert.notEqual(ack.sourceNode, ack.sourceNodeId);

  requester._handleVaultPullAck({ ...structuredClone(ack), from: sourceId });
  (await requester._handleVaultPush({ ...structuredClone(push), from: sourceId }));

  assert.equal(requesterCode, approvals[0].code);
  assert.equal(approvals[0].requesterNode, requesterLabel);
  assert.notEqual(approvals[0].requesterNode, requesterId);
  assert.deepEqual(JSON.parse(JSON.stringify(await importPromise)), {
    imported: 1,
    skipped: [],
    total: 1,
    failures: [],
  });
  assert.deepEqual(writes, [{ service: 'github', label: 'GitHub', scope: 'orbit' }]);

  const observable = JSON.stringify({
    requesterSent,
    responderSent,
    approvals,
    writes,
    logs,
  });
  assert.equal(observable.includes(secretValue), false);
});

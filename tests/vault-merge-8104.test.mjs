import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createVaultComparer, classifyVaultPair, vaultEntryId } from '../src/vault-compare.js';
import { createVaultMergeManager } from '../src/vault-merge.js';
import { isMachineSpecificVaultService } from '../src/vault-transfer-policy.js';
import * as crypto from '../src/vault-transfer-crypto.js';

const relaySource = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
function extract(name) {
  const start = new RegExp(`(?:async\\s+)?function ${name}\\(`).exec(relaySource).index;
  const body = relaySource.indexOf(') {', start) + 2;
  let depth = 0;
  for (let i = body; i < relaySource.length; i++) {
    if (relaySource[i] === '{') depth++;
    if (relaySource[i] === '}' && --depth === 0) return relaySource.slice(start, i + 1);
  }
  throw new Error('Missing function');
}
function makeNetwork() {
  const nodes = new Map();
  const wire = [], logs = [], approvals = [], codes = [], toasts = [];
  let clock = 1;
  function addNode(id, label) {
    const entries = new Map();
    const read = (service, scope = null) => entries.get(vaultEntryId(service, scope)) || null;
    const list = () => [...entries.values()].map(({ key, ...metadata }) => structuredClone(metadata));
    const write = (service, key, entryLabel, scope = null, options = {}) => {
      const old = read(service, scope);
      entries.set(vaultEntryId(service, scope), { service, key, label: entryLabel || service,
        project_id: scope, disabled: options.disabled ?? old?.disabled ?? false,
        createdAt: old?.createdAt || '2026-01-01', updatedAt: `2026-10-08T00:00:${String(clock++).padStart(2, '0')}Z` });
    };
    let failSync = false;
    const send = message => {
      wire.push(structuredClone(message));
      queueMicrotask(() => {
        const target = nodes.get(message.target);
        if (!target || (target.failSync && message.type === 'vault:sync:prepare')) return;
        target.receive({ ...structuredClone(message), from: id });
      });
    };
    const comparer = createVaultComparer({ identity: () => ({ sourceNodeId: id, sourceNode: label }),
      accountId: () => 'test-account', list, read, send,
      log: m => logs.push(m), toast: m => toasts.push(m) });
    let approve = true;
    const hooks = { ...crypto, listSecrets: list, getSecret: (service, scope) => read(service, scope)?.key,
      getVaultMergeRecord: read, setSecret: write,
      getSecretStatus: (service, scope) => ({ status: read(service, scope) ? 'ok' : 'not_found', value: read(service, scope)?.key }),
      requestUserApproval: async request => { approvals.push(request); return node.approve; },
      senderIdentity: { sourceNodeId: id, sourceNode: label }, accountId: 'test-account', send, log: m => logs.push(m) };
    const context = { ...crypto, _nodeName: label, _testSenderNodeId: id,
      getSivantsNodeId: () => id, _getRelayAccountId: () => 'test-account',
      _vaultPullHooks: hooks, _vaultSyncHooks: hooks, _vaultRequesterHooks: hooks,
      _vaultComparer: comparer, _activeVaultPulls: new Set(), _pendingVaultImports: new Map(),
      _pendingVaultLists: new Map(), _pendingVaultSyncs: new Map(), _incomingVaultSyncs: new Map(),
      isMachineSpecificVaultService, isSystemVaultService: isMachineSpecificVaultService,
      setTimeout, clearTimeout, log: hooks.log };
    const functions = ['_vaultSend', '_relaySenderIdentity', '_relayReplyTarget', '_vaultTranscriptNodeIdentity',
      '_vaultDisplayNodeLabel', '_newRelayCorrelationId', '_vaultRequesterDeps', '_vaultSyncDeps',
      '_vaultSyncSenderIdentity', '_vaultSyncAccountId', '_sameVaultSyncPeer', '_vaultSyncTranscript',
      '_sendVaultSyncResult', '_sameVaultSource', '_handleVaultPullAck', '_handleVaultPush',
      '_handleVaultSyncPrepare', '_handleVaultSyncReady', '_handleVaultSyncWrite', '_handleVaultSyncResult',
      '_finishVaultSync', '_handleVaultCancel', '_handleVaultError', '_validVaultImportBundle',
      '_vaultServiceExists', '_failImport', '_finishImport', '_handleVaultPull', 'importVaultKeys', 'syncVaultEntryToNode'];
    const api = vm.runInNewContext(functions.map(extract).join('\n') + '\n({importVaultKeys, syncVaultEntryToNode, receive(msg) { switch(msg.type) {'
      + Object.entries({ 'vault:pull': '_handleVaultPull', 'vault:pull:ack': '_handleVaultPullAck',
        'vault:push': '_handleVaultPush', 'vault:cancel': '_handleVaultCancel', 'vault:error': '_handleVaultError',
        'vault:sync:prepare': '_handleVaultSyncPrepare', 'vault:sync:ready': '_handleVaultSyncReady',
        'vault:sync:write': '_handleVaultSyncWrite', 'vault:sync:result': '_handleVaultSyncResult' })
        .map(([type, handler]) => `case '${type}': return ${handler}(msg);`).join('')
      + 'default: return _vaultComparer.handle(msg); } } });', context);
    const node = { id, label, entries, read, list, write, comparer, ...api, approve, failSync };
    node.manager = createVaultMergeManager({ compare: target => comparer.request(target),
      import: (target, services, options) => api.importVaultKeys(target, services, { ...options, timeoutMs: 1000 }),
      sync: (target, entry) => api.syncVaultEntryToNode(target, entry, { timeoutMs: 20 }), list, read });
    nodes.set(id, node); return node;
  }
  const a = addNode('pc', 'ChrisPC'), b = addNode('mac', 'Mac mini');
  const secret = () => randomBytes(32).toString('hex');
  const compare = targets => a.manager.compare((targets || [b]).map(n => ({ nodeId: n.id, nodeLabel: n.label })));
  return { a, b, addNode, wire, logs, approvals, codes, toasts, secret, compare };
}
const choice = (row, action = row.defaultAction) => ({ id: row.id, action });
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

test('two in-process vaults classify all states, scopes and exclusions through sealed compare', async () => {
  const n = makeNetwork();
  const value = n.secret();
  for (const node of [n.a, n.b]) { node.write('same', value); node.write('conflict', n.secret()); node.write('disabled', value); }
  n.b.write('disabled', value, 'disabled', null, { disabled: true });
  n.a.write('here', n.secret()); n.b.write('there', n.secret());
  n.a.write('scoped', n.secret(), 'Local scope', 'one'); n.b.write('scoped', n.secret(), 'Remote scope', 'two');
  for (const name of ['sivants-node-id', 'oauth-jwt-secret', 'tunnel_secret', 'bridge_token_x', 'memtrace_license_key', 'anything-provisioned-for']) {
    n.a.write(name, n.secret()); n.b.write(name, n.secret());
  }
  const plan = await n.compare();
  assert.equal(plan.rows.find(r => r.service === 'here').classification, 'only here');
  assert.equal(plan.rows.find(r => r.service === 'there').classification, 'only there');
  assert.equal(plan.rows.find(r => r.service === 'conflict').classification, 'different');
  assert.equal(plan.rows.find(r => r.service === 'disabled').classification, 'disabled on one side');
  assert.equal(plan.rows.find(r => r.service === 'disabled').defaultAction, null);
  assert.equal(plan.rows.find(r => r.service === 'conflict').defaultAction, null);
  assert.equal(plan.rows.some(r => r.service === 'same'), false);
  assert.equal(plan.rows.filter(r => r.service === 'scoped').length, 2);
  assert.equal(plan.excluded.length, 6);
  assert.equal(classifyVaultPair({ fingerprint: 'x', disabled: false }, { fingerprint: 'x', disabled: false }), 'identical');
  const observable = JSON.stringify({ wire: n.wire, logs: n.logs, plan });
  assert.equal(observable.includes(value), false);
  assert.equal(observable.includes(createHash('sha256').update(value).digest('hex')), false);
  assert.equal(observable.includes('fingerprint'), false);
  assert.deepEqual(n.toasts, ['ChrisPC compared its vault with this computer']);
});

test('fresh DH comparisons produce unlinkable fingerprints and refuse forged or stale snapshots', async () => {
  const n = makeNetwork(); n.a.write('x', n.secret()); n.b.write('x', n.secret());
  const first = await n.a.comparer.request('mac'); const second = await n.a.comparer.request('mac');
  assert.notEqual(first.local[0].fingerprint, second.local[0].fingerprint);
  assert.throws(() => n.b.comparer.assertUnchanged(first.compareId, 'other-peer', 'x', null), /EXPIRED/);
  n.b.write('x', n.secret());
  assert.throws(() => n.b.comparer.assertUnchanged(first.compareId, 'pc', 'x', null), /STALE/);
  n.a.write('x', n.secret()); assert.throws(() => first.assertLocal('x', null), /STALE/);
  first.dispose(); second.dispose();
});

test('approved scoped copy-here and copy-there use real import and sync without exposing values', async () => {
  const n = makeNetwork(); const here = n.secret(), there = n.secret();
  n.a.write('here', here, 'Here', 'orbit'); n.b.write('there', there, 'There', 'orbit');
  n.a.write('there', n.secret(), 'Unrelated', null);
  const plan = await n.compare();
  const result = await n.a.manager.apply(plan.sessionId, plan.rows.map(r => choice(r)), code => n.codes.push(code));
  assert.equal(result.summary.updated, 3);
  assert.equal(n.b.read('here', 'orbit').key, here);
  assert.equal(n.a.read('there', 'orbit').key, there);
  assert.equal(n.codes.length, n.approvals.length);
  assert.equal(n.codes[0], n.approvals[0].code);
  const observable = JSON.stringify({ wire: n.wire, logs: n.logs, approvals: n.approvals, result });
  for (const value of [here, there]) {
    assert.equal(observable.includes(value), false);
    assert.equal(observable.includes(createHash('sha256').update(value).digest('hex')), false);
  }
});

test('conflicts require choices; keep remote changes only the chosen scoped row and preserves disabled state', async () => {
  const n = makeNetwork(); const old = n.secret(), remote = n.secret(), unrelated = n.secret();
  n.a.write('x', old, 'Local', 'orbit'); n.a.write('x', unrelated, 'Global', null);
  n.b.write('x', remote, 'Remote', 'orbit', { disabled: true });
  const plan = await n.compare(); const row = plan.rows.find(r => r.scope === 'orbit');
  await assert.rejects(n.a.manager.apply(plan.sessionId, [choice(row, '')]), /Choose an action/);
  assert.equal(n.a.read('x', 'orbit').key, old);
  const result = await n.a.manager.apply(plan.sessionId, [choice(row, 'use:mac')]);
  assert.equal(result.summary.updated, 1);
  assert.equal(n.a.read('x', 'orbit').key, remote);
  assert.equal(n.a.read('x', 'orbit').disabled, true);
  assert.equal(n.a.read('x').key, unrelated);
});

test('keep both saves a named incoming copy, refuses existing aliases, and never overwrites originals', async () => {
  const n = makeNetwork(); const local = n.secret(), remote = n.secret();
  n.a.write('x', local); n.b.write('x', remote);
  let plan = await n.compare(); const row = plan.rows.find(r => r.service === 'x');
  let result = await n.a.manager.apply(plan.sessionId, [choice(row, 'both')]);
  assert.equal(result.summary.updated, 1);
  assert.equal(n.a.read('x').key, local); assert.equal(n.b.read('x').key, remote);
  assert.equal(n.a.read('x-from-mac-mini').key, remote);
  plan = await n.compare(); result = await n.a.manager.apply(plan.sessionId, [choice(plan.rows.find(r => r.service === 'x'), 'both')]);
  assert.equal(result.summary.failed, 1); assert.equal(n.a.read('x-from-mac-mini').key, remote);
});

test('source approval denial and stale destinations fail rows without overwriting', async () => {
  const n = makeNetwork(); n.b.write('remote', n.secret()); n.a.write('local', n.secret());
  const plan = await n.compare(); n.b.approve = false; n.b.write('local', n.secret());
  const protectedValue = n.b.read('local').key;
  const result = await n.a.manager.apply(plan.sessionId, plan.rows.map(r => choice(r)));
  assert.equal(result.summary.failed, 2); assert.equal(n.a.read('remote'), null);
  assert.equal(n.b.read('local').key, protectedValue);
});

test('failed rows can retry while successful rows are not applied again', async () => {
  const n = makeNetwork(); n.a.write('local', n.secret()); n.b.write('remote', n.secret());
  const plan = await n.compare(); n.b.failSync = true;
  const choices = plan.rows.map(r => choice(r));
  const first = await n.a.manager.apply(plan.sessionId, choices);
  assert.equal(first.summary.failed, 1); assert.equal(first.summary.updated, 1);
  n.b.failSync = false;
  const second = await n.a.manager.apply(plan.sessionId, choices);
  assert.equal(second.summary.updated, 2); assert.equal(n.approvals.length, 1);
});

test('three-node conflicts show every version in one row and copy the explicitly selected winner', async () => {
  const n = makeNetwork(); const c = n.addNode('linux', 'Linux');
  n.a.write('x', n.secret()); n.b.write('x', n.secret()); c.write('x', n.secret());
  const winner = c.read('x').key;
  const plan = await n.compare([n.b, c]);
  assert.equal(plan.rows.length, 1); assert.equal(plan.rows[0].versions.length, 3);
  assert.equal(plan.rows[0].defaultAction, null);
  const result = await n.a.manager.apply(plan.sessionId, [choice(plan.rows[0], 'use:linux')]);
  assert.equal(result.summary.updated, 1);
  assert.equal(n.a.read('x').key, winner); assert.equal(n.b.read('x').key, winner);
});

test('remote-only versions with distinct DH keys require an explicit choice', async () => {
  const n = makeNetwork(); const c = n.addNode('linux', 'Linux');
  n.b.write('x', n.secret()); c.write('x', n.secret());
  const plan = await n.compare([n.b, c]);
  assert.equal(plan.rows[0].classification, 'different'); assert.equal(plan.rows[0].defaultAction, null);
});

test('static merge UI has no conflict fallback and handles streaming codes, retries and escaped metadata', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = html.indexOf('let _vaultMerge = null;');
  const end = html.indexOf('// ── #B3 — Vault import', start);
  const source = html.slice(start, end);
  new vm.Script(source);
  const context = { document: { getElementById: () => null }, _vaultMerge: null, Date,
    fetch() {}, safeFetch() {}, esc() {}, showToast() {}, openModal() {}, vaultPaintAll() {}, state: {} };
  vm.createContext(context); vm.runInContext(source + '\nthis.setMerge = value => { _vaultMerge = value; };', context);
  const model = { busy: false, rows: [{ classification: 'different', id: 'x', versions: [
    { nodeId: 'local', updatedAt: '2026-01-01' }, { nodeId: 'mac', updatedAt: '2026-02-01' } ] },
    { classification: 'disabled on one side', id: 'd', versions: [] }], choices: ['', ''], results: {} };
  context.setMerge(model); context.vaultMergeNewest();
  assert.equal(model.choices[0], 'use:mac'); assert.equal(model.choices[1], '');
  assert.match(source, /row\.defaultAction \|\| ''/);
  assert.match(source, /Retry failed rows/); assert.match(source, /Verification code:/);
  assert.match(source, /esc\(v\.last4/); assert.match(source, /aria-disabled="true"/);
  assert.match(source, /Use the newest for all conflicts/);
});

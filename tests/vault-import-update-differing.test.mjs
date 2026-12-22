import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  __handleVaultMsgForTests,
  __setVaultRequesterTestHooks,
  importVaultKeys,
  applyVaultImportUpdates,
  discardVaultImportUpdates,
} from '../src/relay-client.js';
import { verificationCode } from '../src/vault-transfer-crypto.js';

// A tiny in-memory vault keyed by service + scope, shaped like getVaultMergeRecord.
function makeVault(initial) {
  const records = new Map(initial.map(r => [`${r.service}\u0000${r.scope ?? ''}`, { ...r }]));
  return {
    records,
    get: (service, scope = null) => {
      const r = records.get(`${service}\u0000${scope ?? ''}`);
      return r ? { key: r.key, label: r.label, disabled: r.disabled === true } : null;
    },
    set: (service, key, label, scope = null, options = {}) => {
      const k = `${service}\u0000${scope ?? ''}`;
      const prev = records.get(k) || {};
      records.set(k, { service, scope, key, label, disabled: typeof options.disabled === 'boolean' ? options.disabled : prev.disabled === true });
    },
  };
}

function harness(vault, opened) {
  const sends = [];
  const writes = [];
  __setVaultRequesterTestHooks({
    nodeName: 'requester-node',
    generateEphemeralKeypair: () => ({ publicKeySpkiB64: 'requester-public-key', privateKey: {} }),
    verificationCode,
    open: () => opened.map(o => ({ ...o })),
    setSecret: async (service, value, label, scope, options) => { writes.push({ service, scope }); vault.set(service, value, label, scope, options); },
    listSecrets: () => [...vault.records.values()].map(r => ({ service: r.service, label: r.label, scope: r.scope })),
    getSecretStatus: () => ({ status: 'not_found' }),
    getVaultMergeRecord: (service, scope) => vault.get(service, scope),
    send: obj => sends.push(JSON.parse(JSON.stringify(obj))),
    log: () => {},
  });
  return { sends, writes };
}

async function runImport(h, slugs) {
  const promise = importVaultKeys('backup-pc', slugs, { timeoutMs: 1000 });
  const correlationId = h.sends[0].correlationId;
  await __handleVaultMsgForTests({ type: 'vault:pull:ack', from: 'backup-pc', correlationId, sourcePubKey: 'source-public-key' });
  await __handleVaultMsgForTests({ type: 'vault:push', from: 'backup-pc', correlationId, sealed: { data: 'sealed' } });
  return promise;
}

afterEach(() => { __setVaultRequesterTestHooks(null); });

test('import flags a key whose value differs, without overwriting it or exposing the value', async () => {
  const vault = makeVault([
    { service: 'elevenlabs', scope: null, key: 'old-eleven', label: 'ElevenLabs' },
    { service: 'openai', scope: null, key: 'same-openai', label: 'OpenAI' },
  ]);
  const h = harness(vault, [
    { service: 'elevenlabs', label: 'ElevenLabs', value: 'new-eleven', scope: null },
    { service: 'openai', label: 'OpenAI', value: 'same-openai', scope: null },
  ]);
  const result = await runImport(h, ['elevenlabs', 'openai']);

  assert.equal(result.imported, 0);
  assert.deepEqual(result.skipped, [
    { service: 'elevenlabs', label: 'ElevenLabs', scope: null, differs: true },
    { service: 'openai', label: 'OpenAI', scope: null },
  ]);
  assert.equal(typeof result.updateToken, 'string');
  assert.equal(vault.get('elevenlabs').key, 'old-eleven', 'import never overwrites');
  assert.equal(JSON.stringify(result).includes('new-eleven'), false, 'result carries no secret values');
  assert.deepEqual(h.writes, []);
  discardVaultImportUpdates(result.updateToken);
});

test('no token when every existing key matches', async () => {
  const vault = makeVault([{ service: 'openai', scope: null, key: 'same', label: 'OpenAI' }]);
  const h = harness(vault, [{ service: 'openai', label: 'OpenAI', value: 'same', scope: null }]);
  const result = await runImport(h, ['openai']);
  assert.equal(result.updateToken, undefined);
  assert.deepEqual(result.skipped, [{ service: 'openai', label: 'OpenAI', scope: null }]);
});

test('applying the update writes the held value, keeps the disabled state, and is one-shot', async () => {
  const vault = makeVault([{ service: 'elevenlabs', scope: 'lanternwake', key: 'old', label: 'ElevenLabs', disabled: true }]);
  const h = harness(vault, [{ service: 'elevenlabs', label: 'ElevenLabs', value: 'new', scope: 'lanternwake' }]);
  const { updateToken } = await runImport(h, ['elevenlabs']);

  const out = await applyVaultImportUpdates(updateToken, [{ service: 'elevenlabs', scope: 'lanternwake' }]);
  assert.deepEqual(out, { updated: [{ service: 'elevenlabs', label: 'ElevenLabs', scope: 'lanternwake' }], failures: [] });
  assert.equal(vault.get('elevenlabs', 'lanternwake').key, 'new');
  assert.equal(vault.get('elevenlabs', 'lanternwake').disabled, true);
  await assert.rejects(applyVaultImportUpdates(updateToken, [{ service: 'elevenlabs', scope: 'lanternwake' }]), /UPDATE_EXPIRED/);
});

test('only keys the import held can be updated, and unpicked keys stay as they were', async () => {
  const vault = makeVault([
    { service: 'elevenlabs', scope: null, key: 'old-e', label: 'ElevenLabs' },
    { service: 'stripe', scope: null, key: 'old-s', label: 'Stripe' },
  ]);
  const h = harness(vault, [
    { service: 'elevenlabs', label: 'ElevenLabs', value: 'new-e', scope: null },
    { service: 'stripe', label: 'Stripe', value: 'new-s', scope: null },
  ]);
  const { updateToken } = await runImport(h, ['elevenlabs', 'stripe']);
  const out = await applyVaultImportUpdates(updateToken, [{ service: 'elevenlabs', scope: null }, { service: 'github', scope: null }]);
  assert.deepEqual(out.updated.map(u => u.service), ['elevenlabs']);
  assert.deepEqual(out.failures, [{ service: 'github', scope: null, reason: 'NOT_OFFERED' }]);
  assert.equal(vault.get('stripe').key, 'old-s');
});

test('a key changed here after the import is refused, not overwritten', async () => {
  const vault = makeVault([{ service: 'elevenlabs', scope: null, key: 'old', label: 'ElevenLabs' }]);
  const h = harness(vault, [{ service: 'elevenlabs', label: 'ElevenLabs', value: 'from-backup', scope: null }]);
  const { updateToken } = await runImport(h, ['elevenlabs']);
  vault.set('elevenlabs', 'typed-by-hand', 'ElevenLabs', null);

  const out = await applyVaultImportUpdates(updateToken, [{ service: 'elevenlabs', scope: null }]);
  assert.deepEqual(out.updated, []);
  assert.equal(out.failures[0].reason, 'CHANGED_SINCE_IMPORT');
  assert.equal(vault.get('elevenlabs').key, 'typed-by-hand');
});

test('discard drops the held values so a later update is refused', async () => {
  const vault = makeVault([{ service: 'elevenlabs', scope: null, key: 'old', label: 'ElevenLabs' }]);
  const h = harness(vault, [{ service: 'elevenlabs', label: 'ElevenLabs', value: 'new', scope: null }]);
  const { updateToken } = await runImport(h, ['elevenlabs']);
  assert.equal(discardVaultImportUpdates(updateToken), true);
  assert.equal(discardVaultImportUpdates(updateToken), false);
  await assert.rejects(applyVaultImportUpdates(updateToken, [{ service: 'elevenlabs', scope: null }]), /UPDATE_EXPIRED/);
  assert.equal(vault.get('elevenlabs').key, 'old');
});

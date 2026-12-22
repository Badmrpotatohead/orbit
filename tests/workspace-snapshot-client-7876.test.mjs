import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/modules/workspace-snapshot-client.js', import.meta.url), 'utf8');
const nodeA = '11111111-1111-4111-8111-111111111111';
const nodeB = '22222222-2222-4222-8222-222222222222';

function setup() {
  let current = { nodeId: nodeA, nodeLabel: 'Backup PC', generation: 0, online: true, isLocal: false };
  let listener;
  const selection = {
    snapshot: () => current, capture: () => current,
    isCurrent: captured => captured.nodeId === current.nodeId && captured.generation === current.generation,
    key: (project = '', run = '') => JSON.stringify([current.nodeId, project, run]),
    subscribe: fn => { listener = fn; fn(current); },
  };
  const context = { globalThis: {}, URLSearchParams };
  runInNewContext(source, context);
  return {
    create: context.globalThis.createWorkspaceSnapshotClient,
    selection,
    switchNode: () => { current = { nodeId: nodeB, nodeLabel: 'Mac', generation: 1, online: true, isLocal: false }; listener(current); },
  };
}

test('client reuses target cursor, namespaces colliding queue rows, and resets on node switch', async () => {
  const { create, selection, switchNode } = setup();
  const urls = [];
  const snapshots = [];
  const reconciles = [];
  const client = create({ selection,
    fetchImpl: async url => {
      urls.push(url);
      const at = urls.length;
      return { ok: true, json: async () => ({ ok: true, sequence: { instanceId: 'boot-1', seq: at, floorSeq: 1, gap: at === 1, reason: 'initial' }, events: [], queue: { id: 7 }, log: { fileId: 'log-1', nextOffset: 10, text: 'output' } }) };
    },
    onSnapshot: value => snapshots.push(value), onReconcile: value => reconciles.push(value),
  });
  await client.poll({ project: 'orbit', queueRowId: 7 });
  await client.poll({ project: 'orbit', queueRowId: 7 });
  assert.equal(reconciles.length, 1);
  assert.match(urls[1], /afterSeq=1/);
  assert.match(urls[1], /logOffset=10/);
  assert.equal(snapshots[0].queueIdentity, JSON.stringify([nodeA, 'orbit', 'q7']));
  switchNode();
  await client.poll({ project: 'orbit', queueRowId: 7 });
  assert.doesNotMatch(urls[2], /afterSeq=/);
  assert.equal(snapshots[2].queueIdentity, JSON.stringify([nodeB, 'orbit', 'q7']));
});

test('client discards a remote response after selection changes mid-request', async () => {
  const { create, selection, switchNode } = setup();
  let release;
  const seen = [];
  const client = create({ selection,
    fetchImpl: () => new Promise(resolve => { release = () => resolve({ ok: true, json: async () => ({ ok: true, sequence: { seq: 1 }, events: [] }) }); }),
    onSnapshot: value => seen.push(value), onReconcile: value => seen.push(value),
  });
  const pending = client.poll({ project: 'orbit' });
  switchNode();
  release();
  assert.equal(await pending, null);
  assert.equal(seen.length, 0);
});

test('different row and diary polls serialize without discarding either requested slice', async () => {
  const { create, selection } = setup();
  const urls = [];
  let releaseFirst;
  const client = create({ selection, fetchImpl: url => {
    urls.push(url);
    if (urls.length === 1) return new Promise(resolve => { releaseFirst = () => resolve({ ok: true, json: async () => ({ ok: true, sequence: { instanceId: 'boot', seq: 4 }, events: [] }) }); });
    return Promise.resolve({ ok: true, json: async () => ({ ok: true, sequence: { instanceId: 'boot', seq: 5 }, events: [], diaries: [] }) });
  }, onSnapshot: () => {}, onReconcile: () => {} });
  const queue = client.poll({ project: 'orbit', queueRowId: 7 });
  const diary = client.poll({ project: 'orbit', diaryRunId: 'run-1', includeDiaries: true });
  assert.equal(urls.length, 1);
  releaseFirst();
  await Promise.all([queue, diary]);
  assert.equal(urls.length, 2);
  assert.match(urls[0], /queueRowId=7/);
  assert.match(urls[1], /diaryRunId=run-1/);
  assert.match(urls[1], /includeDiaries=1/);
  assert.match(urls[1], /afterSeq=4/);
});

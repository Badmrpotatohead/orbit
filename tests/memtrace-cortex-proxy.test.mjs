import test from 'node:test';
import assert from 'node:assert/strict';
import { MemtraceProxy } from '../src/memtrace-proxy.js';

function makeProxy() {
  return new MemtraceProxy({ cwd: process.cwd(), log: () => {} });
}

test('decision recall is gated by daemonRunning and a fresh Cortex snapshot', async () => {
  const proxy = makeProxy();
  const calls = [];
  proxy._fetchJson = async path => {
    calls.push(path);
    if (path === '/api/cortex/status') return { ok: true, data: { daemonRunning: true, snapshotState: 'loading' } };
    return { ok: true, data: { decisions: [{ id: '1', title: 'must not be read while warming' }] } };
  };
  const warming = await proxy.recallDecisions({ query: 'rules' });
  assert.equal(warming.warmingUp, true);
  assert.deepEqual(calls, ['/api/cortex/status']);

  proxy._fetchJson = async path => path === '/api/cortex/status'
    ? { ok: true, data: { daemonRunning: true, snapshotState: 'fresh' } }
    : { ok: true, data: { decisions: [{ id: '7', title: 'Queue rule' }] } };
  const fresh = await proxy.recallDecisions({ query: 'queue' });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.data.decisions[0].id, '7');
});

test('decision detail uses the decision id for both verified Cortex calls', async () => {
  const proxy = makeProxy();
  const calls = [];
  proxy._callCortexMcpTool = async (name, args) => {
    calls.push({ name, args });
    return { ok: true, data: { tool: name } };
  };
  const response = await proxy.getDecisionDetail({ decision_id: '15535129900419482268' });
  assert.equal(response.ok, true);
  assert.deepEqual(calls, [
    { name: 'verify_intent', args: { decision_id: '15535129900419482268' } },
    { name: 'get_arc', args: { decision_id: '15535129900419482268' } },
  ]);
  assert.equal(response.data.decision_id, '15535129900419482268');
});

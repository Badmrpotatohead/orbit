import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readAccountAssistantUsage } from '../src/account-assistant-usage.js';
const status = { access: { allowed: true }, usage_window: {
  scope:'account',authority:'sivants_api',unit:'usd',seconds:18000,status:'available',
  limit:.02,used:.01,reserved:.005,remaining:.005,next_release_at:'2026-10-14T05:00:00Z',measured_at:'2026-10-14T00:00:00Z' } };

test('separate nodes display the same server usage including outstanding holds', async () => {
  let calls = 0;
  const fetchFn = async (url,options) => {
    assert.equal(url,'https://api.sivants.com/assistant/status');
    assert.equal(options.headers.Authorization,'Bearer fixture');
    calls++; return Response.json(status);
  };
  const one = await readAccountAssistantUsage({jwt:'fixture',fetchFn});
  const two = await readAccountAssistantUsage({jwt:'fixture',fetchFn});
  assert.deepEqual(one,two); assert.equal(calls,2);
  assert.equal(one.spentUsd,.015); assert.equal(one.remainingUsd,.005);
  assert.equal(one.usedFraction,.75); assert.equal(one.windowHours,5);
  assert.equal(one.scope,'account');
});

test('network, auth and malformed status cannot fabricate fresh headroom', async () => {
  await assert.rejects(readAccountAssistantUsage({}),{ status:401 });
  await assert.rejects(readAccountAssistantUsage({jwt:'fixture',fetchFn:async()=>{throw Error('offline');}}),/offline/);
  await assert.rejects(readAccountAssistantUsage({jwt:'fixture',fetchFn:async()=>new Response('',{status:503})}),{ status:503 });
  await assert.rejects(readAccountAssistantUsage({jwt:'fixture',fetchFn:async()=>Response.json({usage_window:{remaining:99}})}),/invalid status/);
});

test('server exhaustion reaches the indicator; local cap is no longer a chat admission authority', async () => {
  const state = await readAccountAssistantUsage({jwt:'fixture',fetchFn:async()=>Response.json({ ...status,
    usage_window:{...status.usage_window,status:'exhausted',remaining:0,used:.02,reserved:0} })});
  assert.equal(state.blocked,true); assert.equal(state.remainingUsd,0);
  const chat = readFileSync(new URL('../src/chat.js',import.meta.url),'utf8');
  assert.equal(chat.includes('spendGate.assertApolloChatRollingAllowed()'),false);
  const server = readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
  const route = server.slice(server.indexOf("app.get('/api/apollo/chat-usage-state'"),server.indexOf('// Owner action: "raise ceiling for today"'));
  assert.match(route,/readAccountAssistantUsage\(\{ jwt: resolveSivantsJwt\(\) \}\)/);
  assert.doesNotMatch(route,/getApolloChatRollingState/);
});

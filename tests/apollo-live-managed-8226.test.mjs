import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createMeetingCapture } from '../src/plugins/meeting-capture.js';
import { createMeetingAgentAdapter } from '../src/plugins/meeting-agent.js';
const require = createRequire(import.meta.url);
const { ManagedProvider, captureStatus } = require('../defaults/plugins/orbit-apollo-live/managed-provider.js');
const id = '10000000-0000-4000-8000-000000000001';

test('public voice uses the managed paid endpoint only after opt-in and is muted independently', async () => {
  const calls = [];
  let enabled = true;
  const p = new ManagedProvider({ publicVoice: true, requestKey: 'voice', api: { meetingCapture: async (op,input) => {
    calls.push({op,input});
    if (op === 'events') return { session: { id, state:'active', public_voice:enabled }, cursor:1,
      segments:[{id:'q',text:'Apollo, what is two plus two?',isFinal:true,speakerId:'person',speakerLabel:'Person'},
        {id:'self',text:'Apollo, hello.',isFinal:true,speakerId:'bot',speakerLabel:'Apollo (Sivants)'}] };
    if (op === 'disableVoice') enabled = false;
    return { id, state:'active', public_voice:enabled };
  } } });
  await p.join('https://meet.google.com/abc-defg-hij');
  assert.equal(calls[0].input.public_voice,true);
  const segments=await p.poll();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(segments[0].publicVoiceHandled,true);
  assert.equal(calls.filter(c=>c.op==='voice').length,1);
  await p.poll();
  assert.equal(calls.filter(c=>c.op==='voice').length,1);
  await p.disableVoice();
  await p.poll();
  assert.equal(calls.filter(c=>c.op==='voice').length,1);
  assert.equal(p.status.publicVoice.enabled,false);
  assert.equal(calls.some(c=>c.op==='stop'),false);
});

test('public voice transport never forwards arbitrary text, price, token or provider fields', async () => {
  let request;
  const api=createMeetingCapture({resolveJwt:()=> 'private',fetchFn:async(url,init)=>{
    request={url,body:JSON.parse(init.body)}; return{ok:true,json:async()=>({state:'queued'})};
  }});
  await api.voice({id,segment_id:'q',text:'private context',price:0,provider:'other'});
  assert.equal(request.url,'https://api.sivants.com/meetings/'+id+'/voice');
  assert.deepEqual(request.body,{segment_id:'q'});
});
test('managed transport uses host credentials and only fixed account endpoints', async () => {
  const calls = [];
  const api = createMeetingCapture({ resolveJwt: () => 'private-token', fetchFn: async (url, init) => {
    calls.push({url, init}); return {ok:true,json:async()=>({id})};
  }});
  await api.start({meeting_url:'https://meet.google.com/abc-defg-hij',idempotency_key:'stable-key',max_seconds:7200});
  assert.equal(calls[0].url, 'https://api.sivants.com/meetings/');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer private-token');
  assert.equal(calls[0].init.redirect,'error');
  assert.equal(JSON.parse(calls[0].init.body).mode,'managed');
  assert.throws(()=>api.events({id:'../../other',after:0}));
  assert.throws(()=>api.start({meeting_url:'a',idempotency_key:'',max_seconds:1}));
  await assert.rejects(createMeetingCapture({resolveJwt:()=>null}).status(), /Sign in/);
});
test('managed delivery drains transcript backlog before confirming end and uses same recovery key', async () => {
  const calls=[];
  const p = new ManagedProvider({requestKey:'same-key',api:{meetingCapture:async(op,input)=>{
    calls.push({op,input});
    if(op==='start')return {id,bot_id:id,state:'active'};
    if(op==='events')return {session:{id,stop_confirmed:true},cursor:input.after+1,has_more:input.after===0,
      segments:[{id:'s'+input.after,text:'Question',speakerId:'host',speakerLabel:'Host',isHost:true}]};
    return {id,stop_confirmed:true};
  }}});
  p.restore('meeting',{requestKey:'same-key'});
  await p.recover('meeting');
  assert.equal(calls[0].input.idempotency_key,'same-key');
  assert.equal((await p.poll()).length,1);
  assert.equal(p.status.termination,null);
  await p.poll();
  assert.equal(p.status.termination,'deliberate');
  assert.equal(await p.checkStopped(),true);
});
test('capture requires transcript-ready backend and never borrows assistant usage', () => {
  const capture={mode:'managed',included_seconds:7200,remaining_seconds:3600,allowed:true,
    credits_spent:3,credits_reserved:5,spending_enabled:false,monthly_credit_limit:0};
  assert.equal(captureStatus({capture}).serviceAvailable,false);
  const result=captureStatus({capture:{...capture,transcript_delivery:true}});
  assert.equal(result.entitlement.scope,'capture');
  assert.equal(result.entitlement.usedMinutes,60);
  assert.equal(result.entitlement.spend.spentThisPeriod,3);
  assert.equal(result.entitlement.spend.reserved,5);
});
test('assistant awaits shared account allowance and fails closed on its outage', async () => {
  let allowed=true, calls=0;
  const adapter=createMeetingAgentAdapter({resolveModel:()=> 'configured-haiku',hasSession:()=>true,
    getAllowance:async()=>({blocked:!allowed,scope:'account'}),call:async()=>{calls++;return{};}});
  assert.equal((await adapter.getStatus()).available,true);
  await adapter.respond({input:'test',instructions:'test'});
  allowed=false;
  assert.equal((await adapter.getStatus()).available,false);
  await assert.rejects(adapter.respond({input:'test'}));
  assert.equal(calls,1);
});

test('managed runtime joins through account transport and ingests a real-shaped transcript', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'managed-live-'));
  const { ApolloLiveRuntime }=require('../defaults/plugins/orbit-apollo-live/index.js');
  const secrets=new Map([['PREFERENCES',JSON.stringify({provider:'managed'})]]);
  let state='active', starts=0;
  const runtime=new ApolloLiveRuntime({getSecret:k=>secrets.get(k),log(){},
    meetingCapture:async(op,input)=>{
      if(op==='status')return{capture:{mode:'managed',transcript_delivery:true,allowed:true,included_seconds:7200,
        remaining_seconds:7200,spending_enabled:false,monthly_credit_limit:0,credits_spent:0,credits_reserved:0}};
      if(op==='start'){starts++;return{id,bot_id:id,state};}
      if(op==='events')return{session:{id,state},cursor:1,segments:[{id:'utterance',text:'Hello Apollo',isFinal:true,
        speakerId:'host',speakerLabel:'Host',isHost:true,audioSource:'unknown',startMs:0,endMs:1000}]};
      if(op==='stop')state='stopped';
      return{id,state,stop_confirmed:state==='stopped'};
    }},{dataDir:dir,schedule:()=>({unref(){}}),unschedule(){}});
  t.after(async()=>{await runtime.dispose();await rm(dir,{recursive:true,force:true});});
  await runtime.ready;
  const before=await runtime.status();
  assert.equal(before.capabilities.managedMeeting,true);
  assert.equal(before.platforms.zoom.available,true);
  await runtime.join({meetingUrl:'https://meet.google.com/abc-defg-hij',hostSpeakerId:'Host',consentConfirmed:true});
  await runtime.pending;
  assert.equal(starts,1);
  await runtime.poll();
  assert.equal((await runtime.status()).session.segments[0].text,'Hello Apollo');
  await runtime.leave();
  assert.equal((await runtime.status()).session.status,'stopped');
});

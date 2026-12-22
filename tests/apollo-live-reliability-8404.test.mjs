import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
const require = createRequire(import.meta.url);
const { captureNotice } = require('../defaults/plugins/orbit-apollo-live/capture-notice.js');
const { readableTranscript } = require('../defaults/plugins/orbit-apollo-live/readable-transcript.js');
const { PrivateAssistantSession } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const id = '2a5b40f1-b6c3-4366-b759-b266b4a7810d:msg_3LFv96bNRnJnOIFxWwFPophxyjP';
const request = kind => ({ sessionId:'meeting',kind,message:kind === 'reply' ? 'What next?' : '',
  segments:[{id,text:'We need a useful launch plan.',isFinal:true}],history:[],meetingMemory:[],
  memoryComplete:true,freshSegmentIds:[id] });
const envelope = raw => ({ candidates:[{content:{parts:[{text:raw}]}}] });
const service = call => createMeetingAssistant({resolveModel:()=> 'fixture',hasSession:()=>true,call});
test('long evidence IDs use short wire IDs and restore validated direct answers without notes identity', async()=>{
  let calls=0;
  const result=await service(async(_,body)=>{
    calls++;const wire=JSON.parse(body.contents[0].parts[0].text);
    assert.ok(wire.segments[0].id.length < 10);
    assert.equal(wire.freshSegmentIds[0],wire.segments[0].id);
    return envelope('```json\n'+JSON.stringify({kind:'message',text:'Try a small pilot first.',sourceSegmentIds:[wire.segments[0].id]})+'\n```');
  }).ask(request('reply'));
  assert.equal(result.text,'Try a small pilot first.');assert.deepEqual(result.sourceSegmentIds,[id]);assert.equal(calls,1);
});
test('bare notes are retained as silent analysis, never promoted to a spoken answer',async()=>{
  const s=service(async()=>envelope(JSON.stringify({topicKey:'launch',title:'Launch',summary:'Plan needed',status:'open',sourceSegmentIds:[id],materialChange:false})));
  const result=await s.ask(request('proactive'));assert.equal(result.kind,'none');assert.equal(result.issueUpdates.length,1);
  await assert.rejects(s.ask(request('reply')));
});
test('token exhaustion has an explicit failure code and does not trigger another paid call',async()=>{
  let calls=0;const s=service(async()=>{calls++;const r=envelope('{"kind":"message","text":"cut off');r.candidates[0].finishReason='max_tokens';return r;});
  await assert.rejects(s.ask(request('reply')),{code:'MEETING_ASSISTANT_OUTPUT_TRUNCATED'});assert.equal(calls,1);
});
test('concrete opportunities engage once, survive private delivery, and respect quiet mode',async()=>{
  const record={id:'meeting',segments:[{id,text:'Launch needs a plan',isFinal:true,endMs:1}]};let now=20000;
  const s=new PrivateAssistantSession({record,clock:()=>now,active:()=>true,save:async()=>{},ask:async()=>({kind:'suggestion',text:'Run a pilot with two teachers before the launch.',sourceSegmentIds:[id],
    issueUpdates:[{topicKey:'launch',title:'Launch plan',summary:'Pilot not selected',status:'open',sourceSegmentIds:[id],materialChange:false}],
    attention:{topicKey:'launch',reason:'opportunity',urgency:'now'}})});
  s.observe();await s.pending;assert.equal(record.assistant.messages.length,1);
  now+=20000;record.segments.push({id:'later',text:'Same launch plan discussion',isFinal:true,endMs:20001});s.observe();await s.pending;
  assert.equal(record.assistant.messages.length,1);
  const result=await service(async()=>envelope(JSON.stringify({kind:'suggestion',text:'Try a pilot.',sourceSegmentIds:[id],
    issueUpdates:[{topicKey:'launch',title:'Launch',summary:'Plan needed',status:'open',sourceSegmentIds:[id],materialChange:false}],
    attention:{topicKey:'launch',reason:'opportunity',urgency:'now'}}))).ask({...request('proactive'),quiet:true});
  assert.equal(result.kind,'none');
});
test('capture limit is disclosed in the exported transcript without dropping its final line',()=>{
  const record={id:'meeting',status:'ended',capture:{authorized_seconds:3918,provider_seconds:3920,credits_reserved:0},segments:[{text:'Final retained speech',speakerLabel:'Jesse',startMs:3917000}]};
  const result=readableTranscript(record);assert.match(result.text,/authorized time limit/);assert.match(result.text,/Final retained speech/);
  assert.equal(captureNotice({...record,status:'stopped',capture:{...record.capture,provider_seconds:100}}),'');
  assert.match(captureNotice({...record,status:'transcribing',capture:{...record.capture,provider_seconds:3800}}),/No credits are reserved/);
  assert.match(captureNotice({...record,status:'transcribing',capture:{...record.capture,credits_reserved:50}}),/reserved Sivants credits/);
});

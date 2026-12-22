import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { ApolloLiveRuntime } = require('../defaults/plugins/orbit-apollo-live/index.js');
const joinArgs = { meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'Dana', consentConfirmed: true, assistantConsentConfirmed: true };
const segment = { id: 's1', text: 'The release needs an owner before Friday.', speakerId: 'guest', speakerLabel: 'Morgan', isFinal: true, startMs: 0, endMs: 1000 };
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };

async function harness(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-private-runtime-'));
  const secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'fixture']]);
  const calls = []; const providers = []; const toasts = []; let now = 1000; let batch = [];
  const api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value),
    showToast: (message, type) => toasts.push({ message, type }),
    getMeetingAssistantStatus: options.status || (() => ({ available: true, model: 'host-model', billingLabel: 'Existing Apollo access' })),
    askMeetingAssistant: async input => { calls.push(input); return options.ask ? options.ask(input) : {
      kind: input.kind === 'proactive' ? 'question' : 'message', text: input.kind === 'proactive' ? 'Who should own the release?' : 'Ask who owns the release.',
      sourceSegmentIds: input.segments.map(item => item.id), model: 'host-model' }; } };
  const make = () => new ApolloLiveRuntime(api, { dataDir: dir, clock: () => now, schedule: () => ({ unref() {} }), unschedule() {},
    providerFactory: () => { const provider = { status: {}, joins: 0, async join() { this.joins++; }, async poll() { const result = batch; batch = []; return result; },
      async leave() { return { state: 'stopping' }; }, async checkStopped() { return true; }, restore() {} }; providers.push(provider); return provider; } });
  const runtime = make(); await runtime.ready;
  t.after(async () => { await runtime.dispose(); assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir()) + path.sep)); await rm(dir, { recursive: true, force: true }); });
  return { runtime, make, dir, calls, providers, toasts, api, setBatch: value => { batch = value; }, setClock: value => { now = value; } };
}
async function join(runtime, args = joinArgs) { await runtime.join(args); await runtime.pending; }
async function settle(runtime) { for (let i = 0; i < 20 && runtime.privateAssistant; i++) { await runtime.privateAssistant.pending; if (!runtime.record?.assistant?.pending) return; } }

test('private assistant is optional and account availability is checked before creating a bot', async t => {
  const h = await harness(t, { status: () => ({ available: false, unavailableReason: 'Sign in first.' }) });
  await assert.rejects(h.runtime.join(joinArgs), /Sign in first/);
  assert.equal(h.providers.length, 0);
  await join(h.runtime, { ...joinArgs, assistantConsentConfirmed: false });
  h.setBatch([segment]); await h.runtime.poll();
  assert.equal(h.calls.length, 0);
  assert.equal(h.runtime.record.assistant, undefined);
  assert.equal(h.runtime.record.consentConfirmed, true);
});

test('private suggestions and conversation work in shadow without a plugin AI key or a wake word', async t => {
  const h = await harness(t); await join(h.runtime);
  h.setBatch([segment]); await h.runtime.poll(); await settle(h.runtime);
  assert.equal(h.runtime.record.phase, 'shadow');
  assert.equal(h.runtime.record.hostVerified, false);
  assert.equal(h.runtime.record.modelEnabled, false);
  assert.equal(h.calls[0].kind, 'proactive');
  assert.equal(h.runtime.record.assistant.messages[0].kind, 'question');
  assert.deepEqual(h.toasts, [{ message: 'Apollo has a private question for you. Open the Apollo Live meeting panel.', type: 'info' }]);
  const sessionId = h.runtime.record.id;
  await h.runtime.assistantSuggestions({ sessionId, enabled: false });
  await h.runtime.assistantMessage({ sessionId, text: 'What should I ask?', clientMessageId: 'message-1' });
  await settle(h.runtime);
  await h.runtime.assistantMessage({ sessionId, text: 'What should I ask?', clientMessageId: 'message-1' });
  assert.equal(h.calls.length, 2);
  assert.equal(h.toasts.length, 1, 'manual replies and duplicate retries do not send proactive notifications');
  assert.equal(h.calls[1].kind, 'reply');
  assert.equal(h.runtime.record.assistant.messages.filter(item => item.role === 'user').length, 1);
  assert.equal(h.runtime.record.executions.length, 0);
  assert.equal(h.runtime.record.drafts.length, 0);
  const exported = await h.runtime.exportTranscript();
  assert.equal(exported.session.assistant, undefined);
  assert.match(await readFile(path.join(h.dir, 'session.json'), 'utf8'), /Who should own the release/);
  await assert.rejects(h.runtime.assistantMessage({ sessionId: 'other', text: 'hello', clientMessageId: 'message-2' }), /not enabled/);
});

test('Stop aborts an in-flight private reply and deletion prevents its late result from returning', async t => {
  const gate = deferred(), started = deferred(); const h = await harness(t, { ask: () => { started.resolve(); return gate.promise; } });
  await join(h.runtime); const sessionId = h.runtime.record.id;
  await h.runtime.assistantMessage({ sessionId, text: 'Help me decide.', clientMessageId: 'one' });
  await started.promise;
  const pending = h.runtime.privateAssistant.pending;
  await h.runtime.leave(); await h.runtime.pending;
  assert.equal(h.calls[0].signal.aborted, true);
  await h.runtime.clear();
  gate.resolve({ kind: 'message', text: 'Late answer', sourceSegmentIds: [], model: 'host-model' });
  await pending;
  assert.equal(h.runtime.record, null);
  assert.equal((await h.runtime.status()).session, null);
  await assert.rejects(readFile(path.join(h.dir, 'session.json')), { code: 'ENOENT' });
});

test('assistant availability await cannot let concurrent joins create two bots', async t => {
  const gate = deferred(); let statusCalls = 0;
  const h = await harness(t, { status: async () => { statusCalls++; if (statusCalls <= 2) await gate.promise; return { available: true, model: 'host-model' }; } });
  const first = h.runtime.join(joinArgs); const second = h.runtime.join(joinArgs);
  gate.resolve(); const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  await h.runtime.pending;
  assert.equal(h.providers.length, 1);
  assert.equal(h.providers[0].joins, 1);
});

test('restoring a private conversation preserves history without resuming inference', async t => {
  const h = await harness(t); await join(h.runtime);
  await h.runtime.assistantMessage({ sessionId: h.runtime.record.id, text: 'Help.', clientMessageId: 'restore' }); await settle(h.runtime);
  const callsBefore = h.calls.length;
  const restored = h.make(); await restored.ready;
  assert.equal(restored.record.status, 'recovery_required');
  assert.equal(restored.record.assistant.enabled, false);
  assert.ok(restored.record.assistant.messages.length >= 2);
  assert.equal(restored.privateAssistant, null);
  assert.equal(h.calls.length, callsBefore);
  await assert.rejects(restored.assistantMessage({ sessionId: restored.record.id, text: 'Resume?', clientMessageId: 'new' }), /not enabled/);
});

test('retention expiry purges private messages and cancels model output', async t => {
  const gate = deferred(), started = deferred(); const h = await harness(t, { ask: () => { started.resolve(); return gate.promise; } }); await join(h.runtime);
  await h.runtime.assistantMessage({ sessionId: h.runtime.record.id, text: 'Private secret', clientMessageId: 'expires' });
  await started.promise;
  const pending = h.runtime.privateAssistant.pending;
  h.setClock(h.runtime.record.expiresAt + 1); await h.runtime.expire();
  assert.equal(h.calls[0].signal.aborted, true);
  assert.equal(h.runtime.record?.assistant, undefined);
  gate.resolve({ kind: 'message', text: 'Late private secret', sourceSegmentIds: [], model: 'host-model' }); await pending;
  await h.runtime.pending; await h.runtime.write;
  const stored = await readFile(path.join(h.dir, 'session.json'), 'utf8').catch(() => '');
  assert.equal(stored.includes('Private secret'), false);
  assert.equal(stored.includes('Late private secret'), false);
});

test('confirmed manual stop produces one private summary, preserves it on restart and excludes it from transcript export', async t => {
  const h=await harness(t); await join(h.runtime);
  h.runtime.record.segments=[segment];
  h.runtime.record.assistant.suggestionsEnabled=false;
  await h.runtime.leave(); await h.runtime.pending; await h.runtime.endSummaryPending;
  const summaries=h.calls.filter(c=>c.sessionId.endsWith('.summary'));
  assert.equal(summaries.length,1);
  assert.equal(summaries[0].agentRoute,'sivants');
  assert.equal(summaries[0].project,'');
  assert.match(summaries[0].message,/action items with owners/);
  assert.equal(h.runtime.record.endSummary.status,'complete');
  assert.match(h.runtime.record.assistant.messages.at(-1).text,/Meeting summary/);
  await h.runtime.leave(); await h.runtime.endSummaryPending;
  assert.equal(h.calls.filter(c=>c.sessionId.endsWith('.summary')).length,1);
  assert.equal((await h.runtime.exportTranscript()).session.endSummary,undefined);
  const restored=h.make(); await restored.ready;
  assert.equal(restored.record.endSummary.status,'complete');
  assert.match(restored.record.assistant.messages.at(-1).text,/Meeting summary/);
  await restored.dispose();
});
test('natural end summarizes; unconfirmed departure waits until host confirms removal',async t=>{
  for(const natural of [true,false]){
    const h=await harness(t);await join(h.runtime);h.runtime.record.segments=[segment];
    if(natural){h.providers[0].status={termination:'deliberate'};await h.runtime.poll();}
    else{
      h.providers[0].checkStopped=async()=>false;
      await h.runtime.leave();await h.runtime.pending;
      assert.equal(h.runtime.record.endSummary,undefined);
      await h.runtime.confirmRemoved({sessionId:h.runtime.record.id,confirmed:true});
    }
    await h.runtime.endSummaryPending;
    assert.equal(h.runtime.record.endSummary.status,'complete');
  }
});
test('late summary cannot survive deletion, and an exhausted assistant yields an honest unavailable message',async t=>{
  const gate=deferred(),started=deferred();
  const h=await harness(t,{ask:async input=>{if(input.sessionId.endsWith('.summary')){started.resolve();return gate.promise;}return {kind:'none',text:'',sourceSegmentIds:[]};}});
  await join(h.runtime);h.runtime.record.segments=[segment];
  await h.runtime.leave();await h.runtime.pending;await started.promise;
  const summary=h.runtime.endSummaryPending;await h.runtime.clear();
  gate.resolve({kind:'message',text:'Late summary'});await summary;
  assert.equal(h.runtime.record,null);
  const bad=await harness(t,{ask:async()=>{throw new Error('private-provider-secret');}});
  await join(bad.runtime);bad.runtime.record.segments=[segment];
  await bad.runtime.leave();await bad.runtime.pending;await bad.runtime.endSummaryPending;
  assert.equal(bad.runtime.record.endSummary.status,'unavailable');
  assert.doesNotMatch(bad.runtime.record.assistant.messages.at(-1).text,/private-provider-secret/);
});

test('summary honors consent, selected route, empty transcripts and notification failures', async t => {
  const off = await harness(t); await join(off.runtime, {...joinArgs, assistantConsentConfirmed:false});
  off.runtime.record.segments=[segment]; await off.runtime.leave(); await off.runtime.pending; await off.runtime.endSummaryPending;
  assert.equal(off.calls.length,0);
  const empty=await harness(t); await join(empty.runtime); await empty.runtime.leave(); await empty.runtime.pending; await empty.runtime.endSummaryPending;
  assert.equal(empty.calls.length,0); assert.equal(empty.runtime.record.endSummary.status,'empty');
  const selected=await harness(t); await join(selected.runtime); selected.runtime.record.segments=[segment];
  selected.runtime.record.assistant.agentRoute='codex'; selected.api.showToast=()=>{throw new Error('Notification failed');};
  await selected.runtime.leave(); await selected.runtime.pending; await selected.runtime.endSummaryPending;
  assert.equal(selected.calls[0].agentRoute,'codex'); assert.equal(selected.runtime.record.endSummary.status,'complete');
});

test('summary marks omitted transcript and fits the existing host request bounds', async () => {
  const {summaryContext}=await import('../defaults/plugins/orbit-apollo-live/end-summary.js');
  const context=summaryContext({segments:[{isFinal:true,text:'Beginning '+ 'x'.repeat(30000)+' Ending',speakerLabel:'Host'},{isFinal:false,text:'uncommitted'}],assistant:{memory:{issues:[]}}});
  assert.equal(context.partial,true);
  assert.ok(context.segments.every(s=>s.text.length<=3500));
  const combined=context.segments.map(s=>s.text).join('');
  assert.match(combined,/Beginning/); assert.match(combined,/Ending/); assert.match(combined,/Middle transcript omitted/);
  assert.doesNotMatch(combined,/uncommitted/); assert.ok(combined.length<24000);
});

test('a restarted pending summary is marked interrupted without a duplicate model request', async t => {
  const gate=deferred(), started=deferred();
  const h=await harness(t,{ask:()=>{started.resolve();return gate.promise;}});
  await join(h.runtime); h.runtime.record.segments=[segment];
  await h.runtime.leave(); await h.runtime.pending; await started.promise;
  const restored=h.make(); await restored.ready;
  assert.equal(restored.record.endSummary.status,'interrupted'); assert.equal(h.calls.length,1);
  await restored.dispose(); await h.runtime.clear(); gate.resolve({kind:'message',text:'late'}); await h.runtime.endSummaryPending;
});

test('starting another meeting preserves private history and checks actual provider availability', async t => {
  const h=await harness(t); await join(h.runtime); const oldId=h.runtime.record.id;
  h.runtime.record.segments=[segment];
  await h.runtime.leave(); await h.runtime.pending; await h.runtime.endSummaryPending;
  assert.equal((await h.runtime.assistantAvailability()).available,true);
  h.runtime.record.assistant.transportState={secret:'DO NOT ARCHIVE'};
  h.runtime.record.endSummary.transportState={secret:'DO NOT ARCHIVE'};
  await assert.rejects(h.runtime.startNewMeeting({sessionId:'stale'}),/confirm removal/);
  const status=await h.runtime.startNewMeeting({sessionId:oldId});
  assert.equal(status.session,null); assert.equal(status.history.length,1);
  const saved=await h.runtime.savedMeeting({id:status.history[0].id});
  assert.equal(saved.transcript[0].text,segment.text);
  assert.match(saved.messages.at(-1).text,/Meeting summary/);
  assert.doesNotMatch(JSON.stringify(saved),/DO NOT ARCHIVE|transportState/);
  await assert.rejects(h.runtime.savedMeeting({id:'../session'}),/Invalid/);
  await join(h.runtime); assert.notEqual(h.runtime.record.id,oldId);
  assert.equal(h.providers.length,2);
  await h.runtime.savedMeeting({id:status.history[0].id,remove:true});
  assert.equal((await h.runtime.status()).history.length,0);
});

test('new meeting refuses active capture, pending summaries and archive write failures without losing data', async t => {
  const h=await harness(t); await join(h.runtime); const id=h.runtime.record.id;
  await assert.rejects(h.runtime.startNewMeeting({sessionId:id}),/confirm removal/);
  await h.runtime.leave(); await h.runtime.pending; await h.runtime.endSummaryPending;
  h.runtime.record.endSummary.status='pending';
  await assert.rejects(h.runtime.startNewMeeting({sessionId:id}),/still being prepared/);
  h.runtime.record.endSummary.status='empty';
  const {writeFile}=await import('node:fs/promises');
  await rm(path.join(h.dir,'history'), { recursive: true, force: true });
  await writeFile(path.join(h.dir,'history'),'blocked');
  await assert.rejects(h.runtime.startNewMeeting({sessionId:id}));
  assert.equal(h.runtime.record.id,id);
  assert.match(await readFile(path.join(h.dir,'session.json'),'utf8'),new RegExp(id));
  await rm(path.join(h.dir,'history'));
});

test('saved meetings survive restart but expire at the original retention boundary', async t => {
  const h=await harness(t); await join(h.runtime); const expires=h.runtime.record.expiresAt;
  await h.runtime.leave(); await h.runtime.pending; await h.runtime.endSummaryPending;
  const status=await h.runtime.startNewMeeting({sessionId:h.runtime.record.id});
  const restored=h.make(); await restored.ready;
  assert.equal((await restored.status()).history.length,1);
  h.setClock(expires+1);
  assert.equal((await restored.status()).history.length,0);
  await assert.rejects(restored.savedMeeting({id:status.history[0].id}),/retention/);
  await restored.dispose();
});
test('allowance exhaustion posts one durable pause notice and preserves saved observations',async t=>{
 const h=await harness(t,{ask:async()=>{throw Object.assign(new Error('blocked'),{code:'MEETING_ASSISTANT_ALLOWANCE'});}});
 await join(h.runtime);h.runtime.record.assistant.memory.issues=[{title:'Saved topic',summary:'A decision is still open.'}];
 h.setBatch([segment]);await h.runtime.poll();await settle(h.runtime);
 assert.equal(h.runtime.record.assistant.failureCode,'MEETING_ASSISTANT_ALLOWANCE');
 assert.equal(h.runtime.record.assistant.messages.length,1);
 assert.match(h.runtime.record.assistant.messages[0].text,/Private assistance paused/);
 h.setBatch([{...segment,id:'s2'}]);await h.runtime.poll();await settle(h.runtime);
 assert.equal(h.runtime.record.assistant.messages.length,1);
 assert.equal(h.runtime.record.assistant.memory.issues[0].title,'Saved topic');
});


test('provider-confirmed closure recovers failed Stop and starts one summary', async t => {
  const h = await harness(t);
  await join(h.runtime);
  h.runtime.record.segments.push(segment);
  h.runtime.record.status = 'stop_unconfirmed';
  const provider = h.providers[0];
  let confirmed = false;
  let summaries = 0;
  provider.refreshStatus = async () => { provider.status = { termination: confirmed ? 'deliberate' : null }; };
  h.runtime.startEndSummary = () => { summaries++; };
  await h.runtime.status();
  assert.equal(h.runtime.record.status, 'stop_unconfirmed');
  assert.equal(summaries, 0);
  confirmed = true;
  await Promise.all([h.runtime.status(), h.runtime.status()]);
  assert.equal(h.runtime.record.status, 'ended');
  assert.equal(h.runtime.record.stopVerifiedBy, 'provider');
  assert.equal(h.runtime.record.segments[0].id, segment.id);
  assert.equal(summaries, 1);
  await h.runtime.status();
  assert.equal(summaries, 1);
});


test('saved Recall recovery uses its own provider and region after switching future capture', async t => {
  const h = await harness(t);
  await join(h.runtime, { ...joinArgs, assistantConsentConfirmed: false });
  h.runtime.record.providerName = 'recall';
  h.runtime.record.gatewayUrl = 'https://us-west-2.recall.ai';
  h.runtime.record.botId = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
  h.runtime.record.status = 'recovery_required';
  h.runtime.record.segments.push(segment);
  h.api.setSecret('PREFERENCES', JSON.stringify({ provider: 'managed', recallBaseUrl: 'https://us-east-1.recall.ai' }));
  h.runtime.provider = null;
  let restored;
  let summaries = 0;
  h.runtime.startEndSummary = () => { summaries++; };
  h.runtime.makeProvider = config => {
    assert.equal(config.provider, 'recall');
    assert.equal(config.baseUrl, 'https://us-west-2.recall.ai');
    return {
      status: { termination: null },
      restore(_url, handle) { restored = handle.botId; },
      async refreshStatus() { this.status.termination = 'unexpected'; },
      async checkStopped() { return true; },
    };
  };
  await h.runtime.reconcileClosedSession();
  assert.equal(restored, h.runtime.record.botId);
  assert.equal(h.runtime.record.status, 'ended');
  assert.equal(h.runtime.record.stopVerifiedBy, 'provider');
  assert.deepEqual(h.runtime.record.segments, [segment]);
  assert.equal(h.runtime.preferences().provider, 'managed');
  assert.equal(summaries, 1);
});


test('completed meetings save automatically and the next join retains history and defaults', async t => {
  const h=await harness(t);
  await join(h.runtime, {...joinArgs,hostSpeakerId:'Remember Me',assistantConsentConfirmed:false});
  const first=h.runtime.record.id;
  h.runtime.record.segments.push(segment);
  await h.runtime.leave(); await h.runtime.pending; await h.runtime.endSummaryPending;
  const saved=await h.runtime.savedMeeting();
  assert.equal(saved.length,1);
  assert.equal((await h.runtime.savedMeeting({id:saved[0].id})).transcript[0].text,segment.text);
  assert.equal(h.runtime.preferences().meetingDisplayName,'Remember Me');
  assert.equal(h.runtime.preferences().assistantDefaultEnabled,false);
  await join(h.runtime,{...joinArgs,hostSpeakerId:'Remember Me'});
  assert.notEqual(h.runtime.record.id,first);
  assert.equal((await h.runtime.savedMeeting()).length,1);
  assert.equal(h.runtime.preferences().assistantDefaultEnabled,true);
});

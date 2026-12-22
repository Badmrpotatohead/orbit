import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
import { replaySelectivity } from '../scripts/replay-apollo-live-selectivity.mjs';
const require = createRequire(import.meta.url);
const { PrivateAssistantSession, restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const segment = (id, text, endMs = 1000) => ({ id, text, endMs, isFinal: true, audioSource: 'microphone', speakerLabel: 'Participant' });
const issue = (ids, extra = {}) => ({ topicKey: 'release-owner', title: 'Release owner', summary: 'Release has no owner',
  status: 'open', sourceSegmentIds: ids, materialChange: false, ...extra });
const output = (ids, extra = {}) => ({ kind: 'suggestion', text: 'Ask for a release owner.', sourceSegmentIds: ids,
  issueUpdates: [issue(ids)], attention: { topicKey: 'release-owner', reason: 'clarification', urgency: 'now' }, ...extra });
function setup(ask) {
  const record = { id: 'meeting', segments: [] }; let now = 0;
  const session = new PrivateAssistantSession({ record, ask, save: async () => {}, active: () => true, clock: () => now });
  return { record, session, async observe(s) { record.segments.push(s); now += 20000; session.observe(); await settle(session); } };
}
async function settle(session) { for (let i = 0; i < 20; i++) { await session.pending; if (!session.current && !session.queue.length) break; } }
const answers = record => record.assistant.messages.filter(item => item.role === 'assistant');
test('paraphrased advice uses one meeting-wide topic after history and transcript age out', async () => {
  const requests = []; let calls = 0;
  const h = setup(async input => { requests.push(input); calls++; return output([input.segments.at(-1).id], {
    text: calls === 1 ? 'Ask who owns the release.' : 'A named release owner would help.' }); });
  await h.observe(segment('old', 'Who is the owner?'));
  h.record.assistant.messages.push(...Array.from({ length: 25 }, (_, i) => ({ id: `other-${i}`, role: 'user', text: 'Other discussion' })));
  await h.observe(segment('later', 'Who will take responsibility?', 400000));
  assert.equal(answers(h.record).length, 1);
  assert.equal(requests[1].history.some(item => item.text === 'Ask who owns the release.'), false);
  assert.equal(requests[1].segments.some(item => item.id === 'old'), false);
  assert.equal(requests[1].meetingMemory[0].deliveredRevision, 1);
  assert.equal(h.record.assistant.memory.issues.length, 1);
});
test('resolved and dismissed issues stay closed; real changed facts reopen the same topic', async () => {
  const outputs = [output(['s1']), output(['s2'], { kind: 'none', text: '', issueUpdates: [issue(['s2'], { status: 'resolved', summary: 'Dana owns release' })] }),
    output(['s3'], { issueUpdates: [issue(['s3'], { summary: 'Someone should own release' })] }),
    output(['s4'], { text: 'Dana withdrew; appoint a replacement before release.',
      issueUpdates: [issue(['s4'], { summary: 'Dana withdrew; release has no owner', previousSummary: 'Dana owns release', materialChange: true, changeReason: 'The assigned owner withdrew' })] }),
    output(['s5']), output(['s6'], { text: 'The replacement also withdrew.', issueUpdates: [issue(['s6'], {
      summary: 'The replacement also withdrew', previousSummary: 'Dana withdrew; release has no owner', materialChange: true, changeReason: 'A second assigned owner withdrew' })] })];
  const h = setup(async () => outputs.shift());
  await h.observe(segment('s1', 'Release has no owner'));
  await h.observe(segment('s2', 'Dana will own the release'));
  await h.observe(segment('s3', 'Remind everyone about release'));
  assert.equal(answers(h.record).length, 1);
  await h.observe(segment('s4', 'Dana cannot own this anymore'));
  assert.equal(answers(h.record).length, 2);
  await h.session.setSuggestions(true, { dismissTopic: 'release-owner' });
  await h.observe(segment('s5', 'Release planning again'));
  assert.equal(answers(h.record).length, 2);
  assert.equal(h.record.assistant.memory.issues[0].status, 'dismissed');
  await h.observe(segment('s6', 'The replacement can no longer own this'));
  assert.equal(answers(h.record).length, 3);
  const restored = restoreAssistantState(h.record.assistant);
  assert.equal(restored.memory.issues[0].revision, 3);
  assert.ok(restored.memory.issues[0].events.some(event => event.status === 'dismissed'));
  assert.equal(restored.enabled, false);
});
test('new IDs and a material-change claim cannot reopen identical evidence', async () => {
  let second = false;
  const h = setup(async input => output([input.segments.at(-1).id], { issueUpdates: [issue([input.segments.at(-1).id], second ? {
    materialChange: true, summary: 'We still need someone to own release', previousSummary: 'Release has no owner', changeReason: 'Another mention of owner gap' } : {})] }));
  await h.observe(segment('s1', 'Release has no owner'));
  second = true; await h.observe(segment('s2', 'Release has no owner'));
  assert.equal(answers(h.record).length, 1);
});
test('corrected evidence withdraws the answer from active memory and retains correction history', async () => {
  const h = setup(async () => output(['s1'])); await h.observe(segment('s1', 'Release has no owner'));
  assert.equal(h.record.assistant.memory.issues[0].answer, 'Ask for a release owner.');
  h.record.segments[0].text = 'The owner was already assigned'; h.session.observe();
  assert.equal(answers(h.record)[0].retracted, true);
  assert.equal(h.session.context().meetingMemory[0].answer, undefined);
  assert.equal(h.record.assistant.memory.issues[0].status, 'observation');
  assert.ok(h.record.assistant.memory.issues[0].events.some(event => event.status === 'transcript-corrected'));
});
test('routine observations collect for recap without a visible intervention', async () => {
  const h = setup(async () => ({ kind: 'none', text: '', sourceSegmentIds: ['s1'], issueUpdates: [issue(['s1'], {
    topicKey: 'copy-wording', title: 'Copy wording', summary: 'Team selected the shorter headline', status: 'resolved' })] }));
  await h.observe(segment('s1', 'We agree on the shorter headline'));
  assert.equal(answers(h.record).length, 0);
  assert.equal(h.record.assistant.memory.issues[0].status, 'resolved');
  assert.equal(h.record.assistant.error, null);
});
test('typed and explicitly addressed spoken questions preempt proactive work, including ignored aborts', async () => {
  for (const spoken of [false, true]) {
    const gate = deferred(), calls = [];
    const h = setup(async input => { calls.push(input); return input.kind === 'proactive' && calls.length === 1 ? gate.promise :
      output(input.segments.map(s => s.id), { kind: 'message', text: 'The owner is not yet known.' }); });
    h.record.segments.push(segment('s1', 'Release has no owner')); h.session.observe();
    await new Promise(resolve => setImmediate(resolve));
    const old = h.session.pending;
    if (spoken) { h.record.segments.push(segment('asked', 'Apollo, who owns the release?')); h.session.observe(); }
    else await h.session.send({ text: 'Who owns release?', clientMessageId: 'typed' });
    assert.equal(calls[0].signal.aborted, true);
    await settle(h.session);
    assert.equal(calls[1].kind, spoken ? 'spoken' : 'reply');
    assert.equal(answers(h.record).length, 1);
    gate.resolve(output(['s1'], { text: 'Late advice' })); await old;
    assert.equal(answers(h.record).some(m => m.text === 'Late advice'), false);
  }
});
test('participant questions, quotes and media cannot become direct requests; paused suggestions keep spoken answers', async () => {
  const calls = [];
  const h = setup(async input => { calls.push(input); return output(input.segments.map(s => s.id), { kind: 'message', text: 'Here is the private answer.' }); });
  await h.session.setSuggestions(false);
  for (const s of [segment('participant', 'What should we do?'), segment('quote', '"Apollo, what should we do?"'),
    { ...segment('media', 'Apollo, what should we do?'), audioSource: 'shared_media' },
    { ...segment('self', 'Apollo, what should we do?'), speakerLabel: 'Apollo (Sivants)' },
    { ...segment('self-id', 'Apollo, what should we do?'), speakerId: 'unverified:apollo' }]) await h.observe(s);
  assert.equal(calls.length, 0);
  await h.observe(segment('direct', 'Hey Apollo, what should we do?'));
  assert.equal(calls.length, 1); assert.equal(calls[0].kind, 'spoken');
  assert.equal(calls[0].message, '', 'transcript never becomes an authorized private instruction');
  assert.equal(calls[0].spokenSegmentId, 'direct');
  h.session.observe(); await settle(h.session); assert.equal(calls.length, 1);
});
test('quiet mode defers clarification but retains consequential risks and direct answers', async () => {
  let reason = 'clarification';
  const h = setup(async input => output([input.segments.at(-1).id], { attention: { topicKey: 'release-owner', reason, urgency: 'now' } }));
  await h.session.setSuggestions(true, { quiet: true });
  await h.observe(segment('s1', 'Who owns release?')); assert.equal(answers(h.record).length, 0);
  reason = 'risk'; await h.observe(segment('s2', 'Release now has a serious blocker')); assert.equal(answers(h.record).length, 1);
  await h.session.send({ text: 'Explain that again', clientMessageId: 'repeat' }); await settle(h.session);
  assert.equal(answers(h.record).length, 2);
});
test('memory overflow defers proactive output instead of forgetting topics or blocking direct questions', async () => {
  const calls = []; const h = setup(async input => { calls.push(input); return { kind: 'message', text: 'A direct answer', issueUpdates: [] }; });
  h.record.assistant.memory.issues = Array.from({ length: 100 }, (_, i) => ({ topicKey: `topic-${i}`, title: 'Title', summary: 'x'.repeat(400),
    status: 'resolved', revision: 1, deliveredRevision: 1, sourceSegmentIds: [], events: [] }));
  await h.observe(segment('s1', 'A new discussion')); assert.equal(calls.length, 0);
  await h.session.send({ text: 'Help me', clientMessageId: 'large-memory' }); await settle(h.session);
  assert.equal(calls.length, 1); assert.equal(calls[0].memoryComplete, false);
  assert.ok(JSON.stringify(calls[0]).length <= 32000);
  assert.equal(h.record.assistant.memory.issues.length, 100);
});
const envelope = value => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] });
const request = () => ({ sessionId: 'host', kind: 'proactive', segments: [segment('s1', 'Release has no owner')], history: [],
  meetingMemory: [], freshSegmentIds: ['s1'], memoryComplete: true, quiet: false });
function host(outputs) { const calls = []; return { calls, service: createMeetingAssistant({ resolveModel: () => 'fixture', hasSession: () => true,
  call: async (_, body) => { calls.push(body); return envelope(outputs.shift()); } }) }; }
test('host validates memory, attention and changed evidence; malformed metadata cannot bypass silence', async () => {
  const h = host([output(['s1'])]); const result = await h.service.ask(request());
  assert.deepEqual(result.issueUpdates, [issue(['s1'])]);
  assert.match(h.calls[0].systemInstruction.parts[0].text, /Match meaning, not wording/);
  for (const invalid of [{ kind: 'message', text: 'Ordinary question answered', sourceSegmentIds: ['s1'] },
    output(['unknown']), output(['s1'], { attention: { topicKey: 'release-owner', reason: 'direct-answer', urgency: 'now' } }),
    output(['s1'], { issueUpdates: [issue(['s1'], { status: 'dismissed' })] }),
    output(['s1'], { issueUpdates: [issue(['s1'], { materialChange: true, previousSummary: 'old', changeReason: 'changed' })] })]) {
    const req = request(); if (invalid.issueUpdates?.[0]?.materialChange) req.freshSegmentIds = [];
    await assert.rejects(host([invalid]).service.ask(req), { code: 'MEETING_ASSISTANT_FAILED' });
  }
  const bad = host([]); await assert.rejects(bad.service.ask({ ...request(), meetingMemory: [{ topicKey: '../secret' }] }), { code: 'MEETING_ASSISTANT_INPUT' });
  assert.equal(bad.calls.length, 0);
});
test('host retains quiet research with citations and refuses silent direct answers', async () => {
  const q = host([output(['s1'])]); assert.equal((await q.service.ask({ ...request(), quiet: true })).kind, 'none');
  const r = host([output(['s1'], { attention: { topicKey: 'release-owner', reason: 'research', urgency: 'now' } })]);
  assert.equal((await r.service.ask({ ...request(), quiet: true })).kind, 'suggestion');
  for (const kind of ['reply', 'spoken']) {
    const h = host([{ kind: 'none', text: '', sourceSegmentIds: [], issueUpdates: [] }]);
    const req = { ...request(), kind, message: kind === 'reply' ? 'Help' : '',
      segments: [segment('s1', 'Apollo, what changed?')], spokenSegmentId: 's1' };
    await assert.rejects(h.service.ask(req), { code: 'MEETING_ASSISTANT_FAILED' });
  }
});

test('private user corrections can materially update a closed issue without transcript authority', async () => {
  const h = setup(async () => output([], { kind: 'message', text: 'The new date requires a replacement owner.',
    issueUpdates: [issue([], { materialChange: true, previousSummary: 'Dana owns release', summary: 'Dana cannot own the changed date', changeReason: 'The private user supplied a different release date' })] }));
  h.record.assistant.memory.issues = [{ ...issue([], {status:'resolved',summary:'Dana owns release'}), revision:1, deliveredRevision:1, events:[] }];
  await h.session.send({text:'The release date changed; Dana is unavailable then.',clientMessageId:'correction'}); await settle(h.session);
  assert.equal(answers(h.record).length, 1); assert.equal(h.record.assistant.memory.issues[0].revision, 2);
});
test('a direct question is answered while a real proactive knowledge lookup ignores cancellation', async () => {
  const gate = deferred(); let first = true;
  const service = createMeetingAssistant({ resolveModel: () => 'fixture', hasSession: () => true,
    readProjectKnowledge: async () => gate.promise,
    call: async (_, body) => {
      const input = JSON.parse(body.contents[0].parts[0].text);
      if (input.kind === 'proactive' && first) {first = false; return envelope({kind:'lookup',query:'release owner'});}
      if (input.kind === 'reply') return envelope(output(['s1'], {kind:'message',text:'The project owner is not yet verified.'}));
      return envelope({kind:'none',text:'',sourceSegmentIds:[],issueUpdates:[]});
    } });
  const h = setup(input => service.ask(input));
  Object.assign(h.record.assistant, {project:'orbit',projectContextConsentConfirmed:true});
  h.record.segments.push(segment('s1', 'Release has no owner')); h.session.observe();
  const old = h.session.pending; await new Promise(resolve => setImmediate(resolve));
  await h.session.send({text:'What do we actually know?',clientMessageId:'during-research'}); await settle(h.session);
  assert.equal(answers(h.record).length, 1);
  assert.equal(answers(h.record)[0].text, 'The project owner is not yet verified.');
  gate.resolve({status:'ok',sources:[]}); await old;
  assert.equal(answers(h.record).length, 1);
});
test('useful proactive research retains its actual knowledge citation in quiet mode', async () => {
  let first = true;
  const service = createMeetingAssistant({resolveModel:()=> 'fixture',hasSession:()=>true,
    readProjectKnowledge:async()=>({status:'ok',sources:[{id:'k1',path:'release.md',excerpt:'Migration blocks release'}]}),
    call:async()=>envelope(first ? (first=false, {kind:'lookup',query:'migration dependency'}) :
      output(['s1'], {text:'Project evidence says migration blocks release.',sourceKnowledgeIds:['k1'],attention:{topicKey:'release-owner',reason:'research',urgency:'now'}}))});
  const h = setup(input => service.ask(input)); Object.assign(h.record.assistant,{project:'orbit',projectContextConsentConfirmed:true,quiet:true});
  await h.observe(segment('s1','We plan release before migration'));
  assert.equal(answers(h.record).length,1); assert.equal(answers(h.record)[0].knowledgeSources[0].id,'k1');
});

test('sanitized annotated replay separates changed-topic revisits from unchanged repeated advice', async () => {
  const base = {topicKey:'owner',title:'Owner',summary:'No owner',status:'open',reason:'risk',urgency:'now',text:'Assign an owner'};
  const result = await replaySelectivity({sanitized:true,directQuestionCount:0,
    segments:[segment('s1','No owner'),segment('s2','Still no owner',21000),segment('s3','The assigned owner withdrew',41000)],
    turns:[{...base,throughSegment:1,sourceSegmentIds:['s1']},{...base,throughSegment:2,sourceSegmentIds:['s2'],text:'Find someone responsible'},
      {...base,throughSegment:3,sourceSegmentIds:['s3'],materialChange:true,summary:'The owner withdrew',changeReason:'The assignment was lost'}]});
  assert.equal(result.recordedMessagesBefore,3); assert.equal(result.messagesAfter,2);
  assert.equal(result.repeatedTopicMessagesAfter,1); assert.equal(result.unchangedAdviceRepeatsAfter,0);
  assert.equal(result.materiallyChangedInterventions,1); assert.equal('segments' in result,false);
  await assert.rejects(replaySelectivity({segments:[],turns:[]}),/sanitized/);
});

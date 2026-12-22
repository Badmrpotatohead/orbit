import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
const source = fs.readFileSync(new URL('../src/modules/apollo-live-mode.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(standalone = false) {
  const dom = new JSDOM('<main><header></header><section id="chat"><textarea id="apollo-input">kept draft</textarea><div>Chat history</div></section></main>', { runScripts: 'outside-only', url: 'http://localhost' });
  const w = dom.window, calls = [], reviews = [];
  let state = { session: { id: 's1', status: 'transcribing', assistant: { enabled: true, suggestionsEnabled: true, project: 'orbit', messages: [] } }, assistant: { available: true }, capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message', 'apollo_live_assistant_suggestions', 'apollo_live_assistant_prepare_action', 'apollo_live_leave'] } };
  let callback, fail = null;
  w.orbit = { apolloLive: { onOpen(cb) { callback = cb; return () => {}; }, setMode() {}, updateMeetingState() {}, openReview(data) { reviews.push(data); } } };
  w.fetch = async (_url, options) => { const request = JSON.parse(options.body); calls.push(request); if (fail === request.tool) throw new Error('unknown'); return { ok: true, json: async () => ({ result: structuredClone(state) }) }; };
  w.eval(source);
  const chat = w.document.querySelector('#chat'), root = w.document.querySelector('main');
  const api = w.ApolloLiveMode.mount({ root, chatBody: chat, titlebar: w.document.querySelector('header'), standalone });
  const click = label => { if (label === 'Send') w.document.querySelector('.al-input').dispatchEvent(new w.Event('input')); Array.from(w.document.querySelectorAll('button')).find(b => b.textContent === label).click(); };
  return { w, api, chat, calls, reviews, click, state, setState(s) { state = s; }, fail(tool) { fail = tool; }, open: data => callback(data), cleanup() { api.destroy(); w.close(); } };
}

test('Live exposes quiet suggestions, dismissal and a safe private recap', async () => {
  const h = setup(); try {
    h.state.session.assistant.memory = {issues:[{topicKey:'release',title:'<img src=x>',summary:'Decision recorded',status:'resolved',answer:'Private answer',events:[]}]};
    h.state.session.assistant.messages = [{id:'m1',role:'assistant',topicKey:'release',text:'Private suggestion'}];
    await h.api.open({sessionId:'s1'}); h.click('Be quieter'); await tick(); await tick();
    assert.equal(h.calls.find(c => c.tool === 'apollo_live_assistant_suggestions').args.quiet, true);
    h.click('Dismiss topic'); await tick(); await tick();
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_suggestions').at(-1).args.dismissTopic, 'release');
    h.click('Transcript · Goal · Context'); h.click('Recap');
    assert.match(h.w.document.querySelector('.al-drawer-content').textContent, /Decision recorded.*Private answer/);
    assert.equal(h.w.document.querySelector('.al-drawer-content img'), null);
  } finally {h.cleanup();}
});

test('Live shows actual research activity, source excerpts and receiving state without interpreting markup', async () => {
  const h = setup(); try {
    h.state.session.assistant.receiving = 100;
    h.state.session.assistant.activity = [{ name: 'orbit_read_file', query: '<img src=x> docs/runbook.md', status: 'ok' }];
    h.state.session.assistant.messages = [{ id: 'research', role: 'assistant', text: 'Release is blocked.',
      lookups: [{ name: 'orbit_read_file', query: 'docs/runbook.md', status: 'ok' }],
      knowledgeSources: [{ path: 'docs/runbook.md', excerpt: '<script>migration blocks release</script>', truncated: true }] }];
    await h.api.open({ sessionId: 's1' });
    assert.equal(h.w.document.querySelector('.al-state').textContent, 'Receiving reply');
    assert.match(h.w.document.querySelector('.al-research').textContent, /Read complete.*docs\/runbook.md/);
    assert.equal(h.w.document.querySelector('.al-research img'), null);
    assert.equal(h.w.document.querySelector('.al-lane script'), null);
    assert.match(h.w.document.querySelector('.al-lane').textContent, /Excerpt shortened.*Project research/s);
    h.click('Transcript · Goal · Context'); h.click('Context');
    assert.match(h.w.document.querySelector('.al-drawer-content').textContent, /permitted read-only connectors/);
  } finally { h.cleanup(); }
});
test('separate tabs preserve mounted Chat, both drafts, safe private text and focus', async () => {
  const h = setup(); try {
    await h.api.refresh(); await h.api.open({ sessionId: 's1' });
    const original = h.chat, input = h.w.document.querySelector('.al-input'); input.value = 'private draft'; input.focus();
    h.state.session.assistant.messages.push({ id: 'm1', role: 'assistant', kind: 'finding', text: '<img src=x onerror=alert(1)>', knowledgeSources: [{ path: 'doc', excerpt: '<script>bad</script>' }] });
    await h.api.refresh(); assert.equal(h.w.document.activeElement, input); assert.equal(h.w.document.querySelector('.al-lane img'), null);
    h.api.selectMode('chat'); assert.equal(h.chat, original); assert.equal(h.chat.querySelector('textarea').value, 'kept draft'); assert.equal(h.chat.hidden, false);
    h.api.selectMode('live'); assert.equal(input.value, 'private draft'); assert.match(h.w.document.querySelector('.al-banner').textContent, /never posted/);
    h.click('Transcript · Goal · Context'); h.click('Context'); assert.match(h.w.document.querySelector('.al-drawer').textContent, /memories are not used/);
  } finally { h.cleanup(); }
});
test('new messages preserve older reading position and IME never submits', async () => {
  const h = setup(); try {
    await h.api.open({ sessionId: 's1' }); const lane = h.w.document.querySelector('.al-lane'), input = h.w.document.querySelector('.al-input');
    Object.defineProperties(lane, { scrollHeight: { value: 1000 }, clientHeight: { value: 100 } }); lane.scrollTop = 150;
    input.value = 'composing'; input.dispatchEvent(new h.w.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })); await tick();
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_message').length, 0);
    h.state.session.assistant.messages.push({ id: 'm2', role: 'assistant', text: 'New advice' }); await h.api.refresh();
    assert.equal(lane.scrollTop, 150); assert.equal(Array.from(h.w.document.querySelectorAll('button')).find(b => b.textContent === '1 new messages').hidden, false);
    h.click('1 new messages'); assert.equal(lane.scrollTop, 1000);
  } finally { h.cleanup(); }
});
test('fresh session and capability are required, unknown dispatch is never resent', async () => {
  const h = setup(); try {
    await h.api.open({ sessionId: 's1' }); const input = h.w.document.querySelector('.al-input'); input.value = 'question';
    h.state.session.id = 's2'; h.click('Send'); await tick(); await tick();
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_message').length, 0); assert.equal(input.value, 'question');
    h.state.session.id = 's1'; await h.api.refresh(); h.fail('apollo_live_assistant_message'); h.click('Send'); await tick(); await tick();
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_message').length, 1); assert.equal(input.value, 'question');
    assert.match(h.w.document.querySelector('.al-banner').textContent, /unconfirmed/);
    await h.api.refresh(); assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_message').length, 1);
    h.click('Send'); await tick(); await tick();
    const attempts = h.calls.filter(c => c.tool === 'apollo_live_assistant_message'); assert.equal(attempts.length, 2); assert.equal(attempts[0].args.clientMessageId, attempts[1].args.clientMessageId);
  } finally { h.cleanup(); }
});
test('stop failures remain unconfirmed and proposal drafts open exact Review target', async () => {
  const h = setup(); try {
    h.state.session.assistant.messages = [{ id: 'p', role: 'assistant', status: 'complete', text: 'Work', proposal: { operation: 'queue.create', title: 'Title', body: 'Details' }, preparedDraftId: 'draft1' }];
    await h.api.open({ sessionId: 's1' }); h.click('Open in Review'); assert.deepEqual(h.reviews.map(v => ({ ...v })), [{ sessionId: 's1', draftId: 'draft1' }]);
    h.fail('apollo_live_leave'); h.click('Stop Apollo'); await tick(); await tick(); assert.match(h.w.document.querySelector('.al-banner').textContent, /may still be listening/);
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_leave').length, 1); h.api.selectMode('chat'); assert.equal(h.calls.filter(c => c.tool === 'apollo_live_leave').length, 1);
  } finally { h.cleanup(); }
});
test('each proposal has independent preparation state and withdrawn advice stays collapsed', async () => {
  const h = setup(); try {
    h.state.session.assistant.messages = ['a', 'b'].map(id => ({ id, role: 'assistant', status: 'complete', text: id, proposal: { operation: 'queue.create', title: id, body: 'Body' } }));
    h.state.session.assistant.messages.push({ id: 'c', role: 'assistant', text: 'old advice', retracted: true });
    await h.api.open({ sessionId: 's1' });
    const original = h.w.document.querySelector('.al-lane details'); assert.equal(original.open, false); assert.match(original.textContent, /old advice/);
    h.fail('apollo_live_assistant_prepare_action'); h.click('Prepare for review'); await tick(); await tick();
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_prepare_action').length, 1);
    await h.api.refresh();
    const buttons = Array.from(h.w.document.querySelectorAll('.al-proposal button'));
    assert.equal(buttons[0].textContent, 'Preparation unconfirmed'); assert.equal(buttons[0].disabled, true); assert.equal(buttons[1].disabled, false);
    h.state.session.status = 'ended'; await h.api.refresh(); assert.equal(h.w.document.querySelector('.al-input').disabled, true); assert.equal(h.w.document.querySelector('.al-proposal button').disabled, true);
  } finally { h.cleanup(); }
});
test('drawer Escape restores focus and session replacement prevents a stale proposal', async () => {
  const h = setup(); try {
    h.state.session.assistant.messages = [{ id: 'a', role: 'assistant', status: 'complete', text: 'a', proposal: { operation: 'queue.create', title: 'a', body: 'Body' } }];
    await h.api.open({ sessionId: 's1' });
    const toggle = Array.from(h.w.document.querySelectorAll('button')).find(n => n.textContent === 'Transcript · Goal · Context'); toggle.focus(); toggle.click();
    h.w.document.querySelector('.al-drawer').dispatchEvent(new h.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); assert.equal(h.w.document.activeElement, toggle);
    h.state.session.assistant.messages[0].proposal.body = 'Changed'; h.click('Prepare for review'); await tick(); await tick();
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_assistant_prepare_action').length, 0);
    h.state.session.id = 's2'; await h.api.open({ sessionId: 's2' }); assert.equal(h.api.getMode(), 'live'); assert.equal(h.w.document.querySelector('.al-input').value, '');
  } finally { h.cleanup(); }
});
test('polling keeps focused evidence, updates transcript and preserves edited goal', async () => {
  const h = setup(); try {
    h.state.capabilities.tools.push('apollo_live_assistant_goal');
    h.state.session.assistant.messages = [{ id: 'a', role: 'assistant', text: 'Finding', knowledgeSources: [{ path: 'doc', excerpt: 'Evidence' }] }];
    await h.api.open({ sessionId: 's1' }); const evidence = h.w.document.querySelector('summary'); evidence.tabIndex = 0; evidence.focus();
    h.state.session.assistant.messages.push({ id: 'b', role: 'assistant', text: 'New message' }); await h.api.refresh(); assert.equal(h.w.document.activeElement, evidence);
    h.click('Transcript · Goal · Context'); h.state.session.segments = [{ id: 'segment', speakerLabel: 'Person', text: 'Fresh transcript' }]; await h.api.refresh(); assert.match(h.w.document.querySelector('.al-drawer').textContent, /Fresh transcript/);
    h.click('Goal'); const goal = h.w.document.querySelector('.al-goal'); goal.value = 'unsaved goal'; goal.dispatchEvent(new h.w.Event('input')); goal.focus(); await h.api.refresh(); assert.equal(h.w.document.activeElement, goal); assert.equal(goal.value, 'unsaved goal');
    h.click('Context'); h.click('Goal'); assert.equal(h.w.document.querySelector('.al-goal').value, 'unsaved goal'); h.click('Close details'); h.click('Transcript · Goal · Context'); h.click('Goal'); assert.equal(h.w.document.querySelector('.al-goal').value, 'unsaved goal');
    h.click('Transcript'); assert.match(h.w.document.querySelector('.al-drawer-content').textContent, /Fresh transcript/); assert.equal(h.w.document.querySelector('.al-goal'), null);
    h.fail('apollo_live_leave'); h.click('Stop Apollo'); await tick(); await tick(); h.state.session.status = 'stopped'; await h.api.refresh(); assert.doesNotMatch(h.w.document.querySelector('.al-banner').textContent, /may still be listening/); assert.equal(h.w.document.querySelector('.al-input').disabled, true);
  } finally { h.cleanup(); }
});
test('native meeting state retries a rejected acknowledgement and user message statuses stay explicit', async () => {
  const h = setup(); try {
    let reports = 0; h.w.orbit.apolloLive.updateMeetingState = async () => { reports++; return { ok: reports > 1 }; };
    h.state.session.assistant.messages = [{ id: 'u', role: 'user', status: 'response-unknown', text: 'Question' }];
    await h.api.open({ sessionId: 's1' }); await tick(); const first = reports; await h.api.refresh(); await tick(); assert.ok(reports > first); const acknowledged = reports; await h.api.refresh(); await tick(); assert.equal(reports, acknowledged);
    assert.equal(h.w.document.querySelector('.al-message-status').textContent, 'response unknown');
    assert.equal(h.w.document.querySelector('.al-input').maxLength, 4000); assert.equal(Array.from(h.w.document.querySelectorAll('button')).find(n => n.textContent === 'Send').disabled, true);
  } finally { h.cleanup(); }
});
test('editing a goal while save is pending preserves the newer draft', async () => {
  const h = setup(); try {
    h.state.capabilities.tools.push('apollo_live_assistant_goal'); await h.api.open({ sessionId: 's1' }); h.click('Transcript · Goal · Context'); h.click('Goal');
    const goal = h.w.document.querySelector('.al-goal'); assert.equal(goal.maxLength, 1000); goal.value = 'submitted'; goal.dispatchEvent(new h.w.Event('input'));
    const fetch = h.w.fetch; let release; h.w.fetch = async (url, options) => { if (JSON.parse(options.body).tool === 'apollo_live_assistant_goal') await new Promise(resolve => { release = resolve; }); return fetch(url, options); };
    h.click('Save goal'); await tick(); goal.value = 'newer edit'; goal.dispatchEvent(new h.w.Event('input')); release(); await tick(); await tick();
    h.click('Context'); h.click('Goal'); assert.equal(h.w.document.querySelector('.al-goal').value, 'newer edit');
  } finally { h.cleanup(); }
});
test('a poll begun before Stop cannot overwrite the post-stop authoritative state', async () => {
  const h = setup(); try {
    await h.api.open({ sessionId: 's1' }); const fetch = h.w.fetch; let release, delayed = true;
    const old = structuredClone(h.state);
    h.w.fetch = async (url, options) => {
      const request = JSON.parse(options.body);
      if (request.tool === 'apollo_live_status' && delayed) { delayed = false; await new Promise(resolve => { release = resolve; }); return { ok: true, json: async () => ({ result: old }) }; }
      if (request.tool === 'apollo_live_leave') h.state.session.status = 'stopped';
      return fetch(url, options);
    };
    const oldPoll = h.api.refresh(); await tick(); h.click('Stop Apollo'); await tick(); await tick();
    assert.equal(h.w.document.querySelector('.al-state').textContent, 'stopped'); release(); await oldPoll;
    assert.equal(h.w.document.querySelector('.al-state').textContent, 'stopped'); assert.equal(h.w.document.querySelector('.al-input').disabled, true); assert.doesNotMatch(h.w.document.querySelector('.al-banner').textContent, /not confirmed/);
  } finally { h.cleanup(); }
});
test('provider stopping remains pending until a later confirmation', async () => {
  const h = setup(); try {
    await h.api.open({ sessionId: 's1' }); const fetch = h.w.fetch; h.w.fetch = async (url, options) => { if (JSON.parse(options.body).tool === 'apollo_live_leave') h.state.session.status = 'stopping'; return fetch(url, options); };
    h.click('Stop Apollo'); await tick(); await tick(); assert.match(h.w.document.querySelector('.al-banner').textContent, /Waiting for confirmation/); assert.doesNotMatch(h.w.document.querySelector('.al-banner').textContent, /not confirmed/);
    assert.equal(Array.from(h.w.document.querySelectorAll('button')).find(n => n.textContent === 'Stop Apollo').disabled, true);
    h.state.session.status = 'stopped'; h.state.session.stopVerifiedBy = 'host'; await h.api.refresh(); assert.match(h.w.document.querySelector('.al-state').textContent, /confirmed by you/);
  } finally { h.cleanup(); }
});
test('saved stop uncertainty is explanatory and compact details block background interaction', async () => {
  const h = setup(); try {
    h.state.session.status = 'stop_unconfirmed'; h.state.session.assistant.enabled = false; await h.api.open({ sessionId: 's1' });
    assert.match(h.w.document.querySelector('.al-banner').textContent, /may still be listening/); assert.ok(Array.from(h.w.document.querySelectorAll('button')).some(n => n.textContent === 'Retry stop'));
    Object.defineProperty(h.w, 'innerWidth', { value: 400, configurable: true }); h.click('Transcript · Goal · Context');
    assert.equal(h.w.document.querySelector('.al-drawer').getAttribute('aria-modal'), 'true'); assert.equal(h.w.document.querySelector('.al-input').parentNode.inert, true); assert.equal(h.w.document.querySelector('.al-scrim').hidden, false);
    h.click('Close details'); assert.equal(h.w.document.querySelector('.al-input').parentNode.inert, false); assert.equal(h.w.document.querySelector('.al-scrim').hidden, true);
  } finally { h.cleanup(); }
});


test('standalone companion groups options and explains an exhausted allowance without suggesting disabled actions', async () => {
 const h=setup(true);
 try {
  await h.api.open({sessionId:'s1'});
  assert.ok(h.w.document.querySelector('.al-options .al-services'));
  assert.match(h.w.document.querySelector('.al-empty').textContent,/Your meeting companion/);
  h.click('What have we decided?');
  assert.equal(h.w.document.querySelector('.al-input').value,'What have we decided?');
  assert.equal(h.calls.some(c=>c.tool==='apollo_live_assistant_message'),false);
  h.state.assistant.allowance={capUsd:0.02,spentUsd:0.0197,windowHours:5};
  h.state.session.assistant.failureCode='MEETING_ASSISTANT_ALLOWANCE';
  h.state.session.assistant.error='Assistant allowance exhausted';
  await h.api.refresh();
  assert.match(h.w.document.querySelector('.al-banner').textContent,/\$0\.0197 used.*\$0\.02 shared allowance per 5 hours/);
  assert.match(h.w.document.querySelector('.al-empty').textContent,/Assistant paused/);
  assert.equal(h.w.document.querySelector('.al-starters'),null);
 } finally {h.cleanup();}
});

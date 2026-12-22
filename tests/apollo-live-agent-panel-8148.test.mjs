import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const script = readFileSync(new URL('../defaults/plugins/orbit-apollo-live/panel.js', import.meta.url), 'utf8');
const wait = () => new Promise(resolve => setTimeout(resolve, 20));
function fixture(session = null) { return { mode:'shadow', configured:{baseUrl:'https://vexa.test',hasApiKey:true}, assistant:{available:true,model:'Host model',billingLabel:'Host billing'},capabilities:{privateAssistant:true,tools:['apollo_live_assistant_message','apollo_live_assistant_suggestions']},session }; }
function session(extra={}) {return {id:'s1',status:'transcribing',assistant:{enabled:true,suggestionsEnabled:true,messages:[]},...extra};}
async function setup(surface, handler) {
 const dom = new JSDOM(readFileSync(new URL('../defaults/plugins/orbit-apollo-live/'+surface, import.meta.url),'utf8'),{url:'http://localhost/',runScripts:'outside-only'}), calls=[];
 dom.window.fetch=async(_,init)=>{const request=JSON.parse(init.body); calls.push(request);const result=await handler(request.tool,request.args);return {ok:true,status:200,json:async()=>({ok:true,result})};};
 dom.window.eval(script); await wait();
 return {dom,doc:dom.window.document,calls,close(){dom.window.dispatchEvent(new dom.window.Event('pagehide'));dom.window.close();}};
}

function agentState(active=false) {
 const state=fixture(active?session():null);
 state.assistant.projectContextAvailable=true; state.assistant.projects=[{slug:'orbit',name:'Orbit'}];
 state.capabilities.privateProjectContext=true;state.capabilities.tools.push('apollo_live_assistant_prepare_action');return state;
}
function proposal(extra={}) { return {id:'p1',role:'assistant',status:'complete',text:'A next step',proposal:{operation:'queue.create',project:'orbit',title:'<img src=x> Launch',body:'Assign an owner'},lookups:[{query:'launch plans',status:'complete',sourceIds:['k1']}],knowledgeSources:[{id:'k1',path:'context/core/launch.md',excerpt:'<script>plain</script>'},{id:'bad',path:'C:/private/key.txt',excerpt:'secret'}],...extra}; }
for(const surface of ['panel.html','mobile.html']) test(surface+' preserves goal and project edits and requires explicit knowledge consent',async()=>{
 let state=agentState();const view=await setup(surface,async()=>state);try{
 const {doc,dom}=view;doc.getElementById('assistant-consent').click();doc.getElementById('assistant-goal').value='Leave with an owner';const project=doc.getElementById('assistant-project');project.value='orbit';project.dispatchEvent(new dom.window.Event('change'));
 dom.window.dispatchEvent(new dom.window.Event('online'));await wait();assert.equal(project.value,'orbit');assert.equal(doc.getElementById('assistant-goal').value,'Leave with an owner');assert.equal(doc.getElementById('assistant-project-consent').checked,false);
 doc.getElementById('assistant-project-consent').click();doc.getElementById('meeting-url').value='https://meet.google.com/abc-defg-hij';doc.getElementById('host-speaker').value='Host';doc.getElementById('consent').click();doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();
 const args=view.calls.find(call=>call.tool==='apollo_live_join').args;assert.equal(args.assistantGoal,'Leave with an owner');assert.equal(args.assistantProject,'orbit');assert.equal(args.assistantProjectContextConsentConfirmed,true);
 state=agentState(true);dom.window.dispatchEvent(new dom.window.Event('online'));await wait();assert.equal(project.disabled,true);assert.equal(doc.getElementById('assistant-goal').disabled,true);
 }finally{view.close();}
});
test('older host disables knowledge but retains manual private chat',async()=>{
 const view=await setup('panel.html',async()=>fixture(session()));try{assert.equal(view.doc.getElementById('assistant-project').disabled,true);assert.match(view.doc.getElementById('assistant-project-availability').textContent,/unavailable/);const input=view.doc.getElementById('assistant-input');input.value='Help';input.dispatchEvent(new view.dom.window.Event('input'));assert.equal(view.doc.getElementById('assistant-send').disabled,false);}finally{view.close();}
});
test('proposal uses plain text citations and preparation opens review without queueing',async()=>{
 const state=agentState(true);state.session.assistant.goal='Owner and launch date';state.session.assistant.project='orbit';state.session.assistant.messages=[proposal()];
 const view=await setup('panel.html',async(tool)=>{if(tool==='apollo_live_status')return state;if(tool==='apollo_live_assistant_prepare_action'){state.session.assistant.messages[0].preparedDraftId='d1';return {draftId:'d1'};}return {};});try{
 const {doc}=view;assert.match(doc.getElementById('assistant-scope').textContent,/Owner and launch date.*Orbit/);assert.equal(doc.querySelector('#assistant-messages img'),null);assert.equal(doc.querySelector('#assistant-messages script'),null);assert.match(doc.getElementById('assistant-messages').textContent,/Lookup complete.*launch plans/);assert.match(doc.getElementById('assistant-messages').textContent,/context\/core\/launch.md/);assert.doesNotMatch(doc.getElementById('assistant-messages').textContent,/private\/key.txt/);
 doc.querySelector('.assistant-prepare').click();await wait();await wait();assert.equal(view.calls.filter(call=>call.tool==='apollo_live_assistant_prepare_action').length,1);assert.equal(doc.getElementById('view-review').hidden,false);assert.match(doc.getElementById('assistant-messages').textContent,/Prepared for review/);assert.equal(view.calls.some(call=>/execute|queue_create/.test(call.tool)),false);
 }finally{view.close();}
});
test('fresh corrected or stopped proposals never prepare',async()=>{
 for(const changed of ['corrected','stopped','body']){
  const state=agentState(true);state.session.assistant.messages=[proposal()];let reads=0;const view=await setup('mobile.html',async(tool)=>{if(tool==='apollo_live_status'){reads++;if(reads>1){if(changed==='corrected')state.session.assistant.messages[0].retracted=true;if(changed==='stopped')state.session.status='stopped';if(changed==='body')state.session.assistant.messages[0].proposal.body='Changed';}return state;}return {};});
  try{view.doc.querySelector('.assistant-prepare').click();await wait();assert.equal(view.calls.some(call=>call.tool==='apollo_live_assistant_prepare_action'),false);assert.match(view.doc.getElementById('assistant-state').textContent,/changed/);}finally{view.close();}
 }
});


test('selected project requires permission; transcript-only selection permits joining',async()=>{
 const state=agentState();state.assistant.projects.push({slug:'../private',name:'Unsafe'});const view=await setup('panel.html',async()=>state);try{
 const {doc,dom}=view;assert.equal(doc.querySelector('option[value="../private"]'),null);doc.getElementById('assistant-consent').click();const project=doc.getElementById('assistant-project');project.value='orbit';project.dispatchEvent(new dom.window.Event('change'));doc.getElementById('meeting-url').value='https://meet.google.com/abc-defg-hij';doc.getElementById('host-speaker').value='Host';doc.getElementById('consent').click();assert.equal(doc.getElementById('join').disabled,true);doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));assert.match(doc.getElementById('notice').textContent,/Confirm private project knowledge permission/);assert.equal(view.calls.some(call=>call.tool==='apollo_live_join'),false);
 state.assistant.projectContextAvailable=false;dom.window.dispatchEvent(new dom.window.Event('online'));await wait();assert.equal(project.disabled,false);doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));assert.match(doc.getElementById('notice').textContent,/Project knowledge is unavailable/);
 project.value='';project.dispatchEvent(new dom.window.Event('change'));assert.equal(doc.getElementById('join').disabled,false);doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();const args=view.calls.find(call=>call.tool==='apollo_live_join').args;assert.equal(args.assistantProject,undefined);assert.equal(args.assistantProjectContextConsentConfirmed,undefined);
 }finally{view.close();}
});
test('lookup outcomes and prepared history do not claim a task remains unqueued',async()=>{
 const state=agentState(true);state.session.assistant.messages=[proposal({preparedDraftId:'d1',lookups:[{query:'launch',status:'ok',sourceIds:['k1']},{query:'owners',status:'unavailable',sourceIds:[]}]})];state.session.actions=[{draftId:'d1',operation:'queue.create',status:'confirmed'}];const view=await setup('mobile.html',async()=>state);try{
 const text=view.doc.getElementById('assistant-messages').textContent;assert.match(text,/Lookup complete: launch/);assert.match(text,/Lookup unavailable: owners/);assert.match(text,/Prepared for review/);assert.doesNotMatch(text,/nothing queued/i);assert.equal(view.doc.querySelector('.assistant-citation summary').textContent,'context/core/launch.md');
 }finally{view.close();}
});

for (const surface of ['panel.html', 'mobile.html']) test(surface + ' displays private research activity and streamed receiving state as plain text', async () => {
 const state = agentState(true);
 state.session.assistant.activity = [{ name: 'orbit_read_file', query: '<img src=x> docs/runbook.md', status: 'ok' },
  { name: 'mcp.docs.read', query: 'owner', status: 'denied' }];
 state.session.assistant.receiving = 100;
 state.session.assistant.messages = [proposal({ knowledgeSources: [{ id: 'k1', path: 'docs/runbook.md', excerpt: '<script>evidence</script>', truncated: true }] })];
 const view = await setup(surface, async () => state);
 try {
  assert.match(view.doc.getElementById('assistant-research').textContent, /Read complete.*docs\/runbook.md.*Access denied.*Receiving Apollo/s);
  assert.equal(view.doc.querySelector('#assistant-research img'), null);
  assert.equal(view.doc.querySelector('#assistant-messages script'), null);
  assert.match(view.doc.getElementById('assistant-messages').textContent, /Excerpt shortened/);
  assert.match(view.doc.getElementById('assistant-project-consent').nextElementSibling.textContent, /code, documents, knowledge, task status and permitted connectors/);
 } finally { view.close(); }
});

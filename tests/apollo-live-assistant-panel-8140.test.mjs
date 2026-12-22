import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const script = readFileSync(new URL('../defaults/plugins/orbit-apollo-live/panel.js', import.meta.url), 'utf8');
const wait = () => new Promise(resolve => setTimeout(resolve, 20));
function fixture(session = null) { return { mode:'shadow', configured:{assistantDefaultEnabled:true,baseUrl:'https://vexa.test',hasApiKey:true}, assistant:{available:true,model:'Host model',billingLabel:'Host billing'},capabilities:{privateAssistant:true,tools:['apollo_live_assistant_message','apollo_live_assistant_suggestions']},session }; }
function session(extra={}) {return {id:'s1',status:'transcribing',assistant:{enabled:true,suggestionsEnabled:true,messages:[]},...extra};}
async function setup(surface, handler) {
 const dom = new JSDOM(readFileSync(new URL('../defaults/plugins/orbit-apollo-live/'+surface, import.meta.url),'utf8'),{url:'http://localhost/',runScripts:'outside-only'}), calls=[];
 dom.window.fetch=async(_,init)=>{const request=JSON.parse(init.body); calls.push(request);const result=await handler(request.tool,request.args);return {ok:true,status:200,json:async()=>({ok:true,result})};};
 dom.window.eval(script); await wait();
 return {dom,doc:dom.window.document,calls,close(){dom.window.dispatchEvent(new dom.window.Event('pagehide'));dom.window.close();}};
}
for (const surface of ['panel.html', 'mobile.html']) test(surface + ' saves an explicit Codex account/model and locks billing selection during a meeting', async () => {
 let state = fixture(); state.capabilities.tools.push('apollo_live_configure');
 const view = await setup(surface, async (tool, args) => {
  if (tool === 'apollo_live_configure') state = { ...state, configured: { ...state.configured, ...args },
   assistant: { ...state.assistant, agent: 'codex', model: 'fixture-model', billingLabel: 'Uses your ChatGPT plan',
    memoryLabel: 'ChatGPT memory and Projects are not inherited.', models: [{ id: 'fixture-model', label: 'Fixture' }] } };
  return state;
 });
 try {
  const { doc, dom } = view;
  doc.getElementById('assistant-agent').value = 'codex'; doc.getElementById('assistant-agent').dispatchEvent(new dom.window.Event('change'));
  doc.getElementById('assistant-model').value = 'fixture-model'; doc.getElementById('assistant-model').dispatchEvent(new dom.window.Event('input'));
  doc.getElementById('assistant-save-agent').click(); await wait();
  assert.deepEqual(view.calls.find(c => c.tool === 'apollo_live_configure').args, { assistantAgent: 'codex', assistantModel: 'fixture-model' });
  assert.match(doc.getElementById('assistant-account-details').textContent, /do not guarantee model access/);
  assert.match(doc.getElementById('assistant-account-details').textContent, /not inherited/);
  assert.equal(doc.getElementById('assistant-models').children.length, 1);
  state = { ...state, session: session() }; dom.window.dispatchEvent(new dom.window.Event('online')); await wait();
  assert.equal(doc.getElementById('assistant-agent').disabled, true);
  assert.equal(doc.getElementById('assistant-save-agent').disabled, true);
 } finally { view.close(); }
});
for(const surface of ['panel.html','mobile.html']) test(surface+' requires distinct private consent and transcription consent',async()=>{
 const view=await setup(surface,async()=>fixture());try {
 const {doc,dom}=view; doc.getElementById('meeting-url').value='https://meet.google.com/abc-defg-hij';doc.getElementById('host-speaker').value='Host';assert.equal(doc.getElementById('assistant-consent').checked,true);
 assert.equal(doc.getElementById('join').disabled,true);doc.getElementById('consent').click();doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();
 const join=view.calls.find(c=>c.tool==='apollo_live_join');assert.equal(join.args.assistantConsentConfirmed,true);assert.equal(join.args.modelConsentConfirmed,false);assert.equal(doc.getElementById('assistant-card').hidden,true);
 }finally{view.close();}
});
test('private messages are chronological plain text and suggestions pause permits manual messaging',async()=>{
 let state=fixture(session({assistant:{enabled:true,suggestionsEnabled:false,messages:[{id:'a',role:'assistant',kind:'suggestion',text:'<img src=x>'},{id:'b',role:'user',text:'Question'}]}}));
 const view=await setup('panel.html',async(tool)=>tool==='apollo_live_status'?state:{});try{
 const {doc,dom}=view;assert.equal(doc.querySelector('#assistant-messages img'),null);assert.match(doc.getElementById('assistant-messages').textContent,/<img src=x>.*Question/);assert.equal(doc.getElementById('assistant-suggestions').textContent,'Resume suggestions');
 const input=doc.getElementById('assistant-input');input.value='Help me';input.dispatchEvent(new dom.window.Event('input'));input.focus();assert.equal(doc.getElementById('assistant-send').disabled,false);doc.getElementById('assistant-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();assert.equal(view.calls.find(c=>c.tool==='apollo_live_assistant_message').args.text,'Help me');assert.equal(input.value,'');assert.equal(doc.activeElement,input);
 state=fixture(session({status:'stopped',assistant:{...state.session.assistant,enabled:false}}));dom.window.dispatchEvent(new dom.window.Event('online'));await wait();assert.equal(doc.getElementById('assistant-card').hidden,true);assert.equal(doc.querySelectorAll('#assistant-messages article').length,2);assert.equal(doc.getElementById('assistant-form').hidden,true);assert.match(doc.getElementById('assistant-state').textContent,/read-only/);
 }finally{view.close();}
});
test('failed sends retain composition and reuse id; changed sessions prevent sends',async()=>{
 let state=fixture(session()), fail=true;
 const view=await setup('panel.html',async(tool)=>{if(tool==='apollo_live_status')return state;if(fail)throw Error('Unavailable');return {};});try{
 const {doc,dom}=view,input=doc.getElementById('assistant-input'),form=doc.getElementById('assistant-form');input.value='Keep this';input.dispatchEvent(new dom.window.Event('input'));form.dispatchEvent(new dom.window.Event('submit',{cancelable:true}));form.dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();assert.equal(input.value,'Keep this');assert.equal(view.calls.filter(c=>c.tool==='apollo_live_assistant_message').length,1);fail=false;form.dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();const sends=view.calls.filter(c=>c.tool==='apollo_live_assistant_message');assert.equal(sends[0].args.clientMessageId,sends[1].args.clientMessageId);
 input.value='New';input.dispatchEvent(new dom.window.Event('input'));state=fixture(session({id:'s2'}));form.dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();assert.equal(view.calls.filter(c=>c.tool==='apollo_live_assistant_message').length,2);assert.equal(input.value,'New');assert.match(doc.getElementById('assistant-state').textContent,/changed/);
 }finally{view.close();}
});
test('tool capability gates fail closed and session opt-in is required',async()=>{
 for(const change of [{capabilities:{privateAssistant:true,tools:['apollo_live_assistant_message']}},{assistant:{available:false,unavailableReason:'Sign in to enable Apollo'}},{session:session({assistant:{enabled:false,messages:[]}})}]){
  const view=await setup('mobile.html',async()=>({...fixture(session()),...change}));try{
   assert.equal(view.doc.getElementById('assistant-send').disabled,true);assert.equal(view.doc.getElementById('assistant-suggestions').disabled,true);
   if(change.session){assert.equal(view.doc.getElementById('assistant-card').hidden,false);assert.equal(view.doc.getElementById('assistant-form').hidden,true);}
   else assert.equal(view.doc.getElementById('assistant-consent').disabled,true);
  }finally{view.close();}
 }
});
test('successful send preserves a newer composition; pause explicitly calls its tool',async()=>{
 let resolveSend, state=fixture(session());
 const view=await setup('panel.html',async(tool,args)=>{
  if(tool==='apollo_live_status')return state;
  if(tool==='apollo_live_assistant_message')return new Promise(resolve=>{resolveSend=resolve;});
  if(tool==='apollo_live_assistant_suggestions'){state.session.assistant.suggestionsEnabled=args.enabled;return {};}
 });try{
  const {doc,dom}=view,input=doc.getElementById('assistant-input');input.value='First';input.dispatchEvent(new dom.window.Event('input'));doc.getElementById('assistant-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();input.value='Second';input.dispatchEvent(new dom.window.Event('input'));resolveSend({});await wait();assert.equal(input.value,'Second');
  doc.getElementById('assistant-suggestions').click();await wait();assert.equal(view.calls.find(c=>c.tool==='apollo_live_assistant_suggestions').args.enabled,false);assert.equal(doc.getElementById('assistant-send').disabled,false);assert.equal(doc.getElementById('assistant-suggestions').textContent,'Resume suggestions');
 }finally{view.close();}
});
test('corrected advice is visibly withdrawn and unsuccessful user requests are explicit',async()=>{
 const view=await setup('panel.html',async()=>fixture(session({assistant:{enabled:true,suggestionsEnabled:true,messages:[{id:'old',role:'assistant',kind:'suggestion',text:'Schedule on Friday',retracted:true,status:'transcript-corrected'},{id:'failed',role:'user',text:'Please clarify',status:'not-sent'},{id:'unknown',role:'user',text:'What changed?',status:'response-unknown'},{id:'cancel',role:'user',text:'Continue',status:'interrupted'}]}})));
 try{
  const rows=view.doc.querySelectorAll('#assistant-messages article');assert.equal(rows[0].classList.contains('assistant-retracted'),true);assert.match(rows[0].textContent,/Withdrawn.*no longer current/);assert.match(rows[1].textContent,/Not sent/);assert.match(rows[2].textContent,/Reply unconfirmed/);assert.match(rows[3].textContent,/Reply interrupted/);
 }finally{view.close();}
});
test('a corrected user question remains intact and unavailable opt-in can be unchecked',async()=>{
 let state=fixture(session({assistant:{enabled:true,suggestionsEnabled:true,messages:[{id:'q',role:'user',text:'My original question',status:'transcript-corrected'}]}}));
 const view=await setup('panel.html',async()=>state);try{
  const {doc,dom}=view,row=doc.querySelector('#assistant-messages article');assert.equal(row.classList.contains('assistant-retracted'),false);assert.match(row.textContent,/My original question.*Reply interrupted.*Send a new message/);assert.doesNotMatch(row.textContent,/Withdrawn/);
  state=fixture();dom.window.dispatchEvent(new dom.window.Event('online'));await wait();doc.getElementById('meeting-url').value='https://meet.google.com/abc-defg-hij';doc.getElementById('host-speaker').value='Host';doc.getElementById('consent').click();assert.equal(doc.getElementById('assistant-consent').checked,true);
  state={...fixture(),assistant:{available:false,unavailableReason:'Sign in required'}};dom.window.dispatchEvent(new dom.window.Event('online'));await wait();assert.equal(doc.getElementById('join').disabled,true);assert.equal(doc.getElementById('assistant-consent').disabled,false);doc.getElementById('assistant-consent').click();assert.equal(doc.getElementById('assistant-consent').checked,false);assert.equal(doc.getElementById('join').disabled,false);assert.equal(doc.getElementById('assistant-consent').disabled,true);
 }finally{view.close();}
});
test('completed assistant questions do not claim to be answered',async()=>{
 const view=await setup('panel.html',async()=>fixture(session({assistant:{enabled:true,suggestionsEnabled:true,messages:[{id:'a',role:'assistant',kind:'question',text:'Which date works?',status:'complete'},{id:'u',role:'user',text:'Friday',status:'complete'}]}})));
 try{const rows=view.doc.querySelectorAll('#assistant-messages article');assert.doesNotMatch(rows[0].textContent,/Answered/);assert.match(rows[1].textContent,/Answered/);assert.match(view.doc.getElementById('mode-explanation').textContent,/talk privately with you/);assert.match(view.doc.getElementById('mode-explanation').textContent,/Messages to meeting participants/);assert.match(view.doc.getElementById('idle-status').textContent,/private Apollo assistance/);}finally{view.close();}
});

for (const surface of ['panel.html', 'mobile.html']) test(surface + ' quiet and dismissal controls preserve pause and keep recap private plain text', async () => {
 let state = fixture(session({assistant:{enabled:true,suggestionsEnabled:false,quiet:false,messages:[{id:'a',role:'assistant',topicKey:'release',text:'Check release evidence'}],
   memory:{issues:[{topicKey:'release',title:'<img src=x>',summary:'A routine decision',status:'resolved',answer:'Private answer',events:[{changeReason:'Owner changed'}]}]}}}));
 const view = await setup(surface, async (tool, args) => {
  if (tool === 'apollo_live_assistant_suggestions') {Object.assign(state.session.assistant, {quiet:args.quiet ?? state.session.assistant.quiet}); return {};}
  return state;
 });
 try {
  const {doc} = view; assert.equal(doc.querySelector('#assistant-issues img'), null);
  assert.match(doc.getElementById('assistant-issues').textContent, /A routine decision.*Private answer.*Owner changed/);
  doc.getElementById('assistant-quiet').click(); await wait();
  const quiet = view.calls.find(c => c.tool === 'apollo_live_assistant_suggestions');
  assert.deepEqual(quiet.args, {sessionId:'s1',enabled:false,quiet:true});
  assert.equal(doc.getElementById('assistant-quiet').getAttribute('aria-pressed'), 'true');
  assert.equal(doc.getElementById('assistant-suggestions').textContent, 'Resume suggestions');
  Array.from(doc.querySelectorAll('#assistant-messages button')).find(n => n.textContent === 'Dismiss topic').click(); await wait();
  assert.equal(view.calls.filter(c => c.tool === 'apollo_live_assistant_suggestions').at(-1).args.dismissTopic, 'release');
 } finally {view.close();}
});

for (const surface of ['panel.html','mobile.html']) test(surface+' joins directly after completed meeting with remembered name and assistance', async()=>{
 let state=fixture(session({status:'stopped',endSummary:{status:'pending'},assistant:{enabled:false,messages:[]}}));
 state.configured.meetingDisplayName='Remembered Host';
 const view=await setup(surface,async()=>state);
 try {
  const {doc,dom}=view;
  assert.equal(doc.getElementById('start-new').hidden,true);
  assert.equal(doc.getElementById('host-speaker').value,'Remembered Host');
  assert.equal(doc.getElementById('assistant-consent').checked,true);
  doc.getElementById('meeting-url').value='https://meet.google.com/abc-defg-hij';
  doc.getElementById('consent').click();
  assert.equal(doc.getElementById('join').disabled,true);
  state.session.endSummary.status='complete';dom.window.dispatchEvent(new dom.window.Event('online'));await wait();
  assert.equal(doc.getElementById('join').disabled,false);
  doc.getElementById('join-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));await wait();
  const call=view.calls.find(c=>c.tool==='apollo_live_join');
  assert.equal(call.args.hostSpeakerId,'Remembered Host');
  assert.equal(call.args.assistantConsentConfirmed,true);
  assert.equal(view.calls.some(c=>c.tool==='apollo_live_delete'||c.tool==='apollo_live_start_new'),false);
  assert.equal(doc.getElementById('consent').checked,false);
 } finally {view.close();}
});
for(const surface of ['panel.html','mobile.html']) test(surface+' keeps provider details in Settings and removes duplicate drafts consent',async()=>{
 const view=await setup(surface,async()=>fixture());
 try{
  const d=view.doc;
  for(const id of ['live-service-choices','assistant-agent','managed-plan','service-name']) assert.ok(d.getElementById('view-settings').contains(d.getElementById(id)));
  assert.equal(d.getElementById('model-consent').type,'hidden');
  assert.equal(d.querySelector('.assistant-join-options').parentElement.tagName,'DETAILS');
  assert.equal(d.querySelector('.assistant-join-options').parentElement.open,false);
  assert.equal(d.getElementById('assistant-recap').open,true);
 }finally{view.close();}
});

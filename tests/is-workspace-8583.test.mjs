import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { openImageStudioWorkspace, acknowledgeImageStudioWorkspace, waitForImageStudioViewers } from '../src/image-studio-workspace.js';
import { imageStudioWorkflowHelp, imageStudioLiveRequest } from '../src/mcp-tools/image-studio-live.js';
import { createBillingToolCategory } from '../src/mcp-tools/billing.js';

const textResult = data => ({content:[{type:'text',text:JSON.stringify(data)}]});

test('workspace request is correlated; unrelated, malformed and stale acknowledgements fail', async () => {
  let request;
  const result = openImageStudioWorkspace(event => { request = event; });
  assert.equal(request.type, 'is-workspace-open');
  assert.equal(acknowledgeImageStudioWorkspace({requestId:'wrong',ready:true}), false);
  assert.equal(acknowledgeImageStudioWorkspace({requestId:request.requestId,ready:'true'}), false);
  assert.equal(acknowledgeImageStudioWorkspace({requestId:request.requestId,ready:true}), true);
  assert.deepEqual(await result, {workspaceReady:true});
  assert.equal(acknowledgeImageStudioWorkspace({requestId:request.requestId,ready:true}), false);
});

test('missing dashboard and failed navigation never claim readiness', async () => {
  let request;
  const result = await openImageStudioWorkspace(event => { request=event; }, {timeoutMs:5});
  assert.equal(result.workspaceReady,false);
  assert.equal(result.reason,'workspace-not-acknowledged');
  assert.equal(acknowledgeImageStudioWorkspace({requestId:request.requestId,ready:true}),false);
  const failed = await openImageStudioWorkspace(event => acknowledgeImageStudioWorkspace({...event,ready:false}));
  assert.equal(failed.reason,'workspace-load-failed');
  assert.throws(() => openImageStudioWorkspace(null), /unavailable/);
  await assert.rejects(openImageStudioWorkspace(() => {throw Error('closed');}), /closed/);
});

test('viewer readiness waits for registration, preserves multiple/paused viewers, and reports disconnect', async () => {
  let reads=0;
  const clients=[{id:'one',paused:true},{id:'two',busy:true}];
  const result=await waitForImageStudioViewers(async()=>textResult({clients:++reads>1?clients:[]}),{intervalMs:1});
  assert.deepEqual(JSON.parse(result.content[0].text).clients,clients);
  const missing=await waitForImageStudioViewers(async()=>textResult({clients:[]}),{timeoutMs:0});
  assert.equal(missing.isError,true);
  assert.equal(JSON.parse(missing.content[0].text).reason,'viewer-not-connected');
});

test('help examples conform to advertised schemas and malformed requests fail locally', () => {
  const help=imageStudioWorkflowHelp();
  assert.equal(help.tools.length,26);
  for(const example of help.examples) assert.doesNotThrow(()=>imageStudioLiveRequest(example.tool,example.arguments));
  for (const args of [
    {modelId:'hf-magi-2',surface:'video',operation:'text-to-video',settings:{}},
    {modelId:'hf-magi-2',surface:'invalid',operation:'text-to-video',params:{}},
    {modelId:'hf-magi-2',surface:'video',operation:'text-to-video',params:[],context:{imageProvided:'true'}},
  ]) assert.throws(()=>imageStudioLiveRequest('is_model_validate',args));
  assert.throws(()=>imageStudioLiveRequest('is_video_control',{clientId:'a',operation:'configure',expectedRevision:0,settings:{duration:'6'}}),/number/);
});

test('billing dispatch opens through existing event channel; help/errors are offline and no paid route is contacted', async () => {
  const original=globalThis.fetch;
  const paths=[];
  globalThis.fetch=async url=>{
    paths.push(new URL(url).pathname);
    return new Response(JSON.stringify(String(url).includes('/clients')?{clients:[{id:'embedded'}]}:{ok:true}),{headers:{'content-type':'application/json'}});
  };
  try {
    const category=createBillingToolCategory({config:{projects:{}},broadcastWorkspaceFn:event=>acknowledgeImageStudioWorkspace({...event,ready:true})});
    const help=await category.execute('is_workflow_help',{tool:'is_model_validate'});
    assert.equal(JSON.parse(help.content[0].text).tools[0].name,'is_model_validate');
    const bad=await category.execute('is_model_validate',{model:'wrong'});
    assert.equal(bad.isError,true);
    assert.equal(JSON.parse(bad.content[0].text).help.tools[0].name,'is_model_validate');
    assert.equal(paths.length,0);
    const opened=JSON.parse((await category.execute('is_workspace_open',{})).content[0].text);
    assert.equal(opened.workspaceReady,true);
    assert.deepEqual(opened.clients,[{id:'embedded'}]);
    assert.equal(opened.clientId,undefined); // never chooses an unrelated viewer
    assert.ok(paths.every(path=>['/api/health','/health','/api/live-review/clients'].includes(path)),paths.join(','));
  } finally {globalThis.fetch=original;}
});

test('real dashboard handler opens existing mode and acknowledges ready/error without a standalone launch', async () => {
  const html=readFileSync(new URL('../src/dashboard.html',import.meta.url),'utf8');
  const start=html.indexOf("_sseRouter.on('is-workspace-open'");
  const end=html.indexOf("_sseRouter.on('apollo-open-panel'",start);
  const source=html.slice(start,end);
  for(const desktop of [true,false]) for(const loads of [true,false]) {
    let handler,opens=0,ack;
    const context={window:{orbit:desktop?{}:null},_sseRouter:{on:(_name,fn)=>handler=fn},
      enterImageStudioMode:()=>opens++,renderImageStudioView:async()=>{},
      _imageStudioModeActive:true,_imageStudioModeLoadState:loads?'ready':'error',
      fetch:async(_url,opts)=>{ack=JSON.parse(opts.body);},console,setTimeout};
    vm.runInNewContext(source,context);
    await handler({requestId:'request'});
    assert.equal(opens,desktop?1:0);
    if(desktop)assert.deepEqual(ack,{requestId:'request',ready:loads});
    else assert.equal(ack,undefined);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { imageStudioLiveDefinitions, imageStudioLiveRequest, liveCaptureResult } from '../src/mcp-tools/image-studio-live.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
const id='12345678-1234-1234-1234-123456789abc';
test('scene routes preserve revisions and use local storage without a viewer',()=>{
 assert.deepEqual(imageStudioLiveRequest('is_scene_list',{}),{path:'/api/scenes'});
 assert.deepEqual(imageStudioLiveRequest('is_scene_get',{sceneId:id}),{path:'/api/scenes/'+id});
 for(const [name,suffix,extra] of [['is_scene_import','import-local',{path:'C:/fixtures/tree.png'}],['is_scene_save','save',{}],['is_scene_edit','edit',{command:{type:'undo'}}]]) {
  const args={sceneId:id,expectedRevision:3,...extra};
  assert.deepEqual(imageStudioLiveRequest(name,args),{method:'POST',path:'/api/scenes/'+id+'/'+suffix,body:{expectedRevision:3,...extra}});
 }
});
test('live scene schema rejects ambiguous and malformed commands before relay',()=>{
 for(const args of [
  {clientId:id,operation:'capture'},
  {clientId:id,operation:'edit',sceneId:id,expectedRevision:0,command:{type:'remove'}},
  {clientId:id,operation:'edit',sceneId:id,expectedRevision:0,command:{type:'update',objectId:id,changes:{}}},
  {clientId:id,operation:'open',sceneId:'../outside'},
  {clientId:id,operation:'execute'},
 ]) assert.throws(()=>imageStudioLiveRequest('is_scene_control',args));
 const args={clientId:id,operation:'select',sceneId:id,expectedRevision:0,objectId:null};
 assert.equal(imageStudioLiveRequest('is_scene_control',args).body.action,'scene');
});
test('sprite placement, animation updates and clearing use the saved edit route', () => {
 const animation = { columns: 4, rows: 2, frameCount: 7, fps: 12 };
 const commands = [
  { type: 'place', assetId: id, animation },
  { type: 'update', objectId: id, changes: { animation } },
  { type: 'update', objectId: id, changes: { animation: null } },
 ];
 for (const command of commands) {
  assert.deepEqual(imageStudioLiveRequest('is_scene_edit', { sceneId: id, expectedRevision: 4, command }), {
   method: 'POST', path: '/api/scenes/' + id + '/edit', body: { expectedRevision: 4, command },
  });
 }
 const command = { type: 'place', assetId: id, animation: { columns: 4, rows: 2, fps: 61 } };
 assert.throws(() => imageStudioLiveRequest('is_scene_edit', { sceneId: id, expectedRevision: 4, command }));
});
test('crossing playback goes to the selected viewer with its displayed revision', () => {
 const target = { clientId: id, operation: 'preview', objectId: id, sceneId: id, expectedRevision: 5 };
 const endpoint = { x: 18, y: 48 };
 for (const command of [
  { playback: 'play', endpoint, durationMs: 1500 },
  { playback: 'pause' },
  { playback: 'seek', endpoint, progress: 0.75 },
  { playback: 'reset' },
 ]) {
  const args = { ...target, ...command };
  assert.deepEqual(imageStudioLiveRequest('is_scene_control', args), {
   method: 'POST', path: '/api/live-review/command', body: { ...args, action: 'scene' },
  });
 }
 for (const command of [
  { expectedRevision: undefined, playback: 'play', endpoint },
  { playback: 'seek', endpoint },
  { playback: 'seek', progress: 1.1 },
  { playback: 'play', endpoint: { x: 18 } },
 ]) assert.throws(() => imageStudioLiveRequest('is_scene_control', { ...target, ...command }));
});
test('scene capabilities are classified and capture returns MCP image content',()=>{
 for(const name of ['is_scene_list','is_scene_get','is_scene_save'])assert.ok(MCP_READ_TOOL_NAMES.has(name));
 for(const name of ['is_scene_create','is_scene_import','is_scene_edit','is_scene_control'])assert.ok(MCP_WRITE_TOOL_NAMES.has(name));
 assert.equal(imageStudioLiveDefinitions.filter(t=>t.name.startsWith('is_scene_')).length,7);
 const result=liveCaptureResult({content:[{type:'text',text:JSON.stringify({state:{sceneId:id},images:[{mimeType:'image/png',base64:'YQ=='}]})}]});
 assert.deepEqual(result.content[1],{type:'image',mimeType:'image/png',data:'YQ=='});
});

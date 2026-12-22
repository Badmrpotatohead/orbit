import test from 'node:test';
import assert from 'node:assert/strict';
import {createBillingToolCategory} from '../src/mcp-tools/billing.js';
import {imageStudioLiveDefinitions,imageStudioLiveRequest} from '../src/mcp-tools/image-studio-live.js';
import {MCP_READ_TOOL_NAMES,MCP_WRITE_TOOL_NAMES} from '../src/mcp-tool-effects.js';
const original=globalThis.fetch;let calls=[];
test.beforeEach(()=>{calls=[];globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),...opts});return new Response(JSON.stringify(String(url).includes('/command')?{state:{revision:1},images:[{mimeType:'image/png',base64:'YQ=='}]}:{ok:true}),{headers:{'content-type':'application/json'}});};});
test.afterEach(()=>globalThis.fetch=original);
const category=()=>createBillingToolCategory({config:{projects:{},imageStudio:{port:4854}},getSecretFn:()=>null,logFn:()=>{}});
test('catalog covers live tools and conservative read/write classification',()=>{
 const writes = new Set(['is_video_control','is_workspace_open','is_sprite_control','is_sprite_session_import',
  'is_scene_create','is_scene_import','is_scene_edit','is_scene_control','is_game_project_create','is_game_project_edit','is_game_project_geometry_edit',
  'is_game_project_undo','is_game_project_redo','is_game_project_export','is_game_project_link_scene_asset','is_game_play_control','is_game_model_import','is_title_layout_edit']);
 assert.equal(imageStudioLiveDefinitions.length,32);
 for(const tool of imageStudioLiveDefinitions)assert.ok((writes.has(tool.name)?MCP_WRITE_TOOL_NAMES:MCP_READ_TOOL_NAMES).has(tool.name));
});
test('game tools use the persisted editor commands and select the playtest viewer explicitly',async()=>{
 const b=category();
 await b.execute('is_game_project_edit',{projectId:'island',roomId:'exterior',expectedRevision:4,patch:{portals:[]}});
 assert.ok(calls.at(-1).url.endsWith('/api/game-projects/island/edit'));
 assert.deepEqual(JSON.parse(calls.at(-1).body),{roomId:'exterior',expectedRevision:4,patch:{portals:[]}});
 const args={clientId:'browser',projectId:'island',operation:'capture'};
 const result=await b.execute('is_game_play_control',args);
 assert.equal(result.content[1].type,'image');
 assert.deepEqual(JSON.parse(calls.at(-1).body),{...args,action:'game'});
});
test('read discovery routes and validation preserve the existing local relay',async()=>{
 const b=category();for(const [name,args] of [['is_models_list',{modelId:'hf-magi-2'}],['is_model_prompt_guide',{modelId:'hf-magi-2'}],['is_model_validate',{modelId:'hf-magi-2',surface:'video',operation:'text-to-video',params:{prompt:'Idle'}}],['is_review_viewers',{}]])assert.ok(!(await b.execute(name,args)).isError);
 assert.ok(calls.some(c=>c.url.endsWith('/api/models/prompt-guide?modelId=hf-magi-2')));assert.ok(calls.some(c=>c.method==='POST'&&c.url.endsWith('/api/models/validate')));
});
test('live control preserves guide/version, exact revision and image content blocks',async()=>{
 const args={clientId:'fixture',operation:'configure',expectedRevision:7,settings:{modelId:'hf-magi-2',promptingGuide:{id:'magi-2-is',version:'a'.repeat(64)}}};
 const r=await category().execute('is_video_control',args);assert.equal(r.content[1].type,'image');assert.equal(r.content[1].data,'YQ==');assert.deepEqual(JSON.parse(calls.at(-1).body),{...args,action:'video'});
});
test('scene animation edits and crossing preview use separate saved and viewer HTTP routes', async () => {
 const id = '12345678-1234-1234-1234-123456789abc';
 const b = category();
 const command = { type: 'place', assetId: id, animation: { columns: 4, rows: 2, fps: 12 } };
 const edit = { sceneId: id, expectedRevision: 7, command };
 const result = await b.execute('is_scene_edit', edit);
 assert.equal(result.isError, undefined);
 assert.ok(calls.at(-1).url.endsWith('/api/scenes/' + id + '/edit'));
 assert.deepEqual(JSON.parse(calls.at(-1).body), { expectedRevision: 7, command });
 const preview = { clientId: id, sceneId: id, expectedRevision: 8, operation: 'preview', playback: 'seek',
  objectId: id, endpoint: { x: 23, y: 44 }, progress: 0.5 };
 assert.equal((await b.execute('is_scene_control', preview)).isError, undefined);
 assert.ok(calls.at(-1).url.endsWith('/api/live-review/command'));
 assert.deepEqual(JSON.parse(calls.at(-1).body), { ...preview, action: 'scene' });
});
test('invalid or unapproved requests fail before any network contact',async()=>{
 const b=category();for(const args of [{clientId:'x',operation:'execute',settings:{}},{clientId:'x',operation:'configure'},{clientId:'x',operation:'state',action:'execute'},{clientId:'x',operation:'load',expectedRevision:1,settings:{path:'C:/not-approved/image.png'}}])assert.equal((await b.execute('is_video_control',args)).isError,true);
 assert.equal(calls.length,0);
});
test('execution is bounded by the existing unpriced session allowance; reads stay available',async()=>{
 const b=category(),args={clientId:'x',operation:'execute',settings:{confirmed:true,confirmationToken:'fixture'}};let refused=false;
 for(let i=0;i<20;i++){const r=await b.execute('is_video_control',args,{mcpSessionId:'live-gate'});if(r.isError){refused=true;break;}}
 assert.equal(refused,true);assert.ok(!(await b.execute('is_review_viewers',{}, {mcpSessionId:'live-gate'})).isError);
});

test('title layout uses the same read and edit routes as the visual editor',()=>{
 assert.deepEqual(imageStudioLiveRequest('is_title_layout_get',{}),{path:'/api/title-layout'});
 const args={operation:'move',id:'garage',device:'phone',x:12,y:0,expectedRevision:'rev'};
 assert.deepEqual(imageStudioLiveRequest('is_title_layout_edit',args),{method:'POST',path:'/api/title-layout',body:args});
});


test('studio geometry, model selection and title clipping use their own bridge routes',async()=>{
 const bridge=category();
 const args={projectId:'island',roomId:'exterior',expectedRevision:4,clipId:'boxed',operation:'widen',amount:8};
 await bridge.execute('is_game_project_geometry_clip',{});
 assert.ok(calls.at(-1).url.endsWith('/api/game-geometry/clip'));
 await bridge.execute('is_game_project_geometry_clip',{projectId:'island'});
 assert.ok(calls.at(-1).url.endsWith('/api/game-projects/island/geometry/clip'));
 await bridge.execute('is_game_project_geometry_edit',args);
 assert.ok(calls.at(-1).url.endsWith('/api/game-projects/island/geometry/edit'));
 assert.deepEqual(JSON.parse(calls.at(-1).body),{roomId:'exterior',expectedRevision:4,clipId:'boxed',operation:'widen',amount:8});
 assert.equal((await bridge.execute('is_game_project_geometry_edit',{...args,amount:0})).isError,true);
 const model={projectId:'island',clientId:'blender-viewer',modelId:'lighthouse'};
 await bridge.execute('is_game_model_selection',model);
 assert.deepEqual(JSON.parse(calls.at(-1).body),{...model,action:'model-selection'});
 await bridge.execute('is_title_layout_clip',{});
 assert.ok(calls.at(-1).url.endsWith('/api/title-layout/clip'));
 const align={operation:'align',id:'garage',targets:['rewards'],device:'phone',expectedRevision:'rev'};
 assert.deepEqual(imageStudioLiveRequest('is_title_layout_edit',align),{method:'POST',path:'/api/title-layout',body:align});
 const help=await bridge.execute('is_workflow_help',{tool:'is_game_model_selection'});
 assert.equal(JSON.parse(help.content[0].text).tools[0].name,'is_game_model_selection');
});

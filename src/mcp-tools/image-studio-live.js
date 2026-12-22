// #8577 — pinned IS-owned schemas; regenerate from Image Studio tools/list when contracts change.
import { readFileSync } from 'node:fs';
export const imageStudioLiveDefinitions = JSON.parse(readFileSync(new URL('./image-studio-live-definitions.json', import.meta.url), 'utf8')).map(t=>({...t,inputSchema:{...t.inputSchema,required:t.inputSchema.required||[]}}));
export const imageStudioLiveNames = imageStudioLiveDefinitions.map(t=>t.name);
export function imageStudioWorkflowHelp(tool) {
 const definitions = tool ? imageStudioLiveDefinitions.filter(t => t.name === tool) : imageStudioLiveDefinitions;
 return {
  tools: definitions,
  instructions: [
   'These are the MCP input schemas, not provider payloads. No local schema files are required.',
   'Scene tools are local and free: list/create/get/import/edit/save work without a viewer. For visible edits, open with is_scene_control, then use the displayed scene ID and exact revision. Capture returns a PNG. Imported images are copied; originals stay unchanged.',
   'In Game Projects, open Geometry tools and box a single Walkable edge or Portal radius. Read is_game_project_geometry_clip and use its current roomId, revision and clipId with is_game_project_geometry_edit. Project Undo reverses the edit.',
   'In Blender-lite, choose Box parts and drag over the loaded GLB. Find the modelProject client with is_review_viewers, then pass that client, project ID and loaded model ID to is_game_model_selection.',
   'In Kaplow UI Designer, box the buttons and read is_title_layout_clip. Use the current revision and selected device for is_title_layout_edit align, with the reference button ID and the target IDs.',
   'Discover model capabilities and fetch its prompting guide before drafting. Examples are illustrative: validate against the current registry, not a promised price or account entitlement.',
   'Validation uses params; live configure uses settings. Its outer operation is configure; settings.operation selects text-to-video or image-to-video.',
   'If the guide was used, add the exact returned promptingGuide {id,version} to validation and configure. Never invent its version.',
   'Open the embedded workspace with is_workspace_open. Select an explicit returned clientId, respect paused/busy state, and read the current revision before every mutation.',
   'For image-to-video, load an approved image copy and validate its real media context. A boolean imageProvided is not an upload.',
   'prepare displays a proposal only. Stop for user approval of that exact proposal before execute. Never automatically retry a paid request; inspect jobs/status after uncertain outcomes.'
  ],
  examples: [
   {tool:'is_game_project_geometry_clip',arguments:{}},
   {tool:'is_game_project_geometry_edit',arguments:{projectId:'lighthouse-demo',roomId:'<boxed room ID>',expectedRevision:2,clipId:'<current clip ID>',operation:'widen',amount:4}},
   {tool:'is_game_model_selection',arguments:{clientId:'<selected modelProject client id>',projectId:'lighthouse-demo',modelId:'lighthouse'}},
   {tool:'is_title_layout_clip',arguments:{}},
   {tool:'is_models_list',arguments:{modelId:'hf-magi-2'}},
   {tool:'is_model_prompt_guide',arguments:{modelId:'hf-magi-2'}},
   {tool:'is_model_validate',arguments:{modelId:'hf-magi-2',surface:'video',operation:'text-to-video',billingMode:'byok',params:{prompt:'A character gently breathes in place. Locked camera.',duration:5,resolution:'1080p',aspect_ratio:'16:9',generate_audio:false}}},
   {tool:'is_workspace_open',arguments:{}},
   {tool:'is_video_control',arguments:{clientId:'<selected client id>',operation:'state'}},
   {tool:'is_video_control',arguments:{clientId:'<selected client id>',operation:'configure',expectedRevision:0,settings:{modelId:'hf-magi-2',operation:'text-to-video',prompt:'A character gently breathes in place. Locked camera.',duration:5,resolution:'1080p',aspect_ratio:'16:9',generate_audio:false}}},
   {tool:'is_video_control',arguments:{clientId:'<selected client id>',operation:'prepare',expectedRevision:1}},
  ].filter(example => !tool || example.tool === tool),
  substitutions: 'Replace clientId and example revision numbers with live state. After configure, use its returned revision (or read state again) for prepare. No example authorizes spend.'
 };
}

// Validate the structural subset used by these pinned schemas before contacting
// IS. Model-specific params remain the registry validator's responsibility.
function validateInput(value, schema, at = 'arguments') {
 if (schema.anyOf && !schema.anyOf.some(candidate => { try { validateInput(value, candidate, at); return true; } catch { return false; } })) throw Error(`${at} does not match a supported operation`);
 if (Object.hasOwn(schema, 'const') && value !== schema.const) throw Error(`${at} has an unsupported value`);
 if (schema.type === 'null' && value !== null) throw Error(`${at} must be null`);
 if (schema.minLength !== undefined && value.length < schema.minLength) throw Error(`${at} is too short`);
 if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) throw Error(`${at} needs properties`);
 if (schema.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw Error(`${at} must be an object`);
 if (schema.type === 'string' && typeof value !== 'string') throw Error(`${at} must be a string`);
 if (schema.type === 'boolean' && typeof value !== 'boolean') throw Error(`${at} must be a boolean`);
 if (['integer','number'].includes(schema.type) && (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)))) throw Error(`${at} must be a ${schema.type}`);
 if (schema.enum && !schema.enum.includes(value)) throw Error(`${at} must be one of: ${schema.enum.join(', ')}`);
 if (schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum) throw Error(`${at} is out of range`);
 if (schema.maxLength !== undefined && value.length > schema.maxLength || schema.pattern && !new RegExp(schema.pattern).test(value)) throw Error(`${at} has an invalid format`);
 if (schema.type === 'object') {
  for (const key of schema.required || []) if (value[key] === undefined) throw Error(`${at}.${key} is required`);
  for (const [key, item] of Object.entries(value)) {
   const child = schema.properties?.[key];
   if (child) validateInput(item, child, `${at}.${key}`);
   else if (schema.additionalProperties === false) throw Error(`Unsupported ${at}.${key}; allowed fields: ${Object.keys(schema.properties || {}).join(', ') || '(none)'}`);
  }
 }
}
export function liveVideoIsPaid(args) { return args.operation === 'execute'; }
export function imageStudioLiveRequest(name,args) {
 const def=imageStudioLiveDefinitions.find(t=>t.name===name);
 if(!def)throw Error('Unknown live Image Studio tool');
 validateInput(args,def.inputSchema);
 if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!Object.hasOwn(def.inputSchema.properties,k)))throw Error('Unsupported live Image Studio arguments');
 for(const k of def.inputSchema.required)if(args[k]===undefined)throw Error(`${k} is required`);
 if(name==='is_workspace_open'||name==='is_workflow_help')return null;
 if(name==='is_game_play_control')return {method:'POST',path:'/api/live-review/command',body:{...args,action:'game'}};
 if(name==='is_game_model_selection')return {method:'POST',path:'/api/live-review/command',body:{...args,action:'model-selection'}};
 if(name==='is_game_project_list')return {path:'/api/game-projects'};
 if(name==='is_game_project_geometry_clip'&&args.projectId===undefined)return {path:'/api/game-geometry/clip'};
 const menuPath=args.screen && args.screen!=='title'?'/api/menu-layout/'+encodeURIComponent(args.screen):'/api/title-layout';
 if(name==='is_title_layout_clip')return {path:menuPath+'/clip'};
 if(name==='is_title_layout_get')return {path:menuPath};
 if(name==='is_title_layout_edit')return {method:'POST',path:menuPath,body:args};
 if(name==='is_game_model_import')return {method:'POST',path:'/api/game-model-assets/import-local',body:args};
 if(name==='is_game_project_link_scene_asset'){
  const {sceneId,...body}=args;
  return {method:'POST',path:'/api/scenes/'+encodeURIComponent(sceneId)+'/link-asset',body};
 }
 if(name.startsWith('is_game_project_')){
  const {projectId,...body}=args;
  const path='/api/game-projects/'+encodeURIComponent(projectId);
  if(name==='is_game_project_create')return {method:'POST',path:'/api/game-projects',body:{...body,id:projectId}};
  if(name==='is_game_project_get')return {path:path+(args.manifest?'/manifest':'')};
  if(name==='is_game_project_geometry_clip')return {path:path+'/geometry/clip'};
  if(name==='is_game_project_geometry_edit'){
   if(body.operation==='widen'&&!(body.amount>0))throw Error('Widen requires a positive amount');
   if(body.operation==='resize'&&body.radius===undefined)throw Error('Resize requires a radius');
   return {method:'POST',path:path+'/geometry/edit',body};
  }
  if(name==='is_game_project_export')return {path:path+'/export/receipt'};
  const action={is_game_project_edit:'edit',is_game_project_undo:'undo',is_game_project_redo:'redo'}[name];
  if(action)return {method:'POST',path:path+'/'+action,body};
 }
 if(name==='is_models_list')return {path:'/api/models/catalog',query:args};
 if(name==='is_model_prompt_guide')return {path:'/api/models/prompt-guide',query:args};
 if(name==='is_model_validate')return {method:'POST',path:'/api/models/validate',body:args};
 if(name==='is_review_viewers')return {path:'/api/live-review/clients'};
 if(name==='is_sprite_session_import')return {method:'POST',path:'/api/sprite-sessions/import',body:args};
 if(name==='is_sprite_control') {
  if(args.operation!=='state'&&!Number.isInteger(args.expectedRevision))throw Error('Read sprite state and supply expectedRevision');
  return {method:'POST',path:'/api/live-review/command',body:{...args,action:'sprite'}};
 }
 if(name==='is_scene_list')return {path:'/api/scenes'};
 if(name==='is_scene_create')return {method:'POST',path:'/api/scenes',body:args};
 if(name==='is_scene_control')return {method:'POST',path:'/api/live-review/command',body:{...args,action:'scene'}};
 if(name.startsWith('is_scene_')) {
  const {sceneId,...body}=args;
  const route='/api/scenes/'+encodeURIComponent(sceneId);
  if(name==='is_scene_get')return {path:route};
  const suffix={is_scene_import:'/import-local',is_scene_edit:'/edit',is_scene_save:'/save'}[name];
  if(!suffix)throw Error('Unknown scene operation');
  return {method:'POST',path:route+suffix,body};
 }
 if(typeof args.clientId!=='string'||!args.clientId.trim()||!def.inputSchema.properties.operation.enum.includes(args.operation))throw Error('Select an explicit viewer and supported operation');
 const settings=args.settings||{};
 if(typeof settings!=='object'||Array.isArray(settings)||Object.keys(settings).some(k=>!Object.hasOwn(def.inputSchema.properties.settings.properties,k)))throw Error('Unsupported video settings');
 if(['load','replace','clear','import_video','configure','prepare','open_job'].includes(args.operation)&&!Number.isInteger(args.expectedRevision))throw Error('Read state and supply expectedRevision before changing the viewer');
 if(liveVideoIsPaid(args)&&(settings.confirmed!==true||typeof settings.confirmationToken!=='string'||!settings.confirmationToken))throw Error('Explicit approval and the prepared confirmationToken are required');
 return {method:'POST',path:'/api/live-review/command',body:{...args,action:'video'}};
}
export function liveCaptureResult(result) {
 if(result.isError)return result;
 let data;try{data=JSON.parse(result.content[0].text)}catch{return result;}
 if(!Array.isArray(data.images))return result;
 const {images,...state}=data;
 return {...result,content:[{type:'text',text:JSON.stringify(state)},...images.map(i=>({type:'image',mimeType:i.mimeType,data:i.base64}))]};
}

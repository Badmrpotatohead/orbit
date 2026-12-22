import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../src/dashboard.html',import.meta.url),'utf8');
test('embedded context follows authoritative project selection with exact iframe origin',()=>{
 const calls=[],listeners={}; let project='alpha';
 const frame={src:'http://127.0.0.1:4854/?orbit_embedded=1',getAttribute:()=>frame.src,contentWindow:{postMessage:(...args)=>calls.push(args)}};
 const ctx=vm.createContext({URL,document:{getElementById:()=>frame},getActiveProjectForHighlight:()=>project,window:{addEventListener:(name,fn)=>listeners[name]=fn}});
 const start=source.indexOf('function syncImageStudioProjectContext()');
 vm.runInContext(source.slice(start,source.indexOf('async function renderImageStudioView',start)),ctx);
 ctx.syncImageStudioProjectContext();
 assert.equal(calls[0][0].projectId,'alpha');assert.equal(calls[0][1],'http://127.0.0.1:4854');
 project='beta';listeners.message({source:frame.contentWindow,origin:'http://127.0.0.1:4854',data:{type:'orbit:is-context-ready'}});
 assert.equal(calls.at(-1)[0].projectId,'beta');
 const count=calls.length;
 listeners.message({source:{},origin:'http://127.0.0.1:4854',data:{type:'orbit:is-ready'}});
 listeners.message({source:frame.contentWindow,origin:'https://untrusted.invalid',data:{type:'orbit:is-ready'}});
 assert.equal(calls.length,count);
 project=null;ctx.syncImageStudioProjectContext();assert.equal(calls.at(-1)[0].projectId,null);
});
test('sidebar updates and iframe reuse send context without reloading the editor',()=>{
 assert.match(source,/function renderSidebar\(\) \{\s+syncImageStudioProjectContext\(\)/);
 assert.match(source,/if \(frame.getAttribute\('src'\)\) \{\s+syncImageStudioProjectContext\(\)/);
 assert.match(source,/const projPath = projObj\?\.path \|\| '';/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createBillingToolCategory } from '../src/mcp-tools/billing.js';
import { acknowledgeImageStudioWorkspace } from '../src/image-studio-workspace.js';

// Opt-in integration against a running IS backend, in an isolated headless
// browser. All writes except live-review replies are blocked in that browser.
test('embedded headless viewer opens via production handler and responds through MCP bridge', {
  skip: !process.env.ORBIT_IS_PLAYWRIGHT,
}, async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.ORBIT_IS_PLAYWRIGHT);
  const origin = 'http://127.0.0.1:4854';
  const list = async () => (await (await fetch(`${origin}/api/live-review/clients`)).json()).clients;
  const before = new Set((await list()).map(c => c.id));
  const host = createServer((_req,res)=>{res.setHeader('Content-Type','text/html');res.end('<iframe id="image-studio-mode-frame" style="width:1280px;height:900px"></iframe>');});
  await new Promise(resolve=>host.listen(0,'127.0.0.1',resolve));
  const hostOrigin=`http://127.0.0.1:${host.address().port}`;
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    const errors=[];page.on('requestfailed',r=>errors.push(r.url()+': '+r.failure()?.errorText));page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
    await page.route('**/*', route => {
      const request=route.request(),url=new URL(request.url());
      if(url.origin===hostOrigin && request.method()==='GET')return route.continue();
      if(url.origin!==origin || request.method()!=='GET' && url.pathname!=='/api/live-review/reply')return route.abort();
      return route.continue();
    });
    await page.exposeFunction('ackWorkspace', payload => acknowledgeImageStudioWorkspace(payload));
    await page.goto(hostOrigin);
    // A minimal dashboard host exercises the actual event handler and actual IS
    // iframe. Host navigation is isolated from the operator's Orbit window.
    await page.evaluate(origin => {
      window.orbit={};
      window._imageStudioModeActive=false;
      window._imageStudioModeLoadState='loading';
      window._sseRouter={on:(_name,handler)=>window.openWorkspaceHandler=handler};
      window.enterImageStudioMode=()=>{window._imageStudioModeActive=true;};
      window.renderImageStudioView=async()=>{
        const frame=document.getElementById('image-studio-mode-frame');
        if(frame.getAttribute('src'))return;
        await new Promise((resolve,reject)=>{
          frame.onload=()=>{window._imageStudioModeLoadState='ready';resolve();};
          frame.onerror=reject;
          frame.src=origin+'/?orbit_embedded=1&orbit_port=4853';
        });
      };
      const nativeFetch=window.fetch;
      window.fetch=(url,options)=>url==='/image-studio/workspace-ready'
        ? window.ackWorkspace(JSON.parse(options.body)) : nativeFetch(url,options);
    },origin);
    const html=readFileSync(new URL('../src/dashboard.html',import.meta.url),'utf8');
    const start=html.indexOf("_sseRouter.on('is-workspace-open'");
    await page.addScriptTag({content:html.slice(start,html.indexOf("_sseRouter.on('apollo-open-panel'",start))});
    let delivered;
    const category=createBillingToolCategory({config:{projects:{}},broadcastWorkspaceFn:event=>{delivered=page.evaluate(event=>window.openWorkspaceHandler(event),event);}});
    const response=await category.execute('is_workspace_open',{});
    await delivered;
    assert.ok(!response.isError,JSON.stringify({response,errors,frames:await Promise.all(page.frames().map(async f=>({url:f.url(),title:await f.title().catch(()=>''),controls:await f.locator('#live-agent-controls').count().catch(()=>0)})))}));
    assert.equal(JSON.parse(response.content[0].text).workspaceReady,true);
    let client;
    for(let attempt=0;attempt<40;attempt++) {
      client=(await list()).find(c=>!before.has(c.id));
      if(client)break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.ok(client,'isolated embedded viewer registered');
    const state=await category.execute('is_video_control',{clientId:client.id,operation:'state'});
    assert.ok(!state.isError,JSON.stringify(state));
    assert.equal(typeof JSON.parse(state.content[0].text).state.revision,'number');
  } finally {await browser.close();await new Promise(resolve=>host.close(resolve));}
});

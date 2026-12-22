// Renderer-only loopback fixture server. No Orbit process, DB, Vault, bearer
// token, provider credential or mutation route is opened by this harness.
import http from 'node:http';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve,dirname,extname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {inLedgerProjection} from '../../src/ledger/actual.js';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const assets=new Set(['src/modules/ledger-mode.js','src/modules/ledger-mode.css','src/modules/ledger-presentation.js','src/modules/ledger-notifications.js','src/modules/ledger-projection.js','src/theme-tokens.css','vendor/fonts/fonts.css']);
const html=instant=>`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Isolated Ledger fixture</title>
<link rel="stylesheet" href="/vendor/fonts/fonts.css"><link rel="stylesheet" href="/src/theme-tokens.css"><link rel="stylesheet" href="/src/modules/ledger-mode.css">
<style>html,body{height:100%;margin:0;background:var(--parchment-background)}body{display:flex;flex-direction:column}:root{--sidebar-width:0px;--canvas-margin-right:0px}.material-symbols-rounded{font-family:'Material Symbols Rounded'}#ledger-mode-panel{height:100vh}.fixture-shell-space{position:fixed;inset:0 auto 0 0;width:var(--sidebar-width);border-right:1px solid var(--parchment-border)}.fixture-panel-space{position:fixed;inset:0 0 0 auto;width:var(--canvas-margin-right);border-left:1px solid var(--parchment-border)}</style>
<script>
// Freeze Date before importing the renderer. Sweep's own page clock is also set
// by the driver to this same fixture instant; periods never drift independently.
{const NativeDate=Date,instant=${JSON.stringify(instant)};window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[instant]));}static now(){return NativeDate.parse(instant);}};}
</script></head><body><aside class="fixture-shell-space" aria-label="Sidebar space"></aside><aside class="fixture-panel-space" aria-label="Right panel space"></aside><main id="ledger-mode-panel"></main><script type="module">
import * as L from '/src/modules/ledger-mode.js';
const q=new URLSearchParams(location.search),state=q.get('state')||'populated',view=q.get('view')||'Fleet statement';
document.documentElement.classList.toggle('dark',q.get('dark')==='1');
// Geometry inputs are the real shell variables, not offsets inside Ledger.
document.documentElement.style.setProperty('--sidebar-width',(Number(q.get('sidebar'))||0)+'px');
document.documentElement.style.setProperty('--canvas-margin-right',(Number(q.get('right'))||0)+'px');
localStorage.setItem('orbit-ledger-tour-dismissed','1');
const realFetch=window.fetch.bind(window);window.fetch=(input,options={})=>{const u=new URL(typeof input==='string'?input:input.url,location.href);if(u.origin!==location.origin)return Promise.reject(new Error('Fixture blocks external fetch'));if(u.pathname.startsWith('/api/')){u.searchParams.set('fixtureState',state);return realFetch(u,options);}return realFetch(input,options);};
const host=document.querySelector('main');
if(view==='Costs'){host.classList.add('active');void L.loadLedgerCosts('app-a',host);}
else if(view.startsWith('Guide:')){const d=await(await fetch('/api/ledger/summary?month=2026-09')).json();host.className='lg active';host.innerHTML=L.renderLedgerGuide(d.vendors.find(v=>v.id===view.slice(6)));}
else L.enterLedgerMode(view,view==='Project statement'?'app-a':null);
window.SWEEP_LEDGER_FIXTURE={contract:'orbit-ledger-isolated-v1',captureInstant:${JSON.stringify(instant)}};
</script></body></html>`;

export function createLedgerSweepServer(bundle) {
  if(bundle.contract!=='orbit-ledger-isolated-v1')throw new Error('Expected a synthetic Ledger Sweep bundle');
  return http.createServer((req,res)=>{
    const send=(data,status=200)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
    const u=new URL(req.url,'http://127.0.0.1');
    if(req.method!=='GET')return send({error:'Read-only Ledger fixture; mutations disabled'},403);
    if(u.pathname==='/__ledger_fixture')return send({contract:bundle.contract,captureInstant:bundle.captureInstant});
    if(u.pathname==='/'){res.writeHead(200,{'content-type':'text/html','content-security-policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' data:"});return res.end(html(bundle.captureInstant));}
    if(u.pathname.startsWith('/api/')) {
      const state=u.searchParams.get('fixtureState') || 'populated',month=u.searchParams.get('month') || '2026-09';
      if(state==='error')return send({error:'The synthetic billing source is unavailable'},503);
      // An unfinished read represents loading; it is released when Sweep closes
      // the page. No artificial timer or polling mechanism is added.
      if(state==='loading')return;
      if(u.pathname==='/api/ledger/credentials')return send({candidates:bundle.credentials?.[state] || []});
      const key=state==='secondary'?'populated':state;
      const data=bundle.summaries[key]?.[month+(u.searchParams.get('project')?'-project':'')];
      if(!data)return send({error:'Fixture state/month not declared'},400);
      if(u.pathname==='/api/ledger/summary')return send(state==='secondary'?{...data,node:{secondary:true,stale:true,asOf:bundle.captureInstant}}:data);
      if(u.pathname==='/api/ledger/renewals')return send(data.renewals || []);
      if(u.pathname==='/api/ledger/lines') {
        const project=u.searchParams.get('project'),source=u.searchParams.get('source_id'),currency=u.searchParams.get('currency'),basis=u.searchParams.get('basis');
        const projection=u.searchParams.get('projection') || 'source';
        const rows=(bundle.records[key]?.[month] || []).filter(r=>(!project || r.project===project) && (!source || r.source_id===source) && (!currency || r.currency===currency) && (!basis || r.basis===basis) && (u.searchParams.get('internal')!=='true' || r.source_id.startsWith('internal:')) && inLedgerProjection(r,projection));
        // Fixture cursors are offsets into a fixed synthetic record collection;
        // real SQLite cursor/projection behavior is covered by service tests.
        const after=Number(u.searchParams.get('after') || 0),limit=200;
        return send({month,project,lines:rows.slice(after,after+limit),next:after+limit<rows.length?String(after+limit):null});
      }
      return send({error:'No such fixture route'},404);
    }
    const file=decodeURIComponent(u.pathname).replace(/^\//,'');
    if(!assets.has(file) && !/^vendor\/fonts\/[\w.-]+\.woff2$/.test(file))return send({error:'Asset not allowlisted'},404);
    try {const body=readFileSync(resolve(root,file));res.writeHead(200,{'content-type':({'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'})[extname(file)]});res.end(body);}
    catch {send({error:'Missing fixture asset'},404);}
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const dir=resolve(root,'.orbit/tmp/ledger-sweep-8325a'),bundle=JSON.parse(readFileSync(resolve(dir,'bundle.json'),'utf8'));
  const server=createLedgerSweepServer(bundle);
  server.listen(0,'127.0.0.1',()=>{const url=`http://127.0.0.1:${server.address().port}/`;writeFileSync(resolve(dir,'server.json'),JSON.stringify({url,pid:process.pid}));process.stdout.write(`Isolated Ledger fixture: ${url}\n`);});
}

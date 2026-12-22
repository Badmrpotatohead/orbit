import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {JSDOM} from 'jsdom';
import express from 'express';
import {openLedger} from '../src/ledger/store.js';
import {createLedgerService,createPrimaryLedgerService} from '../src/ledger/service.js';
import {buildLedgerView} from '../src/ledger/views.js';
import {LEDGER_RESPONSE_BYTES,encodeLedgerResponse} from '../src/ledger/response.js';
import {mountDailySummaryRoutes} from '../src/routes/daily-summary.js';
import {mountLedgerRoutes} from '../src/routes/ledger.js';
import {createLedgerToolCategory} from '../src/mcp-tools/ledger.js';
import {createLedgerRelay} from '../src/ledger/relay.js';
import * as UI from '../src/modules/ledger-mode.js';

const month='2026-09';
function fixture(t,count=521) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-8307-')),path=join(dir,'ledger.db'),store=openLedger(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.putSource({id:'internal:test',vendor:'github',vendor_account:'team'});
  store.db.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<?)
    INSERT INTO ledger_entries(source_id,vendor,vendor_account,external_id,kind,against_kind,category,service,period_start,period_end,
      amount_minor,currency,basis,amount_fidelity,amount_field,finality,rate_version,import_period)
    SELECT 'internal:test','github','team','call:'||id,CASE WHEN id%7=0 THEN 'refund' ELSE 'charge' END,
      CASE WHEN id%7=0 THEN 'charge' ELSE NULL END,CASE WHEN id%2=0 THEN 'ai' ELSE 'hosting' END,'usage',
      '2026-09-'||printf('%02d',1+id%28),'2026-10-01',CASE WHEN id%7=0 THEN -id ELSE id END,
      CASE WHEN id%3=0 THEN 'JPY' ELSE 'USD' END,CASE WHEN id%5=0 THEN 'effective' ELSE 'billed' END,
      CASE WHEN id%2=0 THEN 'metered' ELSE 'invoice' END,'total',CASE WHEN id%2=0 THEN 'unknown' ELSE 'final' END,'v1','2026-09' FROM n`).run(count);
  // Same project membership but different proportions: billed money counts
  // once in the fleet and in each project's column, with exact integer shares.
  for(const id of [1,2,200,201])for(const [project,amount] of [['alpha',1],['beta',id-1]])
    store.db.prepare('INSERT INTO ledger_allocations(entry_id,orbit_project,amount_minor,allocation_fidelity,residual) VALUES(?,?,?,?,0)').run(id,project,amount,project==='alpha'?'vendor':'rule');
  const service=createLedgerService({open:()=>openLedger(path,{readonly:true}),projects:()=>['alpha','beta']});
  return {store,path,service};
}
const canonical=v=>JSON.stringify(v,(_k,x)=>Array.isArray(x)&&x.every(y=>typeof y==='string')?[...x].sort():x);

test('aggregate summary preserves old figures, marks, coverage and renewals; raw pages are complete and bounded',t=>{
  const f=fixture(t,5003),old=buildLedgerView(f.store,{month,projects:['alpha','beta']}),data=f.service.summary({month});
  assert.equal(canonical(data.groups),canonical(old.groups));
  assert.equal(canonical(data.trends),canonical(old.trends));
  assert.equal(canonical(data.sources.map(s=>s.periods.map(p=>p.groups))),canonical(old.sources.map(s=>s.periods.map(p=>p.groups))));
  assert.equal('lines' in data,false);assert.equal('unallocated' in data,false);
  assert.ok(data.months.every(m=>!('lines' in m)));assert.ok(data.sources.every(s=>s.periods.every(p=>!('lines' in p))));
  assert.ok(data.aggregates.every(r=>!('resource_id' in r) && !('quantity' in r) && !('amount_field' in r)));
  let after=0;const seen=new Set();let count=0;
  do {
    const page=f.service.lines({month,after});assert.ok(page.lines.length<=200);
    for(const line of page.lines){const key=`${line.id}:${line.project}`;assert.ok(!seen.has(key));seen.add(key);count++;}
    after=page.next;
  }while(after);
  assert.equal(count,5007);assert.ok(seen.has('200:alpha') && seen.has('200:beta'));
  assert.throws(()=>f.service.lines({month,limit:201}),/page size/);
  assert.throws(()=>f.service.lines({month,after:'invalid'}),/cursor/);
  const scoped=f.service.lines({month,project:'alpha'});assert.equal(scoped.lines.length,4);assert.ok(scoped.lines.every(l=>l.project==='alpha'));
});

test('300000-line month stays below cap through existing worker; HTTP sends pre-encoded JSON',async t=>{
  const f=fixture(t,300000),service=createLedgerService({ledgerPath:f.path,projects:()=>['alpha','beta']});
  const app=express();app.use((_req,res,next)=>{const json=res.json.bind(res);res.json=body=>{assert.ok(body.error,'successful summary must be encoded in worker');return json(body);};next();});
  mountLedgerRoutes(app,{service,projects:()=>['alpha','beta'],requireAuthority:(req,_res,next)=>{req.tokenEntry={scope:'full'};next();}});
  const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));await new Promise(resolve=>server.once('listening',resolve));
  const start=performance.now(),response=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/summary?month=${month}`),text=await response.text();
  assert.equal(response.status,200);assert.ok(Buffer.byteLength(text)<LEDGER_RESPONSE_BYTES);
  const data=JSON.parse(text),expected=f.store.db.prepare('SELECT currency,basis,SUM(amount_minor) amount FROM ledger_entries GROUP BY currency,basis').all();
  for(const r of expected)assert.equal(data.source_groups.find(g=>g.currency===r.currency && g.basis===r.basis).total.amount_minor,r.amount);
  assert.deepEqual(data.groups,[],'legacy invoice labels and usage estimates are not financial evidence');
  t.diagnostic(`300000 rows: ${Math.round(performance.now()-start)}ms HTTP, ${Buffer.byteLength(text)} bytes, ${data.aggregates.length} aggregate rows`);
  const raw=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/lines?month=${month}&project=Unallocated`);
  assert.equal(raw.status,200);assert.equal((await raw.json()).lines.length,200);
  const filteredStart=performance.now();
  const actual=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/lines?month=${month}&project=Unallocated&projection=expense`);
  assert.equal(actual.status,200);assert.deepEqual((await actual.json()).lines,[],'excluded usage cannot enter the expense allocation page');
  t.diagnostic(`300000 rows: ${Math.round(performance.now()-filteredStart)}ms filtered empty expense page in the existing worker`);
  const logged=[],prior=console.error;console.error=(...x)=>logged.push(x.join(' '));
  try {assert.throws(()=>encodeLedgerResponse({bad:'x'.repeat(LEDGER_RESPONSE_BYTES)}),error=>error.status===413);assert.match(logged[0],/cap/);}finally{console.error=prior;}
});

test('detail relay uses the same project authorization and never widens its page scope',async t=>{
  const f=fixture(t),primary=createLedgerToolCategory({service:f.service,config:{projects:{alpha:{},beta:{}}}});
  let offline=false;
  const relay=createLedgerRelay({primaryId:()=> 'primary',forward:(_id,name,args)=>{if(offline)throw new Error('offline');return primary.execute(name,args,{options:{authorization:{authority:'project-agent',requestedProject:'alpha'}}});}});
  const service=createPrimaryLedgerService({service:{},isPrimary:()=>false,relaySummary:relay});
  const page=await service.lines({month,project:'alpha'});assert.equal(page.lines.length,4);assert.ok(page.lines.every(l=>l.project==='alpha'));
  offline=true;await assert.rejects(()=>service.lines({month,project:'alpha'}),/unavailable/,'detail pages are never retained in the relay cache');offline=false;
  await assert.rejects(()=>service.lines({month,project:'beta'}),/unavailable/);
  assert.equal((await primary.execute('orbit_ledger_lines',{month,project:'beta'},{options:{authorization:{authority:'project-agent',requestedProject:'alpha'}}})).isError,true);
});

test('dashboard module load is inert; details load only on request and replace one bounded page',async t=>{
  const f=fixture(t),data=f.service.summary({month}),requests=[];
  const dom=new JSDOM('<body><div class="canvas-zone"></div><main id="ledger-mode-panel"></main><button id="notification-bell-btn"></button><div id="costs"></div></body>',{url:'http://localhost'});
  const names=['window','document','localStorage','fetch'],saved=Object.fromEntries(names.map(n=>[n,globalThis[n]]));
  t.after(()=>{UI.exitLedgerMode();Object.assign(globalThis,saved);dom.window.close();});
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,fetch:async url=>{
    requests.push(String(url));const u=new URL(url,'http://localhost'),args=Object.fromEntries(u.searchParams);
    return new Response(JSON.stringify(u.pathname.endsWith('/lines')?f.service.lines(args):u.pathname.endsWith('/renewals')?[]:f.service.summary(args)));
  }});
  await import('../src/modules/ledger-notifications.js?summary-8307');
  document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));document.dispatchEvent(new dom.window.Event('visibilitychange'));
  assert.deepEqual(requests,[],'startup and focus must not fetch Ledger');
  const html=UI.renderLedgerPanel(data,'Unallocated & rules');assert.doesNotMatch(html,/data-ledger-entry=/);assert.match(html,/data-ledger-lines=/);
  const host=document.getElementById('costs');host.innerHTML=html;
  await UI.loadLedgerLineGroup(host.querySelector('[data-ledger-lines]'),data);
  assert.equal(requests.length,1);assert.ok(requests[0].startsWith('/api/ledger/lines?'));
  assert.equal(host.querySelectorAll('[data-ledger-entry]').length,200);
  const next=[...host.querySelectorAll('[data-ledger-lines]')].find(b=>b.textContent.includes('Next'));
  await UI.loadLedgerLineGroup(next,data);assert.equal(requests.length,2);assert.equal(host.querySelectorAll('[data-ledger-entry]').length,200);
  let starts=0;
  const lazy=createLedgerService({ledgerPath:f.path,runtime:{start(){starts++;return ()=>{};}}});assert.equal(starts,0);
  await lazy.summary({month});await lazy.summary({month});assert.equal(starts,1);
  const source=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.doesNotMatch(source,/ledgerRuntime\.start\(\)/);
});

test('background Daily Summary counters never read Ledger; visible spend opts into aggregates',async()=>{
  const handlers=new Map();let calls=0;
  mountDailySummaryRoutes({app:{get:(p,h)=>handlers.set(p,h),post:()=>{}},config:{projects:{}},getCompletionProjectionEntries:()=>[],ledgerService:{spend(){calls++;return {groups:[]};}}});
  const run=async query=>{let data;await handlers.get('/api/daily-summary')({query},{json(v){data=v;},status(){return this;},set(){return this;}});return data;};
  const header=await run({window:'today'});assert.equal(calls,0);assert.equal(header.spend,null);
  const visible=await run({window:'today',include_spend:'1'});assert.equal(calls,1);assert.deepEqual(visible.spend,{groups:[]});
});

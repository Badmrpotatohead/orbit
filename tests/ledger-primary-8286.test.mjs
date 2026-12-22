import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { openLedger } from '../src/ledger/store.js';
import { getDatabase } from '../src/db-driver.js';
import { createLedgerService,createPrimaryLedgerService } from '../src/ledger/service.js';
import { createLedgerRuntime,INTERNAL_USAGE_SOURCE } from '../src/ledger/runtime.js';
import { createLedgerRelay } from '../src/ledger/relay.js';
import { createLedgerToolCategory } from '../src/mcp-tools/ledger.js';
import { normalizeInternalSnapshot,readInternalWindow } from '../src/ledger/adapters/readers.js';
import { normalizeApiUsage,importApiUsageWindow } from '../src/ledger/adapters/api-usage.js';
import { buildLedgerView } from '../src/ledger/views.js';
import { renderSubscriptions,renderSpend,renderLedgerPanel } from '../src/modules/ledger-mode.js';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';
import { readCreditsLedgerSource } from '../src/credits.js';

const month='2026-01',day='2026-01-15',window={start:'2026-01-01',end:'2026-02-01'};
const fixed=()=>new Date('2026-01-15T12:00:00Z');
const coverage={...window,complete:true};
const projects=()=>['alpha','beta'];
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-primary-'));
  const path=join(dir,'ledger.db'),queuePath=join(dir,'queue.db');
  const store=openLedger(path),queue=getDatabase(queuePath,{queueHistory:false});
  queue.exec('CREATE TABLE prompts(id INTEGER PRIMARY KEY);CREATE TABLE api_usage(id INTEGER PRIMARY KEY,ts INTEGER,provider TEXT,project TEXT,billing_source TEXT,cost_usd REAL,imputed_usd REAL,usage_source TEXT,call_type TEXT)');
  t.after(()=>{store.close();queue.close();rmSync(dir,{recursive:true,force:true});});
  const open=()=>openLedger(path);
  return {dir,path,queuePath,store,queue,open};
}
function seed(store) {
  store.putSource({id:'internal',vendor:'api_usage',vendor_account:'a'});
  store.importWindow({sourceId:'internal',period:month,complete:true,entries:normalizeApiUsage([
    {id:1,ts:Date.parse(day),project:'alpha',billing_source:'byok',cost_usd:'1.25',usage_source:'reported'},
    {id:2,ts:Date.parse(day),project:'beta',billing_source:'byok',cost_usd:'2.75',usage_source:'reported'},
  ],{rateVersion:'v1'})});
  store.putSource({id:'bills',vendor:'example',vendor_account:'a'});
  store.importWindow({sourceId:'bills',period:month,complete:true,entries:[['alpha',125],['beta',275]].map(([project,amount_minor])=>({external_id:project,amount_minor,currency:'USD',basis:'billed',kind:'charge',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'invoice.total',finality:'unknown',period_start:day,period_end:'2026-02-01',category:'ai',allocation:{basis:'vendor',projects:[project]}}))});
}
const amount=(store,basis)=>store.statement({projection:'source'}).filter(r=>r.basis===basis).reduce((n,r)=>n+r.amount_minor,0);
const envelope=(feed,rows)=>({account:'account-a',data:feed==='pixellab'?{ledger:{events:rows,coverage}}:{transactions:rows,coverage}});

test('secondary real MCP, Spend and Daily Summary share relay; cold secondary never opens a local store',async t=>{
  const f=setup(t);seed(f.store);
  const primary=createLedgerService({open:f.open,projects,now:fixed});
  const primaryMcp=createLedgerToolCategory({config:{projects:{alpha:{},beta:{}}},service:primary});
  let offline=false,calls=0;
  const relay=createLedgerRelay({primaryId:()=> 'primary-a',now:fixed,forward:async(_id,name,args)=>{
    calls++;if(offline)throw new Error('offline');
    return primaryMcp.execute(name,args,{options:{authorization:{authority:'operator'}}});
  }});
  const forbidden=new Proxy({},{get(){throw new Error('secondary attempted local Ledger');}});
  const service=createPrimaryLedgerService({service:forbidden,isPrimary:()=>false,relaySummary:relay,now:fixed});
  const mcp=createLedgerToolCategory({config:{projects:{alpha:{},beta:{}}},service});
  const request={options:{authorization:{authority:'project-agent',requestedProject:'alpha'},forwardedCredential:{authorization:'Bearer alpha-token'}}};
  const result=await mcp.execute('orbit_ledger_summary',{month,project:'alpha'},request);
  assert.equal(result.isError,undefined);
  const data=JSON.parse(result.content[0].text);
  assert.equal(data.groups[0].total.amount_minor,125);assert.equal(data.node.asOf,fixed().toISOString());
  assert.deepEqual(data.sources,[],'internal-only project does not need vendor success metadata');
  const req={headers:{authorization:'Bearer operator-token'},tokenEntry:{scope:'full'}};
  const spend=await service.spend(day,null,req);
  assert.equal(spend.groups[0].total.amount_minor,400);assert.equal(spend.node.secondary,true);
  assert.match(renderSpend(spend),/Showing data as of/);
  const handlers=new Map();
  mountDailySummaryRoutes({app:{get:(path,fn)=>handlers.set(path,fn),post:()=>{}},config:{projects:{}},getCompletionProjectionEntries:()=>[],
    ledgerService:{spend:(_day,p,r)=>{assert.equal(r,req);return service.spend(day,p,r);}}});
  req.query={include_spend:'1',window:'day',refresh:'1'};let payload;
  await handlers.get('/api/daily-summary')(req,{json:v=>{payload=v;},status(){return this;},set(){return this;}});
  assert.equal(payload.spend.groups[0].total.amount_minor,400);
  offline=true;
  const cached=JSON.parse((await mcp.execute('orbit_ledger_summary',{month,project:'alpha'},request)).content[0].text);
  assert.equal(cached.node.stale,true);assert.equal(cached.node.asOf,data.node.asOf);
  assert.match(renderLedgerPanel(cached,'Fleet statement'),/cached view/);
  assert.throws(()=>service.manage('subscription',{}),/primary/);
  assert.ok(calls>=4);
});

test('outage cache isolates project, credentials, primary node, month and range; never persists raw credentials',async()=>{
  let offline=false,target='a';
  const relay=createLedgerRelay({primaryId:()=>target,now:fixed,forward:async(_id,_name,args)=>{
    if(offline)throw new Error('offline');return {content:[{type:'text',text:JSON.stringify({project:args.project,lines:[],sources:[]})}]};
  }});
  const req={headers:{authorization:'Bearer first'},authorization:{authority:'project-agent',requestedProject:'alpha'}};
  await relay(req,{month,project:'alpha'});offline=true;
  assert.equal((await relay(req,{month,project:'alpha'})).node.stale,true);
  for(const [request,args] of [
    [req,{month,project:'beta'}],[{...req,headers:{authorization:'Bearer replacement'}},{month,project:'alpha'}],
    [req,{month:'2026-02',project:'alpha'}],[req,{month,project:'alpha',range:[month,month]}],
  ])await assert.rejects(()=>relay(request,args),/unavailable/);
  target='b';await assert.rejects(()=>relay(req,{month,project:'alpha'}),/unavailable/);
  const cold=createLedgerRelay({primaryId:()=>target,forward:async()=>{throw new Error('offline');}});
  await assert.rejects(()=>cold(req,{month,project:'alpha'}),/unavailable/);
});

test('owning services and store reject secondary imports, materialisation and mutations before opening or changing rows',async t=>{
  const f=setup(t);let primary=true;
  const owned=openLedger(f.path,{isPrimary:()=>primary});
  primary=false;
  for(const [method,args] of [['putSource',[{id:'x',vendor:'x'}]],['importWindow',[{}]],['setSubscription',[{}]],['materialise',['x',day]],['pruneRaw',[day]],['refresh',[]]])
    assert.throws(()=>owned[method](...args),/primary/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_sources').get().n,0);
  owned.close();
  const open=()=>{throw new Error('must never open secondary store');};
  const runtime=createLedgerRuntime({open,isPrimary:()=>false});
  assert.deepEqual(await runtime.tick(),[]);
  await assert.rejects(()=>runtime.refresh('x',month),/primary/);
  const service=createLedgerService({open,isPrimary:()=>false,runtime});
  assert.throws(()=>service.summary({month}),/primary/);
  assert.throws(()=>service.spend(day),/primary/);
  await assert.rejects(()=>service.manage('subscription',{}),/primary/);
  const missing=createLedgerToolCategory({config:{projects:{alpha:{}}}});
  assert.equal((await missing.execute('orbit_ledger_summary',{month},{options:{authorization:{authority:'operator'}}})).isError,true);
});

test('all four internal sources publish through existing primary leases, with effective-only uses and exact upstream repeats',async t=>{
  const f=setup(t);
  f.queue.prepare('INSERT INTO api_usage VALUES(?,?,?,?,?,?,?,?,?)').run(1,Date.parse(day),'provider','alpha','byok',1.25,null,'reported','capture_proxy');
  const snapshots={
    image_studio:envelope('image_studio',[{id:'image',type:'usage',created_at:day,billing_source:'byok',cost_usd:'2.00',project:'alpha',generation_log_id:'g1'}]),
    pixellab:envelope('pixellab',[{id:'fund',event_type:'funding',created_at:day,amount_usd:'10.00'},
      {id:'job',event_type:'spend',created_at:day,amount_usd:'2.00',project:'beta'},
      {id:'job',event_type:'spend',created_at:day,amount_usd:'2.00',project:'beta'},
      {id:'observation',event_type:'reconciliation',created_at:day,observed_balance:8}]),
    sivants_credits:envelope('sivants_credits',[{id:'pack',type:'purchase',created_at:day,price_cents:500,amount:50000},
      {id:'use',type:'spend',created_at:day,raw_cost_usd:'1.00',amount:-100,project:'alpha'},
      {id:'grant',type:'grant',created_at:day,amount:1000}]),
  };
  const runtime=createLedgerRuntime({open:f.open,queuePath:f.queuePath,now:fixed,isPrimary:()=>true,projectSettings:()=>({alpha:{},beta:{}}),
    readInternal:async(feed,w)=>{
      const data=structuredClone(snapshots[feed]);
      (data.data.ledger || data.data).coverage={...w,complete:true};
      return normalizeInternalSnapshot(feed,data,w);
    }});
  const schema=f.queue.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
  await runtime.tick();
  assert.equal(amount(f.store,'billed'),1825);assert.equal(amount(f.store,'effective'),300);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM ledger_coverage WHERE source_id IN (?,?,?,?) AND period=? AND status='complete'")
    .get(INTERNAL_USAGE_SOURCE,'internal:image_studio','internal:pixellab','internal:sivants_credits',month).n,4);
  assert.deepEqual(f.queue.prepare('SELECT sql FROM sqlite_master ORDER BY name').all(),schema);
  assert.equal(f.store.reconcile().every(r=>r.ok),true);
});

test('upstream capture quality is provenance, not identity; explicit generation and transaction IDs deduplicate account-safely',t=>{
  const f=setup(t);
  const entries=normalizeApiUsage([{id:1,ts:Date.parse(day),billing_source:'byok',usage_source:'reported',call_type:'capture_proxy',cost_usd:1,project:'alpha'},
    {id:2,ts:Date.parse(day),billing_source:'byok',usage_source:'reported',call_type:'capture_proxy',cost_usd:1,project:'alpha'}],{rateVersion:'v1'});
  f.store.putSource({id:'api',vendor:'api_usage',vendor_account:'account-a'});
  f.store.importWindow({sourceId:'api',period:month,entries,complete:true});
  assert.equal(amount(f.store,'billed'),200,'same quality and session cannot collapse different calls');
  const raw=JSON.parse(f.store.db.prepare('SELECT payload FROM ledger_raw ORDER BY id LIMIT 1').get().payload);
  assert.equal(raw.usage_source,'reported');assert.equal(raw.call_type,'capture_proxy');
  for(const feed of ['image_studio','sivants_credits']) {
    const row={id:feed,type:'usage',created_at:day,project:'alpha',raw_cost_usd:3,transaction_id:'credit-1',generation_log_id:'generation-1'};
    const snapshot=normalizeInternalSnapshot(feed,envelope(feed,[row]),window);
    f.store.putSource({id:feed,vendor:feed,vendor_account:'account-a'});
    f.store.importWindow({sourceId:feed,period:month,complete:true,entries:snapshot.entries});
  }
  assert.equal(amount(f.store,'effective'),300);
  f.store.putSource({id:'other-account',vendor:'sivants_credits',vendor_account:'account-b'});
  f.store.importWindow({sourceId:'other-account',period:month,complete:true,entries:normalizeInternalSnapshot('sivants_credits',envelope('sivants_credits',[
    {id:'other',type:'usage',created_at:day,raw_cost_usd:3,generation_log_id:'generation-1'}]),window).entries});
  assert.equal(amount(f.store,'effective'),600);
});

test('priced-to-unpriced corrections and incomplete upstream histories preserve entries, allocations, raw evidence and rollups',async t=>{
  const f=setup(t);let priced=true;
  const runtime=createLedgerRuntime({open:f.open,queuePath:f.queuePath,now:fixed,isPrimary:()=>true,
    readInternal:async(feed,w)=>normalizeInternalSnapshot(feed,envelope(feed,[{id:'same',type:'usage',created_at:day,project:'alpha',raw_cost_usd:priced?2:null,amount:-100}]),w)});
  f.store.putSource({id:'internal:image_studio',vendor:'image_studio',vendor_account:'local',enabled:1,billing_ok:1});
  assert.equal((await runtime.refresh('internal:image_studio',month)).complete,true);
  const tables=['ledger_entries','ledger_allocations','ledger_raw','ledger_daily_rollup'];
  const before=tables.map(name=>f.store.db.prepare(`SELECT * FROM ${name}`).all());
  priced=false;assert.equal((await runtime.refresh('internal:image_studio',month)).complete,false);
  assert.deepEqual(tables.map(name=>f.store.db.prepare(`SELECT * FROM ${name}`).all()),before);
  assert.equal(f.store.db.prepare('SELECT status FROM ledger_coverage WHERE source_id=? AND period=?').get('internal:image_studio',month).status,'partial');
  for(const data of [{transactions:[{id:'x',created_at:day,type:'spend',amount:-5}]},{events:[],coverage,has_more:true},
    {events:[],coverage:{...coverage,start:'2026-01-02'}},{recent_events:[]}])
    assert.throws(()=>normalizeInternalSnapshot('pixellab',{account:'a',data},window),/Incomplete|unavailable/);
  f.queue.prepare('INSERT INTO api_usage VALUES(?,?,?,?,?,?,?,?,?)').run(1,Date.parse(day),'p','alpha','byok',1,null,'reported','capture_proxy');
  importApiUsageWindow(f.store,month,f.queuePath);const total=amount(f.store,'billed');
  f.queue.exec('UPDATE api_usage SET cost_usd=NULL');
  assert.throws(()=>importApiUsageWindow(f.store,month,f.queuePath),/Incomplete/);assert.equal(amount(f.store,'billed'),total);
});

test('readers call only existing GET surfaces and reject actual unbounded credit-quantity responses',async()=>{
  const calls=[];
  await assert.rejects(()=>readInternalWindow('image_studio',window,{fetchFn:async(url,options)=>{
    calls.push([url,options.method]);return {ok:true,json:async()=>[{id:'credit',created_at:day,type:'spend',amount:-100}]};
  }}),/unavailable/);
  for(const feed of ['pixellab','sivants_credits'])await assert.rejects(()=>readInternalWindow(feed,window,{readCredits:async source=>{
    calls.push(source);return {account:'a',data:source==='pixellab'?{ledger:{recent_events:[]}}:{balance:100,transactions:[]}};
  }}),/Incomplete/);
  assert.match(calls[0][0],/\/api\/credits\/transactions$/);assert.equal(calls[0][1],'GET');
  assert.deepEqual(calls.slice(1),['pixellab','sivants_credits']);
  const source=readFileSync(new URL('../src/credits.js',import.meta.url),'utf8');
  assert.match(source,/export async function readCreditsLedgerSource/);
});

test('injected internal credentials use GET only, retain stable account identity across rotation, and sanitize parser failures',async()=>{
  const previous=globalThis.fetch,calls=[];
  const jwt=signature=>`test.${Buffer.from(JSON.stringify({sub:'stable-account'})).toString('base64url')}.${signature}`;
  globalThis.fetch=async(url,options)=>{calls.push([url,options]);return {ok:true,json:async()=>({transactions:[],coverage})};};
  try {
    const first=await readCreditsLedgerSource('sivants_credits',{jwt:jwt('first')});
    const rotated=await readCreditsLedgerSource('pixellab',{jwt:jwt('second')});
    assert.equal(first.account,rotated.account);assert.doesNotMatch(JSON.stringify(first),/test\./);
    assert.equal(calls.every(([,options])=>(options.method || 'GET')==='GET'),true);
    assert.match(calls[0][0],/\/credits$/);assert.match(calls[1][0],/\/api\/dev\/admin\/pixellab-ledger$/);
    globalThis.fetch=async()=>({ok:true,json:async()=>{throw new Error('private-response-and-credential');}});
    await assert.rejects(()=>readCreditsLedgerSource('sivants_credits',{jwt:jwt('first')}),error=>{
      assert.equal(error.message,'Credits ledger read is unavailable');return true;
    });
  } finally {globalThis.fetch=previous;}
});

test('real legacy signed-credit rows correlate with Image Studio, while reserved/released quantities never become spend',t=>{
  const f=setup(t);
  const row={id:'legacy-transaction',amount:-1000,provider:'fal',raw_cost_usd:'1.00',created_at:day,project:'alpha'};
  for(const feed of ['image_studio','sivants_credits']) {
    const {entries}=normalizeInternalSnapshot(feed,envelope(feed,[row]),window);
    f.store.putSource({id:feed,vendor:feed,vendor_account:'same-account'});
    f.store.importWindow({sourceId:feed,period:month,entries,complete:true});
  }
  assert.equal(amount(f.store,'billed'),0);assert.equal(amount(f.store,'effective'),100);
  for(const status of ['reserved','released'])assert.deepEqual(normalizeInternalSnapshot('sivants_credits',envelope('sivants_credits',[
    {...row,type:'usage',status}]),window).entries,[]);
});

test('primary maintenance prunes expired raw without deleting money; secondary maintenance is inert',async t=>{
  const f=setup(t);seed(f.store);
  f.store.db.prepare('UPDATE ledger_raw SET expires_on=?').run('2025-01-01');
  const total=amount(f.store,'billed');
  const runtime=createLedgerRuntime({open:f.open,queuePath:f.queuePath,isPrimary:()=>true,now:fixed,readInternal:async()=>{throw new Error('unavailable');}});
  await runtime.tick();
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_raw').get().n,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_entries WHERE raw_ref IS NOT NULL').get().n,0);
  assert.equal(amount(f.store,'billed'),total);
  const secondary=createLedgerRuntime({open:()=>{throw new Error('secondary opened store');},isPrimary:()=>false});
  assert.deepEqual(await secondary.tick(),[]);
});

test('subscription reassignment retains original project history and scoped evidence without future project amounts in light and dark',t=>{
  const f=setup(t);
  f.store.setSubscription({id:'sub',vendor:'plan',vendor_account:'a',project:'alpha',amount_minor:2000,currency:'USD',start_date:'2026-01-01',cadence:'monthly'});
  f.store.materialise('sub',day);
  f.store.setSubscription({id:'sub',project:'beta',amount_minor:9900});f.store.materialise('sub','2026-02-01');
  const alpha=buildLedgerView(f.store,{month,project:'alpha',projects:projects()});
  const beta=buildLedgerView(f.store,{month:'2026-02',project:'beta',projects:projects()});
  assert.equal(alpha.subscriptions[0].historyOnly,true);assert.equal(alpha.subscriptions[0].amount_minor,2000);
  assert.deepEqual(alpha.subscriptions[0].occurrences.map(r=>r.amount_minor),[2000]);
  assert.deepEqual(beta.subscriptions[0].occurrences.map(r=>r.amount_minor),[9900]);
  assert.equal(beta.subscriptions[0].historyOnly,false);
  for(const theme of ['light','dark']) {
    const dom=new JSDOM(`<html data-theme="${theme}"><body>${renderSubscriptions(alpha)}</body></html>`);
    assert.match(dom.window.document.body.textContent,/Recorded history for this project/);
    assert.doesNotMatch(dom.window.document.body.textContent,/99\.00|beta/);
    assert.equal(dom.window.document.querySelector('[data-ledger-edit-sub]'),null);dom.window.close();
  }
});

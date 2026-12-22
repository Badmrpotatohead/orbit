import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {JSDOM} from 'jsdom';
import express from 'express';
import {openLedger} from '../src/ledger/store.js';
import {createLedgerRuntime} from '../src/ledger/runtime.js';
import {createLedgerService,createPrimaryLedgerService} from '../src/ledger/service.js';
import {createLedgerToolCategory} from '../src/mcp-tools/ledger.js';
import {mountLedgerRoutes} from '../src/routes/ledger.js';
import {createLedgerRelay} from '../src/ledger/relay.js';
import {ledgerJob} from '../src/ledger/worker-client.js';
import {createMarketingPoller,accountKey,campaignKey,CONTRACT_COMMIT,normalizeRecord,daysFor} from '../src/ledger/pollers/marketing.js';
import {buildLedgerSummary,ledgerLinePage,statementColumn} from '../src/ledger/views.js';
import {classifyActual} from '../src/ledger/actual.js';
import {createRemoteOAuthAuthority,remoteOAuthKey} from '../src/auth/remote-mcp-oauth.js';
import {getLedgerVendors} from '../src/mcp-registry.js';
import * as UI from '../src/modules/ledger-mode.js';
import * as P from '../src/modules/ledger-presentation.js';

const f=JSON.parse(readFileSync(new URL('./fixtures/ledger/marketing-8314.json',import.meta.url),'utf8'));
const month='2026-09',window={start:month+'-01',end:'2026-10-01'},days=daysFor(window);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function record(campaign='external_1',amount=100,raw='1000000',overrides={}) {
  const exponent=overrides.currencyExponent ?? 2;
  const r={identity:hash(['REDDIT',f.account.accountRef,f.day,campaign]),provider:'REDDIT',accountRef:f.account.accountRef,
    externalCampaignRef:campaign,marketingCampaignId:null,component:campaign===null?'UNALLOCATED':'CAMPAIGN',reportingDay:f.day,
    accountTimezone:f.timezone,periodStart:'2026-09-30T04:00:00.000Z',periodEndExclusive:'2026-10-01T04:00:00.000Z',
    currency:f.currency,currencyExponent:exponent,amountMinor:amount,provenance:'LIVE',classification:campaign===null?'UNKNOWN':BigInt(raw)<0n?'CREDIT':'CHARGE',status:'PROVISIONAL',
    observedAt:f.observedAt,sourceUpdatedAt:null,snapshotRevision:'7',
    evidence:{kind:'PROVIDER_REPORTED_INCURRED_COST',monetaryField:campaign===null?'SPEND_REMAINDER':'SPEND',sourceUnit:'MICROCURRENCY',sourceAmount:raw,
      rounding:'HALF_AWAY_FROM_ZERO',roundingAdjustmentMicros:String(BigInt(amount)*10n**BigInt(6-exponent)-BigInt(raw)),settlement:'UNPROVEN'},...overrides};
  return r;
}
function inventory(coverage=[]) {
  return {accounts:[f.account,f.otherAccount],providers:['META','GOOGLE','REDDIT','TIKTOK'].map(provider=>({provider,
    liveSpendReader:provider==='REDDIT',state:provider==='REDDIT'?'AVAILABLE':'UNAVAILABLE',reason:provider==='REDDIT'?null:'No live financial reader implemented.'})),
    coverage,limits:{pageRecords:200,pageBytes:40960,reportingDays:31,selectedAccounts:5,cursorHours:24},accountSelectionRequired:true};
}
function coverage(total=350) {
  return days.map(day=>({accountRef:f.account.accountRef,reportingDay:day,state:day===f.day?'COMPLETE':'COMPLETE_EMPTY',revision:'7',
    observedAt:f.observedAt,sourceUpdatedAt:null,accountTotalMinor:day===f.day?total:0,currency:f.currency,accountTimezone:f.timezone,lastRefresh:null}));
}
function harness(t) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-marketing-')),path=join(dir,'ledger.db');
  const store=openLedger(path),open=()=>openLedger(path);
  const state={records:[...f.campaigns.map(([id,raw,minor])=>record(id,minor,raw)),record(null,50,'500000')],coverage:coverage(),revision:'7',
    failure:null,requests:[],pageSize:2,hook:null,grant:'grant-a',calls:0,maxRetained:0};
  const poller=createMarketingPoller({withClient:async(c,fn)=>fn(async(name,args)=>{
    state.requests.push({name,args,connection:c.connection_id});state.calls++;
    if(state.failure==='authorization')throw new Error('authorization denied');
    if(name==='get_advertising_spend_capabilities')return inventory(args.accountRefs?state.coverage:[]);
    assert.deepEqual(args.accountRefs,[f.account.accountRef]);
    const offset=args.cursor?Number(args.cursor):0;
    if(['last-page','revoked-last'].includes(state.failure) && offset>0)throw new Error('last-page authorization or transport failed');
    await state.hook?.(offset);
    const records=state.records.slice(offset,offset+state.pageSize);
    state.maxRetained=Math.max(state.maxRetained,records.length);
    const next=offset+records.length<state.records.length?String(offset+records.length):null;
    return {revision:state.failure==='revision' && offset?'8':state.revision,records,
      nextCursor:state.failure==='loop'?'1':next,coverageTool:'get_advertising_spend_capabilities',liveOnly:true};
  })});
  let refRevoked=false;
  const runtime=createLedgerRuntime({open,pollers:{marketing:poller},isPrimary:()=>true,resolveCredential:async ref=>{
    if(refRevoked)throw new Error('revoked');
    return {token:'offline-only-secret',connection_id:ref.connection_id || ref.vault_key.slice('mcp-oauth::'.length),resource:'https://marketing.example/api/mcp'};
  },now:()=>new Date('2026-10-01T12:00:00Z'),projectSettings:()=>({alpha:{},beta:{}})});
  const service=createLedgerService({open,runtime,queuePath:join(dir,'absent.db'),projects:()=>['alpha','beta'],now:()=>new Date('2026-10-01T12:00:00Z')});
  const connect=async(id='grant-a')=>{
    runtime.marketingConnection({id,resource:'https://marketing.example/api/mcp',label:'Operator grant label'});
    await runtime.marketingDiscover(id);
    return (await runtime.marketingSelect({id,accountRef:f.account.accountRef})).id;
  };
  const enable=async id=>{await runtime.test(id);store.putSource({id,enabled:1});};
  const refresh=async id=>{store.db.prepare('DELETE FROM ledger_vendor_backoff').run();return runtime.refresh(id,month);};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,open,path,runtime,service,state,connect,enable,refresh,revoke:()=>{refRevoked=true;}};
}

test('pinned contract, financial-only immutable grant binding and explicit account selection',async t=>{
  const h=harness(t);assert.equal(f.contractCommit,CONTRACT_COMMIT);
  await h.runtime.marketingConnection({id:'grant-a',resource:'https://marketing.example/api/mcp',label:'Grant label'});
  await h.runtime.marketingDiscover('grant-a');
  assert.equal(h.store.db.prepare("SELECT count(*) n FROM ledger_sources WHERE vendor='marketing'").get().n,0);
  await assert.rejects(h.runtime.marketingSelect({id:'grant-a',accountRef:'REDDIT:unselected'}));
  const {id}=await h.runtime.marketingSelect({id:'grant-a',accountRef:f.account.accountRef});await h.enable(id);
  assert.equal((await h.refresh(id)).complete,true,h.store.db.prepare('SELECT last_error FROM ledger_sources WHERE id=?').get(id).last_error);
  const ref=JSON.parse(h.store.db.prepare('SELECT credential_ref FROM ledger_sources WHERE id=?').get(id).credential_ref);
  assert.equal(ref.scope,'marketing:financial:read');assert.equal(ref.advertiser_account,f.account.accountRef);
  assert.equal(h.store.db.prepare('SELECT DISTINCT vendor_account FROM ledger_entries').get().vendor_account,id);
  assert(!h.state.requests.some(r=>r.name==='list_advertising_spend' && r.args.accountRefs.includes(f.otherAccount.accountRef)));
  assert.throws(()=>h.store.putSource({id,credential_ref:{...ref,connection_id:'grant-other'}}),/immutable|binding|grant/i);
  h.revoke();assert.equal((await h.refresh(id)).complete,false);assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n,3);
});

test('revisions, stable identity, deletions, signed credits, remainder and idempotent exact allocations',async t=>{
  const h=harness(t),id=await h.connect();await h.enable(id);await h.refresh(id);
  const entry=h.store.db.prepare("SELECT * FROM ledger_entries WHERE vendor_resource_id IS NOT NULL ORDER BY amount_minor").get();
  await h.service.manage('map',{vendor:'marketing',source_id:id,resource:'external_1',project:'alpha'});
  assert.equal(h.store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').get(entry.id).allocation_fidelity,'rule');
  assert.equal(h.store.statement().length,0);
  h.state.records=[record('external_1',125,'1250000',{snapshotRevision:'8'}),record('external_credit',-25,'-250000',{snapshotRevision:'8'}),record(null,50,'500000',{snapshotRevision:'8'})];
  h.state.revision='8';h.state.coverage=coverage(150).map(d=>({...d,revision:'8'}));
  assert.equal((await h.refresh(id)).count,3);assert.equal((await h.refresh(id)).count,3);
  const rows=h.store.db.prepare('SELECT * FROM ledger_entries').all();assert.equal(rows.length,3);
  assert(!rows.some(e=>e.vendor_resource_name.includes('external_2')));
  assert.equal(rows.find(e=>e.external_id===entry.external_id).id,entry.id);
  const reconciliation=h.store.reconcile();assert(reconciliation.every(r=>r.drift_minor===0 && r.allocation_minor+r.unallocated_minor===r.entry_minor));
  assert.equal(reconciliation.reduce((sum,r)=>sum+r.entry_minor,0),150);
  assert.equal(h.store.db.prepare('SELECT SUM(amount_minor) n FROM ledger_allocations').get().n,125);
  assert.equal(h.store.db.prepare('SELECT amount_minor FROM ledger_entries WHERE vendor_resource_id IS NULL').get().amount_minor,50);
  h.store.pruneRaw('9999-01-01');assert(JSON.parse(h.store.db.prepare('SELECT financial_evidence FROM ledger_entries LIMIT 1').get().financial_evidence).evidence.sourceAmount);
});

test('failed last page, repeated cursors, mixed revisions, incomplete controls and lost leases retain prior complete amounts',async t=>{
  for(const failure of ['last-page','revoked-last','loop','revision','total','lease','rebind','account','snapshot','coverage-change','duplicate']) {
    await t.test(failure,async t=>{
      const h=harness(t),id=await h.connect();await h.enable(id);await h.refresh(id);
      const before=h.store.db.prepare('SELECT id,amount_minor,financial_evidence FROM ledger_entries ORDER BY id').all();
      h.state.records[0]=record('external_1',999,'9990000');
      h.state.failure=failure;
      if(failure==='lease')h.state.hook=async offset=>{if(offset)h.store.db.prepare("UPDATE ledger_sources SET lease_expiry='2000-01-01' WHERE id=?").run(id);};
      if(failure==='rebind')h.state.hook=async offset=>{if(offset)h.store.putSource({id,credential_ref:JSON.parse(h.store.db.prepare('SELECT credential_ref FROM ledger_sources WHERE id=?').get(id).credential_ref)});};
      if(failure==='account')h.state.records[0].accountRef=f.otherAccount.accountRef;
      if(failure==='snapshot')h.state.records[0].snapshotRevision='6';
      if(failure==='coverage-change')h.state.hook=async()=>{h.state.coverage[0].lastRefresh={state:'FAILED',at:f.observedAt,code:'PROVIDER_REFRESH_FAILED'};};
      if(failure==='duplicate')h.state.records[1]=h.state.records[0];
      const result=await h.refresh(id);assert.equal(result.complete,false);
      assert.deepEqual(h.store.db.prepare('SELECT id,amount_minor,financial_evidence FROM ledger_entries ORDER BY id').all(),before);
      assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_import_staging').get().n,0);
      assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_import_cursors').get().n,0);
      assert(h.store.db.prepare('SELECT last_error FROM ledger_sources WHERE id=?').get(id).last_error);
      assert.equal(h.store.db.prepare('SELECT revision FROM ledger_marketing_coverage WHERE source_id=?').get(id).revision,'7');
    });
  }
});

test('unavailable, partial, stale and failed coverage never become complete-empty; protocol fixtures excluded',async t=>{
  for(const state of ['UNAVAILABLE','PARTIAL','STALE','FAILED','FIXTURE','TEST']) {
    await t.test(state,async t=>{
      const h=harness(t),id=await h.connect();await h.enable(id);await h.refresh(id);
      if(['FIXTURE','TEST'].includes(state))h.state.records[0].provenance=state;
      else h.state.coverage.at(-1).state=state;
      assert.equal((await h.refresh(id)).complete,false);assert.equal(h.store.db.prepare('SELECT SUM(amount_minor) n FROM ledger_entries').get().n,350);
    });
  }
  const h=harness(t),id=await h.connect();await h.enable(id);
  h.state.records=[];h.state.coverage=coverage(0).map(d=>({...d,state:'COMPLETE_EMPTY'}));
  assert.equal((await h.refresh(id)).complete,true);
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n,0);
  assert.equal((await h.service.summary({month})).financial_coverage.status,'unconfirmed');
});

test('campaign identity is scoped across grants/accounts; mapping never follows names',async t=>{
  const h=harness(t),one=await h.connect('grant-a'),two=await h.connect('grant-b');
  await h.enable(one);await h.enable(two);await h.refresh(one);await h.refresh(two);
  assert.notEqual(one,two);const keys=h.store.db.prepare('SELECT DISTINCT vendor_resource_id FROM ledger_entries WHERE vendor_resource_id IS NOT NULL').all();assert.equal(keys.length,4);
  await h.service.manage('map',{vendor:'marketing',source_id:one,resource:'external_1',project:'alpha'});
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_allocations a JOIN ledger_entries e ON e.id=a.entry_id WHERE e.source_id=?').get(two).n,0);
  await assert.rejects(h.service.manage('map',{vendor:'marketing',source_id:one,resource:'unknown',project:'alpha'}));
  assert.notEqual(campaignKey('a','REDDIT','REDDIT:one','same'),campaignKey('a','REDDIT','REDDIT:two','same'));
});

test('abandoned stage is removed on ordinary lease admission and selected-grant disconnect fences current imports',async t=>{
  const h=harness(t),id=await h.connect();await h.enable(id);
  h.store.stagePage(id,'crashed-run',[],'old-cursor');
  h.store.db.prepare("UPDATE ledger_sources SET lease_owner='crashed-run',lease_expiry='2000-01-01' WHERE id=?").run(id);
  assert.equal((await h.refresh(id)).complete,true);
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_import_cursors').get().n,0);
  h.runtime.marketingDisconnect('grant-a');
  assert.equal(h.store.db.prepare('SELECT enabled FROM ledger_sources WHERE id=?').get(id).enabled,0);
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n,3);
  const c={scope:'marketing:read',token:'secret',connection_id:'grant-a',platform:'REDDIT',advertiser_account:f.account.accountRef,account_id:id};
  await assert.rejects(createMarketingPoller().test(c),/binding/);
});

test('currency exponents, signed sub-minor credits and DST instants retain source precision without repricing',()=>{
  const c={connection_id:'grant-a',platform:'REDDIT',advertiser_account:f.account.accountRef,account_label:f.account.label};
  for(const [currency,exponent,amount] of [['CAD',2,123],['JPY',0,1],['KWD',3,1235]]) {
    const r=record('precision',amount,'1234567',{currency,currencyExponent:exponent});
    const d={...coverage()[30-1],currency,revision:'7'};
    const e=normalizeRecord(r,c,window,[d],'7');assert.equal(e.amount_minor,amount);assert.equal(e.financial_evidence.evidence.sourceAmount,'1234567');
  }
  const tiny=record('credit',0,'-1');assert.equal(normalizeRecord(tiny,c,window,coverage(),'7').kind,'credit');
  const day='2026-11-01',r=record('dst',100,'1000000',{reportingDay:day,identity:hash(['REDDIT',f.account.accountRef,day,'dst']),periodStart:'2026-11-01T04:00:00.000Z',periodEndExclusive:'2026-11-02T05:00:00.000Z'});
  const e=normalizeRecord(r,c,{start:day,end:'2026-11-02'},[{...coverage().at(-1),reportingDay:day}],'7');
  assert.equal(e.financial_evidence.periodEndExclusive,r.periodEndExclusive);
  assert.throws(()=>normalizeRecord({...r,currencyExponent:3},c,{start:day,end:'2026-11-02'},[{...coverage().at(-1),reportingDay:day}],'7'));
});

test('actual policy and explicit unresolved overlap never add provisional costs to invoice/payment/expectation expenses',async t=>{
  const h=harness(t),id=await h.connect();await h.enable(id);await h.refresh(id);
  const ad=h.store.db.prepare('SELECT * FROM ledger_entries LIMIT 1').get();
  for(const amount_fidelity of ['invoice','estimated','metered','manual'])assert.equal(classifyActual({...ad,amount_fidelity,monetary_evidence:'invoice'}).financial_class,'non_actual');
  h.store.putSource({id:'invoice',vendor:'card',vendor_account:'card'});
  h.store.importWindow({sourceId:'invoice',period:month,complete:true,entries:[{external_id:'bill',kind:'charge',category:'advertising',period_start:f.day,period_end:'2026-10-01',
    amount_minor:350,currency:f.currency,basis:'billed',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'invoice.total',finality:'provisional',
    event_id:'explicit-financial-event',overlap_rank:2}]});
  h.store.putSource({id:'payment',vendor:'card',vendor_account:'card'});
  h.store.importWindow({sourceId:'payment',period:month,complete:true,entries:[{external_id:'payment-evidence',kind:'charge',category:'advertising',period_start:f.day,period_end:'2026-10-01',
    amount_minor:350,currency:f.currency,basis:'billed',amount_fidelity:'invoice',monetary_evidence:'provider_charge',amount_field:'payment.amount',finality:'final',
    event_id:'explicit-financial-event',overlap_rank:1}]});
  h.store.setSubscription({id:'advertising-expectation',vendor:'card',vendor_account:'card',amount_minor:350,currency:f.currency,
    start_date:f.day,cadence:'once',project:'Overhead',category:'advertising'});
  h.store.materialise('advertising-expectation',f.day);
  assert(h.store.db.prepare("SELECT duplicate_of FROM ledger_entries WHERE source_id='payment'").get().duplicate_of);
  const s=await h.service.summary({month});assert.equal(s.groups[0].total.amount_minor,350);
  assert.equal(s.groups[0].rows.find(r=>r.project==='Unallocated').columns.Advertising.amount_minor,350);
  assert.equal(s.non_actual.find(r=>r.reason==='advertising_reconciliation').amount_minor,350);
  const csv=UI.exportFiles(s,{scope:'month',includeCurrent:true})[0].text;assert.match(csv,/Advertising/);assert(!csv.includes('external_1'));
  assert.equal(statementColumn(ad),'advertising');
});

test('Advertising UI uses existing primitives in light/dark, bounded evidence and financial-only connection forms',async t=>{
  const h=harness(t),id=await h.connect();await h.enable(id);await h.refresh(id);
  const data=await h.service.summary({month}),line=ledgerLinePage(h.store,{month}).lines[0];
  for(const theme of ['lg-light','lg-dark']) {
    const dom=new JSDOM(`<div class="lg ${theme}">${UI.renderConnections(data,{})}${UI.renderVendors(data,{})}${UI.renderAllocation(line,data)}</div>`);
    assert(dom.window.document.querySelector('[data-ledger-form="marketing-select"] option[value=""]'));
    assert.match(dom.window.document.body.textContent,/Tenant identity unavailable/);
    assert.match(dom.window.document.body.textContent,/settlement unproven/);
    assert.equal(dom.window.document.querySelector('[name="accountRef"]').value,'');
    assert(!dom.window.document.body.innerHTML.includes('offline-only-secret'));
  }
  assert(P.CATS.includes('advertising'));assert(P.COST_CATS.includes('advertising'));
  assert.match(readFileSync(new URL('../src/modules/ledger-mode.css',import.meta.url),'utf8'),/\.c-advertising\{background:var\(--lg-blue\)\}/);
});

test('large history drains bounded staged pages; summaries, detail, worker/relay and HTTP/MCP keep the shared projection',async t=>{
  const h=harness(t),id=await h.connect();await h.enable(id);
  // Streaming fixture transport generates only the requested bounded page.
  const n=10000,pageSize=25;let retained=0,pages=0,maxHeap=process.memoryUsage().heapUsed;
  const p=createMarketingPoller({withClient:async(c,fn)=>fn(async(name,args)=>{
    if(name==='get_advertising_spend_capabilities')return inventory(args.accountRefs?coverage(n):[]);
    const offset=args.cursor?Number(args.cursor):0,records=[];
    for(let i=offset;i<Math.min(n,offset+pageSize);i++)records.push(record(`campaign_${i}`,1,'10000'));
    retained=Math.max(retained,records.length);pages++;maxHeap=Math.max(maxHeap,process.memoryUsage().heapUsed);
    return {revision:'7',records,nextCursor:offset+records.length<n?String(offset+records.length):null,coverageTool:'get_advertising_spend_capabilities',liveOnly:true};
  })});
  const runtime=createLedgerRuntime({open:h.open,pollers:{marketing:p},isPrimary:()=>true,resolveCredential:async ref=>({connection_id:'grant-a',resource:'https://marketing.example/api/mcp',token:'fixture-secret'}),now:()=>new Date('2026-10-01T12:00:00Z')});
  const before=process.memoryUsage().heapUsed,started=performance.now(),result=await runtime.refresh(id,month);
  const importMs=Math.round(performance.now()-started);maxHeap=Math.max(maxHeap,process.memoryUsage().heapUsed);
  assert.equal(result.complete,true,h.store.db.prepare('SELECT last_error FROM ledger_sources WHERE id=?').get(id).last_error);assert.equal(result.count,n);assert.equal(pages,400);assert.equal(retained,25);assert(result.max_page_bytes<=40960);
  const summary=await h.service.summary({month}),json=JSON.stringify(summary),detail=await h.service.lines({month});
  assert(Buffer.byteLength(json)<2097152);assert.equal(detail.lines.length,200);assert(!json.includes('financial_evidence'));assert(!json.includes('campaign_9999'));
  assert.equal(summary.source_groups[0].total.amount_minor,n);assert.equal(summary.groups.length,0);
  const worker=JSON.parse(await ledgerJob('service','summaryJson',[{month}],{ledgerPath:h.path,queuePath:join(tmpdir(),'absent-queue.db'),projects:['alpha','beta'],vendors:getLedgerVendors(),settings:{},date:'2026-10-01T12:00:00Z'}));
  assert.equal(worker.source_groups[0].total.amount_minor,n);
  const relay=createPrimaryLedgerService({service:h.service,isPrimary:()=>false,relaySummary:async(_req,args)=>args.detail?h.service.lines(args):summary});
  assert.equal((await relay.summary({month})).non_actual[0].reason,'advertising_reconciliation');
  assert.equal((await relay.lines({month})).lines.length,200);
  const category=createLedgerToolCategory({service:h.service,config:{projects:{alpha:{},beta:{}}}});
  const context={options:{authorization:{authority:'operator'}}};
  const mcp=JSON.parse((await category.execute('orbit_ledger_summary',{month},context)).content[0].text);
  assert.deepEqual(mcp.source_groups,summary.source_groups);
  assert.equal(JSON.parse((await category.execute('orbit_ledger_lines',{month},context)).content[0].text).lines.length,200);
  const relayTransport=createLedgerRelay({primaryId:()=> 'primary',forward:(_id,name,args)=>category.execute(name,args,context)});
  assert.deepEqual((await relayTransport({}, {month})).source_groups,summary.source_groups);
  const app=express();app.use(express.json());
  mountLedgerRoutes(app,{service:h.service,projects:()=>['alpha','beta'],requireAuthority:(req,_res,next)=>{req.tokenEntry={scope:'full'};next();}});
  const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/summary?month=${month}`);
  assert.equal(response.status,200);assert.deepEqual((await response.json()).source_groups,summary.source_groups);
  const detailResponse=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/lines?month=${month}`);
  const detailHttp=await detailResponse.json();assert.equal(detailHttp.lines.length,200);assert(detailHttp.lines.every(l=>l.column==='advertising'));
  t.diagnostic(JSON.stringify({records:n,pages,max_page_records:result.max_page_records,max_page_bytes:result.max_page_bytes,
    export_page_records_retained:retained,publication_batch_limit:200,summary_bytes:Buffer.byteLength(json),detail_bytes:Buffer.byteLength(JSON.stringify(detail)),
    import_ms:importMs,sampled_heap_growth_bytes:Math.max(0,maxHeap-before)}));
});

test('OAuth authority scopes, PKCE callback, refresh rotation single-flight, insufficient scope and revocation',async()=>{
  const secrets=new Map();let callback,refreshes=0,counter=0;
  let now=1000,badScope=false;
  const authority=createRemoteOAuthAuthority({read:async key=>secrets.get(key),write:async(key,value)=>{secrets.set(key,value);},remove:async key=>{secrets.delete(key);},now:()=>now,
    listen:async()=>({port:12345,state:'csrf-state',tokenPromise:new Promise(resolve=>{callback=resolve;}),cancel:()=>{}}),
    authorize:async(p,options)=>{
      assert.equal(p.clientMetadata.scope,'marketing:financial:read offline_access');
      if(options.authorizationCode || await p.tokens()) {
        if(!options.authorizationCode)refreshes++;
        await new Promise(resolve=>setImmediate(resolve));
        await p.saveTokens({access_token:`access-${++counter}`,refresh_token:`refresh-${counter}`,expires_in:1,scope:badScope?'marketing:read':'marketing:financial:read',issuer:'https://marketing.example'});
        return 'AUTHORIZED';
      }
      await p.saveClientInformation({client_id:'registered',issuer:'https://marketing.example'});
      await p.saveCodeVerifier('pkce-verifier');assert.equal(p.state(),'csrf-state');
      await p.redirectToAuthorization(new URL('https://marketing.example/oauth/authorize'));return 'REDIRECT';
    }});
  const begun=await authority.begin({resource:'https://marketing.example/api/mcp'});callback({token:'callback-code'});
  await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await authority.credential(begun.id)).token,'access-1');
  now+=2000;const credentials=await Promise.all([authority.credential(begun.id),authority.credential(begun.id)]);
  assert.equal(refreshes,1);assert.equal(credentials[0].token,'access-2');assert.equal(credentials[1].token,'access-2');
  assert(!JSON.stringify(credentials).includes('refresh-'));
  badScope=true;now+=2000;await assert.rejects(authority.credential(begun.id),/expired|revoked/);
  await authority.revoke(begun.id);assert(!secrets.has(remoteOAuthKey(begun.id)));
});

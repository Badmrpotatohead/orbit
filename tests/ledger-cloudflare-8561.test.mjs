// Cloudflare Ledger integration (#8561). Every provider response here is a
// verbatim documentation example or an explicitly synthetic offline variant
// (see tests/fixtures/ledger/cloudflare.json). Nothing proves a live account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as cloudflare from '../src/ledger/pollers/cloudflare.js';
import { createCloudflarePoller,classifyHistory,cycleRanges,exactMinor,DOCUMENTED_CONTRACT } from '../src/ledger/pollers/cloudflare.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { createLedgerService } from '../src/ledger/service.js';
import { openLedger } from '../src/ledger/store.js';
import { hasMonetaryCoverage,CLOUDFLARE_FINANCIAL_CONTRACTS } from '../src/ledger/actual.js';
import { ledgerCredentialCandidates,validateLedgerSelection } from '../src/ledger/credentials.js';
import { ledgerJob } from '../src/ledger/worker-client.js';
import { LEDGER_RESPONSE_BYTES } from '../src/ledger/response.js';
import { getLedgerVendors,getLedgerPlannedVendors } from '../src/mcp-registry.js';
import * as UI from '../src/modules/ledger-mode.js';

const F=cloudflare.fixture(),S=F.synthetic,ACCOUNT=S.account,TOKEN='offline-cloudflare-token',month='2026-03';
const window={start:'2026-03-01',end:'2026-04-01'};
const SYN=createCloudflarePoller({contract:S.contract});
const REF={vault_key:'cloudflare api edit',vault_entry_id:'cloudflare api edit::project::alpha',vault_project:'alpha',scope:'billing:read',account_id:ACCOUNT};
const text=html=>new JSDOM(html).window.document.body.textContent.replace(/\s+/g,' ');
const usd=(data,key='groups')=>data[key].find(g=>g.currency==='USD' && g.basis==='billed');
const record=(over={})=>({...structuredClone(S.usageRecord),...over});
function usageFor(from) {
  if(from==='2026-02-17')return [record(),record({ChargePeriodStart:'2026-03-17T00:00:00Z',ChargePeriodEnd:'2026-03-18T00:00:00Z',BillingPeriodStart:'2026-03-17T00:00:00Z',BilledCost:0.5}),
    record({ChargePeriodStart:'2026-02-28T00:00:00Z',ChargePeriodEnd:'2026-03-02T00:00:00Z'}),record({ChargePeriodStart:'2026-02-20T00:00:00Z',ChargePeriodEnd:'2026-02-21T00:00:00Z'})];
  // The anchor day appears in both adjacent cycle queries; it must agree.
  if(from==='2026-03-17')return [record({ChargePeriodStart:'2026-03-17T00:00:00Z',ChargePeriodEnd:'2026-03-18T00:00:00Z',BillingPeriodStart:'2026-03-17T00:00:00Z',BilledCost:0.5}),
    record({ChargePeriodStart:'2026-03-20T00:00:00Z',ChargePeriodEnd:'2026-03-21T00:00:00Z',BillingPeriodStart:'2026-03-17T00:00:00Z',ZoneId:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',ZoneName:'beta.example',BilledCost:2})];
  return [];
}
function server(t,over={}) {
  const original=globalThis.fetch,calls=[];
  const state={verify:'user',accountStatus:200,accountId:ACCOUNT,zones:structuredClone(S.zones),zonesStatus:200,history:structuredClone(S.history),
    historyStatus:200,failPage:0,failStatus:500,repeatPage:false,totalDrift:false,malformed:false,info:structuredClone(S.info),infoStatus:200,
    usage:usageFor,usageStatus:200,gate:null,...over};
  globalThis.fetch=async(input,options)=>{
    const url=new URL(input);calls.push(url);
    assert.equal(url.origin,'https://api.cloudflare.com');assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,`Bearer ${TOKEN}`);
    const path=url.pathname.replace(/^\/client\/v4/,''),page=Number(url.searchParams.get('page') || 1);
    const respond=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
    const ok=(result,extra={})=>respond({success:true,errors:[],messages:[],result,...extra});
    const err=status=>respond({success:false,errors:[{code:10000,message:'synthetic refusal'}],messages:[],result:null},status);
    if(path==='/user/tokens/verify')return state.verify==='user'?ok({id:'synthetic',status:'active'}):err(401);
    if(path===`/accounts/${ACCOUNT}/tokens/verify`)return state.verify==='account'?ok({id:'synthetic',status:'active'}):err(401);
    if(path===`/accounts/${ACCOUNT}`)return state.accountStatus===200?ok({id:state.accountId,name:'Synthetic'}):err(state.accountStatus);
    if(path==='/zones') {
      if(state.zonesStatus!==200)return err(state.zonesStatus);
      assert.equal(url.searchParams.get('account.id'),ACCOUNT);
      return ok(page===1?state.zones:[],{result_info:{page,per_page:50,count:page===1?state.zones.length:0,total_pages:1,total_count:state.zones.length}});
    }
    if(path===`/accounts/${ACCOUNT}/billing/history`) {
      if(state.gate)await state.gate;
      if(state.historyStatus!==200)return err(state.historyStatus);
      if(state.failPage===page)return err(state.failStatus);
      if(state.malformed)return new Response('{"success":tru',{status:200});
      const per=Number(url.searchParams.get('per_page')),start=state.repeatPage && page>1?0:(page-1)*per,items=state.history.slice(start,start+per);
      return ok(items,{result_info:{page,per_page:per,count:items.length,total_count:state.history.length+(state.totalDrift && page>1?1:0)}});
    }
    if(path===`/accounts/${ACCOUNT}/billable-usage/info`)return state.infoStatus===200?ok(state.info):err(state.infoStatus);
    if(path===`/accounts/${ACCOUNT}/billable-usage`)return state.usageStatus===200?ok(state.usage(url.searchParams.get('from'),url.searchParams.get('to'))):err(state.usageStatus);
    assert.fail(`Unexpected request ${url.pathname}`);
  };
  t.after(()=>{globalThis.fetch=original;});
  return {state,calls};
}
function harness(t,{poller=SYN,settings={alpha:{},beta:{}},ref=REF,...over}={}) {
  const mock=server(t,over),dir=mkdtempSync(join(tmpdir(),'ledger-cloudflare-')),path=join(dir,'ledger.db'),store=openLedger(path);
  const id=store.putSource({id:'cloudflare:main',vendor:'cloudflare',vendor_account:ACCOUNT,credential_ref:ref,enabled:0});
  const resolved=[];
  const runtime=createLedgerRuntime({open:()=>openLedger(path),isPrimary:()=>true,resolveCredential:r=>{resolved.push(r);return TOKEN;},
    pollers:{cloudflare:poller},projectSettings:()=>settings,backoffMs:1,queuePath:join(dir,'absent-queue.db'),
    readInternal:()=>{throw new Error('Internal feeds are offline in this suite');}});
  const entries=[{id:'cloudflare api edit::project::alpha',service:'cloudflare api edit',label:'Cloudflare billing',project_id:'alpha'}];
  const service=createLedgerService({open:()=>openLedger(path),projects:()=>Object.keys(settings),runtime,now:()=>new Date('2026-04-10T12:00:00Z'),credentialMetadata:()=>entries});
  const reader=createLedgerService({open:()=>openLedger(path,{readonly:true}),projects:()=>Object.keys(settings),runtime,now:()=>new Date('2026-04-10T12:00:00Z'),credentialMetadata:()=>entries});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const enable=async()=>{await runtime.test(id);return service.manage('enable',{id,enabled:true});};
  return {...mock,store,runtime,service,reader,id,resolved,entries,enable,path};
}
const actual=f=>f.store.db.prepare(`SELECT external_id,kind,amount_minor,currency,monetary_evidence FROM ledger_entries WHERE amount_field='billing_history.amount' ORDER BY external_id`).all();
const usageRows=f=>f.store.db.prepare(`SELECT external_id,amount_minor,vendor_resource_id,period_start FROM ledger_entries WHERE amount_field='BilledCost' ORDER BY period_start,external_id`).all();
const note=(f,period=month)=>JSON.parse(f.store.db.prepare('SELECT coverage FROM ledger_marketing_coverage WHERE source_id=? AND period=?').get(f.id,period)?.coverage || 'null');

test('registry installs Cloudflare, removes it from Coming later, and key names are only suggestions',()=>{
  const vendor=getLedgerVendors().find(v=>v.id==='cloudflare');
  assert.equal(vendor.billingImportAvailable,true);assert.equal(vendor.displayName,'Cloudflare');
  assert.equal(vendor.serviceRegistryKey,'cloudflare');
  assert.match(vendor.minimumScope,/Billing → Read/);assert.doesNotMatch(vendor.minimumScope,/Edit/);
  assert.equal(getLedgerPlannedVendors().some(v=>v.id==='cloudflare'),false);
  assert.ok(createLedgerRuntime().installedVendors().includes('cloudflare'));
  const candidates=ledgerCredentialCandidates([{id:'cloudflare api edit',service:'cloudflare api edit',label:'Cloudflare'},
    {id:'cloudflare_r2',service:'cloudflare_r2',label:'R2'},{id:'cloudflare_tunnel',service:'cloudflare_tunnel',label:'Tunnel'},{id:'ops',service:'ops',label:'Operations'}],
    [],[{...vendor,pollerInstalled:true}]);
  assert.deepEqual(candidates.map(c=>[c.id,c.suggested_vendors]),[['cloudflare api edit',['cloudflare']],['ops',[]]]);
});

test('exact Vault entry/scope reuse, distinct capability outcomes, rebind clears capability, and nothing enables itself',async t=>{
  const f=harness(t);
  const result=await f.runtime.test(f.id);
  assert.deepEqual(f.resolved[0],{...REF,binding_id:f.resolved[0].binding_id});
  assert.equal(result.connection.account,'readable');assert.equal(result.resources.discovered.length,2);
  assert.equal(result.billing.status,'history');assert.equal(result.billing.detail,'available');assert.equal(result.billing.contract,'synthetic-test-contract-v1');
  let row=f.store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(f.id);
  assert.deepEqual([row.connection_ok,row.resources_ok,row.billing_ok,row.enabled],[1,1,1,0]);
  assert.match(String((await f.runtime.refresh(f.id,month).catch(e=>e)).message),/enable this source first/);
  assert.equal(f.calls.some(u=>u.pathname.endsWith('/billable-usage')),false,'test never imports usage');
  // A disabled or deleted selected entry blocks enabling without resolving it.
  assert.throws(()=>validateLedgerSelection(REF,[{...f.entries[0],disabled:true}]),/unavailable/);
  assert.throws(()=>validateLedgerSelection(REF,[]),/unavailable/);
  f.entries.length=0;
  await assert.rejects(f.service.manage('enable',{id:f.id,enabled:true}),/unavailable/);
  f.entries.push({id:'cloudflare api edit::project::alpha',service:'cloudflare api edit',label:'Cloudflare billing',project_id:'alpha'});
  // Rebinding (even to the same entry) clears capability and enablement.
  await f.service.manage('enable',{id:f.id,enabled:true});
  await f.service.manage('source',{id:f.id,vendor:'cloudflare',vendor_account:ACCOUNT,credential_ref:REF});
  row=f.store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(f.id);
  assert.deepEqual([row.connection_ok,row.billing_ok,row.enabled,row.test_result],[0,0,0,null]);
  assert.throws(()=>f.store.putSource({id:'cloudflare:other',vendor:'cloudflare',vendor_account:'not-an-account',credential_ref:{...REF,account_id:'not-an-account'}}),/32-character/);
  assert.throws(()=>f.store.putSource({id:f.id,vendor:'cloudflare',vendor_account:S.otherAccount}),/immutable/);
});

test('authentication failure, billing permission refusal, unavailable feed and detail limits are separate results',async t=>{
  const denied=harness(t,{historyStatus:403,infoStatus:403,zonesStatus:403,accountStatus:403});
  const result=await denied.runtime.test(denied.id);
  assert.deepEqual([result.connection.valid,result.connection.account,result.resources.status,result.billing.available,result.billing.status,result.billing.detail],
    [true,'not_readable','zones_unauthorized',false,'billing_unauthorized','unauthorized']);
  const row=denied.store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(denied.id);
  assert.deepEqual([row.connection_ok,row.billing_ok],[1,0]);
  await assert.rejects(denied.service.manage('enable',{id:denied.id,enabled:true}),/Billing capability must pass/);
  denied.state.historyStatus=404;denied.state.infoStatus=404;
  assert.deepEqual([(await denied.runtime.test(denied.id)).billing.status,(await denied.runtime.test(denied.id)).billing.detail],['history_unavailable','unavailable']);
  denied.state.verify='none';
  await assert.rejects(denied.runtime.test(denied.id),/authorization failed/);
  assert.equal(denied.store.db.prepare('SELECT connection_ok FROM ledger_sources WHERE id=?').get(denied.id).connection_ok,0);
  const accountToken=harness(t,{verify:'account',accountId:S.otherAccount});
  await assert.rejects(accountToken.runtime.test(accountToken.id),/Source test failed/,'a readable account must be the bound account');
  // Documented contract: readable history is not monetary capability.
  const documented=harness(t,{poller:cloudflare});
  const plain=await documented.runtime.test(documented.id);
  assert.equal(plain.billing.status,'history_unclassified');assert.equal(plain.billing.contract,DOCUMENTED_CONTRACT.version);
});

test('invoice, payment and receipt count once; refunds relate to their charge; unknown/draft/void/failed are excluded; currencies stay separate',async t=>{
  const f=harness(t);await f.enable();
  assert.deepEqual(await f.runtime.refresh(f.id,month),{complete:true,count:7},'four financial events and three usage-detail records');
  assert.deepEqual(actual(f),[
    {external_id:'history:h-eur',kind:'charge',amount_minor:310,currency:'EUR',monetary_evidence:'provider_charge'},
    {external_id:'history:h-inv-sub',kind:'charge',amount_minor:2099,currency:'USD',monetary_evidence:'invoice'},
    {external_id:'history:h-inv-usage',kind:'charge',amount_minor:1250,currency:'USD',monetary_evidence:'invoice'},
    {external_id:'history:h-refund',kind:'refund',amount_minor:-500,currency:'USD',monetary_evidence:'provider_charge'}]);
  const evidence=JSON.parse(f.store.db.prepare(`SELECT financial_evidence FROM ledger_entries WHERE external_id='history:h-inv-usage'`).get().financial_evidence);
  assert.equal(evidence.evidence.settlement,'balance_due','an unpaid issued invoice is incurred without claiming payment');
  assert.equal(evidence.provenance,'GET /accounts/{account_id}/billing/history');assert.equal(evidence.accountRef,ACCOUNT);
  const refund=JSON.parse(f.store.db.prepare(`SELECT financial_evidence FROM ledger_entries WHERE external_id='history:h-refund'`).get().financial_evidence);
  assert.equal(refund.reconciliation,'history:h-inv-sub');
  const c=note(f);
  assert.equal(c.financial.status,'limited');assert.deepEqual(c.financial.limitations,{unsupported_event:{count:1,currencies:{USD:7700}}});
  assert.deepEqual(c.financial.excluded,{settles_counted_invoice:2,synthetic_draft:1,synthetic_void:1,synthetic_failed:1});
  const data=await f.reader.summary({month});
  assert.equal(usd(data).total.amount_minor,2849);assert.equal(data.groups.find(g=>g.currency==='EUR').total.amount_minor,310);
  assert.ok(!JSON.stringify(f.store.db.prepare('SELECT * FROM ledger_raw').all()).includes(TOKEN));
  assert.ok(!JSON.stringify(data).includes(TOKEN));
});

test('usage detail is cycle-aware, supplementary and never added on top of the invoice; zone mapping needs confirmation',async t=>{
  const f=harness(t);await f.enable();await f.runtime.refresh(f.id,month);
  const queries=f.calls.filter(u=>u.pathname.endsWith('/billable-usage')).map(u=>`${u.searchParams.get('from')}..${u.searchParams.get('to')}`).sort();
  assert.deepEqual(queries,['2026-02-17..2026-03-17','2026-02-28..2026-03-31','2026-03-17..2026-04-17','2026-03-31..2026-04-30']);
  assert.deepEqual(usageRows(f).map(r=>[r.period_start,r.amount_minor,r.vendor_resource_id]),[
    ['2026-03-04',125,`${ACCOUNT}/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`],['2026-03-17',50,`${ACCOUNT}/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`],
    ['2026-03-20',200,`${ACCOUNT}/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`]]);
  assert.deepEqual(note(f).detail,{status:'partial',reason:null,records:3,subscriptions:2,limitations:{crosses_window:1}});
  const data=await f.reader.summary({month});
  assert.equal(usd(data).total.amount_minor,2849,'usage detail never adds to actual spending');
  assert.ok(data.non_actual.some(r=>r.currency==='USD' && r.reason==='usage_value' && r.amount_minor===375));
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM ledger_allocations a JOIN ledger_entries e ON e.id=a.entry_id WHERE e.vendor=?').get('cloudflare').n,0);
  assert.ok(data.mappingSuggestions.length===0 || data.mappingSuggestions.every(s=>s.confidence==='name_match'));
  await f.service.manage('map',{vendor:'cloudflare',resource:`${ACCOUNT}/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,project:'alpha'});
  const mapped=f.store.db.prepare(`SELECT e.external_id,a.orbit_project,a.allocation_fidelity FROM ledger_allocations a JOIN ledger_entries e ON e.id=a.entry_id WHERE e.vendor='cloudflare'`).all();
  assert.equal(mapped.length,2);assert.ok(mapped.every(r=>r.external_id.startsWith('usage:') && r.orbit_project==='alpha' && r.allocation_fidelity==='vendor'));
  const after=await f.reader.summary({month});
  const rows=usd(after).rows;
  assert.deepEqual(rows.filter(r=>r.amount_minor).map(r=>[r.project,r.amount_minor]),[['Unallocated',2849]],'account-level invoices stay Unallocated');
  assert.equal(after.unallocated_count,4);
});

test('pagination drains every page; repeated pages, count drift, late errors, rate limits and malformed bodies keep the prior snapshot',async t=>{
  const many=Array.from({length:120},(_,i)=>({id:`h-${String(i).padStart(3,'0')}`,type:'invoice',action:'subscription',status:'synthetic_issued',
    amount:(100+i)/100,amount_to_pay:0,currency:'USD',invoice_id:`inv-${i}`,occurred_at:`2026-03-${String(1+i%28).padStart(2,'0')}T00:00:00Z`}));
  const f=harness(t,{history:many});await f.enable();
  assert.deepEqual(await f.runtime.refresh(f.id,month),{complete:true,count:123});
  const pages=f.calls.filter(u=>u.pathname.endsWith('/billing/history')).map(u=>u.searchParams.get('page'));
  assert.deepEqual(pages.slice(-3),['1','2','3']);
  const before=actual(f);assert.equal(before.length,120);
  const success=f.store.db.prepare('SELECT last_success FROM ledger_sources WHERE id=?').get(f.id).last_success;
  for(const [name,change] of [['repeated page',{repeatPage:true}],['count drift',{totalDrift:true}],['late page error',{failPage:3}],
    ['rate limit',{historyStatus:429}],['malformed',{malformed:true}],['wrong account',{accountId:S.otherAccount}]]) {
    Object.assign(f.state,{repeatPage:false,totalDrift:false,failPage:0,historyStatus:200,malformed:false,accountId:ACCOUNT},change);
    f.state.history=many.map((h,i)=>({...h,amount:(200+i)/100}));
    f.store.db.prepare('DELETE FROM ledger_vendor_backoff').run();
    const result=await f.runtime.refresh(f.id,month);
    assert.equal(result.complete,false,name);
    assert.deepEqual(actual(f),before,`${name} keeps the previous complete snapshot`);
    assert.equal(f.store.db.prepare('SELECT last_success FROM ledger_sources WHERE id=?').get(f.id).last_success,success);
    assert.equal(f.store.db.prepare('SELECT status FROM ledger_coverage WHERE source_id=? AND period=?').get(f.id,month).status,'partial');
  }
  assert.ok(f.store.db.prepare('SELECT failures FROM ledger_vendor_backoff WHERE vendor=?').get('cloudflare').failures>=1);
  // A later complete snapshot replaces the amount (a correction) under the same identity.
  Object.assign(f.state,{repeatPage:false,totalDrift:false,failPage:0,historyStatus:200,malformed:false,accountId:ACCOUNT});
  f.store.db.prepare('DELETE FROM ledger_vendor_backoff').run();
  assert.equal((await f.runtime.refresh(f.id,month)).complete,true);
  const corrected=actual(f);
  assert.deepEqual(corrected.map(r=>r.external_id),before.map(r=>r.external_id));
  assert.equal(corrected.find(r=>r.external_id==='history:h-000').amount_minor,200);
});

test('exact minor units, ambiguous amounts, duplicate invoice representations and unlinked settlements fail closed per event',()=>{
  assert.equal(exactMinor(20.99,'USD'),2099);assert.equal(exactMinor(1500,'JPY'),1500);assert.equal(exactMinor(1.234,'BHD'),1234);
  assert.equal(exactMinor(0.125,'USD'),null);assert.equal(exactMinor(1.5,'JPY'),null);assert.equal(exactMinor(5e-7,'USD'),null);assert.equal(exactMinor(1e21,'USD'),null);
  const c={account_id:ACCOUNT},rules=S.contract;
  const item=(id,over={})=>({id,type:'invoice',action:'subscription',status:'synthetic_issued',amount:10,currency:'USD',occurred_at:'2026-03-05T00:00:00Z',day:'2026-03-05',...over});
  const run=items=>classifyHistory(items,window,c,rules);
  let r=run([item('a',{amount:10.005}),item('b',{currency:'XXX'}),item('c',{amount:1500,currency:'JPY',invoice_id:'j'})]);
  assert.deepEqual(r.entries.map(e=>[e.external_id,e.amount_minor,e.currency]),[['history:c',1500,'JPY']]);
  assert.deepEqual(Object.keys(r.coverage.limitations).sort(),['ambiguous_amount','unsupported_currency']);
  r=run([item('inv',{invoice_id:'x'}),item('chg',{type:'charge',action:'usage',status:'synthetic_succeeded',invoice_id:'x'})]);
  assert.deepEqual(r.entries.map(e=>e.external_id),['history:inv']);assert.deepEqual(r.coverage.excluded,{duplicate_representation:1});
  r=run([item('inv',{invoice_id:'x'}),item('chg',{type:'charge',action:'usage',status:'synthetic_succeeded',invoice_id:'x',amount:11})]);
  assert.deepEqual(r.entries,[]);assert.equal(r.coverage.limitations.ambiguous_invoice.count,2);
  r=run([item('pay',{type:'payment',status:'synthetic_succeeded',invoice_id:'missing'}),item('ref',{type:'refund',status:'synthetic_succeeded',amount:-3,invoice_id:'missing'}),
    item('big',{type:'refund',status:'synthetic_succeeded',amount:-30,invoice_id:'x'}),item('inv',{invoice_id:'x'})]);
  assert.deepEqual(r.entries.map(e=>e.external_id),['history:inv']);
  assert.deepEqual(Object.fromEntries(Object.entries(r.coverage.limitations).map(([k,v])=>[k,v.count])),{unlinked_settlement:1,unlinked_adjustment:2});
  r=run([item('credit',{type:'credit',status:'synthetic_applied',amount:-2,invoice_id:'x'}),item('inv',{invoice_id:'x'})]);
  assert.deepEqual(r.entries.map(e=>[e.kind,e.amount_minor,e.against_kind]),[['credit',-200,'charge'],['charge',1000,undefined]]);
  assert.equal(run([item('wrong-sign',{type:'refund',status:'synthetic_succeeded',amount:3,invoice_id:'x'}),item('inv',{invoice_id:'x'})]).coverage.limitations.ambiguous_amount.count,1);
  // The documented contract recognizes nothing: the published example stays a limitation.
  const doc=F.documentation.history.result.map(h=>({...h,occurred_at:'2026-03-01T12:21:59.3456Z',day:'2026-03-01'}));
  const documented=classifyHistory(doc,window,c);
  assert.deepEqual(documented.entries,[]);assert.deepEqual(documented.coverage.limitations,{unsupported_event:{count:1,currencies:{USD:2099}}});
  assert.throws(()=>createCloudflarePoller({contract:{version:'x',rules:[{type:'a',action:'b',status:null,treatment:'guess',sign:'positive',evidence:'none'}]}}),/Invalid/);
});

test('anchors: non-calendar, month-end clamping, multiple subscriptions, cancellations and month boundaries',()=>{
  const sub=(anchor,start=anchor,end)=>({id:anchor,billing_cycle_anchor_timestamp:`${anchor}T00:00:00Z`,start_timestamp:`${start}T00:00:00Z`,...(end?{end_timestamp:`${end}T00:00:00Z`}:{})});
  assert.deepEqual(cycleRanges([sub('2025-01-01')],window),[{from:'2026-03-01',to:'2026-04-01'}]);
  assert.deepEqual(cycleRanges([sub('2025-07-17')],window),[{from:'2026-02-17',to:'2026-03-17'},{from:'2026-03-17',to:'2026-04-17'}]);
  assert.deepEqual(cycleRanges([sub('2026-01-31')],{start:'2026-02-01',end:'2026-03-01'}),[{from:'2026-01-31',to:'2026-02-28'},{from:'2026-02-28',to:'2026-03-31'}]);
  assert.deepEqual(cycleRanges([sub('2025-07-17'),sub('2024-07-17')],window).length,2,'equal anchors share queries');
  assert.deepEqual(cycleRanges([sub('2025-07-17','2025-07-17','2026-01-05'),sub('2026-04-02')],window),[],'ended and future subscriptions are not queried');
  assert.deepEqual(cycleRanges([sub('2025-12-31')],{start:'2026-12-01',end:'2027-01-01'}),[{from:'2026-11-30',to:'2026-12-31'},{from:'2026-12-31',to:'2027-01-31'}]);
});

test('optional usage-detail failure keeps prior detail, reports it separately and never completes financial coverage',async t=>{
  const f=harness(t);await f.enable();await f.runtime.refresh(f.id,month);
  const prior=usageRows(f);assert.equal(prior.length,3);
  for(const [status,expected] of [[403,'unauthorized'],[404,'unavailable'],[500,'failed']]) {
    f.state.infoStatus=status;
    assert.equal((await f.runtime.refresh(f.id,month)).complete,true,'financial import succeeds without detail');
    assert.deepEqual(usageRows(f),prior,`${expected} detail keeps previous rows`);
    assert.equal(note(f).detail.status,expected);assert.equal(note(f).financial.counted,4);
  }
  f.state.infoStatus=200;f.state.info={covered:false,subscriptions:[]};
  await f.runtime.refresh(f.id,month);assert.equal(note(f).detail.status,'not_covered');assert.deepEqual(usageRows(f),prior);
  f.state.info=structuredClone(S.info);f.state.usage=from=>usageFor(from).map(r=>({...r,BillingAccountId:S.otherAccount}));
  await f.runtime.refresh(f.id,month);
  assert.deepEqual([note(f).detail.status,note(f).detail.reason],['failed','account_mismatch']);assert.deepEqual(usageRows(f),prior);
  const data=await f.reader.summary({month});
  assert.equal(data.financial_coverage.status,'unconfirmed','synthetic contracts never prove financial coverage');
  assert.equal(data.coverage.status,'complete');
  const source=data.sources.find(s=>s.id===f.id);
  assert.deepEqual(source.period_coverage.map(p=>p.period),[month]);
  assert.ok(Buffer.byteLength(JSON.stringify(source.period_coverage))<4096);
});

test('no false complete-zero: documented contract, empty history and wrongly scoped empty usage stay unconfirmed',async t=>{
  const f=harness(t,{poller:cloudflare,history:[],usage:()=>[]});await f.enable();
  assert.equal((await f.runtime.refresh(f.id,month)).complete,true);
  const data=await f.reader.summary({month});
  assert.equal(data.financial_coverage.status,'unconfirmed');assert.deepEqual(data.groups,[]);
  assert.equal(note(f).financial.status,'complete');assert.equal(note(f).financial.counted,0);
  const source=data.sources.find(s=>s.id===f.id);
  assert.equal(hasMonetaryCoverage({...source,test_result:JSON.stringify(source.test_result)}),false);
  // Even a synthetic contract claiming coverage cannot pass the evidenced allowlist.
  assert.deepEqual(CLOUDFLARE_FINANCIAL_CONTRACTS,[]);
  assert.equal(hasMonetaryCoverage({id:'x',vendor:'cloudflare',billing_ok:1,source_mode:'live',test_result:{billing:{available:true,status:'history',
    amount_field:'billing_history.amount',contract:'synthetic-test-contract-v1'}}}),false);
  assert.match(text(UI.renderSpend(await f.reader.spend('2026-03-03'))),/billing coverage is incomplete/);
});

test('subscription invoices count once; expected renewals and list-price usage stay non-actual; totals agree across statement, Costs, spend and CSV',async t=>{
  const f=harness(t);await f.enable();
  f.store.setSubscription({id:'cf-plan',vendor:'cloudflare',vendor_account:ACCOUNT,amount_minor:2099,currency:'USD',start_date:'2026-03-03',cadence:'monthly',project:'alpha'});
  f.store.materialise('cf-plan','2026-03-31');
  await f.runtime.refresh(f.id,month);
  await f.service.manage('rule',{vendor:'cloudflare',basis:'assign',projects:['alpha']});
  const data=await f.reader.summary({month}),project=await f.reader.summary({month,project:'alpha'});
  assert.equal(usd(data).total.amount_minor,2849);assert.equal(usd(project).total.amount_minor,2849);
  assert.ok(data.non_actual.some(r=>r.reason==='expected_renewal' && r.amount_minor===2099));
  const spend=await f.reader.spend('2026-03-03');assert.equal(spend.groups.find(g=>g.currency==='USD').total.amount_minor,2099);
  const files=UI.exportFiles(data,{now:new Date('2026-04-10T12:00:00Z')}),usdFile=files.find(x=>x.name.includes('USD'));
  const csvTotal=usdFile.text.trim().split('\n').slice(1).reduce((n,row)=>n+Math.round(Number(row.split(',')[4])*100),0);
  assert.equal(-csvTotal,2849);
  assert.equal(UI.fleetStatements(data).find(s=>s.currency==='USD').tot.net,-2849);
  assert.ok(f.store.reconcile().every(s=>s.ok && s.drift_minor===0));
});

test('worker execution, bounded aggregate summaries, paginated detail, read-only startup and no implicit import',async t=>{
  const many=Array.from({length:450},(_,i)=>record({ChargePeriodStart:`2026-03-${String(1+i%28).padStart(2,'0')}T00:00:00Z`,
    ChargePeriodEnd:`2026-03-${String(2+i%28).padStart(2,'0')}T00:00:00Z`,ServiceName:`Synthetic service ${i}`}));
  const f=harness(t,{usage:from=>from==='2026-02-17'?many:[]});
  const cloudflareCalls=()=>f.calls.filter(u=>u.origin==='https://api.cloudflare.com').length,before=cloudflareCalls();
  await f.reader.summary({month});await f.runtime.tick();
  assert.equal(cloudflareCalls(),before,'reads and the scheduler tick never call Cloudflare for an unenabled source');
  await f.enable();await f.runtime.refresh(f.id,month);
  const data=await f.reader.summary({month});
  assert.equal('lines' in data,false);assert.ok(Buffer.byteLength(JSON.stringify(data))<LEDGER_RESPONSE_BYTES);
  const page=await f.reader.lines({month,source_id:f.id,projection:'non_actual'});
  assert.equal(page.lines.length,200);assert.ok(page.next);
  const worker=await ledgerJob('runtime','installedVendors',[],{ledgerPath:f.path,queuePath:join(tmpdir(),'absent-queue.db'),settings:{},node:'test',date:'2026-04-10T12:00:00Z',leaseMs:1000,backoffMs:1},()=>TOKEN);
  assert.ok(worker.includes('cloudflare'));
  f.store.putSource({id:f.id,enabled:0});
  await assert.rejects(ledgerJob('runtime','refresh',[f.id,month],{ledgerPath:f.path,queuePath:join(tmpdir(),'absent-queue.db'),settings:{},node:'test',date:'2026-04-10T12:00:00Z',leaseMs:1000,backoffMs:1},()=>TOKEN),
    /enable this source first/);
});

test('Connections renders every Cloudflare state with account, coverage, detail limits and next action; Coming later omits it',async t=>{
  const f=harness(t);
  const vendors=getLedgerVendors().map(v=>({...v,pollerInstalled:['cloudflare','github','stripe','neon','railway'].includes(v.id)}));
  const vendor=vendors.find(v=>v.id==='cloudflare');
  const base={month,vendors,projects:['alpha'],sources:[],plannedVendors:getLedgerPlannedVendors(),groups:[],source_groups:[],non_actual:[]};
  const card=(source,ui={credentials:[{id:REF.vault_entry_id,service:REF.vault_key,label:'Cloudflare billing',project_id:'alpha',suggested_vendors:['cloudflare']}]})=>{
    const dom=new JSDOM(UI.renderConnections({...base,sources:source?[source]:[]},ui)).window.document;
    return dom.querySelector(`[data-ledger-connection="${source?.id || 'cloudflare'}"]`);
  };
  const unbound=card(null);
  assert.match(unbound.textContent,/Choose an existing Vault entry/);
  assert.equal(unbound.querySelector('optgroup[label^="Suggested"] option').value,REF.vault_entry_id);
  assert.doesNotMatch(text(UI.renderConnections(base,{})),/Coming later[^]*Cloudflare/);
  const source={id:f.id,vendor:'cloudflare',vendor_account:ACCOUNT,source_mode:'live',vault_entry_id:REF.vault_entry_id,vault_key:REF.vault_key,vault_project:'alpha',
    enabled:0,connection_ok:0,resources_ok:0,billing_ok:0,test_result:null};
  assert.match(card(source).textContent,/Key saved · not checked/);
  const denied={...source,connection_ok:1,test_result:{connection:{valid:true,account:'not_readable'},resources:{discovered:[],status:'zones_unauthorized'},billing:{available:false,status:'billing_unauthorized',detail:'unauthorized'}}};
  const deniedText=card(denied).textContent;
  assert.match(deniedText,/can't see bills/);assert.match(deniedText,/can't read billing for this account/);assert.match(deniedText,/Billing → Read/);
  assert.match(deniedText,/details not readable with this token/);
  const tested={...source,connection_ok:1,resources_ok:1,billing_ok:1,test_result:{connection:{valid:true,account:'readable'},resources:{discovered:[{id:`${ACCOUNT}/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,name:'alpha.example'}]},
    billing:{available:true,status:'history_unclassified',amount_field:'billing_history.amount',finality_marker:'billing_history.status',detail:'available'}}};
  const testedCard=card(tested);
  assert.match(testedCard.textContent,/doesn't document which events/);assert.equal(testedCard.querySelector('[data-ledger-enable]').disabled,false);
  assert.match(testedCard.textContent,/Daily import off/);
  const connected={...tested,enabled:1};assert.match(card(connected).textContent,/Run now to import recent months/);
  const empty={...connected,last_success:'2026-04-01T03:00:00Z',period_coverage:[{period:month,coverage:{financial:{status:'complete',counted:0,excluded:{},limitations:{}},detail:{status:'complete',records:0}}}]};
  assert.match(card(empty).textContent,/no billing events this month/);
  const imported={...connected,last_success:'2026-04-01T03:00:00Z',period_coverage:[{period:month,coverage:{financial:{status:'limited',counted:0,excluded:{},limitations:{unsupported_event:{count:3}}},detail:{status:'unauthorized',records:0}}}]};
  const importedText=card(imported).textContent;
  assert.match(importedText,/3 billing events not counted/);assert.match(importedText,/earlier detail kept/);assert.match(importedText,/Totals stay unconfirmed/);
  const failed={...source,last_run:'2026-04-01T03:00:00Z',last_error:'Cloudflare did not accept this API token.'};
  assert.match(card(failed).textContent,/said no to this key/);
  const guide=text(UI.renderLedgerGuide(vendor));assert.match(guide,/Connect Cloudflare/);assert.match(guide,/Key name in Vault ?cloudflare/);
});

test('isolated Sweep harness declares every Cloudflare Connections state for desktop, narrow/mobile and dark',async()=>{
  const {buildLedgerSweepBundle}=await import('../scripts/qa/ledger-sweep-fixture.mjs');
  const {createRequire}=await import('node:module'),require=createRequire(import.meta.url),key=require.resolve('../.sweep/ledger.surfaces.cjs');
  const bundle=buildLedgerSweepBundle(),expected={unbound:/Choose an existing Vault entry/,'existing-key':/Key saved · not checked/,
    'billing-denied':/can't read billing for this account/,connected:/Run now to import recent months/,empty:/no billing events this month/,
    imported:/earlier detail kept[^]*2 billing events not counted/,failed:/said no to this key/};
  for(const [state,pattern] of Object.entries(expected)) {
    const name='connections-cloudflare-'+state,data=bundle.summaries[name]['2026-09'];
    for(const theme of ['light','dark']) {
      const dom=new JSDOM(`<html class="${theme}"><body>${UI.renderConnections(data,{credentials:bundle.credentials[name]})}</body></html>`);
      const card=dom.window.document.querySelector(`[data-ledger-connection="${state==='unbound'?'cloudflare':'fixture:cloudflare'}"]`);
      assert.match(card.textContent,pattern,`${state} ${theme}`);
      assert.equal(dom.window.document.querySelector('.lg-later[aria-label="Cloudflare"]'),null);
      assert.ok([...card.querySelectorAll('select')].every(s=>s.closest('label') || s.hasAttribute('aria-label')));
      dom.window.close();
    }
  }
  const saved={url:process.env.ORBIT_LEDGER_SWEEP_URL,profile:process.env.ORBIT_LEDGER_SWEEP_PROFILE};
  try {
    process.env.ORBIT_LEDGER_SWEEP_URL='http://127.0.0.1:62117/';
    for(const profile of ['desktop','mobile']) {
      process.env.ORBIT_LEDGER_SWEEP_PROFILE=profile;delete require.cache[key];
      const ids=require(key).SURFACES.map(s=>s.id).filter(id=>id.startsWith('connections-cloudflare-'));
      assert.equal(ids.length,14);assert.ok(ids.includes('connections-cloudflare-imported-dark'));
      assert.ok(require(key).SURFACES.filter(s=>ids.includes(s.id)).every(s=>s.reference===false && /Approval pending/.test(s.referenceSetup)));
    }
  } finally {
    delete require.cache[key];
    if(saved.url===undefined)delete process.env.ORBIT_LEDGER_SWEEP_URL;else process.env.ORBIT_LEDGER_SWEEP_URL=saved.url;
    if(saved.profile===undefined)delete process.env.ORBIT_LEDGER_SWEEP_PROFILE;else process.env.ORBIT_LEDGER_SWEEP_PROFILE=saved.profile;
  }
});

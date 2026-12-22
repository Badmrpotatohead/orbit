import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../src/ledger/store.js';
import { getDatabase } from '../src/db-driver.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { createLedgerService } from '../src/ledger/service.js';
import { netMinor } from '../src/ledger/money.js';
import { splitAllocation } from '../src/ledger/allocation.js';
import * as stripe from '../src/ledger/pollers/stripe.js';
import { renderConnections,renderLedgerGuide } from '../src/modules/ledger-mode.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { JSDOM } from 'jsdom';

const window={start:'2026-01-01',end:'2026-02-01'},period='2026-01';
function transport(t,f=stripe.fixture()) {
  const original=globalThis.fetch,requests=[];
  const state={fail:null,transform:null,account:null,mode:null};
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,options)=>{
    const u=new URL(url),account=options.headers['Stripe-Account'];
    const mode=options.headers.Authorization.includes('_live_');
    requests.push({path:u.pathname,query:u.searchParams,account,key:options.headers.Authorization,method:options.method});
    assert.equal(options.method,'GET');assert.equal(options.headers['Stripe-Version'],'2025-03-31.basil');
    if(state.fail?.(u,account))return new Response(JSON.stringify({error:'fixture denied'}),{status:403});
    let value,rows;
    if(u.pathname==='/v1/account')value={id:state.account || account,object:'account'};
    else if(u.pathname==='/v1/balance')value={object:'balance',livemode:state.mode ?? mode};
    else if(u.pathname==='/v1/products')rows=f.products;
    else if(u.pathname==='/v1/balance_transactions')rows=f.transactions;
    else if(u.pathname==='/v1/invoice_payments')rows=u.searchParams.get('payment[payment_intent]')==='pi_multi'?[{id:'inpay_multi',object:'invoice_payment',invoice:'in_multi'}]:[];
    else if(u.pathname==='/v1/checkout/sessions')rows=[{id:'cs_checkout',object:'checkout.session',livemode:false}];
    else if(u.pathname==='/v1/checkout/sessions/cs_checkout/line_items')rows=f.checkoutLines;
    else if(/^\/v1\/invoices\/.+\/lines$/.test(u.pathname))rows=f.invoiceLines[u.pathname.split('/')[3]];
    else value=f.objects[u.pathname.split('/').at(-1)];
    if(rows) {
      const after=u.searchParams.get('starting_after'),index=after?rows.findIndex(r=>r.id===after)+1:0;
      // One row per page forces pagination of every reached collection.
      value={object:'list',data:rows.slice(index,index+1),has_more:index+1<rows.length};
    }
    if(!value)throw new Error(`Unrecorded fixture endpoint: ${u.pathname}`);
    value=structuredClone(value);if(state.transform)value=state.transform(value,u,account);
    return new Response(JSON.stringify(value));
  };
  return {f,requests,state};
}
const context=(extra={})=>({token:'rk_test_replay',account_id:'acct_alpha',mode:'test',registeredProjects:['alpha','beta'],metadataOptIn:false,
  projectMap:['alpha','beta'].map(p=>({vendor_resource_id:stripe.stripeMapId('acct_alpha','test',`prod_${p}`),orbit_project:p,confidence:'user'})),...extra});
function setup(t,options={}) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-stripe-')),path=join(dir,'ledger.db'),open=()=>openLedger(path),store=open();
  const runtime=createLedgerRuntime({open,isPrimary:()=>true,resolveCredential:()=> 'rk_test_replay',projectSettings:()=>({alpha:{},beta:{}}),...options});
  const service=createLedgerService({open,runtime,queuePath:join(dir,'absent.db'),projects:()=>['alpha','beta']});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const add=(account='acct_alpha',mode='test')=>{
    const id=`${account}:${mode}`;
    store.putSource({id,vendor:'stripe',vendor_account:account,source_mode:mode,enabled:0,
      credential_ref:{vault_key:'fixture-bound-key',account_id:account,scope:'billing:read'}});
    return id;
  };
  const enable=async id=>{assert.equal((await runtime.test(id)).billing.available,true);store.putSource({id,enabled:1});};
  return {store,runtime,service,add,enable};
}
test('Stripe recorded public response and replay fixtures classify every movement; gross, fee, refund and net reconcile by UTC day and currency',async t=>{
  const {f,requests}=transport(t);
  assert.match(f.provenance.source,/stripe\/openapi/);
  const result=await stripe.poll(context(),window);
  assert.equal(result.complete,true);
  for(const bt of f.transactions) {
    const rows=result.entries.filter(e=>e.external_id===bt.id);
    assert.equal(rows.reduce((n,e)=>n+netMinor(e),0),bt.net,bt.id);
    assert.ok(rows.every(e=>e.amount_fidelity==='invoice' && e.currency===bt.currency.toUpperCase() && e.period_start==='2026-01-10'));
    if(!['charge','payment'].includes(bt.type))assert.ok(rows.every(e=>e.kind!=='revenue'),bt.id);
  }
  const sums=currency=>result.entries.filter(e=>e.currency===currency);
  assert.equal(sums('USD').filter(e=>e.kind==='revenue').reduce((n,e)=>n+e.amount_minor,0),42000);
  assert.equal(sums('USD').filter(e=>e.kind==='refund').reduce((n,e)=>n+e.amount_minor,0),-2500);
  assert.equal(sums('USD').filter(e=>['fee','credit'].includes(e.kind)).reduce((n,e)=>n+e.amount_minor,0),1410);
  assert.equal(sums('USD').reduce((n,e)=>n+netMinor(e),0),31765);
  assert.equal(sums('EUR').reduce((n,e)=>n+netMinor(e),0),940);
  assert.deepEqual(new Set(result.entries.map(e=>e.kind)),new Set(['revenue','fee','refund','dispute','reversal','transfer','payout','adjustment','credit']));
  for(const path of ['/v1/balance_transactions','/v1/products','/v1/invoices/in_multi/lines','/v1/checkout/sessions/cs_checkout/line_items'])
    assert.ok(requests.some(r=>r.path===path && r.query.has('starting_after')),path);
  const request=requests.find(r=>r.path==='/v1/balance_transactions');
  assert.equal(request.query.get('created[gte]'),String(Date.parse(window.start)/1000));
  assert.equal(request.query.get('created[lt]'),String(Date.parse(window.end)/1000));
  // Current Basil responses use invoice_payments rather than charge.invoice.
  f.objects.ch_multi.invoice=null;f.objects.ch_multi.payment_intent='pi_multi';
  assert.deepEqual((await stripe.poll(context(),window)).entries.find(e=>e.external_id==='txn_multi').allocation.projects,[{project:'alpha',weight:6000},{project:'beta',weight:4000}]);
  // Replay the unmodified public balance response as well as scenario mutations.
  f.transactions=[f.originals.balance_transaction];
  f.objects[f.originals.charge.id]=f.originals.charge;
  const day=new Date(f.transactions[0].created*1000).toISOString().slice(0,10);
  const end=new Date(`${day}T00:00:00Z`);end.setUTCDate(end.getUTCDate()+1);
  const recorded=await stripe.poll(context(),{start:day,end:end.toISOString().slice(0,10)});
  assert.equal(recorded.entries.reduce((n,e)=>n+netMinor(e),0),f.transactions[0].net);
});
test('runtime publishes vendor line allocations, partial refund and two same-secret accounts without crossing mappings; re-poll and correction replace',async t=>{
  const tr=transport(t),f=setup(t),a=f.add(),b=f.add('acct_beta');
  for(const resource of ['prod_alpha','price_beta'])await f.service.manage('map',{vendor:'stripe',source_id:a,resource,project:resource==='prod_alpha'?'alpha':'beta'});
  await f.service.manage('map',{vendor:'stripe',source_id:b,resource:'prod_alpha',project:'beta'});
  await Promise.all([f.enable(a),f.enable(b)]);
  assert.ok((await Promise.all([f.runtime.refresh(a,period),f.runtime.refresh(b,period)])).every(r=>r.complete));
  const entry=(source,external,kind='revenue')=>f.store.db.prepare('SELECT * FROM ledger_entries WHERE source_id=? AND external_id=? AND kind=?').get(source,external,kind);
  const parts=e=>f.store.db.prepare('SELECT orbit_project,amount_minor,allocation_fidelity FROM ledger_allocations WHERE entry_id=? ORDER BY orbit_project').all(e.id);
  assert.deepEqual(parts(entry(a,'txn_multi')),[{orbit_project:'alpha',amount_minor:6000,allocation_fidelity:'vendor'},{orbit_project:'beta',amount_minor:4000,allocation_fidelity:'vendor'}]);
  assert.deepEqual(parts(entry(a,'txn_multi','fee')).map(r=>r.amount_minor),[198,132]);
  assert.deepEqual(parts(entry(a,'txn_partial','refund')).map(r=>r.amount_minor),[-2500]);
  assert.equal(parts(entry(a,'txn_unmapped')).length,0);
  assert.equal(parts(entry(b,'txn_multi')).length,0,'partial account mapping cannot reuse account A price map');
  assert.equal(parts(entry(b,'txn_eur'))[0].orbit_project,'beta');
  const before=f.store.db.prepare('SELECT id,source_id,external_id,kind,amount_minor,allocation_spec FROM ledger_entries ORDER BY id').all();
  const previousRollups=f.store.rollups();await f.runtime.refresh(a,period);
  assert.deepEqual(f.store.db.prepare('SELECT id,source_id,external_id,kind,amount_minor,allocation_spec FROM ledger_entries ORDER BY id').all(),before);
  assert.deepEqual(f.store.rollups(),previousRollups);
  tr.f.transactions.find(r=>r.id==='txn_unmapped').amount=2100;tr.f.transactions.find(r=>r.id==='txn_unmapped').net=2010;
  await f.runtime.refresh(a,period);assert.equal(entry(a,'txn_unmapped').amount_minor,2100);assert.equal(entry(b,'txn_unmapped').amount_minor,2000);
  assert.ok(f.store.reconcile().every(r=>r.ok && r.drift_minor===0));
  assert.equal(f.store.reconcile().length,4,'two accounts times two currencies, daily billed scopes');
  assert.deepEqual(f.store.rollups(),f.store.statement({projection:'source'}));
  assert.ok(tr.requests.every(r=>r.key==='Bearer rk_test_replay' && ['acct_alpha','acct_beta'].includes(r.account)));
  const raw=f.store.db.prepare('SELECT payload FROM ledger_raw').all().map(r=>JSON.parse(r.payload));
  assert.ok(raw.some(r=>r.line_evidence?.length===2));assert.ok(!JSON.stringify(raw).includes('rk_test_replay'));
});
test('metadata mapping defaults off, validates registered projects, and cannot leak between sources or modes',async t=>{
  transport(t);const f=setup(t),a=f.add(),b=f.add('acct_beta');await f.enable(a);await f.enable(b);
  const projects=(source,external)=>f.store.db.prepare(`SELECT a.orbit_project FROM ledger_allocations a JOIN ledger_entries e ON e.id=a.entry_id WHERE e.source_id=? AND e.external_id=?`).all(source,external);
  assert.equal(f.store.db.prepare('SELECT metadata_opt_in FROM ledger_sources WHERE id=?').get(a).metadata_opt_in,0);
  await f.runtime.refresh(a,period);assert.deepEqual(projects(a,'txn_metadata'),[]);
  await f.service.manage('metadata-policy',{id:a,enabled:true});await f.runtime.refresh(a,period);await f.runtime.refresh(b,period);
  assert.ok(projects(a,'txn_metadata').every(p=>p.orbit_project==='alpha'));assert.equal(projects(a,'txn_metadata').length,2);
  assert.deepEqual(projects(a,'txn_invalid'),[]);assert.deepEqual(projects(b,'txn_metadata'),[]);
  await f.service.manage('metadata-policy',{id:a,enabled:false});await f.runtime.refresh(a,period);assert.deepEqual(projects(a,'txn_metadata'),[]);
  await assert.rejects(()=>f.service.manage('metadata-policy',{id:a,enabled:'true'}),/explicit/);
  assert.equal(f.add('acct_alpha','live'),'acct_alpha:live');
  assert.equal(f.store.putSource({id:'duplicate',vendor:'stripe',vendor_account:'acct_alpha',source_mode:'test',credential_ref:{vault_key:'other',scope:'read',account_id:'acct_alpha'}}),a);
  assert.throws(()=>f.store.putSource({id:a,source_mode:'live'}),/immutable/);
  const rebound=await f.service.manage('source',{vendor:'stripe',vendor_account:'acct_alpha',source_mode:'test',credential_ref:{vault_key:'rotated',scope:'read',account_id:'acct_alpha'}});
  assert.equal(rebound.id,a);assert.equal(f.store.db.prepare('SELECT enabled FROM ledger_sources WHERE id=?').get(a).enabled,0);
});
test('price mappings override product maps; unknown, ambiguous, FX and incomplete line totals stay Unallocated',async t=>{
  const tr=transport(t),c=context();
  c.projectMap.push({vendor_resource_id:stripe.stripeMapId('acct_alpha','test','price_alpha'),orbit_project:'beta',confidence:'user'});
  let result=await stripe.poll(c,window);
  assert.deepEqual(result.entries.find(e=>e.external_id==='txn_multi').allocation.projects,[{project:'beta',weight:10000}]);
  c.projectMap.push({vendor_resource_id:stripe.stripeMapId('acct_alpha','test','price_alpha'),orbit_project:'alpha',confidence:'user'});
  result=await stripe.poll(c,window);assert.equal(result.entries.find(e=>e.external_id==='txn_multi').allocation,null);
  tr.f.invoiceLines.in_multi[0].currency='eur';
  result=await stripe.poll(context(),window);assert.equal(result.entries.find(e=>e.external_id==='txn_multi').allocation,null);
  tr.f.invoiceLines.in_multi[0].currency='usd';tr.f.invoiceLines.in_multi[0].amount=5999;
  result=await stripe.poll(context(),window);assert.equal(result.entries.find(e=>e.external_id==='txn_multi').allocation,null);
  assert.throws(()=>splitAllocation(100,{basis:'vendor',projects:['alpha','beta']}),/line amounts/);
  assert.deepEqual(splitAllocation(101,{basis:'vendor',projects:[{project:'alpha',weight:2},{project:'beta',weight:1}]}).rows.map(r=>r.amount_minor),[67,34]);
});
test('payment variants, standalone fees and pending money retain signed net without inventing revenue',async t=>{
  const tr=transport(t),base=tr.f.transactions[0];
  tr.f.transactions=[{...base,id:'txn_payment',type:'payment',reporting_category:'charge',source:null,status:'pending'},
    {...base,id:'txn_payment_refund',type:'payment_refund',reporting_category:'refund',source:null,amount:-500,fee:-10,net:-490},
    {...base,id:'txn_fee',type:'stripe_fee',reporting_category:'fee',source:null,amount:-70,fee:0,net:-70},
    {...base,id:'txn_fee_credit',type:'stripe_fee',reporting_category:'fee',source:null,amount:10,fee:0,net:10},
    {...base,id:'txn_payment_reversal',type:'payment_reversal',reporting_category:'charge',source:null,amount:-100,fee:0,net:-100}];
  const {entries}=await stripe.poll(context(),window);
  assert.equal(entries.filter(e=>e.kind==='revenue').length,1);
  assert.equal(entries.find(e=>e.kind==='revenue').finality,'provisional');
  for(const bt of tr.f.transactions)assert.equal(entries.filter(e=>e.external_id===bt.id).reduce((n,e)=>n+netMinor(e),0),bt.net);
});
test('Test separates connection, product discovery and denied billing, and refuses account/key/mode mismatches',async t=>{
  const tr=transport(t);assert.equal((await stripe.test(context())).billing.available,true);
  tr.state.fail=u=>u.pathname==='/v1/balance_transactions';let result=await stripe.test(context());
  assert.equal(result.connection.valid,true);assert.equal(result.resources.discovered.length,5);assert.equal(result.billing.available,false);
  tr.state.fail=u=>u.pathname==='/v1/products';result=await stripe.test(context());
  assert.deepEqual(result.resources.discovered,[]);assert.equal(result.billing.available,true);
  await assert.rejects(()=>stripe.poll(context({mode:'live'}),window),/key mode/);
  tr.state.account='acct_wrong';await assert.rejects(()=>stripe.test(context()),/account/);
  tr.state.account=null;tr.state.mode=true;await assert.rejects(()=>stripe.test(context()),/mode/);
  await assert.rejects(()=>stripe.poll('rk_test_replay',window),/injected/);
});
test('balance, product and nested line page failures retain the exact previous snapshot',async t=>{
  const tr=transport(t),f=setup(t,{backoffMs:0}),a=f.add();await f.enable(a);await f.runtime.refresh(a,period);
  const before=f.store.entries(),rollups=f.store.rollups(),raw=f.store.db.prepare('SELECT * FROM ledger_raw').all();
  for(const path of ['/v1/balance_transactions','/v1/products','/v1/invoices/in_multi/lines','/v1/checkout/sessions/cs_checkout/line_items']) {
    tr.state.fail=u=>u.pathname===path && u.searchParams.has('starting_after');
    assert.equal((await f.runtime.refresh(a,period)).complete,false,path);
    assert.deepEqual(f.store.entries(),before);assert.deepEqual(f.store.rollups(),rollups);assert.deepEqual(f.store.db.prepare('SELECT * FROM ledger_raw').all(),raw);
  }
});
test('malformed pages, duplicate ids, unknown types, unsafe money and net drift discard the import',async t=>{
  const tr=transport(t);
  for(const transform of [
    (v,u)=>u.pathname==='/v1/balance_transactions'?{...v,has_more:true,data:[]}:v,
    (v,u)=>u.pathname==='/v1/balance_transactions'?{...v,data:[{...v.data[0],type:'future_type'}]}:v,
    (v,u)=>u.pathname==='/v1/balance_transactions'?{...v,data:[{...v.data[0],amount:Number.MAX_SAFE_INTEGER+1}]}:v,
    (v,u)=>u.pathname==='/v1/balance_transactions'?{...v,data:[{...v.data[0],net:1}]}:v,
    (v,u)=>u.pathname==='/v1/balance_transactions' && u.searchParams.has('starting_after')?{...v,data:[tr.f.transactions[0]]}:v,
  ]) {tr.state.transform=transform;await assert.rejects(()=>stripe.poll(context(),window));}
});
test('v2 migration preserves existing entries, raw, allocations, subscriptions and self references',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'stripe-v2-')),path=join(dir,'ledger.db'),db=getDatabase(path,{queueHistory:false});
  let store;t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});
  const code=readFileSync(new URL('../src/ledger/schema.js',import.meta.url),'utf8').replace("if (db.pragma('user_version', { simple: true }) === 2) {",'if (false) {').replace("'./source-identity.js'",JSON.stringify(new URL('../src/ledger/source-identity.js',import.meta.url).href));
  const {migrateLedger}=await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);migrateLedger(db);
  assert.equal(db.pragma('user_version',{simple:true}),2);
  db.exec(`INSERT INTO ledger_sources(id,vendor,vendor_account) VALUES('old','stripe','acct_alpha');
    INSERT INTO ledger_raw VALUES(1,'old','{}','2026-01-01','2027-02-01');
    INSERT INTO ledger_entries(id,source_id,vendor,vendor_account,external_id,kind,period_start,period_end,amount_minor,currency,basis,amount_fidelity,amount_field,finality,import_period,raw_ref)
    VALUES(1,'old','stripe','acct_alpha','old-charge','charge','2026-01-01','2026-02-01',100,'USD','billed','invoice','amount','final','2026-01',1);
    INSERT INTO ledger_allocations VALUES(1,1,'alpha',100,'vendor',NULL,NULL,NULL,0);
    INSERT INTO ledger_subscriptions VALUES('sub','stripe','acct_alpha',100,'USD','2026-01-01','monthly','alpha','subscription',NULL);
    INSERT INTO ledger_subscription_occurrences VALUES('sub','2026-01-01','2026-02-01',1,1);`);
  db.close();store=openLedger(path);
  assert.equal(store.db.prepare('SELECT raw_ref FROM ledger_entries WHERE id=1').get().raw_ref,1);
  assert.equal(store.db.prepare('SELECT entry_id FROM ledger_allocations').get().entry_id,1);
  assert.equal(store.db.prepare('SELECT superseded_by FROM ledger_subscription_occurrences').get().superseded_by,1);
  assert.deepEqual(store.db.pragma('foreign_key_check'),[]);assert.ok(store.reconcile().every(r=>r.ok));
});
test('Connections and Guide share restricted-key setup, explicit mode, source metadata control and escaped copy in both theme containers',()=>{
  const vendors=getLedgerVendors().map(v=>({...v,pollerInstalled:v.id==='stripe'})),vendor=vendors.find(v=>v.id==='stripe');
  const data={vendors,sources:[{id:'s',vendor:'stripe',vendor_account:'acct_alpha',source_mode:'test',metadata_opt_in:0}],projects:['alpha']};
  for(const theme of ['light','dark']) {
    const dom=new JSDOM(`<main data-theme="${theme}" class="ledger-shell">${renderConnections(data)}${renderLedgerGuide(vendor)}</main>`);
    const doc=dom.window.document;assert.equal(doc.querySelector('[data-ledger-connection="s"] [name=source_mode]').value,'test');
    assert.match(doc.body.textContent,/read only/);assert.match(doc.body.textContent,/No write permissions/);
    assert.equal(doc.querySelector('[data-ledger-metadata]').textContent,'Enable product metadata mapping for this source');
    assert.equal(doc.querySelectorAll('input[type=checkbox]:checked').length,0);
    assert.ok(doc.body.textContent.includes(vendor.setupNote));dom.window.close();
  }
  assert.doesNotMatch(renderLedgerGuide({...vendor,setupNote:'<script>bad</script>'}),/<script>/);
});

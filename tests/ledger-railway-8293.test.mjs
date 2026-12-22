import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as railway from '../src/ledger/pollers/railway.js';
import { openLedger } from '../src/ledger/store.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { createLedgerService } from '../src/ledger/service.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { renderVendors,renderConnections,renderLedgerGuide } from '../src/modules/ledger-mode.js';

const shapes=railway.fixture(),window={start:'2026-11-01',end:'2026-12-01'},token='offline-railway-secret';
function setup(t,estimated=false) {
  const original=globalThis.fetch,calls=[],state={estimated,empty:false,auth:false,failPage:false,badUsage:false,schema:null};
  globalThis.fetch=async(url,options)=>{
    assert.equal(url,'https://backboard.railway.app/graphql/v2');
    assert.equal(options.headers.Authorization,`Bearer ${token}`);
    const body=JSON.parse(options.body);calls.push(body);
    assert.ok(body.query.includes('LedgerRailwaySchema') || body.variables.workspaceId);
    if(state.auth)return new Response('{}',{status:403});
    let data;
    if(body.query.includes('LedgerRailwaySchema'))data=state.schema || (state.estimated?shapes.estimatedSchema:shapes.meteredSchema);
    else if(body.query.includes('LedgerRailwayProjects')) {
      if(body.variables.after && state.failPage)return new Response('{}',{status:500});
      data=shapes.projects[body.variables.after?1:0];
    } else if(body.query.includes('LedgerRailwayUsage')) {
      data=state.data || (state.badUsage?{usage:null}:state.empty?{[state.estimated?'estimatedUsage':'usage']:[]}:state.estimated?shapes.estimated:shapes.metered);
    } else assert.fail('Unexpected request');
    return new Response(JSON.stringify({data}));
  };
  const dir=mkdtempSync(join(tmpdir(),'railway-ledger-')),path=join(dir,'ledger.db'),open=()=>openLedger(path),store=open();
  t.after(()=>{globalThis.fetch=original;store.close();rmSync(dir,{recursive:true,force:true});});
  const contexts=[],adapter={...railway,test:c=>{contexts.push(c);return railway.test(c);},poll:(c,w)=>{contexts.push(c);return railway.poll(c,w);}};
  const runtime=createLedgerRuntime({open,isPrimary:()=>true,resolveCredential:()=>token,pollers:{railway:adapter},projectSettings:()=>({alpha:{railwayProjectId:'project-a'}})});
  const service=createLedgerService({open,runtime,projects:()=>['alpha']});
  function source(id) {
    store.putSource({id,vendor:'railway',vendor_account:id,enabled:0,credential_ref:{vault_key:'same-key',scope:'workspace:billing:read',account_id:id}});
  }
  source('workspace-a');
  return {state,calls,contexts,store,runtime,service,source};
}
for(const estimated of [false,true])test(`${estimated?'estimated-dollar':'metered-measurement'}: persisted capability, card, evidence, project mapping and unchanged re-poll`,async t=>{
  const f=setup(t,estimated),result=await f.runtime.test('workspace-a');
  assert.equal(f.calls.filter(c=>c.query.includes('LedgerRailwaySchema')).length,1);
  assert.equal(result.connection.valid,true);assert.equal(result.resources.discovered.length,2);assert.equal(result.billing.available,true);
  assert.equal(result.billing.path,estimated?'estimated-dollar':'metered-measurement');
  assert.equal(result.billing.rate_version,estimated?'vendor-estimate-no-rate':'railway-cli-2026-10-18-v1');
  const source=f.store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get('workspace-a');
  assert.deepEqual(JSON.parse(source.test_result),result);
  const view=f.service.summary({month:'2026-11'});
  for(const theme of ['light','dark']) {
    const doc=new JSDOM(`<main class="${theme}">${renderVendors(view)}</main>`).window.document;
    for(const copy of [result.billing.path,result.billing.rate_version,railway.provenance,result.billing.amount_field,'unknown'])assert.ok(doc.body.textContent.includes(copy),copy);
  }
  f.store.putSource({id:'workspace-a',enabled:1});
  assert.equal((await f.runtime.refresh('workspace-a','2026-11')).complete,true);
  const entries=f.store.entries();assert.equal(entries.length,estimated?1:2);
  assert.ok(entries.every(e=>e.amount_fidelity===(estimated?'estimated':'metered') && e.finality==='unknown'));
  assert.deepEqual(entries.map(e=>e.amount_minor).sort((a,b)=>a-b),estimated?[1235]:[13,2000]);
  if(estimated)assert.ok(entries.every(e=>e.rate_version===null && e.quantity===null));
  else {
    assert.ok(entries.every(e=>e.quantity!==null && e.unit && e.rate_version===result.billing.rate_version));
    const raw=f.store.db.prepare('SELECT payload FROM ledger_raw').all().map(r=>JSON.parse(r.payload));
    assert.ok(raw.every(r=>r.rate_effective_date==='2026-10-18'));
    assert.deepEqual(new Set(entries.map(e=>e.unit)),new Set(['vCPU-minute','GB']));
  }
  const allocations=f.store.db.prepare('SELECT * FROM ledger_allocations').all();
  assert.ok(allocations.some(a=>a.orbit_project==='alpha' && a.allocation_fidelity==='vendor'));
  if(!estimated)assert.ok(f.store.statement({projection:'source'}).some(a=>a.orbit_project==='Unallocated'));
  assert.ok(f.store.reconcile().every(r=>r.ok));
  await f.runtime.refresh('workspace-a','2026-11');
  const stable=rows=>rows.map(({import_run_id,...row})=>row);
  assert.deepEqual(stable(f.store.entries()),stable(entries));
  assert.ok(!JSON.stringify(f.service.summary({month:'2026-11'})).includes(token));
});

test('page failure retains prior snapshot; malformed usage also fails closed',async t=>{
  const f=setup(t);await f.runtime.test('workspace-a');f.store.putSource({id:'workspace-a',enabled:1});
  await f.runtime.refresh('workspace-a','2026-11');const entries=f.store.entries(),raw=f.store.db.prepare('SELECT * FROM ledger_raw').all();
  const allocations=f.store.db.prepare('SELECT * FROM ledger_allocations').all(),rollups=f.store.rollups();
  // Discovery is part of each import so every project page must succeed.
  f.state.badUsage=true;assert.equal((await f.runtime.refresh('workspace-a','2026-11')).complete,false);
  assert.deepEqual(f.store.entries(),entries);assert.deepEqual(f.store.db.prepare('SELECT * FROM ledger_raw').all(),raw);
  f.state.badUsage=false;f.state.failPage=true;
  f.store.db.prepare('DELETE FROM ledger_vendor_backoff').run();
  assert.equal((await f.runtime.refresh('workspace-a','2026-11')).complete,false);
  assert.deepEqual(f.store.entries(),entries);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM ledger_raw').all(),raw);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM ledger_allocations').all(),allocations);
  assert.deepEqual(f.store.rollups(),rollups);
});

test('empty connected usage differs from failed authorization and unsupported schema',async t=>{
  const f=setup(t);f.state.empty=true;
  const empty=await f.runtime.test('workspace-a');assert.equal(empty.billing.available,true);assert.match(empty.billing.status,/nothing billed/);
  f.store.putSource({id:'workspace-a',enabled:1});assert.equal((await f.runtime.refresh('workspace-a','2026-11')).count,0);
  f.state.auth=true;await assert.rejects(f.runtime.test('workspace-a'),/authorization/);
  const failed=f.service.summary({month:'2026-11'});
  assert.equal(failed.sources[0].connection_ok,0);assert.equal(failed.sources[0].billing_ok,0);assert.equal(failed.sources[0].test_result,null);
  assert.match(renderConnections(failed),/authorization/);
  f.state.auth=false;f.state.schema={__schema:{queryType:{name:'Query'},types:[]}};
  const unsupported=await f.runtime.test('workspace-a');assert.equal(unsupported.connection.valid,true);assert.equal(unsupported.billing.available,false);
});

test('two workspace sources share a token with distinct immutable envelopes and isolated usage',async t=>{
  const f=setup(t);f.source('workspace-b');
  for(const id of ['workspace-a','workspace-b']) {
    await f.runtime.test(id);f.store.putSource({id,enabled:1});await f.runtime.refresh(id,'2026-11');
  }
  for(const c of f.contexts) {assert.ok(Object.isFrozen(c));assert.ok(Object.isFrozen(c.projectMap));assert.equal(c.token,token);assert.equal(c.source_id,c.account_id);}
  assert.equal(new Set(f.contexts.map(c=>c.account_id)).size,2);
  assert.ok(f.store.entries().every(e=>JSON.parse(e.external_id)[0]===e.vendor_account));
  assert.deepEqual(new Set(f.store.entries().map(e=>e.vendor_account)),new Set(['workspace-a','workspace-b']));
  assert.deepEqual(new Set(f.calls.filter(c=>c.query.includes('LedgerRailwayUsage')).map(c=>c.variables.workspaceId)),new Set(['workspace-a','workspace-b']));
});

test('rates are dated; historical/unknown measurements refused; estimate without USD evidence never chosen',async t=>{
  const table=JSON.parse(readFileSync(new URL('../src/ledger/rates/railway.json',import.meta.url)));
  assert.ok(Object.values(table.rates).every(r=>r.effective_date && r.version===table.version));
  const f=setup(t);const c={token,account_id:'workspace-a'};
  await assert.rejects(railway.poll(c,{start:'2026-09-01',end:'2026-10-01'}),/dated Railway rate/);
  f.state.data={usage:[{measurement:'UNKNOWN',value:1}]};
  await assert.rejects(railway.poll(c,window),/dated Railway rate/);
  f.state.data=null;
  f.state.schema=structuredClone(shapes.estimatedSchema);
  f.state.schema.__schema.types.find(t=>t.name==='EstimatedUsage').fields.find(f=>f.name==='estimatedDollars').description='Estimated measurement';
  assert.equal((await railway.test(c)).billing.path,'metered-measurement');
  f.state.schema.__schema.types.find(t=>t.name==='Query').fields.find(f=>f.name==='usage').type={kind:'OBJECT',name:'UsageConnection'};
  assert.equal((await railway.test(c)).billing.available,false);
  const vendor=getLedgerVendors().find(v=>v.id==='railway');assert.deepEqual(vendor.metrics,{});
  const guide=new JSDOM(renderLedgerGuide(vendor)).window.document.body.textContent;
  assert.ok(guide.includes(vendor.minimumScope));assert.ok(guide.includes(railway.provenance));
  assert.ok(readFileSync(new URL('../tests/fixtures/ledger/railway.jsonc',import.meta.url),'utf8').split('\n')[0].includes(railway.provenance));
});

test('a schema-described finalized marker is retained without changing amount fidelity',async t=>{
  const f=setup(t);f.state.schema=structuredClone(shapes.meteredSchema);
  f.state.schema.__schema.types.find(t=>t.name==='Usage').fields.push({name:'finalized',description:'Whether usage is final.',type:{kind:'SCALAR',name:'Boolean'}});
  f.state.data=structuredClone(shapes.metered);
  f.state.data.usage.forEach((r,i)=>{r.finalized=i===0;});
  assert.equal((await f.runtime.test('workspace-a')).billing.finality_marker,'finalized');
  f.store.putSource({id:'workspace-a',enabled:1});await f.runtime.refresh('workspace-a','2026-11');
  assert.deepEqual(new Set(f.store.entries().map(e=>e.finality)),new Set(['final','provisional']));
  assert.ok(f.store.entries().every(e=>e.amount_fidelity==='metered'));
});

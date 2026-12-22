import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as neon from '../src/ledger/pollers/neon.js';
import { openLedger } from '../src/ledger/store.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { renderConnections,renderLedgerGuide } from '../src/modules/ledger-mode.js';

const recorded=neon.fixture(),window={start:'2026-10-01',end:'2026-11-01'};
const credential={token:'offline-neon-token',account_id:'fixture-org',scope:'organization:read'};
function mock(t) {
  const original=globalThis.fetch,calls=[];
  const state={org:structuredClone(recorded.organization),pages:structuredClone(recorded.v2),projects:structuredClone(recorded.projects),v2status:200,failPage:0};
  globalThis.fetch=async(input,options)=>{
    const url=new URL(input);calls.push(url);
    assert.equal(url.origin,'https://console.neon.tech');assert.equal(options.headers.Authorization,`Bearer ${credential.token}`);
    assert.equal(options.redirect,'error');
    const respond=(data,status=200)=>new Response(JSON.stringify(data),{status});
    if(url.pathname.startsWith('/api/v2/organizations/'))return respond({...state.org,id:url.pathname.split('/').at(-1)});
    assert.equal(url.searchParams.get('org_id'),credential.account_id);
    if(url.pathname==='/api/v2/projects')return respond(state.projects);
    assert.equal(url.searchParams.get('granularity'),'daily');assert.ok(url.searchParams.get('from'));assert.ok(url.searchParams.get('to'));
    if(url.pathname==='/api/v2/consumption_history/v2/projects') {
      assert.match(url.searchParams.get('metrics'),/snapshot_storage_bytes_month/);
      const page=url.searchParams.has('cursor')?1:0;
      return respond(state.pages[page],page&&state.failPage?state.failPage:state.v2status);
    }
    if(url.pathname==='/api/v2/consumption_history/projects')return respond(recorded.v1);
    assert.fail(`Unexpected Neon request ${url.pathname}`);
  };
  t.after(()=>{globalThis.fetch=original;});return {state,calls};
}
function setup(t) {
  const network=mock(t),dir=mkdtempSync(join(tmpdir(),'ledger-neon-')),path=join(dir,'ledger.db'),store=openLedger(path),id='neon:fixture-org';
  store.putSource({id,vendor:'neon',vendor_account:credential.account_id,enabled:0,
    credential_ref:{vault_key:'offline-key',account_id:credential.account_id,scope:credential.scope}});
  const runtime=createLedgerRuntime({open:()=>openLedger(path),isPrimary:()=>true,resolveCredential:()=>credential.token,
    projectSettings:()=>({appA:{neonProjectName:'alpha'},appB:{neonProjectName:'beta'}})});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {...network,store,runtime,id};
}
test('v2 two pages: dated pricing, units, allowances, vendor attribution, exact scoped reconciliation and unchanged re-poll',async t=>{
  const f=setup(t),capability=await f.runtime.test(f.id);
  assert.equal(capability.connection.valid,true);assert.equal(capability.resources.discovered.length,2);
  assert.equal(capability.billing.available,true);assert.match(capability.billing.status,/launch: v2 metered/);
  f.store.putSource({id:f.id,enabled:1});assert.deepEqual(await f.runtime.refresh(f.id,'2026-10'),{complete:true,count:9});
  const entries=f.store.entries();assert.ok(entries.every(e=>e.amount_fidelity==='metered' && e.quantity!==null && e.unit));
  assert.ok(entries.every(e=>e.rate_version==='neon-launch-2026-10-17-v1'));
  assert.deepEqual(entries.map(e=>e.amount_minor).sort((a,b)=>a-b),[0,9,10,15,20,35,35,106,212]);
  const allocations=f.store.db.prepare('SELECT * FROM ledger_allocations').all();assert.equal(allocations.length,9);
  assert.ok(allocations.every(a=>a.allocation_fidelity==='vendor'));
  assert.deepEqual(new Set(allocations.map(a=>a.orbit_project)),new Set(['appA','appB']));
  const raw=f.store.db.prepare('SELECT payload FROM ledger_raw').all().map(r=>JSON.parse(r.payload));
  assert.ok(raw.every(r=>r.rate_effective_date==='2026-10-17' && r.period_plan==='launch' && r.endpoint_version==='v2'));
  assert.equal(raw.find(r=>r.amount_field==='public_network_transfer_bytes').billable_quantity,1000000000);
  assert.equal(raw.find(r=>r.amount_field==='extra_branches_month').billable_quantity,72);
  assert.ok(!JSON.stringify(raw).includes(credential.token));
  assert.ok(f.store.reconcile().every(s=>s.ok && s.drift_minor===0 && s.vendor_account==='fixture-org' && s.currency==='USD' && s.basis==='billed'));
  assert.deepEqual(f.store.rollups(),f.store.statement({projection:'source'}));
  await f.runtime.refresh(f.id,'2026-10');assert.deepEqual(f.store.entries().map(e=>[e.id,e.external_id,e.amount_minor]),entries.map(e=>[e.id,e.external_id,e.amount_minor]));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_raw').get().n,9);
  assert.ok(f.calls.some(u=>u.searchParams.get('cursor')==='fixture-alpha'));
});
test('legacy v1 is directly probed after plan refusal and retains the metrics-do-not-match-invoices note',async t=>{
  const f=setup(t);f.state.org.plan='scale';f.state.v2status=403;
  assert.match((await f.runtime.test(f.id)).billing.status,/scale: v1 metered/);
  f.store.putSource({id:f.id,enabled:1});assert.equal((await f.runtime.refresh(f.id,'2026-10')).complete,true);
  assert.deepEqual(f.store.entries().map(e=>e.amount_minor).sort((a,b)=>a-b),[35,222]);
  assert.ok(f.store.entries().every(e=>e.amount_fidelity==='metered' && e.rate_version.includes('legacy')));
  const raw=f.store.db.prepare('SELECT payload FROM ledger_raw').all().map(r=>JSON.parse(r.payload));
  assert.ok(raw.every(r=>/Legacy metrics do not match invoices/.test(r.pricing_note) && r.endpoint_version==='v1'));
  assert.ok(f.store.reconcile().every(s=>s.ok));
});
test('free plan remains connected, discovers projects and disables billing without connection error',async t=>{
  const f=setup(t);f.state.org=structuredClone(recorded.freeOrganization);
  const result=await f.runtime.test(f.id);assert.equal(result.connection.valid,true);assert.equal(result.resources.discovered.length,2);
  assert.equal(result.billing.available,false);assert.match(result.billing.status,/billing amounts unavailable.*free plan/);
  const source=f.store.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(f.id);
  assert.equal(source.connection_ok,1);assert.equal(source.resources_ok,1);assert.equal(source.billing_ok,0);assert.equal(source.last_error,null);
  assert.ok(!f.calls.some(u=>u.pathname.includes('consumption_history')));
  await assert.rejects(()=>f.runtime.refresh(f.id,'2026-10'),/Test billing access/);
});
for(const status of [403,404,500])test(`page two HTTP ${status} discards window and preserves prior snapshot without legacy fallback`,async t=>{
  const f=setup(t);await f.runtime.test(f.id);f.store.putSource({id:f.id,enabled:1});await f.runtime.refresh(f.id,'2026-10');
  const snapshot=()=>['ledger_entries','ledger_allocations','ledger_raw','ledger_daily_rollup'].map(table=>f.store.db.prepare(`SELECT * FROM ${table}`).all());
  const before=snapshot();f.state.failPage=status;
  assert.equal((await f.runtime.refresh(f.id,'2026-10')).complete,false);assert.deepEqual(snapshot(),before);
  assert.equal(f.store.db.prepare('SELECT status FROM ledger_coverage').get().status,'partial');
  assert.ok(!f.calls.some(u=>u.pathname==='/api/v2/consumption_history/projects'));
});
test('plan-specific rates use response periods, unsupported dates/plans and malformed quantities fail closed',async t=>{
  const f=mock(t);
  for(const page of f.state.pages)for(const p of page.projects)for(const period of p.periods)period.period_plan='scale';
  const result=await neon.poll(credential,window);
  assert.equal(result.entries[0].amount_minor,222);assert.match(result.entries[0].rate_version,/scale/);
  const period=f.state.pages[0].projects[0].periods[0],bucket=period.consumption[0];
  bucket.metrics[0].value=-1;await assert.rejects(()=>neon.poll(credential,window),/quantity/);bucket.metrics[0].value=36000;
  period.period_plan='custom-enterprise';await assert.rejects(()=>neon.poll(credential,window),/dated Neon rate/);period.period_plan='launch';
  bucket.timeframe_start='2026-10-16T00:00:00Z';await assert.rejects(()=>neon.poll(credential,window),/dated Neon rate/);
  const rates=JSON.parse(readFileSync(new URL('../src/ledger/rates/neon.json',import.meta.url),'utf8'));
  assert.ok(rates.rates.every(r=>r.version && /^\d{4}-\d{2}-\d{2}$/.test(r.effective_date)));
});
test('repeated cursor, duplicate metrics, unknown project and HTTP authorization do not publish zero',async t=>{
  const f=mock(t);f.state.pages[1].pagination.cursor='fixture-alpha';
  await assert.rejects(()=>neon.poll(credential,window),/Repeated/);f.state.pages[1].pagination={};
  const bucket=f.state.pages[0].projects[0].periods[0].consumption[0];bucket.metrics.push(bucket.metrics[0]);
  await assert.rejects(()=>neon.poll(credential,window),/Duplicate/);bucket.metrics.pop();
  f.state.pages[0].projects[0].project_id='outside-org';await assert.rejects(()=>neon.poll(credential,window),/Unknown/);
  f.state.v2status=401;await assert.rejects(()=>neon.test(credential),e=>e.code==='http_401');
  await assert.rejects(()=>neon.poll({...credential,org_id:'other-org'},window),/organization id/);
});
test('manifest and generated Guide explain free/legacy/metered states in light and dark themes',()=>{
  const vendors=getLedgerVendors(),vendor=vendors.find(v=>v.id==='neon');assert.equal(vendor.billingImportAvailable,true);
  for(const theme of ['light','dark']) {
    const dom=new JSDOM(`<html data-theme="${theme}"><body>${renderConnections({vendors,sources:[]})}${renderLedgerGuide(vendor)}</body></html>`);
    assert.match(dom.window.document.body.textContent,/Free plans stay connected/);
    assert.match(dom.window.document.body.textContent,/Legacy metrics do not match invoices/);
    assert.match(dom.window.document.body.textContent,/metered, never invoice-confirmed/);dom.window.close();
  }
});

test('same token across two orgs keeps source identity and org-qualified mapping separate',async t=>{
  const original=globalThis.fetch,seen=[];
  globalThis.fetch=async(input,options)=>{
    const u=new URL(input),org=u.pathname.includes('/organizations/')?u.pathname.split('/').at(-1):u.searchParams.get('org_id');
    assert.ok(['first-org','second-org'].includes(org));assert.equal(options.headers.Authorization,`Bearer ${credential.token}`);
    let data;
    if(u.pathname.includes('/organizations/'))data={id:org,plan:'launch'};
    else if(u.pathname==='/api/v2/projects')data={projects:recorded.projects.projects.map(p=>({...p,org_id:org})),pagination:{}};
    else {seen.push(org);data=recorded.v2[u.searchParams.has('cursor')?1:0];}
    return new Response(JSON.stringify(data));
  };
  const dir=mkdtempSync(join(tmpdir(),'ledger-neon-orgs-')),path=join(dir,'ledger.db'),store=openLedger(path);
  t.after(()=>{globalThis.fetch=original;store.close();rmSync(dir,{recursive:true,force:true});});
  const runtime=createLedgerRuntime({open:()=>openLedger(path),isPrimary:()=>true,resolveCredential:()=>credential.token,
    projectSettings:()=>({one:{neonProjectName:'alpha',neonOrgId:'first-org'},two:{neonProjectName:'alpha',neonOrgId:'second-org'}})});
  for(const org of ['first-org','second-org']) {
    store.putSource({id:org,vendor:'neon',vendor_account:org,enabled:0,credential_ref:{vault_key:'same-key',scope:credential.scope,account_id:org}});
    assert.equal((await runtime.test(org)).billing.available,true);store.putSource({id:org,enabled:1});
    assert.equal((await runtime.refresh(org,'2026-10')).complete,true);
  }
  assert.deepEqual(new Set(seen),new Set(['first-org','second-org']));
  const mappings=store.db.prepare("SELECT * FROM ledger_project_map WHERE vendor_resource_id LIKE '%/fixture-alpha' ORDER BY orbit_project").all();
  assert.deepEqual(mappings.map(m=>[m.vendor_resource_id,m.orbit_project]),[['first-org/fixture-alpha','one'],['second-org/fixture-alpha','two']]);
  assert.deepEqual(new Set(store.reconcile().map(s=>s.vendor_account)),new Set(['first-org','second-org']));
  assert.ok(store.reconcile().every(s=>s.ok && s.drift_minor===0));
  assert.ok(store.statement({projection:'source'}).some(r=>r.orbit_project==='Unallocated'));
});

test('corrections retain identity, ambiguous names stay Unallocated, stale connection errors clear on free-plan Test',async t=>{
  const f=setup(t);f.state.projects.projects[1].name='alpha';
  await f.runtime.test(f.id);f.store.putSource({id:f.id,enabled:1});await f.runtime.refresh(f.id,'2026-10');
  assert.ok(f.store.statement({projection:'source'}).every(r=>r.orbit_project==='Unallocated'));
  const before=f.store.entries();f.state.pages[0].projects[0].periods[0].consumption[0].metrics[0].value=72000;
  await f.runtime.refresh(f.id,'2026-10');const after=f.store.entries();
  assert.deepEqual(after.map(e=>e.id),before.map(e=>e.id));assert.equal(after[0].amount_minor,212);assert.ok(f.store.reconcile().every(s=>s.ok));
  f.state.failPage=500;await f.runtime.refresh(f.id,'2026-10');
  assert.ok(f.store.db.prepare('SELECT last_error FROM ledger_sources').get().last_error);
  f.state.org.plan='free';await f.runtime.test(f.id);
  assert.equal(f.store.db.prepare('SELECT last_error FROM ledger_sources').get().last_error,null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as github from '../src/ledger/pollers/github.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { openLedger } from '../src/ledger/store.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { renderConnections,renderLedgerGuide } from '../src/modules/ledger-mode.js';
import { JSDOM } from 'jsdom';

const fixtures=github.fixture(),window={start:'2026-01-01',end:'2026-02-01'};
const credential=kind=>({token:'offline-classic-token',account_id:fixtures[kind].account.login,account_kind:kind==='personal'?'personal':'organization',scope:'billing:read'});
function server(t,kind='personal') {
  const original=globalThis.fetch,calls=[];
  const state={report:structuredClone(fixtures[kind].report),reportStatus:200,legacy:false,secondPage:false,failPage:0,tokenStatus:200,token:credential(kind).token,authenticatedLogin:null};
  globalThis.fetch=async(input,options)=>{
    const url=new URL(input),path=url.pathname;calls.push(url);
    assert.equal(url.origin,'https://api.github.com');assert.equal(options.headers.Authorization,`Bearer ${state.token}`);
    const respond=(data,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers});
    if(path==='/user')return respond({login:state.authenticatedLogin || (kind==='personal'?fixtures[kind].account.login:'fixture-owner')},state.tokenStatus);
    if(path===`/users/${fixtures[kind].account.login}`)return respond(fixtures[kind].account);
    if(path.endsWith('/repos'))return respond(state.report.usageItems.map((r,i)=>({id:i,full_name:r.repositoryName})));
    if(path.endsWith('/usage')) {
      if(state.reportStatus!==200)return respond({},state.reportStatus);
      if(url.searchParams.has('page'))return respond({...state.report,usageItems:state.report.usageItems.slice(1)},state.failPage || 200);
      return respond(state.secondPage?{...state.report,usageItems:state.report.usageItems.slice(0,1)}:state.report,200,
        state.secondPage?{link:`<${url.href}${url.search?'&':'?'}page=2>; rel="next"`}:{});
    }
    const product=path.split('/').at(-1);
    if(['actions','packages','shared-storage'].includes(product))return respond(fixtures.legacy[product],state.legacy?200:404);
    assert.fail(`Unexpected request ${path}`);
  };
  t.after(()=>{globalThis.fetch=original;});return {state,calls};
}
function runtime(t,kind='personal') {
  const mock=server(t,kind),dir=mkdtempSync(join(tmpdir(),'ledger-github-')),path=join(dir,'ledger.db'),store=openLedger(path);
  const c=credential(kind),id=`github:${kind}`;
  store.putSource({id,vendor:'github',vendor_account:c.account_id,credential_ref:{vault_key:'fixture-key',scope:c.scope,account_id:c.account_id,account_kind:c.account_kind},enabled:0});
  const runtime=createLedgerRuntime({open:()=>openLedger(path),isPrimary:()=>true,resolveCredential:()=>c.token,
    projectSettings:()=>({alpha:{repo:`${c.account_id}/alpha`},beta:{githubRepo:`${c.account_id}/beta`}})});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {...mock,store,runtime,id,c};
}
for(const kind of ['personal','organization'])test(`${kind}: scoped report, net invoices, repository mapping, raw evidence, exact reconciliation and unchanged re-poll`,async t=>{
  const f=runtime(t,kind);f.state.secondPage=true;
  assert.equal((await f.runtime.test(f.id)).billing.status,'report');f.store.putSource({id:f.id,enabled:1});
  assert.deepEqual(await f.runtime.refresh(f.id,'2026-01'),{complete:true,count:2});
  const entries=f.store.entries(),expected=kind==='personal'?[60,75]:[70,60];
  assert.deepEqual(entries.map(e=>e.amount_minor).sort((a,b)=>a-b),expected.sort((a,b)=>a-b));
  assert.ok(entries.every(e=>e.amount_fidelity==='invoice' && e.quantity!==null));
  const allocations=f.store.db.prepare('SELECT * FROM ledger_allocations ORDER BY orbit_project').all();
  assert.deepEqual(allocations.map(a=>a.orbit_project),['alpha','beta']);assert.ok(allocations.every(a=>a.allocation_fidelity==='vendor'));
  const raw=f.store.db.prepare('SELECT payload FROM ledger_raw').all().map(r=>JSON.parse(r.payload));
  assert.ok(raw.every(r=>r.grossAmount && r.discountAmount && r.netAmount && r.quantity && r.sku));
  assert.ok(!JSON.stringify(raw).includes('offline-classic-token'));
  const scopes=f.store.reconcile();assert.equal(scopes.length,2);assert.ok(scopes.every(s=>s.ok && s.drift_minor===0));
  assert.ok(scopes.every(s=>s.vendor_account===f.c.account_id && s.currency===(kind==='personal'?'USD':'EUR') && s.basis==='billed'));
  assert.deepEqual(f.store.rollups(),f.store.statement({projection:'source'}));
  await f.runtime.refresh(f.id,'2026-01');
  assert.deepEqual(f.store.entries().map(e=>[e.id,e.external_id,e.amount_minor]),entries.map(e=>[e.id,e.external_id,e.amount_minor]));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_raw').get().n,2);
  assert.ok(f.calls.some(url=>url.pathname===`/${kind==='personal'?'users':'organizations'}/${f.c.account_id}/settings/billing/usage` && url.searchParams.get('month')==='1'));
});
test('legacy-only: direct probes, dated metered rate and quantities; historical counters cannot replace prior data',async t=>{
  const f=runtime(t);f.state.reportStatus=404;f.state.legacy=true;
  const capability=await f.runtime.test(f.id);assert.equal(capability.billing.status,'legacy_metered');
  f.store.putSource({id:f.id,enabled:1});
  const date=new Date(),start=`${date.toISOString().slice(0,7)}-01`;date.setUTCDate(1);date.setUTCMonth(date.getUTCMonth()+1);
  const result=await github.poll(f.c,{start,end:date.toISOString().slice(0,10)});
  assert.equal(result.entries.length,3);assert.deepEqual(result.entries.map(e=>e.amount_minor),[80,50,50]);
  assert.ok(result.entries.every(e=>e.amount_fidelity==='metered' && e.rate_version===github.legacyRateVersion && e.quantity>=0));
  assert.equal((await f.runtime.refresh(f.id,start.slice(0,7))).complete,true);
  const prior=f.store.entries();assert.ok(prior.every(e=>e.quantity!==null && e.amount_fidelity==='metered'));
  await assert.rejects(()=>github.poll(f.c,{start:'2020-01-01',end:'2020-02-01'}),/historical/);
  assert.deepEqual(f.store.entries(),prior);
});
test('unauthorized and unavailable stay distinct, and a 404 never switches account kind or claims a platform',async t=>{
  const f=runtime(t);f.state.reportStatus=fixtures.unauthorized.status;
  assert.equal((await github.test(f.c)).billing.status,'billing_unauthorized');
  assert.equal(f.calls.filter(u=>u.pathname.endsWith('/actions')).length,0);
  assert.equal((await f.runtime.test(f.id)).connection.valid,true);
  assert.equal(f.store.db.prepare('SELECT billing_ok FROM ledger_sources').get().billing_ok,0);
  f.state.reportStatus=404;
  const result=await f.runtime.test(f.id);assert.equal(result.connection.valid,true);assert.equal(result.billing.available,false);
  assert.equal(result.billing.status,'report_unavailable');
  assert.ok(!f.calls.some(u=>u.pathname.startsWith('/organizations/')));
  await assert.rejects(()=>github.test({...f.c,account_kind:'organization'}),/account.*kind/);
  f.state.token='github_pat_offline';assert.equal((await github.test({...f.c,token:f.state.token})).billing.status,'report_unavailable');f.state.token=f.c.token;
  f.state.tokenStatus=401;await assert.rejects(()=>github.test(f.c),e=>e.code==='authorization');
});
for(const status of [403,404,500])test(`partial report page HTTP ${status} preserves entries, allocations, raw evidence and rollups`,async t=>{
  const f=runtime(t);await f.runtime.test(f.id);f.store.putSource({id:f.id,enabled:1});await f.runtime.refresh(f.id,'2026-01');
  const snapshot=()=>['ledger_entries','ledger_allocations','ledger_raw','ledger_daily_rollup'].map(table=>f.store.db.prepare(`SELECT * FROM ${table}`).all());
  const prior=snapshot();f.state.secondPage=true;f.state.failPage=status;f.state.legacy=true;
  assert.equal((await f.runtime.refresh(f.id,'2026-01')).complete,false);assert.deepEqual(snapshot(),prior);
  assert.equal(f.store.db.prepare('SELECT status FROM ledger_coverage').get().status,'partial');
  assert.equal(f.calls.filter(u=>u.pathname.endsWith('/actions')).length,0);
});
test('endpoint changes, missing currency/money and out-of-window records are failures, while an explicit empty report is valid',async t=>{
  const {state}=server(t),c=credential('personal');
  state.report=structuredClone(fixtures.recordedReport);await assert.rejects(()=>github.poll(c,window));
  for(const field of ['netAmount','grossAmount','discountAmount','date','quantity']) {
    state.report=structuredClone(fixtures.personal.report);delete state.report.usageItems[0][field];
    await assert.rejects(()=>github.poll(c,window));
  }
  state.report={currency:'USD',usageItems:[]};assert.deepEqual((await github.poll(c,window)).entries,[]);
  state.report={usageItems:[]};await assert.rejects(()=>github.poll(c,window));
  await assert.rejects(()=>github.poll(c,{start:'2026-01-02',end:'2026-02-01'}),/calendar-month/);
});
test('manifest drives personal/org selector and shared classic-token Guide in light and dark DOM themes',()=>{
  const vendors=getLedgerVendors().map(v=>({...v,pollerInstalled:v.id==='github'})),vendor=vendors.find(v=>v.id==='github');
  assert.equal(vendor.billingImportAvailable,true);assert.match(vendor.keyType,/classic/);assert.match(vendor.minimumScope,/Billing read/);
  for(const theme of ['light','dark']) {
    const dom=new JSDOM(`<html data-theme="${theme}"><body>${renderConnections({vendors,sources:[]})}${renderLedgerGuide(vendor)}</body></html>`);
    assert.deepEqual([...dom.window.document.querySelectorAll('[name="account_kind"] option')].map(o=>o.value),['','personal','organization']);
    assert.ok(dom.window.document.querySelector('a[href="https://github.com/settings/tokens/new"]'));
    assert.match(dom.window.document.body.textContent,/Choose the account kind/);dom.window.close();
  }
});

test('same resolved secret across two organizations retains injected account identity and separates mappings and scopes',async t=>{
  const original=globalThis.fetch,seen=[];
  globalThis.fetch=async(input,options)=>{
    const url=new URL(input);assert.equal(options.headers.Authorization,`Bearer ${credential('personal').token}`);
    let data;
    if(url.pathname==='/user')data={login:'fixture-owner'};
    else {
      const account=url.pathname.split('/')[2];assert.ok(['first-org','second-org'].includes(account));
      if(url.pathname.endsWith('/usage')) {
        seen.push(account);data={currency:'USD',usageItems:[{...fixtures.organization.report.usageItems[0],repositoryName:`${account}/alpha`}]};
      } else if(url.pathname.endsWith('/repos'))data=[{full_name:`${account}/alpha`}];
      else data={login:account,type:'Organization'};
    }
    return new Response(JSON.stringify(data));
  };
  const dir=mkdtempSync(join(tmpdir(),'ledger-github-multi-')),path=join(dir,'ledger.db'),store=openLedger(path);
  t.after(()=>{globalThis.fetch=original;store.close();rmSync(dir,{recursive:true,force:true});});
  const runtime=createLedgerRuntime({open:()=>openLedger(path),isPrimary:()=>true,resolveCredential:()=> 'offline-classic-token',
    projectSettings:()=>({alpha:{repo:'first-org/alpha'},beta:{repo:'second-org/alpha'}})});
  for(const id of ['first-org','second-org']) {
    store.putSource({id,vendor:'github',vendor_account:id,enabled:0,credential_ref:{vault_key:'same-key',scope:'read:org',account_id:id,account_kind:'organization'}});
    await runtime.test(id);store.putSource({id,enabled:1});
  }
  assert.ok((await Promise.all(['first-org','second-org'].map(id=>runtime.refresh(id,'2026-01')))).every(r=>r.complete));
  assert.deepEqual(new Set(seen),new Set(['first-org','second-org']));
  assert.deepEqual(store.statement({projection:'source'}).map(r=>r.orbit_project).sort(),['alpha','beta']);
  assert.deepEqual(store.reconcile().map(r=>r.vendor_account).sort(),['first-org','second-org']);
  assert.ok(store.reconcile().every(r=>r.ok));
});

test('same-dimension items remain separate, corrections update identities, and missing repository mapping stays Unallocated',async t=>{
  const f=runtime(t);f.state.report.usageItems=[f.state.report.usageItems[0],{...f.state.report.usageItems[0],netAmount:'0.40'},
    {...f.state.report.usageItems[1],repositoryName:'unknown-repository'}];
  await f.runtime.test(f.id);f.store.putSource({id:f.id,enabled:1});await f.runtime.refresh(f.id,'2026-01');
  const before=f.store.entries();assert.equal(before.length,3);assert.equal(new Set(before.map(e=>e.external_id)).size,3);
  assert.ok(f.store.statement({projection:'source'}).some(r=>r.orbit_project==='Unallocated' && r.amount_minor===75));
  f.state.report.usageItems[0].netAmount='0.50';await f.runtime.refresh(f.id,'2026-01');
  const after=f.store.entries();assert.deepEqual(after.map(e=>e.id),before.map(e=>e.id));
  assert.equal(after.reduce((sum,e)=>sum+e.amount_minor,0),165);assert.ok(f.store.reconcile().every(r=>r.ok));
});

for(const kind of ['personal','organization'])test(`fine-grained ${kind}: identity, paginated billing and permission failures remain distinct`,async t=>{
  const {state,calls}=server(t,kind),c={...credential(kind),token:'github_pat_synthetic'};state.token=c.token;state.secondPage=true;
  assert.equal((await github.test(c)).billing.status,'report');
  const entries=(await github.poll(c,window)).entries;assert.equal(entries.length,2);
  assert.equal(new Set(entries.map(e=>e.external_id)).size,2);
  assert.ok(calls.some(u=>u.searchParams.get('page')==='2'));
  state.reportStatus=403;
  const denied=await github.test(c);assert.equal(denied.connection.valid,true);assert.equal(denied.billing.status,'billing_unauthorized');
  await assert.rejects(()=>github.poll(c,window),e=>e.code==='authorization');
  assert.ok(!calls.some(u=>u.pathname.endsWith('/actions')));
  state.reportStatus=404;assert.equal((await github.test(c)).billing.status,'report_unavailable');
  await assert.rejects(()=>github.poll(c,window),e=>e.code==='report_unavailable');
  assert.ok(!calls.some(u=>u.pathname.endsWith('/actions')),'fine-grained report errors never probe retired classic feeds');
  state.reportStatus=200;
  if(kind==='personal') {state.authenticatedLogin='another-owner';await assert.rejects(()=>github.test(c),e=>e.code==='authorization');state.authenticatedLogin=null;}
  if(kind==='organization') {
    state.report.usageItems[0].organizationName='another-organization';await assert.rejects(()=>github.poll(c,window),e=>e.code==='account_mismatch');
    delete state.report.usageItems[0].organizationName;
  }
  state.failPage=500;await assert.rejects(()=>github.poll(c,window),e=>e.code==='request_failed');
  state.failPage=0;delete state.report.currency;delete state.report.usageItems[0].currency;
  await assert.rejects(()=>github.poll(c,window),/currency/i);
  state.tokenStatus=401;await assert.rejects(()=>github.test(c),e=>e.code==='authorization');
});

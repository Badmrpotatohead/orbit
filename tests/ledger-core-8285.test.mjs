import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openLedger} from '../src/ledger/store.js';
import {getDatabase} from '../src/db-driver.js';
import {createLedgerRuntime} from '../src/ledger/runtime.js';
import {createLedgerService} from '../src/ledger/service.js';
import {monthWindow} from '../src/ledger/views.js';
import {METRIC_VERSION,approvedMetric} from '../src/ledger/metrics.js';
import * as example from '../src/ledger/pollers/fixture.js';
import { renderLedgerPanel } from '../src/modules/ledger-mode.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { JSDOM } from 'jsdom';

const entry=(extra={})=>({external_id:'bill',kind:'charge',service:'hosting',category:'infra',amount_minor:10000,
  currency:'USD',basis:'billed',amount_fidelity:'invoice',amount_field:'total',finality:'final',
  period_start:'2026-01-02',period_end:'2026-01-03',...extra});
const metric=(project,value,status='complete',extra={})=>({service:'hosting',name:'requests',version:METRIC_VERSION,
  project,value,status,period_start:'2026-01-02',period_end:'2026-01-03',...extra});
function setup(t,poller={},options={}) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-8285-')),path=join(dir,'ledger.db');
  const open=()=>openLedger(path),store=open();
  const runtime=createLedgerRuntime({open,isPrimary:()=>true,resolveCredential:()=> 'shared-resolved-key',
    projectSettings:()=>({alpha:{},beta:{}}),pollers:{vercel:{...example,isFixture:false,...poller}},...options});
  const service=createLedgerService({open,runtime,projects:()=>['alpha','beta']});
  const add=(id,account=id,extra={})=>store.putSource({id,vendor:'vercel',vendor_account:account,
    credential_ref:{vault_key:'shared',scope:'billing:read',account_id:account,team_id:account},...extra});
  const enable=async id=>{await runtime.test(id);store.putSource({id,enabled:1});};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,runtime,service,add,enable,open,path};
}
function rule(store,extra={}) {
  store.putRule({id:'usage',vendor:'vercel',service:'hosting',basis:'metric',metric_name:'requests',
    metric_version:METRIC_VERSION,projects:['alpha','beta'],version:'1',...extra});
}

test('light and dark rule forms preserve service identity in approved metric choices',()=>{
  for(const theme of ['light','dark']) {
    const html=renderLedgerPanel({vendors:getLedgerVendors(),sources:[],projects:['alpha'],rules:[],unallocated:[],reconciliation:[],metricVersion:METRIC_VERSION},'Unallocated & rules');
    const dom=new JSDOM(`<main data-theme="${theme}">${html}</main>`);
    const choices=[...dom.window.document.querySelector('[name=metric]').options].map(o=>o.value);
    assert.ok(choices.includes('vercel:hosting:requests'));
    assert.ok(choices.includes('neon:database:compute hours'));
    assert.ok(!choices.includes('neon:hosting:compute hours'));
    assert.ok(!choices.some(choice=>choice.startsWith('railway:')),'Railway has no approved metrics');
    dom.window.close();
  }
});

test('same secret: discover, test and poll receive distinct immutable account envelopes; reconnect reuses history',async t=>{
  const calls=[];
  const poller={async discover(c){calls.push(['discover',c]);return [{id:c.account_id,name:c.account_id}];},
    async test(c){calls.push(['test',c]);return {connection:{valid:true},resources:{discovered:await this.discover(c)},
      billing:{available:true,amount_field:'total',finality_marker:'status',path:'billing',rate_version:'dated-v1'}};},
    async poll(c){calls.push(['poll',c]);return {complete:true,entries:[entry({vendor_resource_name:`resource ${c.token}`})]};}};
  const f=setup(t,poller);f.add('a','team-a');f.add('b','team-b');await Promise.all(['a','b'].map(f.enable));
  assert.ok((await Promise.all(['a','b'].map(id=>f.runtime.refresh(id,'2026-01')))).every(r=>r.complete));
  for(const phase of ['discover','test','poll'])assert.deepEqual(calls.filter(c=>c[0]===phase).map(c=>c[1].account_id).sort(),['team-a','team-b']);
  for(const [,c] of calls){assert.equal(c.token,'shared-resolved-key');assert.ok(Object.isFrozen(c));assert.ok(Object.isFrozen(c.registeredProjects));assert.throws(()=>{c.account_id='other';},TypeError);}
  assert.equal(f.store.entries().length,2);assert.ok(!JSON.stringify(f.store.entries()).includes('shared-resolved-key'));
  assert.equal(JSON.parse(f.store.db.prepare("SELECT test_result FROM ledger_sources WHERE id='a'").get().test_result).billing.rate_version,'dated-v1');
  const before=f.store.db.prepare("SELECT id FROM ledger_entries WHERE source_id='a'").get().id;
  const rebound=await f.service.manage('source',{vendor:'vercel',vendor_account:'team-a',credential_ref:{vault_key:'rotated',scope:'billing:read',account_id:'team-a',team_id:'team-a'}});
  assert.equal(rebound.id,'a');assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_sources').get().n,2);
  assert.equal(f.store.db.prepare("SELECT billing_ok FROM ledger_sources WHERE id='a'").get().billing_ok,0);
  await f.enable('a');await f.runtime.refresh('a','2026-01');assert.equal(f.store.db.prepare("SELECT id FROM ledger_entries WHERE source_id='a'").get().id,before);
  assert.equal(f.store.statement({projection:'source'}).reduce((n,r)=>n+r.amount_minor,0),20000);
});

test('daily entries meet daily service metrics; missing, failed, zero and cross-service evidence never force allocation',async t=>{
  let metrics=[metric('alpha',3),metric('beta',1)];
  const f=setup(t,{poll:async()=>({complete:true,entries:[entry()],metrics})});f.add('a');await f.enable('a');rule(f.store);
  assert.equal((await f.runtime.refresh('a','2026-01')).complete,true);
  assert.deepEqual(f.store.statement({projection:'source'}).map(r=>r.amount_minor),[7500,2500]);
  assert.equal(f.store.db.prepare('SELECT period_start FROM ledger_metrics').get().period_start,'2026-01-02');
  for(const rows of [[metric('alpha',3)],[metric('alpha',3),metric('beta',null,'failed')],[metric('alpha',0),metric('beta',0)]]) {
    metrics=rows;assert.equal((await f.runtime.refresh('a','2026-01')).complete,true);
    assert.equal(f.store.statement({projection:'source'})[0].orbit_project,'Unallocated');assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_allocations').get().n,0);
  }
  assert.equal(approvedMetric('railway','compute','volume size',METRIC_VERSION),false);
  rule(f.store,{metric_name:'bandwidth',service:'compute'});
  assert.equal(f.store.statement({projection:'source'})[0].orbit_project,'Unallocated');
  f.store.allocate(f.store.entries()[0].id,{basis:'metric',complete:true,metric_name:'requests',metric_version:METRIC_VERSION,projects:[{project:'alpha',weight:1}]});
  assert.equal(f.store.statement({projection:'source'})[0].orbit_project,'Unallocated','inline weights cannot bypass stored evidence');
  metrics=[metric('alpha',1,'complete',{service:'compute'})];
  const previous=f.store.entries();assert.equal((await f.runtime.refresh('a','2026-01')).complete,false);assert.deepEqual(f.store.entries(),previous);
  assert.ok(f.store.reconcile().every(r=>r.ok));
});

test('disallowed cross-service rule cannot consume complete evidence approved for another service',t=>{
  const f=setup(t);f.store.putSource({id:'r',vendor:'railway',vendor_account:'workspace'});
  f.store.db.prepare("INSERT INTO ledger_metrics VALUES('r','railway','storage','volume size',?,'alpha','2026-01-02','2026-01-03','2026-01',9,'complete')").run(METRIC_VERSION);
  f.store.putRule({id:'bad',vendor:'railway',service:'compute',basis:'metric',metric_name:'volume size',metric_version:METRIC_VERSION,projects:['alpha'],version:'1'});
  f.store.importWindow({sourceId:'r',period:'2026-01',complete:true,entries:[entry({service:'compute'})]});
  assert.equal(f.store.statement({projection:'source'})[0].orbit_project,'Unallocated');assert.match(f.store.entries()[0].unallocated_reason,/service/);
});

test('quantity and declared line evidence survive runtime; arbitrary payloads and malformed line splits do not',async t=>{
  let invalid=false;
  const f=setup(t,{rawFields:['amount_field','quantity','unit','line_evidence','rate_version'],poll:async()=>({complete:true,entries:[entry({
    quantity:'123.125',unit:'GB-minute',amount_fidelity:'metered',rate_version:'dated-v1',
    allocation:{basis:'vendor',projects:[{project:'alpha',weight:6000},{project:'beta',weight:4000}]},
    line_evidence:[{id:'line-a',project:'alpha',price:'price-a',amount_minor:6000,currency:'USD',secret:'do not retain'},
      {id:'line-b',project:'beta',amount_minor:invalid?3000:4000,currency:'USD'}],payload:{secret:'do not retain'}})]})});
  f.add('a');await f.enable('a');assert.equal((await f.runtime.refresh('a','2026-01')).complete,true);
  assert.equal(f.store.entries()[0].quantity,'123.125');assert.equal(f.store.entries()[0].unit,'GB-minute');
  const raw=JSON.parse(f.store.db.prepare('SELECT payload FROM ledger_raw').get().payload);
  assert.equal(raw.line_evidence[0].price,'price-a');assert.equal(raw.quantity,'123.125');assert.ok(!JSON.stringify(raw).includes('do not retain'));
  assert.deepEqual(f.store.statement({projection:'source'}).map(r=>r.amount_minor),[6000,4000]);
  const previous=f.store.entries();invalid=true;assert.equal((await f.runtime.refresh('a','2026-01')).complete,false);assert.deepEqual(f.store.entries(),previous);
});

test('estimated and metered daily imports explicitly match one expectation without inventing invoices or hiding other lines',async t=>{
  const f=setup(t);f.add('a');
  for(const id of ['plan','unrelated']) {f.store.setSubscription({id,vendor:'vercel',vendor_account:'a',amount_minor:9000,currency:'USD',start_date:'2026-01-01',cadence:'monthly',project:'alpha'});f.store.materialise(id,'2026-01-01');}
  const load=e=>f.store.importWindow({sourceId:'a',period:'2026-01',complete:true,entries:e});
  load([entry({amount_fidelity:'estimated',finality:'provisional'})]);
  assert.equal(f.store.entries().length,3,'no implicit vendor-wide suppression');
  const billId=f.store.entries().find(e=>e.source_id==='a').id;
  await f.service.manage('match-bill',{entry_id:billId,match:{subscription_id:'plan',period_start:'2026-01-01',period_end:'2026-02-01'}});
  assert.equal(f.store.entries().length,2);
  assert.equal(f.store.entries().find(e=>e.source_id==='a').amount_fidelity,'estimated');
  load([entry({amount_fidelity:'metered',rate_version:'dated-v1',quantity:'3',unit:'seconds'})]);
  assert.equal(f.store.entries().length,2,'explicit match survives corrected imports');
  assert.ok(f.store.statement({projection:'source'}).every(r=>r.confirmed_minor===0));
  assert.equal(f.store.db.prepare("SELECT superseded_by FROM ledger_subscription_occurrences WHERE subscription_id='unrelated'").get().superseded_by,null);
  await assert.rejects(()=>f.service.manage('match-bill',{entry_id:billId,match:{subscription_id:'plan',period_start:'2026-02-01',period_end:'2026-03-01'}}),/Bill match/);
  await f.service.manage('match-bill',{entry_id:billId,match:null});assert.equal(f.store.entries().length,3);
  await f.service.manage('match-bill',{entry_id:billId,match:{subscription_id:'plan',period_start:'2026-01-01',period_end:'2026-02-01'}});
  load([]);assert.equal(f.store.entries().length,2,'bill removal reactivates expectation');
});

test('month-boundary restart refreshes every canonical period intersecting trailing 35 days and corrects prior month',async t=>{
  let date=new Date('2026-01-31T12:00:00Z'),amount=100,polls=[];
  const f=setup(t,{poll:async(_c,w)=>{polls.push(w.start.slice(0,7));return {complete:true,entries:[entry({external_id:w.start,period_start:w.start,period_end:w.end,amount_minor:amount})]};}},{now:()=>new Date(date)});
  f.add('a');await f.enable('a');await f.runtime.tick();assert.deepEqual(polls,['2025-12','2026-01']);
  date=new Date('2026-02-02T12:00:00Z');amount=250;polls=[];
  const restarted=createLedgerRuntime({open:f.open,isPrimary:()=>true,now:()=>new Date(date),resolveCredential:()=> 'shared-resolved-key',pollers:{vercel:{...example,isFixture:false,poll:async(_c,w)=>{
    polls.push(w.start.slice(0,7));return {complete:true,entries:[entry({external_id:w.start,period_start:w.start,period_end:w.end,amount_minor:amount})]};}}}});
  await restarted.tick();assert.deepEqual(polls,['2025-12','2026-01','2026-02']);
  assert.equal(f.store.db.prepare("SELECT amount_minor FROM ledger_entries WHERE import_period='2026-01'").get().amount_minor,250);
  await restarted.tick();assert.equal(polls.length,3);
  assert.equal(f.store.db.prepare("SELECT last_scheduled_day FROM ledger_sources WHERE id='a'").get().last_scheduled_day,'2026-02-02');
  assert.ok(f.store.reconcile().every(r=>r.ok));assert.deepEqual(f.store.rollups(),f.store.statement({projection:'source'}));
});

test('v3 duplicate-account migration retains financial/raw history and unique periods while counting one bill',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ledger-duplicate-v3-')),path=join(dir,'ledger.db'),db=getDatabase(path,{queueHistory:false});
  let store;t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});
  const code=readFileSync(new URL('../src/ledger/schema.js',import.meta.url),'utf8')
    .replace("'./source-identity.js'",JSON.stringify(new URL('../src/ledger/source-identity.js',import.meta.url).href))
    .replace("if (db.pragma('user_version', { simple: true }) === 3) {",'if (false) {');
  const legacy=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));legacy.migrateLedger(db);
  const ref=JSON.stringify({vault_key:'shared',scope:'billing:read',account_id:'team',team_id:'team'});
  for(const id of ['a','b'])db.prepare('INSERT INTO ledger_sources(id,vendor,vendor_account,credential_ref,enabled) VALUES(?,?,?,?,1)').run(id,'vercel','team',ref);
  const insert=db.prepare(`INSERT INTO ledger_entries(id,source_id,vendor,vendor_account,external_id,kind,period_start,period_end,amount_minor,currency,basis,amount_fidelity,amount_field,finality,import_period,raw_ref)
    VALUES(?,?,'vercel','team',?,'charge',?,?,?,'USD','billed','invoice','total','final',?,?)`);
  for(const [id,source,external,period,amount] of [[1,'a','bill','2026-01',100],[2,'b','bill','2026-01',100],[3,'b','old','2025-12',50]]) {
    db.prepare('INSERT INTO ledger_raw VALUES(?,?,?,\'2026-01-01\',\'2027-02-01\')').run(id,source,JSON.stringify({amount_minor:amount}));
    const w=monthWindow(period);insert.run(id,source,external,w.start,w.end,amount,period,id);
    db.prepare("INSERT INTO ledger_allocations VALUES(?,?,'alpha',?,'vendor',NULL,'vendor',NULL,0)").run(id,id,amount);
  }
  db.close();store=openLedger(path);
  assert.equal(store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n,3);assert.equal(store.db.prepare('SELECT count(*) n FROM ledger_raw').get().n,3);
  assert.equal(store.db.prepare('SELECT count(*) n FROM ledger_allocations').get().n,3);
  assert.equal(store.entries().length,2);assert.equal(store.statement({projection:'source'}).reduce((n,r)=>n+r.amount_minor,0),150);
  assert.equal(store.db.prepare("SELECT canonical_source_id FROM ledger_sources WHERE id='b'").get().canonical_source_id,'a');
  assert.equal(store.putSource({id:'reconnect',vendor:'vercel',vendor_account:'team',credential_ref:{vault_key:'rotated',scope:'billing:read',account_id:'team',team_id:'team'}}),'a');
  assert.throws(()=>store.db.prepare("INSERT INTO ledger_sources(id,vendor,vendor_account,credential_ref) VALUES('bypass','vercel','team',?)").run(ref),/UNIQUE/);
  assert.throws(()=>store.importWindow({sourceId:'b',period:'2026-01',complete:true,entries:[entry()]}),/canonical/);
  assert.deepEqual(store.db.pragma('foreign_key_check'),[]);assert.deepEqual(store.rollups(),store.statement({projection:'source'}));
});

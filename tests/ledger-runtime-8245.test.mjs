import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../src/ledger/store.js';
import { migrateLedger } from '../src/ledger/schema.js';
import { getDatabase } from '../src/db-driver.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { createLedgerService } from '../src/ledger/service.js';
import { createLedgerRelay } from '../src/ledger/relay.js';
import { buildLedgerView } from '../src/ledger/views.js';
import { seedProjectMap,METRIC_VERSION } from '../src/ledger/metrics.js';
import * as example from '../src/ledger/pollers/fixture.js';
import { stripeFetch } from '../src/stripe.js';
import { railwayGql } from '../src/deploy.js';
import { renderLedgerPanel,renderLedgerGuide } from '../src/modules/ledger-mode.js';
import { reconcileLedgerRenewals } from '../src/modules/ledger-notifications.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { mountLedgerRoutes } from '../src/routes/ledger.js';
import express from 'express';
import { JSDOM } from 'jsdom';
import { enterLedgerMode,exitLedgerMode } from '../src/modules/ledger-mode.js';

const period='2026-01';
const entry=(overrides={})=>({...example.fixture().entries[0],external_id:'bill',monetary_evidence:'invoice',period_start:'2026-01-01',period_end:'2026-02-01',...overrides});
const livePoller=(poll=async()=>({complete:true,entries:[entry()]}))=>({...example,isFixture:false,poll});
function setup(t,{pollers={stripe:livePoller()},includeFixtures=false,...options}={}) {
  const dir=mkdtempSync(join(tmpdir(),'orbit-ledger-runtime-')),path=join(dir,'ledger.db');
  const open=()=>openLedger(path,{includeFixtures});const store=open();
  let date=new Date('2026-01-10T10:00:00Z'),primary=true;
  const now=()=>new Date(date);
  const runtime=createLedgerRuntime({open,pollers,resolveCredential:ref=>`${ref.vault_key}-resolved`,isPrimary:()=>primary,now,projectSettings:()=>({alpha:{},beta:{}}),...options});
  const service=createLedgerService({open,runtime,queuePath:join(dir,'no-queue.db'),now,projects:()=>['alpha','beta'],
    credentialMetadata:()=>[{id:'team-reference',service:'team-reference',label:'Synthetic billing credential',project_id:null}]});
  const add=(id='a',vendor='stripe')=>store.putSource({id,vendor,vendor_account:id,enabled:0,credential_ref:{vault_key:`key-${id}`,scope:'billing:read',account_id:id}});
  const enable=async(id='a')=>{await runtime.test(id);store.putSource({id,enabled:1});};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {path,open,store,runtime,service,add,enable,advance:value=>{date=new Date(value);},primary:value=>{primary=value;}};
}

test('v1 migration preserves recorded subscription anchors and occurrence foreign keys while adding once',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'orbit-ledger-v1-')),db=getDatabase(join(dir,'ledger.db'),{queueHistory:false});
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const code=readFileSync(new URL('../src/ledger/schema.js',import.meta.url),'utf8')
    .replace("'./source-identity.js'",JSON.stringify(new URL('../src/ledger/source-identity.js',import.meta.url).href))
    .replaceAll(/if \(db\.pragma\('user_version', \{ simple: true \}\) === [123]\) \{/g,'if (false) {');
  const legacy=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  legacy.migrateLedger(db);
  db.exec(`INSERT INTO ledger_sources(id,vendor,vendor_account) VALUES('old','vendor','account');
    INSERT INTO ledger_subscriptions VALUES('recorded','vendor','account',1234,'USD','2025-01-31','monthly','alpha','subscription',NULL);
    INSERT INTO ledger_entries(id,source_id,vendor,vendor_account,external_id,kind,period_start,period_end,amount_minor,currency,basis,amount_fidelity,amount_field,finality,import_period)
      VALUES(1,'old','vendor','account','old','charge','2025-01-31','2025-02-28',1234,'USD','billed','invoice','total','final','2025-01');
    INSERT INTO ledger_subscription_occurrences VALUES('recorded','2025-01-31','2025-02-28',1,NULL);`);
  migrateLedger(db);migrateLedger(db);
  assert.equal(db.prepare('SELECT amount_minor FROM ledger_subscriptions').get().amount_minor,1234);
  assert.equal(db.prepare('SELECT entry_id FROM ledger_subscription_occurrences').get().entry_id,1);
  assert.deepEqual(db.pragma('foreign_key_check'),[]);assert.equal(db.pragma('foreign_keys',{simple:true}),1);
  db.prepare('INSERT INTO ledger_subscriptions VALUES(?,?,?,?,?,?,?,?,?,?)').run('once','vendor','account',100,'USD','2026-01-01','once','alpha','subscription',null);
  assert.equal(db.pragma('user_version',{simple:true}),6);
});

test('concurrent Stripe sources inject separate credentials; raw fields trimmed; correction recomputes allocations and rollups',async t=>{
  const old=globalThis.fetch;t.after(()=>{globalThis.fetch=old;});const seen=[];
  let correction=0;
  globalThis.fetch=async(_url,options)=>{
    const auth=options.headers.Authorization;seen.push(auth);await new Promise(resolve=>setImmediate(resolve));
    return new Response(JSON.stringify({amount:auth.includes('key-a')?10000+correction:3000}));
  };
  const poller=livePoller(async(credential)=>{
    const data=await stripeFetch('/v1/fixture',undefined,{credential:credential.token});
    return {complete:true,entries:[entry({amount_minor:data.amount,vendor_resource_name:`customer ${credential.token}`,secret:credential.token})]};
  });
  const f=setup(t,{pollers:{stripe:poller}});f.add('a');f.add('b');await Promise.all([f.enable('a'),f.enable('b')]);
  f.store.putRule({id:'split',vendor:'stripe',basis:'even',projects:['alpha','beta'],version:'1'});
  const result=await Promise.all([f.runtime.refresh('a',period),f.runtime.refresh('b',period)]);
  assert.ok(result.every(r=>r.complete));assert.deepEqual(seen.sort(),['Bearer key-a-resolved','Bearer key-b-resolved']);
  assert.deepEqual(f.store.entries().map(e=>[e.vendor_account,e.amount_minor]),[['a',10000],['b',3000]]);
  assert.ok(!JSON.stringify(f.store.entries()).includes('resolved'));
  assert.ok(!JSON.stringify(f.store.db.prepare('SELECT * FROM ledger_raw').all()).includes('secret'));
  const before=f.store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n;
  await f.runtime.refresh('a',period);assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n,before);
  correction=2000;await f.runtime.refresh('a',period);
  assert.equal(f.store.entries()[0].amount_minor,12000);
  assert.equal(f.store.statement({projection:'source'}).find(r=>r.orbit_project==='alpha').amount_minor,7500);
  assert.deepEqual(f.store.rollups(),f.store.statement({projection:'source'}));assert.ok(f.store.reconcile().every(r=>r.ok));
});

test('Railway injected token isolates concurrent calls without changing the default token resolver or Stripe fallback',async t=>{
  const old=globalThis.fetch;t.after(()=>{globalThis.fetch=old;});const seen=[];
  globalThis.fetch=async(_url,options)=>{seen.push(options.headers.Authorization);return new Response(JSON.stringify({data:{ok:true}}));};
  await Promise.all(['first','second'].map(credential=>railwayGql('query { fixture }',{},'fixture',{credential})));
  assert.deepEqual(seen,['Bearer first','Bearer second']);
  await assert.rejects(()=>stripeFetch('/v1/fixture',null,{credential:null}));
  await assert.rejects(()=>railwayGql('query{}',{},'fixture',{credential:''}));
  const stripe=readFileSync(new URL('../src/stripe.js',import.meta.url),'utf8');
  assert.match(stripe,/credential === undefined \? getStripeToken\(project\) : credential/);
});

test('existing Stripe summary, customer and revenue callers retain project-first and generic Vault fallback',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});const credentials=[];
  globalThis.fetch=async(url,options)=>{
    credentials.push(options.headers.Authorization);
    const data=String(url).includes('/subscriptions')?[{items:{data:[{plan:{amount:2000,interval:'month'},quantity:1}]}}]:
      String(url).includes('/customers')?[{id:'customer',created:0}]:[{id:'charge',status:'succeeded',amount:1000,currency:'usd',created:0}];
    return new Response(JSON.stringify({data,has_more:false}));
  };
  // Replace only the Vault module at the test boundary. The public Stripe
  // functions and their private lookup logic execute unchanged.
  const source=readFileSync(new URL('../src/stripe.js',import.meta.url),'utf8').replace("import { getSecret } from './vault.js';",
    "export const lookups=[];function getSecret(name){lookups.push(name);return ({stripe_alpha:'project-key',stripe:'generic-key'})[name];}");
  const legacy=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  assert.equal((await legacy.stripeSummary('alpha')).mrr_cents,2000);
  assert.equal((await legacy.stripeCustomers('beta'))[0].id,'customer');
  assert.equal((await legacy.stripeRevenue('beta')).total_cents,1000);
  assert.deepEqual(credentials,['Bearer project-key','Bearer project-key','Bearer generic-key','Bearer generic-key']);
  assert.deepEqual(legacy.lookups,['stripe_alpha','stripe_alpha','stripe_beta','stripe','stripe_beta','stripe']);
});

test('page failure keeps the prior snapshot and coverage partial, redacts errors and bounds backfill',async t=>{
  let fail=false;
  const f=setup(t,{pollers:{stripe:livePoller(async key=>{
    const entries=[entry()];if(fail)throw new Error(`second page denied ${key.token}`);return {complete:true,entries};
  })}});
  f.add();await f.enable();await f.runtime.refresh('a',period);const previous=f.store.entries();fail=true;
  const result=await f.runtime.refresh('a',period);assert.equal(result.complete,false);assert.deepEqual(f.store.entries(),previous);
  assert.equal(f.store.db.prepare('SELECT status FROM ledger_coverage').get().status,'partial');
  assert.ok(!f.store.db.prepare('SELECT last_error FROM ledger_sources').get().last_error.includes('key-a-resolved'));
  assert.deepEqual(f.store.rollups(),f.store.statement({projection:'source'}));
  await assert.rejects(()=>f.runtime.backfill('a','2025-01','2026-02'),/13 months/);
  assert.equal((await f.runtime.refresh('a',period)).skipped,true,'persistent vendor backoff');
});

test('source lease single-flight across runtime instances; primary change permits only the lease holder until expiry',async t=>{
  let release,entered;const started=new Promise(resolve=>{entered=resolve;});let polls=0;
  const poller=livePoller(async()=>{polls++;entered();await new Promise(resolve=>{release=resolve;});return {complete:true,entries:[entry()]};});
  const f=setup(t,{pollers:{stripe:poller}});f.add();await f.enable();
  const first=f.runtime.refresh('a',period);await started;
  const next=createLedgerRuntime({open:f.open,pollers:{stripe:poller},resolveCredential:()=> 'other',isPrimary:()=>true,now:()=>new Date('2026-01-10T10:00:01Z')});
  f.primary(false);assert.equal((await next.refresh('a',period)).skipped,true);assert.equal(polls,1);
  release();assert.equal((await first).complete,true);
  await assert.rejects(()=>f.runtime.refresh('a',period),/primary/);
});

test('expired lease fences the old publisher after a competing runtime has published',async t=>{
  let release,entered;const started=new Promise(resolve=>{entered=resolve;});
  const f=setup(t,{leaseMs:1000,pollers:{stripe:livePoller(async()=>{entered();await new Promise(resolve=>{release=resolve;});return {complete:true,entries:[entry()]};})}});
  f.add();await f.enable();const refresh=f.runtime.refresh('a',period);await started;
  f.advance('2026-01-10T10:00:02Z');
  const next=createLedgerRuntime({open:f.open,isPrimary:()=>true,now:()=>new Date('2026-01-10T10:00:02Z'),resolveCredential:()=> 'new-owner-key',pollers:{stripe:livePoller(async()=>({complete:true,entries:[entry({amount_minor:20000})]}))}});
  assert.equal((await next.refresh('a',period)).complete,true);
  release();assert.equal((await refresh).complete,false);assert.equal(f.store.entries()[0].amount_minor,20000);
  assert.equal(f.store.db.prepare('SELECT status FROM ledger_coverage').get().status,'complete');
  f.store.putSource({id:'a',credential_ref:{vault_key:'rotated',scope:'billing:read',account_id:'a'}});
  const row=f.store.db.prepare('SELECT * FROM ledger_sources').get();assert.equal(row.enabled,0);assert.equal(row.billing_ok,0);assert.equal(row.test_result,null);
});

test('credential rotation rebinds the same row, discards its in-flight result and requires another billing test',async t=>{
  let release,entered;const started=new Promise(resolve=>{entered=resolve;});
  const f=setup(t,{pollers:{stripe:livePoller(async()=>{entered();await new Promise(resolve=>{release=resolve;});return {complete:true,entries:[entry()]};})}});
  f.add();await f.enable();const refresh=f.runtime.refresh('a',period);await started;
  f.store.putSource({id:'a',credential_ref:{vault_key:'rotated',scope:'billing:read',account_id:'a'}});
  release();assert.equal((await refresh).complete,false);assert.equal(f.store.entries().length,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_sources').get().n,1);
  assert.equal(f.store.db.prepare('SELECT billing_ok FROM ledger_sources').get().billing_ok,0);
});

test('03:00 local catch-up persists its day, skips secondary, and one failed vendor does not block another',async t=>{
  const pollers={stripe:livePoller(async(_c,w)=>({complete:true,entries:[entry({external_id:w.start,period_start:w.start,period_end:w.end})]})),railway:livePoller(async()=>{throw new Error('railway unavailable');})};
  const f=setup(t,{pollers});f.add('a');f.add('b','railway');await f.enable('a');await f.enable('b');
  // Construct in local time so this assertion holds under every test timezone.
  f.advance(new Date(2026,0,12,4,0,0).toISOString());
  f.primary(false);assert.deepEqual(await f.runtime.tick(),[]);assert.equal(f.store.entries().length,0);
  f.primary(true);await f.runtime.tick();assert.equal(f.store.entries().length,2);
  assert.equal(f.store.db.prepare("SELECT last_scheduled_day FROM ledger_sources WHERE id='a'").get().last_scheduled_day,'2026-01-12');
  const last=f.store.db.prepare("SELECT last_success FROM ledger_sources WHERE id='a'").get().last_success;
  await f.runtime.tick();assert.equal(f.store.db.prepare("SELECT last_success FROM ledger_sources WHERE id='a'").get().last_success,last);
  assert.equal(f.store.db.prepare("SELECT status FROM ledger_coverage WHERE source_id='b'").get().status,'partial');
});

test('metric engine requires every scoped project at the approved version and never redistributes a missing share',async t=>{
  let complete=false,zero=false;
  const metric=project=>({service:'hosting',period_start:'2026-01-01',period_end:'2026-02-01',name:'requests',version:METRIC_VERSION,project,status:project==='beta'&&!complete?'partial':'complete',value:zero?0:60});
  const f=setup(t,{pollers:{vercel:livePoller(async()=>({complete:true,entries:[entry({service:'hosting'})],metrics:[metric('alpha'),metric('beta')]}))}});
  f.add('a','vercel');await f.enable();f.store.putRule({id:'usage',vendor:'vercel',service:'hosting',basis:'metric',projects:['alpha','beta'],metric_name:'requests',metric_version:METRIC_VERSION,version:'1'});
  await f.runtime.refresh('a',period);assert.equal(f.store.statement({projection:'source'})[0].orbit_project,'Unallocated');
  assert.match(f.store.entries()[0].unallocated_reason,/beta.*Not assigned/);
  complete=true;await f.runtime.refresh('a',period);assert.deepEqual(f.store.statement({projection:'source'}).map(r=>r.amount_minor),[5000,5000]);
  zero=true;await f.runtime.refresh('a',period);assert.equal(f.store.statement({projection:'source'})[0].orbit_project,'Unallocated');assert.match(f.store.entries()[0].unallocated_reason,/zero/);
  assert.ok(f.store.reconcile().every(r=>r.ok));
});

test('subscription CRUD preserves recorded periods, tomorrow renewal enters bell and imported bill supersedes once',async t=>{
  const f=setup(t);f.advance('2026-01-01T12:00:00Z');
  const {id}=await f.service.manage('subscription',{vendor:'stripe',vendor_account:'a',amount_minor:9000,currency:'USD',cadence:'monthly',start_date:'2026-01-02',project:'alpha'});
  assert.equal(f.store.entries().length,0);const renewal=f.service.renewals()[0];assert.equal(renewal.next_renewal,'2026-01-02');
  const notifications={notifications:{items:[]},addNotification(row){this.notifications.items.push(row);}};
  reconcileLedgerRenewals(notifications,[renewal]);reconcileLedgerRenewals(notifications,[renewal]);assert.equal(notifications.notifications.items.length,1);
  assert.match(notifications.notifications.items[0].message,/payment has not been confirmed/);
  f.advance('2026-01-02T12:00:00Z');await f.runtime.tick();f.service.summary({month:period});assert.equal(f.store.entries()[0].amount_fidelity,'expected');
  assert.equal(f.store.statement({projection:'source'})[0].confirmed_minor,0);
  await f.service.manage('subscription',{id,vendor:'stripe',vendor_account:'a',amount_minor:8000,currency:'USD',cadence:'monthly',start_date:'2026-01-02',project:'beta'});
  assert.equal(f.store.entries()[0].amount_minor,9000);f.add();
  f.store.importWindow({sourceId:'a',period,complete:true,entries:[entry({period_start:'2026-01-02',period_end:'2026-02-02',bill_match:{subscription_id:id,period_start:'2026-01-02',period_end:'2026-02-02'}})]});
  assert.equal(f.store.entries().length,1);assert.equal(f.service.summary({month:period}).groups[0].total.amount_minor,10000);
  assert.equal(f.store.db.prepare('SELECT superseded_by FROM ledger_subscription_occurrences').get().superseded_by!=null,true);
  await f.service.manage('cancel-subscription',{id});assert.equal(f.service.renewals().length,0);
  reconcileLedgerRenewals(notifications,[]);assert.equal(notifications.notifications.items[0].meta.resolved,true);
  await f.service.manage('subscription',{vendor:'once',amount_minor:100,currency:'USD',cadence:'once',start_date:'2026-01-02',project:'Overhead'});
  await f.runtime.tick();f.service.summary({month:period});assert.equal(f.store.entries().filter(e=>e.vendor==='once').length,1);
});

test('setting maps seed with confidence setting; name matches remain suggestions until confirmed',t=>{
  const f=setup(t);seedProjectMap(f.store,{alpha:{vercelProjectId:'prj_1',railwayProjectId:'rail_1',githubRepo:'owner/repo',neonProjectName:'db_1'}});
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_project_map WHERE confidence=?').get('setting').n,4);
  seedProjectMap(f.store,{beta:{name:'prj_1'}});assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_project_map').get().n,4);
});

test('renewal tomorrow renders in the real Notifications bell and resolves persistently when cancelled',()=>{
  const dom=new JSDOM('<button id="notification-bell-btn"><span id="notification-unread-badge" hidden>0</span></button>',{url:'http://localhost/',runScripts:'dangerously'});
  try {
    dom.window.Date=class extends Date {
      constructor(...args){super(...(args.length?args:['2026-01-01T12:00:00Z']));}
      static now(){return Date.parse('2026-01-01T12:00:00Z');}
    };
    dom.window.eval(readFileSync(new URL('../src/modules/state.js',import.meta.url),'utf8'));
    const dashboard=readFileSync(new URL('../src/dashboard.html',import.meta.url),'utf8');
    dom.window.eval(dashboard.slice(dashboard.indexOf('function _getNotificationState()'),dashboard.indexOf('window.orbitNotifications =')));
    const store=dom.window.orbitNotificationStore;
    reconcileLedgerRenewals(store,[{id:'subscription',vendor:'service',next_renewal:'2026-01-02',amount_minor:1234,currency:'USD',digits:2,project:'alpha'}]);
    dom.window.renderNotificationBell();assert.equal(dom.window.document.getElementById('notification-unread-badge').textContent,'1');
    assert.equal(dom.window.document.getElementById('notification-unread-badge').hidden,false);
    reconcileLedgerRenewals(store,[]);dom.window.renderNotificationBell();assert.equal(dom.window.document.getElementById('notification-unread-badge').hidden,true);
    assert.ok(JSON.parse(dom.window.localStorage.getItem('orbit.notifications.v1')).items[0].meta.resolved);
  }finally{dom.window.close();}
});

test('secondary reads relay DTOs, retains only scoped memory cache and renders showing-data-as-of banner',async()=>{
  let fail=false;const synced=new Date('2026-01-15T12:00:00Z');const relay=createLedgerRelay({now:()=>synced,primaryId:()=> 'primary',forward:async(_id,_name,args)=>{
    if(fail)throw new Error('offline');return {content:[{type:'text',text:JSON.stringify({empty:true,sources:[{last_success:'complete-snapshot'}],project:args.project})}]};
  }});
  const req={headers:{},tokenEntry:{scope:'project:alpha'}};
  let data=await relay(req,{month:period,project:'alpha'});assert.equal(data.project,'alpha');fail=true;
  data=await relay(req,{month:period,project:'alpha'});assert.equal(data.node.stale,true);
  assert.equal(data.node.asOf,synced.toISOString());
  assert.match(renderLedgerPanel(data,'Fleet statement'),/Showing data as of .*cached view/);
  await assert.rejects(()=>relay({headers:{},tokenEntry:{scope:'project:beta'}},{month:period,project:'beta'}));
  for(const vendor of getLedgerVendors())assert.ok(renderLedgerGuide(vendor).includes(vendor.keyType));
});

test('HTTP mutations require operator and primary; renewal reads honor project scope',async t=>{
  const f=setup(t);const app=express();app.use(express.json());
  app.use((req,_res,next)=>{if(req.headers['x-scope'])req.tokenEntry={scope:req.headers['x-scope']};next();});
  let primary=true;mountLedgerRoutes(app,{service:f.service,projects:()=>['alpha','beta'],requireAuthority:(_q,_r,next)=>next(),isPrimary:()=>primary});
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/api/ledger/manage`;
  const post=scope=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(scope?{'x-scope':scope}:{})},body:JSON.stringify({action:'delete-rule',input:{id:'none'}})});
  assert.equal((await post('project:alpha')).status,403);assert.equal((await post('readonly')).status,403);primary=false;assert.equal((await post()).status,409);
  primary=true;
  for(const project of ['alpha','beta'])await f.service.manage('subscription',{vendor:project,amount:'1.25',currency:'USD',cadence:'monthly',start_date:'2026-01-11',project});
  const read=project=>fetch(url.replace('/manage','/renewals')+(project?`?project=${project}`:''),{headers:{'x-scope':'project:alpha'}});
  assert.equal((await read()).status,403);assert.equal((await read('beta')).status,403);
  const allowed=await read('alpha');assert.equal(allowed.status,200);assert.ok((await allowed.json()).every(r=>r.project==='alpha'));
});

test('non-live DOM submits subscription, rule, reference and confirmed name-map forms through the real service',async t=>{
  const f=setup(t);f.advance('2026-01-01T12:00:00Z');
  const dom=new JSDOM('<div class="canvas-zone"></div><main id="ledger-mode-panel"></main><button id="coord-mode-btn-ledger" class="coord-mode-btn"></button>',{url:'http://localhost/'});
  const keys=['window','document','localStorage','Event','FormData','fetch','showMissionControlMode'];const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]]));
  const actions=[];
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,Event:dom.window.Event,FormData:dom.window.FormData,
    showMissionControlMode:()=>{},fetch:async(url,options)=>{
      if(String(url)==='/api/ledger/credentials')return new Response(JSON.stringify({candidates:f.service.credentials()}));
      if(String(url)==='/api/ledger/manage') {
        const {action,input}=JSON.parse(options.body);actions.push(action);
        try{return new Response(JSON.stringify(await f.service.manage(action,input)));}catch(error){return new Response(JSON.stringify({error:error.message}),{status:400});}
      }
      const qs=new URL(url,'http://localhost').searchParams;return new Response(JSON.stringify(f.service.summary({month:qs.get('month') || period})));
    }});
  const settle=async()=>{await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));};
  try {
    enterLedgerMode();await settle();const host=document.getElementById('ledger-mode-panel');
    host.querySelector('[data-ledger-view="Subscriptions"]').click();await settle();
    let form=host.querySelector('[data-ledger-form="subscription"]');
    for(const [key,value] of Object.entries({vendor:'service',vendor_account:'account',amount:'12.34',currency:'USD',cadence:'monthly',start_date:'2026-01-02',project:'alpha'}))form.elements.namedItem(key).value=value;
    form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await settle();
    assert.equal(f.service.renewals()[0].amount_minor,1234);assert.match(host.textContent,/\$12\.34/);
    host.querySelector('[data-ledger-view="Unallocated & rules"]').click();await settle();form=host.querySelector('[data-ledger-form="rule"]');
    form.elements.namedItem('vendor').value='stripe';form.elements.namedItem('basis').value='even';form.elements.namedItem('projects').value='alpha, beta';
    form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await settle();
    assert.equal(f.store.db.prepare('SELECT basis FROM ledger_allocation_rules').get().basis,'even');
    host.querySelector('[data-ledger-view="Connections"]').click();await settle();form=host.querySelector('[data-ledger-form="source"]');
    for(const [key,value] of Object.entries({vendor:'stripe',vendor_account:'team',vault_entry_id:'team-reference'}))form.elements.namedItem(key).value=value;
    form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await settle();
    const bound=f.store.db.prepare("SELECT * FROM ledger_sources WHERE vendor='stripe' AND vendor_account='team'").get();
    assert.equal(JSON.parse(bound.credential_ref).vault_key,'team-reference');assert.equal(bound.enabled,0);
    // Discovery matching alpha produces a suggestion; the mapping is absent
    // until the user presses the confirmation chip.
    f.store.db.prepare('UPDATE ledger_sources SET test_result=? WHERE id=?').run(JSON.stringify({resources:{discovered:[{id:'resource-alpha',name:'alpha'}]},billing:{available:false},connection:{valid:true}}),bound.id);
    host.querySelector('[data-ledger-view="Unallocated & rules"]').click();await settle();
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM ledger_project_map').get().n,0);
    host.querySelector('[data-ledger-confirm-map]').click();await settle();assert.equal(f.store.db.prepare('SELECT confidence FROM ledger_project_map').get().confidence,'user');
    assert.deepEqual(actions,['subscription','rule','source','map']);
  } finally {exitLedgerMode();Object.assign(globalThis,saved);dom.window.close();}
});

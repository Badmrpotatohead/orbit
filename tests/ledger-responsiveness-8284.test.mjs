import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { openLedger } from '../src/ledger/store.js';
import { getDatabase } from '../src/db-driver.js';
import { createLedgerRuntime,INTERNAL_USAGE_SOURCE } from '../src/ledger/runtime.js';
import { createLedgerService } from '../src/ledger/service.js';
import { mountLedgerRoutes } from '../src/routes/ledger.js';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';
import { createLedgerToolCategory } from '../src/mcp-tools/ledger.js';
import { setVaultRedactionEntries } from '../src/vault-redaction.js';

// SELECT COUNT(*) FROM the operator's api_usage returned 582750 for this task.
// Keep this floor even when running on an empty or smaller installation.
const USAGE_ROWS=582750;
const pause=()=>new Promise(resolve=>setTimeout(resolve,5));
async function measured(t,name,read) {
  let last=performance.now(),longest=0;
  const sample=()=>{const current=performance.now();longest=Math.max(longest,current-last);last=current;};
  const timer=setInterval(sample,5);
  try {
    const value=await read();await pause();sample();
    t.diagnostic(`${name}: longest event-loop interval ${longest.toFixed(1)}ms`);
    assert.ok(longest<250,`${name} blocked the event loop for ${longest.toFixed(1)}ms`);
    return value;
  } finally {clearInterval(timer);}
}

test('582750-row pending leased import: Spend, Costs, HTTP, MCP and Daily Summary read only the published snapshot',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'orbit-ledger-responsive-'));
  const ledgerPath=join(dir,'ledger.db'),queuePath=join(dir,'queue.db');
  const store=openLedger(ledgerPath),queue=getDatabase(queuePath,{queueHistory:false});
  t.after(()=>{queue.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const yesterday=new Date();yesterday.setUTCDate(yesterday.getUTCDate()-1);
  const day=yesterday.toISOString().slice(0,10),period=day.slice(0,7);
  queue.exec('CREATE TABLE prompts(id INTEGER PRIMARY KEY);CREATE TABLE api_usage(id INTEGER PRIMARY KEY,ts INTEGER,provider TEXT,model TEXT,project TEXT,billing_source TEXT,cost_usd REAL,imputed_usd REAL)');
  const insert=queue.prepare('INSERT INTO api_usage VALUES(?,?,?,?,?,?,?,?)');
  insert.run(1,Date.parse(day),'provider','model','alpha','byok',1.25,null);
  insert.run(2,Date.parse(day),'provider','model','beta','byok',2.75,null);
  const runtime=createLedgerRuntime({ledgerPath,queuePath,isPrimary:()=>true});
  const service=createLedgerService({ledgerPath,queuePath,runtime,projects:()=>['alpha','beta']});
  await runtime.tick();
  store.putSource({id:'bills',vendor:'example',vendor_account:'a'});
  store.importWindow({sourceId:'bills',period,complete:true,entries:[['alpha',125],['beta',275]].map(([project,amount_minor])=>({external_id:project,amount_minor,currency:'USD',basis:'billed',kind:'charge',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'invoice.total',finality:'unknown',period_start:day,period_end:new Date(Date.parse(day)+864e5).toISOString().slice(0,10),allocation:{basis:'vendor',projects:[project]}}))});
  assert.equal((await service.spend(day)).groups[0].total.amount_minor,400);
  // The source is realistic in size; its last unpriced record makes the window
  // incomplete, so this also exercises rollback rather than publishing a subset.
  queue.prepare(`WITH RECURSIVE n(id) AS (SELECT 3 UNION ALL SELECT id+1 FROM n WHERE id<?)
    INSERT INTO api_usage SELECT id,?,'provider','model','alpha','byok',CASE WHEN id=? THEN NULL ELSE .01 END,NULL FROM n`).run(USAGE_ROWS,Date.parse(day),USAGE_ROWS);
  assert.equal(queue.prepare('SELECT count(*) n FROM api_usage').get().n,USAGE_ROWS);
  const schema=queue.prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
  let finished=false;
  const pending=runtime.refresh(INTERNAL_USAGE_SOURCE,period).finally(()=>{finished=true;});
  t.after(()=>pending);
  while(!store.db.prepare('SELECT lease_owner FROM ledger_sources WHERE id=?').get(INTERNAL_USAGE_SOURCE).lease_owner) {
    assert.equal(finished,false,'import must acquire its existing source lease');await pause();
  }
  const app=express();
  mountLedgerRoutes(app,{service,projects:()=>['alpha','beta'],requireAuthority:(req,_res,next)=>{req.tokenEntry={scope:'full'};next();}});
  const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));
  const category=createLedgerToolCategory({service,config:{projects:{alpha:{},beta:{}}}});
  const handlers=new Map();
  mountDailySummaryRoutes({app:{get:(path,fn)=>handlers.set(path,fn),post:()=>{}},config:{projects:{}},getCompletionProjectionEntries:()=>[],ledgerService:service});
  const [spend,costs,mcp,daily]=await Promise.all([
    measured(t,'Spend',()=>service.spend(day)),
    measured(t,'Costs HTTP',async()=>{
      const res=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/summary?month=${period}&project=alpha`);
      assert.equal(res.status,200);return res.json();
    }),
    measured(t,'MCP summary',async()=>{
      const res=await category.execute('orbit_ledger_summary',{month:period},{options:{authorization:{authority:'operator'}}});
      assert.ok(!res.isError);return JSON.parse(res.content[0].text);
    }),
    measured(t,'Daily Summary',async()=>{
      let payload;
      await handlers.get('/api/daily-summary')({query:{include_spend:'1',window:'day',refresh:'1'}},{json(value){payload=value;},status(){return this;},set(){return this;}});
      return payload.spend;
    }),
  ]);
  assert.equal(finished,false,'all reads finish while the actual import is pending');
  assert.equal(spend.groups[0].total.amount_minor,400);
  assert.equal(costs.groups[0].total.amount_minor,125);
  assert.equal(mcp.groups[0].total.amount_minor,400);
  assert.equal(daily.groups[0].total.amount_minor,400);
  assert.equal(spend.coverage.refreshing,true);
  assert.equal((await pending).complete,false);
  assert.equal((await service.spend(day)).groups[0].total.amount_minor,400);
  assert.equal((await service.summary({month:period})).coverage.status,'partial');
  assert.deepEqual(queue.prepare("SELECT sql FROM sqlite_master ORDER BY name").all(),schema,'queue schema unchanged');
  assert.equal(store.entries().length,4,'no partial usage subset was published');
});

test('worker reads retain WAL snapshot during a write; correction, rule rebuild and primary gate use worker boundary',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'orbit-ledger-workers-'));
  const ledgerPath=join(dir,'ledger.db'),queuePath=join(dir,'queue.db');
  const store=openLedger(ledgerPath),queue=getDatabase(queuePath,{queueHistory:false});
  t.after(()=>{queue.close();store.close();rmSync(dir,{recursive:true,force:true});});
  queue.exec('CREATE TABLE prompts(id INTEGER PRIMARY KEY);CREATE TABLE api_usage(id INTEGER PRIMARY KEY,ts INTEGER,provider TEXT,project TEXT,billing_source TEXT,cost_usd REAL)');
  queue.prepare('INSERT INTO api_usage VALUES(1,?,?,?,?,?)').run(Date.parse('2026-01-01'),'github','alpha','byok',1);
  const runtime=createLedgerRuntime({ledgerPath,queuePath,isPrimary:()=>true,now:()=>new Date('2026-01-10T12:00:00Z')});
  const service=createLedgerService({ledgerPath,queuePath,runtime,projects:()=>['alpha']});
  await runtime.tick();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.db.prepare('UPDATE ledger_entries SET amount_minor=999').run();
    assert.equal((await measured(t,'WAL snapshot',()=>service.spend('2026-01-01'))).groups.length,0);
  } finally {store.db.exec('ROLLBACK');}
  queue.prepare('UPDATE api_usage SET cost_usd=2').run();
  assert.equal((await runtime.refresh(INTERNAL_USAGE_SOURCE,'2026-01')).complete,true);
  assert.equal((await service.spend('2026-01-01')).groups.length,0);
  store.putSource({id:'bill',vendor:'github',vendor_account:'team',display_name:'registered-secret-8284'});
  store.importWindow({sourceId:'bill',period:'2026-01',complete:true,entries:[{external_id:'bill',kind:'charge',
    vendor_resource_id:'repo',amount_minor:1000,currency:'USD',basis:'billed',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'total',
    finality:'final',period_start:'2026-01-01',period_end:'2026-02-01'}]});
  const rule=await service.manage('rule',{vendor:'github',basis:'even',projects:['alpha']});
  assert.equal(store.statement({projection:'source'}).find(r=>r.orbit_project==='Unallocated'),undefined);
  await service.manage('delete-rule',{id:rule.id});
  assert.equal(store.statement({projection:'source'}).find(r=>r.orbit_project==='Unallocated').amount_minor,1000);
  await service.manage('map',{vendor:'github',resource:'repo',project:'alpha'});
  assert.equal(store.statement({projection:'source'}).find(r=>r.orbit_project==='Unallocated'),undefined);
  setVaultRedactionEntries([{service:'fixture',value:'registered-secret-8284'}]);t.after(()=>setVaultRedactionEntries([]));
  assert.ok(!JSON.stringify(await service.summary({month:'2026-01'})).includes('registered-secret-8284'),'worker inherits exact-match Vault redaction');
  assert.ok(store.reconcile().every(r=>r.ok));assert.deepEqual(store.rollups(),store.statement({projection:'source'}));
  const secondary=createLedgerRuntime({ledgerPath,queuePath,isPrimary:()=>false});
  await assert.rejects(secondary.refresh(INTERNAL_USAGE_SOURCE,'2026-01'),/primary/);
});

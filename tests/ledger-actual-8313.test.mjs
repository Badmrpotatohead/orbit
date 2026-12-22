import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import express from 'express';
import {createHash} from 'node:crypto';
import {JSDOM} from 'jsdom';
import {openLedger} from '../src/ledger/store.js';
import {getDatabase} from '../src/db-driver.js';
import {classifyActual} from '../src/ledger/actual.js';
import {computeStatement} from '../src/ledger/report.js';
import {buildLedgerSummary,financialCoverage} from '../src/ledger/views.js';
import {createLedgerService,createPrimaryLedgerService} from '../src/ledger/service.js';
import {createLedgerRelay} from '../src/ledger/relay.js';
import {mountLedgerRoutes} from '../src/routes/ledger.js';
import {mountDailySummaryRoutes} from '../src/routes/daily-summary.js';
import {createLedgerToolCategory} from '../src/mcp-tools/ledger.js';
import {normalizeApiUsage} from '../src/ledger/adapters/api-usage.js';
import {normalizeSivantsCredits} from '../src/ledger/adapters/sivants-credits.js';
import {normalizePixelLab} from '../src/ledger/adapters/pixellab.js';
import {normalizeImageStudio} from '../src/ledger/adapters/image-studio.js';
import {LEDGER_RESPONSE_BYTES} from '../src/ledger/response.js';
import * as UI from '../src/modules/ledger-mode.js';
const month='2026-09',day='2026-09-01',now=()=>new Date('2026-10-19T12:00:00Z');
const invoice=(id,amount=1000,extra={})=>({external_id:id,kind:'charge',amount_minor:amount,currency:'USD',basis:'billed',
  amount_fidelity:'invoice',amount_field:'invoice.total',monetary_evidence:'invoice',finality:'unknown',
  period_start:day,period_end:'2026-10-01',category:'ai',...extra});
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-8313-')),path=join(dir,'ledger.db'),store=openLedger(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const source=(id,extra={})=>store.putSource({id,vendor:'example',vendor_account:'account',...extra});
  const load=(sourceId,entries)=>store.importWindow({sourceId,period:month,entries,complete:true});
  const service=createLedgerService({open:()=>openLedger(path,{readonly:true}),projects:()=>['alpha','beta'],now});
  return {dir,path,store,source,load,service};
}
const total=(data,currency='USD')=>data.groups.find(g=>g.currency===currency)?.total.amount_minor || 0;
const net=(data,currency='USD')=>data.groups.find(g=>g.currency===currency)?.net.amount_minor || 0;
const text=html=>new JSDOM(html).window.document.body.textContent;

test('effective, covered cost fields, BYOK imputed and rate-priced costs never become actual; unknown legacy fails closed',t=>{
  const f=setup(t);f.source('internal:api_usage');
  const entries=normalizeApiUsage([
    {id:1,ts:Date.parse(day),billing_source:'subscription',cost_usd:12.10,imputed_usd:12470.19,project:'alpha'},
    {id:2,ts:Date.parse(day),billing_source:'byok',cost_usd:3,project:'beta'},
    {id:3,ts:Date.parse(day),billing_source:'byok',imputed_usd:7,project:'alpha'},
  ],{rateVersion:'v1'});
  f.load('internal:api_usage',entries);
  f.source('unknown');f.load('unknown',[invoice('legacy',900,{monetary_evidence:null,finality:'final'}),
    invoice('rate',400,{amount_fidelity:'metered',rate_version:'rate-v1',amount_field:'cost_usd',monetary_evidence:null})]);
  const data=f.service.summary({month});
  assert.deepEqual(data.groups,[]);assert.deepEqual(data.trends,[]);
  assert.equal(data.source_groups.reduce((n,g)=>n+g.total.amount_minor,0),1249319);
  assert.equal(data.financial_coverage.status,'unconfirmed');
  assert.equal(f.store.statement().length,0);
  assert.equal(computeStatement(f.store.db,{projection:'source'}).reduce((n,r)=>n+r.amount_minor,0),1249319);
  assert.deepEqual(UI.exportFiles(data),[]);
  for(const render of [UI.renderFleet,UI.renderVendors]) {
    const html=text(render(data));assert.match(html,/No actual expense has been confirmed/);
    assert.match(html,/excluded from actual spending/);assert.doesNotMatch(html,/cost .*more than it earned|spent most/);
  }
  assert.match(text(UI.renderProject(f.service.summary({month,project:'alpha'}))),/No actual expense has been confirmed/);
  const spend=f.service.spend(day);assert.deepEqual(spend.groups,[]);assert.match(text(UI.renderSpend(spend)),/billing coverage is incomplete/);
  assert.deepEqual(f.store.reconcile().map(r=>r.drift_minor),[0,0,0]);
  assert.equal(f.store.db.prepare('SELECT SUM(amount_minor) n FROM ledger_entries').get().n,1249319);
  assert.equal(classifyActual(invoice('x',100,{basis:'effective'})).financial_class,'non_actual');
  assert.equal(classifyActual(invoice('x',100,{amount_fidelity:'manual',monetary_evidence:null})).financial_class,'non_actual');
});

test('expected renewals stay reminders; a matching incurred subscription invoice counts once with rule attribution',t=>{
  const f=setup(t);
  f.store.setSubscription({id:'plan',vendor:'example',vendor_account:'account',amount_minor:2000,currency:'USD',start_date:day,cadence:'monthly',project:'alpha'});
  f.store.materialise('plan','2026-09-30');
  assert.equal(total(f.service.summary({month})),0);
  assert.equal(f.service.renewals(90).length,3);
  f.source('invoice');
  f.load('invoice',[invoice('actual',2100,{allocation:{basis:'even',projects:['alpha','beta']},bill_match:{subscription_id:'plan',period_start:day,period_end:'2026-10-01'}})]);
  f.source('internal:api_usage');f.load('internal:api_usage',normalizeApiUsage([{id:1,ts:Date.parse(day),billing_source:'subscription',cost_usd:300,project:'alpha'}],{rateVersion:'v1'}));
  const data=f.service.summary({month});assert.equal(total(data),2100);assert.equal(net(data),-2100);
  assert.equal(data.groups[0].total.estimated_amount_minor,0);assert.equal(data.groups[0].total.estimated_attribution_minor,2100);
  assert.equal(f.store.db.prepare("SELECT superseded_by FROM ledger_entries WHERE amount_fidelity='expected'").get().superseded_by,f.store.entries().find(e=>e.external_id==='actual').id);
  assert.ok(f.store.reconcile().every(r=>r.ok));
  // An invoice incurs expense; unknown payment finality does not imply settlement.
  assert.equal(data.aggregates.find(r=>r.financial_class==='actual').finality,'unknown');
  assert.equal(total(f.service.summary({month,project:'alpha'})),1050);
  const scoped=f.service.summary({month,project:'alpha'});assert.equal(UI.fleetStatements(scoped)[0].tot.net,-1050,'scope never manufactures other projects as Unallocated');
  const sourceButton=new JSDOM(UI.renderProject(scoped)).window.document.querySelector('[data-ledger-lines]');
  assert.equal(JSON.parse(sourceButton.dataset.ledgerLines).project,'alpha');
  f.source('wrong',{vendor_account:'other'});
  assert.throws(()=>f.load('wrong',[invoice('bad',100,{bill_match:{subscription_id:'plan',period_start:day,period_end:'2026-10-01'}})]),/same account/);
});

test('prepaid purchase counted once, consumption excluded, manual fidelity, fees, refunds and currencies preserved',t=>{
  const f=setup(t);f.source('internal:credits');f.source('internal:pixels');f.source('manual');
  f.load('internal:credits',normalizeSivantsCredits([{id:'buy',type:'purchase',date:day,price_cents:5000},
    {id:'use',type:'usage',date:day,raw_cost_usd:30,project:'alpha'}, {id:'refund',type:'refund',date:day,price_cents:500}]));
  f.load('internal:pixels',normalizePixelLab([{id:'buy',type:'purchase',date:day,amount_usd:10}, {id:'use',type:'use',date:day,amount_usd:5}]));
  f.source('internal:image');f.load('internal:image',normalizeImageStudio([{id:'use',type:'spend',date:day,cost_usd:9,billing_source:'byok'}]));
  f.load('manual',[invoice('manual',700,{amount_fidelity:'manual',monetary_evidence:'manual_expense'}),
    invoice('fee',100,{kind:'fee'}),invoice('refund',-200,{kind:'refund',against_kind:'charge'}),
    invoice('eur',900,{currency:'EUR'}),invoice('jpy',500,{currency:'JPY'}),invoice('transfer',10000,{kind:'transfer'})]);
  const data=f.service.summary({month});assert.equal(total(data),6100);assert.equal(net(data),-6100);
  assert.equal(total(data,'EUR'),900);assert.equal(total(data,'JPY'),500);
  assert.ok(data.groups.every(g=>g.projection==='actual' && g.basis==='billed'));
  assert.ok(data.groups.find(g=>g.currency==='USD').total.amount_fidelity.includes('manual'));
  assert.equal(data.groups.find(g=>g.currency==='USD').total.estimated_amount_minor,700);
  assert.equal(f.service.lines({month}).lines.find(r=>r.amount_fidelity==='manual').financial_class,'actual');
  assert.ok(f.store.reconcile().every(r=>r.ok));
  const expected=new Map();for(const g of data.source_groups)expected.set(g.currency,(expected.get(g.currency)||0)+g.total.amount_minor);
  assert.equal(expected.get('USD'),6100+3000+500+900+10000);
  f.source('test',{source_mode:'test'});f.load('test',[invoice('fake',9999)]);
  f.source('fixture:example',{is_fixture:1,enabled:0});f.load('fixture:example',[invoice('fake',9999)]);
  assert.equal(total(f.service.summary({month})),6100);
  assert.equal(classifyActual({...invoice('fake'),is_fixture:1}).financial_class,'non_actual');
});

test('explicit evidence survives raw expiry but never carries over to an unsupported replacement',t=>{
  const f=setup(t);f.source('bill');f.load('bill',[invoice('same',100)]);
  assert.equal(total(f.service.summary({month})),100);
  f.store.pruneRaw('2030-01-01');
  assert.equal(total(f.service.summary({month})),100,'durable classification does not depend on retained raw payload lifetime');
  f.load('bill',[invoice('same',200,{monetary_evidence:undefined})]);
  assert.equal(total(f.service.summary({month})),0,'a replacement without evidence cannot inherit an earlier invoice claim');
  assert.equal(f.service.summary({month}).source_groups[0].total.amount_minor,200);
  assert.throws(()=>f.load('bill',[invoice('invalid',1,{monetary_evidence:'budget'})]),/Invalid monetary evidence/);
  assert.equal(classifyActual({...invoice('legacy'),source_id:'source',vendor:'github',amount_field:'netAmount',monetary_evidence:null}).financial_class,'actual');
  assert.equal(classifyActual({...invoice('legacy'),source_id:'source',vendor:'github',amount_field:'netAmount',monetary_evidence:'covered_usage'}).financial_class,'non_actual');
});

test('complete empty billing window is distinguishable from missing coverage',t=>{
  const f=setup(t);assert.equal(financialCoverage(f.store,month).status,'unconfirmed');
  f.source('bill',{vendor:'github',billing_ok:1});f.load('bill',[]);
  assert.equal(financialCoverage(f.store,month).status,'unconfirmed','a billing flag alone does not establish monetary coverage');
  f.store.db.prepare('UPDATE ledger_sources SET test_result=? WHERE id=?').run(JSON.stringify({billing:{available:true,amount_field:'netAmount'}}),'bill');
  assert.equal(financialCoverage(f.store,month).status,'complete');
  assert.match(text(UI.renderSpend(f.service.spend(day))),/Complete report for recorded sources: no charges/);
  f.store.db.prepare("UPDATE ledger_coverage SET status='partial'").run();
  assert.equal(financialCoverage(f.store,month).status,'unconfirmed');
  f.store.db.prepare("UPDATE ledger_coverage SET status='complete'").run();
  f.source('quantity-only',{vendor:'neon',billing_ok:1});f.load('quantity-only',[]);
  f.store.db.prepare('UPDATE ledger_sources SET test_result=? WHERE id=?').run(JSON.stringify({billing:{available:true,amount_field:'compute_unit_seconds'}}),'quantity-only');
  assert.equal(financialCoverage(f.store,month).status,'unconfirmed','complete empty quantity/usage sources cannot prove zero expense');
});

test('worker, primary, secondary relay, HTTP/MCP, home, CSV and renderer agree on actual-only totals',async t=>{
  const f=setup(t);f.source('bill',{billing_ok:1});
  f.load('bill',[invoice('income',10000,{kind:'revenue',category:'revenue',allocation:{basis:'vendor',projects:['alpha']}}),
    invoice('cost',3000,{allocation:{basis:'assign',projects:['alpha']}}),invoice('fee',100,{kind:'fee'}),
    invoice('estimate',50000,{amount_fidelity:'estimated',monetary_evidence:null})]);
  const worker=createLedgerService({ledgerPath:f.path,projects:()=>['alpha','beta'],now});
  const expected=await worker.summary({month});assert.equal(net(expected),6900);
  const mcp=createLedgerToolCategory({service:worker,config:{projects:{alpha:{},beta:{}}}});
  const relay=createLedgerRelay({primaryId:()=> 'primary',forward:(_id,name,args)=>mcp.execute(name,args,{options:{authorization:{authority:'operator'}}})});
  const secondary=createPrimaryLedgerService({service:new Proxy({},{get(){throw new Error('local read');}}),isPrimary:()=>false,relaySummary:relay,now});
  assert.throws(()=>f.service.summary({month,day:'2026-09-99'}),e=>e.status===400);
  assert.throws(()=>f.service.summary({month,day:'2026-10-01'}),e=>e.status===400);
  const daySummary=await worker.summary({month,day});assert.equal('aggregates' in daySummary,false);assert.equal(total(daySummary.spend),3100);
  const remote=await secondary.summary({month});assert.deepEqual(remote.groups,expected.groups);
  assert.deepEqual((await secondary.spend(day)).groups,(await worker.spend(day)).groups);
  const request={options:{authorization:{authority:'operator'}}};
  const viaMcp=JSON.parse((await mcp.execute('orbit_ledger_summary',{month},request)).content[0].text);
  assert.deepEqual(viaMcp.groups,expected.groups);
  const app=express();mountLedgerRoutes(app,{service:worker,projects:()=>['alpha','beta'],requireAuthority:(req,_res,next)=>{req.tokenEntry={scope:'full'};next();}});
  const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));await new Promise(resolve=>server.once('listening',resolve));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/summary?month=${month}`);
  assert.deepEqual((await response.json()).groups,expected.groups);
  const handlers=new Map();mountDailySummaryRoutes({app:{get:(p,h)=>handlers.set(p,h),post:()=>{}},config:{projects:{}},getCompletionProjectionEntries:()=>[],
    ledgerService:{spend:()=>worker.spend(day)}});
  let home;await handlers.get('/api/daily-summary')({query:{include_spend:'1'}},{json(v){home=v;},status(){return this;},set(){return this;}});
  assert.equal(total(home.spend),3100);assert.match(text(UI.renderSpend(home.spend)),/\$31\.00.*spent/);
  for(const data of [expected,remote,viaMcp]) {
    const statements=UI.fleetStatements(data);assert.equal(statements.length,1);assert.equal(statements[0].tot.net,6900);
    const files=UI.exportFiles(data);assert.equal(files.length,1);
    assert.equal(files[0].text.trim().split('\n').slice(1).reduce((n,row)=>n+Number(row.split(',')[4]),0),69);
    assert.doesNotMatch(files[0].text,/500\.00/);
    assert.match(text(UI.renderVendors(data)),/Amount estimates.*\$500\.00/);
    const html=UI.renderFleet(data);assert.match(text(html),/\$69\.00/);
    for(const theme of ['light','dark']) {const doc=new JSDOM(`<div class="lg ${theme==='dark'?'lg-dark':''}">${html}</div>`).window.document;assert.match(doc.querySelector('.lg-flow').textContent,/69\.00/);assert.ok(doc.querySelector('[data-ledger-row]'));}
    assert.ok(html.includes('lg-card'));assert.doesNotMatch(html,/#[0-9a-f]{6}|rgba?\(/i);
  }
  const scoped=await worker.summary({month,project:'alpha'});assert.equal(net(scoped),7000);
  assert.equal('lines' in expected,false);assert.ok(expected.aggregates.every(r=>!('amount_field' in r) && !('raw_ref' in r)));
  assert.ok(Buffer.byteLength(JSON.stringify(expected))<LEDGER_RESPONSE_BYTES);
});

const realPath=process.env.ORBIT_LEDGER_COMPARE_PATH;
test('read-only consistent real Ledger copy: source amounts and reconciliation survive the actual projection',{skip:!realPath},async t=>{
  assert.ok(existsSync(realPath),'real Ledger database must exist');
  const dir=mkdtempSync(join(tmpdir(),'ledger-real-8313-')),copy=join(dir,'copy.db');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=getDatabase(realPath,{readonly:true,fileMustExist:true,queueHistory:false});
  try {await source.backup(copy);}finally{source.close();}
  const before=getDatabase(copy,{readonly:true,fileMustExist:true,queueHistory:false});
  const sourceTotals=before.prepare('SELECT currency,basis,amount_field,amount_fidelity,SUM(amount_minor) amount_minor,COUNT(*) entries FROM ledger_entries WHERE substr(period_start,1,7)=? GROUP BY currency,basis,amount_field,amount_fidelity').all(month);
  const tables=['ledger_entries','ledger_allocations','ledger_raw','ledger_reconciliation','ledger_daily_rollup'];
  const digest=db=>Object.fromEntries(tables.map(name=>{
    const hash=createHash('sha256');let count=0;
    for(const {monetary_evidence,...row} of db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).iterate()) {hash.update(JSON.stringify(row));count++;}
    return [name,{hash:hash.digest('hex'),count}];
  }));
  const unchanged=digest(before);before.close();
  const oldReadOnly=createLedgerService({open:()=>openLedger(copy,{readonly:true}),now}).summary({month});
  assert.deepEqual(oldReadOnly.groups,[],'v4 read-only startup already excludes usage without waiting for migration');
  const migrated=openLedger(copy);migrated.close();
  const store=openLedger(copy,{readonly:true});
  try {
    assert.deepEqual(digest(store.db),unchanged,'migration and classification never change source accounting or raw evidence');
    const data=buildLedgerSummary(store,{month,projects:[]}),service=createLedgerService({open:()=>openLedger(copy,{readonly:true}),now});
    const financial=service.summary({month});
    const oldGroups=data.source_groups.map(g=>({currency:g.currency,basis:g.basis,amount_minor:g.total.amount_minor,net_minor:g.net.amount_minor}));
    const report={month,sourceTotals,oldHeadline:oldGroups.find(g=>g.amount_minor!==0) || null,oldGroups,actual:financial.groups.map(g=>({currency:g.currency,amount_minor:g.total.amount_minor,net_minor:g.net.amount_minor})),
      excluded:financial.non_actual,financialCoverage:financial.financial_coverage,sourceRows:unchanged.ledger_entries.count,
      summaryBytes:Buffer.byteLength(JSON.stringify(financial)),aggregateRows:financial.aggregates.length,pageLines:service.lines({month}).lines.length,
      sourceAccountingUnchanged:true,reconciliationUnchanged:true};
    assert.equal('lines' in data,false);assert.ok(report.summaryBytes<LEDGER_RESPONSE_BYTES);assert.ok(report.pageLines<=200);
    mkdirSync(resolve('.orbit/artifacts'),{recursive:true});writeFileSync(resolve('.orbit/artifacts/ledger-8313-comparison.json'),JSON.stringify(report,null,2));
    t.diagnostic(JSON.stringify(report));
  }finally{store.close();}
});

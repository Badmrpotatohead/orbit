import {ledgerDetailFixture} from './helpers/ledger-detail-fixture-8307.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { JSDOM } from 'jsdom';
import { parse } from 'acorn';
import { METRIC_VERSION } from '../src/ledger/metrics.js';
import { openLedger } from '../src/ledger/store.js';
import { getDatabase } from '../src/db-driver.js';
import { buildLedgerView,dailySpend,monthWindow } from '../src/ledger/views.js';
import { createLedgerService } from '../src/ledger/service.js';
import { importApiUsageWindow } from '../src/ledger/adapters/api-usage.js';
import { getLedgerVendors,getServiceConfig } from '../src/mcp-registry.js';
import { createLedgerToolCategory } from '../src/mcp-tools/ledger.js';
import { mountLedgerRoutes } from '../src/routes/ledger.js';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';
import { setVaultRedactionEntries } from '../src/vault-redaction.js';
import { fileURLToPath } from 'node:url';
import { renderLedgerPanel,renderProject,renderVendors,renderConnections,renderSpend,renderAllocation,enterLedgerMode,exitLedgerMode,loadLedgerCosts } from '../src/modules/ledger-mode.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';
import { MCP_READ_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { isMcpToolAllowedForAuthorization,filterMcpToolsForAuthorization,resolveMcpSessionAuthority } from '../src/mcp-project-auth.js';

const month='2026-01',projects=['alpha','beta'];
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'orbit-ledger-views-'));
  const path=join(dir,'ledger.db'),queuePath=join(dir,'queue.db');
  const store=openLedger(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const view=(options={})=>buildLedgerView(store,{month,projects,vendors:getLedgerVendors(),...options});
  const entry=(overrides={})=>({external_id:'bill',kind:'charge',category:'infra',amount_minor:10000,currency:'USD',basis:'billed',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'total',finality:'final',period_start:'2026-01-01',period_end:'2026-02-01',...overrides});
  const service=createLedgerService({open:()=>openLedger(path),queuePath,projects:()=>projects});
  return {dir,path,queuePath,store,view,entry,service};
}
function seed({store,entry}) {
  store.putSource({id:'vendor',vendor:'vercel',vendor_account:'team',display_name:'Example'});
  for(const [project,value] of [['alpha',60],['beta',40]])store.db.prepare("INSERT INTO ledger_metrics VALUES('vendor','vercel','hosting','requests',?,?,'2026-01-01','2026-02-01','2026-01',?,'complete')").run(METRIC_VERSION,project,value);
  store.putRule({id:'usage',vendor:'vercel',service:'hosting',basis:'metric',projects:['alpha','beta'],metric_name:'requests',metric_version:METRIC_VERSION,version:'1'});
  store.importWindow({sourceId:'vendor',period:month,complete:true,entries:[
    entry({service:'hosting'}),
    entry({external_id:'eur',amount_minor:3000,currency:'EUR'}),
  ]});
}
test('all empty panels render directions, never placeholder zero amounts',t=>{
  const {view,service}=fixture(t);
  const data=view();
  assert.equal(service.summary({month}).empty,true);
  const fleet=renderLedgerPanel(data,'Fleet statement');
  assert.match(fleet,/No recorded spending yet/);assert.equal((fleet.match(/data-ledger-view="Connections"/g)||[]).length,1);
  for(const panel of ['Fleet statement','Vendor view','Project statement','Unallocated & rules','Subscriptions','Connections']) {
    const html=renderLedgerPanel(data,panel);assert.ok(html.length>20,panel);assert.doesNotMatch(html,/\$0\.00|NaN|undefined/,panel);
  }
  assert.match(renderSpend({day:'2026-01-01',groups:[]}),/No actual expense has been confirmed/);
});
test('Fleet conserves A1 per currency and basis, lists every project and sorts net ascending',t=>{
  const f=fixture(t);seed(f);const data=f.view();
  assert.equal(data.groups.length,2);
  for(const group of data.groups) {
    const expected=f.store.reconcile().filter(r=>r.currency===group.currency && r.basis===group.basis).reduce((n,r)=>n+r.entry_minor,0);
    assert.equal(group.total.amount_minor,expected);
    assert.equal(group.rows.reduce((n,r)=>n+r.amount_minor,0),expected);
    assert.deepEqual([...group.rows.map(r=>r.project)].sort(),['Overhead','Unallocated','alpha','beta']);
    assert.deepEqual(group.rows.map(r=>r.net.amount_minor),group.rows.map(r=>r.net.amount_minor).sort((a,b)=>a-b));
    for(const row of group.rows)for(const figure of [row,row.net,...Object.values(row.columns)]) {
      assert.equal(figure.currency,group.currency);assert.ok(Array.isArray(figure.amount_fidelity));assert.ok(Array.isArray(figure.allocation_fidelity));
    }
  }
  const usd=data.groups.find(g=>g.currency==='USD');assert.equal(usd.total.estimated_amount_minor,0);assert.equal(usd.total.estimated_attribution_minor,10000);
  const html=renderLedgerPanel(data,'Fleet statement');
  assert.match(html,/of which <b>\$0\.00<\/b> estimated amounts/);assert.match(html,/of which <b>\$100\.00<\/b> estimated attribution/);
  assert.match(html,/of which <b>€0\.00<\/b> estimated attribution/,'the EUR group keeps its own sub-totals, never added to USD');
  assert.match(html,/<span class="v">\$60\.00<\/span><span class="lg-mk"><span class="g g-invoice" role="img" aria-label="Billed"><\/span><span class="sep"><\/span><span class="g g-rule" role="img" aria-label="Split by a rule">/);
});
test('every allocated line shows bill, assignment, both marks, rule and metric without a hover',t=>{
  const f=fixture(t);seed(f);const data=f.view({project:'alpha'});const line=data.lines[0];
  const html=renderAllocation(line);
  assert.match(html,/\$60\.00 of \$100\.00 assigned/);assert.match(html,/aria-label="Billed"><\/span>Billed/);assert.match(html,/Rule: by usage/);
  assert.match(html,/reported as requests, version ledger-metric-v1/);assert.doesNotMatch(html,/title=/);
  assert.match(renderProject(data),/2026-01/);assert.equal(data.sources.length,0);assert.equal(data.rules.length,0);
  assert.ok(data.months.every(m=>m.lines.every(r=>r.project==='alpha')));
});
test('vendor periods preserve not imported and partial coverage, three capability results and superseded expectation beside bill',t=>{
  const f=fixture(t);seed(f);
  f.store.setSubscription({id:'subscription',vendor:'vercel',vendor_account:'team',amount_minor:9000,currency:'USD',start_date:'2026-01-01',cadence:'monthly',project:'alpha'});
  f.store.materialise('subscription','2026-01-01');
  f.store.importWindow({sourceId:'vendor',period:month,complete:true,entries:[f.entry({service:'hosting',bill_match:{subscription_id:'subscription',period_start:'2026-01-01',period_end:'2026-02-01'}})]});
  let data=f.view(),vendor=data.sources.find(r=>r.id==='vendor');
  assert.equal(vendor.periods[1].coverage,'not_imported');assert.equal(vendor.periods[1].groups.length,0);
  assert.equal(vendor.superseded.length,1);
  let html=renderVendors(data);assert.doesNotMatch(html,/First import scheduled for 03:00/);assert.match(html,/Key works/);assert.match(html,/Found your apps/);assert.match(html,/Can see your bills/);
  assert.match(html,/lg-superseded/);assert.match(html,/\$90<\/s> expected/);assert.match(html,/\$100<\/b> billed replaced it/);assert.match(html,/Entered by you; payment has not been confirmed/);
  assert.match(html,/not imported/);
  for(const section of html.matchAll(/<section><h3>[^<]+ · not imported<\/h3>([\s\S]*?)<\/section>/g))assert.doesNotMatch(section[1],/\$0\.00|ledger-money/);
  f.store.db.prepare("UPDATE ledger_coverage SET status='partial' WHERE source_id='vendor'").run();
  assert.match(renderVendors(f.view()),/partial/);
});
test('vendor text is pattern and Vault redacted before DTOs, and HTML escaped in all panels',t=>{
  const f=fixture(t);seed(f);
  const sensitiveValue=['fixture','redaction','8244'].join('-');setVaultRedactionEntries([{service:'fixture',value:sensitiveValue}]);t.after(()=>setVaultRedactionEntries([]));
  const redactionInput=['Bearer','abcdefghijklmnopqrstuvwxyz'].join(' ');
  f.store.db.prepare('UPDATE ledger_sources SET display_name=?,last_error=?,last_run=? WHERE id=?').run('<img src=x onerror=alert(1)>',`Denied ${sensitiveValue} ${redactionInput}`,'2026-01-02T03:00:00Z','vendor');
  f.store.putSource({id:sensitiveValue,vendor:'example',vendor_account:'a'});
  assert.ok(!JSON.stringify(f.service.summary({month}).financial_coverage).includes(sensitiveValue),'coverage source provenance passes through the same Vault redaction boundary');
  const data=f.view();assert.ok(!JSON.stringify(data).includes(sensitiveValue));assert.ok(!JSON.stringify(data).includes('abcdefghijklmnopqrstuvwxyz'));
  const html=renderVendors(data);assert.doesNotMatch(html,/<img/);assert.match(html,/&lt;img/);assert.match(html,/Check the key/);assert.match(html,/2026-01-02T03:00:00Z/);
});
test('Connections comes from Registry with Vault action and unavailable tests; URL and text sinks are escaped',t=>{
  const f=fixture(t);const data=f.view();assert.deepEqual(data.vendors.map(v=>v.id),['marketing','vercel','railway','neon','github','stripe','cloudflare']);
  for(const vendor of data.vendors){assert.equal(vendor.serviceRegistryKey,getServiceConfig(vendor.id).key);assert.equal(vendor.billingImportAvailable,['marketing','github','neon','railway','stripe','cloudflare'].includes(vendor.id));}
  const html=renderConnections(data),checks=[...new JSDOM(html).window.document.querySelectorAll('button')].filter(b=>b.textContent.includes('Check it works'));
  assert.equal(checks.length,0);assert.equal((html.match(/Billing import is not available yet/g)||[]).length,6);
  assert.equal((html.match(/data-ledger-key=/g)||[]).length,0,'an absent importer has no key action');
  const installed=renderConnections({...data,vendors:data.vendors.map(v=>({...v,pollerInstalled:v.id==='neon'}))});
  assert.equal(new JSDOM(installed).window.document.querySelectorAll('[data-ledger-key]').length,1);
  assert.ok(new JSDOM(installed).window.document.querySelector('[name="vault_entry_id"]'));
  assert.doesNotMatch(renderConnections({vendors:[{...data.vendors[0],keyUrl:'javascript:alert(1)',displayName:'<svg onload=alert(1)>'}]}),/href="javascript:|<svg/);
});
test('published api_usage feeds Costs and Spend; unpriced imports retain the complete snapshot',t=>{
  const f=fixture(t);const db=getDatabase(f.queuePath,{queueHistory:false});
  db.exec(`CREATE TABLE prompts(id INTEGER PRIMARY KEY);CREATE TABLE api_usage(id INTEGER PRIMARY KEY,ts INTEGER,provider TEXT,model TEXT,project TEXT,billing_source TEXT,cost_usd REAL,imputed_usd REAL);`);
  const insert=db.prepare('INSERT INTO api_usage VALUES(?,?,?,?,?,?,?,?)');
  insert.run(1,Date.parse('2026-01-01'),'provider','m','alpha','byok',1.25,null);
  insert.run(2,Date.parse('2026-01-01'),'provider','m','beta','byok',2.75,null);
  db.close();
  assert.equal(f.service.summary({month}).empty,true,'reads never import');
  importApiUsageWindow(f.store,month,f.queuePath);
  const data=f.service.summary({month}),group=data.source_groups[0];assert.deepEqual(data.groups,[]);assert.equal(group.total.amount_minor,400);assert.equal(group.total.estimated_amount_minor,400);
  assert.equal(group.rows.find(r=>r.project==='alpha').columns.AI.amount_minor,125);
  assert.equal(group.rows.find(r=>r.project==='beta').columns.AI.amount_minor,275);
  assert.equal(f.store.reconcile().reduce((n,r)=>n+r.entry_minor,0),400);
  assert.equal(data.sources[0].periods[0].coverage,'complete');
  const costs=f.service.summary({month,project:'alpha'}),spend=f.service.spend('2026-01-01');
  assert.deepEqual(costs.groups,[]);assert.deepEqual(spend.groups,[]);
  assert.match(renderProject(costs),/No actual expense has been confirmed/);assert.match(renderAllocation(f.service.lines({month,project:'alpha'}).lines[0]),/aria-label="Measured"><\/span>Measured/);assert.match(renderSpend(spend),/billing coverage is incomplete/);
  importApiUsageWindow(f.store,month,f.queuePath);assert.equal(f.store.entries().length,2,'refresh is idempotent');
  const correction=getDatabase(f.queuePath,{queueHistory:false});correction.prepare('UPDATE api_usage SET cost_usd=NULL WHERE id=1').run();correction.close();
  assert.throws(()=>importApiUsageWindow(f.store,month,f.queuePath),/Incomplete/);
  assert.equal(f.service.summary({month}).source_groups[0].total.amount_minor,400);
});
test('both MCP tools equal on-screen totals, preserve fidelity/currency and reject unauthorized scopes before reading',async t=>{
  const f=fixture(t);seed(f);let calls=0;
  const service={summary(args){calls++;return f.service.summary(args);}};
  const category=createLedgerToolCategory({config:{projects:{alpha:{},beta:{}}},service});
  const invoke=(name,args,authorization)=>category.execute(name,args,{options:{authorization}});
  const operator={authority:'operator'},agent={authority:'project-agent',requestedProject:'alpha'};
  for(const [name,args] of [['orbit_ledger_summary',{month}],['orbit_ledger_project',{project:'alpha',range:[month,month]}]]) {
    const result=await invoke(name,args,operator);assert.ok(!result.isError);
    const dto=JSON.parse(result.content[0].text),screen=f.service.summary({month,project:args.project || null,range:args.range || null});
    assert.deepEqual(dto.groups,screen.groups);assert.deepEqual(dto.lines,screen.lines);
  }
  const before=calls;
  for(const auth of [null,{authority:'loopback-anonymous'},{authority:'self-referential-read-only'},agent]) {
    assert.equal((await invoke('orbit_ledger_summary',{month},auth)).isError,true);
  }
  assert.equal((await invoke('orbit_ledger_summary',{month,project:'beta'},agent)).isError,true);assert.equal(calls,before);
  assert.ok(!(await invoke('orbit_ledger_summary',{month,project:'alpha'},agent)).isError);
  assert.equal((await invoke('orbit_ledger_project',{project:'alpha',range:['bad',month]},operator)).isError,true);
  assert.equal((await invoke('orbit_ledger_summary',{month,project:'unknown'},operator)).isError,true);
});
test('HTTP route scopes before service construction and returns exactly the same statements',async t=>{
  const f=fixture(t);seed(f);const app=express();let calls=0;
  app.use((req,_res,next)=>{if(req.headers['x-test-scope'])req.tokenEntry={scope:req.headers['x-test-scope']};next();});
  mountLedgerRoutes(app,{service:{summary(args){calls++;return f.service.summary(args);}},projects:()=>projects,requireAuthority:(_q,_r,next)=>next()});
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/api/ledger/summary?month=${month}`;
  for(const scope of ['project:alpha','project:alpha:readonly','readonly','invalid'])assert.equal((await fetch(url,{headers:{'x-test-scope':scope}})).status,403);
  assert.equal(calls,0);
  assert.equal((await fetch(url+'&project=beta',{headers:{'x-test-scope':'project:alpha'}})).status,403);
  const response=await fetch(url+'&project=alpha',{headers:{'x-test-scope':'project:alpha:readonly'}});assert.equal(response.status,200);
  assert.deepEqual((await response.json()).groups,f.service.summary({month,project:'alpha'}).groups);
  assert.equal((await fetch(url.replace(month,'2026-13'))).status,400);
});
test('Daily Summary Spend is refreshed through cached responses and cannot leak to a project token',async()=>{
  const handlers=new Map();const app={get:(path,fn)=>handlers.set(path,fn),post:()=>{}};
  let calls=0;const fakeSpend={day:'2026-01-01',groups:[]};
  mountDailySummaryRoutes({app,config:{projects:{}},getCompletionProjectionEntries:()=>[],ledgerService:{spend(){calls++;return fakeSpend;}},resolveSivantsJwt:()=>null,resolveGoogleApiKey:()=>null});
  const run=async scope=>{
    let data;const res={json(value){data=value;return this;},status(){return this;},set(){return this;}};
    await handlers.get('/api/daily-summary')({query:{include_spend:'1',window:'day'},tokenEntry:scope?{scope}:null},res);return data;
  };
  assert.deepEqual((await run('full')).spend,fakeSpend);assert.deepEqual((await run('full')).spend,fakeSpend);assert.equal(calls,2);
  assert.equal((await run('project:alpha')).spend,null);assert.equal(calls,2);
});
test('real Daily Summary Spend, Costs and Fleet agree for the same project and accounting day',async t=>{
  const f=fixture(t);
  const yesterday=new Date();yesterday.setUTCDate(yesterday.getUTCDate()-1);
  const day=yesterday.toISOString().slice(0,10),period=day.slice(0,7),next=new Date(yesterday);next.setUTCDate(next.getUTCDate()+1);
  f.store.putSource({id:'vendor',vendor:'example',vendor_account:'a'});
  f.store.importWindow({sourceId:'vendor',period,complete:true,entries:[f.entry({period_start:day,period_end:next.toISOString().slice(0,10),allocation:{basis:'even',projects}})]});
  const handlers=new Map();
  mountDailySummaryRoutes({app:{get:(path,fn)=>handlers.set(path,fn),post:()=>{}},config:{projects:{alpha:{},beta:{}}},getCompletionProjectionEntries:()=>[],ledgerService:f.service});
  let payload;await handlers.get('/api/daily-summary')({query:{include_spend:'1',window:'day',refresh:'1'}},{json(value){payload=value;},status(){return this;},set(){return this;}});
  assert.equal(payload.spend.day,day);
  const fleet=f.service.summary({month:period}),costs=f.service.summary({month:period,project:'alpha'});
  const row=fleet.groups[0].rows.find(r=>r.project==='alpha'),spend=payload.spend.groups[0].rows.find(r=>r.project==='alpha');
  assert.equal(row.amount_minor,costs.groups[0].total.amount_minor);assert.equal(row.amount_minor,spend.amount_minor);
  assert.equal(row.estimated_amount_minor,spend.estimated_amount_minor);assert.equal(row.estimated_attribution_minor,spend.estimated_attribution_minor);
  assert.match(renderSpend(payload.spend),/\$100\.00/);assert.match(renderProject(ledgerDetailFixture(f.service,{month:period,project:'alpha'})),/\$50\.00 of \$100\.00 assigned/);
});
test('MCP boundary lists and permits scoped read-only Ledger tools without widening anonymous access',()=>{
  const names=['orbit_ledger_summary','orbit_ledger_project','orbit_ledger_lines'];
  const auth=resolveMcpSessionAuthority({tokenEntry:{scope:'project:alpha:readonly'},bearerPresented:true,bearerValidated:true});
  for(const name of names) {
    assert.equal(isMcpToolAllowedForAuthorization(name,auth),true);
    assert.equal(isMcpToolAllowedForAuthorization(name,{authority:'loopback-anonymous'}),false);
    assert.equal(isMcpToolAllowedForAuthorization(name,{authority:'self-referential-read-only'}),false);
  }
  assert.deepEqual(filterMcpToolsForAuthorization(names.map(name=>({name})),auth).map(t=>t.name),names);
});
test('non-live DOM: Ledger opens empty, preserves project choices, connects through Vault and renders Costs',async t=>{
  const f=fixture(t);seed(f);
  const dom=new JSDOM('<!doctype html><body><div class="canvas-zone"></div><main id="ledger-mode-panel"></main><button id="coord-mode-btn-ledger" class="coord-mode-btn"></button><div id="costs"></div></body>',{url:'http://localhost/'});
  const saved=Object.fromEntries(['window','document','localStorage','fetch','Event','showMissionControlMode','openVaultModal'].map(key=>[key,globalThis[key]]));
  const requests=[],vault=[];
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,Event:dom.window.Event,
    showMissionControlMode:()=>{},openVaultModal:async value=>{vault.push(value);document.body.insertAdjacentHTML('beforeend','<input id="vf-service">');},
    fetch:async url=>{requests.push(String(url));if(String(url)==='/api/ledger/credentials')return new Response(JSON.stringify({candidates:[]}));const qs=new URL(url,'http://localhost').searchParams;const data=f.view({month:qs.get('month'),project:qs.get('project')});return new Response(JSON.stringify({...data,vendors:data.vendors.map(v=>({...v,pollerInstalled:v.id==='neon'}))}));}});
  try {
    enterLedgerMode();await settle();
    const host=document.getElementById('ledger-mode-panel');assert.equal(host.classList.contains('active'),true);assert.match(host.textContent,/No actual expense has been confirmed/);
    host.querySelector('[data-ledger-month]').value=month;host.querySelector('[data-ledger-month]').dispatchEvent(new dom.window.Event('change',{bubbles:true}));await settle();
    host.querySelector('[data-ledger-row$="|beta"]').click();await settle();
    host.querySelector('[data-ledger-open-project="beta"]').click();await settle();assert.match(requests.at(-1),/project=beta/);
    const select=host.querySelector('[data-ledger-project]');select.value='alpha';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await settle();
    assert.equal(host.querySelector('[data-ledger-project]').options.length,2,'other registered projects remain selectable');
    assert.match(requests.at(-1),/project=alpha/);assert.match(host.textContent,/\$60\.00 of \$100\.00 assigned/);
    host.querySelector('[data-ledger-view="Connections"]').click();await settle();assert.ok(!requests.at(-1).includes('project='));
    assert.ok([...host.querySelectorAll('[data-ledger-test], [data-ledger-source-refresh]')].every(button=>button.disabled));
    const keyButton=host.querySelector('[data-ledger-key]');keyButton.click();await settle();assert.deepEqual(vault,[null]);
    assert.equal(document.getElementById('vf-service').value,keyButton.dataset.ledgerKey);assert.ok(getLedgerVendors().some(v=>v.serviceRegistryKey===keyButton.dataset.ledgerKey),'the Vault key name comes from the Service Registry');
    await loadLedgerCosts('alpha',document.getElementById('costs'));assert.match(document.getElementById('costs').textContent,/\$60\.00 of \$100\.00 assigned/);
    exitLedgerMode();assert.equal(host.classList.contains('active'),false);assert.equal(document.querySelector('.canvas-zone').style.display,'');
  }finally{Object.assign(globalThis,saved);dom.window.close();}
});
test('static dashboard wiring, all inline scripts parse and the MCP inventory classifies both tools as reads',()=>{
  const html=readFileSync(new URL('../src/dashboard.html',import.meta.url),'utf8');
  assert.ok(html.indexOf('id="coord-mode-btn-security"')<html.indexOf('id="coord-mode-btn-ledger"'));
  assert.ok(html.indexOf('id="coord-mode-btn-ledger"')<html.indexOf('id="coord-mode-btn-memtrace"'));
  for(const text of ['id="ledger-mode-panel"','modules/ledger-mode.js',"innerTab === 'costs'",'window.loadLedgerCosts(slug, el)','window.OrbitLedger.renderSpend(d?.spend)',"ledger: ['ledger-mode-panel'"])assert.ok(html.includes(text),text);
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/\bsrc\s*=/.test(match[1]) && !/application\/json/.test(match[1]))parse(match[2],{ecmaVersion:'latest',sourceType:/type=["']module/.test(match[1])?'module':'script',allowReturnOutsideFunction:true});
  const names=extractBuiltInMcpToolNames(fileURLToPath(new URL('..',import.meta.url)));
  for(const name of ['orbit_ledger_summary','orbit_ledger_project']){assert.ok(names.includes(name));assert.ok(MCP_READ_TOOL_NAMES.has(name));}
  assert.throws(()=>monthWindow('2026-99'));
});

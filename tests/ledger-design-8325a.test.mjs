import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {JSDOM} from 'jsdom';
import {openLedger} from '../src/ledger/store.js';
import {createLedgerService,createPrimaryLedgerService} from '../src/ledger/service.js';
import {createLedgerRelay} from '../src/ledger/relay.js';
import {createLedgerToolCategory} from '../src/mcp-tools/ledger.js';
import * as L from '../src/modules/ledger-mode.js';
import {ledgerContrastMeasurements} from '../scripts/qa/ledger-contrast.mjs';

const month='2026-09',now=new Date('2026-10-18T12:00:00Z');
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-design-8325a-')),path=join(dir,'ledger.db'),store=openLedger(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.putSource({id:'bill',vendor:'github',vendor_account:'sample'});
  const entry=(id,extra={})=>({external_id:id,kind:'charge',category:'hosting',amount_minor:100,currency:'USD',basis:'billed',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'netAmount',period_start:month+'-01',period_end:'2026-10-01',finality:'final',...extra});
  store.importWindow({sourceId:'bill',period:month,complete:true,entries:[
    ...Array.from({length:405},(_,i)=>entry('usage-'+i,{basis:'effective',amount_fidelity:'metered',rate_version:'fixture-v1',monetary_evidence:'usage_value'})),
    entry('expense-a'),entry('expense-b',{amount_minor:200}),entry('expense-c',{currency:'EUR'}),
    entry('income',{kind:'revenue',category:'revenue',amount_minor:900}),
    entry('income-refund',{kind:'refund',against_kind:'revenue',category:'revenue',amount_minor:-100}),
  ]});
  const service=createLedgerService({open:()=>openLedger(path,{readonly:true}),projects:()=>['alpha'],now:()=>now});
  return {store,service};
}
const doc=html=>new JSDOM(html).window.document;

test('allocation badge counts actual expenses; distinct source pages conserve every record and evidence',async t=>{
  const f=fixture(t),data=f.service.summary({month});
  assert.deepEqual([data.unallocated_count,data.unallocated_income_count,data.unallocated_non_actual_count,data.unallocated_source_count],[3,2,405,410]);
  const before=f.store.reconcile();
  const seen=new Set();
  for(const [projection,count] of [['expense',3],['income',2],['non_actual',405]]) {
    let after=0,n=0;
    do {
      const page=f.service.lines({month,project:'Unallocated',projection,after,limit:2});
      assert.ok(page.lines.length<=2);
      for(const line of page.lines) {
        assert.ok(!seen.has(line.id));seen.add(line.id);n++;
        assert.ok(line.amount_field && line.monetary_evidence,'raw evidence survives filtered paging');
        assert.equal(line.financial_class,projection==='non_actual'?'non_actual':'actual');
        assert.equal((line.against_kind || line.kind)==='revenue',projection==='income');
      }
      after=page.next;
    }while(after);
    assert.equal(n,count);
  }
  assert.equal(seen.size,410);assert.deepEqual(f.store.reconcile(),before);
  assert.throws(()=>f.service.lines({month,projection:'guess'}),/valid Ledger projection/);
  const ui=doc(L.renderUnallocated(data));
  assert.match(ui.querySelector('[data-ledger-allocation-scope="expense"]').textContent,/Review 3 actual expense records/);
  assert.match(ui.querySelector('[data-ledger-allocation-scope="non_actual"]').textContent,/Review 405 source records/);
  assert.equal(ui.querySelector('[data-ledger-allocation-scope="non_actual"] .lg-fig'),null);
  const primary=createLedgerToolCategory({service:f.service,config:{projects:{alpha:{}}}});
  const relay=createLedgerRelay({primaryId:()=> 'primary',forward:(_id,name,args)=>primary.execute(name,args,{options:{authorization:{authority:'operator'}}})});
  const secondary=createPrimaryLedgerService({service:{},isPrimary:()=>false,relaySummary:relay});
  const page=await secondary.lines({month,project:'Unallocated',projection:'expense',limit:2});
  assert.equal(page.lines.length,2);assert.ok(page.lines.every(r=>r.financial_class==='actual'));
});

test('financial states precede supplementary evidence; currency groups, zero rows, native summary and header capabilities',t=>{
  const f=fixture(t),base=f.service.summary({month});
  const usage={...base,aggregates:base.aggregates.filter(r=>r.financial_class!=='actual'),groups:[],non_actual:[
    {currency:'USD',reason:'usage_value',amount_minor:1248229},{currency:'USD',reason:'amount_estimate',amount_minor:0},
    {currency:'EUR',reason:'expected_renewal',amount_minor:1800}],financial_coverage:{status:'unconfirmed'}};
  const d=doc(L.renderFleet(usage,{now}));
  const vendors=doc(L.renderVendors(base,{now}));
  for(const button of vendors.querySelectorAll('.lg-supplement [data-ledger-lines]')) {
    const args=JSON.parse(button.dataset.ledgerLines);
    assert.ok(args.source_id || args.internal,'vendor evidence must retain its source scope');
  }
  assert.ok(d.querySelector('.lg-financial-state').compareDocumentPosition(d.querySelector('.lg-supplement')) & 4);
  assert.equal(d.querySelector('.lg-supplement').open,false);
  assert.match(d.querySelector('.lg-financial-state').textContent,/Billing coverage is incomplete/);
  assert.equal(d.querySelector('.lg-financial-state [data-ledger-view]').dataset.ledgerView,'Connections');
  assert.equal(d.querySelectorAll('.lg-supplement-currency').length,2);
  assert.doesNotMatch(d.querySelector('.lg-supplement').textContent,/Amount estimates|\$0\.00|Net|spent/);
  assert.match(d.querySelector('.lg-supplement').textContent,/\$12,482\.29/);
  assert.equal(JSON.parse(d.querySelector('.lg-supplement [data-ledger-lines]').dataset.ledgerLines).projection,'non_actual');
  const zero=doc(L.renderFleet({...usage,financial_coverage:{status:'complete'}},{now}));
  assert.match(zero.querySelector('.lg-financial-state').textContent,/No charges in this complete report/);
  assert.equal(zero.querySelector('.lg-financial-state [data-ledger-view]'),null);
  const fresh=doc(L.renderFleet({...base,empty:true,sources:[],months:[],trends:[],aggregates:[],non_actual:[]},{now}));
  assert.match(fresh.body.textContent,/Connect your first source/);
  for(const state of [d,zero,fresh,doc(L.renderFleet(base,{now}))]) {
    assert.equal(state.querySelectorAll('.lg-statement-head [data-ledger-period]').length,2);
    assert.equal(state.querySelector('input[data-ledger-month]').type,'month');
    assert.ok(state.querySelector('[data-ledger-export]'));assert.ok(state.querySelector('[data-ledger-refresh]'));
    assert.equal(state.querySelector('[data-ledger-period]').hasAttribute('aria-pressed'),true);
  }
});

test('controller keeps financial and retained pages independent, replaces next/first page, and navigates Connections',async t=>{
  const f=fixture(t),dom=new JSDOM('<div class="canvas-zone"></div><main id="ledger-mode-panel"></main>',{url:'http://localhost'});
  const names=['window','document','localStorage','fetch','Event','FormData'],saved=Object.fromEntries(names.map(n=>[n,globalThis[n]]));
  const calls=[];
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,localStorage:dom.window.localStorage,Event:dom.window.Event,FormData:dom.window.FormData,
    fetch:async url=>{const u=new URL(url,'http://localhost'),args=Object.fromEntries(u.searchParams);calls.push(u);
      return new Response(JSON.stringify(u.pathname.endsWith('/lines')?f.service.lines(args):u.pathname.endsWith('/renewals')?[]:f.service.summary(args)));}});
  localStorage.setItem('orbit-ledger-tour-dismissed','1');
  t.after(()=>{L.exitLedgerMode();Object.assign(globalThis,saved);dom.window.close();});
  const settle=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));};
  L.enterLedgerMode();await settle();
  const h=document.querySelector('main'),picker=h.querySelector('[data-ledger-month]');picker.value=month;picker.dispatchEvent(new Event('change',{bubbles:true}));await settle();
  assert.equal(h.querySelector('.lg-tab .cnt').textContent,'3');
  h.querySelector('.lg-supplement summary').click();assert.equal(h.querySelector('.lg-supplement').open,true);
  h.querySelector('.lg-supplement summary').click();assert.equal(h.querySelector('.lg-supplement').open,false);
  h.querySelector('[data-ledger-view="Unallocated & rules"]').click();await settle();
  const expense=h.querySelector('[data-ledger-allocation-scope="expense"]');expense.querySelector('[data-ledger-lines]').click();await settle();
  assert.equal(expense.querySelectorAll('[data-ledger-entry]').length,3);
  const retained=h.querySelector('[data-ledger-allocation-scope="non_actual"]');retained.querySelector('[data-ledger-lines]').click();await settle();
  assert.equal(retained.querySelectorAll('[data-ledger-entry]').length,200);
  const button=label=>[...retained.querySelectorAll('[data-ledger-lines]')].find(n=>n.textContent.includes(label));
  button('Next').focus();button('Next').click();await settle();assert.equal(retained.querySelectorAll('[data-ledger-entry]').length,200);
  assert.equal(document.activeElement,retained.querySelector('[data-ledger-page]'),'keyboard focus survives replacing the page action');
  button('Next').click();await settle();assert.equal(retained.querySelectorAll('[data-ledger-entry]').length,5);
  button('First').click();await settle();assert.equal(retained.querySelectorAll('[data-ledger-entry]').length,200);
  assert.equal(expense.querySelectorAll('[data-ledger-entry]').length,3);
  assert.ok(calls.filter(u=>u.pathname.endsWith('/lines')).every(u=>['expense','non_actual'].includes(u.searchParams.get('projection'))));
  h.querySelector('[data-ledger-view="Connections"]').click();await settle();assert.equal(h.querySelector('.lg-h1').textContent,'Connections');
});

test('static responsive layout follows shell variables and uses only token colors',()=>{
  const css=readFileSync(new URL('../src/modules/ledger-mode.css',import.meta.url),'utf8');
  assert.doesNotMatch(css,/#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.match(css,/margin-left:var\(--sidebar-width\);margin-right:var\(--canvas-margin-right\)/);
  assert.match(css,/@container ledger \(max-width:520px\)/);
  assert.match(css,/\.lg-month:focus-within/);assert.match(css,/color-scheme:dark/);
  assert.match(css,/\.lg-supplement>summary\{[^}]*padding:12px 16px/);
  assert.match(css,/\.lg-financial-state \.lg-empty\{padding:20px/);
  const renderer=readFileSync(new URL('../src/modules/ledger-mode.js',import.meta.url),'utf8');
  assert.doesNotMatch(renderer,/from ['"]\.\.\/ledger\//,'dashboard only serves browser modules from /modules/:file');
});

test('measured text token pairs reach 4.5:1 in light and dark, including tinted status backgrounds',t=>{
  const rows=ledgerContrastMeasurements();
  for(const row of rows)assert.ok(row.ratio>=4.5,JSON.stringify(row));
  t.diagnostic(JSON.stringify(rows));
  if(process.env.ORBIT_LEDGER_SWEEP_EXPORT_DIR) {
    const out=resolve(process.env.ORBIT_LEDGER_SWEEP_EXPORT_DIR);mkdirSync(out,{recursive:true});
    writeFileSync(join(out,'contrast.json'),JSON.stringify({method:'static sRGB token arithmetic; browser computed contrast pending',rows},null,2));
  }
});

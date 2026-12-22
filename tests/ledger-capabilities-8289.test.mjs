import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { openLedger } from '../src/ledger/store.js';
import { createLedgerService } from '../src/ledger/service.js';
import { createLedgerRuntime } from '../src/ledger/runtime.js';
import { getLedgerVendors } from '../src/mcp-registry.js';
import { renderAllocation,renderConnections,renderVendors,renderSubscriptions,renderFleet,renderLedgerGuide,renderUnallocated } from '../src/modules/ledger-mode.js';

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-cards-')),path=join(dir,'ledger.db');
  const open=()=>openLedger(path),store=open();
  const runtime=createLedgerRuntime({open,isPrimary:()=>true});
  const service=createLedgerService({open,runtime,projects:()=>['alpha'],now:()=>new Date('2026-01-10')});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,runtime,service,view:()=>service.summary({month:'2026-01'})};
}
const documentOf=html=>new JSDOM(html).window.document;

test('installed pollers and billing capability gate Test, Enable, Refresh and scheduling honestly',async t=>{
  const {store,runtime,service,view}=setup(t);
  assert.deepEqual(runtime.installedVendors().sort(),['cloudflare','github','marketing','neon','railway','stripe']);
  for(const vendor of ['vercel','neon'])store.putSource({id:vendor,vendor,vendor_account:'account',enabled:0});
  let data=view(),doc=documentOf(renderConnections(data));
  assert.equal(doc.querySelector('[data-ledger-test="vercel"]'),null);
  assert.equal(doc.querySelector('[data-ledger-test="neon"]').disabled,false);
  assert.notEqual(doc.querySelector('[data-ledger-source-refresh="neon"]')?.disabled,false,'Refresh is absent or disabled before billing is tested and enabled');
  assert.doesNotMatch(doc.body.textContent,/First import scheduled/);
  store.db.prepare('UPDATE ledger_sources SET connection_ok=1,resources_ok=1 WHERE id=?').run('neon');
  data=view();doc=documentOf(renderConnections(data));
  assert.match(doc.body.textContent,/Connected to Neon \u2014 billing amounts unavailable/);
  assert.match(doc.body.textContent,/Orbit can see this account's projects, but cannot confirm its billed total/);
  assert.equal(doc.querySelector('[data-ledger-enable="neon"]').disabled,true);
  assert.equal(documentOf(renderVendors(data)).querySelector('form[data-ledger-form="backfill"] button').disabled,true);
  assert.doesNotMatch(renderVendors(data),/First import scheduled/);
  store.db.prepare('UPDATE ledger_sources SET connection_ok=0,last_error=? WHERE id=?').run('<img src=x> refused','neon');
  assert.match(renderConnections(view()),/&lt;img/);
  const result=JSON.stringify({connection:{valid:true},resources:{discovered:[]},billing:{available:true}});
  store.db.prepare('UPDATE ledger_sources SET connection_ok=1,billing_ok=1,test_result=?,enabled=1,last_error=NULL WHERE id=?').run(result,'neon');
  doc=documentOf(renderConnections(view()));
  assert.equal(doc.querySelector('[data-ledger-source-refresh="neon"]').disabled,false);
  assert.match(doc.body.textContent,/First import scheduled for 03:00/);
  const withoutPoller={...view(),vendors:view().vendors.map(v=>({...v,pollerInstalled:false}))};
  assert.notEqual(documentOf(renderConnections(withoutPoller)).querySelector('[data-ledger-source-refresh="neon"]')?.disabled,false);
  assert.equal(documentOf(renderVendors(withoutPoller)).querySelector('[data-ledger-source-refresh="neon"]').disabled,true);
  assert.doesNotMatch(renderVendors(withoutPoller),/First import scheduled/);
  store.db.prepare('UPDATE ledger_sources SET connection_ok=1,billing_ok=1,test_result=? WHERE id=?').run(result,'vercel');
  await assert.rejects(service.manage('enable',{id:'vercel',enabled:true}),/not available yet/);
  assert.equal((await service.manage('enable',{id:'vercel',enabled:false})).enabled,false);
});

test('each renewal and immutable occurrence exposes its own money and both evidence marks',t=>{
  const {store,view,service}=setup(t);
  store.setSubscription({id:'sub',vendor:'Example',vendor_account:'account',project:'alpha',amount_minor:2000,currency:'USD',cadence:'monthly',start_date:'2026-01-01'});
  store.materialise('sub','2026-01-01');
  store.setSubscription({id:'sub',amount_minor:3000});
  const data=view(),occurrence=data.subscriptions[0].occurrences[0];
  assert.equal(occurrence.amount_minor,2000);
  assert.equal(occurrence.amount_fidelity,'expected');assert.deepEqual(occurrence.allocation_fidelity,['rule']);
  for(const renewal of data.renewals) {
    assert.equal(renewal.amount_minor,3000);assert.equal(renewal.currency,'USD');
    assert.equal(renewal.amount_fidelity,'expected');assert.equal(renewal.allocation_fidelity,'rule');
  }
  const doc=documentOf(renderSubscriptions(data)),line=doc.querySelector('[data-ledger-sub="sub"]');
  for(const copy of ['USD','payment has not been confirmed'])assert.ok(line.textContent.includes(copy),copy);
  const chip=line.querySelector('.lg-occ'),labels=[...chip.querySelectorAll('[aria-label]')].map(n=>n.getAttribute('aria-label'));
  assert.ok(chip.textContent.includes('$20.00 USD'),'the recorded occurrence keeps its own amount');
  assert.deepEqual(labels,['Expected','Split by a rule']);
  assert.equal(line.querySelector('[title]'),null);
  const reconciliation=data.reconciliation[0];assert.deepEqual(reconciliation.allocation_fidelity,['rule']);
  assert.doesNotMatch(renderUnallocated(data),/totals reconciled|No attribution evidence/);
});

test('Fleet expansion preserves vendor evidence and 90-day gaps without invented zero charges',t=>{
  const {store,view,service}=setup(t);
  let doc=documentOf(renderFleet(view()));
  assert.match(doc.body.textContent,/No recorded spending yet/);
  assert.equal(doc.querySelector('circle'),null);assert.doesNotMatch(doc.body.textContent,/\$0\.00/);
  store.setSubscription({id:'sub',vendor:'<vendor>',project:'alpha',amount_minor:1234,currency:'USD',cadence:'once',start_date:'2026-01-02'});
  store.materialise('sub','2026-01-02');
  assert.deepEqual(view().groups,[],'expected schedule is not financial evidence');
  store.putSource({id:'bill',vendor:'example',vendor_account:'account'});
  store.importWindow({sourceId:'bill',period:'2026-01',complete:true,entries:[{external_id:'invoice',kind:'charge',category:'ai',amount_minor:1234,currency:'USD',basis:'billed',amount_fidelity:'invoice',monetary_evidence:'invoice',amount_field:'invoice.total',finality:'unknown',period_start:'2026-01-02',period_end:'2026-02-01',allocation:{basis:'vendor',projects:['alpha']}}]});
  const data=view(),row=data.groups[0].rows.find(r=>r.project==='alpha');
  assert.equal(row.vendors[0].amount_minor,1234);
  assert.equal(row.sparkline.start,'2025-11-03');assert.equal(row.sparkline.end,'2026-02-01');
  assert.deepEqual(row.sparkline.points.map(p=>p.day),['2026-01-02']);
  doc=documentOf(renderFleet(data));
  assert.equal(doc.querySelectorAll('circle').length,1);
  const key=doc.querySelector('[data-ledger-row$="|alpha"]').dataset.ledgerRow;
  const expansion=documentOf(renderFleet(data,{expanded:key})).querySelector('tr.det');
  assert.ok(expansion);assert.match(expansion.textContent,/By vendor/);assert.match(expansion.textContent,/−\$12\.34/);
  assert.doesNotMatch(doc.body.innerHTML,/<vendor>/);
  assert.match(doc.querySelector('svg.lg-spark').getAttribute('aria-label'),/gaps have no recorded data/);
  const later=service.summary({month:'2026-02'});
  assert.equal(later.empty,true);
  assert.equal(documentOf(renderFleet(later)).querySelectorAll('circle').length,1,'previous recorded days remain visible in an empty selected month');
});

test('guides share Registry setup and all new styling inherits light and dark theme tokens',()=>{
  const vendors=getLedgerVendors(),github=vendors.find(v=>v.id==='github');
  assert.deepEqual(github.accountKinds,['personal','organization']);
  assert.match(github.keyType,/classic/);assert.match(github.setupNote,/\/users\/\{username\}/);
  for(const vendor of vendors) {
    const doc=documentOf(renderLedgerGuide(vendor));
    assert.ok(doc.body.textContent.includes(vendor.minimumScope));
    assert.ok(doc.body.textContent.includes(vendor.billingUnavailableExplanation));
  }
  // #8302: every Ledger color is a canonical parchment token (dark values come
  // from :root.dark in theme-tokens.css) or a color-mix() of them.
  const css=readFileSync(new URL('../src/modules/ledger-mode.css',import.meta.url),'utf8');
  assert.match(css,/--lg-bg:var\(--parchment-background\)/);assert.doesNotMatch(css,/#[0-9a-f]{3,8}|rgba?\(/i);
});

test('superseding metered bills retain their own evidence in both theme containers',t=>{
  const {store,view,service}=setup(t);
  store.setSubscription({id:'sub',vendor:'neon',vendor_account:'account',project:'alpha',amount_minor:2000,currency:'USD',cadence:'monthly',start_date:'2026-01-01'});
  store.materialise('sub','2026-01-01');
  store.putSource({id:'bill',vendor:'neon',vendor_account:'account',enabled:0});
  store.importWindow({sourceId:'bill',period:'2026-01',complete:true,entries:[{
    external_id:'metered',kind:'charge',category:'infra',service:'database',amount_minor:1500,currency:'USD',basis:'billed',
    amount_fidelity:'metered',amount_field:'quantity',quantity:1,unit:'hours',rate_version:'dated-rate',finality:'provisional',
    period_start:'2026-01-01',period_end:'2026-02-01',
    bill_match:{subscription_id:'sub',period_start:'2026-01-01',period_end:'2026-02-01'},
  }]});
  const data=view();
  for(const theme of ['light','dark']) {
    const doc=documentOf(`<main class="${theme}">${renderSubscriptions(data)}${renderVendors(data)}</main>`);
    const row=doc.querySelector('[data-ledger-sub="sub"]'),occurrence=row.querySelector('.lg-occ');
    assert.match(occurrence.textContent,/\$20\.00 USD/);assert.match(occurrence.textContent,/replaced by a measured charge \$15\.00/);
    const labels=[...occurrence.querySelectorAll('[aria-label]')].map(n=>n.getAttribute('aria-label'));
    assert.deepEqual(labels,['Expected','Split by a rule','Measured','Not assigned to an app']);
    assert.match(row.textContent,/payment has not been confirmed/);
    assert.equal(doc.querySelector('.lg-superseded'),null,'summary defers line evidence');
    const line=service.lines({month:'2026-01',source_id:'bill'}).lines[0];
    assert.match(renderAllocation(line,data),/dated-rate/);assert.equal(line.amount_fidelity,'metered');
    assert.doesNotMatch(doc.body.textContent,/\$15(\.00)? billed|replaced by the bill/);
  }
});

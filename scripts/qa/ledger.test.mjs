// Universal offline QA. Run both modes, or select one via --test-name-pattern.
// node scripts/run-electron-node-test.mjs scripts/qa/ledger.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openLedger } from '../../src/ledger/store.js';
import { createLedgerRuntime } from '../../src/ledger/runtime.js';
import { buildLedgerView } from '../../src/ledger/views.js';
import { renderLedgerPanel } from '../../src/modules/ledger-mode.js';
import { getLedgerVendors } from '../../src/mcp-registry.js';
import { METRIC_VERSION } from '../../src/ledger/metrics.js';

function database(t,includeFixtures=false) {
  const dir=mkdtempSync(join(tmpdir(),'orbit-ledger-qa-')),path=join(dir,'ledger.db');
  const open=()=>openLedger(path,{includeFixtures}),store=open();
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {path,open,store};
}
test('empty vault mode: A2 empty state has no invented zero amounts',t=>{
  const {store}=database(t);
  // An independent Ledger and no credential resolver: no user Vault is opened.
  const data=buildLedgerView(store,{month:'2026-01',projects:['alpha','beta'],vendors:getLedgerVendors()});
  assert.equal(data.empty,true);assert.equal(data.sources.length,0);
  const html=renderLedgerPanel(data,'Fleet statement');assert.match(html,/No recorded spending yet/);assert.doesNotMatch(html,/\$0\.00/);
});
test('fixture mode: test → discover → poll → upsert → allocate → rollup → reconcile → views, partial-page preservation and live exclusion',async t=>{
  const {path,open,store}=database(t,true);let fail=false,amount=10000;
  const runtime=createLedgerRuntime({open,isPrimary:()=>true,now:()=>new Date('2026-01-02T12:00:00Z'),
    fixtureCredential:()=>({failSecondPage:fail,amount})});
  for(const account of ['one','two'])store.putSource({id:`fixture:${account}`,vendor:'fixture',vendor_account:account,is_fixture:1,enabled:0});
  const capability=await runtime.test('fixture:one',{fixtureOnly:true});
  assert.equal(capability.connection.valid,true);assert.equal(capability.resources.discovered.length,1);assert.equal(capability.billing.available,true);
  assert.ok(capability.billing.amount_field);assert.ok(capability.billing.finality_marker);
  store.putRule({id:'fixture-rule',vendor:'fixture',basis:'even',projects:['alpha','beta'],version:'1'});
  for(const id of ['fixture:one','fixture:two'])assert.equal((await runtime.refresh(id,'2026-01',{fixtureOnly:true})).complete,true);
  const count=()=>store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n;
  assert.equal(count(),2);await runtime.refresh('fixture:one','2026-01',{fixtureOnly:true});assert.equal(count(),2);
  store.setSubscription({id:'fixture:subscription',vendor:'fixture',vendor_account:'one',amount_minor:9000,currency:'USD',cadence:'monthly',start_date:'2026-01-01',project:'alpha'});
  store.materialise('fixture:subscription','2026-01-01');
  const bill=store.db.prepare("SELECT * FROM ledger_entries WHERE source_id='fixture:one'").get();
  store.importWindow({sourceId:'fixture:one',period:'2026-01',complete:true,entries:[{...bill,allocation:JSON.parse(bill.allocation_spec || 'null'),bill_match:{subscription_id:'fixture:subscription',period_start:'2026-01-01',period_end:'2026-02-01'}}]});
  assert.ok(store.db.prepare('SELECT superseded_by FROM ledger_subscription_occurrences').get().superseded_by);
  assert.ok(store.reconcile().every(row=>row.ok && row.drift_minor===0));assert.equal(store.reconcile().length,2);
  assert.deepEqual(store.rollups(),store.statement());
  let view=buildLedgerView(store,{month:'2026-01',projects:['alpha','beta'],vendors:getLedgerVendors()});
  assert.equal(view.groups[0].total.amount_minor,20000);assert.equal(view.sources[0].periods[0].coverage,'complete');
  assert.match(renderLedgerPanel(view,'Subscriptions'),/replaced by (the bill|a [a-z ]+ charge) \$100\.00/,'the register shows the superseded expectation beside the imported bill');
  assert.equal(view.sources[0].periods[1].coverage,'not_imported');
  const before=store.entries();fail=true;amount=1;
  assert.equal((await runtime.refresh('fixture:one','2026-01',{fixtureOnly:true})).complete,false);assert.deepEqual(store.entries(),before);
  view=buildLedgerView(store,{month:'2026-01',projects:[],vendors:[]});assert.equal(view.sources[0].periods[0].coverage,'partial');
  assert.match(renderLedgerPanel(view,'Vendor view'),/partial/);
  assert.throws(()=>store.putSource({id:'fixture:one',enabled:1}),/cannot be enabled/);
  assert.throws(()=>store.db.prepare("UPDATE ledger_sources SET enabled=1 WHERE id='fixture:one'").run(),/cannot be enabled/);
  await assert.rejects(()=>runtime.refresh('fixture:one','2026-01'),/cannot be refreshed live/);
  assert.throws(()=>store.putSource({id:'live-fixture',vendor:'fixture'}),/Fixture vendor/);
  const live=openLedger(path);try {
    const liveView=buildLedgerView(live,{month:'2026-01',projects:[],vendors:[]});assert.equal(liveView.empty,true);assert.equal(liveView.sources.length,0);assert.equal(live.entries().length,0);assert.equal(live.rollups().length,0);
  }finally{live.close();}
  // Missing project metric remains fully Not assigned, even with an even rule
  // elsewhere. A metric rule never falls back to another rule or metric.
  store.deleteRule('fixture-rule');
  store.putRule({id:'metric',vendor:'fixture',service:'hosting',basis:'metric',projects:['alpha','beta'],metric_name:'requests',metric_version:METRIC_VERSION,version:'1'});
  assert.equal(store.statement()[0].orbit_project,'Unallocated');assert.match(store.entries()[0].unallocated_reason,/incomplete/);
});

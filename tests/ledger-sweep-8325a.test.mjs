import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,relative,sep} from 'node:path';
import {buildLedgerSweepBundle,CAPTURE_INSTANT} from '../scripts/qa/ledger-sweep-fixture.mjs';
import {createLedgerSweepServer} from '../scripts/qa/ledger-sweep-server.mjs';
import {ledgerContrastMeasurements} from '../scripts/qa/ledger-contrast.mjs';
import {renderCosts,loadLedgerLineGroup,renderLedgerPanel,renderConnections} from '../src/modules/ledger-mode.js';
import {JSDOM} from 'jsdom';

const require=createRequire(import.meta.url);
test('durable Ledger map declares all sections, states and profiles; never falls back to production',()=>{
  const key=require.resolve('../.sweep/ledger.surfaces.cjs');
  const saved={url:process.env.ORBIT_LEDGER_SWEEP_URL,profile:process.env.ORBIT_LEDGER_SWEEP_PROFILE};
  try {
    delete process.env.ORBIT_LEDGER_SWEEP_URL;
    assert.throws(()=>require(key),/no production fallback/);
    process.env.ORBIT_LEDGER_SWEEP_URL='https://example.com/';
    assert.throws(()=>require(key),/isolated loopback/);
    process.env.ORBIT_LEDGER_SWEEP_URL='http://127.0.0.1:62117/';
    for(const profile of ['desktop','tablet','mobile','costs','zoom-125','zoom-150','zoom-200']) {
      process.env.ORBIT_LEDGER_SWEEP_PROFILE=profile;delete require.cache[key];
      const {TARGET,SURFACES}=require(key);
      assert.equal(TARGET.dispatchEnabled,false);assert.equal(TARGET.auth.strategy,'publicOnly');
      assert.equal(new Set(SURFACES.map(s=>s.id)).size,SURFACES.length);
      for(const surface of SURFACES) {
        assert.equal(surface.public,true);assert.ok(surface.functional.assertions.length);
        assert.ok(surface.reference===false || surface.mockupFile);
        if(surface.mockupFile) {
          const html=readFileSync(resolve(surface.mockupFile),'utf8');
          assert.doesNotMatch(html,/<script\b|<link\b|<(?:img|iframe)[^>]+src="https?:/i,'static local reference only');
        } else assert.match(surface.referenceSetup,/Approval pending/);
        assert.doesNotMatch(surface.webDriver.drive.toString(),/manageLedger|approveFix|dispatchConvergence|data-ledger-allocate|\/api\/ledger\/manage/);
      }
      assert.ok(SURFACES.some(s=>s.id.includes('complete-zero')));
      assert.ok(SURFACES.some(s=>s.id.includes('usage')));
      const source=SURFACES.find(s=>s.id===(profile==='costs'?'costs-source-page':'usage-source-page'));
      assert.equal(source.functional.assertions.find(a=>a.id==='source-page-label').expected,`${profile==='costs'?1:200} source records on this page`);
      if(profile!=='costs') {
        const middle=SURFACES.find(s=>s.id==='usage-source-middle-page'),last=SURFACES.find(s=>s.id==='usage-source-last-page');
        assert.equal(middle.functional.assertions.find(a=>a.id==='source-page-complete').expected,'200');
        assert.equal(last.functional.assertions.find(a=>a.id==='source-page-complete').expected,'400');
        assert.doesNotMatch(last.webDriver.drive.toString(),/dataset\.ledgerEntry\s*!==/);
      }
      if(profile!=='costs')for(const group of ['Fleet statement','Vendor view','Project statement','Unallocated & rules','Subscriptions','Connections'])assert.ok(SURFACES.some(s=>s.grp===group));
    }
  } finally {
    delete require.cache[key];
    if(saved.url===undefined)delete process.env.ORBIT_LEDGER_SWEEP_URL;else process.env.ORBIT_LEDGER_SWEEP_URL=saved.url;
    if(saved.profile===undefined)delete process.env.ORBIT_LEDGER_SWEEP_PROFILE;else process.env.ORBIT_LEDGER_SWEEP_PROFILE=saved.profile;
  }
});

test('Connections fixture states are synthetic and source pagination replaces each complete page without loss or duplication',async t=>{
  const bundle=buildLedgerSweepBundle();
  for(const state of ['keys','none','scoped','disabled','deleted','unchecked','limited','ready']) {
    const key='connections-'+state,data=bundle.summaries[key]['2026-09'];
    const dom=new JSDOM(renderConnections(data,{credentials:bundle.credentials[key]}));
    assert.equal(dom.window.document.querySelectorAll('.lg-later').length,6);
    if(state==='disabled' || state==='deleted')assert.match(dom.window.document.body.textContent,/Vault entry unavailable/);
    if(state==='limited')assert.match(dom.window.document.body.textContent,/billing_unauthorized/);
    if(state==='ready')assert.equal(dom.window.document.querySelector('[data-ledger-enable]').disabled,false);
    if(state==='unchecked')assert.equal(dom.window.document.querySelectorAll('.lg-cap.wait').length,3);
    dom.window.close();
  }
  const server=createLedgerSweepServer(bundle);server.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}`,data=bundle.summaries['usage-only']['2026-09'];
  const dom=new JSDOM(renderLedgerPanel(data,'Fleet statement'),{url:base}),saved={fetch:globalThis.fetch,document:globalThis.document};
  t.after(async()=>{Object.assign(globalThis,saved);dom.window.close();await new Promise(r=>{server.close(r);server.closeAllConnections();});});
  globalThis.document=dom.window.document;
  globalThis.fetch=(url,options)=>{const u=new URL(url,base);u.searchParams.set('fixtureState','usage-only');return saved.fetch(u,options);};
  const slot=document.querySelector('.lg-supplement [data-ledger-page]'),seen=[];
  for(const [index,count] of [200,200,5].entries()) {
    const button=[...slot.querySelectorAll('[data-ledger-lines]')].find(b=>index===0 || b.textContent.includes('Next'));
    button.focus();const request=loadLedgerLineGroup(button,data);
    assert.equal(slot.getAttribute('aria-busy'),'true');await request;
    assert.equal(slot.getAttribute('aria-busy'),'false');assert.equal(slot.dataset.ledgerAfter,String(index*200));
    assert.equal(slot.querySelector('[data-ledger-page-label]').textContent,`${count} source records on this page`);
    assert.equal(slot._ledgerLines.length,count);assert.equal(document.activeElement,slot);
    seen.push(...slot._ledgerLines.map(row=>row.id));
  }
  assert.equal(seen.length,405);assert.equal(new Set(seen).size,405);
  assert.ok(![...slot.querySelectorAll('button')].some(b=>b.textContent.includes('Next')));
  await loadLedgerLineGroup(slot.querySelector('[data-ledger-lines]'),data);
  assert.equal(slot.dataset.ledgerAfter,'0');assert.equal(slot._ledgerLines.length,200);
});

test('capture fixtures synchronize periods, distinguish complete zero, deny mutations, and serve bounded evidence',async t=>{
  const bundle=buildLedgerSweepBundle();
  assert.equal(bundle.captureInstant,CAPTURE_INSTANT);
  assert.equal(bundle.summaries['usage-only']['2026-09'].non_actual[0].amount_minor,1248229);
  assert.equal(bundle.summaries['usage-only']['2026-09'].financial_coverage.status,'unconfirmed');
  assert.equal(bundle.summaries['complete-zero']['2026-09'].financial_coverage.status,'complete');
  assert.equal(bundle.summaries.empty['2026-09'].financial_coverage.status,'unconfirmed');
  const costs=new JSDOM(renderCosts(bundle.summaries['usage-only']['2026-10-project'],'app-a')).window.document;
  assert.ok(costs.querySelector('.lg-supplement'),'current-month Costs fixture retains allocated usage evidence');
  assert.equal(costs.querySelector('.lg-supplement').open,false);
  for(const states of Object.values(bundle.summaries))for(const data of Object.values(states))assert.equal('lines' in data,false);
  const server=createLedgerSweepServer(bundle);server.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const base=`http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base+'/__ledger_fixture').then(r=>r.json())).captureInstant,CAPTURE_INSTANT);
  for(const method of ['POST','PUT','PATCH','DELETE'])assert.equal((await fetch(base+'/api/ledger/manage',{method})).status,403);
  assert.equal((await fetch(base+'/src/server.js')).status,404);
  assert.equal((await fetch(base+'/vendor/fonts/fonts.css')).status,200);
  assert.equal((await fetch(base+'/src/modules/ledger-projection.js')).status,200);
  assert.equal((await fetch(base+'/src/ledger/actual.js')).status,404);
  const html=await fetch(base+'/').then(r=>r.text());assert.match(html,/2026-10-18T12:00:00\.000Z/);
  const page=await fetch(base+'/api/ledger/lines?month=2026-09&fixtureState=usage-only&projection=non_actual').then(r=>r.json());
  assert.equal(page.lines.length,200);assert.ok(page.next);assert.ok(page.lines.every(r=>r.financial_class==='non_actual'));
  const actual=await fetch(base+'/api/ledger/lines?month=2026-09&fixtureState=usage-only&projection=actual').then(r=>r.json());assert.deepEqual(actual.lines,[]);
  if(process.env.ORBIT_LEDGER_SWEEP_EXPORT_DIR) {
    const out=resolve(process.env.ORBIT_LEDGER_SWEEP_EXPORT_DIR),scratch=resolve('.orbit/tmp');
    const rel=relative(scratch,out);assert.ok(rel && !rel.startsWith('..'+sep) && !resolve(rel).startsWith('..'),'exports must stay in task scratch');
    assert.ok(out.startsWith(scratch+sep),'exports must stay in task scratch');
    mkdirSync(out,{recursive:true});writeFileSync(resolve(out,'bundle.json'),JSON.stringify(bundle));
    writeFileSync(resolve(out,'contrast.json'),JSON.stringify({method:'static token arithmetic; browser computed contrast pending',rows:ledgerContrastMeasurements()},null,2));
    t.diagnostic('Exported isolated Ledger fixture and static contrast measurements');
  }
});

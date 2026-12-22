import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { openLedger } from '../src/ledger/store.js';
import {buildLedgerView} from '../src/ledger/views.js';
import { createLedgerService } from '../src/ledger/service.js';
import { mountLedgerRoutes } from '../src/routes/ledger.js';
import { entriesFromLines,computeStatement } from '../src/modules/ledger-presentation.js';
import { renderLedgerPanel } from '../src/modules/ledger-mode.js';

// Measured active usage cardinality in the operator's Ledger when it stuck.
const USAGE_ROWS=467859;
test('published usage at live cardinality loads through HTTP and renders without expanding every call',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ledger-loading-8306-')),path=join(dir,'ledger.db');
  const store=openLedger(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.putSource({id:'internal:api_usage',vendor:'orbit',vendor_account:'usage'});
  store.db.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<?)
    INSERT INTO ledger_entries(source_id,vendor,vendor_account,external_id,kind,service,category,period_start,period_end,
      amount_minor,currency,basis,amount_fidelity,amount_field,finality,rate_version,import_period,quantity,unit)
    SELECT 'internal:api_usage','openai','usage','call:'||id,'charge','tokens','ai','2026-09-01','2026-09-02',
      id%3,CASE WHEN id%3=0 THEN 'JPY' ELSE 'USD' END,CASE WHEN id%2=0 THEN 'billed' ELSE 'effective' END,
      CASE WHEN id%5=0 THEN 'estimated' ELSE 'metered' END,'cost_usd','unknown',
      CASE WHEN id%7=0 THEN 'rate-v2' ELSE 'rate-v1' END,'2026-09',CASE WHEN id%11=0 THEN NULL ELSE '1' END,'calls' FROM n`).run(USAGE_ROWS);
  // An allocated internal call keeps its true identity, as do vendor bills.
  store.db.prepare(`INSERT INTO ledger_allocations(entry_id,orbit_project,amount_minor,allocation_fidelity,residual) VALUES(1,'alpha',1,'vendor',0)`).run();
  store.putSource({id:'vendor',vendor:'github',vendor_account:'organization'});
  for (const external_id of ['bill-a','bill-b']) store.writeEntry('vendor','2026-09','recorded',{
    external_id,kind:'charge',service:'ci',category:'infra',period_start:'2026-09-01',period_end:'2026-10-01',
    amount_minor:123,currency:'USD',basis:'billed',amount_fidelity:'invoice',amount_field:'netAmount',finality:'final'});
  // Seed the already-published reconciliation, without doing an unrelated
  // per-call import/allocation rebuild in this read-path regression test.
  store.db.exec(`INSERT INTO ledger_reconciliation
    SELECT e.vendor,e.vendor_account,e.currency,e.period_start,e.period_end,e.basis,SUM(e.amount_minor),
      SUM(COALESCE(a.amount_minor,0)),SUM(CASE WHEN a.id IS NULL THEN e.amount_minor ELSE 0 END),0,1
    FROM ledger_entries e LEFT JOIN ledger_allocations a ON a.entry_id=e.id
    GROUP BY e.vendor,e.vendor_account,e.currency,e.period_start,e.period_end,e.basis`);
  const expected=store.db.prepare(`SELECT currency,basis,SUM(amount_minor) amount FROM ledger_entries GROUP BY currency,basis`).all();
  const groupCount=store.db.prepare(`SELECT count(*) n FROM (SELECT currency,basis,amount_fidelity,rate_version FROM ledger_entries
    WHERE source_id='internal:api_usage' AND id<>1 GROUP BY currency,basis,amount_fidelity,rate_version,quantity IS NULL)`).get().n;
  const service=createLedgerService({ledgerPath:path,projects:()=>['alpha']});
  const app=express();
  mountLedgerRoutes(app,{service,projects:()=>['alpha'],requireAuthority:(req,_res,next)=>{req.tokenEntry={scope:'full'};next();}});
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));
  const started=performance.now();
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/ledger/summary?month=2026-09`);
  assert.equal(response.status,200);
  const summary=await response.json();
  assert.equal(summary.lines,undefined);
  const data=buildLedgerView(store,{month:'2026-09',projects:['alpha']});
  const canonical=v=>JSON.stringify(v,(_k,x)=>Array.isArray(x)&&x.every(y=>typeof y==='string')?[...x].sort():x);
  assert.equal(canonical(summary.groups),canonical(data.groups));
  t.diagnostic(`HTTP summary of ${USAGE_ROWS} usage records: ${Math.round(performance.now()-started)}ms; ${data.lines.length} display lines`);
  assert.equal(data.lines.length,groupCount+3);
  const usage=data.lines.filter(l=>l.source_id==='internal:api_usage');
  assert.equal(usage.reduce((n,l)=>n+(l.entry_count || 1),0),USAGE_ROWS);
  assert.ok(usage.some(l=>l.id===1 && l.project==='alpha'));
  assert.ok(usage.filter(l=>l.entry_count>1).every(l=>String(l.id).startsWith('usage:') && l.project==='Unallocated'));
  assert.ok(usage.some(l=>l.entry_count>1 && l.quantity===null),'missing quantity evidence is not merged with measured quantities');
  assert.equal(usage.reduce((n,l)=>n+Number(l.quantity || 0),0),USAGE_ROWS-Math.floor(USAGE_ROWS/11));
  assert.equal(data.lines.filter(l=>l.source_id==='vendor').length,2,'identical vendor dimensions never merge bills');
  assert.equal(store.db.prepare('SELECT count(*) n FROM ledger_entries').get().n,USAGE_ROWS+2,'read leaves all source records intact');
  const entries=entriesFromLines(data.lines);
  for (const row of expected) {
    const group=data.source_groups.find(g=>g.currency===row.currency && g.basis===row.basis);
    assert.equal(group.total.amount_minor,row.amount);
    const statement=computeStatement(entries,data.month,row.currency,{basis:row.basis,projects:['alpha'],projection:'source'});
    assert.equal(statement.tot.net,row.amount ? -row.amount : 0,'presentation preserves source money per currency and basis');
  }
  assert.equal(data.reconciliation.length,expected.length+1);
  assert.ok(data.reconciliation.every(r=>r.ok && r.drift_minor===0));
  for (const view of ['Fleet statement','Vendor view','Unallocated & rules','Subscriptions','Connections']) {
    const html=renderLedgerPanel(data,view,{month:data.month});
    assert.doesNotMatch(html,/aria-busy="true"|role="alert"/);
    if(view==='Unallocated & rules') {
      assert.match(html,/usage records are grouped for display/);
      assert.doesNotMatch(html,/data-ledger-allocate="usage:/,'a grouped display line cannot confirm one representative charge');
    }
  }
});

test('Ledger participates in desktop, collapsed and mobile shell layout and stays left aligned',()=>{
  const dashboard=readFileSync(new URL('../src/dashboard.css',import.meta.url),'utf8');
  const ledger=readFileSync(new URL('../src/modules/ledger-mode.css',import.meta.url),'utf8');
  assert.match(ledger,/#ledger-mode-panel\{[^}]*margin-left:var\(--sidebar-width\);margin-right:var\(--canvas-margin-right\)/);
  assert.match(dashboard,/#security-mode-panel,\s*#ledger-mode-panel\s*\{[^}]*height: 100%/);
  assert.match(dashboard,/#security-mode-panel,\s*#ledger-mode-panel\s*\{[^}]*margin-left: 0 !important/);
  assert.match(ledger,/\.lg-page\{[^}]*margin:0;/);
  assert.match(ledger,/\.lg-empty\{[^}]*align-items:flex-start;text-align:left/);
});

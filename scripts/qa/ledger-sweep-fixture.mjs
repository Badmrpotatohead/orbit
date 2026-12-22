// Disposable synthetic fixtures only. Executed through the Electron test runner,
// then consumed as JSON by the static capture server (no production DB/config).
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildDesignFixture} from '../../tests/helpers/ledger-design-fixture-8302.mjs';
import {openLedger} from '../../src/ledger/store.js';
import {createLedgerService} from '../../src/ledger/service.js';
import {ledgerCredentialCandidates} from '../../src/ledger/credentials.js';
import {credentialMetadataFixture,connectionFixtureStates,connectionFixture,cloudflareConnectionStates,cloudflareConnectionFixture} from '../../tests/helpers/ledger-credentials-fixture-8343.mjs';

export const CAPTURE_INSTANT='2026-10-18T12:00:00.000Z';
export function buildLedgerSweepBundle() {
  const now=new Date(CAPTURE_INSTANT),f=buildDesignFixture({now});
  const temp=mkdtempSync(join(tmpdir(),'ledger-sweep-8325a-')),path=join(temp,'ledger.db'),store=openLedger(path);
  const emptyPath=join(temp,'empty.db'),emptyStore=openLedger(emptyPath);
  try {
    store.putSource({id:'internal:usage',vendor:'sample',vendor_account:'synthetic'});
    for(const period of ['2026-09','2026-10'])store.importWindow({sourceId:'internal:usage',period,complete:true,entries:Array.from({length:405},(_,i)=>({
      external_id:period+'-usage-'+i,kind:'charge',category:'ai',amount_minor:i===404?1248229-404*3000:3000,currency:'USD',basis:'effective',
      amount_fidelity:'metered',amount_field:'imputed_usd',rate_version:'synthetic-v1',monetary_evidence:'usage_value',finality:'unknown',
      period_start:period+'-01',period_end:period==='2026-09'?'2026-10-01':'2026-11-01',
      ...(i===0?{allocation:{basis:'vendor',projects:['app-a']}}:{})}))});
    const usage=createLedgerService({open:()=>openLedger(path,{readonly:true}),projects:()=>['app-a'],vendors:()=>[],now:()=>now});
    const summaries={},records={};
    for(const [state,service] of [['populated',f.service],['usage-only',usage]]) {
      summaries[state]={};records[state]={};
      for(const month of ['2026-09','2026-10']) {
        summaries[state][month]=service.summary({month});
        summaries[state][month+'-project']=service.summary({month,project:'app-a'});
        const lines=[];let after=0;
        do {const page=service.lines({month,after});lines.push(...page.lines);after=page.next;}while(after);
        records[state][month]=lines;
      }
    }
    // Complete-zero and first-install are derived from separate empty stores,
    // not by hiding non-zero accounting rows behind a claimed zero.
    const emptyService=createLedgerService({open:()=>openLedger(emptyPath,{readonly:true}),projects:()=>['app-a'],vendors:()=>[],now:()=>now});
    summaries.empty={};summaries['complete-zero']={};
    for(const month of ['2026-09','2026-10']) {
      summaries.empty[month]=emptyService.summary({month});
      summaries.empty[month+'-project']=emptyService.summary({month,project:'app-a'});
    }
    emptyStore.putSource({id:'billing',vendor:'github',vendor_account:'synthetic'});
    // putSource does not persist probe results; use this synthetic DB only.
    emptyStore.db.prepare('UPDATE ledger_sources SET billing_ok=1,test_result=? WHERE id=?').run(JSON.stringify({resources:{discovered:[]},billing:{available:true,amount_field:'netAmount'}}),'billing');
    for(const month of ['2026-09','2026-10']) {
      emptyStore.importWindow({sourceId:'billing',period:month,entries:[],complete:true});
      summaries['complete-zero'][month]=emptyService.summary({month});
      summaries['complete-zero'][month+'-project']=emptyService.summary({month,project:'app-a'});
    }
    const credentials={};
    const candidates=ledgerCredentialCandidates(credentialMetadataFixture(),['app-a','app-b'],summaries.populated['2026-09'].vendors);
    for(const state of connectionFixtureStates) {
      const key='connections-'+state;summaries[key]={};credentials[key]=connectionFixture(state,summaries.populated['2026-09'],candidates).candidates;
      for(const month of ['2026-09','2026-10'])summaries[key][month]=connectionFixture(state,summaries.populated[month],candidates).data;
    }
    for(const state of cloudflareConnectionStates) {
      const key='connections-cloudflare-'+state;summaries[key]={};credentials[key]=cloudflareConnectionFixture(state,summaries.populated['2026-09']).candidates;
      for(const month of ['2026-09','2026-10'])summaries[key][month]=cloudflareConnectionFixture(state,summaries.populated[month]).data;
    }
    return {contract:'orbit-ledger-isolated-v1',captureInstant:CAPTURE_INSTANT,summaries,records,credentials};
  } finally {store.close();emptyStore.close();rmSync(temp,{recursive:true,force:true});f.close();}
}

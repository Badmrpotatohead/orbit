import { randomUUID } from 'node:crypto';
import { resolveLedgerCredential, remoteOAuthKey } from '../auth/remote-mcp-oauth.js';
import { openLedger } from './store.js';
import { monthWindow, scrubLedger } from './views.js';
import { subscriptionRenewals } from './subscriptions.js';
import * as fixture from './pollers/fixture.js';
import * as stripe from './pollers/stripe.js';
import { splitAllocation } from './allocation.js';
import * as github from './pollers/github.js';
import * as neon from './pollers/neon.js';
import * as railway from './pollers/railway.js';
import * as marketing from './pollers/marketing.js';
import * as cloudflare from './pollers/cloudflare.js';
import { createHash } from 'node:crypto';
import { seedProjectMap,approvedMetric } from './metrics.js';
import { isMainThread } from 'node:worker_threads';
import { ledgerJob } from './worker-client.js';
import { ledgerDb,queueDb } from '../paths.js';
import { importApiUsageWindow } from './adapters/api-usage.js';
import { freezeContext } from './source-identity.js';
import { validDay } from './subscriptions.js';
import { safeEvidence } from './evidence.js';
import { INTERNAL_FEEDS,readInternalWindow,importInternalWindow } from './adapters/readers.js';

const builtinPollers={stripe,github,neon,railway,marketing,cloudflare};
const installedVendors=registry=>Object.entries(registry).filter(([,p])=>p && !p.isFixture && ['test','discover','poll','fixture'].every(k=>typeof p[k]==='function')).map(([id])=>id);

export const INTERNAL_USAGE_SOURCE='internal:api_usage';

// One poll() must drain and check every page before returning complete:true.
// Leases fence publication after expiration; late results never replace a winner.
export function createLedgerRuntime({open=openLedger,resolveCredential=resolveLedgerCredential,
  pollers={},isPrimary=()=>false,nodeId=()=> 'local',now=()=>new Date(),leaseMs=300000,backoffMs=60000,fixtureCredential=()=>null,projectSettings=()=>({}),ledgerPath=ledgerDb,queuePath=queueDb,
  readInternal=(feed,window)=>readInternalWindow(feed,window,{resolveCredential})}={}) {
  if(isMainThread && open===openLedger) {
    const call=(method,args)=>{
      if(!isPrimary()) {
        if(method==='tick')return Promise.resolve([]);
        return Promise.reject(Object.assign(new Error('Ledger writes run on the primary node.'),{status:409}));
      }
      return ledgerJob('runtime',method,args,{ledgerPath,queuePath,settings:projectSettings(),
        node:nodeId(),date:now().toISOString(),leaseMs,backoffMs},resolveCredential);
    };
    const runtime=Object.fromEntries(['test','refresh','refreshAll','backfill','tick','renewals','marketingConnection','marketingDiscover','marketingSelect','marketingDisconnect'].map(method=>[method,(...args)=>call(method,args)]));
    runtime.installedVendors=()=>installedVendors(builtinPollers);
    runtime.start=()=>{const timer=setInterval(()=>void runtime.tick().catch(()=>{}),60000);timer.unref?.();return ()=>clearInterval(timer);};
    return runtime;
  }
  const registry={...builtinPollers,...pollers,fixture};
  // A refresh admitted as primary may finish/release its own existing lease
  // after handoff. New operations are fenced at entry; publication is leased.
  const withStore=fn=>{const store=open();try{return fn(store);}finally{store.close();}};
  const source=id=>withStore(s=>{
    const row=s.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(id);
    return row?.canonical_source_id?s.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(row.canonical_source_id):row;
  });
  const ensurePrimary=()=>{if(!isPrimary())throw Object.assign(new Error('Ledger writes run on the primary node.'),{status:409});};
  const getPoller=row=>{
    const poller=registry[row.vendor];
    if(!poller)throw new Error('Billing import is not available yet');
    if(Boolean(poller.isFixture)!==Boolean(row.is_fixture))throw new Error('Poller namespace mismatch');
    for(const name of ['test','discover','poll','fixture'])if(typeof poller[name]!=='function')throw new Error('Invalid poller contract');
    return poller;
  };
  const credential=async row=>{
    if(row.is_fixture)return freezeContext({source_id:row.id,account_id:row.vendor_account,mode:row.source_mode,fixture:fixtureCredential(row)});
    const ref=freezeContext(JSON.parse(row.credential_ref || 'null'));
    if(!ref?.vault_key || !ref.scope || ref.account_id!==row.vendor_account)throw new Error('Bind a scoped credential reference for this account');
    const value=await resolveCredential(ref);
    if(row.vendor==='marketing') {
      if(!value || value.connection_id!==ref.connection_id || typeof value.token!=='string')throw new Error('Marketing grant binding changed');
      return freezeContext({...ref,...value,source_id:row.id,vendor:row.vendor,account_id:row.vendor_account,mode:row.source_mode,
        account_label:row.display_name});
    }
    if(typeof value!=='string' || !value)throw new Error('The source credential is unavailable');
    return freezeContext({...ref,source_id:row.id,vendor:row.vendor,account_id:row.vendor_account,token:value,
      mode:row.source_mode,metadataOptIn:row.metadata_opt_in===1,registeredProjects:Object.keys(projectSettings()),
      projectMap:withStore(s=>s.db.prepare('SELECT * FROM ledger_project_map WHERE vendor=?').all(row.vendor))});
  };
  const sanitized=(value,key)=>{
    const secret=typeof key==='string'?key:key?.token;
    const visit=item=>{
      if(typeof item==='string')return secret ? item.split(secret).join('[REDACTED]') : item;
      if(Array.isArray(item))return item.map(visit);
      if(item && typeof item==='object')return Object.fromEntries(Object.entries(item).map(([k,v])=>[k,visit(v)]));
      return item;
    };
    return scrubLedger(visit(value));
  };
  const runtime={
    installedVendors:()=>installedVendors(registry),
    marketingConnection({id,resource,label}) {
      ensurePrimary();
      if(typeof label!=='string' || !label.trim() || label.length>160)throw new Error('Name this Marketing grant.');
      return withStore(s=>{s.db.prepare('INSERT INTO ledger_marketing_connections(id,resource,label) VALUES(?,?,?)').run(id,resource,sanitized(label));return {id};});
    },
    async marketingDiscover(id) {
      ensurePrimary();
      const row=withStore(s=>s.db.prepare('SELECT * FROM ledger_marketing_connections WHERE id=?').get(id));
      if(!row)throw new Error('Unknown Marketing connection');
      const c=await resolveCredential({vault_key:remoteOAuthKey(id),scope:marketing.FINANCIAL_SCOPE});
      if(c?.connection_id!==id || c.resource!==row.resource)throw new Error('Marketing grant binding changed');
      const inv=await registry.marketing.discover(c);
      const safe=sanitized(inv,c);
      withStore(s=>s.db.prepare('UPDATE ledger_marketing_connections SET inventory=? WHERE id=?').run(JSON.stringify(safe),id));return safe;
    },
    async marketingSelect({id,accountRef}) {
      ensurePrimary();
      // Discovery is revalidated at selection. No agency-wide default exists.
      const inv=await runtime.marketingDiscover(id),a=inv.accounts.find(a=>a.accountRef===accountRef);
      if(!a || a.provider!=='REDDIT')throw new Error('Explicitly select a supported advertiser account.');
      const key=marketing.accountKey(id,a.provider,a.accountRef);
      return withStore(s=>({id:s.putSource({id:key,vendor:'marketing',vendor_account:key,display_name:`${a.provider} · ${a.label}`,
        credential_ref:{vault_key:remoteOAuthKey(id),scope:marketing.FINANCIAL_SCOPE,account_id:key,connection_id:id,platform:a.provider,advertiser_account:a.accountRef},enabled:0})}));
    },
    marketingDisconnect(id,{remove=false}={}) {
      ensurePrimary();
      return withStore(s=>s.db.transaction(()=>{
        s.db.prepare(`UPDATE ledger_sources SET enabled=0,connection_ok=0,billing_ok=0,lease_owner=NULL,lease_expiry=NULL,last_error='Marketing connection disconnected' WHERE vendor='marketing' AND json_extract(credential_ref,'$.connection_id')=?`).run(id);
        for(const table of ['ledger_import_staging','ledger_import_cursors'])s.db.prepare(`DELETE FROM ${table} WHERE source_id IN
          (SELECT id FROM ledger_sources WHERE vendor='marketing' AND json_extract(credential_ref,'$.connection_id')=?)`).run(id);
        if(remove)s.db.prepare('DELETE FROM ledger_marketing_connections WHERE id=?').run(id);
        return {disconnected:true};
      }).immediate());
    },
    async test(id,{fixtureOnly=false}={}) {
      ensurePrimary();const row=source(id);if(!row || Boolean(row.is_fixture)!==fixtureOnly)throw new Error('Choose a source in the correct namespace');
      id=row.id;
      const poller=getPoller(row);let key;
      try {
        key=await credential(row);
        const result=await poller.test(key);
        if(typeof result?.connection?.valid!=='boolean' || !Array.isArray(result?.resources?.discovered) || typeof result?.billing?.available!=='boolean')throw new Error('Invalid capability test');
        if(result.billing.available && (!result.connection.valid || !result.billing.amount_field || !result.billing.finality_marker))throw new Error('Billing evidence contract missing');
        const label=value=>typeof value==='string' && /^[\w.:-]{1,80}$/.test(value)?value:null;
        const safe=sanitized({connection:{valid:result.connection.valid,...(label(result.connection.account)?{account:result.connection.account}:{})},
          resources:{discovered:result.resources.discovered.map(r=>({id:r.id,name:r.name})),...(label(result.resources.status)?{status:result.resources.status}:{})},
          billing:{available:result.billing.available,status:result.billing.status || null,path:result.billing.path || null,
            rate_version:result.billing.rate_version || null,amount_field:result.billing.amount_field || null,finality_marker:result.billing.finality_marker || null,
            ...(label(result.billing.contract)?{contract:result.billing.contract}:{}),...(label(result.billing.detail)?{detail:result.billing.detail}:{})}},key);
        withStore(s=>s.db.prepare(`UPDATE ledger_sources SET connection_ok=?,resources_ok=?,billing_ok=?,test_result=?,enabled=0,last_error=NULL
          WHERE id=? AND credential_ref IS ?`).run(Number(safe.connection.valid),Number(safe.resources.discovered.length>0),Number(safe.billing.available),JSON.stringify(safe),id,row.credential_ref));
        return safe;
      } catch(error) {
        withStore(s=>s.db.prepare('UPDATE ledger_sources SET enabled=0,connection_ok=0,resources_ok=0,billing_ok=0,test_result=NULL,last_error=? WHERE id=? AND credential_ref IS ?')
          .run(sanitized(String(error.message || error.code || 'Source test failed'),key),id,row.credential_ref));
        throw new Error(error.code==='authorization'?'Source authorization failed. Check token permissions, account ownership and organization approval/SSO.':'Source test failed. Check the selected Vault entry, account kind and required billing scope.');
      }
    },
    async refresh(id, period, {fixtureOnly=false,scheduledDay=null}={}) {
      ensurePrimary();const window=monthWindow(period),row=source(id);
      if(!row)throw new Error('Unknown source');
      id=row.id;
      if(Boolean(row.is_fixture)!==fixtureOnly)throw new Error('Fixture source cannot be refreshed live');
      const feed=INTERNAL_FEEDS.find(name=>id===`internal:${name}`);
      const poller=id===INTERNAL_USAGE_SOURCE || feed?null:getPoller(row);
      if(!fixtureOnly && (!row.enabled || !row.billing_ok))throw new Error('Test billing access and enable this source first');
      const started=now(),stamp=started.toISOString(),owner=`${nodeId()}:${randomUUID()}`;
      const acquired=withStore(s=>{
        const backoff=s.db.prepare('SELECT retry_after FROM ledger_vendor_backoff WHERE vendor=?').get(row.vendor);
        if(backoff?.retry_after>stamp)return false;
        return s.db.prepare(`UPDATE ledger_sources SET lease_owner=?,lease_expiry=?,last_run=?
          WHERE id=? AND (lease_owner IS NULL OR lease_expiry<=?)`).run(owner,new Date(started.getTime()+leaseMs).toISOString(),stamp,id,stamp).changes===1;
      });
      if(!acquired)return {skipped:true,reason:'Source is refreshing or vendor is backing off'};
      let key;
      try {
        if(id===INTERNAL_USAGE_SOURCE || feed) {
          const snapshot=feed?await readInternal(feed,window):null;
          withStore(s=>s.db.transaction(()=>{
            const current=s.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(id);
            if(current.lease_owner!==owner || current.lease_expiry<=now().toISOString())throw new Error('Source lease changed');
            if(feed)importInternalWindow(s,feed,period,snapshot);
            else importApiUsageWindow(s,period,queuePath);
            if(current.lease_expiry<=now().toISOString())throw new Error('Source lease expired; snapshot discarded');
            s.db.prepare(`INSERT INTO ledger_coverage(source_id,period,status,import_run_id) VALUES(?,?,'complete',?)
              ON CONFLICT DO UPDATE SET status='complete',import_run_id=excluded.import_run_id`).run(id,period,owner);
            s.db.prepare('UPDATE ledger_sources SET last_success=?,last_error=NULL,last_scheduled_day=COALESCE(?,last_scheduled_day) WHERE id=?').run(now().toISOString(),scheduledDay,id);
          }).immediate());
          return {complete:true};
        }
        key=await credential(row);
        if(typeof poller.pages==='function') {
          // Lease admission replaces abandoned stages from the prior crashed
          // run. Normal completion/failure deletes its own stage in finally.
          const fence=s=>{
            const current=s.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(id);
            if(current.lease_owner!==owner || current.lease_expiry<=now().toISOString() || current.credential_ref!==row.credential_ref || !current.enabled)throw new Error('Source lease or credential changed; snapshot discarded');
          };
          withStore(s=>{fence(s);s.clearStaging(id);});
          let complete=null,pages=0,maxRecords=0,maxBytes=0,revision=null;
          for await(const page of poller.pages(key,window)) {
            if(complete)throw new Error('Records after the complete snapshot fence');
            if(revision && revision!==page.revision)throw new Error('Mixed staged snapshot revisions');
            revision=page.revision;
            if(page.complete===true) {complete=page;continue;}
            if(!Array.isArray(page.entries) || page.entries.length>marketing.PAGE_RECORDS)throw new Error('Invalid bounded import page');
            withStore(s=>s.db.transaction(()=>{
              fence(s);
              s.stagePage(id,owner,sanitized(page.entries,key),page.cursor?createHash('sha256').update(page.cursor).digest('hex'):null);
            }).immediate());
            pages++;maxRecords=Math.max(maxRecords,page.entries.length);maxBytes=Math.max(maxBytes,page.bytes);
          }
          if(!complete)throw new Error('Incomplete staged window');
          const count=withStore(s=>s.db.transaction(()=>{
            fence(s);
            const n=s.publishStaging({sourceId:id,period,runId:owner,rawFields:poller.rawFields});
            if(n!==complete.count)throw new Error('Staged snapshot count mismatch');
            s.db.prepare(`INSERT INTO ledger_marketing_coverage VALUES(?,?,?,?) ON CONFLICT(source_id,period) DO UPDATE SET revision=excluded.revision,coverage=excluded.coverage`).run(id,period,revision,JSON.stringify(sanitized(complete.coverage,key)));
            fence(s);
            s.db.prepare('UPDATE ledger_sources SET last_success=?,last_error=NULL,last_scheduled_day=COALESCE(?,last_scheduled_day) WHERE id=?').run(now().toISOString(),scheduledDay,id);
            s.db.prepare('DELETE FROM ledger_vendor_backoff WHERE vendor=?').run(row.vendor);return n;
          }).immediate());
          return {complete:true,count,pages,max_page_records:maxRecords,max_page_bytes:maxBytes,revision};
        }
        const result=await poller.poll(key,window);
        if(result?.complete!==true || !Array.isArray(result.entries))throw new Error('Incomplete source window');
        // Raw persistence is the intersection of poller declaration and the
        // accounting store allowlist. Arbitrary vendor fields never cross it.
        const allowed=['external_id','kind','against_kind','category','service','vendor_resource_id','vendor_resource_name','period_start','period_end',
          'monetary_evidence','amount_minor','currency','basis','amount_fidelity','amount_field','finality','rate_version','event_id','quantity','unit',
          'product','sku','pricePerUnit','grossAmount','discountAmount','netAmount','repositoryName','date',
          'rate_effective_date','period_plan','endpoint_version','pricing_note','billable_quantity','allocation','line_evidence','bill_match','financial_evidence'];
        const entries=sanitized(result.entries.map(e=>safeEvidence(Object.fromEntries(allowed.filter(k=>e[k]!==undefined).map(k=>[k,e[k]])))),key);
        for(const entry of entries) {
          if(entry.allocation) {
            if(entry.allocation.basis!=='vendor' || entry.allocation.projects.some(p=>!Object.hasOwn(projectSettings(),p.project))) throw new Error('Unregistered vendor allocation');
            splitAllocation(entry.amount_minor,entry.allocation);
          }
          validDay(entry.period_start);validDay(entry.period_end);
          if(entry.period_start<window.start || entry.period_end>window.end || entry.period_end<=entry.period_start)throw new Error('Entry outside requested window');
          if(!poller.rawFields?.includes(entry.amount_field) && !poller.rawFields?.includes('amount_field'))throw new Error('Poller did not declare amount evidence');
        }
        // Only declared supplementary fields may keep their prior rows when an
        // optional feed is unavailable; financial rows are always replaced.
        const retainFields=result.retain_amount_fields ?? [];
        if(!Array.isArray(retainFields) || retainFields.some(field=>!poller.retainableFields?.includes(field)))throw new Error('Undeclared retained source evidence');
        const periodCoverage=result.period_coverage===undefined?null:JSON.stringify(sanitized(result.period_coverage,key));
        if(periodCoverage!==null && (!result.period_coverage || typeof result.period_coverage!=='object' || Buffer.byteLength(periodCoverage)>4096))throw new Error('Invalid period coverage');
        withStore(s=>s.db.transaction(()=>{
          const current=s.db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(id);
          if(current.lease_owner!==owner || current.lease_expiry<=now().toISOString() || current.credential_ref!==row.credential_ref || current.metadata_opt_in!==row.metadata_opt_in)throw new Error('Source lease or credential changed; snapshot discarded');
          const mapResources=row.vendor==='neon'?sanitized((result.resources || []).map(r=>{
            if(typeof r.id!=='string' || !r.id.startsWith(`${row.vendor_account}/`) || typeof r.name!=='string')throw new Error('Invalid Neon mapping resource');
            return {vendor_resource_id:r.id,vendor_resource_name:r.name};
          }),key):[];
          seedProjectMap(s,projectSettings(),mapResources);
          const metrics=sanitized(result.metrics || [],key);
          // Complete snapshots replace every metric period in this canonical
          // window. A missing daily row must not reuse last poll's coverage.
          s.db.prepare('DELETE FROM ledger_metrics WHERE source_id=? AND import_period=?').run(id,period);
          const metricKeys=new Set();
          for(const metric of metrics) {
            if(!approvedMetric(row.vendor,metric.service,metric.name,metric.version))throw new Error('Unapproved service metric or version');
            if(!['complete','partial','failed'].includes(metric.status))throw new Error('Invalid metric coverage');
            validDay(metric.period_start);validDay(metric.period_end);
            if(metric.period_start<window.start || metric.period_end>window.end || metric.period_end<=metric.period_start ||
              !Object.hasOwn(projectSettings(),metric.project) ||
              (metric.value!=null && (!Number.isSafeInteger(metric.value) || metric.value<0)))throw new Error('Invalid metric period, project or quantity');
            const identity=JSON.stringify([metric.service,metric.name,metric.version,metric.project,metric.period_start,metric.period_end]);
            if(metricKeys.has(identity))throw new Error('Duplicate metric evidence');metricKeys.add(identity);
            s.db.prepare(`INSERT INTO ledger_metrics(source_id,vendor,service,name,version,project,period_start,period_end,import_period,value,status) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
              .run(id,row.vendor,metric.service,metric.name,metric.version,metric.project,metric.period_start,metric.period_end,period,metric.value ?? null,metric.status);
          }
          s.importWindow({sourceId:id,period,entries,complete:true,runId:owner,rawFields:poller.rawFields,retainFields});
          if(periodCoverage!==null)s.db.prepare(`INSERT INTO ledger_marketing_coverage VALUES(?,?,?,?) ON CONFLICT(source_id,period) DO UPDATE SET revision=excluded.revision,coverage=excluded.coverage`).run(id,period,owner,periodCoverage);
          if(current.lease_expiry<=now().toISOString())throw new Error('Source lease expired; snapshot discarded');
          s.db.prepare('UPDATE ledger_sources SET last_success=?,last_error=NULL,last_scheduled_day=COALESCE(?,last_scheduled_day) WHERE id=?').run(now().toISOString(),scheduledDay,id);
          s.db.prepare('DELETE FROM ledger_vendor_backoff WHERE vendor=?').run(row.vendor);
        }).immediate());
        return {complete:true,count:entries.length};
      } catch(error) {
        withStore(s=>s.db.transaction(()=>{
          if(s.db.prepare('SELECT lease_owner FROM ledger_sources WHERE id=?').get(id)?.lease_owner!==owner)return;
          s.db.prepare(`INSERT INTO ledger_coverage(source_id,period,status) VALUES(?,?,'partial') ON CONFLICT DO UPDATE SET status='partial'`).run(id,period);
          s.db.prepare('UPDATE ledger_sources SET last_error=? WHERE id=?').run(sanitized(String(error.message || error.code || 'Refresh failed'),key),id);
          const failures=(s.db.prepare('SELECT failures FROM ledger_vendor_backoff WHERE vendor=?').get(row.vendor)?.failures || 0)+1;
          s.db.prepare(`INSERT INTO ledger_vendor_backoff VALUES(?,?,?) ON CONFLICT DO UPDATE SET failures=excluded.failures,retry_after=excluded.retry_after`)
            .run(row.vendor,failures,new Date(now().getTime()+backoffMs*2**Math.min(failures-1,6)).toISOString());
        }).immediate());
        return {complete:false,error:'Refresh failed; previous complete snapshot retained. Check source status.'};
      } finally {
        if(typeof poller?.pages==='function')withStore(s=>s.clearStaging(id,owner));
        withStore(s=>s.db.prepare('UPDATE ledger_sources SET lease_owner=NULL,lease_expiry=NULL WHERE id=? AND lease_owner=?').run(id,owner));
      }
    },
    async backfill(id,from,to) {
      monthWindow(from);monthWindow(to);
      const months=[];
      for(let period=from;period<=to;) {
        months.push(period);if(months.length>13)throw new Error('Backfill is limited to 13 months');
        period=monthWindow(period).end.slice(0,7);
      }
      if(!months.length)throw new Error('Backfill range is reversed');
      const results=[];for(const period of months)results.push(await runtime.refresh(id,period));return results;
    },
    async refreshAll(period) {
      ensurePrimary();
      const ids=withStore(s=>s.db.prepare('SELECT id FROM ledger_sources WHERE enabled=1 AND billing_ok=1 AND is_fixture=0').all());
      const results=[];
      for(const row of ids)results.push(await runtime.refresh(row.id,period));
      return results;
    },
    async tick() {
      if(!isPrimary())return [];
      const date=now(),due=new Date(date);due.setHours(3,0,0,0);if(date<due)due.setDate(due.getDate()-1);
      const day=[due.getFullYear(),String(due.getMonth()+1).padStart(2,'0'),String(due.getDate()).padStart(2,'0')].join('-');
      const rows=withStore(s=>{
        if(!s.db.prepare('SELECT id FROM ledger_sources WHERE id=?').get(INTERNAL_USAGE_SOURCE))
          s.putSource({id:INTERNAL_USAGE_SOURCE,vendor:'api_usage',vendor_account:'local',display_name:'Recorded AI usage refresh',enabled:1,billing_ok:1});
        for(const feed of INTERNAL_FEEDS)if(!s.db.prepare('SELECT id FROM ledger_sources WHERE id=?').get(`internal:${feed}`))
          s.putSource({id:`internal:${feed}`,vendor:feed,vendor_account:'local',display_name:`Recorded ${feed} refresh`,enabled:1,billing_ok:1});
        seedProjectMap(s,projectSettings());
        const asOf=date.toISOString().slice(0,10);
        s.pruneRaw(asOf);
        let cursor='';
        for(;;) {
          const page=s.db.prepare('SELECT id FROM ledger_subscriptions WHERE id>? ORDER BY id LIMIT 100').all(cursor);
          if(!page.length)break;
          for(const sub of page)s.materialise(sub.id,asOf);
          cursor=page.at(-1).id;
        }
        const sources=[];cursor='';
        for(;;) {
          const page=s.db.prepare(`SELECT * FROM ledger_sources WHERE enabled=1 AND billing_ok=1 AND is_fixture=0
            AND (last_scheduled_day IS NULL OR last_scheduled_day<?) AND id>? ORDER BY id LIMIT 100`).all(day,cursor);
          if(!page.length)break;sources.push(...page);cursor=page.at(-1).id;
        }
        return sources;
      });
      const first=new Date(date);first.setUTCDate(first.getUTCDate()-35);
      const periods=[];
      for(let period=first.toISOString().slice(0,7);period<=date.toISOString().slice(0,7);period=monthWindow(period).end.slice(0,7))periods.push(period);
      return Promise.allSettled(rows.map(async row=>{
        const results=[];
        for(const period of periods)results.push(await runtime.refresh(row.id,period));
        if(results.every(r=>r.complete))withStore(s=>s.db.prepare('UPDATE ledger_sources SET last_scheduled_day=? WHERE id=?').run(day,row.id));
        return results;
      }));
    },
    renewals(days=90) {ensurePrimary();return withStore(s=>scrubLedger(subscriptionRenewals(s.db,now().toISOString().slice(0,10),days)));},
    start() {const timer=setInterval(()=>void runtime.tick().catch(()=>{}),60000);timer.unref?.();return ()=>clearInterval(timer);},
  };
  return runtime;
}

import { encodeLedgerResponse } from './response.js';
import { isMainThread } from 'node:worker_threads';
import { ledgerJob } from './worker-client.js';
import { ledgerDb } from '../paths.js';
import { openLedger } from './store.js';
import { queueDb } from '../paths.js';
import { buildLedgerSummary, ledgerLinePage, dailySpend, monthWindow, snapshotCoverage, financialCoverage } from './views.js';
import { getLedgerVendors,getLedgerPlannedVendors } from '../mcp-registry.js';
import { subscriptionRenewals,validDay } from './subscriptions.js';
import { approvedMetric, METRIC_VERSION } from './metrics.js';
import { scrubLedger } from './views.js';
import { splitAllocation } from './allocation.js';
import { randomUUID } from 'node:crypto';
import { toMinor,currencyDigits } from './money.js';
import { stripeMapId } from './pollers/stripe.js';
import { remoteOAuth } from '../auth/remote-mcp-oauth.js';
import { campaignKey } from './pollers/marketing.js';
import { ledgerCredentialCandidates, validateLedgerSelection } from './credentials.js';

export function createLedgerService({ open = openLedger, queuePath = queueDb, projects = () => [], vendors = getLedgerVendors,
  settings = () => ({}), runtime = null, now = () => new Date(), ledgerPath = ledgerDb, isPrimary = () => true, oauth = remoteOAuth,
  credentialMetadata } = {}) {
  const availableVendors=()=>vendors().map(v=>({...v,pollerInstalled:runtime?.installedVendors?.().includes(v.id)===true}));
  const credentials=(strict=false)=>ledgerCredentialCandidates(credentialMetadata?.(),projects(),availableVendors(),{strict});
  let stopSchedule=null;
  const ensurePrimary=()=>{
    if(!isPrimary())throw Object.assign(new Error('Ledger is owned by the primary node.'),{status:409});
    // Replaces the unconditional server-boot start; reuse the same schedule.
    if(isMainThread && runtime?.start && !stopSchedule)stopSchedule=runtime.start();
  };
  const marketingAction=async(action,input)=>{
    if(action==='marketing-connect') {
      if(typeof input.label!=='string' || !input.label.trim() || input.label.length>160)throw new Error('Name this Marketing grant.');
      const result=await oauth.begin({resource:input.resource});
      await runtime.marketingConnection({id:result.id,resource:input.resource,label:input.label});return result;
    }
    if(action==='marketing-discover')return runtime.marketingDiscover(input.id);
    if(action==='marketing-select')return runtime.marketingSelect(input);
    if(action==='marketing-disconnect') {
      // Fence active imports before revoking/deleting the grant.
      await runtime.marketingDisconnect(input.id);
      await oauth.revoke(input.id);return runtime.marketingDisconnect(input.id,{remove:true});
    }
  };
  if(isMainThread && open===openLedger) {
    let schemaReady;
    const call = async (method, args) => {
      ensurePrimary();
      const options = { ledgerPath, queuePath, projects: projects(), vendors: availableVendors(),
        settings: settings(), date: now().toISOString() };
      schemaReady ??= ledgerJob('schema', 'initialize', [], options).catch(error => {
        schemaReady = null;
        throw error;
      });
      await schemaReady;
      ensurePrimary();
      if (method === 'manage' && ['source', 'enable'].includes(args[0])) options.credentialEntries = credentials();
      return ledgerJob('service', method, args, options);
    };
    return {
      credentials:()=>{ensurePrimary();return credentials(true);},
      summary:args=>call('summary',[args]),summaryJson:args=>call('summaryJson',[args]),lines:args=>call('lines',[args]),linesJson:args=>call('linesJson',[args]),spend:(day,project)=>call('spend',[day,project]),renewals:days=>call('renewals',[days]),
      manage(action,input={}) {
        ensurePrimary();
        if(!runtime)throw new Error('Ledger runtime is unavailable');
        if(action?.startsWith('marketing-'))return marketingAction(action,input);
        if(action==='test')return runtime.test(input.id);
        if(action==='refresh')return runtime.refresh(input.id,input.month || now().toISOString().slice(0,7));
        if(action==='backfill')return runtime.backfill(input.id,input.from,input.to);
        if(action==='refresh-all')return runtime.refreshAll(input.month || now().toISOString().slice(0,7));
        if(action==='source')validateLedgerSelection(input.credential_ref,credentials());
        return call('manage',[action,input]);
      },
    };
  }
  const withStore = action => { ensurePrimary();const store=open(); try { return store.db.transaction(()=>action(store))(); } finally {store.close();} };
  return {
    credentials:()=>{ensurePrimary();return credentials(true);},
    summary({month = new Date().toISOString().slice(0,7),project = null,range = null,day = null} = {}) {
      monthWindow(month);
      if (range) {
        if (!Array.isArray(range) || range.length!==2) throw Object.assign(new Error('Choose an inclusive range of two YYYY-MM months.'),{status:400});
        range.forEach(monthWindow);
        if (range[0]>range[1]) throw Object.assign(new Error('Range start must precede its end.'),{status:400});
      }
      if(day!==null) {
        try {validDay(day);}catch(error) {throw Object.assign(error,{status:400});}
        if(day.slice(0,7)!==month || range)throw Object.assign(new Error('Choose a day within the requested month.'),{status:400});
      }
      return withStore(store=>{
        if(day) {const data={month,project,spend:dailySpend(store,day,project)};encodeLedgerResponse(data);return data;}
        const data=buildLedgerSummary(store,{month,project,range,projects:projects(),vendors:availableVendors(),now:now()});
        data.plannedVendors=project ? [] : getLedgerPlannedVendors();
        data.coverage=snapshotCoverage(store,month);
        data.financial_coverage=financialCoverage(store,month);
        if(project)data.financial_coverage.gaps=data.financial_coverage.gaps.map(({reason})=>({reason}));
        data.renewals=scrubLedger(subscriptionRenewals(store.db,now().toISOString().slice(0,10))).filter(r=>(store.includeFixtures || !r.id.startsWith('fixture:')) && (!project || r.project===project)).map(r=>({...r,digits:currencyDigits(r.currency)}));
        data.metricVersion=METRIC_VERSION;
        data.projectMap=project ? [] : scrubLedger(store.db.prepare('SELECT * FROM ledger_project_map').all());
        data.mappingSuggestions=project ? [] : data.sources.flatMap(source=>(source.test_result?.resources.discovered || []).flatMap(resource=>{
          const normalize=value=>String(value || '').toLowerCase().replace(/[^a-z0-9]/g,'');
          const mapId=source.vendor==='stripe'?stripeMapId(source.vendor_account,source.source_mode,resource.id):resource.id;
          return projects().filter(p=>normalize(resource.name)===normalize(p) && !data.projectMap.some(m=>m.vendor===source.vendor&&m.vendor_resource_id===mapId))
            .map(p=>({vendor:source.vendor,source_id:source.id,resource:resource.id,project:p,confidence:'name_match'}));
        }));
        encodeLedgerResponse(data);return data;
      });
    },
    summaryJson(args) {return encodeLedgerResponse(this.summary(args));},
    lines(args) {
      return withStore(store=>{
        const page=ledgerLinePage(store,{...args,projects:projects()});
        encodeLedgerResponse(page);return page;
      });
    },
    linesJson(args) {return encodeLedgerResponse(this.lines(args));},
    renewals(days=14) {return withStore(s=>scrubLedger(subscriptionRenewals(s.db,now().toISOString().slice(0,10),days)).filter(r=>!r.id.startsWith('fixture:')).map(r=>({...r,digits:currencyDigits(r.currency)})));},
    async manage(action, input = {}) {
      ensurePrimary();
      if(!runtime)throw new Error('Ledger runtime is unavailable');
      if(action?.startsWith('marketing-'))return marketingAction(action,input);
      if(action==='test')return runtime.test(input.id);
      if(action==='refresh')return runtime.refresh(input.id,input.month || now().toISOString().slice(0,7));
      if(action==='backfill')return runtime.backfill(input.id,input.from,input.to);
      if(action==='refresh-all')return runtime.refreshAll(input.month || now().toISOString().slice(0,7));
      return withStore(store=>{
        const allowedProjects=new Set([...projects(),'Overhead']);
        if(action==='match-bill')return store.matchBill(input.entry_id,input.match);
        if(action==='allocate') {
          // #8302: confirming an Unallocated suggestion. The user decided, so
          // the result is a rule allocation (never vendor-attributed). With
          // future=true it becomes an assign/overhead rule for this resource.
          if(!allowedProjects.has(input.project))throw new Error('Choose a registered project or Overhead');
          const entry=store.db.prepare(`SELECT e.* FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id
            WHERE e.id=? AND e.superseded_by IS NULL AND e.duplicate_of IS NULL AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?)`).get(input.entry_id,Number(store.includeFixtures));
          if(!entry)throw new Error('Unknown Ledger entry');
          if(store.db.prepare('SELECT 1 FROM ledger_allocations WHERE entry_id=? LIMIT 1').get(entry.id))throw new Error('Only a charge still in Unallocated can be confirmed here');
          const basis=input.project==='Overhead'?'overhead':'assign';
          if(input.future!==true) {store.allocate(entry.id,{basis,projects:[input.project]});return {allocated:true,rule_id:null};}
          if(!entry.vendor_resource_id)throw new Error('This charge has no vendor resource to apply to future charges; confirm it on its own');
          // Mirrors store.replaceAllocations: a second matching rule would make both ambiguous.
          const overlapping=store.db.prepare(`SELECT id FROM ledger_allocation_rules WHERE vendor=? AND (vendor_resource_id IS NULL OR vendor_resource_id=?)
            AND (service IS NULL OR service=?)`).all(entry.vendor,entry.vendor_resource_id,entry.service);
          if(overlapping.length)throw new Error('Another rule already covers this vendor resource. Confirm this charge on its own, or edit that rule.');
          const rule={id:randomUUID(),vendor:entry.vendor,basis,projects:[input.project],vendor_resource_id:entry.vendor_resource_id,
            service:entry.service || null,metric_name:null,metric_version:null,version:randomUUID()};
          splitAllocation(1,{...rule,complete:false});store.putRule(scrubLedger(rule));
          return {allocated:true,rule_id:rule.id};
        }
        if(action==='subscription') {
          if(!allowedProjects.has(input.project) || !['monthly','yearly','once'].includes(input.cadence))throw new Error('Choose a project and supported cadence');
          const normalized={...input};
          if(input.amount!==undefined){normalized.amount_minor=toMinor(input.amount,input.currency);delete normalized.amount;}
          const row=store.setSubscription({...scrubLedger(normalized),id:input.id || randomUUID()});
          store.materialise(row.id,now().toISOString().slice(0,10));return {id:row.id};
        }
        if(action==='cancel-subscription') {
          const row=store.db.prepare('SELECT * FROM ledger_subscriptions WHERE id=?').get(input.id);
          if(!row)throw new Error('Unknown subscription');
          store.setSubscription({id:row.id,cancelled_from:now().toISOString().slice(0,10)});return {cancelled:true};
        }
        if(action==='rule') {
          if(!vendors().some(v=>v.id===input.vendor) || !Array.isArray(input.projects) || input.projects.some(p=>!allowedProjects.has(p)))throw new Error('Choose a vendor and registered projects');
          if(input.basis==='metric' && !approvedMetric(input.vendor,input.service,input.metric_name,input.metric_version))throw new Error('Choose a manifest-approved service, metric and version');
          const rule={id:input.id || randomUUID(),vendor:input.vendor,basis:input.basis,projects:input.projects,
            vendor_resource_id:input.vendor_resource_id || null,service:input.service || null,metric_name:input.basis==='metric'?input.metric_name:null,
            metric_version:input.basis==='metric'?input.metric_version:null,version:randomUUID()};
          splitAllocation(1,{...rule,complete:false});store.putRule(scrubLedger(rule));return {id:rule.id};
        }
        if(action==='delete-rule') {store.deleteRule(input.id);return {deleted:true};}
        if(action==='source') {
          if(!vendors().some(v=>v.id===input.vendor))throw new Error('Choose a live vendor');
          validateLedgerSelection(input.credential_ref,credentials());
          const id=store.putSource({id:input.id || randomUUID(),vendor:input.vendor,display_name:scrubLedger(input.display_name || input.vendor),vendor_account:input.vendor_account,
            credential_ref:input.credential_ref,source_mode:input.source_mode || 'live',enabled:0});return {id};
        }
        if(action==='metadata-policy') {
          const source=store.db.prepare("SELECT * FROM ledger_sources WHERE id=? AND vendor='stripe' AND is_fixture=0").get(input.id);
          if(!source || typeof input.enabled!=='boolean')throw new Error('Choose a Stripe source and explicit metadata policy');
          store.putSource({id:source.id,metadata_opt_in:Number(input.enabled)});
          return {metadata_opt_in:input.enabled};
        }
        if(action==='enable') {
          const row=store.db.prepare('SELECT * FROM ledger_sources WHERE id=? AND is_fixture=0').get(input.id);
          if(!row)throw new Error('Choose a live source');
          if(input.enabled===true)validateLedgerSelection(JSON.parse(row.credential_ref || 'null'),credentials());
          if(input.enabled===true && !runtime.installedVendors?.().includes(row.vendor))throw new Error('Billing import is not available yet');
          if(input.enabled===true && (!row.test_result || !row.billing_ok || !row.connection_ok))throw new Error('Billing capability must pass before enabling');
          store.putSource({id:input.id,enabled:input.enabled===true?1:0});return {enabled:input.enabled===true};
        }
        if(action==='map') {
          if(!allowedProjects.has(input.project) || !vendors().some(v=>v.id===input.vendor) || typeof input.resource!=='string' || !input.resource)throw new Error('Choose a vendor resource and project');
          store.db.transaction(()=>{
            let resource=input.resource;
            if(input.vendor==='marketing') {
              const source=store.db.prepare("SELECT * FROM ledger_sources WHERE id=? AND vendor='marketing' AND is_fixture=0").get(input.source_id);
              if(!source)throw new Error('Choose the selected advertiser source for this campaign.');
              const ref=JSON.parse(source.credential_ref);
              // Accept only campaign keys actually retained for this account.
              const key=campaignKey(ref.connection_id,ref.platform,ref.advertiser_account,resource);
              if(!store.db.prepare('SELECT 1 FROM ledger_entries WHERE source_id=? AND vendor_resource_id=?').get(source.id,key))throw new Error('Choose a campaign reported by this selected account.');
              resource=key;
            }
            if(input.vendor==='stripe') {
              const source=store.db.prepare("SELECT * FROM ledger_sources WHERE id=? AND vendor='stripe' AND is_fixture=0").get(input.source_id);
              if(!source)throw new Error('Choose the Stripe source for this product or price mapping');
              resource=stripeMapId(source.vendor_account,source.source_mode,resource);
            }
            store.db.prepare('INSERT OR REPLACE INTO ledger_project_map VALUES(?,?,?,?)').run(input.vendor,scrubLedger(resource),input.project,'user');
            for(const e of store.db.prepare('SELECT id FROM ledger_entries').all())store.replaceAllocations(e.id);
            store.refresh();
          }).immediate();return {confirmed:true};
        }
        throw new Error('Unknown Ledger action');
      });
    },
    spend(day,project = null) {return withStore(store=>dailySpend(store,day,project));},
  };
}

// All transports use this same ownership boundary. The secondary never opens
// Ledger, even on cold start or while the primary is unreachable.
export function createPrimaryLedgerService({service,isPrimary,relaySummary,now=()=>new Date()}) {
  const summary=(args={},request={})=>isPrimary()?service.summary(args,request):relaySummary(request,args);
  return {
    credentials:()=>{
      if(!isPrimary())throw Object.assign(new Error('Open Ledger on the primary node to select Vault entries.'),{status:409});
      return service.credentials();
    },
    summary,
    summaryJson:(args,request)=>isPrimary() && service.summaryJson?service.summaryJson(args,request):Promise.resolve(summary(args,request)).then(encodeLedgerResponse),
    lines:(args,request={})=>isPrimary()?service.lines(args,request):relaySummary(request,{...args,detail:true}),
    linesJson:(args,request={})=>isPrimary() && service.linesJson?service.linesJson(args,request):Promise.resolve(isPrimary()?service.lines(args,request):relaySummary(request,{...args,detail:true})).then(encodeLedgerResponse),
    async spend(day,project=null,request={}) {
      if(isPrimary())return service.spend(day,project,request);
      const data=await summary({month:day.slice(0,7),project,day},request);
      if(!data.spend)throw Object.assign(new Error('The primary Ledger has not published actual spend for this day.'),{status:503});
      return {...data.spend,node:data.node};
    },
    async renewals(days=14,project=null,request={}) {
      const rows=isPrimary()?await service.renewals(days,project,request):(await summary({month:now().toISOString().slice(0,7),project},request)).renewals;
      const through=now();through.setUTCDate(through.getUTCDate()+days);
      return rows.filter(r=>(!project || r.project===project) && r.next_renewal<=through.toISOString().slice(0,10));
    },
    manage(...args) {
      if(!isPrimary())throw Object.assign(new Error('Open Ledger on the primary node to make changes.'),{status:409});
      return service.manage(...args);
    },
  };
}

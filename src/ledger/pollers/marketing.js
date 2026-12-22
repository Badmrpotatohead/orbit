import { createHash } from 'node:crypto';
import { MCPConnectionManager } from '../../mcp-client.js';
import { safeMinor, currencyDigits } from '../money.js';
import { validDay } from '../subscriptions.js';

export const CONTRACT_COMMIT='adecb7680b62ae6af1dea0169197ca2d9702c767';
export const CONTRACT_VERSION='Marketing #63 / docs/advertising-spend-feed.md at '+CONTRACT_COMMIT;
export const FINANCIAL_SCOPE='marketing:financial:read';
export const PAGE_RECORDS=200, PAGE_BYTES=40*1024, RECORD_BYTES=2048;
export const rawFields=Object.freeze(['amount_field','financial_evidence','external_id','amount_minor','currency','basis','amount_fidelity','finality']);
export const accountKey=(connection,provider,account)=>'marketing:'+createHash('sha256').update(JSON.stringify([connection,provider,account])).digest('hex');
export const campaignKey=(connection,provider,account,campaign)=>JSON.stringify([connection,provider,account,campaign]);
const fail=message=>new Error(message);
const str=(v,max=200)=>typeof v==='string' && v.length>0 && v.length<=max;
const decimal=v=>typeof v==='string' && /^\d+$/.test(v);
const instant=v=>str(v) && Number.isFinite(Date.parse(v));
export function binding(c) {
  if(!c || c.scope!==FINANCIAL_SCOPE || !str(c.token,8192) || !str(c.connection_id) ||
    c.account_id!==accountKey(c.connection_id,c.platform,c.advertiser_account) ||
    c.platform!=='REDDIT' || !str(c.advertiser_account) || !c.advertiser_account.startsWith('REDDIT:'))throw fail('Invalid selected Marketing grant/account binding.');
  return c;
}
export async function withMarketingClient(c,fn) {
  const manager=new MCPConnectionManager({resolveAuthHeaders:async()=>({Authorization:`Bearer ${c.token}`})});
  const id=c.connection_id;
  try {
    await manager.connect({id,url:c.resource,auth_method:'oauth'});
    return await fn(async(name,args)=>{
      if(!['get_advertising_spend_capabilities','list_advertising_spend'].includes(name))throw fail('Financial read tool required.');
      const result=await manager.callTool(id,name,args);
      if(result.isError || !result.structuredContent || result.structuredContent.error)throw fail('Marketing financial read denied or unavailable.');
      const data=result.structuredContent;
      if(Buffer.byteLength(JSON.stringify(data))>PAGE_BYTES)throw fail('Marketing response exceeds published byte limit.');
      return data;
    });
  } finally {await manager.disconnect(id);}
}
export function inventory(data) {
  if(data?.accountSelectionRequired!==true || !Array.isArray(data.accounts) || data.accounts.length>100 || !Array.isArray(data.providers))throw fail('Invalid Marketing financial capabilities.');
  const seen=new Set();
  const accounts=data.accounts.map(a=>{
    if(!['META','GOOGLE','REDDIT','TIKTOK'].includes(a.provider) || !str(a.accountRef) || !a.accountRef.startsWith(a.provider+':') || !str(a.label,500) || seen.has(a.accountRef))throw fail('Invalid Marketing advertiser inventory.');
    seen.add(a.accountRef);return {provider:a.provider,accountRef:a.accountRef,label:a.label};
  });
  const providers=data.providers.map(p=>{
    if(!['META','GOOGLE','REDDIT','TIKTOK'].includes(p.provider) || !['AVAILABLE','UNAVAILABLE'].includes(p.state) || typeof p.liveSpendReader!=='boolean')throw fail('Invalid Marketing provider capability.');
    return {provider:p.provider,state:p.state,liveSpendReader:p.liveSpendReader,reason:typeof p.reason==='string'?p.reason.slice(0,1000):null};
  });
  if(new Set(providers.map(p=>p.provider)).size!==4)throw fail('Marketing provider gaps missing.');
  return {accounts,providers};
}
export function daysFor(w) {
  validDay(w.start);validDay(w.end);
  const days=[];
  for(let day=w.start;day<w.end;day=new Date(Date.parse(day)+86400000).toISOString().slice(0,10)) {
    days.push(day);if(days.length>31)throw fail('Marketing reporting range exceeds 31 days.');
  }
  if(!days.length)throw fail('Invalid Marketing reporting range.');return days;
}
function completeCoverage(data,c,w) {
  const expected=daysFor(w),inv=inventory(data);
  if(!inv.accounts.some(a=>a.provider===c.platform && a.accountRef===c.advertiser_account) ||
    !inv.providers.some(p=>p.provider===c.platform && p.state==='AVAILABLE' && p.liveSpendReader))throw fail('Selected advertiser account is unavailable.');
  if(!Array.isArray(data.coverage) || data.coverage.length!==expected.length)throw fail('Incomplete Marketing period coverage.');
  const rows=data.coverage;
  for(const day of expected) {
    const matches=rows.filter(r=>r.reportingDay===day),r=matches[0];
    if(matches.length!==1 || r.accountRef!==c.advertiser_account || !['COMPLETE','COMPLETE_EMPTY'].includes(r.state))throw fail(`Marketing coverage ${day}: ${r?.state || 'UNAVAILABLE'}. Previous statement retained.`);
    if(!decimal(r.revision) || !instant(r.observedAt) || (r.sourceUpdatedAt!==null && !instant(r.sourceUpdatedAt)) ||
      !str(r.accountTimezone) || !str(r.currency,3))throw fail('Missing Marketing coverage evidence.');
    new Intl.DateTimeFormat('en',{timeZone:r.accountTimezone});currencyDigits(r.currency);safeMinor(r.accountTotalMinor);
    if(r.state==='COMPLETE_EMPTY' && r.accountTotalMinor!==0)throw fail('Invalid complete-empty control amount.');
    if(r.lastRefresh!==null && (!r.lastRefresh || !['FAILED','PARTIAL'].includes(r.lastRefresh.state) ||
      !instant(r.lastRefresh.at) || !str(r.lastRefresh.code,100)))throw fail('Invalid Marketing last-refresh evidence.');
  }
  return rows.map(r=>({accountRef:r.accountRef,reportingDay:r.reportingDay,state:r.state,revision:r.revision,
    observedAt:r.observedAt,sourceUpdatedAt:r.sourceUpdatedAt,accountTotalMinor:r.accountTotalMinor,currency:r.currency,
    accountTimezone:r.accountTimezone,lastRefresh:r.lastRefresh?{state:r.lastRefresh.state,at:r.lastRefresh.at,code:r.lastRefresh.code}:null}));
}
export function normalizeRecord(r,c,w,coverage,revision) {
  if(Buffer.byteLength(JSON.stringify(r))>RECORD_BYTES || r.provenance!=='LIVE' || r.provider!==c.platform || r.accountRef!==c.advertiser_account ||
    !decimal(r.snapshotRevision) || BigInt(r.snapshotRevision)>BigInt(revision))throw fail('Marketing live record binding or revision mismatch.');
  validDay(r.reportingDay);
  const day=coverage.find(d=>d.reportingDay===r.reportingDay);
  if(!day || r.reportingDay<w.start || r.reportingDay>=w.end || r.snapshotRevision!==day.revision || r.currency!==day.currency ||
    r.accountTimezone!==day.accountTimezone || !['CAMPAIGN','UNALLOCATED'].includes(r.component) ||
    (r.component==='CAMPAIGN'?!str(r.externalCampaignRef):r.externalCampaignRef!==null) || r.marketingCampaignId!==null)throw fail('Marketing grain or day snapshot mismatch.');
  const identity=createHash('sha256').update(JSON.stringify([r.provider,r.accountRef,r.reportingDay,r.externalCampaignRef])).digest('hex');
  if(r.identity!==identity || currencyDigits(r.currency)!==r.currencyExponent)throw fail('Marketing canonical identity or currency exponent mismatch.');
  safeMinor(r.amountMinor);
  if(!instant(r.periodStart) || !instant(r.periodEndExclusive) || Date.parse(r.periodStart)>=Date.parse(r.periodEndExclusive) ||
    !instant(r.observedAt) || r.observedAt!==day.observedAt || r.sourceUpdatedAt!==day.sourceUpdatedAt)throw fail('Invalid Marketing reporting instants or freshness.');
  // Compare local dates and midnight, not UTC substring dates (DST is retained).
  const format=new Intl.DateTimeFormat('en-CA',{timeZone:r.accountTimezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const local=v=>Object.fromEntries(format.formatToParts(new Date(v)).map(p=>[p.type,p.value]));
  const next=new Date(Date.parse(r.reportingDay)+86400000).toISOString().slice(0,10);
  for(const [value,date] of [[r.periodStart,r.reportingDay],[r.periodEndExclusive,next]]) {
    const p=local(value);
    if(`${p.year}-${p.month}-${p.day}`!==date || p.hour!=='00' || p.minute!=='00' || p.second!=='00')throw fail('Marketing timezone boundary mismatch.');
  }
  const e=r.evidence;
  if(!e || e.kind!=='PROVIDER_REPORTED_INCURRED_COST' || e.monetaryField!==(r.component==='CAMPAIGN'?'SPEND':'SPEND_REMAINDER') ||
    e.sourceUnit!=='MICROCURRENCY' || !/^-?\d{1,24}$/.test(e.sourceAmount) || e.rounding!=='HALF_AWAY_FROM_ZERO' ||
    !/^-?\d{1,24}$/.test(e.roundingAdjustmentMicros) || e.settlement!=='UNPROVEN' || r.status!=='PROVISIONAL' ||
    (r.component==='UNALLOCATED'?r.classification!=='UNKNOWN':r.classification!==(BigInt(e.sourceAmount)<0n?'CREDIT':'CHARGE')))throw fail('Unsupported Marketing financial evidence or classification.');
  // Verify exact source-unit conservation without repricing or rounding again.
  const divisor=10n**BigInt(6-r.currencyExponent);
  if(BigInt(r.amountMinor)*divisor!==BigInt(e.sourceAmount)+BigInt(e.roundingAdjustmentMicros))throw fail('Marketing monetary evidence does not conserve.');
  const evidence={contract:CONTRACT_COMMIT,connection_id:c.connection_id,identity:r.identity,provider:r.provider,accountRef:r.accountRef,
    externalCampaignRef:r.externalCampaignRef,marketingCampaignId:null,component:r.component,reportingDay:r.reportingDay,
    accountTimezone:r.accountTimezone,periodStart:r.periodStart,periodEndExclusive:r.periodEndExclusive,currency:r.currency,
    currencyExponent:r.currencyExponent,amountMinor:r.amountMinor,provenance:r.provenance,classification:r.classification,status:r.status,
    observedAt:r.observedAt,sourceUpdatedAt:r.sourceUpdatedAt,snapshotRevision:r.snapshotRevision,revision,
    evidence:Object.fromEntries(['kind','monetaryField','sourceUnit','sourceAmount','rounding','roundingAdjustmentMicros','settlement'].map(k=>[k,e[k]])),
    reconciliation:'UNRESOLVED_INCURRED_VS_INVOICE_PAYMENT'};
  return {external_id:r.identity,kind:r.component==='UNALLOCATED'?'adjustment':r.classification==='CREDIT'?'credit':'charge',
    against_kind:r.classification==='CREDIT'?'charge':null,category:'advertising',service:r.provider.toLowerCase(),
    vendor_resource_id:r.externalCampaignRef===null?null:campaignKey(c.connection_id,c.platform,c.advertiser_account,r.externalCampaignRef),
    vendor_resource_name:`${r.provider} · ${c.account_label || r.accountRef} · ${r.externalCampaignRef || 'Account remainder (Unallocated)'}`,
    period_start:r.reportingDay,period_end:next,amount_minor:r.amountMinor,currency:r.currency,basis:'billed',amount_fidelity:'estimated',
    amount_field:e.monetaryField,finality:'provisional',monetary_evidence:null,financial_evidence:evidence};
}
export function createMarketingPoller({withClient=withMarketingClient}={}) {
  const discover=async c=>withClient(c,async call=>inventory(await call('get_advertising_spend_capabilities',{})));
  return {
    rawFields,discover,
    fixture:()=>({contract:CONTRACT_VERSION}),
    poll:()=>{throw fail('Marketing requires bounded staged import.');},
    async test(c) {
      binding(c);
      return withClient(c,async call=>{
        const inv=inventory(await call('get_advertising_spend_capabilities',{}));
        const account=inv.accounts.find(a=>a.accountRef===c.advertiser_account && a.provider===c.platform);
        if(!account)throw fail('Selected account is no longer authorized.');
        const available=inv.providers.some(p=>p.provider===c.platform && p.liveSpendReader && p.state==='AVAILABLE');
        return {connection:{valid:true},resources:{discovered:[{id:account.accountRef,name:account.label}]},billing:{available,
          amount_field:available?'SPEND':null,finality_marker:available?'PROVISIONAL':null,path:CONTRACT_VERSION,
          status:'Stored incurred costs only; coverage checked for every requested day. Provisional, settlement unproven; invoice/payment overlap unresolved.'}};
      });
    },
    async *pages(c,w) {
      binding(c);
      // Async generator holds one bounded export page, never a monthly array.
      // Establish the session here so finally always closes it on failed staging.
      // A pull session lets the runtime await a durable stage before reading more.
      let release,readyResolve,readyReject;
      const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});
      const held=new Promise(resolve=>{release=resolve;});
      const session=withClient(c,async invoke=>{readyResolve(invoke);await held;}).catch(error=>{readyReject(error);throw error;});
      void session.catch(()=>{});
      try {
        const call=await ready;
        const days=daysFor(w),args={accountRefs:[c.advertiser_account],startDay:w.start,endDay:days.at(-1)};
        const coverage=completeCoverage(await call('get_advertising_spend_capabilities',args),c,w);
        let cursor,revision,count=0;const totals=new Map(days.map(d=>[d,0n])),counts=new Map(days.map(d=>[d,0]));
        do {
          const p=await call('list_advertising_spend',{...args,pageSize:PAGE_RECORDS,...(cursor?{cursor}:{})});
          if(p.liveOnly!==true || p.coverageTool!=='get_advertising_spend_capabilities' || !decimal(p.revision) ||
            (revision && p.revision!==revision) || !Array.isArray(p.records) || p.records.length>PAGE_RECORDS ||
            Buffer.byteLength(JSON.stringify(p))>PAGE_BYTES || (p.nextCursor!==null && (!str(p.nextCursor,8192) || !p.records.length)))throw fail('Marketing export page/revision mismatch.');
          revision=p.revision;
          if(coverage.some(d=>BigInt(d.revision)>BigInt(revision)))throw fail('Marketing coverage exceeds export revision.');
          const entries=p.records.map(r=>normalizeRecord(r,c,w,coverage,revision));
          for(const e of entries) {totals.set(e.period_start,totals.get(e.period_start)+BigInt(e.amount_minor));counts.set(e.period_start,counts.get(e.period_start)+1);}
          count+=entries.length;
          yield {entries,revision,cursor:p.nextCursor,bytes:Buffer.byteLength(JSON.stringify(p))};
          cursor=p.nextCursor;
        } while(cursor);
        const after=completeCoverage(await call('get_advertising_spend_capabilities',args),c,w);
        if(JSON.stringify(after)!==JSON.stringify(coverage))throw fail('Marketing coverage changed during export.');
        for(const d of coverage)if(totals.get(d.reportingDay)!==BigInt(d.accountTotalMinor) ||
          (d.state==='COMPLETE_EMPTY' && counts.get(d.reportingDay)!==0))throw fail('Marketing daily account control does not reconcile.');
        yield {complete:true,coverage,revision,count};
      } finally {release();await session;}
    },
  };
}
const poller=createMarketingPoller();
export const discover=poller.discover,test=poller.test,pages=poller.pages,fixture=poller.fixture;
// Runtime requires the ordinary contract too; live Marketing exclusively uses pages.
export const poll=()=>{throw fail('Marketing requires bounded staged import.');};

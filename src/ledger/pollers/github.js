import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { currencyDigits, safeMinor, toMinor } from '../money.js';

export const rawFields = Object.freeze(['monetary_evidence','external_id','amount_minor','currency','basis','amount_fidelity','amount_field','finality','rate_version',
  'quantity','unit','product','sku','pricePerUnit','grossAmount','discountAmount','netAmount','repositoryName','date',
  'total_paid_minutes_used','total_paid_gigabytes_bandwidth','estimated_paid_storage_for_month']);
export const legacyRateVersion = 'github-legacy-2024-01-01';
const fail = (code,message) => Object.assign(new Error(message),{code});
const unavailable = error => error.code === 'report_unavailable';
const fineGrained = c => c.token.startsWith('github_pat_');
function context(credential) {
  if (!credential || typeof credential.token !== 'string' || !credential.token ||
      !['personal','organization'].includes(credential.account_kind) || !/^[a-z\d][a-z\d-]{0,38}$/i.test(credential.account_id || ''))
    throw fail('credential_invalid','Choose a personal or organization account and bind its personal access token.');
  return credential;
}
async function request(c,path) {
  const url = new URL(path,'https://api.github.com');
  if (url.origin !== 'https://api.github.com') throw fail('endpoint_changed','Unsafe GitHub pagination link.');
  const response = await fetch(url,{headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${c.token}`,
    'X-GitHub-Api-Version':'2022-11-28'},redirect:'error'});
  if ([401,403].includes(response.status)) throw Object.assign(fail('authorization','GitHub refused authorization. Check account ownership, organization approval/SSO and billing permission: fine-grained organization Administration read or personal Plan read; classic-token billing scopes.'),{status:response.status});
  if ([404,410].includes(response.status)) throw fail('report_unavailable','GitHub report unavailable; this does not identify the billing platform.');
  if (!response.ok) throw fail('request_failed',`GitHub billing request failed (HTTP ${response.status}).`);
  return {data:await response.json(),link:response.headers.get('link')};
}
async function pages(c,path,select) {
  const rows=[],seen=new Set();let currency;
  while (path) {
    const url=new URL(path,'https://api.github.com');
    if(seen.has(url.href))throw fail('endpoint_changed','Repeated GitHub pagination link.');
    seen.add(url.href);
    let response;
    try {response=await request(c,url.href);}
    catch(error) {if(seen.size>1 && unavailable(error))throw fail('request_failed','GitHub report pagination failed; snapshot discarded.');throw error;}
    const {data,link}=response,items=select(data);
    if(!Array.isArray(items))throw fail('endpoint_changed','GitHub report shape changed.');
    if(data.currency!==undefined) {
      currencyDigits(data.currency);
      if(currency && currency!==data.currency)throw fail('endpoint_changed','GitHub report currency changed between pages.');
      currency=data.currency;
    }
    rows.push(...items.map(item=>({...item,currency:item.currency ?? data.currency})));
    path=link?.split(',').find(part=>/rel="next"/.test(part))?.match(/<([^>]+)>/)?.[1];
    if(path) {
      const next=new URL(path,'https://api.github.com');
      if(next.pathname!==url.pathname || [...url.searchParams].some(([key,value])=>
        !['page','per_page'].includes(key) && next.searchParams.get(key)!==value))
        throw fail('endpoint_changed','GitHub pagination changed report scope.');
    }
  }
  return {rows,currency};
}
async function account(c) {
  const {data}=await request(c,`/users/${encodeURIComponent(c.account_id)}`);
  const expected=c.account_kind==='personal'?'User':'Organization';
  if(data.type!==expected || data.login?.toLowerCase()!==c.account_id.toLowerCase())
    throw fail('account_mismatch','GitHub account does not match the chosen personal or organization kind.');
  // Public account discovery is not credential validation.
  const authenticated=await request(c,'/user');
  if(c.account_kind==='personal' && authenticated.data.login?.toLowerCase()!==c.account_id.toLowerCase())
    throw fail('authorization','The token must belong to the selected personal account.');
}
export async function discover(credential) {
  const c=context(credential);await account(c);
  const path=c.account_kind==='personal'?`/users/${c.account_id}/repos`:`/orgs/${c.account_id}/repos`;
  const {rows}=await pages(c,`${path}?per_page=100`,data=>data);
  return rows.map(r=>({id:r.full_name,name:r.full_name}));
}
const reportPath=c=>`/${c.account_kind==='personal'?'users':'organizations'}/${c.account_id}/settings/billing/usage`;
const legacyPath=c=>`/${c.account_kind==='personal'?'users':'orgs'}/${c.account_id}/settings/billing`;
function windowCheck(window) {
  if(!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(window?.start || ''))throw fail('window_invalid','GitHub requires a calendar-month window.');
  const end=new Date(`${window.start}T00:00:00Z`);end.setUTCMonth(end.getUTCMonth()+1);
  if(end.toISOString().slice(0,10)!==window.end)throw fail('window_invalid','GitHub requires a complete calendar-month window.');
}
async function report(c,window) {
  const query=window?`?year=${window.start.slice(0,4)}&month=${Number(window.start.slice(5,7))}`:'';
  return pages(c,reportPath(c)+query,data=>data.usageItems);
}
function decimal(value) {
  if(!/^(?:\d+)(?:\.\d+)?$/.test(String(value)) || !Number.isFinite(Number(value)))throw fail('endpoint_changed','GitHub quantity or price is missing or invalid.');
  return String(value);
}
function priced(quantity,rate) {
  const q=decimal(quantity),r=decimal(rate),digits=(q.split('.')[1]?.length || 0)+(r.split('.')[1]?.length || 0);
  const product=BigInt(q.replace('.',''))*BigInt(r.replace('.',''));
  return toMinor(`${product}e-${digits}`,'USD');
}
async function legacy(c,window) {
  // These retired endpoints expose the current billing month only. Never
  // publish their current counters into a requested historical month.
  const current=new Date().toISOString().slice(0,7);
  if(window && window.start.slice(0,7)!==current)throw fail('report_unavailable','Legacy GitHub counters cannot backfill historical months.');
  const definitions=[['actions','total_paid_minutes_used','0.008','weighted minutes'],
    ['packages','total_paid_gigabytes_bandwidth','0.50','GB transfer'],
    ['shared-storage','estimated_paid_storage_for_month','0.25','GB-month']];
  const entries=[];
  for(const [product,field,rate,unit] of definitions) {
    const {data}=await request(c,`${legacyPath(c)}/${product}`);
    const quantity=decimal(data[field]);
    entries.push({external_id:`legacy:${product}:${window?.start || current}`,kind:'charge',category:'infra',service:product,
      quantity:Number(quantity),unit,amount_minor:priced(quantity,rate),currency:'USD',basis:'billed',
      amount_fidelity:'metered',amount_field:field,rate_version:legacyRateVersion,finality:'unknown',
      period_start:window?.start,period_end:window?.end});
  }
  return entries;
}
function normalize({rows,currency:reportCurrency},window,c) {
  if(!rows.length)currencyDigits(reportCurrency);
  const occurrences=new Map();
  return rows.map(item=>{
    const currency=item.currency;currencyDigits(currency);
    const date=String(item.date || '').slice(0,10);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date ||
        (window && (date<window.start || date>=window.end)))throw fail('endpoint_changed','GitHub usage item has an invalid or out-of-window date.');
    if(['product','sku','unitType'].some(k=>typeof item[k]!=='string' || !item[k]))throw fail('endpoint_changed','GitHub usage item is missing its product, SKU or unit.');
    decimal(item.quantity);decimal(item.pricePerUnit);
    const amount=toMinor(item.netAmount,currency);
    toMinor(item.grossAmount,currency);toMinor(item.discountAmount,currency);
    if(item.repositoryName!==undefined && item.repositoryName!==null && typeof item.repositoryName!=='string')throw fail('endpoint_changed','GitHub repository shape changed.');
    const repository=item.repositoryName || null;
    if(item.organizationName!=null && typeof item.organizationName!=='string')throw fail('endpoint_changed','GitHub organization shape changed.');
    if(item.organizationName && (c.account_kind!=='organization' || item.organizationName.toLowerCase()!==c.account_id.toLowerCase()))
      throw fail('account_mismatch','GitHub billing report belongs to another organization.');
    const resource=repository && (repository.includes('/')?repository:`${c.account_id}/${repository}`);
    if(resource && resource.split('/')[0].toLowerCase()!==c.account_id.toLowerCase())throw fail('endpoint_changed','GitHub repository is outside the bound account.');
    // No vendor id exists. Use dimensions independent of money/quantity, with
    // an occurrence ordinal for duplicate dimension rows (never collapse them).
    const key=JSON.stringify([date,item.product,item.sku,item.unitType,resource]);
    const ordinal=occurrences.get(key) || 0;occurrences.set(key,ordinal+1);
    const start=date,end=new Date(`${date}T00:00:00Z`);end.setUTCDate(end.getUTCDate()+1);
    return {external_id:`usage:${createHash('sha256').update(key).digest('hex')}:${ordinal}`,kind:amount<0?'credit':'charge',
      ...(amount<0?{against_kind:'charge'}:{}),category:'infra',service:item.product,period_start:start,period_end:end.toISOString().slice(0,10),
      vendor_resource_id:resource?.toLowerCase() || null,vendor_resource_name:resource,quantity:Number(item.quantity),unit:item.unitType,
      amount_minor:safeMinor(amount),currency,basis:'billed',amount_fidelity:'invoice',monetary_evidence:'provider_charge',amount_field:'netAmount',finality:'unknown',
      ...Object.fromEntries(['product','sku','pricePerUnit','grossAmount','discountAmount','netAmount','repositoryName','date'].map(k=>[k,item[k]]))};
  });
}
export async function test(credential) {
  const c=context(credential),resources=await discover(c);
  try {
    const data=await report(c);normalize(data,null,c);
    return {connection:{valid:true},resources:{discovered:resources},billing:{available:true,status:'report',amount_field:'netAmount',finality_marker:'unknown'}};
  } catch(error) {
    // Resource authentication succeeded. Billing permission is a separate result;
    // a 403 (including org approval/SSO) must never trigger a legacy fallback.
    if(error.code==='authorization' && error.status===403)
      return {connection:{valid:true},resources:{discovered:resources},billing:{available:false,status:'billing_unauthorized',amount_field:null,finality_marker:null}};
    if(!unavailable(error))throw error;
    // Retired legacy feeds do not establish fine-grained billing permission.
    if(fineGrained(c))return {connection:{valid:true},resources:{discovered:resources},billing:{available:false,status:'report_unavailable',amount_field:null,finality_marker:null}};
    try {
      await legacy(c);
      return {connection:{valid:true},resources:{discovered:resources},billing:{available:true,status:'legacy_metered',amount_field:'total_paid_minutes_used',finality_marker:'unknown'}};
    } catch(legacyError) {
      if(!unavailable(legacyError))throw legacyError;
      return {connection:{valid:true},resources:{discovered:resources},billing:{available:false,status:'report_unavailable',amount_field:null,finality_marker:null}};
    }
  }
}
export async function poll(credential,window) {
  const c=context(credential);windowCheck(window);await account(c);
  try {return {complete:true,entries:normalize(await report(c,window),window,c)};}
  catch(error) {
    if(!unavailable(error))throw error;
    if(fineGrained(c))throw error;
    return {complete:true,entries:await legacy(c,window)};
  }
}
// Loaded only by explicit offline fixture callers; never used by poll().
export function fixture() {
  return JSON.parse(readFileSync(new URL('../../../tests/fixtures/ledger/github.json',import.meta.url),'utf8'));
}

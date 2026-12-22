import { readFileSync } from 'node:fs';
import { safeMinor } from '../money.js';

export const rawFields = Object.freeze(['external_id','amount_minor','currency','basis','amount_fidelity','amount_field','finality',
  'rate_version','quantity','unit','rate_effective_date','period_plan','endpoint_version','pricing_note','billable_quantity']);
const table = JSON.parse(readFileSync(new URL('../rates/neon.json',import.meta.url),'utf8'));
const metrics = Object.keys(table.metrics);
const legacyMetrics = ['compute_time_seconds','logical_size_bytes_hour'];
const fail = (code,message) => Object.assign(new Error(message),{code});
function context(c) {
  if (!c?.token || typeof c.token!=='string' || !/^[a-z0-9-]{1,60}$/.test(c.account_id || '') ||
      (c.org_id && c.org_id!==c.account_id)) throw fail('credential_invalid','Bind a Neon organization id and its API key.');
  return c;
}
async function request(c,path,query={}) {
  const url=new URL(`https://console.neon.tech/api/v2${path}`);
  for(const [key,value] of Object.entries(query))url.searchParams.set(key,value);
  const response=await fetch(url,{headers:{Accept:'application/json',Authorization:`Bearer ${c.token}`},redirect:'error'});
  if(!response.ok)throw fail(`http_${response.status}`,`Neon request failed (HTTP ${response.status}); check organization, plan and key scope.`);
  return response.json();
}
async function pages(c,path,query) {
  const rows=[],seen=new Set();let cursor='';
  do {
    if(seen.has(cursor))throw fail('endpoint_changed','Repeated Neon pagination cursor; snapshot discarded.');
    seen.add(cursor);
    let data;
    try {data=await request(c,path,{...query,...(cursor?{cursor}:{})});}
    catch(error) {if(seen.size>1)throw fail('pagination_failed','Neon pagination failed; snapshot discarded.');throw error;}
    if(!Array.isArray(data.projects) || (data.pagination!==undefined && (!data.pagination || typeof data.pagination!=='object')))
      throw fail('endpoint_changed','Neon project response shape changed.');
    rows.push(...data.projects);
    cursor=data.pagination?.cursor ?? '';
    if(typeof cursor!=='string')throw fail('endpoint_changed','Invalid Neon pagination cursor.');
  } while(cursor);
  const ids=new Set();
  for(const row of rows) {
    const id=row.project_id ?? row.id;
    if(typeof id!=='string' || !id || ids.has(id))throw fail('endpoint_changed','Invalid or duplicate Neon project.');
    ids.add(id);
  }
  return rows;
}
async function organization(c) {
  const data=await request(c,`/organizations/${encodeURIComponent(c.account_id)}`);
  if(data.id!==c.account_id || typeof data.plan!=='string')throw fail('account_mismatch','Neon organization does not match this source.');
  return data;
}
export async function discover(credential) {
  const c=context(credential);
  const rows=await pages(c,'/projects',{org_id:c.account_id,limit:100});
  return rows.map(r=>{
    if(typeof r.name!=='string' || !r.name || (r.org_id && r.org_id!==c.account_id))throw fail('account_mismatch','Neon project is outside this organization or has no name.');
    return {id:`${c.account_id}/${r.id}`,project_id:r.id,name:r.name};
  });
}
function windowCheck(w) {
  if(!/^\d{4}-\d{2}-01$/.test(w?.start || ''))throw fail('window_invalid','Neon requires a calendar-month window.');
  const next=new Date(`${w.start}T00:00:00Z`);next.setUTCMonth(next.getUTCMonth()+1);
  if(!Number.isFinite(next.getTime()) || next.toISOString().slice(0,10)!==w.end)throw fail('window_invalid','Neon requires a calendar-month window.');
}
function rate(plan,date,version) {
  const selected=table.rates.filter(r=>r.endpoint===version && r.plans.includes(plan) && r.effective_date<=date)
    .sort((a,b)=>b.effective_date.localeCompare(a.effective_date))[0];
  if(!selected?.version || !selected.effective_date)throw fail('rate_unavailable','No dated Neon rate for this plan and period; snapshot discarded.');
  return selected;
}
function quantity(value) {
  if(!Number.isSafeInteger(value) || value<0)throw fail('endpoint_changed','Neon quantity is missing, negative or unsafe.');
  return value;
}
function price(q,definition,dollars) {
  const [whole,fraction='']=dollars.split('.'),scale=10n**BigInt(fraction.length);
  const numerator=BigInt(q)*BigInt(whole+fraction)*100n,denominator=BigInt(definition.divisor)*scale;
  return safeMinor((numerator+denominator/2n)/denominator);
}
function normalize(rows,resources,w,version) {
  const entries=[],identities=new Set(),transfer=new Map();
  for(const project of rows) {
    const resource=resources.find(r=>r.project_id===project.project_id);
    if(!resource || !Array.isArray(project.periods))throw fail('endpoint_changed','Unknown Neon project or invalid consumption periods.');
    const buckets=[];
    for(const period of project.periods) {
      if(!period.period_id || !period.period_plan || !Number.isFinite(Date.parse(period.period_start)) || !Array.isArray(period.consumption))
        throw fail('endpoint_changed','Neon billing period shape changed.');
      for(const bucket of period.consumption)buckets.push({period,bucket});
    }
    buckets.sort((a,b)=>a.bucket.timeframe_start.localeCompare(b.bucket.timeframe_start));
    for(const {period,bucket} of buckets) {
      const start=bucket.timeframe_start,end=bucket.timeframe_end;
      if(!/^\d{4}-\d{2}-\d{2}T00:00:00Z$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}T00:00:00Z$/.test(end || '') ||
          !Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end)) || start>=end || start.slice(0,10)<w.start || end.slice(0,10)>w.end)
        throw fail('endpoint_changed','Neon timeframe is invalid or outside the window.');
      const selected=rate(period.period_plan,start.slice(0,10),version);
      if(table.rates.some(r=>r.endpoint===version && r.plans.includes(period.period_plan) && r.effective_date>start.slice(0,10) && r.effective_date<end.slice(0,10)))
        throw fail('rate_unavailable','Neon timeframe crosses a rate change.');
      const values=version==='v2'?bucket.metrics:legacyMetrics.map(metric_name=>({metric_name,value:bucket[metric_name]}));
      if(!Array.isArray(values))throw fail('endpoint_changed','Neon metrics shape changed.');
      for(const item of values) {
        const definition=table.metrics[item.metric_name];
        if(!definition || !selected.prices[item.metric_name])throw fail('rate_unavailable','Neon metric has no supported plan rate.');
        const q=quantity(item.value),key=JSON.stringify([resource.id,period.period_id,start,end,item.metric_name]);
        if(q>0 && item.metric_name==='private_network_transfer_bytes' && period.period_plan==='launch')
          throw fail('rate_unavailable','Private networking is not priced for the Neon Launch plan.');
        if(identities.has(key))throw fail('endpoint_changed','Duplicate Neon consumption metric.');
        identities.add(key);let billable=q;
        if(item.metric_name==='extra_branches_month')billable=Math.max(0,q-(selected.branches-1)*(Date.parse(end)-Date.parse(start))/3600000);
        if(item.metric_name==='public_network_transfer_bytes') {
          const used=transfer.get(resource.id) || 0,allowance=selected.transfer_allowance_bytes;
          billable=Math.max(0,used+q-allowance)-Math.max(0,used-allowance);transfer.set(resource.id,quantity(used+q));
        }
        entries.push({external_id:key,kind:'charge',category:'infra',service:'database',vendor_resource_id:resource.id,vendor_resource_name:resource.name,
          period_start:start.slice(0,10),period_end:end.slice(0,10),quantity:q,unit:definition.unit,billable_quantity:billable,
          amount_minor:price(billable,definition,selected.prices[item.metric_name]),currency:'USD',basis:'billed',amount_fidelity:'metered',
          amount_field:item.metric_name,finality:'unknown',rate_version:selected.version,rate_effective_date:selected.effective_date,
          period_plan:period.period_plan,endpoint_version:version,pricing_note:selected.note});
      }
    }
  }
  return entries;
}
async function consumption(c,w,version) {
  return pages(c,version==='v2'?'/consumption_history/v2/projects':'/consumption_history/projects',
    {org_id:c.account_id,from:`${w.start}T00:00:00Z`,to:`${w.end}T00:00:00Z`,granularity:'daily',limit:100,
      metrics:(version==='v2'?metrics.filter(m=>!legacyMetrics.includes(m)):legacyMetrics).join(',')});
}
async function available(c,w,resources) {
  try {return {version:'v2',entries:normalize(await consumption(c,w,'v2'),resources,w,'v2')};}
  catch(error) {
    // Only a first-page plan refusal permits the legacy probe. A page failure
    // must never turn an incomplete v2 window into a successful legacy window.
    if(error.code!=='http_403')throw error;
    return {version:'v1',entries:normalize(await consumption(c,w,'v1'),resources,w,'v1')};
  }
}
export async function test(credential) {
  const c=context(credential),org=await organization(c),resources=await discover(c);
  if(org.plan==='free')return {connection:{valid:true},resources:{discovered:resources},billing:{available:false,status:'Connected to Neon — billing amounts unavailable (free plan)',amount_field:null,finality_marker:null}};
  // Capability probes need a bounded window; actual pricing follows each
  // response period_plan, never the account's current plan alone.
  const month=new Date().toISOString().slice(0,7),start=`${month}-01`,end=new Date(`${start}T00:00:00Z`);end.setUTCMonth(end.getUTCMonth()+1);
  try {
    const result=await available(c,{start,end:end.toISOString().slice(0,10)},resources);
    rate(org.plan,new Date().toISOString().slice(0,10),result.version);
    return {connection:{valid:true},resources:{discovered:resources},billing:{available:true,status:`${org.plan}: ${result.version} metered`,amount_field:result.entries[0]?.amount_field || (result.version==='v2'?'compute_unit_seconds':'compute_time_seconds'),finality_marker:'unknown'}};
  } catch(error) {
    if(!['http_403','rate_unavailable'].includes(error.code))throw error;
    return {connection:{valid:true},resources:{discovered:resources},billing:{available:false,status:'Connected to Neon — billing amounts unavailable (plan or rate unsupported)',amount_field:null,finality_marker:null}};
  }
}
export async function poll(credential,window) {
  const c=context(credential);windowCheck(window);
  const org=await organization(c);
  if(org.plan==='free')throw fail('billing_unavailable','Connected to Neon — billing amounts unavailable (free plan).');
  const resources=await discover(c),result=await available(c,window,resources);
  return {complete:true,entries:result.entries,resources};
}
export function fixture() {
  return JSON.parse(readFileSync(new URL('../../../tests/fixtures/ledger/neon.json',import.meta.url),'utf8'));
}

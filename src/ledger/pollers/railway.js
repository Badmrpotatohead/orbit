import { readFileSync } from 'node:fs';
import { railwayGql } from '../../deploy.js';
import { safeMinor,toMinor } from '../money.js';

const rates=JSON.parse(readFileSync(new URL('../rates/railway.json',import.meta.url),'utf8'));
export const provenance="shape verified against Railway's published query, not a recorded response";
export const rawFields=Object.freeze(['external_id','amount_minor','currency','basis','amount_fidelity','amount_field','finality',
  'rate_version','quantity','unit','rate_effective_date','pricing_note']);
const fail=message=>new Error(message);
function context(c) {
  if(typeof c?.token!=='string' || !c.token || typeof c.account_id!=='string' || !c.account_id ||
    (c.team_id && c.team_id!==c.account_id) || (c.org_id && c.org_id!==c.account_id))throw fail('Bind a token and its Railway workspace id.');
  return c;
}
async function request(c,query,variables,operation) {
  try {return await railwayGql(query,variables,operation,{credential:context(c).token});}
  catch(error) {throw Object.assign(fail(error.code==='AUTH_FAILED'?'Railway authorization failed; check workspace and billing scope.':'Railway request failed; check workspace and billing scope.'),{code:error.code==='AUTH_FAILED'?'authorization':error.code});}
}
export async function discover(credential) {
  const c=context(credential),rows=[],seen=new Set();let after=null;
  do {
    const data=await request(c,`query LedgerRailwayProjects($workspaceId:String!,$after:String) {
      projects(workspaceId:$workspaceId,first:100,after:$after,includeDeleted:true) {
        edges { node { id name } } pageInfo { hasNextPage endCursor }
      }
    }`,{workspaceId:c.account_id,after},'LedgerRailwayProjects');
    const page=data?.projects;
    if(!Array.isArray(page?.edges) || typeof page.pageInfo?.hasNextPage!=='boolean')throw fail('Railway projects pagination unavailable.');
    for(const {node} of page.edges) {
      if(typeof node?.id!=='string' || !node.id || typeof node.name!=='string' || seen.has(node.id))throw fail('Invalid or repeated Railway project.');
      seen.add(node.id);rows.push({id:node.id,name:node.name});
    }
    const next=page.pageInfo.endCursor;
    if(page.pageInfo.hasNextPage && (typeof next!=='string' || !next || next===after || seen.has(`cursor:${next}`)))throw fail('Invalid Railway project cursor.');
    if(page.pageInfo.hasNextPage)seen.add(`cursor:${next}`);
    after=page.pageInfo.hasNextPage?next:null;
  } while(after);
  return rows;
}
const typeRef='kind name ofType { kind name ofType { kind name ofType { kind name } } }';
const named=type=>type?.name || (type?.ofType?named(type.ofType):null);
const list=type=>type?.kind==='LIST' || (type?.kind==='NON_NULL' && list(type.ofType));
async function schema(c) {
  const data=await request(c,`query LedgerRailwaySchema { __schema { queryType { name } types {
    name fields { name description args { name } type { ${typeRef} } }
  } } }`,{},'LedgerRailwaySchema');
  const types=data?.__schema?.types;
  if(!Array.isArray(types))throw fail('Railway schema introspection unavailable.');
  const query=types.find(t=>t.name===data.__schema.queryType?.name);
  for(const name of ['estimatedUsage','usage']) {
    const root=query?.fields?.find(f=>f.name===name),args=root?.args?.map(a=>a.name) || [];
    // A list has no pagination contract. Unknown connection shapes fail closed.
    if(!list(root?.type) || !['workspaceId','measurements','startDate','endDate','groupBy','includeDeleted'].every(a=>args.includes(a)))continue;
    const fields=types.find(t=>t.name===named(root.type))?.fields || [];
    if(!fields.some(f=>f.name==='measurement') || !fields.some(f=>f.name==='tags'))continue;
    const dollar=fields.find(f=>/estimate/i.test(f.description || '') && /\b(USD|US dollars?)\b/i.test(f.description || '') &&
      ['Float','Decimal','BigDecimal','String'].includes(named(f.type)));
    const finality=fields.find(f=>f.name==='finalized' && named(f.type)==='Boolean' && /final/i.test(f.description || ''));
    if(name==='estimatedUsage' && dollar)return {path:'estimated-dollar',root:name,field:dollar.name,finality:finality?.name || null,rate_version:'vendor-estimate-no-rate'};
    if(name==='usage' && fields.some(f=>f.name==='value'))return {path:'metered-measurement',root:name,field:'value',finality:finality?.name || null,rate_version:rates.version};
  }
  return null;
}
function windowCheck(w) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(w?.start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(w?.end || '') ||
    !Number.isFinite(Date.parse(w.start)) || !Number.isFinite(Date.parse(w.end)) || w.start>=w.end)throw fail('Invalid Railway usage window.');
}
async function usage(c,plan,w) {
  windowCheck(w);
  const data=await request(c,`query LedgerRailwayUsage($workspaceId:String!,$measurements:[MetricMeasurement!]!,$startDate:DateTime!,$endDate:DateTime!) {
    ${plan.root}(workspaceId:$workspaceId,measurements:$measurements,startDate:$startDate,endDate:$endDate,groupBy:[PROJECT_ID],includeDeleted:true) {
      measurement ${plan.field} tags { projectId serviceId } ${plan.finality || ''}
    }
  }`,{workspaceId:c.account_id,measurements:Object.keys(rates.rates),startDate:`${w.start}T00:00:00Z`,endDate:`${w.end}T00:00:00Z`},'LedgerRailwayUsage');
  if(!Array.isArray(data?.[plan.root]))throw fail('Railway usage is not a complete list.');
  return data[plan.root];
}
export async function test(credential) {
  const c=context(credential),resources=await discover(c),plan=await schema(c);
  if(!plan)return {connection:{valid:true},resources:{discovered:resources},billing:{available:false,status:`Billing schema unavailable; ${provenance}`}};
  const start=new Date().toISOString().slice(0,7)+'-01',end=new Date(`${start}T00:00:00Z`);end.setUTCMonth(end.getUTCMonth()+1);
  const rows=await usage(c,plan,{start,end:end.toISOString().slice(0,10)});
  return {connection:{valid:true},resources:{discovered:resources},billing:{available:true,path:plan.path,rate_version:plan.rate_version,
    amount_field:plan.field,finality_marker:plan.finality || 'unknown',status:`${rows.length?'Usage accessible':'Connected, nothing billed in probe window'}; ${provenance}`}};
}
function price(value,rate) {
  const match=/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if(!match || !Number.isFinite(Number(value)) || Number(value)<0)throw fail('Invalid Railway measurement.');
  const power=Number(match[3] || 0)-(match[2] || '').length;
  if(Math.abs(power)>100)throw fail('Railway quantity exponent out of range.');
  let numerator=BigInt(match[1]+(match[2] || ''))*BigInt(rate.minor_numerator),denominator=BigInt(rate.denominator);
  if(power>=0)numerator*=10n**BigInt(power);else denominator*=10n**BigInt(-power);
  return safeMinor((numerator+denominator/2n)/denominator);
}
export async function poll(credential,w) {
  const c=context(credential);windowCheck(w);
  const resources=await discover(c);
  const plan=await schema(c);if(!plan)throw fail('Railway billing schema unavailable; run Test.');
  const rows=await usage(c,plan,w),identities=new Set();
  const entries=rows.map(row=>{
    if(typeof row.measurement!=='string' || (row.tags!=null && typeof row.tags!=='object'))throw fail('Invalid Railway usage row.');
    const project=row.tags?.projectId || null,service=row.tags?.serviceId || null;
    if((project!==null && typeof project!=='string') || (service!==null && typeof service!=='string'))throw fail('Invalid Railway usage tags.');
    if(project && !resources.some(r=>r.id===project))throw fail('Railway usage project is outside the discovered workspace.');
    const id=JSON.stringify([c.account_id,w.start,w.end,project,service,row.measurement]);
    if(identities.has(id))throw fail('Duplicate Railway usage row.');identities.add(id);
    const metered=plan.path==='metered-measurement',rate=rates.rates[row.measurement];
    if(metered && (!rate?.effective_date || !rate.version || rate.version!==rates.version || w.start<rate.effective_date))throw fail('No dated Railway rate for this measurement and period.');
    const amount=metered?price(row.value,rate):toMinor(row[plan.field],'USD');
    if(amount<0 || (!metered && Number(row[plan.field])<0))throw fail('Negative Railway usage amount.');
    if(plan.finality && typeof row[plan.finality]!=='boolean')throw fail('Invalid Railway finality marker.');
    return {external_id:id,kind:'charge',category:'infra',service:'compute',vendor_resource_id:project,
      period_start:w.start,period_end:w.end,amount_minor:amount,currency:'USD',basis:'billed',
      amount_fidelity:metered?'metered':'estimated',amount_field:plan.field,finality:plan.finality?(row[plan.finality]?'final':'provisional'):'unknown',
      rate_version:metered?rate.version:null,...(metered?{quantity:String(row.value),unit:rate.unit,rate_effective_date:rate.effective_date}:{}),
      pricing_note:metered?rates.note:'Vendor USD estimate; no rate applied.'};
  });
  return {complete:true,entries,metrics:[]};
}
export function fixture() {
  const source=readFileSync(new URL('../../../tests/fixtures/ledger/railway.jsonc',import.meta.url),'utf8');
  return JSON.parse(source.slice(source.indexOf('\n')+1));
}

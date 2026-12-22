import { stripeFetch } from '../../stripe.js';
import { safeMinor, currencyDigits } from '../money.js';
import { readFileSync } from 'node:fs';

// The old string injection remains available to existing pollers. Stripe opts
// into source context explicitly; no global Vault lookup is ever used here.
export const rawFields = Object.freeze(['monetary_evidence','external_id','amount_minor','currency','basis','amount_fidelity','amount_field','finality','line_evidence']);
const API_VERSION = '2025-03-31.basil';
const id = value => typeof value === 'string' ? value : value?.id;
export const stripeMapId = (account, mode, resource) => JSON.stringify([account,mode,resource]);
export function fixture() {
  // Explicit test-only access. Production poll never reads this namespace.
  return JSON.parse(readFileSync(new URL('../../../tests/fixtures/ledger-stripe/recorded.json',import.meta.url),'utf8'));
}
function client(credential) {
  if (!credential || typeof credential.token !== 'string' || !credential.token ||
    !/^acct_[A-Za-z0-9_]+$/.test(credential.account_id || '') || !['test','live'].includes(credential.mode))
    throw new Error('Stripe requires an injected account, mode and credential');
  const keyMode = /^(?:rk|sk)_(test|live)_/.exec(credential.token)?.[1];
  if (keyMode !== credential.mode) throw new Error('Stripe key mode does not match this source');
  return path => stripeFetch(path,undefined,{credential:credential.token,stripeAccount:credential.account_id,apiVersion:API_VERSION});
}
async function pages(get, path, params = {}) {
  const rows=[], seen=new Set();let cursor;
  for (;;) {
    const query=new URLSearchParams({...params,limit:'100',...(cursor?{starting_after:cursor}:{})});
    const page=await get(`${path}?${query}`);
    if (page?.object !== 'list' || !Array.isArray(page.data) || typeof page.has_more !== 'boolean')
      throw new Error('Stripe endpoint changed: invalid paginated response');
    for (const row of page.data) {
      if (typeof row.id !== 'string' || !row.id || seen.has(row.id)) throw new Error('Stripe pagination repeated or omitted an id');
      seen.add(row.id);rows.push(row);
    }
    if (!page.has_more) return rows;
    if (!page.data.length) throw new Error('Stripe pagination did not advance');
    cursor=page.data.at(-1).id;
  }
}
function modeCheck(row, credential) {
  if (row?.livemode !== (credential.mode === 'live')) throw new Error('Stripe response mode does not match source');
}
async function identity(get, credential) {
  const account=await get('/v1/account');
  if (account?.id !== credential.account_id) throw new Error('Stripe response account does not match source');
  const balance=await get('/v1/balance');modeCheck(balance,credential);
}
async function products(get, credential) {
  const rows=await pages(get,'/v1/products');
  for (const row of rows) modeCheck(row,credential);
  return rows;
}
export async function discover(credential) {
  const get=client(credential);await identity(get,credential);
  return (await products(get,credential)).map(p=>({id:p.id,name:p.name || p.id}));
}
export async function test(credential) {
  const get=client(credential);await identity(get,credential);
  let discovered=[],available=false;
  try {discovered=(await products(get,credential)).map(p=>({id:p.id,name:p.name || p.id}));} catch { /* Billing capability is independent. */ }
  try {
    const sample=await get('/v1/balance_transactions?limit=1');
    if (sample?.object !== 'list' || !Array.isArray(sample.data) || typeof sample.has_more !== 'boolean') throw new Error('Invalid Stripe billing response');
    sample.data.forEach(validateTransaction);available=true;
  } catch { /* Refused billing is not a zero balance. */ }
  return {connection:{valid:true},resources:{discovered},billing:{available,amount_field:'balance_transaction.amount',finality_marker:'balance_transaction.status'}};
}
function validateTransaction(bt) {
  if (bt?.object !== 'balance_transaction' || typeof bt.id !== 'string' || !bt.id ||
    typeof bt.type !== 'string' || !Number.isSafeInteger(bt.created) || !['available','pending'].includes(bt.status))
    throw new Error('Stripe endpoint changed: invalid balance transaction');
  safeMinor(bt.amount);safeMinor(bt.fee);safeMinor(bt.net);
  currencyDigits(String(bt.currency).toUpperCase());
  if (BigInt(bt.amount)-BigInt(bt.fee) !== BigInt(bt.net)) throw new Error('Stripe transaction net does not reconcile');
}
function classify(bt) {
  const category=bt.reporting_category;
  // Disputes normally arrive as type=adjustment. Classify the accounting
  // category before the transport type; a reversal is never sales revenue.
  if (category === 'dispute_reversal' || category === 'dispute_reversed') return 'reversal';
  if (category === 'dispute' || category === 'dispute_loss' || bt.type === 'issuing_dispute') return 'dispute';
  if (['payment_reversal','refund_failure','payment_failure_refund','payout_cancel','payout_failure','transfer_cancel','transfer_failure','transfer_refund'].includes(bt.type)) return 'reversal';
  if (['charge','payment'].includes(bt.type) && (!category || category === 'charge' || category === 'payment')) return 'revenue';
  if (['refund','payment_refund'].includes(bt.type)) return 'refund';
  if (bt.type === 'transfer' || bt.type === 'connect_collection_transfer') return 'transfer';
  if (bt.type === 'payout') return 'payout';
  if (['stripe_fee','stripe_fx_fee','tax_fee'].includes(bt.type)) return bt.amount <= 0 ? 'fee' : 'credit';
  if (bt.type === 'adjustment') return 'adjustment';
  throw new Error('Stripe endpoint changed: unsupported balance transaction type');
}
export async function poll(credential, window) {
  const get=client(credential);await identity(get,credential);
  const start=Date.parse(`${window.start}T00:00:00Z`)/1000,end=Date.parse(`${window.end}T00:00:00Z`)/1000;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end<=start) throw new Error('Invalid Stripe window');
  const txs=await pages(get,'/v1/balance_transactions',{'created[gte]':String(start),'created[lt]':String(end)});
  const catalog=new Map((await products(get,credential)).map(p=>[p.id,p]));
  const cache=new Map();
  const retrieve=async(path)=>{if(!cache.has(path))cache.set(path,await get(path));return cache.get(path);};
  const mapped=(price,product)=>{
    const maps=credential.projectMap || [], registered=new Set(credential.registeredProjects || []);
    for (const resource of [price,product].filter(Boolean)) {
      const matches=maps.filter(m=>m.vendor_resource_id===stripeMapId(credential.account_id,credential.mode,resource) && m.confidence!=='metadata');
      if (matches.length) return matches.length===1 && registered.has(matches[0].orbit_project) ? matches[0].orbit_project : null;
    }
    const project=catalog.get(product)?.metadata?.orbit_project;
    return credential.metadataOptIn===true && registered.has(project) ? project : null;
  };
  const attribution=async(bt,kind)=>{
    if (!['revenue','refund'].includes(kind)) return {allocation:null,line_evidence:[]};
    let source=bt.source;
    if (typeof source==='string' && /^(ch_|py_)/.test(source)) source=await retrieve(`/v1/charges/${encodeURIComponent(source)}`);
    else if (typeof source==='string' && source.startsWith('re_')) source=await retrieve(`/v1/refunds/${encodeURIComponent(source)}`);
    if (source?.object==='refund' && source.charge) {
      modeCheck(source,credential);
      source=await retrieve(`/v1/charges/${encodeURIComponent(id(source.charge))}`);
    }
    if (source?.object!=='charge') return {allocation:null,line_evidence:[]};
    modeCheck(source,credential);
    let lines;
    if (id(source.invoice)) lines=await pages(get,`/v1/invoices/${encodeURIComponent(id(source.invoice))}/lines`);
    else if (id(source.payment_intent)) {
      // Basil removed charge.invoice. Resolve its replacement before Checkout.
      const payments=await pages(get,'/v1/invoice_payments',{'payment[type]':'payment_intent','payment[payment_intent]':id(source.payment_intent)});
      if (payments.length>1) return {allocation:null,line_evidence:[]};
      if (payments.length===1 && id(payments[0].invoice)) {
        lines=await pages(get,`/v1/invoices/${encodeURIComponent(id(payments[0].invoice))}/lines`);
      } else if (payments.length===0) {
        const sessions=await pages(get,'/v1/checkout/sessions',{payment_intent:id(source.payment_intent)});
        if (sessions.length!==1) return {allocation:null,line_evidence:[]};
        modeCheck(sessions[0],credential);
        lines=await pages(get,`/v1/checkout/sessions/${encodeURIComponent(sessions[0].id)}/line_items`);
      }
    }
    if (!lines?.length) return {allocation:null,line_evidence:[]};
    const evidence=[],weights=new Map();let resolvable=true,total=0n;
    for (const line of lines) {
      if (line.livemode!==undefined) modeCheck(line,credential);
      const price=id(line.price) || line.pricing?.price_details?.price;
      const product=id(line.price?.product) || line.pricing?.price_details?.product;
      const amount=line.amount_total ?? line.amount;
      safeMinor(amount);
      const project=mapped(price,product);
      // Credits, discounts/tax mismatches, FX and incomplete product mappings
      // cannot substantiate a vendor split. Keep the whole movement unassigned.
      resolvable &&= amount>=0 && line.currency===bt.currency && Boolean(project);
      total+=BigInt(amount);
      if(project)weights.set(project,safeMinor(BigInt(weights.get(project)||0)+BigInt(amount)));
      evidence.push({id:line.id,price:price || null,product:product || null,project:project || null,amount_minor:amount,currency:line.currency});
    }
    const expected=BigInt(Math.abs(bt.amount));
    if (!resolvable || total<=0n || (total!==expected && (kind!=='refund' || weights.size!==1))) return {allocation:null,line_evidence:evidence};
    return {allocation:{basis:'vendor',projects:[...weights].map(([project,weight])=>({project,weight}))},line_evidence:evidence};
  };
  const entries=[];
  for (const bt of txs) {
    validateTransaction(bt);
    if (bt.created<start || bt.created>=end) throw new Error('Stripe returned a transaction outside the requested window');
    const kind=classify(bt);
    if ((kind==='revenue' && bt.amount<0) || (kind==='refund' && bt.amount>0)) throw new Error('Stripe transaction sign does not match kind');
    const day=new Date(bt.created*1000).toISOString().slice(0,10),next=new Date(bt.created*1000);next.setUTCDate(next.getUTCDate()+1);
    const base={external_id:bt.id,service:'payments',category:kind,period_start:day,period_end:next.toISOString().slice(0,10),
      currency:bt.currency.toUpperCase(),basis:'billed',amount_fidelity:'invoice',monetary_evidence:'provider_charge',finality:bt.status==='available'?'final':'provisional',allocation:null};
    const allocation=await attribution(bt,kind);
    const standaloneFee=['fee','credit'].includes(kind);
    entries.push({...base,...allocation,kind,amount_minor:standaloneFee?-bt.amount:bt.amount,
      amount_field:'balance_transaction.amount',...(['refund','credit'].includes(kind)?{against_kind:kind==='refund'?'revenue':'fee'}:{})});
    if (bt.fee || kind==='revenue') entries.push({...base,...allocation,kind:bt.fee<0?'credit':'fee',amount_minor:bt.fee,
      amount_field:'balance_transaction.fee',...(bt.fee<0?{against_kind:'fee'}:{})});
  }
  return {complete:true,entries};
}

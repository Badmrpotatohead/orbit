import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { currencyDigits, safeMinor } from '../money.js';

// Cloudflare account billing (#8561). Billing history is the only monetary
// feed; Billable Usage v1 is supplementary detail and never actual spending.
// Restricted v2 (GET /billable/usage) carries no monetary fields; never used.
export const ORIGIN = 'https://api.cloudflare.com';
export const HISTORY_PATH = '/accounts/{account_id}/billing/history';
export const USAGE_PATH = '/accounts/{account_id}/billable-usage';
export const INFO_PATH = '/accounts/{account_id}/billable-usage/info';
export const HISTORY_AMOUNT_FIELD = 'billing_history.amount';
export const USAGE_AMOUNT_FIELD = 'BilledCost';
export const USAGE_RATE_VERSION = 'cloudflare-billable-usage-v1';
export const rawFields = Object.freeze(['monetary_evidence','external_id','amount_minor','currency','basis','amount_fidelity','amount_field',
  'finality','rate_version','quantity','unit']);
// Only usage detail may survive a refresh in which its optional feed failed.
// Financial history rows are always replaced by the complete new snapshot.
export const retainableFields = Object.freeze([USAGE_AMOUNT_FIELD]);
const PAGE_SIZE = 50, MAX_HISTORY = 5000, MAX_ZONES = 2000;

// The published contract (OpenAPI operation account-billing-history-get-
// billing-history) documents no type/action/status vocabulary: its only example
// is type "charge", action "subscription" and the placeholder status "status".
// No sanitized recorded Cloudflare response is available. So this contract
// recognizes no event as an expense; every event stays an explicit limitation.
// Add a rule only with recorded provider evidence, naming that evidence.
export const DOCUMENTED_CONTRACT = Object.freeze({version:'cloudflare-history-documented-2026-11-23',evidence:'documentation',rules:Object.freeze([])});
const TREATMENTS = ['invoice','provider_charge','settlement','refund','credit','excluded'];

const fail = (code,message,extra={}) => Object.assign(new Error(message),{code,...extra});
function context(credential) {
  if (!credential || typeof credential.token !== 'string' || !credential.token || !/^[0-9a-f]{32}$/.test(credential.account_id || ''))
    throw fail('credential_invalid','Bind the 32-character Cloudflare account ID and an existing API token reference.');
  return credential;
}
function validContract(contract) {
  if (!contract || typeof contract.version !== 'string' || !Array.isArray(contract.rules)) throw new Error('Invalid Cloudflare history contract');
  const keys = new Set();
  for (const rule of contract.rules) {
    const key = JSON.stringify([rule.type,rule.action,rule.status ?? null]);
    if (keys.has(key) || !TREATMENTS.includes(rule.treatment) || typeof rule.type !== 'string' || typeof rule.action !== 'string' ||
      (rule.status !== null && typeof rule.status !== 'string') || !['positive','negative'].includes(rule.sign) || typeof rule.evidence !== 'string' ||
      (rule.finality !== undefined && !['final','provisional','unknown'].includes(rule.finality)))
      throw new Error('Invalid Cloudflare history rule');
    keys.add(key);
  }
  return contract;
}

// Fixed origin, no redirects. Credentials and raw bodies never leave this function.
async function request(c,path,params={}) {
  const url = new URL(`/client/v4${path.replace('{account_id}',c.account_id)}`,ORIGIN);
  for (const [key,value] of Object.entries(params)) url.searchParams.set(key,String(value));
  if (url.origin !== ORIGIN) throw fail('endpoint_changed','Unsafe Cloudflare API origin.');
  let response;
  try {
    response = await fetch(url,{headers:{Accept:'application/json',Authorization:`Bearer ${c.token}`},redirect:'error'});
  } catch { throw fail('request_failed','Cloudflare request failed or redirected.'); }
  if (response.status === 401) throw fail('authorization','Cloudflare did not accept this API token.',{status:401});
  if (response.status === 403) throw fail('forbidden','Cloudflare refused this request for the bound account.',{status:403});
  if (response.status === 404) throw fail('unavailable','This Cloudflare endpoint is unavailable for the bound account.',{status:404});
  if (response.status === 429) throw fail('rate_limited','Cloudflare rate limited the request; the previous snapshot is retained.',{status:429});
  if (!response.ok) throw fail('request_failed',`Cloudflare request failed (HTTP ${response.status}).`,{status:response.status});
  let body;
  try { body = await response.json(); } catch { throw fail('endpoint_changed','Cloudflare returned a malformed response.'); }
  if (!body || body.success !== true || !('result' in body)) throw fail('endpoint_changed','Cloudflare response did not report success.');
  return body;
}
async function verifyToken(c) {
  // User tokens and account-owned tokens have separate verify endpoints.
  for (const path of ['/user/tokens/verify','/accounts/{account_id}/tokens/verify']) {
    try {
      const {result} = await request(c,path);
      if (result?.status === 'active') return;
      throw fail('authorization','The Cloudflare API token is not active.');
    } catch (error) {
      if (!['authorization','forbidden','unavailable'].includes(error.code) || error.message.includes('not active')) throw error;
    }
  }
  throw fail('authorization','Cloudflare did not accept this API token.');
}
// Account details need a separate permission. When readable they must name
// the bound account; a refusal leaves the billing probe to decide access.
async function checkAccount(c) {
  try {
    const {result} = await request(c,'/accounts/{account_id}');
    if (result?.id !== c.account_id) throw fail('account_mismatch','Cloudflare returned a different account.');
    return 'readable';
  } catch (error) {
    if (['forbidden','unavailable'].includes(error.code)) return 'not_readable';
    throw error;
  }
}
async function zones(c) {
  const rows = [], seen = new Set();
  for (let page = 1;; page++) {
    const body = await request(c,'/zones',{'account.id':c.account_id,per_page:PAGE_SIZE,page});
    const info = body.result_info;
    if (!Array.isArray(body.result) || !info || info.page !== page || body.result.length > PAGE_SIZE) throw fail('endpoint_changed','Cloudflare zone pagination changed.');
    for (const zone of body.result) {
      if (typeof zone?.id !== 'string' || typeof zone.name !== 'string' || seen.has(zone.id)) throw fail('endpoint_changed','Cloudflare zone list repeated or malformed.');
      if (zone.account?.id !== c.account_id) throw fail('account_mismatch','Cloudflare zone belongs to another account.');
      seen.add(zone.id); rows.push({id:`${c.account_id}/${zone.id}`,name:zone.name});
    }
    if (rows.length > MAX_ZONES) throw fail('endpoint_changed','Cloudflare zone list exceeds the bounded discovery limit.');
    if (!body.result.length || page >= (info.total_pages ?? page)) return rows;
  }
}
export async function discover(credential) {
  const c = context(credential);
  return zones(c);
}

// Drain the documented page/per_page pagination before any classification.
async function history(c) {
  const items = [], ids = new Set();
  let total = null;
  for (let page = 1;; page++) {
    let body;
    try { body = await request(c,HISTORY_PATH,{page,per_page:PAGE_SIZE}); }
    catch (error) {
      if (page > 1) throw fail('request_failed',`Cloudflare billing history failed on page ${page}; snapshot discarded.`,{cause:error.code});
      throw error;
    }
    const info = body.result_info;
    if (!Array.isArray(body.result) || !info || !Number.isSafeInteger(info.total_count) || info.total_count < 0 ||
      (info.page !== undefined && info.page !== page) || body.result.length > PAGE_SIZE)
      throw fail('endpoint_changed','Cloudflare billing history pagination changed.');
    if (total === null) total = info.total_count;
    else if (total !== info.total_count) throw fail('endpoint_changed','Cloudflare billing history changed during the import.');
    if (total > MAX_HISTORY) throw fail('endpoint_changed','Cloudflare billing history exceeds the bounded import limit.');
    for (const item of body.result) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id || item.id.length > 160)
        throw fail('endpoint_changed','A Cloudflare billing item has no stable identifier.');
      if (ids.has(item.id)) throw fail('endpoint_changed','Cloudflare repeated a billing history page or item.');
      const day = isoDay(item.occurred_at);
      if (!day) throw fail('endpoint_changed','A Cloudflare billing item has an invalid occurrence time.');
      for (const key of ['type','action','status','currency','invoice_id','receipt_id','source_invoice_id'])
        if (item[key] != null && typeof item[key] !== 'string') throw fail('endpoint_changed','Cloudflare billing item shape changed.');
      for (const key of ['amount','amount_to_pay'])
        if (item[key] != null && typeof item[key] !== 'number') throw fail('endpoint_changed','Cloudflare billing amount shape changed.');
      ids.add(item.id); items.push({...item,day});
    }
    if (items.length === total) return items;
    if (!body.result.length || items.length > total) throw fail('endpoint_changed','Cloudflare billing history ended before its declared count.');
  }
}
function isoDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(Date.parse(value))) return null;
  return new Date(Date.parse(value)).toISOString().slice(0,10);
}
const nextDay = day => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate()+1); return d.toISOString().slice(0,10); };
// JSON numbers arrive in major units. Accept only an exact minor-unit value;
// a sub-minor fraction is ambiguous and is never rounded into money.
export function exactMinor(value,currency) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const digits = currencyDigits(currency);
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) return null;
  let fraction = match[3] || '', whole = match[2];
  const exponent = Number(match[4] || 0);
  let mantissa = whole + fraction, point = whole.length + exponent;
  if (point < 0) { mantissa = '0'.repeat(-point) + mantissa; point = 0; }
  if (point > mantissa.length) mantissa += '0'.repeat(point - mantissa.length);
  whole = mantissa.slice(0,point) || '0'; fraction = mantissa.slice(point).replace(/0+$/,'');
  if (fraction.length > digits) return null;
  const minor = BigInt(whole + fraction.padEnd(digits,'0'));
  try { return safeMinor(match[1] === '-' ? -minor : minor); } catch { return null; }
}
const supportedCurrency = currency => { try { return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) && currencyDigits(currency) >= 0; } catch { return false; } };

// Classification is a pure function of the drained history and the contract.
export function classifyHistory(items,window,c,contract = DOCUMENTED_CONTRACT) {
  validContract(contract);
  const rule = item => contract.rules.find(r => r.type === item.type && r.action === item.action && (r.status ?? null) === (item.status ?? null));
  const limitations = {}, excluded = {}, entries = [];
  const limit = (reason,item) => {
    if (item.day < window.start || item.day >= window.end) return;
    const row = limitations[reason] ||= {count:0,currencies:{}};
    row.count++;
    const minor = supportedCurrency(item.currency) ? exactMinor(item.amount,item.currency) : null;
    if (minor !== null) row.currencies[item.currency] = (row.currencies[item.currency] || 0) + minor;
  };
  const meaning = new Map();
  for (const item of items) {
    const r = rule(item);
    if (!r) { meaning.set(item.id,{reason:'unsupported_event'}); continue; }
    if (r.treatment === 'excluded') { meaning.set(item.id,{excluded:r.status ?? 'excluded'}); continue; }
    if (!supportedCurrency(item.currency)) { meaning.set(item.id,{reason:'unsupported_currency'}); continue; }
    const minor = exactMinor(item.amount,item.currency);
    if (minor === null || minor === 0 || (r.sign === 'positive') !== (minor > 0)) { meaning.set(item.id,{reason:'ambiguous_amount'}); continue; }
    meaning.set(item.id,{rule:r,minor:Math.abs(minor)});
  }
  // An invoice counts once. Two counted representations of one invoice must
  // agree; otherwise neither is published (no guessed winner).
  const charges = new Map();
  for (const item of items) {
    const m = meaning.get(item.id);
    if (!m.rule || !['invoice','provider_charge'].includes(m.rule.treatment)) continue;
    const key = item.invoice_id || `item:${item.id}`;
    (charges.get(key) || charges.set(key,[]).get(key)).push(item);
  }
  const counted = new Map();
  for (const [key,group] of charges) {
    const ranked = [...group].sort((a,b) => (meaning.get(a.id).rule.treatment === 'invoice' ? 0 : 1) - (meaning.get(b.id).rule.treatment === 'invoice' ? 0 : 1) ||
      a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id));
    const consistent = group.every(item => item.currency === ranked[0].currency && meaning.get(item.id).minor === meaning.get(ranked[0].id).minor);
    for (const item of group) meaning.set(item.id,consistent ? (item === ranked[0] ? meaning.get(item.id) : {excluded:'duplicate_representation'}) : {reason:'ambiguous_invoice'});
    if (consistent) counted.set(key,ranked[0]);
  }
  const refunded = new Map();
  for (const item of [...items].sort((a,b) => a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id))) {
    const m = meaning.get(item.id);
    if (!m.rule) continue;
    if (m.rule.treatment === 'settlement') {
      // A payment or receipt settles its invoice; it is never another expense.
      meaning.set(item.id,item.invoice_id && counted.has(item.invoice_id) ? {excluded:'settles_counted_invoice'} : {reason:'unlinked_settlement'});
    } else if (['refund','credit'].includes(m.rule.treatment)) {
      const original = item.invoice_id && counted.get(item.invoice_id);
      const used = (refunded.get(item.invoice_id) || 0) + m.minor;
      if (!original || original.currency !== item.currency || used > meaning.get(original.id).minor) meaning.set(item.id,{reason:'unlinked_adjustment'});
      else { refunded.set(item.invoice_id,used); meaning.set(item.id,{...m,against:original}); }
    }
  }
  for (const item of items) {
    const m = meaning.get(item.id);
    if (m.reason) { limit(m.reason,item); continue; }
    if (m.excluded) { if (item.day >= window.start && item.day < window.end) excluded[m.excluded] = (excluded[m.excluded] || 0) + 1; continue; }
    if (item.day < window.start || item.day >= window.end) continue;
    const r = m.rule, adjustment = ['refund','credit'].includes(r.treatment), digits = currencyDigits(item.currency);
    const settlement = adjustment ? undefined : item.amount_to_pay == null ? 'unreported' : item.amount_to_pay === 0 ? 'no_amount_remaining' : 'balance_due';
    entries.push({external_id:`history:${item.id}`,kind:adjustment ? r.treatment : 'charge',...(adjustment ? {against_kind:'charge'} : {}),
      category:'infra',service:item.action,period_start:item.day,period_end:nextDay(item.day),
      amount_minor:adjustment ? -m.minor : m.minor,currency:item.currency,basis:'billed',amount_fidelity:'invoice',
      monetary_evidence:r.treatment === 'invoice' ? 'invoice' : 'provider_charge',amount_field:HISTORY_AMOUNT_FIELD,finality:r.finality || 'unknown',
      financial_evidence:{contract:contract.version,identity:item.id,provider:'cloudflare',accountRef:c.account_id,
        periodStart:item.day,periodEndExclusive:nextDay(item.day),currency:item.currency,currencyExponent:digits,
        amountMinor:adjustment ? -m.minor : m.minor,provenance:`GET ${HISTORY_PATH}`,classification:`${item.type}/${item.action}`,
        status:item.status ?? null,observedAt:item.occurred_at,reconciliation:adjustment ? `history:${m.against.id}` : item.invoice_id || null,
        evidence:{kind:r.treatment,monetaryField:'amount',sourceUnit:'major',sourceAmount:String(item.amount),rounding:'exact',
          ...(settlement ? {settlement} : {})}}});
  }
  const limited = Object.values(limitations).reduce((n,row) => n + row.count,0);
  return {entries,coverage:{status:limited ? 'limited' : 'complete',contract:contract.version,contract_evidence:contract.evidence,
    counted:entries.length,excluded,limitations}};
}

// v1 requires the queried range to include the subscription anchor day. Each
// billing cycle intersecting the month is queried from its own anchor day.
const clampDay = (year,month,day) => new Date(Date.UTC(year,month,Math.min(day,new Date(Date.UTC(year,month+1,0)).getUTCDate()))).toISOString().slice(0,10);
export function cycleRanges(subscriptions,window) {
  const ranges = new Map();
  for (const sub of subscriptions) {
    const anchor = new Date(sub.billing_cycle_anchor_timestamp), started = isoDay(sub.start_timestamp), ended = sub.end_timestamp ? isoDay(sub.end_timestamp) : null;
    if (Number.isNaN(anchor.getTime()) || !started || (sub.end_timestamp && !ended)) throw fail('endpoint_changed','Cloudflare subscription metadata is malformed.');
    if (started >= window.end || (ended && ended < window.start)) continue;
    const [y,m] = window.start.split('-').map(Number), day = anchor.getUTCDate();
    for (const offset of [-1,0]) {
      const from = clampDay(y,m-1+offset,day), next = clampDay(y,m+offset,day);
      if (next <= window.start || from >= window.end) continue;
      // Whether `to` is inclusive is undocumented. Ending on the next anchor
      // covers both readings; repeated records must then agree exactly.
      ranges.set(`${from}/${next}`,{from,to:next});
    }
  }
  return [...ranges.values()].sort((a,b) => a.from.localeCompare(b.from));
}
async function usageDetail(c,window) {
  let info;
  try { info = (await request(c,INFO_PATH)).result; }
  catch (error) {
    if (error.code === 'forbidden') return {status:'unauthorized',entries:[]};
    if (error.code === 'unavailable') return {status:'unavailable',entries:[]};
    return {status:'failed',reason:error.code || 'request_failed',entries:[]};
  }
  if (!info || typeof info.covered !== 'boolean' || !Array.isArray(info.subscriptions)) return {status:'failed',reason:'endpoint_changed',entries:[]};
  if (!info.covered) return {status:'not_covered',entries:[]};
  let ranges;
  try { ranges = cycleRanges(info.subscriptions,window); } catch (error) { return {status:'failed',reason:error.code,entries:[]}; }
  if (!ranges.length) return {status:'no_active_subscription',subscriptions:info.subscriptions.length,entries:[]};
  const rows = new Map(), limitations = {};
  try {
    for (const range of ranges) {
      const {result} = await request(c,USAGE_PATH,range);
      if (!Array.isArray(result)) throw fail('endpoint_changed','Cloudflare usage response changed.');
      const local = new Set();
      for (const record of result) {
        if (record?.BillingAccountId !== c.account_id) throw fail('account_mismatch','Cloudflare usage belongs to another account.');
        const start = isoDay(record.ChargePeriodStart), end = isoDay(record.ChargePeriodEnd);
        if (!start || !end || end <= start || record.ChargeCategory !== 'Usage' || typeof record.ServiceName !== 'string')
          throw fail('endpoint_changed','Cloudflare usage record shape changed.');
        if (end <= window.start || start >= window.end) continue;
        if (start < window.start || end > window.end) { limitations.crosses_window = (limitations.crosses_window || 0) + 1; continue; }
        if (record.ChargeClass != null) { limitations.correction = (limitations.correction || 0) + 1; continue; }
        if (!supportedCurrency(record.BillingCurrency)) { limitations.unsupported_currency = (limitations.unsupported_currency || 0) + 1; continue; }
        const minor = exactMinor(record.BilledCost,record.BillingCurrency);
        if (minor === null || minor < 0) { limitations.ambiguous_amount = (limitations.ambiguous_amount || 0) + 1; continue; }
        // Dimensions only, never money: identity survives amount corrections.
        const key = JSON.stringify([record.SubscriptionId || '',record.ZoneId || '',record.ServiceFamilyName || '',record.ServiceName,
          record.ChargeDescription || '',record.PricingUnit || '',record.ChargePeriodStart,record.ChargePeriodEnd,record.BillingPeriodStart || '']);
        if (local.has(key)) throw fail('endpoint_changed','Cloudflare usage records cannot be distinguished.');
        local.add(key);
        const prior = rows.get(key);
        if (prior && (prior.minor !== minor || prior.record.BillingCurrency !== record.BillingCurrency)) throw fail('endpoint_changed','Cloudflare usage records conflict between billing cycles.');
        rows.set(key,{record,minor,start,end});
      }
    }
  } catch (error) {
    return {status:error.code === 'forbidden' ? 'unauthorized' : 'failed',reason:error.code || 'request_failed',entries:[]};
  }
  const entries = [...rows].map(([key,{record,minor,start,end}]) => {
    const quantity = Number.isFinite(record.ConsumedQuantity) && record.ConsumedQuantity >= 0 ? String(record.ConsumedQuantity) : null;
    const unit = [record.ConsumedUnit,record.PricingUnit].find(u => typeof u === 'string' && /^[\w ./%-]{1,80}$/.test(u)) || null;
    const zone = typeof record.ZoneId === 'string' && /^[0-9a-f]{32}$/.test(record.ZoneId) ? record.ZoneId : null;
    return {external_id:`usage:${createHash('sha256').update(key).digest('hex')}`,kind:'charge',category:'infra',service:record.ServiceName,
      vendor_resource_id:zone ? `${c.account_id}/${zone}` : null,vendor_resource_name:zone && typeof record.ZoneName === 'string' ? record.ZoneName : null,
      period_start:start,period_end:end,...(quantity && unit ? {quantity,unit} : {}),amount_minor:minor,currency:record.BillingCurrency,
      basis:'billed',amount_fidelity:'metered',rate_version:USAGE_RATE_VERSION,monetary_evidence:'usage_value',amount_field:USAGE_AMOUNT_FIELD,finality:'unknown',
      financial_evidence:{contract:USAGE_RATE_VERSION,identity:key.slice(0,1000),provider:'cloudflare',accountRef:c.account_id,periodStart:start,periodEndExclusive:end,
        currency:record.BillingCurrency,currencyExponent:currencyDigits(record.BillingCurrency),amountMinor:minor,provenance:`GET ${USAGE_PATH}`,
        classification:'usage_detail',status:typeof record.SubscriptionId === 'string' ? record.SubscriptionId.slice(0,160) : null,
        evidence:{kind:'usage_detail',monetaryField:USAGE_AMOUNT_FIELD,sourceUnit:'major',sourceAmount:String(record.BilledCost),rounding:'exact'}}};
  });
  return {status:Object.keys(limitations).length ? 'partial' : 'complete',subscriptions:info.subscriptions.length,ranges:ranges.length,limitations,entries};
}
async function probeDetail(c) {
  try {
    const {result} = await request(c,INFO_PATH);
    if (!result || typeof result.covered !== 'boolean' || !Array.isArray(result.subscriptions)) return 'failed';
    return !result.covered ? 'not_covered' : result.subscriptions.length ? 'available' : 'no_subscriptions';
  } catch (error) {
    if (error.code === 'authorization') throw error;
    return error.code === 'forbidden' ? 'unauthorized' : error.code === 'unavailable' ? 'unavailable' : 'failed';
  }
}
function windowCheck(window) {
  if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(window?.start || '')) throw fail('window_invalid','Cloudflare imports use canonical calendar-month windows.');
  const end = new Date(`${window.start}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth()+1);
  if (end.toISOString().slice(0,10) !== window.end) throw fail('window_invalid','Cloudflare imports use complete calendar-month windows.');
}

export function createCloudflarePoller({contract = DOCUMENTED_CONTRACT} = {}) {
  validContract(contract);
  return Object.freeze({rawFields,retainableFields,contract,
    discover,
    async test(credential) {
      const c = context(credential);
      await verifyToken(c);
      const account = await checkAccount(c);
      let discovered = [], resources = 'readable';
      try { discovered = await zones(c); }
      catch (error) { if (error.code !== 'forbidden') throw error; resources = 'zones_unauthorized'; }
      const base = {connection:{valid:true,account},resources:{discovered,status:resources}};
      let billing;
      try {
        const body = await request(c,HISTORY_PATH,{page:1,per_page:1});
        if (!Array.isArray(body.result) || !Number.isSafeInteger(body.result_info?.total_count)) throw fail('endpoint_changed','Cloudflare billing history shape changed.');
        // Readable history is not monetary coverage: the contract decides.
        billing = {available:true,status:contract.rules.some(r => ['invoice','provider_charge'].includes(r.treatment)) ? 'history' : 'history_unclassified',
          path:HISTORY_PATH,amount_field:HISTORY_AMOUNT_FIELD,finality_marker:'billing_history.status',contract:contract.version};
      } catch (error) {
        if (error.code === 'authorization') throw error;
        if (error.code === 'forbidden') billing = {available:false,status:'billing_unauthorized',amount_field:null,finality_marker:null};
        else if (error.code === 'unavailable') billing = {available:false,status:'history_unavailable',amount_field:null,finality_marker:null};
        else throw error;
      }
      return {...base,billing:{...billing,detail:await probeDetail(c)}};
    },
    async poll(credential,window) {
      const c = context(credential);
      windowCheck(window);
      await checkAccount(c);
      const financial = classifyHistory(await history(c),window,c,contract);
      const detail = await usageDetail(c,window);
      return {complete:true,entries:[...financial.entries,...detail.entries],
        // A missing optional detail feed keeps the previous detail rows.
        retain_amount_fields:['complete','partial'].includes(detail.status) ? [] : [USAGE_AMOUNT_FIELD],
        period_coverage:{financial:financial.coverage,detail:{status:detail.status,reason:detail.reason || null,records:detail.entries.length,
          subscriptions:detail.subscriptions ?? null,limitations:detail.limitations || {}}}};
    },
    fixture,
  });
}
// Loaded only by explicit offline fixture callers; never used by poll().
export function fixture() {
  return JSON.parse(readFileSync(new URL('../../../tests/fixtures/ledger/cloudflare.json',import.meta.url),'utf8'));
}
const documented = createCloudflarePoller();
export const test = documented.test, poll = documented.poll;

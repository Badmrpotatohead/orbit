import { localServiceUrl } from '../../local-origin.js';
import { readCreditsLedgerSource } from '../../credits.js';
import { normalizeImageStudio } from './image-studio.js';
import { normalizePixelLab } from './pixellab.js';
import { normalizeSivantsCredits } from './sivants-credits.js';
import { validDay } from '../subscriptions.js';
import { LEDGER_INTERNAL_CREDENTIAL } from '../../mcp-registry.js';
import { createHash } from 'node:crypto';

export const INTERNAL_FEEDS=Object.freeze(['image_studio','pixellab','sivants_credits']);
const normalizers={image_studio:normalizeImageStudio,pixellab:normalizePixelLab,sivants_credits:normalizeSivantsCredits};

// Contracts evidenced by Orbit's IS binding, credits client and PixelLab admin
// panel. A bare array or recent_events is not proof of a complete window.
export function normalizeInternalSnapshot(feed,snapshot,window) {
  const {data,account}=snapshot || {};
  const body=feed==='pixellab'?(data?.ledger || data):data;
  const rows=Array.isArray(body)?body:body?.transactions || body?.events || body?.recent_events;
  if(!normalizers[feed] || typeof account!=='string' || !account || !Array.isArray(rows) || body?.error || body?.unavailable)
    throw new Error('Internal ledger source is unavailable');
  const coverage=body?.coverage;
  if(body?.has_more || body?.next_cursor || body?.nextCursor || body?.truncated ||
    coverage?.complete!==true || coverage.start>window.start || coverage.end<window.end)
    throw new Error('Incomplete internal ledger window; previous snapshot retained');
  validDay(coverage.start);validDay(coverage.end);
  const dated=rows.map(row=>{
    const date=row.period_start || row.date || row.created_at || row.createdAt || row.timestamp || row.at ||
      (row.ts!=null?new Date(row.ts).toISOString():null);
    const day=validDay(date?.slice(0,10));
    return {...row,period_start:day,project:row.project || row.orbit_project || null};
  }).filter(row=>row.period_start>=window.start && row.period_start<window.end);
  const entries=normalizers[feed](dated);
  for(const entry of entries)if(entry.period_end>window.end)throw new Error('Internal entry outside requested window');
  // Identical upstream repeats are safe; conflicting repeats make the entire
  // correction incomplete. Never use an amount-dependent identity.
  const unique=new Map();
  for(const entry of entries) {
    const key=JSON.stringify([entry.external_id,entry.kind,entry.basis]);
    if(unique.has(key) && JSON.stringify(unique.get(key))!==JSON.stringify(entry))throw new Error('Conflicting internal event');
    unique.set(key,entry);
  }
  return {complete:true,account,entries:[...unique.values()]};
}

export async function readInternalWindow(feed,window,{fetchFn=fetch,resolveCredential,
  readCredits=source=>resolveCredential?Promise.resolve(resolveCredential(LEDGER_INTERNAL_CREDENTIAL)).then(jwt=>readCreditsLedgerSource(source,{jwt})):readCreditsLedgerSource(source)}={}) {
  let snapshot;
  if(feed==='image_studio') {
    const response=await fetchFn(`${localServiceUrl(4854)}/api/credits/transactions`,{method:'GET',signal:AbortSignal.timeout(10_000)});
    if(!response.ok)throw new Error('Image Studio ledger is unavailable');
    const data=await response.json().catch(()=>{throw new Error('Image Studio ledger returned an invalid response');});
    snapshot={data,account:typeof data?.account_id==='string'?createHash('sha256').update(`sivants:${data.account_id}`).digest('hex'):null};
  } else snapshot=await readCredits(feed);
  return normalizeInternalSnapshot(feed,snapshot,window);
}

export function importInternalWindow(store,feed,period,snapshot) {
  if(snapshot?.complete!==true)throw new Error('Only a complete internal source window may be published');
  const {account,entries}=snapshot;
  const id=`internal:${feed}:${JSON.stringify(account)}`;
  store.putSource({id,vendor:feed,vendor_account:account,display_name:`Recorded ${feed}`});
  store.importWindow({sourceId:id,period,entries,complete:true});
}

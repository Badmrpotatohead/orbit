import { existsSync } from 'node:fs';
import { monthWindow } from '../views.js';
import { queueDb } from '../../paths.js';

import { getDatabase } from '../../db-driver.js';
import { normalizedEntry } from './common.js';
import { INTERNAL_SOURCE_POLICY } from './policy.js';

export function normalizeApiUsage(rows, { rateVersion } = {}) {
  if (!rateVersion) throw new Error('api_usage requires the rate table version');
  const policy = INTERNAL_SOURCE_POLICY.api_usage;
  return rows.map(row => {
    const covered = row.billing_source !== 'byok';
    const amountFields = covered ? ['imputed_usd','cost_usd'] : policy.amount;
    return normalizedEntry('api_usage',row,{ amountFields, fidelity: policy.fidelity, rateVersion,
      monetaryEvidence: covered ? 'covered_usage' : 'usage_value',
      priority: covered ? policy.priority : policy.byok_priority, basis: covered ? policy.covered_basis : policy.byok_basis });
  });
}

// getDatabase installs the existing retained-history SELECT source with hot
// rows winning by id. This reader opens read-only and never queries the lossy
// api_usage_daily_rollup, including during copy-before-delete interruptions.
export function readApiUsageWindow(queuePath, { start, end, rateVersion }) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) throw new Error('Invalid api_usage window');
  const db = getDatabase(queuePath,{ readonly: true, fileMustExist: true });
  try {
    return normalizeApiUsage(db.prepare('SELECT * FROM api_usage WHERE ts>=? AND ts<? ORDER BY id').all(start,end),{ rateVersion });
  } finally { db.close(); }
}

// Publish only complete internal windows; never turn an unreadable source into
// an empty import. The retained-history reader is the same one A1 reconciles.
export function importApiUsageWindow(store, month, queuePath = queueDb) {
  const window = monthWindow(month);
  if (!existsSync(queuePath)) throw new Error('api_usage source is unavailable');
  const db = getDatabase(queuePath,{readonly:true,fileMustExist:true});
  let rows;
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='api_usage'").get()) throw new Error('api_usage source is unavailable');
    rows=db.prepare('SELECT * FROM api_usage WHERE ts>=? AND ts<? ORDER BY id').all(Date.parse(window.start),Date.parse(window.end));
  }
  finally { db.close(); }
  const groups=new Map();
  for (const row of rows) {
    const vendor=row.provider || 'api_usage',account=String(row.vendor_account || row.account_id || 'local');
    const id=`internal:api_usage:${JSON.stringify([vendor,account])}`;
    if(!groups.has(id))groups.set(id,{vendor,account,rows:[]});groups.get(id).rows.push(row);
  }
  // Clear a formerly populated window when hot+retained source evidence now
  // contains no events; keep the source and its other periods intact.
  for(const source of store.db.prepare("SELECT id,vendor,vendor_account FROM ledger_sources WHERE id LIKE 'internal:api_usage:%'").all())
    if(!groups.has(source.id))groups.set(source.id,{vendor:source.vendor,account:source.vendor_account,rows:[]});
  return store.db.transaction(()=>{
    for(const [id,group] of groups) {
      const priced=group.rows.filter(r=>r.amount_minor!=null || r.cost_usd!=null || r.imputed_usd!=null);
      if(priced.length!==group.rows.length)throw new Error('Incomplete api_usage monetary coverage; previous snapshot retained');
      const entries=normalizeApiUsage(priced,{rateVersion:'api-usage-recorded-cost-v1'});
      store.putSource({id,vendor:group.vendor,display_name:`Recorded AI usage · ${group.vendor}`,vendor_account:group.account});
      store.importWindow({sourceId:id,period:month,entries,complete:true});
    }
  }).immediate();
}

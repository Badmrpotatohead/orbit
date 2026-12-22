import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { getDatabase } from '../db-driver.js';
import { ledgerDb } from '../paths.js';
import { migrateLedger } from './schema.js';
import { currencyDigits, safeMinor } from './money.js';
import { splitAllocation } from './allocation.js';
import { activeEntries, computeStatement, rebuildLedgerRollups, reconciliationReport } from './report.js';
import { materialiseSubscription, saveSubscription, validDay } from './subscriptions.js';
import { metricAllocation } from './metrics.js';
import { scrubLedger } from './views.js';
import { sourceIdentity } from './source-identity.js';
import { safeEvidence } from './evidence.js';

const entryFields = ['source_id','vendor','vendor_account','vendor_resource_id','vendor_resource_name','external_id','kind',
  'against_kind','service','category','period_start','period_end','quantity','unit','amount_minor','currency','basis',
  'amount_fidelity','amount_field','finality','rate_version','import_run_id','import_period','event_id','overlap_rank','allocation_spec',
  'bill_subscription_id','bill_period_start','bill_period_end','monetary_evidence','financial_evidence'];

export function openLedger(path = ledgerDb, { includeFixtures = false, readonly = false, isPrimary = () => true } = {}) {
  const ensurePrimary=()=>{if(!isPrimary())throw Object.assign(new Error('Ledger writes run on the primary node.'),{status:409});};
  if(!readonly)ensurePrimary();
  if (!readonly && path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = getDatabase(path, { queueHistory: false, readonly, fileMustExist:readonly });
  try {
    if(!readonly) {
      if(path!==':memory:' && db.pragma('journal_mode',{simple:true})!=='wal')db.pragma('journal_mode = WAL');
      migrateLedger(db,()=>rebuildLedgerRollups(db,{includeFixtures}));
    }
  } catch (error) { db.close(); throw error; }
  const store = {
    db,
    includeFixtures,
    close: () => db.close(),
    putSource(input) {
      return db.transaction(()=>{
        const columns = ['id','vendor','display_name','credential_ref','vendor_account','enabled','connection_ok','resources_ok','billing_ok','is_fixture','source_mode','metadata_opt_in'];
        if (Object.keys(input).some(k => !columns.includes(k))) throw new Error('Unknown source field (secrets and error payloads are not accepted)');
        let previous = db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(input.id);
        if(previous?.canonical_source_id) previous=db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(previous.canonical_source_id);
        const row = { display_name: null, credential_ref: null, vendor_account: '', enabled: input.credential_ref ? 0 : 1,
          connection_ok: 0, resources_ok: 0, billing_ok: 0, is_fixture: 0, source_mode: 'live', metadata_opt_in: 0, ...previous, ...input };
        if (!row.id || !row.vendor) throw new Error('Source identity required');
        if (previous && (row.vendor !== previous.vendor || row.vendor_account !== previous.vendor_account)) throw new Error('Source account identity is immutable');
        if (previous && row.source_mode !== previous.source_mode) throw new Error('Source mode is immutable; bind a separate source');
        if (row.credential_ref) {
          const ref = typeof row.credential_ref === 'string' && previous?.credential_ref === row.credential_ref
            ? JSON.parse(row.credential_ref) : row.credential_ref;
          if (typeof ref !== 'object' || Array.isArray(ref) || !ref.vault_key || !ref.scope ||
            Object.keys(ref).some(k => !['vault_key','vault_entry_id','vault_project','binding_id','scope','account_id','team_id','org_id','account_kind','connection_id','platform','advertiser_account'].includes(k)) ||
            Object.values(ref).some(v => typeof v !== 'string' || !/^[\w.:/@ -]{1,160}$/.test(v) || /^(sk-|Bearer |eyJ)/i.test(v)))
            throw new Error('Credential reference must contain only a vault key name and scope identifiers');
          // A fresh binding identity fences in-flight checks even when the user
          // reselects the same entry after rotating its value in Vault.
          row.credential_ref = JSON.stringify(input.credential_ref !== undefined ? {...ref,binding_id:randomUUID()} : ref);
          if ((ref.vault_project && !ref.vault_entry_id) || (ref.vault_entry_id &&
            ref.vault_entry_id !== (ref.vault_project ? `${ref.vault_key.toLowerCase()}::project::${ref.vault_project.toLowerCase()}` : ref.vault_key.toLowerCase())))
            throw new Error('Vault entry identity must match its exact service and project scope');
          if(row.vendor==='marketing' && (!ref.connection_id || ref.platform!=='REDDIT' || !ref.advertiser_account ||
            ref.scope!=='marketing:financial:read' || ref.vault_key!==`mcp-oauth::${ref.connection_id}` || row.source_mode!=='live'))throw new Error('Bind an explicitly selected Marketing advertiser grant.');
          if(ref.account_id!==row.vendor_account)throw new Error('Credential account must match source account');
          if (row.vendor==='github' && (!['personal','organization'].includes(ref.account_kind) || ref.account_id!==row.vendor_account))
            throw new Error('Choose a GitHub personal or organization account matching the bound account');
          if (row.vendor==='cloudflare' && !/^[0-9a-f]{32}$/.test(row.vendor_account))
            throw new Error('Enter the 32-character Cloudflare account ID this source bills through');
        }
        const identity=sourceIdentity(row);
        if(previous?.source_identity && identity!==previous.source_identity)throw new Error('Source account context is immutable');
        if(identity) {
          const existing=db.prepare('SELECT * FROM ledger_sources WHERE source_identity=? AND canonical_source_id IS NULL').get(identity);
          if(existing && existing.id!==row.id) {
            previous=existing;
            Object.assign(row,{...existing,...input,id:existing.id,credential_ref:row.credential_ref});
          }
        }
        if(previous)row.id=previous.id;
        if (row.is_fixture && !row.id.startsWith('fixture:')) throw new Error('Fixture sources require the fixture: namespace');
        if (previous && row.is_fixture !== previous.is_fixture) throw new Error('Source namespace is immutable');
        if (row.id.startsWith('fixture:') && !row.is_fixture) throw new Error('Fixture namespace cannot be live');
        if (row.vendor === 'fixture' && !row.is_fixture) throw new Error('Fixture vendor cannot be live');
        if (row.is_fixture && row.enabled) throw new Error('Fixture sources cannot be enabled live');
        if (input.credential_ref !== undefined && previous) {
          row.enabled=0; row.connection_ok=0; row.resources_ok=0; row.billing_ok=0;
        }
        if (row.credential_ref && row.enabled && !row.billing_ok) throw new Error('Billing capability must pass before enabling polling');
        db.prepare(`INSERT INTO ledger_sources(${columns}) VALUES(${columns.map(() => '?')})
          ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map(c => `${c}=excluded.${c}`)}`).run(...columns.map(c => row[c]));
        db.prepare('UPDATE ledger_sources SET source_identity=? WHERE id=?').run(identity,row.id);
        if (previous && input.credential_ref !== undefined)
          db.prepare('UPDATE ledger_sources SET test_result=NULL WHERE id=?').run(row.id);
        return row.id;
      }).immediate();
    },
    writeEntry(sourceId, period, runId, input, rawFields = null) {
      const source = db.prepare('SELECT * FROM ledger_sources WHERE id=?').get(sourceId);
      if (!source) throw new Error('Unknown Ledger source');
      if(source.canonical_source_id)throw new Error('Use the canonical source for this account');
      if (!input.external_id || !input.amount_field) throw new Error('Stable entry identity and amount field required');
      safeMinor(input.amount_minor); currencyDigits(input.currency);
      input=safeEvidence(input);
      if(input.allocation?.basis==='vendor' && input.allocation.projects.length>1 && rawFields && !rawFields.includes('line_evidence'))
        throw new Error('Vendor split requires declared retained line evidence');
      validDay(input.period_start); validDay(input.period_end);
      if (['credit','refund'].includes(input.kind) && input.amount_minor > 0) throw new Error('Credits and refunds must be negative');
      if (input.amount_fidelity === 'expected' && !sourceId.startsWith('subscription:') && !sourceId.startsWith('fixture:subscription:')) throw new Error('Expected amounts must be subscription occurrences');
      const previous = db.prepare('SELECT * FROM ledger_entries WHERE source_id=? AND external_id=? AND basis=? AND kind=?').get(sourceId,input.external_id,input.basis,input.kind);
      const allocationSpec = input.allocation === undefined ? previous?.allocation_spec || null : input.allocation ? JSON.stringify(input.allocation) : null;
      const row = { vendor_resource_id: null, vendor_resource_name: null, against_kind: null, service: '', category: '',
        quantity: null, unit: null, rate_version: null, event_id: null, overlap_rank: 0,
        monetary_evidence:null,financial_evidence:null,bill_subscription_id:null,bill_period_start:null,bill_period_end:null,...scrubLedger(input),
        source_id: sourceId, vendor: source.vendor, vendor_account: source.vendor_account,
        import_run_id: runId || null, import_period: period, allocation_spec: allocationSpec };
      if(row.financial_evidence)row.financial_evidence=JSON.stringify(row.financial_evidence);
      const match=input.bill_match===undefined && previous?.bill_subscription_id ? {
        subscription_id:previous.bill_subscription_id,period_start:previous.bill_period_start,period_end:previous.bill_period_end
      }:input.bill_match;
      if(match) {
        validDay(match.period_start);validDay(match.period_end);
        const sub=db.prepare('SELECT * FROM ledger_subscriptions WHERE id=?').get(match.subscription_id);
        if(!sub || sub.vendor!==source.vendor || sub.vendor_account!==source.vendor_account || sub.currency!==input.currency ||
          input.basis!=='billed' || input.kind!=='charge' || !['invoice','metered','estimated'].includes(input.amount_fidelity) ||
          Number(sub.id.startsWith('fixture:'))!==source.is_fixture || source.source_mode!=='live' ||
          match.period_start>input.period_start || match.period_end<input.period_end || match.period_end<=match.period_start)
          throw new Error('Bill match must name a subscription in the same account, currency, basis and billing period');
        Object.assign(row,{bill_subscription_id:match.subscription_id,bill_period_start:match.period_start,bill_period_end:match.period_end});
      }
      const result = db.prepare(`INSERT INTO ledger_entries(${entryFields}) VALUES(${entryFields.map(() => '?')})
        ON CONFLICT(source_id,external_id,basis,kind) DO UPDATE SET ${entryFields.filter(c => !['source_id','external_id','basis','kind'].includes(c)).map(c => `${c}=excluded.${c}`)}
        RETURNING id`).get(...entryFields.map(c => row[c]));
      // Persist an allowlist of normalized accounting evidence, never arbitrary
      // provider responses, vendor errors or a credential-shaped raw payload.
      const evidence = Object.fromEntries(['external_id','amount_minor','currency','basis','amount_fidelity','amount_field','finality','rate_version','monetary_evidence','line_evidence',
        'event_id','usage_source','billing_source','call_type','generation_log_id','transaction_id',
        'quantity','unit',...(source.vendor==='github'?['product','sku','pricePerUnit','grossAmount','discountAmount','netAmount','repositoryName','date']:[]),
        ...(['neon','railway'].includes(source.vendor)?['rate_effective_date','pricing_note']:[]),
        ...(source.vendor==='neon'?['period_plan','endpoint_version','billable_quantity']:[])]
        .filter(k=>(!rawFields || rawFields.includes(k)) && row[k]!==undefined).map(k => [k,row[k]]));
      const today = new Date().toISOString().slice(0,10);
      const expires = new Date(`${today}T00:00:00Z`); expires.setUTCMonth(expires.getUTCMonth()+13);
      const raw = previous?.raw_ref;
      if (raw) db.prepare('UPDATE ledger_raw SET payload=?,recorded_on=?,expires_on=? WHERE id=?').run(JSON.stringify(evidence),today,expires.toISOString().slice(0,10),raw);
      else {
        const rawId = db.prepare('INSERT INTO ledger_raw(source_id,payload,recorded_on,expires_on) VALUES(?,?,?,?)').run(sourceId,JSON.stringify(evidence),today,expires.toISOString().slice(0,10)).lastInsertRowid;
        db.prepare('UPDATE ledger_entries SET raw_ref=? WHERE id=?').run(rawId,result.id);
      }
      store.replaceAllocations(result.id);
      return result.id;
    },
    importWindow({ sourceId, period, entries, complete, runId = null, rawFields = null, retainFields = [] }) {
      if (complete !== true) throw new Error('Only a complete source window may be published');
      if (!period || !Array.isArray(entries)) throw new Error('Source window and entries required');
      return db.transaction(() => {
        const identities = new Set();
        for (const entry of entries) {
          const key = JSON.stringify([entry.external_id,entry.basis,entry.kind]);
          if (identities.has(key)) throw new Error('Duplicate entry identity in import');
          identities.add(key);
          store.writeEntry(sourceId,period,runId,entry,rawFields);
        }
        for (const old of db.prepare('SELECT * FROM ledger_entries WHERE source_id=? AND import_period=?').all(sourceId,period)) {
          if (!identities.has(JSON.stringify([old.external_id,old.basis,old.kind])) && !retainFields.includes(old.amount_field)) db.prepare('DELETE FROM ledger_entries WHERE id=?').run(old.id);
        }
        db.prepare(`INSERT INTO ledger_coverage(source_id,period,status,import_run_id) VALUES(?,?,'complete',?)
          ON CONFLICT(source_id,period) DO UPDATE SET status='complete',import_run_id=excluded.import_run_id`).run(sourceId,period,runId);
        store.refresh();
        return entries.length;
      }).immediate();
    },
    clearStaging(sourceId,runId=null) {
      for(const table of ['ledger_import_staging','ledger_import_cursors'])
        db.prepare(`DELETE FROM ${table} WHERE source_id=?${runId===null?'':' AND run_id=?'}`).run(...(runId===null?[sourceId]:[sourceId,runId]));
    },
    stagePage(sourceId,runId,entries,cursorHash=null) {
      if(!Array.isArray(entries) || entries.length>200 || Buffer.byteLength(JSON.stringify(entries))>160*1024)throw new Error('Staged page exceeds the normalized financial page bound');
      return db.transaction(()=>{
        if(cursorHash)db.prepare('INSERT INTO ledger_import_cursors VALUES(?,?,?)').run(sourceId,runId,cursorHash);
        const insert=db.prepare('INSERT INTO ledger_import_staging VALUES(?,?,?,?)');
        for(const e of entries)insert.run(sourceId,runId,JSON.stringify([e.external_id,e.basis,e.kind]),JSON.stringify(safeEvidence(e)));
      }).immediate();
    },
    publishStaging({sourceId,period,runId,rawFields}) {
      return db.transaction(()=>{
        let count=0,after='';
        const next=db.prepare('SELECT identity,payload FROM ledger_import_staging WHERE source_id=? AND run_id=? AND identity>? ORDER BY identity LIMIT 200');
        for(;;) {
          // better-sqlite3 fences writes while an iterator is active. Release
          // each bounded keyset page before writing on the same transaction.
          const page=next.all(sourceId,runId,after);if(!page.length)break;
          for(const row of page) {store.writeEntry(sourceId,period,runId,JSON.parse(row.payload),rawFields);count++;}
          after=page.at(-1).identity;
        }
        db.prepare('DELETE FROM ledger_entries WHERE source_id=? AND import_period=? AND import_run_id IS NOT ?').run(sourceId,period,runId);
        db.prepare(`INSERT INTO ledger_coverage VALUES(?,?,'complete',?) ON CONFLICT(source_id,period) DO UPDATE SET status='complete',import_run_id=excluded.import_run_id`).run(sourceId,period,runId);
        store.refresh();store.clearStaging(sourceId,runId);return count;
      }).immediate();
    },
    replaceAllocations(entryId) {
      const entry = db.prepare('SELECT * FROM ledger_entries WHERE id=?').get(entryId);
      if (!entry) throw new Error('Unknown Ledger entry');
      let spec = entry.allocation_spec ? JSON.parse(entry.allocation_spec) : null;
      if (!spec && entry.vendor_resource_id && entry.vendor !== 'stripe') {
        const maps = db.prepare('SELECT * FROM ledger_project_map WHERE vendor=? AND vendor_resource_id=? ORDER BY orbit_project').all(entry.vendor,entry.vendor_resource_id);
        // Marketing and Cloudflare resources attribute only after explicit confirmation.
        if (maps.length === 1 && (!['marketing','cloudflare'].includes(entry.vendor) || maps[0].confidence==='user')) spec = { basis: entry.vendor==='marketing'?'assign':'vendor', projects: [maps[0].orbit_project] };
      }
      if (!spec) {
        const rules = db.prepare(`SELECT * FROM ledger_allocation_rules WHERE vendor=?
          AND (vendor_resource_id IS NULL OR vendor_resource_id=?) AND (service IS NULL OR service=?)
          AND (date_start IS NULL OR date_start<=?) AND (date_end IS NULL OR date_end>?) ORDER BY id`).all(entry.vendor,entry.vendor_resource_id,entry.service,entry.period_start,entry.period_start);
        if (rules.length === 1) spec = { ...rules[0], projects: JSON.parse(rules[0].projects) };
      }
      if (spec?.basis === 'metric') spec = metricAllocation(db,entry,spec);
      const { rows, reason } = splitAllocation(entry.amount_minor,spec);
      db.prepare('DELETE FROM ledger_allocations WHERE entry_id=?').run(entryId);
      const insert = db.prepare('INSERT INTO ledger_allocations(entry_id,orbit_project,amount_minor,allocation_fidelity,rule_id,basis_metric,basis_version,residual) VALUES(?,?,?,?,?,?,?,?)');
      for (const row of rows) insert.run(entryId,row.orbit_project,row.amount_minor,row.allocation_fidelity,row.rule_id,row.basis_metric,row.basis_version,row.residual);
      db.prepare('UPDATE ledger_entries SET unallocated_reason=? WHERE id=?').run(reason,entryId);
    },
    allocate(entryId, spec) {
      db.transaction(() => {
        const entry=db.prepare('SELECT * FROM ledger_entries WHERE id=?').get(entryId);
        if(!entry)throw new Error('Unknown Ledger entry');
        const raw=entry.raw_ref?JSON.parse(db.prepare('SELECT payload FROM ledger_raw WHERE id=?').get(entry.raw_ref)?.payload || '{}'):{};
        safeEvidence({...entry,line_evidence:raw.line_evidence,allocation:spec});
        db.prepare('UPDATE ledger_entries SET allocation_spec=? WHERE id=?').run(spec ? JSON.stringify(spec) : null,entryId);
        store.replaceAllocations(entryId); store.refresh();
      }).immediate();
    },
    matchBill(entryId, match) {
      return db.transaction(()=>{
        const entry=db.prepare('SELECT * FROM ledger_entries WHERE id=?').get(entryId);
        if(!entry)throw new Error('Unknown Ledger entry');
        const raw=entry.raw_ref?JSON.parse(db.prepare('SELECT payload FROM ledger_raw WHERE id=?').get(entry.raw_ref)?.payload || '{}'):{};
        store.writeEntry(entry.source_id,entry.import_period,entry.import_run_id,{...raw,...entry,
          bill_subscription_id:null,bill_period_start:null,bill_period_end:null,
          allocation:entry.allocation_spec?JSON.parse(entry.allocation_spec):null,bill_match:match});
        store.refresh();
        return {matched:match!==null};
      }).immediate();
    },
    putRule(rule) {
      const columns = ['id','vendor','vendor_resource_id','service','basis','metric_name','metric_version','projects','date_start','date_end','version'];
      const row = { vendor_resource_id: null, service: null, metric_name: null, metric_version: null, date_start: null, date_end: null, ...rule, projects: JSON.stringify(rule.projects) };
      db.transaction(() => {
        db.prepare(`INSERT INTO ledger_allocation_rules(${columns}) VALUES(${columns.map(() => '?')})
          ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map(c => `${c}=excluded.${c}`)}`).run(...columns.map(c => row[c]));
        for (const e of db.prepare('SELECT id FROM ledger_entries').all()) store.replaceAllocations(e.id);
        store.refresh();
      }).immediate();
    },
    deleteRule(id) {
      db.transaction(() => {
        db.prepare('DELETE FROM ledger_allocation_rules WHERE id=?').run(id);
        for (const e of db.prepare('SELECT id FROM ledger_entries').all()) store.replaceAllocations(e.id);
        store.refresh();
      }).immediate();
    },
    refresh() {
      db.prepare('UPDATE ledger_entries SET duplicate_of=NULL,superseded_by=NULL').run();
      const events = new Map();
      for (const e of db.prepare('SELECT e.*,s.is_fixture,s.source_mode FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id WHERE s.canonical_source_id IS NULL AND event_id IS NOT NULL ORDER BY overlap_rank DESC,source_id,external_id,basis').all()) {
        const eventKey = JSON.stringify([e.event_id,e.vendor_account,e.currency,e.kind,e.is_fixture,e.source_mode]);
        const winner = events.get(eventKey);
        if (!winner) events.set(eventKey,e);
        else if (winner.source_id !== e.source_id || winner.external_id !== e.external_id)
          db.prepare('UPDATE ledger_entries SET duplicate_of=? WHERE id=?').run(winner.id,e.id);
      }
      db.prepare('UPDATE ledger_subscription_occurrences SET superseded_by=NULL').run();
      for (const expected of db.prepare("SELECT * FROM ledger_entries WHERE amount_fidelity='expected'").all()) {
        const occurrence=db.prepare('SELECT subscription_id FROM ledger_subscription_occurrences WHERE entry_id=?').get(expected.id);
        const bill = db.prepare(`SELECT id FROM ledger_entries WHERE vendor=? AND vendor_account=? AND currency=?
          AND bill_subscription_id=? AND bill_period_start=? AND bill_period_end=? AND basis=? AND kind='charge'
          AND amount_fidelity IN ('invoice','metered','estimated')
          AND source_id IN (SELECT id FROM ledger_sources WHERE is_fixture=(SELECT is_fixture FROM ledger_sources WHERE id=?))
          AND source_id IN (SELECT id FROM ledger_sources WHERE canonical_source_id IS NULL)
          AND duplicate_of IS NULL ORDER BY id LIMIT 1`).get(expected.vendor,expected.vendor_account,expected.currency,occurrence?.subscription_id || '',expected.period_start,expected.period_end,expected.basis,expected.source_id);
        if (bill) {
          db.prepare('UPDATE ledger_entries SET superseded_by=? WHERE id=?').run(bill.id,expected.id);
          db.prepare('UPDATE ledger_subscription_occurrences SET superseded_by=? WHERE entry_id=?').run(bill.id,expected.id);
        }
      }
      rebuildLedgerRollups(db,{includeFixtures});
    },
    reconcile(options) {
      const rows = reconciliationReport(db,{includeFixtures,...options});
      const table=includeFixtures?'ledger_fixture_reconciliation':'ledger_reconciliation';
      db.transaction(() => {
        db.prepare(`DELETE FROM ${table}`).run();
        for (const r of rows) db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
          .run(r.vendor,r.vendor_account,r.currency,r.period_start,r.period_end,r.basis,r.entry_minor,r.allocation_minor,r.unallocated_minor,r.drift_minor,Number(r.ok));
      })();
      return rows;
    },
    statement: (options={}) => computeStatement(db,{includeFixtures,...options}),
    entries: () => activeEntries(db,{includeFixtures}),
    rollups: () => db.prepare(`SELECT * FROM ${includeFixtures?'ledger_fixture_daily_rollup':'ledger_daily_rollup'} ORDER BY day,orbit_project,vendor,category,kind,currency,basis`).all(),
    rebuildRollups: () => db.transaction(() => rebuildLedgerRollups(db,{includeFixtures})).immediate(),
    setSubscription: input => saveSubscription(db,input),
    materialise: (id,asOf) => materialiseSubscription(store,id,asOf),
    pruneRaw(asOf) {
      validDay(asOf);
      db.transaction(() => {
        db.prepare('UPDATE ledger_entries SET raw_ref=NULL WHERE raw_ref IN (SELECT id FROM ledger_raw WHERE expires_on<=?)').run(asOf);
        db.prepare('DELETE FROM ledger_raw WHERE expires_on<=?').run(asOf);
      }).immediate();
    },
  };
  for(const method of ['putSource','writeEntry','importWindow','replaceAllocations','allocate','matchBill','putRule','deleteRule',
    'refresh','reconcile','rebuildRollups','setSubscription','materialise','pruneRaw','clearStaging','stagePage','publishStaging']) {
    const action=store[method];
    store[method]=(...args)=>{ensurePrimary();return action(...args);};
  }
  return store;
}

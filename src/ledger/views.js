import { currencyDigits, netMinor, safeMinor } from './money.js';
import { classifyActual, actualRows, hasMonetaryCoverage, inLedgerProjection, LEDGER_PROJECTIONS } from './actual.js';
import { LEDGER_RESPONSE_BYTES, LEDGER_PAGE_SIZE, ledgerResponseError } from './response.js';
import { redact } from '../redact.js';
import { redactVaultSecrets } from '../vault-redaction.js';

export const cleanText = value => redact(redactVaultSecrets(String(value ?? '')));
export function scrubLedger(value) {
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) return value.map(scrubLedger);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,scrubLedger(v)]));
  return value;
}
export function monthWindow(month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Object.assign(new Error('Choose a month in YYYY-MM format.'), { status:400 });
  const next = new Date(`${month}-01T00:00:00Z`); next.setUTCMonth(next.getUTCMonth()+1);
  return { start: `${month}-01`, end: next.toISOString().slice(0,10) };
}
export function previousMonth(month) {
  monthWindow(month);
  const date = new Date(`${month}-01T00:00:00Z`); date.setUTCMonth(date.getUTCMonth()-1);
  return date.toISOString().slice(0,7);
}
const unique = values => [...new Set(values)];
function figure(rows, currency, field = 'assigned_minor') {
  const bills = new Map(rows.map(row=>[row.id,row.billed_minor]));
  return { currency, digits:currencyDigits(currency), basis:rows[0]?.basis || null, derived:field==='net_minor',
    billed_minor:safeMinor([...bills.values()].reduce((n,value)=>n+BigInt(value),0n)),
    amount_minor:safeMinor(rows.reduce((n,r)=>n+BigInt(r[field]),0n)),
    amount_fidelity:unique(rows.map(r=>r.amount_fidelity)), allocation_fidelity:unique(rows.map(r=>r.allocation_fidelity)),
    estimated_amount_minor:safeMinor(rows.filter(r=>r.amount_fidelity!=='invoice').reduce((n,r)=>n+BigInt(r.assigned_minor),0n)),
    estimated_attribution_minor:safeMinor(rows.filter(r=>r.allocation_fidelity==='rule').reduce((n,r)=>n+BigInt(r.assigned_minor),0n)),
    recorded:rows.length > 0 };
}
function category(row) {
  if ((row.against_kind || row.kind) === 'revenue') return 'Revenue';
  const value = row.category.toLowerCase();
  if(value==='advertising')return 'Advertising';
  if (/^(ai|api_usage|llm)(?:$|[_-])/.test(value)) return 'AI';
  if (/media|image|pixel/.test(value)) return 'Media';
  if (/infra|hosting|database|compute|storage/.test(value)) return 'Infra';
  return 'Other';
}
// The statement column a line lands in (#8302), published with every line so
// the renderer never re-derives category mapping.
export const statementColumn = row => category(row).toLowerCase();
// Internal usage can contain hundreds of thousands of calls. Compact only
// wholly unallocated usage with identical accounting/evidence dimensions in
// SQLite, before materialising JS objects. Bills and allocated entries retain
// their identities. This is a read projection; source rows are never changed.
const monetaryColumn=store=>store.db.pragma('table_info(ledger_entries)').some(c=>c.name==='monetary_evidence')?'e.monetary_evidence':'NULL';
function statementEntries(store) {
  const dimensions = ['source_id','vendor','vendor_account','vendor_resource_id','vendor_resource_name',
    'period_start','period_end','kind','against_kind','service','category','currency','basis',
    'amount_fidelity','amount_field','finality','rate_version','monetary_evidence','unit','allocation_spec','unallocated_reason'];
  const fields = dimensions.map(f=>f==='monetary_evidence'?`${monetaryColumn(store)} AS monetary_evidence`:`e.${f}`).join(',');
  const active = `FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id
    WHERE e.superseded_by IS NULL AND e.duplicate_of IS NULL AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?)`;
  const compact = `(e.source_id LIKE 'internal:%' AND (e.amount_fidelity IN ('metered','estimated') OR e.basis='effective')
    AND NOT EXISTS(SELECT 1 FROM ledger_allocations a WHERE a.entry_id=e.id))`;
  return store.db.prepare(`SELECT e.id,${fields},s.is_fixture,s.source_mode,e.amount_minor,e.quantity,1 AS entry_count ${active} AND NOT ${compact}
    UNION ALL
    SELECT MIN(e.id) AS id,${fields},s.is_fixture,s.source_mode,SUM(e.amount_minor) AS amount_minor,
      CASE WHEN COUNT(*)=1 THEN MIN(e.quantity) ELSE SUM(CAST(e.quantity AS REAL)) END AS quantity,COUNT(*) AS entry_count
    ${active} AND ${compact} GROUP BY ${dimensions.map(f=>f==='monetary_evidence'?monetaryColumn(store):`e.${f}`).join(',')},e.quantity IS NULL ORDER BY id`).all(Number(store.includeFixtures),Number(store.includeFixtures));
}
export function ledgerLines(store) {
  const allocations = store.db.prepare('SELECT * FROM ledger_allocations WHERE entry_id=? ORDER BY orbit_project');
  return statementEntries(store).flatMap(entry => entryLines(store,entry,allocations));
}
function entryLines(store,entry,allocations=store.db.prepare('SELECT * FROM ledger_allocations WHERE entry_id=? ORDER BY orbit_project')) {
    entry.amount_minor=safeMinor(entry.amount_minor);
    const grouped=entry.entry_count>1;
    const parts = grouped ? [] : allocations.all(entry.id);
    if (!parts.length) parts.push({orbit_project:'Unallocated',amount_minor:entry.amount_minor,allocation_fidelity:'unallocated'});
    return parts.map(part => ({ id:grouped?`usage:${entry.id}`:entry.id,
      ...(grouped?{entry_count:entry.entry_count,representative_entry_id:entry.id}:{}),
      ...classifyActual(entry), source_id:entry.source_id, vendor:entry.vendor, vendor_account:entry.vendor_account,
      resource:entry.vendor_resource_name || entry.vendor_resource_id || '', project:part.orbit_project,
      day:entry.period_start, period_end:entry.period_end, month:entry.period_start.slice(0,7), kind:entry.kind, against_kind:entry.against_kind,
      category:entry.category, service:entry.service, currency:entry.currency, digits:currencyDigits(entry.currency), basis:entry.basis,
      billed_minor:entry.amount_minor, assigned_minor:part.amount_minor, net_minor:netMinor({...entry,amount_minor:part.amount_minor}),
      amount_fidelity:entry.amount_fidelity, allocation_fidelity:part.allocation_fidelity, finality:entry.finality,
      rule:part.rule_id || null, allocation_basis:entry.allocation_spec ? JSON.parse(entry.allocation_spec).basis :
        (part.rule_id ? store.db.prepare('SELECT basis FROM ledger_allocation_rules WHERE id=?').get(part.rule_id)?.basis : null) || part.basis_metric || part.allocation_fidelity,
      metric:part.basis_metric || null, version:part.basis_version || entry.rate_version, reason:entry.unallocated_reason || null,
      // #8302: the line detail ("The amount" / "Why it's here") reads these stored fields.
      monetary_evidence:entry.monetary_evidence || null, column:statementColumn(entry), resource_id:entry.vendor_resource_id || null, amount_field:entry.amount_field,
      ...(entry.financial_evidence?{financial_evidence:JSON.parse(entry.financial_evidence)}:{}),
      quantity:entry.quantity ?? null, unit:entry.unit ?? null, rate_version:entry.rate_version ?? null,
      basis_version:part.basis_version ?? null, residual:Boolean(part.residual) }));
}
// A read projection of the same statement dimensions. Allocation membership
// is part of the group identity: figure() can still count a split bill once
// across projects, without retaining any entry identities or raw evidence.
export function statementAggregates(store,{month,range=null,day=null}={}) {
  monthWindow(month);
  const trendStart=new Date(`${monthWindow(month).end}T00:00:00Z`);trendStart.setUTCDate(trendStart.getUTCDate()-90);
  const start=[range?monthWindow(range[0]).start:`${month.slice(0,4)}-01-01`,trendStart.toISOString().slice(0,10)].sort()[0];
  const end=range?monthWindow(range[1]).end:`${Number(month.slice(0,4))+1}-01-01`;
  const dimensions=['source_id','vendor','vendor_account','period_start','period_end','kind','against_kind','category','currency','basis','amount_fidelity','finality','amount_field','rate_version','monetary_evidence'];
  const fields=dimensions.map(f=>f==='monetary_evidence'?`${monetaryColumn(store)} AS monetary_evidence`:`e.${f}`).join(',');
  const grouping=dimensions.map(f=>f==='source_id'?'s.rowid':f==='monetary_evidence'?monetaryColumn(store):`e.${f}`).join(',');
  const active=`e.superseded_by IS NULL AND e.duplicate_of IS NULL AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?)
    AND e.period_start>=? AND e.period_start<? AND (? IS NULL OR e.period_start=?)`;
  const rows=store.db.prepare(`WITH membership AS (
    SELECT entry_id,json_group_array(json_array(orbit_project,allocation_fidelity) ORDER BY orbit_project) AS distribution
    FROM ledger_allocations GROUP BY entry_id
  ) SELECT ${fields},s.is_fixture,s.source_mode,NULL AS distribution,'Unallocated' AS project,'unallocated' AS allocation_fidelity,
    SUM(e.amount_minor) AS billed_minor,SUM(e.amount_minor) AS assigned_minor,COUNT(*) AS entry_count
    FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id WHERE ${active}
      AND e.id NOT IN (SELECT entry_id FROM ledger_allocations) GROUP BY ${grouping}
  UNION ALL SELECT ${fields},s.is_fixture,s.source_mode,m.distribution,a.orbit_project AS project,a.allocation_fidelity,
    SUM(e.amount_minor) AS billed_minor,SUM(a.amount_minor) AS assigned_minor,COUNT(*) AS entry_count
    FROM ledger_allocations a JOIN ledger_entries e ON e.id=a.entry_id JOIN ledger_sources s ON s.id=e.source_id
    JOIN membership m ON m.entry_id=e.id WHERE ${active}
    GROUP BY ${grouping},m.distribution,a.orbit_project,a.allocation_fidelity`)
    .iterate(...[Number(store.includeFixtures),start,end,day,day],...[Number(store.includeFixtures),start,end,day,day]);
  const groups=new Map(),out=[];let bytes=0;
  for(const row of rows) {
    const key=JSON.stringify([...dimensions.map(f=>row[f]),row.distribution]);
    if(!groups.has(key))groups.set(key,`aggregate:${groups.size}`);
    const {distribution,period_start,amount_field,rate_version,monetary_evidence,is_fixture,source_mode,...rest}=row;
    const item={...rest,...classifyActual(row),id:groups.get(key),day:period_start,month:period_start.slice(0,7),column:statementColumn(row),
      billed_minor:safeMinor(row.billed_minor),assigned_minor:safeMinor(row.assigned_minor),net_minor:netMinor({...row,amount_minor:row.assigned_minor}),digits:currencyDigits(row.currency)};
    bytes+=Buffer.byteLength(JSON.stringify(item));
    if(bytes>LEDGER_RESPONSE_BYTES)throw ledgerResponseError(bytes);
    out.push(item);
  }
  return out;
}

export function buildLedgerSummary(store,options) {
  const aggregates=statementAggregates(store,options);
  const view=buildLedgerView(store,{...options,aggregates});
  // One aggregate collection; source periods and month history reference it by
  // scope. No entry, allocation evidence, or line collection crosses the worker.
  delete view.lines;delete view.unallocated;
  for(const month of view.months)delete month.lines;
  for(const source of view.sources)for(const period of source.periods)delete period.lines;
  const unallocated=aggregates.filter(r=>r.month===options.month && r.project==='Unallocated' && !options.project);
  const count=projection=>unallocated.filter(r=>inLedgerProjection(r,projection)).reduce((n,r)=>n+r.entry_count,0);
  return {...view,aggregates:scrubLedger(aggregates.filter(r=>!options.project || r.project===options.project)),
    unallocated_count:count('expense'),unallocated_income_count:count('income'),
    unallocated_non_actual_count:count('non_actual'),unallocated_source_count:count('source')};
}

export function ledgerLinePage(store,{month,project=null,source_id=null,internal=false,currency=null,basis=null,projection='source',after=0,limit=LEDGER_PAGE_SIZE,projects=[]}={}) {
  const {start,end}=monthWindow(month);
  if(!LEDGER_PROJECTIONS.includes(projection))throw Object.assign(new Error('Choose a valid Ledger projection.'),{status:400});
  const cursor=/^(\d+)(?::(\d+))?$/.exec(String(after));
  if(!cursor || !cursor.slice(1).filter(Boolean).every(v=>Number.isSafeInteger(Number(v))) || !Number.isInteger(Number(limit)) || Number(limit)<1 || Number(limit)>LEDGER_PAGE_SIZE)
    throw Object.assign(new Error(`Choose a valid cursor and a page size from 1 to ${LEDGER_PAGE_SIZE}.`),{status:400});
  const id=Number(cursor[1]),part=Number(cursor[2] || 0);
  const rows=store.db.prepare(`SELECT e.*,s.is_fixture,s.source_mode,COALESCE(a.id,0) AS part_id,a.orbit_project,a.amount_minor AS part_minor,a.allocation_fidelity,
      a.rule_id,a.basis_metric,a.basis_version,a.residual
    FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id LEFT JOIN ledger_allocations a ON a.entry_id=e.id
    WHERE (e.id>? OR (e.id=? AND COALESCE(a.id,0)>?)) AND e.period_start>=? AND e.period_start<?
      AND e.superseded_by IS NULL AND e.duplicate_of IS NULL AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?)
      AND (? IS NULL OR e.source_id=?) AND (?=0 OR e.source_id LIKE 'internal:%')
      AND (? IS NULL OR e.currency=?) AND (? IS NULL OR e.basis=?) AND (? IS NULL OR COALESCE(a.orbit_project,'Unallocated')=?)
    ORDER BY e.id,COALESCE(a.id,0) LIMIT ?`).iterate(id,id,part,start,end,Number(store.includeFixtures),source_id,source_id,Number(internal),currency,currency,basis,basis,project,project,projection==='source'?Number(limit)+1:-1);
  // Stream in the existing worker, retaining at most one page plus lookahead.
  // Filtering after LIMIT would hide actual expenses behind usage-only pages.
  const selected=[];
  for(const entry of rows) {
    if(!inLedgerProjection({...entry,...classifyActual(entry)},projection))continue;
    selected.push(entry);
    if(selected.length>Number(limit))break;
  }
  const more=selected.length>Number(limit),page=selected.slice(0,Number(limit));
  const lines=page.flatMap(entry=>entryLines(store,entry,{all:()=>entry.part_id?[{...entry,amount_minor:entry.part_minor}]:[]}))
    .map(line=>({...line,suggestions:line.project==='Unallocated'?nameMatchSuggestions(line,projects):[]}));
  return scrubLedger({month,project,lines,next:more?`${page.at(-1).id}:${page.at(-1).part_id}`:null});
}

export function statementGroups(lines, projects, {projection='actual'} = {}) {
  if(projection==='actual')lines=actualRows(lines);
  const groups = [];
  for (const currency of unique(lines.map(r=>r.currency)).sort()) for (const basis of unique(lines.filter(r=>r.currency===currency).map(r=>r.basis)).sort()) {
    const selected = lines.filter(r=>r.currency===currency && r.basis===basis);
    const rows = unique([...projects,...selected.map(r=>r.project)]).map(project=>{
      const items = selected.filter(r=>r.project===project);
      return { project, ...figure(items,currency), columns:Object.fromEntries(['Revenue','Infra','AI','Media','Advertising','Other'].map(name=>[name,figure(items.filter(r=>category(r)===name),currency)])), net:figure(items,currency,'net_minor') };
    }).sort((a,b)=>a.net.amount_minor-b.net.amount_minor || a.project.localeCompare(b.project));
    groups.push({currency,basis,projection,rows,total:figure(selected,currency),net:figure(selected,currency,'net_minor')});
  }
  return groups;
}
export function buildLedgerView(store, { month, project = null, projects = [], range = null, vendors = [], now = new Date(), aggregates = null } = {}) {
  monthWindow(month);
  const all = aggregates || ledgerLines(store);
  const permitted = project ? all.filter(r=>r.project===project) : all;
  const selected = permitted.filter(r=>r.month===month);
  const registered = project ? [project] : unique([...projects,'Overhead','Unallocated']);
  const lastMonth = previousMonth(month);
  // Ninety calendar days ending with the selected month. Missing days stay absent.
  const trendEnd=monthWindow(month).end, trendStart=new Date(`${trendEnd}T00:00:00Z`);
  trendStart.setUTCDate(trendStart.getUTCDate()-90);
  const trendLines=permitted.filter(r=>r.day>=trendStart.toISOString().slice(0,10) && r.day<trendEnd);
  const trends=statementGroups(trendLines,registered).flatMap(group=>group.rows.map(row=>{
    const history=actualRows(trendLines).filter(r=>r.project===row.project && r.currency===group.currency && r.basis===group.basis && (r.against_kind || r.kind)!=='revenue');
    return {project:row.project,currency:group.currency,basis:group.basis,sparkline:{start:trendStart.toISOString().slice(0,10),end:trendEnd,
      points:unique(history.map(r=>r.day)).sort().map(day=>({day,...figure(history.filter(r=>r.day===day),group.currency)}))}};
  }));
  const groups=statementGroups(selected,registered);
  for(const group of groups)for(const row of group.rows) {
    const own=actualRows(selected).filter(r=>r.project===row.project && r.currency===group.currency && r.basis===group.basis);
    row.vendors=unique(own.map(r=>r.vendor)).sort().map(vendor=>({vendor,...figure(own.filter(r=>r.vendor===vendor),group.currency)}));
    row.sparkline=trends.find(t=>t.project===row.project && t.currency===group.currency && t.basis===group.basis)?.sparkline;
  }
  const asOf = now.toISOString();
  const coverageMonths = [month];
  while (coverageMonths.length < 4) coverageMonths.unshift(previousMonth(coverageMonths[0]));
  const sources = project ? [] : store.db.prepare(`SELECT id,vendor,vendor_account,source_mode,metadata_opt_in,json_extract(credential_ref,'$.account_kind') AS account_kind,json_extract(credential_ref,'$.vault_entry_id') AS vault_entry_id,json_extract(credential_ref,'$.vault_key') AS vault_key,json_extract(credential_ref,'$.vault_project') AS vault_project,display_name,enabled,connection_ok,resources_ok,billing_ok,last_success,last_run,last_error,test_result,lease_owner,lease_expiry
    FROM ledger_sources WHERE canonical_source_id IS NULL AND (is_fixture=0 OR ?) ORDER BY id`).all(Number(store.includeFixtures)).map(({lease_owner,lease_expiry,...source})=>{
    const periods = [month,lastMonth].map(period=>{
      const coverage = store.db.prepare('SELECT status FROM ledger_coverage WHERE source_id=? AND period=?').get(source.id,period)?.status || 'not_imported';
      const items = all.filter(r=>r.source_id===source.id && r.month===period);
      return { period, coverage, groups:statementGroups(items,unique(items.map(r=>r.project))), lines:items };
    });
    const superseded = aggregates ? [] : store.db.prepare(`SELECT e.id,e.amount_minor,e.currency,e.amount_fidelity,e.period_start,e.superseded_by,b.amount_minor AS bill_minor,b.amount_fidelity AS bill_fidelity
      FROM ledger_entries e JOIN ledger_entries b ON b.id=e.superseded_by WHERE b.source_id=? AND b.period_start>=? AND b.period_start<?`).all(source.id,monthWindow(month).start,monthWindow(month).end)
      .map(row=>({...row,digits:currencyDigits(row.currency),
        allocation_fidelity:unique(store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').all(row.id).map(r=>r.allocation_fidelity)),
        bill_allocation_fidelity:unique(store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').all(row.superseded_by).map(r=>r.allocation_fidelity))}));
    // #8302: four-month coverage strip, live single-flight refresh, and the
    // currencies this account has reported. All read from stored rows.
    const coverage_months = coverageMonths.map(period=>({period,status:store.db.prepare('SELECT status FROM ledger_coverage WHERE source_id=? AND period=?').get(source.id,period)?.status || 'not_imported'}));
    const refreshing = lease_owner!==null && lease_owner!==undefined && (!lease_expiry || lease_expiry>asOf) ? {since:source.last_run || null} : null;
    const currencies = unique(all.filter(r=>r.source_id===source.id).map(r=>r.currency)).sort();
    const periodNotes=['marketing','cloudflare'].includes(source.vendor) && store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger_marketing_coverage'").get()
      ?store.db.prepare('SELECT period,revision,coverage FROM ledger_marketing_coverage WHERE source_id=? AND period IN (?,?)').all(source.id,month,lastMonth)
        .map(r=>({...r,coverage:JSON.parse(r.coverage)})):undefined;
    // Cloudflare's per-period financial/usage-detail coverage note (#8561).
    const notes=periodNotes?(source.vendor==='marketing'?{marketing:periodNotes}:{period_coverage:periodNotes.map(({period,coverage})=>({period,coverage}))}):{};
    return {...source,test_result:source.test_result ? JSON.parse(source.test_result) : null,periods,superseded,coverage_months,refreshing,currencies,...notes};
  });
  let months = unique(permitted.map(r=>r.month)).sort().reverse();
  if (range) {
    if (!Array.isArray(range) || range.length!==2 || range[0]>range[1]) throw Object.assign(new Error('Choose an inclusive range of two YYYY-MM months.'), {status:400});
    range.forEach(monthWindow); months=months.filter(m=>m>=range[0] && m<=range[1]);
  }
  const subscriptions = store.db.prepare('SELECT * FROM ledger_subscriptions ORDER BY vendor,id').all().filter(r=>(store.includeFixtures || !r.id.startsWith('fixture:')) && (!project || r.project===project ||
    store.db.prepare(`SELECT 1 FROM ledger_subscription_occurrences o JOIN ledger_allocations a ON a.entry_id=o.entry_id
      WHERE o.subscription_id=? AND a.orbit_project=? LIMIT 1`).get(r.id,project)))
    .map(r=>{
      const occurrences=store.db.prepare(`SELECT o.period_start,o.period_end,o.entry_id,o.superseded_by,e.amount_minor,e.currency,e.amount_fidelity,b.amount_minor AS bill_minor,b.amount_fidelity AS bill_fidelity
        FROM ledger_subscription_occurrences o JOIN ledger_entries e ON e.id=o.entry_id LEFT JOIN ledger_entries b ON b.id=o.superseded_by
        WHERE o.subscription_id=? AND (? IS NULL OR EXISTS(SELECT 1 FROM ledger_allocations a WHERE a.entry_id=e.id AND a.orbit_project=?)) ORDER BY o.period_start DESC LIMIT ${aggregates ? LEDGER_PAGE_SIZE : -1}`).all(r.id,project,project).map(o=>({...o,digits:currencyDigits(o.currency),
        allocation_fidelity:unique(store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').all(o.entry_id).map(a=>a.allocation_fidelity)),
        bill_allocation_fidelity:o.superseded_by?unique(store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').all(o.superseded_by).map(a=>a.allocation_fidelity)):[]}));
      const historyOnly=Boolean(project && r.project!==project);
      return {...r,...(historyOnly?{project,amount_minor:occurrences[0].amount_minor,cancelled_from:null}:{}),historyOnly,
        digits:currencyDigits(r.currency),amount_fidelity:'expected',allocation_fidelity:'rule',occurrences};
    });
  const rules = project ? [] : store.db.prepare('SELECT * FROM ledger_allocation_rules ORDER BY id').all();
  const unallocated = selected.filter(r=>r.project==='Unallocated').map(r=>({...r,suggestions:nameMatchSuggestions(r,projects)}));
  return scrubLedger({month,project,empty:selected.length===0,projects:registered,groups,trends,lines:selected,
    source_groups:statementGroups(selected,registered,{projection:'source'}),
    non_actual:excludedValues(selected),
    months:months.map(period=>({month:period,groups:statementGroups(permitted.filter(r=>r.month===period),registered),lines:permitted.filter(r=>r.month===period)})),
    sources,subscriptions,vendors:project ? [] : vendors,
    marketing_connections:project || !store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger_marketing_connections'").get()?[]:
      store.db.prepare('SELECT * FROM ledger_marketing_connections ORDER BY id').all().map(r=>({...r,inventory:r.inventory?JSON.parse(r.inventory):null,
        tenant_identity:'UNAVAILABLE_IN_PUBLISHED_CONTRACT',tenant_note:'This label names your grant. Marketing does not export authenticated tenant identity; verify the tenant on its consent screen.'})),
    unallocated,rules,
    metric_failures:project ? [] : aggregates ? aggregateMetricFailures(store,month) : metricFailures(store,unallocated),
    unavailable:project ? [] : unavailableResources(store,sources),
    // Reconciliation is published atomically with the snapshot. Recomputing it
    // on every read expands the entire call history and repeats per-entry SQL.
    reconciliation:project ? [] : store.db.prepare(`SELECT * FROM ${store.includeFixtures?'ledger_fixture_reconciliation':'ledger_reconciliation'} WHERE substr(period_start,1,7)=?`).all(month).map(r=>({...r,ok:Boolean(r.ok)}))
      .map(r=>({...r,digits:currencyDigits(r.currency),amount_fidelity:unique(selected.filter(l=>l.vendor===r.vendor && l.vendor_account===r.vendor_account && l.currency===r.currency && l.basis===r.basis && l.day===r.period_start && l.period_end===r.period_end).map(l=>l.amount_fidelity)),allocation_fidelity:unique(selected.filter(l=>l.vendor===r.vendor && l.vendor_account===r.vendor_account && l.currency===r.currency && l.basis===r.basis && l.day===r.period_start && l.period_end===r.period_end).map(l=>l.allocation_fidelity))})) });
}
// #8302: Unallocated suggestions are only what stored data supports: the
// vendor resource's own name matching a registered project. They are chips
// the user confirms; nothing here allocates.
const normalizeName = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g,'');
function nameMatchSuggestions(line, projects) {
  const names = unique([line.resource,line.resource_id].map(normalizeName).filter(Boolean));
  return projects.filter(p=>names.includes(normalizeName(p))).map(p=>({project:p,why:'names look alike'}));
}
// A metric rule that left an entry unallocated, with the stored reason. The
// candidate rule set mirrors store.replaceAllocations so the banner names the
// rule that actually declined to split.
function aggregateMetricFailures(store,month) {
  const {start,end}=monthWindow(month);
  return store.db.prepare(`SELECT r.id AS rule_id,e.vendor,r.metric_name,r.metric_version,substr(e.period_start,1,7) AS period,
    e.currency,e.unallocated_reason AS reason,SUM(e.amount_minor) AS affected_minor,COUNT(*) AS entries
    FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id JOIN ledger_allocation_rules r ON r.vendor=e.vendor
      AND (r.vendor_resource_id IS NULL OR r.vendor_resource_id=e.vendor_resource_id) AND (r.service IS NULL OR r.service=e.service)
      AND (r.date_start IS NULL OR r.date_start<=e.period_start) AND (r.date_end IS NULL OR r.date_end>e.period_start)
    WHERE e.period_start>=? AND e.period_start<? AND e.superseded_by IS NULL AND e.duplicate_of IS NULL
      AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?) AND e.allocation_spec IS NULL AND e.unallocated_reason IS NOT NULL
      AND r.basis='metric' AND NOT EXISTS(SELECT 1 FROM ledger_allocations a WHERE a.entry_id=e.id)
      AND 1=(SELECT COUNT(*) FROM ledger_allocation_rules other WHERE other.vendor=e.vendor
        AND (other.vendor_resource_id IS NULL OR other.vendor_resource_id=e.vendor_resource_id) AND (other.service IS NULL OR other.service=e.service)
        AND (other.date_start IS NULL OR other.date_start<=e.period_start) AND (other.date_end IS NULL OR other.date_end>e.period_start))
    GROUP BY r.id,e.vendor,r.metric_name,r.metric_version,period,e.currency,e.unallocated_reason`).all(start,end,Number(store.includeFixtures))
    .map(r=>({...r,digits:currencyDigits(r.currency),affected_minor:safeMinor(r.affected_minor)}));
}
function metricFailures(store, unallocated) {
  const failures = new Map();
  const ruleFor = store.db.prepare(`SELECT * FROM ledger_allocation_rules WHERE vendor=?
    AND (vendor_resource_id IS NULL OR vendor_resource_id=?) AND (service IS NULL OR service=?)
    AND (date_start IS NULL OR date_start<=?) AND (date_end IS NULL OR date_end>?) ORDER BY id`);
  for (const line of unallocated) {
    if (!line.reason) continue;
    const entry = store.db.prepare('SELECT vendor_resource_id,service,period_start,allocation_spec FROM ledger_entries WHERE id=?').get(line.representative_entry_id || line.id);
    if (!entry || entry.allocation_spec) continue;
    const rules = ruleFor.all(line.vendor,entry.vendor_resource_id,entry.service,entry.period_start,entry.period_start);
    if (rules.length !== 1 || rules[0].basis !== 'metric') continue;
    const rule = rules[0], key = JSON.stringify([rule.id,line.month,line.currency,line.reason]);
    const row = failures.get(key) || {rule_id:rule.id,vendor:line.vendor,metric_name:rule.metric_name,metric_version:rule.metric_version,
      period:line.month,currency:line.currency,digits:line.digits,reason:line.reason,affected_minor:0,entries:0};
    row.affected_minor += line.assigned_minor; row.entries++;
    failures.set(key,row);
  }
  return [...failures.values()];
}
// A mapped vendor resource whose source connects but cannot read billing:
// the app shows "<Vendor>: not available", never a zero.
function unavailableResources(store, sources) {
  const blocked = sources.filter(s=>s.connection_ok && !s.billing_ok);
  if (!blocked.length) return [];
  return store.db.prepare('SELECT vendor,vendor_resource_id,orbit_project FROM ledger_project_map ORDER BY orbit_project,vendor').all()
    .flatMap(m=>blocked.filter(s=>s.vendor===m.vendor).map(s=>({source_id:s.id,vendor:s.vendor,orbit_project:m.orbit_project,resource:m.vendor_resource_id})));
}
export function dailySpend(store, day, project = null) {
  const lines=statementAggregates(store,{month:day.slice(0,7),day}).filter(r=>r.financial_class==='actual' && (r.against_kind || r.kind)!=='revenue' && (!project || r.project===project));
  return scrubLedger({day,coverage:snapshotCoverage(store,day.slice(0,7)),financial_coverage:financialCoverage(store,day.slice(0,7),project),groups:statementGroups(lines,project?[project]:unique(lines.map(r=>r.project)))});
}

export function excludedValues(lines) {
  const groups=new Map();
  for(const row of lines.filter(r=>r.financial_class!=='actual')) {
    const key=JSON.stringify([row.currency,row.exclusion_reason]);
    const group=groups.get(key) || {currency:row.currency,reason:row.exclusion_reason,amount_minor:0,digits:row.digits};
    group.amount_minor=safeMinor(BigInt(group.amount_minor)+BigInt(row.assigned_minor));groups.set(key,group);
  }
  return [...groups.values()];
}

// A complete usage import says nothing about billing coverage. Only a complete
// monetary source window can support zero; estimates/unknown evidence keep a gap.
export function financialCoverage(store,period,project=null) {
  const rows=store.db.prepare(`SELECT s.id,s.vendor,s.billing_ok,s.test_result,s.source_mode,s.is_fixture,c.status FROM ledger_sources s
    LEFT JOIN ledger_coverage c ON c.source_id=s.id AND c.period=?
    WHERE s.is_fixture=0 AND s.source_mode='live' AND s.canonical_source_id IS NULL`).all(period);
  const uncertain=new Set();
  for(const entry of store.db.prepare(`SELECT e.source_id,e.vendor,e.basis,e.amount_fidelity,e.amount_field,${monetaryColumn(store)} AS monetary_evidence,e.kind
    FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id
    WHERE e.import_period=? AND e.superseded_by IS NULL AND e.duplicate_of IS NULL AND s.canonical_source_id IS NULL
      -- Cloudflare usage detail is declared supplementary, not uncertain money.
      AND NOT (s.vendor='cloudflare' AND e.amount_field='BilledCost' AND ${monetaryColumn(store)}='usage_value')
    GROUP BY e.source_id,e.vendor,e.basis,e.amount_fidelity,e.amount_field,${monetaryColumn(store)},e.kind`).iterate(period))
    if(classifyActual(entry).financial_class!=='actual')uncertain.add(entry.source_id);
  // A Cloudflare window is complete only when every in-window history event
  // had a supported accounting meaning; limitations keep it unconfirmed.
  const limited=r=>r.vendor==='cloudflare' && (()=>{
    try {return JSON.parse(store.db.prepare('SELECT coverage FROM ledger_marketing_coverage WHERE source_id=? AND period=?').get(r.id,period)?.coverage || 'null')?.financial?.status!=='complete';}
    catch {return true;}
  })();
  const gaps=rows.filter(r=>!hasMonetaryCoverage(r) || r.status!=='complete' || uncertain.has(r.id) || limited(r)).map(r=>({source_id:r.id,reason:!r.billing_ok?'billing_unconfirmed':r.status!=='complete'?'incomplete_window':!hasMonetaryCoverage(r)?'billing_unconfirmed':'non_actual_evidence'}));
  return scrubLedger({status:rows.length && !gaps.length?'complete':'unconfirmed',scope:'recorded_sources',gaps:project?gaps.map(({reason})=>({reason})):gaps});
}

// Coverage describes published evidence, never the live usage table. A pending
// or failed refresh leaves the previous amounts visible with this status.
export function snapshotCoverage(store,period) {
  const rows=store.db.prepare(`SELECT c.status,s.last_success,s.lease_owner FROM ledger_sources s
    LEFT JOIN ledger_coverage c ON c.source_id=s.id AND c.period=? WHERE s.is_fixture=0 AND s.canonical_source_id IS NULL`).all(period);
  return {status:!rows.length || rows.every(r=>!r.status)?'not_imported':
    rows.every(r=>r.status==='complete')?'complete':'partial',
    refreshing:rows.some(r=>r.lease_owner!==null),
    last_success:rows.map(r=>r.last_success).filter(Boolean).sort().at(-1) || null};
}

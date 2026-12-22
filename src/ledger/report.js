import { netMinor, safeMinor } from './money.js';
import { classifyActual } from './actual.js';

export const RECONCILIATION_SCOPE = Object.freeze(['vendor','vendor_account','currency','period_start','period_end','basis']);
const groupFields = ['day','orbit_project','vendor','category','kind','currency','basis'];
const amountFields = ['amount_minor','unallocated_minor','estimated_amount_minor','estimated_attribution_minor','confirmed_minor','net_minor'];
export const activeEntries = (db, {includeFixtures = false} = {}) => db.prepare(`SELECT e.*,s.is_fixture,s.source_mode FROM ledger_entries e
  JOIN ledger_sources s ON s.id=e.source_id WHERE e.superseded_by IS NULL AND e.duplicate_of IS NULL
  AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?) ORDER BY e.id`).all(Number(includeFixtures));
const iterateActiveEntries=(db,{includeFixtures=false}={})=>db.prepare(`SELECT e.*,s.is_fixture,s.source_mode FROM ledger_entries e
  JOIN ledger_sources s ON s.id=e.source_id WHERE e.superseded_by IS NULL AND e.duplicate_of IS NULL
  AND s.canonical_source_id IS NULL AND (s.is_fixture=0 OR ?) ORDER BY e.id`).iterate(Number(includeFixtures));

export function reconciliationReport(db, { scope = RECONCILIATION_SCOPE, includeFixtures = false } = {}) {
  if (JSON.stringify(scope) !== JSON.stringify(RECONCILIATION_SCOPE)) throw new Error('Reconciliation scope cannot be widened');
  const groups = new Map();
  const allocations = db.prepare('SELECT amount_minor FROM ledger_allocations WHERE entry_id=?');
  for (const entry of iterateActiveEntries(db,{includeFixtures})) {
    const key = JSON.stringify(RECONCILIATION_SCOPE.map(f => entry[f]));
    const row = groups.get(key) || { ...Object.fromEntries(RECONCILIATION_SCOPE.map(f => [f, entry[f]])),
      entry_minor: 0n, allocation_minor: 0n, unallocated_minor: 0n, drift_minor: 0n, ok: true };
    const parts = allocations.all(entry.id);
    const allocated = parts.reduce((n,p) => n + BigInt(p.amount_minor), 0n);
    const unallocated = parts.length ? 0n : BigInt(entry.amount_minor);
    row.entry_minor += BigInt(entry.amount_minor);
    row.allocation_minor += allocated;
    row.unallocated_minor += unallocated;
    // Unallocated means wholly unassigned, never a manufactured balancing plug.
    row.ok &&= allocated + unallocated === BigInt(entry.amount_minor);
    row.drift_minor = row.allocation_minor + row.unallocated_minor - row.entry_minor;
    groups.set(key,row);
  }
  return [...groups.values()].map(r => Object.fromEntries(Object.entries(r).map(([k,v]) => [k, typeof v === 'bigint' ? safeMinor(v) : v])));
}

// A missing allocation is a virtual Unallocated distribution of the whole
// entry. Each entry contributes through exactly one of these paths.
export function computeStatement(db, {includeFixtures = false, projection = 'actual'} = {}) {
  const groups = new Map();
  const allocations = db.prepare('SELECT * FROM ledger_allocations WHERE entry_id=? ORDER BY orbit_project');
  for (const entry of iterateActiveEntries(db,{includeFixtures})) {
    if (projection === 'actual' && classifyActual(entry).financial_class !== 'actual') continue;
    const parts = allocations.all(entry.id);
    if (!parts.length) parts.push({ orbit_project: 'Unallocated', amount_minor: entry.amount_minor, allocation_fidelity: null });
    for (const part of parts) {
      const dimensions = { day: entry.period_start.slice(0,10), orbit_project: part.orbit_project,
        vendor: entry.vendor, category: entry.category, kind: entry.kind, currency: entry.currency, basis: entry.basis };
      const key = JSON.stringify(groupFields.map(f => dimensions[f]));
      const row = groups.get(key) || { ...dimensions, ...Object.fromEntries(amountFields.map(f => [f, 0n])) };
      const amount = BigInt(part.amount_minor);
      row.amount_minor += amount;
      if (part.orbit_project === 'Unallocated') row.unallocated_minor += amount;
      if (entry.amount_fidelity !== 'invoice') row.estimated_amount_minor += amount;
      if (part.allocation_fidelity === 'rule') row.estimated_attribution_minor += amount;
      if (entry.amount_fidelity === 'invoice' && entry.finality === 'final') row.confirmed_minor += amount;
      row.net_minor += BigInt(netMinor({ ...entry, amount_minor: part.amount_minor }));
      groups.set(key,row);
    }
  }
  return [...groups.values()].map(r => ({ ...r, ...Object.fromEntries(amountFields.map(f => [f,safeMinor(r[f])])) }))
    .sort((a,b) => { const x = JSON.stringify(groupFields.map(f => a[f])), y = JSON.stringify(groupFields.map(f => b[f])); return x < y ? -1 : x > y ? 1 : 0; });
}

export function rebuildLedgerRollups(db, options = {}) {
  // QA publishes its rollups into the fixture namespace; the live tables are
  // always rebuilt from live entries, even when a QA reader opts into fixtures.
  if(options.includeFixtures)rebuildLedgerRollups(db);
  const rollupTable=options.includeFixtures?'ledger_fixture_daily_rollup':'ledger_daily_rollup';
  const reconciliationTable=options.includeFixtures?'ledger_fixture_reconciliation':'ledger_reconciliation';
  const reports = reconciliationReport(db,options);
  if (reports.some(r => !r.ok)) throw new Error('Ledger reconciliation failed; refusing rollup publication');
  db.prepare(`DELETE FROM ${reconciliationTable}`).run();
  const fields = [...RECONCILIATION_SCOPE,'entry_minor','allocation_minor','unallocated_minor','drift_minor','ok'];
  const saveReport = db.prepare(`INSERT INTO ${reconciliationTable}(${fields}) VALUES(${fields.map(() => '?')})`);
  for (const row of reports) saveReport.run(...fields.map(f => f === 'ok' ? Number(row[f]) : row[f]));
  db.prepare(`DELETE FROM ${rollupTable}`).run();
  const columns = [...groupFields,...amountFields];
  const save = db.prepare(`INSERT INTO ${rollupTable}(${columns}) VALUES(${columns.map(() => '?')})`);
  for (const row of computeStatement(db,{...options,projection:'source'})) save.run(...columns.map(f => row[f]));
}

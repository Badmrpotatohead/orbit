// #8302 — a stored Ledger shaped like the Ledger Mode design handoff's
// placeholder data (led-data.js): five vendor accounts plus Orbit's own AI
// spend, one metric rule, one Overhead rule, two unmatched charges, a
// connected-but-unavailable Neon account, two currencies and subscriptions.
// Every figure the screens show is derived from these stored rows.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../src/ledger/store.js';
import { createLedgerService } from '../../src/ledger/service.js';
import { getLedgerVendors } from '../../src/mcp-registry.js';
import { METRIC_VERSION } from '../../src/ledger/metrics.js';

export const DESIGN_PROJECTS = ['app-a', 'app-b', 'app-c', 'app-d', 'app-e', 'app-f'];
export const INSTALLED = ['github', 'neon', 'railway', 'stripe'];

export function buildDesignFixture({ now = new Date('2026-10-18T12:00:00Z') } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-design-8302-')), path = join(dir, 'ledger.db');
  const store = openLedger(path);
  const ok = (id, discovered, billing = true) => store.db.prepare(`UPDATE ledger_sources SET connection_ok=1,resources_ok=?,billing_ok=?,enabled=?,test_result=?,last_run=?,last_success=? WHERE id=?`)
    .run(discovered.length ? 1 : 0, billing ? 1 : 0, billing ? 1 : 0, JSON.stringify({ connection: { valid: true }, resources: { discovered },
      billing: { available: billing, status: billing ? 'Usage accessible' : 'Free plan: billing amounts are not exposed', path: billing ? 'billing-report' : null, rate_version: null,
        amount_field: billing ? 'netAmount' : null, finality_marker: billing ? 'final' : null } }), billing ? '2026-10-18T03:00:00.000Z' : '2026-10-18T03:02:00.000Z', billing ? '2026-10-18T03:00:00.000Z' : null, id);
  const source = (id, vendor, account, extra = {}) => store.putSource({ id, vendor, vendor_account: account, credential_ref: { vault_key: vendor, scope: 'billing:read', account_id: account, ...(vendor === 'github' ? { account_kind: 'personal' } : {}) }, ...extra });
  source('src-vercel', 'vercel', 'team-account');
  source('src-railway', 'railway', 'workspace-1');
  source('src-neon', 'neon', 'org-1');
  source('src-github', 'github', 'octo');
  source('src-stripe', 'stripe', 'acct_live');
  store.putSource({ id: 'internal:api_usage:["anthropic","local"]', vendor: 'anthropic', vendor_account: 'local', display_name: 'Recorded AI usage · anthropic' });
  ok('src-vercel', [{ id: 'prj_a', name: 'app-a-web' }, { id: 'prj_b', name: 'app-b-site' }]);
  ok('src-railway', [{ id: 'rail-c', name: 'app-c-api' }, { id: 'svc-worker-7f2a', name: 'svc-worker-7f2a' }]);
  ok('src-neon', [{ id: 'app-d-db', name: 'app-d-db' }], false);
  ok('src-github', [{ id: 'octo/app-a', name: 'octo/app-a' }, { id: 'octo/scratch-tools', name: 'octo/scratch-tools' }]);
  ok('src-stripe', [{ id: 'prod_a', name: 'App A' }]);
  const map = store.db.prepare(`INSERT INTO ledger_project_map VALUES(?,?,?,?)`);
  map.run('railway', 'rail-c', 'app-c', 'setting'); map.run('neon', 'app-d-db', 'app-d', 'setting');
  for (const [p, v] of [['app-a', 60], ['app-b', 40]]) for (const period of ['2026-08', '2026-09'])
    store.db.prepare(`INSERT INTO ledger_metrics VALUES('src-vercel','vercel','hosting','requests',?,?,?,?,?,?,'complete')`).run(METRIC_VERSION, p, `${period}-01`, period === '2026-08' ? '2026-09-01' : '2026-10-01', period, v);
  store.putRule({ id: 'r-vercel-usage', vendor: 'vercel', service: 'hosting', basis: 'metric', projects: ['app-a', 'app-b'], metric_name: 'requests', metric_version: METRIC_VERSION, version: '1' });
  store.putRule({ id: 'r-github-overhead', vendor: 'github', service: 'plan', basis: 'overhead', projects: ['Overhead'], version: '1' });
  const month = p => ({ period_start: `${p}-01`, period_end: p === '2026-08' ? '2026-09-01' : p === '2026-09' ? '2026-10-01' : '2026-11-01' });
  const charge = (p, o) => ({ kind: 'charge', currency: 'USD', basis: 'billed', amount_fidelity: 'invoice', monetary_evidence: 'invoice', finality: 'final', ...month(p), ...o });
  const imp = (sourceId, period, entries) => store.importWindow({ sourceId, period, complete: true, entries });
  for (const p of ['2026-08', '2026-09']) {
    imp('src-vercel', p, [charge(p, { external_id: `vercel-${p}`, category: 'hosting', service: 'hosting', amount_minor: p === '2026-09' ? 10000 : 9200, amount_field: 'BilledCost' })]);
    imp('src-railway', p, [charge(p, { external_id: `rail-c-${p}`, category: 'hosting', service: 'usage', vendor_resource_id: 'rail-c', vendor_resource_name: 'app-c-api', amount_minor: p === '2026-09' ? 3420 : 3110, amount_fidelity: 'estimated', amount_field: 'estimatedCost', finality: 'provisional' }),
      ...(p === '2026-09' ? [charge(p, { external_id: 'rail-worker-09', category: 'hosting', service: 'usage', vendor_resource_id: 'svc-worker-7f2a', vendor_resource_name: 'svc-worker-7f2a', amount_minor: 780, amount_fidelity: 'estimated', amount_field: 'estimatedCost', finality: 'provisional' })] : [])]);
    imp('src-github', p, [charge(p, { external_id: `plan-${p}`, category: 'hosting', service: 'plan', amount_minor: 2100, amount_field: 'netAmount' }),
      ...(p === '2026-09' ? [charge(p, { external_id: 'actions-09', category: 'hosting', service: 'actions', vendor_resource_id: 'octo/scratch-tools', vendor_resource_name: 'octo/scratch-tools', amount_minor: 1200, amount_fidelity: 'metered', amount_field: 'quantity', quantity: '1500', unit: 'minutes', rate_version: 'github-actions-2026-04' })] : [])]);
    imp('src-stripe', p, [
      charge(p, { external_id: `ch-a-${p}`, kind: 'revenue', category: 'revenue', amount_minor: p === '2026-09' ? 48000 : 41000, amount_field: 'balance_transaction.amount', allocation: { basis: 'vendor', projects: ['app-a'] } }),
      charge(p, { external_id: `ch-b-${p}`, kind: 'revenue', category: 'revenue', amount_minor: p === '2026-09' ? 9500 : 7600, amount_field: 'balance_transaction.amount', allocation: { basis: 'vendor', projects: ['app-b'] } }),
      charge(p, { external_id: `fee-a-${p}`, kind: 'fee', category: 'other', amount_minor: 1210, amount_field: 'balance_transaction.fee', allocation: { basis: 'vendor', projects: ['app-a'] } }),
      ...(p === '2026-09' ? [charge(p, { external_id: 'ch-d-09', kind: 'revenue', category: 'revenue', currency: 'EUR', amount_minor: 12000, amount_field: 'balance_transaction.amount', allocation: { basis: 'vendor', projects: ['app-d'] } }),
        charge(p, { external_id: 'fee-d-09', kind: 'fee', category: 'other', currency: 'EUR', amount_minor: 390, amount_field: 'balance_transaction.fee', allocation: { basis: 'vendor', projects: ['app-d'] } })] : []),
    ]);
    imp('internal:api_usage:["anthropic","local"]', p, [['app-a', 1840], ['app-b', 610], ['app-c', 2275], ['app-d', 330], ['app-e', 140]].map(([project, m]) =>
      charge(p, { external_id: `ai-${project}-${p}`, category: 'ai', service: 'claude', amount_minor: m, amount_fidelity: 'metered', amount_field: 'cost_usd', quantity: '1', unit: 'M tokens', rate_version: 'orbit-rates-2026-09', allocation: { basis: 'vendor', projects: [project] } })));
  }
  imp('src-vercel', '2026-10', [charge('2026-10', { external_id: 'vercel-10', category: 'hosting', service: 'hosting', amount_minor: 5840, amount_fidelity: 'estimated', amount_field: 'BilledCost', finality: 'provisional' })]);
  for (const id of ['src-vercel', 'src-railway', 'src-github', 'src-stripe']) store.db.prepare(`UPDATE ledger_coverage SET status='complete' WHERE source_id=?`).run(id);
  store.setSubscription({ id: 'sub-domain', vendor: 'Domain renewal', vendor_account: '', amount_minor: 2000, currency: 'USD', cadence: 'yearly', start_date: '2025-11-01', project: 'app-b', category: 'other' });
  store.setSubscription({ id: 'sub-mail', vendor: 'Email delivery plan', vendor_account: '', amount_minor: 1500, currency: 'USD', cadence: 'monthly', start_date: '2026-09-03', project: 'Overhead', category: 'other' });
  store.materialise('sub-domain', '2026-10-18'); store.materialise('sub-mail', '2026-10-18');
  const vendors = () => getLedgerVendors().map(v => ({ ...v, pollerInstalled: INSTALLED.includes(v.id) }));
  const runtime = { installedVendors: () => INSTALLED };
  const service = createLedgerService({ open: () => openLedger(path), queuePath: join(dir, 'queue.db'), projects: () => DESIGN_PROJECTS, vendors, runtime, now: () => now });
  return { dir, path, store, service, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// #8302 — Ledger Mode design: the pure statement math and sentence builders
// ported from the handoff (design_handoff_ledger_mode/design-files/led-atoms.jsx),
// checked against the handoff's own September 2026 example values, then against
// the backend's statement groups for the same stored entries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as P from '../src/modules/ledger-presentation.js';
import { openLedger } from '../src/ledger/store.js';
import { buildLedgerView } from '../src/ledger/views.js';

const A = (orbit_project, amount_minor, allocation_fidelity, rule_id = null) => ({ orbit_project, amount_minor, allocation_fidelity, rule_id, basis: null });
const E = o => ({ financial_class:['invoice','manual'].includes(o.amount_fidelity)?'actual':'non_actual', basis: 'billed', period: '2026-09', currency: 'USD', finality: 'final', allocations: [], ...o, flow: o.category === 'revenue' ? 1 : -1 });
const OV = P.OVERHEAD;
// Copied from led-data.js (September 2026, closed month). Values are the handoff's.
const september = [
  E({ id: 'e-vercel-09', label: 'Vercel', category: 'infra', amount_minor: 10000, amount_fidelity: 'invoice', allocations: [A('App A', 6000, 'rule', 'r-vercel-usage'), A('App B', 4000, 'rule', 'r-vercel-usage')] }),
  E({ id: 'e-rail-09a', label: 'Railway', category: 'infra', amount_minor: 3420, amount_fidelity: 'estimated', allocations: [A('App C', 3420, 'vendor')] }),
  E({ id: 'e-rail-09b', label: 'Railway', category: 'infra', amount_minor: 780, amount_fidelity: 'estimated' }),
  E({ id: 'e-gh-09a', label: 'GitHub', category: 'infra', amount_minor: 2100, amount_fidelity: 'invoice', allocations: [A(OV, 2100, 'rule', 'r-github-overhead')] }),
  E({ id: 'e-gh-09b', label: 'GitHub', category: 'infra', amount_minor: 1200, amount_fidelity: 'metered' }),
  E({ id: 'e-st-09a', label: 'Stripe', category: 'revenue', amount_minor: 48000, amount_fidelity: 'invoice', allocations: [A('App A', 48000, 'vendor')] }),
  E({ id: 'e-st-09b', label: 'Stripe', category: 'revenue', amount_minor: 9500, amount_fidelity: 'invoice', allocations: [A('App B', 9500, 'vendor')] }),
  E({ id: 'e-st-09c', label: 'Stripe', category: 'other', amount_minor: 1540, amount_fidelity: 'invoice', allocations: [A('App A', 1210, 'vendor'), A('App B', 330, 'vendor')] }),
  E({ id: 'e-st-09d', label: 'Stripe', category: 'revenue', currency: 'EUR', amount_minor: 12000, amount_fidelity: 'invoice', allocations: [A('App D', 12000, 'vendor')] }),
  E({ id: 'e-st-09e', label: 'Stripe', category: 'other', currency: 'EUR', amount_minor: 390, amount_fidelity: 'invoice', allocations: [A('App D', 390, 'vendor')] }),
  ...[['App A', 1840], ['App B', 610], ['App C', 2275], ['App D', 330], ['App E', 140]].map(([p, m]) => E({ id: `e-ai-09-${p}`, label: 'Orbit AI & media', category: 'ai', amount_minor: m, amount_fidelity: 'metered', allocations: [A(p, m, 'vendor')] })),
  ...[['App A', 400], ['App C', 950]].map(([p, m]) => E({ id: `e-md-09-${p}`, label: 'Orbit AI & media', category: 'media', amount_minor: m, amount_fidelity: 'metered', allocations: [A(p, m, 'vendor')] })),
  E({ id: 'e-man-09-err', label: 'Entered by you', category: 'other', amount_minor: 2600, amount_fidelity: 'manual', allocations: [A('App A', 867, 'rule', 'r-err-even'), A('App B', 867, 'rule', 'r-err-even'), A('App C', 866, 'rule', 'r-err-even')] }),
  E({ id: 'e-man-09-mail', label: 'Entered by you', category: 'other', amount_minor: 1500, amount_fidelity: 'manual', allocations: [A(OV, 1500, 'rule', 'r-mail-overhead')] }),
];
const projects = ['App A', 'App B', 'App C', 'App D', 'App E', 'App F'];
const rules = [{ id: 'r-vercel-usage', basis: 'metric', metric_name: 'function_gb_hours', metric_version: '3' }, { id: 'r-github-overhead', basis: 'overhead' },
  { id: 'r-err-even', basis: 'even' }, { id: 'r-mail-overhead', basis: 'overhead' }];
const ruleOf = id => rules.find(r => r.id === id);
const byId = id => september.find(e => e.id === id);

test('weakest mark wins: a total shows the least certain thing inside it', () => {
  assert.equal(P.weakest(['invoice', 'metered', 'estimated'], P.AMT_ORDER), 'estimated');
  assert.equal(P.weakest(['invoice', 'manual', 'expected', 'metered'], P.AMT_ORDER), 'expected');
  assert.equal(P.weakest(['invoice', 'invoice'], P.AMT_ORDER), 'invoice');
  assert.equal(P.weakest(['vendor', 'rule', 'vendor'], P.ATTR_ORDER), 'rule');
  assert.equal(P.weakest(['unallocated'], P.ATTR_ORDER), null, 'an unknown value never becomes a mark');
  assert.equal(P.weakest([], P.AMT_ORDER), null);
  assert.deepEqual(P.EST_AMT, ['metered', 'estimated', 'manual', 'expected']);
});

test('money formatting: minor units, U+2212 minus, short whole amounts, currency digits', () => {
  assert.equal(P.fmt(-7511, 'USD'), '−$75.11');
  assert.equal(P.fmt(10000, 'USD', { short: true }), '$100');
  assert.equal(P.fmt(3420, 'USD', { short: true }), '$34.20');
  assert.equal(P.fmt(2000, 'EUR', { signed: true }), '+€20.00');
  assert.equal(P.fmt(1500, 'JPY'), '¥1,500');
  assert.equal(P.fmt(0, 'EUR'), '€0.00');
});

test('reference sentences render verbatim from headSentence and allocSentence', () => {
  const ctx = { projectName: id => id, ruleOf };
  assert.equal(P.headSentence(byId('e-vercel-09')), 'Vercel: $100 billed');
  assert.equal(P.allocSentence(byId('e-vercel-09'), ctx), '$60 assigned to App A and $40 to App B using estimated usage shares.');
  assert.equal(P.allocSentence(byId('e-rail-09a'), ctx), '$34.20 assigned to App C by Railway itself.');
  assert.equal(P.allocSentence(byId('e-gh-09a'), ctx), '$21 assigned to Overhead by your Overhead rule.');
  assert.equal(P.allocSentence(byId('e-man-09-err'), ctx), '$8.67 assigned to App A, $8.67 to App B and $8.66 to App C using an even share.');
  assert.equal(P.allocSentence(byId('e-rail-09b'), ctx), "Not assigned to any app yet — it's waiting in Unallocated.");
  assert.equal(P.headSentence(byId('e-rail-09b')), 'Railway: $7.80 estimated · non-actual');
  const partial = { ...byId('e-vercel-09'), allocations: [A('App A', 6000, 'rule', 'r-vercel-usage')] };
  assert.equal(P.allocSentence(partial, ctx), '$60 assigned to App A using estimated usage shares. $40 is still in Unallocated.');
  assert.equal(P.LEDGER_COPY.unavailableTitle('Neon'), 'Connected to Neon — billing amounts unavailable');
  assert.equal(P.LEDGER_COPY.firstImport('03:00'), 'First import scheduled for 03:00');
  assert.equal(P.LEDGER_COPY.expectedLine, 'Entered by you; payment has not been confirmed.');
  assert.equal(P.LEDGER_COPY.disabled, 'Billing import is not available yet.');
});

test('computeStatement reproduces the handoff September statement, per currency, with both sub-totals', () => {
  const usd = P.computeStatement(september, '2026-09', 'USD', { projects, projection:'source' });
  assert.deepEqual(usd.rows.map(r => r.id), ['App C', 'App D', 'App E', 'App B', 'App A', OV, P.UNALLOCATED], 'apps by net ascending, Overhead then Unallocated pinned');
  const row = id => usd.rows.find(r => r.id === id);
  assert.equal(row('App C').net, -7511);
  assert.equal(row('App A').net, 37683);
  assert.equal(row('App B').net, 3693);
  assert.equal(row(OV).net, -3600);
  assert.equal(row(P.UNALLOCATED).net, -1980);
  assert.equal(row(P.UNALLOCATED).cells.infra.minor, 1980, 'Unallocated = entries − allocations, never auto-assigned');
  assert.equal(new Set(row(P.UNALLOCATED).lines.map(l => l.e.id)).size, 2);
  assert.ok(!usd.rows.some(r => r.id === 'App F'), 'an app with nothing recorded is not shown as a zero row');
  assert.equal(usd.tot.cells.revenue.minor, 57500);
  assert.equal(usd.tot.cells.infra.minor, 17500);
  assert.equal(usd.tot.cells.ai.minor, 5195);
  assert.equal(usd.tot.cells.media.minor, 1350);
  assert.equal(usd.tot.cells.other.minor, 5640);
  assert.equal(usd.tot.net, 27815);
  assert.equal(usd.tot.estAmt, 16045, 'estimated amounts = metered + estimated + manual + expected');
  assert.equal(usd.tot.estAttr, 16200, 'estimated attribution = every rule allocation, Overhead included');
  assert.equal(P.weakest(row('App A').cells.infra.attr, P.ATTR_ORDER), 'rule');
  assert.equal(P.weakest(row('App C').cells.infra.amt, P.AMT_ORDER), 'estimated');
  assert.equal(P.weakest(usd.tot.cells.infra.amt, P.AMT_ORDER), 'estimated');
  assert.equal(P.weakest(P.rowAmt(usd.tot), P.AMT_ORDER), 'manual');
  assert.equal(P.weakest(P.rowAttr(row(P.UNALLOCATED)), P.ATTR_ORDER), null, 'nothing assigned yet: no attribution mark');
  const eur = P.computeStatement(september, '2026-09', 'EUR', { projects, projection:'source' });
  assert.equal(eur.tot.net, 11610);
  assert.equal(eur.tot.estAmt, 0); assert.equal(eur.tot.estAttr, 0);
  assert.deepEqual(eur.rows.map(r => r.id), ['App D', P.UNALLOCATED], 'Unallocated stays on screen even when nothing is waiting');
  assert.deepEqual(P.statementKeys(september, '2026-09'), [{ currency: 'USD', basis: 'billed' }, { currency: 'EUR', basis: 'billed' }]);
  const focal = P.focalSentence(usd, {});
  assert.equal(focal.lead, 'App C cost $75.11 more than it earned.');
  assert.equal(focal.follow, 'App D and App E also cost more than they earned.');
  assert.equal(P.focalSentence(eur, {}).lead, 'Every app earned more than it cost in September.');
  assert.equal(P.focalSentence(usd, { provisional: true }).lead, 'So far, App C has cost $75.11 more than it earned.');
});

test('vendor month, app month, what changed and renewal grouping derive only from entries', () => {
  const vercel = P.sourceMonth(september.filter(e => e.label === 'Vercel'));
  assert.deepEqual(vercel.USD.split, { 'App A': 6000, 'App B': 4000 });
  const stripe = P.sourceMonth(september.filter(e => e.label === 'Stripe'));
  assert.equal(stripe.USD.rev, 57500); assert.equal(stripe.USD.minor, 1540); assert.equal(stripe.EUR.rev, 12000);
  const railway = P.sourceMonth(september.filter(e => e.label === 'Railway'),{projection:'source'});
  assert.equal(railway.USD.split[P.UNALLOCATED], 780);
  const [appA] = P.projectMonth(september, 'App A').filter(g => g.currency === 'USD');
  assert.equal(appA.net, 39923); assert.equal(appA.estAttr, 6000 + 867); assert.equal(appA.lines[0].e.category, 'revenue');
  const august = [E({ id: 'aug-vercel', period: '2026-08', label: 'Vercel', category: 'infra', amount_minor: 9200, amount_fidelity: 'invoice', allocations: [A('App A', 5400, 'rule'), A('App B', 3800, 'rule')] }),
    E({ id: 'aug-st', period: '2026-08', label: 'Stripe', category: 'revenue', amount_minor: 41000, amount_fidelity: 'invoice', allocations: [A('App A', 41000, 'vendor')] })];
  const changes = P.whatChanged([...september, ...august], '2026-09', 'USD');
  assert.deepEqual(changes.slice(0, 2), [{ p: 'App B', c: 'revenue', now: 9500, before: 0, d: 9500 }, { p: 'App A', c: 'revenue', now: 48000, before: 41000, d: 7000 }]);
  assert.ok(changes.length <= 4 && changes.every(x => Math.abs(x.d) >= 300 && x.p !== OV));
  const months = P.renewalMonths([{ next_renewal: '2026-11-01', currency: 'USD', amount_minor: 2000 }, { next_renewal: '2026-11-09', currency: 'EUR', amount_minor: 1200 }, { next_renewal: '2026-12-01', currency: 'USD', amount_minor: 2600 }]);
  assert.deepEqual(months.map(m => [m.period, m.totals]), [['2026-11', { USD: 2000, EUR: 1200 }], ['2026-12', { USD: 2600 }]], 'per-currency month totals, never summed across currencies');
});

test('connection card states come from the manifest and the bound source only', () => {
  const installed = { pollerInstalled: true, billingImportAvailable: true }, later = { pollerInstalled: false, billingImportAvailable: false };
  assert.equal(P.connectionStatus(later, null), 'pre_import');
  assert.equal(P.connectionStatus(installed, null), 'new');
  assert.equal(P.connectionStatus(installed, { connection_ok: 0 }), 'key_added');
  assert.equal(P.connectionStatus(installed, { connection_ok: 0 }, { testing: true }), 'testing');
  assert.equal(P.connectionStatus(installed, { connection_ok: 1, billing_ok: 1, enabled: 0 }), 'tested');
  assert.equal(P.connectionStatus(installed, { connection_ok: 1, billing_ok: 1, enabled: 1 }), 'connected');
  assert.equal(P.connectionStatus(installed, { connection_ok: 1, billing_ok: 0 }), 'unavailable');
  assert.equal(P.connectionStatus(installed, { connection_ok: 0, last_error: '401' }), 'failed');
  assert.equal(P.connectionStatus(later, { connection_ok: 0, last_error: '401' }), 'failed', 'a rejected key is shown even before its importer ships');
  assert.equal(P.CONNECTION_CHIP.unavailable[0], 'yellow'); assert.equal(P.CONNECTION_CHIP.failed[0], 'red');
});

test('the presentation statement equals the backend statement groups for the same stored entries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-presentation-8302-')), store = openLedger(join(dir, 'ledger.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.putSource({ id: 'host', vendor: 'vercel', vendor_account: 'team' });
  store.putSource({ id: 'pay', vendor: 'stripe', vendor_account: 'acct' });
  store.putRule({ id: 'even', vendor: 'vercel', basis: 'even', projects: ['alpha', 'beta', 'gamma'], version: '1' });
  const entry = o => ({ kind: 'charge', category: 'infra', currency: 'USD', basis: 'billed', amount_fidelity: 'invoice', monetary_evidence: 'invoice', amount_field: 'total', finality: 'final', period_start: '2026-09-01', period_end: '2026-10-01', ...o });
  store.importWindow({ sourceId: 'host', period: '2026-09', complete: true, entries: [entry({ external_id: 'bill', amount_minor: 10000 }), entry({ external_id: 'est', amount_minor: 1234, amount_fidelity: 'estimated', finality: 'provisional' })] });
  store.importWindow({ sourceId: 'pay', period: '2026-09', complete: true, entries: [
    entry({ external_id: 'rev', kind: 'revenue', category: 'revenue', amount_minor: 50000, allocation: { basis: 'vendor', projects: ['alpha'] } }),
    entry({ external_id: 'refund', kind: 'refund', against_kind: 'revenue', category: 'revenue', amount_minor: -2500, allocation: { basis: 'vendor', projects: ['alpha'] } }),
    entry({ external_id: 'fee', kind: 'fee', category: 'other', amount_minor: 1460 }),
    entry({ external_id: 'eur', kind: 'revenue', category: 'revenue', currency: 'EUR', amount_minor: 9000, allocation: { basis: 'vendor', projects: ['beta'] } }),
  ] });
  const data = buildLedgerView(store, { month: '2026-09', projects: ['alpha', 'beta', 'gamma'], vendors: [] });
  const entries = P.entriesFromLines(data.lines);
  for (const group of data.groups) {
    const st = P.computeStatement(entries, '2026-09', group.currency, { basis: group.basis, projects: ['alpha', 'beta', 'gamma'] });
    assert.equal(st.tot.net, group.net.amount_minor, `${group.currency} net`);
    assert.equal(st.tot.estAmt, group.total.estimated_amount_minor, `${group.currency} estimated amounts`);
    assert.equal(st.tot.estAttr, group.total.estimated_attribution_minor, `${group.currency} estimated attribution`);
    for (const r of st.rows) assert.equal(r.net, group.rows.find(g => g.project === r.id)?.net.amount_minor ?? 0, `${group.currency} ${r.id}`);
  }
  const usd = P.computeStatement(entries, '2026-09', 'USD', { projects: ['alpha', 'beta', 'gamma'] });
  assert.equal(usd.rows.find(r => r.id === 'alpha').cells.revenue.minor, 47500, 'a refund reduces revenue against its kind');
  assert.equal(usd.rows.find(r => r.id === 'gamma').cells.infra.minor, 3334, 'the invoice residual counts; the amount estimate does not');
  assert.equal(usd.rows.find(r => r.id === P.UNALLOCATED).cells.other.minor, 1460);
  assert.ok(data.lines.every(l => P.CATS.includes(l.column)), 'views.js publishes the statement column with every line');
});

import {ledgerDetailFixture} from './helpers/ledger-detail-fixture-8307.mjs';
// #8302 — Ledger Mode design (context/design-references/design_handoff_ledger_mode).
// Non-live DOM/static checks for every screen state (skipLiveVisualVerification),
// the backend fields the screens read, the confirm-suggestion action, and the
// Grandma pass. Every figure is derived from stored rows through the service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { buildDesignFixture, DESIGN_PROJECTS } from './helpers/ledger-design-fixture-8302.mjs';
import * as L from '../src/modules/ledger-mode.js';
import { LEDGER_COPY } from '../src/modules/ledger-presentation.js';

const NOW = new Date('2026-10-18T12:00:00Z');
const ui = (extra = {}) => ({ now: NOW, ...extra });
const doc = html => new JSDOM(`<!doctype html><body>${html}</body>`).window.document;
const plain = node => { const c = node.cloneNode(true); c.querySelectorAll?.('.material-symbols-rounded').forEach(n => n.remove()); return c.textContent.replace(/\s+/g, ' ').trim(); };
const text = html => plain(doc(html).body);
function setup(t) { const f = buildDesignFixture({ now: NOW }); t.after(() => f.close()); f.detail=args=>ledgerDetailFixture(f.service,args);return f; }
// Both marks on every figure, readable without a hover.
function assertMarked(root, where) {
  const figs = [...root.querySelectorAll('.lg-fig:not(.na)')].filter(f => !f.closest('.lg-tour, .lg-linerow, .lg-flow-amt'));
  assert.ok(figs.length > 0, `${where}: has figures`);
  for (const f of figs) {
    const mk = f.querySelector('.lg-mk');
    assert.ok(mk, `${where}: ${f.textContent} carries marks`);
    const glyphs = [...mk.querySelectorAll('[role="img"]')].map(g => g.getAttribute('aria-label'));
    assert.equal(glyphs.length, 2, `${where}: ${f.textContent} has an amount mark and an app mark`);
    assert.ok(['Billed', 'Measured', "Vendor's estimate", 'Entered by you', 'Expected'].includes(glyphs[0]), glyphs[0]);
    assert.ok(['Vendor named the app', 'Split by a rule', 'Not assigned to an app'].includes(glyphs[1]), glyphs[1]);
    assert.equal(f.closest('[title]'), null, `${where}: marks never depend on a hover`);
  }
}

test('backend publishes the fields the design reads, derived from stored rows', t => {
  const f = setup(t);
  f.store.importWindow({ sourceId: 'src-railway', period: '2026-09', complete: true, entries: [
    { external_id: 'rail-c-2026-09', kind: 'charge', category: 'hosting', service: 'usage', vendor_resource_id: 'rail-c', vendor_resource_name: 'app-c-api', amount_minor: 3420, currency: 'USD', basis: 'billed', amount_fidelity: 'estimated', amount_field: 'estimatedCost', finality: 'provisional', period_start: '2026-09-01', period_end: '2026-10-01' },
    { external_id: 'rail-worker-09', kind: 'charge', category: 'hosting', service: 'usage', vendor_resource_id: 'svc-worker-7f2a', vendor_resource_name: 'svc-worker-7f2a', amount_minor: 780, currency: 'USD', basis: 'billed', amount_fidelity: 'estimated', amount_field: 'estimatedCost', finality: 'provisional', period_start: '2026-09-01', period_end: '2026-10-01' },
    { external_id: 'rail-e', kind: 'charge', category: 'hosting', service: 'usage', vendor_resource_id: 'svc-e', vendor_resource_name: 'App E', amount_minor: 500, currency: 'USD', basis: 'billed', amount_fidelity: 'estimated', amount_field: 'estimatedCost', finality: 'provisional', period_start: '2026-09-01', period_end: '2026-10-01' },
  ] });
  const sep = f.detail({ month: '2026-09' });
  const line = sep.lines.find(l => l.vendor === 'github' && l.service === 'actions');
  assert.equal(line.column, 'infra'); assert.equal(line.amount_field, 'quantity'); assert.equal(line.rate_version, 'github-actions-2026-04');
  assert.equal(line.quantity, '1500'); assert.equal(line.unit, 'minutes'); assert.equal(line.resource_id, 'octo/scratch-tools');
  const ruled = sep.lines.find(l => l.vendor === 'vercel' && l.project === 'app-b');
  assert.equal(ruled.residual, true, 'the last share is flagged as the residual'); assert.equal(ruled.basis_version, 'ledger-metric-v1');
  const stripe = sep.sources.find(s => s.id === 'src-stripe');
  assert.deepEqual(stripe.currencies, ['EUR', 'USD']);
  assert.deepEqual(stripe.coverage_months.map(m => [m.period, m.status]), [['2026-06', 'not_imported'], ['2026-07', 'not_imported'], ['2026-08', 'complete'], ['2026-09', 'complete']]);
  assert.equal(stripe.refreshing, null);
  f.store.db.prepare("UPDATE ledger_sources SET lease_owner='node:run',lease_expiry='2099-01-01T00:00:00Z' WHERE id='src-stripe'").run();
  assert.deepEqual(f.detail({ month: '2026-09' }).sources.find(s => s.id === 'src-stripe').refreshing, { since: '2026-10-18T03:00:00.000Z' });
  f.store.db.prepare("UPDATE ledger_sources SET lease_expiry='2026-10-18T00:00:00Z' WHERE id='src-stripe'").run();
  assert.equal(f.detail({ month: '2026-09' }).sources.find(s => s.id === 'src-stripe').refreshing, null, 'an expired lease is not shown as refreshing');
  assert.deepEqual(sep.unavailable, [{ source_id: 'src-neon', vendor: 'neon', orbit_project: 'app-d', resource: 'app-d-db' }]);
  const suggested = f.detail({ month: '2026-09' }).unallocated.find(l => l.resource === 'App E');
  assert.deepEqual(suggested.suggestions, [{ project: 'app-e', why: 'names look alike' }]);
  assert.ok(sep.unallocated.find(l => l.resource === 'svc-worker-7f2a').suggestions.length === 0, 'no invented suggestion without stored evidence');
  const oct = f.detail({ month: '2026-10' });
  assert.equal(oct.metric_failures.length, 1);
  assert.deepEqual({ ...oct.metric_failures[0], reason: undefined }, { rule_id: 'r-vercel-usage', vendor: 'vercel', metric_name: 'requests', metric_version: 'ledger-metric-v1', period: '2026-10', currency: 'USD', digits: 2, reason: undefined, affected_minor: 5840, entries: 1 });
  assert.match(oct.metric_failures[0].reason, /Metric coverage incomplete/);
  assert.deepEqual(oct.plannedVendors.map(v => v.id), ['sentry', 'elevenlabs', 'twilio', 'revenuecat', 'appstore', 'play']);
  for (const v of oct.vendors) for (const key of ['kind', 'flow', 'column', 'steps', 'unavailableReasons', 'resourceNoun']) assert.ok(v[key], `${v.id}.${key} comes from the manifest`);
  const scoped = f.detail({ month: '2026-09', project: 'app-a' });
  assert.deepEqual([scoped.unavailable, scoped.metric_failures, scoped.plannedVendors], [[], [], []], 'project scope never sees fleet-only evidence');
  assert.ok(f.store.reconcile().every(r => r.ok));
});

test('confirming an Unallocated suggestion makes a rule allocation, never a vendor one, and says so', async t => {
  const f = setup(t);
  const sep = () => f.detail({ month: '2026-09' });
  const worker = sep().unallocated.find(l => l.resource === 'svc-worker-7f2a');
  assert.ok(L.renderUnallocated(sep(), ui({ picks: { [worker.id]: 'app-c' } })).includes('because you decided it — not Railway'));
  await assert.rejects(f.service.manage('allocate', { entry_id: worker.id, project: 'nobody' }), /registered project/);
  assert.deepEqual(await f.service.manage('allocate', { entry_id: worker.id, project: 'app-c' }), { allocated: true, rule_id: null });
  const [part] = f.store.db.prepare('SELECT * FROM ledger_allocations WHERE entry_id=?').all(worker.id);
  assert.equal(part.orbit_project, 'app-c'); assert.equal(part.allocation_fidelity, 'rule'); assert.equal(part.amount_minor, 780);
  await assert.rejects(f.service.manage('allocate', { entry_id: worker.id, project: 'app-a' }), /still in Unallocated/);
  const actions = sep().unallocated.find(l => l.resource === 'octo/scratch-tools');
  const result = await f.service.manage('allocate', { entry_id: actions.id, project: 'Overhead', future: true });
  assert.ok(result.rule_id);
  const rule = f.store.db.prepare('SELECT * FROM ledger_allocation_rules WHERE id=?').get(result.rule_id);
  assert.deepEqual([rule.vendor, rule.vendor_resource_id, rule.basis], ['github', 'octo/scratch-tools', 'overhead']);
  assert.equal(f.store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').get(actions.id).allocation_fidelity, 'rule');
  assert.equal(sep().unallocated.length, 0, 'nothing waiting once both were confirmed');
  f.store.importWindow({ sourceId: 'src-github', period: '2026-10', complete: true, entries: [{ external_id: 'actions-10', kind: 'charge', category: 'hosting', service: 'actions', vendor_resource_id: 'octo/scratch-tools', amount_minor: 900, currency: 'USD', basis: 'billed', amount_fidelity: 'invoice', amount_field: 'netAmount', finality: 'final', period_start: '2026-10-01', period_end: '2026-11-01' }] });
  const next = f.detail({ month: '2026-10' }).lines.find(l => l.service === 'actions');
  assert.deepEqual([next.project, next.allocation_fidelity], ['Overhead', 'rule'], '"Do the same for future charges" applies as a rule');
  f.store.importWindow({ sourceId: 'src-github', period: '2026-10', complete: true, entries: [{ external_id: 'actions-10', kind: 'charge', category: 'hosting', service: 'actions', vendor_resource_id: 'octo/scratch-tools', amount_minor: 900, currency: 'USD', basis: 'billed', amount_fidelity: 'invoice', amount_field: 'netAmount', finality: 'final', period_start: '2026-10-01', period_end: '2026-11-01' },
    { external_id: 'actions-10b', kind: 'charge', category: 'hosting', service: 'actions', amount_minor: 100, currency: 'USD', basis: 'billed', amount_fidelity: 'invoice', amount_field: 'netAmount', finality: 'final', period_start: '2026-10-01', period_end: '2026-11-01' }] });
  const bare = f.detail({ month: '2026-10' }).unallocated.find(l => l.vendor === 'github');
  await assert.rejects(f.service.manage('allocate', { entry_id: bare.id, project: 'app-a', future: true }), /no vendor resource/);
  assert.ok(f.store.reconcile().every(r => r.ok), 'conservation holds after every confirmation');
});

test('Fleet statement: populated, expanded, October so far, secondary, internal-only, empty, loading, error', t => {
  const f = setup(t);
  const sep = f.detail({ month: '2026-09' });
  const html = L.renderFleet(sep, ui()), d = doc(html);
  assert.equal(d.querySelector('.lg-focal-lead').textContent, 'Every app earned more than it cost in September.');
  assert.equal(d.querySelectorAll('section.lg-group').length, 2, 'one card per currency');
  assert.deepEqual([...d.querySelectorAll('section.lg-group .lg-chip.amber')].map(n => n.textContent), ['USD', 'EUR']);
  for (const group of d.querySelectorAll('section.lg-group')) {
    assert.match(group.textContent, /Never added to other currencies/);
    const subt = group.querySelector('.lg-subt').textContent.replace(/\s+/g, ' ');
    assert.match(subt, /of which \S+ estimated amounts — not from a bill/); assert.match(subt, /of which \S+ estimated attribution — split by a rule/);
    const names = [...group.querySelectorAll('tr.click .lg-rowname .b')].map(n => n.textContent);
    assert.equal(names.at(-1), 'Unallocated', 'Unallocated is always the last pinned row');
  }
  const usdNames = [...d.querySelectorAll('section.lg-group')][0].querySelectorAll('tr.click .lg-rowname .b');
  assert.deepEqual([...usdNames].map(n => n.textContent).slice(-2), ['Overhead', 'Unallocated']);
  assert.match(d.querySelector('tr.pin').textContent, /Nothing waiting/);
  assert.match(d.querySelector('[data-ledger-row="USD|billed|app-d"]').textContent, /not available\s*Neon/, 'a mapped resource that cannot be read is "not available", never $0');
  assert.equal(d.querySelector('[data-ledger-row="USD|billed|app-e"]'),null,'usage value never creates a financial row');
  assertMarked(d.querySelector('section.lg-group'), 'fleet table');
  assertMarked(d.querySelector('.lg-flow'), 'money flow');
  assert.match(plain(d.querySelector('.lg-flow-net .lg-subt-inline')), /^of which \$\S+ estimated amounts · \$\S+ estimated attribution$/, 'the money-flow net is a mixed total: both sub-totals sit under it');
  assert.match(d.querySelector('.lg-changes').textContent, /What changed since August/);
  assert.match(d.querySelector('.lg-legend').textContent, /How sure is the amount\?.*How sure is the app\?/s);
  assert.match(d.querySelector('.lg-foot').textContent, /It does not prove it landed in the right app/);
  const open = doc(L.renderFleet(sep, ui({ expanded: 'USD|billed|app-a', legendOpen: true })));
  assert.match(open.querySelector('tr.det').textContent, /By vendor.*Vercel.*Open app-a's statement/s);
  assert.equal(open.querySelector('[data-ledger-row="USD|billed|app-a"]').getAttribute('aria-expanded'), 'true');
  assert.match(open.querySelector('.lg-legend-panel').textContent, /aka metered/);
  const un = doc(L.renderFleet(sep, ui({ expanded: 'USD|billed|Unallocated' })));
  assert.match(un.querySelector('tr.det').textContent, /Ledger never assigns them for you.*Decide where these go/s);
  const oct = doc(L.renderFleet(f.detail({ month: '2026-10' }), ui()));
  assert.match(oct.body.textContent,/No actual expense has been confirmed/);
  assert.match(oct.querySelector('.lg-lead').textContent, /so far/); assert.equal(oct.querySelector('.lg-changes'), null);
  const secondary = doc(L.renderFleet({ ...sep, node: { secondary: true, stale: false, asOf: '2026-10-18T03:04:00Z' } }, ui()));
  assert.match(secondary.querySelector('.lg-banner.info').textContent, /Showing data as of/);
  assert.equal(secondary.querySelector('[data-ledger-refresh]').disabled, true);
  assert.match(secondary.querySelector('[data-ledger-refresh]').title, /primary Orbit machine/);
  const internal = { ...sep, lines:sep.lines.filter(l=>l.source_id.startsWith('internal:')), sources: sep.sources.filter(s => s.id.startsWith('internal:')) };
  assert.match(text(L.renderFleet(internal, ui())), /No actual expense has been confirmed/);
  const empty = text(L.renderFleet({ month: '2026-09', empty: true, projects: DESIGN_PROJECTS, groups: [], trends: [], lines: [], months: [], sources: [] }, ui()));
  assert.match(empty, /No recorded spending yet.*Connect your first source/); assert.doesNotMatch(empty, /\$0\.00|NaN|undefined/);
  assert.match(L.renderLoading('Fleet statement'), /aria-busy="true"/);
  const err = doc(L.renderError('Fleet statement', 'ledger.statement: SQLITE_BUSY'));
  assert.equal(err.querySelector('[role="alert"] b').textContent, "Ledger couldn't build this statement");
  assert.ok(err.querySelector('details.lg-tech code').textContent.includes('SQLITE_BUSY'), 'technical detail stays collapsed');
  assert.equal(err.querySelector('.lg-group'), null, 'nothing partial is shown');
});

test('Vendor view: populated, unavailable, scheduled, failed, refreshing, empty, loading, error', t => {
  const f = setup(t);
  let data = f.detail({ month: '2026-09' });
  let d = doc(L.renderVendors(data, ui()));
  const card = name => [...d.querySelectorAll('article.lg-source')].find(a => a.getAttribute('aria-label') === name);
  assert.match(plain(card('Vercel')), /Vercel: \$100 billed.*\$60 assigned to app-a and \$40 to app-b using estimated usage shares\./);
  assert.deepEqual([...card('Stripe').querySelectorAll('.lg-cap')].map(plain), ['Key works', 'Found your apps · 1 product', 'Can see your bills']);
  const neon = plain(card('Neon'));
  assert.match(neon, /Connected to Neon — billing amounts unavailable/); assert.match(neon, /Orbit can see this account's projects, but cannot confirm its billed total\./);
  assert.match(neon, /Not imported/); assert.match(neon, /Can see your bills: no/);
  assert.match(card('Orbit AI & media').textContent, /Recorded AI and media expenses and usage values/);
  assert.match(plain(card('GitHub')),/GitHub: \$21 billed/);assert.match(plain(card('GitHub')),/Amount estimates.*\$12\.00/,'rate-priced usage remains separate from the invoice');
  assert.equal(d.querySelectorAll('.lg-cov').length, d.querySelectorAll('article.lg-source').length, 'every source shows months imported');
  f.store.db.prepare("UPDATE ledger_sources SET last_run=NULL,last_success=NULL WHERE id='src-github'").run();
  f.store.db.prepare("UPDATE ledger_sources SET last_error='503 Service Unavailable',last_run='2026-10-18T03:01:00Z' WHERE id='src-railway'").run();
  f.store.db.prepare("UPDATE ledger_sources SET lease_owner='node',lease_expiry='2099-01-01' WHERE id='src-stripe'").run();
  data = f.detail({ month: '2026-09' }); d = doc(L.renderVendors(data, ui()));
  assert.match(plain(card('GitHub')), /First import scheduled for 03:00/); assert.equal(plain(card('GitHub').querySelector('[data-ledger-source-refresh]')), 'Run now');
  assert.match(plain(card('Railway').querySelector('[role="alert"]')), /The last import failed.*503 Service Unavailable.*Nothing from that run was kept/);
  assert.match(plain(card('Railway')), /\$42\.00/, 'figures stay from the last complete import');
  assert.match(plain(card('Stripe')), /Already refreshing/); assert.equal(plain(card('Stripe').querySelector('.lg-btn[disabled]')), 'Refreshing…');
  for (const month of card('Vercel').querySelectorAll('.lg-month-cur')) assert.equal(month.querySelectorAll('.lg-mk [role="img"]').length, 2, 'each month sentence carries both marks');
  assertMarked(card('Stripe').querySelector('.lg-lines-body'), 'vendor lines');
  const empty = text(L.renderVendors({ sources: [], vendors: data.vendors }, ui()));
  assert.match(empty, /No sources connected/);
  assert.match(L.renderLoading('Vendor view'), /aria-busy/);
  assert.match(text(L.renderError('Vendor view', 'vault.list: timeout')), /Ledger couldn't load your sources.*No source was changed or disconnected/);
});

test('App statement and Costs tab: populated, empty, loading, error', t => {
  const f = setup(t);
  const app = f.detail({ month: '2026-09', project: 'app-a' });
  const d = doc(L.renderProject(app, ui()));
  assert.equal(d.querySelector('h1').textContent, 'app-a · statement');
  const sep = d.querySelector('[data-period="2026-09"]');
  assert.match(sep.querySelector('.lg-monthsec-head').textContent, /September 2026.*Finished month · 3 lines · USD/s);
  assert.equal(sep.querySelectorAll('.lg-subt span').length >= 2, true, 'the month net carries both sub-totals');
  const vercel = [...sep.querySelectorAll('details.lg-linerow')].find(r => r.textContent.includes('Vercel'));
  assert.match(vercel.textContent, /\$60\.00 of \$100\.00 assigned/); assert.match(vercel.querySelector('.lg-tags').textContent, /Billed.*Rule: by usage/);
  assert.match(vercel.querySelector('.lg-line-detail').textContent, /The amount.*Field BilledCost.*Why it's here.*reported as requests, version ledger-metric-v1/s);
  assertMarked(d.querySelector('.lg-monthsec-head'), 'month net');
  const costs = doc(L.renderCosts(app, 'app-a'));
  assert.ok(costs.querySelector('.lg-costs details.lg-linerow.narrow'), 'Costs tab stacks the same body at 420px');
  assert.ok(costs.querySelector('[data-ledger-open-costs="app-a"]'));
  const empty = text(L.renderProject(f.detail({ month: '2026-09', project: 'app-f' }), ui()));
  assert.match(empty, /No actual expense has been confirmed for app-f/); assert.doesNotMatch(empty, /\$0\.00/);
  assert.match(L.renderLoading('Project statement'), /aria-busy/);
  assert.match(text(L.renderError('Project statement', 'ECONNRESET')), /Couldn't load this app's costs.*The project itself is unaffected/);
});

test('Unallocated & rules: items, confirm panel, metric failure, editor preview, reconciliation, empty, loading, error', t => {
  const f = setup(t);
  const data = f.detail({ month: '2026-09' });
  const worker = data.unallocated.find(l => l.resource === 'svc-worker-7f2a');
  const d = doc(L.renderUnallocated(data, ui({ picks: { [worker.id]: 'app-c' }, editorOpen: true, ruleBasis: 'even', ruleProjects: ['app-a', 'app-b'], ruleVendor: 'vercel' })));
  const item = d.querySelector(`[data-ledger-entry="${worker.id}"]`);
  assert.match(item.textContent.replace(/\s+/g, ' '), /Railway: \$7\.80 estimated.*No Orbit app is linked to svc-worker-7f2a, and no rule covers it\./);
  assert.match(item.querySelector('.lg-tags').textContent, /Vendor's estimate.*Not assigned/);
  const confirm = item.querySelector('.lg-confirm').textContent.replace(/\s+/g, ' ');
  assert.match(confirm, /\$7\.80 will be assigned to app-c\. It will carry the .*split by a rule mark, because you decided it — not Railway\./);
  assert.equal(item.querySelector('[data-ledger-future]').checked, true, '"Do the same for future charges" defaults on');
  assert.ok(item.querySelector('[data-ledger-allocate]'));
  assert.equal(d.querySelectorAll('[aria-pressed="true"].lg-sugg').length, 0, 'nothing is pre-selected by Ledger');
  assert.match(d.querySelector('[data-ledger-rule-preview]').textContent, /Vercel: \$100 billed — \$50 assigned to app-a and \$50 to app-b using an even share\./);
  assert.deepEqual([...d.querySelectorAll('[data-ledger-rule-basis]')].map(plain), ['All to one app', 'Split evenly', 'Shared cost', 'By usage']);
  assert.match(d.body.textContent, /Does every dollar add up\?\s*aka reconciliation/);
  assert.match(d.querySelector('.lg-recon').textContent, /does not prove it landed in the right app.*Given to apps.*Still waiting.*Adds up\?/is);
  const oct = text(L.renderUnallocated(f.detail({ month: '2026-10' }), ui()));
  assert.match(oct, /Couldn't split some Vercel source records for October 2026 — the usage numbers are missing\. aka requests ledger-metric-v1/);
  assert.match(oct, /Nothing was guessed\. \$58\.40 affected/);
  f.store.allocate(worker.id, { basis: 'assign', projects: ['app-c'] });
  f.store.allocate(data.unallocated.find(l => l.resource === 'octo/scratch-tools').id, { basis: 'overhead', projects: ['Overhead'] });
  assert.match(text(L.renderUnallocated(f.detail({ month: '2026-09' }), ui())), /No actual expenses waiting to be allocated\./);
  assert.match(L.renderLoading('Unallocated & rules'), /aria-busy/);
  assert.match(text(L.renderError('Unallocated & rules', 'schema')), /Nothing was assigned or changed/);
});

test('Subscriptions & renewals: 14-day item, next 90 days, register, empty, loading, error', t => {
  const f = setup(t);
  const data = f.detail({ month: '2026-09' });
  const d = doc(L.renderSubscriptions(data, ui()));
  const focal = d.querySelector('.lg-renewal');
  assert.equal(focal.querySelector('.lg-renewal-title').textContent, 'Expected renewal: $20 on November 1');
  assert.match(focal.textContent, /Entered by you; payment has not been confirmed\./); assert.match(focal.textContent, /Domain renewal · app-b · in 14 days/);
  assert.deepEqual([...focal.querySelector('.lg-mk').querySelectorAll('[role=img]')].map(g => g.getAttribute('aria-label')), ['Expected', 'Split by a rule']);
  assert.equal(plain(focal.querySelector('.lg-btn[disabled]')), 'Mark as paid', 'unsupported actions are disabled, not faked');
  const heads = [...d.querySelectorAll('.lg-month-head')].map(plain);
  assert.match(heads[0], /^November 2026\s*\$35\.00\s*expected$/); assert.ok(heads.length >= 3);
  assertMarked(d.querySelector('.lg-list'), 'next 90 days');
  assert.ok(d.querySelector('dialog[data-ledger-dialog="subscription"] form[data-ledger-form="subscription"]'));
  assert.match(text(L.renderSubscriptions({ subscriptions: [], renewals: [], projects: DESIGN_PROJECTS }, ui())), /No subscriptions entered.*Add them once and Ledger expects them on schedule/);
  assert.match(L.renderLoading('Subscriptions'), /aria-busy/);
  assert.match(text(L.renderError('Subscriptions', 'checksum')), /Nothing you entered was lost/);
});

test('Connections: every card state from the manifest, three separate capability pills, Guide from the same entry', t => {
  const f = setup(t);
  const base = f.detail({ month: '2026-09' });
  const card = (data, name, opts = {}) => [...doc(L.renderConnections(data, ui(opts))).querySelectorAll('article.lg-conn, article.lg-later')].find(a => a.getAttribute('aria-label') === name);
  const chip = a => { const c = a.querySelector('.lg-chip'); return c ? plain(c) : undefined; };
  assert.match(plain(card(base, 'Vercel')), /Import not available yet.*Billing import is not available yet\./, 'pre_import: Check it works disabled with the copy');
  assert.equal(card(base, 'Vercel').querySelector('[data-ledger-test]'), null);
  assert.equal(chip(card(base, 'Stripe')), 'Importing daily');
  assert.match(plain(card(base, 'Stripe')), /Daily import on · next at 03:00/);
  const neon = card(base, 'Neon');
  assert.equal(neon.querySelector('b').textContent, 'Connected to Neon — billing amounts unavailable');
  assert.equal(chip(neon), "Connected · can't see bills"); assert.ok(neon.querySelector('.lg-chip.yellow')); assert.ok(neon.querySelector('.lg-banner.warn'));
  assert.ok([...neon.querySelectorAll('button')].some(b => b.textContent.includes('Use a different key')));
  assert.deepEqual([...neon.querySelectorAll('.lg-cap')].map(c => c.className), ['lg-cap ok', 'lg-cap ok', 'lg-cap no']);
  f.store.db.prepare("UPDATE ledger_sources SET connection_ok=0,resources_ok=0,billing_ok=0,test_result=NULL,last_error='401 Not Authorized · key ••••3f2a' WHERE id='src-railway'").run();
  f.store.db.prepare("UPDATE ledger_sources SET enabled=0 WHERE id='src-github'").run();
  f.store.putSource({ id: 'src-stripe-test', vendor: 'stripe', vendor_account: 'acct_live', source_mode: 'test', credential_ref: { vault_key: 'stripe', scope: 'billing:read', account_id: 'acct_live' } });
  const data = f.detail({ month: '2026-09' });
  const railway = card(data, 'Railway');
  assert.equal(chip(railway), "Key didn't work"); assert.ok(railway.querySelector('.lg-chip.red')); assert.ok(railway.querySelector('.lg-banner.err'));
  assert.match(plain(railway), /Railway said no to this key.*401 Not Authorized.*Likely fix/);
  assert.deepEqual([...railway.querySelectorAll('.lg-cap')].map(plain), ['Key works: no', 'Found your apps: not checked', 'Can see your bills: not checked']);
  assert.notEqual(railway.querySelector('.lg-banner').querySelector('.material-symbols-rounded').textContent, neon.querySelector('.lg-banner').querySelector('.material-symbols-rounded').textContent, 'failed and unavailable use different icons');
  assert.equal(chip(card(data, 'GitHub')), 'Works · confirm your apps');
  assert.equal([...card(data, 'GitHub').querySelectorAll('[data-ledger-enable]')][0].disabled, false, 'tested: polling can be turned on only now');
  const stripes = [...doc(L.renderConnections(data, ui())).querySelectorAll('article.lg-conn')].filter(a => a.getAttribute('aria-label') === 'Stripe');
  const keyed = stripes.find(a => a.textContent.includes('practice data'));
  assert.equal(chip(keyed), 'Key saved · not checked'); assert.ok(keyed.querySelectorAll('.lg-cap.wait').length === 3);
  const testing = [...doc(L.renderConnections(data, ui({ testing: new Set(['src-stripe-test']) }))).querySelectorAll('article.lg-conn')].find(a => a.textContent.includes('practice data'));
  assert.equal(chip(testing), 'Checking…');
  const fresh = L.renderConnections({ ...data, sources: [] }, ui());
  assert.match(text(fresh), /You only need one to start\./); assert.match(text(fresh), /Where your money comes in.*Where your money goes.*Coming later/);
  const cloudflare = card(data, 'Cloudflare');
  // #8561: Cloudflare is a manifest card now; Coming later keeps only planned vendors.
  assert.ok(cloudflare.matches('article.lg-conn')); assert.equal(doc(fresh).querySelector('.lg-later[aria-label="Cloudflare"]'), null);
  const stripeCard = doc(fresh).querySelector('article.lg-conn[aria-label="Stripe"]');
  assert.deepEqual([...stripeCard.querySelectorAll('[data-ledger-choice="source_mode"]')].map(b => b.textContent), ['Practice data (test mode)', 'Real payments (live mode)']);
  assert.match(plain(stripeCard.querySelector('.lg-setup')), /Ledger makes read requests to Stripe.*existing key may have broader permissions/);
  const guides = ['vercel', 'stripe'].map(id => doc(L.renderLedgerGuide(data.vendors.find(v => v.id === id))));
  const sections = g => [...g.querySelectorAll('h2')].map(h => h.textContent).filter(h => h !== 'Details for this vendor');
  assert.deepEqual(guides.map(sections), [0, 1].map(() => ["What you'll need", 'Steps', 'What “Check it works” looks at', "If it says “can't see bills”"]), 'one template, manifest-only content');
  assert.ok(guides[1].body.textContent.includes(data.vendors.find(v => v.id === 'stripe').setupNote), 'vendor details come from the manifest note when it has one');
  assert.equal(guides[0].querySelector('h1').textContent, 'Connect Vercel'); assert.equal(guides[1].querySelector('h1').textContent, 'Connect Stripe');
  assert.match(guides[0].body.textContent, /Key works aka connection valid.*Found your apps aka resources discovered.*Can see your bills aka billing data available/s);
  assert.match(guides[0].body.textContent, /Vercel only reports billing for teams/);
});

test('Spend line and Notifications bell item', () => {
  const spend = { day: '2026-10-17',financial_coverage:{status:'complete'}, groups: [{ currency: 'USD', basis: 'billed',projection:'actual', total: { digits: 2, amount_minor: 412, amount_fidelity: ['invoice', 'manual'], allocation_fidelity: ['vendor', 'rule'], estimated_amount_minor: 130, estimated_attribution_minor: 86 },
    rows: [{ project: 'app-c', amount_minor: 190 }, { project: 'app-a', amount_minor: 100 }, { project: 'app-b', amount_minor: 72 }, { project: 'app-d', amount_minor: 50 }] }] };
  const d = doc(L.renderSpend(spend));
  assert.match(plain(d.body), /^Spend\s*\$4\.12\s*spent (?:yesterday|on Oct 17) across 4 apps of which \$1\.30 estimated amounts · \$0\.86 estimated attribution · app-c spent most \(\$1\.90\)/);
  assertMarked(d.body, 'spend line');
  assert.match(d.querySelector('.lg-fig').textContent,/4\.12/);assert.ok(d.querySelector('.g-manual'),'manual fidelity stays visible');
  assert.match(text(L.renderSpend(null)), /No recorded spending yet\. Connect a source in Ledger/); assert.doesNotMatch(L.renderSpend(null), /\$0/);
  assert.match(text(L.renderSpend({ unavailable: true })), /left out of today's summary/);
  assert.match(L.renderSpend({ loading: true }), /lg-skel/);
  assert.match(text(L.renderSpend({ ...spend, node: { secondary: true, asOf: '2026-10-18T03:04:00Z' } })), /Showing data as of \d\d:\d\d/);
  const bell = doc(L.renderRenewalNotification({ subscriptionId: 'sub-domain', name: 'Domain renewal', projectSlug: 'app-b', amountMinor: 2000, currency: 'USD', digits: 2, nextRenewal: '2026-11-01' }));
  assert.equal(bell.querySelector('.lg-renewal-title').textContent, 'Expected renewal: $20 on November 1');
  assert.match(bell.body.textContent, /Ledger.*renewal in.*Entered by you; payment has not been confirmed\./s);
  assert.equal(L.renderRenewalNotification({ kind: 'ledger-renewal' }), '', 'an older notification falls back to its text');
});

test('Grandma pass: every lead sentence is plain language; the technical term rides along as an aka chip', t => {
  const f = setup(t);
  const sep = f.detail({ month: '2026-09' }), oct = f.detail({ month: '2026-10' }), app = f.detail({ month: '2026-09', project: 'app-a' });
  const JARGON = /\b(invoice|invoice-backed|metered|allocation|attribution|reconciliation|resources discovered|connection valid|billing data available|fidelity|effective)\b/i;
  const screens = {
    'fleet': L.renderFleet(sep, ui()), 'fleet-october': L.renderFleet(oct, ui()), 'fleet-empty': L.renderFleet({ month: '2026-09', empty: true, projects: [], groups: [], trends: [], lines: [], months: [], sources: [] }, ui()),
    'vendors': L.renderVendors(sep, ui()), 'project': L.renderProject(app, ui()), 'rules': L.renderUnallocated(oct, ui()), 'subs': L.renderSubscriptions(sep, ui()),
    'connections': L.renderConnections(sep, ui()), 'guide': L.renderLedgerGuide(sep.vendors.find(v => v.id === 'stripe')),
  };
  for (const view of LEDGER_PANELS_FOR_ERRORS) { screens[`${view}-loading`] = L.renderLoading(view); screens[`${view}-error`] = L.renderError(view, 'detail'); }
  for (const [name, html] of Object.entries(screens)) {
    const d = doc(html);
    // The reconciliation card sits under "Does every dollar add up? aka reconciliation" and keeps the copy contract verbatim.
    d.querySelectorAll('.lg-aka, .mono, code, details.lg-tech, .lg-recon').forEach(n => n.remove());
    const leads = [...d.querySelectorAll('h1, .lg-lead, .lg-focal, .lg-empty-title, .lg-empty-body, h2, [role="alert"] b, .lg-banner-body > b')].map(plain);
    assert.ok(leads.length, `${name}: has a lead`);
    for (const lead of leads) assert.doesNotMatch(lead, JARGON, `${name}: "${lead}" leads with plain words`);
  }
  // The aka chips the review note lists, present beside their plain label.
  assert.match(text(L.renderUnallocated(oct, ui())), /Does every dollar add up\?\s*aka reconciliation/);
  assert.match(text(L.renderUnallocated(oct, ui())), /usage numbers are missing\.\s*aka requests/);
  assert.match(text(L.renderUnallocated(oct, ui())), /The usage numbers for app-a aren't complete, so Ledger didn't split this source record\./);
  assert.match(text(L.renderFleet(sep, ui({ legendOpen: true }))), /Billed aka invoice-backed.*Measured aka metered/s);
  assert.match(text(L.renderFleet(sep, ui({ legendOpen: true }))), /Vendor named the app aka vendor-attributed.*Split by a rule aka rule allocation/s);
  assert.match(text(L.renderLedgerGuide(sep.vendors[0])), /Key works aka connection valid/);
  assert.match(text(L.renderFleet(sep, ui())), /Hosting.*Net\s*earned − spent/);
  assert.equal(LEDGER_COPY.cap.billing_ok, 'Can see your bills');
});
const LEDGER_PANELS_FOR_ERRORS = ['Fleet statement', 'Vendor view', 'Project statement', 'Unallocated & rules', 'Subscriptions', 'Connections'];

test('non-live DOM: tabs, Unallocated count, row keyboard expand, confirm a suggestion, export and the one-time walkthrough', async t => {
  const f = setup(t);
  const dom = new JSDOM('<!doctype html><body><div class="canvas-zone"></div><main id="ledger-mode-panel"></main><button id="coord-mode-btn-ledger" class="coord-mode-btn"></button></body>', { url: 'http://localhost/' });
  const keys = ['window', 'document', 'localStorage', 'Event', 'FormData', 'fetch', 'showMissionControlMode', 'CSS'];
  const objectUrls = [URL.createObjectURL, URL.revokeObjectURL];
  const saved = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  const manage = [], downloads = [];
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, Event: dom.window.Event, FormData: dom.window.FormData, CSS: dom.window.CSS,
    showMissionControlMode: () => {}, fetch: async (url, options) => {
      if (String(url) === '/api/ledger/manage') { const { action, input } = JSON.parse(options.body); manage.push([action, input]); try { return new Response(JSON.stringify(await f.service.manage(action, input))); } catch (error) { return new Response(JSON.stringify({ error: error.message }), { status: 400 }); } }
      if (String(url).startsWith('/api/ledger/renewals')) return new Response('[]');
      const qs = new URL(url, 'http://localhost').searchParams; return new Response(JSON.stringify(f.detail({ month: qs.get('month'), project: qs.get('project') })));
    } });
  dom.window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
  URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    L.enterLedgerMode(); await settle();
    const host = document.getElementById('ledger-mode-panel');
    host.querySelector('[data-ledger-month]').value = '2026-09'; host.querySelector('[data-ledger-month]').dispatchEvent(new dom.window.Event('change', { bubbles: true })); await settle();
    assert.match(host.querySelector('.lg-tour').textContent, /Your first statement · 1 of 3/);
    host.querySelector('[data-ledger-tour="next"]').click(); await settle(); assert.match(host.querySelector('.lg-tour').textContent, /2 of 3/);
    host.querySelector('[data-ledger-tour="skip"]').click(); await settle(); assert.equal(host.querySelector('.lg-tour'), null);
    assert.equal(dom.window.localStorage.getItem('orbit-ledger-tour-dismissed'), '1', 'the walkthrough is never shown again once dismissed');
    assert.equal(plain(host.querySelector('.lg-tab.on')), 'Statement');
    assert.equal(host.querySelector('.lg-tab .cnt'), null, 'usage-only unallocated records do not become an actual-expense badge');
    const row = host.querySelector('[data-ledger-row="USD|billed|app-a"]');
    row.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await settle();
    assert.equal(host.querySelector('[data-ledger-row="USD|billed|app-a"]').getAttribute('aria-expanded'), 'true');
    host.querySelector('[data-ledger-legend]').click(); await settle(); assert.ok(host.querySelector('.lg-legend-panel'));
    host.querySelector('[data-ledger-export]').click(); await settle();
    assert.ok(host.querySelector('dialog[data-ledger-dialog="export"]'));
    assert.match(host.querySelector('.lg-pre').textContent, /^month,app,vendor,description,amount,currency,amount_mark,app_mark,rule,final/);
    host.querySelector('[data-ledger-export-download]').click(); await settle();
    assert.deepEqual(downloads.sort(), ['ledger-2026-09-EUR.csv', 'ledger-2026-09-USD.csv'], 'one file per currency, never converted');
    host.querySelector('[data-ledger-view="Unallocated & rules"]').click(); await settle();
    const worker = [...host.querySelectorAll('[data-ledger-entry]')].find(n => n.textContent.includes('svc-worker-7f2a'));
    const choose = worker.querySelector('[data-ledger-suggest-other]'); choose.value = 'app-c'; choose.dispatchEvent(new dom.window.Event('change', { bubbles: true })); await settle();
    const panel = host.querySelector(`[data-ledger-entry="${worker.dataset.ledgerEntry}"] .lg-confirm`);
    assert.match(panel.textContent, /because you decided it — not Railway/);
    panel.querySelector('[data-ledger-allocate]').click(); await settle();
    assert.deepEqual(manage.at(-1), ['allocate', { entry_id: Number(worker.dataset.ledgerEntry), project: 'app-c', future: true }]);
    assert.equal(f.store.db.prepare('SELECT allocation_fidelity FROM ledger_allocations WHERE entry_id=?').get(Number(worker.dataset.ledgerEntry)).allocation_fidelity, 'rule');
    assert.equal(host.querySelector('.lg-tab .cnt'), null, 'assigning retained evidence does not create a financial badge');
    host.querySelector('[data-ledger-view="Fleet statement"]').click(); await settle();
    host.querySelector('[data-ledger-row="USD|billed|app-a"]').click(); await settle();
    host.querySelector('[data-ledger-open-project="app-a"]').click(); await settle();
    assert.equal(host.querySelector('h1').textContent, 'app-a · statement');
  } finally { L.exitLedgerMode(); Object.assign(globalThis, saved); [URL.createObjectURL, URL.revokeObjectURL] = objectUrls; dom.window.close(); }
});

test('styles: canonical tokens only, both themes, marks are shapes and never a hue', () => {
  const css = readFileSync(new URL('../src/modules/ledger-mode.css', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/modules/ledger-mode.js', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i); assert.doesNotMatch(js, /#[0-9a-f]{6}\b|rgba?\(/i);
  for (const token of ['--lg-bg:var(--parchment-background)', '--lg-red:var(--parchment-red)', '--lg-yellow:var(--parchment-yellow)', '--lg-shadowCard:var(--semantic-sb-shadow-card)']) assert.ok(css.includes(token), token);
  assert.match(css, /:root\.dark \.lg\{/);
  assert.match(css, /\.lg-fig\.est \.v\{text-decoration:underline dotted var\(--lg-est\)/);
  assert.doesNotMatch(css, /purple/, 'purple stays Benchmark\'s opinion colour');
  const glyphRules = css.split('\n').filter(l => /^\.g-(invoice|metered|estimated|expected|vendor)/.test(l));
  assert.ok(glyphRules.length >= 5 && glyphRules.every(l => !/--lg-(red|yellow|green|blue|orange)/.test(l)), 'mark glyphs inherit the neutral muted ink');
  assert.doesNotMatch(js, /vendor\s*===\s*'(vercel|railway|neon|github|stripe)'/, 'no vendor-specific branch in the renderer');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { getDatabase } from '../src/db-driver.js';
import { openLedger } from '../src/ledger/store.js';
import { METRIC_VERSION } from '../src/ledger/metrics.js';
import { toMinor, sumMoney } from '../src/ledger/money.js';
import { normalizeApiUsage, readApiUsageWindow } from '../src/ledger/adapters/api-usage.js';
import { normalizeImageStudio } from '../src/ledger/adapters/image-studio.js';
import { normalizePixelLab } from '../src/ledger/adapters/pixellab.js';
import { normalizeSivantsCredits } from '../src/ledger/adapters/sivants-credits.js';

const period = { period_start: '2026-01-01', period_end: '2026-02-01' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ledger-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  ledger.putSource({ id: 'vendor', vendor: 'vendor', vendor_account: 'a' });
  const entry = (overrides = {}) => ({ external_id: 'invoice', kind: 'charge', amount_minor: 10000,
    currency: 'USD', basis: 'billed', amount_fidelity: 'invoice', amount_field: 'total', finality: 'final',
    ...period, ...overrides });
  const load = (entries, sourceId = 'vendor') => ledger.importWindow({ sourceId, period: '2026-01',
    entries, complete: true, runId: 'fixture' });
  return { ledger, dir, entry, load };
}
function measuredRule(ledger, weights) {
  ledger.db.prepare("UPDATE ledger_sources SET vendor='vercel' WHERE id='vendor'").run();
  for(const [project,value] of Object.entries(weights))ledger.db.prepare(
    "INSERT OR REPLACE INTO ledger_metrics VALUES('vendor','vercel','hosting','requests',?,?,'2026-01-01','2026-02-01','2026-01',?,'complete')").run(METRIC_VERSION,project,value);
  ledger.putRule({id:'measured',vendor:'vercel',service:'hosting',basis:'metric',projects:Object.keys(weights),metric_name:'requests',metric_version:METRIC_VERSION,version:'1'});
}
const total = (ledger, currency = 'USD', basis = 'billed') =>
  sumMoney(ledger.statement({projection:'source'}).filter(r => r.currency === currency && r.basis === basis), currency);

test('contract: invoice allocations conserve once, deterministic residual and separate fidelity marks', t => {
  const { ledger, entry, load } = fixture(t);
  // 6001:4000 approximates 60/40 and exercises a one-minor-unit residual on 10000.
  measuredRule(ledger,{A:6001,B:4000});
  load([entry({service:'hosting'})]);
  const rows = ledger.statement({projection:'source'});
  assert.deepEqual(rows.map(r => r.amount_minor), [6000, 4000]);
  assert.equal(total(ledger), 10000);
  assert.notEqual(total(ledger), 20000, 'entries plus allocations is forbidden');
  assert.equal(rows.reduce((n, r) => n + r.estimated_amount_minor, 0), 0);
  assert.equal(rows.reduce((n, r) => n + r.estimated_attribution_minor, 0), 10000);
  const allocations = ledger.db.prepare('SELECT * FROM ledger_allocations ORDER BY id').all();
  assert.deepEqual(allocations.map(a => a.residual), [0, 1]);
  const before = allocations.map(a => [a.orbit_project, a.amount_minor, a.residual]);
  ledger.allocate(1,{id:'measured',basis:'metric',projects:['B','A']});
  assert.deepEqual(ledger.db.prepare('SELECT * FROM ledger_allocations ORDER BY id').all()
    .map(a => [a.orbit_project, a.amount_minor, a.residual]), before);
  assert.ok(ledger.reconcile().every(r => r.ok));
});

test('contract: prepaid purchases are spend; later use is effective only; overlap contributes once', t => {
  const { ledger } = fixture(t);
  for (const id of ['pixellab', 'image_studio', 'sivants_credits', 'api_usage'])
    ledger.putSource({ id, vendor: id, vendor_account: 'a' });
  const base = { id: 'buy', date: '2026-01-02', amount_usd: '100.00', project: 'A', ...period };
  const use = { ...base, id: 'job', type: 'usage', amount_usd: '2.00', event_id: 'job-shared' };
  const importRows = (sourceId, entries) => ledger.importWindow({ sourceId, entries, period: '2026-01', complete: true });
  importRows('pixellab', normalizePixelLab([{ ...base, type: 'purchase' }, use]));
  importRows('image_studio', normalizeImageStudio([{ ...use, billing_source: 'byok', cost_usd: '2.00' }]));
  importRows('api_usage', normalizeApiUsage([{ ...use, ts: Date.UTC(2026, 0, 2), provider: 'pixellab',
    billing_source: 'byok', cost_usd: '2.00' }], { rateVersion: 'test-v1' }));
  assert.equal(total(ledger), 10000);
  assert.equal(total(ledger, 'USD', 'effective'), 200);
  importRows('sivants_credits', normalizeSivantsCredits([
    { ...base, id: 'credit-buy', type: 'purchase', price_cents: 500, amount: 5000 },
    { ...use, id: 'credit-use', amount: -2000 },
  ]));
  assert.equal(total(ledger), 10500);
  assert.equal(total(ledger, 'USD', 'effective'), 200);
  assert.equal(ledger.db.prepare("SELECT orbit_project FROM ledger_allocations a JOIN ledger_entries e ON e.id=a.entry_id WHERE e.external_id='credit-buy'").get().orbit_project, 'Overhead');
  assert.throws(() => normalizeSivantsCredits([{ id: 'unknown', type: 'usage', date: '2026-01-01', amount: -100 }]), /monetary/);
});

test('contract: scope drift cannot cancel across accounts, currencies, periods or bases', t => {
  const { ledger, entry, load } = fixture(t);
  ledger.putSource({ id: 'other', vendor: 'vendor', vendor_account: 'b' });
  const allocation = { basis: 'assign', projects: ['A'] };
  load([entry({ allocation }), entry({ external_id: 'eur', currency: 'EUR', amount_minor: 3000 })]);
  load([entry({ allocation })], 'other');
  ledger.db.prepare('UPDATE ledger_allocations SET amount_minor=amount_minor+1000 WHERE entry_id=1').run();
  ledger.db.prepare('UPDATE ledger_allocations SET amount_minor=amount_minor-1000 WHERE entry_id=3').run();
  const failed = ledger.reconcile().filter(r => !r.ok);
  assert.equal(failed.length, 2);
  assert.deepEqual(failed.map(r => r.drift_minor).sort((a,b) => a-b), [-1000, 1000]);
  assert.ok(failed.every(r => r.currency === 'USD' && r.basis === 'billed' && r.period_start === period.period_start));
  assert.throws(() => ledger.reconcile({ scope: ['vendor', 'period_start'] }), /scope/);
  assert.throws(() => sumMoney(ledger.statement({projection:'source'})), /currenc/);
  assert.throws(() => ledger.rebuildRollups(), /reconcil/);
});

test('contract: revenue, refund against revenue, charge, credit and fee net signs', t => {
  const { ledger, entry, load } = fixture(t);
  load([entry({ external_id: 'sale', kind: 'revenue', amount_minor: 1000 }),
    entry({ external_id: 'refund', kind: 'refund', against_kind: 'revenue', amount_minor: -200 }),
    entry({ external_id: 'fee', kind: 'fee', amount_minor: 30 }),
    entry({ external_id: 'charge', amount_minor: 100 }),
    entry({ external_id: 'credit', kind: 'credit', against_kind: 'charge', amount_minor: -20 })]);
  assert.equal(ledger.statement({projection:'source'}).reduce((n, r) => n + r.net_minor, 0), 690);
  assert.throws(() => load([entry({ amount_minor: 1.1 })]), /integer/);
  assert.throws(() => load([entry({ kind: 'refund', amount_minor: 20 })]), /negative/);
  assert.throws(() => ledger.db.prepare('UPDATE ledger_entries SET amount_minor=1.25').run(), /CHECK/);
  assert.equal(toMinor('0.005', 'USD'), 1);
  assert.equal(toMinor('1.005', 'USD'), 101);
  assert.equal(toMinor('1.234', 'KWD'), 1234);
  assert.equal(toMinor('12', 'JPY'), 12);
  assert.throws(() => toMinor('1', 'ZZZ'), /currency/);
});

test('contract: same-count correction atomically replaces allocations and rollups, partial imports preserve snapshot', t => {
  const { ledger, entry, load } = fixture(t);
  const allocation = { basis: 'even', projects: ['A', 'B'] };
  load([entry({ allocation })]);
  load([entry({ amount_minor: 11001, allocation })]);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n, 1);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM ledger_allocations').get().n, 2);
  assert.equal(total(ledger), 11001);
  assert.equal(ledger.db.prepare('SELECT SUM(amount_minor) n FROM ledger_daily_rollup').get().n, 11001);
  const direct = ledger.statement({projection:'source'});
  assert.deepEqual(ledger.rollups(), direct);
  assert.throws(() => ledger.importWindow({ sourceId: 'vendor', period: '2026-01',
    entries: [entry({ amount_minor: 999 })], complete: false }), /complete/);
  assert.equal(total(ledger), 11001);
  assert.throws(() => load([entry({ amount_minor: 123 }), entry({ external_id: 'bad', amount_minor: 1.2 })]), /integer/);
  assert.equal(total(ledger), 11001, 'whole refresh rolls back');
  assert.equal(ledger.db.prepare('SELECT status FROM ledger_coverage').get().status, 'complete');
});

test('contract: monthly month-end catchup, cancellation, immutable recorded expectations and imported supersession', t => {
  const { ledger, entry, load } = fixture(t);
  ledger.setSubscription({ id: 'sub', vendor: 'vendor', vendor_account: 'a', amount_minor: 2000,
    currency: 'USD', start_date: '2026-01-31', cadence: 'monthly', project: 'Overhead' });
  assert.equal(ledger.materialise('sub', '2026-03-31').length, 3);
  assert.equal(ledger.materialise('sub', '2026-03-31').length, 0);
  const occurrences = ledger.db.prepare('SELECT * FROM ledger_subscription_occurrences ORDER BY period_start').all();
  assert.deepEqual(occurrences.map(r => r.period_start), ['2026-01-31', '2026-02-28', '2026-03-31']);
  assert.ok(ledger.statement({projection:'source'}).every(r => r.estimated_amount_minor === r.amount_minor && r.confirmed_minor === 0));
  ledger.setSubscription({ id: 'sub', amount_minor: 2500, cancelled_from: '2026-05-31' });
  assert.equal(ledger.materialise('sub', '2026-07-01').length, 1);
  assert.equal(ledger.db.prepare('SELECT amount_minor FROM ledger_entries WHERE id=?').get(occurrences[0].entry_id).amount_minor, 2000);
  load([entry({ amount_minor: 2100, period_start: '2026-01-31', period_end: '2026-02-28',bill_match:{subscription_id:'sub',period_start:'2026-01-31',period_end:'2026-02-28'} })]);
  assert.ok(ledger.db.prepare('SELECT superseded_by FROM ledger_subscription_occurrences WHERE period_start=?').get('2026-01-31').superseded_by);
  assert.equal(total(ledger), 8600);
});

test('contract: missing metric stays Unallocated with reason, vendor mapping and rule edits replace', t => {
  const { ledger, entry, load } = fixture(t);
  load([entry({ allocation: { basis: 'metric', metric_name: 'requests', metric_version: 'v1',
    complete: false, projects: [{ project: 'A', weight: 3 }] } })]);
  assert.equal(ledger.statement({projection:'source'})[0].orbit_project, 'Unallocated');
  assert.match(ledger.db.prepare('SELECT unallocated_reason FROM ledger_entries').get().unallocated_reason, /coverage/);
  ledger.allocate(1, { basis: 'assign', projects: ['A'] });
  assert.equal(total(ledger), 10000);
  ledger.allocate(1, null);
  assert.equal(ledger.statement({projection:'source'})[0].orbit_project, 'Unallocated');
  ledger.db.prepare("INSERT INTO ledger_project_map(vendor,vendor_resource_id,orbit_project,confidence) VALUES ('vendor','res','B','user')").run();
  load([entry({ vendor_resource_id: 'res' })]);
  assert.equal(ledger.statement({projection:'source'})[0].estimated_attribution_minor, 0);
  assert.equal(ledger.db.prepare('SELECT allocation_fidelity FROM ledger_allocations').get().allocation_fidelity, 'vendor');
});

test('schema: idempotent separate migration, integer columns and credential references only', t => {
  const { ledger, dir } = fixture(t);
  const schema = () => ledger.db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all();
  const before = schema();
  const again = openLedger(join(dir, 'ledger.db'));
  again.close();
  assert.deepEqual(schema(), before);
  assert.equal(ledger.db.pragma('user_version', { simple: true }), 6);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM ledger_migrations').get().n, 6);
  assert.ok(schema().filter(r => r.sql).every(r => !/\bREAL\b/.test(r.sql)));
  assert.throws(() => ledger.putSource({ id: 'bad', vendor: 'v', vendor_account: 'a', credential_ref: 'sk-live-secret' }), /reference/);
  assert.throws(() => ledger.putSource({ id: 'bad', vendor: 'v', vendor_account: 'a', secret: 'hidden' }), /field/);
  ledger.putSource({ id: 'ref', vendor: 'v', vendor_account: 'a', credential_ref: { vault_key: 'team-key', scope: 'billing:read',account_id:'a' } });
});

test('adapter: api_usage hand total survives archive and rollup without queue schema changes', t => {
  const { dir } = fixture(t);
  const path = join(dir, 'queue.db');
  const db = getDatabase(path, { queueHistory: false });
  db.exec(`CREATE TABLE prompts(id INTEGER PRIMARY KEY); CREATE TABLE api_usage(id INTEGER PRIMARY KEY, ts INTEGER,
    provider TEXT, model TEXT, project TEXT, billing_source TEXT, usage_source TEXT, cost_usd REAL, imputed_usd REAL);
    CREATE TABLE api_usage_daily_rollup(day TEXT, cost_usd REAL, imputed_usd REAL);`);
  const start = Date.UTC(2026, 0, 1), end = Date.UTC(2026, 1, 1);
  const insert = db.prepare('INSERT INTO api_usage VALUES (?,?,?,?,?,?,?,?,?)');
  insert.run(1, start, 'openai', 'm', 'A', 'byok', 'capture', 1.25, 2);
  insert.run(2, start, 'openai', 'm', 'A', 'sivants', 'proxy', 0, 3.15);
  insert.run(3, start, 'openai', 'm', 'B', 'byok', 'sdk', null, 0.55);
  const hash = () => createHash('sha256').update(JSON.stringify(db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all())).digest('hex');
  const beforeHash = hash();
  const firstOpen = openLedger(join(dir, 'independent-ledger.db')); firstOpen.close();
  const secondOpen = openLedger(join(dir, 'independent-ledger.db')); secondOpen.close();
  assert.equal(hash(), beforeHash, 'Ledger migration never changes queue.db schema');
  const options = { start, end, rateVersion: 'test-rate-v1' };
  const before = readApiUsageWindow(path, options);
  assert.equal(sumMoney(before.filter(e => e.basis === 'billed'), 'USD'), 180);
  assert.equal(sumMoney(before.filter(e => e.basis === 'effective'), 'USD'), 315);
  const history = getDatabase(join(dir, 'queue-history.db'), { queueHistory: false });
  history.exec(db.prepare("SELECT sql FROM sqlite_schema WHERE name='api_usage'").get().sql);
  const copy = history.prepare('INSERT INTO api_usage VALUES (?,?,?,?,?,?,?,?,?)');
  for (const r of db.prepare('SELECT * FROM api_usage').all()) copy.run(...Object.values(r));
  // Copy-before-delete interruption: hot rows win, even with rollups already present.
  db.prepare('INSERT INTO api_usage_daily_rollup VALUES (?,?,?)').run('2026-01-01', 1.25, 5.7);
  assert.deepEqual(readApiUsageWindow(path, options), before);
  db.prepare('DELETE FROM api_usage').run();
  assert.deepEqual(readApiUsageWindow(path, options), before);
  assert.equal(hash(), beforeHash);
  history.close(); db.close();
});

test('rules: creating, editing and deleting a rule replaces its allocation set and rollup', t => {
  const { ledger, entry, load } = fixture(t);
  load([entry()]);
  const rule = { id: 'r', vendor: 'vendor', basis: 'even', projects: ['A','B'], version: '1' };
  ledger.putRule(rule);
  assert.deepEqual(ledger.statement({projection:'source'}).map(r => r.amount_minor), [5000,5000]);
  ledger.putRule({ ...rule, basis: 'assign', projects: ['C'], version: '2' });
  assert.equal(ledger.statement({projection:'source'})[0].orbit_project, 'C');
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM ledger_allocations').get().n, 1);
  ledger.deleteRule('r');
  assert.equal(ledger.statement({projection:'source'})[0].orbit_project, 'Unallocated');
  assert.deepEqual(ledger.rollups(), ledger.statement({projection:'source'}));
});

test('adapters: exact 60/40, provider charges win covered duplicates, shared credit transaction ids deduplicate', t => {
  const { ledger, entry, load } = fixture(t);
  measuredRule(ledger,{A:60,B:40});
  load([entry({service:'hosting'})]);
  assert.deepEqual(ledger.statement({projection:'source'}).map(r => r.amount_minor), [6000,4000]);
  for (const id of ['api_usage','image_studio','sivants_credits']) ledger.putSource({ id, vendor: id, vendor_account: 'a' });
  const put = (sourceId, entries) => ledger.importWindow({ sourceId, period: '2026-01', entries, complete: true });
  const usage = { id: 'api', event_id: 'shared-api', ts: Date.UTC(2026,0,1), cost_usd: '1.00', billing_source: 'byok' };
  put('api_usage',normalizeApiUsage([usage],{ rateVersion: 'v1' }));
  put('image_studio',normalizeImageStudio([{ ...usage, id: 'covered', billing_source: 'sivants', raw_cost_usd: '1.00' }]));
  assert.equal(total(ledger), 10100);
  assert.equal(total(ledger,'USD','effective'), 0);
  const debit = { id: 'credit-uuid', type: 'usage', date: '2026-01-02', raw_cost_usd: '2.00', project: 'A' };
  put('image_studio',normalizeImageStudio([debit]));
  put('sivants_credits',normalizeSivantsCredits([debit]));
  assert.equal(total(ledger,'USD','effective'), 200);
  assert.throws(() => normalizeSivantsCredits([{ ...debit, type: 'purchase', raw_cost_usd: '0', amount: 5000 }]), /monetary/);
  assert.equal(normalizePixelLab([{ id: 'fund', type: 'funding', date: '2026-01-01', amount: '4.20' }])[0].amount_minor, 420);
});

test('metrics: zero denominator, missing project and missing version never force attribution', t => {
  const { ledger, entry, load } = fixture(t);
  load([entry()]);
  for (const spec of [
    { complete: true, metric_name: 'requests', metric_version: '1', projects: [{ project: 'A', weight: 0 }] },
    { complete: true, metric_name: 'requests', projects: [{ project: 'A', weight: 1 }] },
    { complete: true, metric_name: 'requests', metric_version: '1', projects: [{ project: 'A', weight: 1 }, { project: 'B' }] },
  ]) {
    ledger.allocate(1,{ ...spec, basis: 'metric' });
    assert.equal(ledger.statement({projection:'source'})[0].unallocated_minor, 10000);
    assert.ok(ledger.reconcile().every(r => r.ok));
  }
});

test('overlap: order-independent winners, currency/account isolation and reactivation after source correction', t => {
  const { ledger, entry } = fixture(t);
  for (const [id, account] of [['low','a'],['high','a'],['other','b']])
    ledger.putSource({ id, vendor: 'vendor', vendor_account: account });
  const put = (sourceId, entries) => ledger.importWindow({ sourceId, period: '2026-01', entries, complete: true });
  const shared = entry({ event_id: 'shared', overlap_rank: 1 });
  put('low',[shared]);
  put('high',[{ ...shared, amount_minor: 20000, overlap_rank: 2 },
    { ...shared, external_id: 'eur', currency: 'EUR', amount_minor: 25000, overlap_rank: 2 }]);
  put('other',[shared]);
  assert.equal(total(ledger), 30000);
  assert.equal(total(ledger, 'EUR'), 25000);
  put('low',[shared]);
  assert.equal(total(ledger), 30000, 'later import cannot steal priority');
  put('high',[]);
  assert.equal(total(ledger), 20000);
  assert.ok(ledger.reconcile().every(r => r.ok));
});

test('subscription: daily and yearly offline catch-up, cancellation before first renewal, edits leave recorded periods', t => {
  const { ledger } = fixture(t);
  const base = { vendor: 'vendor', vendor_account: 'a', amount_minor: 100, currency: 'USD', start_date: '2024-02-29', cadence: 'yearly' };
  ledger.setSubscription({ ...base, id: 'year' });
  ledger.materialise('year','2028-02-29');
  assert.deepEqual(ledger.db.prepare("SELECT period_start FROM ledger_subscription_occurrences WHERE subscription_id='year' ORDER BY period_start").all().map(r => r.period_start),
    ['2024-02-29','2025-02-28','2026-02-28','2027-02-28','2028-02-29']);
  ledger.setSubscription({ ...base, id: 'day', start_date: '2026-01-01', cadence: 'daily' });
  assert.equal(ledger.materialise('day','2026-01-04').length, 4);
  ledger.setSubscription({ id: 'day', amount_minor: 500 });
  assert.equal(ledger.materialise('day','2026-01-05').length, 1);
  assert.deepEqual(ledger.db.prepare("SELECT amount_minor FROM ledger_entries WHERE external_id LIKE 'day:%' ORDER BY external_id").all().map(r => r.amount_minor),[100,100,100,100,500]);
  ledger.setSubscription({ ...base, id: 'cancel', start_date: '2026-01-01', cancelled_from: '2026-01-01' });
  assert.equal(ledger.materialise('cancel','2026-12-31').length, 0);
  assert.throws(() => ledger.setSubscription({ id: 'day', start_date: '2026-02-01' }), /anchor/);
});

test('reconciliation: opposite errors in one scope still fail rather than hiding entry violations', t => {
  const { ledger, entry, load } = fixture(t);
  load([entry({ allocation: { basis: 'assign', projects: ['A'] } }),
    entry({ external_id: 'second', allocation: { basis: 'assign', projects: ['B'] } })]);
  ledger.db.prepare('UPDATE ledger_allocations SET amount_minor=amount_minor+CASE entry_id WHEN 1 THEN 100 ELSE -100 END').run();
  const result = ledger.reconcile();
  assert.equal(result[0].drift_minor, 0);
  assert.equal(result[0].ok, false);
  assert.throws(() => ledger.rebuildRollups(), /reconcil/);
});

test('boundaries: unsafe totals, mixed bases, unknown fidelity and false confirmation fail', t => {
  const { ledger, entry, load } = fixture(t);
  assert.throws(() => sumMoney([{ amount_minor: 1, currency: 'USD', basis: 'billed' },
    { amount_minor: 1, currency: 'USD', basis: 'effective' }]), /bases/);
  assert.throws(() => toMinor('99999999999999999999999','USD'), /integer/);
  assert.throws(() => load([entry({ amount_minor: Number.MAX_SAFE_INTEGER+1 })]), /integer/);
  assert.throws(() => load([entry({ amount_fidelity: 'confirmed' })]), /CHECK/);
  assert.throws(() => load([entry({ amount_fidelity: 'metered', rate_version: null })]), /CHECK/);
  assert.throws(() => load([entry({ amount_fidelity: 'expected', finality: 'final' })]), /Expected/);
  load([entry({ finality: 'provisional' })]);
  assert.equal(ledger.statement({projection:'source'})[0].confirmed_minor, 0);
});

test('raw: only declared normalized fields persist and evidence expires without deleting money', t => {
  const { ledger, entry, load } = fixture(t);
  load([entry({ raw: { authorization: 'do-not-persist', irrelevant: 'private' } })]);
  const raw = ledger.db.prepare('SELECT payload FROM ledger_raw').get().payload;
  assert.ok(!raw.includes('do-not-persist') && !raw.includes('private'));
  ledger.pruneRaw('9999-01-01');
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM ledger_raw').get().n, 0);
  assert.equal(total(ledger), 10000);
});

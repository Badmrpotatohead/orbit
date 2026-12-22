import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import * as reference from '../src/reference-delta.js';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const fixture = process.env.ORBIT_REFERENCE_BENCH_DIR || mkdtempSync(join(scratch, 'reference-history-8223-'));
mkdirSync(fixture, { recursive: true });
process.env.ORBIT_CONFIG_DIR = fixture;
const queue = await import('../src/queue.js');
const { getDatabase } = await import('../src/db-driver.js');
const queueHistory = await import('../src/queue-history.js');
await queue.initQueue();
const db = queue.getDb();
const project = 'reference-history-8223';
if (!db.prepare('SELECT 1 FROM main.prompts WHERE project = ?').get(project)) {
  const insert = db.prepare(`INSERT INTO prompts (project, content, prompt_number, status, completed_at)
    VALUES (?, 'fixture', ?, 'completed', '2026-01-01 00:00:00')`);
  db.transaction(() => {
    for (let i = 1; i <= 200; i++) insert.run(project, String(i));
    for (let i = 1; i <= 10000; i++) insert.run('other-project', String(i));
  })();
  db.exec(`INSERT INTO prompts_archive SELECT * FROM main.prompts WHERE id % 3 != 1;
    DELETE FROM prompts WHERE id % 3 != 1`);
  const history = getDatabase(join(fixture, 'queue-history.db'), { queueHistory: false });
  try {
    history.prepare('ATTACH DATABASE ? AS hot').run(db.name);
    history.exec(`INSERT INTO prompts_archive SELECT * FROM hot.prompts_archive WHERE id % 3 = 0`);
  } finally { history.close(); }
  db.exec('DELETE FROM prompts_archive WHERE id % 3 = 0');
}
const ledger = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String(i + 1), {
  outcome: 'classifier_rejected', terminal: true, policyVersion: 0,
}]));
const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
// Execute the real scan and outcome classification without a server, Git
// subprocesses or production writes. Only the outer dependencies are mocked.
function scanHarness(retryLedger = ledger, scanSource = source, readers = queue) {
  const counts = { projection: 0, single: 0, batch: 0, byId: 0, prepares: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = sql => { counts.prepares++; return prepare(sql); };
  const lastFired = new Map();
  let selected;
  let continuationStart = 0;
  let continuationHoldMs = 0;
  const dependencies = {
    config: { projects: { [project]: { path: fixture } }, settings: {} },
    isBuildOnlyProject: () => false, isPaidLlmVerificationDisabled: () => false,
    _referenceDeltaLastScannedPromptNumber: () => null,
    _referenceDeltaOutcomeLedger: () => retryLedger,
    _referenceDeltaLastFired: lastFired,
    getProjectionPromptRows: () => { counts.projection++; return []; },
    queueGetRowByProjectNumber: (...args) => { counts.single++; return readers.getPromptRowByProjectNumber(...args); },
    queueGetPromptRowsByProjectNumbers: (...args) => { counts.batch++; return readers.getPromptRowsByProjectNumbers(...args); },
    queueGetById: (...args) => { counts.byId++; return queue.getById(...args); },
    ...reference,
    getDb: () => db,
    _deriveRunTruth: async (_db, rows) => {
      const truth = rows.map((row, i) => ({ integrated: i % 2 ? 'yes' : 'no', commit: 'fixture-commit' }));
      queueMicrotask(() => { continuationStart = performance.now(); });
      return truth;
    },
    observeSelection: selection => { selected = selection; },
    referenceDeltaOutcome: fields => reference.referenceDeltaOutcome({ ...fields, at: 'fixture' }),
    _referenceCurationIntake: (_project, intake) => { selected.intake = intake; },
    _persistReferenceDeltaOutcomes: (_project, outcomes) => {
      selected.outcomes = outcomes;
      continuationHoldMs = performance.now() - continuationStart;
    },
    log: message => { throw new Error(message); },
  };
  const scanBody = scanSource.slice(
    scanSource.indexOf('  async function _executeReferenceDeltaScan('),
    scanSource.indexOf('  async function _runReferenceDeltaScan('))
    .replace('      const outcomes = {};', '      observeSelection({ allRows, sourceRows, scanRows });\n      const outcomes = {};');
  const execute = new Function(...Object.keys(dependencies), `${scanBody}
    return _executeReferenceDeltaScan;`)(...Object.values(dependencies));
  const scan = (...args) => {
    selected = undefined;
    continuationHoldMs = 0;
    return execute(...args).then(() => selected);
  };
  return { scan, counts, lastFired, continuationHold: () => continuationHoldMs,
    restore: () => { db.prepare = prepare; } };
}

async function measure(harness, phase) {
  try {
    let start = performance.now();
    const pending = harness.scan(project, '200');
    const holdMs = performance.now() - start;
    const result = await pending;
    const elapsedMs = performance.now() - start;
    assert.equal(result.allRows.length, 200);
    assert.equal(result.scanRows.length, 200);
    console.log(JSON.stringify({ phase,
      scan: { elapsedMs, longestMainThreadHoldMs: Math.max(holdMs, harness.continuationHold()), ...harness.counts } }));
    for (const key of Object.keys(harness.counts)) harness.counts[key] = 0;
    start = performance.now();
    const throttled = harness.scan(project, '200');
    const throttledHoldMs = performance.now() - start;
    assert.equal(await throttled, undefined);
    console.log(JSON.stringify({ phase, throttled: { elapsedMs: performance.now() - start,
      longestMainThreadHoldMs: throttledHoldMs, ...harness.counts } }));
    if (phase === 'after') {
      assert.deepEqual(harness.counts, { projection: 0, single: 0, batch: 0, byId: 0, prepares: 0 });
    }
    return result;
  } finally { harness.restore(); }
}

test('200-entry scan and throttled scan measurements on the same fixture snapshot', async () => {
  // Optional historical sources let an operator compare both implementations
  // against this exact open database, without reinitialization between samples.
  const baselineDir = process.env.ORBIT_REFERENCE_BASELINE_SOURCE_DIR;
  let before;
  if (baselineDir) {
    const oldQueue = readFileSync(join(baselineDir, 'queue.js'), 'utf8');
    const single = oldQueue.slice(oldQueue.indexOf('export function getPromptRowByProjectNumber('),
      oldQueue.indexOf('// Batched project + prompt-number lookup'));
    const batch = oldQueue.slice(oldQueue.indexOf('export function getPromptRowsByProjectNumbers('),
      oldQueue.indexOf('// Completion rendering needs both'));
    const readers = new Function('getDb', '_promptHistoryColumnList', '_promptNumberKey',
      `${single.replace('export ', '')}\n${batch.replace('export ', '')}
       return { getPromptRowByProjectNumber, getPromptRowsByProjectNumbers };`)(
      () => db, connection => queueHistory.getQueueReadSchema(connection, { requireArchive: true }).columns,
      value => String(value || '').trim().toLowerCase());
    before = await measure(scanHarness(ledger, readFileSync(join(baselineDir, 'server.js'), 'utf8'), readers), 'before');
  }
  const after = await measure(scanHarness(), 'after');
  if (before) assert.deepEqual(after, before, 'identical selected rows, outcomes and intake on the exact same open database');
});

test('batched retry rows equal individual reads in ledger order; backfill and force bypass throttle', async () => {
  const expected = Object.keys(ledger).map(number => queue.getPromptRowByProjectNumber(project, number));
  for (const options of [{}, { backfill: true, fromPromptNumber: 1 }, { force: true }]) {
    const harness = scanHarness();
    try {
      if (options.backfill || options.force) harness.lastFired.set(project, Number.MAX_SAFE_INTEGER);
      const result = await harness.scan(project, '200', options);
      assert.deepEqual(result.allRows, expected);
      assert.deepEqual(result.scanRows, reference.referenceDeltaRowsNeedingScan(result.sourceRows, ledger,
        reference.REFERENCE_DELTA_POLICY_VERSION));
      assert.equal(harness.counts.batch, 1);
      assert.equal(harness.counts.single, 0);
    } finally { harness.restore(); }
  }
});

test('row identities, duplicate labels, suffixes, missing and foreign rows keep retry semantics', async () => {
  db.prepare(`INSERT INTO prompts_archive SELECT * FROM main.prompts WHERE project = ? AND prompt_number = '1'`).run(project);
  db.prepare("DELETE FROM prompts WHERE project = ? AND prompt_number = '1'").run(project);
  const insert = db.prepare(`INSERT INTO prompts (project, content, prompt_number, status)
    VALUES (?, 'newest fixture', ?, 'completed')`);
  insert.run(project, '1');
  insert.run(project, '99A');
  const hot = queue.getPromptRowByProjectNumber(project, '1');
  const suffix = queue.getPromptRowByProjectNumber(project, '99a');
  const foreign = queue.getPromptRowByProjectNumber('other-project', '1');
  const outcome = { outcome: 'classifier_rejected', terminal: true, policyVersion: 0 };
  const mixed = { 'prompt:2': outcome, '1': outcome, alias: { ...outcome, promptNumber: ' 2 ' },
    [`row:${hot.id}`]: outcome, [`row:${foreign.id}`]: outcome, 'prompt:missing': outcome,
    'prompt:99a': outcome, ignored: outcome };
  const harness = scanHarness(mixed);
  try {
    const result = await harness.scan(project, '200');
    assert.deepEqual(result.allRows.map(row => row.id), [hot.id, queue.getPromptRowByProjectNumber(project, '2').id, suffix.id]);
    assert.equal(harness.counts.batch, 1);
    assert.equal(harness.counts.byId, 2);
  } finally { harness.restore(); }
});

test('point and batch statements are reused and replaced after column migration', () => {
  const prepare = db.prepare.bind(db);
  let prepares = 0;
  db.prepare = sql => { prepares++; return prepare(sql); };
  try {
    queue.getPromptRowByProjectNumber(project, '1');
    queue.getPromptRowsByProjectNumbers(project, ['1', '2', '3']);
    prepares = 0;
    for (let i = 0; i < 10; i++) {
      assert.equal(queue.getPromptRowByProjectNumber(project, '1').prompt_number, '1');
      assert.equal(queue.getPromptRowsByProjectNumbers(project, ['1', '2', '3']).length, 3);
    }
    assert.equal(prepares, 0);
    const columns = db.prepare('SELECT * FROM main.prompts LIMIT 0').columns();
    const column = `reference_migration_value_${columns.length}`;
    db.exec(`ALTER TABLE prompts ADD COLUMN ${column} TEXT`);
    queue.ensurePromptArchiveSchema(db);
    prepares = 0;
    assert.ok(column in queue.getPromptRowByProjectNumber(project, '1'));
    assert.ok(queue.getPromptRowsByProjectNumbers(project, ['1', '2', '3']).every(row => column in row));
    assert.equal(prepares, 2);
  } finally { db.prepare = prepare; }
});

test.after(() => {
  db.close();
  if (!process.env.ORBIT_REFERENCE_BENCH_DIR) {
    try { rmSync(fixture, { recursive: true, force: true }); } catch { /* backup worker may hold fixture */ }
  }
});

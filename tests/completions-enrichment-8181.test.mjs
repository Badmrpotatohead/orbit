import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import { enrichmentHarness } from './helpers/completions-enrichment-harness.mjs';
import { createCompletionsEnrichment } from '../src/completions-enrichment.js';
import { completionListEntry } from '../src/completion-list-response.js';
import { setHeavyOp, clearHeavyOp, getCurrentHeavyOp } from '../src/heavy-op-breadcrumb.js';

const current = readFileSync('src/server.js', 'utf8');
// Compare against the actual pre-change functions, not a second implementation.
const baseline = readFileSync('tests/fixtures/completions-enrichment-baseline-8181.txt', 'utf8');
const queueSource = readFileSync('src/queue.js', 'utf8');

function fixture(count = 5) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT,
    status TEXT, verdict TEXT, verdict_source TEXT, content TEXT, content_revision INTEGER,
    updated_at TEXT, report_status TEXT, report_summary TEXT, report_seen_at TEXT,
    terminal_reason TEXT, commit_verified_hash TEXT, integration_content_state TEXT);
    CREATE TABLE prompts_archive AS SELECT * FROM prompts;
    CREATE TABLE semantic_diff_results (id, prompt_number, queue_row_id, outcome, finding_count, severity, summary, created_at);`);
  const insert = db.prepare('INSERT INTO prompts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const entries = [];
  for (let i=1; i<=count; i++) {
    const kind = (i-1)%5;
    const status = ['completed','failed','partial','completed','completed'][kind];
    const reason = kind === 3 ? { state: 'ALREADY_DONE', headline: 'Already done', noCommit: true, evidence: { authoritativeNoChange: { authoritative: true, version: 1, integration: { mode: 'explicit-none' } } } }
      : { state: ['SHIPPED','FAILED','WORK_NOT_COMMITTED','ALREADY_DONE','SHIPPED'][kind], headline: `Result ${i}`, evidence: { exitCode: kind === 1 ? 1 : 0 } };
    const summary = kind === 4 ? 'Implement feature X and fix bug Y.' : `Report ${i}`;
    insert.run(i,'orbit',String(i),status,['shipped','failed','partial','shipped','shipped'][kind],kind === 3 ? 'manual' : 'agent_report',`[Orbit] Prompt #${i} — fixture\n${'bounded evidence '.repeat(100)}`,1,'revision-a',status,summary,'seen',JSON.stringify(reason),null,null);
    entries.push({ number: String(i), queueRowId: i, source: 'queue', status, description: `Fixture ${i}`, notes: summary, commit: null });
  }
  let queries = 0;
  const sqlContext = vm.createContext({
    getDb: () => db, _promptNumberKey: v => String(v || '').trim().toLowerCase(),
    _promptHistoryColumnList: d => d.prepare('PRAGMA table_info(prompts)').all().map(r => `"${r.name}"`).join(','),
  });
  const start = queueSource.indexOf('export function getCompletionCardRows(');
  vm.runInContext(queueSource.slice(start, queueSource.indexOf('\n}',start)+2).replace('export ',''), sqlContext);
  const results = new Map();
  const reachable = new Set();
  const overrides = {
    _reachableFromHeadSet: async () => reachable,
    getDb: () => db, presenceChecksPath: '.orbit/tmp/no-presence', logsDir: '.orbit/tmp', resolve, relative, isAbsolute,
    buildPromptLogAvailabilityIndex: async () => ({ absolutePaths: new Set(), byPromptProject: new Map() }),
    queueGetRowByProjectNumber: (_slug, number) => db.prepare('SELECT * FROM prompts WHERE prompt_number=? ORDER BY id DESC LIMIT 1').get(String(number)) || db.prepare('SELECT * FROM prompts_archive WHERE prompt_number=? ORDER BY id DESC LIMIT 1').get(String(number)),
    queueGetById: id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id) || db.prepare('SELECT * FROM prompts_archive WHERE id=?').get(id),
    queueGetTerminalReason: id => JSON.parse(db.prepare('SELECT terminal_reason FROM prompts WHERE id=?').get(id)?.terminal_reason || 'null'),
    fs: { readFile: async path => { const id = Number(String(path).match(/(\d+)\.result\.json$/)?.[1]); if (!results.has(id)) throw new Error('absent'); return JSON.stringify(results.get(id)); } },
  };
  const old = enrichmentHarness(overrides, baseline), next = enrichmentHarness(overrides, current);
  let measurement, computations = 0;
  const enrich = createCompletionsEnrichment({ maxEntries: 500,
    getRows: (slug, page) => { queries++; return sqlContext.getCompletionCardRows(slug, page); },
    reasons: (...args) => { computations++; return next._attachTerminalReasons(...args); }, evidence: next._attachTerminalCardEvidence,
    availability: next._attachCompletionAgentLogAvailability, checks: next._attachCompletionChecks,
    fileSignature: async (_slug,id) => JSON.stringify(results.get(id) || null),
    setHeavyOp: label => { assert.equal(label,'completions-enrichment:orbit'); return setHeavyOp(label); }, clearHeavyOp,
    onMeasurement: m => { measurement = m; },
  });
  const reachability = { set: reachable, reachable: hash => reachable.has(hash) };
  async function original(page) {
    const copy = structuredClone(page);
    for (const step of ['_attachCompletionAgentLogAvailability','_attachTerminalReasons','_attachTerminalCardEvidence','_attachCompletionChecks']) await old[step]('orbit',copy);
    return copy;
  }
  return { db, entries, results, reachable, original, run: page => enrich('orbit',structuredClone(page),reachability), measurement: () => measurement, queries: () => queries, computations: () => computations };
}

test('all fields and list bytes match original completed, failed, partial, already-done and template cards', async () => {
  const f = fixture();
  try {
    const expected = await f.original(f.entries);
    assert.equal(expected[3].finalState,'ALREADY_DONE');
    assert.equal(expected[4].reportIntegrity.templateResidue,true);
    for (let request=0; request<3; request++) {
      const actual = await f.run(f.entries);
      assert.equal(JSON.stringify(actual),JSON.stringify(expected));
      assert.equal(JSON.stringify(actual.map(completionListEntry)),JSON.stringify(expected.map(completionListEntry)));
    }
    assert.equal(f.measurement().hits,5);
    assert.equal(f.queries(),3);
    assert.equal(getCurrentHeavyOp(),null);
  } finally { f.db.close(); }
});

test('concurrent phone and dashboard requests share each card computation', async () => {
  const f=fixture();
  try {
    const [phone,desktop]=await Promise.all([f.run(f.entries),f.run(f.entries)]);
    assert.equal(JSON.stringify(phone),JSON.stringify(desktop));
    assert.equal(f.computations(),5);
  } finally { f.db.close(); }
});

test('verdict, report, attribution, result-file and same-updated_at corrections refresh only the changed card', async () => {
  const f = fixture();
  try {
    await f.run(f.entries);
    for (const change of [
      () => f.db.prepare("UPDATE prompts SET verdict='failed', status='failed', terminal_reason=? WHERE id=1").run(JSON.stringify({state:'FAILED',headline:'Corrected verdict'})),
      () => f.db.prepare("UPDATE prompts SET report_summary='Corrected report' WHERE id=1").run(),
      () => { f.entries[0].commit = 'abc1234567890'; },
      () => f.results.set(1,{completionReport:{status:'Partial',summary:'Corrected result report'}}),
    ]) {
      change();
      assert.equal(JSON.stringify(await f.run(f.entries)),JSON.stringify(await f.original(f.entries)));
      assert.equal(f.measurement().hits,4);
    }
  } finally { f.db.close(); }
});

test('archive lookup, duplicate number, exact attribution id and remote log semantics match original', async () => {
  const f = fixture();
  try {
    f.db.exec('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id=2; DELETE FROM prompts WHERE id=2');
    f.db.exec("INSERT INTO prompts SELECT 99,project,prompt_number,status,verdict,verdict_source,content,content_revision,updated_at,report_status,'New numbered row',report_seen_at,terminal_reason,commit_verified_hash,integration_content_state FROM prompts WHERE id=1");
    f.entries[2].source='completion-log'; f.entries[2].ranOnAnotherNode=true;
    assert.equal(JSON.stringify(await f.run(f.entries)),JSON.stringify(await f.original(f.entries)));
  } finally { f.db.close(); }
});

test('new commit reachability refreshes a cached terminal reason', async () => {
  const f=fixture();
  try {
    f.entries[1].commit='abc1234567890';
    await f.run(f.entries);
    f.reachable.add(f.entries[1].commit);
    const actual=await f.run(f.entries);
    assert.equal(JSON.stringify(actual),JSON.stringify(await f.original(f.entries)));
    assert.equal(actual[1].terminalReason.state,'SHIPPED');
    assert.equal(f.measurement().hits,4);
  } finally { f.db.close(); }
});

test('500-entry cold and cached requests yield and stay under the required 50 ms synchronous hold', async () => {
  const f=fixture(500);
  try {
    let turns=0;
    let alive=true;
    const heartbeat=()=>{if(alive){turns++;setImmediate(heartbeat);}};
    setImmediate(heartbeat);
    for(let i=0;i<3;i++) {
      const result=await f.run(f.entries);
      assert.equal(result.length,500);
      const measurement=f.measurement();
      console.log(JSON.stringify({request:i,...measurement}));
      assert.ok(measurement.maxHoldMs<50,`hold ${measurement.maxHoldMs} ms`);
      if(i>0) assert.equal(measurement.hits,500);
    }
    alive=false;
    assert.ok(turns>=500,'other event-loop work ran throughout enrichment');
  } finally { f.db.close(); }
});

import test from 'node:test';
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { createCompletionsEnrichment } from '../src/completions-enrichment.js';
import { setHeavyOp, clearHeavyOp } from '../src/heavy-op-breadcrumb.js';
import { homedir } from 'node:os';
import { enrichmentHarness } from './helpers/completions-enrichment-harness.mjs';
import { toViewEntry } from '../src/completion-projection.js';
import { buildPromptLogAvailabilityIndex, readPromptLogByNumber } from '../src/prompt-log.js';
import { logsDir, presenceChecksPath } from '../src/paths.js';

test('read-only baseline enrichment measurement on Orbit snapshot', { skip: process.env.ORBIT_MEASURE_COMPLETIONS !== '1' }, async () => {
  const db = new Database(join(homedir(), '.orbit', 'queue.db'), { readonly: true });
  const payload = JSON.parse(readFileSync(join(homedir(), '.orbit', 'completion-projection', 'orbit.json')));
  const source = readFileSync('tests/fixtures/completions-enrichment-baseline-8181.txt', 'utf8');
  mkdirSync('.orbit/tmp', { recursive: true });
  const columns = () => db.prepare('PRAGMA table_info(prompts)').all().map(r => `"${r.name}"`).join(',');
  const getNumber = (slug, number) => {
    // Match the current helper's per-call schema enumeration (no DDL in this probe).
    const cols = columns();
    db.prepare('PRAGMA table_info(prompts_archive)').all();
    return db.prepare(`SELECT * FROM (SELECT ${cols} FROM prompts UNION ALL SELECT ${cols} FROM prompts_archive) history WHERE project=? AND lower(prompt_number)=? ORDER BY id DESC LIMIT 1`).get(slug, String(number).trim().toLowerCase());
  };
  const getId = id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id) || db.prepare('SELECT * FROM prompts_archive WHERE id=?').get(id);
  const projectRoot = JSON.parse(readFileSync(join(homedir(), '.orbit', 'config.json'))).projects.orbit.path;
  const context = enrichmentHarness({
    config: { projects: { orbit: { path: projectRoot } } },
    getDb: () => db, presenceChecksPath, logsDir, resolve, relative, isAbsolute,
    buildPromptLogAvailabilityIndex, readPromptLogByNumber,
    queueGetRowByProjectNumber: getNumber, queueGetById: getId,
    queueGetTerminalReason: id => { try { return JSON.parse(db.prepare('SELECT terminal_reason FROM prompts WHERE id=?').get(id)?.terminal_reason || 'null'); } catch { return null; } },
    _reachableFromHeadSet: async () => new Set(payload.commits.map(c => c.hash)),
  }, source);
  const results = [];
  for (const count of [100, 500]) {
    for (let run = 0; run < 5; run++) {
      const entries = payload.entries.slice(0, count).map(toViewEntry);
      const sample = { count, entryCount: entries.length, steps: {}, operations: {}, slowest: [] };
      const originals = new Map();
      for (const name of ['queueGetById','queueGetTerminalReason','completionReportIntegrity','resolveDisplayedOutcome','resolveVerdict','resolveTerminalCardEvidence','sanitizeTerminalReasonForCard']) {
        const original = context[name]; originals.set(name,original);
        context[name] = (...args) => {
          const tick=performance.now();
          try { return original(...args); }
          finally { sample.operations[name]=(sample.operations[name] || 0)+performance.now()-tick; }
        };
      }
      let current = null;
      const costs = new Map();
      context.queueGetRowByProjectNumber = (slug, number) => {
        current = String(number);
        const start = performance.now();
        const row = getNumber(slug, number);
        const elapsed=performance.now()-start;
        sample.operations.queueGetRowByProjectNumber=(sample.operations.queueGetRowByProjectNumber || 0)+elapsed;
        costs.set(current, (costs.get(current) || 0) + elapsed);
        return row;
      };
      const originalIntegrity = context.completionReportIntegrity;
      context.completionReportIntegrity = value => {
        const start = performance.now(); const answer = originalIntegrity(value);
        costs.set(current, (costs.get(current) || 0) + performance.now() - start); return answer;
      };
      const start = performance.now();
      for (const step of ['_attachCompletionAgentLogAvailability', '_attachTerminalReasons', '_attachTerminalCardEvidence', '_attachCompletionChecks']) {
        const tick = performance.now(); await context[step]('orbit', entries); sample.steps[step] = performance.now() - tick;
      }
      context.completionReportIntegrity = originalIntegrity;
      for(const [name,original] of originals) context[name]=original;
      sample.total = performance.now() - start;
      sample.slowest = [...costs].sort((a,b) => b[1]-a[1]).slice(0, 5);
      results.push(sample);
    }
  }
  const next = enrichmentHarness({ ...context, getDb: () => db });
  const queueSource = readFileSync('src/queue.js', 'utf8');
  const start = queueSource.indexOf('export function getCompletionCardRows(');
  const sql = vm.createContext({ getDb: () => db, _promptNumberKey: v => String(v || '').trim().toLowerCase(), _promptHistoryColumnList: columns });
  vm.runInContext(queueSource.slice(start, queueSource.indexOf('\n}',start)+2).replace('export ',''), sql);
  Object.assign(next, { createCompletionsEnrichment, getCompletionCardRows: sql.getCompletionCardRows,
    MAX_COMPLETIONS_COUNT: 500, setHeavyOp, clearHeavyOp, app: {}, log: () => {} });
  const serverSource=readFileSync('src/server.js','utf8');
  const factoryStart=serverSource.indexOf('  const _enrichCompletionCards = createCompletionsEnrichment(');
  vm.runInContext(serverSource.slice(factoryStart,serverSource.indexOf("  app.get('/completions/:project'",factoryStart)),next);
  const enrich=vm.runInContext('_enrichCompletionCards',next);
  const set = new Set(payload.commits.map(c=>c.hash));
  for(const count of [100,500,500]) {
    await enrich('orbit',payload.entries.slice(0,count).map(toViewEntry),{set,reachable:hash=>set.has(hash)});
    console.log(JSON.stringify({optimized:true,...next.app._completionsEnrichmentMeasurement}));
  }
  db.close();
  writeFileSync('.orbit/tmp/completions-measurements-8181.json', JSON.stringify(results, null, 2));
  for (const count of [100,500]) {
    const samples = results.filter(r => r.count === count);
    const summary = { count, entryCount: samples[0].entryCount };
    for (const key of ['total', ...Object.keys(samples[0].steps)]) {
      const values = samples.map(r => key === 'total' ? r.total : r.steps[key]).sort((a,b)=>a-b);
      summary[key] = { medianMs: +values[2].toFixed(2), worstMs: +values.at(-1).toFixed(2) };
    }
    summary.slowest = samples.flatMap(r=>r.slowest).sort((a,b)=>b[1]-a[1]).slice(0,5);
    summary.operations={};
    for(const key of Object.keys(samples[0].operations)) {
      const values=samples.map(r=>r.operations[key] || 0).sort((a,b)=>a-b);
      summary.operations[key]={medianMs:+values[2].toFixed(2),worstMs:+values.at(-1).toFixed(2)};
    }
    console.log(JSON.stringify(summary));
  }
});

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { listBenchmarkDatasets } from '../../src/benchmark-dataset-store.js';
import { getSecret } from '../../src/vault.js';
import { getProviderApiKey } from '../../src/provider-key-aliases.js';
import { createBenchmarkJobV2 } from '../../src/benchmark-store.js';
import { launchBenchmarkJob } from '../../src/benchmark-runner.js';
const datasets = listBenchmarkDatasets();
console.log('Imported Orbit storage: ' + datasets.length + ' datasets, ' + datasets.reduce((s,d) => s + d.caseCount, 0) + ' cases');
let key = process.env.ANTHROPIC_API_KEY;
if (!key) { try { key = getProviderApiKey(getSecret, 'anthropic'); } catch { /* locked or unavailable vault */ } }
if (!key) { console.log('LIVE RERUN BLOCKED: Anthropic API credential unavailable in this worker; deterministic 24-call standalone replay passed in tests.'); process.exit(2); }
const Database = createRequire(import.meta.url)('better-sqlite3');
const outputDir = '.orbit/tmp';
fs.mkdirSync(outputDir, { recursive: true });
const db = new Database(outputDir + '/dataset-live-8099.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT, status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
const ds = datasets.find(d => d.name === 'sa_store_copy');
const configs = ['haiku-low', 'haiku-med'].map(label => ({ provider: 'anthropic', model: 'claude-haiku-5-5', label, effort: label === 'haiku-low' ? 'low' : 'medium' }));
const id = createBenchmarkJobV2(db, { project: 'orbit', type: 'dataset', datasetId: ds.id, configs, runs_per_model: 1, cap_usd: 1 }).id;
const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: process.cwd(), getApiKey: () => key, executorDeps: { onCorpusRunCompleted: () => {} } });
fs.writeFileSync('.orbit/tmp/dataset-live-8099-results.json', JSON.stringify({ok:result.ok,error:result.error, dataset:result.results?.dataset}, null, 2));
if (!result.ok) { console.log('LIVE RERUN FAILED: ' + result.error); db.close(); process.exit(1); }
console.log(JSON.stringify(result.results.dataset.summaries));
const standalone = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/benchmark-dataset-store-copy.json', import.meta.url), 'utf8'));
let matched = true;
for (const summary of result.results.dataset.summaries) {
  const prior = standalone.filter(r => r.config === summary.config);
  const mean = prior.reduce((sum, r) => sum + r.grade.score, 0) / prior.length;
  const variance = prior.reduce((sum, r) => sum + (r.grade.score - mean) ** 2, 0) / (prior.length - 1);
  // A two-standard-error comparison uses the measured 12-call baseline and
  // 12 new calls. Also report raw latency/cost; those require operator judgment.
  const noise = 2 * Math.sqrt(variance / prior.length + variance / summary.n);
  const pass = summary.n === 12 && summary.validPct === 1 && summary.truncated === 0
    && Math.abs(summary.meanScore - mean) <= noise;
  console.log(`${summary.config}: ${pass ? 'PASS' : 'FAIL'}; score=${summary.meanScore}; standalone=${mean}; measured score noise=${noise}; baseline calls=${prior.length}`);
  matched &&= pass;
}
if (!matched) process.exitCode = 1;
db.close();

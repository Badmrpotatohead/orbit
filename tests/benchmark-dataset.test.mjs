import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
mkdirSync(resolve('.orbit/tmp'), { recursive: true });
const root = mkdtempSync(resolve('.orbit/tmp/dataset-test-'));
process.env.ORBIT_CONFIG_DIR = root;
const { saveBenchmarkDataset, listBenchmarkDatasets, getBenchmarkDataset, parseDatasetJsonl, datasetMessages } = await import('../src/benchmark-dataset-store.js');
const { gradeDatasetReply, schemaErrors } = await import('../src/benchmark-dataset-grade.js');
const { assembleDatasetResults } = await import('../src/benchmark-dataset-results.js');
const { createBenchmarkJobV2, getBenchmarkJob, requestJobCancel } = await import('../src/benchmark-store.js');
const { launchBenchmarkJob, getJobRunResultsWithReview } = await import('../src/benchmark-runner.js');
const { listJobRuns } = await import('../src/benchmark-run-store.js');
const { getBenchmarkRunResponse } = await import('../src/benchmark-response-store.js');
const { reviewBenchmarkJobRuns } = await import('../src/benchmark-review.js');
const { scoreDatasetHumanRun } = await import('../src/benchmark-dataset-human.js');
const { extractCorpusContribution } = await import('../src/benchmark-corpus-extractor.js');
const { createBenchmarkLifecycle } = await import('../src/routes/benchmark.js');
const Database = createRequire(import.meta.url)('better-sqlite3');
const databases = [];
after(() => { databases.forEach(db => db.close()); rmSync(root, { recursive: true, force: true }); });
function database() {
  const db = new Database(':memory:'); databases.push(db);
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT,
    job_type TEXT, status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT,
    prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  return db;
}
const base = { task: 'task', id: 'case', system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'private prompt' }] }], max_tokens: 100, output: 'json', json_schema: { type: 'object', required: ['value'], properties: { value: { type: 'number' } } }, expected: { value: 100 }, grader: 'exact_fields', grader_args: { tolerance: { value: 0.1 } } };
const config = [{ provider: 'anthropic', model: 'claude-haiku-5-5', label: 'low', effort: 'low' }];
function save(cases) { return saveBenchmarkDataset({ name: 'fixture', jsonl: cases.map(c => JSON.stringify(c)).join('\n') }); }
function run(db, id, responder, extra = {}) {
  return launchBenchmarkJob({ db, jobId: id, projectRoot: root, dryRun: true,
    dryRunResponder: responder, executorDeps: { createWorktree: () => assert.fail('dataset created a worktree'), ...extra } });
}

test('all bundle cases and 13 image assets import; missing inputs and traversal fail closed', () => {
  const datasets = listBenchmarkDatasets();
  assert.equal(datasets.length, 14);
  assert.equal(datasets.reduce((n, d) => n + d.caseCount, 0), 234);
  const photo = getBenchmarkDataset(datasets.find(d => d.name === 'hfi_scan_photo').id);
  assert.equal(photo.imageHashes.length, 13);
  const messages = datasetMessages(photo.cases[0], photo.id);
  assert.ok(messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image' && p.data.length > 0)));
  assert.equal(listBenchmarkDatasets().length, 14);
  assert.throws(() => parseDatasetJsonl(JSON.stringify({ ...base, grader: 'mystery' })), /unknown/);
  assert.throws(() => parseDatasetJsonl([base, base].map(JSON.stringify).join('\n')), /duplicate/);
  const image = { ...base, messages: [{ role: 'user', content: [{ type: 'image', path: 'assets/../../secret.png' }] }] };
  assert.throws(() => save([image]), /escaped/);
  assert.throws(() => save([{ ...image, messages: [{ role: 'user', content: [{ type: 'image', path: 'assets/missing.png' }] }] }]), /missing dataset image/);
});

test('deterministic graders cover tolerances, equivalence, nutrition, schema and regex rules', () => {
  assert.equal(gradeDatasetReply({ text: '{"value":109}' }, base).score, 1);
  assert.equal(gradeDatasetReply({ text: '{"value":111}' }, base).score, 0);
  assert.equal(gradeDatasetReply({ text: '{"value":102}' }, { ...base, grader_args: { tolerance: { value: 2 } } }).score, 1);
  const label = { ...base, json_schema: null, expected: { label: 'healthy' }, grader: 'label_match', grader_args: { field: 'label', equivalents: { good: 'healthy' } } };
  assert.equal(gradeDatasetReply({ text: '{"label":"GOOD"}' }, label).score, 1);
  assert.equal(gradeDatasetReply({ text: '{}' }, label).score, 0);
  assert.equal(gradeDatasetReply({ text: '{"calories":120}' }, { ...base, json_schema: null, grader: 'nutrition', expected: { calories: 100 } }).score, 0.8);
  assert.equal(gradeDatasetReply({ text: '{"calories":null}' }, { ...base, json_schema: null, grader: 'nutrition', expected: { calories: 100 } }).score, 0);
  assert.equal(gradeDatasetReply({ text: '{"value":"bad"}' }, base).valid, false);
  assert.ok(schemaErrors([{ a: 'bad' }], { type: 'array', items: { type: 'object', required: ['b'] } }).length);
  assert.ok(schemaErrors({ extra: true }, { type: 'object', additionalProperties: false }).length);
  const rules = { ...base, output: 'text', grader: 'rules', grader_args: { rules: [{ type: 'max_chars', value: 20 }, { type: 'max_words', value: 3 }, { type: 'forbid', regex: 'bad' }, { type: 'require', regex: 'yes' }, { type: 'max_count', regex: 'yes', value: 1 }] } };
  assert.equal(gradeDatasetReply({ text: 'yes okay' }, rules).score, 1);
  assert.equal(gradeDatasetReply({ text: 'yes yes bad' }, rules).score, 0.6);
  assert.equal(gradeDatasetReply({ text: '{"value":100}' }, { ...base, grader: 'human' }).score, null);
  for (const stop of ['max_tokens', 'MAX_TOKENS', 'length', 'incomplete:max_output_tokens', 'refusal']) {
    const g = gradeDatasetReply({ text: '{"value":100}', stop }, base);
    assert.equal(g.valid, false); assert.equal(g.score, 0);
  }
  assert.equal(gradeDatasetReply({ text: 'yes', stop: 'length' }, rules).valid, false);
});

test('12 cases × 2 configs replay exactly matches standalone grading and stores every raw output', async () => {
  const dataset = listBenchmarkDatasets().find(d => d.name === 'sa_store_copy');
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/benchmark-dataset-store-copy.json', import.meta.url), 'utf8'));
  assert.equal(recorded.length, 24);
  const db = database();
  const configs = ['haiku-low', 'haiku-med'].map(label => ({ provider: 'anthropic', model: 'claude-haiku-5-5', label, effort: label === 'haiku-low' ? 'low' : 'medium' }));
  const id = createBenchmarkJobV2(db, { project: 'fixture', type: 'dataset', datasetId: dataset.id, configs }).id;
  let calls = 0;
  const result = await run(db, id, opts => {
    calls++;
    const c = getBenchmarkDataset(dataset.id).cases.find(c => c.id === opts.task.id);
    assert.deepEqual(opts.messages, c.messages); assert.equal(opts.systemPrompt, c.system); assert.equal(opts.maxTokens, c.max_tokens);
    const rec = recorded.find(r => r.id === c.id && r.config === opts.benchConfig.label);
    return { text: rec.text, usage: { input: rec.usage.input + rec.usage.cacheRead + rec.usage.cacheWrite, output: rec.usage.output }, stopReason: rec.stop };
  });
  assert.equal(result.ok, true); assert.equal(calls, 24);
  const job = getBenchmarkJob(db, id);
  assert.equal(job.type, 'dataset'); assert.equal(job.runs.length, 24);
  assert.equal(result.results.dataset.summaries.length, 2);
  for (const row of result.results.dataset.cases) {
    const rec = recorded.find(r => r.id === row.caseId && r.config === row.config);
    assert.equal(row.grade.score, rec.grade.score); assert.equal(row.grade.valid, rec.grade.valid);
    const stored = getBenchmarkRunResponse(db, row.runId, { includeContent: true });
    assert.equal(stored.content, rec.text); assert.equal(stored.truncated, false);
  }
  for (const summary of result.results.dataset.summaries) {
    const peers = recorded.filter(r => r.config === summary.config);
    assert.equal(summary.meanScore, peers.reduce((s, r) => s + r.grade.score, 0) / 12);
    assert.equal(summary.validPct, 1); assert.equal(summary.n, 12); assert.equal(summary.truncated, 0);
  }
  let reviews = 0;
  assert.equal((await reviewBenchmarkJobRuns({ db, jobId: id, evaluatorConfig: { callModel: () => { reviews++; } } })).ok, false);
  assert.equal(reviews, 0);
  assert.equal(getJobRunResultsWithReview(db, id).dataset.cases.length, 24);
  assert.equal((await run(db, id, () => assert.fail('reran completed job'))).started, false);
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db, resolveProject: () => ({ project: { path: root } }), launchBenchmarkJobFn: () => ({}) });
  assert.equal(lifecycle.responses({ jobId: id, runId: job.runs[0].benchmarkRunId }).statusCode, 200);
});

test('standalone aggregates retain latency, cost, input tokens and unmeasured values', () => {
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/benchmark-dataset-store-copy.json', import.meta.url), 'utf8'));
  const records = recorded.map(r => ({ datasetTask: r.task, datasetCaseId: r.id, label: r.config,
    configIndex: r.config === 'haiku-low' ? 0 : 1, datasetGrade: r.grade,
    timingMs: { egress: r.ms }, egress: { costUSD: r.usd, usage: { input: r.usage.input + r.usage.cacheRead + r.usage.cacheWrite } } }));
  const summary = assembleDatasetResults(records).summaries.find(r => r.config === 'haiku-low');
  assert.equal(summary.p50ms, 2032); assert.equal(summary.p90ms, 2969);
  assert.equal(summary.meanScore, 0.75); assert.equal(summary.meanIn, 677.0833333333334);
  assert.ok(Math.abs(summary.usdPerCall - 0.000164875) < 1e-12);
  const skipped = assembleDatasetResults([{ datasetTask: 'task', configIndex: 0, egress: null, timingMs: { egress: 0 } }]).summaries[0];
  assert.equal(skipped.p50ms, null); assert.equal(skipped.usdPerCall, null); assert.equal(skipped.meanIn, null);
});

test('dataset API creation replays the saved cases without a prompt or automatic reviewer', async () => {
  const ds = save([base]); const db = database(); let launched;
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db,
    resolveProject: () => ({ project: { path: root } }),
    launchBenchmarkJobFn: opts => { launched = opts; return {}; } });
  const response = await lifecycle.create({ project: 'fixture', type: 'dataset', datasetId: ds.id, configs: config, autoReview: true });
  assert.equal(response.statusCode, 201); assert.equal(launched.reviewOptions, null);
  const job = getBenchmarkJob(db, response.body.id);
  assert.equal(job.config.tasks.length, 1); assert.equal(job.config.tasks[0].caseId, 'case');
  assert.equal(job.responseFormat, 'raw');
});

test('multi-task repeated runs stay grouped, capped output invalid, cancellation blocks fan-out, raw is complete', async () => {
  const ds = save([base, { ...base, task: 'second', id: 'other', output: 'text', grader: 'rules', grader_args: { rules: [] } }]);
  const db = database();
  const id = createBenchmarkJobV2(db, { project: 'fixture', type: 'dataset', datasetId: ds.id, configs: config, runs_per_model: 2 }).id;
  const result = await run(db, id, opts => ({ text: opts.task.task === 'task' ? '{"value":100}' : 'x'.repeat(300000), stopReason: opts.task.task === 'task' ? 'max_tokens' : 'end_turn' }));
  assert.equal(result.results.dataset.summaries.length, 2);
  assert.equal(result.results.dataset.summaries[0].truncated, 2);
  assert.equal(result.results.dataset.summaries[0].meanScore, 0);
  const rawRun = getBenchmarkJob(db, id).runs.find(r => r.datasetTask === 'second');
  assert.equal(getBenchmarkRunResponse(db, rawRun.benchmarkRunId, { includeContent: true }).content.length, 300000);
  const cancelled = createBenchmarkJobV2(db, { project: 'fixture', type: 'dataset', datasetId: ds.id, configs: config }).id;
  requestJobCancel(db, cancelled);
  assert.equal((await run(db, cancelled, () => assert.fail('called after cancel'))).started, false);
  assert.equal(listJobRuns(db, cancelled).length, 0);
  assert.throws(() => createBenchmarkJobV2(db, { project: 'fixture', type: 'dataset', datasetId: ds.id, configs: config, mode: 'agentic' }), /api mode/);
  assert.throws(() => createBenchmarkJobV2(db, { project: 'fixture', type: 'dataset', datasetId: ds.id, configs: config, contextLoad: '50k' }), /warm context/);
});

test('human scores only apply to marked cases and anonymous contribution contains scores without bodies', async () => {
  const ds = save([base, { ...base, id: 'human', grader: 'human' }]);
  const db = database();
  const id = createBenchmarkJobV2(db, { project: 'fixture', type: 'dataset', datasetId: ds.id, configs: config }).id;
  await run(db, id, () => ({ text: '{"value":100}' }));
  const records = getBenchmarkJob(db, id).runs;
  const human = records.find(r => r.datasetCaseId === 'human');
  assert.equal(human.datasetGrade.score, null);
  const updates = [];
  const options = { onCorpusReview: (...args) => updates.push(args) };
  assert.throws(() => scoreDatasetHumanRun(db, { jobId: id, runId: records.find(r => r.datasetCaseId === 'case').benchmarkRunId, score: 0 }, options), /only human/);
  scoreDatasetHumanRun(db, { jobId: id, runId: human.benchmarkRunId, score: 0.8 }, options);
  assert.equal(updates[0][2].quality, 80);
  assert.equal(getBenchmarkJob(db, id).results.dataset.cases.find(c => c.caseId === 'human').grade.score, 0.8);
  const contributed = extractCorpusContribution({ ...human, datasetGrade: { score: 0.8 }, privatePrompt: base.messages, source: 'private source' });
  assert.equal(contributed.review.quality, 80);
  assert.ok(!JSON.stringify(contributed).includes('private'));
  assert.ok(!Object.hasOwn(contributed, 'datasetCaseId'));
});

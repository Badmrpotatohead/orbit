import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import express from 'express';

import { createBenchmarkLifecycle } from '../src/routes/benchmark.js';
import { createCorpusConsentService } from '../src/benchmark-corpus-consent.js';
import { createCorpusContributionOutbox } from '../src/benchmark-corpus-outbox.js';

function openMemoryDb() {
  const require = createRequire(import.meta.url);
  try {
    const Database = require('better-sqlite3');
    return new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(':memory:');
    return {
      exec: sql => raw.exec(sql),
      prepare: sql => raw.prepare(sql),
      transaction: fn => (...args) => {
        raw.exec('BEGIN');
        try { const result = fn(...args); raw.exec('COMMIT'); return result; }
        catch (error) { raw.exec('ROLLBACK'); throw error; }
      },
      close: () => raw.close(),
    };
  }
}

test('HTTP-created job contributes with the saved default and no UI consent request', async t => {
  const db = openMemoryDb();
  t.after(() => db.close?.());
  db.exec(`CREATE TABLE benchmark_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
    job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
    model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
    error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME
  );`);

  let persisted = {
    version: 3, contributionDefault: true, pendingRemoteRevoke: null,
    remoteRevokeCompleted: false, entries: [], pendingConsent: [],
  };
  const outbox = createCorpusContributionOutbox({
    load: () => structuredClone(persisted),
    save: next => { persisted = structuredClone(next); },
  });
  const contribution = JSON.parse(await readFile(new URL('./fixtures/benchmark-corpus-v1.json', import.meta.url), 'utf8')).entries[0];
  const service = createCorpusConsentService({ extractor: () => structuredClone(contribution), outbox: {
    getContributionDefault: () => outbox.getContributionDefault(),
    getStatus: () => outbox.getStatus(),
    listPending: () => outbox.listPendingCorpusContributions(),
    writeMany: (entries, options) => outbox.writeCorpusContributions(entries, options),
    setContributionDefault: enabled => outbox.setContributionDefault(enabled),
    revoke: () => outbox.revoke(),
    attachReview: options => outbox.attachReview(options),
    stagePendingConsent: options => outbox.stagePendingConsent(options),
    listPendingConsent: jobId => outbox.listPendingConsent(jobId),
    attachPendingConsentReview: options => outbox.attachPendingConsentReview(options),
    resolvePendingConsent: (jobId, options) => outbox.resolvePendingConsent(jobId, options),
  } });

  let finishLaunch;
  const launchFinished = new Promise(resolve => { finishLaunch = resolve; });
  const lifecycle = createBenchmarkLifecycle({
    getDb: () => db,
    resolveProject: project => ({ project: { slug: project, path: process.cwd() } }),
    getSecret: () => null,
    getConfig: () => ({ benchmarkReview: { autoTrigger: false } }),
    launchBenchmarkJobFn: async ({ jobId }) => {
      service.stageCompletedRun({ benchmarkRunId: 72 }, { consentKey: String(jobId), runId: 72 });
      finishLaunch();
      return { ok: true, jobId };
    },
  });
  const app = express();
  app.post('/api/benchmark/jobs', express.json(), async (req, res) => {
    const result = await lifecycle.create(req.body || {});
    res.status(result.statusCode).json(result.body);
  });
  app.get('/api/benchmark/corpus/state', (_req, res) => res.json(service.getState()));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  const base = `http://127.0.0.1:${server.address().port}`;
  const created = await fetch(`${base}/api/benchmark/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      project: 'orbit-test', prompt: 'Add a test endpoint.', goals: ['Add an endpoint', 'Validate requests', 'Cover the route'],
      configs: [{ provider: 'anthropic', model: 'test-model' }], runs_per_model: 1,
    }),
  });
  const job = await created.json();
  assert.equal(created.status, 201, JSON.stringify(job));
  await launchFinished;
  const corpusState = await fetch(`${base}/api/benchmark/corpus/state`).then(response => response.json());
  assert.equal(corpusState.contributionDefault, true);
  assert.equal(corpusState.pendingCount, 1);
  assert.equal(outbox.getState().pendingConsent.length, 0);
  assert.equal(outbox.getState().entries[0].localRef.jobId, String(job.jobId));
  assert.equal(outbox.getState().entries[0].localRef.runId, '72');
});

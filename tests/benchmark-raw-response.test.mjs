import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import {
  RAW_RESPONSE_FILENAME, RAW_RESPONSE_MAX_BYTES,
  DURABLE_RAW_RESPONSE_MAX_AGE_MS, DURABLE_RAW_RESPONSE_MAX_TOTAL_BYTES,
  cleanupDurableRawResponses, readDurableRawResponse, runBenchmarkJob,
  writeDurableRawResponseArtifact, writeRawResponseArtifact,
} from '../src/benchmark-executor.js';
import { emptyStaticHealth } from '../src/benchmark-schema.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { createRunRows, listJobRuns } from '../src/benchmark-run-store.js';
import { archiveBenchmarkRunResponse, getBenchmarkRunResponse, listBenchmarkJobRescores } from '../src/benchmark-response-store.js';
import { rescoreBenchmarkJob } from '../src/benchmark-rescore.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const cleanups = [];

test.after(() => {
  for (const cleanup of cleanups.reverse()) {
    try { cleanup(); } catch { /* best effort */ }
  }
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME,
      config TEXT, runs TEXT, mode TEXT DEFAULT 'api', prompt TEXT, verification_cmd TEXT,
      configs TEXT, runs_per_model INTEGER, exec_mode TEXT, cap_usd REAL,
      cancel_requested INTEGER DEFAULT 0, goals TEXT, context_mode TEXT DEFAULT 'workspace',
      memtrace_condition TEXT DEFAULT 'unknown', apply_events TEXT, response_format TEXT DEFAULT 'diff'
    );
  `);
  return db;
}

function createJob(db, responseFormat, verification_cmd = 'score') {
  const input = {
    project: 'raw-test', prompt: 'Return structured JSON.', verification_cmd,
    configs: [{ label: 'Model', provider: 'openai', model: 'gpt-test' }], runs_per_model: 1,
  };
  if (responseFormat !== undefined) input.responseFormat = responseFormat;
  return createBenchmarkJobV2(db, input).id;
}

async function runWithFakeWorktree(db, id, response, overrides = {}) {
  const worktree = overrides.worktree || tempDir('orbit-raw-worktree-');
  const durableRawResponsesDir = overrides.durableRawResponsesDir || tempDir('orbit-raw-durable-');
  const cleanupCalls = [];
  const result = await runBenchmarkJob(id, {
    db, projectRoot: tempDir('orbit-raw-root-'), dryRun: true,
    dryRunResponder: () => ({ text: response, usage: { input: 2, output: 3 } }),
    createWorktree: () => ({ ok: true, path: worktree }),
    createTemporaryDirectory: () => worktree,
    cleanupWorktree: (_root, path) => {
      cleanupCalls.push(path);
      try { rmSync(join(path, RAW_RESPONSE_FILENAME), { force: true }); } catch { /* already gone */ }
      return { ok: true };
    },
    durableRawResponsesDir,
    ...overrides,
  });
  return {
    result, record: getBenchmarkJob(db, id).runs[0], worktree, cleanupCalls, durableRawResponsesDir,
  };
}

test('raw artifact preserves the exact decoded egress string and records its audit facts', async () => {
  const db = makeDb();
  const response = '  leading\r\nUnicode: café 東京\r\ntrailing spaces  ';
  const id = createJob(db, 'raw');
  let verifiedBytes = null;
  let parseCalls = 0;
  let applyCalls = 0;
  let worktreeAttempts = 0;
  const run = await runWithFakeWorktree(db, id, response, {
    keepWorktrees: true,
    createWorktree: () => { worktreeAttempts++; throw new Error('raw runs must not create a worktree'); },
    parseModelOutput: () => { parseCalls++; throw new Error('must not parse'); },
    applyToWorktree: () => { applyCalls++; throw new Error('must not apply'); },
    runVerification: async (cwd) => {
      verifiedBytes = readFileSync(join(cwd, RAW_RESPONSE_FILENAME));
      return { ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', error: null };
    },
  });
  const expected = Buffer.from(response, 'utf8');
  assert.deepEqual(verifiedBytes, expected);
  assert.equal(parseCalls, 0);
  assert.equal(applyCalls, 0);
  assert.deepEqual(run.record.apply, { ok: null, kind: 'not_applicable', filesChanged: [], error: null }, JSON.stringify(run.record));
  assert.deepEqual(run.record.staticHealth, emptyStaticHealth());
  assert.equal(run.record.responseFormat, 'raw');
  assert.equal(run.record.rawResponse.byteLength, expected.byteLength);
  assert.equal(run.record.rawResponse.sha256, createHash('sha256').update(expected).digest('hex'));
  assert.equal(typeof run.record.rawResponse.durableKey, 'string');
  assert.equal(run.record.rawResponse.durableRelativePath, `${run.record.rawResponse.durableKey}.raw`);
  assert.equal(run.record.sec.scanned, true);
  assert.equal(run.record.sec.method, 'text');
  assert.equal(run.record.outcome, 'clean_completion');
  assert.equal(worktreeAttempts, 0);
  assert.deepEqual(run.cleanupCalls, [], 'raw responses never invoke worktree cleanup');
  assert.equal(existsSync(run.worktree), false, 'the temporary response directory is removed');
  db.close();
});

test('API prose job creates no project worktree directory', async () => {
  const db = makeDb();
  const projectRoot = tempDir('orbit-api-prose-root-');
  const id = createBenchmarkJobV2(db, {
    project: 'raw-test', type: 'prose', mode: 'api', prompt: 'Describe this result.',
    configs: [{ label: 'Model', provider: 'openai', model: 'gpt-test' }], runs_per_model: 1,
  }).id;
  let worktreeAttempts = 0;
  const result = await runBenchmarkJob(id, {
    db, projectRoot, dryRun: true,
    dryRunResponder: () => ({ text: 'A concise description.', usage: { input: 2, output: 3 } }),
    createWorktree: () => { worktreeAttempts++; throw new Error('prose must not create a worktree'); },
    durableRawResponsesDir: tempDir('orbit-api-prose-durable-'),
  });
  assert.equal(result.ok, true);
  assert.equal(worktreeAttempts, 0);
  assert.equal(existsSync(join(projectRoot, '.worktrees')), false);
  db.close();
});

test('raw response with no trailing newline remains without one', async () => {
  const dir = tempDir('orbit-raw-no-newline-');
  const text = '{"answer":"exact"}';
  writeRawResponseArtifact(dir, text);
  assert.deepEqual(readFileSync(join(dir, RAW_RESPONSE_FILENAME)), Buffer.from(text, 'utf8'));
});

for (const kind of ['file', 'directory']) {
  test(`raw artifact rejects an existing ${kind} without overwriting it`, () => {
    const dir = tempDir(`orbit-raw-collision-${kind}-`);
    const target = join(dir, RAW_RESPONSE_FILENAME);
    if (kind === 'file') writeFileSync(target, 'owned by project', 'utf8');
    else mkdirSync(target);
    assert.throws(() => writeRawResponseArtifact(dir, 'replacement'), /project already has a file named model-response\.raw/);
    if (kind === 'file') assert.equal(readFileSync(target, 'utf8'), 'owned by project');
    else assert.equal(lstatSync(target).isDirectory(), true);
  });
}

test('raw artifact rejects an existing symlink without following it', (t) => {
  const dir = tempDir('orbit-raw-collision-symlink-');
  const outside = join(dir, 'outside.txt');
  writeFileSync(outside, 'outside', 'utf8');
  try { symlinkSync(outside, join(dir, RAW_RESPONSE_FILENAME), 'file'); }
  catch (err) { if (err?.code === 'EPERM') return t.skip('symlink creation unavailable'); throw err; }
  assert.throws(() => writeRawResponseArtifact(dir, 'replacement'), /project already has a file named model-response\.raw/);
  assert.equal(readFileSync(outside, 'utf8'), 'outside');
});

test('oversized raw response is rejected before a file is written', () => {
  const dir = tempDir('orbit-raw-oversize-');
  assert.throws(() => writeRawResponseArtifact(dir, 'x'.repeat(RAW_RESPONSE_MAX_BYTES + 1)), /exceeds.*byte limit/);
  assert.equal(existsSync(join(dir, RAW_RESPONSE_FILENAME)), false);
});

test('raw text secret scan is active and records its policy', async () => {
  const db = makeDb();
  const id = createJob(db, 'raw');
  const secret = 'OPENAI_API_KEY=sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
  const run = await runWithFakeWorktree(db, id, secret, {
    runVerification: async () => ({ ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', error: null }),
  });
  assert.equal(run.record.sec.scanned, true);
  assert.equal(run.record.sec.method, 'text');
  assert.equal(run.record.sec.disqualify, true);
  assert.equal(run.record.sec.findings.length, 1);
  assert.equal(JSON.stringify(run.record.sec).includes(secret), false);
  db.close();
});

test('raw temporary directory cleanup runs after collision, write, scan, verification-start, and verification-execution failures', async (t) => {
  const stages = [
    ['collision', ({ worktree }) => writeFileSync(join(worktree, RAW_RESPONSE_FILENAME), 'existing', 'utf8')],
    ['write', (_ctx, opts) => { opts.writeRawArtifact = () => { throw new Error('write failed'); }; }],
    ['secret-scan', (_ctx, opts) => { opts.scanRawText = () => { throw new Error('scan failed'); }; }],
    ['verification-start', (_ctx, opts) => { opts.runVerification = async () => { throw new Error('start failed'); }; }],
    ['verification-execution', (_ctx, opts) => { opts.runVerification = async () => ({ ran: true, passed: false, exitCode: 2, timedOut: false, durationMs: 1, stdout: '', stderr: 'score failed', error: null }); }],
  ];
  for (const [name, setup] of stages) {
    await t.test(name, async () => {
      const db = makeDb();
      const id = createJob(db, 'raw');
      const worktree = tempDir(`orbit-raw-failure-${name}-`);
      const opts = { worktree };
      setup({ worktree }, opts);
      const run = await runWithFakeWorktree(db, id, '{"ok":true}', opts);
      assert.deepEqual(run.cleanupCalls, []);
      assert.equal(existsSync(worktree), false);
      assert.ok(['hard_crash', 'verification_failed'].includes(run.record.failureMode));
      db.close();
    });
  }
});

test('job creation defaults omitted responseFormat and rejects every invalid explicit value', () => {
  const db = makeDb();
  const omittedId = createJob(db, undefined);
  assert.equal(getBenchmarkJob(db, omittedId).responseFormat, 'diff');
  for (const invalid of ['RAW', 'yaml', null, '', false]) {
    assert.throws(() => createJob(db, invalid), /responseFormat must be exactly 'diff' or 'raw'/);
  }
  db.close();
});

test('resolved responseFormat is persisted on the job and each queued run row', () => {
  const db = makeDb();
  const id = createJob(db, 'raw');
  createRunRows(db, id, [{ label: 'Model', provider: 'openai', model: 'gpt-test' }], 2, { responseFormat: 'raw' });
  assert.equal(getBenchmarkJob(db, id).responseFormat, 'raw');
  assert.deepEqual(listJobRuns(db, id).map((run) => run.responseFormat), ['raw', 'raw']);
  db.close();
});

test('durable stored responses retain hash metadata and re-score without provider egress', async () => {
  const db = makeDb();
  const id = createJob(db, 'raw', 'original-scorer-v1');
  const [runId] = createRunRows(db, id, [{ label: 'Model', provider: 'openai', model: 'gpt-test' }], 1, { responseFormat: 'raw' });
  const text = '{"objects":["archway"]}';
  const archived = archiveBenchmarkRunResponse(db, runId, text);
  const stored = getBenchmarkRunResponse(db, runId, { includeContent: true });
  assert.equal(stored.content, text);
  assert.equal(stored.sha256, archived.sha256);
  let scorerCalls = 0;
  const reScore = await rescoreBenchmarkJob({
    db, jobId: id, verificationCmd: 'score-v3', scorerId: 'tavern-v3',
    runVerificationFn: async (cwd) => {
      scorerCalls++;
      assert.equal(readFileSync(join(cwd, RAW_RESPONSE_FILENAME), 'utf8'), text);
      return { ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: 'SCORE precision=1', stderr: '', error: null, gradedScore: { precision: 1 } };
    },
  });
  assert.equal(scorerCalls, 1);
  assert.equal(reScore.providerCalls, 0);
  assert.equal(reScore.results[0].result.gradedScore.precision, 1);
  assert.equal(listBenchmarkJobRescores(db, id)[0].scorerId, 'tavern-v3');
  assert.equal(getBenchmarkRunResponse(db, runId, { includeContent: true }).content, text, 're-score must not overwrite original response');
  db.close();
});

test('omitted and explicit diff retain the frozen executor record shape and call order', async () => {
  const records = [];
  for (const responseFormat of [undefined, 'diff']) {
    const db = makeDb();
    const id = createJob(db, responseFormat);
    const calls = [];
    const run = await runWithFakeWorktree(db, id, 'patch text', {
      createWorktree: () => { calls.push('create'); return { ok: true, path: tempDir('orbit-diff-baseline-') }; },
      parseModelOutput: () => { calls.push('parse'); return { kind: 'diff', files: [], diff: 'diff' }; },
      applyToWorktree: () => { calls.push('apply'); return { ok: true, kind: 'diff', filesChanged: [], error: null }; },
      runVerification: async () => { calls.push('verify'); return { ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', error: null }; },
      cleanupWorktree: () => { calls.push('cleanup'); return { ok: true }; },
    });
    assert.deepEqual(calls, ['create', 'parse', 'apply', 'verify', 'cleanup']);
    assert.equal(Object.hasOwn(run.record, 'responseFormat'), false);
    const comparable = structuredClone(run.record);
    comparable.timingMs = { egress: 0, apply: 0, verify: 0, static: 0, total: 0 };
    comparable.worktreePath = '<worktree>';
    records.push(comparable);
    db.close();
  }
  assert.deepEqual(records[0], records[1]);
});

test('durable raw-response category follows the run-artifacts convention', () => {
  const paths = readFileSync(join(process.cwd(), 'src', 'paths.js'), 'utf8');
  assert.match(paths, /benchmarkRawResponsesDir = join\(orbitDir, 'run-artifacts', 'benchmark-raw-responses'\)/);
  assert.match(paths, /mkdirSync\(benchmarkRawResponsesDir, \{ recursive: true \}\)/);
});

test('raw-mode response bytes remain retrievable after the worktree is cleaned', async () => {
  const db = makeDb();
  const response = '  leading\r\nUnicode: café 東京\r\ntrailing spaces  ';
  const id = createJob(db, 'raw');
  const run = await runWithFakeWorktree(db, id, response, {
    runVerification: async () => ({ ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', error: null }),
  });
  assert.equal(existsSync(join(run.worktree, RAW_RESPONSE_FILENAME)), false);
  const stored = readDurableRawResponse(run.record.rawResponse.durableKey, run.durableRawResponsesDir);
  const expected = Buffer.from(response, 'utf8');
  assert.deepEqual(stored.bytes, expected);
  assert.equal(stored.byteLength, expected.byteLength);
  assert.equal(stored.sha256, run.record.rawResponse.sha256);
  assert.equal(stored.byteLength, run.record.rawResponse.byteLength);
  assert.equal(run.record.visibleChars, Array.from(response).length);
  assert.equal(getBenchmarkJob(db, id).results.perModel[0].visibleChars, Array.from(response).length);
  db.close();
});

test('durable copy matches the worktree write hash and length exactly', async () => {
  const db = makeDb();
  const response = '{"objects":["archway","hearth","stool"]}';
  const id = createJob(db, 'raw');
  let worktreeBytes = null;
  const run = await runWithFakeWorktree(db, id, response, {
    keepWorktrees: true,
    runVerification: async (cwd) => {
      worktreeBytes = readFileSync(join(cwd, RAW_RESPONSE_FILENAME));
      return { ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', error: null };
    },
  });
  const durable = readDurableRawResponse(run.record.rawResponse.durableKey, run.durableRawResponsesDir);
  assert.deepEqual(durable.bytes, worktreeBytes);
  assert.equal(durable.byteLength, worktreeBytes.byteLength);
  assert.equal(durable.sha256, createHash('sha256').update(worktreeBytes).digest('hex'));
  db.close();
});

test('retention removes stale inactive copies and keeps active plus recent jobs', () => {
  const dir = tempDir('orbit-raw-durable-retain-');
  const now = Date.parse('2026-09-14T12:00:00.000Z');
  writeDurableRawResponseArtifact(dir, '{"objects":["stale-hearth"]}', {
    key: 'job-1-0-task-1-0', jobId: 1, runId: 10, now: now - DURABLE_RAW_RESPONSE_MAX_AGE_MS - 1000,
  });
  writeDurableRawResponseArtifact(dir, '{"objects":["recent-archway"]}', {
    key: 'job-2-0-task-1-0', jobId: 2, runId: 20, now: now - 60_000,
  });
  writeDurableRawResponseArtifact(dir, '{"objects":["active-stool"]}', {
    key: 'job-3-0-task-1-0', jobId: 3, runId: 30, now: now - DURABLE_RAW_RESPONSE_MAX_AGE_MS - 5000,
  });
  const result = cleanupDurableRawResponses({
    dir, now, activeKeys: ['job-3-0-task-1-0'],
  });
  assert.ok(result.removed.includes('job-1-0-task-1-0'));
  assert.ok(result.preserved.includes('job-2-0-task-1-0'));
  assert.ok(result.preserved.includes('job-3-0-task-1-0'));
  assert.throws(() => readDurableRawResponse('job-1-0-task-1-0', dir), /missing/);
  assert.equal(readDurableRawResponse('job-2-0-task-1-0', dir).bytes.toString('utf8'), '{"objects":["recent-archway"]}');
  assert.equal(readDurableRawResponse('job-3-0-task-1-0', dir).bytes.toString('utf8'), '{"objects":["active-stool"]}');
});

test('retention size cap evicts oldest inactive copies without touching active keys', () => {
  const dir = tempDir('orbit-raw-durable-cap-');
  const now = Date.parse('2026-09-14T12:00:00.000Z');
  writeDurableRawResponseArtifact(dir, 'aaaa', { key: 'old-inactive', now: now - 4000 });
  writeDurableRawResponseArtifact(dir, 'bbbb', { key: 'newer-inactive', now: now - 2000 });
  writeDurableRawResponseArtifact(dir, 'cccc', { key: 'active-run', now: now - 3000 });
  const result = cleanupDurableRawResponses({
    dir, now, maxAgeMs: DURABLE_RAW_RESPONSE_MAX_AGE_MS, maxTotalBytes: 8, activeKeys: ['active-run'],
  });
  assert.ok(result.removed.includes('old-inactive'));
  assert.ok(result.preserved.includes('active-run'));
  assert.throws(() => readDurableRawResponse('old-inactive', dir), /missing/);
  assert.equal(readDurableRawResponse('active-run', dir).bytes.toString('utf8'), 'cccc');
  assert.ok(DURABLE_RAW_RESPONSE_MAX_TOTAL_BYTES >= 256 * 1024 * 1024);
});

test('worktree writeRawResponseArtifact still only writes model-response.raw', () => {
  const dir = tempDir('orbit-raw-worktree-only-');
  const text = '{"answer":"exact"}';
  const meta = writeRawResponseArtifact(dir, text);
  assert.deepEqual(Object.keys(meta).sort(), ['byteLength', 'sha256']);
  assert.equal(existsSync(join(dir, RAW_RESPONSE_FILENAME)), true);
  assert.equal(existsSync(join(dir, `${meta.sha256}.raw`)), false);
});

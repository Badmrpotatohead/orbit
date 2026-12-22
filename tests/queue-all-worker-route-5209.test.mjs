import assert from 'node:assert/strict';
import test from 'node:test';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const SQLITE_ABI = '130';
const ABI_SKIP = process.versions.modules === SQLITE_ABI
  ? false
  : `better-sqlite3 is compiled for Electron NODE_MODULE_VERSION ${SQLITE_ABI}; plain Node provides ${process.versions.modules}`;
const ROWS_PER_PROJECT = 3_000;

function percentile(values, pct) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * pct))] || 0;
}

function makeQueueDb(path, projects) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, content TEXT, status TEXT,
      created_at TEXT, updated_at TEXT, started_at TEXT, completed_at TEXT,
      coordinator_id INTEGER, metadata TEXT, terminal_reason TEXT, expected_outcome TEXT,
      commit_verified_hash TEXT, reported_commit_hash TEXT, report_seen_at TEXT,
      report_status TEXT, report_summary TEXT, model TEXT, error TEXT,
      root_queue_row_id INTEGER, verdict TEXT, verdict_source TEXT, preflight_json TEXT,
      retries INTEGER, launch_failure_count INTEGER, log_path TEXT, outcome_paths TEXT,
      launch_state TEXT, commit_verified_at TEXT, is_fallback INTEGER, fallback_from INTEGER,
      parent_queue_row_id INTEGER, fallback_attempt INTEGER, authoritative_prompt_number TEXT,
      initial_head TEXT, initial_snapshot_id TEXT, attempt_launch_snapshot_id TEXT,
      pre_approved INTEGER, entry_type TEXT, build_type TEXT, build_track TEXT,
      build_version TEXT, build_number TEXT, review_verdict TEXT, review_text TEXT,
      review_ack INTEGER, review_skipped INTEGER, review_ack_suggested INTEGER,
      review_reconcile_original TEXT, sandbox_session_id TEXT, sandbox_diff_stat TEXT,
      apollo_autopsy TEXT, needs_input_question TEXT, depends_on TEXT, resumed_from_id INTEGER
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY, project TEXT, commit_hash TEXT, queue_row_id INTEGER,
      root_queue_row_id INTEGER, is_task_commit INTEGER
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, content, status, created_at, updated_at, started_at,
      completed_at, coordinator_id, metadata, terminal_reason, expected_outcome,
      commit_verified_hash, reported_commit_hash, report_seen_at, report_status,
      report_summary, model, error, root_queue_row_id, verdict
    ) VALUES (
      @id, @project, @prompt_number, @content, @status, @created_at, @updated_at, @started_at,
      @completed_at, NULL, @metadata, @terminal_reason, 'commit', @commit,
      @commit, @report_seen_at, @report_status, @report_summary, 'codex', @error, @id, @verdict
    )
  `);
  let id = 1;
  db.transaction(() => {
    for (const slug of projects) {
      for (let index = 0; index < ROWS_PER_PROJECT; index += 1) {
        const number = 9000 + id;
        const status = slug === 'orbit' && index === 179 ? 'archived' : index < 30 ? 'running' : index % 7 === 0 ? 'failed' : 'completed';
        const completed = status === 'running' ? null : `2026-07-15 1${String(index % 10).padStart(1, '0')}:00:00`;
        const commit = status === 'completed' ? String(id).padStart(40, 'a') : null;
        insert.run({
          id, project: slug, prompt_number: String(number),
          content: `[Orbit] Prompt #${number} — route fixture ${slug} ${index}\ncomplexity: medium`,
          status, created_at: '2026-07-15 10:00:00', updated_at: completed || '2026-07-15 12:00:00',
          started_at: '2026-07-15 10:01:00', completed_at: completed,
          metadata: JSON.stringify({ title: `Route fixture ${slug} ${index}` }),
          terminal_reason: status === 'completed'
            ? JSON.stringify({ state: 'SHIPPED', finalState: 'SHIPPED', headline: 'Shipped from fixture' })
            : status === 'failed'
              ? JSON.stringify({ state: 'FAILED', finalState: 'FAILED', headline: 'Fixture failure' })
              : null,
          commit, report_seen_at: completed, report_status: status === 'completed' ? 'Shipped' : null,
          report_summary: status === 'completed' ? `Completion summary ${slug} ${index}` : null,
          error: status === 'failed' ? 'fixture failure' : null,
          verdict: status === 'completed' ? 'shipped' : status === 'failed' ? 'failed' : null,
        });
        if (commit) {
          db.prepare('INSERT INTO prompt_commit_ownership (project, commit_hash, queue_row_id, root_queue_row_id, is_task_commit) VALUES (?, ?, ?, ?, 1)')
            .run(slug, commit, id, id);
        }
        id += 1;
      }
    }
  })();
  db.close();
}

function makeQaDb(path, projects) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE qa_runs (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, started_at TEXT,
      completed_at TEXT, pass_count INTEGER, fail_count INTEGER, flaky_count INTEGER,
      skipped_count INTEGER, environment_error_count INTEGER
    )
  `);
  const insert = db.prepare('INSERT INTO qa_runs VALUES (?, ?, ?, ?, ?, 1, 0, 0, 0, 0)');
  let id = 1;
  for (let projectIndex = 0; projectIndex < projects.length; projectIndex += 1) {
    const firstRowId = 1 + projectIndex * ROWS_PER_PROJECT;
    for (let offset = 30; offset < 180; offset += 1) {
      insert.run(id++, projects[projectIndex], String(9000 + firstRowId + offset), '2026-07-15 10:00:00', '2026-07-15 10:05:00');
    }
  }
  db.close();
}

function writeProjectSnapshots(root, orbitConfigDir, slugs) {
  const config = {};
  mkdirSync(join(orbitConfigDir, 'completion-projection'), { recursive: true });
  for (let projectIndex = 0; projectIndex < slugs.length; projectIndex += 1) {
    const slug = slugs[projectIndex];
    const path = join(root, slug);
    mkdirSync(join(path, 'context', 'core'), { recursive: true });
    const firstRowId = 1 + projectIndex * 180;
    const log = [];
    for (let offset = 30; offset < 60; offset += 1) {
      const rowId = firstRowId + offset;
      const number = 9000 + rowId;
      log.push(`## PROMPT #${number} — Fixture completion ${slug} ${offset}\n**Status:** ✅ Shipped\n**Date:** 2026-07-15T12:00:00.000Z\n**Commit:** ${String(rowId).padStart(40, 'a')}\n**Notes:** Completion summary ${slug} ${offset}\n**Queue Row ID:** q${rowId}\n\n---`);
    }
    writeFileSync(join(path, 'COMPLETION_LOG.md'), log.join('\n\n'));
    const entries = Array.from({ length: 300 }, (_, offset) => {
      const rowId = firstRowId + offset;
      const number = 9000 + rowId;
      return {
        number: String(number), status: 'completed', commit: String(rowId).padStart(40, 'a'),
        date: '2026-07-15T12:00:00.000Z', finalState: 'SHIPPED',
        terminalReason: { state: 'SHIPPED', headline: 'Projection shipped' },
        description: `Projection ${slug} ${offset}`,
        agentSummary: `Projection summary ${slug} ${offset}`,
        changedFiles: [`src/${slug}-${offset}.js`], queueRowId: offset < ROWS_PER_PROJECT ? rowId : null,
      };
    });
    writeFileSync(join(orbitConfigDir, 'completion-projection', `${slug}.json`), JSON.stringify({
      schema: 10, slug, head: `head-${slug}`, commits: [{ hash: `head-${slug}` }], entries,
    }));
    if (slug === 'orbit') {
      writeFileSync(join(path, 'context', 'core', 'orbit-reference-delta.md'), '## Pending entries\n\n### One\n### Two\n\n## Applied\n');
    }
    config[slug] = { path, completion_log: 'COMPLETION_LOG.md', display_name: slug.toUpperCase() };
  }
  return config;
}

test('#5209 registered /queue/all handler keeps worker parity and the main loop responsive', { skip: ABI_SKIP }, async t => {
  const root = join(tmpdir(), `orbit-queue-all-5209-${randomUUID()}`);
  const orbitConfigDir = join(root, '.orbit');
  mkdirSync(orbitConfigDir, { recursive: true });
  const slugs = ['orbit', 'alpha', 'beta'];
  assert.equal(slugs.length * ROWS_PER_PROJECT, 9_000, 'default-poll benchmark fixture must retain its 9,000 queue rows');
  makeQueueDb(join(orbitConfigDir, 'queue.db'), slugs);
  makeQaDb(join(orbitConfigDir, 'qa-results.db'), slugs);
  const projects = writeProjectSnapshots(root, orbitConfigDir, slugs);
  writeFileSync(join(orbitConfigDir, 'config.json'), JSON.stringify({
    projectsRoot: root,
    projects,
  }));
  writeFileSync(join(orbitConfigDir, 'verdict-integrity-status.json'), JSON.stringify({ totalDisagreements: 3 }));

  const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = orbitConfigDir;
  t.after(async () => {
    const { resetQueueAllBuildWorkerForTests } = await import('../src/queue-all-build-worker-client.js');
    await resetQueueAllBuildWorkerForTests();
    if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  const { mountQueueRoutes, _invalidateQueueAllDataCachesForTests } = await import('../src/routes/queue.js');
  const { buildQueueAllOffThread } = await import('../src/queue-all-build-worker-client.js');
  let simulateSlowWorker = false;
  let handler = null;
  const app = {
    get(path, ...callbacks) { if (path === '/queue/all') handler = callbacks.at(-1); },
    post() {}, delete() {}, patch() {}, put() {},
  };
  mountQueueRoutes({
    app,
    config: { projects, modelTiers: {} },
    requireLocalhost() {}, requireLocalhostOrToken() {},
    activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
    markDashboardReady() {},
    shouldEscalateLowPromptReview: () => false,
    getExecutionSlotStatus: () => ({
      available: true,
      constraint: null,
      project: { occupied: 0, limit: 3, available: true },
      global: { occupied: 0, limit: 4, available: true },
    }),
    getProjectColor: slug => ({ hex: slug === 'orbit' ? '#123456' : '#654321' }),
    getProjectionExpectedHeads: () => Object.fromEntries(slugs.map(slug => [slug, `head-${slug}`])),
    queueAllBuild: (input, options) => {
      if (simulateSlowWorker) {
        return Promise.reject(Object.assign(new Error('simulated queue/all worker deadline'), { code: 'QUEUE_ALL_WORKER_TIMEOUT' }));
      }
      return buildQueueAllOffThread(input, options);
    },
  });
  assert.equal(typeof handler, 'function', 'registered /queue/all handler was not captured');

  async function invoke(query) {
    let resolveEnd;
    let rejectEnd;
    const ended = new Promise((resolve, reject) => { resolveEnd = resolve; rejectEnd = reject; });
    const headers = new Map();
    const response = {
      statusCode: 200,
      set(name, value) { headers.set(String(name).toLowerCase(), String(value)); return this; },
      status(code) { this.statusCode = code; return this; },
      type(value) { headers.set('content-type', value); return this; },
      end(body) { resolveEnd({ body, headers, statusCode: this.statusCode }); },
      send(body) { resolveEnd({ body: Buffer.from(String(body)), headers, statusCode: this.statusCode }); },
    };
    Promise.resolve(handler({ query, auth: { scope: 'test' }, eventLoopInterval: null }, response)).catch(rejectEnd);
    return ended;
  }

  async function measured(query) {
    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();
    let previous = performance.now();
    let maxTickerGap = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      maxTickerGap = Math.max(maxTickerGap, now - previous - 2);
      previous = now;
    }, 2);
    const started = performance.now();
    const response = await invoke(query);
    const totalMs = performance.now() - started;
    clearInterval(ticker);
    histogram.disable();
    return { response, totalMs, maxGap: Math.max(maxTickerGap, histogram.max / 1e6) };
  }

  const cold = await measured({ activeOnly: 'true', limit: '100' });
  assert.equal(cold.response.statusCode, 200);
  assert.ok(Buffer.isBuffer(cold.response.body));
  const coldPhases = cold.response.headers.get('x-queue-all-phase-timings');
  assert.match(coldPhases, /projectionCacheRead=.*projectionIndex=.*workerSerialization=.*mainReceiptAndSend=/);
  for (const stage of ['prelude', 'workerInputTransfer', 'mainReceiptAndSend']) {
    const value = Number(coldPhases.match(new RegExp(`${stage}=(\\d+)ms`))?.[1] || 0);
    assert.ok(value < 50, `${stage} request-thread stage exceeded 50ms: ${value}ms`);
  }

  // Warm the persistent worker before enforcing the strict event-loop budget.
  await invoke({ activeOnly: 'true', limit: '101' });
  const gaps = [];
  const workerMs = [];
  for (let index = 0; index < 5; index += 1) {
    const run = await measured({ activeOnly: 'true', limit: String(110 + index) });
    gaps.push(run.maxGap);
    workerMs.push(Number(run.response.headers.get('x-queue-all-worker-ms') || 0));
  }
  const stats = { p50: percentile(gaps, 0.50), p95: percentile(gaps, 0.95), max: Math.max(...gaps) };
  assert.ok(stats.max < 50, `main-loop gaps exceeded 50ms: ${JSON.stringify(stats)}`);

  // A mutation invalidates the revision cache. If its replacement worker
  // misses, the route must return the prior complete bytes with explicit stale
  // headers instead of blocking/serializing on the request thread or failing.
  _invalidateQueueAllDataCachesForTests();
  simulateSlowWorker = true;
  const stale = await invoke({ activeOnly: 'true', limit: '100' });
  assert.equal(stale.statusCode, 200);
  assert.equal(stale.headers.get('x-queue-all-stale'), '1');
  assert.equal(stale.headers.get('warning')?.includes('last complete update'), true);
  assert.ok(Buffer.isBuffer(stale.body));

  t.diagnostic(`cold total=${cold.totalMs.toFixed(1)}ms maxGap=${cold.maxGap.toFixed(1)}ms`);
  t.diagnostic(`warm main-loop gap p50=${stats.p50.toFixed(1)}ms p95=${stats.p95.toFixed(1)}ms max=${stats.max.toFixed(1)}ms`);
  t.diagnostic(`9k default-poll worker ms cold=${cold.response.headers.get('x-queue-all-worker-ms')} warm-max=${Math.max(...workerMs)}`);
});

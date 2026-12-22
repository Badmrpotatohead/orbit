import { ensureBenchmarkRunColumns, getBenchmarkJob, markJobFailed, requestJobCancel } from './benchmark-store.js';
import { listJobRuns } from './benchmark-run-store.js';

const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(`Invalid ${name}`);
  return value;
}

function suiteSpec(body, normalizeConfigs) {
  const { tasks, configs, idempotencyKey, review } = body;
  if (!idempotencyKey?.trim?.()) throw invalid('idempotencyKey required');
  if (!Array.isArray(tasks) || !tasks.length || tasks.some(t => !t?.project?.trim?.() || !t.replay_id?.trim?.())
    || new Set(tasks.map(t => t.replay_id)).size !== tasks.length) throw invalid('Distinct replay IDs and projects required');
  if (!Array.isArray(configs) || !configs.length) throw invalid('configs required');
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw invalid('dryRun must be boolean');
  let rows;
  try { rows = normalizeConfigs(configs.map(c => ({ ...c, tier: c.tier ?? c.effort ?? body.effort ?? 'none' }))); }
  catch (error) { throw invalid(error.message); }
  if (rows.some(c => typeof c.label !== 'string') || new Set(rows.map(c => c.label)).size !== rows.length) throw invalid('Distinct config labels required');
  const judges = {};
  for (const field of ['provider', 'model', 'secondProvider', 'secondModel', 'consolidatorProvider', 'consolidatorModel']) {
    if (!review?.[field]?.trim?.()) throw invalid(`review.${field} required`);
    judges[field] = review[field].trim();
  }
  if (judges.model === judges.secondModel) throw invalid('The second evaluator must use a different model');
  const timeouts = body.retryPolicy?.timeouts ?? false;
  if (typeof timeouts !== 'boolean') throw invalid('retryPolicy.timeouts must be boolean');
  return {
    tasks: tasks.map(({ project, replay_id }) => ({ project, replay_id })), configs: rows, review: judges,
    dryRun: body.dryRun === true, effort: body.effort ?? null,
    groupSize: integer(body.groupSize ?? 3, 1, Number.MAX_SAFE_INTEGER, 'groupSize'),
    maxParallelJobs: integer(body.maxParallelJobs ?? 1, 1, Number.MAX_SAFE_INTEGER, 'maxParallelJobs'),
    agenticTimeoutMinutes: integer(body.agenticTimeoutMinutes ?? 25, 1, 60, 'agenticTimeoutMinutes'),
    retryPolicy: { neverStarted: integer(body.retryPolicy?.neverStarted ?? 1, 0, 3, 'neverStarted'), timeouts }
  };
}

function outcome(run, job) {
  const det = run?.det || {};
  const transcript = run?.artifacts?.find(a => a.kind === 'agent-transcript');
  const reason = run?.error || job.error || run?.runReason || run?.failureMode || null;
  let status = 'fail';
  if (!run || (!run.startedAt && (job.status === 'failed' || !run.det)) || transcript?.spawnFailure) status = 'not_started';
  else if (run.failureMode === 'stalled_timeout' || transcript?.timedOut || det.verify?.timedOut) status = 'timeout';
  else if (run.failureMode === 'hard_crash' && det.diffBytes === 0 && det.agentOutput === false &&
    !transcript?.screenTail?.some(s => s.trim()) && det.timeS != null && det.timeS < 120) status = 'not_started';
  else if (run.status === 'done' && det.verify?.passed !== false) status = 'pass';
  const cost = run?.costStatus === 'available' ? det.costUSD ?? det.imputedUSD ?? null : null;
  return {
    runId: run?.id ?? null, status, reason: status === 'pass' ? null : transcript?.spawnFailure || reason || 'No run started',
    benchScore: det.benchScore ?? null, timeS: det.timeS ?? null, inputTokens: det.tokIn ?? null,
    outputTokens: det.tokOut ?? null, cost, cost_status: cost == null ? 'unavailable' : 'available'
  };
}

function group(task, models, kind, reason = null) {
  return { task, models, kind, reason, jobId: null, results: null, reviewAttempts: 0 };
}

function history(state, task, model, jobs) {
  return state.groups.filter(batch => batch.task === task && batch.results?.[model]).map(batch => {
    const cell = batch.results[model];
    const entry = jobs?.get(batch.jobId);
    const run = entry?.runs.get(cell.runId);
    const reverified = run?.det?.verify?.reverifiedAt;
    const updated = reverified ? { ...outcome(run, entry.job), note: 're-verified' } : {};
    if (reverified && cell.executionStatus) updated.executionStatus = updated.status;
    return { ...cell, ...updated, jobId: batch.jobId, kind: batch.kind, requestedReason: batch.reason };
  });
}

function results(state, db) {
  const { spec } = state;
  const jobs = new Map();
  for (const batch of state.groups) {
    if (!batch.jobId || !batch.results || jobs.has(batch.jobId)) continue;
    const job = getBenchmarkJob(db, batch.jobId);
    if (job) jobs.set(batch.jobId, { job, runs: new Map(listJobRuns(db, job.id).map(run => [run.id, run])) });
  }
  const rows = spec.tasks.flatMap((task, taskIndex) => spec.configs.map((config, modelIndex) => {
    const attempts = history(state, taskIndex, modelIndex, jobs);
    const current = attempts.at(-1) || {
      status: ['cancelled', 'failed'].includes(state.status) ? 'not_started' : 'pending',
      reason: state.error || (state.status === 'cancelled' ? 'Suite cancelled' : null)
    };
    return {
      ...task, configLabel: config.label, model: config.model, benchScore: null, primaryQuality: null,
      secondQuality: null, disagreement: false, cost: null, cost_status: 'unavailable', timeS: null,
      inputTokens: null, outputTokens: null, ...current, attempts, attemptCount: attempts.length, retries: Math.max(0, attempts.length - 1)
    };
  }));
  function mean(cells, key) {
    const values = cells.map(c => c[key]).filter(Number.isFinite);
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  }
  const rollups = spec.configs.map(({ label, model }) => {
    const cells = rows.filter(r => r.configLabel === label);
    const completeCost = cells.every(c => c.cost != null);
    return {
      configLabel: label, model, passCount: cells.filter(c => c.status === 'pass').length,
      meanPrimaryQuality: mean(cells, 'primaryQuality'), meanSecondQuality: mean(cells, 'secondQuality'),
      totalTimeS: cells.reduce((s, c) => s + (c.timeS ?? 0), 0),
      totalCost: completeCost ? cells.reduce((s, c) => s + c.cost, 0) : null,
      cost_status: completeCost ? 'available' : 'unavailable'
    };
  });
  return { id: state.id, status: state.status, dryRun: spec.dryRun, rows, rollups };
}

// The server owns this controller. Synchronous checkpoints precede each launch,
// including its job ID, so startup can adopt the same job after an interruption.
export function createSuiteController({ db, normalizeConfigs, preflight, prepareJob, launch, review }) {
  ensureBenchmarkRunColumns(db);
  const active = new Map();
  function read(id) {
    const row = db.prepare('SELECT id,status,state FROM benchmark_suites WHERE id=?').get(id);
    if (!row) throw Object.assign(new Error('Suite not found'), { statusCode: 404 });
    return { ...JSON.parse(row.state), id: row.id, status: row.status };
  }
  function save(state) {
    db.prepare('UPDATE benchmark_suites SET status=?, state=? WHERE id=?').run(state.status, JSON.stringify(state), state.id);
  }
  function enqueueRetries(state) {
    for (let taskIndex = 0; taskIndex < state.spec.tasks.length; taskIndex++) {
      for (let modelIndex = 0; modelIndex < state.spec.configs.length; modelIndex++) {
        const attempts = history(state, taskIndex, modelIndex);
        const last = attempts.at(-1);
        if (!last || ['preflight', 'operator'].includes(last.kind) || last.preflightFailed || last.cancelled) continue;
        const status = last.executionStatus || last.status;
        const used = attempts.filter(a => a.kind === status).length;
        const limit = status === 'not_started' ? state.spec.retryPolicy.neverStarted : status === 'timeout' ? Number(state.spec.retryPolicy.timeouts) : 0;
        if (used < limit) state.groups.push(group(taskIndex, [modelIndex], status, last.reason));
      }
    }
  }
  async function initialize(id) {
    const { spec } = read(id);
    const reasons = await preflight(spec, spec.configs, spec.tasks[0]);
    const state = read(id);
    if (state.status !== 'running' || state.initialized) return;
    const first = [];
    spec.tasks.forEach((_, taskIndex) => {
      const eligible = [];
      reasons.forEach((reason, modelIndex) => {
        if (!reason) eligible.push(modelIndex);
        else first.push({ ...group(taskIndex, [modelIndex], 'preflight'), results: { [modelIndex]: { status: 'not_started', reason } } });
      });
      for (let i = 0; i < eligible.length; i += spec.groupSize) first.push(group(taskIndex, eligible.slice(i, i + spec.groupSize), 'first'));
    });
    for (const batch of state.groups) {
      if (batch.kind === 'operator') batch.after = [
        ...first.flatMap((prior, index) => prior.task === batch.task && prior.models.includes(batch.models[0]) ? [index] : []),
        ...(batch.after || []).map(index => index + first.length),
      ];
    }
    state.groups.unshift(...first);
    state.initialized = true;
    save(state);
  }
  async function execute(id, index) {
    const { groups, spec } = read(id);
    const batch = groups[index];
    const task = spec.tasks[batch.task];
    const configs = batch.models.map(modelIndex => spec.configs[modelIndex]);
    const checkpoint = fields => {
      const latest = read(id);
      Object.assign(latest.groups[index], fields);
      save(latest);
    };
    let jobId = batch.jobId;
    if (!jobId) {
      if (['not_started', 'timeout'].includes(batch.kind)) {
        const [reason] = await preflight(spec, configs, task);
        if (reason) {
          checkpoint({ results: { [batch.models[0]]: { status: 'not_started', reason, preflightFailed: true } } });
          return;
        }
      }
      let create;
      try { create = await prepareJob(spec, task, configs); }
      catch (error) {
        checkpoint({ results: Object.fromEntries(batch.models.map(modelIndex => [modelIndex, { status: 'not_started', reason: error.message }])) });
        return;
      }
      const latest = read(id);
      if (latest.status !== 'running' || latest.groups[index].results) return;
      db.transaction(() => {
        jobId = create();
        db.prepare('UPDATE benchmark_jobs SET suite_id=? WHERE id=?').run(id, jobId);
        checkpoint({ jobId });
      }).immediate();
    }
    let job = getBenchmarkJob(db, jobId);
    if (job.status === 'pending' && read(id).status === 'running') {
      try {
        const result = await launch(jobId, spec, task);
        if (result?.error && getBenchmarkJob(db, jobId).status === 'pending') markJobFailed(db, jobId, result.error);
      } catch (error) {
        markJobFailed(db, jobId, error.message);
      }
      job = getBenchmarkJob(db, jobId);
    }
    if (job.status === 'running') throw new Error(`Benchmark job ${jobId} still has a running owner`);
    const runs = listJobRuns(db, jobId);
    const cells = {};
    for (const [i, modelIndex] of batch.models.entries()) cells[modelIndex] = outcome(runs.find(r => r.configIndex === i), job);
    if (runs.length && read(id).status === 'running') {
      let judged = batch.judged;
      for (let n = batch.reviewAttempts; !judged?.ok && n < 2; n++) {
        checkpoint({ reviewAttempts: n + 1 });
        try { judged = await review(jobId, spec); }
        catch (error) { judged = { ok: false, error: error.message }; }
        checkpoint({ judged });
      }
      for (const [i, modelIndex] of batch.models.entries()) {
        const cell = cells[modelIndex];
        const card = judged?.outcomes?.find(o => o.runId === runs.find(r => r.configIndex === i)?.id);
        cell.primaryQuality = card?.scorecard?.quality ?? null;
        cell.secondQuality = card?.secondScorecard?.quality ?? null;
        cell.disagreement = !!(card?.qualityDisputed || card?.agreement?.disputed);
        if (cell.status !== 'not_started' && !judged?.ok && (!card?.scorecard || !card?.secondScorecard || judged?.consolidation?.consolidateError)) {
          cell.executionStatus = cell.status;
          cell.status = 'review_failed';
          cell.reviewError = judged?.error || 'Review interrupted';
        }
      }
    }
    checkpoint({ results: cells, judged: null });
  }
  function pump(id) {
    const state = read(id);
    if (state.status !== 'running') return;
    const running = active.get(id) || new Set();
    active.set(id, running);
    const start = (key, work) => {
      running.add(key);
      Promise.resolve().then(work).catch(error => {
        const latest = read(id);
        if (latest.status === 'running') { latest.status = 'failed'; latest.error = error.message; save(latest); }
      }).finally(() => {
        running.delete(key);
        if (!running.size) active.delete(id);
        pump(id);
      });
    };
    if (!state.initialized) {
      if (!running.size) start('preflight', () => initialize(id));
      return;
    }
    if (!running.size && state.groups.every(batch => batch.results)) {
      enqueueRetries(state);
      if (state.groups.every(batch => batch.results)) {
        state.status = 'completed';
        active.delete(id);
      }
      save(state);
    }
    const candidates = state.groups.map((batch, index) => ({ batch, index }))
      .filter(({ batch, index }) => !batch.results && !running.has(index));
    const requested = candidates.find(({ batch }) => batch.kind === 'operator');
    // Give an operator the next free slot once prior attempts for this cell
    // and the jobs already in flight at request time have finished.
    if (requested) {
      const dependencies = requested.batch.after || [];
      candidates.sort((left, right) => priority(left.index) - priority(right.index));
      function priority(index) {
        if (dependencies.includes(index)) return 0;
        return index === requested.index ? 1 : 2;
      }
    }
    for (const { batch, index } of candidates) {
      if (running.size >= state.spec.maxParallelJobs) break;
      if (batch.after?.some(previous => !state.groups[previous].results)) continue;
      start(index, () => execute(id, index));
    }
  }
  return {
    create(body) {
      const spec = suiteSpec(body, normalizeConfigs);
      const request = JSON.stringify(spec);
      const existing = db.prepare('SELECT id,request FROM benchmark_suites WHERE request_key=?').get(body.idempotencyKey);
      if (existing) {
        if (existing.request !== request) throw Object.assign(new Error('Idempotency key already used for another suite'), { statusCode: 409 });
        return { id: existing.id, status: read(existing.id).status, replayed: true };
      }
      const id = Number(db.prepare("INSERT INTO benchmark_suites(request_key,request,status,state) VALUES (?,?,'running',?)")
        .run(body.idempotencyKey, request, JSON.stringify({ spec, groups: [], initialized: false })).lastInsertRowid);
      pump(id);
      return { id, status: 'running' };
    },
    status(id) {
      const state = read(id);
      return {
        id: state.id, status: state.status, ...state.spec, error: state.error,
        jobIds: state.groups.map(batch => batch.jobId).filter(Boolean)
      };
    },
    results(id) { return results(read(id), db); },
    cancel(id) {
      const state = read(id);
      if (state.status === 'running') {
        state.status = 'cancelled';
        for (const batch of state.groups) if (batch.jobId && !batch.results) requestJobCancel(db, batch.jobId);
        save(state);
      }
      return { id, status: state.status };
    },
    rerun(id, { replay_id, configLabel, reason }) {
      const state = read(id);
      const taskIndex = state.spec.tasks.findIndex(task => task.replay_id === replay_id);
      const modelIndex = state.spec.configs.findIndex(c => c.label === configLabel);
      if (taskIndex < 0 || modelIndex < 0 || !reason?.trim?.()) throw invalid('Existing cell and rerun reason required');
      if (state.status === 'cancelled' || state.status === 'failed') {
        for (const batch of state.groups) if (!batch.results && !batch.jobId) batch.results = Object.fromEntries(batch.models.map(k => [k, { status: 'not_started', reason: state.error || 'Suite cancelled', cancelled: true }]));
        state.initialized = true;
      }
      const requested = group(taskIndex, [modelIndex], 'operator', reason);
      requested.after = state.groups.flatMap((batch, index) => !batch.results &&
        (active.get(id)?.has(index) || (batch.task === taskIndex && batch.models.includes(modelIndex))) ? [index] : []);
      state.groups.push(requested);
      state.status = 'running';
      delete state.error;
      save(state);
      pump(id);
      return { id, status: state.status };
    },
    resume() { for (const { id } of db.prepare("SELECT id FROM benchmark_suites WHERE status='running'").all()) pump(id); },
  };
}

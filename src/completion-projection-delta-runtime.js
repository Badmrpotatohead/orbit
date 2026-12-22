import { Worker } from 'node:worker_threads';
import { handleCompletionParseTelemetry, recordCompletionParseWorker } from './completion-parse-telemetry.js';
import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import {
  COMPLETION_PROJECTION_ALGORITHM_VERSION,
  CompletionProjectionDeltaController,
  applyProjectionRowsChunked,
  currentProjectionInputHashForRow,
  ensureCompletionProjectionIncrementalSchema,
  refreshProjectionReverseIndexes,
  journalCompletionProjectionInvalidation,
} from './completion-projection-incremental.js';
import { projectPromptNumberCorrectionState } from './prompt-number-correction-ledger.js';
import { regenerateCompletionMarkdownOffThread } from './completion-projection-worker-client.js';
import { normalizeGitPublishPolicy, upstreamPushRequired } from './git-publish-state.js';
import { enqueueCanonicalTrackedChange } from './canonical-tracked-publication.js';

const WORKER_URL = new URL('./completion-projection-delta-worker.js', import.meta.url);

class ProjectionDeltaWorkerClient {
  constructor({ timeoutMs = 120_000 } = {}) {
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 120_000);
    this.worker = null;
    this.active = null;
    this.starts = 0;
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_URL, { type: 'module' });
    recordCompletionParseWorker(worker, { name: 'completion-projection-delta', starts: ++this.starts });
    worker.unref();
    worker.on('message', message => {
      if (handleCompletionParseTelemetry(message)) return;
      if (!this.active || message?.jobId !== this.active.jobId) return;
      const active = this.active;
      this.active = null;
      clearTimeout(active.timer);
      if (message.ok) active.resolve(message.result);
      else active.reject(new Error(message?.error?.message || 'completion projection worker failed'));
    });
    const fail = error => {
      if (this.worker === worker) this.worker = null;
      if (!this.active) return;
      const active = this.active;
      this.active = null;
      clearTimeout(active.timer);
      active.reject(error instanceof Error ? error : new Error(String(error)));
    };
    worker.on('error', fail);
    worker.on('exit', code => {
      recordCompletionParseWorker(worker, { name: 'completion-projection-delta', starts: this.starts, stopped: true });
      if (code !== 0) fail(new Error(`completion projection worker exited with code ${code}`));
      else if (this.worker === worker) this.worker = null;
    });
    this.worker = worker;
    return worker;
  }

  run(op, payload = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (this.active) return Promise.reject(new Error('completion projection worker already has an active immutable batch'));
    const worker = this._ensureWorker();
    const jobId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.active || this.active.jobId !== jobId) return;
        this.active = null;
        const doomed = this.worker;
        this.worker = null;
        void doomed?.terminate();
        reject(new Error(`completion projection worker ${op} timed out; partial output discarded`));
      }, Math.max(1000, Number(timeoutMs) || this.timeoutMs));
      timer.unref?.();
      this.active = { jobId, resolve, reject, timer };
      worker.postMessage({ ...payload, op, jobId });
    });
  }

  async close() {
    const worker = this.worker;
    this.worker = null;
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.reject(new Error('completion projection worker closed'));
      this.active = null;
    }
    if (worker) await worker.terminate();
  }
}

function persistCommitFacts(db, project, facts, auditEpoch) {
  const statement = db.prepare(`
    INSERT INTO completion_projection_commit_facts
      (project,commit_hash,reachable_from_head,subject,body,files_json,run_ids_json,committed_at,computed_at_epoch)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project,commit_hash) DO UPDATE SET
      reachable_from_head=excluded.reachable_from_head,
      subject=excluded.subject,
      body=excluded.body,
      files_json=excluded.files_json,
      run_ids_json=excluded.run_ids_json,
      committed_at=excluded.committed_at,
      computed_at_epoch=excluded.computed_at_epoch
  `);
  const tx = db.transaction(() => {
    for (const fact of facts || []) {
      if (!fact?.commitHash) continue;
      statement.run(
        project,
        fact.commitHash,
        fact.reachableFromHead == null ? null : (fact.reachableFromHead ? 1 : 0),
        fact.subject || null,
        fact.body || null,
        JSON.stringify(fact.files || []),
        fact.runIds?.length ? JSON.stringify(fact.runIds) : null,
        fact.committedAt || null,
        auditEpoch,
      );
    }
  });
  tx();
}

function nextAuditEpoch(db, project) {
  const current = db.prepare(`
    SELECT audit_epoch FROM completion_projection_state WHERE project=?
  `).get(project);
  return Number(current?.audit_epoch || 0) + 1;
}

export function createCompletionProjectionDeltaRuntime({
  dbPath,
  getDb,
  getProject,
  cachePathForProject,
  log = console.log,
  workerTimeoutMs = 120_000,
  gitTimeoutMs = 15_000,
  passDeadlineMs = 120_000,
  onMaintenanceAudit = null,
  admitBackgroundWork = null,
  onBackgroundWorkDeferred = null,
  onSnapshotPublished = null,
  runGit = null,
} = {}) {
  if (!dbPath) throw new TypeError('dbPath is required');
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof getProject !== 'function') throw new TypeError('getProject is required');
  if (typeof cachePathForProject !== 'function') throw new TypeError('cachePathForProject is required');
  const db = getDb();
  ensureCompletionProjectionIncrementalSchema(db);
  const worker = new ProjectionDeltaWorkerClient({ timeoutMs: workerTimeoutMs });
  const reconciledUnknown = new Set();
  let activeProject = null;
  let controller = null;

  async function publishRegistrationMarkdown({ project, projectSlug, entries }) {
    if (!entries?.length) return null;
    if (typeof runGit !== 'function') {
      throw new Error('completion registration publication requires the canonical Git runner');
    }
    const mainPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
    const logRelative = relative(project.path, mainPath).replace(/\\/g, '/');
    if (!logRelative || logRelative.startsWith('../') || logRelative === '..') {
      throw new Error(`completion registration log path must stay inside the project: ${mainPath}`);
    }
    const archiveRelative = logRelative.replace(/\.md$/i, '') + '.archive.md';
    const outcome = await enqueueCanonicalTrackedChange({
      batchKey: 'completion-log',
      projectSlug,
      project: { ...project, slug: projectSlug },
      projectRoot: project.path,
      paths: [logRelative, archiveRelative],
      message: `[orbit skip] completion-registration projection: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} for ${projectSlug}`,
      runGit,
      log,
      mutate: async scratch => {
        const logs = await regenerateCompletionMarkdownOffThread({
          entries,
          mainPath: join(scratch, ...logRelative.split('/')),
        });
        return { changed: logs.mainWritten || logs.archiveWritten };
      },
    });
    if (!outcome?.ok) {
      throw new Error(`completion registration publication failed: ${outcome?.detail || outcome?.reason || 'unknown failure'}`);
    }
    // A different checked-out branch must stay untouched. Only settle against
    // the configured publication ref, including a retry with no log changes.
    const policy = normalizeGitPublishPolicy(project);
    if (upstreamPushRequired(policy) && policy.branch && outcome.commit
        && outcome.sync?.lastReconciliationAction === 'preserved-workspace'
        && outcome.sync.preservationReason === 'unexpected-canonical-branch') {
      const ref = `refs/remotes/${policy.remote || 'origin'}/${policy.branch}`;
      const tip = await runGit(project.path, ['rev-parse', '--verify', ref]);
      if (tip.status === 0 && tip.stdout.trim() === outcome.commit) return outcome;
    }
    if (!['fast-forwarded', 'already-current'].includes(outcome.sync?.lastReconciliationAction)) {
      throw new Error(`completion registration publication did not fast-forward canonical checkout: ${outcome.sync?.error || 'sync unconfirmed'}`);
    }
    return outcome;
  }


  function journalAndInvalidate(descriptor) {
    if (!descriptor?.project) return false;
    if (['completion-projection', 'completion-projection-cache', 'projection-worker'].includes(String(descriptor.source || ''))) {
      return false;
    }
    const invalidationGeneration = journalCompletionProjectionInvalidation(getDb(), descriptor);
    return controller.invalidate({ ...descriptor, invalidationGeneration });
  }

  controller = new CompletionProjectionDeltaController({
    retryDelayMs: 250,
    maxFailuresBeforeAudit: 3,
    admit: admitBackgroundWork,
    onDeferred: onBackgroundWorkDeferred,
    derive: async batch => {
      activeProject = batch.project;
      const project = getProject(batch.project);
      if (!project?.path) throw new Error(`project not configured: ${batch.project}`);
      if (batch.fullAudit) {
        await worker.run('reindex', { dbPath, project: batch.project });
      } else if (batch.rowIds.length) {
        refreshProjectionReverseIndexes(getDb(), batch.project, { rowIds: batch.rowIds });
      }
      const correction = projectPromptNumberCorrectionState({
        ...project,
        slug: project.slug ?? project.name ?? batch.project,
      });
      return worker.run('derive', {
        dbPath,
        project: batch.project,
        projectPath: project.path,
        displayName: project.display_name || null,
        suppressedRanges: correction.suppressedRanges.length ? correction.suppressedRanges : null,
        renumberMap: Object.keys(correction.renumberMap).length ? correction.renumberMap : null,
        foreignCommitHashes: correction.foreignCommitHashes.size ? correction.foreignCommitHashes : null,
        rowIds: batch.rowIds,
        commitHashes: batch.commitHashes,
        fullAudit: batch.fullAudit,
        baseHead: batch.baseHead,
        head: batch.head,
        algorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
        gitTimeoutMs,
        deadlineMs: passDeadlineMs,
      });
    },
    currentInputHash: async (rowId, project) => currentProjectionInputHashForRow(
      getDb(),
      project,
      rowId,
      { algorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION },
    ),
    apply: async (rows, { batch, result }) => {
      const projectConfig = getProject(batch.project);
      const correction = projectPromptNumberCorrectionState({ ...projectConfig,
        slug: projectConfig.slug ?? projectConfig.name ?? batch.project });
      const liveDb = getDb();
      const auditEpoch = batch.fullAudit ? nextAuditEpoch(liveDb, batch.project) : Number(
        liveDb.prepare('SELECT audit_epoch FROM completion_projection_state WHERE project=?').get(batch.project)?.audit_epoch || 0,
      );
      persistCommitFacts(liveDb, batch.project, result?.commitFacts || [], auditEpoch);
      await applyProjectionRowsChunked(liveDb, batch.project, rows, {
        generation: auditEpoch,
        chunkSize: 50,
      });
      liveDb.prepare(`
        INSERT INTO completion_projection_state
          (project,active_generation,audit_epoch,algorithm_version,maintenance_required)
        VALUES (?,?,?,?,0)
        ON CONFLICT(project) DO UPDATE SET
          active_generation=excluded.active_generation,
          audit_epoch=excluded.audit_epoch,
          algorithm_version=excluded.algorithm_version,
          maintenance_required=0
      `).run(
        batch.project,
        auditEpoch,
        auditEpoch,
        COMPLETION_PROJECTION_ALGORITHM_VERSION,
      );
      const snapshot = await worker.run('snapshot', {
        dbPath,
        project: batch.project,
        projectPath: projectConfig.path,
        cachePath: cachePathForProject(batch.project),
        deferCacheWrite: batch.reasons.includes('completion-registration'),
        suppressedRanges: correction.suppressedRanges.length ? correction.suppressedRanges : null,
        renumberMap: Object.keys(correction.renumberMap).length ? correction.renumberMap : null,
        foreignCommitHashes: correction.foreignCommitHashes.size ? correction.foreignCommitHashes : null,
        algorithmVersion: COMPLETION_PROJECTION_ALGORITHM_VERSION,
        gitTimeoutMs,
        deadlineMs: passDeadlineMs,
      });
      if (batch.reasons.includes('completion-registration')) {
        const publication = await publishRegistrationMarkdown({
          project: projectConfig,
          projectSlug: batch.project,
          entries: snapshot.registrationEntries || [],
        });
        if (publication?.commit && snapshot.payload) snapshot.payload.head = publication.commit;
        await worker.run('write-snapshot-cache', {
          cachePath: cachePathForProject(batch.project),
          bytes: `${JSON.stringify(snapshot.payload)}\n`,
        });
        delete snapshot.payload;
        delete snapshot.registrationEntries;
      }
      if (typeof onSnapshotPublished === 'function') {
        try {
          await onSnapshotPublished({ project: batch.project, snapshot });
        } catch (err) {
          log(`[completion-projection] ${batch.project}: published-snapshot listener failed — ${err?.message || err}`);
        }
      }
      // Rows whose cached derivation predates their own last update, plus terminal rows
      // that were never derived at all. Both are invisible in the snapshot: a row
      // projected mid-flight caches as null and is then filtered out of every later
      // snapshot forever. Re-enqueue so the next pass recomputes them.
      //
      // Guarded against a re-enqueue loop: only fire when this pass was not itself the
      // one servicing those rows, so a row that genuinely re-derives to null (a run with
      // no completion entry) cannot spin.
      const staleRowIds = [...new Set(snapshot?.staleRowIds || [])]
        .filter(rowId => !rows.some(row => Number(row.id) === Number(rowId)));
      if (staleRowIds.length) {
        log(`[completion-projection] ${batch.project}: ${staleRowIds.length} row(s) have a derivation older than the row itself; re-deriving`);
        journalAndInvalidate({
          project: batch.project,
          rowIds: staleRowIds,
          reason: 'row-cache-older-than-row',
        });
      }
      // Commits this repository does not contain — typically another project's hash that
      // reached this batch. They used to fail the whole pass ("git show failed: bad
      // object"), discarding every row in it and retrying into the same wall forever.
      // They are now skipped by the worker; purge them here so a later invalidation
      // cannot re-request the same unresolvable object.
      const missing = [...new Set(result?.missingCommitHashes || [])];
      const missingSet = new Set(missing);
      if (missing.length) {
        log(`[completion-projection] ${batch.project}: skipped ${missing.length} commit(s) not present in this repository — ${missing.map(h => h.slice(0, 8)).join(', ')}`);
        try {
          const stmt = liveDb.prepare('DELETE FROM completion_projection_pending WHERE project=? AND kind=? AND value=?');
          for (const hash of missing) stmt.run(batch.project, 'commit', hash);
        } catch (err) {
          log(`[completion-projection] ${batch.project}: could not purge unresolvable commits — ${err?.message || err}`);
        }
      }
      // Worker results are an external boundary. Keep the runtime defensive:
      // even if a future worker regression returns an absent hash in both
      // collections, a confirmed-missing commit must never schedule a full
      // all-history audit.
      const unknown = [...new Set(result?.unknownCommitHashes || [])]
        .filter(hash => !missingSet.has(hash));
      if (unknown.length && !batch.fullAudit) {
        const key = `${batch.project}:${unknown.sort().join(',')}`;
        if (!reconciledUnknown.has(key)) {
          reconciledUnknown.add(key);
          // Unknown means the commit exists but the current reverse index cannot
          // associate it with a queue row. Rebuild that index off-thread and
          // retry only these hashes once. A full row audit cannot manufacture a
          // missing queue row, and was turning interactive/unowned commits into
          // 5,000-row Git storms on every boot.
          await worker.run('reindex', { dbPath, project: batch.project });
          journalAndInvalidate({
            project: batch.project,
            commitHashes: unknown,
            reason: 'bounded-unknown-commit-reconciliation',
          });
        }
      }
      if (result?.movementAudit && !batch.fullAudit) {
        journalAndInvalidate({
          project: batch.project,
          fullAudit: true,
          reason: result.movementAudit,
          historyMovement: result.movementAudit,
        });
      }
      if (batch.invalidationGeneration > 0 && rows.length === (result?.rows?.length || 0)) {
        liveDb.prepare(`
          DELETE FROM completion_projection_pending
           WHERE project=? AND generation<=?
        `).run(batch.project, batch.invalidationGeneration);
      }
    },
    onRepeatedFailure: async details => {
      getDb().prepare(`
        INSERT INTO completion_projection_state
          (project,active_generation,audit_epoch,algorithm_version,maintenance_required)
        VALUES (?,0,0,?,1)
        ON CONFLICT(project) DO UPDATE SET maintenance_required=1
      `).run(details.project, COMPLETION_PROJECTION_ALGORITHM_VERSION);
      log(`[completion-projection] ${details.project}: worker failed repeatedly; explicit maintenance audit required`);
      await onMaintenanceAudit?.(details);
    },
    onPass: pass => {
      try {
        getDb().prepare(`
          UPDATE completion_projection_state SET last_pass_json=? WHERE project=?
        `).run(JSON.stringify(pass), pass.project);
      } catch { /* telemetry persistence is best-effort */ }
      log(
        `[completion-projection] project=${pass.project || 'unknown'}`
        + ` reasons=${pass.reasons.join(',') || 'unknown'}`
        + ` rows=${pass.rowsRederived} cache_hits=${pass.cacheHits}`
        + ` unique_commits=${pass.uniqueCommitsInspected} git_calls=${pass.gitCallCount}`
        + ` stale=${pass.staleResultsDiscarded} pending=${pass.pendingCount}`
        + ` duration_ms=${Math.round(pass.durationMs)} applied=${pass.applied}`
        // The failing pass records its exception on pass.error and this line
        // then dropped it, so 2,257 consecutive orbit failures produced not one
        // diagnosable message anywhere in the log. Without this there is nothing
        // to act on but "applied=false".
        + (pass.error ? ` error=${String(pass.error).slice(0, 500)}` : ''),
      );
    },
  });

  // Crash recovery: unfinished descriptors stay journaled until the complete
  // serving snapshot is atomically published. Rehydrate them on process start.
  const pendingRows = db.prepare(`
    SELECT project,kind,value,generation,reason
      FROM completion_projection_pending
     ORDER BY project,generation,kind,value
  `).all();
  const recovered = new Map();
  for (const pending of pendingRows) {
    if (!getProject(pending.project)) continue;
    if (!recovered.has(pending.project)) {
      recovered.set(pending.project, {
        project: pending.project,
        rowIds: [],
        commitHashes: [],
        fullAudit: false,
        snapshotRefresh: false,
        auditReasons: new Set(),
        reasons: new Set(),
        invalidationGeneration: 0,
      });
    }
    const descriptor = recovered.get(pending.project);
    if (pending.kind === 'row') descriptor.rowIds.push(Number(pending.value));
    if (pending.kind === 'commit') descriptor.commitHashes.push(pending.value);
    if (pending.kind === 'audit') {
      descriptor.fullAudit = true;
      if (pending.reason) descriptor.auditReasons.add(pending.reason);
    }
    if (pending.kind === 'snapshot') descriptor.snapshotRefresh = true;
    if (pending.reason) descriptor.reasons.add(pending.reason);
    descriptor.invalidationGeneration = Math.max(descriptor.invalidationGeneration, Number(pending.generation || 0));
  }
  for (const descriptor of recovered.values()) {
    const state = db.prepare(`
      SELECT algorithm_version FROM completion_projection_state WHERE project=?
    `).get(descriptor.project);
    const scopedRecovery = descriptor.rowIds.length > 0 || descriptor.commitHashes.length > 0;
    const boundedAuditReasons = [...descriptor.auditReasons].every(reason => [
      'bounded-unknown-commit-reconciliation',
      'external-head-poll',
    ].includes(reason));
    if (
      descriptor.fullAudit
      && scopedRecovery
      && boundedAuditReasons
      && Number(state?.algorithm_version || 0) === COMPLETION_PROJECTION_ALGORITHM_VERSION
    ) {
      descriptor.fullAudit = false;
      log(`[completion-projection] ${descriptor.project}: downgraded recovered bounded audit to scoped reconciliation`);
    }
    const recoveredDescriptor = { ...descriptor };
    delete recoveredDescriptor.auditReasons;
    controller.invalidate({
      ...recoveredDescriptor,
      reason: [...descriptor.reasons].join(',') || 'crash-recovery',
      source: 'queue-db-recovery',
    });
  }

  return {
    invalidate(descriptor) {
      return journalAndInvalidate(descriptor);
    },
    manualFullAudit(project, reason = 'manual-full-audit') {
      log(`[completion-projection] ${project}: explicit full audit queued`);
      return journalAndInvalidate({ project, fullAudit: true, reason });
    },
    diagnostics() {
      return { ...controller.diagnostics(), activeProject, telemetry: [...controller.telemetry] };
    },
    notifyPressureSample() {
      return controller.notifyAdmissionChanged();
    },
    whenIdle() {
      return controller.whenIdle();
    },
    async close() {
      controller.stop();
      await worker.close();
    },
  };
}

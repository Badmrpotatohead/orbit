// ============================================================
// Orbit — OrbitNativeCoordinator
// ============================================================
// Native coordinator backend: executes subtasks in parallel
// git worktrees using Claude Code CLI, respecting phase ordering
// and max_parallel caps.
//
// Phase ordering guarantee: all subtasks in phase N must reach a
// terminal state (completed/failed/skipped) before phase N+1 starts.
//
// max_parallel guarantee: at most max_parallel subtasks run
// simultaneously within a phase. If a phase has more subtasks than
// max_parallel, they are executed in sequential waves.
//
// Failed subtasks do NOT kill sibling subtasks — each runs to its
// own terminal state regardless of siblings' outcomes.

import { spawn } from '../managed-child-process.js';
import { VENDOR_DEFAULT_MODEL_IDS } from '../apollo-model-catalog.js';
import { applyOrbitClaudeConfig } from '../agent-config-isolation.js';
import { existsSync } from 'node:fs';
import { join, dirname, basename, resolve as resolvePath } from 'node:path';
import { CoordinatorBackend } from './CoordinatorBackend.js';
import { updateSubtaskStatus, updateCoordinatorIntegrationBranch, getSubtasksByCoordinator, getDb } from '../queue.js';
import { buildResult, writeResultFileAtomic } from '../run-result.js';
import { isAuditPromptRequiringArtifact } from '../queue-finalization.js';
import { parsePromptNumberFromContent as parsePromptNumber } from '../prompt-numbering.js';
import { tryResolveExemptMergeConflictAsync } from '../completion-log-exempt-merge.js';
import { runGitInWorker } from '../git-executor.js';
import { removeOwnedWorktree } from '../worktree-removal-authority.js';

// Per-coordinator merge locks — ensures only one merge runs at a time
// for a given coordinator, preventing concurrent git merge races.
const _mergeLocks = new Map(); // coordinatorId → Promise

class OrbitNativeCoordinator extends CoordinatorBackend {
  /**
   * @param {{ claudePath?: string }} config
   */
  constructor(config = {}) {
    super();
    this.claudePath = config.claudePath || 'claude';
    // subtaskId → ChildProcess (for timeout kill)
    this._activeChildren = new Map();
    // subtaskIds killed by watchdog (set before child closes)
    this._timedOutSubtasks = new Set();
  }

  /**
   * Execute subtasks grouped by phase, respecting max_parallel caps.
   * Yields SubtaskEvents for each state change.
   *
   * @param {import('./CoordinatorBackend.js').Subtask[]} subtasks
   * @param {import('./CoordinatorBackend.js').ExecutionOptions} options
   * @yields {import('./CoordinatorBackend.js').SubtaskEvent}
   */
  async *execute(subtasks, options) {
    const { maxParallel = 4, coordinatorId, projectPath, timeoutMinutes = 15 } = options;
    const timeoutMs = timeoutMinutes * 60_000;

    // ── Create integration branch before any subtask work ──
    const branchResult = await this._createIntegrationBranch(projectPath, coordinatorId, options.baseCommit);
    if (!branchResult.ok) {
      throw new Error(`Integration branch creation failed: ${branchResult.error}`);
    }

    // Group subtasks by phase
    const phases = new Map(); // phase → subtask[]
    for (const st of subtasks) {
      if (!phases.has(st.phase)) phases.set(st.phase, []);
      phases.get(st.phase).push(st);
    }
    const sortedPhaseNums = [...phases.keys()].sort((a, b) => a - b);

    console.log(`[coordinator:${coordinatorId}] Starting: ${subtasks.length} subtasks across ${sortedPhaseNums.length} phase(s), max_parallel=${maxParallel}, timeout=${timeoutMinutes}min`);

    // ── Watchdog: poll every 60s, kill subtasks that exceed timeoutMs ──
    const watchdogInterval = setInterval(() => {
      this._checkTimeouts(coordinatorId, timeoutMs);
    }, 60_000);

    try {
      for (const phaseNum of sortedPhaseNums) {
        const phaseSubtasks = phases.get(phaseNum);
        console.log(`[coordinator:${coordinatorId}] Phase ${phaseNum}: ${phaseSubtasks.length} subtask(s)`);

        // #840-G: honor intra-phase depends_on. Before this change, a phase
        // with `depends_on: [0]` on subtask 1 would still kick off subtasks
        // 0 and 1 in the same parallel wave and race each other. Now we
        // compute a topological wave-by-wave schedule inside the phase:
        // each wave runs all subtasks whose dependencies (within this
        // phase) have already completed. Deps pointing outside the phase
        // are trusted to have been satisfied by earlier phases.
        const phaseIdSet = new Set(phaseSubtasks.map(s => s.id));
        const parseDeps = (raw) => {
          if (Array.isArray(raw)) return raw;
          if (typeof raw === 'string' && raw) {
            try { const p = JSON.parse(raw); return Array.isArray(p) ? p : []; } catch { return []; }
          }
          return [];
        };
        // depIdx: for each subtask in this phase, the set of intra-phase
        // subtask IDs it waits on (cross-phase deps dropped — assumed satisfied).
        const depIdx = new Map();
        for (const st of phaseSubtasks) {
          const intraDeps = parseDeps(st.depends_on).filter(id => phaseIdSet.has(id));
          depIdx.set(st.id, new Set(intraDeps));
        }
        const doneIds = new Set();
        const pendingSubtasks = [...phaseSubtasks];
        let waveNum = 0;
        while (pendingSubtasks.length > 0) {
          waveNum++;
          const readyIdx = [];
          for (let i = 0; i < pendingSubtasks.length; i++) {
            const st = pendingSubtasks[i];
            const deps = depIdx.get(st.id);
            let allDone = true;
            for (const d of deps) { if (!doneIds.has(d)) { allDone = false; break; } }
            if (allDone) readyIdx.push(i);
          }
          if (readyIdx.length === 0) {
            // Dependency cycle or unresolved cross-phase ref — force-run
            // remaining subtasks in original order rather than stall forever.
            console.warn(`[coordinator:${coordinatorId}] Phase ${phaseNum} wave ${waveNum}: cycle or unresolved deps in [${pendingSubtasks.map(s => s.id).join(', ')}] — running remainder in insertion order`);
            for (let i = 0; i < pendingSubtasks.length; i++) readyIdx.push(i);
          }
          const ready = readyIdx.map(i => pendingSubtasks[i]);
          // Remove from pending (reverse order so indexes stay valid).
          for (const i of [...readyIdx].sort((a, b) => b - a)) pendingSubtasks.splice(i, 1);

          // Still apply max_parallel to the ready set.
          for (let i = 0; i < ready.length; i += maxParallel) {
            const wave = ready.slice(i, i + maxParallel);
            console.log(`[coordinator:${coordinatorId}] Phase ${phaseNum} wave ${waveNum}.${Math.floor(i / maxParallel) + 1}: subtasks [${wave.map(s => s.id).join(', ')}]`);

            const waveResults = await Promise.all(wave.map(st => this._runSubtask(st, options)));
            for (const events of waveResults) {
              for (const event of events) { yield event; }
            }
            for (const st of wave) doneIds.add(st.id);
            console.log(`[coordinator:${coordinatorId}] Phase ${phaseNum} wave ${waveNum}.${Math.floor(i / maxParallel) + 1} complete`);
          }
        }

        console.log(`[coordinator:${coordinatorId}] Phase ${phaseNum} complete`);
      }
    } finally {
      clearInterval(watchdogInterval);
    }

    console.log(`[coordinator:${coordinatorId}] All phases complete`);
  }

  /**
   * Watchdog tick: check all running subtasks for this coordinator.
   * If any have exceeded the timeout, kill their process and mark as timeout.
   * @param {number} coordinatorId
   * @param {number} timeoutMs
   */
  _checkTimeouts(coordinatorId, timeoutMs) {
    const now = Date.now();
    let subtasks;
    try {
      subtasks = getSubtasksByCoordinator(coordinatorId);
    } catch { return; }

    for (const st of subtasks) {
      if (st.status !== 'running') continue;
      if (!st.started_at) continue;
      const elapsed = now - new Date(st.started_at).getTime();
      if (elapsed < timeoutMs) continue;

      const elapsedMin = Math.round(elapsed / 60_000);
      console.log(`[coordinator:${coordinatorId}] Subtask #${st.id} timed out after ${elapsedMin}min — killing`);

      // Kill child process if tracked
      const child = this._activeChildren.get(st.id);
      if (child) {
        try { child.kill('SIGTERM'); } catch { /* already dead */ }
        // If SIGTERM doesn't work, force-kill after 5s
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 5_000);
      }

      // Mark as timed out before child.close fires
      this._timedOutSubtasks.add(st.id);
      try {
        updateSubtaskStatus(st.id, 'timeout', {
          errorMessage: `Timed out after ${elapsedMin} minutes (limit: ${Math.round(timeoutMs / 60_000)}min)`,
        });
      } catch { /* ignore DB errors */ }
    }
  }

  // ── Internal helpers ────────────────────────────────────────────────────────

  /**
   * Create the integration branch for this coordinator from base_commit.
   * If the branch already exists (resume scenario), reuses it.
   * Updates the coordinator record with the branch name.
   *
   * @param {string} projectPath
   * @param {number} coordinatorId
   * @param {string} baseCommit
   * @returns {{ ok: boolean, branch?: string, error?: string }}
   */
  async _createIntegrationBranch(projectPath, coordinatorId, baseCommit) {
    const branch = `feature/coordinator-${coordinatorId}`;

    try {
      // Check if branch already exists (resume scenario)
      const check = await runGitInWorker(process.cwd(), ['-C', projectPath, 'rev-parse', '--verify', branch], {
        encoding: 'utf8', timeout: 5_000, label: 'coordinator-create-integration-check',
      });

      if (check.status === 0) {
        console.log(`[coordinator:${coordinatorId}] Integration branch ${branch} already exists — reusing`);
        updateCoordinatorIntegrationBranch(coordinatorId, branch);
        return { ok: true, branch };
      }

      // Create branch from base_commit
      const create = await runGitInWorker(process.cwd(), ['-C', projectPath, 'branch', branch, baseCommit], {
        encoding: 'utf8', timeout: 10_000, label: 'coordinator-create-integration-branch',
      });

      if (create.status !== 0) {
        return { ok: false, error: (create.stderr || create.stdout || 'Unknown git error').trim() };
      }

      console.log(`[coordinator:${coordinatorId}] Created integration branch ${branch} from ${baseCommit}`);
      updateCoordinatorIntegrationBranch(coordinatorId, branch);
      return { ok: true, branch };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Run a single subtask: create worktree, spawn Claude Code, merge result, update DB.
   * Errors in any step mark the subtask as failed without throwing — sibling
   * subtasks in the same wave are never cancelled.
   *
   * @param {object} subtask
   * @param {object} options
   * @returns {Promise<Array<import('./CoordinatorBackend.js').SubtaskEvent>>}
   */
  async _runSubtask(subtask, options) {
    const { projectPath, coordinatorId, model, sharedContext, baseCommit } = options;
    const events = [];
    const branchName = this._makeBranchName(subtask, coordinatorId);
    const worktreePath = this._computeWorktreePath(projectPath, coordinatorId, subtask.id);
    let headBefore = null;
    let promptContent = subtask.prompt;

    console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id} "${subtask.title}": starting`);

    try {
      // 1. Compute paths and create worktree (branching from base_commit)
      const wtResult = await this._createSubtaskWorktree(projectPath, worktreePath, branchName, baseCommit);
      if (!wtResult.ok) throw new Error(`Worktree creation failed: ${wtResult.error}`);

      console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: worktree at ${worktreePath}`);
      headBefore = await this._getLastCommit(worktreePath);

      // 2. Mark subtask running in DB
      updateSubtaskStatus(subtask.id, 'running', {
        worktreePath,
        startedAt: new Date().toISOString(),
      });
      events.push({ type: 'started', subtaskId: subtask.id });

      // 3. Build prompt (prepend shared context if provided)
      if (sharedContext) {
        promptContent = `${sharedContext}\n\n---\n\n${promptContent}`;
      }

      // 4. Spawn Claude Code in worktree and wait for exit
      const exitCode = await this._spawnClaude(subtask.id, coordinatorId, worktreePath, promptContent, model);

      // 4b. Check if watchdog timed this subtask out (DB already updated)
      if (this._timedOutSubtasks.has(subtask.id)) {
        this._timedOutSubtasks.delete(subtask.id);
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: timed out (watchdog)`);
        this._writeSubtaskRunResult(subtask, options, {
          exitCode: null,
          signal: null,
          headBefore,
          headAfter: await this._getLastCommit(worktreePath),
          commits: [],
        });
        events.push({ type: 'timeout', subtaskId: subtask.id });
        return events;
      }

      // 5. Record result
      const commitHash = await this._getLastCommit(worktreePath);
      this._writeSubtaskRunResult(subtask, options, {
        exitCode,
        signal: null,
        headBefore,
        headAfter: commitHash,
        commits: exitCode === 0 && commitHash
          ? [{ hash: commitHash, message: '', committedAt: null }]
          : [],
      });

      if (exitCode === 0) {
        // 6. Merge subtask branch into integration branch (serialized)
        const mergeResult = await this._mergeSubtaskIntoIntegration(
          projectPath, coordinatorId, branchName, subtask.title,
        );

        if (mergeResult.ok) {
          console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: completed + merged (commit=${commitHash || 'none'})`);
          updateSubtaskStatus(subtask.id, 'completed', { commitHash });
          events.push({ type: 'completed', subtaskId: subtask.id, commitHash });
        } else {
          const errMsg = `Merge conflict: ${mergeResult.error}`;
          console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: merge failed — ${errMsg}`);
          updateSubtaskStatus(subtask.id, 'failed', { errorMessage: errMsg });
          events.push({ type: 'failed', subtaskId: subtask.id, error: errMsg });
        }
      } else {
        const errMsg = `Claude Code exited with code ${exitCode}`;
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: failed — ${errMsg}`);
        updateSubtaskStatus(subtask.id, 'failed', { errorMessage: errMsg });
        events.push({ type: 'failed', subtaskId: subtask.id, error: errMsg });
      }
    } catch (err) {
      console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: error — ${err.message}`);
      this._writeSubtaskRunResult(subtask, options, {
        exitCode: null,
        signal: null,
        headBefore,
        headAfter: existsSync(worktreePath) ? await this._getLastCommit(worktreePath) : null,
        commits: [],
      });
      try { updateSubtaskStatus(subtask.id, 'failed', { errorMessage: err.message }); } catch { /* ignore */ }
      events.push({ type: 'failed', subtaskId: subtask.id, error: err.message });
    }

    return events;
  }

  _resolveSubtaskQueueRow(subtask, coordinatorId) {
    try {
      const db = getDb();
      const queueEntryId = Number(subtask?.queue_entry_id || 0);
      if (queueEntryId) {
        const row = db.prepare('SELECT * FROM prompts WHERE id = ? LIMIT 1').get(queueEntryId);
        if (row) return row;
      }
      const linked = db.prepare(`
        SELECT p.*
        FROM subtasks s
        JOIN prompts p ON p.id = s.queue_entry_id
        WHERE s.id = ?
        LIMIT 1
      `).get(subtask.id);
      if (linked) return linked;
      const coordId = Number(subtask?.coordinator_id || coordinatorId || 0);
      if (coordId && subtask?.prompt) {
        return db.prepare(`
          SELECT *
          FROM prompts
          WHERE coordinator_id = ? AND content = ?
          ORDER BY id DESC
          LIMIT 1
        `).get(coordId, subtask.prompt) || null;
      }
    } catch { /* mapping best-effort */ }
    return null;
  }

  _writeSubtaskRunResult(subtask, options, facts) {
    try {
      const { projectPath, coordinatorId } = options || {};
      const projectRoot = resolvePath(projectPath);
      const row = this._resolveSubtaskQueueRow(subtask, coordinatorId);
      if (!row?.id) {
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: result-file skipped — no linked prompt row`);
        return null;
      }
      const finalPath = join(projectRoot, '.orbit', 'runs', `${row.id}.result.json`);
      if (existsSync(finalPath)) {
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: result-file already exists for queue row ${row.id} — preserving`);
        return finalPath;
      }
      const question = row.needs_input_question || null;
      const answer = row.needs_input_answer || null;
      const resultObj = buildResult({
        queueRowId: row.id,
        promptNumber: row.prompt_number || parsePromptNumber(row.content) || null,
        exitCode: facts?.exitCode ?? null,
        signal: facts?.signal || null,
        headBefore: facts?.headBefore || null,
        headAfter: facts?.headAfter || null,
        commits: facts?.commits || [],
        expectsCommit: isAuditPromptRequiringArtifact(row.content || ''),
        needsInput: { pending: !!(question && !answer), question: question || null },
        agentSummary: null,
      });
      const writtenPath = writeResultFileAtomic(row.id, resultObj, projectRoot);
      console.log(`[coordinator:${coordinatorId}] Subtask #${subtask.id}: wrote result file ${writtenPath} for queue row ${row.id}`);
      return writtenPath;
    } catch (err) {
      console.log(`[coordinator:${options?.coordinatorId}] Subtask #${subtask?.id}: result-file write failed (non-fatal) — ${err.message}`);
      return null;
    }
  }

  /**
   * Generate the branch name for a subtask worktree.
   * Uses the spec-mandated pattern: feature/coord-{coordinatorId}-sub-{subtaskId}
   */
  _makeBranchName(subtask, coordinatorId) {
    return `feature/coord-${coordinatorId}-sub-${subtask.id}`;
  }

  /**
   * Compute the filesystem path for a subtask's worktree.
   * Pattern: {project_path}/.worktrees/coord-{coordinatorId}-sub-{subtaskId}
   */
  _computeWorktreePath(projectPath, coordinatorId, subtaskId) {
    return join(resolvePath(projectPath), '.worktrees', `coord-${coordinatorId}-sub-${subtaskId}`);
  }

  /**
   * Create a git worktree for a subtask, branching from base_commit.
   * If the path already exists (restart recovery), reuses it without re-creating.
   * @param {string} projectPath
   * @param {string} worktreePath
   * @param {string} branchName
   * @param {string} baseCommit - the commit to branch from (NOT the integration branch)
   * @returns {{ ok: boolean, error?: string }}
   */
  async _createSubtaskWorktree(projectPath, worktreePath, branchName, baseCommit) {
    try {
      if (existsSync(worktreePath)) {
        console.log(`[coordinator] Worktree already exists at ${worktreePath} — reusing (restart recovery)`);
        return { ok: true };
      }

      const result = await runGitInWorker(
        projectPath, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit],
        { encoding: 'utf8', timeout: 30_000, label: 'coordinator-create-subtask-worktree' },
      );

      if (result.status !== 0) {
        return { ok: false, error: (result.stderr || result.stdout || 'Unknown git error').trim() };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Spawn Claude Code in a worktree with the given prompt and wait for exit.
   * @returns {Promise<number>} exit code (0 = success)
   */
  _spawnClaude(subtaskId, coordinatorId, worktreePath, promptContent, model) {
    return new Promise((resolve) => {
      const args = [
        '--print',
        '--output-format', 'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
      ];
      args.push('--model', model || VENDOR_DEFAULT_MODEL_IDS.anthropic);

      console.log(`[coordinator:${coordinatorId}] Subtask #${subtaskId}: spawning ${this.claudePath} in ${worktreePath}`);

      let child;
      try {
        const env = { ...process.env };
        applyOrbitClaudeConfig(env, { isolationEnv: {} });
        child = spawn(this.claudePath, args, {
          cwd: worktreePath,
          stdio: 'pipe',
          ...(process.platform === 'win32' && { windowsHide: true }),
          env,
        });
      } catch (err) {
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtaskId}: spawn error — ${err.message}`);
        resolve(1);
        return;
      }

      // Register for watchdog / external kill
      this._activeChildren.set(subtaskId, child);

      // Write prompt to stdin then close
      try { child.stdin.write(promptContent + '\n', 'utf8'); } catch { /* ignore */ }
      try { child.stdin.end(); } catch { /* ignore */ }

      // Drain stdout/stderr to prevent backpressure deadlocks
      child.stdout?.on('data', () => {});
      child.stderr?.on('data', () => {});

      child.on('close', (code) => {
        this._activeChildren.delete(subtaskId);
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtaskId}: claude exited code=${code ?? 0}`);
        resolve(code ?? 0);
      });

      child.on('error', (err) => {
        this._activeChildren.delete(subtaskId);
        console.log(`[coordinator:${coordinatorId}] Subtask #${subtaskId}: process error — ${err.message}`);
        resolve(1);
      });
    });
  }

  /**
   * Get the HEAD commit hash from a worktree directory.
   * Returns null if not available.
   */
  async _getLastCommit(worktreePath) {
    try {
      const result = await runGitInWorker(worktreePath, ['rev-parse', 'HEAD'], {
        encoding: 'utf8', timeout: 5_000, label: 'coordinator-last-commit',
      });
      if (result.status === 0) return result.stdout.trim().slice(0, 40) || null;
    } catch { /* ignore */ }
    return null;
  }

  /**
   * Merge a subtask branch into the integration branch.
   * Serialized via per-coordinator lock to prevent concurrent git merge races.
   *
   * @param {string} projectPath
   * @param {number} coordinatorId
   * @param {string} subtaskBranch
   * @param {string} subtaskTitle
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async _mergeSubtaskIntoIntegration(projectPath, coordinatorId, subtaskBranch, subtaskTitle) {
    // Serialize merges: wait for any in-flight merge for this coordinator
    const existing = _mergeLocks.get(coordinatorId);
    if (existing) {
      try { await existing; } catch { /* ignore prior errors */ }
    }

    // Create and store a new lock promise
    let releaseLock;
    const lockPromise = new Promise((resolve) => { releaseLock = resolve; });
    _mergeLocks.set(coordinatorId, lockPromise);

    try {
      const integrationBranch = `feature/coordinator-${coordinatorId}`;

      // Save current branch to restore after merge
      const origBranch = await runGitInWorker(process.cwd(), ['-C', projectPath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8', timeout: 5_000, label: 'coordinator-merge-original-branch',
      });
      const originalBranch = origBranch.status === 0 ? origBranch.stdout.trim() : null;

      // Checkout integration branch
      const checkout = await runGitInWorker(process.cwd(), ['-C', projectPath, 'checkout', integrationBranch], {
        encoding: 'utf8', timeout: 10_000, label: 'coordinator-merge-checkout-integration',
      });
      if (checkout.status !== 0) {
        return { ok: false, error: `Failed to checkout ${integrationBranch}: ${(checkout.stderr || '').trim()}` };
      }

      // Merge subtask branch
      const merge = await runGitInWorker(process.cwd(), [
        '-C', projectPath, 'merge', subtaskBranch, '--no-ff', '-m', `Subtask: ${subtaskTitle}`,
      ], { encoding: 'utf8', timeout: 30_000, label: 'coordinator-merge-subtask' });

      if (merge.status !== 0) {
        // #4367 — if the merge conflict is confined to the append-only completion
        // logs, auto-resolve (accept destination version) and finish the merge
        // instead of aborting. Never masks a real conflict: any non-exempt file
        // present means resolved=false and we abort exactly as before.
        const exemptResolve = await tryResolveExemptMergeConflictAsync(
          (args, timeout = 10_000) => runGitInWorker(process.cwd(), ['-C', projectPath, ...args], {
            encoding: 'utf8', timeout, label: 'coordinator-merge-exempt-resolution',
          }),
        );
        if (!exemptResolve.resolved) {
          const conflicts = exemptResolve.conflicts.length ? exemptResolve.conflicts : ['unknown'];

          // Abort the failed merge
          await runGitInWorker(process.cwd(), ['-C', projectPath, 'merge', '--abort'], {
            encoding: 'utf8', timeout: 10_000, label: 'coordinator-merge-abort',
          });

          // Return to original branch
          if (originalBranch) {
            await runGitInWorker(process.cwd(), ['-C', projectPath, 'checkout', originalBranch], {
              encoding: 'utf8', timeout: 10_000, label: 'coordinator-merge-restore-after-failure',
            });
          }

          return { ok: false, error: `Conflicted files: ${conflicts.join(', ')}` };
        }
        console.log(`[coordinator:${coordinatorId}] Merge conflict in ${subtaskBranch} confined to completion logs (${exemptResolve.exempt.join(', ')}); auto-resolved and committed`);
        // fall through to the success path below
      }

      // Return to original branch
      if (originalBranch) {
        await runGitInWorker(process.cwd(), ['-C', projectPath, 'checkout', originalBranch], {
          encoding: 'utf8', timeout: 10_000, label: 'coordinator-merge-restore',
        });
      }

      console.log(`[coordinator:${coordinatorId}] Merged ${subtaskBranch} into ${integrationBranch}`);
      return { ok: true };
    } finally {
      releaseLock();
      // Clean up lock if this was the last one
      if (_mergeLocks.get(coordinatorId) === lockPromise) {
        _mergeLocks.delete(coordinatorId);
      }
    }
  }

  /**
   * Clean up worktrees, subtask branches, and integration branch for a coordinator.
   * Best-effort only — never throws. Logs errors and continues.
   *
   * @param {number} coordinatorId
   * @param {string} projectPath
   */
  async cleanupWorktrees(coordinatorId, projectPath) {
    console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: starting`);

    // Load all subtasks to find worktree paths and branch names
    let subtasks;
    try {
      subtasks = getSubtasksByCoordinator(coordinatorId);
    } catch (err) {
      console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: failed to load subtasks — ${err.message}`);
      return;
    }

    // Remove worktrees
    for (const st of subtasks) {
      if (st.worktree) {
        try {
          const result = await removeOwnedWorktree({
            projectRoot: projectPath,
            worktreePath: st.worktree,
            force: true, // terminal coordinator subtask branch remains durable
            ownership: {
              rowActive: !['completed', 'failed', 'skipped', 'cancelled'].includes(String(st.status || '')),
              rowState: st.status || null,
              ownerPid: null,
              ownerProcessStartedAt: null,
            },
            runGit: runGitInWorker,
            timeout: 15_000,
          });
          if (!result.ok) {
            console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: retained worktree ${st.worktree} — ${result.error || result.reason}`);
          }
        } catch (err) {
          console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: error removing worktree ${st.worktree} — ${err.message}`);
        }
      }
    }

    // Delete subtask branches
    for (const st of subtasks) {
      const branch = `feature/coord-${coordinatorId}-sub-${st.id}`;
      try {
        const result = await runGitInWorker(process.cwd(), ['-C', projectPath, 'branch', '-D', branch], {
          encoding: 'utf8', timeout: 5_000, label: 'coordinator-cleanup-subtask-branch',
        });
        if (result.status !== 0 && !(result.stderr || '').includes('not found')) {
          console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: failed to delete branch ${branch} — ${(result.stderr || '').trim()}`);
        }
      } catch (err) {
        console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: error deleting branch ${branch} — ${err.message}`);
      }
    }

    // Delete integration branch
    const integrationBranch = `feature/coordinator-${coordinatorId}`;
    try {
      const result = await runGitInWorker(process.cwd(), ['-C', projectPath, 'branch', '-D', integrationBranch], {
        encoding: 'utf8', timeout: 5_000, label: 'coordinator-cleanup-integration-branch',
      });
      if (result.status !== 0 && !(result.stderr || '').includes('not found')) {
        console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: failed to delete integration branch ${integrationBranch} — ${(result.stderr || '').trim()}`);
      }
    } catch (err) {
      console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: error deleting integration branch — ${err.message}`);
    }

    // Prune worktree metadata
    try {
      await runGitInWorker(process.cwd(), ['-C', projectPath, 'worktree', 'prune'], {
        encoding: 'utf8', timeout: 10_000, label: 'coordinator-cleanup-prune',
      });
    } catch { /* ignore */ }

    console.log(`[coordinator:${coordinatorId}] cleanupWorktrees: done`);
  }
}

export { OrbitNativeCoordinator };

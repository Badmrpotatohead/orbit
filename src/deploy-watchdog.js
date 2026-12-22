// ============================================================
// Orbit — Deploy Watchdog
// ============================================================
// After a deploy webhook fires, polls for final status every
// 15 seconds. On failure: pulls logs, generates a fix prompt,
// and surfaces a persistent notification. On success: notifies
// and stops. Times out after 10 minutes.
//
// State is persisted in SQLite (watchdogs table) so polling
// survives an Orbit restart.

import { createWatchdog, resolveWatchdog, getPollingWatchdogs } from './queue.js';
import { log } from './logger.js';

const POLL_INTERVAL_MS = 15_000;   // 15 seconds
const POLL_TIMEOUT_MS  = 600_000;  // 10 minutes

// In-memory map of active polling timers: deployId → intervalId
const _activePolls = new Map();

// Callback set by server.js to broadcast watchdog events to the dashboard
let _onWatchdogEvent = null;

/**
 * Register a callback that fires whenever a watchdog resolves.
 * @param {(event: object) => void} cb
 */
export function onWatchdogEvent(cb) {
  _onWatchdogEvent = cb;
}

function emit(event) {
  if (_onWatchdogEvent) {
    try { _onWatchdogEvent(event); } catch { /* non-fatal */ }
  }
}

// ---------------------------------------------------------------------------
// Polling logic
// ---------------------------------------------------------------------------

/**
 * Start watching a deploy for its final outcome.
 * Called from webhook handlers after receiving a deploy event.
 *
 * @param {object} opts
 * @param {string} opts.deployId     — unique deploy event ID
 * @param {string} opts.project      — project slug
 * @param {string} opts.source       — 'railway' | 'vercel'
 * @param {string} opts.deployUrl    — URL of the deployment
 * @param {string} opts.projectName  — human-readable project name
 * @param {() => object[]} opts.getDeployEvents — accessor for live deploy events
 */
export function startWatchdog({ deployId, project, source, deployUrl, projectName, getDeployEvents }) {
  // Don't double-poll the same deploy
  if (_activePolls.has(deployId)) return;

  // Persist to SQLite so we can recover on restart
  try {
    createWatchdog(deployId, project, source, deployUrl);
  } catch (err) {
    // UNIQUE constraint — already tracked, skip
    if (err.message?.includes('UNIQUE')) return;
    throw err;
  }

  log(`[watchdog] started polling for ${source} deploy ${deployId} (${projectName})`);
  emit({ type: 'watchdog_started', deployId, project, source, projectName });

  const startTime = Date.now();

  const intervalId = setInterval(() => {
    // Check timeout
    if (Date.now() - startTime > POLL_TIMEOUT_MS) {
      log(`[watchdog] timeout for ${deployId} — stopping poll`);
      clearInterval(intervalId);
      _activePolls.delete(deployId);
      resolveWatchdog(deployId, 'timeout');
      emit({ type: 'watchdog_timeout', deployId, project, source, projectName });
      return;
    }

    // Check if a subsequent webhook has reported a final status
    const events = getDeployEvents();
    const finalEvent = events.find(e =>
      e.id === deployId && (e.status === 'success' || e.status === 'failed'),
    );

    if (!finalEvent) return; // still pending, keep polling

    clearInterval(intervalId);
    _activePolls.delete(deployId);

    if (finalEvent.status === 'success') {
      log(`[watchdog] deploy ${deployId} succeeded`);
      resolveWatchdog(deployId, 'success');
      emit({ type: 'watchdog_success', deployId, project, source, projectName, deployUrl });
    } else {
      // Build failed — generate fix prompt
      const errorSummary = finalEvent.error || finalEvent.commitMessage || 'Deploy failed (no error details available from webhook)';
      const fixPrompt = buildFixPrompt({ project, projectName, source, deployUrl, errorSummary });

      log(`[watchdog] deploy ${deployId} FAILED — fix prompt ready`);
      resolveWatchdog(deployId, 'failed', errorSummary, fixPrompt);
      emit({
        type: 'watchdog_failed',
        deployId,
        project,
        source,
        projectName,
        deployUrl,
        errorSummary,
        fixPrompt,
      });
    }
  }, POLL_INTERVAL_MS);

  _activePolls.set(deployId, intervalId);
}

/**
 * Resume polling for any watchdogs that were in 'polling' state when
 * Orbit shut down. Called once during server startup.
 *
 * @param {() => object[]} getDeployEvents — accessor for live deploy events
 */
export function recoverWatchdogs(getDeployEvents) {
  const stuck = getPollingWatchdogs();
  if (stuck.length === 0) return;

  log(`[watchdog] recovering ${stuck.length} in-progress watchdog(s)`);

  for (const row of stuck) {
    // Check if the deploy has already passed the 10-minute window
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age > POLL_TIMEOUT_MS) {
      log(`[watchdog] ${row.deploy_id} exceeded timeout during downtime — marking timeout`);
      resolveWatchdog(row.deploy_id, 'timeout');
      emit({ type: 'watchdog_timeout', deployId: row.deploy_id, project: row.project, source: row.source, projectName: row.project });
      continue;
    }

    // Resume polling with remaining time
    startWatchdog({
      deployId: row.deploy_id,
      project: row.project,
      source: row.source,
      deployUrl: row.deploy_url,
      projectName: row.project,
      getDeployEvents,
    });
  }
}

/**
 * Stop all active polls. Called during server shutdown.
 */
export function stopAllWatchdogs() {
  for (const [id, intervalId] of _activePolls) {
    clearInterval(intervalId);
    log(`[watchdog] stopped poll for ${id} (server shutdown)`);
  }
  _activePolls.clear();
}

// ---------------------------------------------------------------------------
// Fix prompt generation
// ---------------------------------------------------------------------------

function buildFixPrompt({ project, projectName, source, deployUrl, errorSummary }) {
  return `[${projectName}] Deploy Fix — Auto-generated by Orbit Watchdog

The most recent ${source} deploy for **${projectName}** failed.

## Deploy Details
- **Source:** ${source}
- **URL:** ${deployUrl || 'N/A'}
- **Project:** ${project}

## Error Summary
\`\`\`
${errorSummary}
\`\`\`

## Instructions
1. Read the error above carefully.
2. Identify the root cause in the codebase.
3. Apply the minimal fix required.
4. Commit with message: "[${projectName}] Fix deploy failure — <brief description>"

Do NOT make unrelated changes. Focus only on fixing the build/deploy error.`;
}

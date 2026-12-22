// src/termination-path-inventory.js
// Termination Path Inventory — Prompt #6475
//
// Checked-in inventory of every production code path that can kill a process,
// kill a process tree, send a termination signal, close a PTY in a way that
// terminates its runner, or reap a previous server instance's process.
//
// Every billable-runner termination path must route through the verified
// ownership authority (terminateVerifiedOrbitProcess). Non-runner helpers may
// remain separate only when their ownership is inherently local (the caller
// holds the child handle it spawned) and the exception is documented here.
// Prompt #6494 corrected #6492's unreachable cross-process bridge. Electron and
// every server-manager stop now call the live server's authenticated cleanup
// protocol before exact-PID stop. Broker disconnect/shutdown never signals a PTY.

/**
 * Classification of each termination path:
 *
 * 'verified-runner'       — billable coding runner; MUST use verified ownership authority
 * 'non-runner-helper'     — non-billable helper process killed via local child handle
 * 'internal-inspector'    — internal diagnostic process (Windows process inspector)
 * 'dev-server-preview'    — sandbox preview dev server killed via session PID
 * 'sweep-viewer'          — Sweep verification UI sidecar
 * 'spawn-helper-bounded'  — spawnAgent timeout/overflow kills via child handle, bounded
 * 'spawn-local-pre-registration' — exact fresh child handle, before prompt delivery
 */
export const TERMINATION_PATH_INVENTORY = Object.freeze([
  // ═══════════════════════════════════════════════════════════════════
  // VERIFIED RUNNER PATHS — must route through verified ownership
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'server-live-monitor-termination',
    file: 'src/server.js',
    caller: '_requestLiveMonitorTermination → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Quota, heartbeat-lost, inactivity, max-runtime, cost-ceiling kills. Uses live-monitor-termination.js ownership checks + verified authority.',
    refusalBehavior: 'The exact request latch is cleared so non-watchdog monitors can retry. A watchdog refusal is persisted for Needs You; broker-grant refusals with complete quiet-source evidence receive one direct-signal attempt only after the full durable tuple and OS identity are re-proved.',
  },
  {
    id: 'server-adopted-evidence-teardown',
    file: 'src/server.js',
    caller: '_requestAdoptedEvidenceTeardown → terminateVerifiedRunnerIdentity',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Re-creates the missing post-report teardown for a run adopted across a server respawn. Fires when the row carries terminal-grade persisted evidence (report ingested, terminal report_status, verified commit or a legitimately commitless terminal outcome) and no same-generation stream session still owns teardown; adopted and already-latched detector entries are never exempt. A generous activity-independent backstop overrides every child shape once evidence is twice the 30-minute parked ceiling old. The durable identity authority re-proves PID↔queue-row ownership from agent_cli_processes before signalling, while settlement stays with the ordinary exit/stall recovery path.',
    refusalBehavior: 'Deletes its per-PID request latch, returns false to the running-row liveness vote, logs the durable refusal, and retries on a later stalled-row sweep without terminalizing the row.',
  },
  {
    id: 'server-shutdown-active-children',
    file: 'src/server.js',
    caller: '_verifiedRunnerCleanup → _terminateVerifiedRunner → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Server shutdown/emergency kill of activeCodeProcesses entries. #6475 routes through verified ownership.',
    refusalBehavior: 'The cleanup aggregate reports complete:false, records each survivor as shutdown-survivor-preserved, and preserves the active PID registry for startup reconciliation.',
  },
  {
    id: 'server-startup-runner-reconciliation',
    file: 'src/server.js',
    caller: 'startup → reconcileVerifiedRunnerProcesses → terminateVerifiedOrbitProcess',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Startup reconciliation signals only exact prior-instance ownership tuples, including expired hard leases.',
  },
  {
    id: 'electron-shutdown-runner-cleanup',
    file: 'electron/main.js',
    caller: '_shutdownServerAndChildren → killServerAsync → requestVerifiedRunnerCleanup',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Electron uses the authenticated localhost protocol and records its aggregate before stopping the exact server PID.',
  },
  {
    id: 'broker-verified-runner-signal',
    file: 'src/agent-pty-broker-child.js',
    caller: '_signalVerifiedRunner → terminateVerified(grant) → broker killPty',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'The PTY broker accepts a runner signal only when the request exactly matches the immutable durable ownership grant installed after registration.',
  },
  {
    id: 'server-pty-lifecycle-termination',
    file: 'src/server.js',
    caller: '_requestAgentPtyTermination → _terminateVerifiedRunner → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Completion, idle, and explicit post-registration PTY closes use durable ownership; only fresh pre-registration spawn aborts use the local broker handle.',
  },
  {
    id: 'server-delivered-report-verified-close',
    file: 'src/run-report-runtime.js',
    caller: 'attachRunReport (fresh or adopted) → _terminateVerifiedRunner → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'An attempt-bound delivered report first requests graceful exit, then delegates to the existing verified runner authority. Both fresh and adopted runs prove the exact durable grant before signalling; the close latch is written only after that authority accepts closure. Real process exit owns settlement.',
    refusalBehavior: 'Retains the delivered report and leaves _ptyDetectorCloseRequested clear with an explicit refusal; ownership and process-exit finalization remain pending.',
  },
  {
    id: 'agent-route-session-kill',
    file: 'src/routes/agent.js',
    caller: 'session kill route → terminateVerifiedRunner',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Manual session termination returns a refusal instead of calling the process-tree primitive directly.',
  },
  {
    id: 'queue-route-cancel-reset',
    file: 'src/routes/queue.js',
    caller: 'cancel/force-cancel/reset → terminateVerifiedRunner',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Operator queue actions await the durable authority and preserve the live owner on refusal.',
  },
  {
    id: 'project-operation-runner-cancel',
    file: 'src/project-operation-production.js',
    caller: 'queue/agent cancel → terminateVerifiedRunner',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Project-operation cancellation cannot use active-map membership as termination authority.',
  },
  {
    id: 'server-coordinator-cascade-cancel',
    file: 'src/server.js',
    caller: '_signalCoordinatorChildCancel → _terminateVerifiedRunner → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Coordinator cancels child task. #6475 routes through verified ownership.',
  },
  {
    id: 'server-leftover-reaper',
    file: 'src/server.js',
    caller: 'reapLeftoverIfAlreadyTerminal → _terminateVerifiedRunner → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Cleanup of leftover shells for already-terminal prompts. #6475 routes through verified ownership.',
  },
  {
    id: 'server-launch-timeout-settlement',
    file: 'src/server.js',
    caller: '_settleTimedOutLaunchClaim → terminateSpawnOrphanAndWait → killProcessTree',
    classification: 'spawn-local-pre-registration',
    routesThroughVerifiedAuthority: false,
    justification: 'Launch-stage timeout can settle a newly spawned child before durable PID attachment. The caller still holds the exact fresh child handle, no prompt is delivered, and the child must be reaped to prevent an untracked billable process.',
  },
  {
    id: 'server-release-gate-dead-awaiting',
    file: 'src/server.js',
    caller: 'release-gate-proven-dead-awaiting-input → _terminateVerifiedRunner → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Proven-dead awaiting-input kill. #6475 routes through verified ownership.',
  },
  {
    id: 'spawn-codex-launch-anchor-abandon',
    file: 'src/spawn/spawn-claude-code.js',
    caller: '_abandonCodexPtyLaunchAcceptance → terminateVerifiedRunnerEntry',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Codex PTY launch acceptance abandoned after durable PID attachment.',
  },
  {
    id: 'server-persisted-agent-reaper',
    file: 'src/server.js',
    caller: '_terminateExpectedAgentCliProcess → terminateVerifiedRunnerIdentity',
    classification: 'verified-runner',
    routesThroughVerifiedAuthority: true,
    description: 'Legacy PID registry and owner-less discovery may identify candidates, but only the dedicated durable ownership table can authorize a signal.',
    refusalBehavior: 'Logs the durable authority reason, returns false, leaves the process row unreaped, and retains the active PID registry entry for a later verified sweep.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // NON-RUNNER HELPER PATHS — inherently local ownership via child handle
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'server-agy-persistent-child',
    file: 'src/server.js',
    caller: 'server-shutdown → killProcessTree(_agyPersistentChild)',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Agy usage probe — non-billable, child handle held in same closure, killed only on shutdown.',
  },
  {
    id: 'server-claude-usage-persistent-child',
    file: 'src/server.js',
    caller: 'server-shutdown/refresh → killProcessTree(_claudeUsagePersistentChild)',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Claude usage probe — non-billable, child handle held in same closure.',
  },
  {
    id: 'server-agy-usage-refresh',
    file: 'src/server.js',
    caller: 'agy usage refresh timeout/failed → killProcessTree(child)',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Agy usage refresh — non-billable, child handle locally held.',
  },
  {
    id: 'server-claude-persistent-session',
    file: 'src/server.js',
    caller: 'claude persistent session failed → killProcessTree(child)',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Claude persistent session cleanup — non-billable, local child handle.',
  },
  {
    id: 'server-grok-persistent-session',
    file: 'src/server.js',
    caller: 'grok persistent session failed/refresh → killProcessTree(child)',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Grok usage probe — non-billable, local child handle.',
  },
  {
    id: 'server-codex-status-refresh',
    file: 'src/server.js',
    caller: 'codex status refresh timeout/complete → killProcessTree(child)',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Codex status check — non-billable read operation, local child handle.',
  },
  {
    id: 'electron-owned-sidecar-tree-cleanup',
    file: 'electron/main.js',
    caller: '_taskkillTreeQuick for Image Studio, Sweep, and Memtrace children',
    classification: 'non-runner-helper',
    routesThroughVerifiedAuthority: false,
    justification: 'Non-billable packaged sidecars, each guarded by an exact local child handle and explicit Orbit-owned state.',
  },
  {
    id: 'electron-server-exact-stop',
    file: 'electron/main.js',
    caller: '_shutdownServerAndChildren → killServerAsync after cleanup protocol response',
    classification: 'server-sidecar',
    routesThroughVerifiedAuthority: false,
    justification: 'Stops only the exact Orbit server PID after verified runner cleanup settles; descendants are deliberately excluded.',
  },
  {
    id: 'server-manager-stop-restart',
    file: 'src/server-manager.js',
    caller: 'stopServer/killServerAsync/restartServer → requestVerifiedRunnerCleanup → exact server PID',
    classification: 'server-sidecar',
    routesThroughVerifiedAuthority: false,
    justification: 'The Electron-owned server is not a coding runner. Every stop first records the bounded cleanup response and Windows targets /PID without /T, so preserved descendants survive.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // DEV SERVER PREVIEW — short-lived, session-scoped
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'server-sandbox-preview-kill',
    file: 'src/server.js',
    caller: 'sandbox-preview health/cleanup → killProcessTree(pid, null)',
    classification: 'dev-server-preview',
    routesThroughVerifiedAuthority: false,
    justification: 'Sandbox preview dev server — PID tracked in session state, short-lived, non-billable.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // INTERNAL INSPECTOR — reaps its own child
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'windows-process-inspector-reap',
    file: 'src/windows-process-inspector-client.js',
    caller: '_reapChild → taskkill or child.kill',
    classification: 'internal-inspector',
    routesThroughVerifiedAuthority: false,
    justification: 'Inspector reaps its own child process — inherently local, not a billable runner.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // SWEEP VIEWER — heuristic port-based ownership
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'sweep-viewer-stale-reap',
    file: 'src/sweep-process.js',
    caller: 'killSweepTree',
    classification: 'sweep-viewer',
    routesThroughVerifiedAuthority: false,
    justification: 'Sweep viewer sidecar — has its own port-based ownership heuristic, non-billable.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // SPAWN HELPERS — bounded timeout/overflow kills via local child handle
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'spawn-helpers-timeout-kill',
    file: 'src/spawn-helpers.js',
    caller: 'spawnAgent timeout → child.kill(SIGTERM/SIGKILL)',
    classification: 'spawn-helper-bounded',
    routesThroughVerifiedAuthority: false,
    justification: 'spawnAgent timeout/overflow — bounded, non-billable agent calls, child handle locally held.',
  },
  {
    id: 'spawn-helpers-onspawn-error-kill',
    file: 'src/spawn-helpers.js',
    caller: 'spawnAgent onSpawn error → child.kill(SIGKILL)',
    classification: 'spawn-helper-bounded',
    routesThroughVerifiedAuthority: false,
    justification: 'onSpawn callback error cleanup — child handle locally held.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // PID UTILITIES — low-level primitives, must only be called by verified callers
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'pid-utils-kill-process-tree',
    file: 'src/pid-utils.js',
    caller: 'killProcessTree (exported)',
    classification: 'low-level-primitive',
    routesThroughVerifiedAuthority: false,
    justification: 'Low-level primitive. Not a termination path itself — callers are responsible for verification. Used by Memtrace recovery which is non-billable.',
  },
  {
    id: 'pid-utils-kill-pid',
    file: 'src/pid-utils.js',
    caller: 'killPid (exported)',
    classification: 'low-level-primitive',
    routesThroughVerifiedAuthority: false,
    justification: 'Low-level primitive. Callers are responsible for verification.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // SWEEP REVIEWER — review process timeout kill
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'sweep-reviewer-timeout',
    file: 'src/sweep-reviewer.js',
    caller: 'killProcessTree(child) on review timeout',
    classification: 'spawn-helper-bounded',
    routesThroughVerifiedAuthority: false,
    justification: 'Sweep review subprocess — bounded timeout, non-billable, child handle locally held.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // WSL OS BRANCHES — WSL helper kill
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'wsl-os-branches-kill',
    file: 'src/wsl-os-branches.js',
    caller: 'child.kill(SIGKILL) on timeout',
    classification: 'spawn-helper-bounded',
    routesThroughVerifiedAuthority: false,
    justification: 'WSL helper subprocess — bounded timeout, non-billable, child handle locally held.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // SPAWN LOCK — liveness probe only (signal 0)
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'spawn-lock-liveness-probe',
    file: 'src/spawn-lock.js',
    caller: 'process.kill(pid, 0)',
    classification: 'liveness-probe',
    routesThroughVerifiedAuthority: false,
    justification: 'Signal 0 probe — does not kill, only checks liveness.',
  },

  // ═══════════════════════════════════════════════════════════════════
  // OS PROCESS-TREE AUTHORITY — #7144
  // ═══════════════════════════════════════════════════════════════════
  {
    id: 'process-tree-job-close',
    file: 'src/process-tree-job-owner.js',
    caller: 'job.close() → holder exit → JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE',
    classification: 'os-process-tree-authority',
    routesThroughVerifiedAuthority: false,
    justification: 'Not an inference and not a signal. Ownership is established by the kernel BEFORE the agent runs: Orbit creates the job, assigns the agent PID to it, and Windows adds every descendant automatically. Closing the job terminates only processes the kernel itself recorded as belonging to a tree Orbit created, which is a STRONGER proof than the durable PID↔row tuple the verified authority reconstructs after the fact. Scoped to the agent execution tree; Orbit finalization runs in the server process and its own children, which are never in the job. Windows only — see the platform section of src/process-tree-authority.js.',
  },
  {
    id: 'worktree-process-suspect-detection',
    file: 'src/worktree-process-suspects.js',
    caller: 'scanWorktreeProcessSuspects (reports only)',
    classification: 'detection-only',
    routesThroughVerifiedAuthority: false,
    justification: 'Terminates nothing and exports no kill. A process found under an inactive slot worktree path is a SUSPECT; path plus an idle slot is not ownership, so reporting is the whole contract. Operator-authorised termination lives in #7139 behind typed confirmation.',
  },
]);

/**
 * Returns the inventory entry for a given termination path ID.
 * @param {string} id
 * @returns {object|null}
 */
export function getTerminationPathById(id) {
  return TERMINATION_PATH_INVENTORY.find(entry => entry.id === id) || null;
}

/**
 * Returns all termination paths that must route through the verified authority.
 * @returns {object[]}
 */
export function getVerifiedRunnerPaths() {
  return TERMINATION_PATH_INVENTORY.filter(entry => entry.classification === 'verified-runner');
}

/**
 * Returns all non-runner helper exceptions with their justifications.
 * @returns {object[]}
 */
export function getNonRunnerExceptions() {
  return TERMINATION_PATH_INVENTORY.filter(entry =>
    entry.classification !== 'verified-runner' &&
    entry.classification !== 'low-level-primitive' &&
    entry.classification !== 'liveness-probe'
  );
}

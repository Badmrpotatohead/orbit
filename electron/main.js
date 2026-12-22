// ============================================================
// Orbit — Electron Main Process
// ============================================================
// Two jobs:
//   1. Open a BrowserWindow (loading screen → dashboard).
//   2. Manage the Orbit server sidecar via server-manager.js.
//
// The server is an optional sidecar — Electron renders without it.
// ALL application logic lives in src/. This file has none.

import { installManagedChildProcessPolicy, visibleWindowOptions, VISIBLE_WINDOW_CONTRACTS } from '../src/managed-child-process.js';
installManagedChildProcessPolicy();
import { app, BrowserWindow, Menu, nativeImage, clipboard, ipcMain, Notification, desktopCapturer, session, shell, globalShortcut, dialog, screen, WebContentsView, net } from 'electron';
import { createTriageViewController, hasTriageBlockingPanel } from './triage-view.js';
import { join, dirname, resolve, basename, sep } from 'node:path';
import { homedir, hostname, cpus, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { config as dotenvConfig } from 'dotenv';

const __dirname_main = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname_main, '../.env'), override: false, quiet: true });

// queue.js treats the default Orbit data directory as an authority boundary.
// This is one of its two legitimate owners (the other is the foreground server
// child, marked by server-manager), so mark it before any lazy queue import.
process.env.ORBIT_QUEUE_INITIALIZATION_AUTHORITY = '1';
process.env.ORBIT_ELECTRON_MAIN_PID = String(process.pid);


// #boot-timing: captured at the first main.js body statement. ESM evaluates all
// static imports BEFORE the body runs, so __ORBIT_UPTIME0_MS already includes the
// Electron runtime boot + every imported module's evaluation. Used to split the
// ~18s pre-ready gap; logged once in the whenReady chain (see [boot-timing] line).
const __ORBIT_MODULE_T0 = Date.now();
const __ORBIT_UPTIME0_MS = Math.round(process.uptime() * 1000);

// Must be set before any libuv I/O. Lets _getCompletionEntries parallel-parse
// per-project COMPLETION_LOG files without saturating the default 4-thread pool
// when the timeline-chart fan-out hits every project at once (Audit #1907 §3).
process.env.UV_THREADPOOL_SIZE = String(Math.max(8, cpus().length));
import { ensureOrbitDirs, orbitDir, wakeFlagPath, vaultPath, vaultKeyPath, vaultKeycheckPath, vaultPinPath, vaultCacheGenPath, vaultRecoveryNudgePath, queueDb, orbitLog, configPath, globalContextDir, locksDir, buildTmpDir, screenshotsDir, screenshotThumbsDir, serverPid, logsDir } from '../src/paths.js';
import { appendJourneyPerf, classifyColdStartLaunchCause, consumeNextLaunchCauseMarkerSync, markNextLaunchCauseSync, readNextLaunchCauseMarkerSync } from '../src/journey-perf-log.js';
import { createColdStartPhaseClock } from '../src/cold-start-phases.js';
import { memtraceFallbackInstallArgs } from '../src/memtrace-pin.js';
// Static imports are evaluated before this body, so module_loading still
// includes this module. The note uses the uptime captured at the first
// statement, not the time of this call.
const _coldStartPhases = createColdStartPhaseClock();
_coldStartPhases.note('module_loading', __ORBIT_UPTIME0_MS);
let _coldStartPhaseRecord = null;
let _coldStartSpawnedServer = false;
import { evaluateStartupAuthState, getSessionSignInMessage } from '../src/startup-auth.js';
import { createReturningUserAuthRefreshScheduler } from '../src/startup-returning-auth-refresh.js';
import { ORBIT_TOS_VERSION, isTermsVersionOutdated } from '../src/modules/terms-version.js';
import { getLocalMcpAutoConfigStatus, syncLocalMcpAutoConfig } from '../src/local-mcp-auto-config.js';
import { summarizeAgentConnect } from '../src/first-run-setup.js';
import { resolveFirstLaunchAccountPath } from '../src/first-launch-account-path.js';
import { syncMemtraceAgentMcpConfigs } from '../src/memtrace-agent-config.js';
import { reconcilePendingDcgInstall, resolveDcgInstallIntent } from '../src/dcg-install-state.js';
import { toUserFacingError } from '../src/user-facing-errors.js';
import {
  BACKUP_IMPORT_ERROR_CLASSES,
  backupImportError,
  classifyBackupImportArchiveError,
  classifyBackupImportEnvelope,
  classifyBackupImportManifest,
  classifyBackupImportReadError,
} from '../src/backup-import-errors.js';
import { STARTUP_GRACE_MS } from './startup-grace.js';
import { waitForStartupOnlineWithRetry } from './startup-online-retry.js';
import { createStartupFailurePayload, formatStartupDiagnostics } from '../src/startup-failure-diagnostics.js';
import { rotateOrbitLogForBoot } from '../src/logger.js';
import { isFileWatcherException, isExpectedShutdownIoException } from '../src/process-error-policy.js';
import { previewFilewatchIgnored } from '../src/filewatch-ignore.js';
import { getGitHubSignInCapability, getGitHubSignInFailure } from '../src/auth/github-signin-surface.js';
import { clearCachedMasterPassword, clearVaultLockState, deleteVaultMasterPasswordFromKeychain, primeMasterPasswordCache } from '../src/vault-key.js';
import { awaitVaultReady, clearVaultRuntimeCache, getSecret, getSessionSignInReason, setSecret } from '../src/vault.js';
import { reconcileUpdateLaunch } from '../src/update-launch-outcome.js';
import { loadConfig, mutateConfig, saveConfig, nativeConfigAuthority } from '../src/config.js';
import { captureMainBootCdpState, readBootCdpState, clearRemoteDebuggingActivePort, normalizeRemoteDebuggingConfig, recordRemoteDebuggingPortAfterBind, remoteDebuggingPreferredPort, setRemoteDebuggingPreference } from '../src/remote-debugging.js';
import { createNativeApprovalController } from './native-approval-confirmation.js';
import { createSwarmConfirmation } from './swarm-confirmation.js';
import { registerComputeApprovalPresenter, registerComputeNoticePresenter } from '../src/compute/approval.js';
import { askOwner, registerOwnerConfirmationPresenter, stopSharingDialog } from '../src/compute/grant-actions.js';
import approvalSubmission from '../src/modules/approval-submission.cjs';
import { executePreparedApproval } from './native-prepared-approval.js';
import { createNativeApprovalService } from '../src/native-approval-authority.js';
import { getDatabase } from '../src/db-driver.js';
import { runGitInWorker } from '../src/git-executor.js';
import {
  buildNodeProvisioningDiagnostic,
  createNodeProvisioningFailure,
  formatNodeProvisionAttemptLog,
  normalizeStoredNodeProvisioningDiagnostic,
} from '../src/node-provisioning-diagnostics.js';
import {
  promptNumberAuthorityHandoffPreflight,
  promptNumberPrimaryBootstrapCandidate,
} from '../src/prompt-number-primary-bootstrap.js';
import {
  nextMemtraceCapabilityState,
  runMemtraceCapabilityRestart,
  waitForMemtraceShutdown,
} from '../src/memtrace-capability.js';
import {
  IMAGE_STUDIO_BACKEND_PORT,
  ImageStudioLaunchError,
  attachQuietImageStudioChildLogging,
  buildImageStudioChildArgs,
  buildImageStudioChildEnv,
  checkImageStudioHealth,
  describeImageStudioLaunchFailure,
  loadImageStudioWindowSafely,
  prepareImageStudioLaunch,
  runIsolatedImageStudioLaunch,
} from '../src/image-studio-process.js';
import {
  createImageStudioRestartService,
  createLocalImageStudioRestartPerformer,
} from '../src/image-studio-restart-service.js';
import {
  SWEEP_PORT,
  attachQuietSweepChildLogging,
  buildSweepChildEnv,
  checkSweepHealth,
  prepareSweepLaunch,
  resolveSweepDevCheckout,
} from '../src/sweep-process.js';
import { promises as fsp } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { existsSync, unlinkSync, appendFileSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, renameSync, readdirSync, cpSync, constants as fsConstants } from 'node:fs';
import { execFileSync, spawn as nodeSpawn } from '../src/managed-child-process.js';
import {
  startServer,
  stopServer,
  killServerAsync,
  forceKillManagedServerTree,
  cleanupTerminalStartupFailure,
  restartServer,
  releaseServerForRelaunch,
  getServerState,
  getServerPort,
  getStartupError,
  getStartupDiagnostics,
  getStartupLifecycleSnapshot,
  getColdStartServerMeasurements,
  getServerFailureDetails,
  onStateChange,
  adoptIfRunning,
  startPolling,
  sendBootReadinessSignal,
} from '../src/server-manager.js';
import {
  FRESH_RELAUNCH_READY_MESSAGE,
  freshRelaunchParentPid,
  spawnFreshOrbitInstance,
  waitForRelaunchParentExit,
} from '../src/fresh-relaunch.js';
import { isPidAlive, killPid, killProcessTree } from '../src/pid-utils.js';
import {
  inspectMainProcessTerminationEvidence,
  reconcilePreviousMainProcessRun,
  recordMainProcessCleanExit,
  registerWindowsLocalDumps,
  startMainProcessHeartbeat,
} from '../src/main-process-liveness.js';
import { canonicalLocalOrigin } from '../src/local-origin.js';
import { createWorkspaceRequestHandler } from './workspace-request.js';
import { createWorkspaceDesktopProof } from '../src/workspace-desktop-proof.js';
import { readCanonicalNodeOwnership } from '../src/node-ownership.js';
import { ORBIT_MAIN_WAKE_PORT, resolveOrbitPort } from '../src/orbit-port.js';
import { createSessionsPopoutController } from './sessions-popout-window.js';
import { clampBoundsToDisplays, defaultBoardsLayout, displayConfigurationKey, restoreBoardsLayout } from './boards-window-layout.js';
import { createTray, destroyTray, setQuitHandler, updateRelayStatus, updateSharingTray, updateUpdatesTray } from './tray.js';
import { setOpenAtLogin, wasOpenedAtLogin, LINUX_AUTOSTART_ARG } from './login-item.js';
import { linuxLauncherExecPath } from '../src/linux-launcher-path.js';
import { linuxUserBinDirs, loginShellPathArgs, mergePathLists, parseLoginShellPathOutput, resolveLoginShell } from './login-shell-path.js';
import { createQuitConfirmation } from './quit-confirmation.js';
import { createFocusResumeCycleController, focusOrbitWindow, prepareOrbitWindowForRestore } from './focus-resume-cycle.js';
import { createApolloWindow, openApolloWindow, isApolloRendererReady, registerApolloShortcut, unregisterApolloShortcut, destroyApolloWindow, flushConfigSync, setImageStudioHighlightBridge, suspendApolloForOnboardingCompletion, restoreApolloAfterOnboardingCompletion } from './apollo-window.js';
import { startMcpProxy, stopMcpProxy } from './mcp-proxy.js';
import * as codexSession from './codex-session.js';
import { resolveProjectTrashTarget } from './shell-path-security.js';
import { createRequire } from 'node:module';
import {
  detectInstalledCodingAgents,
  DCG_ONBOARDING_AGENT_IDS,
  dcgConfigureRouteFor,
  dcgHookFilesFor,
  onboardingAgentDefinition,
} from '../src/agent-detection.js';
import { buildMemtraceWorkspaceLaunchConfig, validateMemtraceWorkspaceIdentity } from '../src/memtrace-workspace.js';
import {
  MemtraceFreshnessReconciler,
  isMemtraceBackendBusy,
  openOwnerRoutedMemtraceSession,
  runOwnerRoutedMemtraceOperation,
  summarizeMemtraceFreshness,
} from '../src/memtrace-freshness.js';
import { MEMTRACE_CHILD_LANES, memtraceChildGovernor } from '../src/memtrace-child-governor.js';
import { buildMemtraceResourceManagedLaunch } from '../src/memtrace-resource-policy.js';
import { createMemtraceStartBackoff } from '../src/memtrace-start-backoff.js';
import { createCachedAsync, runOffThread } from '../src/memtrace-off-thread.js';
import { reapOrphanedMemtraceProcesses } from '../src/memtrace-orphan-reaper.js';
import { createMemtraceSpawnEnvBreaker } from '../src/memtrace-spawn-env-breaker.js';
import {
  createMemtraceStatusFallbackBackoff,
  isWindowlessMemtraceStatusCommand,
  summarizeMemtraceRepos,
} from '../src/memtrace-status-poll.js';
import {
  MEMTRACE_SERVER_LICENSE_SERVICE,
  MemtraceLicenseRefresher,
  readMemtraceServerLicenseFromVault,
} from '../src/modules/memtrace-license.js';
import {
  MEMTRACE_IMPORTED_LICENSE_BACKUP_SERVICE,
  MEMTRACE_LICENSE_SOURCE_SERVICE,
  MEMTRACE_LICENSE_SOURCES,
  getExistingMemtraceLicenseCandidate,
  getMemtraceCredentialsPath,
  readMemtraceCredentialsLicense,
  resolveMemtraceLicenseSource,
  selectUserMemtraceLicense,
} from '../src/modules/memtrace-user-license-import.js';
import { createMemtraceLicenseCache } from '../src/modules/memtrace-license-cache.js';
import {
  shouldBypassMemtraceIdleGateForEnabledAutoStart,
  shouldBypassMemtraceIdleGateForCrashRecovery,
  classifyMemtraceStartupDecision,
  classifyMemtraceImmediateExitFailure,
  classifyMemtraceLivenessState,
  buildMemtraceAdoptionState,
  decideMemtraceRecordedOwnerAction,
  classifyMemtracePortAvailability,
  decideMemtracePortOwnership,
  evaluateMemtracePortOwnerCleanup,
  isExpectedMemtraceProcess,
  isTransientSivantsVaultHttpFailure,
  MEMTRACE_PHANTOM_PORT_MESSAGE,
  MEMTRACE_PORT_CONFLICT_MESSAGE,
  selectMemtracePhantomPortSweepPids,
  shouldScheduleMemtraceAutoStartRetry,
  evaluateMemtraceRecoveryBudget,
  MEMTRACE_RECOVERY_MAX_MS,
  appendMemtraceResourceObservation,
  applyMemtraceCpuGovernorEnv,
  isMemtraceDesktopReceiptsEnabled,
  parseMemtraceNotificationsState,
  shouldReassertMemtraceNotifications,
} from '../src/memtrace-startup-helpers.js';
import { createStartupWindowController } from './startup-window-controller.js';
import { createRendererUnresponsiveRecovery } from './renderer-unresponsive-recovery.js';
import { createRendererFreezeCapture } from './renderer-freeze-capture.js';
import {
  createVaultApprovalBridgeRetry,
  createVaultReadBackoff,
} from '../src/startup-resilience.js';
import { runResetTransaction } from './reset-transaction.js';
import {
  createNodeUpdateWipeFilesystem,
  createUpdateWipeTransaction,
} from './update-wipe-transaction.js';
import { sourceRuntimeVersion } from '../src/orbit-runtime-version.js';
// #7582 — one-click rollback: release selection + sha512 verification + the
// pre-update snapshot and the pending data restore it can leave behind.
import {
  appendRollbackHistory,
  createSkipVersionPolicy,
  defaultFetchReleases,
  readRollbackHistory,
  readSkipRecord,
  reconcileRollbackReceipt,
  runRollback,
  selectRollbackRelease,
  writeSkipRecordToConfig,
} from '../src/rollback.js';
import {
  SNAPSHOT_KEEP,
  createOrbitDataSnapshot,
  findSnapshotForVersion,
  listOrbitDataSnapshots,
  pruneOrbitDataSnapshots,
  restoreOrbitDataFromSnapshot,
} from '../src/orbit-data-snapshot.js';
import { consumePendingDataRestore, writePendingRestoreRequest } from '../src/rollback-restore.js';
import { evaluateQueueIdle } from '../src/update-queue-gate.js';

const require = createRequire(import.meta.url);
// Sentry is optional: guard the require so a missing/pruned @sentry/electron
// degrades to a no-op instead of bricking main-process startup (cf. the past
// @iarna/toml boot crash). When the dependency is present it is used fully.
let Sentry;
try {
  Sentry = require('@sentry/electron/main');
} catch (err) {
  console.warn('[sentry] @sentry/electron unavailable — error monitoring disabled:', err?.message || err);
  Sentry = { init() {}, captureException() {} };
}
const { orbitSentryBeforeSend, sanitizeOrbitSentryConfig } = require('../src/sentry-scrub.cjs');
const {
  resolveEffectiveSentryDsn,
  crashReportingConsentGranted,
  shouldSendCrashEvent,
  crashReportingEnabled,
} = require('../src/sentry-consent.cjs');
const ptyManager = require('./pty-manager.cjs');
const { createLiveSessionBackgroundThrottlingController } = require('./live-session-background-throttling.cjs');
const { autoUpdater } = require('electron-updater');
autoUpdater.autoInstallOnAppQuit = false;

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
const projectRoot = join(__dirname, '..');
const defaultMemtraceParentWorkspace = app.isPackaged
  ? join(homedir(), 'Projects')
  : dirname(resolve(process.cwd() || projectRoot));
// Replaces the npm-only gate: VBS and shortcuts enter here before any server starts.
if (!app.isPackaged) {
  const { checkSourceCurrency } = await import('../src/dev-workspace-sync.js');
  checkSourceCurrency({ cwd: projectRoot });
}
const ORBIT_PACKAGE_VERSION = app.getVersion();
const ORBIT_VERSION = app.isPackaged ? ORBIT_PACKAGE_VERSION : sourceRuntimeVersion(projectRoot, undefined, ORBIT_PACKAGE_VERSION);
process.env.ORBIT_VERSION = ORBIT_VERSION;
const _bootReadinessId = randomUUID();
process.env.ORBIT_BOOT_ID = _bootReadinessId;
process.env.ORBIT_BOOT_HAS_WINDOW = '1';
// #7218 — the launcher boundary for the whole desktop launch. The server child
// gets its own per-spawn epoch (server-manager) so a restart is not measured
// from the original launch; this one answers "how long from opening Orbit to a
// usable dashboard" for the first generation only.
const ORBIT_APP_LAUNCH_EPOCH_MS = Date.now();
process.env.ORBIT_APP_LAUNCH_EPOCH_MS = String(ORBIT_APP_LAUNCH_EPOCH_MS);
const ORBIT_SENTRY_RELEASE = `orbit@${ORBIT_VERSION}`;
let _appReadyAt = null;
// Startup surface policy. The main BrowserWindow owns loading.html so startup
// cannot regress into a two-window z-order problem. The legacy dedicated splash
// path remains as a fallback for bridge/sign-in paths, but normal boot must not
// depend on a second window covering the main window.
const MAIN_WINDOW_OWNS_STARTUP_SURFACE = true;
let splashWin = null;
let _dashboardReadyReceived = false;
let _dashboardShellReadyReceived = false;
let _dashboardRevealFallbackTimer = null;
let _dashboardReadyProbeTimer = null;
let _dashboardSplashDiagnosticsTimer = null;
let _dashboardRevealFallbackArmedAt = null;
let _dashboardRevealInProgress = false;
let _dashboardDocumentNavigationOverrideDepth = 0;
const DASHBOARD_STARTUP_BUDGET_MS = 15_000;
const DASHBOARD_LOAD_NO_PROGRESS_GRACE_MS = 45_000;
const DASHBOARD_LOAD_RETRY_BASE_MS = 1_000;
const DASHBOARD_LOAD_RETRY_MAX_MS = 30_000;
const DASHBOARD_LOAD_RETRY_CEILING = 5;
const DASHBOARD_LOAD_RETRY_WALL_CLOCK_CAP_MS = 10 * 60 * 1_000;
let _dashboardStartupBudgetEmitted = false;
let _dashboardLoadStartedAt = null;
let _mainToDashboardLoadMs = null;
let _startupServerIpcStartedAt = null;
let _startupServerIpcEndedAt = null;
let _primaryDashboardNavigationId = null;
let _primaryDashboardReloaded = false;
let _bootPaintSignalAccepted = false;
const _dashboardStartupPhases = [];
const _dashboardLoadState = {
  inFlight: false,
  window: null,
  port: null,
  noProgressTimer: null,
  retryPolicy: {
    timer: null,
    attempts: 0,
    hardAttemptCeiling: DASHBOARD_LOAD_RETRY_CEILING,
    wallClockCapMs: DASHBOARD_LOAD_RETRY_WALL_CLOCK_CAP_MS,
    startedAt: null,
    retryUntilHealthy: false,
    state: 'idle',
  },
  // Set when the no-progress watchdog calls webContents.stop(). loadURL RESOLVES
  // on a stop (it does not reject), so without this flag an aborted navigation
  // was indistinguishable from a successful one — see _loadDashboardOnce.
  abortedByWatchdog: false,
  lastProbedHtmlLength: 0,
};

async function _forwardBootReadinessToServer(payload) {
  if (sendBootReadinessSignal(payload)) return true;
  try {
    const { signalBootReadiness } = await import('../src/server.js');
    return signalBootReadiness(payload);
  } catch (error) {
    orbitStartupLog(`[boot-readiness] signal forward failed: ${error?.message || error}`);
    return false;
  }
}

async function _closeBrowserControllerResources() {
  const port = getServerPort();
  if (!port) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/browser-controller/v1/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return response.ok;
  } catch {
    return false;
  }
}

const BLANK_DOCUMENT_PROBE_THROTTLE_MS = 15_000;
let _lastBlankDocumentProbeAt = 0;
let _authenticatedDashboardConfirmed = false;
let _authenticatedDashboardHandoffsSent = false;
const DASHBOARD_REVEAL_CAP_MS = 45_000;
const DASHBOARD_READY_PROBE_INTERVAL_MS = 500;
const DASHBOARD_READY_PROBE_TIMEOUT_MS = 15_000;
const DASHBOARD_SPLASH_DIAGNOSTIC_MS = 5_000;
const MEMTRACE_AUTO_START_IDLE_DELAY_MS = 1 * 60 * 1000;
const MEMTRACE_CRASH_RECOVERY_IDLE_BYPASS_AFTER_MS = 5 * 60 * 1000;
// Measured 2026-09-14: a busy queue remained busy for more than ten minutes;
// background-priority daemon startup no longer contends materially with prompts.
// This is an idle preference cap, not a retry limit: the supervisor retries until
// an owner exists whenever Enable remains on.
const MEMTRACE_ENABLED_IDLE_BYPASS_AFTER_MS = 10 * 60 * 1000;
let _firstLaunchSensitive = null;
// #3970 — set when startup auto-login finds a valid saved JWT. A returning user
// who never finished onboarding still needs the first-launch/onboarding flow,
// because the saved-JWT path never sets firstLaunch:true the way the new-OAuth
// path does. Retained for telemetry compatibility; first-launch state no longer
// depends on keychain JWT presence.
let _savedJwtPresentForOnboarding = false;
let _currentMainHeavyOp = null;
let _mainHeavyOpSeq = 0;

function _setMainHeavyOp(label) {
  const op = { id: ++_mainHeavyOpSeq, label: String(label || 'unknown'), startedAt: Date.now(), previous: _currentMainHeavyOp };
  _currentMainHeavyOp = op;
  return op;
}

function _clearMainHeavyOp(op) {
  if (op && _currentMainHeavyOp?.id === op.id) _currentMainHeavyOp = op.previous || null;
}

function _withMainHeavyOp(label, fn) {
  const op = _setMainHeavyOp(label);
  try {
    return fn();
  } finally {
    _clearMainHeavyOp(op);
  }
}

async function _withMainHeavyOpAsync(label, fn) {
  const op = _setMainHeavyOp(label);
  try {
    return await fn();
  } finally {
    _clearMainHeavyOp(op);
  }
}

function resolveSentryDsn() {
  // Build-time baked DSN (electron/sentry-dsn.generated.cjs, written by
  // scripts/bake-sentry-dsn.mjs). Absent in dev checkouts — guarded require.
  let bakedDsn = '';
  try { bakedDsn = require('./sentry-dsn.generated.cjs')?.SENTRY_DSN || ''; } catch { /* no baked DSN */ }
  // Avoid touching the macOS Keychain during process initialization. A notarized
  // build can prompt for Keychain access on first launch, and telemetry should
  // never be the operation that blocks Orbit startup — so the vault path is
  // opt-in via ORBIT_SENTRY_DSN_FROM_VAULT=1.
  return resolveEffectiveSentryDsn({
    envDsn: process.env.SENTRY_DSN || '',
    vaultFlagOn: process.env.ORBIT_SENTRY_DSN_FROM_VAULT === '1',
    vaultGet: () => (getSecret('sentry_dsn') || getSecret('sentry')),
    bakedDsn,
  });
}

// Crash reporting is OPT-IN: it reports nothing until the user grants consent
// (settings.crashReportingConsent === true). Read straight from the config file
// so this is safe at module-load time (before later helpers/state exist) and so
// a live consent change is honored on the next event/launch.
function _readCrashReportingConsentSync() {
  try {
    const sandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
    const cfgPath = join(homedir(), sandbox ? '.orbit-sandbox' : '.orbit', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return crashReportingConsentGranted(cfg?.settings);
  } catch {
    return false;
  }
}

function buildSentryConfig() {
  const dsn = resolveSentryDsn();
  return sanitizeOrbitSentryConfig({
    dsn,
    environment: app.isPackaged ? 'production' : 'development',
    release: ORBIT_SENTRY_RELEASE,
    enabled: crashReportingEnabled({
      dsn,
      packaged: app.isPackaged,
      sentryEnabledEnv: process.env.SENTRY_ENABLED === 'true',
      consent: _readCrashReportingConsentSync(),
    }),
  });
}

const ORBIT_SENTRY_CONFIG = buildSentryConfig();

Sentry.init({
  dsn: ORBIT_SENTRY_CONFIG.dsn,
  environment: ORBIT_SENTRY_CONFIG.environment,
  release: ORBIT_SENTRY_CONFIG.release,
  enabled: ORBIT_SENTRY_CONFIG.enabled,
  // Second consent gate at event time: drops every event if consent is absent or
  // revoked mid-session, even if init happened to be enabled.
  beforeSend: (event, hint) => (
    shouldSendCrashEvent(_readCrashReportingConsentSync())
      ? orbitSentryBeforeSend(event, hint)
      : null
  ),
});

ipcMain.on('sentry:get-config-sync', (event) => {
  event.returnValue = ORBIT_SENTRY_CONFIG;
});

// Early-boot logging must not depend on Orbit having already started.
//
// Every appendFileSync below targets ~/.orbit/orbit.log, but nothing created
// that directory until ensureOrbitDirs() runs deep inside whenReady. A crash
// before that point wrote nothing at all: the append threw ENOENT and the
// surrounding catch discarded it. Two testers hit a terminal startup failure
// on a freshly reset machine and produced no log, no directory and no Sentry
// event, because the consent read needs that same missing directory.
//
// Create the directory once at module load, and fall back to the OS temp dir
// when even that fails, so an early crash always lands somewhere readable.
const ORBIT_FALLBACK_LOG = join(tmpdir(), 'orbit-early-boot.log');
let _orbitLogDirReady = false;
try { mkdirSync(orbitDir, { recursive: true }); _orbitLogDirReady = true; } catch { /* fall back below */ }
const _bootLogRotation = process.env.ORBIT_SERVER_MODE === '1'
  ? { rotated: false, skipped: 'server-sidecar' }
  : rotateOrbitLogForBoot();

function orbitAppendLog(line) {
  try {
    if (!_orbitLogDirReady) {
      mkdirSync(orbitDir, { recursive: true });
      _orbitLogDirReady = true;
    }
    appendFileSync(orbitLog, line);
    return;
  } catch { /* the canonical log is unreachable; try the fallback */ }
  try { appendFileSync(ORBIT_FALLBACK_LOG, line); } catch { /* logging must never crash the app */ }
}

// Persist main-process liveness before the dashboard/server startup can block
// the event loop.  A future boot reconciles the old heartbeat only when no
// deliberate clean-exit marker exists; an external TerminateProcess therefore
// leaves durable, attributable evidence instead of a silent disappearance.
let _mainProcessLiveness = null;
try {
  const prior = reconcilePreviousMainProcessRun({
    orbitDirectory: orbitDir,
    inspectTermination: ({ pid, ppid }) => inspectMainProcessTerminationEvidence({ orbitDirectory: orbitDir, pid, ppid }),
  });
  if (prior.report) orbitAppendLog(`[main-liveness] recovered unclean prior pid=${prior.report.lastHeartbeat?.pid ?? 'unknown'}\n`);
  registerWindowsLocalDumps({ orbitDirectory: orbitDir, log: orbitAppendLog });
  _mainProcessLiveness = startMainProcessHeartbeat({ orbitDirectory: orbitDir });
} catch { /* early diagnostics must never prevent Orbit startup */ }

// ── Global safety net: suppress "Object has been destroyed" ──
// These errors occur when Electron IPC or timers fire after a
// BrowserWindow is closed. They are harmless but crash the app.
// Suppressed errors are logged to the canonical Orbit log for later cleanup.
function logSuppressedError(label, err) {
  try {
    const ts = new Date().toISOString();
    const stack = err?.stack || String(err);
    orbitAppendLog(`[${ts}] [GUARD] ${label}: ${stack}\n`);
  } catch { /* logging must never crash the app */ }
}

const ORBIT_DOT_DIR = `.${'orbit'}`;
const ORBIT_SANDBOX_DOT_DIR = `${ORBIT_DOT_DIR}-sandbox`;

function runtimeOrbitPath(...parts) {
  return join(homedir(), isSandbox ? ORBIT_SANDBOX_DOT_DIR : ORBIT_DOT_DIR, ...parts);
}

function normalOrbitPath(...parts) {
  return join(homedir(), ORBIT_DOT_DIR, ...parts);
}

function sandboxOrbitPath(...parts) {
  return join(homedir(), ORBIT_SANDBOX_DOT_DIR, ...parts);
}

// Synchronously write a crash report to the active Orbit data directory so the server picks
// it up on next start and broadcasts it to the dashboard.
// Uses only hoisted ES module imports (mkdirSync, writeFileSync, readFileSync,
// join, homedir) so it works even before module body code has run.
function writeElectronCrashReport(type, err) {
  try {
    const _fs   = { mkdirSync, writeFileSync, readFileSync };
    const _path = { join };
    const _os   = { homedir };
    const isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
    const dir = _path.join(_os.homedir(), isSandbox ? ORBIT_SANDBOX_DOT_DIR : ORBIT_DOT_DIR);
    _fs.mkdirSync(dir, { recursive: true });
    let recentLog = null;
    try {
      const logFile = _path.join(dir, 'orbit.log');
      const raw = _fs.readFileSync(logFile, 'utf8');
      recentLog = raw.split('\n').slice(-50).join('\n');
    } catch { /* log may not exist */ }
    const report = {
      id: `crash_${Date.now()}_${Math.floor(Math.random() * 0xffff).toString(16)}`,
      timestamp: new Date().toISOString(),
      type: `electron:${type}`,
      error: {
        message: err?.message || String(err),
        stack:   err?.stack   || null,
        name:    err?.name    || null,
      },
      recentLog,
    };
    _fs.writeFileSync(_path.join(dir, `crash-report-${Date.now()}.json`), JSON.stringify(report, null, 2), 'utf8');
  } catch { /* never let crash reporting crash the process */ }
}

const _shutdownState = { exitIntent: false };

process.on('uncaughtException', (err) => {
  // A normal quit can close renderer IPC before a queued console write lands.
  // Do not turn that expected EIO/EPIPE into a crash report or rethrow; the
  // same write failure outside shutdown remains fatal and is handled below.
  if (isExpectedShutdownIoException(err, {
    exitIntent: _shutdownState.exitIntent,
    appQuitting: app.isQuiting === true,
  })) {
    try { orbitAppendLog(`[${new Date().toISOString()}] [main-shutdown] suppressed renderer write ${err?.code || err?.message || err}\n`); } catch {}
    return;
  }
  if (err?.message?.includes('Object has been destroyed')) {
    console.error('[GUARD] Suppressed destroyed object error:', err.stack);
    logSuppressedError('uncaughtException', err);
    return;
  }
  // A file-watcher syscall error (EPERM/ENOENT on the 'watch' syscall) is
  // benign — a watched path was rotated or deleted out from under an
  // fs.watch handle (routine on Windows during git pull/stash and log
  // rotation). Suppress it like the destroyed-object guard above instead
  // of re-throwing, which would take the whole app down.
  if (isFileWatcherException(err)) {
    console.error('[GUARD] Suppressed file-watcher error:', err.stack);
    logSuppressedError('uncaughtException', err);
    return;
  }
  // #923 diag: also write to orbit.log so drag-end crashes surface there
  try { orbitAppendLog(`[${new Date().toISOString()}] [main-crash] uncaughtException: ${err?.stack || err}\n`); } catch {}
  Sentry.captureException(err);
  // Write crash report before re-throwing so next launch can surface it
  writeElectronCrashReport('uncaughtException', err);
  throw err;
});

process.on('unhandledRejection', (reason) => {
  if (reason?.message?.includes('Object has been destroyed')) {
    console.error('[GUARD] Suppressed destroyed object rejection:', reason.stack);
    logSuppressedError('unhandledRejection', reason);
    return;
  }
  try { orbitAppendLog(`[${new Date().toISOString()}] [main-crash] unhandledRejection: ${reason?.stack || reason}\n`); } catch {}
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)));
  // Write crash report for visibility (Electron main process doesn't exit on rejection)
  writeElectronCrashReport('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
});

// #923 diag: log the exit path so we can distinguish clean shutdown from
// native crash. If these entries appear in orbit.log immediately after a
// drag, the crash is a JS-level exit. If they DON'T appear, the main
// process died from a native-level event beyond Node's reach.
// Exit attribution. Three unexplained exits in one day each produced a single
// `[main-exit] code=0` line and nothing else — indistinguishable from a
// deliberate quit, an updater relaunch, and an externally-terminated process
// that still ran this handler. Record WHO asked to exit at the moment of the
// ask, so the exit line can name it. `intent=none` is the informative case: it
// means nothing inside Orbit requested the exit.
let _exitIntent = null;
function recordExitIntent(source, detail) {
  // First ask wins — quit paths chain (app.quit -> process.exit) and the
  // originating call is the one worth keeping.
  if (_exitIntent) return;
  _shutdownState.exitIntent = true;
  _exitIntent = {
    source,
    detail: detail === undefined || detail === null ? null : String(detail),
    at: new Date().toISOString(),
    stack: new Error(`exit-intent:${source}`).stack,
  };
  try {
    orbitAppendLog(`[${_exitIntent.at}] [main-exit-intent] source=${source}${_exitIntent.detail ? ` detail=${_exitIntent.detail}` : ''}\n`);
  } catch {}
}

// Wrap the termination entry points rather than editing each call site, so a
// path added later is attributed without anyone remembering to instrument it.
// Each wrapper only records and delegates — no behavioural change.
for (const [target, method] of [[app, 'quit'], [app, 'exit'], [app, 'relaunch'], [process, 'exit']]) {
  try {
    const original = target[method].bind(target);
    const label = target === process ? `process.${method}` : `app.${method}`;
    target[method] = (...args) => {
      recordExitIntent(label, args.length ? args[0] : undefined);
      return original(...args);
    };
  } catch { /* never block startup on instrumentation */ }
}

process.on('exit', (code) => {
  try {
    const intent = _exitIntent;
    const parts = [
      `code=${code}`,
      `intent=${intent ? intent.source : 'none'}`,
      intent?.detail ? `detail=${intent.detail}` : '',
      intent?.at ? `intentAt=${intent.at}` : '',
      `uptimeSec=${Math.round(process.uptime())}`,
      `rssMB=${Math.round(process.memoryUsage().rss / 1048576)}`,
    ].filter(Boolean);
    orbitAppendLog(`[${new Date().toISOString()}] [main-exit] ${parts.join(' ')}\n`);
    // Single line — orbit.log is scanned with line-oriented tools and a raw
    // multi-line stack would break that.
    const stack = intent?.stack || new Error('exit-without-recorded-intent').stack;
    orbitAppendLog(`[${new Date().toISOString()}] [main-exit-stack] ${String(stack).replace(/\s*\n\s*/g, ' | ')}\n`);
    // An exit handler alone is not proof of a clean quit (it also runs for some
    // fatal JS paths).  Only an explicit Orbit exit intent can clear the next
    // boot's stale-heartbeat diagnosis.
    if (_exitIntent && Number(code) === 0 && _mainProcessLiveness) {
      recordMainProcessCleanExit({ orbitDirectory: orbitDir, runId: _mainProcessLiveness.runId, code });
    }
  } catch {}
});
process.on('beforeExit', (code) => {
  try { orbitAppendLog(`[${new Date().toISOString()}] [main-beforeExit] code=${code}\n`); } catch {}
});
for (const sig of ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGABRT', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      try { orbitAppendLog(`[${new Date().toISOString()}] [main-signal] ${sig}\n`); } catch {}
    });
  } catch { /* not all signals available on Windows */ }
}

// ── Dev mode: npm run dev opens DevTools ──────────────────────
const isDev = process.argv.includes('--dev');

// ── Sandbox mode (#625b) ──────────────────────────────────────
// Launch with --sandbox CLI arg or ORBIT_SANDBOX=1 env var to use
// the sandbox Orbit data directory instead of the normal config directory.
// paths.js detects it at import time; here we propagate it to server
// child processes via process.env so they also use the sandbox dir.
let isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
if (isSandbox) process.env.ORBIT_SANDBOX = '1'; // propagate to spawned server
const _sandboxDir      = sandboxOrbitPath();
const _sandboxFlagPath = join(_sandboxDir, 'sandbox.flag');

const ORBIT_NODE_NAME = (() => {
  const activeConfigPath = runtimeOrbitPath('config.json');
  try {
    const config = JSON.parse(readFileSync(activeConfigPath, 'utf8'));
    return config?.settings?.nodeName
      || config?.settings?.node_name
      || config?.nodeName
      || config?.node_name
      || hostname();
  } catch {
    return hostname();
  }
})();

// Crash counter for auto-exit after 3 consecutive failures (#663)
let _sandboxCrashCount   = 0;
let _sandboxAutoExitTimer = null;

// Heap headroom for multi-project queue runs (#6512). Electron's default
// old-space (~512MB) saturates during completion-projection + dashboard work.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=2048');

// ── Native window occlusion off (blank window after idle) ──
// On Windows, Chromium hides a window's page whenever it computes the window
// as covered, and treats every window as covered while the display is off.
// Measured 2026-12-15 after the display slept: the dashboard's
// Chrome_RenderWidgetHostHWND stayed parked under Chromium's hidden parent
// window, the page delivered no frames (CDP captureScreenshot never returned)
// and the window showed only its background colour. A GPU-process restart,
// a reload, a resize and a minimize/restore all left it blank, because the
// occlusion state never cleared. Turning the calculation off keeps the page
// shown whenever the window is shown; minimized and hidden windows still
// throttle. Chromium reads only the last disable-features switch, so add any
// other disabled feature to this same list.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

// ── ANGLE backend override (#2045) — must be set before app is ready ──
// Chromium uses ANGLE on Windows to translate WebGL/Skia calls to a native
// graphics API. Default on Windows is D3D11, which has documented stalling
// patterns on NVIDIA + Chromium 33 for compositor-heavy workloads. Users
// experiencing intermittent hover/scroll/drag hangs can experiment via
// config.gpu.angleBackend in ~/.orbit/config.json:
//
//   "gl"          — OpenGL backend, frequently smoother on NVIDIA Windows
//   "vulkan"      — modern backend, requires recent NVIDIA driver (>= 525)
//   "d3d11"       — current default behavior (explicitly select if you want
//                   to verify the default isn't being silently overridden)
//   "swiftshader" — software-only fallback, slow but immune to GPU pathology
//                   (use only to confirm the bug IS in the GPU pipeline)
//   omitted or "default" — let Chromium pick (== "d3d11" on Windows)
//
// To test: set config.gpu.angleBackend to one of the above and restart Orbit.
// Look in ~/.orbit/orbit.log for the line confirming which backend is active.
try {
  const raw = require('node:fs').readFileSync(configPath, 'utf8');
  const cfg = JSON.parse(raw);
  const angleBackend = cfg.gpu?.angleBackend;
  if (typeof angleBackend === 'string' && angleBackend && angleBackend !== 'default') {
    app.commandLine.appendSwitch('use-angle', angleBackend);
    const _angleMsg = `[Orbit] ANGLE backend override: --use-angle=${angleBackend}`;
    console.log(_angleMsg);
    try { orbitAppendLog(`[${new Date().toISOString()}] ${_angleMsg}\n`); } catch {}
  }
} catch { /* config not readable yet — use Chromium default backend */ }

// ── Remote debugging port (CDP) — must be set before app is ready ──
// Probes preferred port (config.devtools.remoteDebuggingPort, default 9222);
// increments up to CDP_PORT_FALLBACK_RANGE times if taken; skips CDP if all taken.
const _CDP_PORT_FALLBACK_RANGE = 10;
function _checkPortFree(port) {
  return new Promise(resolve => {
    const srv = require('node:net').createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}
const _remoteDebuggingBootstrap = (async () => {
  // The sidecar inherits the UI main's boot state; it must not start a second
  // debugging listener or clear the UI process's persisted probe result.
  if (process.env.ORBIT_SERVER_MODE) return null;
  let _rdEnabled = false;
  let _preferredPort = 9222;
  try {
    const raw = readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    if (normalizeRemoteDebuggingConfig(cfg)) saveConfig(cfg);
    _rdEnabled = cfg.devtools?.remoteDebugging === true;
    _preferredPort = remoteDebuggingPreferredPort(cfg.devtools?.remoteDebuggingPort);
  } catch { /* config not readable yet — leave disabled */ }
  // A previous process may have left an active port behind. It is not valid
  // for this process until the post-ready CDP probe succeeds.
  try {
    mutateConfig((cfg) => {
      normalizeRemoteDebuggingConfig(cfg);
      clearRemoteDebuggingActivePort(cfg);
    });
  } catch { /* non-fatal; the read model remains fail-closed */ }
  if (!_rdEnabled) return null;

  let chosenPort = null;
  for (let i = 0; i <= _CDP_PORT_FALLBACK_RANGE && _preferredPort + i <= 65535; i++) {
    if (await _checkPortFree(_preferredPort + i)) { chosenPort = _preferredPort + i; break; }
  }

  if (chosenPort === null) {
    const msg = `[Orbit] Remote debugging DISABLED — all ports ${_preferredPort}–${Math.min(65535, _preferredPort + _CDP_PORT_FALLBACK_RANGE)} in use`;
    console.warn(msg);
    try { orbitAppendLog(`[${new Date().toISOString()}] ${msg}\n`); } catch {}
    return null;
  }

  app.commandLine.appendSwitch('remote-debugging-port', String(chosenPort));
  return { chosenPort, preferredPort: _preferredPort };
})();

// Capture after startup switches are fixed, before any server child starts.
await _remoteDebuggingBootstrap;
const _nativeApprovalBootCdpState = process.env.ORBIT_SERVER_MODE
  ? readBootCdpState() : captureMainBootCdpState(app.commandLine);
// Non-secret boot metadata inherited by the managed server, never authority.
process.env.ORBIT_BOOT_CDP_ACTIVE = _nativeApprovalBootCdpState.active ? '1' : '0';
process.env.ORBIT_BOOT_CDP_PORT = String(_nativeApprovalBootCdpState.port || '');

function _probeRemoteDebuggingPort(port) {
  return new Promise(resolve => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: '/json/version', method: 'GET', timeout: 1000 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.once('error', () => resolve(false));
    req.once('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

async function _finalizeRemoteDebuggingLaunch() {
  const launch = await _remoteDebuggingBootstrap;
  if (!launch) return false;
  let bound = false;
  for (let attempt = 0; attempt < 20 && !bound; attempt++) {
    bound = await _probeRemoteDebuggingPort(launch.chosenPort);
    if (!bound) await new Promise(resolve => setTimeout(resolve, 100));
  }
  let recorded = false;
  try {
    mutateConfig((cfg) => {
      recorded = recordRemoteDebuggingPortAfterBind(cfg, launch.chosenPort, { bound });
    });
  } catch { recorded = false; }
  const msg = recorded
    ? `[Orbit] Remote debugging enabled on port ${launch.chosenPort}${launch.chosenPort !== launch.preferredPort ? ` (preferred: ${launch.preferredPort})` : ''}`
    : `[Orbit] Remote debugging DISABLED — port ${launch.chosenPort} was not bound by this process`;
  console[recorded ? 'log' : 'warn'](msg);
  try { orbitAppendLog(`[${new Date().toISOString()}] ${msg}\n`); } catch {}
  return recorded;
}

// A crash-recovery relaunch starts this process before the zombie renderer
// quits. Acknowledge that the new executable and app entry loaded, then wait
// for the old single-instance lock to disappear before competing for it.
const _freshRelaunchParentPid = freshRelaunchParentPid(process.argv);
if (_freshRelaunchParentPid) {
  await new Promise(resolveReady => {
    if (typeof process.send !== 'function') {
      resolveReady();
      return;
    }
    try {
      process.send({ type: FRESH_RELAUNCH_READY_MESSAGE, pid: process.pid }, () => {
        try { process.disconnect?.(); } catch {}
        resolveReady();
      });
    } catch {
      resolveReady();
    }
  });
  const parentExited = await waitForRelaunchParentExit(_freshRelaunchParentPid);
  if (!parentExited) {
    try { orbitAppendLog(`[${new Date().toISOString()}] [fresh-relaunch] parent ${_freshRelaunchParentPid} did not exit before handoff deadline\n`); } catch {}
    process.exit(1);
  }
}

// ── Port reclaim (#752) ───────────────────────────────────────
// "Auto-kill anything holding the Orbit port before trying to start" was the
// stated intent, but it only ever existed on Windows. On macOS and Linux a
// stale instance kept the port and the new launch quietly attached to it.
//
// The single-instance lock does not cover this: requestSingleInstanceLock() is
// scoped to --user-data-dir, so a sandbox launch (its own user-data-dir) and a
// dev launch are invisible to each other by design. The port is the only thing
// they actually contend for, which makes it the right place to check.
//
// Safer than the Windows branch it replaces: that one killed whatever held the
// port. This kills only a process whose command line is recognisably an Orbit
// instance, so an unrelated program on 4853 is reported and left alone.
const ORBIT_PORT_HOLDER_SIGNATURE = /(orbit|electron)/i;

function _orbitPortHolderPids(targetPort, execSyncFn) {
  const pids = new Set();
  try {
    if (process.platform === 'win32') {
      const out = execSyncFn('netstat -ano', { encoding: 'utf8', timeout: 3000 }) || '';
      for (const line of String(out).split('\n')) {
        const m = line.trim().match(/^TCP\s+[^\s]*:(\d+)\s+.*?\s+(\d+)\s*$/);
        if (m && parseInt(m[1], 10) === targetPort) pids.add(parseInt(m[2], 10));
      }
    } else {
      const out = execSyncFn(`lsof -nP -iTCP:${targetPort} -sTCP:LISTEN -t`, { encoding: 'utf8', timeout: 3000 }) || '';
      for (const line of String(out).split('\n')) {
        const pid = parseInt(line.trim(), 10);
        if (pid) pids.add(pid);
      }
    }
  } catch { /* nothing listening, or the tool is unavailable */ }
  pids.delete(process.pid);
  pids.delete(process.ppid);
  return [...pids];
}

function _describePid(pid, execSyncFn) {
  if (process.platform === 'win32') return 'unknown';
  try {
    return String(execSyncFn(`ps -o command= -p ${pid}`, { encoding: 'utf8', timeout: 2000 }) || '').trim();
  } catch { return ''; }
}

async function reclaimOrbitPort(targetPort, deps = {}) {
  const log = deps.log || orbitStartupLog;
  let execSyncFn = deps.execSync;
  if (!execSyncFn) {
    try { ({ execSync: execSyncFn } = await import('../src/managed-child-process.js')); } catch { return { killed: [], skipped: [] }; }
  }
  const killFn = deps.kill || ((pid, signal) => process.kill(pid, signal));
  const killed = [];
  const skipped = [];
  for (const pid of _orbitPortHolderPids(targetPort, execSyncFn)) {
    const command = _describePid(pid, execSyncFn);
    if (command && !ORBIT_PORT_HOLDER_SIGNATURE.test(command)) {
      skipped.push({ pid, command });
      log(`[startup] port ${targetPort} is held by pid=${pid} which is not an Orbit process; leaving it alone: ${command.slice(0, 120)}`);
      continue;
    }
    try {
      if (process.platform === 'win32') execSyncFn(`taskkill /F /PID ${pid}`, { timeout: 2000 });
      else killFn(pid, 'SIGTERM');
      killed.push(pid);
      log(`[startup] Killed port-${targetPort} holder pid=${pid}`);
    } catch (err) {
      log(`[startup] could not stop port-${targetPort} holder pid=${pid}: ${err?.message || err}`);
    }
  }
  // A SIGTERM'd Electron needs a moment to release the socket; starting into a
  // still-bound port is the same failure this function exists to prevent.
  if (killed.length && process.platform !== 'win32') {
    const phaseClock = deps.phaseClock;
    phaseClock?.begin?.('port_reclaim_sleep', 'sleep');
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      phaseClock?.end?.('port_reclaim_sleep');
    }
    for (const pid of _orbitPortHolderPids(targetPort, execSyncFn)) {
      if (!killed.includes(pid)) continue;
      try { killFn(pid, 'SIGKILL'); log(`[startup] port-${targetPort} holder pid=${pid} ignored SIGTERM; sent SIGKILL`); } catch { /* already gone */ }
    }
  }
  return { killed, skipped };
}

// ── Single instance lock ──────────────────────────────────────
// Server sidecar processes (ORBIT_SERVER_MODE) must NOT compete for the lock —
// the UI instance holds it. Skip the lock entirely in server mode.
const gotLock = process.env.ORBIT_SERVER_MODE
  ? true
  : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

// ── orbit:// deep link protocol (OAuth callback for Google sign-in) ──
// Must be registered before app.whenReady() on macOS.
if (process.platform === 'darwin') {
  app.setAsDefaultProtocolClient('orbit');
}

// Handle orbit://auth/callback?token=... deep links (macOS)
// Fires when the OS hands a orbit:// URL to the already-running Electron instance.
app.on('open-url', (event, url) => {
  event.preventDefault();
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'auth' && parsed.pathname === '/callback') {
      const token = parsed.searchParams.get('token');
      if (token && typeof _handleOAuthToken === 'function') {
        // Cancel any pending localhost OAuth listener (it won't receive a callback now)
        if (_pendingOAuthCancel) { _pendingOAuthCancel(); _pendingOAuthCancel = null; }
        _handleOAuthToken(token).catch(() => {});
      }
    }
  } catch { /* ignore malformed URLs */ }
});

// After an OAuth sign-in completes, the token arrives at the localhost callback in
// the user's EXTERNAL browser — so focus stays on the browser and the user has to
// alt-tab back to Orbit. Pull Orbit to the foreground the way the second-instance
// handler already does, plus a platform focus-steal (macOS) / taskbar flash (Windows,
// which resists cross-process focus-stealing).
function _focusOrbitWindow(w) {
  focusOrbitWindow(w, { platform: process.platform, application: app });
}

// ── Spellcheck and standard editing context menus ─────────────────────────
// Electron does not automatically expose Chromium's spelling suggestions. Bind
// this once for every WebContents so dashboard windows, webviews, Image Studio,
// and future windows all get the same native editing experience. We only show a
// native menu for editable/selected text (or a misspelling), leaving renderer
// context menus on cards, tabs, and other custom UI untouched.
app.on('web-contents-created', (_event, contents) => {
  contents.on('context-menu', (_contextMenuEvent, params) => {
    const misspelledWord = params.misspelledWord?.trim();
    const hasEditableContext = params.isEditable || Boolean(params.selectionText);
    if (!misspelledWord && !hasEditableContext) return;

    const template = [];
    const editFlags = params.editFlags || {};

    if (misspelledWord) {
      const suggestions = (params.dictionarySuggestions || []).slice(0, 5);
      if (suggestions.length) {
        template.push(...suggestions.map((suggestion) => ({
          label: suggestion,
          click: () => contents.replaceMisspelling(suggestion),
        })));
      } else {
        template.push({ label: 'No suggestions', enabled: false });
      }

      template.push(
        { type: 'separator' },
        {
          label: 'Add to dictionary',
          click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord),
        },
      );
    }

    if (template.length) template.push({ type: 'separator' });
    if (params.isEditable) {
      template.push(
        { role: 'undo', enabled: Boolean(editFlags.canUndo) },
        { role: 'redo', enabled: Boolean(editFlags.canRedo) },
        { type: 'separator' },
      );
    }
    template.push(
      { role: 'cut', enabled: Boolean(editFlags.canCut) },
      { role: 'copy', enabled: Boolean(editFlags.canCopy) },
      { role: 'paste', enabled: params.isEditable && Boolean(editFlags.canPaste) },
      { role: 'selectAll', enabled: params.isEditable && editFlags.canSelectAll !== false },
    );

    const menu = Menu.buildFromTemplate(template);
    const window = BrowserWindow.fromWebContents(contents) || undefined;
    menu.popup({ window, x: params.x, y: params.y });
  });
});

// ── Windows: set App User Model ID (required for taskbar icon grouping) ──
if (process.platform === 'win32') {
  app.setAppUserModelId('com.sivants.orbit');
}

// ── macOS Dock icon (dev mode only — packaged builds use the bundled .icns) ──
// #930: in packaged builds the bundle's .icns (rocket) is correct; this override
// would replace it with the procedurally-generated electron/icon.png.
if (process.platform === 'darwin' && !app.isPackaged) {
  const dockIcon = nativeImage.createFromPath(join(__dirname, 'icon.png'));
  if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
}

// ── Module-level state ────────────────────────────────────────
let win                = null;
let triageViewController = null;
let tabManager = null;
let boardsWindow       = null;
let _boardsWindowBoundsDebounce = null;
const _pendingBoardsWindowOpenIds = new Set();
let _focusResumeCycleController = null;
let _liveSessionBackgroundThrottling = null;
let _rendererUnresponsiveRecovery = null;
let _rendererFreezeCapture = null;

function _dashboardOperatorVisible() {
  try {
    return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  } catch {
    return false;
  }
}

function _publishDashboardOperatorVisibility() {
  if (!win || win.isDestroyed() || win.webContents?.isDestroyed?.()) return;
  win.webContents.send('window:operator-visibility-changed', _dashboardOperatorVisible());
}
// Resolve from the managed pid file before config loads so every main-process
// health check, open, and shutdown flow targets the actual bound port.
let serverPort         = resolveOrbitPort();
let _codexQuotaResumed  = false; // #3077 — guard so Codex session polling resumes once
let _wakeServer        = null;
let _isChild           = null; // Sivants Studio sidecar process
let _isChildPid        = null;
let imageStudioWindow  = null;
let _imageStudioReady  = false;
let _imageStudioOpenPromise = null;
let _imageStudioLastError = null;
let _sweepChild        = null; // Sweep viewer sidecar process
let _sweepChildPid     = null;
let _sweepOwnedByOrbit = false; // true only when THIS process spawned the Sweep child
let _sweepActivePort   = SWEEP_PORT;
const MODEL_REFRESH_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const MODEL_REFRESH_STARTUP_DELAY_MS = 2500;
const MODEL_REFRESH_STARTUP_RETRY_DELAY_MS = 10_000;
const MODEL_REFRESH_STARTUP_MAX_ATTEMPTS = 6;
let _startupModelRefreshScheduled = false;
let _startupModelRefreshInFlight = false;
// #4386/#5291: Sweep embeds in Orbit through its persistent full-canvas iframe,
// mirroring the Image Studio mode host, so there is NO Sweep
// top-level BrowserWindow. We keep only the sidecar state above and this
// in-flight guard for the health-gated server startup.
let _sweepOpenPromise  = null;
let _memtraceChild     = null; // Memtrace sidecar process
let _memtraceStatus   = { state: 'offline', nodeCount: 0, edgeCount: 0, lastIndexedAt: null, activeProject: null, lastPollAt: null };
let _memtraceDaemonState = { pid: null, ownedBySpawn: false, status: 'unknown' };
let _memtraceStatusTimer        = null;
let _memtraceStatusPollInFlight = false;
let _memtracePollingActive      = false;
let _memtraceWorkspaceProcessInfoCache = { pid: null, resolved: false, processInfo: null, promise: null };
let _memtracePortOwnerPidCache = { pid: null, checkedAt: 0, promise: null };
let _memtraceFreshnessReconciler = null;
let _memtraceFreshnessSnapshot = { repositories: [] };
let _memtraceWatcherRestorePromise = null;
let _memtraceWatchersRestoredForOwnerPid = null;
let _memtraceFreshnessJobsProbe = { at: 0, promise: null, jobs: [] };
const _memtraceStatusFallbackBackoff = createMemtraceStatusFallbackBackoff();
let _memtraceDaemonLogBuffer    = [];
let _memtraceDaemonLogTails     = { stdout: '', stderr: '' };
let _memtraceLastHealthyAt      = 0;
let _memtraceCapability = { capability: 'unknown', failures: 0, restartTimes: [], lastProbeAt: 0, needsAttention: false };
let _memtraceCapabilityRestartPromise = null;
const MEMTRACE_CAPABILITY_PROBE_INTERVAL_MS = 2 * 60 * 1000;
let _memtraceAutoStartPromise   = null;
let _memtraceAutoStartFired     = false;
let _memtraceTrackedStartupLatchPid = null;
let _memtraceDeferredAutoStartTimer = null;
let _memtraceEnabledAutoStartRequestedAt = null;
let _memtraceExpectedStopInProgress = false;
let _memtraceLastStartedWithLicense = false;
let _memtraceLastLicenseSource = 'none';
let _memtraceImportedLicenseFallbackInProgress = false;
let _memtraceUnlicensedStartLogged = false;
let _memtraceLicenseRefresher = null;
let _memtraceLicenseRestartPromise = null;
let _readMemtraceLicenseSourceCached = null;
let _readBakedMemtraceLicenseKeyCached = null;
const _invalidateMemtraceLicenseCaches = () => {
  _readMemtraceLicenseSourceCached?.invalidate();
  _readBakedMemtraceLicenseKeyCached?.invalidate();
};
const _memtraceLicenseCacheServices = new Set([
  MEMTRACE_SERVER_LICENSE_SERVICE,
  MEMTRACE_LICENSE_SOURCE_SERVICE,
  'MEMTRACE_LICENSE_KEY',
  'memtrace_license_key',
  'memtrace-oem-license-key',
  'memtrace_oem_license_key',
]);
let _memtraceLifecycle = null;
let _sivantsVaultHttpReady = false;
const _sivantsVaultReadBackoff = createVaultReadBackoff({ baseDelayMs: 1_000, maxDelayMs: 30_000 });
const _sivantsVaultReadInflight = new Map();
const _memtraceSpawnEnvBreaker  = createMemtraceSpawnEnvBreaker();
let _memtraceSpawnEnvStateWriteKey = '';
const MEMTRACE_SPAWN_ENV_RETRY_FAILED = Symbol('memtraceSpawnEnvRetryFailed');
let _signInComplete    = true; // false during first-run sign-in; gates onStateChange→loadDashboard
// #ding: suppress the OS-notification (Windows ding) burst from the SSE event REPLAY that fires
// right after the renderer (re)loads — stale deploy-failed / needs-input events replay on connect
// and each would otherwise ring ("ding ding on launch"). _lastRendererReadyAt is stamped on every
// did-finish-load; genuine live events after the short grace notify normally.
let _lastRendererReadyAt = 0;
const OS_NOTIFY_STARTUP_GRACE_MS = 10_000;
let _pendingOAuthCancel = null;
let _relayPollTimer = null;
let _vaultApprovalEventBridgeStarted = false;
const authSideEffectsLifecycle = (() => {
  let inFlight = false;
  let hasCompletedAuthSideEffects = false;
  return Object.freeze({
    markStarted() {
      inFlight = true;
    },
    markCompleted() {
      hasCompletedAuthSideEffects = true;
      inFlight = false;
    },
    markFailed() {
      inFlight = false;
    },
    hasCompleted() {
      return hasCompletedAuthSideEffects;
    },
    isInFlight() {
      return inFlight;
    },
  });
})();
const _returningUserAuthRefresh = createReturningUserAuthRefreshScheduler({
  isDashboardReady: () => _dashboardReadyReceived,
  hasCompleted: () => authSideEffectsLifecycle.hasCompleted(),
  isInFlight: () => authSideEffectsLifecycle.isInFlight(),
  getToken: () => _getSivantsVaultKey('sivants-jwt'),
  refresh: (token) => _handleOAuthToken(token),
  logger: orbitStartupLog,
});
app.isQuiting = false;
const QUIT_GRACEFUL_CHECK_TIMEOUT_MS = 1_000;

// ── Load dashboard — always fresh, never from Electron cache ──
function orbitStartupLog(msg) {
  try { orbitAppendLog(`[${new Date().toISOString()}] [startup] ${msg}\n`); } catch { /* ignore */ }
}

if (_bootLogRotation.rotated) {
  orbitStartupLog('[log] previous boot retained as orbit.log.1; active boot log started fresh');
} else if (_bootLogRotation.error) {
  orbitStartupLog(`[log] previous boot rotation skipped: ${_bootLogRotation.error}`);
}

function _recordDashboardStartupPhase(name, durationMs) {
  _dashboardStartupPhases.push({ name, durationMs: Math.max(0, Math.round(durationMs)) });
}

async function _measureColdStartPhase(name, kind, fn) {
  _coldStartPhases.begin(name, kind);
  try {
    return await fn();
  } finally {
    _coldStartPhases.end(name);
  }
}

function _carveColdStartDatabasePhase() {
  if (!_coldStartSpawnedServer) return;
  const measured = Number(getColdStartServerMeasurements()?.db_open_migrations);
  if (!Number.isFinite(measured) || measured <= 0) return;
  _coldStartPhases.carve('server_online_wait', 'db_open_migrations', measured)
    || _coldStartPhases.carve('server_start', 'db_open_migrations', measured);
}

function _emitDashboardStartupBudget() {
  if (_dashboardStartupBudgetEmitted || !_appReadyAt) return;
  _dashboardStartupBudgetEmitted = true;
  const dashboardReadyMs = Math.max(0, Math.round(Date.now() - _appReadyAt));
  const overBudget = dashboardReadyMs > DASHBOARD_STARTUP_BUDGET_MS;
  orbitStartupLog(`[startup-budget] dashboard_ready_ms=${dashboardReadyMs} budget_ms=${DASHBOARD_STARTUP_BUDGET_MS} over=${overBudget}`);
  if (overBudget) {
    const phases = _dashboardStartupPhases
      .slice()
      .sort((left, right) => right.durationMs - left.durationMs)
      .map(({ name, durationMs }) => `${name}=${durationMs}ms`)
      .join(', ');
    orbitStartupLog(`[startup-budget] phases_largest_first=${phases || 'unavailable'}`);
  }
}

function _clearDashboardLoadNoProgressTimer() {
  if (_dashboardLoadState.noProgressTimer) {
    clearTimeout(_dashboardLoadState.noProgressTimer);
    _dashboardLoadState.noProgressTimer = null;
  }
}

// Is the window actually showing a dashboard, or just a URL that looks right?
// A navigation stopped mid-parse leaves document.body === null while
// webContents.getURL() still reports the dashboard origin and readyState reports
// "complete" — the exact state behind "Orbit launched to a blank window". Every
// "already loaded, skip the reload" guard has to ask the DOM, not the URL.
// Returns null when the renderer does not answer in time: a busy renderer is
// alive, and callers must treat null as "unknown", never as "broken".
async function _probeRendererDocument(window, timeoutMs = 4000) {
  try {
    if (!window || window.isDestroyed() || !window.webContents || window.webContents.isDestroyed()) return null;
    const probe = window.webContents.executeJavaScript(
      `({ htmlLength: document.documentElement ? document.documentElement.outerHTML.length : 0,
          hasBody: !!document.body,
          bodyChildren: document.body ? document.body.children.length : 0,
          dashboardReady: !!document.querySelector('.dashboard-ready') })`,
      true,
    );
    return await Promise.race([
      probe,
      new Promise(resolve => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  } catch {
    return null;
  }
}

// Only ever POSITIVE evidence of a blank page. A renderer that is merely too
// busy to answer (probe === null) must not be torn down and reloaded — that
// would turn a slow boot into a reload loop.
function _rendererDefinitelyBlank(probe) {
  return probe !== null && probe !== undefined && (probe.hasBody !== true || Number(probe.bodyChildren || 0) === 0);
}

function _dashboardFailureCanRetryUntilHealthy(dashboardHttpError, serverState) {
  if (serverState !== 'starting') return false;
  if (!dashboardHttpError) return true;
  return dashboardHttpError.status === 404 || dashboardHttpError.status === 503;
}

function _surfaceDashboardRetryGiveUp(reason) {
  const message = `Dashboard failed to load (${reason}). Orbit stopped retrying. Press Ctrl+R to try again.`;
  _splashSend('orbit:startupNavigationFailed', message);
  void _forwardBootReadinessToServer({ trigger: 'navigation-failed', bootId: _bootReadinessId,
    navigationId: _primaryDashboardNavigationId, primary: true });
}

function _scheduleDashboardLoadRetry() {
  const policy = _dashboardLoadState.retryPolicy;
  if (_dashboardLoadState.inFlight || policy.timer || policy.state === 'gave-up') return;

  const now = Date.now();
  if (policy.startedAt === null) policy.startedAt = now;
  const elapsedMs = now - policy.startedAt;
  if (elapsedMs >= policy.wallClockCapMs) {
    policy.state = 'gave-up';
    orbitStartupLog(`[startup] dashboard load retries gave up wall_clock_ms=${elapsedMs} cap_ms=${policy.wallClockCapMs} attempts=${policy.attempts}`);
    _surfaceDashboardRetryGiveUp('startup retry time limit reached');
    return;
  }
  if (policy.attempts >= policy.hardAttemptCeiling && !policy.retryUntilHealthy) {
    policy.state = 'gave-up';
    orbitStartupLog(`[startup] dashboard load retries gave up hard ceiling attempts=${policy.attempts}/${policy.hardAttemptCeiling}`);
    _surfaceDashboardRetryGiveUp('retry limit reached');
    return;
  }

  const attempt = ++policy.attempts;
  policy.state = 'retrying';
  const backoffMs = Math.min(DASHBOARD_LOAD_RETRY_BASE_MS * (2 ** (attempt - 1)), DASHBOARD_LOAD_RETRY_MAX_MS);
  const delayMs = Math.min(backoffMs, policy.wallClockCapMs - elapsedMs);
  orbitStartupLog(`[startup] dashboard load retry scheduled attempt=${attempt}/${policy.hardAttemptCeiling} delay_ms=${delayMs} retry_until_healthy=${policy.retryUntilHealthy}`);
  policy.timer = setTimeout(() => {
    policy.timer = null;
    const retryElapsedMs = Date.now() - policy.startedAt;
    if (retryElapsedMs >= policy.wallClockCapMs) {
      policy.state = 'gave-up';
      orbitStartupLog(`[startup] dashboard load retries gave up wall_clock_ms=${retryElapsedMs} cap_ms=${policy.wallClockCapMs} attempts=${policy.attempts}`);
      _surfaceDashboardRetryGiveUp('startup retry time limit reached');
      return;
    }
    if (_dashboardLoadState.inFlight) {
      orbitStartupLog('[startup] dashboard load retry suppressed — load still in flight');
      return;
    }
    void loadDashboard(_dashboardLoadState.window, _dashboardLoadState.port);
  }, delayMs);
  policy.timer.unref?.();
}

// #4808 — Finder/Dock-launched apps on macOS only get the bare system PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), never the login shell's PATH from
// .zshrc/.zprofile. Every quota CLI probe (claude, codex, agy) resolves its
// binary via `which <bin>` against process.env.PATH, so on a machine where
// those tools live under Homebrew or ~/.local/bin, resolution silently fails
// and the quota panels show "no snapshot" / "not detected" — not a missing
// binary, a missing PATH. Runs once at module load, synchronously, before any
// spawn/spawnSync in this process (or the server child it forks, which
// inherits process.env) can resolve a CLI with the wrong environment.
function _fixGuiLoginShellPath() {
  if (process.platform === 'win32') return;
  const userShell = resolveLoginShell();
  try {
    const { spawnSync } = require('../src/managed-child-process.cjs');
    const out = spawnSync(userShell, loginShellPathArgs(), { encoding: 'utf8', timeout: 5000 });
    const shellPath = parseLoginShellPathOutput(out.stdout);
    // Linux launchers (app grid, .desktop file, autostart) may never have
    // sourced the profile that adds ~/.local/bin or nvm, and a shell whose
    // profile is slow or broken returns nothing — still add the usual
    // per-user install directories so `claude` and `codex` are found.
    const linuxDirs = process.platform === 'linux' ? linuxUserBinDirs() : [];
    if (!shellPath && !linuxDirs.length) return;
    const current = String(process.env.PATH || '');
    const merged = mergePathLists(shellPath, current, linuxDirs);
    if (merged !== current) {
      process.env.PATH = merged;
      orbitStartupLog(`[path-fix] merged login-shell PATH via ${userShell} (${current.split(':').filter(Boolean).length} -> ${merged.split(':').filter(Boolean).length} entries)`);
    }
  } catch (err) {
    orbitStartupLog(`[path-fix] failed to read login-shell PATH via ${userShell}: ${err?.message || err}`);
  }
}
_fixGuiLoginShellPath();

const startupWindows = createStartupWindowController({ log: orbitStartupLog });

// Electron is the authoritative source for packaging/runtime identity. Pass it
// to both inline and child server paths so a user-set strict env var can never
// turn a packaged production process into a fatal guardrail fixture.
process.env.ORBIT_IS_PACKAGED = app.isPackaged ? '1' : '0';
process.env.ORBIT_RUNTIME_MODE = app.isPackaged ? 'production' : 'development';

// Dev (from source): run the Orbit server as a CHILD process by default, via the
// same server-manager.startServer() sidecar the packaged build uses, instead of
// in-process on the Electron UI thread — so the server's synchronous git/startup
// sweeps stay off the UI thread (the runtime-jank root cause). Opt OUT with
// ORBIT_DEV_CHILD_SERVER=0 to fall back to the legacy in-process server.
// Single source of truth for the decision across all dev boot paths.
function _devUseChildServer() {
  return !app.isPackaged && process.env.ORBIT_DEV_CHILD_SERVER !== '0';
}
async function _startDevChildServer() {
  orbitStartupLog('[dev-server] starting server as child via server-manager.startServer() (opt out: ORBIT_DEV_CHILD_SERVER=0)');
  // Authoritative dev signal for server-manager (it can't import app.isPackaged);
  // tells startServer() to spawn src/index.js as electron-as-node rather than the
  // packaged bare-electron path that process.resourcesPath would mis-select.
  process.env.ORBIT_DEV_FROM_SOURCE = '1';
  await startServer();
}

async function _syncLocalMcpAutoConfig(_orbitToken) {
  // The Sivants account JWT is a sign-in trigger only. It is never written as
  // an MCP bearer — /mcp-v2 rejects that JWT, and presenting it disables the
  // localhost bypass.
  try {
    const result = await syncLocalMcpAutoConfig({
      logger: orbitStartupLog,
      orbitPort: getServerPort() || resolveOrbitPort({ configuredPort: serverPort }),
    });
    win?.webContents.send('sivants:localMcpStatus', result.localMcp || getLocalMcpAutoConfigStatus());
  } catch (err) {
    orbitStartupLog(`[local-mcp] Partial Update: ${err.message}`);
    win?.webContents.send('sivants:localMcpStatus', getLocalMcpAutoConfigStatus());
  }
}

// #8526 — "Connect" in the first-run setup panel. Runs the same writer, with
// the selected agent scoped to this request. Like the sign-in refresh, it
// writes nowhere that writer does not. The renderer gets display rows only
// (config path, server name, outcome) — never the entry or its token.
ipcMain.handle('first-run-setup:connect-agents', async (_event, agent) => {
  try {
    const result = await syncLocalMcpAutoConfig({
      onlyAgent: agent,
      logger: orbitStartupLog,
      orbitPort: getServerPort() || resolveOrbitPort({ configuredPort: serverPort }),
    });
    win?.webContents.send('sivants:localMcpStatus', result?.localMcp || getLocalMcpAutoConfigStatus());
    return summarizeAgentConnect(result);
  } catch (err) {
    orbitStartupLog(`[local-mcp] first-run setup connect failed: ${err?.message || err}`);
    return summarizeAgentConnect({ ok: false, reason: 'write-failed', results: {} });
  }
});

async function _readExistingJsonObject(filePath, label) {
  if (!existsSync(filePath)) return { ok: true, skipped: true, reason: 'missing' };
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `${label} must be a JSON object.` };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: `${label} could not be read as valid JSON: ${err.message}` };
  }
}

async function _writeExistingJsonAtomic(filePath, value) {
  if (!existsSync(filePath)) return { ok: true, skipped: true, reason: 'missing' };
  const body = JSON.stringify(value, null, 2) + '\n';
  JSON.parse(body);
  const tmpPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tmpPath, body, 'utf8');
  if (!existsSync(filePath)) {
    try { await fsp.unlink(tmpPath); } catch { /* ignore */ }
    return { ok: true, skipped: true, reason: 'missing' };
  }
  await fsp.rename(tmpPath, filePath);
  return { ok: true };
}

function _isMemtraceRouteHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const command = typeof entry.command === 'string' ? entry.command : '';
  return /\bmemtrace\b/i.test(command) && /\broute\b/i.test(command) && /--hook\b/i.test(command);
}

function _removeMemtraceRouteHooksFromBeforeTool(beforeTool) {
  if (!Array.isArray(beforeTool)) return { next: beforeTool, changed: false };
  let changed = false;
  const next = [];
  for (const group of beforeTool) {
    if (_isMemtraceRouteHookEntry(group)) {
      changed = true;
      continue;
    }
    if (group && typeof group === 'object' && Array.isArray(group.hooks)) {
      const hooks = group.hooks.filter((hook) => {
        const remove = _isMemtraceRouteHookEntry(hook);
        if (remove) changed = true;
        return !remove;
      });
      if (hooks.length === 0) {
        changed = true;
        continue;
      }
      if (hooks.length !== group.hooks.length) {
        next.push({ ...group, hooks });
      } else {
        next.push(group);
      }
      continue;
    }
    next.push(group);
  }
  return { next, changed };
}

async function _syncAgyMcpAutoConfig(_orbitToken) {
  // Gemini MCP credentials are written by syncLocalMcpAutoConfig (hashed tok_
  // bearer + fingerprint ownership). This path only keeps the unrelated
  // memtrace route-hook cleanup in ~/.gemini/settings.json.
  const agySettingsPath = join(homedir(), '.gemini', 'settings.json');

  try {
    const readResult = await _readExistingJsonObject(agySettingsPath, 'AGY settings');
    if (readResult.skipped) {
      orbitStartupLog(`[agy-mcp] skipped missing settings: ${agySettingsPath}`);
      return;
    }
    if (!readResult.ok) {
      orbitStartupLog(`[agy-mcp] skipped invalid settings: ${readResult.error}`);
      return;
    }
    const settings = readResult.value;
    const beforeTool = settings.hooks?.BeforeTool;
    const { next, changed } = _removeMemtraceRouteHooksFromBeforeTool(beforeTool);
    if (!changed) return;
    const nextSettings = {
      ...settings,
      hooks: {
        ...settings.hooks,
        BeforeTool: next,
      },
    };
    const writeResult = await _writeExistingJsonAtomic(agySettingsPath, nextSettings);
    if (!writeResult.skipped) {
      orbitStartupLog(`[agy-mcp] removed memtrace route hook from ${agySettingsPath}`);
    }
  } catch (err) {
    orbitStartupLog(`[agy-mcp] settings cleanup failed non-fatally: ${err.message}`);
  }
}

// #2922e: main-process event-loop lag monitor. When the Electron MAIN process blocks,
// the whole window shows "not responding" while the renderer's own freeze capture stays
// silent (it only sees renderer stalls). A setInterval firing late means the main event
// loop was blocked synchronously. Log any block >1.5s so the freeze can be attributed to
// the main process and correlated with what it was doing.
let _elLastMain = Date.now();
setInterval(() => {
  const now = Date.now();
  const drift = now - _elLastMain - 1000;
  _elLastMain = now;
  if (drift > 1500) {
    const op = _currentMainHeavyOp;
    const culprit = op ? ` culprit="${op.label}" inFlightMs=${Math.round(Date.now() - op.startedAt)}` : ' culprit="none" inFlightMs=0';
    orbitStartupLog(`[event-loop] MAIN process stalled ~${Math.round(drift)}ms${culprit}`);
  }
}, 1000).unref?.();

// ── #3514a — Splash window lifecycle ──────────────────────────
function _splashAlive() {
  return startupWindows.isSplashAlive(splashWin);
}

// Route a startup IPC message to the splash window (host of loading.html).
function _splashSend(channel, ...args) {
  if (_splashAlive()) {
    try { splashWin.webContents.send(channel, ...args); } catch { /* ignore */ }
    return;
  }
  if (!MAIN_WINDOW_OWNS_STARTUP_SURFACE || !_isStartupScreenVisible()) return;
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args);
    }
  } catch { /* ignore */ }
}

function _syncSplashBounds() {
  if (!_splashAlive() || !win || win.isDestroyed()) return;
  try { splashWin.setBounds(win.getBounds()); } catch { /* ignore */ }
}

function _keepSplashAboveMain(reason) {
  startupWindows.keepSplashAboveOrbit(splashWin, reason);
}

function _clearDashboardRevealTimers() {
  if (_dashboardRevealFallbackTimer) {
    clearTimeout(_dashboardRevealFallbackTimer);
    _dashboardRevealFallbackTimer = null;
  }
  if (_dashboardReadyProbeTimer) {
    clearTimeout(_dashboardReadyProbeTimer);
    _dashboardReadyProbeTimer = null;
  }
  if (_dashboardSplashDiagnosticsTimer) {
    clearTimeout(_dashboardSplashDiagnosticsTimer);
    _dashboardSplashDiagnosticsTimer = null;
  }
  _dashboardRevealFallbackArmedAt = null;
}

function _dashboardSplashDiagnostics(reason) {
  const mainUrl = (() => {
    try { return win?.webContents?.getURL?.() || ''; } catch { return ''; }
  })();
  const splashUrl = (() => {
    try { return splashWin?.webContents?.getURL?.() || ''; } catch { return ''; }
  })();
  const fallbackTimerState = _dashboardRevealFallbackTimer
    ? `armed ageMs=${_dashboardRevealFallbackArmedAt ? Date.now() - _dashboardRevealFallbackArmedAt : 'unknown'} capMs=${DASHBOARD_REVEAL_CAP_MS}`
    : 'not-armed';
  orbitStartupLog(`[startup] splash diagnostic (${reason}) mainWindowUrl=${JSON.stringify(mainUrl)} splashUrl=${JSON.stringify(splashUrl)} dashboardShellReadyReceived=${_dashboardShellReadyReceived} dashboardReadyReceived=${_dashboardReadyReceived} fallbackTimer=${fallbackTimerState}`);
}

async function _mainWindowHasDashboardClass(className) {
  try {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return false;
    const url = win.webContents.getURL?.() || '';
    if (!/^https?:\/\/localhost:\d+(?:[/?#]|$)/.test(url) && !/^https?:\/\/127\.0\.0\.1:\d+(?:[/?#]|$)/.test(url)) return false;
    return await win.webContents.executeJavaScript(
      `(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return new URL(location.href).searchParams.get('_t') === ${JSON.stringify(_primaryDashboardNavigationId)} && !!(
        document.body &&
        document.body.classList &&
        document.body.classList.contains(${JSON.stringify(className)}) &&
        document.getElementById('left-sidebar-panel') &&
        document.getElementById('workspace') &&
        document.getElementById('electron-titlebar')
      ); })()`,
      true,
    );
  } catch (err) {
    orbitStartupLog(`[startup] ${className} class probe failed: ${err?.message || err}`);
    return false;
  }
}

async function _revealIfDashboardReadyClass(reason) {
  if (_dashboardReadyReceived) return true;
  const navigationId = _primaryDashboardNavigationId;
  const ready = await _mainWindowHasDashboardClass('dashboard-ready');
  if (ready && navigationId && navigationId === _primaryDashboardNavigationId && !_primaryDashboardReloaded) {
    _dashboardReadyReceived = true;
    if (!_bootPaintSignalAccepted) {
      _bootPaintSignalAccepted = true;
      void _forwardBootReadinessToServer({ trigger: 'paint-signal', bootId: _bootReadinessId,
        navigationId, primary: true, reload: false });
    }
    orbitStartupLog(`[startup] dashboard-ready class observed (${reason}) — revealing main window`);
    _revealMainAndCloseSplash(reason);
    _returningUserAuthRefresh.scheduleAfterDashboard('dashboard-ready-class');
    return true;
  }
  if (_dashboardShellReadyReceived) return false;
  const shellReady = await _mainWindowHasDashboardClass('dashboard-shell-ready');
  if (!shellReady) return false;
  _dashboardShellReadyReceived = true;
  orbitStartupLog(`[startup] dashboard shell class observed (${reason}) — revealing interactive shell`);
  _revealMainAndCloseSplash(reason, { allowShellReady: true });
  return false;
}

function _armDashboardReadyHandoffFallbacks(reason) {
  _clearDashboardRevealTimers();
  _dashboardRevealFallbackArmedAt = Date.now();

  const probeStartedAt = Date.now();
  const probe = async () => {
    _dashboardReadyProbeTimer = null;
    if (_dashboardReadyReceived || !win || win.isDestroyed()) return;
    if (await _revealIfDashboardReadyClass(`${reason}-class-fallback`)) return;
    if (Date.now() - probeStartedAt >= DASHBOARD_READY_PROBE_TIMEOUT_MS) {
      _dashboardSplashDiagnostics(`${reason}-ready-class-probe-timeout`);
      return;
    }
    _dashboardReadyProbeTimer = setTimeout(probe, DASHBOARD_READY_PROBE_INTERVAL_MS);
    _dashboardReadyProbeTimer.unref?.();
  };

  _dashboardReadyProbeTimer = setTimeout(probe, 0);
  _dashboardReadyProbeTimer.unref?.();
  _dashboardSplashDiagnosticsTimer = setTimeout(() => {
    if (!_dashboardReadyReceived && _splashAlive()) _dashboardSplashDiagnostics(`${reason}-splash-still-open`);
  }, DASHBOARD_SPLASH_DIAGNOSTIC_MS);
  _dashboardSplashDiagnosticsTimer.unref?.();

  _dashboardRevealFallbackTimer = setTimeout(() => {
    if (_dashboardReadyReceived) return;
    _dashboardSplashDiagnostics(`${reason}-fallback-cap`);
    orbitStartupLog(`[startup] WARNING: orbit:dashboardReady not received within ${DASHBOARD_REVEAL_CAP_MS}ms — keeping splash open until renderer is ready`);
    _splashSend('orbit:startupStatus', 'Still preparing the dashboard...');
  }, DASHBOARD_REVEAL_CAP_MS);
  _dashboardRevealFallbackTimer.unref?.();
}

// Create the dedicated splash window covering `bounds` and load loading.html.
async function createSplashWindow(bounds) {
  try {
    if (_splashAlive()) return;
    const opts = _clampBoundsToScreen((bounds && bounds.width && bounds.height)
      ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
      : { width: 1600, height: 1100 });
    const repoRoot = join(__dirname, '..');
    const splashIconPath = process.platform === 'win32'
      ? join(repoRoot, 'assets', 'icons', 'win', 'icon.ico')
      : join(__dirname, 'icon.png');
    splashWin = new BrowserWindow({
      ...opts,
      icon:            nativeImage.createFromPath(splashIconPath),
      frame:           false,
      resizable:       false,
      // #splash-fix: a boot splash must not be draggable — the user could grab it
      // and fling it off the dashboard. Pin it in place.
      movable:         false,
      show:            true,
      // Keep normal window z-order. The splash should cover Orbit's boot handoff,
      // not pin itself above every other Windows app during a long startup.
      ...startupWindows.splashWindowOptions(),
      // Keep a taskbar entry during the (potentially long) boot — the main
      // window is hidden until the dashboard is ready, so without this there
      // would be no taskbar presence at all while the splash is up.
      skipTaskbar:     false,
      backgroundColor: '#F5F0E8',
      webPreferences: {
        preload:          join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration:  false,
        additionalArguments: [
          `--orbit-version=${ORBIT_VERSION}`,
          `--orbit-node-name=${ORBIT_NODE_NAME}`,
        ],
      },
    });
    splashWin.setMenuBarVisibility(false);
    _keepSplashAboveMain('splash-created');
    orbitStartupLog(`[startup] splash window shown bounds=${JSON.stringify(opts)}`);
    // Same DevTools escape hatch as the main window so a stuck splash is debuggable.
    splashWin.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const isToggle =
        (input.key === 'I' && (input.control || input.meta) && input.shift) ||
        input.key === 'F12';
      if (isToggle) {
        if (splashWin.webContents.isDevToolsOpened()) splashWin.webContents.closeDevTools();
        else splashWin.webContents.openDevTools({ mode: 'detach' });
        event.preventDefault();
      }
    });
    splashWin.on('closed', () => { splashWin = null; });
    // #3743 — minimize cascade. During boot the splash owns the only taskbar
    // button; in dev-from-source the (normally hidden) main window can paint a
    // blank frame behind it. Without this, clicking the taskbar minimizes only
    // the splash and strands that frame on screen. Cascade the splash's
    // minimize/restore to the main window so the single taskbar button controls
    // both. Guards keep it a no-op when the main window is genuinely hidden.
    splashWin.on('minimize', () => {
      try { if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) win.minimize(); } catch { /* ignore */ }
    });
    splashWin.on('restore', () => {
      try { if (win && !win.isDestroyed() && win.isMinimized()) win.restore(); } catch { /* ignore */ }
    });
    await splashWin.loadFile(join(__dirname, 'loading.html'));
    _keepSplashAboveMain('splash-loaded');
    orbitStartupLog('[startup] splash window loaded loading.html');
  } catch (e) {
    orbitStartupLog(`createSplashWindow error: ${e.message}`);
  }
}

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function _waitForDashboardPresentedFrame(reason, { allowShellReady = false } = {}) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return false;
  try {
    const result = await Promise.race([
      win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const raf = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb) => setTimeout(cb, 16);
          const ready = () => {
            const body = document.body;
            if (!body || !body.classList) return false;
            const ready = body.classList.contains('dashboard-ready')
              || (${allowShellReady ? 'true' : 'false'} && body.classList.contains('dashboard-shell-ready'));
            if (!ready) return false;
            if (!document.getElementById('left-sidebar-panel')) return false;
            if (!document.getElementById('workspace')) return false;
            if (!document.getElementById('electron-titlebar')) return false;
            const style = window.getComputedStyle ? window.getComputedStyle(body) : null;
            const opacity = style ? Number(style.opacity || 0) : 1;
            const textLength = String(body.innerText || '').trim().length;
            return opacity >= 0.99 && body.childElementCount >= 10 && textLength >= 50;
          };
          raf(() => raf(() => setTimeout(() => resolve(ready()), 80)));
          setTimeout(() => resolve(ready()), 2000);
        })
      `, true),
      _sleep(2500).then(() => false),
    ]);
    return !!result;
  } catch (err) {
    orbitStartupLog(`[startup] dashboard presented-frame wait failed (${reason}): ${err?.message || err}`);
    return false;
  }
}

function _closeSplashAfterReveal(reason) {
  startupWindows.closeSplashAfterReveal(splashWin, { reason, mainWindow: win });
  splashWin = null;
  orbitStartupLog(`[startup] final splash close (${reason})`);
  orbitStartupLog(`[startup] main window revealed + splash closed (${reason})`);
}

async function _finishDashboardRevealAfterPaint(reason, options = {}) {
  try {
    // The handoff is only a couple of frames, so keep the splash pinned above
    // the newly-shown main window until Chromium has presented dashboard pixels.
    _keepSplashAboveMain('final-reveal-before-paint');
    const presented = await _waitForDashboardPresentedFrame(reason, options);
    if (!presented) {
      orbitStartupLog(`[startup] dashboard presentation check failed (${reason}) — keeping splash open and retrying`);
      _splashSend('orbit:startupStatus', 'Still preparing the dashboard...');
      if (_splashAlive()) {
        try { splashWin.moveTop(); } catch { /* ignore */ }
        setTimeout(() => {
          if (!_splashAlive()) return;
          void _finishDashboardRevealAfterPaint(`${reason}-retry`, options);
        }, 500).unref?.();
      }
      return;
    }
    if (_splashAlive()) {
      try { splashWin.moveTop(); } catch { /* ignore */ }
      await _sleep(120);
    }
    _closeSplashAfterReveal(reason);
  } finally {
    _dashboardRevealInProgress = false;
  }
}

// Reveal the (hidden) main window and tear down the splash. The normal reveal
// path is orbit:dashboardReady; the dashboard-ready class probe and sign-in
// screen also route through here so the user is never stranded.
function _revealMainAndCloseSplash(reason, options = {}) {
  if (_dashboardRevealInProgress) return;
  _dashboardRevealInProgress = true;
  _clearDashboardRevealTimers();
  try {
    if (win && !win.isDestroyed()) {
      // Reclaim the taskbar entry as the splash closes — one button throughout.
      // Restore saved maximized state only through the startup controller.
      startupWindows.revealMainWindow(win, { reason, loadWindowBounds: _loadWindowBounds });
    }
  } catch (e) { orbitStartupLog(`_revealMainAndCloseSplash show error: ${e.message}`); }

  if (!_splashAlive()) {
    orbitStartupLog(`[startup] dashboard ready in main-window startup surface (${reason})`);
    _dashboardRevealInProgress = false;
    return;
  }

  if (reason === 'sign-in setup.html') {
    _closeSplashAfterReveal(reason);
    _dashboardRevealInProgress = false;
    return;
  }
  void _finishDashboardRevealAfterPaint(reason, options);
}

// Re-arm the splash to bridge a dashboard load (used by the post-sign-in path,
// where the main window was already revealed to show setup.html). Shows the
// splash over the main window first, then hides the main window underneath it.
async function _beginDashboardBridge(reason) {
  _dashboardReadyReceived = false;
  _dashboardShellReadyReceived = false;
  _clearDashboardRevealTimers();
  if (MAIN_WINDOW_OWNS_STARTUP_SURFACE) {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      try {
        _dashboardDocumentNavigationOverrideDepth += 1;
        try {
          await win.loadFile(join(__dirname, 'loading.html'));
        } finally {
          _dashboardDocumentNavigationOverrideDepth = Math.max(0, _dashboardDocumentNavigationOverrideDepth - 1);
        }
        startupWindows.revealMainWindow(win, { reason: `main-window-dashboard-bridge:${reason}`, loadWindowBounds: _loadWindowBounds });
        orbitStartupLog(`[startup] main-window dashboard bridge re-armed (${reason})`);
      } catch (err) {
        orbitStartupLog(`[startup] main-window dashboard bridge failed (${reason}): ${err?.message || err}`);
      }
    }
    return;
  }
  const bounds = (win && !win.isDestroyed()) ? win.getBounds() : null;
  await createSplashWindow(bounds);
  if (_splashAlive()) {
    try { splashWin.moveTop(); } catch { /* ignore */ }
    try { if (win && !win.isDestroyed() && win.isVisible()) win.hide(); } catch { /* ignore */ }
    orbitStartupLog(`[startup] dashboard bridge re-armed (${reason})`);
  }
}

async function loadDashboard(window, port) {
  if (_dashboardLoadState.inFlight) {
    orbitStartupLog('[startup] dashboard load retry suppressed — load already in flight');
    return { status: 'suppressed' };
  }
  _dashboardLoadState.inFlight = true;
  _dashboardLoadState.window = window;
  _dashboardLoadState.port = port;
  let result;
  try {
    result = await _loadDashboardOnce(window, port);
  } finally {
    _clearDashboardLoadNoProgressTimer();
    _dashboardLoadState.inFlight = false;
  }
  if (result?.status === 'failed') {
    _dashboardLoadState.retryPolicy.retryUntilHealthy = result.retryUntilHealthy === true
      || (result.retryUntilHealthy === undefined && _dashboardFailureCanRetryUntilHealthy(null, getServerState()));
    _scheduleDashboardLoadRetry();
  }
  return result;
}

async function _loadDashboardOnce(window, port) {
  orbitStartupLog(`loadDashboard called port=${port} destroyed=${window?.isDestroyed()}`);
  if (!window || window.isDestroyed()) { orbitStartupLog('loadDashboard: window gone — abort'); return; }
  const currentDashboardUrl = (() => {
    try { return window.webContents?.getURL?.() || ''; } catch { return ''; }
  })();
  const expectedDashboardOrigin = canonicalLocalOrigin(port);
  if (!_splashAlive() && _dashboardReadyReceived && currentDashboardUrl.startsWith(expectedDashboardOrigin)) {
    // The URL matching is not proof the page rendered. Confirm the document is
    // not the blank, body-less shell a stopped navigation leaves behind before
    // skipping the load — that skip is what made a blank window permanent.
    if (_rendererDefinitelyBlank(await _probeRendererDocument(window))) {
      orbitStartupLog(`[startup] loadDashboard: url matches but the document has no body — reloading instead of skipping url=${currentDashboardUrl}`);
    } else {
      orbitStartupLog(`[startup] loadDashboard skipped — dashboard already ready url=${currentDashboardUrl}`);
      try {
        const currentState = getServerState();
        if (currentState && window.webContents && !window.webContents.isDestroyed()) {
          const rendererState = currentState;
          window.webContents.send('server:stateChanged', rendererState);
        }
      } catch (e) { orbitStartupLog(`loadDashboard: already-ready state send error: ${e.message}`); }
      _sendShowFirstLaunchOverlay();
      _sendFirstLaunchReady();
      return;
    }
  }
  // Audit #908: clear Service Worker storage BEFORE loadURL so a stale SW from a
  // prior Orbit version can't claim the navigation and force a second page load
  // that wipes the freshly-registered IPC listeners.
  // Timeout guard: clearStorageData/clearCache can hang indefinitely if the Electron
  // session is busy (reproduces as "stuck on loading screen" with no loadURL in log).
  const _withTimeout = (p, ms, label) =>
    Promise.race([p, new Promise((_r, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms))]);
  console.log('[startup-timing] electron-cache-clear-start');
  _coldStartPhases.begin('electron_cache_clear', 'timeout');
  try {
    await Promise.allSettled([
      // #2922d: also clear 'cachestorage' - the SW precaches the full dashboard
      // shell ('/') in the Cache Storage API, and clearing only 'serviceworkers'
      // left that stale shell behind. Under load the startup clear/navigation was
      // slow, so the SW served a weeks-old dashboard (no copy buttons, no freeze
      // capture) on every restart. Bumped timeout to 2s to give the clear a real
      // chance to finish before the page loads.
      _withTimeout(session.defaultSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }), 2000, 'clearStorageData'),
      _withTimeout(session.defaultSession.clearCache(), 2000, 'clearCache')
    ]);
  } catch (e) {
    orbitStartupLog(`Cache/Storage clear error: ${e.message}`);
  } finally {
    _coldStartPhases.end('electron_cache_clear');
    console.log('[startup-timing] electron-cache-clear-done');
  }
  if (!window || window.isDestroyed()) { orbitStartupLog('loadDashboard: window gone after clearCache — abort'); return; }
  _primaryDashboardNavigationId = String(Date.now());
  _primaryDashboardReloaded = false;
  const url = `${canonicalLocalOrigin(port)}?_t=${_primaryDashboardNavigationId}`;
  const expectedDashboardUrl = new URL(url);
  let dashboardHttpError = null;
  // did-navigate reports the main-frame HTTP response. Restrict the check to
  // the exact dashboard origin/path so subframes and other renderer
  // navigations cannot turn a healthy dashboard into a startup failure.
  const onDashboardDidNavigate = (_event, navigatedUrl, httpResponseCode) => {
    let parsedUrl;
    try { parsedUrl = new URL(navigatedUrl); } catch { return; }
    if (parsedUrl.origin !== expectedDashboardUrl.origin || parsedUrl.pathname !== expectedDashboardUrl.pathname) return;
    const status = Number(httpResponseCode);
    if (status >= 400) dashboardHttpError = { status, url: navigatedUrl };
  };
  window.webContents.on('did-navigate', onDashboardDidNavigate);
  void _forwardBootReadinessToServer({
    trigger: 'navigation-start',
    bootId: _bootReadinessId,
    navigationId: _primaryDashboardNavigationId,
    primary: true,
  });
  const canSendStartupSignal = () => (
    window &&
    !window.isDestroyed() &&
    window.webContents &&
    !window.webContents.isDestroyed()
  );
  // #3514a — when a splash window is bridging this load, the dashboard loads
  // HIDDEN behind the splash. The navigating/failed signals and the reveal all
  // target the splash, NOT the (hidden) main window.
  const bridgingSplash = _splashAlive();
  if (!startupWindows.shouldShowHiddenMainBeforeDashboardReady({ bridgingSplash })) {
    orbitStartupLog('[startup] skipped hidden main-window warmup before dashboard-ready');
  }
  orbitStartupLog(`loadDashboard: calling loadURL ${url} (bridgingSplash=${bridgingSplash})`);
  if (_dashboardLoadStartedAt === null && _appReadyAt) {
    _dashboardLoadStartedAt = Date.now();
    _mainToDashboardLoadMs = process.uptime() * 1000;
    if (!_coldStartPhaseRecord) {
      _coldStartPhaseRecord = _coldStartPhases.finish(_mainToDashboardLoadMs);
    }
    _recordDashboardStartupPhase('app_ready_to_load_url', _dashboardLoadStartedAt - _appReadyAt);
  }
  _clearDashboardLoadNoProgressTimer();
  _dashboardLoadState.abortedByWatchdog = false;
  _dashboardLoadState.lastProbedHtmlLength = 0;
  // This watchdog used to be a plain one-shot timer: it never measured progress,
  // it just called webContents.stop() 45s after loadURL regardless of what the
  // page was doing. Once startup crossed 45s (a slow server makes the dashboard's
  // module graph crawl), it killed EVERY boot mid-parse, leaving a head-only
  // document — a permanently blank window that the "already loaded" guards then
  // refused to reload. Now it re-arms as long as the document keeps growing, and
  // only stops a navigation that is genuinely frozen.
  const armNoProgressCheck = () => {
    _dashboardLoadState.noProgressTimer = setTimeout(async () => {
      if (!_dashboardLoadState.inFlight || !window || window.isDestroyed()) return;
      const probe = await _probeRendererDocument(window);
      if (!_dashboardLoadState.inFlight || !window || window.isDestroyed()) return;
      if (probe === null) {
        // Renderer did not answer — it is busy parsing, not dead. Keep waiting.
        orbitStartupLog('[startup] dashboard load watchdog: renderer busy (no probe answer) — still waiting');
        armNoProgressCheck();
        return;
      }
      const htmlLength = Number(probe.htmlLength || 0);
      if (htmlLength > _dashboardLoadState.lastProbedHtmlLength) {
        orbitStartupLog(`[startup] dashboard load watchdog: progressing html_len=${htmlLength} (was ${_dashboardLoadState.lastProbedHtmlLength}) — still waiting`);
        _dashboardLoadState.lastProbedHtmlLength = htmlLength;
        armNoProgressCheck();
        return;
      }
      orbitStartupLog(`[startup] dashboard load made no progress for ${DASHBOARD_LOAD_NO_PROGRESS_GRACE_MS}ms (html_len stuck at ${htmlLength}) — stopping navigation before retry`);
      _dashboardLoadState.abortedByWatchdog = true;
      try { window.webContents.stop(); } catch (err) { orbitStartupLog(`[startup] dashboard no-progress stop failed: ${err?.message || err}`); }
    }, DASHBOARD_LOAD_NO_PROGRESS_GRACE_MS);
    _dashboardLoadState.noProgressTimer.unref?.();
  };
  armNoProgressCheck();
  console.log(`[Orbit] Loading dashboard: ${url}`);
  // Tell the splash we are navigating so it switches to its "launching..." copy.
  _splashSend('orbit:startupNavigating');
  if (!bridgingSplash) {
    // Legacy reload path (no splash, main window already visible): keep notifying
    // the page itself so any in-page splash logic still runs.
    try {
      if (canSendStartupSignal()) window.webContents.send('orbit:startupNavigating');
    } catch (e) {
      orbitStartupLog(`loadDashboard: startupNavigating send error: ${e.message}`);
    }
  }
  try {
    await window.loadURL(url);
    // webContents.stop() makes loadURL RESOLVE, not reject. Treating that as
    // success is what turned a stopped navigation into a permanent blank window:
    // the load was reported "resolved", no retry was scheduled, and the
    // half-parsed document became the dashboard forever.
    if (_dashboardLoadState.abortedByWatchdog) {
      _dashboardLoadState.abortedByWatchdog = false;
      orbitStartupLog('[startup] loadDashboard: navigation was stopped by the no-progress watchdog — treating as failed so a retry is scheduled');
      return { status: 'failed' };
    }
    if (dashboardHttpError) {
      orbitStartupLog(`[startup] dashboard navigation returned HTTP ${dashboardHttpError.status} — treating as failed so a retry is scheduled url=${dashboardHttpError.url}`);
      throw new Error(`Dashboard navigation returned HTTP ${dashboardHttpError.status}`);
    }
    const retryPolicy = _dashboardLoadState.retryPolicy;
    if (retryPolicy.timer) clearTimeout(retryPolicy.timer);
    Object.assign(retryPolicy, {
      timer: null,
      attempts: 0,
      startedAt: null,
      retryUntilHealthy: false,
      state: 'idle',
    });
    orbitStartupLog('loadDashboard: loadURL resolved');
  } catch (e) {
    orbitStartupLog(`loadURL error: ${e.message}`);
    if (!bridgingSplash && /ERR_ABORTED/.test(String(e?.message || ''))) {
      const postAbortUrl = (() => {
        try { return window.webContents?.getURL?.() || ''; } catch { return ''; }
      })();
      if (postAbortUrl.startsWith(expectedDashboardOrigin)) {
        orbitStartupLog(`[startup] loadDashboard ignored ERR_ABORTED because dashboard is still loaded url=${postAbortUrl}`);
        return;
      }
    }
    const retryUntilHealthy = _dashboardFailureCanRetryUntilHealthy(dashboardHttpError, getServerState());
    const retryMessage = dashboardHttpError
      ? `Still starting — dashboard returned HTTP ${dashboardHttpError.status}; retrying…`
      : 'Still starting — waiting for the local server; retrying…';
    const failureMessage = 'Dashboard failed to load. Check that the local server is still running. Press Ctrl+R to retry.';
    if (bridgingSplash && retryUntilHealthy) {
      _splashSend('orbit:startupNavigationRetrying', retryMessage);
      orbitStartupLog(`loadDashboard: surfaced continuing startup retry in splash window status=${dashboardHttpError?.status || 'network'}`);
    } else if (bridgingSplash) {
      // Surface the error IN THE SPLASH — never reveal a blank main window.
      _splashSend('orbit:startupNavigationFailed', failureMessage);
      orbitStartupLog('loadDashboard: surfaced load error in splash window');
    } else if (canSendStartupSignal()) {
      try {
        const currentUrl = window.webContents.getURL?.() || '';
        if (!/\/loading\.html(?:[?#]|$)/.test(currentUrl)) {
          _dashboardDocumentNavigationOverrideDepth += 1;
          try {
            await window.loadFile(join(__dirname, 'loading.html'));
          } finally {
            _dashboardDocumentNavigationOverrideDepth = Math.max(0, _dashboardDocumentNavigationOverrideDepth - 1);
          }
        }
        if (canSendStartupSignal()) {
          window.webContents.send(
            retryUntilHealthy ? 'orbit:startupNavigationRetrying' : 'orbit:startupNavigationFailed',
            retryUntilHealthy ? retryMessage : failureMessage,
          );
        }
      } catch (sendErr) {
        orbitStartupLog(`loadDashboard: startupNavigationFailed send error: ${sendErr.message}`);
      }
    }
    return {
      status: 'failed',
      // A pre-listen failure and root 404/503 during startup may outlive the
      // attempt ceiling, but every path remains bounded by the wall-clock cap.
      retryUntilHealthy,
    };
  } finally {
    window.webContents.removeListener('did-navigate', onDashboardDidNavigate);
  }
  // #3514a — dashboard URL is loaded but still initializing (opacity:0 until
  // init() adds .dashboard-ready). Arm a hard-cap fallback so the user is never
  // stranded on the splash if orbit:dashboardReady never arrives.
  _armDashboardReadyHandoffFallbacks('dashboard-load');
  // Re-push current server state so the newly-loaded dashboard page doesn't stay on
  // 'idle' — the onStateChange event already fired before this page existed.
  try {
    const currentState = getServerState();
    if (currentState && !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed()) {
      const rendererState = currentState;
      window.webContents.send('server:stateChanged', rendererState);
      orbitStartupLog(`loadDashboard: sent server:stateChanged=${rendererState} to new page`);
    }
  } catch (e) { orbitStartupLog(`loadDashboard: send stateChanged error: ${e.message}`); }
  _sendShowFirstLaunchOverlay();
  _sendFirstLaunchReady();
}

// ── Show crash screen ────────────────────────────────────────
function showCrashScreen(message) {
  if (!win || win.isDestroyed()) return;
  const hash = encodeURIComponent(message);
  win.loadFile(join(__dirname, 'crash.html'), { hash });
}

function _isStartupScreenVisible() {
  // Legacy splash fallback can still host loading.html. Normal startup keeps
  // loading.html in the main window so there is only one visible window.
  if (_splashAlive()) {
    const surl = splashWin.webContents.getURL?.() || '';
    if (/\/loading\.html(?:[?#]|$)/.test(surl)) return true;
  }
  const url = win?.webContents?.getURL?.() || '';
  return /\/(?:loading|setup)\.html(?:[?#]|$)/.test(url);
}

async function _showStartupFailure(message, suppliedDetails = null) {
  const details = suppliedDetails || await getServerFailureDetails().catch(() => ({}));
  const payload = createStartupFailurePayload(details, message);
  if (_isStartupScreenVisible()) {
    _splashSend('orbit:startupNavigationFailed', payload);
    orbitStartupLog(`[startup] surfaced terminal startup failure in loading screen: ${payload.errorClass}${payload.offendingModule ? ` module=${payload.offendingModule}` : ''}`);
    return true;
  }
  showCrashScreen(`${payload.errorClass}${payload.offendingModule ? `: ${payload.offendingModule}` : ''}\n\n${payload.message}`);
  return true;
}

function _sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function _taskkillTreeQuick(pid, label = 'process', waitMs = 700) {
  if (!pid) return false;
  try {
    if (process.platform === 'win32') {
      const { spawn } = require('../src/managed-child-process.cjs');
      const child = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        timer.unref?.();
        child.once('exit', finish);
        child.once('error', finish);
      });
      return true;
    }
    try { process.kill(-pid, 'SIGKILL'); return true; } catch { /* fall through */ }
    try { process.kill(pid, 'SIGKILL'); return true; } catch { /* fall through */ }
  } catch (err) {
    orbitStartupLog(`quit: ${label} quick kill threw: ${err?.message}`);
  }
  return false;
}

async function _fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function _waitForRelaySubdomainClear(subdomain, timeoutMs = 5000) {
  if (!subdomain) return { clear: true, reason: 'no-subdomain' };

  const url = `https://${subdomain}.orbit.sivants.com/health`;
  const deadline = Date.now() + timeoutMs;
  let sawTaken = false;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    try {
      const res = await _fetchWithTimeout(url, Math.min(1500, Math.max(250, remaining)));
      if (res.ok) {
        sawTaken = true;
      } else {
        return { clear: true, url, status: res.status, reason: 'not-registered' };
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        sawTaken = true;
      } else {
        return { clear: true, url, reason: 'probe-failed' };
      }
    }

    if (Date.now() < deadline) {
      _coldStartPhases.begin('relay_subdomain_retry_sleep', 'sleep');
      try {
        await _sleepMs(250);
      } finally {
        _coldStartPhases.end('relay_subdomain_retry_sleep');
      }
    }
  }

  return { clear: !sawTaken, url, reason: sawTaken ? 'still-registered' : 'no-response' };
}

async function _shutdownServerAndChildren() {
  if (_preserveServerForRelaunch) {
    orbitStartupLog('quit: preserving live server and coding sessions for Electron relaunch');
    releaseServerForRelaunch();
    return { preservedForRelaunch: true, runnerCleanup: null, serverStop: null };
  }
  // Runner cleanup is first: the outer quit transaction has a hard deadline,
  // and no non-billable sidecar teardown may consume the window in which the
  // live server and broker can still return actual signal evidence.
  let serverStop = null;
  try {
    serverStop = await killServerAsync({
      waitMs: 0,
      cleanupTimeoutMs: QUIT_GRACEFUL_CHECK_TIMEOUT_MS,
      forceTreeOnCleanupFailure: true,
      label: 'electron-shutdown',
    });
    const runnerCleanup = serverStop?.runnerCleanup || null;
    orbitStartupLog(`quit: verified runner cleanup settled ${JSON.stringify(runnerCleanup)}`);
    orbitStartupLog(`quit: exact server stop settled ${JSON.stringify(serverStop)}`);
  } catch (err) {
    orbitStartupLog(`quit: killServerAsync threw: ${err?.message}`);
    serverStop = { ok: false, reason: err?.message || String(err) };
  }
  try {
    if (_isChildPid) {
      orbitStartupLog(`quit: killing Sivants Studio child pid=${_isChildPid}`);
      await _taskkillTreeQuick(_isChildPid, 'image-studio', 700);
      _isChildPid = null;
      _isChild = null;
    }
  } catch (err) {
    orbitStartupLog(`quit: image-studio child kill threw: ${err?.message}`);
  }

  // Only kill a Sweep child THIS process spawned. A reused external Sweep server
  // is left untouched.
  try {
    if (_sweepOwnedByOrbit && _sweepChildPid) {
      orbitStartupLog(`quit: killing Sweep child pid=${_sweepChildPid}`);
      await _taskkillTreeQuick(_sweepChildPid, 'sweep', 700);
      _sweepChildPid = null;
      _sweepChild = null;
      _sweepOwnedByOrbit = false;
    }
  } catch (err) {
    orbitStartupLog(`quit: sweep child kill threw: ${err?.message}`);
  }

  // Best-effort: ask the server to disconnect its relay tunnel cleanly so the
  // relay server sees an orderly close. Capped tight — if it doesn't answer
  // fast we don't care, we're about to force-kill it anyway.
  try {
    const relayStopPort = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
    const relayStopUrl = `${canonicalLocalOrigin(relayStopPort)}/relay/stop`;
    await Promise.race([
      fetch(relayStopUrl, { method: 'POST' }).catch(() => null),
      _sleepMs(300),
    ]);
  } catch { /* best effort */ }

  return { preservedForRelaunch: false, runnerCleanup: serverStop?.runnerCleanup || null, serverStop };
}

// ── Window bounds persistence ─────────────────────────────────
async function _saveWindowBounds() {
  if (!win || win.isDestroyed()) return;
  if (!startupWindows.canSaveMainWindowBounds(win)) return;
  if (!existsSync(configPath)) return;
  try {
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    if (!cfg.settings) cfg.settings = {};
    cfg.settings.windowBounds = bounds;
    cfg.settings.windowMaximized = maximized;
    saveConfig(cfg);
  } catch (err) {
    orbitStartupLog(`saveWindowBounds error: ${err.message}`);
  }
}

function _loadWindowBounds() {
  try {
    const { readFileSync } = require('node:fs');
    const raw = readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    return {
      bounds: cfg.settings?.windowBounds || null,
      maximized: cfg.settings?.windowMaximized || false,
    };
  } catch { return { bounds: null, maximized: false }; }
}

function _readConfigForFirstLaunch(cfgPath = configPath) {
  try {
    if (!existsSync(cfgPath)) return { config: null, readable: false };
    const raw = readFileSync(cfgPath, 'utf8');
    return { config: JSON.parse(raw), readable: true };
  } catch {
    return { config: null, readable: false };
  }
}

// #8508 — the guided Apollo first-run (Qubic demo build) is off by default. A
// fresh install that picks "First time here" signs in exactly as before (terms,
// account collection, agent detection) and then takes the existing skip path,
// landing on the normal dashboard. Flip to true to restore the guided reveal.
const FIRST_LAUNCH_GUIDED_ONBOARDING = false;

/**
 * Returns true when the config proves onboarding is already done or intentionally
 * skipped, so Orbit should not show first-launch UI.
 * Reads config.firstLaunchCompleted plus settings.onboardingComplete,
 * settings.onboardingMilestones.completedOnboarding, and settings.onboardingPath.
 * True example: onboardingPath is 'power'. False example: firstLaunchAttempted is
 * true but completedOnboarding is still missing.
 */
function _isCompletedOnboarding(config) {
  if (!config || typeof config !== 'object') return false;
  const settings = config.settings && typeof config.settings === 'object' ? config.settings : null;
  return (
    config.firstLaunchCompleted === true ||
    settings?.onboardingComplete === true ||
    settings?.onboardingMilestones?.completedOnboarding === true ||
    settings?.onboardingPath === 'skipped' ||
    settings?.onboardingPath === 'power'
  );
}

/**
 * Returns true when onboarding has started but has not reached a definitive
 * completion marker, so Orbit should keep the onboarding overlay available.
 * Reads config.firstLaunchAttempted and the completion keys checked by
 * _isCompletedOnboarding().
 * True example: firstLaunchAttempted is true and no completion key is set. False
 * example: firstLaunchCompleted is true.
 */
function _isOnboardingInProgress(config) {
  return config?.firstLaunchAttempted === true && _isCompletedOnboarding(config) === false;
}

/**
 * Returns true when config is missing/unreadable or has no onboarding start
 * marker, so Orbit should treat the machine as a fresh install.
 * Reads config.firstLaunchAttempted and the completion keys checked by
 * _isCompletedOnboarding(); unreadable config is fresh by design.
 * True example: config.json is missing after wiping .orbit. False example:
 * firstLaunchAttempted is true and onboarding is not complete.
 */
function _isFreshInstall(config, readable) {
  if (!readable || !config || typeof config !== 'object') return true;
  if (_isCompletedOnboarding(config)) return false;
  if (config.firstLaunchAttempted !== true) return true;
  return false;
}

function _shouldStartProviderSignInAsFirstTime() {
  const { config, readable } = _readConfigForFirstLaunch();
  if (_isCompletedOnboarding(config)) return false;
  // Fresh install or in-progress: treat as first time.
  return true;
}

function _isFirstLaunchConfig(config, readable, hasSavedJwt = false) {
  // hasSavedJwt is no longer used in the logic. Keychain JWT presence does not
  // affect first-launch status; a wiped .orbit with a saved JWT is still fresh.
  return _isFreshInstall(config, readable) || _isOnboardingInProgress(config);
}

function isFirstLaunch() {
  if (!existsSync(configPath)) return true;
  const { config, readable } = _readConfigForFirstLaunch();
  return _isFreshInstall(config, readable) || _isOnboardingInProgress(config);
}

function _getFirstLaunchState() {
  const { config, readable } = _readConfigForFirstLaunch();
  const shouldShowFirstLaunch = _isFreshInstall(config, readable) || _isOnboardingInProgress(config);
  return {
    firstLaunch: shouldShowFirstLaunch,
    firstLaunchAttempted: config?.firstLaunchAttempted === true,
    firstLaunchCompleted: _isCompletedOnboarding(config),
    agentSetupPending: config?.onboarding?.agentSetupPending === true,
    configReadable: readable,
    // Sign-in bypass signal: true only when a VALIDATED cached JWT was found at
    // startup. The renderer skips the OAuth subview and reuses that session so
    // onboarding resets don't re-prompt. Not gated on ORBIT_TEST_MODE — a fresh
    // start with no session must run real OAuth (#4404).
    hasSavedJwt: _savedJwtPresentForOnboarding === true,
    // #8508 — tells the overlay whether "First time here" ends in the guided
    // Apollo reveal (true) or the skip path straight to the dashboard (false).
    guidedOnboarding: FIRST_LAUNCH_GUIDED_ONBOARDING,
  };
}

function _sendFirstLaunchReady() {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('first-launch-ready', _getFirstLaunchState());
    }
  } catch (err) {
    orbitStartupLog(`first-launch-ready send error: ${err?.message}`);
  }
}

function _sendShowFirstLaunchOverlay() {
  try {
    const state = _getFirstLaunchState();
    if (!state.firstLaunch) return;
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('first-launch-show', state);
    }
  } catch (err) {
    orbitStartupLog(`first-launch-show send error: ${err?.message}`);
  }
}

function _clampBoundsToScreen(bounds) {
  // Ensure window is fully visible on an available display
  try {
    const display = screen.getDisplayMatching(bounds);
    const wa = display.workArea;
    const w = Math.min(bounds.width, wa.width);
    const h = Math.min(bounds.height, wa.height);
    let x = bounds.x;
    let y = bounds.y;
    // Ensure at least 100px of the window is visible on-screen
    if (x + w < wa.x + 100) x = wa.x;
    if (y + h < wa.y + 50) y = wa.y;
    if (x > wa.x + wa.width - 100) x = wa.x + wa.width - w;
    if (y > wa.y + wa.height - 50) y = wa.y + wa.height - h;
    return { x, y, width: w, height: h };
  } catch {
    return bounds;
  }
}

// ── Shared Boards window ─────────────────────────────────────
// Its layout is display-keyed so a laptop-only layout never reopens across a
// disconnected monitor. The renderer owns pane interactions; main owns bounds.
function _boardsDisplays() {
  try { return screen.getAllDisplays(); } catch { return []; }
}

function _readBoardsWindowLayout() {
  const displays = _boardsDisplays();
  try {
    const cfg = loadConfig();
    return restoreBoardsLayout(cfg?.settings?.boardsWindowLayouts, displays);
  } catch {
    return defaultBoardsLayout(displays);
  }
}

function _saveBoardsWindowLayout(partial = {}) {
  try {
    const cfg = loadConfig();
    if (!cfg.settings) cfg.settings = {};
    const displays = _boardsDisplays();
    const key = displayConfigurationKey(displays);
    const existing = restoreBoardsLayout(cfg.settings.boardsWindowLayouts, displays);
    const bounds = boardsWindow && !boardsWindow.isDestroyed()
      ? clampBoundsToDisplays(boardsWindow.getBounds(), displays)
      : existing.bounds;
    cfg.settings.boardsWindowLayouts = {
      ...(cfg.settings.boardsWindowLayouts || {}),
      byDisplay: {
        ...(cfg.settings.boardsWindowLayouts?.byDisplay || {}),
        [key]: {
          ...existing,
          ...partial,
          boardIds: Array.isArray(partial.boardIds) ? [...new Set(partial.boardIds.map(String).filter(Boolean))] : existing.boardIds,
          collapsed: Array.isArray(partial.collapsed) ? [...new Set(partial.collapsed.map(String).filter(Boolean))] : existing.collapsed,
          dividers: { ...existing.dividers, ...(partial.dividers || {}) },
          bounds,
        },
      },
    };
    saveConfig(cfg);
  } catch (error) {
    orbitStartupLog(`saveBoardsWindowLayout error: ${error?.message || error}`);
  }
}

function _boardsWindowUrl(boardId = '') {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  return `${canonicalLocalOrigin(port)}/boards/window${boardId ? `?open=${encodeURIComponent(boardId)}` : ''}`;
}

function _createStandaloneBoardWindow(boardId, slug = '') {
  const boardWindow = new BrowserWindow({
    width: 1200, height: 800, minWidth: 720, minHeight: 520, title: 'Board',
    backgroundColor: '#101314', parent: win && !win.isDestroyed() ? win : undefined,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  boardWindow.loadURL(`${canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }))}/boards/${encodeURIComponent(boardId)}${slug ? `/items/${encodeURIComponent(slug)}` : '/page'}`).catch(() => {});
  return boardWindow;
}

function openBoardsWindow(boardId = '') {
  const layout = _readBoardsWindowLayout();
  if (boardId) _pendingBoardsWindowOpenIds.add(boardId);
  if (!boardsWindow || boardsWindow.isDestroyed()) {
    boardsWindow = new BrowserWindow({
      ...clampBoundsToDisplays(layout.bounds, _boardsDisplays()),
      minWidth: 720, minHeight: 520, title: 'Boards', backgroundColor: '#101314',
      webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    boardsWindow.setMenuBarVisibility(false);
    boardsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    boardsWindow.on('closed', () => { _saveBoardsWindowLayout(); _pendingBoardsWindowOpenIds.clear(); boardsWindow = null; });
    const saveBounds = () => {
      if (_boardsWindowBoundsDebounce) clearTimeout(_boardsWindowBoundsDebounce);
      _boardsWindowBoundsDebounce = setTimeout(() => _saveBoardsWindowLayout(), 600);
    };
    boardsWindow.on('resize', saveBounds);
    boardsWindow.on('move', saveBounds);
    boardsWindow.webContents.once('did-finish-load', () => {
      for (const pendingId of _pendingBoardsWindowOpenIds) boardsWindow?.webContents.send('boards:open-board', pendingId);
      _pendingBoardsWindowOpenIds.clear();
    });
    boardsWindow.loadURL(_boardsWindowUrl(boardId)).catch(() => {});
  } else {
    boardsWindow.show();
    boardsWindow.focus();
    if (boardId && !boardsWindow.webContents.isLoadingMainFrame()) {
      boardsWindow.webContents.send('boards:open-board', boardId);
      _pendingBoardsWindowOpenIds.delete(boardId);
    }
  }
  return { shared: true };
}

ipcMain.handle('boards:open', (_event, { boardId, standalone = false, slug = '' } = {}) => {
  const id = String(boardId || '').trim().slice(0, 200);
  if (!id) return { shared: false, error: 'missing_board_id' };
  // An item's own page is the one place a single item opens outside the board; the slug shape is the board store's.
  const itemSlug = /^[a-z0-9][a-z0-9-]{0,63}$/.test(String(slug || '')) ? String(slug) : '';
  if (standalone === true) { _createStandaloneBoardWindow(id, itemSlug); return { shared: false, standalone: true }; }
  return openBoardsWindow(id);
});

// #8597 — Sessions in its own window. The window controller owns saved bounds, the
// minimum size and the open flag; closing it tells the main window to show the tab again.
const _sessionsPopout = createSessionsPopoutController({
  BrowserWindow, screen, loadConfig, saveConfig,
  getMainWindow: () => win,
  getBaseUrl: () => (win && !win.isDestroyed() ? win.webContents.getURL() : `${canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }))}/dashboard.html`),
  preloadPath: join(__dirname, 'preload.cjs'),
  isQuitting: () => app.isQuiting === true,
  log: orbitStartupLog,
});
const _fromSessionsSurface = (event) => {
  const sender = BrowserWindow.fromWebContents(event.sender);
  return !!sender && (sender === win || sender === _sessionsPopout.getWindow());
};
ipcMain.handle('sessions-popout:open', (event, payload) => {
  if (!_fromSessionsSurface(event)) return { ok: false, error: 'denied' };
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  return _sessionsPopout.open({ sessionId });
});
ipcMain.handle('sessions-popout:close', (event) => (_fromSessionsSurface(event) ? _sessionsPopout.close() : { ok: false, error: 'denied' }));
ipcMain.handle('sessions-popout:get-state', (event) => (_fromSessionsSurface(event) ? _sessionsPopout.getState() : { open: false }));

ipcMain.handle('boards:layout-get', () => _readBoardsWindowLayout());
ipcMain.on('boards:layout-save', (_event, layout) => _saveBoardsWindowLayout(layout && typeof layout === 'object' ? layout : {}));

// ── Quit cleanup ──────────────────────────────────────────────
// The update-wipe transaction controller owns whether this cleanup is followed
// by app.exit() or quitAndInstall(). Keeping termination out of this function is
// what prevents an approved installer path from being pre-empted by app.exit().
let _quitCleanupDone = false;
let _quitCleanupInFlight = null;
let _preserveServerForRelaunch = false;

function _forceImmediateQuit(reason) {
  orbitStartupLog(`quit: ${reason} — force-killing managed server tree and exiting`);
  app.isQuiting = true;
  void forceKillManagedServerTree({
    waitMs: 0,
    label: reason,
  }).catch((error) => orbitStartupLog(`quit: emergency server tree kill threw: ${error?.message || error}`));
  app.exit(1);
}

const _runQuitCleanup = async () => {
  if (_quitCleanupDone) return;
  if (_quitCleanupInFlight) return _quitCleanupInFlight;
  _quitCleanupInFlight = (async () => {
  app.isQuiting = true;
  const _quitT0 = Date.now();
  orbitStartupLog('performQuit: starting cleanup');
  if (_browserSaveTabsInterval) { clearInterval(_browserSaveTabsInterval); _browserSaveTabsInterval = null; }
  if (_autoUpdaterInterval) { clearInterval(_autoUpdaterInterval); _autoUpdaterInterval = null; }
  try { _browserSaveTabs(); } catch (er) { orbitStartupLog(`quit: browserSaveTabs threw: ${er?.message}`); }
  try { tabManager?.destroyAll(); } catch (er) { orbitStartupLog(`quit: tabManager.destroyAll threw: ${er?.message}`); }
  try { unregisterAllHotkeys(); } catch (er) { orbitStartupLog(`quit: unregisterAllHotkeys threw: ${er?.message}`); }
  try { unregisterApolloShortcut(); } catch (er) { orbitStartupLog(`quit: unregisterApolloShortcut threw: ${er?.message}`); }
  try { destroySnipOverlay(); } catch (er) { orbitStartupLog(`quit: destroySnipOverlay threw: ${er?.message}`); }
  try { destroyApolloWindow(); } catch (er) { orbitStartupLog(`quit: destroyApolloWindow threw: ${er?.message}`); }
  try { destroyTray(); } catch (er) { orbitStartupLog(`quit: destroyTray threw: ${er?.message}`); }
  try { await ptyManager.destroyAll(); } catch (er) { orbitStartupLog(`quit: ptyManager.destroyAll threw: ${er?.message}`); }
  if (_wakeServer) {
    try {
      if (typeof _wakeServer.closeAllConnections === 'function') _wakeServer.closeAllConnections();
      _wakeServer.close();
    } catch { /* ignore */ }
    _wakeServer = null;
  }
  try { stopMcpProxy(); } catch (er) { orbitStartupLog(`quit: stopMcpProxy threw: ${er?.message}`); }
  orbitStartupLog(`performQuit: pre-sidecar steps done +${Date.now() - _quitT0}ms`);

  // #1822: Parallelize sidecar teardown for sub-1s shutdown
  const sidecarCleanups = [];

  sidecarCleanups.push((async () => {
    try { await _shutdownServerAndChildren(); } catch (er) { orbitStartupLog(`quit: shutdownServerAndChildren threw: ${er?.message}`); }
  })());

  if (_isChild && _isChild.pid) {
    sidecarCleanups.push((async () => {
      const _isPid = _isChild.pid;
      try {
        await _taskkillTreeQuick(_isPid, 'image-studio', 700);
      } catch { /* ignore */ }
      _isChild = null;
    })());
  }

  if (_sweepOwnedByOrbit && _sweepChild && _sweepChild.pid) {
    sidecarCleanups.push((async () => {
      const _sweepPid = _sweepChild.pid;
      try {
        await _taskkillTreeQuick(_sweepPid, 'sweep', 700);
      } catch { /* ignore */ }
      _sweepChild = null;
      _sweepOwnedByOrbit = false;
    })());
  }

  if (_memtraceDaemonState.ownedBySpawn && _memtraceChild && _memtraceChild.pid) {
    // NB: _stopMemtraceDaemon() is block-scoped inside the ORBIT_SERVER_MODE
    // else-block and is NOT visible here (performQuit is module-scoped) — calling
    // it threw "_stopMemtraceDaemon is not defined" on every quit, so the daemon
    // was never killed and leaked. Kill it inline (non-blocking) using the
    // module-level child ref instead.
    const _mtPid = _memtraceChild.pid;
    try {
      await _taskkillTreeQuick(_mtPid, 'memtrace', 700);
    } catch (er) { orbitStartupLog(`quit: memtrace kill threw: ${er?.message}`); }
    _memtraceChild = null;
    _memtraceDaemonState = { pid: null, ownedBySpawn: false, status: 'dead' };
  }

  await Promise.allSettled(sidecarCleanups);
  orbitStartupLog(`performQuit: sidecars settled +${Date.now() - _quitT0}ms`);
  // Clean up sandbox flag on normal exit (#625b)
  if (isSandbox) { try { unlinkSync(_sandboxFlagPath); } catch { /* ENOENT is fine */ } }
  try { flushConfigSync(); } catch (er) { orbitStartupLog(`quit: flushConfigSync threw: ${er?.message}`); }
  // Save window bounds before exit so they restore on next launch
  try { _saveWindowBounds(); } catch (er) { orbitStartupLog(`quit: saveWindowBounds threw: ${er?.message}`); }
  orbitStartupLog(`performQuit: cleanup done (total +${Date.now() - _quitT0}ms)`);
  _quitCleanupDone = true;
  })();
  try {
    await _quitCleanupInFlight;
  } finally {
    if (!_quitCleanupDone) _quitCleanupInFlight = null;
  }
};

// All normal quit entry points ask Electron to quit. The before-quit transaction
// state machine then chooses normal termination or the gated installer path.
// Startup loading and failure screens have no user work to preserve; bypass the
// update/queue transaction so a dead or still-booting sidecar cannot trap them.
const performQuit = () => {
  const serverState = getServerState();
  if (_isStartupScreenVisible() || serverState === 'error') {
    _forceImmediateQuit('startup-screen-quit');
    return;
  }
  app.quit();
};

// #7491 — user-initiated quits (tray, dashboard quit, window close with
// closeToTray off) confirm first while prompts are running. Internal callers
// (relaunch, sandbox transitions) keep calling performQuit directly.
const _requestUserQuit = createQuitConfirmation({
  loadActiveItems: async () => {
    const serverState = getServerState();
    if (_isStartupScreenVisible() || (serverState !== 'online' && serverState !== 'degraded')) return null;
    return _fetchActiveQueueItems();
  },
  showMessageBox: (options) => (win && !win.isDestroyed()
    ? dialog.showMessageBox(win, options)
    : dialog.showMessageBox(options)),
  quit: () => { void performQuit(); },
  log: orbitStartupLog,
});

// #8622 — "Allow this render?" for a shared compute job is answered only in
// this native dialog. Nothing over HTTP, IPC or MCP can resolve it; the answer
// is bound by src/compute/approval.js to the definition digest it showed.
registerComputeApprovalPresenter(async (options) => {
  const result = await (win && !win.isDestroyed()
    ? dialog.showMessageBox(win, options)
    : dialog.showMessageBox(options));
  // #8636: the pressed button's index (0 Don't allow, 1 Allow once, 2 Always allow).
  return Number.isInteger(result?.response) ? result.response : 0;
});

// #8623 — the owner's trusted confirmation for sharing: turning sharing on,
// inviting someone, letting someone do more and standing approval. Only a
// press of button 1 in this native dialog lets src/compute/grant-actions.js
// mint the single-use confirmation token sivants-api requires; no HTTP route,
// IPC channel or MCP tool can answer it.
registerOwnerConfirmationPresenter(async (request) => {
  const options = {
    type: 'question',
    title: 'Orbit',
    message: String(request?.message || ''),
    detail: String(request?.detail || ''),
    buttons: Array.isArray(request?.buttons) && request.buttons.length === 2 ? request.buttons.map(String) : ['Cancel', 'OK'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const result = await (win && !win.isDestroyed()
    ? dialog.showMessageBox(win, options)
    : dialog.showMessageBox(options));
  // Invite-code notice: button 1 copies the code. Never mints anything.
  if (request?.kind === 'invite_code') {
    if (result?.response === 1 && request.copyText) clipboard.writeText(String(request.copyText));
    return false;
  }
  return result?.response === 1;
});
registerComputeNoticePresenter((notice) => {
  try {
    if (Notification.isSupported()) new Notification({ title: String(notice?.title || 'Orbit'), body: String(notice?.body || '') }).show();
  } catch { /* a notice never blocks */ }
});

// #8623 — tray: share this computer, or stop sharing it. The compute runtime
// lives in the server module graph, loaded after startup, so it is read lazily.
let _computeRuntimeModule = null;
function getComputeRuntime() {
  if (!_computeRuntimeModule) {
    void import('../src/compute/runtime.js').then((mod) => { _computeRuntimeModule = mod; }).catch(() => {});
    return null;
  }
  return _computeRuntimeModule.getComputeRuntime();
}
const _sharingTrayActions = {
  async turnOn() {
    try { await getComputeRuntime()?.sharing.requestOn(); } catch (error) { orbitStartupLog(`[compute] sharing on failed: ${error?.message || error}`); }
    _refreshSharingTray();
  },
  async stop() {
    const runtime = getComputeRuntime();
    if (!runtime) return;
    if (!(await askOwner(stopSharingDialog()))) return;
    try { await runtime.sharing.stop(); } catch (error) { orbitStartupLog(`[compute] stop sharing failed: ${error?.message || error}`); }
    _refreshSharingTray();
  },
};
function _refreshSharingTray() {
  try { updateSharingTray(getComputeRuntime()?.sharing.status() || null, _sharingTrayActions); } catch { /* tray may be gone */ }
}

function orbitRelaunchArgs(drop = []) {
  // A restart is never a login launch: carrying --autostart over would bring
  // Orbit back with no window.
  const dropped = new Set([...drop, LINUX_AUTOSTART_ARG]);
  return process.argv.slice(1)
    .filter(arg => !dropped.has(arg) && !String(arg).startsWith('--orbit-launch-cause='))
    .concat('--orbit-launch-cause=auto-restart');
}

// An AppImage runs from a temporary squashfs mount that is torn down when the
// process that owns it exits, so a relaunch must go back through the .AppImage
// file ($APPIMAGE) — the same thing electron-updater's AppImageUpdater does —
// and never through the mounted binary that is about to disappear.
function orbitRelaunchOptions(args) {
  if (process.platform === 'linux') {
    // AppImage → $APPIMAGE; packaged .deb → the sandbox launcher, not `-bin`.
    const execPath = linuxLauncherExecPath();
    if (execPath !== process.execPath) return { execPath, args };
  }
  return { args };
}

function relaunchPreservingServer() {
  _preserveServerForRelaunch = true;
  app.relaunch(orbitRelaunchOptions(orbitRelaunchArgs()));
  void performQuit();
}

let _freshRelaunchPromise = null;
async function spawnFreshOrbitRelaunch() {
  if (_freshRelaunchPromise) return _freshRelaunchPromise;
  _freshRelaunchPromise = (async () => {
    const result = await spawnFreshOrbitInstance();
    if (!result.ok) {
      orbitStartupLog(`[fresh-relaunch] failed: ${result.error}${result.output ? `; output=${result.output}` : ''}`);
      return result;
    }
    orbitStartupLog(`[fresh-relaunch] handoff acknowledged by pid=${result.pid || 'unknown'}; quitting zombie windows`);
    setTimeout(() => { void performQuit(); }, 150);
    return result;
  })();
  try {
    return await _freshRelaunchPromise;
  } finally {
    _freshRelaunchPromise = null;
  }
}

// A login-item/wake/background launch must open without stealing the foreground
// app. Shared by the first startup-surface reveal and the post-create show.
function _isBackgroundLaunch() {
  const openedAtLogin = (() => {
    return wasOpenedAtLogin();
  })();
  return openedAtLogin
    || existsSync(wakeFlagPath)
    || process.argv.some(arg => /^--(?:background|hidden|startup|autostart|wake)$/i.test(arg));
}

// ── BrowserWindow ─────────────────────────────────────────────
async function createWindow() {
  // Use the rocket ship icon (same source as tray) — not the procedural teal circle
  const repoRoot = join(__dirname, '..');
  const iconPath = process.platform === 'win32'
    ? join(repoRoot, 'assets', 'icons', 'win', 'icon.ico')
    : join(__dirname, 'icon.png');
  const icon = nativeImage.createFromPath(iconPath);

  // Restore saved window bounds
  const saved = _loadWindowBounds();
  // #4498 — fresh-launch default sized RELATIVE to the display (not a fixed box): 90% of
  // the work area, capped so a huge/ultrawide screen gets a large-but-sane window instead
  // of a tiny fixed box, floored so it's never cramped, and never larger than the screen.
  // A laptop fills up; a 5K/ultrawide gets ~2560 wide. Only used when there are no saved
  // bounds — existing users keep their remembered size.
  let windowOpts = { width: 1440, height: 900 };
  try {
    const wa = screen.getPrimaryDisplay().workArea;
    const w = Math.min(Math.max(Math.round(wa.width * 0.9), 1200), 2560, wa.width);
    const h = Math.min(Math.max(Math.round(wa.height * 0.9), 800), 1500, wa.height);
    windowOpts = { x: wa.x + Math.floor((wa.width - w) / 2), y: wa.y + Math.floor((wa.height - h) / 2), width: w, height: h };
  } catch { /* fall back to the 1440x900 default above */ }
  if (saved.bounds && saved.bounds.width && saved.bounds.height) {
    windowOpts = _clampBoundsToScreen(saved.bounds);
  }

  // Normal startup uses the main BrowserWindow as the loading surface. The
  // legacy dedicated splash stays disabled on boot; two stacked windows are too
  // easy to regress into a blank main-window cover.
  let splashBounds = windowOpts;
  if (saved.maximized) {
    try {
      const display = screen.getDisplayMatching(splashBounds);
      splashBounds = { ...display.workArea };
    } catch { /* fall back to saved/current bounds */ }
  }
  if (!MAIN_WINDOW_OWNS_STARTUP_SURFACE) {
    await createSplashWindow(splashBounds);
  }

  // Keep the launch card compact on the dashboard's monitor. Its remembered
  // bounds remain separate until the existing ready/sign-in handoff restores them.
  let initialWindowOpts = windowOpts;
  if (MAIN_WINDOW_OWNS_STARTUP_SURFACE) {
    let workArea;
    try {
      const display = Number.isFinite(windowOpts.x) && Number.isFinite(windowOpts.y)
        ? screen.getDisplayMatching(windowOpts)
        : screen.getPrimaryDisplay();
      workArea = display.workArea;
    } catch { /* compact default if display enumeration is unavailable */ }
    initialWindowOpts = startupWindows.compactStartupBounds(workArea);
  }

  win = new BrowserWindow({
    ...initialWindowOpts,
    minWidth:  Math.min(900, initialWindowOpts.width),
    minHeight: Math.min(700, initialWindowOpts.height),
    resizable: !MAIN_WINDOW_OWNS_STARTUP_SURFACE,
    maximizable: !MAIN_WINDOW_OWNS_STARTUP_SURFACE,
    fullscreenable: !MAIN_WINDOW_OWNS_STARTUP_SURFACE,
    // macOS keeps the native window frame so hiddenInset can render real traffic
    // lights over Orbit's titlebar. Windows/Linux retain the existing frameless
    // window and renderer-owned controls byte-for-byte.
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          // Exposes env(titlebar-area-x/width) so the renderer can reserve the
          // native traffic-light region in the coordinate space Electron reports.
          titleBarOverlay: true,
        }
      : { frame: false }),
    backgroundColor: '#F5F0E8',
    show:  false,
    // Deliver the first click to the content when Orbit is the inactive window (e.g. coming
    // back from the floating Apollo window) instead of requiring a focus click then an act
    // click. Pairs with the same option on the Apollo window so switching either way is 1 click.
    acceptFirstMouse: true,
    // Main-window startup owns the taskbar. Legacy splash fallback hides the
    // dashboard window from the taskbar until reveal.
    skipTaskbar: !MAIN_WINDOW_OWNS_STARTUP_SURFACE,
    icon,
    webPreferences: {
      preload:          join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration:  false,
      webviewTag:       true,
      // Keep Electron's default background throttling. Setting this false also
      // forces Page Visibility to remain `visible`, which defeats Orbit's
      // document.hidden guards and lets every dashboard poll run while hidden.
      additionalArguments: [
        `--orbit-version=${ORBIT_VERSION}`,
        `--orbit-node-name=${ORBIT_NODE_NAME}`,
        `--orbit-boot-id=${_bootReadinessId}`,
      ],
      // preload.cjs must stay sandbox-compatible so window.orbit is exposed
      // without granting the renderer Node access. Main owns the disk reads for
      // ORBIT_VERSION and ORBIT_NODE_NAME, then forwards the diagnostic strings
      // through additionalArguments for the sandboxed preload to publish.
    },
  });

  if (MAIN_WINDOW_OWNS_STARTUP_SURFACE) {
    startupWindows.beginCompactStartup(win, { bounds: windowOpts, maximized: saved.maximized });
  }

  const recoveryWindow = win;
  _rendererUnresponsiveRecovery = createRendererUnresponsiveRecovery({
    getWindow: () => recoveryWindow,
    showMessageBox: (owner, options) => dialog.showMessageBox(owner, options),
    restartOrbit: () => relaunchPreservingServer(),
    log: (message) => orbitStartupLog(`[renderer-recovery] ${message}`),
  });

  _rendererFreezeCapture?.reportResponsive?.();
  _rendererFreezeCapture = createRendererFreezeCapture({
    getWebContents: () => (recoveryWindow.isDestroyed() ? null : recoveryWindow.webContents),
    directory: join(logsDir, 'freeze-captures'),
    log: (message) => orbitStartupLog(`[renderer-recovery] ${message}`),
  });

  win.setMenuBarVisibility(false);
  for (const eventName of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']) {
    win.on(eventName, _publishDashboardOperatorVisibility);
  }
  _liveSessionBackgroundThrottling?.setWindow();
  _focusResumeCycleController?.dispose?.();
  const focusResumeWindow = win;
  _focusResumeCycleController = createFocusResumeCycleController({
    sendCycle: (payload) => {
      if (focusResumeWindow.isDestroyed()) return;
      focusResumeWindow.webContents.send('orbit:focus-cycle', payload);
    },
    runDeferredRefresh: (payload) => {
      if (focusResumeWindow.isDestroyed()) return;
      focusResumeWindow.webContents.send('credits:refresh', payload);
      _lastCreditsFetch = Date.now();
    },
    onDiagnostic: (entry) => {
      if (entry.stage === 'minimized-restore-input-ready') {
        // This is the one bounded cold/minimized-resume sample retained across
        // later warm focus cycles. A separate operator can capture it after a
        // long minimization without the next focus storm erasing the evidence.
        console.info('[focus-resume]', entry);
      } else if (entry.stage === 'first-frame-watchdog'
          || entry.stage === 'renderer-notification-failed'
          || entry.stage === 'deferred-refresh-failed') {
        console.warn('[focus-resume]', entry);
      }
    },
  });
  // Native restore is the beginning of a cold-resume measurement, not focus.
  // Invalidate the retained compositor surface here, before focus can wake any
  // renderer recovery work. The focus controller retains the first resulting
  // bounded measurement across later warm focus cycles.
  win.on('minimize', () => _focusResumeCycleController?.noteWindowEvent?.('minimize'));
  win.on('restore', () => prepareOrbitWindowForRestore(win, _focusResumeCycleController));


  // #2268 — Apollo Voice: grant microphone (`media`) permission to the
  // localhost renderer so getUserMedia / the Web Speech API can capture audio.
  // Without an explicit handler getUserMedia can silently fail on macOS. This
  // is set on the shared default session, so it also covers the detached
  // Apollo window. All other permissions keep the prior implicit grant.
  // Navigation allow-list helpers. Defined at function scope (NOT inside the
  // mic-permission try below) so the will-navigate / will-redirect /
  // will-frame-navigate handlers further down can see them. Reconcile fix: these
  // had drifted inside the try block, throwing "isAllowedRendererNavigation is
  // not defined" (main:uncaughtException) on the first renderer navigation.
  const isLocalUrl = (url) =>
    typeof url === 'string' &&
    (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:'));
  const isOrbitElectronFileUrl = (url) => {
    if (typeof url !== 'string' || !url.startsWith('file:')) return false;
    try {
      const target = resolve(fileURLToPath(url));
      const electronDir = resolve(__dirname);
      return target === electronDir || target.startsWith(`${electronDir}${sep}`);
    } catch {
      return false;
    }
  };
  const isAllowedRendererNavigation = (url) => isLocalUrl(url) || isOrbitElectronFileUrl(url);
  try {
    const voiceSession = win.webContents.session;
    voiceSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
      if (permission === 'media') {
        return callback(isLocalUrl(details && details.requestingUrl));
      }
      // Preserve prior behaviour (no handler = grant) for everything else.
      callback(true);
    });
    voiceSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
      if (permission === 'media') return isLocalUrl(requestingOrigin);
      return true;
    });
  } catch (err) {
    console.warn('[Orbit] Failed to install microphone permission handler:', err);
  }

  // #754: Always-on DevTools shortcut so the user can diagnose a stuck loading
  // screen even with the menu bar hidden. Ctrl+Shift+I / Cmd+Opt+I / F12 toggle.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const isToggle =
      (input.key === 'I' && (input.control || input.meta) && input.shift) ||
      input.key === 'F12';
    if (isToggle) {
      if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
      else win.webContents.openDevTools({ mode: 'detach' });
      event.preventDefault();
    }
  });

  // Mouse back/forward buttons (and platform browser-navigation shortcuts)
  // arrive here as app-command events. This guard is intentionally attached to
  // the dashboard webContents only; BrowserTabManager owns separate views that
  // must retain normal back/forward navigation.
  win.webContents.on('app-command', (event, command) => {
    if (command === 'browser-backward' || command === 'browser-forward') {
      event.preventDefault();
    }
  });

  const isLeavingDashboardDocument = (url) => {
    const currentUrl = (() => {
      try { return win.webContents.getURL?.() || ''; } catch { return ''; }
    })();
    if (!isLocalUrl(currentUrl)) return false;
    try {
      return new URL(currentUrl).origin !== new URL(url, currentUrl).origin;
    } catch {
      return true;
    }
  };

  // Block navigation away from localhost — prevents external file drops from
  // navigating the renderer to file:// URLs (Electron default behavior).
  // Also guards against accidental navigation from link clicks or redirects.
  win.webContents.on('will-navigate', (event, url) => {
    if (_dashboardDocumentNavigationOverrideDepth === 0 && isLeavingDashboardDocument(url)) {
      event.preventDefault();
      console.warn('[Orbit] Blocked dashboard navigation away from the active SPA document:', url);
      return;
    }
    if (!isAllowedRendererNavigation(url)) {
      event.preventDefault();
      console.warn('[Orbit] Blocked renderer navigation to:', url);
    }
  });
  // #869-followup: also block `will-redirect` and `will-frame-navigate`.
  // When an OS file drag lands back on our own window (because the user
  // dropped outside the Claude window), Electron can trigger navigation
  // through either of these channels, which tears down the renderer.
  win.webContents.on('will-redirect', (event, url) => {
    if (_dashboardDocumentNavigationOverrideDepth === 0 && isLeavingDashboardDocument(url)) {
      event.preventDefault();
      console.warn('[Orbit] Blocked dashboard redirect away from the active SPA document:', url);
      return;
    }
    if (!isAllowedRendererNavigation(url)) {
      event.preventDefault();
      console.warn('[Orbit] Blocked renderer redirect to:', url);
    }
  });
  try {
    win.webContents.on('will-frame-navigate', (event) => {
      const url = event.url || '';
      if (!isAllowedRendererNavigation(url)) {
        event.preventDefault();
        console.warn('[Orbit] Blocked frame navigation to:', url);
      }
    });
  } catch (_) { /* will-frame-navigate added in Electron 22+ */ }
  // #872: Renderer crash recovery. We haven't prevented the native drag-end
  // crash on Windows deterministically; the next best thing is to recover so
  // the user doesn't lose the workspace. Reloading rebuilds from the already-
  // running server — cheap, idempotent, near-invisible.
  let _rendererReloadAt = 0;
  win.webContents.on('render-process-gone', (event, details) => {
    const reason = details?.reason || 'unknown';
    const code = details?.exitCode;
    console.error('[Orbit] Renderer gone:', reason, code);
    orbitStartupLog(`render-process-gone reason=${reason} exitCode=${code}`);
    const crashReasons = new Set(['crashed', 'oom', 'abnormal-exit', 'killed', 'integrity-failure', 'launch-failed']);
    if (!crashReasons.has(reason)) return;
    const now = Date.now();
    if (now - _rendererReloadAt < 5000) {
      console.error('[Orbit] Renderer crashed twice in 5s — not auto-reloading.');
      orbitStartupLog(`render-process-gone RATE LIMITED — second crash within 5s, not reloading`);
      return;
    }
    _rendererReloadAt = now;
    try {
      console.warn('[Orbit] Auto-reloading renderer after crash.');
      orbitStartupLog(`render-process-gone → calling webContents.reload()`);
      win.webContents.reload();
    } catch (err) {
      console.error('[Orbit] Auto-reload failed:', err);
      orbitStartupLog(`render-process-gone reload failed: ${err.message}`);
    }
  });
  win.on('unresponsive', () => {
    console.warn('[Orbit] Renderer unresponsive.');
    orbitStartupLog(`renderer: unresponsive`);
    void _rendererFreezeCapture?.reportUnresponsive?.();
    void _rendererUnresponsiveRecovery?.reportUnresponsive?.();
  });
  win.on('responsive', () => {
    _rendererFreezeCapture?.reportResponsive?.();
    _rendererUnresponsiveRecovery?.reportResponsive?.();
  });
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    orbitStartupLog(`did-fail-load: code=${errorCode} desc="${errorDescription}" url=${validatedURL}`);
  });

  // Initialize browser tab manager (WebContentsView multi-tab)
  initBrowserTabManager(win);
  const triageHostWindow = win;
  triageViewController = createTriageViewController({
    window: win, WebContentsView, BrowserWindow, openExternal: (url) => shell.openExternal(url),
    onState: (state) => { if (!triageHostWindow.isDestroyed()) triageHostWindow.webContents.send('triage:state', state); },
  });
  triageViewController.setOverlay(hasTriageBlockingPanel(tabManager?.panelsOpen));
  win.on('resize', () => triageViewController?.updateBounds());
  win.webContents.on('did-start-loading', () => triageViewController?.hide());

  // Maximizing a hidden BrowserWindow can show it on Windows. Keep the main
  // window hidden until _revealMainAndCloseSplash reveals and maximizes it.

  // Keep the splash aligned if the main window's bounds change during startup.
  win.on('move',   _syncSplashBounds);
  win.on('resize', _syncSplashBounds);

  // Save bounds on hide (minimize-to-tray path)
  win.on('hide', () => { _saveWindowBounds(); });

  // Save bounds on resize/move (debounced) — survives crashes and force-kills
  let _boundsDebounce = null;
  const _saveBoundsDebounced = () => {
    if (_boundsDebounce) clearTimeout(_boundsDebounce);
    _boundsDebounce = setTimeout(() => { _saveWindowBounds(); }, 1000);
  };
  win.on('resize', _saveBoundsDebounced);
  win.on('move',   _saveBoundsDebounced);

  // Close → hide to tray or quit, based on settings.closeToTray (default: true)
  let firstHide = true;
  win.on('close', e => {
    // Always save bounds before closing/hiding
    _saveWindowBounds();
    void _closeBrowserControllerResources();

    if (!app.isQuiting) {
      // Read closeToTray from config — defaults to true
      let closeToTray = true;
      try {
        const raw = require('node:fs').readFileSync(configPath, 'utf8');
        const cfg = JSON.parse(raw);
        if (cfg.settings?.closeToTray === false) closeToTray = false;
      } catch { /* use default */ }

      if (closeToTray) {
        e.preventDefault();
        win.hide();
        if (firstHide && Notification.isSupported()) {
          firstHide = false;
          new Notification({
            title: 'Orbit is running in the background',
            body:  'Use the system tray icon to reopen or quit Orbit.',
          }).show();
        }
      } else {
        // Quit entirely
        e.preventDefault();
        void _requestUserQuit('window-close');
      }
    }
  });

  // Null out the module-level reference once the window is actually destroyed
  // (force-kill, crash, or quit). Prevents "Object has been destroyed" on next launch.
  win.on('closed', () => {
    triageViewController?.destroy();
    triageViewController = null;
    _focusResumeCycleController?.dispose?.();
    _focusResumeCycleController = null;
    _rendererFreezeCapture?.reportResponsive?.();
    _rendererFreezeCapture = null;
    _rendererUnresponsiveRecovery = null;
    win = null;
  });
  win.webContents.on('did-start-navigation', (_event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) _rendererUnresponsiveRecovery?.resetForNavigation?.();
    if (!isMainFrame || !_primaryDashboardNavigationId) return;
    let navigationId = null;
    try { navigationId = new URL(url).searchParams.get('_t'); } catch { return; }
    if (navigationId !== _primaryDashboardNavigationId) return;
    if (!_dashboardLoadState.inFlight) _primaryDashboardReloaded = true;
  });
  // Stamp each renderer (re)load so notify:os can drop the SSE-replay notification burst (#ding).
  win.webContents.on('did-finish-load', () => {
    _lastRendererReadyAt = Date.now();
    const url = win?.webContents?.getURL?.() || '';
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) {
      _publishDashboardOperatorVisibility();
      void _forwardBootReadinessToServer({
        trigger: 'did-finish-load',
        bootId: _bootReadinessId,
        navigationId: _primaryDashboardNavigationId,
        primary: true,
      });
    }
  });

  win.on('focus', () => {
    const rendererUrl = win?.webContents?.getURL?.() || '';
    if (!rendererUrl.startsWith('http://127.0.0.1:') && !rendererUrl.startsWith('http://localhost:')) return;
    const now = Date.now();
    _focusResumeCycleController?.begin?.({
      refreshCredits: !_lastCreditsFetch || now - _lastCreditsFetch >= 30_000,
      windowState: {
        minimized: win?.isMinimized?.() === true,
        visible: win?.isVisible?.() !== false,
      },
    });
  });

  // The inset is only needed while macOS displays the traffic lights. Keep the
  // renderer in sync across both sides of the native fullscreen transition so
  // it can restore the ordinary brand padding while those controls are absent.
  if (process.platform === 'darwin') {
    win.on('enter-full-screen', () => {
      if (!win.isDestroyed()) win.webContents.send('window:full-screen-changed', true);
    });
    win.on('leave-full-screen', () => {
      if (!win.isDestroyed()) win.webContents.send('window:full-screen-changed', false);
    });
  }

  if (MAIN_WINDOW_OWNS_STARTUP_SURFACE) {
    await win.loadFile(join(__dirname, 'loading.html'));
    orbitStartupLog('[startup] main window loaded loading.html as startup surface');
    startupWindows.revealMainWindow(win, { reason: 'main-window-startup-surface', loadWindowBounds: _loadWindowBounds, background: _isBackgroundLaunch(), startupSurface: true });
  }

  return win;
}

// ── IPC: window control messages from preload ─────────────────
ipcMain.on('orbit:focus-cycle-stage', (event, payload) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  _focusResumeCycleController?.acknowledgePaintReady?.(payload);
});
ipcMain.on('dashboard:interactive', (event, payload) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  _rendererUnresponsiveRecovery?.markInteractive?.(payload);
});
ipcMain.on('perf:journey', (event, measurement) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    console.warn('[journey-perf] dropped record: sender is not the dashboard');
    return;
  }
  void appendJourneyPerf(measurement, app.getVersion()).catch(error => {
    console.warn('[journey-perf] write failed:', error);
  });
});
ipcMain.on('window-minimize', () => win?.minimize());
ipcMain.on('window-maximize', () => {
  if (win?.isMaximized()) win.unmaximize();
  else win?.maximize();
});
ipcMain.on('window-close', () => win?.close());
// No HTTP seam: main holds its own connection to the same canonical queue DB.
// The server owns schema startup and dispatch; main owns confirmation/commit.
const _nativeApprovalController = createNativeApprovalController({
  getWindow: () => win,
  getOrigin: () => canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort })),
  bootCdpState: _nativeApprovalBootCdpState,
  dispatchApproved: (project, rowIds) => approvalSubmission.dispatchApprovedRows(project, rowIds, (path, init) => {
    const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
    return fetch(`${origin}${path}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(approvalSubmission.MUTATION_TIMEOUT_MS) });
  }),
  executePreparedApproval: (request, service, validateContext) => executePreparedApproval(request, {
    service, validateContext,
    requestJson: async (path, method, body) => {
      const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
      const response = await fetch(`${origin}${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || result.message || `Approval action failed (${response.status}).`);
      return result;
    },
  }),
  createService: confirmNative => {
    const database = getDatabase(queueDb, { fileMustExist: true, queueHistory: false });
    try {
      database.pragma('foreign_keys = ON');
      const service = createNativeApprovalService({ db: database, configAuthority: nativeConfigAuthority, confirmNative,
        dispatchMove: async ({ rowId, targetNodeId }) => {
          const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
          const response = await fetch(`${origin}/api/prompts/${rowId}/move-to-node`, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetNodeId }), redirect: 'manual' });
          const result = await response.json();
          if (!response.ok || result.ok !== true) throw new Error(result.error || 'The move could not be confirmed.');
          return result;
        },
        dispatchQueueActions: async ({ operationId, targets }) => {
          const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
          const path = '/api/queue/native-actions', body = { nativeOperationId: operationId, targets };
          const proof = createWorkspaceDesktopProof({ nodeId: readCanonicalNodeOwnership()?.nodeId, method: 'POST', path, body }, {
            readOwnership: readCanonicalNodeOwnership, readSecret: () => getSecret('oauth-jwt-secret'), scope: 'native-dispatch',
          });
          const response = await fetch(`${origin}${path}`, { method: 'POST', redirect: 'manual',
            headers: { 'Content-Type': 'application/json', 'x-orbit-native-dispatch-proof': proof }, body: JSON.stringify(body) });
          const result = await response.json();
          if (!response.ok || result.ok !== true) throw new Error(result.error || 'Queue action did not complete.');
          return result;
        },
        dispatchBypass: async ({ project, rowId, operationId }) => {
          const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
          const path = `/api/queue/${rowId}/bypass`, body = { project, nativeOperationId: operationId };
          const proof = createWorkspaceDesktopProof({ nodeId: readCanonicalNodeOwnership()?.nodeId, method: 'POST', path, body }, {
            readOwnership: readCanonicalNodeOwnership, readSecret: () => getSecret('oauth-jwt-secret'), scope: 'native-dispatch',
          });
          const response = await fetch(`${origin}${path}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-orbit-native-dispatch-proof': proof },
            body: JSON.stringify(body), redirect: 'manual',
          });
          const result = await response.json();
          if (!response.ok || result.launched !== true) throw new Error(result.error || result.message || 'Bypass did not launch this prompt.');
          return result;
        },
        bootCdpState: _nativeApprovalBootCdpState });
      app.once('will-quit', () => { try { database.close(); } catch { /* already closed */ } });
      return service;
    } catch (error) { database.close(); throw error; }
  },
  showMessageBox: (parent, options) => dialog.showMessageBox(parent, options),
  onRefresh: () => {
    // Reload is ordinary non-authorizing configuration synchronization. Neither
    // the confirmation response nor operation result leaves main.
    const port = getServerPort();
    if (port) void fetch(`http://127.0.0.1:${port}/config/reload`, { method: 'POST' }).catch(() => {});
  },
});
ipcMain.handle('approval:request-native', (event, identities) => _nativeApprovalController.request(event, identities));

const _swarmConfirmation = createSwarmConfirmation({
  getWindow: () => win,
  getOrigin: () => canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort })),
  showMessageBox: (window, options) => dialog.showMessageBox(window, options),
  read: async path => {
    const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
    const response = await fetch(`${origin}${path}`, { redirect: 'manual' });
    const body = await response.json(); if (!response.ok) throw new Error(body.error || 'Swarm unavailable'); return body;
  },
  send: async (path, body) => {
    const origin = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
    const proof = createWorkspaceDesktopProof({ nodeId: readCanonicalNodeOwnership()?.nodeId, method: 'POST', path, body }, {
      readOwnership: readCanonicalNodeOwnership, readSecret: () => getSecret('oauth-jwt-secret'), scope: 'swarm-owner',
    });
    const response = await fetch(`${origin}${path}`, { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'x-orbit-swarm-proof': proof }, body: JSON.stringify(body) });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Swarm action failed'); return result;
  },
});
ipcMain.handle('swarm:owner-action', (event, payload) => _swarmConfirmation(event, payload));

ipcMain.handle('window:is-full-screen', () => Boolean(win && !win.isDestroyed() && win.isFullScreen()));
ipcMain.on('app:quit', () => { void _requestUserQuit('app:quit'); });
ipcMain.on('app:restart', () => {
  relaunchPreservingServer();
});
ipcMain.handle('app:relaunch-fresh', () => spawnFreshOrbitRelaunch());

// ── Sandbox mode IPC (#625b, #662) ───────────────────────────
ipcMain.handle('app:is-sandbox', () => isSandbox);
ipcMain.on('app:sandbox-launch', () => { void (async () => {
  // Soft launch: kill server, clean sandbox dir, restart server in sandbox mode (#890)
  await killServerAsync({ waitMs: 1_000, label: 'sandbox-launch' });
  // Wipe previous sandbox state so it's always a fresh install
  try { rmSync(_sandboxDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { mkdirSync(_sandboxDir, { recursive: true }); writeFileSync(_sandboxFlagPath, '1', 'utf8'); } catch { /* ignore */ }
  // Set sandbox state so restarted server child inherits sandbox mode
  process.env.ORBIT_SANDBOX = '1';
  isSandbox = true;
  _sandboxCrashCount = 0;
  await startServer();
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send('sandbox:entered');
  }
})().catch(err => orbitStartupLog(`sandbox-launch failed: ${err?.message || err}`)); });
ipcMain.on('app:sandbox-exit', () => { void (async () => {
  // Soft exit: kill server, clear flag + env var, restart server in normal mode (#672)
  await killServerAsync({ waitMs: 1_000, label: 'sandbox-exit' });
  try { unlinkSync(_sandboxFlagPath); } catch { /* ignore — ENOENT is fine */ }
  // Clear sandbox state so the restarted server child inherits normal mode
  delete process.env.ORBIT_SANDBOX;
  isSandbox = false;
  // Restart server without sandbox env var; onStateChange → loadDashboard fires when online
  await startServer();
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send('sandbox:exited');
  }
})().catch(err => orbitStartupLog(`sandbox-exit failed: ${err?.message || err}`)); });
// Cancel sandbox startup (#662): kill in-progress start, exit sandbox mode, relaunch normally
ipcMain.on('app:sandbox-cancel-startup', () => { void (async () => {
  orbitStartupLog('sandbox-cancel-startup: cancelling and exiting sandbox mode');
  await killServerAsync({ waitMs: 1_000, label: 'sandbox-cancel-startup' });
  try { unlinkSync(_sandboxFlagPath); } catch { /* ENOENT is fine */ }
  app.relaunch(orbitRelaunchOptions(orbitRelaunchArgs(['--sandbox'])));
  await performQuit();
})().catch(err => orbitStartupLog(`sandbox-cancel-startup failed: ${err?.message || err}`)); });

ipcMain.on('app:devtools', () => {
  if (win && !win.isDestroyed()) win.webContents.toggleDevTools();
});

// Destroyed-window-safe multi-window IPC helper.
function _broadcastRendererEvent(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      if (w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed()) {
        w.webContents.send(channel, payload || {});
      }
    } catch { /* ignore destroyed window */ }
  }
}


// ── IPC: settings from renderer ──────────────────────────────
ipcMain.on('window:apolloFrame', () => {
  try {
    const frameMethod = 'fl' + 'ashFrame';
    if (win && !win.isDestroyed() && typeof win[frameMethod] === 'function') win[frameMethod](true);
  } catch { /* ignore */ }
});
ipcMain.on('notify:os', (_e, opts) => {
  try {
    if (opts?.bridgeChannelId && win?.isFocused?.()) return;
    const _sinceReady = Date.now() - _lastRendererReadyAt;
    // [ding-trace] diagnostic: identify the launch "ding". Every renderer event-notification
    // (deploy-failed, needs-input, prompt failed/stuck, cost-ceiling, etc.) routes through here,
    // so this logs WHICH one fired and how long after the page became ready. Logs the suppressed
    // branch too, so we can tell whether the startup-grace gate is actually catching the burst.
    // #ding: drop the OS-notification burst from the SSE event replay right after a (re)load.
    if (_sinceReady < OS_NOTIFY_STARTUP_GRACE_MS) {
      orbitStartupLog(`[ding-trace] notify:os SUPPRESSED-by-grace (sinceReady=${_sinceReady}ms < ${OS_NOTIFY_STARTUP_GRACE_MS}) title="${opts?.title || ''}"`);
      return;
    }
    orbitStartupLog(`[ding-trace] notify:os FIRED Notification (sinceReady=${_sinceReady}ms) title="${opts?.title || ''}"`);
    const n = new Notification({ title: opts.title || 'Orbit', body: opts.body || '' });
    n.on('click', () => {
      if (_splashAlive()) {
        startupWindows.focusStartupSurface({ splashWindow: splashWin, mainWindow: win, userInitiated: true });
        return;
      }
      if (win && !win.isDestroyed()) { win.show(); win.focus(); }
      const channelId = typeof opts?.bridgeChannelId === 'string' ? opts.bridgeChannelId.trim().slice(0, 256) : '';
      if (channelId && win && !win.isDestroyed()) {
        try { win.webContents.send('open-panel', { panel: 'bridge', channelId }); } catch { /* renderer may be navigating */ }
      }
    });
    n.show();
  } catch { /* ignore */ }
});

ipcMain.on('settings:closeToTray', async (_e, val) => {
  // Stored in config.settings.closeToTray — the close handler reads it live
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    if (!config.settings) config.settings = {};
    config.settings.closeToTray = val;
    saveConfig(config);
  } catch { /* ignore */ }
});

ipcMain.on('settings:launchAtStartup', async (_e, val) => {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    // Sync with electron.openAtLogin (used by tray menu)
    if (!config.electron) config.electron = {};
    config.electron.openAtLogin = val;
    if (!config.settings) config.settings = {};
    config.settings.launchAtStartup = val;
    saveConfig(config);
    setOpenAtLogin(val);
  } catch { /* ignore */ }
});

ipcMain.on('settings:remoteDebugging', async (_e, val) => {
  if (typeof val !== 'boolean') return;
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    if (!config.devtools) config.devtools = {};
    config.devtools.remoteDebugging = val;
    setRemoteDebuggingPreference(config, config.devtools.remoteDebugging === true);
    saveConfig(config);
  } catch { /* ignore */ }
});

async function _readMemtraceEnabledState() {
  try {
    const { loadConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    return cfg?.memtrace?.enabled === true;
  } catch {
    return false;
  }
}

async function _writeMemtraceEnabledState(val) {
  const enabled = !!val;
  const { loadConfig, saveConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  if (!cfg.memtrace) cfg.memtrace = {};
  cfg.memtrace.enabled = enabled;
  saveConfig(cfg);
  _pushMemtraceEnabledState(enabled);
  return enabled;
}

function _pushMemtraceEnabledState(enabled) {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('memtrace:enabledChanged', !!enabled);
  } catch { /* ignore */ }
}

function _ipcUserFacingError(error, promptId) {
  return toUserFacingError(error, promptId);
}


// ── IPC: Codex quota via captured chatgpt.com session (#3077) ─────────────────
ipcMain.handle('codex-quota:connect', async () => {
  try { return await codexSession.connect(); }
  catch (err) { orbitStartupLog(`[codex-session] connect failed: ${err.message}`); return { ok: false, error: _ipcUserFacingError(err, 'codex-quota-connect') }; }
});
ipcMain.handle('codex-quota:refresh', async () => {
  try { return await codexSession.refreshNow(); }
  catch (err) { orbitStartupLog(`[codex-session] refresh failed: ${err.message}`); return { ok: false, error: _ipcUserFacingError(err, 'codex-quota-refresh') }; }
});
ipcMain.handle('codex-quota:disconnect', async () => {
  try { return await codexSession.disconnect(); }
  catch (err) { orbitStartupLog(`[codex-session] disconnect failed: ${err.message}`); return { ok: false, error: _ipcUserFacingError(err, 'codex-quota-disconnect') }; }
});
ipcMain.handle('codex-quota:get-state', () => {
  try { return codexSession.getState(); }
  catch (err) { orbitStartupLog(`[codex-session] get-state failed: ${err.message}`); return { error: _ipcUserFacingError(err, 'codex-quota-state') }; }
});
// ── IPC: zoom control ────────────────────────────────────────
ipcMain.handle('zoom:getFactor', () => {
  if (!win || win.isDestroyed()) return 1.0;
  return win.webContents.getZoomFactor();
});
ipcMain.on('zoom:setFactor', async (_e, factor) => {
  const clamped = Math.min(3.0, Math.max(0.3, factor));
  if (win && !win.isDestroyed()) {
    win.webContents.setZoomFactor(clamped);
  }
  // Persist to config
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    if (!config.settings) config.settings = {};
    config.settings.zoomFactor = clamped;
    saveConfig(config);
  } catch { /* ignore */ }
});

// ── BrowserTabManager: WebContentsView multi-tab browser ─────
function validateBrowserUrl(input) {
  if (/^https?:\/\/|^file:\/\//.test(input)) return input;
  if (/^localhost|^127\.0\.0\.1/.test(input)) return `http://${input}`;
  if (/^[a-zA-Z0-9-]+\.[a-zA-Z]{2,}(\/|$|\?)/.test(input)) return `https://${input}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(input)}`;
}

class BrowserTabManager {
  constructor(parentWin) {
    this.win = parentWin;
    this.tabs = new Map();
    this.activeTabId = null;
    this.nextTabId = 1;
    this.browserBounds = null;
    this.panelsOpen = new Set();
    this._visible = false;
    this._downloadHandlerSet = false;
  }

  _normalizedBounds() {
    if (!this.browserBounds) return null;
    const zoom = this.win.webContents.getZoomFactor();
    const b = this.browserBounds;
    return {
      x: Math.round(Math.max(0, Number(b.x) || 0) * zoom),
      y: Math.round(Math.max(0, Number(b.y) || 0) * zoom),
      width: Math.max(1, Math.round((Number(b.width) || 0) * zoom)),
      height: Math.max(1, Math.round((Number(b.height) || 0) * zoom)),
    };
  }

  createTab(url) {
    const tabId = this.nextTabId++;
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const tabState = { view, url: url || '', title: '', favicon: null, isLoading: false, crashed: false, lastError: null };
    this.tabs.set(tabId, tabState);

    // Shared session (default) — no per-tab partitions
    const wc = view.webContents;

    // window.open → new tab instead of popup
    wc.setWindowOpenHandler(({ url: openUrl }) => {
      const newId = this.createTab(openUrl);
      this.switchTab(newId);
      this._sendTabsUpdated();
      return { action: 'deny' };
    });

    // Navigation events
    const onNav = () => {
      try {
        tabState.url = wc.getURL();
        this._sendToRenderer('browser:tab-updated', {
          tabId, url: tabState.url,
          canGoBack: wc.canGoBack(), canGoForward: wc.canGoForward(),
        });
      } catch { /* view destroyed */ }
    };
    wc.on('did-navigate', onNav);
    wc.on('did-navigate-in-page', onNav);

    wc.on('page-title-updated', (_e, title) => {
      tabState.title = title;
      this._sendToRenderer('browser:tab-updated', { tabId, title });
    });

    wc.on('page-favicon-updated', (_e, favicons) => {
      tabState.favicon = favicons[0] || null;
      this._sendToRenderer('browser:tab-updated', { tabId, favicon: tabState.favicon });
    });

    wc.on('did-start-loading', () => {
      tabState.isLoading = true;
      tabState.crashed = false;
      tabState.lastError = null;
      this._sendToRenderer('browser:tab-loading', { tabId, isLoading: true });
    });

    wc.on('did-stop-loading', () => {
      tabState.isLoading = false;
      this._sendToRenderer('browser:tab-loading', { tabId, isLoading: false });
    });

    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame === false || errorCode === -3) return;
      tabState.isLoading = false;
      tabState.lastError = { errorCode, errorDescription, url: validatedURL };
      orbitStartupLog(`[browser] did-fail-load tab=${tabId} code=${errorCode} desc="${errorDescription}" url=${validatedURL}`);
      this._sendToRenderer('browser:tab-loading', { tabId, isLoading: false });
      this._sendToRenderer('browser:tab-error', { tabId, errorCode, errorDescription, url: validatedURL });
    });

    wc.on('render-process-gone', (_e, details) => {
      tabState.isLoading = false;
      tabState.crashed = true;
      orbitStartupLog(`[browser] render-process-gone tab=${tabId} reason=${details?.reason || 'unknown'} exitCode=${details?.exitCode}`);
      this._sendToRenderer('browser:tab-loading', { tabId, isLoading: false });
      this._sendToRenderer('browser:tab-crashed', { tabId, reason: details?.reason || 'unknown', exitCode: details?.exitCode });
    });

    wc.on('console-message', (_e, level, message, line, sourceId) => {
      orbitStartupLog(`[browser] console tab=${tabId} level=${level} source=${sourceId || ''}:${line || 0} ${message || ''}`);
    });

    // Download interception — one handler on the shared session
    if (!this._downloadHandlerSet) {
      this._downloadHandlerSet = true;
      wc.session.on('will-download', (event, item) => {
        const downloadUrl = item.getURL();
        // #2922b: only redirect remote http(s) downloads out to the browser. In-app
        // blob:/data: downloads (diagnostics Export, etc.) must save normally - the
        // old unconditional preventDefault() silently killed them.
        if (/^https?:\/\//i.test(downloadUrl)) {
          event.preventDefault();
          shell.openExternal(downloadUrl);
        }
      });
    }

    // Load URL if provided
    if (url) {
      const validated = validateBrowserUrl(url);
      tabState.url = validated;
      wc.loadURL(validated).catch(() => {});
    }

    return tabId;
  }

  switchTab(tabId) {
    if (!this.tabs.has(tabId)) return;
    const prevId = this.activeTabId;
    this.activeTabId = tabId;

    if (this.panelsOpen.size > 0 || !this._visible) return;

    // Remove previous view
    if (prevId && prevId !== tabId && this.tabs.has(prevId)) {
      try { this.win.contentView.removeChildView(this.tabs.get(prevId).view); } catch { /* ok */ }
    }

    // Add and position new view
    const tab = this.tabs.get(tabId);
    try {
      this.win.contentView.addChildView(tab.view);
      this.updateBounds();
      tab.view.webContents.invalidate();
    } catch { /* ok */ }
  }

  closeTab(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    try { this.win.contentView.removeChildView(tab.view); } catch { /* ok */ }
    try { tab.view.webContents.close(); } catch { /* ok */ }
    this.tabs.delete(tabId);

    if (this.activeTabId === tabId) {
      const ids = [...this.tabs.keys()];
      this.activeTabId = ids.length > 0 ? ids[ids.length - 1] : null;
      if (this.activeTabId) this.switchTab(this.activeTabId);
    }
  }

  navigate(tabId, url) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    const validated = validateBrowserUrl(url);
    tab.url = validated;
    tab.crashed = false;
    tab.lastError = null;
    tab.view.webContents.loadURL(validated).catch(() => {});
  }

  goBack(tabId) { this.tabs.get(tabId)?.view.webContents.goBack(); }
  goForward(tabId) { this.tabs.get(tabId)?.view.webContents.goForward(); }
  reload(tabId) { this.tabs.get(tabId)?.view.webContents.reload(); }
  stop(tabId) { this.tabs.get(tabId)?.view.webContents.stop(); }

  updateBounds() {
    if (!this.browserBounds || !this.activeTabId || this.panelsOpen.size > 0 || !this._visible) return;
    const tab = this.tabs.get(this.activeTabId);
    if (!tab) return;

    const bounds = this._normalizedBounds();
    if (!bounds) return;
    tab.view.setBounds(bounds);
  }

  setBounds(bounds) {
    if (!bounds || !Number.isFinite(Number(bounds.width)) || !Number.isFinite(Number(bounds.height))) return;
    if (Number(bounds.width) <= 0 || Number(bounds.height) <= 0) return;
    this.browserBounds = bounds;
    this.updateBounds();
  }

  show() {
    this._visible = true;
    if (this.activeTabId && this.panelsOpen.size === 0) {
      const tab = this.tabs.get(this.activeTabId);
      if (tab) {
        try { this.win.contentView.addChildView(tab.view); } catch { /* ok */ }
        this.updateBounds();
        try { tab.view.webContents.invalidate(); } catch { /* ok */ }
      }
    }
  }

  hide() {
    this._visible = false;
    if (this.activeTabId) {
      const tab = this.tabs.get(this.activeTabId);
      if (tab) {
        try { this.win.contentView.removeChildView(tab.view); } catch { /* ok */ }
      }
    }
  }

  panelOpened(panelName) {
    this.panelsOpen.add(panelName);
    if (this.activeTabId) {
      const tab = this.tabs.get(this.activeTabId);
      if (tab) {
        try { this.win.contentView.removeChildView(tab.view); } catch { /* ok */ }
      }
    }
  }

  panelClosed(panelName) {
    this.panelsOpen.delete(panelName);
    if (this.panelsOpen.size === 0 && this.activeTabId && this._visible) {
      const tab = this.tabs.get(this.activeTabId);
      if (tab) {
        try { this.win.contentView.addChildView(tab.view); } catch { /* ok */ }
        this.updateBounds();
        try { tab.view.webContents.invalidate(); } catch { /* ok */ }
      }
    }
  }

  getTabs() {
    const result = [];
    for (const [tabId, tab] of this.tabs) {
      const wc = tab.view.webContents;
      let canGoBack = false, canGoForward = false;
      try { canGoBack = wc.canGoBack(); canGoForward = wc.canGoForward(); } catch { /* ok */ }
      result.push({
        tabId, url: tab.url, title: tab.title, favicon: tab.favicon,
        isLoading: tab.isLoading, canGoBack, canGoForward,
        crashed: tab.crashed,
        lastError: tab.lastError,
      });
    }
    return result;
  }

  destroyAll() {
    for (const [tabId, tab] of this.tabs) {
      try { this.win.contentView.removeChildView(tab.view); } catch { /* ok */ }
      try { tab.view.webContents.close(); } catch { /* ok */ }
    }
    this.tabs.clear();
    this.activeTabId = null;
  }

  _sendToRenderer(channel, data) {
    try {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send(channel, data);
      }
    } catch { /* ok */ }
  }

  _sendTabsUpdated() {
    this._sendToRenderer('browser:tabs-updated', this.getTabs());
  }
}


// ── IPC: Browser tab management ─────────────────────────────
ipcMain.handle('browser:new-tab', (_e, { url } = {}) => {
  if (!tabManager) return null;
  const tabId = tabManager.createTab(url || '');
  tabManager.switchTab(tabId);
  tabManager._sendTabsUpdated();
  return tabId;
});

ipcMain.on('browser:switch-tab', (_e, { tabId }) => {
  if (!tabManager) return;
  tabManager.switchTab(tabId);
  tabManager._sendTabsUpdated();
});

ipcMain.on('browser:close-tab', (_e, { tabId }) => {
  if (!tabManager) return;
  tabManager.closeTab(tabId);
  tabManager._sendTabsUpdated();
});

ipcMain.on('browser:navigate', (_e, { tabId, url }) => {
  if (!tabManager) return;
  tabManager.navigate(tabId, url);
});

ipcMain.on('browser:go-back', (_e, { tabId }) => { tabManager?.goBack(tabId); });
ipcMain.on('browser:go-forward', (_e, { tabId }) => { tabManager?.goForward(tabId); });
ipcMain.on('browser:reload', (_e, { tabId }) => { tabManager?.reload(tabId); });
ipcMain.on('browser:stop', (_e, { tabId }) => { tabManager?.stop(tabId); });

ipcMain.on('browser:set-bounds', (_e, bounds) => {
  if (!tabManager) return;
  tabManager.setBounds(bounds);
});

ipcMain.on('browser:show', () => { tabManager?.show(); });
ipcMain.on('browser:hide', () => { tabManager?.hide(); _browserSaveTabs(); });

ipcMain.on('browser:panel-opened', (_e, { panelName }) => { tabManager?.panelOpened(panelName); triageViewController?.setOverlay(hasTriageBlockingPanel(tabManager?.panelsOpen)); });
ipcMain.on('browser:panel-closed', (_e, { panelName }) => { tabManager?.panelClosed(panelName); triageViewController?.setOverlay(hasTriageBlockingPanel(tabManager?.panelsOpen)); });

function trustedTriageIpc(event) {
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents
    && event.senderFrame === win.webContents.mainFrame);
}
ipcMain.handle('triage:get-state', (event) => trustedTriageIpc(event) ? triageViewController?.getState() : null);
ipcMain.handle('triage:show', (event, bounds) => trustedTriageIpc(event) ? triageViewController?.show(bounds) : null);
ipcMain.handle('triage:hide', (event) => trustedTriageIpc(event) ? triageViewController?.hide() : null);
ipcMain.handle('triage:navigate', (event, request) => trustedTriageIpc(event) ? triageViewController?.navigate(request) : null);

ipcMain.on('browser:external', (_e, { url }) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle('browser:get-tabs', () => {
  if (!tabManager) return [];
  return tabManager.getTabs();
});

ipcMain.on('browser:tab-context-menu', (_e, { tabId, x, y }) => {
  if (!tabManager || !win) return;
  const tab = tabManager.tabs.get(tabId);
  if (!tab) return;
  const menu = Menu.buildFromTemplate([
    { label: 'Duplicate Tab', click: () => {
      const newId = tabManager.createTab(tab.url);
      tabManager.switchTab(newId);
      tabManager._sendTabsUpdated();
    }},
    { label: 'Copy URL', click: () => {
      const { clipboard } = require('electron');
      clipboard.writeText(tab.url);
    }},
    { label: 'Reload', click: () => { tabManager.reload(tabId); }},
    { type: 'separator' },
    { label: 'Close Tab', click: () => {
      tabManager.closeTab(tabId);
      tabManager._sendTabsUpdated();
    }},
    { label: 'Close Other Tabs', click: () => {
      const ids = [...tabManager.tabs.keys()].filter(id => id !== tabId);
      for (const id of ids) tabManager.closeTab(id);
      tabManager._sendTabsUpdated();
    }},
  ]);
  menu.popup({ window: win, x: Math.round(x), y: Math.round(y) });
});

ipcMain.handle('browser:clear-data', async () => {
  try {
    await session.defaultSession.clearStorageData();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// Save/restore browser tabs to config
async function _browserSaveTabs() {
  if (!tabManager) return;
  try {
    const tabs = tabManager.getTabs();
    const activeTabId = tabManager.activeTabId;
    const activeIndex = tabs.findIndex(t => t.tabId === activeTabId);
    const urls = tabs.map(t => t.url).filter(Boolean);
    const nextActiveIndex = Math.max(0, activeIndex);
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    if (!config.settings) config.settings = {};
    // This runs on a 30s interval; skip the disk write (and the config cache
    // invalidation + /status revision churn it triggers) when the persisted
    // tab state is already identical.
    const prevUrls = Array.isArray(config.settings.browserTabs2) ? config.settings.browserTabs2 : null;
    const unchanged = prevUrls !== null
      && config.settings.browserActiveIndex === nextActiveIndex
      && prevUrls.length === urls.length
      && prevUrls.every((u, i) => u === urls[i]);
    if (unchanged) return;
    config.settings.browserTabs2 = urls;
    config.settings.browserActiveIndex = nextActiveIndex;
    saveConfig(config);
  } catch { /* ignore */ }
}

function _browserLoadTabs() {
  try {
    const { readFileSync } = require('node:fs');
    const raw = readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    return {
      urls: cfg.settings?.browserTabs2 || [],
      activeIndex: cfg.settings?.browserActiveIndex || 0,
    };
  } catch { return { urls: [], activeIndex: 0 }; }
}

let _browserSaveTabsInterval = null;

// Initialize tab manager after window creation — called from createWindow
function initBrowserTabManager(parentWin) {
  tabManager = new BrowserTabManager(parentWin);

  // Restore saved tabs
  const saved = _browserLoadTabs();
  if (saved.urls.length > 0) {
    for (const url of saved.urls) {
      tabManager.createTab(url);
    }
    const ids = [...tabManager.tabs.keys()];
    const activeId = ids[Math.min(saved.activeIndex, ids.length - 1)] || ids[0];
    if (activeId) tabManager.activeTabId = activeId;
  }

  // Save tabs periodically and on visibility change
  if (!_browserSaveTabsInterval) {
    _browserSaveTabsInterval = setInterval(() => _browserSaveTabs(), 30000);
  }

  // Resize handler
  parentWin.on('resize', () => { tabManager?.updateBounds(); });
}

// ── Atomic fresh-onboarding lifecycle (#5132) ───────────────
// Every reset entry point funnels through this coordinator. The server owns
// config + SQLite retirement; Electron owns Chromium storage, renderer reload,
// and the final guided-window reveal.
const FRESH_ONBOARDING_RESET_MARKER_KEY = 'orbit_apollo_fresh_onboarding_reset_v1';
const FRESH_ONBOARDING_LOCAL_STORAGE_KEYS = Object.freeze([
  'orbit_apollo_history',
  'orbit_apollo_event_queue_v1',
  'orbit_apollo_pending_context',
]);
const FRESH_ONBOARDING_RENDERER_RESET_TIMEOUT_MS = 20_000;
const FRESH_ONBOARDING_RENDERER_RESET_POLL_INTERVAL_MS = 50;
const FRESH_ONBOARDING_RENDERER_RESET_CREATE_ATTEMPTS = 2;
let _freshOnboardingLifecycle = null;

// Compare dashboard windows on ORIGIN+PATH only. loadDashboard() always appends a
// cache-buster (`?_t=<navigationId>`, see the loadURL call in this file), while
// createApolloWindow() builds the Apollo URL as
//   mainWindow.webContents.getURL().split('?')[0].split('#')[0] + '#apollo'
// i.e. it strips the query. Stripping only the hash here therefore compared
//   'http://127.0.0.1:4853/?_t=1788241296859'   (main)
//   'http://127.0.0.1:4853/'                    (Apollo)
// which can NEVER be equal, so the Apollo renderer was filtered out of the result
// and _primeFreshOnboardingRendererReset threw "requires loaded dashboard and
// Apollo renderers" on every single fresh-onboarding run. Observed 2026-09-01:
// a Fresh Start sandbox launch ran reset-full (wiping projects and guided state)
// and then died here, stranding the user in the dashboard with no onboarding.
function _freshOnboardingUrlKey(url) {
  try { return String(url || '').split('?')[0].split('#')[0]; } catch { return ''; }
}

function _freshOnboardingDashboardWindows() {
  const mainUrl = (() => {
    try { return _freshOnboardingUrlKey(win?.webContents?.getURL?.()); } catch { return ''; }
  })();
  return BrowserWindow.getAllWindows().filter((candidate) => {
    try {
      return !candidate.isDestroyed()
        && !candidate.webContents.isDestroyed()
        && !!mainUrl
        && _freshOnboardingUrlKey(candidate.webContents.getURL()) === mainUrl;
    } catch {
      return false;
    }
  });
}

function _freshOnboardingWindowIsAlive(candidate) {
  try {
    return !!candidate && !candidate.isDestroyed() && !!candidate.webContents && !candidate.webContents.isDestroyed();
  } catch {
    return false;
  }
}

function _freshOnboardingApolloRenderer(windows = _freshOnboardingDashboardWindows()) {
  return windows.find((candidate) => {
    try { return _freshOnboardingWindowIsAlive(candidate) && candidate.webContents.getURL().includes('#apollo'); } catch { return false; }
  });
}

async function _preflightFreshOnboardingLifecycle(port) {
  // Do not create or reload anything here. This check is intentionally before
  // reset-full so a damaged renderer cannot turn into destructive data loss.
  if (win && !_freshOnboardingWindowIsAlive(win)) {
    throw new Error('Fresh Start did not begin because the dashboard window is unavailable. No data was changed.');
  }
  const windows = _freshOnboardingDashboardWindows();
  if (!_freshOnboardingApolloRenderer(windows)) {
    throw new Error('Fresh Start did not begin because the Apollo window is unavailable. No data was changed.');
  }
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/health`);
  } catch (err) {
    throw new Error(`Fresh Start did not begin because the local server is unavailable. No data was changed. (${err?.message || err})`);
  }
  if (!response?.ok) {
    throw new Error(`Fresh Start did not begin because the local server health check failed (${response?.status || 'no response'}). No data was changed.`);
  }
  return windows;
}

async function _preserveFreshOnboardingResetMarker(onboardingSessionId) {
  const script = `localStorage.setItem(${JSON.stringify(FRESH_ONBOARDING_RESET_MARKER_KEY)}, JSON.stringify({ sessionId: ${JSON.stringify(onboardingSessionId || null)}, startedAt: Date.now() })); true`;
  for (const candidate of _freshOnboardingDashboardWindows()) {
    try { await candidate.webContents.executeJavaScript(script, true); } catch { /* renderer may have failed mid-reload */ }
  }
}

function _freshOnboardingErrorOwner() {
  if (_freshOnboardingWindowIsAlive(win)) return win;
  return _freshOnboardingApolloRenderer();
}

function _surfaceFreshOnboardingLifecycleFailure(err, retry) {
  const message = `Fresh Start reset completed, but onboarding could not restart. Your projects and guided state were reset. ${err?.message || err}`;
  orbitStartupLog(`[onboarding] fresh lifecycle recovery required: ${err?.message || err}`);
  const options = {
    type: 'error',
    title: 'Fresh Start needs attention',
    message,
    buttons: ['Retry onboarding', 'Close'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const owner = _freshOnboardingErrorOwner();
  Promise.resolve(owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options))
    .then(({ response } = {}) => {
      if (response === 0) void retry();
    })
    .catch((dialogErr) => orbitStartupLog(`[onboarding] fresh lifecycle recovery dialog failed: ${dialogErr?.message || dialogErr}`));
}

function _surfaceFreshOnboardingPreflightFailure(err) {
  const options = {
    type: 'error',
    title: 'Fresh Start did not begin',
    message: err?.message || String(err),
    buttons: ['Close'],
    defaultId: 0,
    noLink: true,
  };
  const owner = _freshOnboardingErrorOwner();
  Promise.resolve(owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options))
    .catch((dialogErr) => orbitStartupLog(`[onboarding] fresh lifecycle preflight dialog failed: ${dialogErr?.message || dialogErr}`));
}

async function _retryFreshOnboardingRendererLifecycle(options, onboardingSessionId) {
  try {
    await _primeFreshOnboardingRendererReset(onboardingSessionId);
    await _finishFreshOnboardingRendererLifecycle(options);
  } catch (err) {
    await _preserveFreshOnboardingResetMarker(onboardingSessionId);
    _surfaceFreshOnboardingLifecycleFailure(err, () => _retryFreshOnboardingRendererLifecycle(options, onboardingSessionId));
    throw err;
  }
}

async function _primeFreshOnboardingRendererReset(onboardingSessionId) {
  let windows = _freshOnboardingDashboardWindows();
  let apolloRenderer = windows.find((candidate) => {
    try { return candidate.webContents.getURL().includes('#apollo'); } catch { return false; }
  });
  let createAttempts = 0;
  let apolloWindowWasCreated = false;
  let lastCreateError = null;

  while (!apolloRenderer && createAttempts < FRESH_ONBOARDING_RENDERER_RESET_CREATE_ATTEMPTS) {
    if (!win || win.isDestroyed() || win.webContents?.isDestroyed?.()) break;

    createAttempts += 1;
    try {
      createApolloWindow(win, requestHostedFeature);
      apolloWindowWasCreated = true;
    } catch (err) {
      lastCreateError = err;
      orbitStartupLog(`[onboarding] Apollo renderer creation attempt ${createAttempts}/${FRESH_ONBOARDING_RENDERER_RESET_CREATE_ATTEMPTS} failed: ${err?.message || err}`);
    }

    const deadline = Date.now() + FRESH_ONBOARDING_RENDERER_RESET_TIMEOUT_MS;
    while (!apolloRenderer && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, FRESH_ONBOARDING_RENDERER_RESET_POLL_INTERVAL_MS));
      windows = _freshOnboardingDashboardWindows();
      apolloRenderer = windows.find((candidate) => {
        try { return candidate.webContents.getURL().includes('#apollo'); } catch { return false; }
      });
    }
    if (!apolloRenderer && createAttempts < FRESH_ONBOARDING_RENDERER_RESET_CREATE_ATTEMPTS) {
      // createApolloWindow intentionally replaces the module-owned window. Tear down
      // the stalled attempt first so a slow navigation cannot leave an orphaned child.
      orbitStartupLog(`[onboarding] Apollo renderer did not navigate within ${FRESH_ONBOARDING_RENDERER_RESET_TIMEOUT_MS}ms; recreating it once`);
      try { destroyApolloWindow(); } catch (err) {
        orbitStartupLog(`[onboarding] failed to destroy stalled Apollo renderer: ${err?.message || err}`);
      }
    }
  }
  if (windows.length === 0 || !apolloRenderer) {
    if (windows.length === 0) {
      throw new Error('Fresh onboarding reset could not prepare renderer state: the dashboard renderer was not loaded. The Apollo window was not created.');
    }
    if (apolloWindowWasCreated) {
      throw new Error(`Fresh onboarding reset could not prepare renderer state: the Apollo window was created but did not navigate to #apollo after ${createAttempts} attempts.`);
    }
    throw new Error(`Fresh onboarding reset could not prepare renderer state: the Apollo window could not be created after ${createAttempts} attempts${lastCreateError ? ` (${lastCreateError.message || lastCreateError})` : ''}.`);
  }

  const script = `(() => {
    const markerKey = ${JSON.stringify(FRESH_ONBOARDING_RESET_MARKER_KEY)};
    const keys = ${JSON.stringify(FRESH_ONBOARDING_LOCAL_STORAGE_KEYS)};
    localStorage.setItem(markerKey, JSON.stringify({
      sessionId: ${JSON.stringify(onboardingSessionId || null)},
      startedAt: Date.now()
    }));
    keys.forEach((key) => localStorage.removeItem(key));
    Object.keys(localStorage).forEach((key) => {
      if (key.indexOf('orbit.tour.seen.') === 0) localStorage.removeItem(key);
    });
    return true;
  })()`;
  for (const candidate of windows) {
    await candidate.webContents.executeJavaScript(script, true);
  }
  return windows;
}

function _waitForRendererReady(channel, trigger, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ipcMain.removeListener(channel, onReady);
      if (err) reject(err); else resolve();
    };
    const onReady = () => finish();
    const timer = setTimeout(() => finish(new Error(`${channel} timed out after ${timeoutMs}ms`)), timeoutMs);
    ipcMain.once(channel, onReady);
    try { trigger(); } catch (err) { finish(err); }
  });
}

async function _finishFreshOnboardingRendererLifecycle({ openGuided = false } = {}) {
  let windows = _freshOnboardingDashboardWindows();
  const apolloRenderer = windows.find((candidate) => {
    try { return candidate.webContents.getURL().includes('#apollo'); } catch { return false; }
  });
  if (!apolloRenderer) throw new Error('Apollo renderer was not available for fresh onboarding reload');

  await _waitForRendererReady('apollo:renderer-ready', () => apolloRenderer.webContents.reload(), 45_000);
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    _dashboardApolloReady = false;
    await _waitForRendererReady('dashboard:apollo-ready', () => win.webContents.reload());
  }

  windows = _freshOnboardingDashboardWindows();
  const clearMarkerScript = `localStorage.removeItem(${JSON.stringify(FRESH_ONBOARDING_RESET_MARKER_KEY)}); true`;
  for (const candidate of windows) {
    await candidate.webContents.executeJavaScript(clearMarkerScript, true);
  }

  _sendShowFirstLaunchOverlay();
  _sendFirstLaunchReady();
  if (openGuided) {
    await waitForDashboardApolloReady();
    await openApolloForFirstLaunch();
  }
}

function _createFreshOnboardingPartialResetError(result, rendererError) {
  const sessionId = String(result?.onboardingSessionId || 'unknown');
  const error = new Error(
    `Fresh onboarding reset is partial: server onboarding state was reset for session ${sessionId}, but renderer storage could not be cleared. Retry Reset Onboarding after the dashboard loads, or restart Orbit. Renderer error: ${rendererError?.message || rendererError}`,
  );
  error.code = 'fresh_onboarding_reset_partial';
  error.onboardingSessionId = sessionId;
  return error;
}

async function _prepareFreshOnboardingLifecycle({
  source = 'reset-onboarding-flags',
  preserveFirstLaunchHandoff = false,
} = {}, lifecycleState = null) {
  const current = _readConfigForFirstLaunch();
  const port = getServerPort() || resolveOrbitPort({ configuredPort: current.config?.port || serverPort });
  await _preflightFreshOnboardingLifecycle(port);
  const response = await fetch(`http://127.0.0.1:${port}/api/onboarding/reset-full`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Orbit-Onboarding-Lifecycle': 'electron',
    },
    body: JSON.stringify({
      confirm: 'RESET_FRESH_GUIDED_ONBOARDING',
      source,
      preserveFirstLaunchHandoff,
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result?.ok !== true || !result?.onboardingSessionId) {
    throw new Error(result?.error || `Fresh onboarding server reset failed (${response.status})`);
  }
  if (lifecycleState) lifecycleState.onboardingSessionId = result.onboardingSessionId;
  try {
    await _primeFreshOnboardingRendererReset(result.onboardingSessionId);
  } catch (rendererError) {
    const partialError = _createFreshOnboardingPartialResetError(result, rendererError);
    orbitStartupLog(`[onboarding] ${partialError.message}`);
    _sendToDashboard('onboarding-reset-partial', {
      code: partialError.code,
      onboardingSessionId: partialError.onboardingSessionId,
      message: partialError.message,
    });
    throw partialError;
  }
  const refreshed = _readConfigForFirstLaunch().config || {};
  return {
    ...result,
    state: {
      firstLaunch: _isFreshInstall(refreshed, true) || _isOnboardingInProgress(refreshed),
      firstLaunchAttempted: refreshed.firstLaunchAttempted === true,
      firstLaunchCompleted: _isCompletedOnboarding(refreshed),
      configReadable: true,
    },
  };
}

function _runFreshOnboardingLifecycle(options = {}, { deferRendererReload = false } = {}) {
  if (_freshOnboardingLifecycle) {
    return deferRendererReload
      ? _freshOnboardingLifecycle.prepared
      : _freshOnboardingLifecycle.done;
  }

  let resolvePrepared;
  let rejectPrepared;
  const prepared = new Promise((resolve, reject) => {
    resolvePrepared = resolve;
    rejectPrepared = reject;
  });
  const lifecycleState = { onboardingSessionId: null };
  const done = (async () => {
    try {
      const result = await _prepareFreshOnboardingLifecycle(options, lifecycleState);
      resolvePrepared(result);
      if (deferRendererReload) await new Promise((resolve) => setTimeout(resolve, 0));
      await _finishFreshOnboardingRendererLifecycle(options);
      return result;
    } catch (err) {
      rejectPrepared(err);
      if (lifecycleState.onboardingSessionId) {
        await _preserveFreshOnboardingResetMarker(lifecycleState.onboardingSessionId);
        _surfaceFreshOnboardingLifecycleFailure(
          err,
          () => _retryFreshOnboardingRendererLifecycle(options, lifecycleState.onboardingSessionId),
        );
      } else {
        _surfaceFreshOnboardingPreflightFailure(err);
      }
      throw err;
    }
  })();
  _freshOnboardingLifecycle = { prepared, done };
  // deferRendererReload callers (notably IPC) can disappear before they observe
  // this promise. Mark it handled here so its rejection cannot reach Electron's
  // process-level unhandledRejection crash-report writer.
  prepared.catch((err) => orbitStartupLog(`[onboarding] fresh lifecycle preparation failed: ${err?.message || err}`));
  done.catch((err) => orbitStartupLog(`[onboarding] fresh lifecycle failed: ${err?.message || err}`))
    .finally(() => { _freshOnboardingLifecycle = null; });
  return deferRendererReload ? prepared : done;
}

ipcMain.handle('devtools:resetOnboarding', async () => {
  return _runFreshOnboardingLifecycle(
    { source: 'devtools-reset', openGuided: true },
    { deferRendererReload: true },
  );
});

// ── IPC: server management ───────────────────────────────────
async function _writeConfigAtomicPreserveKeys(cfgPath, config) {
  const tmpPath = `${cfgPath}.tmp.${process.pid}.${randomUUID()}`;
  await fsp.mkdir(dirname(cfgPath), { recursive: true });
  await fsp.writeFile(tmpPath, JSON.stringify(config, null, 2), 'utf8');
  await fsp.rename(tmpPath, cfgPath);
}

// #8637 — first-launch writes go through the canonical config transaction
// (src/config.js mutateConfig: read + write under the cross-process config
// lock, with no await in between). The earlier read-then-async-write lost
// updates: on a first-time sign-in the agent-detection write here, and the
// server's setup-checklist write, each landed on top of the skip-path
// completion and erased firstLaunchCompleted / onboardingPath, so the
// first-run setup panel never opened. Calls are also queued, so the fallback
// write below (used only when the transaction itself throws, e.g. an
// unreadable config) cannot interleave with another call.
let _firstLaunchConfigMutationTail = Promise.resolve();

function _mutateFirstLaunchConfig(mutator, cfgPath = configPath) {
  const run = _firstLaunchConfigMutationTail.then(async () => {
    if (resolve(cfgPath) === resolve(configPath)) {
      try {
        const { mutateConfig } = await import('../src/config.js');
        return mutateConfig((cfg) => {
          if (!Object.keys(cfg).length) Object.assign(cfg, { port: 4853, global_context_dir: globalContextDir, projects: {} });
          mutator(cfg);
        }).config;
      } catch (err) {
        orbitStartupLog(`[first-launch] config transaction failed; writing directly: ${err?.message || err}`);
      }
    }
    const current = _readConfigForFirstLaunch(cfgPath);
    const config = current.readable && current.config && typeof current.config === 'object'
      ? current.config
      : { port: 4853, global_context_dir: globalContextDir, projects: {} };
    mutator(config);
    await _writeConfigAtomicPreserveKeys(cfgPath, config);
    return config;
  });
  _firstLaunchConfigMutationTail = run.catch(() => {});
  return run;
}

async function _clearOnboardingOauthPending() {
  return _mutateFirstLaunchConfig((cfg) => { delete cfg.onboarding_oauth_pending; });
}

// #4983 — Keep this pinned deliberately. Bump only after validating the target
// release's Windows installer and hook formats with the supported CLI versions.
const DCG_ONBOARDING_VERSION = 'v0.6.5';
const DCG_INSTALLER_URL = 'https://raw.githubusercontent.com/Dicklesworthstone/destructive_command_guard/v0.6.5/install.ps1';
const DCG_SHELL_INSTALLER_URL = 'https://raw.githubusercontent.com/Dicklesworthstone/destructive_command_guard/v0.6.5/install.sh';

function _dcgExistingInstall(home = homedir(), agentIds = []) {
  const binary = join(home, '.local', 'bin', process.platform === 'win32' ? 'dcg.exe' : 'dcg');
  // The hook may be registered EITHER as a bare command that resolves through PATH
  // ("command": "dcg", which is what `dcg install` writes for Claude Code) or as an
  // absolute path ("/Users/me/.local/bin/dcg"). The previous pattern only accepted a
  // path -- it required the character before "dcg" to be a slash or the very start of
  // the file, and carried no /m flag, so a bare command was preceded by a quote and
  // never matched. Every bare-command install was therefore reported as "hook missing"
  // on a machine where protection was installed and actively blocking commands, and the
  // panel offered to "repair" a healthy setup. Accept a quote, whitespace or a comma as
  // an opening delimiter too, so both registration styles are recognised.
  const hasDcgHook = (files) => files.some((file) => {
    try { return /(?:^|[\\/"'\s,:])dcg(?:\.exe)?(?:["'\s,]|$)/i.test(readFileSync(file, 'utf8')); } catch { return false; }
  });
  // Allowlist comes from the shared catalog in src/agent-detection.js. It used to be
  // spelled out here, again in _runDcgOnboardingInstall, and a third time in the
  // detection module; the three drifted and Orbit stopped offering protection to
  // runners it had since gained (grok, opencode).
  const requestedAgents = [...new Set((agentIds || []).filter((id) => DCG_ONBOARDING_AGENT_IDS.includes(id)))];

  // Three states, not two. `false` is a hook dcg CAN write and has not;
  // `null` is "we cannot tell" -- either dcg 0.6.5 has no route for this agent
  // at all, or its hook location is not stable enough to inspect. Only `false`
  // is a missing hook, so an unsupported agent never masquerades as a broken one.
  const hooks = {};
  const unsupported = [];
  for (const id of requestedAgents) {
    if (!dcgConfigureRouteFor(id)) {
      hooks[id] = null;
      unsupported.push(id);
      continue;
    }
    const files = dcgHookFilesFor(id, home);
    hooks[id] = files.length ? hasDcgHook(files) : null;
  }
  const missingHooks = requestedAgents.filter((id) => hooks[id] === false);

  const binaryInstalled = existsSync(binary);
  let version = null;
  if (binaryInstalled) {
    try {
      const output = execFileSync(binary, ['--version'], { windowsHide: true, timeout: 5000, encoding: 'utf8' });
      version = String(output).match(/\b(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\b/)?.[1] || String(output).trim() || null;
    } catch { /* Health checks will surface an unusable binary separately. */ }
  }
  return {
    installed: binaryInstalled,
    binary,
    version,
    hooks,
    missingHooks,
    unsupportedAgents: unsupported,
    status: binaryInstalled ? (missingHooks.length ? 'hooks-missing' : 'working') : 'not-installed',
  };
}

// Per-agent outcome markers. The installer scripts print one line per agent they
// tried to configure; the parent reads them back rather than inferring everything
// from a single process exit code (see _dcgParseAgentMarkers).
const DCG_AGENT_MARKER = '##ORBIT-DCG-AGENT##';

function _dcgParseAgentMarkers(output) {
  const results = new Map();
  for (const line of String(output || '').split('\n')) {
    const idx = line.indexOf(DCG_AGENT_MARKER);
    if (idx === -1) continue;
    const [id, code] = line.slice(idx + DCG_AGENT_MARKER.length).trim().split(/\s+/);
    if (!id) continue;
    results.set(id, Number(code) === 0 ? 'configured' : 'failed');
  }
  return results;
}

// Fold the installer's per-agent markers together with what the filesystem
// actually shows into one verdict per requested agent.
//
// The rule this replaces collapsed every agent into the script's exit status,
// which was whatever the LAST command returned -- `dcg install --agy`. One
// optional agent's configure failing therefore reported "Protection was not set
// up" even when the binary installed and Claude Code was hooked. A partial
// install is a partial install; saying it failed is as wrong as saying it worked.
function _dcgResolveAgentOutcomes(agentIds, installation, markers) {
  return agentIds.map((id) => {
    const definition = onboardingAgentDefinition(id);
    const label = definition?.label || id;
    if (!dcgConfigureRouteFor(id)) {
      return {
        id,
        label,
        status: 'unsupported',
        detail: `dcg ${DCG_ONBOARDING_VERSION} has no way to hook ${label} on ${process.platform}.`,
      };
    }
    const hook = installation?.hooks?.[id];
    if (hook === true) return { id, label, status: 'configured', detail: `${label} is hooked.` };
    const marker = markers.get(id);
    if (hook === false) {
      return {
        id,
        label,
        status: 'failed',
        detail: marker === 'configured'
          ? `${label}'s configure step reported success but no dcg hook is registered.`
          : `${label} could not be configured.`,
      };
    }
    // hook === null: no inspectable location. Report what the configure step
    // said and do not upgrade it to a verified success.
    if (marker === 'configured') return { id, label, status: 'configured', detail: `${label}'s configure step succeeded; Orbit cannot verify the hook file directly.` };
    if (marker === 'failed') return { id, label, status: 'failed', detail: `${label} could not be configured.` };
    return { id, label, status: 'unverified', detail: `Orbit could not confirm whether ${label} is hooked.` };
  });
}

function _dcgOutcomeFromAgents(agentOutcomes, installation) {
  const protectable = agentOutcomes.filter((a) => a.status !== 'unsupported');
  const configured = protectable.filter((a) => a.status === 'configured');
  if (!installation?.installed) return 'failed';
  if (!protectable.length) return 'partial';
  if (configured.length === protectable.length) return 'success';
  if (configured.length === 0) return 'failed';
  return 'partial';
}

function _runDcgOnboardingInstall(agentIds) {
  return new Promise((resolve) => {
    const allowed = new Set((agentIds || []).filter((id) => DCG_ONBOARDING_AGENT_IDS.includes(id)));
    // No supported agent CLI on this machine is not a failed install and not a
    // skipped one -- there is nothing for dcg to hook into yet. Reporting it as
    // 'skipped' put a modal warning on the first-launch screen of every user who
    // had not installed an agent CLI, which reads as "something bad happened"
    // when in fact nothing was ever attempted. 'not-applicable' lets the
    // renderer carry the user through without an acknowledgement.
    if (!allowed.size) {
      return resolve({
        status: 'not-applicable',
        reason: 'No supported coding agent CLI is installed yet, so there is nothing for protection to hook into. Orbit will offer this again once you connect an agent.',
      });
    }
    const requested = [...allowed];
    const before = _dcgExistingInstall(homedir(), requested);
    if (before.status === 'working') {
      return resolve({
        status: 'already-installed',
        reason: `dcg${before.version ? ` ${before.version}` : ''} is installed and hooks are configured for detected agents.`,
        installation: before,
        agentResults: _dcgResolveAgentOutcomes(requested, before, new Map()),
      });
    }

    // Agents dcg can configure straight from its own CLI on this platform. Each
    // runs as its own command with its own marker so one failure is one agent's
    // failure, never the whole step's.
    const cliAgents = requested
      .map((id) => ({ id, route: dcgConfigureRouteFor(id) }))
      .filter((entry) => entry.route?.via === 'dcg-cli');

    const settle = (code, output) => {
      const installation = _dcgExistingInstall(homedir(), requested);
      const markers = _dcgParseAgentMarkers(output);
      const agentResults = _dcgResolveAgentOutcomes(requested, installation, markers);
      const status = installation.installed ? _dcgOutcomeFromAgents(agentResults, installation) : 'failed';
      const configured = agentResults.filter((a) => a.status === 'configured').map((a) => a.label);
      const reason = status === 'failed' && !installation.installed
        ? (String(output || '').slice(-6000).trim() || `dcg installer exited with code ${code ?? 'unknown'}.`)
        : configured.length
          ? `dcg ${DCG_ONBOARDING_VERSION} installed and configured for ${configured.join(', ')}.`
          : (String(output || '').slice(-6000).trim() || `dcg ${DCG_ONBOARDING_VERSION} installed, but no agent hook could be configured.`);
      // The installer's stdout/stderr previously reached the user's banner and NOWHERE
      // else, so a failing protection step left no trace in any log. Diagnosing one meant
      // reading a truncated banner over the user's shoulder. Log the outcome, the per-agent
      // results, and -- when anything did not come out configured -- the captured output,
      // so the next failure can be read instead of reproduced.
      try {
        orbitStartupLog('[onboarding] dcg install: exit=' + String(code)
          + ' status=' + status
          + ' installed=' + String(installation.installed)
          + ' version=' + String(installation.version || 'unknown')
          + ' agents=' + agentResults.map((a) => a.id + ':' + a.status).join(',')
          + ' markers=' + JSON.stringify(markers));
        if (status !== 'success') {
          orbitStartupLog('[onboarding] dcg install output (last 2000 chars): '
            + String(output || '').slice(-2000).replace(/\s+/g, ' ').trim());
        }
      } catch { /* logging must never fail the step */ }
      resolve({ status, reason, installation, agentResults });
    };

    if (process.platform === 'win32') {
    // EasyMode is retained for dcg's official PATH setup, but NoConfigure is
    // essential: EasyMode otherwise force-configures Cursor/Copilot/Hermes too.
    const configureLines = [];
    for (const id of requested) {
      const route = dcgConfigureRouteFor(id);
      if (!route) continue;  // reported as 'unsupported', not attempted
      const call = route.via === 'dcg-cli'
        ? `& $dcgExe install ${route.args.join(' ')}`.trim()
        : `${route.fn} -DcgPath $dcgExe | Out-Host`;
      // Never let one agent's configure abort the rest or the script: capture
      // its status into a marker line and carry on.
      configureLines.push(`try { ${call}; Write-Host '${DCG_AGENT_MARKER} ${id} 0' } catch { Write-Host '${DCG_AGENT_MARKER} ${id} 1' }`);
    }
    const configure = [
      `. $installer -EasyMode -Verify -Version '${DCG_ONBOARDING_VERSION}' -NoConfigure`,
      "$dcgExe = Join-Path $HOME '.local\\bin\\dcg.exe'",
      "if (-not (Test-Path -LiteralPath $dcgExe)) { throw 'dcg.exe was not installed' }",
      ...configureLines,
    ].filter(Boolean).join('; ');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$installer = [scriptblock]::Create((irm '${DCG_INSTALLER_URL}'))`,
      // Dot-source so the official installer's hook-merge helpers remain in scope.
      configure,
    ].join('; ');
    const { spawn } = require('../src/managed-child-process.cjs');
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ status: 'failed', reason: err?.message || 'Could not start the dcg installer.' });
    }
    let output = '';
    const add = (chunk) => { output = `${output}${chunk}`.slice(-6000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', (err) => resolve({ status: 'failed', reason: err?.message || 'dcg installer failed to start.' }));
    child.once('exit', (code) => settle(code, output));
      return;
    }

    if (process.platform !== 'darwin' && process.platform !== 'linux') {
      return resolve({ status: 'failed', reason: `dcg onboarding installation is not supported on ${process.platform}.` });
    }

    // Codex (and Gemini, and OpenCode) have no `dcg install` flag -- 0.6.5's
    // `install --help` offers only --grok and --agy -- so the ONLY thing that
    // ever writes ~/.codex/hooks.json is install.sh's own configure_codex pass.
    // That pass is unreachable once the pinned version is already on disk:
    // install.sh short-circuits with "dcg vX is already installed / Use --force
    // to reinstall" and exits 0 roughly 2500 lines ABOVE the agent-configuration
    // block. So every rerun on a machine that already had dcg reconfigured
    // nothing, _dcgExistingInstall kept reporting codex missing, and the step
    // could never succeed -- a permanent loop, which is exactly what was
    // observed. Passing --force when the binary is already present is what makes
    // the configure pass run at all. (It is also why POSIX does not pass
    // --no-configure the way Windows does: --no-configure would take Codex,
    // Gemini and OpenCode support away entirely rather than fix it.)
    const forceReconfigure = before.installed;
    const cliLines = cliAgents.map(({ id, route }) => {
      const args = ['install', ...route.args].join(' ');
      // `|| true` plus an explicit marker: one optional agent's configure must
      // not become the script's exit code. That is what made a failing
      // `dcg install --agy` -- plausible here, since this machine's antigravity
      // entry resolves to the bare name "agy" -- report the whole step as
      // "Protection was not set up".
      return `if "$dcg_bin" ${args}; then echo "${DCG_AGENT_MARKER} ${id} 0"; else echo "${DCG_AGENT_MARKER} ${id} $?"; fi`;
    });

    const script = [
      'set -o pipefail',
      `curl -fsSL '${DCG_SHELL_INSTALLER_URL}' | bash -s -- --easy-mode --verify --version '${DCG_ONBOARDING_VERSION}'${forceReconfigure ? ' --force' : ''}`,
      'install_status=$?',
      'dcg_bin="$HOME/.local/bin/dcg"',
      // The installed binary is authoritative, not the pipeline status. When the
      // installer script finishes reading early, curl cannot write the remainder
      // and exits 56 ("Failure writing output to destination"); `set -o pipefail`
      // then promotes that to the pipeline status even though bash succeeded and
      // dcg is present and correct. Reporting "protection was not set up" while
      // naming the path the working binary sits at is worse than useless, so
      // verify the binary before trusting the exit code.
      'if [ -x "$dcg_bin" ] && "$dcg_bin" --version >/dev/null 2>&1; then',
      '  install_status=0',
      'fi',
      'if [ "$install_status" -ne 0 ] || [ ! -x "$dcg_bin" ]; then',
      '  echo "dcg installer failed or did not install an executable at $dcg_bin" >&2',
      '  if [ "$install_status" -ne 0 ]; then exit "$install_status"; fi',
      '  exit 1',
      'fi',
      ...cliLines,
      // The script's own exit status now means only "the binary is installed".
      // Per-agent outcomes travel in the markers above.
      'exit 0',
    ].filter(Boolean).join('\n');
    const { spawn } = require('../src/managed-child-process.cjs');
    let child;
    try {
      child = spawn('/bin/bash', ['-c', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ status: 'failed', reason: err?.message || 'Could not start the dcg installer.' });
    }
    let output = '';
    const add = (chunk) => { output += chunk; };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', (err) => resolve({ status: 'failed', reason: err?.message || 'dcg installer failed to start.' }));
    child.once('exit', (code) => settle(code, output));
  });
}

async function _persistDcgInstallState(result) {
  if (!result || typeof result !== 'object') return result;
  try {
    await _mutateFirstLaunchConfig((cfg) => {
      if (!cfg.onboarding || typeof cfg.onboarding !== 'object') cfg.onboarding = {};
      cfg.onboarding.dcg = {
        version: DCG_ONBOARDING_VERSION,
        ...result,
        updatedAt: new Date().toISOString(),
      };
    });
  } catch (err) {
    orbitStartupLog(`[onboarding] dcg result persistence failed: ${err?.message}`);
  }
  _sendToDashboard('onboarding:dcg-result', result);
  return result;
}

// Replaces the independent onboarding/Settings install calls with one process-
// wide transaction. Dashboard readiness, Memtrace startup, and a user retry can
// arrive together; only one installer may merge agent settings at a time.
let _dcgReconcilePromise = null;

function _reconcilePendingDcgForDetectedAgents({
  detectedAgents,
  requested,
  source = 'agent-detection',
} = {}) {
  if (_dcgReconcilePromise) return _dcgReconcilePromise;
  _dcgReconcilePromise = (async () => {
    const agents = Array.isArray(detectedAgents)
      ? detectedAgents
      : (detectInstalledCodingAgents().agents || []);
    const { config } = _readConfigForFirstLaunch();
    const result = await reconcilePendingDcgInstall({
      config: config || {},
      detectedAgents: agents,
      requested,
      source,
      inspectInstallation: (agentIds) => _dcgExistingInstall(homedir(), agentIds),
      install: (agentIds) => _runDcgOnboardingInstall(agentIds),
    });
    if (!result) return null;
    await _persistDcgInstallState(result);
    orbitStartupLog(`[onboarding] dcg reconcile: source=${source} status=${result.status} pending=${String(result.pending)} agents=${agents.map((agent) => agent?.id).filter(Boolean).join(',') || 'none'}`);
    return result;
  })().finally(() => {
    _dcgReconcilePromise = null;
  });
  return _dcgReconcilePromise;
}

// #8596 — detectInstalledCodingAgents() resolves each agent CLI synchronously and
// held the main process ~10 s per Memtrace start retry. Run it in a worker and
// reuse the answer for ten minutes; other callers keep their own fresh detection.
// Declared at program scope: _detectAndPersistCodingAgents below runs outside the
// app-setup `else` block, where a block-scoped const was out of reach.
const _detectCodingAgentsOffThread = createCachedAsync(
  () => runOffThread(new URL('../src/agent-detection.js', import.meta.url).href, 'detectInstalledCodingAgents'),
  { ttlMs: 10 * 60_000 },
);

async function _detectAndPersistCodingAgents({ skip = false } = {}) {
  const { config: configBeforeDetection } = _readConfigForFirstLaunch();
  const dcgIntentBeforeDetection = resolveDcgInstallIntent(configBeforeDetection || {});
  const detection = skip ? {
    agents: [],
    foundNames: [],
    found: false,
    pending: false,
    message: '',
  } : await _detectCodingAgentsOffThread();

  const pending = skip ? false : detection.pending === true;
  try {
    await _mutateFirstLaunchConfig((cfg) => {
      if (!cfg.onboarding || typeof cfg.onboarding !== 'object') cfg.onboarding = {};
      cfg.onboarding.agentSetupPending = pending;
      cfg.onboarding.detectedAgents = detection.agents || [];
      cfg.onboarding.detectedAgentNames = detection.foundNames || [];

      // Auto-seed default model tiers only when modelTiers is completely empty.
      // Never overwrite an existing user configuration.
      const isTiersEmpty = !cfg.modelTiers || Object.keys(cfg.modelTiers).length === 0;
      if (isTiersEmpty && !skip) {
        const agentIds = new Set((detection.agents || []).map((a) => a.id));
        if (agentIds.has('claude')) {
          cfg.modelTiers = {
            low: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
            medium: { provider: 'anthropic', model: 'claude-opus-4-7' },
            high: { provider: 'anthropic', model: 'claude-opus-4-7' },
          };
          orbitStartupLog('[onboarding] auto-configured model tiers: Claude Code detected → anthropic defaults');
        } else if (agentIds.has('codex')) {
          cfg.modelTiers = {
            low: { provider: 'openai', model: 'gpt-5.4-mini' },
            medium: { provider: 'openai', model: 'gpt-5.4-mini' },
            high: { provider: 'openai', model: 'gpt-5.4-mini' },
          };
          orbitStartupLog('[onboarding] auto-configured model tiers: Codex detected → openai defaults');
        } else if (agentIds.has('antigravity')) {
          cfg.modelTiers = {
            low: { provider: 'google', model: 'gemini-3.8-flash' },
            medium: { provider: 'google', model: 'gemini-3.8-flash' },
            high: { provider: 'google', model: 'gemini-3.8-flash' },
          };
          orbitStartupLog('[onboarding] auto-configured model tiers: AGY detected → google defaults');
        }
      }
    });
  } catch (err) {
    orbitStartupLog(`[onboarding] agent detection config write failed: ${err?.message}`);
  }

  // A zero-agent onboarding pass leaves the default-selected protection step
  // pending. The next successful detection is the connection event that owns
  // installing it, including for legacy installs that only persisted
  // onboarding.agentSetupPending before the dcg state record existed.
  let dcg = null;
  if (dcgIntentBeforeDetection.requested) {
    dcg = await _reconcilePendingDcgForDetectedAgents({
      detectedAgents: detection.agents || [],
      requested: true,
      source: skip ? 'agent-setup-skipped' : 'agent-detection',
    });
  }

  const payload = {
    ok: true,
    skipped: skip,
    found: detection.found === true,
    pending,
    foundAgents: detection.agents || [],
    foundNames: detection.foundNames || [],
    message: detection.message || '',
    dcg,
    configReadable: true,
    onboarding: {
      agentSetupPending: pending,
      detectedAgents: detection.agents || [],
      detectedAgentNames: detection.foundNames || [],
    },
  };

  _sendToDashboard('onboarding:agent-detection', payload);
  return payload;
}

ipcMain.handle('first-launch:get-state', () => _getFirstLaunchState());

ipcMain.handle('reset-onboarding-flags', async (_event, options = {}) => {
  return _runFreshOnboardingLifecycle({
    source: String(options?.source || 'reset-onboarding-flags'),
    openGuided: options?.openGuided === true,
    preserveFirstLaunchHandoff: options?.preserveFirstLaunchHandoff === true,
  }, { deferRendererReload: true });
});

// Fix 1 (#4074) — detect stale onboarding_oauth_pending from a prior abandoned flow
ipcMain.handle('first-launch:clear-stale-oauth', async () => {
  try {
    const { config, readable } = _readConfigForFirstLaunch();
    if (!readable || config?.onboarding_oauth_pending !== true) return { stale: false };
    // If an OAuth is actively pending in this process instance it is not stale
    if (_pendingOAuthCancel !== null) return { stale: false };
    await _clearOnboardingOauthPending();
    // Best-effort abort of any dangling server-side session — ignore errors
    const port = resolveOrbitPort({ configuredPort: config.port });
    fetch(`${canonicalLocalOrigin(port)}/api/auth/abort`, { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => {});
    return { stale: true };
  } catch (err) {
    orbitStartupLog(`[onboarding] clear-stale-oauth error: ${err?.message}`);
    return { stale: false };
  }
});

// Fix 2 (#4074) — abort active OAuth flow (triggered by escape hatch)
ipcMain.handle('first-launch:abort-oauth', async () => {
  try {
    if (_pendingOAuthCancel) {
      _pendingOAuthCancel();
      _pendingOAuthCancel = null;
    }
    try { await _clearOnboardingOauthPending(); } catch { /* non-fatal */ }
    return { ok: true };
  } catch (err) {
    orbitStartupLog(`[onboarding] abort-oauth error: ${err?.message}`);
    // Client must still proceed with local reset even if this fails
    return { ok: false, error: err?.message };
  }
});

ipcMain.on('resume-banner-dismissed', async () => {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    config.resumeBannerDismissCount = (config.resumeBannerDismissCount || 0) + 1;
    if (config.resumeBannerDismissCount >= 2) {
      config.resumeBannerSuppressed = true;
    }
    saveConfig(config);
  } catch (err) {
    orbitStartupLog(`[onboarding] resume banner dismissal failed: ${err?.message}`);
  }
});

ipcMain.on('onboarding:open-quickstart', () => {
  const quickStartPath = app.isPackaged
    ? join(process.resourcesPath, 'docs', 'orbit-quick-start.md')
    : join(app.getAppPath(), 'resources', 'docs', 'orbit-quick-start.md');
  shell.openPath(quickStartPath).catch((err) => {
    orbitStartupLog(`[onboarding] quick-start open failed: ${err?.message}`);
  });
});

async function _markReturningFirstLaunchComplete({ firstLaunchPath = 'returning' } = {}) {
  return _mutateFirstLaunchConfig((cfg) => {
    cfg.firstLaunchAttempted = true;
    cfg.firstLaunchCompleted = true;
    cfg.firstLaunchPath = firstLaunchPath;
    // No Apollo reveal follows a skip-path completion; never leave a focus
    // handoff armed for a later launch.
    cfg.firstLaunchHandoffPending = false;
    cfg.settings = cfg.settings && typeof cfg.settings === 'object' ? cfg.settings : {};
    cfg.settings.onboardingComplete = true;
    cfg.settings.onboardingPath = 'skipped';
    cfg.settings.onboardingMilestones = cfg.settings.onboardingMilestones && typeof cfg.settings.onboardingMilestones === 'object'
      ? cfg.settings.onboardingMilestones
      : {};
    cfg.settings.onboardingMilestones.completedOnboarding = true;
    if (cfg.settings.apolloGuidedOnboarding && typeof cfg.settings.apolloGuidedOnboarding === 'object') {
      cfg.settings.apolloGuidedOnboarding.currentStep = 'complete';
      cfg.settings.apolloGuidedOnboarding.completedOnboarding = true;
    }
  });
}

async function _installReturningQubic(config) {
  // Reuse the active install-qubic route, which owns the same registration logic
  // used by the narrated qubic_create step. It is idempotent and does not use the
  // retired guided silent-install fallback.
  const port = resolveOrbitPort({ configuredPort: config?.port });
  const response = await fetch(`${canonicalLocalOrigin(port)}/api/onboarding/install-qubic`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hiddenUntilBuilt: false }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Qubic install failed (${response.status})`);
  const result = await response.json();
  if (!result?.success) throw new Error(result?.reason || 'Qubic install failed');
  return result;
}

async function _completeReturningFirstLaunch() {
  const config = await _markReturningFirstLaunchComplete();
  try {
    await _installReturningQubic(config);
  } catch (err) {
    // Completion remains durable even if the local server is still starting; the
    // failure is visible in startup logs instead of blocking returning users.
    orbitStartupLog(`[onboarding] returning Qubic preinstall failed: ${err?.message}`);
  }
  return config;
}

// First-time sign-in without the guided onboarding: same durable skip-path
// completion as a returning user, but no Qubic demo project is installed — a
// new user starts with an empty project list, not an onboarding artifact.
async function _completeFirstTimeFirstLaunchWithoutGuide() {
  return _markReturningFirstLaunchComplete({ firstLaunchPath: 'first_time' });
}

ipcMain.handle('first-launch:returning-complete', async (_event, options = {}) => {
  const config = options?.firstTime === true && !FIRST_LAUNCH_GUIDED_ONBOARDING
    ? await _completeFirstTimeFirstLaunchWithoutGuide()
    : await _completeReturningFirstLaunch();
  return {
    ok: true,
    guidedOnboarding: false,
    state: {
      firstLaunch: _isFreshInstall(config, true) || _isOnboardingInProgress(config),
      firstLaunchAttempted: config.firstLaunchAttempted === true,
      firstLaunchCompleted: _isCompletedOnboarding(config),
      configReadable: true,
    },
  };
});

ipcMain.handle('first-launch:choose-path', async (_event, path, options = {}) => {
  const provider = options?.provider === 'github' ? 'github' : 'google';
  const termsVersion = options?.termsVersion === ORBIT_TOS_VERSION ? ORBIT_TOS_VERSION : null;
  // Replayed onboarding can reuse a validated account. Fresh local setup needs none.
  const _bypassSignIn = !options?.provider && _savedJwtPresentForOnboarding === true;
  const localSetup = path === 'local' && !_bypassSignIn;
  if (localSetup && !termsVersion) return { ok: false, error: 'Accept the Terms to continue.' };
  let mode = localSetup ? 'first_time' : 'returning';
  if (!_bypassSignIn && !localSetup) {
    try { await _mutateFirstLaunchConfig((cfg) => { cfg.onboarding_oauth_pending = true; }); } catch { /* non-fatal */ }
    let oauthResult;
    try {
      oauthResult = await startOAuth({ firstLaunch: true, provider, termsVersion });
    } finally {
      try { await _clearOnboardingOauthPending(); } catch { /* non-fatal */ }
    }
    if (!oauthResult?.ok) {
      return oauthResult || { ok: false, error: 'Sign-in failed. Please try again.' };
    }
    mode = oauthResult?.path === 'first_time' ? 'first_time' : 'returning';
  }
  const isFirstTime = mode === 'first_time';
  if (isFirstTime) {
    setTimeout(() => {
      void _detectAndPersistCodingAgents({ skip: false }).catch((err) => {
        orbitStartupLog(`[onboarding] agent detection failed: ${err?.message}`);
      });
    }, 0);
  }
  const guidedOnboarding = !localSetup && isFirstTime && FIRST_LAUNCH_GUIDED_ONBOARDING;
  const config = mode === 'returning'
    ? await _completeReturningFirstLaunch()
    : !guidedOnboarding
      ? await _completeFirstTimeFirstLaunchWithoutGuide()
      : await _mutateFirstLaunchConfig((cfg) => {
        cfg.firstLaunchAttempted = true;
        cfg.firstLaunchCompleted = false;
        cfg.firstLaunchPath = mode;
        // Consumed by Apollo at reveal time. This is deliberately persisted so
        // delayed IPC cannot focus a later/background launch.
        cfg.firstLaunchHandoffPending = true;
      });
  _signInComplete = true;
  // First-time users see a renderer-side reveal state and open Apollo only
  // after pressing Open Orbit. Returning users are routed by the renderer so
  // the guide can open without briefly surfacing Apollo onboarding.
  if (!isFirstTime) _maybeShowResumeBanner();
  return {
    ok: true,
    path: mode,
    isFirstTime,
    guidedOnboarding,
    state: {
      firstLaunch: _isFreshInstall(config, true) || _isOnboardingInProgress(config),
      firstLaunchAttempted: config.firstLaunchAttempted === true,
      firstLaunchCompleted: _isCompletedOnboarding(config),
      agentSetupPending: config?.onboarding?.agentSetupPending === true,
      configReadable: true,
    },
  };
});

ipcMain.handle('onboarding:detect-coding-agents', async (_event, options = {}) => {
  try {
    return await _detectAndPersistCodingAgents({ skip: options?.skip === true });
  } catch (err) {
    orbitStartupLog(`[onboarding] detect-coding-agents IPC failed: ${err?.message}`);
    return { ok: false, error: err?.message || 'Agent detection failed.' };
  }
});

ipcMain.handle('onboarding:install-dcg', async (_event, options = {}) => {
  // Settings uses this same onboarding endpoint for both its current status and
  // repair action, so first-launch and post-onboarding installs cannot drift.
  const detectedAgents = detectInstalledCodingAgents().agents || [];
  const agentIds = detectedAgents.map((agent) => agent?.id);
  if (options?.statusOnly === true) {
    const { config } = _readConfigForFirstLaunch();
    const intent = resolveDcgInstallIntent(config || {});
    if (intent.requested && intent.pending && detectedAgents.length > 0) {
      return _reconcilePendingDcgForDetectedAgents({
        detectedAgents,
        source: 'settings-status-refresh',
      });
    }
    return {
      status: 'status',
      agents: detectedAgents,
      installation: _dcgExistingInstall(homedir(), agentIds),
      requested: intent.requested,
      pending: intent.pending,
      intentSource: intent.source,
    };
  }
  if (options?.enabled !== true) {
    return _persistDcgInstallState({
      status: 'skipped',
      reason: 'Protection was not selected.',
      requested: false,
      pending: false,
      intentSource: 'explicit-opt-out',
      reconcileSource: 'user-choice',
      attempted: false,
      agents: detectedAgents,
      installation: _dcgExistingInstall(homedir(), agentIds),
    });
  }
  return _reconcilePendingDcgForDetectedAgents({
    detectedAgents,
    requested: true,
    source: options?.source || 'user-request',
  });
});

// ════════════════════════════════════════════════════════════════
// Onboarding Phase 1b (#2361) — OAuth success routing + Apollo auto-open
// ════════════════════════════════════════════════════════════════

// Guarded send to the dashboard renderer.
function _sendToDashboard(channel, payload) {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  } catch (err) {
    orbitStartupLog(`[onboarding] _sendToDashboard(${channel}) error: ${err?.message}`);
  }
}

// The dashboard renderer emits `dashboard:apollo-ready` on window load, once
// its IPC bridges are bound. waitForDashboardApolloReady() waits on this so
// Apollo is never opened before the dashboard can react to it.
let _dashboardApolloReady = false;
let _resumeBannerChecked = false;
ipcMain.on('dashboard:apollo-ready', () => {
  _dashboardApolloReady = true;
  // This is the first stable post-boot point shared by completed and interrupted
  // onboarding. Re-detect agents here so a CLI installed after Orbit's original
  // onboarding pass repairs protection without requiring a clean reinstall.
  void _reconcilePendingDcgForDetectedAgents({ source: 'dashboard-ready' }).catch((err) => {
    orbitStartupLog(`[onboarding] deferred dcg reconcile failed: ${err?.message}`);
  });
  // First signal of the run — on a normal (non-first-launch) startup this is
  // where the resume banner is evaluated. A genuine first launch has
  // firstLaunchAttempted:false, so this no-ops there.
  if (!_resumeBannerChecked) {
    _resumeBannerChecked = true;
    _maybeShowResumeBanner();
  }
});

function waitForDashboardApolloReady() {
  if (_dashboardApolloReady) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => ipcMain.once('dashboard:apollo-ready', resolve)),
    new Promise((resolve) => setTimeout(resolve, 5000)), // 5s safety fallback
  ]);
}

// Sends `show-resume-banner` when a previous first-time onboarding attempt was
// started but never completed. Phase 1c (#2362) owns banner dismissal and is
// the only thing that ever sets resumeBannerSuppressed — never set here.
function _maybeShowResumeBanner() {
  let config;
  try {
    config = _readConfigForFirstLaunch().config || {};
  } catch {
    return;
  }
  if (
    config.firstLaunchAttempted === true &&
    config.firstLaunchCompleted !== true &&
    config.resumeBannerSuppressed !== true
  ) {
    _sendToDashboard('show-resume-banner');
  }
}

// Open Apollo for a first-time user with a 10s fallback. If Apollo's renderer
// never signals readiness (or the open throws), the dashboard is told to show
// the onboarding fallback panel so the user is never left stranded.
async function openApolloForFirstLaunch() {
  let apolloReadyReceived = false;

  const fallbackTimer = setTimeout(() => {
    if (!apolloReadyReceived) {
      orbitStartupLog('[onboarding] Apollo renderer ready not received — showing fallback');
      _sendToDashboard('show-onboarding-fallback');
    }
  }, 45_000);

  const markApolloReady = () => {
    if (apolloReadyReceived) return;
    apolloReadyReceived = true;
    clearTimeout(fallbackTimer);
    orbitStartupLog('[onboarding] Apollo ready for first launch');
  };
  ipcMain.once('apollo:renderer-ready', markApolloReady);

  try {
    openApolloWindow(win, { onboarding: true });
    // The persistent Apollo window is created hidden at startup, so its
    // renderer usually signalled readiness long ago — apollo:renderer-ready
    // will NOT fire again. Resolve immediately in that case so the fallback
    // does not fire on a perfectly healthy open.
    if (isApolloRendererReady()) {
      ipcMain.removeListener('apollo:renderer-ready', markApolloReady);
      markApolloReady();
    }
  } catch (err) {
    ipcMain.removeListener('apollo:renderer-ready', markApolloReady);
    clearTimeout(fallbackTimer);
    orbitStartupLog(`[onboarding] Apollo failed to open: ${err?.message}`);
    _sendToDashboard('show-onboarding-fallback');
  }
}

// Runs after a successful Sivants OAuth from the first-launch overlay.
async function _onFirstLaunchOAuthSuccess({ isFirstTime }) {
  // 1. Dismiss the loading overlay.
  _sendToDashboard('dismiss-first-launch-overlay');

  if (isFirstTime) {
    // The first guided reveal owns the same reset/reload lifecycle as every
    // explicit reset. Preserve the one-shot focus handoff written after OAuth.
    await _runFreshOnboardingLifecycle({
      source: 'first-launch-oauth-success',
      openGuided: true,
      preserveFirstLaunchHandoff: true,
    });
  } else {
    // Returning user — the multi-node relay was already (re)started inside
    // _handleOAuthToken() during startOAuth(). Surface the resume banner if a
    // prior first-time attempt was started but never finished.
    _maybeShowResumeBanner();
  }
}

ipcMain.on('first-launch-open-orbit', () => {
  _runFreshOnboardingLifecycle({
    source: 'first-launch-open-orbit',
    openGuided: true,
    preserveFirstLaunchHandoff: true,
  }).catch((err) => {
    orbitStartupLog(`[onboarding] Open Orbit failed: ${err?.message}`);
    _sendToDashboard('show-onboarding-fallback');
  });
});

function sanitizeDiaryPdfSegment(value, fallback) {
  const cleaned = String(value || '')
    .trim()
    .replace(/\.pdf$/i, '')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function buildDiaryPdfDefaultName({ slug, diaryFileBase }) {
  const project = sanitizeDiaryPdfSegment(slug, 'project');
  const run = sanitizeDiaryPdfSegment(diaryFileBase, 'run-diary');
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `${project}-${run}-${stamp}.pdf`;
}

async function waitForDiaryPdfReady(webContents, timeoutMs = 20000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const state = await webContents.executeJavaScript(`
      (() => {
        if (window.__orbitDiaryPdfReady === true || document.body?.dataset?.orbitDiaryPdfReady === '1') return 'ready';
        if (window.__orbitDiaryPdfReady === 'error' || document.body?.dataset?.orbitDiaryPdfReady === 'error') return 'error';
        return 'pending';
      })()
    `, true).catch(() => 'pending');
    if (state === 'ready') return;
    if (state === 'error') throw new Error('Diary export page failed to render.');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Diary export timed out before the PDF was ready.');
}

ipcMain.handle('diary:export-pdf', async (event, payload = {}) => {
  const slug = typeof payload?.slug === 'string' ? payload.slug.trim() : '';
  if (!slug) throw new Error('Project slug is required for diary export.');

  const selectedFile = typeof payload?.selectedFile === 'string' && payload.selectedFile.trim()
    ? payload.selectedFile.trim()
    : '';
  const diaryFileBase = typeof payload?.diaryFileBase === 'string' && payload.diaryFileBase.trim()
    ? payload.diaryFileBase.trim()
    : 'run-diary';
  const ownerWindow = BrowserWindow.fromWebContents(event.sender) || (win && !win.isDestroyed() ? win : null);
  const defaultPath = join(app.getPath('downloads'), buildDiaryPdfDefaultName({ slug, diaryFileBase }));
  const saveResult = await dialog.showSaveDialog(ownerWindow, {
    title: 'Export run diary as PDF',
    defaultPath,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (saveResult.canceled || !saveResult.filePath) return { canceled: true };

  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const exportParams = new URLSearchParams({ _t: String(Date.now()) });
  if (selectedFile) exportParams.set('file', selectedFile);
  const exportUrl = `${canonicalLocalOrigin(port)}/projects/${encodeURIComponent(slug)}/diary/export?${exportParams.toString()}`;
  const exportWindow = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    backgroundColor: '#ffffff',
    parent: ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow : undefined,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  try {
    await exportWindow.loadURL(exportUrl);
    await waitForDiaryPdfReady(exportWindow.webContents);
    const pdfBuffer = await exportWindow.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      pageSize: 'Letter',
    });
    await fsp.writeFile(saveResult.filePath, pdfBuffer);
    return { canceled: false, filePath: saveResult.filePath };
  } finally {
    if (!exportWindow.isDestroyed()) exportWindow.destroy();
  }
});

ipcMain.handle('workspace:request', createWorkspaceRequestHandler({
  getWindow: () => win,
  getPort: () => getServerPort() || resolveOrbitPort({ configuredPort: serverPort }),
  readOwnership: readCanonicalNodeOwnership,
  readSecret: () => getSecret('oauth-jwt-secret'),
}));
ipcMain.handle('server:getState', () => getServerState());
ipcMain.handle('server:failure-details', () => getServerFailureDetails());
ipcMain.handle('startup:copy-diagnostics', async () => {
  const diagnostics = formatStartupDiagnostics(await getServerFailureDetails());
  clipboard.writeText(diagnostics);
  return { ok: true, diagnostics };
});
ipcMain.handle('server:start', async () => { await startServer(); });
ipcMain.handle('server:stop', () => stopServer());
ipcMain.handle('server:restart', () => restartServer());
// Alias for the Server Sandbox promote flow (#1783). Same handler — we
// expose a sandbox-named channel so the renderer's promote flow doesn't
// reach across the legacy `server:` namespace.
ipcMain.handle('orbit:restart-server', () => restartServer());

// ── IPC: capture current window as PNG (for feedback screenshots) ──
ipcMain.handle('capture-page', async () => {
  try {
    if (!win || win.isDestroyed()) return null;
    const image = await win.webContents.capturePage();
    return 'data:image/png;base64,' + image.toPNG().toString('base64');
  } catch (err) {
    console.error('[capture-page] Failed:', err);
    return null;
  }
});

// ── IPC: screen capture ───────────────────────────────────────
ipcMain.handle('git-status-check', async (_event, { projectSlug } = {}) => {
  try {
    const { loadConfig } = await import('../src/config.js');
    const { summarizeGitStatus } = await import('../src/git-status-summary.js');
    const config = loadConfig();
    const projectPath = config?.projects?.[projectSlug]?.path;
    if (!projectSlug || !projectPath) {
      return { ok: false, status: 'invalid_repo', error: 'Git not found/invalid repo' };
    }

    const { spawnSync } = require('../src/managed-child-process.cjs');
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const runGit = (args) => spawnSync('git', args, {
      cwd: projectPath,
      encoding: 'utf8',
      timeout: 5000,
      env: gitEnv,
      windowsHide: process.platform === 'win32',
    });
    const status = await summarizeGitStatus(runGit, projectPath, { includeAheadBehind: false });
    if (!status.isRepo) {
      return { ok: false, status: 'invalid_repo', error: 'Git not found/invalid repo' };
    }
    const changedEntries = Array.isArray(status.entries) && status.entries.length
      ? status.entries
      : [
          ...status.staged.map(entry => ({ ...entry, kind: 'staged' })),
          ...status.modified.map(entry => ({ ...entry, kind: 'modified' })),
          ...status.untracked.map(entry => ({ ...entry, kind: 'untracked' })),
          ...status.conflicts.map(entry => ({ ...entry, kind: 'conflict' })),
        ];
    const dirtyFiles = changedEntries.map(entry => entry.file);
    const dirtyCount = changedEntries.length;
    if (status.detachedHead) {
      return {
        ok: false,
        status: 'detached_head',
        branch: status.branch || 'HEAD',
        error: 'Detached HEAD state',
        dirtyCount,
        dirtyFiles,
        changedFiles: changedEntries,
        stagedCount: status.stagedCount ?? status.staged.length,
        modifiedCount: status.modifiedCount ?? status.modified.length,
        untrackedCount: status.untrackedCount ?? status.untracked.length,
        conflictCount: status.conflictCount ?? status.conflicts.length,
      };
    }
    if (status.conflictStatus === 'conflict') {
      return {
        ok: false,
        status: 'conflict',
        branch: status.branch || 'HEAD',
        error: 'Merge conflicts present',
        dirtyCount,
        dirtyFiles,
        changedFiles: changedEntries,
        stagedCount: status.stagedCount ?? status.staged.length,
        modifiedCount: status.modifiedCount ?? status.modified.length,
        untrackedCount: status.untrackedCount ?? status.untracked.length,
        conflictCount: status.conflictCount ?? status.conflicts.length,
      };
    }

    if (dirtyCount > 0) {
      return {
        ok: false,
        status: 'dirty',
        branch: status.branch || 'HEAD',
        dirtyCount,
        dirtyFiles,
        changedFiles: changedEntries,
        stagedCount: status.stagedCount ?? status.staged.length,
        modifiedCount: status.modifiedCount ?? status.modified.length,
        untrackedCount: status.untrackedCount ?? status.untracked.length,
        conflictCount: status.conflictCount ?? status.conflicts.length,
        error: 'Repository has tracked changes',
      };
    }

    return {
      ok: true,
      clean: true,
      status: 'clean',
      branch: status.branch || 'HEAD',
      dirtyCount: 0,
      dirtyFiles: [],
      changedFiles: [],
      stagedCount: status.stagedCount ?? status.staged.length,
      modifiedCount: status.modifiedCount ?? status.modified.length,
      untrackedCount: status.untrackedCount ?? status.untracked.length,
      conflictCount: status.conflictCount ?? status.conflicts.length,
    };
  } catch (err) {
    const message = err?.message || 'Git check failed';
    if (String(message).toLowerCase().includes('enoent')) {
      return { ok: false, status: 'invalid_repo', error: 'Git not found/invalid repo' };
    }
    if (String(message).toLowerCase().includes('timed out')) {
      return { ok: false, status: 'timeout', error: 'Check timed out after 5s' };
    }
    return { ok: false, status: 'error', error: message };
  }
});

ipcMain.handle('capture-screen-sources', async () => {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
    });
    return sources.map(s => ({
      id:        s.id,
      name:      s.name,
      thumbnail: s.thumbnail.toDataURL(),
    }));
  } catch (err) {
    console.error('[Orbit] Screen capture sources error:', err);
    return [];
  }
});

ipcMain.handle('capture-source', async (_event, sourceId) => {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 1920, height: 1080 },
    });
    const source = sources.find(s => s.id === sourceId);
    if (!source) return null;
    return source.thumbnail.toDataURL();
  } catch (err) {
    console.error('[Orbit] Screen capture error:', err);
    return null;
  }
});

// ── Snip overlay system ──────────────────────────────────────
let _snipOverlay = null;

async function startSnipCapture() {
  if (_snipOverlay && !_snipOverlay.isDestroyed()) {
    _snipOverlay.focus();
    return; // already active
  }

  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const { x, y, width, height } = display.bounds;

  _snipOverlay = new BrowserWindow({
    x, y, width, height,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    hasShadow: false,
    webPreferences: {
      preload: join(__dirname, 'snip-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  _snipOverlay.setAlwaysOnTop(true, 'screen-saver');
  await _snipOverlay.loadFile(join(__dirname, 'snip-overlay.html'));
  _snipOverlay.show();
  _snipOverlay.focus();
}

function destroySnipOverlay() {
  if (_snipOverlay && !_snipOverlay.isDestroyed()) {
    _snipOverlay.removeAllListeners();
    _snipOverlay.destroy();
  }
  _snipOverlay = null;
}

ipcMain.on('snip:cancel', () => {
  destroySnipOverlay();
});

ipcMain.on('snip:capture', async (_event, bounds) => {
  if (!_snipOverlay || _snipOverlay.isDestroyed()) return;
  const overlayWin = _snipOverlay;

  // Get display info before hiding
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const scaleFactor = display.scaleFactor || 1;

  // Hide overlay BEFORE capturing to avoid capturing the tint
  overlayWin.hide();

  // Wait for hide to complete
  await new Promise(resolve => setTimeout(resolve, 150));

  try {
    // Capture the screen
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(display.bounds.width * scaleFactor),
        height: Math.round(display.bounds.height * scaleFactor),
      },
    });

    // Find the source matching this display
    const source = sources.find(s => {
      // desktopCapturer source display_id matches display.id on some platforms
      if (s.display_id === String(display.id)) return true;
      // Fallback: match by name containing display index
      return sources.length === 1;
    }) || sources[0];

    if (!source) throw new Error('No screen source found');

    const fullImage = source.thumbnail;
    const pngBuffer = fullImage.toPNG();

    // Scale selection bounds to physical pixels
    const cropX = Math.round(bounds.x * scaleFactor);
    const cropY = Math.round(bounds.y * scaleFactor);
    const cropW = Math.round(bounds.width * scaleFactor);
    const cropH = Math.round(bounds.height * scaleFactor);

    // Crop using sharp
    const sharp = (await import('sharp')).default;
    const cropped = await sharp(pngBuffer)
      .extract({ left: cropX, top: cropY, width: cropW, height: cropH })
      .png()
      .toBuffer();

    // Generate filename
    const now = new Date();
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const filename = `screenshot-${ts}.png`;
    const savePath = join(screenshotsDir, filename);

    // Save screenshot
    await fsp.mkdir(screenshotsDir, { recursive: true });
    await fsp.writeFile(savePath, cropped);

    // Generate thumbnail (200px wide)
    const thumbPath = join(screenshotThumbsDir, filename);
    await fsp.mkdir(screenshotThumbsDir, { recursive: true });
    await sharp(cropped).resize(200, null, { fit: 'inside' }).png().toFile(thumbPath);

    // Broadcast SSE event via the local server
    try {
      const http = await import('node:http');
      const payload = JSON.stringify({ type: 'screenshot:new', filename, path: savePath, timestamp: now.toISOString(), source: 'desktop' });
      const req = http.request({ hostname: '127.0.0.1', port: getServerPort() || resolveOrbitPort({ configuredPort: serverPort }), path: '/internal/screenshot-event', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, () => {});
      req.on('error', () => {}); // ignore
      req.write(payload);
      req.end();
    } catch { /* ignore SSE broadcast failure */ }

    console.log(`[Orbit] Screenshot saved: ${savePath}`);
  } catch (err) {
    console.error('[Orbit] Snip capture failed:', err);
    if (Notification.isSupported()) {
      new Notification({ title: 'Screenshot failed', body: 'Screenshot failed. Try again.' }).show();
    }
  } finally {
    destroySnipOverlay();
  }
});

// ── IPC: screenshot drag-out to OS ──────────────────────────
ipcMain.on('screenshot-drag-start', (event, { path: filePath, thumbPath }) => {
  try {
    // Verify the source file exists before attempting drag
    if (!filePath || !existsSync(filePath)) {
      console.warn('[Orbit] Drag aborted — file not found:', filePath);
      event.sender.send('toast', 'Drag failed — screenshot file not found');
      return;
    }

    // Build the drag icon with fallback chain: thumb → full image → generated default
    let icon = nativeImage.createEmpty();
    try {
      if (thumbPath && existsSync(thumbPath)) {
        icon = nativeImage.createFromPath(thumbPath);
      }
      if (icon.isEmpty() && existsSync(filePath)) {
        icon = nativeImage.createFromPath(filePath);
      }
    } catch (iconErr) {
      console.warn('[Orbit] Failed to load drag icon, using fallback:', iconErr.message);
    }

    // If all image loading failed, create a minimal 32x32 fallback icon
    if (icon.isEmpty()) {
      try {
        const size = 32;
        const buf = Buffer.alloc(size * size * 4, 0);
        // Fill with semi-transparent grey
        for (let i = 0; i < size * size; i++) {
          buf[i * 4]     = 128; // R
          buf[i * 4 + 1] = 128; // G
          buf[i * 4 + 2] = 128; // B
          buf[i * 4 + 3] = 180; // A
        }
        icon = nativeImage.createFromBuffer(buf, { width: size, height: size });
      } catch (_) {
        // Last resort — createEmpty() is already set
      }
    }

    event.sender.startDrag({ file: filePath, icon });
  } catch (err) {
    console.error('[Orbit] Drag start error:', err);
    try { event.sender.send('toast', 'Drag failed — try again'); } catch (_) { /* sender may be gone */ }
  }
});

// ── IPC: docs file drag-out to OS ───────────────────────────
// Mirror of screenshot-drag-start defensive pattern (#4305). Critical: if the
// computed icon ends up empty, we MUST NOT call event.sender.startDrag — on
// Windows it hands an invalid ImageList to OLE and the renderer crashes hard
// (native crash, bypasses V8's try/catch). The previous regression: docs
// handler had only a single buffer-fill path; if createFromBuffer returned
// empty (Electron version drift, bad args), icon stayed empty and startDrag
// crashed. Now: three-tier fallback + isEmpty() guard matching screenshots.
ipcMain.on('docs-drag-start', (event, filePath) => {
  try {
    orbitStartupLog(`docs-drag-start: file=${filePath}`);
    if (!filePath || !existsSync(filePath)) {
      orbitStartupLog(`docs-drag-start ABORT: file not found`);
      console.warn('[Orbit] Docs drag aborted — file not found:', filePath);
      try { event.sender.send('toast', 'Drag failed — file not found'); } catch (_) { /* sender may be gone */ }
      return;
    }

    // Build icon from a raw RGBA buffer — NEVER from a file path. #923
    // hypothesis: loading the icon from an asar-internal path
    // (resources/app.asar/electron/icon.png) gives Windows OLE a handle it
    // can't release during drag-end cleanup, triggering the main-process
    // crash that auto-reload can't catch. A buffer-sourced nativeImage has
    // no OS file handle attached, so OLE has nothing to fail on at cleanup.
    let icon;
    try {
      const size = 32;
      const buf = Buffer.alloc(size * size * 4, 0);
      for (let i = 0; i < size * size; i++) {
        buf[i * 4]     = 70;   // R
        buf[i * 4 + 1] = 130;  // G
        buf[i * 4 + 2] = 180;  // B
        buf[i * 4 + 3] = 200;  // A
      }
      icon = nativeImage.createFromBuffer(buf, { width: size, height: size });
    } catch (err) {
      orbitStartupLog(`docs-drag-start ABORT: icon buffer build failed: ${err.message}`);
      return;
    }

    if (!icon || icon.isEmpty()) {
      orbitStartupLog(`docs-drag-start ABORT: icon is empty`);
      console.error('[Orbit] Docs drag aborted — could not build icon');
      try { event.sender.send('toast', 'Drag failed — icon load error'); } catch (_) { /* ignore */ }
      return;
    }

    orbitStartupLog(`docs-drag-start: calling startDrag`);
    event.sender.startDrag({ file: filePath, icon });
    orbitStartupLog(`docs-drag-start: startDrag returned (pre-drop)`);
  } catch (err) {
    orbitStartupLog(`docs-drag-start: exception ${err?.message}`);
    console.error('[Orbit] Docs drag start error:', err);
    try { event.sender.send('toast', 'Drag failed — try again'); } catch (_) { /* sender may be gone */ }
  }
});

// ── IPC: screenshot operations ──────────────────────────────
ipcMain.handle('screenshots:list', async () => {
  try {
    const files = await fsp.readdir(screenshotsDir);
    // Exclude capture-* files — those are clipboard captures already registered in /api/captures DB
    const pngs = files.filter(f => /\.png$/i.test(f) && !f.startsWith('.') && !f.startsWith('capture-')).sort().reverse();

    // Auto-prune: keep max 100
    if (pngs.length > 100) {
      const toDelete = pngs.slice(100);
      for (const f of toDelete) {
        try {
          await fsp.unlink(join(screenshotsDir, f));
          await fsp.unlink(join(screenshotThumbsDir, f)).catch(() => {});
        } catch { /* ignore */ }
      }
      pngs.length = 100;
    }

    // Generate missing thumbnails
    const sharp = (await import('sharp')).default;
    const result = [];
    for (const f of pngs) {
      const fullPath = join(screenshotsDir, f);
      const thumbPath = join(screenshotThumbsDir, f);
      try {
        await fsp.access(thumbPath);
      } catch {
        // Thumb missing — generate it
        try {
          await sharp(fullPath).resize(200, null, { fit: 'inside' }).png().toFile(thumbPath);
        } catch { /* skip broken files */ continue; }
      }
      const stat = await fsp.stat(fullPath);
      const isMobile = f.includes('-mobile');
      result.push({
        filename: f,
        path: fullPath,
        thumbPath,
        timestamp: stat.mtime.toISOString(),
        source: isMobile ? 'mobile' : 'desktop',
      });
    }
    return result;
  } catch {
    return [];
  }
});

ipcMain.handle('screenshots:delete', async (_e, filename) => {
  try {
    await fsp.unlink(join(screenshotsDir, filename));
    await fsp.unlink(join(screenshotThumbsDir, filename)).catch(() => {});
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('screenshots:deleteAll', async () => {
  try {
    const files = await fsp.readdir(screenshotsDir);
    for (const f of files) {
      if (f === 'thumbs') continue;
      try { await fsp.unlink(join(screenshotsDir, f)); } catch { /* ignore */ }
    }
    const thumbs = await fsp.readdir(screenshotThumbsDir).catch(() => []);
    for (const f of thumbs) {
      try { await fsp.unlink(join(screenshotThumbsDir, f)); } catch { /* ignore */ }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('screenshots:getThumbDataUrl', async (_e, thumbPath) => {
  try {
    const buf = await fsp.readFile(thumbPath);
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch { return null; }
});

// ── Configurable hotkey system ───────────────────────────────
const _hotkeyDefaults = {
  snip:    'Control+Shift+Q',
  snipAlt: 'F3',
  apolloAi: process.platform === 'darwin' ? 'Command+`' : 'Control+`',
};

// Registered accelerators — maps action name → currently registered accelerator
const _registeredHotkeys = {};

function _loadHotkeyConfig() {
  try {
    const raw = require('node:fs').readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    return { ..._hotkeyDefaults, ...cfg.settings?.hotkeys };
  } catch {
    return { ..._hotkeyDefaults };
  }
}

async function _saveHotkeyConfig(hotkeys) {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    if (!cfg.settings) cfg.settings = {};
    cfg.settings.hotkeys = hotkeys;
    saveConfig(cfg);
  } catch { /* ignore */ }
}

function registerAllHotkeys(mainWindow) {
  // Unregister all first (except devtools shortcuts)
  for (const [action, accel] of Object.entries(_registeredHotkeys)) {
    try { globalShortcut.unregister(accel); } catch { /* ignore */ }
    delete _registeredHotkeys[action];
  }

  const hotkeys = _loadHotkeyConfig();

  // Snip capture (primary)
  if (hotkeys.snip) {
    try {
      const ok = globalShortcut.register(hotkeys.snip, () => startSnipCapture());
      if (ok) _registeredHotkeys.snip = hotkeys.snip;
    } catch { /* ignore */ }
  }

  // Snip capture (alt)
  if (hotkeys.snipAlt) {
    try {
      const ok = globalShortcut.register(hotkeys.snipAlt, () => startSnipCapture());
      if (ok) _registeredHotkeys.snipAlt = hotkeys.snipAlt;
    } catch { /* ignore */ }
  }

  // Apollo AI — re-register via apollo-window module's approach
  // (handled by registerApolloShortcut — we unregister the old one and register new)
  if (hotkeys.apolloAi) {
    try {
      const ok = globalShortcut.register(hotkeys.apolloAi, () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('apollo:toggle-from-hotkey');
        }
        // Toggle apollo via IPC — hotkey is not project-specific, use global context
        ipcMain.emit('apollo:toggle-global');
      });
      if (ok) _registeredHotkeys.apolloAi = hotkeys.apolloAi;
    } catch { /* ignore */ }
  }
}

function unregisterAllHotkeys() {
  for (const [action, accel] of Object.entries(_registeredHotkeys)) {
    try { globalShortcut.unregister(accel); } catch { /* ignore */ }
    delete _registeredHotkeys[action];
  }
}

ipcMain.handle('hotkeys:getConfig', () => {
  return _loadHotkeyConfig();
});

ipcMain.handle('hotkeys:getDefaults', () => {
  return { ..._hotkeyDefaults };
});

ipcMain.handle('hotkeys:rebind', (_e, action, newAccelerator) => {
  const hotkeys = _loadHotkeyConfig();

  // Check conflict with other Orbit hotkeys. Empty means "clear" and cannot
  // conflict with another intentionally unbound action.
  if (newAccelerator) {
    for (const [a, accel] of Object.entries(hotkeys)) {
      if (a !== action && accel === newAccelerator) {
        return { ok: false, conflict: a };
      }
    }
  }

  // Unregister old binding
  const oldAccel = _registeredHotkeys[action];
  if (oldAccel) {
    try { globalShortcut.unregister(oldAccel); } catch { /* ignore */ }
    delete _registeredHotkeys[action];
  }

  // An empty accelerator intentionally clears a binding during conflict
  // reassignment. Do not ask Electron to register an empty shortcut.
  if (!newAccelerator) {
    hotkeys[action] = '';
    _saveHotkeyConfig(hotkeys);
    return { ok: true };
  }

  // Try registering new binding
  try {
    const callback = action.startsWith('snip') ? () => startSnipCapture() : () => ipcMain.emit('apollo:toggle-global');
    const ok = globalShortcut.register(newAccelerator, callback);
    if (!ok) {
      // Re-register old binding
      if (oldAccel) {
        try { globalShortcut.register(oldAccel, callback); _registeredHotkeys[action] = oldAccel; } catch { /* ignore */ }
      }
      return { ok: false, error: 'Could not register this hotkey (may conflict with system shortcut)' };
    }
    _registeredHotkeys[action] = newAccelerator;
  } catch (err) {
    // Re-register old binding
    if (oldAccel) {
      const callback = action.startsWith('snip') ? () => startSnipCapture() : () => ipcMain.emit('apollo:toggle-global');
      try { globalShortcut.register(oldAccel, callback); _registeredHotkeys[action] = oldAccel; } catch { /* ignore */ }
    }
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }

  // Save to config
  hotkeys[action] = newAccelerator;
  _saveHotkeyConfig(hotkeys);

  return { ok: true };
});

ipcMain.handle('hotkeys:restoreDefaults', () => {
  // Unregister all current hotkeys
  for (const [action, accel] of Object.entries(_registeredHotkeys)) {
    try { globalShortcut.unregister(accel); } catch { /* ignore */ }
    delete _registeredHotkeys[action];
  }

  // Save defaults to config
  const defaults = { ..._hotkeyDefaults };
  _saveHotkeyConfig(defaults);

  // Re-register defaults
  registerAllHotkeys(win);

  return { ok: true, hotkeys: defaults };
});

ipcMain.handle('hotkeys:exportConfig', async () => {
  const result = await dialog.showSaveDialog(win, {
    title: 'Export Hotkeys',
    defaultPath: 'orbit-hotkeys.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (result.canceled) return { ok: false, cancelled: true };

  const hotkeys = _loadHotkeyConfig();
  const payload = {
    version: 1,
    exported: new Date().toISOString(),
    hotkeys,
  };
  try {
    require('node:fs').writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf-8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('hotkeys:importConfig', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Import Hotkeys',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (result.canceled) return { ok: false, cancelled: true };

  try {
    const raw = require('node:fs').readFileSync(result.filePaths[0], 'utf8');
    const data = JSON.parse(raw);

    // Validate structure
    if (!data || data.version !== 1 || typeof data.hotkeys !== 'object' || data.hotkeys === null) {
      return { ok: false, invalid: true };
    }

    // Validate that all keys are known hotkey actions and values are strings
    const validActions = Object.keys(_hotkeyDefaults);
    for (const [key, val] of Object.entries(data.hotkeys)) {
      if (!validActions.includes(key) || typeof val !== 'string') {
        return { ok: false, invalid: true };
      }
    }

    // Unregister all current hotkeys
    for (const [action, accel] of Object.entries(_registeredHotkeys)) {
      try { globalShortcut.unregister(accel); } catch { /* ignore */ }
      delete _registeredHotkeys[action];
    }

    // Build full config (merge with defaults for any missing keys)
    const newConfig = { ..._hotkeyDefaults, ...data.hotkeys };
    _saveHotkeyConfig(newConfig);

    // Re-register
    registerAllHotkeys(win);

    return { ok: true, hotkeys: newConfig };
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { ok: false, invalid: true };
    }
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// ── IPC: shell operations (file browser) ─────────────────────
ipcMain.on('shell:showItemInFolder', (_e, filePath) => {
  shell.showItemInFolder(filePath);
});
ipcMain.on('shell:openPath', (_e, filePath) => {
  shell.openPath(filePath);
});
ipcMain.handle('shell:openPathResult', async (_e, filePath) => {
  try {
    if (!filePath || !existsSync(filePath)) {
      return { ok: false, error: 'File does not exist', code: 'ENOENT' };
    }
    const result = await shell.openPath(filePath);
    if (result) return { ok: false, error: result, code: 'OPEN_PATH_FAILED' };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'open-path'), code: err.code || 'OPEN_PATH_EXCEPTION' };
  }
});
ipcMain.on('shell:openExternal', (_e, url) => {
  // Only allow http/https to prevent protocol injection
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});
ipcMain.on('shell:openTerminalAtPath', (_e, projectPath) => {
  if (!projectPath) return;
  if (process.platform === 'win32') {
    try {
      const { spawn } = require('../src/managed-child-process.cjs');
      const safePath = String(projectPath).replace(/"/g, '""');
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'cmd', '/K', `cd /d "${safePath}"`], visibleWindowOptions({
        detached: true,
        stdio: 'ignore',
      }, VISIBLE_WINDOW_CONTRACTS.projectTerminal));
      child.unref();
      return;
    } catch { /* fall through to shell.openPath */ }
  }
  shell.openPath(projectPath);
});
ipcMain.handle('shell:trashItem', async (_e, projectSlug, relativePath) => {
  try {
    const project = loadConfig().projects?.[String(projectSlug || '')];
    if (!project?.path) return { ok: false, error: 'Project not found', code: 'PROJECT_NOT_FOUND' };
    const filePath = await resolveProjectTrashTarget(project.path, relativePath);
    await shell.trashItem(filePath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc'), code: err.code || 'TRASH_FAILED' };
  }
});
ipcMain.on('shell:openInVSCode', (_e, filePath) => {
  const { spawnSync } = require('../src/managed-child-process.cjs');
  const codePaths = ['code'];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    codePaths.push(join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'));
  } else if (process.platform === 'darwin') {
    codePaths.push('/usr/local/bin/code', '/opt/homebrew/bin/code');
  }
  let opened = false;
  for (const codePath of codePaths) {
    try {
      const r = spawnSync(codePath, [filePath], { stdio: 'ignore', ...(process.platform === 'win32' && { windowsHide: true }) });
      if (r.status === 0 || !r.error) { opened = true; break; }
    } catch { /* not found, try next */ }
  }
  if (!opened) shell.openPath(filePath);
});

// ── IPC: direct disk reads (offline-capable) ─────────────────
// All handlers use fs.promises — no sync reads.
// ENOENT → return sensible defaults, never throw to renderer.

// ── IPC: onboarding wizard ──────────────────────────────────
ipcMain.handle('wizard:openFolder', async () => {
  if (!win || win.isDestroyed()) return null;
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: 'Select a project folder',
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('wizard:detectClaude', async () => {
  const { providerCliCheckAdmission } = await import('../src/provider-cli-check-policy.js');
  const admission = providerCliCheckAdmission({ provider: 'claude' });
  if (!admission.allowed) return { found: false, paused: true, reason: admission.reason, version: null, path: null };
  return _withMainHeavyOp('wizard:detectClaude:execSync', () => {
  const { execSync } = require('../src/managed-child-process.cjs');
  // Try claude --version first (in PATH)
  try {
    const version = execSync('claude --version', { encoding: 'utf8', timeout: 5000 }).trim();
    // Find the actual path
    const whichCmd = process.platform === 'win32' ? 'where claude' : 'which claude';
    let claudePath = '';
    try { claudePath = execSync(whichCmd, { encoding: 'utf8', timeout: 3000 }).trim().split(/\r?\n/)[0]; } catch {}
    return { found: true, version, path: claudePath };
  } catch { /* not in PATH */ }

  // Platform-specific fallback paths
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'npm', 'claude.cmd'));
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, '.claude', 'claude.exe'));
      candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe'));
    }
  } else {
    const home = require('os').homedir();
    candidates.push(join(home, '.local', 'bin', 'claude'));
    candidates.push('/opt/homebrew/bin/claude');
    candidates.push('/usr/local/bin/claude');
  }
  const { existsSync } = require('fs');
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const version = execSync(`"${p}" --version`, { encoding: 'utf8', timeout: 5000 }).trim();
        return { found: true, version, path: p };
      } catch {
        return { found: true, version: 'unknown', path: p };
      }
    }
  }
  return { found: false, version: null, path: null };
  });
});

ipcMain.handle('wizard:registerProject', async (_e, { folderPath, projectName }) => {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const { protectedAppend } = await import('../src/protected-write.js');
    const config = loadConfig();
    if (!config.projects) config.projects = {};
    const slug = require('path').basename(folderPath).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    config.projects[slug] = {
      path: folderPath,
      display_name: projectName || require('path').basename(folderPath),
      context_dir: 'context',
      completion_log: 'COMPLETION_LOG.md',
    };
    saveConfig(config);

    // Create missing files
    const p = require('path');
    const fs = require('fs');

    // COMPLETION_LOG.md
    const clPath = p.join(folderPath, 'COMPLETION_LOG.md');
    if (!fs.existsSync(clPath)) {
      protectedAppend({
        path: clPath,
        content: `# Completion Log — ${projectName || slug}\n\nAppend entries here after every prompt ships. See CLAUDE.md for format.\n\n---\n`,
        classification: 'completion_log',
      });
    }
    // context/ directory
    const ctxDir = p.join(folderPath, 'context');
    if (!fs.existsSync(ctxDir)) fs.mkdirSync(ctxDir, { recursive: true });
    // CLAUDE.md — only if missing
    const claudeMd = p.join(folderPath, 'CLAUDE.md');
    const claudeMdExists = fs.existsSync(claudeMd);
    if (!claudeMdExists) {
      fs.writeFileSync(claudeMd, `# ${projectName || slug}\n\n## Project Rules\n\n- Add project-specific rules here.\n`, 'utf8');
    }
    // context/workflow.md — copy from global template if missing
    const wfPath = p.join(ctxDir, 'workflow.md');
    if (!fs.existsSync(wfPath)) {
      try {
        const globalWf = p.join(globalContextDir, 'workflow.md');
        if (fs.existsSync(globalWf)) {
          fs.copyFileSync(globalWf, wfPath);
        }
      } catch { /* ignore */ }
    }
    return { ok: true, slug, claudeMdExists };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('wizard:readWorkflow', async () => {
  try {
    const wfPath = join(globalContextDir, 'workflow.md');
    const content = await fsp.readFile(wfPath, 'utf8');
    return content;
  } catch {
    return null;
  }
});

ipcMain.handle('wizard:setOnboardingComplete', async (_e, val) => {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    config.onboardingComplete = !!val;
    // #3874 — this handler is the ONLY sanctioned place to clear
    // showOnboarding (the user explicitly finished onboarding). No
    // auth/provisioning path may set showOnboarding=false before this fires.
    if (val) config.showOnboarding = false;
    saveConfig(config);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// The onboarding completion walkthrough is rendered in the dashboard window.
// Apollo is a floating child window, so hide it for the modal's lifetime and
// restore it only if it was visible before the walkthrough opened.
ipcMain.handle('onboarding:completion-modal-apollo', (event, action) => {
  // dashboard.html is also loaded inside the Apollo BrowserWindow. Only the
  // main dashboard owns the completion modal and may alter Apollo visibility.
  if (!win || win.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== win) return false;
  if (action === 'suspend') return suspendApolloForOnboardingCompletion();
  if (action === 'restore') return restoreApolloAfterOnboardingCompletion();
  return false;
});

// ── New Project Wizard IPC handlers ───────────────────────────

ipcMain.handle('npw:detectGit', async () => {
  const { getGitCapability } = await import('../src/git-capability.js');
  const capability = await getGitCapability();
  return { found: ['ready', 'identity_missing'].includes(capability.cause),
    version: capability.ready ? 'ready' : null, capability };
});

ipcMain.handle('npw:pickFolder', async () => {
  if (!win || win.isDestroyed()) return null;
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: 'Select a parent folder for your new project',
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('npw:validateSlug', async (_e, slug) => {
  try {
    const { loadConfig } = await import('../src/config.js');
    const config = loadConfig();
    const exists = !!(config.projects && config.projects[slug]);
    return { available: !exists };
  } catch {
    return { available: true };
  }
});

ipcMain.handle('npw:defaultPath', async (_e, payload = {}) => {
  try {
    const p = require('path');
    const { loadConfig, resolveCanonicalProjectsRoot } = await import('../src/config.js');
    const cfg = loadConfig();
    const root = resolveCanonicalProjectsRoot(cfg);
    const slug = typeof payload?.slug === 'string' ? payload.slug.trim() : '';
    const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
    const folder = slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'new-project';
    return { ok: true, projectsRoot: root, path: p.join(root, folder) };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('npw:checkGoogleKey', async () => {
  try {
    const { loadVault, isVaultInitialized } = await import('../src/vault.js');
    if (!isVaultInitialized()) return { hasKey: false, key: null };
    const vault = loadVault();
    if (!vault?.secrets) return { hasKey: false, key: null };
    // Apollo is available if user has a Sivants JWT (proxy) or a Google API key
    const jwtEntry = Object.entries(vault.secrets).find(([k]) => k.toLowerCase() === 'sivants-jwt');
    if (jwtEntry && jwtEntry[1]?.key) {
      return { hasKey: true, key: null };
    }
    const candidates = ['google', 'gemini', 'google-api', 'gemini-api', 'google_api_key', 'GOOGLE_API_KEY'];
    for (const name of candidates) {
      const entry = Object.entries(vault.secrets).find(([k]) => k.toLowerCase() === name.toLowerCase());
      if (entry && entry[1]?.key) {
        return { hasKey: true, key: entry[1].key };
      }
    }
    return { hasKey: false, key: null };
  } catch {
    return { hasKey: false, key: null };
  }
});

ipcMain.handle('npw:checkGithubToken', async () => {
  try {
    return { hasToken: Boolean(getSecret('github_token')) };
  } catch {
    return { hasToken: false };
  }
});

ipcMain.handle('npw:validateGithubToken', async () => {
  try {
    // Presence only: validation is part of the optional post-create operation,
    // never a network dependency of opening or completing the project wizard.
    return { valid: Boolean(getSecret('github_token')) };
  } catch {
    return { valid: false };
  }
});

ipcMain.handle('npw:checkPath', async (_e, folderPath) => {
  try {
    const fs = require('fs');
    if (!folderPath) return { exists: false, isEmpty: true };
    const exists = fs.existsSync(folderPath);
    if (!exists) return { exists: false, isEmpty: true };
    const entries = fs.readdirSync(folderPath);
    return { exists: true, isEmpty: entries.length === 0 };
  } catch {
    return { exists: false, isEmpty: true };
  }
});

ipcMain.handle('npw:createFolder', async (_e, folderPath) => {
  try {
    const fs = require('fs');
    if (!folderPath) return { ok: false, error: 'No path provided' };
    fs.mkdirSync(folderPath, { recursive: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('npw:createProject', async (_e, opts) => {
  try {
    const port = getServerPort() || resolveOrbitPort({ configuredPort: loadConfig().port });
    const origin = canonicalLocalOrigin(port);
    if (!origin) return { ok: false, error: 'Orbit server is unavailable.' };
    const response = await fetch(`${origin}/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectName: opts?.projectName,
        slug: opts?.slug,
        type: opts?.type,
        stack: opts?.stack,
        localPath: opts?.localPath,
        createFolder: opts?.createFolder,
        selectedFiles: opts?.selectedFiles,
        scaffoldFiles: opts?.scaffoldFiles,
        colorOverride: opts?.colorOverride || null,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json().catch(() => null);
    return result || { ok: false, error: 'Orbit server returned an invalid response.' };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// ── Import Project Wizard IPC handlers ────────────────────────

ipcMain.handle('ipw:pickFolder', async () => {
  if (!win || win.isDestroyed()) return null;
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: 'Select a project or parent folder to import',
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('ipw:scanDirectory', async (_e, rootPath) => {
  const p = require('path');
  const fs = require('fs');

  const EXCLUDED = new Set([
    'node_modules', '.git', 'vendor', 'target', 'build', 'Pods',
    '.build', '__pycache__', 'venv', '.venv', 'dist', '.next',
    'out', 'coverage',
  ]);

  const MARKERS = [
    '.git', 'package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml',
    'build.gradle', 'CMakeLists.txt', 'project.godot',
  ];
  const GLOB_MARKERS = ['*.xcodeproj', '*.xcworkspace'];

  function hasMarker(dir) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const m of MARKERS) {
        if (entries.some(e => e.name === m)) return true;
      }
      for (const pattern of GLOB_MARKERS) {
        const ext = pattern.replace('*', '');
        if (entries.some(e => e.name.endsWith(ext))) return true;
      }
    } catch { /* permission error etc */ }
    return false;
  }

  function detectType(dir) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const names = entries.map(e => e.name);

      // 1. xcodeproj / xcworkspace
      if (names.some(n => n.endsWith('.xcodeproj') || n.endsWith('.xcworkspace'))) return 'mobile-app';
      // 2. Godot
      if (names.includes('project.godot')) return 'game';
      // 3. Cargo.toml
      if (names.includes('Cargo.toml')) {
        try {
          const cargo = fs.readFileSync(p.join(dir, 'Cargo.toml'), 'utf8');
          return cargo.includes('[lib]') ? 'library-package' : 'desktop-app';
        } catch { return 'desktop-app'; }
      }
      // 4. go.mod
      if (names.includes('go.mod')) return 'api-backend';
      // 5. pyproject.toml
      if (names.includes('pyproject.toml')) return 'other';
      // 6. build.gradle
      if (names.includes('build.gradle')) {
        // Check for Android markers
        if (names.includes('AndroidManifest.xml') || names.includes('app')) return 'mobile-app';
        return 'api-backend';
      }
      // 7. CMakeLists.txt
      if (names.includes('CMakeLists.txt')) return 'desktop-app';
      // 8. package.json
      if (names.includes('package.json')) {
        try {
          const pkg = JSON.parse(fs.readFileSync(p.join(dir, 'package.json'), 'utf8'));
          const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
          if (deps['react-native'] || deps['@capacitor/core']) return 'mobile-app';
          if (deps['electron']) return 'desktop-app';
          if (!pkg.dependencies && pkg.type === 'module') return 'library-package';
          if (!pkg.dependencies) return 'library-package';
          return 'web-app';
        } catch { return 'web-app'; }
      }
      // 9. .git only
      if (names.includes('.git')) return 'other';
    } catch {}
    return 'other';
  }

  function detectStack(dir) {
    try {
      const pkgPath = p.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const stack = [];
        if (deps['react'] || deps['react-dom']) stack.push('React');
        if (deps['next']) stack.push('Next.js');
        if (deps['vue']) stack.push('Vue');
        if (deps['svelte']) stack.push('Svelte');
        if (deps['angular'] || deps['@angular/core']) stack.push('Angular');
        if (deps['express']) stack.push('Express');
        if (deps['fastify']) stack.push('Fastify');
        if (deps['typescript']) stack.push('TypeScript');
        if (deps['tailwindcss']) stack.push('Tailwind');
        if (deps['electron']) stack.push('Electron');
        if (deps['react-native']) stack.push('React Native');
        return stack.join(', ');
      }
      const cargoPath = p.join(dir, 'Cargo.toml');
      if (fs.existsSync(cargoPath)) return 'Rust';
      const goPath = p.join(dir, 'go.mod');
      if (fs.existsSync(goPath)) return 'Go';
      const pyPath = p.join(dir, 'pyproject.toml');
      if (fs.existsSync(pyPath)) return 'Python';
    } catch {}
    return '';
  }

  // Load existing registered paths for "already registered" check
  let registeredPaths = new Set();
  try {
    const { loadConfig } = await import('../src/config.js');
    const config = loadConfig();
    for (const proj of Object.values(config.projects || {})) {
      if (proj.path) registeredPaths.add(p.resolve(proj.path));
    }
  } catch {}

  // Load existing slugs for collision check
  let existingSlugs = new Set();
  try {
    const { loadConfig } = await import('../src/config.js');
    const config = loadConfig();
    existingSlugs = new Set(Object.keys(config.projects || {}));
  } catch {}

  const projects = [];
  const resolvedRoot = p.resolve(rootPath);

  // Check root directory itself
  if (hasMarker(resolvedRoot)) {
    const dirName = p.basename(resolvedRoot);
    let slug = dirName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/(^-|-$)/g, '');
    let attempt = 2;
    while (existingSlugs.has(slug)) { slug = `${dirName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/(^-|-$)/g, '')}-${attempt++}`; }
    projects.push({
      name: dirName,
      path: resolvedRoot,
      type: detectType(resolvedRoot),
      stack: detectStack(resolvedRoot),
      slug,
      alreadyRegistered: registeredPaths.has(resolvedRoot),
      checked: !registeredPaths.has(resolvedRoot),
    });
    existingSlugs.add(slug);
  }

  // Check immediate children (depth 1)
  try {
    const children = fs.readdirSync(resolvedRoot, { withFileTypes: true });
    for (const child of children) {
      if (!child.isDirectory()) continue;
      if (child.isSymbolicLink && child.isSymbolicLink()) continue;
      if (EXCLUDED.has(child.name)) continue;

      const childPath = p.resolve(p.join(resolvedRoot, child.name));
      if (hasMarker(childPath)) {
        const dirName = child.name;
        let slug = dirName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/(^-|-$)/g, '');
        let attempt = 2;
        while (existingSlugs.has(slug)) { slug = `${dirName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/(^-|-$)/g, '')}-${attempt++}`; }
        projects.push({
          name: dirName,
          path: childPath,
          type: detectType(childPath),
          stack: detectStack(childPath),
          slug,
          alreadyRegistered: registeredPaths.has(childPath),
          checked: !registeredPaths.has(childPath),
        });
        existingSlugs.add(slug);
      }
    }
  } catch {}

  return { projects };
});

ipcMain.handle('ipw:analyzeProject', async (_e, projectPath) => {
  return _withMainHeavyOp('ipw:analyzeProject:git-execSync', () => {
  const p = require('path');
  const fs = require('fs');
  const { execSync } = require('../src/managed-child-process.cjs');

  const result = {
    hasGit: false,
    commitCount: 0,
    truncatedCommits: false,
    lastActivity: null,
    recentCommits: [],
    gitDiffStat: '',
    claudeMd: null,
    readmeMd: null,
    languages: [],
    detectedStack: '',
  };

  try {
    // Check for .git
    const gitDir = p.join(projectPath, '.git');
    result.hasGit = fs.existsSync(gitDir);

    if (result.hasGit) {
      // Count commits
      try {
        const countStr = execSync('git rev-list --count HEAD', { cwd: projectPath, encoding: 'utf8', timeout: 15000 }).trim();
        result.commitCount = parseInt(countStr, 10) || 0;
        result.truncatedCommits = result.commitCount > 10000;
      } catch {}

      // Recent commits (up to 10000, capped)
      try {
        const logOutput = execSync('git log --oneline -10000', { cwd: projectPath, encoding: 'utf8', timeout: 30000 }).trim();
        result.recentCommits = logOutput ? logOutput.split('\n') : [];
      } catch {}

      // Last activity
      try {
        const lastDate = execSync('git log -1 --format=%ci', { cwd: projectPath, encoding: 'utf8', timeout: 5000 }).trim();
        result.lastActivity = lastDate || null;
      } catch {}

      // Git diff stat — safe for repos with fewer than 10 commits
      try {
        if (result.commitCount > 0 && result.commitCount <= 10) {
          const firstCommit = execSync('git rev-list --max-parents=0 HEAD', { cwd: projectPath, encoding: 'utf8', timeout: 5000 }).trim().split('\n')[0];
          result.gitDiffStat = execSync(`git diff --stat ${firstCommit} HEAD`, { cwd: projectPath, encoding: 'utf8', timeout: 10000 }).trim();
        } else if (result.commitCount > 10) {
          result.gitDiffStat = execSync('git diff --stat HEAD~10 HEAD', { cwd: projectPath, encoding: 'utf8', timeout: 10000 }).trim();
        }
      } catch {}
    }

    // Read CLAUDE.md
    try {
      const claudePath = p.join(projectPath, 'CLAUDE.md');
      if (fs.existsSync(claudePath)) {
        const content = fs.readFileSync(claudePath, 'utf8');
        result.claudeMd = content.slice(0, 4000);
      }
    } catch {}

    // Read README.md
    try {
      const readmePath = p.join(projectPath, 'README.md');
      if (fs.existsSync(readmePath)) {
        const content = fs.readFileSync(readmePath, 'utf8');
        result.readmeMd = content.slice(0, 4000);
      }
    } catch {}

    // Detect languages from file extensions
    try {
      const entries = fs.readdirSync(projectPath, { withFileTypes: true });
      const exts = new Set();
      for (const e of entries) {
        if (e.isFile()) {
          const ext = p.extname(e.name).toLowerCase();
          if (ext) exts.add(ext);
        }
      }
      const langMap = {
        '.js': 'JavaScript', '.ts': 'TypeScript', '.jsx': 'React', '.tsx': 'React+TS',
        '.py': 'Python', '.rs': 'Rust', '.go': 'Go', '.java': 'Java',
        '.swift': 'Swift', '.kt': 'Kotlin', '.rb': 'Ruby', '.cs': 'C#',
        '.cpp': 'C++', '.c': 'C', '.dart': 'Dart', '.lua': 'Lua',
      };
      result.languages = [...exts].map(e => langMap[e]).filter(Boolean);
    } catch {}

    // Detect stack from config files
    try {
      const pkgPath = p.join(projectPath, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const stack = [];
        if (deps['react'] || deps['react-dom']) stack.push('React');
        if (deps['next']) stack.push('Next.js');
        if (deps['vue']) stack.push('Vue');
        if (deps['svelte']) stack.push('Svelte');
        if (deps['@angular/core']) stack.push('Angular');
        if (deps['express']) stack.push('Express');
        if (deps['typescript']) stack.push('TypeScript');
        if (deps['tailwindcss']) stack.push('Tailwind');
        if (deps['electron']) stack.push('Electron');
        if (deps['react-native']) stack.push('React Native');
        result.detectedStack = stack.join(', ');
      }
    } catch {}
  } catch {}

  return result;
  });
});

ipcMain.handle('ipw:importProjects', async (_e, projects) => {
  const p = require('path');
  const fs = require('fs');
  const { loadConfig, saveConfig } = await import('../src/config.js');
  const { PROJECT_ROLE_BUILD_ONLY, normalizeProjectRole } = await import('../src/project-role.js');
  const { protectedAppend, mutate: protectedMutate } = await import('../src/protected-write.js');

  const results = [];

  for (const proj of projects) {
    try {
      const role = normalizeProjectRole(proj.role ?? proj.buildOnly);
      if (!role) throw new Error('Project role must be "owned" or "build-only".');
      const buildOnly = role === PROJECT_ROLE_BUILD_ONLY;

      if (!buildOnly) {
      // Pre-flight: check write permissions
      try {
        fs.accessSync(proj.path, fs.constants.W_OK);
      } catch {
        results.push({ slug: proj.slug, name: proj.name, ok: false, error: 'Permission denied — directory is read-only' });
        continue;
      }

      // Write CLAUDE.md (skip if exists and not explicitly requested to update)
      const claudePath = p.join(proj.path, 'CLAUDE.md');
      if (!fs.existsSync(claudePath) || proj.updateClaudeMd) {
        const dir = p.dirname(claudePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(claudePath, proj.claudeMdContent || `# ${proj.name}\n\n## Project Rules\n\n- Add project-specific rules here.\n`, 'utf8');
      }

      // Create context/ folder
      const ctxDir = p.join(proj.path, 'context');
      if (!fs.existsSync(ctxDir)) fs.mkdirSync(ctxDir, { recursive: true });

      // Write context/roadmap.md if missing
      const roadmapPath = p.join(ctxDir, 'roadmap.md');
      if (!fs.existsSync(roadmapPath)) {
        fs.writeFileSync(roadmapPath, `# Roadmap\n\n## Goals\n\n## Milestones\n\n## Future Ideas\n`, 'utf8');
      }

      // Write COMPLETION_LOG.md
      const clPath = p.join(proj.path, 'COMPLETION_LOG.md');
      if (!fs.existsSync(clPath)) {
        // Create with seed
        const seed = proj.completionLogSeed || `# Completion Log — ${proj.name}\n\nAppend entries here after every prompt ships. See CLAUDE.md for format.\n\n---\n`;
        protectedAppend({ path: clPath, content: seed, classification: 'completion_log' });
      } else if (proj.completionLogSeed) {
        // Prepend seed entries above existing content
        protectedMutate(clPath, (existing) => `${proj.completionLogSeed}\n${existing}`, {
          classification: 'completion_log',
          override: { reason: 'prepend imported completion-log seed entries' },
        });
      }

      // Copy global workflow.md if missing
      const wfPath = p.join(ctxDir, 'workflow.md');
      if (!fs.existsSync(wfPath)) {
        try {
          const globalWf = p.join(globalContextDir, 'workflow.md');
          if (fs.existsSync(globalWf)) fs.copyFileSync(globalWf, wfPath);
        } catch {}
      }
      }

      // Use the same Git setup authority as the new-project wizard.
      const { registerProject, PROJECT_REGISTRATION_SOURCES, getProjectGitSetupStatus } = await import('../src/project-registration.js');
      const registration = registerProject({
        slug: proj.slug, path: p.resolve(proj.path), displayName: proj.name,
        contextDir: 'context', completionLog: 'COMPLETION_LOG.md', role,
        type: proj.type, stack: proj.stack, source: PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT,
      });
      await registration.settlement;
      const setup = await getProjectGitSetupStatus(proj.slug);
      if (!buildOnly) {
        const { ensureProjectOrbitMcpAccess } = await import('../src/orbit-session-bootstrap-runtime.js');
        await ensureProjectOrbitMcpAccess(proj.slug);
      }

      results.push({ slug: proj.slug, name: proj.name, ok: setup.setupReady, setup, error: setup.setupReady ? null : setup.message });
    } catch (err) {
      results.push({ slug: proj.slug, name: proj.name, ok: false, error: _ipcUserFacingError(err, 'import-project') });
    }
  }

  return { results };
});

// ── IPC: Backup Export / Import ──────────────────────────────────────────────

/**
 * Encrypt a Buffer with AES-256-GCM using a user passphrase.
 * Output format: [4-byte magic "ORBT"][1-byte version=1][32-byte salt][12-byte IV][16-byte tag][ciphertext]
 */
function _backupEncrypt(plainBuf, passphrase) {
  const crypto = require('node:crypto');
  const salt   = crypto.randomBytes(32);
  const iv     = crypto.randomBytes(12);
  const key    = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc    = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag    = cipher.getAuthTag();
  return Buffer.concat([
    Buffer.from('ORBT'),          // 4-byte magic
    Buffer.from([0x01]),          // 1-byte version
    salt,                         // 32 bytes
    iv,                           // 12 bytes
    tag,                          // 16 bytes
    enc,                          // ciphertext
  ]);
}

/**
 * Decrypt a Buffer produced by _backupEncrypt.
 * Returns the decrypted Buffer, or throws on wrong passphrase / corrupt data.
 */
function _backupDecrypt(fileBuf, passphrase) {
  const crypto = require('node:crypto');
  if (fileBuf.length < 65) throw new Error('File too small to be a valid backup');
  const magic = fileBuf.subarray(0, 4).toString('ascii');
  if (magic !== 'ORBT') throw new Error('Not a valid .orbitbackup file');
  const version = fileBuf[4];
  if (version !== 0x01) throw new Error(`Unsupported backup version: ${version}`);
  const salt = fileBuf.subarray(5, 37);
  const iv   = fileBuf.subarray(37, 49);
  const tag  = fileBuf.subarray(49, 65);
  const enc  = fileBuf.subarray(65);
  const key  = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

/**
 * Collect all files under a directory, returning [{ archivePath, fsPath }].
 * archivePath is relative to the archive root with the given prefix.
 */
async function _collectDir(fsDir, archivePrefix) {
  const fsp2  = require('node:fs').promises;
  const nodep = require('node:path');
  const entries = [];
  async function walk(dir, relBase) {
    let items;
    try { items = await fsp2.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      const fsPath  = nodep.join(dir, item.name);
      const relPath = relBase ? `${relBase}/${item.name}` : item.name;
      if (item.isDirectory()) {
        await walk(fsPath, relPath);
      } else if (item.isFile()) {
        entries.push({ archivePath: `${archivePrefix}/${relPath}`, fsPath });
      }
    }
  }
  await walk(fsDir, '');
  return entries;
}

/**
 * Build a zip Buffer from a list of { archivePath, content } entries.
 * Uses zip-stream (already in node_modules via electron-builder).
 */
function _buildZip(entries) {
  return new Promise((resolve, reject) => {
    const ZipStream = require('zip-stream');
    const archive   = new ZipStream({ level: 1 });
    const chunks    = [];
    archive.on('data',  (c) => chunks.push(c));
    archive.on('end',   ()  => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);

    let i = 0;
    function next() {
      if (i >= entries.length) { archive.finalize(); return; }
      const e = entries[i++];
      const buf = typeof e.content === 'string' ? Buffer.from(e.content, 'utf8') : e.content;
      archive.entry(buf, { name: e.archivePath }, (err) => {
        if (err) reject(err);
        else next();
      });
    }
    next();
  });
}

ipcMain.handle('download-qubic-file', async () => {
  const result = await dialog.showSaveDialog(win, {
    title: 'Save Qubic Game',
    defaultPath: 'qubic.html',
    filters: [{ name: 'HTML Files', extensions: ['html'] }],
  });
  if (result.canceled) return { success: false, cancelled: true };

  try {
    const fs = require('node:fs');
    const nodep = require('node:path');
    const { loadConfig } = await import('../src/config.js');
    const config = loadConfig();
    const qubicProject = config.projects?.qubic;
    if (!qubicProject?.path) return { success: false, error: 'Qubic project not found.' };
    const gamePath = nodep.join(qubicProject.path, 'index.html');
    if (!fs.existsSync(gamePath)) return { success: false, error: 'Game file not found.' };
    fs.copyFileSync(gamePath, result.filePath);
    return { success: true };
  } catch (err) {
    return { success: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

/** Export: collect files → zip → encrypt → save dialog */
ipcMain.handle('backup:exportConfig', async (_e, passphrase) => {
  if (!passphrase || passphrase.trim() === '') {
    return { ok: false, error: 'Passphrase is required' };
  }

  const result = await dialog.showSaveDialog(win, {
    title: 'Export Orbit Config',
    defaultPath: `orbit-backup-${new Date().toISOString().slice(0, 10)}.orbitbackup`,
    filters: [{ name: 'Orbit Backup', extensions: ['orbitbackup'] }],
  });
  if (result.canceled) return { ok: false, cancelled: true };

  try {
    const nodep = require('node:path');
    const fs    = require('node:fs');
    const { loadConfig } = await import('../src/config.js');
    const config = loadConfig();

    const zipEntries = [];

    // manifest.json
    const manifest = {
      orbitVersion:  app.getVersion(),
      exportedAt:    new Date().toISOString(),
      projectSlugs:  Object.keys(config.projects || {}),
    };
    zipEntries.push({ archivePath: 'manifest.json', content: JSON.stringify(manifest, null, 2) });

    // config.json
    const configRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath) : Buffer.alloc(0);
    zipEntries.push({ archivePath: 'config.json', content: configRaw });

    // vault.json (encrypted blob — include as-is; plaintext keys are never exposed)
    if (fs.existsSync(vaultPath)) {
      zipEntries.push({ archivePath: 'vault.json', content: fs.readFileSync(vaultPath) });
    }

    // vault-key (needed to decrypt vault.json on import; the whole archive is AES-protected)
    const { vaultKeyPath: vkPath } = await import('../src/paths.js');
    if (fs.existsSync(vkPath)) {
      zipEntries.push({ archivePath: 'vault-key', content: fs.readFileSync(vkPath) });
    }

    // global context files
    const globalEntries = await _collectDir(globalContextDir, 'global');
    zipEntries.push(...globalEntries);

    // per-project context directories
    for (const [slug, proj] of Object.entries(config.projects || {})) {
      if (!proj.path) continue;
      const ctxDir = nodep.join(proj.path, proj.context_dir || 'context');
      if (!fs.existsSync(ctxDir)) continue;
      const projEntries = await _collectDir(ctxDir, `projects/${slug}/context`);
      zipEntries.push(...projEntries);
    }

    // Build zip then encrypt
    const zipBuf  = await _buildZip(zipEntries);
    const encBuf  = _backupEncrypt(zipBuf, passphrase);
    fs.writeFileSync(result.filePath, encBuf);

    return {
      ok: true,
      projectCount:     manifest.projectSlugs.length,
      contextFileCount: zipEntries.filter(e => e.archivePath.startsWith('projects/') || e.archivePath.startsWith('global/')).length,
      savedTo:          result.filePath,
    };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

/** Import step 1: open file picker */
ipcMain.handle('backup:importPickFile', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Import Orbit Config',
    filters: [{ name: 'Orbit Backup', extensions: ['orbitbackup'] }],
    properties: ['openFile'],
  });
  if (result.canceled) return { ok: false, cancelled: true };
  return { ok: true, filePath: result.filePaths[0] };
});

/** Import step 2: decrypt + analyze → returns summary, stores temp dir path */
ipcMain.handle('backup:importAnalyze', async (_e, filePath, passphrase) => {
  if (!passphrase || passphrase.trim() === '') {
    return { ok: false, error: 'Passphrase is required' };
  }

  let tmpDir;
  try {
    const fs    = require('node:fs');
    const nodep = require('node:path');
    const os    = require('node:os');
    const extract = require('extract-zip');

    // Decrypt
    let fileBuf;
    try {
      fileBuf = fs.readFileSync(filePath);
    } catch (err) {
      return classifyBackupImportReadError(err);
    }
    const envelopeError = classifyBackupImportEnvelope(fileBuf);
    if (envelopeError) return envelopeError;
    let zipBuf;
    try {
      zipBuf = _backupDecrypt(fileBuf, passphrase);
    } catch {
      return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.WRONG_PASSPHRASE);
    }

    // Write zip to temp file and extract
    tmpDir = fs.mkdtempSync(nodep.join(os.tmpdir(), 'orbit-import-'));
    const tmpZip = nodep.join(tmpDir, 'backup.zip');
    fs.writeFileSync(tmpZip, zipBuf);
    try {
      await extract(tmpZip, { dir: tmpDir });
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
      return classifyBackupImportArchiveError(err);
    }
    fs.unlinkSync(tmpZip);

    // Read manifest
    const manifestPath = nodep.join(tmpDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
      return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.MISSING_MANIFEST);
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
      return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.INVALID_MANIFEST);
    }
    const manifestError = classifyBackupImportManifest(manifest);
    if (manifestError) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
      return manifestError;
    }

    // Count vault entries (decrypt with backed-up vault-key)
    let vaultEntryCount = 0;
    const backupVaultPath  = nodep.join(tmpDir, 'vault.json');
    const backupVaultKey   = nodep.join(tmpDir, 'vault-key');
    if (fs.existsSync(backupVaultPath) && fs.existsSync(backupVaultKey)) {
      try {
        const { loadVault: _lv } = await import('../src/vault.js');
        // Temporarily swap vault paths to read backup vault
        const origKey  = process.env._ORBIT_VAULT_KEY_OVERRIDE;
        const origVault = process.env._ORBIT_VAULT_OVERRIDE;
        process.env._ORBIT_VAULT_KEY_OVERRIDE   = backupVaultKey;
        process.env._ORBIT_VAULT_OVERRIDE = backupVaultPath;
        try {
          // Use low-level approach since vault.js reads from fixed paths
          const crypto = require('node:crypto');
          const vaultEnc  = JSON.parse(fs.readFileSync(backupVaultPath, 'utf8'));
          const vaultPass = fs.readFileSync(backupVaultKey, 'utf8').trim();
          const salt = Buffer.from(vaultEnc.salt, 'hex');
          const iv   = Buffer.from(vaultEnc.iv,   'hex');
          const tag  = Buffer.from(vaultEnc.tag,  'hex');
          const enc  = Buffer.from(vaultEnc.data, 'hex');
          const key  = crypto.scryptSync(vaultPass, salt, 32, { N: 16384, r: 8, p: 1 });
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAuthTag(tag);
          const dec  = Buffer.concat([decipher.update(enc), decipher.final()]);
          const vaultData = JSON.parse(dec.toString('utf8'));
          vaultEntryCount = Object.keys(vaultData.secrets || {}).length;
        } finally {
          if (origKey !== undefined) process.env._ORBIT_VAULT_KEY_OVERRIDE = origKey;
          else delete process.env._ORBIT_VAULT_KEY_OVERRIDE;
          if (origVault !== undefined) process.env._ORBIT_VAULT_OVERRIDE = origVault;
          else delete process.env._ORBIT_VAULT_OVERRIDE;
        }
      } catch { /* vault unreadable — skip */ }
    }

    // Count context files
    const globalDir  = nodep.join(tmpDir, 'global');
    const projectsDir = nodep.join(tmpDir, 'projects');
    let contextFileCount = 0;
    function countFiles(dir) {
      if (!fs.existsSync(dir)) return;
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.isDirectory()) countFiles(nodep.join(dir, item.name));
        else contextFileCount++;
      }
    }
    countFiles(globalDir);
    countFiles(projectsDir);

    // Check which projects already exist
    const { loadConfig } = await import('../src/config.js');
    const currentConfig   = loadConfig();
    const currentSlugs    = new Set(Object.keys(currentConfig.projects || {}));
    const backupSlugsAll  = manifest.projectSlugs || [];
    const slugsToSkip     = backupSlugsAll.filter(s => currentSlugs.has(s));
    const slugsToAdd      = backupSlugsAll.filter(s => !currentSlugs.has(s));

    // Check which vault entries already exist
    let vaultSkipCount = 0;
    try {
      const { listSecrets, isVaultInitialized } = await import('../src/vault.js');
      if (isVaultInitialized()) {
        const existing = new Set(listSecrets().map(s => s.service));
        // Re-read backup vault secrets
        const backupVaultPath2 = nodep.join(tmpDir, 'vault.json');
        const backupVaultKey2  = nodep.join(tmpDir, 'vault-key');
        if (fs.existsSync(backupVaultPath2) && fs.existsSync(backupVaultKey2)) {
          const crypto   = require('node:crypto');
          const vaultEnc  = JSON.parse(fs.readFileSync(backupVaultPath2, 'utf8'));
          const vaultPass = fs.readFileSync(backupVaultKey2, 'utf8').trim();
          const salt = Buffer.from(vaultEnc.salt, 'hex');
          const iv   = Buffer.from(vaultEnc.iv,   'hex');
          const tag  = Buffer.from(vaultEnc.tag,  'hex');
          const enc  = Buffer.from(vaultEnc.data, 'hex');
          const key  = crypto.scryptSync(vaultPass, salt, 32, { N: 16384, r: 8, p: 1 });
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAuthTag(tag);
          const dec  = Buffer.concat([decipher.update(enc), decipher.final()]);
          const vaultData = JSON.parse(dec.toString('utf8'));
          for (const k of Object.keys(vaultData.secrets || {})) {
            if (existing.has(k)) vaultSkipCount++;
          }
        }
      }
    } catch { /* vault not initialized on this machine */ }

    return {
      ok:               true,
      tmpDir,
      orbitVersion:     manifest.orbitVersion,
      exportedAt:       manifest.exportedAt,
      projectCount:     backupSlugsAll.length,
      vaultEntryCount,
      contextFileCount,
      slugsToAdd,
      slugsToSkip,
      vaultSkipCount,
      vaultNewCount:    vaultEntryCount - vaultSkipCount,
    };
  } catch {
    if (tmpDir) {
      try { require('node:fs').rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    return backupImportError(BACKUP_IMPORT_ERROR_CLASSES.INVALID_ARCHIVE);
  }
});

/** Import step 3: apply the merge */
ipcMain.handle('backup:importApply', async (_e, tmpDir) => {
  try {
    const fs    = require('node:fs');
    const nodep = require('node:path');

    const { loadConfig, saveConfig } = await import('../src/config.js');
    const { isVaultInitialized } = await import('../src/vault.js');

    const currentConfig = loadConfig();
    const currentSlugs  = new Set(Object.keys(currentConfig.projects || {}));

    // Read backup config
    const backupConfigPath = nodep.join(tmpDir, 'config.json');
    if (!fs.existsSync(backupConfigPath)) {
      return { ok: false, error: 'Backup config.json missing from extracted archive' };
    }
    const backupConfig  = JSON.parse(fs.readFileSync(backupConfigPath, 'utf8'));
    const backupProjects = backupConfig.projects || {};

    const pathWarnings   = [];
    let   projectsAdded  = 0;
    let   colorsUpdated  = 0;

    // Merge projects — add new slugs; restore color/colorIndex for existing ones
    for (const [slug, proj] of Object.entries(backupProjects)) {
      if (!currentConfig.projects) currentConfig.projects = {};
      if (currentSlugs.has(slug)) {
        // Restore color/colorIndex for existing projects from backup
        if (proj.color && currentConfig.projects[slug]) {
          currentConfig.projects[slug].color = proj.color;
          if (proj.colorIndex !== undefined) currentConfig.projects[slug].colorIndex = proj.colorIndex;
          colorsUpdated++;
        }
        continue;
      }
      currentConfig.projects[slug] = proj;
      projectsAdded++;
      // Check if the path exists on this machine
      if (!proj.path || !fs.existsSync(proj.path)) {
        pathWarnings.push({ slug, path: proj.path || '(none)' });
      }
    }

    // Merge settings (non-destructive: only copy keys not already present)
    const settingsKeys = ['settings'];
    for (const k of settingsKeys) {
      if (backupConfig[k] && !currentConfig[k]) {
        currentConfig[k] = backupConfig[k];
      }
    }

    if (projectsAdded > 0 || colorsUpdated > 0) saveConfig(currentConfig);

    // Copy global context files (never overwrite)
    let contextFilesAdded = 0;
    const backupGlobal = nodep.join(tmpDir, 'global');
    if (fs.existsSync(backupGlobal)) {
      function mergeDir(srcDir, destDir) {
        fs.mkdirSync(destDir, { recursive: true });
        for (const item of fs.readdirSync(srcDir, { withFileTypes: true })) {
          const src  = nodep.join(srcDir,  item.name);
          const dest = nodep.join(destDir, item.name);
          if (item.isDirectory()) {
            mergeDir(src, dest);
          } else if (!fs.existsSync(dest)) {
            fs.copyFileSync(src, dest);
            contextFilesAdded++;
          }
        }
      }
      mergeDir(backupGlobal, globalContextDir);
    }

    // Copy per-project context files (only for projects that were added and have a valid path)
    const backupProjectsDir = nodep.join(tmpDir, 'projects');
    if (fs.existsSync(backupProjectsDir)) {
      for (const slug of fs.readdirSync(backupProjectsDir)) {
        const proj = currentConfig.projects?.[slug];
        if (!proj?.path || !fs.existsSync(proj.path)) continue; // skip if path doesn't exist
        const backupCtxDir = nodep.join(backupProjectsDir, slug, 'context');
        if (!fs.existsSync(backupCtxDir)) continue;
        const destCtxDir = nodep.join(proj.path, proj.context_dir || 'context');
        function mergeDir2(srcDir, destDir) {
          fs.mkdirSync(destDir, { recursive: true });
          for (const item of fs.readdirSync(srcDir, { withFileTypes: true })) {
            const src  = nodep.join(srcDir,  item.name);
            const dest = nodep.join(destDir, item.name);
            if (item.isDirectory()) {
              mergeDir2(src, dest);
            } else if (!fs.existsSync(dest)) {
              fs.copyFileSync(src, dest);
              contextFilesAdded++;
            }
          }
        }
        mergeDir2(backupCtxDir, destCtxDir);
      }
    }

    // Merge vault entries (skip existing keys)
    let vaultEntriesAdded = 0;
    const backupVaultPath = nodep.join(tmpDir, 'vault.json');
    const backupVaultKey  = nodep.join(tmpDir, 'vault-key');
    if (fs.existsSync(backupVaultPath) && fs.existsSync(backupVaultKey) && isVaultInitialized()) {
      try {
        const { listSecrets } = await import('../src/vault.js');
        const existing = new Set(listSecrets().map(s => s.service));
        const crypto   = require('node:crypto');
        const vaultEnc  = JSON.parse(fs.readFileSync(backupVaultPath, 'utf8'));
        const vaultPass = fs.readFileSync(backupVaultKey, 'utf8').trim();
        const salt = Buffer.from(vaultEnc.salt, 'hex');
        const iv   = Buffer.from(vaultEnc.iv,   'hex');
        const tag  = Buffer.from(vaultEnc.tag,  'hex');
        const enc  = Buffer.from(vaultEnc.data, 'hex');
        const key  = crypto.scryptSync(vaultPass, salt, 32, { N: 16384, r: 8, p: 1 });
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const dec  = Buffer.concat([decipher.update(enc), decipher.final()]);
        const backupVault = JSON.parse(dec.toString('utf8'));
        for (const [service, entry] of Object.entries(backupVault.secrets || {})) {
          if (!existing.has(service)) {
            // Vault WRITE — proxied to the server child (#2168).
            await _vaultServerSetSecret(service, entry.key, entry.label, entry.projects);
            vaultEntriesAdded++;
          }
        }
      } catch { /* vault merge failed — non-fatal */ }
    }

    // Clean up temp dir
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch { /* best-effort */ }

    return { ok: true, projectsAdded, vaultEntriesAdded, contextFilesAdded, pathWarnings };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('backup:createMissingDirs', async (_e, paths) => {
  const fs = require('node:fs');
  const results = [];
  for (const p of paths) {
    try {
      fs.mkdirSync(p, { recursive: true });
      results.push({ path: p, ok: true });
    } catch (err) {
      results.push({ path: p, ok: false, error: _ipcUserFacingError(err, 'backup-create-dir') });
    }
  }
  return results;
});

ipcMain.handle('disk:getConfig', async () => {
  try {
    const cfgPath = isSandbox ? sandboxOrbitPath('config.json') : configPath;
    const raw = await fsp.readFile(cfgPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
});

ipcMain.handle('disk:getProjects', async () => {
  try {
    const cfgPath = isSandbox ? sandboxOrbitPath('config.json') : configPath;
    const raw = await fsp.readFile(cfgPath, 'utf8');
    return JSON.parse(raw).projects || {};
  } catch {
    return {};
  }
});

ipcMain.handle('disk:setProjectField', async (_e, slug, field, value) => {
  try {
    if (isSandbox) {
      const cfgPath = sandboxOrbitPath('config.json');
      let config;
      try { config = JSON.parse(await fsp.readFile(cfgPath, 'utf8')); } catch { config = { projects: {} }; }
      if (!config.projects?.[slug]) return false;
      if (value === null || value === undefined || value === '') {
        delete config.projects[slug][field];
      } else {
        config.projects[slug][field] = value;
      }
      await fsp.writeFile(cfgPath, JSON.stringify(config, null, 2), 'utf8');
      return true;
    }
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const config = loadConfig();
    if (!config.projects?.[slug]) return false;
    if (value === null || value === undefined || value === '') {
      delete config.projects[slug][field];
    } else {
      config.projects[slug][field] = value;
    }
    saveConfig(config);
    return true;
  } catch {
    return false;
  }
});

// ── File watcher for Preview live-reload ──
// Watches a project directory for file changes, sends events to renderer.
// Uses chokidar (already a dependency). One watcher per slug.
const _fileWatchers = new Map(); // slug → chokidar.FSWatcher

ipcMain.handle('filewatch:start', async (_e, slug, projectPath) => {
  if (_fileWatchers.has(slug)) return true; // already watching
  try {
    const chokidar = await import('chokidar');
    const watcher = chokidar.watch(projectPath, {
      persistent: true,
      ignoreInitial: true,
      // Chokidar v4 no longer expands glob watch patterns. Use a segment-aware
      // predicate so preview live-reload never descends into Orbit's own warm
      // worktree pool (or its private node_modules trees) on Windows.
      ignored: previewFilewatchIgnored,
      ignorePermissionErrors: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    });
    let debounceTimer = null;
    const notify = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        try {
          if (win && !win.isDestroyed()) {
            win.webContents.send('filewatch:changed', slug);
          }
        } catch { /* window destroyed */ }
      }, 500);
    };
    watcher.on('change', notify);
    watcher.on('add', notify);
    watcher.on('unlink', notify);
    watcher.on('error', (err) => {
      orbitStartupLog(`[watcher] project watcher error (${slug}): ${err?.message || err}`);
    });
    _fileWatchers.set(slug, watcher);
    return true;
  } catch (err) {
    console.warn('[filewatch] Failed to start watcher for', slug, err.message);
    return false;
  }
});

ipcMain.handle('filewatch:stop', async (_e, slug) => {
  const watcher = _fileWatchers.get(slug);
  if (watcher) {
    await watcher.close();
    _fileWatchers.delete(slug);
  }
  return true;
});

ipcMain.handle('disk:getQueue', async (_e, project) => {
  if (isSandbox) return [];
  try {
    const { initQueue, getAll } = await import('../src/queue.js');
    await initQueue();
    return getAll(project);
  } catch {
    return [];
  }
});

ipcMain.handle('disk:getContextFiles', async (_e, project) => {
  try {
    const cfgPath = isSandbox ? sandboxOrbitPath('config.json') : configPath;
    const raw = await fsp.readFile(cfgPath, 'utf8');
    const config = JSON.parse(raw);
    const proj = config.projects?.[project];
    if (!proj) return [];
    const contextDir = join(proj.path, proj.context_dir || 'context');
    const files = await fsp.readdir(contextDir);
    const mdFiles = files.filter(f => f.endsWith('.md'));
    const result = [];
    for (const name of mdFiles) {
      try {
        const content = await fsp.readFile(join(contextDir, name), 'utf8');
        result.push({ name, content });
      } catch { /* skip unreadable files */ }
    }
    return result;
  } catch {
    return [];
  }
});

ipcMain.handle('disk:getGlobalContext', async () => {
  try {
    const gcDir = isSandbox ? sandboxOrbitPath('global') : globalContextDir;
    const files = await fsp.readdir(gcDir);
    const mdFiles = files.filter(f => f.endsWith('.md'));
    const result = [];
    for (const name of mdFiles) {
      try {
        const content = await fsp.readFile(join(gcDir, name), 'utf8');
        result.push({ name, content });
      } catch { /* skip */ }
    }
    return result;
  } catch {
    return [];
  }
});

ipcMain.handle('disk:getVaultSecret', async (_e, key) => {
  if (isSandbox) return null;
  try {
    const { getSecret } = await import('../src/vault.js');
    return getSecret(key) ?? null;
  } catch {
    return null;
  }
});

ipcMain.handle('disk:getCompletionLog', async (_e, project) => {
  try {
    const cfgPath = isSandbox ? sandboxOrbitPath('config.json') : configPath;
    const raw = await fsp.readFile(cfgPath, 'utf8');
    const config = JSON.parse(raw);
    const proj = config.projects?.[project];
    if (!proj) return '';
    const logFile = join(proj.path, proj.completion_log || 'COMPLETION_LOG.md');
    return await fsp.readFile(logFile, 'utf8');
  } catch {
    return '';
  }
});

// ── Vault writes — proxy to the server child (#2168) ─────────────
// The server child is the SOLE owner of vault WRITES. Electron main must
// never call initVault / setSecret / deleteSecret / rekeyVault / writePin
// directly: a second writer means a second master-password cache, and an
// unsynchronised second cache is the vault key-drift bug
// (context/audits/audit-vault-key-drift.md; incidents 05-04/05-15/05-16-17).
// Every main-side vault WRITE goes through these helpers, which call the
// localhost-only HTTP API the server child already exposes. Reads stay
// local — reads cannot drift the key.
// Documented exception: setup:initConfig may call initVault() directly, but
// ONLY when the server child is not yet online (the setup wizard runs before
// the server exists). When the server IS online it routes through the proxy.
// That direct init is create-only and therefore drift-impossible.
// The vault route's error field is a boolean (`{ error: true, code, message }`).
// Reading `json.error` turned that into the startup line "→ true".
function _vaultServerFailureText(json, status) {
  if (json && typeof json.message === 'string' && json.message.trim()) return json.message.trim();
  if (json && typeof json.code === 'string' && json.code.trim()) return json.code.trim();
  if (json && typeof json.error === 'string' && json.error.trim()) return json.error.trim();
  return `HTTP ${status}`;
}

function _vaultResponseIsMissing(json, status) {
  return status === 404 || (json && json.code === 'VAULT_NOT_FOUND');
}

async function _vaultServerRequest(method, path, body) {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(`http://127.0.0.1:${port}${path}`, opts);
  let json = null;
  try { json = await resp.json(); } catch { /* non-JSON / empty body */ }
  _sivantsVaultHttpReady = true;
  if (!resp.ok) {
    const err = new Error(`vault ${method} ${path} → ${_vaultServerFailureText(json, resp.status)}`);
    err.status = resp.status;
    err.code = json && typeof json.code === 'string' ? json.code : null;
    if (_vaultResponseIsMissing(json, resp.status)) err.vaultMissing = true;
    throw err;
  }
  return json || { ok: true };
}
// Create-only vault init via the server child. Idempotent — safe to call
// before every write; the server no-ops if the vault already exists.
function _vaultServerInit() {
  return _vaultServerRequest('POST', '/api/vault/init');
}
// setSecret via the server child.
function _vaultServerSetSecret(service, key, label, projects) {
  const body = { key };
  if (label    !== undefined) body.label    = label;
  if (projects !== undefined) body.projects = projects;
  return _vaultServerRequest('POST', `/vault/${encodeURIComponent(service)}`, body).then((result) => {
    if (_memtraceLicenseCacheServices.has(String(service))) _invalidateMemtraceLicenseCaches();
    return result;
  });
}
// getSecret via the server child. Returns null for absent keys.
async function _vaultServerGetSecret(service) {
  try {
    const result = await _vaultServerRequest('GET', `/vault/${encodeURIComponent(service)}`);
    _sivantsVaultHttpReady = true;
    return result?.key || null;
  } catch (err) {
    // A missing key is an empty read. HTTP 404 and VAULT_NOT_FOUND are that
    // case; the older "not found in vault" phrase stays for callers that
    // already treated it as null. Anything else is a real failure.
    if (err?.vaultMissing || err?.status === 404 || err?.code === 'VAULT_NOT_FOUND') return null;
    if (String(err?.message || '').includes('not found in vault')) return null;
    throw err;
  }
}
// deleteSecret via the server child.
function _vaultServerDeleteSecret(service, sessionReason = null) {
  const suffix = sessionReason ? `?session_reason=${encodeURIComponent(sessionReason)}` : '';
  return _vaultServerRequest('DELETE', `/vault/${encodeURIComponent(service)}${suffix}`).then((result) => {
    if (_memtraceLicenseCacheServices.has(String(service))) _invalidateMemtraceLicenseCaches();
    return result;
  });
}

// ── First-run: generate secret + show QR modal (#116) ────────
async function handleFirstRun(parentWindow) {
  const { randomBytes } = await import('node:crypto');
  const secret = randomBytes(32).toString('hex');

  // Initialize vault and store secret — via the server child (#2168).
  // Main performs no direct vault writes; it proxies to the server's
  // localhost vault API so only one process owns the write-capable cache.
  try {
    await _vaultServerInit();
    await _vaultServerSetSecret('mobileSecret', secret, 'Mobile Wake Secret');
  } catch (err) {
    console.error('[Orbit] Failed to initialize vault:', err.message);
    return;
  }

  // Generate QR code as data URL
  let qrDataUrl = '';
  try {
    const QRCode = (await import('qrcode')).default || await import('qrcode');
    qrDataUrl = await QRCode.toDataURL(secret, { width: 256, margin: 2 });
  } catch (err) {
    console.warn('[Orbit] QR code generation failed (qrcode package may not be installed):', err.message);
    // Continue without QR — user can still copy the text
  }

  // Show modal via webContents.executeJavaScript
  const modalJs = `
    (function() {
      if (document.getElementById('orbit-first-run-modal')) return;
      const overlay = document.createElement('div');
      overlay.id = 'orbit-first-run-modal';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;';
      const card = document.createElement('div');
      card.style.cssText = 'background:#fbf9f4;border-radius:20px;padding:40px;max-width:420px;width:90%;text-align:center;box-shadow:0 24px 48px rgba(0,0,0,0.15);';
      card.innerHTML = \`
        <h2 style="font-size:22px;font-weight:800;color:#1b1c19;margin:0 0 8px">Pair your mobile device</h2>
        <p style="font-size:13px;color:#554336;margin:0 0 24px">Scan this QR code with your mobile Orbit app to enable remote wake.</p>
        \${${JSON.stringify(qrDataUrl)} ? '<img src="${qrDataUrl.replace(/"/g, '\\"')}" style="width:200px;height:200px;margin:0 auto 20px;display:block;border-radius:12px;" alt="QR Code"/>' : '<p style="color:#887364;font-size:12px;margin:0 0 20px">(QR code unavailable — copy the secret below)</p>'}
        <div style="position:relative;margin:0 0 24px">
          <input id="orbit-fr-secret" readonly value="${secret}" style="width:100%;padding:10px 40px 10px 12px;border:1px solid #dbc2b0;border-radius:10px;font-family:monospace;font-size:11px;background:#f5f3ee;color:#1b1c19;box-sizing:border-box;"/>
          <button onclick="navigator.clipboard.writeText('${secret}');this.textContent='✓'" style="position:absolute;right:6px;top:50%;transform:translateY(-50%);border:none;background:#8d4b00;color:white;border-radius:6px;padding:4px 10px;font-size:11px;cursor:pointer">Copy</button>
        </div>
        <button id="orbit-fr-dismiss" style="padding:10px 28px;border-radius:10px;border:1px solid #dbc2b0;background:#fbf9f4;cursor:pointer;font-size:14px;font-weight:600;color:#8d4b00;transition:background 0.12s">Set up later</button>
      \`;
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      document.getElementById('orbit-fr-dismiss').onclick = function() { overlay.remove(); };
      overlay.onclick = function(e) { if (e.target === overlay) overlay.remove(); };
    })();
  `;

  try {
    await parentWindow.webContents.executeJavaScript(modalJs);
  } catch (err) {
    console.error('[Orbit] Failed to show first-run modal:', err.message);
  }
}

// ── IPC: Sivants account + relay ─────────────────────────────
const SIVANTS_API = 'https://api.sivants.com';
let _sivantsNodeProvisionAttempt = 0;

// Helper: get/set sivants config in orbit config
async function _loadSivantsConfig() {
  const { loadConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  return cfg.sivants || {};
}
async function _saveSivantsConfig(sivants) {
  const { loadConfig, saveConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  cfg.sivants = sivants;
  saveConfig(cfg);
}

function _normalizeSivantsAccount(account = {}, fallback = {}) {
  const source = account?.account || account || {};
  const fallbackEmail = String(fallback.email || '').trim();
  const email = String(source.email || fallbackEmail || '').trim();
  const name = String(source.name || fallback.name || (email ? email.split('@')[0] : '')).trim();
  const accountId = String(source.id || source.accountId || fallback.accountId || '').trim();
  const termsVersion = String(account?.terms_version || account?.termsVersion || source.terms_version || source.termsVersion || '').trim() || null;
  const termsAcceptedAt = account?.terms_accepted_at || account?.termsAcceptedAt || source.terms_accepted_at || source.termsAcceptedAt || null;
  return {
    email,
    name,
    accountId,
    tier: source.tier || source.plan || fallback.tier || 'Free',
    trial: source.trial || fallback.trial || null,
    comp_tier: source.comp_tier || fallback.comp_tier || null,
    comp_expires_at: source.comp_expires_at || fallback.comp_expires_at || null,
    apollo_access: source.apollo_access || fallback.apollo_access || null,
    is_admin: source.is_admin ?? source.account?.is_admin ?? fallback.is_admin ?? false,
    terms_version: termsVersion,
    terms_accepted_at: termsAcceptedAt,
  };
}

// Helper: store/retrieve JWT from vault
async function _setSivantsVaultKeyLegacy(service, value) {
  try {
    // Proxy to the server child (#2168) — main performs no direct vault
    // writes. _vaultServerInit() is create-only + idempotent: it ensures
    // the vault exists (fresh install) before the secret is written.
    await _vaultServerInit();
    await _vaultServerSetSecret(service, value, service);
  } catch { /* ignore */ }
}
async function _setSivantsVaultKey(service, value) {
  const secretName = String(service || '').trim();
  if (!secretName) throw new Error('missing Sivants vault service name');
  const shouldDelete = value === null || value === undefined || String(value) === '';
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  await _waitForVaultReady(15_000);

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await _vaultServerInit();
      if (shouldDelete) {
        try {
          await _vaultServerDeleteSecret(secretName, secretName === 'sivants-jwt' ? 'explicit-logout' : null);
        } catch (err) {
          if (!String(err?.message || '').includes('not found')) throw err;
        }
        orbitStartupLog(`[sivants] vault key cleared: ${secretName}`);
      } else {
        await _vaultServerSetSecret(secretName, value, secretName);
        orbitStartupLog(`[sivants] vault key stored: ${secretName}`);
      }
      _sivantsVaultReadBackoff.recordSuccess(secretName);
      return true;
    } catch (err) {
      lastErr = err;
      orbitStartupLog(`[sivants] vault write failed via server for ${secretName} (attempt ${attempt}/2): ${err?.message}`);
      if (attempt === 1) await delay(500);
    }
  }
  orbitStartupLog(`[sivants] ERROR writing vault key ${secretName}: ${lastErr?.message}`);
  throw lastErr || new Error(`vault write failed for ${secretName}`);
}

async function _getSivantsVaultKeyLegacy(service) {
  try {
    const { getSecret, isVaultInitialized } = await import('../src/vault.js');
    if (!isVaultInitialized()) return null;
    // getSecret (src/vault.js:227) returns entry.key directly — the raw string.
    // Previously we did `s?.key` as if getSecret returned {key: ...}, which made
    // this function ALWAYS return null because strings don't have a .key prop.
    // Net effect: every sivants:getAccount / generateApiKey / tunnel call acted
    // as if the user was logged out, which silently suppressed onboarding
    // (guard at dashboard.html:31945-31950 sets _skipOnboarding=true).
    return getSecret(service) || null;
  } catch { return null; }
}

async function _getSivantsVaultKeyLocal(service) {
  const secretName = String(service || '').trim();
  if (!secretName) return null;
  const { primeMasterPasswordCache } = await import('../src/vault-key.js');
  const { getSecret, isVaultInitialized } = await import('../src/vault.js');
  if (!isVaultInitialized()) await primeMasterPasswordCache();
  if (!isVaultInitialized()) return null;
  return getSecret(secretName) || null;
}

async function _getSivantsVaultKeyAttempt(service) {
  const secretName = String(service || '').trim();
  if (!secretName) return { value: null, deferred: false };

  const vaultState = await awaitVaultReady({ reason: `Sivants identity read: ${secretName}` });
  if (!vaultState?.ok) {
    orbitStartupLog(`[sivants] vault identity read deferred for ${secretName}: ${vaultState?.reason || 'vault not ready'}`);
    return { value: null, deferred: true };
  }

  const serverState = getServerState();
  if (serverState === 'online' || serverState === 'degraded') {
    try {
      const value = await _vaultServerGetSecret(secretName);
      // Null here is a missing key (404 / VAULT_NOT_FOUND), not a failed read.
      return { value, deferred: false, missing: value == null };
    } catch (err) {
      const transient = isTransientSivantsVaultHttpFailure({
        serverState,
        vaultRouteReady: _sivantsVaultHttpReady,
        errorMessage: err?.message,
      });
      orbitStartupLog(`[sivants] vault read via server ${transient ? 'not ready' : 'failed'} for ${secretName}: ${err?.message}`);
      if (transient) {
        return { value: null, deferred: true };
      }
    }
  }

  try {
    return { value: await _getSivantsVaultKeyLocal(secretName), deferred: false };
  } catch (err) {
    orbitStartupLog(`[sivants] vault read failed for ${secretName}: ${err?.message}`);
    return { value: null, deferred: false };
  }
}

async function _getSivantsVaultKey(service) {
  const secretName = String(service || '').trim();
  if (!secretName) return null;
  if (!_sivantsVaultReadBackoff.canAttempt(secretName)) return null;
  if (_sivantsVaultReadInflight.has(secretName)) return _sivantsVaultReadInflight.get(secretName);
  const pending = _getSivantsVaultKeyAttempt(secretName)
    .then(({ value, deferred, missing }) => {
      if (deferred) return null;
      if (value) _sivantsVaultReadBackoff.recordSuccess(secretName);
      else if (!missing) _sivantsVaultReadBackoff.recordFailure(secretName);
      return value || null;
    })
    .catch(err => {
      _sivantsVaultReadBackoff.recordFailure(secretName);
      orbitStartupLog(`[sivants] vault read deferred for ${secretName}: ${err?.message || err}`);
      return null;
    })
    .finally(() => _sivantsVaultReadInflight.delete(secretName));
  _sivantsVaultReadInflight.set(secretName, pending);
  return pending;
}

async function _getCurrentSivantsApiKey() {
  return (await _getSivantsVaultKey('SIVANTS_API_KEY'))
    || (await _getSivantsVaultKey('sivants-api-key'))
    || null;
}

async function _restartMemtraceDaemonForLicenseChange(reason) {
  if (_memtraceLicenseRestartPromise) return _memtraceLicenseRestartPromise;
  _memtraceLicenseRestartPromise = (async () => {
    const enabled = await _readMemtraceEnabledState();
    if (!enabled) return { ok: false, skipped: 'disabled' };
    const running = _memtraceChild || _memtraceDaemonState.status === 'healthy' || _memtraceStatus.state === 'healthy' || _memtraceStatus.state === 'indexed' || _memtraceStatus.state === 'indexing';
    if (!running) return { ok: false, skipped: 'not-running' };
    orbitStartupLog(`[memtrace-license] restarting Memtrace through lifecycle after ${reason}`);
    const lifecycle = _memtraceLifecycle;
    if (!lifecycle) return { ok: false, skipped: 'lifecycle-unavailable' };
    lifecycle.clearFallbackAutoStartTimer();
    _memtraceAutoStartFired = false;
    _memtraceAutoStartPromise = null;
    _memtraceStatus = { ..._memtraceStatus, state: 'starting', lastPollAt: Date.now(), lastError: null };
    lifecycle.pushStatus();
    try {
      await lifecycle.stopDaemon();
    } catch (err) {
      orbitStartupLog(`[memtrace-license] stop failed during license restart (non-fatal): ${err.message}`);
    }
    await lifecycle.startDaemon();
    return { ok: true };
  })().finally(() => {
    _memtraceLicenseRestartPromise = null;
  });
  return _memtraceLicenseRestartPromise;
}

function _ensureMemtraceLicenseRefresher() {
  if (_memtraceLicenseRefresher) return _memtraceLicenseRefresher;
  _memtraceLicenseRefresher = new MemtraceLicenseRefresher({
    apiBaseUrl: SIVANTS_API,
    getJwt: () => _getSivantsVaultKey('sivants-jwt'),
    getCached: ({ allowExpired = false } = {}) => readMemtraceServerLicenseFromVault(getSecret, Date.now(), { allowExpired }),
    setCached: async (serialized) => {
      await _vaultServerInit();
      await _vaultServerSetSecret(MEMTRACE_SERVER_LICENSE_SERVICE, serialized, 'Memtrace server license');
    },
    clearCached: async () => {
      try {
        await _vaultServerDeleteSecret(MEMTRACE_SERVER_LICENSE_SERVICE);
      } catch (err) {
        if (!String(err?.message || '').includes('not found')) throw err;
      }
    },
    fetchImpl: fetch,
    log: orbitStartupLog,
    onLicenseStored: async () => {
      if (!_memtraceLastStartedWithLicense) {
        await _restartMemtraceDaemonForLicenseChange('server license fetch');
      }
    },
    onLicenseRevoked: async () => {
      if (_memtraceLastStartedWithLicense) {
        await _restartMemtraceDaemonForLicenseChange('server license revocation');
      }
    },
  });
  return _memtraceLicenseRefresher;
}

function _startMemtraceLicenseRefresh() {
  try {
    _ensureMemtraceLicenseRefresher().start();
  } catch (err) {
    orbitStartupLog(`[memtrace-license] refresher start failed: ${err?.message || err}`);
  }
}

async function _getLocalSivantsNodeId() {
  return (await _getSivantsVaultKey('SIVANTS_NODE_ID')) || null;
}

async function _getSivantsProvisioningError() {
  const raw = await _getSivantsVaultKey('SIVANTS_NODE_PROVISIONING_ERROR');
  return normalizeStoredNodeProvisioningDiagnostic(raw);
}

async function _persistSivantsProvisioningError(error, details = {}) {
  const diagnostic = buildNodeProvisioningDiagnostic(error, details);
  await _setSivantsVaultKey('SIVANTS_NODE_PROVISIONING_ERROR', JSON.stringify(diagnostic));
  if (error && typeof error === 'object') error.provisioningDiagnostic = diagnostic;
  return diagnostic;
}

async function _clearSivantsProvisioningError() {
  await _setSivantsVaultKey('SIVANTS_NODE_PROVISIONING_ERROR', '');
}

function _nodeIdFromRecord(node = {}) {
  return node.node_id || node.nodeId || node.id || node.nodeID || '';
}

function _normalizeSivantsNode(node = {}) {
  return {
    ...node,
    node_id: _nodeIdFromRecord(node),
    node_name: node.node_name || node.nodeName || node.label || node.name || '',
    tunnel_url: node.tunnel_url || node.tunnelUrl || node.url || node.subdomain || '',
    // Unique per-row key id (the api_keys.id row) when the server provides it.
    // node_id alone is NOT unique: legacy rows all share the same sentinel
    // (legacy_<account> / tunnel subdomain), which armed every row's Remove
    // confirm together and 404'd the revoke.
    api_key_id: node.api_key_id || node.apiKeyId || node.key_id || node.keyId || null,
  };
}

function _normalizeSivantsHeartbeatNode(node = {}) {
  return {
    node_id: _nodeIdFromRecord(node),
    node_name: node.node_name || node.nodeName || node.label || node.name || '',
    online: node.online === true,
    last_seen_at: node.last_seen_at || node.lastSeenAt || node.last_seen || node.lastSeen || null,
    application_version: node.application_version || node.applicationVersion || null,
    protocol_min: node.protocol_min ?? node.protocolMin ?? null,
    protocol_max: node.protocol_max ?? node.protocolMax ?? null,
    negotiated_protocol: node.negotiated_protocol ?? node.negotiatedProtocol ?? null,
    platform: node.platform || null,
    environment: node.environment || null,
    distro_metadata_id: node.distro_metadata_id || node.distroMetadataId || null,
    distribution: node.distribution || null,
    distribution_version: node.distribution_version || node.distributionVersion || null,
    architecture: node.architecture || null,
    systemd: node.systemd && typeof node.systemd === 'object' ? { ...node.systemd } : null,
    capabilities: Array.isArray(node.capabilities) ? [...node.capabilities] : [],
    connection_generation: node.connection_generation ?? node.connectionGeneration ?? 0,
    setup_state: node.setup_state || node.setupState || 'unknown',
    credential_state: node.credential_state || node.credentialState || 'unknown',
    compatibility_state: node.compatibility_state || node.compatibilityState || 'unknown',
    update_state: node.update_state || node.updateState || 'unknown',
    operation_result: node.operation_result || node.operationResult || null,
    node_sync_status: node.node_sync_status || node.nodeSyncStatus || null,
    _key: node._key || '',
  };
}

function _extractSivantsNodeList(payload) {
  if (Array.isArray(payload)) return payload;
  const candidate = payload?.nodes || payload?.data || [];
  if (Array.isArray(candidate)) return candidate;
  if (candidate && typeof candidate === 'object') {
    return Object.entries(candidate).map(([key, value]) => ({ ...(value && typeof value === 'object' ? value : {}), _key: key }));
  }
  if (payload && typeof payload === 'object') {
    return Object.entries(payload)
      .filter(([, value]) => value && typeof value === 'object')
      .map(([key, value]) => ({ ...value, _key: key }));
  }
  return [];
}

async function _refreshPromptNumberAuthorityRuntime() {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const response = await fetch(`${canonicalLocalOrigin(port)}/api/internal/prompt-number-authority/refresh`, {
    method: 'POST',
    signal: AbortSignal.timeout(5_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok !== true) {
    throw new Error(payload.error || `Numbering authority refresh failed (${response.status})`);
  }
  return payload;
}

async function _bootstrapPromptNumberPrimaryIfSingleNode(jwt) {
  const localNodeId = String(await _getLocalSivantsNodeId() || '').trim().toLowerCase();
  const apiKey = await _getCurrentSivantsApiKey();
  if (!jwt || !apiKey || !localNodeId) return { ok: false, skipped: 'credentials-unavailable' };
  const rosterResponse = await fetch(`${SIVANTS_API}/api/nodes`, {
    headers: { 'Authorization': `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await rosterResponse.json().catch(() => ({}));
  if (!rosterResponse.ok) throw new Error(payload.error || payload.message || `Failed to load account nodes (${rosterResponse.status})`);
  const nodes = _extractSivantsNodeList(payload).map(_normalizeSivantsNode);
  const candidate = promptNumberPrimaryBootstrapCandidate(nodes, localNodeId);
  if (!candidate) return { ok: true, skipped: 'not-single-unassigned-local-node' };

  const primaryResponse = await fetch(`${SIVANTS_API}/accounts/primary-node`, {
    method: 'PUT',
    headers: {
      'Authorization': `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ node_id: candidate }),
    signal: AbortSignal.timeout(10_000),
  });
  const primaryPayload = await primaryResponse.json().catch(() => ({}));
  if (!primaryResponse.ok) {
    throw new Error(primaryPayload.error || primaryPayload.message || `Failed to bootstrap primary node (${primaryResponse.status})`);
  }
  mutateConfig((cfg) => {
    if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
    cfg.settings.promptNumberAuthorityNodeId = candidate;
  });
  try {
    await _refreshPromptNumberAuthorityRuntime();
  } catch (error) {
    orbitStartupLog(`[prompt-number-block] primary bootstrap authority refresh deferred: ${error?.message || error}`);
  }
  orbitStartupLog(`[prompt-number-block] bootstrapped the account's only node as primary (${candidate})`);
  return { ok: true, bootstrapped: true, nodeId: candidate };
}

async function _preflightPromptNumberAuthorityHandoff(jwt, targetNodeId) {
  const apiKey = await _getCurrentSivantsApiKey();
  if (!jwt || !apiKey) {
    return { ok: false, error: 'Numbering-authority handoff refused: account credentials are unavailable.' };
  }
  const [accountResponse, liveResponse] = await Promise.all([
    fetch(`${SIVANTS_API}/api/nodes`, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    }),
    // GET /nodes is guarded by apiKeyAuth, which rejects any Authorization
    // header that does not start with 'Bearer sk_'. Sending the JWT here made
    // this request 401 unconditionally, so liveResponse.ok was always false and
    // every handoff was refused with "could not verify both machines" before
    // the online/capability checks were ever reached. The JWT stays on the
    // PUT to /accounts/primary-node, which is JWT-authenticated.
    fetch(`${SIVANTS_API}/nodes`, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    }),
  ]);
  const [accountPayload, livePayload] = await Promise.all([
    accountResponse.json().catch(() => ({})),
    liveResponse.json().catch(() => ({})),
  ]);
  if (!accountResponse.ok || !liveResponse.ok) {
    return {
      ok: false,
      error: 'Numbering-authority handoff refused: Orbit could not verify both machines and the current issued-block ledger owner.',
    };
  }
  return promptNumberAuthorityHandoffPreflight(
    _extractSivantsNodeList(accountPayload).map(_normalizeSivantsNode),
    _extractSivantsNodeList(livePayload).map(_normalizeSivantsHeartbeatNode),
    targetNodeId,
  );
}

async function _getSivantsLaunchState() {
  try {
    const sivants = await _loadSivantsConfig();
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    const email = String(sivants.email || '').trim() || null;
    return {
      hasPriorAuth: !!jwt || !!email || !!sivants.loggedIn,
      email,
    };
  } catch {
    return { hasPriorAuth: false, email: null };
  }
}

const SIVANTS_OAUTH_VAULT_KEYS = [
  'sivants-node-id',
  'sivants-node-label',
  'sivants-api-key',
  'sivants-node-key-provisioned-for',
  'oauth-jwt-secret',
  'TUNNEL_SECRET',
  'sivants-jwt',
];

function _clearFirstLaunchSensitiveBuffers() {
  if (_firstLaunchSensitive && typeof _firstLaunchSensitive === 'object') {
    for (const key of Object.keys(_firstLaunchSensitive)) {
      _firstLaunchSensitive[key] = null;
    }
  }
  _firstLaunchSensitive = null;
}

function _isVaultLockedOrCorruptedError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return /vault.*(locked|corrupt|decrypt|key.*corrupt|failed to decrypt|pin mismatch|cannot read the current vault|refusing to re-initialize)/.test(msg);
}

async function _probeServerHealthOnce() {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) return false;
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return data?.ok !== false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function _probeServerIdleForBackgroundWork() {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) return false;
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!data || data.ok === false) return false;
    if (data.status === 'degraded' || data.status === 'critical') return false;
    if (data.eventLoop?.status === 'degraded') return false;
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function _isProviderModelRefreshStale(config) {
  const updatedAt = config?.settings?.modelListsUpdatedAt;
  if (!updatedAt) return true;
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  return Date.now() - updatedMs > MODEL_REFRESH_STALE_AFTER_MS;
}

async function _runStartupProviderModelRefresh() {
  if (_startupModelRefreshInFlight) return;
  _startupModelRefreshInFlight = true;
  const startedAt = Date.now();
  try {
    const cfg = loadConfig();
    if (!_isProviderModelRefreshStale(cfg)) {
      orbitStartupLog('[models/refresh] startup auto-refresh skipped - model lists are fresh');
      return;
    }

    const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45_000);
    try {
      const resp = await fetch(`${canonicalLocalOrigin(port)}/api/settings/models/refresh`, {
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        orbitStartupLog(`[models/refresh] startup auto-refresh failed with HTTP ${resp.status}`);
        return;
      }
      let data = null;
      try { data = await resp.json(); } catch { data = null; }
      const updated = Array.isArray(data?.updated) ? data.updated.length : 0;
      const skipped = Array.isArray(data?.skipped) ? data.skipped.length : 0;
      orbitStartupLog(`[models/refresh] startup auto-refresh completed in ${Date.now() - startedAt}ms (updated=${updated}, skipped=${skipped})`);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    orbitStartupLog(`[models/refresh] startup auto-refresh skipped: ${err?.message || err}`);
  } finally {
    _startupModelRefreshInFlight = false;
  }
}

function _scheduleProviderModelRefreshAfterDashboard(reason = 'dashboard-ready') {
  if (_startupModelRefreshScheduled) return;
  _startupModelRefreshScheduled = true;
  orbitStartupLog(`[models/refresh] startup auto-refresh scheduled after ${reason}`);
  let attempts = 0;
  const tryRefreshWhenIdle = async () => {
    attempts += 1;
    try {
      const cfg = loadConfig();
      if (!_isProviderModelRefreshStale(cfg)) {
        orbitStartupLog('[models/refresh] startup auto-refresh stopped - model lists are fresh');
        return;
      }
      const idle = await _probeServerIdleForBackgroundWork();
      if (!idle) {
        if (attempts < MODEL_REFRESH_STARTUP_MAX_ATTEMPTS) {
          orbitStartupLog(`[models/refresh] startup auto-refresh deferred - Orbit is not idle (attempt ${attempts}/${MODEL_REFRESH_STARTUP_MAX_ATTEMPTS})`);
          const retryTimer = setTimeout(() => { void tryRefreshWhenIdle(); }, MODEL_REFRESH_STARTUP_RETRY_DELAY_MS);
          retryTimer.unref?.();
        } else {
          orbitStartupLog('[models/refresh] startup auto-refresh skipped - Orbit did not become idle');
        }
        return;
      }
      setImmediate(() => {
        _runStartupProviderModelRefresh().catch((err) => {
          orbitStartupLog(`[models/refresh] startup auto-refresh error: ${err?.message || err}`);
        });
      });
    } catch (err) {
      orbitStartupLog(`[models/refresh] startup auto-refresh check failed: ${err?.message || err}`);
    }
  };
  const timer = setTimeout(() => { void tryRefreshWhenIdle(); }, MODEL_REFRESH_STARTUP_DELAY_MS);
  timer.unref?.();
}

async function _waitForServerHealth(timeoutMs = 30_000) {
  if (await _probeServerHealthOnce()) return true;
  const state = getServerState();
  if (state !== 'starting' && state !== 'online') {
    await startServer();
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getServerState() === 'error') {
      throw new Error(getStartupError() || 'Orbit server failed to start.');
    }
    if (await _probeServerHealthOnce()) return true;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Orbit server did not answer health checks within 30 seconds.');
}

// Packaged Orbit runs the relay in a server sidecar, so approval requests must
// cross the localhost event stream before Electron can show its existing modal.
// This is intentionally separate from renderer SSE: the preload API remains the
// sole desktop UI surface for vault approvals.
function _startVaultApprovalEventBridge() {
  if (_vaultApprovalEventBridgeStarted) return;
  _vaultApprovalEventBridgeStarted = true;
  const retry = createVaultApprovalBridgeRetry({ log: orbitStartupLog });
  void (async () => {
    for (;;) {
      let delayMs;
      try {
        const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
        const response = await fetch(`http://127.0.0.1:${port}/events/stream`, {
          headers: { Accept: 'text/event-stream' },
        });
        if (!response.ok || !response.body) throw new Error(`SSE ${response.status}`);
        retry.recordSuccess();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
          const events = buffer.split(/\r?\n\r?\n/);
          buffer = events.pop() || '';
          for (const event of events) {
            const line = event.split(/\r?\n/).find(entry => entry.startsWith('data:'));
            if (!line) continue;
            let payload;
            try { payload = JSON.parse(line.slice(5).trim()); } catch { continue; }
            if (payload?.type === 'vault:approval:request' && payload.payload) {
              _broadcastRendererEvent('vault:approval:request', payload.payload);
            }
            if (payload?.type === 'vault:compared' && typeof payload.message === 'string') {
              _broadcastRendererEvent('vault:compared', { message: payload.message });
            }
          }
          if (done) break;
        }
        delayMs = retry.nextDelayMs();
      } catch (err) {
        delayMs = retry.recordFailure(err).delayMs;
      }
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  })();
}

async function _probeVaultReadyOnce() {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/vault/ready`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (data?.ready === true) {
      _sivantsVaultHttpReady = true;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function _waitForVaultReady(timeoutMs = 15_000) {
  await _waitForServerHealth(Math.min(timeoutMs, 10_000));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await _probeVaultReadyOnce()) {
      orbitStartupLog('[vault] Vault confirmed ready');
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error('Vault did not become ready within timeout');
}

async function _deleteSivantsVaultKeysBestEffort(keys) {
  for (const key of keys) {
    try { await _setSivantsVaultKey(key, ''); } catch { /* rollback best-effort */ }
  }
}

// ── Provision tunnel subdomain + secret ──────────────────────
// Called after every successful login. Idempotent — safe to call repeatedly.
// #925: must ALWAYS refresh cfg.tunnel AND TUNNEL_SECRET when the account has
// changed from the previous login on this machine — otherwise user B inherits
// user A's subdomain/secret and their tunnel is broken. Gating the secret on
// "only fetch if vault is empty" was the bug.
// `options.detached` provisions FOR ANOTHER NODE (the WSL helper). The API
// calls, the ordering, the failure taxonomy and the diagnostics are identical —
// there is exactly one implementation — but nothing is written into THIS
// machine's config or vault, and the provisioned material is returned to the
// caller so it can be handed to the node it belongs to.
async function _provisionTunnel(jwt, { prevAccountId = null, newAccountId = null, nodeId = null } = {}, options = {}) {
  let resolvedNodeId = String(nodeId || '').trim();
  let activeEndpoint = `${SIVANTS_API}/network/provision`;
  const detached = options.detached === true;
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');

    const cfgBefore = detached ? {} : loadConfig();
    const prevSubdomain = cfgBefore.tunnel?.subdomain || null;
    const accountChanged = !detached && !!newAccountId && !!prevAccountId && newAccountId !== prevAccountId;

    if (accountChanged) {
      clearApolloData(jwt).catch(err => console.error('[Orbit] Failed to clear Apollo data:', err));
    }

    orbitStartupLog(`[provision] start prevAcct=${prevAccountId || 'null'} newAcct=${newAccountId || 'null'} prevSubdomain=${prevSubdomain || 'null'} accountChanged=${accountChanged}`);

    // 1. Always fetch fresh subdomain + tunnel URL from the API — never trust
    //    the cached one when the user just authenticated.
    // B.3 (#2233a) — pass this node's stable ID so sivants-api (Phase A.2)
    // provisions a per-node subdomain keyed by (account_id, node_id). The
    // /network/provision route is a GET and GETs carry no body, so node_id
    // travels as a query param — see sivants-api src/routes/network.js.
    // A detached run must never silently fall back to this machine's node id —
    // that is exactly how a helper would end up sharing the desktop's subdomain.
    const { getSivantsNodeId } = await import('../src/multi-node.js');
    resolvedNodeId = detached
      ? String(nodeId || '').trim()
      : String(nodeId || getSivantsNodeId() || '').trim();
    if (!resolvedNodeId) {
      const message = '/network/provision blocked: stable node ID unavailable; ensureSivantsNodeId() must complete before tunnel provisioning';
      orbitStartupLog(`[provision] ${message}`);
      throw createNodeProvisioningFailure(message, { endpoint: activeEndpoint, nodeId: resolvedNodeId });
    }
    const provisionParams = { node_id: resolvedNodeId };
    const provisionQuery = `?${new URLSearchParams(provisionParams).toString()}`;
    activeEndpoint = `${SIVANTS_API}/network/provision${provisionQuery}`;
    const provResp = await fetch(activeEndpoint, {
      headers: { 'Authorization': `Bearer ${jwt}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!provResp.ok) {
      let body = '';
      try { body = (await provResp.text()).slice(0, 300); } catch {}
      orbitStartupLog(`[provision] FAIL /network/provision ${provResp.status} body=${body}`);
      console.warn('[Orbit] /network/provision returned', provResp.status);
      // #925b: if the provision call fails and the account has changed,
      // DON'T leave the previous user's stale tunnel config in place — that
      // leads users to paste the wrong subdomain into Claude.ai. Clear it
      // so the UI shows "tunnel not provisioned" (accurate) instead of
      // "here's your previous user's URL" (wrong).
      if (accountChanged) {
        const cfg = loadConfig();
        if (cfg.tunnel) {
          orbitStartupLog(`[provision] clearing stale tunnel config (accountChanged, provision failed)`);
          cfg.tunnel = { mode: cfg.tunnel.mode || 'sivants', subdomain: null, url: null, status: 'unprovisioned' };
          saveConfig(cfg);
        }
      }
      throw createNodeProvisioningFailure(`/network/provision returned ${provResp.status}`, {
        status: provResp.status,
        responseBody: body,
        endpoint: activeEndpoint,
        nodeId: resolvedNodeId,
      });
    }
    const provision = await provResp.json();
    orbitStartupLog(`[provision] OK subdomain=${provision.subdomain} url=${provision.tunnel_url} status=${provision.status} has_unclaimed_secret=${provision.has_unclaimed_secret}`);

    const responseNodeId = String(provision.node_id || provision.nodeId || resolvedNodeId).trim();
    if (responseNodeId !== resolvedNodeId) {
      throw createNodeProvisioningFailure('/network/provision returned a tunnel owned by a different node', {
        endpoint: activeEndpoint,
        nodeId: resolvedNodeId,
      });
    }

    // 2. Always overwrite cfg.tunnel with the fresh response.
    const cfg = detached ? {} : loadConfig();
    const tunnelRecord = {
      mode: cfg.tunnel?.mode || 'sivants',
      subdomain: provision.subdomain,
      url: provision.tunnel_url,
      status: provision.status,
      nodeId: resolvedNodeId,
      accountId: newAccountId || cfg.sivants?.accountId || null,
    };
    if (!detached) {
      cfg.tunnel = tunnelRecord;
      saveConfig(cfg);
    }

    const subdomainChanged = provision.subdomain !== prevSubdomain;
    orbitStartupLog(`[provision] ${detached ? 'detached tunnel record built (not persisted locally)' : 'wrote cfg.tunnel'} subdomainChanged=${subdomainChanged}`);

    if (provision.oauth_jwt_secret) {
      if (!detached) await _setSivantsVaultKey('oauth-jwt-secret', provision.oauth_jwt_secret);
      orbitStartupLog(`[provision] oauth_jwt_secret ${detached ? 'received for handover' : 'stored'}`);
    } else if (detached) {
      throw createNodeProvisioningFailure('/network/provision response missing oauth_jwt_secret', {
        endpoint: activeEndpoint,
        nodeId: resolvedNodeId,
      });
    } else {
      console.warn('[provision] oauth_jwt_secret missing from provisioning response — JWT auth will not activate');
    }

    // 3. Decide whether to rotate/fetch the TUNNEL_SECRET.
    //    We only need a fresh secret when we do not already have one locally,
    //    or when the account/subdomain changed. The API's
    //    `has_unclaimed_secret` flag is only a hint that the server does not
    //    have a spare secret yet; it should not force a new rotation on every
    //    restart once the local vault already contains a valid secret.
    const existingSecret = detached ? null : await _getSivantsVaultKey('TUNNEL_SECRET');
    // A detached node always needs its own freshly rotated secret; this
    // machine's vault secret is not its to reuse.
    const needsRotation =
      detached ||
      !existingSecret ||
      accountChanged ||
      subdomainChanged;
    let rotatedSecret = null;
    orbitStartupLog(`[provision] needsRotation=${needsRotation} (existing=${!!existingSecret} accountChanged=${accountChanged} subdomainChanged=${subdomainChanged} unclaimed=${provision.has_unclaimed_secret})`);

    if (needsRotation) {
      // rotate-secret creates a one-time token that unlocks /network/secret
      activeEndpoint = `${SIVANTS_API}/network/rotate-secret`;
      const rotateResp = await fetch(activeEndpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ node_id: resolvedNodeId }),
        signal: AbortSignal.timeout(10_000),
      });
      if (rotateResp.ok) {
        const rotateData = await rotateResp.json();
        activeEndpoint = `${SIVANTS_API}/network/secret?token=${encodeURIComponent(rotateData.token)}&node_id=${encodeURIComponent(resolvedNodeId)}`;
        const secretResp = await fetch(
          activeEndpoint,
          { headers: { 'Authorization': `Bearer ${jwt}` }, signal: AbortSignal.timeout(10_000) },
        );
        if (secretResp.ok) {
          const secretData = await secretResp.json();
          if (!secretData?.secret) {
            throw createNodeProvisioningFailure('/network/secret response missing secret', {
              status: secretResp.status,
              endpoint: activeEndpoint,
              nodeId: resolvedNodeId,
            });
          }
          rotatedSecret = secretData.secret;
          if (!detached) await _setSivantsVaultKey('TUNNEL_SECRET', secretData.secret);
          orbitStartupLog(`[provision] TUNNEL_SECRET rotated${detached ? ' for handover' : ' + stored'}`);
        } else {
          let body = '';
          try { body = await secretResp.text(); } catch {}
          orbitStartupLog(`[provision] FAIL /network/secret ${secretResp.status}`);
          console.warn('[Orbit] /network/secret returned', secretResp.status);
          throw createNodeProvisioningFailure(`/network/secret returned ${secretResp.status}`, {
            status: secretResp.status,
            responseBody: body,
            endpoint: activeEndpoint,
            nodeId: resolvedNodeId,
          });
        }
      } else {
        let body = '';
        try { body = await rotateResp.text(); } catch {}
        orbitStartupLog(`[provision] FAIL /network/rotate-secret ${rotateResp.status}`);
        console.warn('[Orbit] /network/rotate-secret returned', rotateResp.status);
        throw createNodeProvisioningFailure(`/network/rotate-secret returned ${rotateResp.status}`, {
          status: rotateResp.status,
          responseBody: body,
          endpoint: activeEndpoint,
          nodeId: resolvedNodeId,
        });
      }
    } else {
      orbitStartupLog(`[provision] reused existing TUNNEL_SECRET from vault`);
    }
    return {
      ok: true,
      endpoint: activeEndpoint,
      nodeId: resolvedNodeId,
      // Only a detached run hands material back; a local run has already
      // written everything into this machine's own config and vault.
      tunnel: detached ? tunnelRecord : undefined,
      tunnelSecret: detached ? rotatedSecret : undefined,
      oauthJwtSecret: detached ? provision.oauth_jwt_secret : undefined,
    };
  } catch (err) {
    // Non-fatal — tunnel can be provisioned again on next launch
    const failure = err?.name === 'NodeProvisioningError'
      ? err
      : createNodeProvisioningFailure(err?.message || err, {
        endpoint: activeEndpoint,
        nodeId: resolvedNodeId,
        cause: err,
      });
    let diagnostic = failure.provisioningDiagnostic || null;
    try {
      diagnostic = diagnostic || await _persistSivantsProvisioningError(failure, {
        endpoint: activeEndpoint,
        nodeId: resolvedNodeId,
      });
    } catch (persistErr) {
      orbitStartupLog(`[sivants] node-provision diagnostic write failed: ${persistErr?.message || persistErr}`);
      diagnostic = buildNodeProvisioningDiagnostic(failure, { endpoint: activeEndpoint, nodeId: resolvedNodeId });
    }
    console.error('[Orbit] _provisionTunnel error:', failure.message);
    if (options.failClosed) throw failure;
    return { ok: false, provisioningError: diagnostic };
  }
}

// ── OAuth localhost callback handler ─────────────────────────
// Stores token, fetches account info, notifies renderer
function _singleLineLogValue(value, maxLength = 500) {
  const text = value == null ? 'unavailable' : String(value);
  const singleLine = text.replace(/[\r\n]+/g, '\\n');
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength)}...` : singleLine;
}

function _decodeJwtTimingForLog(token) {
  try {
    const payloadPart = String(token || '').split('.')[1];
    if (!payloadPart) return 'unavailable';
    const normalized = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    const iat = payload?.iat ? `${payload.iat}/${new Date(payload.iat * 1000).toISOString()}` : 'unavailable';
    const exp = payload?.exp ? `${payload.exp}/${new Date(payload.exp * 1000).toISOString()}` : 'unavailable';
    return `iat=${iat} exp=${exp}`;
  } catch {
    return 'unavailable';
  }
}

async function _persistSivantsOAuthCredentials(token, options = {}) {
  const { restartRelay = true } = options || {};
  authSideEffectsLifecycle.markStarted();
  // #925: capture the PREVIOUS accountId BEFORE we overwrite it, so
  // _provisionTunnel can tell whether a different user just signed in on
  // this machine (the "user A's secret leaks to user B" bug).
  let prevAccountId = null;
  let newAccountId = null;
  let accountData = null;
  try {
    const existing = await _loadSivantsConfig();
    prevAccountId = existing.accountId || null;
  } catch { /* fresh install — no previous config */ }
  let authMeRejected = false; // definitive 401/403 — the token is invalid
  let authMeRejectedStatus = 'unavailable';
  let authMeRejectedBody = 'unavailable';
  try {
    const resp = await fetch(`${SIVANTS_API}/auth/me`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (resp.ok) {
      accountData = await resp.json();
      newAccountId = accountData.id || accountData.accountId || null;
    } else if (resp.status === 401 || resp.status === 403) {
      authMeRejected = true;
      authMeRejectedStatus = resp.status;
      authMeRejectedBody = await resp.text().catch(() => 'unavailable');
    }
    // Any other non-OK (5xx) falls through: cannot verify — trust the locally
    // supplied JWT (mirrors startup-auth), re-verified on the next API call.
  } catch { /* network error — cannot verify; trust locally-supplied JWT */ }

  // FC#3: a definitively rejected token must NEVER produce a logged-in session.
  if (authMeRejected) {
    orbitStartupLog(`[github-signin] /auth/me rejected token status=${authMeRejectedStatus} body=${_singleLineLogValue(authMeRejectedBody, 500)} jwt=${_decodeJwtTimingForLog(token)}`);
    throw new Error('Sivants rejected the token (401/403) — not signing in.');
  }

  // Persist the logged-in session from the (validated or locally-trusted) token.
  // Shared by the same-account early flip and the account-switch post-provisioning
  // flip so the two paths stay identical.
  const _persistLoggedInState = async () => {
    const sivants = await _loadSivantsConfig();
    sivants.loggedIn = true;
    if (accountData) {
      const normalized = _normalizeSivantsAccount(accountData, sivants);
      sivants.email = normalized.email;
      sivants.accountId = normalized.accountId;
      sivants.name = normalized.name;
      sivants.tier = normalized.tier;
      sivants.is_admin = normalized.is_admin;
    }
    await _saveSivantsConfig(sivants);
  };

  // ── Auth and provisioning are decoupled (#3741) ──
  // #925 leak guard: on an ACCOUNT SWITCH (a different account signing in on this
  // machine) provisioning stays FAIL-CLOSED and loggedIn flips ONLY after it
  // succeeds, so a failed switch never leaves a half-applied cross-account
  // session. For the SAME account (or a fresh install) it FAILS-OPEN — flip
  // loggedIn BEFORE provisioning so a transient node/tunnel blip can never lock a
  // valid session out; the error is recorded for Settings → Account to surface.
  const accountChanged = !!newAccountId && !!prevAccountId && newAccountId !== prevAccountId;

  // Same account / fresh install: a validated (or locally-trusted) JWT = logged in.
  if (!accountChanged) {
    await _persistLoggedInState();
    win?.webContents.send('sivants:auth-complete', { success: true });
  }

  // ── Multi-node Phase B (#2233a) — node identity + per-node key/subdomain ──
  // B.1 -> B.2 -> B.3 run under a single-flight startup file lock so two Orbit
  // processes on this machine cannot race the node-ID generation branch (the
  // same class of bug as the prior vault-corruption incidents). The lock is
  // always released.
  const mn = await import('../src/multi-node.js');
  if (accountChanged) {
    let accountSwitchStep = 'init-lock';
    try {
      await mn.acquireInitLock();
      try {
        accountSwitchStep = 'vault-jwt';
        await _setSivantsVaultKey('sivants-jwt', token);
        // B.1 — generate/persist the stable per-machine node ID. This call is
        // the ONLY code path that writes sivants-node-id.
        accountSwitchStep = 'node-id';
        await mn.ensureSivantsNodeId({
          vaultSet: (service, value) => _setSivantsVaultKey(service, value),
        });
        // Read the node ID that was just written — pass it explicitly to avoid
        // isVaultInitialized() returning false in the main process context.
        accountSwitchStep = 'node-id-read';
        const nodeId = await _getSivantsVaultKey('sivants-node-id');
        // B.2 — provision (or validate) this node's own API key.
        accountSwitchStep = 'node-key';
        await _provisionNodeApiKey(token, { failClosed: true });
        // B.3 — provision this node's own tunnel subdomain.
        accountSwitchStep = 'tunnel';
        await _provisionTunnel(token, { prevAccountId, newAccountId, nodeId }, { failClosed: true });
        // The API key is already durable. Clear the previous diagnostic only
        // after the complete node+tunnel provisioning outcome is successful.
        await _clearSivantsProvisioningError();
      } finally {
        mn.releaseInitLock();
      }
      accountSwitchStep = 'apollo-key';
      await _ensureApolloKey(token);
      // Account switch succeeded end-to-end — only NOW is it safe to flip loggedIn
      // for the new account. If anything above threw, we never reach here and the
      // prior session is left untouched (FC#2).
      accountSwitchStep = 'persist-login';
      await _persistLoggedInState();
    } catch (err) {
      orbitStartupLog(`[github-signin] accountChanged failure prevAccountId=${_singleLineLogValue(prevAccountId)} newAccountId=${_singleLineLogValue(newAccountId)} step=${accountSwitchStep || 'other'} error=${_singleLineLogValue(err?.message || err)}`);
      throw err;
    }
  } else {
    await mn.acquireInitLock();
    try {
      await _setSivantsVaultKey('sivants-jwt', token);
      await mn.ensureSivantsNodeId({
        vaultSet: (service, value) => _setSivantsVaultKey(service, value),
      });
      const nodeId = await _getSivantsVaultKey('sivants-node-id');
      try {
        await _provisionNodeApiKey(token, { failClosed: true });
        await _provisionTunnel(token, { prevAccountId, newAccountId, nodeId }, { failClosed: true });
        await _clearSivantsProvisioningError();
      } catch (provErr) {
        // Record provisioning error so Settings → Account can surface it, but
        // do NOT throw — the session is valid and must survive.
        try {
          if (!provErr?.provisioningDiagnostic) {
            await _persistSivantsProvisioningError(provErr, { nodeId });
          }
        } catch (persistErr) {
          orbitStartupLog(`[sivants] node-provision diagnostic write failed: ${persistErr?.message || persistErr}`);
        }
        orbitStartupLog(`[sivants] Provisioning blip (non-fatal, same account): ${provErr?.message}`);
      }
    } finally {
      mn.releaseInitLock();
    }
    try {
      await _ensureApolloKey(token);
    } catch (apolloErr) {
      orbitStartupLog(`[sivants] Apollo key setup failed (non-fatal): ${apolloErr?.message}`);
    }
  }
  try {
    await _bootstrapPromptNumberPrimaryIfSingleNode(token);
  } catch (primaryErr) {
    orbitStartupLog(`[prompt-number-block] primary bootstrap deferred: ${primaryErr?.message || primaryErr}`);
  }
  if (restartRelay) {
    try {
      await _restartServerRelay();
      orbitStartupLog(`[relay] restarted successfully after OAuth`);
    } catch (err) {
      orbitStartupLog(`relay restart after OAuth failed: ${err?.message}`);
    }
  }

  // Read tunnel config so renderer can show the MCP URL immediately
  let tunnelUrl = '';
  try {
    const cfg = loadConfig()?.tunnel || {};
    tunnelUrl = cfg.url || '';
  } catch {}

  _getAccountCache = null;
  authSideEffectsLifecycle.markCompleted();
  return { tunnelUrl };
}

let installCounter;

async function _handleOAuthToken(token) {
  try {
    const result = await _persistSivantsOAuthCredentials(token);
    void installCounter?.link(token).catch(() => {});
    _startMemtraceLicenseRefresh();
    // Provisioning is now non-fatal for same-account sign-ins (#3741): a single
    // call suffices. Surface any recorded provisioning error as a warning
    // instead of failing the login.
    const provisioningWarning = await _getSivantsProvisioningError().catch(() => null);
    win?.webContents.send('sivants:auth-complete', {
      success: true,
      tunnelUrl: result.tunnelUrl,
      provisioningWarning: provisioningWarning || null,
    });
    orbitStartupLog(`[sivants] OAuth complete - session active${provisioningWarning ? ' (with provisioning warning)' : ''}`);
  } catch (err) {
    // Reaching here now means a GENUINE failure (e.g. vault corruption, or a
    // cross-account fail-closed provisioning refusal) — not a transient blip,
    // so there is no retry: a retry would hit the same hard error.
    authSideEffectsLifecycle.markFailed();
    orbitStartupLog(`[github-signin] raw OAuth failure error=${_singleLineLogValue(err?.message || err)} stack=${_singleLineLogValue(err?.stack || 'unavailable')}`);
    orbitStartupLog(`[sivants] OAuth credential write failed: ${err?.message}`);
    let userFriendlyError = 'Could not save your sign-in. Please try again.';
    if (String(err?.message).includes('NODE_LIMIT_REACHED') || String(err?.message).includes('429')) {
      userFriendlyError = 'Node limit reached (max 5 active nodes). Please revoke an old node from your Settings or Dashboard before adding this node.';
    }
    win?.webContents.send('sivants:auth-failed', { error: userFriendlyError });
    throw err;
  }
  await _syncAgyMcpAutoConfig(token);
  await _syncLocalMcpAutoConfig(token);
}

// ── Multi-node Phase B.2 (#2233a): per-node API key provisioning ──────────
// Each machine holds its OWN API key, cut against this node's stable
// sivants-node-id. The node ID the current key was provisioned against is
// recorded in vault as `sivants-node-key-provisioned-for` — the node ID STRING,
// never a boolean. Detection:
//   provisioned_for === current node ID → validate the key, re-provision if bad
//   anything else (absent / different ID / vault restored elsewhere) → provision
// Sign-in is NEVER blocked on a provisioning failure — the failure is recorded
// in vault as `sivants-node-provisioning-error` for Phase B.4 to surface.
async function _provisionNodeApiKey(jwt, options = {}) {
  let nodeId = null;
  try {
    const { getSivantsNodeId } = await import('../src/multi-node.js');
    nodeId = getSivantsNodeId();
  } catch { /* nodeId stays null — provisioning falls back to a legacy key */ }

  const provisionedFor = await _getSivantsVaultKey('sivants-node-key-provisioned-for');
  const apiKey = await _getSivantsVaultKey('sivants-api-key');

  if (nodeId && provisionedFor === nodeId && apiKey) {
    // The key was provisioned for this exact node — validate it before reuse.
    let status = null;
    let nodeListed = false;
    try {
      const res = await fetch(`${SIVANTS_API}/api/nodes`, {
        headers: { 'Authorization': `Bearer ${apiKey}` },
      });
      status = res.status;
      if (res.ok) {
        const nodes = await res.json();
        nodeListed = Array.isArray(nodes) && nodes.some(n => {
          const id = n && (n.node_id || n.nodeId || n.id);
          return id === nodeId;
        });
      }
    } catch (err) {
      // Network error — don't block sign-in on a blip, don't churn the key.
      orbitStartupLog(`[multi-node] Key validation network error (${err?.message}) — proceeding without re-provisioning`);
      return;
    }
    if (status === 200 && nodeListed) {
      orbitStartupLog('[multi-node] Key valid, skipping provisioning');
      return { ok: true, skipped: 'existing-key-valid', nodeId };
    }
    if (status === 401 || status === 403 || (status === 200 && !nodeListed)) {
      orbitStartupLog(`[multi-node] Key invalid (${status}), re-provisioning`);
      // fall through to provisioning
    } else {
      // Inconclusive (404 / 5xx) — treat like a network blip; keep the key.
      orbitStartupLog(`[multi-node] Key validation inconclusive (status=${status}) — proceeding without re-provisioning`);
      return { ok: true, skipped: 'validation-inconclusive', nodeId };
    }
  }

  await _provisionFreshNodeKey(jwt, nodeId, options);
}

// Provision a fresh per-node API key via POST /api-keys. Records the outcome
// in vault. NEVER throws — a provisioning failure must not block sign-in.
// `options.detached` mints a key BOUND TO ANOTHER NODE (the WSL helper) and
// returns it instead of storing it in this machine's vault. `options.label`
// names that node so the account roster is readable.
async function _provisionFreshNodeKey(jwt, nodeId, options = {}) {
  const endpoint = `${SIVANTS_API}/api-keys`;
  const detached = options.detached === true;
  try {
    const { nodeProvisionLabel } = await import('../src/multi-node.js');
    if (detached && !String(nodeId || '').trim()) {
      throw createNodeProvisioningFailure('a detached API key requires an explicit node id', { endpoint, nodeId });
    }
    const provisionLabel = String(options.label || '').trim() || nodeProvisionLabel();

    const postKey = () => fetch(endpoint, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: provisionLabel, node_id: nodeId }),
      signal: AbortSignal.timeout(10_000),
    });
    const throwForBadStatus = async (r) => {
      let body = '';
      try { body = (await r.text()).slice(0, 200); } catch {}
      if (r.status === 429 || body.includes('NODE_LIMIT_REACHED')) {
        throw createNodeProvisioningFailure('NODE_LIMIT_REACHED: Node limit reached (max 5 active nodes). Please revoke an old node from your Settings or Dashboard before adding this node.', {
          status: r.status,
          responseBody: body,
          endpoint,
          nodeId,
        });
      }
      throw createNodeProvisioningFailure(`/api-keys returned ${r.status}`, {
        status: r.status,
        responseBody: body,
        endpoint,
        nodeId,
      });
    };

    let resp = await postKey();
    if (!resp.ok) await throwForBadStatus(resp);
    let data = await resp.json();

    // Self-heal the re-provision deadlock (Orbit lockout 2026-06-03): when a
    // non-revoked key row already exists for this node the API returns
    // { already_exists: true, key: null } — it can't hand back the hashed raw
    // key. If we're here we DON'T hold a valid key (validation already failed),
    // so the only recovery is to delete the stale row and mint a fresh one.
    // Loop so duplicate rows for the same node are cleared too (bounded by the
    // node cap). Without this, a lost/invalid node key locks the user out with
    // no self-recovery and a manual DB revoke is the only way back in.
    let healAttempts = 0;
    while (!data?.key && data?.already_exists && data?.id && healAttempts < 6) {
      healAttempts += 1;
      const staleId = data.id;
      try {
        await fetch(`${SIVANTS_API}/api-keys/${staleId}`, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${jwt}` },
          signal: AbortSignal.timeout(10_000),
        });
      } catch { /* best-effort — retry the POST regardless */ }
      orbitStartupLog(`[multi-node] re-provision self-heal: deleted stale key ${staleId} for node ${nodeId || 'none'} (attempt ${healAttempts}), retrying`);
      resp = await postKey();
      if (!resp.ok) await throwForBadStatus(resp);
      data = await resp.json();
    }
    if (!data?.key) {
      throw createNodeProvisioningFailure('response missing key', {
        status: resp.status,
        responseBody: JSON.stringify(data || {}),
        endpoint,
        nodeId,
      });
    }

    if (!detached) {
      await _setSivantsVaultKey('sivants-api-key', data.key);
      if (nodeId) {
        await _setSivantsVaultKey('sivants-node-key-provisioned-for', nodeId);
      }
    }
    orbitStartupLog(`[multi-node] Provisioned per-node API key (id=${data.id || 'unknown'} node=${nodeId || 'none'}${detached ? ' detached' : ''})`);
    return {
      ok: true,
      status: resp.status,
      endpoint,
      nodeId,
      apiKeyId: data.id || null,
      apiKey: detached ? data.key : undefined,
    };
  } catch (err) {
    const failure = err?.name === 'NodeProvisioningError'
      ? err
      : createNodeProvisioningFailure(err?.message || err, { endpoint, nodeId, cause: err });
    let diagnostic = failure.provisioningDiagnostic || null;
    try {
      diagnostic = diagnostic || await _persistSivantsProvisioningError(failure, { endpoint, nodeId });
    } catch (persistErr) {
      orbitStartupLog(`[sivants] node-provision diagnostic write failed: ${persistErr?.message || persistErr}`);
      diagnostic = buildNodeProvisioningDiagnostic(failure, { endpoint, nodeId });
    }
    orbitStartupLog(`[multi-node] Per-node key provisioning failed: ${failure.message}`);
    if (options.failClosed) throw failure;
    return { ok: false, provisioningError: diagnostic };
  }
}

async function _collectFirstLaunchAccount(token) {
  const resp = await fetch(`${SIVANTS_API}/auth/me`, {
    headers: { 'Authorization': `Bearer ${token}` },
  });
  if (!resp.ok) {
    let body = '';
    try { body = (await resp.text()).slice(0, 200); } catch {}
    throw new Error(`/auth/me returned ${resp.status}${body ? ` ${body}` : ''}`);
  }
  const data = await resp.json();
  const account = _normalizeSivantsAccount(data);
  return {
    email: account.email,
    accountId: account.accountId,
    name: account.name,
    tier: account.tier,
    is_admin: account.is_admin,
    firstLaunchPath: resolveFirstLaunchAccountPath(data),
  };
}

async function _handleFirstLaunchOAuthToken(token) {
  let persistResult = null;
  let credentialsPersisted = false;
  let firstLaunchPath = 'returning';
  try {
    _clearFirstLaunchSensitiveBuffers();
    await _waitForServerHealth(30_000);

    const account = await _collectFirstLaunchAccount(token);
    firstLaunchPath = account.firstLaunchPath;
    persistResult = await _persistSivantsOAuthCredentials(token, { restartRelay: false });
    credentialsPersisted = true;
    void installCounter?.link(token).catch(() => {});

    try {
      await _ensureApolloKey(token);
    } catch (err) {
      orbitStartupLog(`ensureApolloKey failed: ${err?.message}`);
    }

    await _mutateFirstLaunchConfig((cfg) => {
      cfg.firstLaunchAttempted = true;
      cfg.firstLaunchCompleted = false;
      cfg.firstLaunchPath = firstLaunchPath;
    });

    try {
      await _restartServerRelay();
      orbitStartupLog(`[relay] restarted successfully after first-launch OAuth`);
    } catch (err) {
      orbitStartupLog(`relay restart after first-launch OAuth failed: ${err?.message}`);
    }

    _getAccountCache = null;
    win?.webContents.send('sivants:auth-complete', {
      success: true,
      tunnelUrl: persistResult?.tunnelUrl || '',
      path: firstLaunchPath,
      isFirstTime: firstLaunchPath === 'first_time',
    });
    return { ok: true, path: firstLaunchPath, isFirstTime: firstLaunchPath === 'first_time' };
  } catch (err) {
    let authAlreadyPersisted = credentialsPersisted;
    if (!authAlreadyPersisted) {
      try {
        const [storedJwt, sivants] = await Promise.all([
          _getSivantsVaultKey('sivants-jwt'),
          _loadSivantsConfig(),
        ]);
        authAlreadyPersisted = storedJwt === token && sivants?.loggedIn === true;
      } catch { /* fall through to fail-closed handling */ }
    }
    if (authAlreadyPersisted) {
      orbitStartupLog(`[first-launch] post-auth setup failed after credentials persisted; continuing: ${err?.message}`);
      try {
        await _mutateFirstLaunchConfig((cfg) => {
          cfg.firstLaunchAttempted = true;
          cfg.firstLaunchCompleted = false;
          cfg.firstLaunchPath = firstLaunchPath;
        });
      } catch (configErr) {
        orbitStartupLog(`[first-launch] post-auth config recovery failed: ${configErr?.message}`);
      }
      _getAccountCache = null;
      authSideEffectsLifecycle.markCompleted();
      win?.webContents.send('sivants:auth-complete', {
        success: true,
        tunnelUrl: persistResult?.tunnelUrl || '',
        path: firstLaunchPath,
        isFirstTime: firstLaunchPath === 'first_time',
      });
      return {
        ok: true,
        warning: err?.message || 'Post-auth setup failed.',
        path: firstLaunchPath,
        isFirstTime: firstLaunchPath === 'first_time',
      };
    }
    authSideEffectsLifecycle.markFailed();
    orbitStartupLog(`[first-launch] OAuth fail-closed: ${err?.message}`);
    await _deleteSivantsVaultKeysBestEffort(SIVANTS_OAUTH_VAULT_KEYS);
    const recoveryRequired = _isVaultLockedOrCorruptedError(err);
    const serverUnavailable = /server (did not answer health checks|failed to start)|health checks within 30 seconds/i.test(String(err?.message || ''));
    return {
      ok: false,
      error: recoveryRequired
        ? 'Your secure vault could not be opened. Use Recovery or Reset before signing in again.'
        : err?.message || 'First-launch sign-in could not be completed.',
      code: recoveryRequired ? 'vault_recovery_required' : serverUnavailable ? 'first_launch_server_unavailable' : 'first_launch_persist_failed',
      recoveryRequired,
    };
  } finally {
    _clearFirstLaunchSensitiveBuffers();
  }
}

// Revoke the current API key on sivants-api and clear it from vault.
// Called during logout so stale keys don't persist.
async function _revokeApiKey(jwt) {
  try {
    const apiKey = await _getSivantsVaultKey('sivants-api-key');
    if (!apiKey) return;
    const prefix = apiKey.substring(0, 8);
    const res = await fetch(`${SIVANTS_API}/api-keys`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (res.ok) {
      const keys = await res.json();
      const match = (Array.isArray(keys) ? keys : []).find(k => k.key_prefix === prefix);
      if (match) {
        await fetch(`${SIVANTS_API}/api-keys/${match.id}`, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${jwt}` },
        });
      }
    }
    orbitStartupLog('[api-key] revoked on server');
  } catch (err) {
    orbitStartupLog(`[api-key] revoke failed (non-fatal): ${err.message}`);
  }
}

// Helper: provision the Sivants-managed Google API key for Apollo. If a
// Google/Gemini key already exists in the vault (user-supplied or previously
// provisioned), this is a no-op. Otherwise fetches from sivants-api.
async function _ensureApolloKey(jwt) {
  const { getSecret, isVaultInitialized, listSecrets } = await import('../src/vault.js');
  if (!isVaultInitialized()) return;
  const candidates = ['sivants-google-api-key', 'google', 'gemini', 'google-api', 'gemini-api', 'google_api_key', 'GOOGLE_API_KEY'];
  for (const name of candidates) {
    if (getSecret(name)) {
      orbitStartupLog(`[apollo-key] key already in vault as "${name}" — skipping`);
      return;
    }
  }
  orbitStartupLog(`[apollo-key] no Google/Gemini key in vault — fetching from sivants-api`);
  const resp = await fetch(`${SIVANTS_API}/flash/key`, {
    headers: { 'Authorization': `Bearer ${jwt}` },
  });
  if (!resp.ok) {
    let body = '';
    try { body = (await resp.text()).slice(0, 200); } catch {}
    orbitStartupLog(`[apollo-key] FAIL /flash/key ${resp.status} body=${body}`);
    throw new Error(`/flash/key returned ${resp.status}`);
  }
  const data = await resp.json();
  if (!data?.key) {
    orbitStartupLog(`[apollo-key] FAIL response missing .key`);
    throw new Error('response missing key');
  }
  // Vault WRITE — proxied to the server child (#2168).
  await _vaultServerSetSecret('sivants-google-api-key', data.key, 'Sivants Google API Key (auto)');
  orbitStartupLog(`[apollo-key] stored in vault as "sivants-google-api-key"`);
}

// Helper: tell the server sidecar to tear down + re-start the relay client.
// The server reads the vault + config fresh on each startRelay() call, so a
// restart picks up the just-stored JWT, API key, and sivants.loggedIn state.
async function _restartServerRelay() {
  await _waitForServerHealth(30_000);
  const port = getServerPort() || resolveOrbitPort();
  const url = `http://127.0.0.1:${port}/relay/restart`;
  orbitStartupLog(`[relay] POST ${url}`);
  const resp = await fetch(url, { method: 'POST' });
  if (!resp.ok) {
    orbitStartupLog(`[relay] /relay/restart returned ${resp.status}`);
    throw new Error(`/relay/restart returned ${resp.status}`);
  }
  orbitStartupLog(`[relay] restart requested OK`);
}

let _tunnelSecretStaleNotifierInterval = null;
let _tunnelSecretStaleRendererNotified = false;

async function _pollTunnelSecretStale() {
  try {
  const port = getServerPort() || resolveOrbitPort();
    const resp = await fetch(`http://127.0.0.1:${port}/diagnostics/connectivity`);
    if (!resp.ok) return;
    const data = await resp.json();
    if (data?.tunnel?.ok === true) {
      _tunnelSecretStaleRendererNotified = false;
      return;
    }
    if (data?.tunnel?.secret_stale && !_tunnelSecretStaleRendererNotified) {
      _tunnelSecretStaleRendererNotified = true;
      win?.webContents.send('tunnel:secret-stale', {
        message: 'Your tunnel credentials were reset on another device. Please reconnect to restore your tunnel.',
      });
    }
  } catch {
    // Non-auth/network failures must not clear the stale-secret notification state.
  }
}

function _startTunnelSecretStaleNotifier() {
  if (_tunnelSecretStaleNotifierInterval) return;
  _pollTunnelSecretStale().catch(() => {});
  _tunnelSecretStaleNotifierInterval = setInterval(() => {
    _pollTunnelSecretStale().catch(() => {});
  }, 60_000);
  if (typeof _tunnelSecretStaleNotifierInterval.unref === 'function') _tunnelSecretStaleNotifierInterval.unref();
}

// The hosted GitHub OAuth callback includes the repository token and profile
// fields alongside the Sivants session token. Keep these vault writes in the
// shared starter so first-launch and returning GitHub sign-ins are identical.
async function _persistGitHubCallbackIdentity(callbackParams = {}) {
  const fields = [
    ['github_token', callbackParams.github_token || callbackParams.github_access_token, 'GitHub access token'],
    ['github_username', callbackParams.github_username || callbackParams.github_login, 'GitHub username'],
    ['github_avatar_url', callbackParams.github_avatar_url || callbackParams.github_avatar, 'GitHub avatar URL'],
  ];
  for (const [service, value, label] of fields) {
    const normalized = String(value || '').trim();
    if (normalized) await setSecret(service, normalized, label);
  }
}

// ── Sivants Sign-In via localhost OAuth listener ───────────────
async function startOAuth(_options = {}) {
  const provider = _options?.provider === 'github' ? 'github' : 'google';
  let githubStage = 'startup';
  try {
    const { startOAuthListener } = await import('../src/auth/oauth-listener.js');
    const { port, state, tokenPromise, cancel } = await startOAuthListener({ includeCallbackParams: true });

    // Register cancel so renderer can abort via sivants:cancelGoogleSignIn
    _pendingOAuthCancel = cancel;

    // Open user's default browser to the auth URL (shell is top-level imported)
    const params = new URLSearchParams({
      callback_port: String(port),
      state,
      prompt: 'select_account',
    });
    if (_options?.termsVersion === ORBIT_TOS_VERSION) params.set('terms_version', ORBIT_TOS_VERSION);
    if (provider === 'github') params.set('scope', 'repo');
    const baseAuthUrl = provider === 'github' ? 'https://api.sivants.com/auth/github' : `${SIVANTS_API}/auth/${provider}`;
    const authUrl = `${baseAuthUrl}?${params.toString()}`;
    shell.openExternal(authUrl);
    if (provider === 'github') githubStage = 'github-authorization';

    // Wait for the token (resolves when localhost callback arrives)
    const oauthPayload = await tokenPromise;
    const token = typeof oauthPayload === 'string' ? oauthPayload : oauthPayload?.token;
    const callbackParams = typeof oauthPayload === 'string' ? {} : (oauthPayload?.params || {});
    _pendingOAuthCancel = null;
    if (provider === 'github') {
      await _persistGitHubCallbackIdentity(callbackParams);
      githubStage = 'orbit-account';
    }
    if (_options?.firstLaunch === true) {
      const _firstResult = await _handleFirstLaunchOAuthToken(token);
      _focusOrbitWindow(win);
      return _firstResult;
    }
    await _handleOAuthToken(token);
    _focusOrbitWindow(win);
    const callbackProvider = String(callbackParams.provider || callbackParams.auth_provider || callbackParams.identity_provider || '').toLowerCase();
    if (provider === 'github' || callbackProvider === 'github') {
      win?.webContents.send('sivants-github-signin', { linked: true, provider: 'github' });
    }
    return { ok: true };
  } catch (err) {
    _pendingOAuthCancel = null;
    const authErrorText = String(err?.message || '');
    if (authErrorText === 'cancelled') return { ok: false, cancelled: true };
    if (_options?.githubFailureSurface) {
      const incidentId = `github-signin-${randomUUID()}`;
      orbitStartupLog(`[github-signin] incident=${incidentId} stage=${githubStage} failed`);
      console.error(`[Orbit] GitHub sign-in error (${incidentId}) stage=${githubStage}`);
      return {
        ok: false,
        ...getGitHubSignInFailure({
          stage: githubStage,
          incidentId,
          timedOut: authErrorText === 'timed out',
        }),
      };
    }
    if (authErrorText === 'timed out') return { ok: false, error: 'Sign-in timed out. Please try again.' };
    console.error(`[Orbit] ${provider} sign-in error:`, err.message);
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
}

async function _startReturningProviderSignIn(provider, options = {}) {
  return startOAuth({
    isFirstTime: _shouldStartProviderSignInAsFirstTime(),
    provider,
    githubFailureSurface: provider === 'github',
  });
}

ipcMain.handle('sivants:startGoogleSignIn', async (_event, options = {}) => _startReturningProviderSignIn('google', options));
const pendingHostedFeatures = new Map();
function requestHostedFeature(feature) {
  if (!pendingHostedFeatures.has(feature)) {
    const request = resolveHostedFeature(feature).finally(() => pendingHostedFeatures.delete(feature));
    pendingHostedFeatures.set(feature, request);
  }
  return pendingHostedFeatures.get(feature);
}

async function checkHostedFeature(feature) {
  const { hostedFeatureAccess } = await import('../src/hosted-feature-access.js');
  const token = await _getSivantsVaultKey('sivants-jwt');
  let flags;
  try {
    const response = await fetch(SIVANTS_API + '/orbit/installs/availability', {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) flags = await response.json();
  } catch { /* Show the connectivity state below. */ }
  return hostedFeatureAccess(feature, Boolean(token), flags);
}

async function resolveHostedFeature(feature) {
  let access = await checkHostedFeature(feature);
  if (access.signIn) {
    const choice = await dialog.showMessageBox(win, {
      message: 'Sign in to use this', detail: access.message,
      buttons: ['Sign in with Google', 'Sign in with GitHub', 'Cancel'], cancelId: 2,
    });
    if (choice.response === 2) return false;
    const result = await startOAuth({ provider: choice.response === 1 ? 'github' : 'google', termsVersion: ORBIT_TOS_VERSION });
    if (!result.ok) {
      if (!result.cancelled) await dialog.showMessageBox(win, { message: 'Sign-in could not be completed. Please try again.' });
      return false;
    }
    access = await checkHostedFeature(feature);
  }
  if (access.allowed && feature === 'memtrace') {
    const licence = await _ensureMemtraceLicenseRefresher().refresh();
    if (!licence.ok && licence.skipped !== 'in-flight') {
      access = { message: 'Orbit could not obtain your Memtrace licence. Check your connection and try again.' };
    }
  }
  if (!access.allowed) await dialog.showMessageBox(win, { message: access.message });
  return access.allowed === true;
}

ipcMain.handle('sivants:checkHostedFeature', (_event, feature) => checkHostedFeature(feature));
ipcMain.handle('sivants:requestHostedFeature', (_event, feature) => requestHostedFeature(feature));
ipcMain.handle('sivants:reconnectAccount', async () => startOAuth({ isFirstTime: false }));
// #4797 (B2a) — vault transfer approval decision travelling back from the renderer
// modal. `approved === true` is enforced here (defense in depth; relay-client's
// resolveUserApproval also enforces it). Dynamic import mirrors the onRelayEvents
// wiring so main.js shares the server process's relay-client module instance in dev.
ipcMain.handle('vault:approval:respond', async (_e, { correlationId, approved }) => {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const response = await fetch(`http://127.0.0.1:${port}/api/vault/import/approval`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ correlationId, approved: approved === true }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Vault approval failed (${response.status})`);
  return body.ok === true;
});
// Vault import relay calls must run in the server process, which owns the live
// WebSocket. Electron only proxies localhost HTTP and forwards non-secret code
// events to the renderer API that the desktop UI already consumes.
ipcMain.handle('vault:import:list', async (_e, { sourceNode } = {}) => {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const response = await fetch(`http://127.0.0.1:${port}/api/vault/import/list`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceNode }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Vault list failed (${response.status})`);
  return Array.isArray(body.services) ? body.services : [];
});
ipcMain.handle('vault:import:pull', async (e, { sourceNode, serviceSlugs } = {}) => {
  const port = getServerPort() || resolveOrbitPort({ configuredPort: serverPort });
  const response = await fetch(`http://127.0.0.1:${port}/api/vault/import/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ sourceNode, serviceSlugs }),
  });
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Vault import failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result;
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() || '';
    for (const event of events) {
      const line = event.split(/\r?\n/).find(entry => entry.startsWith('data:'));
      if (!line) continue;
      let payload;
      try { payload = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (payload.type === 'vault:import:code') {
        try { if (e.sender && !e.sender.isDestroyed()) e.sender.send('vault:import:code', { code: payload.code }); } catch {}
      } else if (payload.type === 'vault:import:result') {
        result = payload.result;
      } else if (payload.type === 'vault:import:error') {
        throw new Error(payload.error || 'Vault import failed');
      }
    }
    if (done) break;
  }
  return result;
});
ipcMain.handle('sivants:startGithubSignIn', async (_event, options = {}) => _startReturningProviderSignIn('github', options));

ipcMain.handle('sivants:getSignInCapabilities', async () => ({
  github: await getGitHubSignInCapability(),
}));

ipcMain.handle('sivants:cancelGithubSignIn', async () => {
  try { _pendingOAuthCancel?.(); } catch { /* ignore */ }
});

ipcMain.handle('sivants:cancelGoogleSignIn', () => {
  if (_pendingOAuthCancel) {
    _pendingOAuthCancel();
    _pendingOAuthCancel = null;
  }
});

ipcMain.handle('sivants:loginWithToken', async (_e, token) => {
  if (!token || typeof token !== 'string') return { ok: false, error: 'No token provided' };
  try {
    await _handleOAuthToken(token.trim());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:login', async (_e, email, password) => {
  try {
    const resp = await fetch(`${SIVANTS_API}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error || data.message || 'Login failed' };
    // Store JWT in vault
    await _setSivantsVaultKey('sivants-jwt', data.token);
    // Store account info in config
    const sivants = await _loadSivantsConfig();
    const normalized = _normalizeSivantsAccount(data, { email });
    sivants.email = normalized.email || email;
    sivants.accountId = normalized.accountId || data.accountId || data.id;
    sivants.name = normalized.name || email.split('@')[0];
    sivants.loggedIn = true;
    sivants.tier = normalized.tier;
    sivants.is_admin = normalized.is_admin;
    await _saveSivantsConfig(sivants);
    try {
      const keyResult = await _provisionNodeApiKey(data.token, { failClosed: false });
      const tunnelResult = await _provisionTunnel(data.token, {}, { failClosed: false });
      if (keyResult?.ok === false || tunnelResult?.ok === false) {
        return { ok: true, email: sivants.email, name: sivants.name, accountId: sivants.accountId, relayProvisioned: false, reason: 'Relay provisioning failed. Check the server log.' };
      }
      await _clearSivantsProvisioningError();
      try {
        await _bootstrapPromptNumberPrimaryIfSingleNode(data.token);
      } catch (primaryErr) {
        orbitStartupLog(`[prompt-number-block] primary bootstrap deferred: ${primaryErr?.message || primaryErr}`);
      }
      await _restartServerRelay();
    } catch (err) {
      orbitStartupLog(`[sivants:login] relay provisioning failed: ${err?.message}`);
      return { ok: true, email: sivants.email, name: sivants.name, accountId: sivants.accountId, relayProvisioned: false, reason: 'Relay provisioning failed. Check the server log.' };
    }
    return { ok: true, email: sivants.email, name: sivants.name, accountId: sivants.accountId };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:register', async (_e, email, password, name) => {
  try {
    const resp = await fetch(`${SIVANTS_API}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name }),
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error || data.message || 'Registration failed' };
    // Store JWT
    await _setSivantsVaultKey('sivants-jwt', data.token);
    const sivants = await _loadSivantsConfig();
    sivants.email = email;
    sivants.accountId = data.accountId || data.id;
    sivants.name = name || email.split('@')[0];
    sivants.loggedIn = true;
    await _saveSivantsConfig(sivants);
    try {
      const keyResult = await _provisionNodeApiKey(data.token, { failClosed: false });
      const tunnelResult = await _provisionTunnel(data.token, {}, { failClosed: false });
      if (keyResult?.ok === false || tunnelResult?.ok === false) {
        return { ok: true, email: sivants.email, name: sivants.name, accountId: sivants.accountId, relayProvisioned: false, reason: 'Relay provisioning failed. Check the server log.' };
      }
      await _clearSivantsProvisioningError();
      try {
        await _bootstrapPromptNumberPrimaryIfSingleNode(data.token);
      } catch (primaryErr) {
        orbitStartupLog(`[prompt-number-block] primary bootstrap deferred: ${primaryErr?.message || primaryErr}`);
      }
      await _restartServerRelay();
    } catch (err) {
      orbitStartupLog(`[sivants:register] relay provisioning failed: ${err?.message}`);
      return { ok: true, email: sivants.email, name: sivants.name, accountId: sivants.accountId, relayProvisioned: false, reason: 'Relay provisioning failed. Check the server log.' };
    }
    return { ok: true, email: sivants.email, name: sivants.name, accountId: sivants.accountId };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:logout', async () => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    // Revoke API key on sivants-api before clearing credentials
    if (jwt) await _revokeApiKey(jwt);
    await _setSivantsVaultKey('sivants-jwt', '');
    await _setSivantsVaultKey('TUNNEL_SECRET', '');
    await _setSivantsVaultKey('sivants-api-key', '');
    const sivants = await _loadSivantsConfig();
    sivants.loggedIn = false;
    delete sivants.email;
    delete sivants.accountId;
    delete sivants.name;
    delete sivants.tier;
    await _saveSivantsConfig(sivants);
    // Stop relay via server HTTP endpoint (relay-client lives in server process)
    try { await fetch(`${canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }))}/relay/stop`, { method: 'POST' }); } catch { /* ignore if server unreachable */ }
    _getAccountCache = null;
    win?.webContents.send('sivants:auth-complete', { success: false });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

let _getAccountCache = null;
let _getAccountCacheAt = 0;
let _getAccountCacheToken = null;
const _GET_ACCOUNT_TTL = 30_000;

ipcMain.handle('sivants:getAccount', async () => {
  try {
    // The vault JWT is the one signed-in authority. Credits reads this same
    // secret, while config.sivants is only a cached account profile. In
    // particular, never let a stale whole-config write turn a valid vault
    // session into a renderer logout.
    //
    // Read the token before consulting the cache: the cached profile is only
    // valid for the token it was verified with. A token the server deleted
    // (expired or rejected) must show as signed out at once, not after the
    // cache ages out, so the Account panel and the relay agree.
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) {
      const wasSignedIn = Boolean(_getAccountCache?.loggedIn);
      _getAccountCache = null;
      _getAccountCacheToken = null;
      return { loggedIn: false, ...(wasSignedIn ? { tokenMissing: true } : {}) };
    }
    if (_getAccountCache && _getAccountCacheToken === jwt && Date.now() - _getAccountCacheAt < _GET_ACCOUNT_TTL) {
      return _getAccountCache;
    }
    const sivants = await _loadSivantsConfig();
    // Verify the vault-backed session when the API is reachable.
    if (jwt) {
      try {
        const resp = await fetch(`${SIVANTS_API}/auth/me`, {
          headers: { 'Authorization': `Bearer ${jwt}` },
        });
        if (resp.ok) {
          const data = await resp.json();
          const normalized = { ..._normalizeSivantsAccount(data, sivants), loggedIn: true };
          const result = {
            ...normalized,
            loggedIn: true,
            termsReacceptRequired: isTermsVersionOutdated(normalized.terms_version),
            account: normalized,
          };
          _getAccountCache = result; _getAccountCacheAt = Date.now(); _getAccountCacheToken = jwt;
          return result;
        }
        // 5xx = server error — treat as unreachable, trust local JWT
        if (resp.status >= 500) {
          const normalized = { ..._normalizeSivantsAccount({}, sivants), loggedIn: true };
          return { ...normalized, loggedIn: true, account: normalized, offline: true };
        }
        // 4xx (401/403) = token expired/invalid — return cached account info
        // with expired flag so UI still renders account details (not the
        // login form). Do NOT persist loggedIn=false to disk — only explicit
        // sivants:logout should permanently clear the login state.
        const normalized = { ..._normalizeSivantsAccount({}, sivants), loggedIn: true };
        return { ...normalized, loggedIn: true, account: normalized, expired: true };
      } catch {
        // API unreachable — return cached data
        const normalized = { ..._normalizeSivantsAccount({}, sivants), loggedIn: true };
        return { ...normalized, loggedIn: true, account: normalized, offline: true };
      }
    }
  } catch {
    return { loggedIn: false };
  }
});

ipcMain.handle('sivants:acceptTerms', async () => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not signed in.' };
    const resp = await fetch(`${SIVANTS_API}/auth/terms/accept`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ terms_version: ORBIT_TOS_VERSION }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return { ok: false, error: data?.error || data?.message || `Terms acceptance failed (${resp.status}).` };
    const acceptedAt = data?.terms_accepted_at || data?.termsAcceptedAt || null;
    if (_getAccountCache?.loggedIn) {
      const account = {
        ...(_getAccountCache.account || _getAccountCache),
        terms_version: ORBIT_TOS_VERSION,
        terms_accepted_at: acceptedAt,
      };
      _getAccountCache = {
        ..._getAccountCache,
        terms_version: ORBIT_TOS_VERSION,
        terms_accepted_at: acceptedAt,
        termsReacceptRequired: false,
        account,
      };
      _getAccountCacheAt = Date.now();
    }
    return { ok: true, terms_version: ORBIT_TOS_VERSION, terms_accepted_at: acceptedAt };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:getLaunchSignInState', async () => {
  const state = await _getSivantsLaunchState();
  const reason = await getSessionSignInReason();
  return { ...state, hasPriorAuth: state.hasPriorAuth || reason !== 'missing-token', sessionMessage: getSessionSignInMessage(reason) };
});

ipcMain.handle('sivants:getMcpConnectJwt', async () => {
  try {
    const { getSecret, isVaultInitialized } = await import('../src/vault.js');
    if (!isVaultInitialized()) return { ok: false, missing: true };
    const jwt = getSecret('sivants-jwt') || null;
    if (!jwt) return { ok: false, missing: true };
    return { ok: true, token: jwt };
  } catch {
    return { ok: false, error: 'Vault access error.' };
  }
});

ipcMain.handle('sivants:grantSubscriptionStatus', async (_e, payload = {}) => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, status: 401, error: 'Not authorized. You need an admin JWT.' };

    const email = String(payload.email || '').trim();
    const revoke = payload.revoke === true;
    const body = {
      email,
      tier: payload.tier || 'pro',
      duration: payload.duration || '3mo',
      reason: String(payload.reason || '').trim(),
      revoke,
    };

    const resp = await fetch(`${SIVANTS_API}/admin/grant-status`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

    const text = await resp.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        return { ok: false, status: resp.status, error: 'Not authorized. You need an admin JWT.', data, response: data };
      }
      if (resp.status === 404) {
        return { ok: false, status: 404, error: `Account not found for email ${email}.`, data, response: data };
      }
      if (resp.status === 400) {
        return { ok: false, status: 400, error: data.error || data.message || 'Validation error.', data, response: data };
      }
      return { ok: false, status: resp.status, error: data.error || data.message || `Request failed with status ${resp.status}.`, data, response: data };
    }

    return {
      ok: true,
      status: resp.status,
      action: data.action || (revoke ? 'revoke' : (data.overwrote || data.overwritten || data.replaced ? 'overwrite' : 'grant')),
      data,
      response: data,
    };
  } catch (err) {
    return { ok: false, status: 0, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:generateApiKey', async (_e, label) => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in' };
    const doPost = () => fetch(`${SIVANTS_API}/api-keys`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label || 'Orbit Node' }),
    });
    let resp = await doPost();
    // Fresh-install recovery: user explicitly clicked Generate Key, so on 409
    // KEY_EXISTS (stranded server-side keys from a prior install), delete the
    // orphans and retry — this is the whole point of the button.
    if (resp.status === 409) {
      orbitStartupLog(`[api-key] UI generateApiKey: 409 — clearing orphan keys with this label and retrying`);
      try {
        const listRes = await fetch(`${SIVANTS_API}/api-keys`, {
          headers: { 'Authorization': `Bearer ${jwt}` },
        });
        if (listRes.ok) {
          const keys = await listRes.json();
          // Only the row this POST collides with. Deleting every key on the
          // account revoked the other machines' relay keys (2026-11-24 audit).
          const { selectOwnApiKeysForCleanup } = await import('../src/relay-auth-recovery.js');
          for (const k of selectOwnApiKeysForCleanup(keys, label || 'Orbit Node')) {
            try {
              await fetch(`${SIVANTS_API}/api-keys/${k.id}`, {
                method: 'DELETE',
                headers: { 'Authorization': `Bearer ${jwt}` },
              });
            } catch { /* continue */ }
          }
        }
      } catch { /* fall through */ }
      resp = await doPost();
    }
    const data = await resp.json();
    if (!resp.ok) {
      const friendlyErr = data.error === 'KEY_EXISTS'
        ? 'Account already has an API key we couldn\'t clear — try signing out and back in'
        : (data.error || data.message || 'Failed to generate API key');
      return { ok: false, error: friendlyErr };
    }
    // Store the API key in vault for relay use
    await _setSivantsVaultKey('sivants-api-key', data.key);
    // Restart relay so it picks up the new key immediately
    _restartServerRelay().catch(err => orbitStartupLog(`[api-key] relay restart after generateApiKey failed (non-fatal): ${err?.message}`));
    return { ok: true, key: data.key, id: data.id, label: data.label };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:listApiKeys', async () => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in', keys: [] };
    const resp = await fetch(`${SIVANTS_API}/api-keys`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error, keys: [] };
    // `data` is an array of key rows, and arrays inherit Array.prototype.keys —
    // a function — so `data.keys || data` used to pick the method, and
    // JSON.stringify(fn) is undefined, throwing on every single call (#listkeys).
    const rawKeys = Array.isArray(data) ? data : (Array.isArray(data?.keys) ? data.keys : []);
    const keys = JSON.parse(JSON.stringify(rawKeys));
    return { ok: true, keys };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc'), keys: [] };
  }
});

ipcMain.handle('sivants:revokeApiKey', async (_e, keyId) => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in' };
    const resp = await fetch(`${SIVANTS_API}/api-keys/${keyId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      return { ok: false, error: data.error || 'Failed to revoke key' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:listNodes', async () => {
  try {
    const [localNodeId, provisioningError, apiKey] = await Promise.all([
      _getLocalSivantsNodeId(),
      _getSivantsProvisioningError(),
      _getCurrentSivantsApiKey(),
    ]);
    if (!apiKey) return { ok: false, error: 'No Sivants API key in vault', nodes: [], localNodeId, provisioningError };

    const [accountNodesResult, heartbeatResult] = await Promise.allSettled([
      (async () => {
        const resp = await fetch(`${SIVANTS_API}/api/nodes`, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10_000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          const err = new Error(data.error || data.message || `Failed to load nodes (${resp.status})`);
          err.status = resp.status;
          throw err;
        }
        return data;
      })(),
      (async () => {
        const resp = await fetch(`${SIVANTS_API}/nodes`, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5_000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          const err = new Error(data.error || data.message || `Failed to load node status (${resp.status})`);
          err.status = resp.status;
          throw err;
        }
        return data;
      })(),
    ]);

    if (accountNodesResult.status === 'rejected') {
      return {
        ok: false,
        status: accountNodesResult.reason?.status || 0,
        error: _ipcUserFacingError(accountNodesResult.reason, 'list-nodes'),
        nodes: [],
        localNodeId,
        provisioningError,
      };
    }

    const rawNodes = _extractSivantsNodeList(accountNodesResult.value);
    const rawHeartbeatNodes = heartbeatResult.status === 'fulfilled'
      ? _extractSivantsNodeList(heartbeatResult.value)
      : [];
    const heartbeatById = new Map();
    const heartbeatByName = new Map();
    const heartbeatByKey = new Map();
    for (const entry of (Array.isArray(rawHeartbeatNodes) ? rawHeartbeatNodes : [])) {
      const normalized = _normalizeSivantsHeartbeatNode(entry);
      const idKey = String(normalized.node_id || '').trim().toLowerCase();
      const nameKey = String(normalized.node_name || '').trim().toLowerCase();
      const rawKey = String(normalized._key || '').trim().toLowerCase();
      if (idKey) heartbeatById.set(idKey, normalized);
      if (nameKey) heartbeatByName.set(nameKey, normalized);
      if (rawKey) heartbeatByKey.set(rawKey, normalized);
    }
    const heartbeatAvailable = heartbeatResult.status === 'fulfilled';

    return {
      ok: true,
      statusAvailable: heartbeatAvailable,
      nodes: (Array.isArray(rawNodes) ? rawNodes : []).map((node, index) => {
        const normalized = _normalizeSivantsNode(node);
        const idKey = String(normalized.node_id || '').trim().toLowerCase();
        const nameKey = String(normalized.node_name || '').trim().toLowerCase();
        const heartbeat = (idKey && (heartbeatById.get(idKey) || heartbeatByKey.get(idKey)))
          || (nameKey && (heartbeatByName.get(nameKey) || heartbeatByKey.get(nameKey)))
          || null;
        const online = heartbeatAvailable && heartbeat ? heartbeat.online === true : false;
        const lastSeenAt = heartbeatAvailable && heartbeat ? heartbeat.last_seen_at || null : null;
        return {
          ...normalized,
          online,
          last_seen_at: lastSeenAt,
          node_sync_status: heartbeatAvailable && heartbeat ? heartbeat.node_sync_status || null : null,
          status: !heartbeatAvailable || !heartbeat ? 'Unknown' : (online ? 'Online' : 'Offline'),
          // Guaranteed-unique per-row UI key: prefer the api_keys row id; the
          // index suffix covers legacy payloads where every row shares the
          // same sentinel node_id (so per-row confirm state can't co-arm).
          row_key: normalized.api_key_id ? `key:${normalized.api_key_id}` : `${normalized.node_id || 'node'}#${index}`,
        };
      }),
      localNodeId,
      provisioningError,
    };
  } catch (err) {
    return { ok: false, status: 0, error: _ipcUserFacingError(err, 'list-nodes'), nodes: [] };
  }
});

ipcMain.handle('sivants:setPrimaryNode', async (_e, nodeId) => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in' };
    const cleanId = String(nodeId || '').trim();
    if (!cleanId) return { ok: false, error: 'Missing node id' };
    const handoff = await _preflightPromptNumberAuthorityHandoff(jwt, cleanId);
    if (!handoff.ok) {
      const provisioningError = await _getSivantsProvisioningError();
      return {
        ok: false,
        error: provisioningError?.detail || handoff.error,
        provisioningError,
      };
    }
    const resp = await fetch(`${SIVANTS_API}/accounts/primary-node`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ node_id: cleanId }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const provisioningError = await _getSivantsProvisioningError();
      return {
        ok: false,
        status: resp.status,
        error: provisioningError?.detail || data.error || data.message || `Failed to set primary node (${resp.status})`,
        provisioningError,
      };
    }
    // Cache the new authority locally, the same way the single-node bootstrap
    // does. The server now owns the designation, but the numbering allocator
    // resolves its authority from the relay roster and falls back to this
    // cached value; without it, a node that just set the primary still finds no
    // authority, never leases a numbering block, and issues synthetic prompt
    // numbers until a roster refresh carrying is_primary arrives.
    mutateConfig((cfg) => {
      if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
      cfg.settings.promptNumberAuthorityNodeId = cleanId.toLowerCase();
    });
    try {
      await _refreshPromptNumberAuthorityRuntime();
    } catch (error) {
      orbitStartupLog(`[prompt-number-block] selected primary authority refresh deferred: ${error?.message || error}`);
    }
    return { ok: true };
  } catch (err) {
    const provisioningError = await _getSivantsProvisioningError().catch(() => null);
    return {
      ok: false,
      status: 0,
      error: provisioningError?.detail || err?.message || _ipcUserFacingError(err, 'set-primary-node'),
      provisioningError,
    };
  }
});

ipcMain.handle('sivants:renameNode', async (_e, nodeId, nodeName) => {
  try {
    const apiKey = await _getCurrentSivantsApiKey();
    if (!apiKey) return { ok: false, error: 'No Sivants API key in vault' };
    const cleanId = String(nodeId || '').trim();
    const cleanName = String(nodeName || '').trim();
    if (!cleanId) return { ok: false, error: 'Missing node id' };
    if (!cleanName) return { ok: false, error: 'Node label cannot be empty' };
    const resp = await fetch(`${SIVANTS_API}/api/nodes/${encodeURIComponent(cleanId)}`, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ node_name: cleanName }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return { ok: false, status: resp.status, error: data.error || data.message || `Rename failed (${resp.status})` };
    // PATCH /api/nodes/:nodeId returns the updated row directly (unlike the
    // wrapped list endpoints). Accept both forms so the renderer can reconcile
    // the response without discarding a successful rename.
    const node = data.node && typeof data.node === 'object' ? data.node : data;
    return { ok: true, node: _normalizeSivantsNode(node) };
  } catch (err) {
    return { ok: false, status: 0, error: _ipcUserFacingError(err, 'rename-node') };
  }
});

ipcMain.handle('sivants:removeNode', async (_e, payload) => {
  try {
    // Accepts a legacy string nodeId, or { nodeId, apiKeyId }. When the row's
    // real api_keys.id is known, revoke via DELETE /api-keys/:id — the shared
    // legacy sentinel nodeId is not a real row id and 404s. With sivants-api
    // #186 live, the key DELETE also removes the nodes row and frees a slot.
    const _isObj = payload && typeof payload === 'object';
    const cleanNodeId = String((_isObj ? payload.nodeId : payload) || '').trim();
    const cleanApiKeyId = _isObj ? String(payload.apiKeyId || '').trim() : '';
    if (!cleanNodeId && !cleanApiKeyId) return { ok: false, error: 'Missing node id' };
    const localNodeId = await _getLocalSivantsNodeId();
    if (localNodeId && cleanNodeId && cleanNodeId === localNodeId) {
      return { ok: false, error: 'Use another machine to remove this node, or sign out to disconnect.' };
    }
    const apiKey = await _getCurrentSivantsApiKey();
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    let resp;
    if (cleanApiKeyId) {
      // /api-keys is a JWT-authenticated surface everywhere else in this file.
      const bearer = jwt || apiKey;
      if (!bearer) return { ok: false, error: 'Not logged in' };
      resp = await fetch(`${SIVANTS_API}/api-keys/${encodeURIComponent(cleanApiKeyId)}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${bearer}` },
        signal: AbortSignal.timeout(10_000),
      });
    } else {
      if (!apiKey) return { ok: false, error: 'No Sivants API key in vault' };
      resp = await fetch(`${SIVANTS_API}/api/nodes/${encodeURIComponent(cleanNodeId)}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      });
    }
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      return { ok: false, status: resp.status, error: data.error || data.message || `Remove failed (${resp.status})` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, status: 0, error: _ipcUserFacingError(err, 'remove-node') };
  }
});

ipcMain.handle('sivants:getProvisioningError', async () => {
  return { ok: true, error: await _getSivantsProvisioningError() };
});

ipcMain.handle('sivants:dismissProvisioningError', async () => {
  // Backward-compatible no-op for older renderer bundles. A provisioning
  // diagnostic is durable evidence and may only be cleared after success.
  return { ok: true, preserved: true };
});

ipcMain.handle('sivants:retryProvisioning', async () => {
  const attempt = ++_sivantsNodeProvisionAttempt;
  let nodeId = null;
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    nodeId = await _getLocalSivantsNodeId();
    if (!jwt) {
      throw createNodeProvisioningFailure('Not logged in', {
        endpoint: `${SIVANTS_API}/api-keys`,
        nodeId,
      });
    }
    await _provisionNodeApiKey(jwt, { failClosed: true });
    await _provisionTunnel(jwt, { nodeId }, { failClosed: true });
    // The fresh key is durable before this clear. Never delete the previous
    // diagnostic while a replacement outcome is still unknown.
    await _clearSivantsProvisioningError();
    orbitStartupLog(formatNodeProvisionAttemptLog({
      attempt,
      result: 'success',
      diagnostic: { endpoint: `${SIVANTS_API}/network/provision`, nodeId },
    }));
    _restartServerRelay().catch(err => orbitStartupLog(`[relay] restart after provisioning retry failed (non-fatal): ${err?.message}`));
    return { ok: true };
  } catch (err) {
    let provisioningError = err?.provisioningDiagnostic || null;
    try {
      provisioningError = provisioningError || await _persistSivantsProvisioningError(err, {
        endpoint: err?.endpoint || `${SIVANTS_API}/network/provision`,
        nodeId,
      });
    } catch (persistErr) {
      orbitStartupLog(`[sivants] node-provision diagnostic write failed: ${persistErr?.message || persistErr}`);
      provisioningError = buildNodeProvisioningDiagnostic(err, {
        endpoint: err?.endpoint || `${SIVANTS_API}/network/provision`,
        nodeId,
      });
    }
    orbitStartupLog(formatNodeProvisionAttemptLog({ attempt, result: 'failure', diagnostic: provisioningError }));
    return { ok: false, error: provisioningError.detail, provisioningError };
  }
});

// ── WSL helper connect / disconnect ──────────────────────────
// The helper is headless: it has no browser sign-in and no account JWT, so it
// cannot call /network/provision or /api-keys for itself. This desktop holds
// the JWT and provisions FOR the helper's own node id using the SAME
// _provisionTunnel / _provisionFreshNodeKey implementations in detached mode,
// then hands the result over through the root-owned admin channel. Nothing
// provisioned here is written into this machine's config or vault.
async function _resolveHelperConnectContext(payload = {}) {
  const distro = String(payload?.distro || '').trim();
  if (!distro) return { ok: false, error: 'Choose an Ubuntu installation first.' };
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { ok: false, error: 'Sign in to your Sivants account first.' };
  const sivants = await _loadSivantsConfig();
  const accountId = String(sivants.accountId || '').trim();
  if (!accountId) return { ok: false, error: 'This machine has no Sivants account id yet. Sign in again.' };

  const { readWindowsWslReadinessAsync } = await import('../src/windows-wsl-readiness.js');
  const readiness = await readWindowsWslReadinessAsync();
  const supported = (readiness.distributions || []).some(entry => entry.name === distro && entry.supported);
  if (!supported) return { ok: false, code: 'no_supported_ubuntu', error: `${distro} is not a supported Ubuntu 22.04/24.04 WSL2 installation.` };

  const { readHelperNodeId } = await import('../src/wsl-helper-connect-delivery.js');
  let nodeId = String(payload?.nodeId || '').trim();
  if (!nodeId) {
    const read = await readHelperNodeId(distro);
    if (!read.ok) return { ok: false, code: read.code, error: read.error, command: read.command };
    nodeId = read.nodeId;
  }
  const localNodeId = await _getLocalSivantsNodeId();
  if (localNodeId && String(localNodeId).toLowerCase() === nodeId.toLowerCase()) {
    return { ok: false, code: 'helper_is_this_machine', error: 'The helper reported this machine\'s own node id.' };
  }
  return { ok: true, distro, jwt, accountId, nodeId };
}

ipcMain.handle('sivants:connectHelper', async (_e, payload = {}) => {
  const context = await _resolveHelperConnectContext(payload);
  if (!context.ok) return context;
  const { distro, jwt, accountId, nodeId } = context;
  let apiKeyId = null;
  try {
    const { agentSessionsAvailability } = await import('../src/agent-sessions/availability.js');
    const agentSessions = agentSessionsAvailability().available === true;
    const nodeLabel = String(payload?.nodeLabel || '').trim() || `Ubuntu helper (${distro})`;

    const tunnel = await _provisionTunnel(jwt, { nodeId, newAccountId: accountId }, { failClosed: true, detached: true });
    const key = await _provisionFreshNodeKey(jwt, nodeId, { failClosed: true, detached: true, label: nodeLabel });
    apiKeyId = key.apiKeyId;

    const { buildHelperConnectBundle, redactHelperConnectBundle } = await import('../src/wsl-helper-connect.js');
    const { deliverHelperBundle } = await import('../src/wsl-helper-connect-delivery.js');
    const bundle = buildHelperConnectBundle({
      nodeId,
      accountId,
      nodeLabel,
      tunnel: tunnel.tunnel,
      apiKey: key.apiKey,
      tunnelSecret: tunnel.tunnelSecret,
      oauthJwtSecret: tunnel.oauthJwtSecret,
      agentSessions,
    });
    orbitStartupLog(`[helper-connect] bundle minted ${JSON.stringify(redactHelperConnectBundle(bundle))}`);

    const delivery = await deliverHelperBundle(distro, bundle, { agentSessions });
    if (delivery.ok) {
      return { ok: true, nodeId, distro, agentSessions, delivery: delivery.delivery };
    }
    if (delivery.code === 'operator_command_required') {
      return {
        ok: false,
        code: delivery.code,
        nodeId,
        distro,
        command: delivery.command,
        expiresAt: delivery.expiresAt,
        error: 'Ubuntu needs a password for sudo. Run this one command inside Ubuntu within 10 minutes.',
      };
    }
    // The helper refused, so the key we just minted would only burn a node
    // slot. Revoke it rather than leaving an orphan bound to that node.
    if (apiKeyId) {
      await fetch(`${SIVANTS_API}/api-keys/${apiKeyId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${jwt}` },
      }).catch(() => {});
    }
    return { ok: false, code: delivery.code, error: delivery.error, nodeId, distro };
  } catch (err) {
    const message = String(err?.message || err);
    if (message.includes('NODE_LIMIT_REACHED')) {
      return { ok: false, code: 'NODE_LIMIT_REACHED', error: message, nodeId, distro };
    }
    return { ok: false, error: _ipcUserFacingError(err, 'helper-connect'), nodeId, distro };
  }
});

ipcMain.handle('sivants:disconnectHelper', async (_e, payload = {}) => {
  const context = await _resolveHelperConnectContext(payload);
  if (!context.ok) return context;
  const { distro, jwt, accountId, nodeId } = context;
  try {
    // Revoke the helper's own key first — a node that keeps a live key after
    // "Disconnect" is the failure that matters. Clearing its local relay
    // config second is cleanup, not the security boundary.
    let revoked = false;
    const apiKey = await _getCurrentSivantsApiKey();
    if (apiKey) {
      const resp = await fetch(`${SIVANTS_API}/api/nodes`, { headers: { Authorization: `Bearer ${apiKey}` } });
      const data = await resp.json().catch(() => ({}));
      for (const row of _extractSivantsNodeList(data) || []) {
        const normalized = _normalizeSivantsNode(row);
        if (String(normalized.node_id || '').toLowerCase() !== nodeId.toLowerCase()) continue;
        if (!normalized.api_key_id) continue;
        const del = await fetch(`${SIVANTS_API}/api-keys/${normalized.api_key_id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${jwt}` },
        });
        revoked = revoked || del.ok;
      }
    }

    const { buildHelperDisconnectBundle } = await import('../src/wsl-helper-connect.js');
    const { deliverHelperBundle } = await import('../src/wsl-helper-connect-delivery.js');
    const delivery = await deliverHelperBundle(distro, buildHelperDisconnectBundle({ nodeId, accountId }), {
      action: 'disconnect',
    });
    if (delivery.ok) return { ok: true, nodeId, distro, revoked };
    if (delivery.code === 'operator_command_required') {
      return {
        ok: false,
        code: delivery.code,
        nodeId,
        distro,
        revoked,
        command: delivery.command,
        expiresAt: delivery.expiresAt,
        error: 'The account key was revoked. Run this one command inside Ubuntu to clear its local relay settings.',
      };
    }
    return { ok: false, code: delivery.code, error: delivery.error, nodeId, distro, revoked };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'helper-disconnect'), nodeId, distro };
  }
});

// ── IPC: guided Linux helper install and agent CLI setup ─────
// One root step, generated and checksummed here, run in the distro. Orbit
// never asks for the operator's password: it either has passwordless sudo or
// it hands back the single command and the expiry of the staged script.
let _helperInstallStaged = null;

async function _pickLinuxHelperFiles() {
  if (!win || win.isDestroyed()) return { ok: false, code: 'helper_file_picker_unavailable', error: 'The helper file picker is not available right now.' };
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    title: 'Choose the downloaded Orbit Linux helper archive',
    filters: [{ name: 'Orbit Linux helper files', extensions: ['tar.gz', 'json'] }],
  });
  if (result.canceled || !result.filePaths.length) {
    return { ok: false, code: 'helper_file_picker_cancelled', error: 'No downloaded helper file was selected.' };
  }
  const archivePath = result.filePaths.find((filePath) => filePath.toLowerCase().endsWith('.tar.gz')) || null;
  let manifestPath = result.filePaths.find((filePath) => filePath.toLowerCase().endsWith('.manifest.json')) || null;
  if (!archivePath && manifestPath) {
    const archive = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: 'Choose the downloaded Orbit Linux helper archive',
      filters: [{ name: 'Orbit Linux helper archive', extensions: ['tar.gz'] }],
    });
    if (archive.canceled || !archive.filePaths.length) {
      return { ok: false, code: 'helper_file_picker_cancelled', error: 'Choose the downloaded helper archive to continue.' };
    }
    return { ok: true, archivePath: archive.filePaths[0], manifestPath };
  }
  if (!archivePath) {
    return { ok: false, code: 'helper_archive_required', error: 'Choose the Orbit Linux helper .tar.gz archive.' };
  }
  return { ok: true, archivePath, manifestPath };
}

async function _installHelper(_event, payload = {}, selectedFiles = null) {
  const distro = String(payload?.distro || '').trim();
  if (!distro) return { ok: false, code: 'distro_required', error: 'Choose an Ubuntu installation first.' };
  const action = payload?.action === 'upgrade' ? 'upgrade' : 'install';
  try {
    const { readWindowsWslReadinessAsync } = await import('../src/windows-wsl-readiness.js');
    const readiness = await readWindowsWslReadinessAsync();
    const entry = (readiness.distributions || []).find((row) => row.name === distro && row.supported);
    if (!entry) {
      return { ok: false, code: 'no_supported_ubuntu', error: `${distro} is not a supported Ubuntu 22.04 or 24.04 installation.` };
    }

    const { resolveHelperArtifact } = await import('../src/linux-helper-artifact-stage.js');
    const artifact = await resolveHelperArtifact({
      distro,
      version: app.getVersion(),
      fetchImpl: (...args) => net.fetch(...args),
      allowDevBuild: !app.isPackaged,
      checkoutPath: app.isPackaged ? null : await _wslPathForCheckout(distro),
      archivePath: selectedFiles?.archivePath || null,
      manifestPath: selectedFiles?.manifestPath || null,
      onProgress: (progress) => {
        try { _event?.sender?.send('sivants:helperDownloadProgress', progress); } catch { /* renderer closed */ }
      },
    });
    if (!artifact.ok) return { ...artifact, distro };

    const {
      buildHelperInstallScript,
      buildHelperInstallCommand,
      parseHelperInstallOutput,
      runHelperInstallDirect,
      stageHelperInstallScript,
    } = await import('../src/wsl-helper-install-script.js');
    const { agentSessionsAvailability } = await import('../src/agent-sessions/availability.js');
    const generated = buildHelperInstallScript({
      archivePath: artifact.archivePath,
      distroVersion: entry.ubuntuVersion,
      action,
      agentSessions: agentSessionsAvailability().available === true,
    });

    _helperInstallStaged?.cleanup?.();
    _helperInstallStaged = stageHelperInstallScript(generated.script);
    const { windowsPathToWslPath } = await import('../src/wsl-helper-connect.js');
    const wslScriptPath = windowsPathToWslPath(_helperInstallStaged.windowsPath);

    const direct = await runHelperInstallDirect(distro, wslScriptPath);
    const progress = parseHelperInstallOutput(`${direct.stdout}\n${direct.stderr}`);
    if (direct.status === 0 && progress.done) {
      _helperInstallStaged.cleanup();
      _helperInstallStaged = null;
      return {
        ok: true, distro, action, artifactSource: artifact.source,
        restartRequired: progress.restartRequired, completedSteps: progress.completedSteps,
      };
    }
    if (progress.failedStep) {
      _helperInstallStaged.cleanup();
      _helperInstallStaged = null;
      return { ok: false, code: 'helper_install_failed', distro, action, ...progress };
    }
    // sudo wanted a password. Hand over the one command; the staged script
    // removes itself when its window closes.
    return {
      ok: false,
      code: 'operator_command_required',
      distro,
      action,
      artifactSource: artifact.source,
      command: buildHelperInstallCommand(wslScriptPath, generated.sha256),
      sha256: generated.sha256,
      expiresAt: _helperInstallStaged.expiresAt,
      steps: generated.steps,
      error: 'Ubuntu needs your password once. Run this one command inside Ubuntu.',
    };
  } catch (err) {
    return { ok: false, code: err?.code || 'helper_install_failed', distro, error: _ipcUserFacingError(err, 'helper-install') };
  }
}

ipcMain.handle('sivants:installHelper', async (event, payload = {}) => _installHelper(event, payload));

ipcMain.handle('sivants:installHelperFromFile', async (event, payload = {}) => {
  const selected = await _pickLinuxHelperFiles();
  if (!selected.ok) return selected;
  return _installHelper(event, payload, selected);
});

async function _wslPathForCheckout(distro) {
  try {
    const { execFileSync } = require('../src/managed-child-process.cjs');
    return execFileSync('wsl.exe', ['-d', distro, '--', 'wslpath', '-a', app.getAppPath().replaceAll('\\', '/')], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000,
    }).trim();
  } catch {
    return null;
  }
}

ipcMain.handle('agentCli:probe', async (_e, payload = {}) => {
  try {
    const { probeAgentClis } = await import('../src/wsl-agent-cli-control.js');
    return { ok: true, clis: await probeAgentClis(String(payload?.distro || '').trim()) };
  } catch (err) {
    return { ok: false, code: err?.code || 'agent_cli_probe_failed', error: _ipcUserFacingError(err, 'agent-cli-probe') };
  }
});

ipcMain.handle('agentCli:install', async (_e, payload = {}) => {
  try {
    const { installAgentCli } = await import('../src/wsl-agent-cli-control.js');
    return await installAgentCli(String(payload?.distro || '').trim(), String(payload?.id || ''));
  } catch (err) {
    return { ok: false, code: err?.code || 'agent_cli_install_failed', error: _ipcUserFacingError(err, 'agent-cli-install') };
  }
});

ipcMain.handle('agentCli:signIn', async (_e, payload = {}) => {
  try {
    const { buildSignInLaunch } = await import('../src/wsl-agent-cli-control.js');
    const launch = buildSignInLaunch(String(payload?.distro || '').trim(), String(payload?.id || ''));
    if (!launch.ok) return launch;
    require('../src/managed-child-process.cjs').spawn(launch.file, [...launch.args], visibleWindowOptions(
      { detached: true, stdio: 'ignore' }, VISIBLE_WINDOW_CONTRACTS.wslAgentSignIn,
    )).unref();
    return { ok: true, id: launch.id, displayCommand: launch.displayCommand };
  } catch (err) {
    return { ok: false, code: err?.code || 'agent_cli_sign_in_failed', error: _ipcUserFacingError(err, 'agent-cli-sign-in') };
  }
});

ipcMain.handle('sivants:getNodeConfig', async () => {
  try {
    const sivants = await _loadSivantsConfig();
    return {
      nodeName: sivants.nodeName || require('os').hostname(),
      relayEnabled: sivants.relayEnabled !== false,
      relayUrl: sivants.relayUrl || 'wss://relay.sivants.com',
    };
  } catch {
    return { nodeName: require('os').hostname(), relayEnabled: false, relayUrl: 'wss://relay.sivants.com' };
  }
});

ipcMain.handle('sivants:setNodeName', async (_e, name) => {
  try {
    const sivants = await _loadSivantsConfig();
    sivants.nodeName = name;
    await _saveSivantsConfig(sivants);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:getRelayStatus', async () => {
  // Server-side relay status — fetched from Express server
  try {
    const resp = await fetch(`${canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }))}/relay/status`);
    if (resp.ok) return await resp.json();
    return { connected: false, nodes: [] };
  } catch {
    return { connected: false, nodes: [] };
  }
});

// ── IPC: Credits (Sivants remote API) ────────────────────────
let _lastCreditsFetch = 0;

ipcMain.handle('credits:get', async () => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { status: 'not_signed_in', authenticated: false, balance: null, retryable: false };
    const resp = await fetch(`${SIVANTS_API}/credits`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!resp.ok) {
      const authRejected = resp.status === 401 || resp.status === 403;
      return {
        status: authRejected ? 'auth_rejected' : 'unavailable',
        authenticated: authRejected ? false : null,
        balance: null,
        error: `HTTP ${resp.status}`,
        retryable: !authRejected,
      };
    }
    let data;
    try { data = await resp.json(); } catch (error) {
      return { status: 'invalid_response', authenticated: true, balance: null, error: error?.message || 'Invalid JSON response', retryable: true };
    }
    if (!data || typeof data !== 'object' || !Number.isFinite(data.balance)) {
      return { status: 'invalid_response', authenticated: true, balance: null, error: 'Missing or invalid balance in response', retryable: true };
    }
    _lastCreditsFetch = Date.now();
    return { ...data, status: 'ok', authenticated: true, retryable: false };
  } catch (error) {
    return { status: 'unavailable', authenticated: null, balance: null, error: error?.message || 'Network error', retryable: true };
  }
});

ipcMain.handle('credits:topup', async (_e, { pack_id, amount_cents } = {}) => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in' };
    const { loadConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    const baseUrl = cfg.tunnel?.url || canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: cfg.port || serverPort }));
    const body = {
      success_url: `${baseUrl}/stripe/success`,
      cancel_url: `${baseUrl}/stripe/cancel`,
    };
    if (pack_id) {
      body.pack_id = pack_id;
    } else {
      body.amount_cents = amount_cents;
    }
    const resp = await fetch(`${SIVANTS_API}/stripe/checkout/topup`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error || data.message || 'Top-up failed' };
    return { ok: true, url: data.url, credits: data.credits };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('credits:subscribe', async (_e, { plan_id } = {}) => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in' };
    const { loadConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    const baseUrl = cfg.tunnel?.url || canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: cfg.port || serverPort }));
    const resp = await fetch(`${SIVANTS_API}/stripe/checkout/subscription`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        plan_id,
        success_url: `${baseUrl}/stripe/success`,
        cancel_url: `${baseUrl}/stripe/cancel`,
      }),
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error || data.message || 'Subscription checkout failed' };
    return { ok: true, url: data.url };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.on('credits:open-checkout', (_e, url) => {
  if (url && typeof url === 'string' && url.startsWith('https://')) {
    shell.openExternal(url);
  }
});

ipcMain.handle('billing:portal', async () => {
  try {
    const jwt = await _getSivantsVaultKey('sivants-jwt');
    if (!jwt) return { ok: false, error: 'Not logged in' };
    const resp = await fetch(`${SIVANTS_API}/billing/portal`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
    });
    const data = await resp.json();
    if (!resp.ok) return { ok: false, error: data.error || data.message || 'Failed to open billing portal' };
    return { ok: true, url: data.url };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// ── IPC: Network / Tunnel (#642) ──────────────────────────────

ipcMain.handle('network:getTunnelConfig', async () => {
  const { loadConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  return cfg.tunnel || null;
});

ipcMain.handle('network:saveTunnelConfig', async (_e, { mode, customUrl }) => {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    cfg.tunnel = { ...(cfg.tunnel || {}), mode, customUrl };
    saveConfig(cfg);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('network:getStatus', async () => {
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { connected: false };
  try {
    const resp = await fetch(`${SIVANTS_API}/network/status`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!resp.ok) return { connected: false };
    return await resp.json();
  } catch {
    return { connected: false };
  }
});

ipcMain.handle('network:getNodes', async () => {
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return [];
  try {
    const resp = await fetch(`${SIVANTS_API}/nodes`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return data.nodes || data || [];
  } catch {
    return [];
  }
});

ipcMain.handle('network:rotateSecret', async () => {
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { ok: false, error: 'Not logged in' };
  try {
    const { getSivantsNodeId } = await import('../src/multi-node.js');
    const nodeId = getSivantsNodeId();
    const rotResp = await fetch(`${SIVANTS_API}/network/rotate-secret`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ node_id: nodeId }),
    });
    if (!rotResp.ok) {
      const errData = await rotResp.json().catch(() => ({}));
      return { ok: false, error: errData.error || 'Failed to rotate secret' };
    }
    const secretResp = await fetch(`${SIVANTS_API}/network/secret?node_id=${encodeURIComponent(nodeId)}`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!secretResp.ok) return { ok: false, error: 'Failed to fetch new secret' };
    const secretData = await secretResp.json();
    const newSecret = secretData.secret || secretData.token;
    if (newSecret) await _setSivantsVaultKey('sivants-tunnel-secret', newSecret);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('network:testConnection', async (_e, customUrl) => {
  try {
    const url = customUrl.replace(/\/+$/, '') + '/health';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      return { reachable: resp.ok, status: resp.status };
    } catch (fetchErr) {
      clearTimeout(timer);
      return { reachable: false };
    }
  } catch {
    return { reachable: false };
  }
});

// ── Auto-updater ──────────────────────────────────────────────
// Downloads silently in background; shows a non-modal Notification
// with a "Restart and Update" button when a new release is ready.
ipcMain.handle('sivants:getNodeMcpStatus', async () => {
  const localMcp = getLocalMcpAutoConfigStatus();
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { node_mcp_reachable: false, this_node_connected: false, active_sessions: 0, local_mcp: localMcp };
  try {
    const resp = await fetch(`${SIVANTS_API}/node-mcp-v2/node-mcp-status`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      return {
        node_mcp_reachable: false,
        this_node_connected: false,
        active_sessions: 0,
        error: data.error || `HTTP ${resp.status}`,
        local_mcp: localMcp,
      };
    }
    const status = await resp.json();
    return {
      ...(status && typeof status === 'object' ? status : {}),
      local_mcp: localMcp,
    };
  } catch (err) {
    return {
      node_mcp_reachable: false,
      this_node_connected: false,
      active_sessions: 0,
      error: _ipcUserFacingError(err, 'node-mcp-status'),
      local_mcp: localMcp,
    };
  }
});

ipcMain.handle('sivants:listMcpTokens', async () => {
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { ok: false, error: 'Not logged in', tokens: [] };
  try {
    const resp = await fetch(`${SIVANTS_API}/mcp-tokens`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: data.error || `Failed to load tokens (${resp.status})`, tokens: [] };
    }
    return { ok: true, tokens: Array.isArray(data) ? data : [] };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc'), tokens: [] };
  }
});

ipcMain.handle('sivants:issueMcpToken', async (_e, label) => {
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { ok: false, error: 'Not logged in' };
  try {
    const resp = await fetch(`${SIVANTS_API}/oauth/token/mcp`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: data.error_description || data.error || `Failed to issue token (${resp.status})` };
    }
    return { ok: true, ...data };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('sivants:revokeMcpToken', async (_e, tokenId) => {
  const jwt = await _getSivantsVaultKey('sivants-jwt');
  if (!jwt) return { ok: false, error: 'Not logged in' };
  try {
    const resp = await fetch(`${SIVANTS_API}/mcp-tokens/${encodeURIComponent(tokenId)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${jwt}` },
    });
    if (!resp.ok && resp.status !== 204) {
      const data = await resp.json().catch(() => ({}));
      return { ok: false, error: data.error || `Failed to revoke token (${resp.status})` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

function _recordUpdateIntent(targetVersion, source) {
  mutateConfig((config) => {
    config.updates ||= {};
    config.updates.installIntent = { targetVersion, source, startedAt: new Date().toISOString() };
    return config;
  });
}


let _updateLaunchBaseline = null;
let _updateReady = false;
let _autoUpdaterInterval = null;
let _updateActionInFlight = null;
let _updateWipeTransaction = null;
let _updatesStatus = {
  currentVersion: ORBIT_VERSION,
  state: 'idle',
};

function _reconcileUpdateLaunch(previousUpdates) {
  mutateConfig((config) => {
    const result = reconcileUpdateLaunch({
      ...config.updates,
      lastRunVersion: previousUpdates?.lastRunVersion,
      installIntent: previousUpdates?.installIntent,
      launchNotice: previousUpdates?.launchNotice,
      lastRollback: config.updates?.lastRollback || previousUpdates?.lastRollback,
    }, ORBIT_VERSION);
    config.updates = result.updates;
    _updatesStatus.launchNotice = result.notice;
    if (result.outcome) orbitStartupLog(`[updates] attempt outcome: ${JSON.stringify(result.outcome)}`);
    return config;
  });
}

function _updatesAutoUpdateEnabled() {
  try {
    const cfg = loadConfig();
    return cfg?.updates?.autoUpdate !== false;
  } catch (err) {
    orbitStartupLog(`autoUpdater config read failed: ${err?.message || err}`);
    return true;
  }
}

function _setUpdatesStatus(patch = {}) {
  _updatesStatus = {
    ..._updatesStatus,
    currentVersion: ORBIT_VERSION,
    ...patch,
  };
  if (!['available', 'downloading', 'downloaded'].includes(_updatesStatus.state)) delete _updatesStatus.availableVersion;
  if (_updatesStatus.state !== 'downloading') delete _updatesStatus.percent;
  if (_updatesStatus.state !== 'error') delete _updatesStatus.error;
  if (_updatesStatus.state !== 'downloaded') delete _updatesStatus.waitingPromptCount;
  // #7582 — the skipped version is only meaningful while the skip is what is
  // blocking the update; every other state clears it again.
  if (_updatesStatus.state !== 'skipped') delete _updatesStatus.skippedVersion;
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('updates:status', _updatesStatus);
    }
  } catch { /* renderer may not be ready */ }
  updateUpdatesTray(_updatesStatus);
  return { ..._updatesStatus };
}

function _currentUpdatesStatus() {
  return { currentVersion: ORBIT_VERSION, ..._updatesStatus };
}

// Active queue rows from the local server, or null when the queue cannot be
// read. Shared by the update gate and the #7491 quit confirmation.
async function _fetchActiveQueueItems() {
  const port = getServerPort?.() || resolveOrbitPort({ configuredPort: serverPort });
  const resp = await fetch(`${canonicalLocalOrigin(port)}/queue/all?activeOnly=true&limit=500`, {
    signal: AbortSignal.timeout(QUIT_GRACEFUL_CHECK_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  });
  if (!resp.ok) return null;
  const data = await resp.json().catch(() => null);
  return Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
}

async function _queueIdleForUpdateGate() {
  try {
    const items = await _fetchActiveQueueItems();
    // #7582 — one shared busy-status vocabulary for every update-path gate
    // (this one and scripts/rollback-orbit.mjs). An unreadable queue stays
    // "busy": see evaluateQueueIdle.
    return evaluateQueueIdle(items);
  } catch (err) {
    orbitStartupLog(`[updates] queue idle probe failed: ${err?.message || err}`);
    return { idle: false, reason: 'queue-state-unavailable' };
  }
}

async function _applyDownloadedUpdateWithQueueGate(source = 'explicit-apply') {
  if (_updatesStatus.waitingPromptCount) _setUpdatesStatus({ state: 'downloaded', waitingPromptCount: 0 });
  const result = await _getUpdateWipeTransaction().applyDownloadedUpdate(source);
  if (result?.reason === 'queue-busy' && Number.isFinite(result.count) && result.count > 0) {
    _setUpdatesStatus({ state: 'downloaded', waitingPromptCount: result.count });
  }
  return result;
}

function _readResetServerPid() {
  try {
    const raw = readFileSync(serverPid, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const data = JSON.parse(raw);
      return Number.isFinite(data?.pid) ? data.pid : null;
    }
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

async function _waitForResetServerStopped(pid, timeoutMs = 3000) {
  if (!pid) return { stopped: getServerState() === 'offline', pid: null };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return { stopped: true, pid };
    await _sleepMs(100);
  }
  return { stopped: !isPidAlive(pid), pid };
}

async function _stopServerBeforeResetWipe() {
  const pid = _readResetServerPid();
  orbitStartupLog(`[updates] server-stop-before-wipe: stopping server before data reset${pid ? ` pid=${pid}` : ''}`);
  try {
    await _shutdownServerAndChildren();
  } catch (err) {
    orbitStartupLog(`[updates] server-stop-before-wipe: shutdown threw: ${err?.message || err}`);
  }
  const result = await _waitForResetServerStopped(pid);
  if (!result.stopped) {
    orbitStartupLog(`[updates] server-stop-before-wipe: server stop could not be confirmed${result.pid ? ` pid=${result.pid}` : ''}; reset aborted`);
  } else {
    orbitStartupLog('[updates] server-stop-before-wipe: server stopped');
  }
  return result;
}

function _buildResetTargetInputs() {
  const targets = [
    { label: 'Orbit queue database', path: queueDb },
    { label: 'Orbit queue write-ahead log', path: `${queueDb}-wal` },
    { label: 'Orbit queue shared-memory file', path: `${queueDb}-shm` },
    { label: 'Orbit encrypted vault', path: vaultPath },
    { label: 'Orbit legacy vault key', path: vaultKeyPath },
    { label: 'Orbit vault key verifier', path: vaultKeycheckPath },
    { label: 'Orbit vault PIN verifier', path: vaultPinPath },
    { label: 'Orbit vault cache generation', path: vaultCacheGenPath },
    { label: 'Orbit vault recovery notice', path: vaultRecoveryNudgePath },
    { label: 'Orbit configuration and data', path: orbitDir },
  ];

  try {
    targets.push({ label: 'Orbit Electron user data', path: app.getPath('userData') });
  } catch {
    targets.push({ label: 'Orbit Electron user data', path: '' });
  }

  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    targets.push(
      { label: 'Orbit local app data', path: join(localAppData, app.getName()) },
      { label: 'Orbit local app data (legacy)', path: join(localAppData, 'Orbit') },
      { label: 'Orbit by Sivants local app data', path: join(localAppData, 'Orbit by Sivants') },
      { label: 'Orbit updater data', path: join(localAppData, 'orbit-updater') },
      { label: 'Orbit named updater data', path: join(localAppData, `${app.getName()}-updater`) },
    );
  }

  return {
    targets,
    allowlist: targets.map((target) => target.path),
    protectedPaths: [homedir(), localAppData, projectRoot].filter(Boolean),
  };
}

async function _canRestartServerAfterReset() {
  try {
    const [orbitStats, configStats] = await Promise.all([
      fsp.stat(orbitDir),
      fsp.stat(configPath),
    ]);
    return orbitStats.isDirectory() && configStats.isFile();
  } catch {
    return false;
  }
}

async function _restartServerAfterResetFailure() {
  await restartServer();
  const state = getServerState();
  return { ok: ['starting', 'online', 'degraded'].includes(state), state };
}

let _pendingResetRecoveryResult = null;

function _publishResetRecovery(result) {
  _pendingResetRecoveryResult = result;
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('updates:resetRecovery', result);
    }
  } catch {
    // The renderer may not be ready during wipe-on-update startup recovery.
  }
}

async function _teardownOrbitDataForReset({ relaunchOnSuccess = false } = {}) {
  const planInputs = _buildResetTargetInputs();
  const result = await runResetTransaction({
    ...planInputs,
    relaunchOnSuccess,
    dependencies: {
      stopServer: _stopServerBeforeResetWipe,
      restartServer: _restartServerAfterResetFailure,
      canRestartServer: _canRestartServerAfterReset,
      removePath: (target) => fsp.rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }),
      lstat: (target) => fsp.lstat(target),
      deleteKeychainCredential: deleteVaultMasterPasswordFromKeychain,
      clearVaultProcessState: () => {
        clearCachedMasterPassword();
        clearVaultLockState();
        clearVaultRuntimeCache();
      },
      relaunch: () => {
        app.relaunch(orbitRelaunchOptions(orbitRelaunchArgs()));
        app.exit(0);
      },
      log: (message) => orbitStartupLog(`[updates] ${message}`),
    },
  });
  if (!result.ok) _publishResetRecovery(result);
  return result;
}

async function _resetOrbitWithQueueGate() {
  if (_updateActionInFlight) {
    return { ok: false, reason: 'action-in-progress', message: 'An update or reset is already in progress.' };
  }
  _updateActionInFlight = 'reset';
  try {
    const gate = await _queueIdleForUpdateGate();
    if (!gate.idle) return { ok: false, reason: gate.reason || 'queue-busy' };
    const finalGate = await _queueIdleForUpdateGate();
    if (!finalGate.idle) return { ok: false, reason: finalGate.reason || 'queue-busy' };
    const teardown = await _teardownOrbitDataForReset({ relaunchOnSuccess: true });
    if (!teardown.ok) {
      return teardown;
    }
    // Compatibility fallback for injected/legacy teardown implementations.
    // The production reset transaction owns relaunch after every phase passes.
    if (!teardown.relaunchHandled) {
      app.relaunch(orbitRelaunchOptions(orbitRelaunchArgs()));
      app.exit(0);
    }
    return teardown;
  } finally {
    _updateActionInFlight = null;
  }
}

function _getUpdateWipeTransaction() {
  if (_updateWipeTransaction) return _updateWipeTransaction;
  const home = homedir();
  const transactionFs = createNodeUpdateWipeFilesystem({ fs: fsp, isProcessAlive: isPidAlive });
  _updateWipeTransaction = createUpdateWipeTransaction({
    paths: {
      request: join(home, '.orbit-wipe-update-request.json'),
      journal: join(home, '.orbit-wipe-update-transaction.json'),
      ownerLock: join(home, '.orbit-wipe-update-owner.lock'),
      cleanConfig: configPath,
      legacyRequest: join(orbitDir, '.wipe-on-next-update'),
    },
    journalFs: transactionFs,
    versions: { current: () => app.getVersion() },
    queueGate: { check: _queueIdleForUpdateGate },
    actionLock: {
      acquire(value) {
        if (_updateActionInFlight) return false;
        _updateActionInFlight = value;
        return true;
      },
      release(value) {
        if (_updateActionInFlight === value) _updateActionInFlight = null;
      },
    },
    cleanup: {
      run: ({ forInstall }) => {
        const cleanupPromise = _runQuitCleanup();
        const deadline = new Promise((resolveDeadline) => {
          const timer = setTimeout(() => {
            if (forInstall) {
              try {
                mutateConfig((config) => {
                  if (config.updates?.installIntent) config.updates.installIntent.reason = 'Orbit could not finish closing before the update.';
                  return config;
                });
              } catch (error) {
                orbitStartupLog(`[updates] could not record cleanup failure: ${error?.message || error}`);
              }
            }
            _forceImmediateQuit(forInstall ? 'installer-cleanup-hard-timeout' : 'cleanup-hard-timeout');
            resolveDeadline();
          }, QUIT_GRACEFUL_CHECK_TIMEOUT_MS);
          timer.unref?.();
          cleanupPromise.finally(() => clearTimeout(timer));
        });
        return Promise.race([cleanupPromise, deadline]);
      },
    },
    teardown: { run: () => _teardownOrbitDataForReset() },
    // #7582 — every apply path (panel, notification, auto-quit-on-quit) takes a
    // pre-update snapshot here, after both queue gates and before the install
    // claim. A snapshot that cannot be written refuses the update.
    snapshot: {
      run: ({ fromVersion, toVersion, reason, source }) => createOrbitDataSnapshot({
        orbitDir,
        fromVersion,
        toVersion,
        reason,
        log: (message) => orbitStartupLog(message),
      }).then((result) => {
        // Persist before cleanup: its deadline can exit before installer handoff.
        if (result?.ok === true) _recordUpdateIntent(toVersion, source);
        try { pruneOrbitDataSnapshots({ orbitDir, keep: SNAPSHOT_KEEP, log: (message) => orbitStartupLog(message) }); } catch { /* retention is best-effort */ }
        return result;
      }),
    },
    updater: {
      isDownloaded: () => _updateReady === true && _updatesStatus.state === 'downloaded',
      quitAndInstall: (source) => {
        markNextLaunchCauseSync('update');
        const relaunch = source !== 'auto-quit';
        orbitStartupLog(`[updates] installing downloaded update: source=${source}; silent=true; relaunch=${relaunch}`);
        autoUpdater.quitAndInstall(true, relaunch);
      },
    },
    appLifecycle: { exit: (code) => app.exit(code) },
    cleanConfig: {
      read: async () => {
        try { return JSON.parse(await fsp.readFile(configPath, 'utf8')); }
        catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
      },
      getConsumedRecord: (config) => config?.updates?.lastWipeUpdateTransaction || null,
      build: ({ currentVersion, consumedRecord }) => ({
        updates: {
          autoUpdate: true,
          lastRunVersion: _updateLaunchBaseline?.lastRunVersion || currentVersion,
          installIntent: _updateLaunchBaseline?.installIntent || null,
          launchNotice: _updateLaunchBaseline?.launchNotice || null,
          lastWipeUpdateTransaction: consumedRecord,
        },
      }),
    },
    log: orbitStartupLog,
    reportFailure: (message, result) => {
      orbitStartupLog(`[updates] wipe transaction failure: ${message}`);
      if (result?.ok === false && result?.phases) {
        _publishResetRecovery(result);
      } else {
        _publishResetRecovery({
          ok: false,
          reason: 'wipe-update-transaction-failed',
          failedPhase: 'wipe-update-transaction',
          failures: [{ message }],
          recovery: { persistent: true, nextSteps: 'Restart Orbit to retry, or cancel the wipe request after an incomplete install.' },
        });
      }
    },
  });
  return _updateWipeTransaction;
}

// ── #7582 — one-click rollback to the previous release ────────
// Every DECISION (which release may be offered, which asset to run, whether the
// sha512 matches, what is skipped, what the receipt says) lives in
// src/rollback.js so the CLI path and the updater hook share one implementation.
// This section supplies only the Electron-side capabilities: the queue gate, the
// canonical config write lock, the snapshots, and the install shape.
const ROLLBACK_RELEASE_CACHE_MS = 5 * 60 * 1000;
// The releases feed is GitHub's public API. The panel polls update status every
// five seconds; a cached release list keeps that from becoming an API-budget
// problem while still refreshing every five minutes (and on every explicit
// rollback attempt, which asks for a forced read).
let _rollbackReleaseCache = { at: 0, releases: null, error: null, pending: null };

async function _loadRollbackReleases({ force = false } = {}) {
  const cachedAt = _rollbackReleaseCache.at;
  if (!force && _rollbackReleaseCache.releases && Date.now() - cachedAt < ROLLBACK_RELEASE_CACHE_MS) {
    return _rollbackReleaseCache.releases;
  }
  if (_rollbackReleaseCache.pending) return _rollbackReleaseCache.pending;
  _rollbackReleaseCache.pending = (async () => {
    try {
      const releases = await defaultFetchReleases({});
      _rollbackReleaseCache = { at: Date.now(), releases, error: null, pending: null };
      return releases;
    } catch (error) {
      const message = error?.message || String(error || 'release list unavailable');
      _rollbackReleaseCache = { at: Date.now(), releases: null, error: message, pending: null };
      orbitStartupLog(`[rollback] release list unavailable: ${message}`);
      return null;
    }
  })();
  return _rollbackReleaseCache.pending;
}

function _rollbackSnapshotDependencies() {
  const log = (message) => orbitStartupLog(message);
  return {
    createSnapshot: (options) => createOrbitDataSnapshot({ ...options, orbitDir, log }),
    pruneSnapshots: () => pruneOrbitDataSnapshots({ orbitDir, keep: SNAPSHOT_KEEP, log }),
    findSnapshotForVersion: (options) => findSnapshotForVersion({ ...options, orbitDir }),
    writeRestoreRequest: (options) => writePendingRestoreRequest({ ...options, orbitDir }),
  };
}

function _recordRollbackSkip(record) {
  mutateConfig((config) => writeSkipRecordToConfig(config, record));
  return record;
}

async function _recordRollbackReceipt(entry) {
  const recorded = await appendRollbackHistory({ orbitDir, entry });
  try {
    mutateConfig((config) => {
      const updates = config.updates && typeof config.updates === 'object' && !Array.isArray(config.updates)
        ? config.updates
        : (config.updates = {});
      updates.lastRollback = entry;
      return config;
    });
  } catch (error) {
    orbitStartupLog(`[rollback] receipt could not be mirrored into config: ${error?.message || error}`);
  }
  return recorded;
}

const _skipVersionPolicy = createSkipVersionPolicy({
  readConfig: () => { try { return loadConfig() || {}; } catch { return {}; } },
  writeConfig: (mutator) => mutateConfig(mutator),
  log: (message) => orbitStartupLog(message),
});

/**
 * Install the verified installer the same way an update is applied:
 * stop the server and children, then hand the process to the installer.
 *
 * Windows: `<installer> --updated /S` — byte-for-byte the argument shape
 * electron-updater's NsisUpdater uses. /S makes NSIS silent, and the
 * installer's own clean-install prompt is `IfSilent`-gated in
 * scripts/nsis-after-install.nsh, so a rollback can never fire the
 * clean-install / wipe prompt. The wipe-on-next-update sentinel is a separate
 * request file this path never writes.
 *
 * macOS: electron-updater updates through a bundled native helper (ShipIt) that
 * a script cannot invoke, so the verified installer is opened for the operator
 * to complete. The hash is still verified before anything opens.
 *
 * Linux: an AppImage is replaced in place and relaunched (what AppImageUpdater
 * does); a .deb is opened in the desktop's package installer, because
 * installing it needs root. See src/rollback-linux.js.
 */
async function _installVerifiedRollback({ installerPath, toVersion, platform = process.platform }) {
  _recordUpdateIntent(toVersion, 'rollback');
  const { spawn } = require('../src/managed-child-process.cjs');
  try {
    await _runQuitCleanup();
  } catch (error) {
    orbitStartupLog(`[rollback] cleanup before install threw: ${error?.message || error}`);
  }
  if (platform === 'win32') {
    markNextLaunchCauseSync('update');
    const child = spawn(installerPath, ['--updated', '/S'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    orbitStartupLog(`[rollback] installer started (pid=${child.pid || 'unknown'}): ${installerPath} --updated /S`);
    setTimeout(() => app.exit(0), 250);
    return { ok: true, started: true };
  }
  if (platform === 'linux') {
    const { installVerifiedLinuxRollback } = await import('../src/rollback-linux.js');
    const result = installVerifiedLinuxRollback({ installerPath, spawnImpl: spawn, log: orbitStartupLog });
    if (result.ok && result.relaunch) {
      markNextLaunchCauseSync('update');
      const child = spawn(result.relaunch, [], { detached: true, stdio: 'ignore' });
      child.unref();
      setTimeout(() => app.exit(0), 250);
    }
    return result;
  }
  const child = spawn('open', [installerPath], { detached: true, stdio: 'ignore' });
  child.unref();
  orbitStartupLog(`[rollback] opened verified installer for a manual install: ${installerPath}`);
  return { ok: true, started: true, manual: true };
}

async function _rollbackOrbitWithQueueGate({ restoreData = false, dryRun = false, source = 'ui' } = {}) {
  if (!dryRun && _updateActionInFlight) {
    return { ok: false, reason: 'action-in-progress', message: 'An update, rollback, or reset is already in progress.' };
  }
  if (!dryRun) _updateActionInFlight = 'rollback';
  let handedToInstaller = false;
  try {
    if (!dryRun && app.isPackaged === false) {
      // Same rule the updater follows: never drive an install from a dev run.
      return { ok: false, reason: 'not-packaged', message: 'Rollback installs only run in a packaged build.' };
    }
    const snapshotDeps = _rollbackSnapshotDependencies();
    const result = await runRollback({
      orbitDir,
      runningVersion: ORBIT_VERSION,
      platform: process.platform,
      dryRun,
      restoreData: restoreData === true,
      mode: 'ui',
      log: (message) => orbitStartupLog(message),
      queueGate: { check: _queueIdleForUpdateGate },
      fetchReleases: () => _loadRollbackReleases({ force: true }),
      ...snapshotDeps,
      recordSkip: _recordRollbackSkip,
      writeReceipt: _recordRollbackReceipt,
      install: _installVerifiedRollback,
    });
    if (result.applied === true) handedToInstaller = true;
    else if (result.dryRun === true) orbitStartupLog(`[rollback] dry-run ${source}: would install ${result.plan?.toVersion}`);
    return result;
  } finally {
    // A real apply keeps the lock: the installer owns the process from here.
    if (!handedToInstaller && !dryRun) _updateActionInFlight = null;
  }
}

async function _rollbackPanelState() {
  let releases = null;
  try { releases = await _loadRollbackReleases({}); } catch { releases = null; }
  const releasesUnavailable = _rollbackReleaseCache.error || (releases === null ? 'Release list unavailable.' : null);
  const target = Array.isArray(releases) ? selectRollbackRelease(releases, { runningVersion: ORBIT_VERSION }) : null;
  let history = [];
  try { history = await readRollbackHistory({ orbitDir }); } catch { history = []; }
  let configSnapshot = {};
  try { configSnapshot = loadConfig() || {}; } catch { configSnapshot = {}; }
  let snapshots = [];
  try {
    snapshots = listOrbitDataSnapshots(null, orbitDir)
      .filter((snapshot) => snapshot.complete)
      .slice(0, 5)
      .map((snapshot) => ({ name: snapshot.name, kind: snapshot.kind, fromVersion: snapshot.fromVersion, toVersion: snapshot.toVersion, createdAt: snapshot.manifest?.createdAt || null, directory: snapshot.directory }));
  } catch { snapshots = []; }
  const restoreSnapshot = findSnapshotForVersion({ toVersion: ORBIT_VERSION, orbitDir });
  return {
    currentVersion: ORBIT_VERSION,
    target: target
      ? {
        version: target.tag_name ? String(target.tag_name).replace(/^v/i, '') : null,
        publishedAt: target.published_at || null,
        url: target.html_url || null,
      }
      : null,
    releasesUnavailable,
    skip: readSkipRecord(configSnapshot),
    lastRollback: history[0] || configSnapshot?.updates?.lastRollback || null,
    dataRestoreAvailable: Boolean(restoreSnapshot),
    restoreSnapshot: restoreSnapshot ? { name: restoreSnapshot.name, directory: restoreSnapshot.directory } : null,
    snapshots,
  };
}

/**
 * Startup work that must happen BEFORE the queue opens (#7582): consume a
 * pending data restore, then settle a receipt whose install was interrupted.
 */
async function _consumeRollbackStartupWork({ mode } = {}) {
  const log = (message) => orbitStartupLog(message);
  try {
    const restore = await consumePendingDataRestore({
      orbitDir,
      runningVersion: ORBIT_VERSION,
      createCurrentDataSnapshot: (options) => createOrbitDataSnapshot({ ...options, orbitDir, log }),
      restore: ({ snapshotDirectory }) => restoreOrbitDataFromSnapshot({ snapshotDirectory, orbitDir, log }),
      log,
    });
    if (restore.action !== 'none') {
      orbitStartupLog(`[rollback] startup data restore (${mode || 'unknown'}): ${restore.action}${restore.reason ? ` — ${restore.reason}` : ''}`);
    }
  } catch (error) {
    orbitStartupLog(`[rollback] startup data restore threw: ${error?.message || error}`);
  }
  try {
    const history = await readRollbackHistory({ orbitDir });
    const settled = reconcileRollbackReceipt({ receipt: history[0] || null, runningVersion: ORBIT_VERSION });
    if (settled.changed) {
      await _recordRollbackReceipt(settled.entry);
      orbitStartupLog(`[rollback] receipt settled: ${settled.state} (${settled.entry.fromVersion} -> ${settled.entry.toVersion}, running ${ORBIT_VERSION})`);
    }
  } catch (error) {
    orbitStartupLog(`[rollback] receipt reconciliation failed: ${error?.message || error}`);
  }
  try {
    pruneOrbitDataSnapshots({ orbitDir, keep: SNAPSHOT_KEEP, log });
  } catch (error) {
    orbitStartupLog(`[rollback] snapshot retention failed: ${error?.message || error}`);
  }
}

function setupAutoUpdater() {
  // Orbit owns every install trigger so native updater shutdown behavior can
  // never bypass the queue gate or transaction claim.
  autoUpdater.autoInstallOnAppQuit = false;
  // Only run in packaged builds — skip in dev to avoid noise
  if (!app.isPackaged) {
    _setUpdatesStatus({ state: 'idle' });
    return;
  }

  const autoUpdateEnabled = _updatesAutoUpdateEnabled();
  autoUpdater.autoDownload = autoUpdateEnabled;

  // #7582 — the FAILURE CONDITION guard: a version Orbit just rolled back from
  // is never offered and never downloaded again. electron-updater consults
  // isUpdateSupported() from inside isUpdateAvailable(), BEFORE it emits
  // 'update-available' and before the autoDownload branch can start a download
  // (node_modules/electron-updater/out/AppUpdater.js), so returning false here
  // means nothing is offered, downloaded, or installed for that version. Only a
  // strictly newer release clears the record, and it is cleared here — never by
  // a lower or equal version.
  autoUpdater.isUpdateSupported = (info) => {
    try {
      const allowed = _skipVersionPolicy.isUpdateSupported(info) === true;
      if (!allowed) {
        _setUpdatesStatus({ state: 'skipped', skippedVersion: info?.version || null });
      }
      return allowed;
    } catch (error) {
      // A policy failure must not brick update checks; it fails open and logs.
      orbitStartupLog(`[updates] skip-version policy failed open: ${error?.message || error}`);
      return true;
    }
  };

  autoUpdater.on('checking-for-update', () => {
    _setUpdatesStatus({ state: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    _setUpdatesStatus({ state: 'available', availableVersion: info?.version || null });
  });
  autoUpdater.on('update-not-available', () => {
    _updateReady = false;
    _setUpdatesStatus({ state: 'idle' });
  });
  autoUpdater.on('download-progress', (progress) => {
    _setUpdatesStatus({
      state: 'downloading',
      availableVersion: _updatesStatus.availableVersion,
      percent: Number.isFinite(Number(progress?.percent)) ? Number(progress.percent) : null,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    _updateReady = true;
    const targetVersion = _getUpdateWipeTransaction().setDownloadedUpdate(info);
    _setUpdatesStatus({ state: 'downloaded', availableVersion: targetVersion });
    if (!Notification.isSupported()) return;
    orbitStartupLog('[ding-trace] auto-updater FIRED Notification "Orbit update ready" (update-downloaded on launch)');
    const n = new Notification({
      title: 'Orbit update ready',
      body: 'A new version has been downloaded. Click to restart and apply the update.',
      actions: [{ type: 'button', text: 'Restart and Update' }],
    });
    n.on('action', () => { void _applyDownloadedUpdateWithQueueGate('notification-apply'); });
    n.on('click',  () => { void _applyDownloadedUpdateWithQueueGate('notification-apply'); });
    n.show();
  });

  autoUpdater.on('error', (err) => {
    // Log only — never surface updater errors to the user as modals
    _setUpdatesStatus({ state: 'error', error: err?.message || String(err || 'Update check failed') });
    orbitStartupLog(`autoUpdater error: ${err?.message}`);
    console.error('[Orbit] autoUpdater error:', err?.message);
  });

  if (!autoUpdateEnabled) {
    _setUpdatesStatus({ state: 'idle' });
    return;
  }

  // Check on launch, then every 4 hours
  autoUpdater.checkForUpdates().catch(() => {});
  _autoUpdaterInterval = setInterval(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 4 * 60 * 60 * 1000);
}

ipcMain.handle('updates:getStatus', () => _currentUpdatesStatus());
ipcMain.handle('updates:dismissLaunchNotice', () => {
  mutateConfig((config) => {
    if (config.updates) config.updates.launchNotice = null;
    return config;
  });
  return _setUpdatesStatus({ launchNotice: null });
});

async function _checkForUpdatesNow() {
  try {
    if (!app.isPackaged) return _setUpdatesStatus({ state: 'idle' });
    _setUpdatesStatus({ state: 'checking' });
    await autoUpdater.checkForUpdates();
    return _currentUpdatesStatus();
  } catch (err) {
    return _setUpdatesStatus({ state: 'error', error: err?.message || String(err || 'Update check failed') });
  }
}

ipcMain.handle('updates:checkNow', _checkForUpdatesNow);

ipcMain.handle('updates:apply', async () => _applyDownloadedUpdateWithQueueGate());

// ── #7582 — rollback IPC ──────────────────────────────────────
ipcMain.handle('updates:getRollbackState', async () => {
  try {
    return { ok: true, ...(await _rollbackPanelState()) };
  } catch (error) {
    return { ok: false, error: error?.message || 'Rollback state unavailable' };
  }
});

ipcMain.handle('updates:rollback', async (_event, options = {}) => {
  const restoreData = options?.restoreData === true;
  const dryRun = options?.dryRun === true;
  try {
    return await _rollbackOrbitWithQueueGate({ restoreData, dryRun, source: dryRun ? 'dry-run' : 'explicit-rollback' });
  } catch (error) {
    orbitStartupLog(`[rollback] failed: ${error?.message || error}`);
    return { ok: false, reason: 'rollback-failed', message: error?.message || 'The rollback failed.' };
  }
});

ipcMain.handle('updates:stopSkipping', async () => {
  try {
    const record = _skipVersionPolicy.describe();
    _skipVersionPolicy.stopSkipping();
    _setUpdatesStatus({ state: 'idle' });
    orbitStartupLog(`[rollback] skip cleared by the operator${record?.version ? ` (was ${record.version})` : ''}`);
    return { ok: true, cleared: record?.version || null };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not clear the skipped version' };
  }
});

ipcMain.handle('updates:reset', async () => _resetOrbitWithQueueGate());

ipcMain.handle('updates:getResetRecovery', async () => _pendingResetRecoveryResult);

ipcMain.handle('updates:getWipeOnNextUpdate', async () => {
  return { enabled: await _getUpdateWipeTransaction().isWipeRequested() };
});

ipcMain.handle('updates:setWipeOnNextUpdate', async (_event, enabled) => {
  return _getUpdateWipeTransaction().setWipeRequested(enabled === true);
});

process.once('exit', () => { void _updateWipeTransaction?.noteProcessExit(); });

async function clearApolloData(token) {
  const port = getServerPort() || resolveOrbitPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'x-orbit-token': token };

  try {
    const convsResp = await fetch(`${baseUrl}/apollo/conversations`, { headers });
    if (convsResp.ok) {
      const convs = await convsResp.json();
      await Promise.all(convs.map((conversation) =>
        fetch(`${baseUrl}/apollo/conversations/${conversation.id}`, { method: 'DELETE', headers }).catch((error) => console.error(error))
      ));
    }
  } catch (error) { console.error('[Orbit] Error clearing Apollo conversations:', error); }

  try {
    const foldersResp = await fetch(`${baseUrl}/apollo/folders`, { headers });
    if (foldersResp.ok) {
      const folders = await foldersResp.json();
      await Promise.all(folders.map((folder) =>
        fetch(`${baseUrl}/apollo/folders/${folder.id}`, { method: 'DELETE', headers }).catch((error) => console.error(error))
      ));
    } else if (foldersResp.status === 404) {
      orbitStartupLog('[Orbit] /apollo/folders not found, skipping');
    }
  } catch (error) { console.error('[Orbit] Error clearing Apollo folders:', error); }

  try {
    const artifactsResp = await fetch(`${baseUrl}/apollo/artifacts`, { headers });
    if (artifactsResp.ok) {
      const artifacts = await artifactsResp.json();
      await Promise.all(artifacts.map((artifact) =>
        fetch(`${baseUrl}/apollo/artifacts/${artifact.id}`, { method: 'DELETE', headers }).catch((error) => console.error(error))
      ));
    } else if (artifactsResp.status === 404) {
      orbitStartupLog('[Orbit] /apollo/artifacts not found, skipping');
    }
  } catch (error) { console.error('[Orbit] Error clearing Apollo artifacts:', error); }
}

// ── Server sidecar mode ───────────────────────────────────────
// When server-manager spawns process.execPath with ORBIT_SERVER_MODE=1 in a
// packaged app, Electron loads from app.asar (full Node + asar module support)
// but we skip all UI and just run the HTTP server.
if (process.env.ORBIT_SERVER_MODE) {
  if (app.dock) app.dock.hide();
  app.on('window-all-closed', () => { /* stay alive — no windows in server mode */ });
  app.whenReady().then(async () => {
    try {
      const startupMode = process.env.ORBIT_STANDALONE_SERVER_MODE === '1'
        ? 'standalone-server'
        : 'server-sidecar';
      await _getUpdateWipeTransaction().consumeAtStartup({ mode: startupMode });
      // #7582 — a rollback's pending data restore lands here: before the queue
      // opens, and only for the version the request was made for.
      await _consumeRollbackStartupWork({ mode: startupMode });
      ensureOrbitDirs();
      const { startOrbit } = await import('../src/server.js');
      await startOrbit({ port: resolveOrbitPort() });
    } catch (err) {
      Sentry.captureException(err);
      console.error('[server-sidecar] Fatal:', err);
      process.exit(1);
    }
  });
  // Skip all normal app setup below
} else {

// ── IPC: Memtrace enabled toggle ─────────────────────────────
ipcMain.handle('memtrace:getEnabled', async () => _readMemtraceEnabledState());

ipcMain.handle('memtrace:setEnabled', async (_e, val) => {
  try {
    const enabled = await _writeMemtraceEnabledState(val);
    if (enabled) {
      _resetDeferredMemtraceAutoStart();
      _memtraceStatus = { ..._memtraceStatus, state: 'starting', lastPollAt: Date.now() };
      _pushMemtraceStatus();
      await _startMemtraceDaemon();
      if (_memtraceStatus.state === 'workspace-identity-unavailable') {
        return {
          ok: false,
          reason: 'workspace-identity-unavailable',
          error: _memtraceStatus.lastError || 'Memtrace is still connecting to the configured workspace.',
        };
      }
    } else {
      _resetDeferredMemtraceAutoStart();
      await _stopMemtraceDaemon();
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('memtrace:restartDaemon', async () => {
  try {
    const enabled = await _readMemtraceEnabledState();
    if (enabled) {
      orbitStartupLog('Memtrace: restarting daemon');
      _memtraceAutoStartFired = false;
      _memtraceAutoStartPromise = null;
      _memtraceStatus = { ..._memtraceStatus, state: 'starting', lastPollAt: Date.now() };
      _pushMemtraceStatus();
      // Preflight identifies the live owner before stopping anything. This is
      // the one deliberate repair path allowed to stop a verified conflicting
      // Memtrace daemon; normal startup and recovery leave it untouched.
      await _startMemtraceDaemon({ explicitRepair: true });
      return { ok: true };
    }
    return { ok: false, error: 'Memtrace is not enabled' };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('memtrace:runQuickAction', async (_e, action) => {
  try {
    return await _runMemtraceCliAction(action);
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc'), stderr: err?.stderr || '' };
  }
});

// ── IPC: Memtrace status ──────────────────────────────────────
ipcMain.handle('memtrace:getStatus', async () => ({ ..._memtraceStatus, licenseSource: _readMemtraceLicenseSource() }));

// #7223 — Desktop receipts. getNotifications reads the REAL state from the
// packaged CLI; a failed/ambiguous read falls back to Orbit's last-known
// setting (no error surfaced — the panel treats that as normal).
ipcMain.handle('memtrace:getNotifications', async () => {
  const stored = isMemtraceDesktopReceiptsEnabled(loadConfig());
  const real = await _memtraceReadNotificationsState();
  return { enabled: real !== null ? real : stored, source: real !== null ? 'cli' : 'orbit-setting' };
});

ipcMain.handle('memtrace:setNotifications', async (_e, val) => {
  try {
    const enabled = !!val;
    const cfg = loadConfig();
    if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
    cfg.settings.memtraceDesktopReceiptsEnabled = enabled;
    saveConfig(cfg);
    _memtraceSetNotificationsCli(enabled);
    return { ok: true, enabled };
  } catch (err) {
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// ── IPC: first-run setup handlers — registered early so setup.html
// can call them immediately on page load without a race condition ──
ipcMain.handle('setup:initConfig', async () => {
  try {
    orbitStartupLog('setup:initConfig — creating config + vault');
    const { initQueue }          = await import('../src/queue.js');
    const { defaultProjectsRoot, invalidateConfigCache, isSandboxDataDir, loadConfig, saveConfig } = await import('../src/config.js');
    const { ensureOrbitDirs: _ensureOrbitDirs, orbitDir } = await import('../src/paths.js');
    _ensureOrbitDirs();
    await initQueue();
    if (!existsSync(configPath)) {
      saveConfig({
        port: 4853,
        global_context_dir: join(orbitDir, 'global'),
        projectsRoot: isSandboxDataDir() ? join(orbitDir, 'projects') : defaultProjectsRoot(),
        projects: {},
      });
      invalidateConfigCache({ drop: true, source: 'first-boot-defaults' });
      saveConfig(loadConfig());
      invalidateConfigCache({ drop: true, source: 'first-boot-defaults' });
      saveConfig(loadConfig());
    }
    const { initVault, isVaultInitialized } = await import('../src/vault.js');
    const { hasKeychainPassword } = await import('../src/vault-key.js');
    // CRITICAL: don't call initVault() if a master password already exists
    // in the keychain — that would overwrite the existing encrypted vault.
    // isVaultInitialized() is sync and only checks the in-process cache +
    // legacy file; in the Electron main process the cache is never primed
    // (the cache primer runs only in the server child process), and post-
    // migration the legacy file is gone, so isVaultInitialized() returns
    // false even when the vault is genuinely fine. The async keychain check
    // covers that gap.  See context/audits/audit-vault-corruption-post-1663.md
    const keychainHasPassword = await hasKeychainPassword();
    if (!isVaultInitialized() && !keychainHasPassword) {
      // #2168 — the server child is the sole vault writer. setup:initConfig
      // normally runs in the setup wizard BEFORE the server child exists, so
      // the direct initVault() below is the documented pre-server exception.
      // But if the server child IS already online (a setup re-run, or any
      // future re-entry), route the create-only init through it — a vault
      // WRITE must never happen in main while a second writer is live.
      if (getServerState() === 'online' || getServerState() === 'degraded') {
        await _vaultServerInit();
      } else {
        const { randomBytes } = await import('node:crypto');
        await initVault(randomBytes(32).toString('hex'));
      }
    }
    orbitStartupLog('setup:initConfig — done');
    return { ok: true };
  } catch (err) {
    orbitStartupLog(`setup:initConfig error: ${err.message}`);
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

ipcMain.handle('setup:startServer', async () => {
  try {
    orbitStartupLog('setup:startServer — sign-in complete, enabling dashboard load');
    _signInComplete = true;
    // Optional Memtrace installation/configuration runs in its existing
    // post-dashboard lifecycle, after the document is usable.
    // #3514a — re-arm the splash so the post-sign-in dashboard load is bridged
    // the same way a cold boot is (no cream / frozen setup.html during the load).
    await _beginDashboardBridge('post-sign-in');
    const state = getServerState();
    orbitStartupLog(`setup:startServer — server state: ${state}`);

    if (state === 'online' || state === 'degraded') {
      // Already online — load dashboard directly (onStateChange won't fire again).
      if (win && !win.isDestroyed()) {
        loadDashboard(win, getServerPort())
          .then(() => _scheduleMemtraceAutoStartAfterDashboard('setup loadDashboard resolved'))
          .catch((err) => {
            console.error('[Orbit] setup:startServer loadDashboard error:', err.message);
          });
      }
    } else if (state === 'starting') {
      // Still starting — onStateChange('online') will fire → loadDashboard automatically.
      orbitStartupLog('setup:startServer — server still starting, waiting for online');
    } else {
      // Server failed / idle — need to start it now.
      // In dev mode use the inline approach; in production use the sidecar.
      orbitStartupLog(`setup:startServer — server not running (state=${state}), starting now`);
      if (_devUseChildServer()) {
        // Dev-from-source default: start the server as a CHILD process after
        // sign-in. Opt out with ORBIT_DEV_CHILD_SERVER=0 for the in-process path.
        await _startDevChildServer();
        const setupAdopted = await adoptIfRunning();
        if (!setupAdopted) {
          startPolling();
        }
      } else if (!app.isPackaged) {
        try {
          const { startOrbit } = await import('../src/server.js');
          await Promise.race([
            startOrbit({ port: resolveOrbitPort() }),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('startOrbit() timed out after 60s')), 60_000),
            ),
          ]);
        } catch (err) {
          orbitStartupLog(`setup:startServer inline start error: ${err.message}`);
        }
        // Adopt so server-manager transitions to 'online' and fires onStateChange.
        const setupAdopted = await adoptIfRunning();
        if (!setupAdopted) {
          startPolling();
        }
      } else {
        startServer();
        // onStateChange('online') will fire when the sidecar comes up.
      }
    }
    return { ok: true };
  } catch (err) {
    orbitStartupLog(`setup:startServer error: ${err.message}`);
    return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
  }
});

// ── Image Studio sidecar ──────────────────────────────────────
ipcMain.handle('orbit:getStartupGraceInfo', async () => {
  const serverState = getServerState();
  const failureDetails = serverState === 'error' ? await getServerFailureDetails() : null;
  return {
    appReadyAt: _appReadyAt,
    graceMs: STARTUP_GRACE_MS,
    serverState,
    failure: failureDetails ? createStartupFailurePayload(failureDetails) : null,
    // #7218 — the sidecar's own startup lifecycle. Null once the generation has
    // reached essential readiness (or died), so the splash cannot keep claiming
    // "Server booting" for a process that is gone.
    startupLifecycle: getStartupLifecycleSnapshot(),
  };
});

// The renderer calls this only after init and a double requestAnimationFrame.
// Main binds the signal to this boot, this BrowserWindow, and this app-owned
// navigation before forwarding it to the server-side one-shot barrier.
ipcMain.on('orbit:dashboardReady', (event, payload = {}) => {
  const primary = !!(win && !win.isDestroyed() && event.sender === win.webContents);
  const bootMatches = payload.bootId === _bootReadinessId;
  const navigationMatches = String(payload.navigationId || '') === String(_primaryDashboardNavigationId || '');
  const validBootPaint = primary && bootMatches && navigationMatches && !_primaryDashboardReloaded;
  const phase = payload.phase === 'shell' ? 'shell' : 'ready';

  // Reveal the static dashboard shell as soon as Chromium has painted it. This
  // is deliberately separate from the full readiness signal below: background
  // reconciliation must remain gated until init() has finished, but the user
  // should not stare at a cycling splash while bounded data hydration proceeds.
  if (phase === 'shell') {
    if (validBootPaint && !_dashboardShellReadyReceived) {
      _dashboardShellReadyReceived = true;
      if (_dashboardLoadStartedAt !== null) {
        _recordDashboardStartupPhase('load_url_to_shell_paint', Date.now() - _dashboardLoadStartedAt);
      }
      orbitStartupLog('[startup] dashboard shell painted — revealing before data hydration');
      _revealMainAndCloseSplash('dashboard-shell-ready', { allowShellReady: true });
    }
    return;
  }

  if (validBootPaint && !_bootPaintSignalAccepted) {
    _bootPaintSignalAccepted = true;
    if (payload.reason === 'dashboard-ready'
      && Number.isFinite(_mainToDashboardLoadMs)
      && Number.isFinite(payload.rendererReadyMs)
      && Number.isFinite(payload.rendererServerIpcMs)) {
      const mainProcessMs = _mainToDashboardLoadMs;
      const rendererMs = payload.rendererReadyMs;
      const mainServerIpcMs = _startupServerIpcStartedAt == null || _startupServerIpcEndedAt == null
        ? 0
        : Math.max(0, Math.min(_dashboardLoadStartedAt, _startupServerIpcEndedAt) - _startupServerIpcStartedAt);
      const totalMs = mainProcessMs + rendererMs;
      const serverIpcMs = Math.min(totalMs, mainServerIpcMs + payload.rendererServerIpcMs);
      const marker = readNextLaunchCauseMarkerSync();
      let openedAtLogin = false;
      openedAtLogin = wasOpenedAtLogin();
      const launchCause = classifyColdStartLaunchCause({
        argv: process.argv,
        env: process.env,
        openedAtLogin,
        marker,
      });
      void appendJourneyPerf({ journey: 'cold_start', totalMs, mainProcessMs, rendererMs,
        clientMs: totalMs - serverIpcMs, serverIpcMs, launchCause,
        phases: _coldStartPhaseRecord?.phases,
        phaseKinds: _coldStartPhaseRecord?.phaseKinds,
      }, app.getVersion()).then(wrote => {
        if (wrote || marker?.stale) consumeNextLaunchCauseMarkerSync();
      }).catch(error => {
        console.warn('[journey-perf] startup write failed:', error);
      });
    }
    void _forwardBootReadinessToServer({
      trigger: 'paint-signal',
      bootId: _bootReadinessId,
      navigationId: _primaryDashboardNavigationId,
      primary: true,
      reload: false,
      firstContentfulPaintMs: Number(payload.firstContentfulPaintMs) || null,
    });
  } else {
    orbitStartupLog(`[boot-readiness] ignored renderer signal primary=${primary} bootMatches=${bootMatches} navigationMatches=${navigationMatches} reload=${_primaryDashboardReloaded} duplicate=${_bootPaintSignalAccepted}`);
  }

  if (!_dashboardReadyReceived && primary) {
    _dashboardReadyReceived = true;
    if (_dashboardLoadStartedAt !== null) {
      _recordDashboardStartupPhase('load_url_to_renderer_module_graph', Date.now() - _dashboardLoadStartedAt);
    }
    _emitDashboardStartupBudget();
    orbitStartupLog('[startup] orbit:dashboardReady received — revealing main window');
    _revealMainAndCloseSplash('dashboard-ready');
    _returningUserAuthRefresh.scheduleAfterDashboard('dashboard-ready');
    try { _sessionsPopout.restore(); } catch (error) { orbitStartupLog(`sessionsPopout restore error: ${error?.message || error}`); }
  }
});

const IS_PORT = IMAGE_STUDIO_BACKEND_PORT;
let _isActivePort = IS_PORT;
const MEMTRACE_HOST = '127.0.0.1';
const MEMTRACE_PORT = 3030;
const MEMTRACE_LOCK_DIR = join(locksDir, 'memtrace-daemon.lock');
const MEMTRACE_LOCK_OWNER_FILE = join(MEMTRACE_LOCK_DIR, 'owner.json');
const MEMTRACE_STATE_FILE = join(buildTmpDir, 'memtrace-daemon-state.json');
const MEMTRACE_OWNER_ESCALATION_FILE = join(buildTmpDir, 'memtrace-owner-escalation.json');
const MEMTRACE_DAEMON_LOG_FILE = join(buildTmpDir, 'memtrace-daemon-output.json');
const MEMTRACE_DAEMON_LOG_MAX_LINES = 200;
const MEMTRACE_DAEMON_LOG_MAX_LINE_BYTES = 10 * 1024;
const MEMTRACE_ANSI_RE = /\x1B\[[0-9;]*[mGKHF]/g;
const MEMTRACE_START_FIRST_PROBE_TIMEOUT_MS = 120_000;
const MEMTRACE_START_WARN_AT_MS = 90_000;
const MEMTRACE_START_HARD_TIMEOUT_MS = MEMTRACE_RECOVERY_MAX_MS;
const MEMTRACE_START_POLL_INTERVAL_MS = 5_000;
const MEMTRACE_SEIZE_PROBE_GRACE_MS = 30 * 60 * 1000;
let _memtraceLaunchPromise = null;
// Last evaluateMemtraceRecoveryBudget() verdict that ended a startup attempt, so
// the termination log can name the real reason instead of guessing.
let _memtraceStartupFailureDetail = null;
let _memtraceStartupPortCleanupPromise = null;
let _memtraceInstallPromise = null;
let _memtraceLocalInstallDir = null;

function _isLiveWindow(targetWindow) {
  return !!targetWindow
    && !targetWindow.isDestroyed()
    && !!targetWindow.webContents
    && !targetWindow.webContents.isDestroyed();
}

// Set while Orbit is deliberately replacing the backend process, so the old
// child's non-zero exit is not recorded as a launch failure.
let _imageStudioReplacedPid = null;

// ── Image Studio backend ownership (#7593) ────────────────────
// This process spawns and owns Image Studio's backend, so it is also the
// process that may stop it. #7593 exposes that as a restart: the Image Studio
// mode UI (IPC), the Orbit server (POST /image-studio/restart on the local
// control listener), and Image Studio's own `npm run server:restart` all end up
// in restartImageStudioFromMain below. Two things keep the ownership claim
// honest: only a pid this process recorded from its own ChildProcess handle is
// stopped without inspection, and anything else must first prove an Orbit
// parent through the port-owner check in src/image-studio-process.js.
function _imageStudioCheckoutPath() {
  return app.isPackaged
    ? join(process.resourcesPath, 'image-studio')
    : join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'Image Studio');
}

function _imageStudioGuardPath() {
  return join(__dirname, 'image-studio-single-backend-guard.cjs');
}

function _trackImageStudioBackendChild(child) {
  _isChild = child;
  _isChildPid = child.pid || null;
  attachQuietImageStudioChildLogging(child, {
    log: orbitStartupLog,
    label: '[image-studio]',
    onFailure: (detail) => {
      _imageStudioLastError = new ImageStudioLaunchError(`Image Studio backend could not bind port ${_isActivePort}: ${detail}`, {
        code: 'IMAGE_STUDIO_PORT_COLLISION',
        details: { port: _isActivePort, pid: _isChildPid },
      });
    },
  });
  child.on('error', err => {
    _imageStudioLastError = new ImageStudioLaunchError(`Image Studio backend spawn failed: ${err?.message || err}`, {
      code: 'IMAGE_STUDIO_SPAWN_FAILED',
      details: { port: _isActivePort, pid: _isChildPid },
      cause: err,
    });
    orbitStartupLog(`[image-studio] spawn error: ${_imageStudioLastError.message}`);
  });
  child.on('exit', code => {
    orbitStartupLog(`[image-studio] exited (code=${code})`);
    if (code !== 0 && !_imageStudioLastError && !_imageStudioReplacedPid) {
      _imageStudioLastError = new ImageStudioLaunchError(`Image Studio backend exited during launch with code ${code}.`, {
        code: 'IMAGE_STUDIO_BACKEND_EXITED',
        details: { port: _isActivePort, pid: child.pid || null, exitCode: code },
      });
    }
    if (_isChild === child) {
      _isChild = null;
      _isChildPid = null;
    }
  });
  return child;
}

function _spawnImageStudioBackendProcess({ isPath, port, serverPath, guardPath, cwd }) {
  const child = nodeSpawn(process.execPath || 'node', buildImageStudioChildArgs(serverPath, port, {
    guardPath: guardPath || _imageStudioGuardPath(),
  }), {
    cwd: cwd || isPath,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildImageStudioChildEnv(isPath, port),
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
  return _trackImageStudioBackendChild(child);
}

const _performLocalImageStudioRestartInMain = createLocalImageStudioRestartPerformer({
  spawnBackend: _spawnImageStudioBackendProcess,
  ownedPidProvider: () => _isChildPid || null,
  log: orbitStartupLog,
});

let _imageStudioRestartService = null;
function _getImageStudioRestartService() {
  if (!_imageStudioRestartService) {
    _imageStudioRestartService = createImageStudioRestartService({
      // This process's own resolution is authoritative here: it is the path
      // startImageStudio spawns from, so a restart can never relaunch a
      // different checkout than the one the user is looking at.
      resolveTarget: () => {
        const isPath = _imageStudioCheckoutPath();
        return isPath ? { path: isPath, port: _isActivePort || IS_PORT, source: 'launcher' } : null;
      },
      performRestart: ({ isPath, port }) => _performLocalImageStudioRestartInMain({ isPath, port })
        .then(report => ({ ...report, performedBy: 'orbit-main' })),
      // The stop half of a restart is intentional: mark the pid so the exit
      // handler does not record the killed child as a launch failure.
      beforeRestart: async () => {
        _imageStudioReplacedPid = _isChildPid || null;
        _imageStudioLastError = null;
      },
      log: orbitStartupLog,
    });
  }
  return _imageStudioRestartService;
}

/** Restart Image Studio's backend from the Electron main process (#7593). */
async function restartImageStudioFromMain({ force = false, actor = 'unspecified' } = {}) {
  try {
    const report = await _getImageStudioRestartService().restartImageStudio({ force, actor });
    if (report?.ok === true) {
      // The old child's exit landed while it was being replaced; clear anything
      // it recorded so the next window open is not told the backend "exited
      // during launch".
      _imageStudioLastError = null;
      // The standalone Sivants Studio window, when open, is showing pages served
      // by the process that was just replaced — reload it as well. The embedded
      // mode frame is reloaded by the Orbit renderer that asked for the restart.
      if (_isLiveWindow(imageStudioWindow)) {
        try {
          imageStudioWindow.webContents.reloadIgnoringCache();
        } catch (error) {
          orbitStartupLog(`[image-studio] window reload after restart failed: ${error?.message || error}`);
        }
      }
    }
    return report;
  } finally {
    _imageStudioReplacedPid = null;
  }
}

async function _waitForImageStudioServer(timeoutMs = 5000, port = _isActivePort) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    if (_imageStudioLastError) throw _imageStudioLastError;
    try {
      const health = await checkImageStudioHealth(port);
      if (health.healthy) return true;
    } catch (err) {
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (lastError) throw lastError;
  throw new ImageStudioLaunchError(`Image Studio backend did not become ready on port ${port}.`, {
    code: 'IMAGE_STUDIO_BACKEND_TIMEOUT',
    details: { port },
  });
}

async function _showImageStudioLaunchFailure(error) {
  const detail = error?.message || String(error || 'Sivants Studio could not open.');
  orbitStartupLog(`[image-studio] user-visible launch failure: ${detail}`);
  const options = {
    type: 'error',
    buttons: ['Dismiss'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'Sivants Studio could not open',
    message: 'Sivants Studio could not open',
    detail,
  };
  if (_isLiveWindow(win)) await dialog.showMessageBox(win, options);
  else await dialog.showMessageBox(options);
}

async function _openImageStudioWindow() {
  await startImageStudio();
  await _waitForImageStudioServer();
  if (!_isLiveWindow(imageStudioWindow)) {
    _imageStudioReady = false;
    const openingWindow = await loadImageStudioWindowSafely({
      createWindow: () => {
        const targetWindow = new BrowserWindow({
          show: false,
          width: 1440,
          height: 900,
          minWidth: 1100,
          minHeight: 700,
          backgroundColor: '#0e0e0e',
          frame: false,
          titleBarStyle: 'hidden',
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            spellcheck: true,
            preload: join(__dirname, 'image-studio-preload.cjs'),
          },
        });
        imageStudioWindow = targetWindow;
        return targetWindow;
      },
      url: `http://127.0.0.1:${_isActivePort}`,
      isLiveWindow: _isLiveWindow,
      onClosed: (targetWindow) => {
        if (imageStudioWindow === targetWindow) imageStudioWindow = null;
        _imageStudioReady = false;
      },
      log: orbitStartupLog,
    });
    imageStudioWindow = openingWindow;
  }
  if (!_isLiveWindow(imageStudioWindow)) {
    throw new ImageStudioLaunchError('Image Studio window is unavailable. Orbit is still running.', {
      code: 'IMAGE_STUDIO_WINDOW_UNAVAILABLE',
    });
  }
  if (imageStudioWindow.isMinimized()) imageStudioWindow.restore();
  if (!imageStudioWindow.isVisible()) imageStudioWindow.show();
  imageStudioWindow.focus();
  return imageStudioWindow;
}

async function ensureImageStudioOpen() {
  if (_imageStudioOpenPromise) return _imageStudioOpenPromise;
  _imageStudioOpenPromise = runIsolatedImageStudioLaunch({
    launch: _openImageStudioWindow,
    reportError: _showImageStudioLaunchFailure,
    log: orbitStartupLog,
  }).then(result => result.ok ? result.value : null);
  try {
    return await _imageStudioOpenPromise;
  } finally {
    _imageStudioOpenPromise = null;
  }
}

ipcMain.on('image-studio:open', () => {
  void ensureImageStudioOpen();
});

// Narrow sibling to 'image-studio:open': ensures the background SERVER process is alive
// (idempotent — startImageStudio() early-returns if already running) WITHOUT popping the
// standalone BrowserWindow. The embedded full-canvas mode (used during onboarding) renders its own
// iframe against this server; if the process died (crashed, or killed independently of the
// mode), the mode's health check alone has no way to bring it back — this does.
ipcMain.on('image-studio:ensure-server', () => {
  void runIsolatedImageStudioLaunch({
    launch: startImageStudio,
    reportError: _showImageStudioLaunchFailure,
    log: orbitStartupLog,
  });
});

// #7593 — the Image Studio mode's Restart control. The real work (ownership
// check, stop, relaunch, health wait) runs in restartImageStudioFromMain; the
// renderer only decides whether to ask for force.
ipcMain.handle('image-studio:restart', async (_event, payload = {}) => {
  const force = payload?.force === true;
  try {
    return await restartImageStudioFromMain({ force, actor: 'ui' });
  } catch (error) {
    return { ok: false, restarted: false, error: error?.message || 'Image Studio restart failed' };
  }
});

ipcMain.on('image-studio:ready', (event) => {
  if (_isLiveWindow(imageStudioWindow) && event.sender === imageStudioWindow.webContents) {
    _imageStudioReady = true;
  }
});

setImageStudioHighlightBridge({
  ensureOpen: ensureImageStudioOpen,
  getWindow: () => (_isLiveWindow(imageStudioWindow) ? imageStudioWindow : null),
  isReady: () => _imageStudioReady,
});

// ── Sweep first-run provisioning (mirrors memtrace's userData install) ───────
// #4707: Sweep's SOURCE ships read-only in resources/sweep (scripts/bundle-sweep.mjs
// stages it via extraResources). To actually RUN it needs its node_modules —
// INCLUDING the Playwright devDependency the harness/ capture code imports — plus a
// Chromium browser. Neither can live in read-only resources, so we provision both
// into a writable userData dir on first run and point the resolver there, mirroring
// _startMemtraceBackgroundInstall / _getMemtraceLocalInstallDir. A `--production`
// install would DROP Playwright and break capture, so the install here is FULL.
let _sweepToolsDir = null;
let _sweepBrowsersPath = null;
let _sweepProvisionPromise = null;

// Writable install target. Cross-platform via app.getPath('userData'); no OS
// literals. Falls back to ~/.orbit only if the app path is unavailable.
function _getSweepToolsDir() {
  if (_sweepToolsDir) return _sweepToolsDir;
  try {
    _sweepToolsDir = join(app.getPath('userData'), 'sweep-tools');
  } catch {
    _sweepToolsDir = join(homedir(), '.orbit', 'sweep-tools');
  }
  return _sweepToolsDir;
}

// Per-user Playwright browser cache. Deterministic so BOTH provisioning and
// Sweep's spawned child resolve the SAME chromium. Kept OUTSIDE node_modules so a
// later npm install (which can prune) never wipes the downloaded browser.
function _getSweepBrowsersPath() {
  if (_sweepBrowsersPath) return _sweepBrowsersPath;
  _sweepBrowsersPath = join(_getSweepToolsDir(), 'ms-playwright');
  return _sweepBrowsersPath;
}

// Bundled read-only SOURCE staged by scripts/bundle-sweep.mjs (packaged builds only).
function _getBundledSweepDir() {
  try {
    if (process.resourcesPath) return join(process.resourcesPath, 'sweep');
  } catch { /* not packaged */ }
  return '';
}

function _hasSweepNodeModules() {
  return existsSync(join(_getSweepToolsDir(), 'node_modules'));
}

// Playwright installs browsers into <browsersPath>/chromium-<rev>. Detect any.
function _hasSweepChromium() {
  try {
    const dir = _getSweepBrowsersPath();
    if (!existsSync(dir)) return false;
    return readdirSync(dir).some(name => name.toLowerCase().startsWith('chromium'));
  } catch {
    return false;
  }
}

// Provisioned == deps present AND a chromium browser present. Marker check mirrors
// memtrace's _detectMemtraceInstall — resumable/repairable: a partial install (deps
// but no browser, or vice versa) is treated as NOT provisioned and re-run.
function _isSweepProvisioned() {
  return _hasSweepNodeModules() && _hasSweepChromium();
}

// Readiness for Sweep-dependent capture/convergence features. The static viewer
// (viewer/serve.js) needs NO deps and can boot from bundled source, but any harness/
// capture path needs the full provision. Generalizes memtrace's detect pattern.
function _getSweepReadiness() {
  return {
    ready: _isSweepProvisioned(),
    provisioning: !!_sweepProvisionPromise,
    nodeModules: _hasSweepNodeModules(),
    chromium: _hasSweepChromium(),
    toolsDir: _getSweepToolsDir(),
    browsersPath: _getSweepBrowsersPath(),
  };
}

async function _persistSweepProvisionState(provisioned) {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    if (!cfg.sweep || typeof cfg.sweep !== 'object') cfg.sweep = {};
    // Persist the resolved paths so the server child (which cannot call
    // app.getPath('userData')) can point resolveSweepRepoPath at the provisioned
    // copy and pass PLAYWRIGHT_BROWSERS_PATH to the capture child.
    cfg.sweep.toolsDir = _getSweepToolsDir();
    cfg.sweep.browsersPath = _getSweepBrowsersPath();
    cfg.sweep.provisioned = provisioned === true;
    saveConfig(cfg);
  } catch (err) {
    orbitStartupLog(`[sweep] failed to persist provisioning state: ${err.message}`);
  }
}

// Run one provisioning subprocess to completion; resolves {ok,error} (never rejects).
function _runSweepProvisionStep(command, args, { cwd, env, label, shell = false }) {
  return new Promise((resolve) => {
    const { spawn } = require('../src/managed-child-process.cjs');
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        ...(shell ? { shell: true } : {}),
        ...(process.platform === 'win32' && { windowsHide: true }),
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    let stderr = '';
    child.stdout?.on('data', d => { const t = d.toString().trim(); if (t) orbitStartupLog(`${label} ${t}`); });
    child.stderr?.on('data', d => { stderr += d.toString(); });
    child.once('error', err => resolve({ ok: false, error: err.message }));
    child.once('exit', (code, signal) => {
      if (code === 0) return resolve({ ok: true });
      resolve({ ok: false, error: stderr.trim() || `${label} exited code ${code ?? 'null'} signal ${signal || 'null'}` });
    });
  });
}

// Background, idempotent, resumable first-run provisioning. Splash status
// "Preparing Sweep...". Safe to call repeatedly — returns the in-flight promise.
function _startSweepBackgroundProvision() {
  if (_sweepProvisionPromise) return _sweepProvisionPromise;

  _sweepProvisionPromise = (async () => {
    const toolsDir = _getSweepToolsDir();
    const browsersPath = _getSweepBrowsersPath();

    // Idempotent skip — already fully provisioned.
    if (_isSweepProvisioned()) {
      orbitStartupLog(`[sweep] provisioning skip — already provisioned at ${toolsDir}`);
      await _persistSweepProvisionState(true);
      return { ok: true, skipped: true };
    }

    const bundled = _getBundledSweepDir();
    if (!bundled || !existsSync(bundled)) {
      // No bundled source (dev, or bundle-sweep skipped). Nothing to provision —
      // the resolver falls back to the config/dev path.
      orbitStartupLog('[sweep] provisioning skip — no bundled resources/sweep present');
      return { ok: false, error: 'no bundled sweep source' };
    }
    if (!_hasNpmInPath()) {
      orbitStartupLog('[sweep] provisioning skip — npm not found in PATH');
      return { ok: false, error: 'npm not found in PATH' };
    }

    _splashSend('orbit:startupStatus', 'Preparing Sweep...');
    orbitStartupLog(`[sweep] first-run provisioning into ${toolsDir} (browsers → ${browsersPath})`);

    try {
      mkdirSync(toolsDir, { recursive: true });
      mkdirSync(browsersPath, { recursive: true });
      // Copy bundled SOURCE → writable sweep-tools. Repairs a partial provision by
      // refreshing source files; leaves any existing node_modules / ms-playwright
      // in place (cpSync overwrites files, does not delete extras).
      cpSync(bundled, toolsDir, { recursive: true });
    } catch (err) {
      orbitStartupLog(`[sweep] provisioning copy failed: ${err.message}`);
      return { ok: false, error: err.message };
    }

    // Resolved rather than named directly: Windows refuses to spawn the .cmd shims
    // without a shell (CVE-2024-27980 mitigation), which fails as EINVAL before npm
    // ever runs. See _resolveNpmSpawn.
    const npm = _resolveNpmSpawn('npm');
    const npx = _resolveNpmSpawn('npx');
    // PLAYWRIGHT_BROWSERS_PATH set on BOTH the install and the browser download so
    // the browser lands in the same per-user cache the spawned child reads.
    const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsersPath };

    // FULL install (NOT --production) — Playwright is a devDependency the harness needs.
    if (!_hasSweepNodeModules()) {
      const install = await _runSweepProvisionStep(npm.command, [...npm.args, 'install', '--no-audit', '--no-fund'], { cwd: toolsDir, env: { ...env, ...npm.env }, label: '[sweep-install]', shell: npm.shell });
      if (!install.ok) {
        orbitStartupLog(`[sweep] npm install failed: ${install.error}`);
        return { ok: false, error: install.error };
      }
    }

    // chromium ONLY — never the full browser set.
    if (!_hasSweepChromium()) {
      const browser = await _runSweepProvisionStep(npx.command, [...npx.args, 'playwright', 'install', 'chromium'], { cwd: toolsDir, env: { ...env, ...npx.env }, label: '[sweep-playwright]', shell: npx.shell });
      if (!browser.ok) {
        orbitStartupLog(`[sweep] playwright chromium install failed: ${browser.error}`);
        return { ok: false, error: browser.error };
      }
    }

    const provisioned = _isSweepProvisioned();
    await _persistSweepProvisionState(provisioned);
    orbitStartupLog(`[sweep] provisioning ${provisioned ? 'complete' : 'incomplete'} (node_modules=${_hasSweepNodeModules()} chromium=${_hasSweepChromium()})`);
    return { ok: provisioned };
  })().finally(() => {
    _sweepProvisionPromise = null;
  });

  return _sweepProvisionPromise;
}

// ── Sweep viewer launch (mirrors the Image Studio sidecar pattern) ──────────
// #4707 precedence: an unpackaged dev build uses the sibling Sweep checkout first;
// packaged builds use provisioned userData/sweep-tools (has node_modules) → config
// getProject('sweep').path → bundled resources/sweep (read-only, no deps; last
// resort so the static viewer can still boot). Spawns `node viewer/serve.js`
// on the FIXED port 7357 only when no healthy Sweep viewer already answers there.
// Owned-child tracking ensures quit-cleanup only kills a Sweep child THIS process
// spawned. Sweep has no MCP/Apollo consumer of a config entry, so (unlike Image
// Studio) we do NOT register Sweep in orbit config.
async function _resolveSweepPath() {
  // 1. Dev checkout — use live sibling source on every desktop platform. The old
  // Windows literal made a Mac dev build silently fall through to a stale
  // installer-style copy even when ../Sweep existed.
  if (!app.isPackaged) {
    const devPath = resolveSweepDevCheckout({
      appPath: typeof app.getAppPath === 'function' ? app.getAppPath() : '',
      cwd: process.cwd(),
    });
    if (devPath) return devPath;
  }

  // 2. Provisioned userData install — the real runnable packaged copy.
  const toolsDir = _getSweepToolsDir();
  if (_hasSweepNodeModules()) return toolsDir;

  // 3. Explicit config override (registered 'sweep' project path).
  try {
    const { getProject } = await import('../src/config.js');
    const project = getProject('sweep');
    if (project?.path) return project.path;
  } catch (e) {
    orbitStartupLog(`[sweep] project path resolution error: ${e.message}`);
  }

  // 4. Bundled read-only source (no deps — last resort; static viewer only).
  const bundled = _getBundledSweepDir();
  if (bundled && existsSync(bundled)) return bundled;

  // Nothing available yet — return the provisioning target so callers log a
  // coherent "not found" against the path we're actively provisioning into.
  return toolsDir;
}

async function startSweep() {
  const { spawn } = await import('../src/managed-child-process.js');
  const nodeBin = process.execPath || 'node';
  const sweepPath = await _resolveSweepPath();
  const serverPath = join(sweepPath, 'viewer', 'serve.js');

  if (!existsSync(serverPath)) {
    orbitStartupLog(`[sweep] viewer/serve.js not found at ${sweepPath} — skipping`);
    return;
  }
  if (_sweepChild && !_sweepChild.killed) return; // already running (Orbit-owned)

  const launch = await prepareSweepLaunch({
    sweepPath,
    port: _sweepActivePort || SWEEP_PORT,
    log: orbitStartupLog,
  });
  if (launch.action === 'reuse') {
    _sweepActivePort = launch.port;
    _sweepOwnedByOrbit = false; // reused an external server — never kill it on quit
    return;
  }
  if (launch.action !== 'spawn' || !launch.port) {
    orbitStartupLog('[sweep] port unavailable; skipping spawn');
    return;
  }

  _sweepActivePort = launch.port;
  orbitStartupLog(`[sweep] spawning from ${sweepPath} on port ${_sweepActivePort}`);
  _sweepChild = spawn(nodeBin, [serverPath], {
    cwd: sweepPath,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildSweepChildEnv(sweepPath, _sweepActivePort, { browsersPath: _getSweepBrowsersPath() }),
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
  _sweepChildPid = _sweepChild.pid || null;
  _sweepOwnedByOrbit = true; // THIS process spawned it — safe to kill on quit
  attachQuietSweepChildLogging(_sweepChild, { log: orbitStartupLog, label: '[sweep]' });
  _sweepChild.on('error', err => {
    if (err?.code === 'EADDRINUSE') {
      orbitStartupLog(`[sweep] port collision suppressed on ${_sweepActivePort}`);
      return;
    }
    orbitStartupLog(`[sweep] spawn error: ${err.message}`);
  });
  _sweepChild.on('exit', code => {
    orbitStartupLog(`[sweep] exited (code=${code})`);
    _sweepChild = null;
    _sweepChildPid = null;
    _sweepOwnedByOrbit = false;
  });
  orbitStartupLog(`[sweep] started (pid=${_sweepChild.pid}) on port ${_sweepActivePort}`);
}

async function _waitForSweepServer(timeoutMs = 8000, port = _sweepActivePort) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const health = await checkSweepHealth(port);
      if (health.healthy) return true;
    } catch (err) {
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  if (lastError) throw lastError;
  throw new Error('Sweep viewer did not become ready');
}

// #4386: Bring the Sweep viewer sidecar up and confirm it is genuinely serving
// Sweep BEFORE the renderer embeds it. This is the DISPLAY-less half of the old
// ensureSweepOpen — it keeps the health-gated sidecar startup
// (startSweep + _waitForSweepServer) UNCHANGED but no longer creates any
// top-level BrowserWindow. The renderer embeds the viewer in its persistent
// full-canvas mode iframe once the server answers.
async function ensureSweepServerReady() {
  if (_sweepOpenPromise) return _sweepOpenPromise;
  _sweepOpenPromise = (async () => {
    await startSweep();
    // Confirm the server is actually serving the Sweep viewer before the
    // renderer loads the iframe — otherwise we'd risk a blank embed on a
    // non-healthy port.
    await _waitForSweepServer();
    return _sweepActivePort;
  })();
  try {
    return await _sweepOpenPromise;
  } finally {
    _sweepOpenPromise = null;
  }
}

// nav-sweep (renderer) fires this to kick the health-gated sidecar startup. It
// no longer opens a window; the renderer health-polls the resolved port and
// embeds the viewer in its sidebar drawer once Sweep answers.
ipcMain.on('sweep:open', () => {
  ensureSweepServerReady().catch(err => orbitStartupLog(`[sweep] ensure error: ${err.message}`));
});

// #4707: readiness for Sweep-dependent capture/convergence features. The renderer
// queries this to show a "setup in progress / retry" state instead of a broken
// half-feature while first-run provisioning (deps + chromium) is still running.
// Also (re)kicks provisioning if it hasn't been started/completed yet.
ipcMain.handle('sweep:readiness', () => {
  const readiness = _getSweepReadiness();
  if (!readiness.ready && !readiness.provisioning) {
    void _startSweepBackgroundProvision().catch(err => orbitStartupLog(`[sweep] provisioning error: ${err?.message || err}`));
  }
  return readiness;
});

function _stripMemtraceAnsi(value) {
  return String(value || '').replace(MEMTRACE_ANSI_RE, '');
}

function _truncateMemtraceDaemonLogLine(line) {
  const value = String(line || '');
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= MEMTRACE_DAEMON_LOG_MAX_LINE_BYTES) return value;
  return buf.subarray(0, MEMTRACE_DAEMON_LOG_MAX_LINE_BYTES).toString('utf8') + '... [truncated]';
}

function _persistMemtraceDaemonLogBuffer() {
  try {
    mkdirSync(buildTmpDir, { recursive: true });
    const tmp = `${MEMTRACE_DAEMON_LOG_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lines: _memtraceDaemonLogBuffer }, null, 2), 'utf8');
    renameSync(tmp, MEMTRACE_DAEMON_LOG_FILE);
  } catch (err) {
    orbitStartupLog(`[memtrace] warning: failed to persist daemon output: ${err.message}`);
  }
}

function _appendMemtraceDaemonOutput(stream, chunk) {
  const key = stream === 'stderr' ? 'stderr' : 'stdout';
  const text = _stripMemtraceAnsi(_memtraceDaemonLogTails[key] + Buffer.from(chunk || '').toString('utf8'));
  const parts = text.split(/\r?\n/);
  _memtraceDaemonLogTails[key] = parts.pop() || '';
  if (Buffer.from(_memtraceDaemonLogTails[key], 'utf8').length > MEMTRACE_DAEMON_LOG_MAX_LINE_BYTES) {
    _memtraceDaemonLogTails[key] = _truncateMemtraceDaemonLogLine(_memtraceDaemonLogTails[key]);
  }
  const stamp = new Date().toISOString();
  for (const part of parts) {
    const trimmed = _truncateMemtraceDaemonLogLine(_stripMemtraceAnsi(part));
    if (!trimmed) continue;
    _memtraceDaemonLogBuffer.push(`[${stamp}] ${key}: ${trimmed}`);
  }
  if (_memtraceDaemonLogBuffer.length > MEMTRACE_DAEMON_LOG_MAX_LINES) {
    _memtraceDaemonLogBuffer = _memtraceDaemonLogBuffer.slice(-MEMTRACE_DAEMON_LOG_MAX_LINES);
  }
  _persistMemtraceDaemonLogBuffer();
}

function _resetMemtraceDaemonLogBuffer() {
  _memtraceDaemonLogBuffer = [];
  _memtraceDaemonLogTails = { stdout: '', stderr: '' };
  _persistMemtraceDaemonLogBuffer();
}

function _logMemtraceDaemonEvent(message) {
  _appendMemtraceDaemonOutput('stderr', `${message}\n`);
}

function _getMemtraceLocalInstallDir() {
  if (_memtraceLocalInstallDir) return _memtraceLocalInstallDir;
  try {
    _memtraceLocalInstallDir = join(app.getPath('userData'), 'memtrace-tools');
  } catch {
    _memtraceLocalInstallDir = join(homedir(), '.orbit', 'memtrace-tools');
  }
  return _memtraceLocalInstallDir;
}

function _getMemtraceLocalPackageRoot() {
  return join(_getMemtraceLocalInstallDir(), 'node_modules', 'memtrace');
}

function _getMemtraceLocalCliScript() {
  return join(_getMemtraceLocalPackageRoot(), 'bin', 'memtrace.js');
}

// Windows only: the native Rust binary that ships inside the local Memtrace
// install. Preferring it over `electron.exe bin/memtrace.js` is not cosmetic —
// memtrace.js's pass-through branch spawns the binary with `stdio: 'inherit'`
// and no `windowsHide`, so when Orbit's own child was created with
// CREATE_NO_WINDOW there is no console to inherit and the binary allocates a
// brand new one. That is the stray terminal window on the desktop, and closing
// it kills the daemon. Spawning the .exe directly with windowsHide keeps the
// whole tree console-free.
function _getMemtraceLocalNativeBinary() {
  if (process.platform !== 'win32') return null;
  const relative = join('@memtrace', 'win32-x64', 'bin', 'memtrace.exe');
  const candidates = [
    // Hoisted layout — what `npm install --prefix` produces for a fresh dir.
    join(_getMemtraceLocalInstallDir(), 'node_modules', relative),
    // Nested layout — npm keeps the platform package under memtrace/ on conflict.
    join(_getMemtraceLocalPackageRoot(), 'node_modules', relative),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  return null;
}

function _getBundledMemtracePackageDir() {
  return app.isPackaged
    ? join(process.resourcesPath, 'memtrace', 'package')
    : join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'memtrace', 'package');
}

function _getBundledMemtraceCliScript() {
  return join(_getBundledMemtracePackageDir(), 'node_modules', 'memtrace', 'bin', 'memtrace.js');
}

function _hasBundledMemtracePackage() {
  return existsSync(_getBundledMemtraceCliScript());
}

function _hasLocalMemtraceInstall() {
  return existsSync(_getMemtraceLocalCliScript());
}

function _getPathEnvValue() {
  return process.env.PATH || process.env.Path || process.env.path || '';
}

function _buildMemtraceMinimalPath() {
  const parts = [
    dirname(process.execPath),
    join(_getMemtraceLocalInstallDir(), 'node_modules', '.bin'),
    ...String(_getPathEnvValue()).split(process.platform === 'win32' ? ';' : ':'),
  ].map(part => String(part || '').trim()).filter(Boolean);
  return [...new Set(parts)].join(process.platform === 'win32' ? ';' : ':');
}

function _readMemtraceLicenseKeyFromVault() {
  const serverLicense = readMemtraceServerLicenseFromVault(getSecret);
  if (serverLicense?.license) return serverLicense.license;
  for (const key of ['MEMTRACE_LICENSE_KEY', 'memtrace_license_key', 'memtrace-oem-license-key', 'memtrace_oem_license_key']) {
    try {
      const value = getSecret(key);
      if (typeof value === 'string' && value.trim()) return value.trim();
    } catch { /* vault unavailable or key absent */ }
  }
  return '';
}

const _readMemtraceLicenseSourceUncached = () => {
  try {
    const serverLicense = readMemtraceServerLicenseFromVault(getSecret);
    const source = resolveMemtraceLicenseSource({
      serverLicense: serverLicense?.license,
      vaultKey: _readMemtraceLicenseKeyFromVault(),
      vaultSource: getSecret(MEMTRACE_LICENSE_SOURCE_SERVICE),
      bakedKey: _readBakedMemtraceLicenseKey(),
    });
    _memtraceLastLicenseSource = source;
    return source;
  } catch {
    return _memtraceLastLicenseSource;
  }
};

_readMemtraceLicenseSourceCached = createMemtraceLicenseCache({
  resolve: _readMemtraceLicenseSourceUncached,
});

function _readMemtraceLicenseSource() {
  return _readMemtraceLicenseSourceCached();
}

// First-run import happens before OEM seeding so an existing customer license is
// preferred. This only reads the external credentials file; it never modifies it.
async function _importExistingMemtraceLicenseIntoVault() {
  try {
    if (_readMemtraceLicenseKeyFromVault()) return { imported: false, reason: 'vault-present' };
    const bakedKey = _readBakedMemtraceLicenseKey();
    const envCandidate = getExistingMemtraceLicenseCandidate();
    const credentialsPath = getMemtraceCredentialsPath({ homeDir: homedir() });
    const credentialsCandidate = envCandidate ? null : readMemtraceCredentialsLicense({
      credentialsPath,
      readFile: readFileSync,
    });
    const selected = selectUserMemtraceLicense({ bakedKey, envCandidate, credentialsCandidate });
    if (!selected.imported) return selected;
    await _vaultServerInit();
    // Retain a dedicated immutable copy so a future OEM fallback never loses the
    // customer's supplied key, while the canonical daemon key can be switched.
    await _vaultServerSetSecret(MEMTRACE_IMPORTED_LICENSE_BACKUP_SERVICE, selected.key, 'Memtrace license imported from user\'s existing install');
    await _vaultServerSetSecret('MEMTRACE_LICENSE_KEY', selected.key, 'Memtrace license imported from user\'s existing install');
    await _vaultServerSetSecret(MEMTRACE_LICENSE_SOURCE_SERVICE, MEMTRACE_LICENSE_SOURCES.USER_IMPORTED, 'Memtrace license provenance');
    _invalidateMemtraceLicenseCaches();
    _memtraceLastLicenseSource = MEMTRACE_LICENSE_SOURCES.USER_IMPORTED;
    orbitStartupLog(`[memtrace] imported existing license into vault (source=${selected.discoverySource})`);
    return { imported: true, source: MEMTRACE_LICENSE_SOURCES.USER_IMPORTED };
  } catch (err) {
    orbitStartupLog(`[memtrace] existing license import failed: ${err.message}`);
    return { imported: false, reason: 'error' };
  }
}

// Resolve the build-time baked shared OEM license key file. Written at build by
// scripts/bake-memtrace-license.mjs into resources/memtrace/ (gitignored). Absent
// on keyless builds — returns '' then.
const _readBakedMemtraceLicenseKeyUncached = () => {
  try {
    const bakedPath = app.isPackaged
      ? join(process.resourcesPath, 'memtrace', 'memtrace-oem-key.json')
      : join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'memtrace', 'memtrace-oem-key.json');
    if (!existsSync(bakedPath)) {
      orbitStartupLog('[memtrace] no baked Memtrace key — will use server-delivered license');
      return '';
    }
    const data = JSON.parse(readFileSync(bakedPath, 'utf8'));
    const key = data?.MEMTRACE_LICENSE_KEY;
    return typeof key === 'string' && key.trim() ? key.trim() : '';
  } catch (err) {
    orbitStartupLog(`[memtrace] failed to read baked license key: ${err.message}`);
    return '';
  }
};

_readBakedMemtraceLicenseKeyCached = createMemtraceLicenseCache({
  resolve: _readBakedMemtraceLicenseKeyUncached,
});

function _readBakedMemtraceLicenseKey() {
  return _readBakedMemtraceLicenseKeyCached();
}

// First-run seed: if the vault holds NO memtrace key (under any of the names the
// reader checks), seed the baked shared OEM key under the canonical name the
// reader tries first (MEMTRACE_LICENSE_KEY). Idempotent — NEVER overwrites a key
// the user set themselves; only seeds when absent.
async function _seedMemtraceLicenseKeyFromBakedFile() {
  try {
    const existing = _readMemtraceLicenseKeyFromVault();
    if (existing) return { seeded: false, reason: 'present' };
    const baked = _readBakedMemtraceLicenseKey();
    if (!baked) return { seeded: false, reason: 'no-baked-key' };
    await _vaultServerInit();
    await _vaultServerSetSecret('MEMTRACE_LICENSE_KEY', baked, 'Memtrace shared OEM license key');
    await _vaultServerSetSecret(MEMTRACE_LICENSE_SOURCE_SERVICE, MEMTRACE_LICENSE_SOURCES.OEM_BAKED, 'Memtrace license provenance');
    _invalidateMemtraceLicenseCaches();
    _memtraceLastLicenseSource = MEMTRACE_LICENSE_SOURCES.OEM_BAKED;
    orbitStartupLog('[memtrace] seeded baked shared OEM license key into vault (first run)');
    return { seeded: true };
  } catch (err) {
    orbitStartupLog(`[memtrace] license key seed failed: ${err.message}`);
    return { seeded: false, reason: 'error', error: err.message };
  }
}

function _buildMemtraceSpawnEnvSync() {
  const pathValue = _buildMemtraceMinimalPath();
  const env = { ...process.env };
  // Orbit owns a broad parent workspace. Keep the vendor's structural file/ref
  // watchers available for incremental active-repository updates, but never let
  // every daemon start launch a 37-repository bootstrap sweep. The watcher
  // handles a new commit or working-tree save without the global auto-index.
  env.MEMTRACE_START_AUTOINDEX = '0';
  // Cortex's automatic git mining is decision-memory ingestion, not code-graph
  // indexing. It is intentionally disabled for Orbit so an idle parent
  // workspace does not continually spawn Git across inactive repositories.
  env.MEMTRACE_CORTEX = 'off';
  env.MEMTRACE_NO_REPLAY = '1';
  // #7223 — the background-pacing governor is opt-in via env var at daemon
  // start. Orbit owns the toggle (default ON: foreground responsiveness beats
  // indexing speed on this machine) and injects it here, the single spawn-env
  // path shared by every daemon start — auto-start and manual restart alike —
  // so the toggle can never apply to only some of them.
  applyMemtraceCpuGovernorEnv(env, loadConfig());
  // Memtrace's embedder defaults its RSS ceiling to 40 GB, which assumes it owns
  // the machine. It does not: Orbit, the coding agents it spawns, and the user's
  // browser/editor all share this box. Measured 2026-07-23 on a 64 GB machine —
  // the Memtrace family held 16.3 GB while commit charge sat at 86.4 GB against a
  // 95.1 GB limit, i.e. paging hard and visibly sluggish. Give it a quarter of
  // physical RAM, clamped to a sane band, unless the user has set the var
  // themselves.
  if (!env.MEMTRACE_EMBED_RSS_LIMIT_GB) {
    try {
      const totalGb = require('node:os').totalmem() / 1024 ** 3;
      const quarter = Math.floor(totalGb / 4);
      env.MEMTRACE_EMBED_RSS_LIMIT_GB = String(Math.max(4, Math.min(16, quarter)));
    } catch { /* leave the vendor default in place */ }
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  const licenseKey = _readMemtraceLicenseKeyFromVault();
  if (licenseKey) env.MEMTRACE_LICENSE_KEY = licenseKey;
  _readMemtraceLicenseSource();
  _memtraceLastStartedWithLicense = !!licenseKey;
  if (!licenseKey && !_memtraceUnlicensedStartLogged) {
    _memtraceUnlicensedStartLogged = true;
    orbitStartupLog('[memtrace] no cached license available; starting in unlicensed mode');
  }
  if (pathValue) {
    env[process.platform === 'win32' ? 'Path' : 'PATH'] = pathValue;
  }
  return env;
}

async function _fallbackImportedMemtraceLicenseToOem() {
  if (_memtraceImportedLicenseFallbackInProgress || _readMemtraceLicenseSource() !== MEMTRACE_LICENSE_SOURCES.USER_IMPORTED) return false;
  const baked = _readBakedMemtraceLicenseKey();
  if (!baked) return false;
  _memtraceImportedLicenseFallbackInProgress = true;
  try {
    await _vaultServerInit();
    await _vaultServerSetSecret('MEMTRACE_LICENSE_KEY', baked, 'Memtrace shared OEM license key (fallback after imported license failure)');
    await _vaultServerSetSecret(MEMTRACE_LICENSE_SOURCE_SERVICE, MEMTRACE_LICENSE_SOURCES.OEM_BAKED, 'Memtrace license provenance');
    _invalidateMemtraceLicenseCaches();
    _memtraceLastLicenseSource = MEMTRACE_LICENSE_SOURCES.OEM_BAKED;
    orbitStartupLog('[memtrace] imported user license was rejected; falling back to OEM license (source=oem-baked)');
    setTimeout(() => _startMemtraceDaemon().catch(err => orbitStartupLog(`[memtrace] OEM fallback start failed: ${err.message}`)), 0);
    return true;
  } finally {
    _memtraceImportedLicenseFallbackInProgress = false;
  }
}

function _memtraceSpawnEnvStatePath() {
  return join(buildTmpDir, 'memtrace-spawn-env-state.json');
}

function _writeMemtraceSpawnEnvSharedState(snapshot = _memtraceSpawnEnvBreaker.snapshot()) {
  try {
    mkdirSync(buildTmpDir, { recursive: true });
    const payload = {
      degraded: snapshot.degraded === true,
      breakerState: snapshot.state,
      consecutiveFailures: snapshot.consecutiveFailures || 0,
      retryAfterMs: snapshot.retryAfterMs || 0,
      openedUntil: snapshot.openedUntil || 0,
      nextAttemptAt: snapshot.nextAttemptAt || 0,
      lastFailure: snapshot.lastFailure || null,
      updatedAt: Date.now(),
    };
    const key = JSON.stringify(payload);
    if (key === _memtraceSpawnEnvStateWriteKey) return;
    _memtraceSpawnEnvStateWriteKey = key;
    writeFileSync(_memtraceSpawnEnvStatePath(), JSON.stringify(payload), 'utf8');
  } catch { /* dashboard visibility is best effort */ }
}

function _applyMemtraceSpawnEnvDegradedState(snapshot = _memtraceSpawnEnvBreaker.snapshot()) {
  const spawnEnv = {
    degraded: snapshot.degraded === true,
    breakerState: snapshot.state,
    consecutiveFailures: snapshot.consecutiveFailures || 0,
    retryAfterMs: snapshot.retryAfterMs || 0,
    openedUntil: snapshot.openedUntil || 0,
    nextAttemptAt: snapshot.nextAttemptAt || 0,
    lastFailure: snapshot.lastFailure || null,
  };
  const next = { ..._memtraceStatus, spawnEnv, memtraceDegraded: spawnEnv.degraded };
  if (spawnEnv.degraded && (next.state === 'offline' || next.state === 'starting')) {
    next.state = 'degraded';
    next.lastError = _formatMemtraceSpawnEnvFailure(spawnEnv.lastFailure) || 'Remote Memtrace spawn environment unavailable; using fallback environment.';
  }
  _memtraceStatus = next;
  _writeMemtraceSpawnEnvSharedState(snapshot);
  _pushMemtraceStatus();
}

function _formatMemtraceSpawnEnvFailure(failure = {}) {
  if (!failure) return '';
  const parts = [];
  if (failure.status) parts.push(`status ${failure.status}`);
  if (failure.code) parts.push(`code ${failure.code}`);
  if (failure.message && !failure.status) parts.push(failure.message);
  return parts.length ? `spawn-env unavailable (${parts.join(', ')})` : 'spawn-env unavailable';
}

function _markMemtraceSpawnEnvRetryFailed(env) {
  try {
    Object.defineProperty(env, MEMTRACE_SPAWN_ENV_RETRY_FAILED, { value: true, enumerable: false });
  } catch { /* env remains usable */ }
}

function _logMemtraceSpawnEnvTransition(transition, snapshot = _memtraceSpawnEnvBreaker.snapshot()) {
  if (transition === 'open') {
    const retryAt = snapshot.openedUntil ? new Date(snapshot.openedUntil).toISOString() : 'unknown';
    orbitStartupLog(`[memtrace] spawn-env circuit breaker opened after ${snapshot.consecutiveFailures} failures; retry after ${retryAt}`);
  } else if (transition === 'half-open') {
    orbitStartupLog('[memtrace] spawn-env circuit breaker half-open; probing remote env once');
  } else if (transition === 'closed') {
    orbitStartupLog('[memtrace] spawn-env circuit breaker closed; remote env restored');
  }
}

async function _readMemtraceSpawnEnvErrorCode(resp) {
  try {
    const text = await resp.text();
    if (!text) return null;
    const data = JSON.parse(text);
    const code = data?.code || data?.errorCode || data?.error_code || data?.error;
    return typeof code === 'string' && code.trim() ? code.trim() : null;
  } catch {
    return null;
  }
}

async function _buildMemtraceSpawnEnv() {
  const env = _buildMemtraceSpawnEnvSync();
  _applyMemtraceSpawnEnvDegradedState(_memtraceSpawnEnvBreaker.snapshot());
  return env;
}

function _memtraceVersionCheck(command, args = [], { timeoutMs = 5000 } = {}) {
  try {
    const { spawnSync } = require('../src/managed-child-process.cjs');
    const result = spawnSync(command, [...args, '--version'], {
      encoding: 'utf8',
      env: _buildMemtraceSpawnEnvSync(),
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (result.error) {
      orbitStartupLog(`[memtrace] version check failed for ${command}: ${result.error.message}`);
      return false;
    }
    if (result.status !== 0) {
      orbitStartupLog(`[memtrace] version check exited ${result.status ?? 'null'} for ${command}`);
      return false;
    }
    return true;
  } catch (err) {
    orbitStartupLog(`[memtrace] version check threw for ${command}: ${err.message}`);
    return false;
  }
}

// #8596 — non-blocking twin of _memtraceVersionCheck. spawnSync held the main
// process for ~4 s per Memtrace start attempt (measured 2026-11-28 orbit.log).
function _memtraceVersionCheckAsync(command, args = [], { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    try {
      const { execFile } = require('../src/managed-child-process.cjs');
      execFile(command, [...args, '--version'], {
        encoding: 'utf8',
        env: _buildMemtraceSpawnEnvSync(),
        timeout: timeoutMs,
        windowsHide: true,
      }, (error) => {
        if (error) {
          orbitStartupLog(`[memtrace] version check failed for ${command}: ${error.message}`);
          resolve(false);
          return;
        }
        resolve(true);
      });
    } catch (err) {
      orbitStartupLog(`[memtrace] version check threw for ${command}: ${err.message}`);
      resolve(false);
    }
  });
}

async function _writeMemtraceDisabledBecauseUnavailable(reason) {
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    if (!cfg.memtrace) cfg.memtrace = {};
    // #memtrace-persist: do NOT wipe the user's enabled PREFERENCE on a transient
    // "unavailable" detection (flaky daemon / version check) — that is why the Enable
    // toggle did not survive restarts. Record the unavailability for the UI but leave
    // cfg.memtrace.enabled intact so the next healthy boot honors the user's choice.
    cfg.memtrace.installAvailable = false;
    cfg.memtrace.installError = reason || 'Memtrace setup unavailable';
    saveConfig(cfg);
    // Reflect the live "not running" state to the UI without changing the saved preference.
    _pushMemtraceEnabledState(false);
  } catch (err) {
    orbitStartupLog(`[memtrace] failed to persist unavailable state: ${err.message}`);
  }
}

async function _initializeMemtraceConfigAfterAuth() {
  const { loadConfig, saveConfig } = await import('../src/config.js');
  const cfg = loadConfig();
  const previous = cfg.memtrace && typeof cfg.memtrace === 'object' ? cfg.memtrace : null;
  const hasEnabledSetting = !!previous && Object.prototype.hasOwnProperty.call(previous, 'enabled');
  if (!cfg.memtrace) cfg.memtrace = {};
  if (!hasEnabledSetting) {
    cfg.memtrace.enabled = false;
    orbitStartupLog('[memtrace] initialized default config: enabled=false');
  }
  cfg.memtrace.localInstallDir = _getMemtraceLocalInstallDir();
  saveConfig(cfg);
  _pushMemtraceEnabledState(cfg.memtrace.enabled === true);
  return { enabled: cfg.memtrace.enabled === true };
}

// #8596 — a positive detection is reused for ten minutes so a failing-start retry
// cycle does not re-run the version probe every time. Negative results are never
// cached, so a fresh install is seen at once.
const MEMTRACE_INSTALL_DETECT_TTL_MS = 10 * 60_000;
let _memtraceInstallDetectCache = null;

async function _detectMemtraceInstall() {
  if (_memtraceInstallDetectCache && Date.now() - _memtraceInstallDetectCache.at < MEMTRACE_INSTALL_DETECT_TTL_MS) {
    return _memtraceInstallDetectCache.result;
  }
  const result = await _detectMemtraceInstallUncached();
  _memtraceInstallDetectCache = result.installed ? { at: Date.now(), result } : null;
  return result;
}

async function _detectMemtraceInstallUncached() {
  // Ask the native binary first. `memtrace.exe --version` is a fast Rust process,
  // whereas `electron.exe bin/memtrace.js --version` pays an Electron cold start
  // AND memtrace.js's npm update check before printing anything. On a loaded
  // machine that blows the budget, spawnSync returns ETIMEDOUT, and Orbit
  // concludes a perfectly good install is missing and refuses to start the
  // daemon — observed repeatedly on 2026-07-22 with the install fully intact.
  const nativeBin = _getMemtraceLocalNativeBinary();
  if (nativeBin && await _memtraceVersionCheckAsync(nativeBin, [])) {
    orbitStartupLog(`[memtrace] local install detected at ${_getMemtraceLocalInstallDir()} (native binary)`);
    return { installed: true, source: 'local' };
  }

  const localCli = _getMemtraceLocalCliScript();
  // The JS fallback gets a far longer budget for the same reason.
  if (existsSync(localCli) && await _memtraceVersionCheckAsync(process.execPath, [localCli], { timeoutMs: 30_000 })) {
    orbitStartupLog(`[memtrace] local install detected at ${_getMemtraceLocalInstallDir()}`);
    return { installed: true, source: 'local' };
  }

  const resolved = _resolveMemtraceSpawnCommand();
  if (resolved.source === 'path' && await _memtraceVersionCheckAsync(resolved.command, resolved.args)) {
    orbitStartupLog('[memtrace] PATH/pre-installed Memtrace detected');
    return { installed: true, source: 'path' };
  }

  return { installed: false, source: null };
}

// macOS (Apple Silicon) only: the published @memtrace/darwin-arm64 binary is NOT
// signed or notarized by the vendor, so the kernel refuses to launch it after npm
// downloads it (quarantine + missing signature). Strip the quarantine xattr and
// apply an ad-hoc signature so it runs. Idempotent, darwin-only (no-op elsewhere),
// and never hard-fails: if codesign/xattr are missing we warn and continue.
function _ensureMemtraceBinaryLaunchableDarwin() {
  if (process.platform !== 'darwin') return;
  try {
    const { spawnSync } = require('../src/managed-child-process.cjs');
    const binDir = join(_getMemtraceLocalInstallDir(), 'node_modules', '@memtrace', 'darwin-arm64', 'bin');
    if (!existsSync(binDir)) {
      orbitStartupLog(`[memtrace] darwin binary dir not found at ${binDir}; skipping sign/quarantine step`);
      return;
    }
    // Strip quarantine (best effort — absent xattr is not an error worth failing on).
    const xattr = spawnSync('xattr', ['-dr', 'com.apple.quarantine', binDir], { encoding: 'utf8', timeout: 10000 });
    if (xattr.error) {
      orbitStartupLog(`[memtrace] xattr unavailable (${xattr.error.message}); continuing`);
    } else {
      orbitStartupLog('[memtrace] stripped com.apple.quarantine from darwin binary dir');
    }
    // Ad-hoc sign all native helper binaries so the kernel will run the unsigned
    // vendor payload after first-run copy into userData.
    const binaries = readdirSync(binDir)
      .map((name) => join(binDir, name))
      .filter((candidate) => existsSync(candidate) && statSync(candidate).isFile() && !basename(candidate).startsWith('.'));
    for (const binary of binaries) {
      const sign = spawnSync('codesign', ['--force', '--sign', '-', binary], { encoding: 'utf8', timeout: 20000 });
      if (sign.error) {
        orbitStartupLog(`[memtrace] codesign unavailable (${sign.error.message}); ${basename(binary)} may fail to launch on Apple Silicon`);
      } else if (sign.status !== 0) {
        orbitStartupLog(`[memtrace] codesign exited ${sign.status ?? 'null'} for ${basename(binary)}: ${(sign.stderr || '').trim()}`);
      }
    }
    orbitStartupLog(`[memtrace] applied ad-hoc signatures to ${binaries.length} darwin helper binaries`);
  } catch (err) {
    orbitStartupLog(`[memtrace] darwin sign/quarantine step threw: ${err.message}; continuing`);
  }
}

function _seedMemtraceInstallFromBundledPackage({ force = false } = {}) {
  if (!force && _hasLocalMemtraceInstall()) return { ok: true, seeded: false, reason: 'present' };
  if (!_hasBundledMemtracePackage()) return { ok: false, seeded: false, reason: 'no-bundled-package' };
  const sourceDir = _getBundledMemtracePackageDir();
  const installDir = _getMemtraceLocalInstallDir();
  try {
    mkdirSync(dirname(installDir), { recursive: true });
    rmSync(installDir, { recursive: true, force: true });
    cpSync(sourceDir, installDir, { recursive: true });
    _ensureMemtraceBinaryLaunchableDarwin();
    if (!_hasLocalMemtraceInstall()) {
      return { ok: false, seeded: false, reason: 'copy-missing-cli' };
    }
    orbitStartupLog(`[memtrace] seeded bundled package into ${installDir}`);
    _logMemtraceDaemonEvent('Memtrace bundled package installed locally.');
    return { ok: true, seeded: true };
  } catch (err) {
    orbitStartupLog(`[memtrace] bundled package seed failed: ${err.message}`);
    _logMemtraceDaemonEvent(`Memtrace bundled package install failed: ${err.message}`);
    return { ok: false, seeded: false, reason: 'error', error: err.message };
  }
}

function _startMemtraceBackgroundInstall() {
  if (_memtraceInstallPromise) return _memtraceInstallPromise;
  const npm = _resolveNpmSpawn();
  const installDir = _getMemtraceLocalInstallDir();
  mkdirSync(installDir, { recursive: true });
  _splashSend('orbit:startupStatus', 'Setting up memory optimization tools...');
  orbitStartupLog(`[memtrace] starting background local install into ${installDir}`);
  _logMemtraceDaemonEvent(`Installing Memtrace locally into ${installDir}`);

  _memtraceInstallPromise = new Promise((resolve) => {
    const { spawn } = require('../src/managed-child-process.cjs');
    let child = null;
    try {
      child = spawn(npm.command, [...npm.args, ...memtraceFallbackInstallArgs(installDir)], {
        cwd: installDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...npm.env },
        ...(npm.shell ? { shell: true } : {}),
        ...(process.platform === 'win32' && { windowsHide: true }),
      });
    } catch (err) {
      orbitStartupLog(`[memtrace] background install failed to start: ${err.message}`);
      _logMemtraceDaemonEvent(`Memtrace install failed to start: ${err.message}`);
      resolve({ ok: false, error: err.message });
      return;
    }

    _appendMemtraceSpawnOutput(child, '[memtrace-install]', ({ code, signal, stderr }) => {
      if (code === 0 && _hasLocalMemtraceInstall()) {
        orbitStartupLog('[memtrace] background local install completed');
        _logMemtraceDaemonEvent('Memtrace local install completed.');
        // darwin-only: ad-hoc sign + de-quarantine the freshly downloaded binary
        // BEFORE any daemon spawn, or Apple Silicon refuses to launch it.
        _ensureMemtraceBinaryLaunchableDarwin();
        resolve({ ok: true });
        void _syncMemtraceAgentMcpConfig('post-install');
        _readMemtraceEnabledState().then((enabled) => {
          if (enabled) _startMemtraceDaemon().catch((err) => orbitStartupLog(`[memtrace] post-install start failed: ${err.message}`));
        }).catch(() => {});
        return;
      }
      const message = stderr?.trim() || `npm install exited with code ${code ?? 'null'} signal ${signal || 'null'}`;
      orbitStartupLog(`[memtrace] background local install failed: ${message}`);
      _logMemtraceDaemonEvent(`Memtrace local install failed: ${message}`);
      resolve({ ok: false, error: message });
    });
    child.once('error', (err) => {
      orbitStartupLog(`[memtrace] background local install error: ${err.message}`);
      _logMemtraceDaemonEvent(`Memtrace local install error: ${err.message}`);
      resolve({ ok: false, error: err.message });
    });
  }).finally(() => {
    _memtraceInstallPromise = null;
  });

  return _memtraceInstallPromise;
}

async function _initializeMemtraceIntegrationAfterAuth() {
  try {
    await _initializeMemtraceConfigAfterAuth();
    await _importExistingMemtraceLicenseIntoVault();
    await _seedMemtraceLicenseKeyFromBakedFile();
    _startMemtraceLicenseRefresh();
    let detected = await _detectMemtraceInstall();
    if (!detected.installed) {
      const seeded = _seedMemtraceInstallFromBundledPackage();
      if (seeded.ok) detected = await _detectMemtraceInstall();
    }
    if (detected.installed) {
      _maybeUpgradeStaleMemtraceInstall();
      await _syncMemtraceAgentMcpConfig('post-auth');
      return detected;
    }
    if (!_hasNpmInPath()) {
      await _writeMemtraceDisabledBecauseUnavailable('npm was not found in PATH');
      return { installed: detected.installed, source: detected.source, npmAvailable: false };
    }

    void _startMemtraceBackgroundInstall();
    return { installed: false, source: null, npmAvailable: true, installing: true };
  } catch (err) {
    orbitStartupLog(`[memtrace] optional startup initialization failed: ${err.message}`);
    _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: err.message || 'Memtrace unavailable', lastPollAt: Date.now() };
    _pushMemtraceStatus();
    return { installed: false, source: null, error: err.message };
  }
}

function _readMemtracePackageVersion(packageRootDir) {
  try {
    const version = JSON.parse(readFileSync(join(packageRootDir, 'package.json'), 'utf8'))?.version;
    return typeof version === 'string' && version.trim() ? version.trim() : null;
  } catch {
    return null;
  }
}

// Numeric compare of the release triple. A string compare gets 0.8.3 vs 0.8.63
// backwards, which is exactly how a two-month-old install kept passing for current.
function _compareMemtraceVersions(a, b) {
  const parse = (v) => String(v || '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const l = left[i] || 0;
    const r = right[i] || 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

// A seeded install used to be terminal. _seedMemtraceInstallFromBundledPackage()
// writes the bundled package, _detectMemtraceInstall() then reports installed, and
// _initializeMemtraceIntegrationAfterAuth returns before it ever reaches the npm
// upgrade. That is how this machine ran 0.8.3 for weeks while the globally-installed
// 0.8.63 — which Orbit never spawns — had everyone convinced the daemon was current.
// Converge on the newer package instead of freezing on the seed.
// Windows lock probe. Deliberately NOT a rename test: Windows happily renames a
// running executable and only blocks deleting or writing it, so a rename probe
// would report "free" for a live daemon and we would delete the tree out from
// under it. Opening the image for write is the honest question, and it is exactly
// the permission the upgrade needs.
function _memtraceInstallFilesAreLocked() {
  const exe = _getMemtraceLocalNativeBinary();
  if (!exe) return false;
  const { openSync, closeSync } = require('node:fs');
  let fd = null;
  try {
    fd = openSync(exe, 'r+');
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* nothing to salvage */ }
    }
  }
}

function _maybeUpgradeStaleMemtraceInstall() {
  try {
    const installed = _readMemtracePackageVersion(_getMemtraceLocalPackageRoot());
    const bundled = _readMemtracePackageVersion(join(_getBundledMemtracePackageDir(), 'node_modules', 'memtrace'));
    if (!installed || !bundled) return false;
    if (_compareMemtraceVersions(installed, bundled) >= 0) return false;
    if (_memtraceChild || _memtraceInstallFilesAreLocked()) {
      // A running daemon holds memtrace.exe open; Windows will not let us replace it.
      orbitStartupLog(`[memtrace] local install ${installed} is older than bundled ${bundled}, but the binaries are in use — deferring upgrade to the next start`);
      return false;
    }
    // Copy from the bundle rather than npm: it is already the pinned version, it
    // takes seconds instead of minutes, it needs no network, and it finishes well
    // before the daemon spawns and locks the binaries again.
    orbitStartupLog(`[memtrace] upgrading local install ${installed} → bundled ${bundled}`);
    _logMemtraceDaemonEvent(`Upgrading Memtrace ${installed} → ${bundled}.`);
    const seeded = _seedMemtraceInstallFromBundledPackage({ force: true });
    if (!seeded.ok) {
      orbitStartupLog(`[memtrace] upgrade to ${bundled} failed (${seeded.reason || 'unknown'}) — staying on ${installed}`);
      return false;
    }
    orbitStartupLog(`[memtrace] local install is now ${_readMemtracePackageVersion(_getMemtraceLocalPackageRoot()) || 'unknown'}`);
    return true;
  } catch (err) {
    orbitStartupLog(`[memtrace] stale-install check failed: ${err.message}`);
    return false;
  }
}

// Windows has refused to spawn .cmd shims without a shell since the CVE-2024-27980
// mitigation (Node 18.20+/20.12+): spawnSync('npm.cmd', …) throws EINVAL outright.
// That is why _hasNpmInPath() reported "npm not found in PATH" on a machine running
// npm 11 — and with it every install/upgrade path went silently dead. Run npm's own
// CLI entrypoint under our Node runtime instead: no shell, no console window, and no
// quoting hazard when a path contains spaces. The shell shim stays as a last resort.
function _resolveNpmSpawn(tool = 'npm') {
  const bare = tool === 'npx' ? 'npx' : 'npm';
  if (process.platform !== 'win32') return { command: bare, args: [], env: {} };
  try {
    const { spawnSync } = require('../src/managed-child-process.cjs');
    // Located via the npm shim in both cases — npx-cli.js ships inside the same
    // npm package, and npm.cmd is the entry we can count on being on PATH.
    const found = spawnSync('where', ['npm.cmd'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const shimPath = String(found.stdout || '').trim().split(/\r?\n/)[0].trim();
    if (shimPath && existsSync(shimPath)) {
      const cli = join(dirname(shimPath), 'node_modules', 'npm', 'bin', `${bare}-cli.js`);
      if (existsSync(cli)) {
        return { command: process.execPath, args: [cli], env: { ELECTRON_RUN_AS_NODE: '1' } };
      }
    }
  } catch { /* fall through */ }
  return { command: `${bare}.cmd`, args: [], shell: true, env: {} };
}

function _hasNpmInPath() {
  try {
    const { spawnSync } = require('../src/managed-child-process.cjs');
    const npm = _resolveNpmSpawn();
    const result = spawnSync(npm.command, [...npm.args, '--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      ...(npm.shell ? { shell: true } : {}),
      env: { ...process.env, ...npm.env },
    });
    if (result.error || result.status !== 0) {
      orbitStartupLog(`[memtrace] npm unavailable; Memtrace install disabled (${result.error?.message || `exit ${result.status ?? 'null'}`})`);
      return false;
    }
    return true;
  } catch (err) {
    orbitStartupLog(`[memtrace] npm detection failed; Memtrace install disabled (${err.message})`);
    return false;
  }
}

function _resolveMemtraceSpawnCommand({ allowElectronRuntime = true } = {}) {
  const localCli = _getMemtraceLocalCliScript();
  if (existsSync(localCli)) {
    // Native binary wins on Windows: no electron runtime needed and no console
    // window (see _getMemtraceLocalNativeBinary). It is also valid when the
    // caller refused the electron runtime, which previously fell through to the
    // npm-global candidates that a local-install machine does not have.
    const localNative = _getMemtraceLocalNativeBinary();
    if (localNative) return { command: localNative, args: [], source: 'local' };
    if (allowElectronRuntime || process.platform !== 'win32') {
      return { command: process.execPath, args: [resolve(localCli)], source: 'local' };
    }
  }

  if (process.platform !== 'win32') {
    try {
      const { execFileSync } = require('../src/managed-child-process.cjs');
      const out = execFileSync('which', ['memtrace'], { encoding: 'utf8', timeout: 3000, stdio: 'pipe' });
      const found = String(out || '').trim().split(/\r?\n/)[0];
      if (found) return { command: resolve(found), args: [], source: 'path' };
    } catch { /* fall through */ }
    return { command: resolve('memtrace'), args: [], source: 'path' };
  }

  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const candidates = [
    join(appData, 'npm', 'memtrace.cmd'),
    join(appData, 'npm', 'memtrace.ps1'),
    join(localAppData, 'npm', 'memtrace.cmd'),
  ];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    orbitStartupLog(`Memtrace: resolved binary → ${candidate}`);
    // Spawn the native Rust binary directly — bypasses memtrace.js which uses
    // { shell: true } on Windows (routing through cmd.exe). With shell: false
    // (the default), windowsHide: true sets CREATE_NO_WINDOW at the OS level
    // and no console windows appear.
    const npmBinDir = dirname(candidate);
    const nativeBin = join(npmBinDir, 'node_modules', 'memtrace', 'node_modules', '@memtrace', 'win32-x64', 'bin', 'memtrace.exe');
    if (existsSync(nativeBin)) {
      return { command: resolve(nativeBin), args: [], source: 'path' };
    }
  }

  orbitStartupLog('Memtrace: binary not found at known paths — falling back to PATH lookup');
  return { command: resolve('memtrace.exe'), args: [], source: 'path' };
}

// Freshness repair is a write path, so it is deliberately stricter than the
// generic status/start resolver above. It may use only Orbit's own packaged
// installation; falling through to an npm-global binary would put a second
// installation identity against the named workspace store.
function _resolveOrbitLocalMemtraceSpawnCommand() {
  const localNative = _getMemtraceLocalNativeBinary();
  if (localNative) return { command: localNative, args: [], source: 'orbit-local' };
  const localCli = _getMemtraceLocalCliScript();
  if (existsSync(localCli)) {
    return { command: process.execPath, args: [resolve(localCli)], source: 'orbit-local' };
  }
  return null;
}

function _memtraceCliOutputPrefix(args = []) {
  const command = ['memtrace', ...args].join(' ');
  return `[memtrace-cli] ${command}`;
}

function _appendMemtraceSpawnOutput(proc, prefix, onExit) {
  let stderrTail = '';
  const stream = (kind, chunk) => {
    _appendMemtraceDaemonOutput(kind, chunk);
    const text = String(chunk || '');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      orbitStartupLog(`${prefix} ${kind === 'stderr' ? 'ERR ' : ''}${line}`);
    }
  };
  proc.stdout?.on('data', (d) => stream('stdout', d));
  proc.stderr?.on('data', (d) => {
    stderrTail += String(d || '');
    stream('stderr', d);
  });
  proc.once('exit', (code, signal) => onExit?.({ code, signal, stderr: stderrTail }));
}

async function _spawnMemtraceCli(args, { cwd = projectRoot, env = {}, detached = false } = {}) {
  const { spawn } = require('../src/managed-child-process.cjs');
  const memtraceSpawn = _resolveMemtraceSpawnCommand();
  const baseEnv = await _buildMemtraceSpawnEnv();
  const spawnEnv = { ...baseEnv, ...env };
  const launch = buildMemtraceResourceManagedLaunch(
    memtraceSpawn.command,
    [...memtraceSpawn.args, ...args],
    { env: spawnEnv },
  );
  return spawn(launch.command, launch.args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: spawnEnv,
    detached,
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
}

async function _runMemtraceCli(args, opts = {}) {
  const proc = await _spawnMemtraceCli(args, opts);
  return new Promise((resolve, reject) => {
    let settled = false;
    const prefix = _memtraceCliOutputPrefix(args);
    _appendMemtraceSpawnOutput(proc, prefix, ({ code, signal, stderr }) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ ok: true, code, signal, stderr });
        return;
      }
      const error = new Error(stderr?.trim() || `${prefix} exited with code ${code ?? 'null'}`);
      error.code = code;
      error.signal = signal;
      error.stderr = stderr || '';
      reject(error);
    });
    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

// #7223 — Desktop receipts. Query the packaged CLI's real notifications state
// rather than assuming; a failed/ambiguous read resolves null so callers fall
// back to Orbit's last-known setting instead of manufacturing an "off".
async function _memtraceReadNotificationsState({ timeoutMs = 2500 } = {}) {
  try {
    const proc = await _spawnMemtraceCli(['notifications'], { cwd: projectRoot });
    return await new Promise((resolve) => {
      let out = '';
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => {
        try { proc.kill(); } catch { /* already gone */ }
        finish(null);
      }, timeoutMs);
      proc.stdout?.on('data', (d) => { out += String(d || ''); });
      proc.once('exit', () => finish(parseMemtraceNotificationsState(out)));
      proc.once('error', () => finish(null));
    });
  } catch {
    return null;
  }
}

// Fire-and-forget by design (task 2): never let a UI action block on the CLI
// round trip. Memtrace persists the change itself and running processes pick
// it up within ~30s on their own.
function _memtraceSetNotificationsCli(enabled, { timeoutMs = 5000 } = {}) {
  _spawnMemtraceCli(['notifications', enabled ? 'on' : 'off'], { cwd: projectRoot })
    .then((proc) => {
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, timeoutMs);
      proc.once('exit', () => clearTimeout(timer));
      proc.once('error', () => clearTimeout(timer));
    })
    .catch((err) => orbitStartupLog(`[memtrace] notifications ${enabled ? 'on' : 'off'} spawn failed: ${err?.message || err}`));
}

// Task 4 sync rule: re-assert both Orbit-owned settings on every daemon
// start. The governor env var is already re-applied on every spawn via
// _buildMemtraceSpawnEnvSync; notifications need an explicit CLI nudge only
// when a manual CLI change or a Memtrace reinstall (which restores its own
// ON default) has drifted from Chris's choice.
async function _memtraceReassertOwnedSettingsOnStart() {
  try {
    const desired = isMemtraceDesktopReceiptsEnabled(loadConfig());
    const real = await _memtraceReadNotificationsState({ timeoutMs: 2000 });
    if (shouldReassertMemtraceNotifications(desired, real)) {
      orbitStartupLog(`[memtrace] notifications state (${real ? 'on' : 'off'}) disagreed with Orbit's setting (${desired ? 'on' : 'off'}); re-asserting`);
      _memtraceSetNotificationsCli(desired);
    }
  } catch (err) {
    orbitStartupLog(`[memtrace] notifications re-assert check failed: ${err?.message || err}`);
  }
}

async function _assertMemtraceSafeToInterrupt() {
  const current = _memtraceStatus?.state;
  if (current === 'indexing' || current === 'starting') {
    throw new Error(`Memtrace is ${current}; wait for the current write to finish before restarting.`);
  }
  const health = await _probeMemtraceHealth(2000);
  if (health.state !== 'healthy') {
    throw new Error('Memtrace heartbeat is not healthy; refusing to interrupt the daemon.');
  }
  return { ok: true };
}

async function _memtraceLiveQueueWarning() {
  try {
    const port = getServerPort?.() || resolveOrbitPort({ configuredPort: serverPort });
    const resp = await fetch(`${canonicalLocalOrigin(port)}/queue/all?activeOnly=true&limit=500`, {
      signal: AbortSignal.timeout(2_000),
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    const running = (Array.isArray(data?.items) ? data.items : [])
      .filter((row) => row?.status === 'running' || row?.status === 'awaiting_input');
    if (!running.length) return null;
    return `Memtrace reindex ran against a live prompt queue (${running.length} running row(s)).`;
  } catch (err) {
    orbitStartupLog(`[memtrace] warning: queue-state probe before manual reindex failed: ${err?.message || err}`);
    return null;
  }
}

async function _runMemtraceCliAction(action) {
  const normalized = String(action || '');
  const workspaceConfig = await _getMemtraceWorkspaceArgs();
  // Indexing a responsive but unrelated daemon mutates its store. Validate the
  // live owner immediately before every Orbit-triggered CLI write.
  await _assertLiveMemtraceWorkspaceIdentity(workspaceConfig, { operation: normalized });
  // The value that follows `--workspace`: a registry NAME in named mode, otherwise
  // a filesystem path. Named mode has no workspacePath, so the old
  // `workspacePath || projectRoot` fallback would silently reindex just the Orbit
  // repo instead of the whole named group.
  const workspaceToken = workspaceConfig.workspaceMode === 'named'
    ? workspaceConfig.workspaceName
    : (workspaceConfig.workspacePath || projectRoot);
  const cliCwd = workspaceConfig.cwd || workspaceConfig.workspacePath || projectRoot;
  if (normalized === 'reindex') {
    const warning = await _memtraceLiveQueueWarning();
    if (warning) orbitStartupLog(`[memtrace] WARNING: ${warning}`);
    const reindexArgs = ['index', '--workspace', workspaceToken];
    await _runMemtraceCli(reindexArgs, { cwd: cliCwd });
    return { ok: true, warning };
  }

  if (normalized === 'clear-history' || normalized === 'remove-orphans' || normalized === 'reset-db') {
    await _assertMemtraceSafeToInterrupt();
    const cleanFlag = normalized === 'clear-history' ? '--episodes' : (normalized === 'remove-orphans' ? '--stale' : null);
    let shouldRestart = false;
    try {
      await _runMemtraceCli(['stop'], { cwd: cliCwd });
      shouldRestart = true;
      if (normalized === 'reset-db') {
        await _runMemtraceCli(['reset'], { cwd: cliCwd });
      } else {
        await _runMemtraceCli(['clean', cleanFlag], { cwd: cliCwd });
      }
    } finally {
      if (shouldRestart) {
        await _runMemtraceCli(['start', '--workspace', workspaceToken], { cwd: cliCwd });
      }
    }
    return { ok: true };
  }

  throw new Error(`Unknown Memtrace action: ${normalized}`);
}

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _readMemtraceSharedState() {
  try { return JSON.parse(readFileSync(MEMTRACE_STATE_FILE, 'utf8')); } catch { return null; }
}

function _readMemtraceOwnerEscalationState() {
  try { return JSON.parse(readFileSync(MEMTRACE_OWNER_ESCALATION_FILE, 'utf8')); } catch { return null; }
}

function _writeMemtraceOwnerEscalationState(state) {
  try {
    mkdirSync(buildTmpDir, { recursive: true });
    writeFileSync(MEMTRACE_OWNER_ESCALATION_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    orbitStartupLog(`[memtrace] warning: failed to persist owner escalation state: ${err.message}`);
  }
}

function _clearMemtraceOwnerEscalationState(pid = null) {
  const existing = _readMemtraceOwnerEscalationState();
  if (pid && Number(existing?.pid) !== Number(pid)) return;
  try { unlinkSync(MEMTRACE_OWNER_ESCALATION_FILE); } catch { /* absent is already clear */ }
}

function _writeMemtraceSharedState(extra = {}, isOwner = false, options = {}) {
  try {
    mkdirSync(buildTmpDir, { recursive: true });
    const existing = isOwner ? null : _readMemtraceSharedState();
    const next = {
      ownerProcessPid: process.pid,
      updatedAt: new Date().toISOString(),
      ..._memtraceDaemonState,
      ...extra,
    };
    if (!isOwner && existing && options.preserveExistingOwner !== false) {
      if (Object.prototype.hasOwnProperty.call(existing, 'ownerProcessPid')) next.ownerProcessPid = existing.ownerProcessPid;
      if (Object.prototype.hasOwnProperty.call(existing, 'pid')) next.pid = existing.pid;
      if (Object.prototype.hasOwnProperty.call(existing, 'ownedBySpawn')) next.ownedBySpawn = existing.ownedBySpawn;
    }
    writeFileSync(MEMTRACE_STATE_FILE, JSON.stringify(next, null, 2), 'utf8');
  } catch (err) {
    orbitStartupLog(`[memtrace] warning: failed to write shared state: ${err.message}`);
  }
}

async function _getMemtraceWorkspaceArgs() {
  const localWorkspace = app.isPackaged ? defaultMemtraceParentWorkspace : projectRoot;
  const parentWorkspace = defaultMemtraceParentWorkspace;
  const resolveSingle = (configuredPath) => {
    return buildMemtraceWorkspaceLaunchConfig({
      workspaceMode: 'single',
      workspacePath: configuredPath,
      projectRoot: localWorkspace,
      defaultParentWorkspace: parentWorkspace,
    });
  };
  const resolveParent = async (configuredPath) => {
    const requestedPath = typeof configuredPath === 'string' && configuredPath.trim()
      ? resolve(configuredPath.trim())
      : parentWorkspace;
    try {
      if (app.isPackaged && requestedPath === parentWorkspace) {
        mkdirSync(requestedPath, { recursive: true });
      }
      await fsp.access(requestedPath, fsConstants.W_OK);
      return buildMemtraceWorkspaceLaunchConfig({
        workspaceMode: 'parent',
        workspacePath: requestedPath,
        projectRoot: localWorkspace,
        defaultParentWorkspace: parentWorkspace,
      });
    } catch (err) {
      const fallback = resolveSingle(localWorkspace);
      fallback.fallbackReason = 'Parent workspace is not writable.';
      orbitStartupLog(`[memtrace] warning: parent workspace is not writable: ${err?.message}; falling back to single repo workspace`);
      return fallback;
    }
  };

  try {
    const { loadConfig, resolveCanonicalProjectsRoot } = await import('../src/config.js');
    const cfg = loadConfig();
    const memtrace = cfg?.memtrace || {};
    const canonicalProjectsRoot = resolveCanonicalProjectsRoot(cfg);
    // Named Workspace scoping: when config.memtrace.workspaceMode === 'named' and a
    // workspaceName is set, the daemon indexes only that registry-backed group of
    // repos (its own data dir), instead of every repo under the projects root. This
    // is the memory escape hatch — scope to the handful of repos actually in play.
    // The Memtrace panel saves membership through /api/memtrace/config.
    if (memtrace.workspaceMode === 'named' && typeof memtrace.workspaceName === 'string' && memtrace.workspaceName.trim()) {
      orbitStartupLog(`[memtrace] using named workspace "${memtrace.workspaceName.trim()}" (scoped index)`);
      return buildMemtraceWorkspaceLaunchConfig({
        workspaceMode: 'named',
        workspaceName: memtrace.workspaceName.trim(),
        requiredRepoPaths: memtrace.requiredRepoPaths,
        projectRoot: localWorkspace,
        defaultParentWorkspace: parentWorkspace,
      });
    }
    if (memtrace.workspaceMode === 'single') {
      return resolveSingle(memtrace.workspacePath);
    }
    return await resolveParent(canonicalProjectsRoot);
  } catch (err) {
    orbitStartupLog(`[memtrace] warning: failed to read workspace config: ${err.message}`);
    return resolveSingle(localWorkspace);
  }
}

async function _reconcileDcgWithCachedAgents(options = {}) {
  const detection = await _detectCodingAgentsOffThread();
  return _reconcilePendingDcgForDetectedAgents({ ...options, detectedAgents: detection?.agents || [] });
}

async function _syncMemtraceAgentMcpConfig(reason = 'startup', {
  readMemtraceEnabledState = _readMemtraceEnabledState,
  reconcilePendingDcgForDetectedAgents = _reconcileDcgWithCachedAgents,
  resolveOrbitLocalMemtraceSpawnCommand = _resolveOrbitLocalMemtraceSpawnCommand,
  getMemtraceWorkspaceArgs = _getMemtraceWorkspaceArgs,
  syncAgentMcpConfigs = syncMemtraceAgentMcpConfigs,
  logger = orbitStartupLog,
} = {}) {
  try {
    if (await readMemtraceEnabledState() !== true) {
      logger(`[memtrace-agent] ${reason}: Memtrace disabled; agent config unchanged`);
      return { ok: true, changed: false, reason: 'memtrace-disabled' };
    }
    // Memtrace writes its MCP entry into the same Claude settings object that
    // dcg uses for PreToolUse hooks. On machines stranded by interrupted
    // onboarding, reconcile the pending guard first; otherwise Orbit can prove
    // it wrote the MCP block while leaving the safety hook absent. A failed or
    // still-agentless reconcile blocks this optional MCP write and remains
    // visible/retryable from Settings.
    const dcg = await reconcilePendingDcgForDetectedAgents({
      source: `memtrace-${reason}`,
    });
    if (dcg?.requested === true && dcg.pending === true) {
      logger(`[memtrace-agent] ${reason}: config reconciliation deferred while destructive-command protection is pending (${dcg.status})`);
      return { ok: false, changed: false, reason: 'dcg-protection-pending', dcg };
    }
    const memtraceSpawn = resolveOrbitLocalMemtraceSpawnCommand();
    if (!memtraceSpawn) {
      logger(`[memtrace-agent] ${reason}: packaged Memtrace executable unavailable; agent config unchanged`);
      return { ok: false, changed: false, reason: 'packaged-install-unavailable' };
    }
    const workspaceConfig = await getMemtraceWorkspaceArgs();
    const extraEnv = memtraceSpawn.command === process.execPath && memtraceSpawn.args.length > 0
      ? { ELECTRON_RUN_AS_NODE: '1' }
      : {};
    return await syncAgentMcpConfigs({
      command: memtraceSpawn.command,
      commandArgs: memtraceSpawn.args,
      installationSource: memtraceSpawn.source,
      workspaceMode: workspaceConfig.workspaceMode,
      workspaceName: workspaceConfig.workspaceName,
      workspacePath: workspaceConfig.workspacePath,
      extraEnv,
      logger,
    });
  } catch (err) {
    logger(`[memtrace-agent] ${reason}: config reconciliation failed (${err.message})`);
    return { ok: false, changed: false, reason: 'sync-failed', error: err.message };
  }
}

function _workspaceIdentityMessage(identity, workspaceConfig) {
  const expected = workspaceConfig.workspaceMode === 'named'
    ? workspaceConfig.workspaceName
    : (workspaceConfig.workspacePath || projectRoot);
  const actual = identity.actualWorkspaceName || identity.actualDataDir || 'an unconfirmed workspace/store';
  return `Memtrace is running for a different workspace. Orbit expects ${expected}; the running daemon owns ${actual}. Repair it to switch to Orbit’s configured workspace, or wait and try again.`;
}

function _isVerifiedLiveMemtraceOwner(identity) {
  // Health established the service family; process inspection establishes that
  // the listener is a Memtrace executable, including a different installation
  // path that may legitimately own a different store.
  if (!identity?.processInfo) return false;
  if (isExpectedMemtraceProcess(identity.processInfo, _expectedMemtraceProcessDescriptor())) return true;
  const observed = `${identity.processInfo.executablePath || ''} ${identity.processInfo.commandLine || ''}`;
  return /(?:^|[\\/\s])memtrace(?:\.exe)?(?:\s|$)/i.test(observed);
}

function _recordMemtraceWorkspaceIdentityFailure(identity, workspaceConfig) {
  const wrong = identity?.state === 'wrong';
  const message = wrong
    ? _workspaceIdentityMessage(identity, workspaceConfig)
    : `Memtrace responded, but Orbit could not confirm that it owns ${workspaceConfig.workspaceMode === 'named' ? `named workspace ${workspaceConfig.workspaceName}` : 'the configured workspace'}. It will retry when the owner can be observed reliably.`;
  const status = wrong ? 'workspace-mismatch' : 'workspace-identity-unavailable';
  // Never retain a previous PID, cwd, or workspace label alongside an observed
  // different owner. Shared state is a diagnostic record, not identity proof.
  _memtraceDaemonState = {
    pid: null,
    ownedBySpawn: false,
    status,
    workspaceIdentity: identity?.state || 'inconclusive',
    expectedWorkspaceMode: workspaceConfig.workspaceMode,
    expectedWorkspaceName: workspaceConfig.workspaceName || null,
    expectedWorkspacePath: workspaceConfig.workspacePath || null,
    actualWorkspaceName: identity?.actualWorkspaceName || null,
    actualMemdbPath: identity?.actualDataDir || null,
  };
  _writeMemtraceSharedState({}, false, { preserveExistingOwner: false });
  _memtraceStatus = {
    ..._memtraceStatus,
    state: status,
    nodeCount: 0,
    edgeCount: 0,
    lastIndexedAt: null,
    activeProject: null,
    lastError: message,
    statusNote: message,
    workspaceIdentity: identity?.state || 'inconclusive',
    workspaceDiagnostics: identity || null,
    lastPollAt: Date.now(),
  };
  _pushMemtraceStatus();
  _scheduleMemtraceFreshnessReconciliation(identity?.reposResult?.repos, identity, 'workspace-identity-check');
  orbitStartupLog(`[memtrace] owner verification failed: ${JSON.stringify({
    precondition: identity?.failedPrecondition || identity?.kind || 'identity',
    state: identity?.state || 'inconclusive',
    identityEvidence: identity?.identityEvidence || null,
  })}`);
  orbitStartupLog(`[memtrace] ${message}`);
  return message;
}

async function _observeLiveMemtraceWorkspaceIdentity(workspaceConfig, {
  healthProbe = null,
  ownerPid = null,
} = {}) {
  const probe = healthProbe || await _probeMemtraceHealth(2000);
  if (probe?.state !== 'healthy') {
    return { state: 'unavailable', failedPrecondition: 'probe', message: 'Memtrace is temporarily unavailable during restart.', probe };
  }
  const reposResult = await _readMemtraceReposStatus(2_000);
  if (!reposResult.ok) {
    return {
      state: 'inconclusive', kind: 'workspace-identity-unavailable',
      failedPrecondition: 'reposResult',
      message: 'Memtrace responded, but its live repository membership could not be read.',
      probe, reposResult,
    };
  }
  const ownerResolution = await _resolveMemtraceIdentityOwnerPid(ownerPid);
  const pid = ownerResolution.pid;
  const processInfo = await _getCachedMemtraceWorkspaceProcessInfo(pid);
  return {
    ...validateMemtraceWorkspaceIdentity({
      workspaceMode: workspaceConfig.workspaceMode,
      workspacePath: workspaceConfig.workspacePath,
      workspaceName: workspaceConfig.workspaceName,
      projectRoot,
      repos: reposResult.repos,
      requiredRepoPaths: workspaceConfig.requiredRepoPaths,
      // Both inputs are live observations from this owner, not shared state.
      health: { ...(probe.body || {}), ...(reposResult.payload || {}) },
      processInfo,
      responsive: true,
    }),
    probe,
    reposResult,
    ownerPid: pid || null,
    ownerPidSource: ownerResolution.source,
    processInfo,
  };
}

async function _assertLiveMemtraceWorkspaceIdentity(workspaceConfig, { operation = 'operation' } = {}) {
  const identity = await _observeLiveMemtraceWorkspaceIdentity(workspaceConfig);
  if (identity.state === 'correct') return identity;
  const message = _recordMemtraceWorkspaceIdentityFailure(identity, workspaceConfig);
  throw new Error(`Refusing Memtrace ${operation}: ${message}`);
}

async function _attachLiveMemtraceDaemonIfWorkspaceMatches({ source, sharedState, ownerPid = null, healthProbe = null } = {}) {
  const workspaceConfig = await _getMemtraceWorkspaceArgs();
  const identity = await _observeLiveMemtraceWorkspaceIdentity(workspaceConfig, { healthProbe, ownerPid });
  if (identity.state !== 'correct') {
    _recordMemtraceWorkspaceIdentityFailure(identity, workspaceConfig);
    return { attached: false, identity };
  }
  _attachToLiveMemtraceDaemon({ source, sharedState, ownerPid: identity.ownerPid || ownerPid });
  _scheduleMemtraceFreshnessReconciliation(identity.reposResult?.repos, identity, source || 'reconnection');
  return { attached: true, identity };
}

function _readMemtraceLockOwner() {
  try { return JSON.parse(readFileSync(MEMTRACE_LOCK_OWNER_FILE, 'utf8')); } catch { return null; }
}

async function _acquireMemtraceSpawnLock(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  mkdirSync(locksDir, { recursive: true });

  while (Date.now() < deadline) {
    try {
      mkdirSync(MEMTRACE_LOCK_DIR);
      writeFileSync(MEMTRACE_LOCK_OWNER_FILE, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }, null, 2), 'utf8');
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const owner = _readMemtraceLockOwner();
      let stale = false;
      if (owner?.pid && !isPidAlive(owner.pid)) {
        stale = true;
      } else {
        try { stale = Date.now() - statSync(MEMTRACE_LOCK_DIR).mtimeMs > 30_000; } catch { stale = true; }
      }
      if (stale) {
        try {
          rmSync(MEMTRACE_LOCK_DIR, { recursive: true, force: true });
          orbitStartupLog('[memtrace] removed stale daemon spawn lock');
        } catch { /* retry */ }
      } else {
        await _sleep(100);
      }
    }
  }

  return false;
}

function _releaseMemtraceSpawnLock() {
  try { rmSync(MEMTRACE_LOCK_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}

function _probeMemtraceHealth(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const http = require('node:http');
    let settled = false;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ state: 'busy', reason: 'timeout' }), timeoutMs);
    timer.unref?.();
    req = http.get(`http://${MEMTRACE_HOST}:${MEMTRACE_PORT}/api/health`, (res) => {
      const chunks = [];
      res.on('data', (chunk) => {
        chunks.push(chunk);
        if (Buffer.concat(chunks).length > 64 * 1024) {
          finish({ state: 'busy', reason: 'health-response-too-large', statusCode: res.statusCode || null });
        }
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* invalid JSON handled below */ }
        if (res.statusCode === 200 && parsed?.service === 'memtrace') {
          const runningVersion = typeof parsed.version === 'string' ? parsed.version.trim() : '';
          if (runningVersion && runningVersion !== _memtraceStatus.version) {
            _memtraceStatus = { ..._memtraceStatus, version: runningVersion };
            _pushMemtraceStatus();
          }
          finish({ state: 'healthy', statusCode: res.statusCode, body: parsed });
        } else if (res.statusCode === 200 && !parsed) {
          finish({ state: 'busy', reason: 'invalid-health-json', statusCode: res.statusCode });
        } else if (res.statusCode === 200) {
          finish({ state: 'occupied', reason: 'non-memtrace-service', statusCode: res.statusCode });
        } else {
          finish({ state: 'busy', reason: `http-${res.statusCode || 'unknown'}`, statusCode: res.statusCode || null });
        }
      });
    });
    req.once('error', (err) => {
      if (err?.code === 'ECONNREFUSED') finish({ state: 'free', reason: 'connection-refused' });
      else finish({ state: 'busy', reason: err?.code || err?.message || 'request-error' });
    });
  });
}

// Cheap liveness probe: GET /api/repos. Unlike /api/health, this endpoint answers in
// well under a second even while the daemon is indexing/repairing, so it distinguishes
// "daemon up but busy" (warming) from "daemon actually down". Any 200 counts as alive;
// only reached after we already know this is our daemon (attach/spawn established it).
function _probeMemtraceLiveness(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const http = require('node:http');
    let settled = false;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ alive: false, reason: 'timeout' }), timeoutMs);
    timer.unref?.();
    req = http.get(`http://${MEMTRACE_HOST}:${MEMTRACE_PORT}/api/repos`, (res) => {
      // Drain and discard the body so the socket frees; identity was already established.
      res.resume();
      if (res.statusCode === 200) finish({ alive: true, statusCode: 200 });
      else finish({ alive: false, reason: `http-${res.statusCode || 'unknown'}`, statusCode: res.statusCode || null });
    });
    req.once('error', (err) => {
      finish({ alive: false, reason: err?.code || err?.message || 'request-error' });
    });
  });
}

// This intentionally probes the query plane, not /api/health. A daemon can answer
// /api/repos while search is wedged, which is exactly the degraded state we expose.
function _probeMemtraceSearchCapability(timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const http = require('node:http'); let req; let settled = false;
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); try { req?.destroy(); } catch {} resolve(result); };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs); timer.unref?.();
    req = http.get(`http://${MEMTRACE_HOST}:${MEMTRACE_PORT}/api/search?q=assembleMemtraceStatus&limit=1`, (res) => {
      res.resume(); finish({ ok: res.statusCode === 200, reason: res.statusCode === 200 ? null : `http-${res.statusCode || 'unknown'}` });
    });
    req.once('error', err => finish({ ok: false, reason: err?.code || err?.message || 'request-error' }));
  });
}

async function _runMemtracePostKillHygiene() {
  orbitStartupLog('[memtrace] escalated-kill: running cortex reset before respawn');
  _logMemtraceDaemonEvent('escalated-kill: cortex-reset starting');
  try {
    const proc = await _spawnMemtraceCli(['cortex', 'reset', '--yes'], { cwd: projectRoot });
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 30_000);
      proc.once('close', () => { clearTimeout(timer); resolve(); });
      proc.once('error', () => { clearTimeout(timer); resolve(); });
    });
    orbitStartupLog('[memtrace] cortex-reset completed after escalated-kill');
    _logMemtraceDaemonEvent('cortex-reset completed');
  } catch (err) {
    orbitStartupLog(`[memtrace] cortex-reset failed after escalated-kill: ${err?.message || err}`);
    _logMemtraceDaemonEvent(`cortex-reset failed: ${err?.message || err}`);
  }
  const stalePidPath = join(homedir(), '.memtrace', 'memtrace.pid');
  try {
    const stalePid = Number(readFileSync(stalePidPath, 'utf8').trim());
    if (Number.isInteger(stalePid) && stalePid > 0 && !isPidAlive(stalePid)) {
      unlinkSync(stalePidPath);
      orbitStartupLog(`[memtrace] removed stale memtrace.pid for dead pid=${stalePid}`);
      _logMemtraceDaemonEvent(`stale-pid cleanup removed pid=${stalePid}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') orbitStartupLog(`[memtrace] stale memtrace.pid cleanup skipped: ${err?.message || err}`);
  }
}

async function _memtraceAutoRestartForCapability(capabilityProof) {
  if (_memtraceCapabilityRestartPromise) return _memtraceCapabilityRestartPromise;
  _memtraceCapabilityRestartPromise = (async () => {
    orbitStartupLog('Memtrace search stopped answering; Orbit restarted it automatically');
    _memtraceStatus = { ..._memtraceStatus, state: 'starting', capability: 'unknown', lastPollAt: Date.now() }; _pushMemtraceStatus();
    try {
      const recordedPid = Number(
        _memtraceDaemonState?.pid
        || _memtraceChild?.pid
        || _readMemtraceSharedState()?.pid,
      ) || null;
      await runMemtraceCapabilityRestart({
        capabilityProof,
        recordedPid,
        gracefulStop: async () => {
          const proc = await _spawnMemtraceCli(['stop'], { cwd: projectRoot });
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 10_000);
            proc.once('close', () => { clearTimeout(timer); resolve(); });
            proc.once('error', () => { clearTimeout(timer); resolve(); });
          });
        },
        waitForStopped: ({ recordedPid: pid, timeoutMs }) => waitForMemtraceShutdown({
          recordedPid: pid,
          timeoutMs,
          isPidAlive: async (candidatePid) => !!(await _getProcessIdentity(candidatePid)),
          isPortFree: async () => (await _verifyMemtracePortBindable()).available === true,
        }),
        forceKillFamily: async (pid) => {
          // The family sweep protects the tracked child and descendants. Once the
          // graceful stop has stalled, detach that stale tracking before the
          // safety-gated force-kill so inherited helper sockets are swept too.
          _clearMemtraceChildListeners(_memtraceChild);
          _memtraceChild = null;
          await _killMemtraceDaemonAndSidecars(pid, 'capability-restart-force-kill');
        },
        postEscalationHygiene: _runMemtracePostKillHygiene,
        start: async () => {
          _memtraceChild = null;
          _memtraceDaemonState = { pid: null, ownedBySpawn: false, status: 'dead' };
          await _startMemtraceDaemon();
        },
        log: (message) => {
          orbitStartupLog(`[memtrace] ${message}`);
          _logMemtraceDaemonEvent(message);
        },
      });
    } catch (err) { orbitStartupLog(`[memtrace] capability restart failed: ${err.message}`); }
  })().finally(() => { _memtraceCapabilityRestartPromise = null; });
  return _memtraceCapabilityRestartPromise;
}

async function _pollMemtraceCapability({ alive, warming, midInitialIndex = false }) {
  const now = Date.now();
  if (now - _memtraceCapability.lastProbeAt < MEMTRACE_CAPABILITY_PROBE_INTERVAL_MS) return _memtraceCapability;
  _memtraceCapability.lastProbeAt = now;
  const probe = alive && !warming ? await _probeMemtraceSearchCapability() : { ok: null };
  const cfg = loadConfig();
  const enabled = process.env.ORBIT_MEMTRACE_AUTO_RESTART !== '0' && cfg?.settings?.memtraceAutoRestart !== false;
  const next = nextMemtraceCapabilityState(_memtraceCapability, { alive, warming, searchOk: probe.ok, now, autoRestartEnabled: enabled, midInitialIndex });
  const changed = next.capability !== _memtraceCapability.capability;
  _memtraceCapability = { ...next, lastProbeAt: now, lastReason: probe.reason || null };
  if (changed) orbitStartupLog(`[memtrace] search capability ${_memtraceCapability.capability}${probe.reason ? ` (${probe.reason})` : ''}`);
  if (next.restart) {
    void _memtraceAutoRestartForCapability({
      capabilityState: next,
      searchProbeFailed: probe.ok === false,
      daemonAlive: alive === true,
      warming: warming === true,
      midInitialIndex: midInitialIndex === true,
    });
  }
  return _memtraceCapability;
}

function _verifyMemtracePortBindable(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const net = require('node:net');
    const server = net.createServer();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (server.listening) {
        try {
          server.close(() => resolve(result));
          return;
        } catch { /* resolve below */ }
      } else {
        try { server.close(); } catch { /* ignore */ }
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ available: false, reason: 'bind-timeout' }), timeoutMs);
    timer.unref?.();
    server.once('error', (err) => {
      finish({ available: false, reason: err?.code || err?.message || 'bind-error' });
    });
    server.once('listening', () => {
      finish({ available: true, reason: 'bind-confirmed' });
    });
    try {
      server.listen({ host: MEMTRACE_HOST, port: MEMTRACE_PORT, exclusive: true });
    } catch (err) {
      finish({ available: false, reason: err?.code || err?.message || 'bind-throw' });
    }
  });
}

async function _classifyMemtracePortAfterProbe(probe) {
  const ownerPid = await _findMemtracePortOwnerPid();
  let bind = null;
  if (probe?.state === 'free') {
    bind = await _verifyMemtracePortBindable();
    if (!bind.available) {
      orbitStartupLog(`[memtrace] port ${MEMTRACE_PORT} refused bind verification after health probe reported free (${bind.reason})`);
    } else if (ownerPid) {
      orbitStartupLog(`[memtrace] port ${MEMTRACE_PORT} reported owner pid=${ownerPid} but accepted bind verification`);
    }
  }
  const availability = classifyMemtracePortAvailability({
    probeState: probe?.state,
    ownerPid,
    bindAvailable: bind ? bind.available === true : undefined,
  });
  return { ownerPid, bind, availability };
}

function _attachToLiveMemtraceDaemon({
  source = 'preflight',
  sharedState = null,
  ownerPid = null,
} = {}) {
  orbitStartupLog(`[memtrace] ${source}: attached to existing healthy daemon`);
  _memtraceLastHealthyAt = Date.now();
  const ownerPidValue = ownerPid || sharedState?.pid || null;
  _setMemtraceDaemonState({
    ...buildMemtraceAdoptionState({
      existingState: _readMemtraceSharedState() || sharedState || {},
      ownerPid: ownerPidValue,
      livenessState: 'query-ready',
    }),
    ownedBySpawn: false,
    status: 'healthy',
    workspaceMode: sharedState?.workspaceMode,
    workspacePath: sharedState?.workspacePath,
  }, false, { preserveExistingOwner: false });
  _startMemtracePolling();
}

function _adoptMemtraceStartupInProgress({ source = 'preflight', ownerPid = null, tracked = false, livenessState = 'down' } = {}) {
  const pid = Number(ownerPid) || null;
  if (tracked && _memtraceTrackedStartupLatchPid !== pid) {
    _memtraceTrackedStartupLatchPid = pid;
    orbitStartupLog(`[memtrace] tracked child pid=${pid} alive — startup already in progress; retry loop stopped`);
  }
  _memtraceAutoStartFired = true;
  _setMemtraceDaemonState({
    ...buildMemtraceAdoptionState({
      existingState: _readMemtraceSharedState() || {},
      ownerPid: pid,
      livenessState,
      tracked,
    }),
  }, tracked, { preserveExistingOwner: false });
  const adoptedHealthy = livenessState === 'warming' || livenessState === 'query-ready';
  _memtraceStatus = { ..._memtraceStatus, state: adoptedHealthy ? 'indexing' : 'adoptable-pending', lastError: null, lastPollAt: Date.now() };
  _pushMemtraceStatus();
  orbitStartupLog(`[memtrace] ${source}: expected live daemon is busy; health monitor will continue`);
  _startMemtracePolling();
}

async function _probeExpectedMemtraceOwnerPatiently(initialProbe) {
  let probe = initialProbe || await _probeMemtraceHealth(2000);
  if (probe.state === 'healthy') return { probe, exhausted: false };
  for (const timeoutMs of [10_000, 30_000]) {
    probe = await _probeMemtraceHealth(timeoutMs);
    if (probe.state === 'healthy') return { probe, exhausted: false };
  }
  return { probe, exhausted: true };
}

// Seize-and-own is ON by default (Orbit is the single owner of the Memtrace
// daemon). Reversible via settings.memtraceSeizeAndOwn=false or env
// ORBIT_MEMTRACE_SEIZE_AND_OWN=0.
function _memtraceSeizeAndOwnEnabled() {
  if (process.env.ORBIT_MEMTRACE_SEIZE_AND_OWN === '0') return false;
  try {
    const sandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
    const cfgPath = join(homedir(), sandbox ? '.orbit-sandbox' : '.orbit', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return cfg?.settings?.memtraceSeizeAndOwn !== false;
  } catch {
    return true;
  }
}

async function _killMemtraceDaemonAndSidecars(ownerPid, context = 'seize') {
  const pid = Number(ownerPid);
  const killedPids = [];
  try {
    // Tree kill, not a single-pid kill. The Memtrace daemon spawns helpers
    // (memcore-server on :50051, memcortex-daemon) as CHILDREN, and killing only the
    // parent leaves them running and holding their own ports — they are then reparented
    // to init and become unreachable orphans, which is the state this whole seize path
    // exists to prevent.
    //
    // The sidecar sweep below does not cover this: it returns [] on every non-Windows
    // platform. Observed 2026-07-25 on macOS — killing the daemon left memcore-server
    // alive on :50051 and it had to be killed by hand. killProcessTree walks children via
    // `pgrep -P` and kills the process group, so POSIX gets the same teardown Windows
    // already got from `taskkill /T`.
    const treeResult = killProcessTree(pid);
    killedPids.push(pid);
    if (!treeResult.ok && treeResult.error) {
      orbitStartupLog(`[memtrace] ${context}: killProcessTree(${pid}) incomplete: ${treeResult.error}`);
    }
  } catch (err) {
    orbitStartupLog(`[memtrace] ${context}: killProcessTree(${pid}) error ${err?.message || err}`);
  }
  const primaryDeadline = Date.now() + 5000;
  while (Date.now() < primaryDeadline && isPidAlive(pid)) await _sleepMs(100);
  orbitStartupLog(`[memtrace] ${context}: daemon pid=${pid} ${isPidAlive(pid) ? 'still-alive' : 'closed'}; killed pids=${killedPids.join(',') || 'none'}`);

  const expected = _expectedMemtraceProcessDescriptor();
  const sweep = await _findMemtracePhantomPortSweepProcesses(expected, [pid]);
  for (const s of sweep) {
    try {
      killPid(s.pid);
      killedPids.push(s.pid);
    } catch { /* best effort */ }
    const dl = Date.now() + 5000;
    while (Date.now() < dl && isPidAlive(s.pid)) await _sleepMs(100);
    orbitStartupLog(`[memtrace] ${context}: sidecar pid=${s.pid} (${s.name || 'unknown'}) ${isPidAlive(s.pid) ? 'still-alive' : 'closed'}; killed pids=${killedPids.join(',')}`);
  }
  return killedPids;
}

// Forcibly take over port 3030 from a FOREIGN/stale Memtrace daemon: kill the
// owner, sweep its Memtrace helper children (memcore-server/memcortex/conhost),
// invalidate stale shared state, and wait for the port to become bindable. Returns
// true once the port is free. NEVER call this on a recorded live daemon.
async function _seizeMemtracePort(ownerPid) {
  await _killMemtraceDaemonAndSidecars(ownerPid, 'seize');
  _invalidateStaleMemtraceSharedState('seize-and-own');

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const bind = await _verifyMemtracePortBindable();
    if (bind.available) return true;
    await _sleepMs(200);
  }
  const finalBind = await _verifyMemtracePortBindable();
  return finalBind.available === true;
}

async function _preflightMemtraceDaemonBeforeSpawn({
  source = 'pre-spawn',
  respectSpawnLock = true,
  probeTimeoutMs = 2000,
  explicitRepair = false,
} = {}) {
  const escalatedOwner = _readMemtraceOwnerEscalationState();
  const backoffUntil = Date.parse(escalatedOwner?.backoffUntil || '');
  if (Number.isInteger(Number(escalatedOwner?.pid))
    && isPidAlive(Number(escalatedOwner.pid))
    && Number.isFinite(backoffUntil)
    && Date.now() < backoffUntil) {
    return { action: 'blocked', reason: 'recorded-owner-escalated-backoff', escalated: true, escalation: escalatedOwner };
  }
  const sharedState = _readMemtraceSharedState();
  const lockOwner = _readMemtraceLockOwner();
  if (sharedState?.pid || sharedState?.status) {
    orbitStartupLog(`[memtrace] ${source}: shared-state preflight status=${sharedState.status || 'unknown'} pid=${sharedState.pid || 'unknown'}`);
  }
  if (lockOwner?.pid) {
    orbitStartupLog(`[memtrace] ${source}: spawn-lock preflight owner pid=${lockOwner.pid}`);
  }

  // A healthy HTTP response is not ownership proof. Do this before the legacy
  // seize/adopt flow so an unrelated, responsive daemon is never adopted,
  // refreshed, reindexed, or automatically terminated.
  const workspaceConfig = await _getMemtraceWorkspaceArgs();
  const identityProbe = await _probeMemtraceHealth(probeTimeoutMs);
  if (identityProbe.state === 'healthy') {
    const identity = await _observeLiveMemtraceWorkspaceIdentity(workspaceConfig, { healthProbe: identityProbe });
    if (identity.state === 'correct') {
      _attachToLiveMemtraceDaemon({ source, sharedState, ownerPid: identity.ownerPid });
      return { action: 'attached', probe: identityProbe, workspaceIdentity: identity, sharedState, lockOwner };
    }
    const message = _recordMemtraceWorkspaceIdentityFailure(identity, workspaceConfig);
    if (explicitRepair && identity.state === 'wrong' && identity.ownerPid && _isVerifiedLiveMemtraceOwner(identity)) {
      orbitStartupLog(`[memtrace] ${source}: explicit repair stopping verified conflicting owner pid=${identity.ownerPid}`);
      const seized = await _seizeMemtracePort(identity.ownerPid);
      if (seized) return { action: 'proceed', reason: 'explicit-repair-workspace-mismatch', workspaceIdentity: identity, sharedState, lockOwner };
    }
    return { action: 'blocked', reason: identity.state === 'wrong' ? 'workspace-mismatch' : 'workspace-identity-unavailable', message, workspaceIdentity: identity, sharedState, lockOwner };
  }

  // ── SEIZE-AND-OWN ──────────────────────────────────────────────────────────
  // Orbit is the single owner of the daemon. Adopt a daemon Orbit itself spawned
  // (even mid-index — never restart it and re-embed the workspace); seize any
  // FOREIGN Memtrace daemon (e.g. a CLI `memtrace start`) so there is no two-owner
  // tug-of-war; leave a live non-Memtrace process on the port alone.
  if (_memtraceSeizeAndOwnEnabled()) {
    const seizeOwnerPid = await _findMemtracePortOwnerPid();
    if (Number.isInteger(seizeOwnerPid) && seizeOwnerPid > 0) {
      const ownerAlive = isPidAlive(seizeOwnerPid);
      const ownerIdentity = ownerAlive ? await _getProcessIdentity(seizeOwnerPid) : null;
      const ownerIsExpected = !!ownerIdentity && isExpectedMemtraceProcess(ownerIdentity, _expectedMemtraceProcessDescriptor());
      const recordedOwner = decideMemtraceRecordedOwnerAction({
        recordedOwnerPid: sharedState?.pid,
        portOwnerPid: seizeOwnerPid,
        recordedOwnerAlive: ownerAlive,
        recordedOwnerIsExpected: ownerIsExpected,
        protectionStartedAt: sharedState?.seizeProtectionStartedAt || sharedState?.updatedAt,
        graceMs: MEMTRACE_SEIZE_PROBE_GRACE_MS,
      });
      // `ownedBySpawn` says *an* Orbit spawned this daemon; `ownerProcessPid` says
      // WHICH one. Without the second, a record written by a since-dead Orbit makes
      // its orphan permanently adoptable-but-unmanageable — see decideMemtracePortOwnership.
      const recordedOrbitPid = Number(sharedState?.ownerProcessPid) || null;
      const ownerOrbitAlive = recordedOrbitPid === process.pid
        ? true
        : (recordedOrbitPid ? isPidAlive(recordedOrbitPid) : true);
      const ownership = decideMemtracePortOwnership({
        portOwnerPid: seizeOwnerPid,
        portOwnerAlive: ownerAlive,
        portOwnerIsExpected: ownerIsExpected,
        sharedStateOwnedBySpawn: sharedState?.ownedBySpawn === true,
        sharedStatePid: Number(sharedState?.pid) || null,
        trackedChildPid: _memtraceChild?.pid || null,
        ownerOrbitAlive,
      });
      if (ownership.action === 'reown') {
        // Attach without killing — it may be mid-index — but record THIS Orbit as the
        // owner so restart/stop can reach it. Without this the tree stays orphaned and
        // every in-app remediation silently skips it.
        const reownProbe = await _probeMemtraceLiveness(4000);
        const livenessState = classifyMemtraceLivenessState({
          healthHealthy: false,
          repoProbeAlive: reownProbe.alive === true,
        });
        orbitStartupLog(`[memtrace] ${source}: re-owning orphaned daemon pid=${seizeOwnerPid} (recorder pid=${recordedOrbitPid} is gone; ${livenessState})`);
        _logMemtraceDaemonEvent(`reown pid=${seizeOwnerPid} orphaned-recorder=${recordedOrbitPid} (${livenessState})`);
        _adoptMemtraceStartupInProgress({ source, ownerPid: seizeOwnerPid, tracked: false, livenessState });
        _writeMemtraceSharedState({ pid: seizeOwnerPid, ownedBySpawn: true, reownedFrom: recordedOrbitPid }, true);
        return { action: 'busy', reason: 'reowned-orphan', probe: reownProbe, livenessState, sharedState, lockOwner };
      }
      if (ownership.action === 'adoptable-pending') {
        const pendingProbe = await _probeMemtraceLiveness(4000);
        const livenessState = classifyMemtraceLivenessState({ healthHealthy: false, repoProbeAlive: pendingProbe.alive === true });
        orbitStartupLog(`[memtrace] ${source}: adoptable-pending pid=${seizeOwnerPid}; live Memtrace family daemon will not be seized while recovering`);
        _logMemtraceDaemonEvent(`adoptable-pending pid=${seizeOwnerPid} (${livenessState})`);
        _adoptMemtraceStartupInProgress({ source, ownerPid: seizeOwnerPid, tracked: false, livenessState });
        return { action: 'busy', reason: 'adoptable-pending', probe: pendingProbe, livenessState, sharedState, lockOwner };
      }
      if (recordedOwner.action === 'adopt' || ownership.action === 'adopt') {
        // A recorded/adopted owner is healthy-busy by definition while its pid and
        // executable identity hold. /api/repos is only status detail, never a kill gate.
        const ownProbe = await _probeMemtraceLiveness(4000);
        const livenessState = classifyMemtraceLivenessState({
          healthHealthy: false,
          repoProbeAlive: ownProbe.alive === true,
        });
        if (livenessState !== 'query-ready') {
          orbitStartupLog(`[memtrace] ${source}: suppressed seize for pid=${seizeOwnerPid}: pid alive, probes timing out — assuming indexing${recordedOwner.withinGrace ? ' (within 30-minute grace window)' : ''}`);
        }
        orbitStartupLog(`[memtrace] ${source}: seize-and-own — adopting recorded daemon pid=${seizeOwnerPid} (${livenessState}; not restarting)`);
        _adoptMemtraceStartupInProgress({
          source,
          ownerPid: seizeOwnerPid,
          tracked: (_memtraceChild?.pid || null) === seizeOwnerPid,
          livenessState,
        });
        return { action: 'busy', reason: 'seize-and-own-adopt-busy', probe: ownProbe, livenessState, sharedState, lockOwner };
      }
      if (ownership.action === 'seize') {
        const livenessProbe = await _probeMemtraceLiveness(4000);
        const livenessState = classifyMemtraceLivenessState({
          healthHealthy: false,
          repoProbeAlive: livenessProbe.alive === true,
        });
        if (livenessState === 'warming') {
          orbitStartupLog(`[memtrace] ${source}: suppressed seize for pid=${seizeOwnerPid}: /api/repos is reachable — assuming indexing`);
          _adoptMemtraceStartupInProgress({ source, ownerPid: seizeOwnerPid, tracked: false, livenessState });
          return { action: 'busy', reason: 'seize-and-own-owner-warming', probe: livenessProbe, livenessState, sharedState, lockOwner };
        }
        orbitStartupLog(`[memtrace] ${source}: seize-and-own — taking over port ${MEMTRACE_PORT} from ${ownership.reason} pid=${seizeOwnerPid}`);
        const seized = await _seizeMemtracePort(seizeOwnerPid);
        if (seized) {
          _logMemtraceDaemonEvent(`Orbit took over Memtrace on port ${MEMTRACE_PORT} (${ownership.reason}) and will start its own daemon.`);
          return { action: 'proceed', reason: `seized-${ownership.reason}`, sharedState, lockOwner };
        }
        orbitStartupLog(`[memtrace] ${source}: seize-and-own — could not free port ${MEMTRACE_PORT}; falling back to standard preflight`);
        // fall through to the standard flow below
      }
      // ownership.action === 'blocked' (live non-Memtrace owner) → fall through;
      // the standard flow returns the port-conflict result without killing it.
    }
  }

  let probe = await _probeMemtraceHealth(probeTimeoutMs);
  let portCheck = await _classifyMemtracePortAfterProbe(probe);
  if (probe.state === 'healthy' || portCheck.availability.state === 'healthy') {
    const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source, sharedState, ownerPid: portCheck.ownerPid, healthProbe: probe });
    if (!attached.attached) return { action: 'blocked', reason: 'workspace-identity-unavailable', workspaceIdentity: attached.identity, probe, portCheck, sharedState, lockOwner };
    return { action: 'attached', probe, portCheck, sharedState, lockOwner };
  }

  const lockOwnerPid = Number(lockOwner?.pid);
  if (
    respectSpawnLock
    && Number.isInteger(lockOwnerPid)
    && lockOwnerPid > 0
    && lockOwnerPid !== process.pid
    && isPidAlive(lockOwnerPid)
  ) {
    orbitStartupLog(`[memtrace] ${source}: spawn lock is owned by live pid=${lockOwnerPid}; re-probing before deferring spawn`);
    probe = await _probeMemtraceWithRetry(2);
    portCheck = await _classifyMemtracePortAfterProbe(probe);
    if (probe.state === 'healthy' || portCheck.availability.state === 'healthy') {
      const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source, sharedState, ownerPid: portCheck.ownerPid, healthProbe: probe });
      if (!attached.attached) return { action: 'blocked', reason: 'workspace-identity-unavailable', workspaceIdentity: attached.identity, probe, portCheck, sharedState, lockOwner };
      return { action: 'attached', probe, portCheck, sharedState, lockOwner };
    }
    _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'unknown' }, false);
    return { action: 'defer', reason: 'spawn-lock-owned', probe, portCheck, sharedState, lockOwner };
  }

  if (portCheck.availability.state === 'free') {
    return { action: 'proceed', probe, portCheck, sharedState, lockOwner };
  }

  if (!portCheck.ownerPid) {
    orbitStartupLog(`[memtrace] ${source}: live port preflight blocked spawn (${portCheck.availability.reason})`);
    return { action: 'blocked', reason: portCheck.availability.reason, message: MEMTRACE_PORT_CONFLICT_MESSAGE, probe, portCheck, sharedState, lockOwner };
  }

  const cleanup = await _tryCleanStaleMemtracePortOwner(portCheck.ownerPid, probe);
  if (cleanup.attach) {
    const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source, sharedState, ownerPid: portCheck.ownerPid, healthProbe: probe });
    if (!attached.attached) return { action: 'blocked', reason: 'workspace-identity-unavailable', workspaceIdentity: attached.identity, probe, portCheck, cleanup, sharedState, lockOwner };
    return { action: 'attached', probe, portCheck, cleanup, sharedState, lockOwner };
  }
  if (cleanup.started || cleanup.busy) {
    _adoptMemtraceStartupInProgress({
      source,
      ownerPid: portCheck.ownerPid,
      tracked: cleanup.tracked === true,
      livenessState: cleanup.livenessState,
    });
    return { action: cleanup.started ? 'started' : 'busy', probe: cleanup.probe || probe, portCheck, cleanup, sharedState, lockOwner };
  }
  if (!cleanup.cleaned) {
    if (cleanup.message) {
      orbitStartupLog(`[memtrace] ${source}: live port preflight blocked spawn: ${cleanup.message}`);
      _logMemtraceDaemonEvent(cleanup.message);
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: cleanup.message, lastPollAt: Date.now() };
      _pushMemtraceStatus();
    }
    return { action: 'blocked', reason: cleanup.message || portCheck.availability.reason, message: cleanup.message, probe, portCheck, cleanup, sharedState, lockOwner };
  }

  probe = await _probeMemtraceWithRetry(2);
  portCheck = await _classifyMemtracePortAfterProbe(probe);
  if (probe.state === 'healthy' || portCheck.availability.state === 'healthy') {
    const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source, sharedState, ownerPid: portCheck.ownerPid, healthProbe: probe });
    if (!attached.attached) return { action: 'blocked', reason: 'workspace-identity-unavailable', workspaceIdentity: attached.identity, probe, portCheck, cleanup, sharedState, lockOwner };
    return { action: 'attached', probe, portCheck, cleanup, sharedState, lockOwner };
  }
  if (portCheck.availability.state !== 'free') {
    const message = cleanup.message || MEMTRACE_PORT_CONFLICT_MESSAGE;
    orbitStartupLog(`[memtrace] ${source}: port remained unavailable after cleanup (${portCheck.availability.reason})`);
    _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: message, lastPollAt: Date.now() };
    _pushMemtraceStatus();
    return { action: 'blocked', reason: portCheck.availability.reason, message, probe, portCheck, cleanup, sharedState, lockOwner };
  }

  return { action: 'proceed', probe, portCheck, cleanup, sharedState, lockOwner };
}

// #8596 — replaces the fixed one-minute retry after a failed start.
const _memtraceStartBackoff = createMemtraceStartBackoff();
let _memtraceLastOrphanReapAt = 0;

async function _reapOrphanedMemtraceProcesses() {
  if (process.platform !== 'win32') return;
  if (Date.now() - _memtraceLastOrphanReapAt < 10 * 60_000) return;
  _memtraceLastOrphanReapAt = Date.now();
  try {
    const { listWindowsProcesses } = await import('../src/worktree-process-suspects.js');
    const { execFile } = require('../src/managed-child-process.cjs');
    const execFileImpl = (file, args, options) => new Promise((resolve, reject) => {
      execFile(file, args, options, (error, stdout) => (error ? reject(error) : resolve({ stdout })));
    });
    const sharedPid = Number(_readMemtraceSharedState()?.pid);
    const portOwnerPid = await _findMemtracePortOwnerPid().catch(() => null);
    const { found, reaped } = await reapOrphanedMemtraceProcesses({
      list: () => listWindowsProcesses({ execFileImpl }),
      kill: async (pid) => { const r = killProcessTree(pid); if (r?.ok === false) throw new Error(r.error); },
      log: orbitStartupLog,
      installDir: _getMemtraceLocalInstallDir(),
      protectedPids: [_memtraceChild?.pid, _memtraceDaemonState?.pid, sharedPid, portOwnerPid],
    });
    if (found.length) orbitStartupLog(`[memtrace] orphan sweep: found=${found.length} reaped=${reaped.length}`);
  } catch (err) {
    orbitStartupLog(`[memtrace] orphan sweep failed: ${err?.message || err}`);
  }
}

async function _startMemtraceDaemon({ explicitRepair = false } = {}) {
  if (_memtraceLaunchPromise) return _memtraceLaunchPromise;
  _memtraceLaunchPromise = _startMemtraceDaemonLocked({ explicitRepair }).finally(() => { _memtraceLaunchPromise = null; });
  return _memtraceLaunchPromise;
}

async function _startMemtraceAutoStart() {
  if (_memtraceAutoStartFired) return _memtraceAutoStartPromise || Promise.resolve();
  _memtraceAutoStartFired = true;
  _memtraceAutoStartPromise = (async () => {
    try {
      const enabled = await _readMemtraceEnabledState();
      orbitStartupLog(`Memtrace auto-start: enabled=${enabled}`);
      if (!enabled) {
        _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: null, lastPollAt: Date.now() };
        _pushMemtraceStatus();
        return { action: 'disabled' };
      }
      const preflight = await _preflightMemtraceDaemonBeforeSpawn({ source: 'auto-start' });
      if (preflight.action !== 'proceed') return { action: preflight.action, preflight };
      await _startMemtraceDaemon();
      return { action: 'started' };
    } catch (e) {
      orbitStartupLog(`[memtrace] config read error: ${e.message}`);
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: e.message || 'Memtrace unavailable', lastPollAt: Date.now() };
      _pushMemtraceStatus();
      return { action: 'failed', error: e };
    }
  })().finally(() => {
    _memtraceAutoStartPromise = null;
  });
  return _memtraceAutoStartPromise;
}

function _resetDeferredMemtraceAutoStart({ preserveEnabledAutoStartRequest = false } = {}) {
  if (_memtraceDeferredAutoStartTimer) {
    clearTimeout(_memtraceDeferredAutoStartTimer);
    _memtraceDeferredAutoStartTimer = null;
  }
  _memtraceAutoStartFired = false;
  _memtraceAutoStartPromise = null;
  if (!preserveEnabledAutoStartRequest) {
    _memtraceEnabledAutoStartRequestedAt = null;
  }
}

function _shouldBypassMemtraceIdleGate(idle, autoStartOptions = {}) {
  const crashRecovery = !idle && shouldBypassMemtraceIdleGateForCrashRecovery({
    recoveryRequestedAt: autoStartOptions.crashRecoveryRequestedAt,
    maxWaitMs: MEMTRACE_CRASH_RECOVERY_IDLE_BYPASS_AFTER_MS,
  });
  const enabledAutoStart = shouldBypassMemtraceIdleGateForEnabledAutoStart({
    idle,
    requestedAt: _memtraceEnabledAutoStartRequestedAt,
    crashRecoveryRequestedAt: autoStartOptions.crashRecoveryRequestedAt,
    maxWaitMs: MEMTRACE_ENABLED_IDLE_BYPASS_AFTER_MS,
  });
  return { crashRecovery, enabledAutoStart };
}

function _memtraceIdleGateRemainingMinutes() {
  const requestedAt = Number(_memtraceEnabledAutoStartRequestedAt);
  const elapsedMs = Number.isFinite(requestedAt) ? Math.max(0, Date.now() - requestedAt) : 0;
  return Math.max(0, Math.ceil((MEMTRACE_ENABLED_IDLE_BYPASS_AFTER_MS - elapsedMs) / 60_000));
}

function _setMemtraceWaitingForIdleStatus() {
  const remainingMinutes = _memtraceIdleGateRemainingMinutes();
  _memtraceStatus = {
    ..._memtraceStatus,
    state: 'waiting-for-idle',
    lastPollAt: Date.now(),
    lastError: `Starting in ≤${remainingMinutes} min, waiting for queue idle.`,
  };
  _pushMemtraceStatus();
  return remainingMinutes;
}

function _scheduleMemtraceAutoStartAfterDashboard(reason = 'dashboard-ready', autoStartOptions = {}) {
  if (_memtraceAutoStartFired || _memtraceDeferredAutoStartTimer) return;
  if (!autoStartOptions.crashRecoveryRequestedAt && _memtraceEnabledAutoStartRequestedAt === null) {
    _memtraceEnabledAutoStartRequestedAt = Date.now();
  }
  orbitStartupLog(`Memtrace auto-start: deferred until Orbit is idle after ${reason}`);
  _setMemtraceWaitingForIdleStatus();
  // Replaces the old five-attempt scheduler and its separate fallback timer.
  // This single referenced timer stays armed until disabled or a live owner exists.
  const scheduleRetry = (delayMs = _memtraceStartBackoff.retryDelayMs()) => {
    _memtraceDeferredAutoStartTimer = setTimeout(() => {
      void tryStartWhenIdle();
    }, delayMs);
  };
  async function tryStartWhenIdle() {
    _memtraceDeferredAutoStartTimer = null;
    if (!_dashboardReadyReceived) {
      scheduleRetry();
      return;
    }
    if (_memtraceStartBackoff.isPaused()) {
      // Memtrace reported its own back-off; relaunching inside it only repeats the failure.
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: _memtraceStartBackoff.panelMessage(), lastPollAt: Date.now() };
      _pushMemtraceStatus();
      orbitStartupLog(`Memtrace auto-start: paused by Memtrace for ${Math.ceil(_memtraceStartBackoff.remainingPauseMs() / 1000)}s more; not relaunching`);
      scheduleRetry(_memtraceStartBackoff.remainingPauseMs());
      return;
    }
    const enabled = await _readMemtraceEnabledState().catch(() => false);
    if (!enabled) {
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: null, lastPollAt: Date.now() };
      _pushMemtraceStatus();
      return;
    }
    if (!shouldScheduleMemtraceAutoStartRetry({
      enabled,
      stopInProgress: _memtraceExpectedStopInProgress,
      updateInFlight: _updateActionInFlight !== null,
    })) {
      orbitStartupLog('Memtrace auto-start: retry deferred while an update or explicit stop is in progress');
      scheduleRetry();
      return;
    }
    const idle = await _probeServerIdleForBackgroundWork();
    const { crashRecovery: bypassIdle, enabledAutoStart: bypassEnabledIdleGate } = _shouldBypassMemtraceIdleGate(idle, autoStartOptions);
    if (!idle && !bypassIdle && !bypassEnabledIdleGate) {
      const remainingMinutes = _setMemtraceWaitingForIdleStatus();
      orbitStartupLog(`Memtrace auto-start: waiting for queue idle; starting in ≤${remainingMinutes} min if it remains busy`);
      scheduleRetry();
      return;
    }
    if (bypassIdle) {
      orbitStartupLog(`Memtrace crash recovery: restarting despite Orbit still being busy after ${MEMTRACE_CRASH_RECOVERY_IDLE_BYPASS_AFTER_MS}ms idle-gate wait; port and identity preflight still applies`);
    }
    if (bypassEnabledIdleGate) {
      const waitedMs = Date.now() - _memtraceEnabledAutoStartRequestedAt;
      orbitStartupLog(`Memtrace auto-start: starting despite busy queue after ${waitedMs}ms idle-gate wait; port and identity preflight still applies`);
    }
    if (_memtraceStartBackoff.failureCount() > 0) void _reapOrphanedMemtraceProcesses();
    await _initializeMemtraceIntegrationAfterAuth();
    const preflight = await _preflightMemtraceDaemonBeforeSpawn({ source: 'idle-gated-retry' });
    if (preflight.action === 'attached' || preflight.action === 'started' || preflight.action === 'busy') return;
    if (preflight.action === 'defer' || preflight.action === 'blocked') {
      orbitStartupLog(`Memtrace auto-start: preflight ${preflight.action}; retry remains scheduled (${preflight.reason || 'unknown reason'})`);
      scheduleRetry();
      return;
    }
    _memtraceStatus = { ..._memtraceStatus, state: 'starting', lastPollAt: Date.now(), lastError: null };
    _pushMemtraceStatus();
    setImmediate(() => {
      orbitStartupLog(`Memtrace auto-start: background init starting after ${reason}`);
      _startMemtraceAutoStart().then((result) => {
        if (['attached', 'started', 'busy', 'disabled'].includes(result?.action)) return;
        _memtraceAutoStartFired = false;
        _memtraceAutoStartPromise = null;
        if (shouldScheduleMemtraceAutoStartRetry({
          enabled: result?.action !== 'disabled',
          stopInProgress: _memtraceExpectedStopInProgress,
          updateInFlight: _updateActionInFlight !== null,
        })) {
          orbitStartupLog(`Memtrace auto-start: ${result?.action || 'unknown'} start result; retry remains scheduled`);
          scheduleRetry();
        }
      }).catch((e) => {
        _memtraceAutoStartFired = false;
        _memtraceAutoStartPromise = null;
        orbitStartupLog(`[memtrace] start error: ${e.message}; retry remains scheduled`);
        scheduleRetry();
      });
    });
  }
  scheduleRetry(MEMTRACE_AUTO_START_IDLE_DELAY_MS);
}

async function _stopMemtraceDaemon() {
  _stopMemtracePolling();
  // Nothing Orbit attached to this daemon may outlive it.
  await memtraceChildGovernor.killAll('memtrace daemon stopping');
  if (!_memtraceDaemonState.ownedBySpawn || !_memtraceChild || !_memtraceChild.pid) {
    orbitStartupLog('[memtrace] shutdown skipped - attached daemon is not owned by Orbit');
    _memtraceDaemonState = { pid: null, ownedBySpawn: false, status: 'unknown' };
    _writeMemtraceSharedState({}, false);
    return;
  }
  const pid = _memtraceChild.pid;
  _memtraceExpectedStopInProgress = true;
  try {
    let killExitCode = null;
    let killError = null;
    try {
      if (process.platform === 'win32') {
        const { spawnSync } = require('../src/managed-child-process.cjs');
        const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
        killExitCode = result.status;
        killError = result.error || null;
      } else {
        process.kill(-pid, 'SIGKILL');
        killExitCode = 0;
      }
    } catch (err) {
      killError = err;
    }
    if (killError || (killExitCode !== 0 && killExitCode !== null)) {
      orbitStartupLog(`[memtrace] warning: daemon kill command failed pid=${pid} exit=${killExitCode ?? 'unknown'} error=${killError?.message || 'none'}`);
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await _sleepMs(50);
    }
    const health = await _probeMemtraceHealth(1000);
    if (isPidAlive(pid) || health.state === 'healthy') {
      orbitStartupLog(`[memtrace] error: daemon persisted after shutdown pid=${pid} portState=${health.state}`);
      _memtraceDaemonState = { pid, ownedBySpawn: true, status: health.state === 'healthy' ? 'healthy' : 'unknown' };
    } else {
      orbitStartupLog(`[memtrace] daemon reaped pid=${pid}`);
      _memtraceDaemonState = { pid: null, ownedBySpawn: false, status: 'dead' };
    }
    _writeMemtraceSharedState({}, true);
    _memtraceChild = null;
  } finally {
    _memtraceExpectedStopInProgress = false;
  }
}

async function _probeMemtraceWithRetry(attempts = 2) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await _probeMemtraceHealth(2000);
    if (last.state === 'healthy' || last.state === 'free' || last.state === 'occupied') return last;
    orbitStartupLog(`[memtrace] daemon busy/restarting during probe (${last.reason || last.state})`);
    await _sleep(500);
  }
  return last || { state: 'busy', reason: 'probe-not-run' };
}

async function _findMemtracePortOwnerPid() {
  const { findPortOwnerPid } = require('./async-process-inspection.cjs');
  return _withMainHeavyOpAsync('startup:memtrace-port-owner-inspection', () => findPortOwnerPid(MEMTRACE_PORT));
}

function _positiveMemtracePid(value) {
  const pid = Number(value);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function _resolveMemtraceIdentityOwnerPid(explicitOwnerPid = null, { timeoutMs = 1_500 } = {}) {
  // A daemon child Orbit already tracks is stronger, faster evidence than a
  // best-effort port scan. Still validate identity from the live health/roster
  // responses below; this only avoids making a slow CIM/netstat lookup a gate.
  const trackedPid = _positiveMemtracePid(explicitOwnerPid)
    || _positiveMemtracePid(_memtraceDaemonState?.pid)
    || _positiveMemtracePid(_memtraceChild?.pid);
  if (trackedPid && isPidAlive(trackedPid)) return { pid: trackedPid, source: 'tracked-daemon-child' };

  const now = Date.now();
  if (_memtracePortOwnerPidCache.pid && now - _memtracePortOwnerPidCache.checkedAt < 10_000) {
    return { pid: _memtracePortOwnerPidCache.pid, source: 'cached-port-scan' };
  }
  if (!_memtracePortOwnerPidCache.promise) {
    _memtracePortOwnerPidCache.promise = Promise.resolve(_findMemtracePortOwnerPid())
      .catch(() => null)
      .then(pid => {
        const resolved = _positiveMemtracePid(pid);
        _memtracePortOwnerPidCache = { pid: resolved, checkedAt: Date.now(), promise: null };
        return resolved;
      });
  }
  let timeout;
  const scan = _memtracePortOwnerPidCache.promise;
  const result = await Promise.race([
    scan,
    new Promise(resolve => {
      timeout = setTimeout(() => resolve(null), Math.max(1, Number(timeoutMs) || 1_500));
      timeout.unref?.();
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  return { pid: _positiveMemtracePid(result), source: result ? 'port-scan' : 'port-scan-timeout' };
}

async function _getProcessIdentity(pid) {
  const { getProcessIdentity } = require('./async-process-inspection.cjs');
  return _withMainHeavyOpAsync('startup:memtrace-process-identity', () => getProcessIdentity(pid));
}

async function _getCachedMemtraceWorkspaceProcessInfo(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return null;
  if (_memtraceWorkspaceProcessInfoCache.pid !== numericPid) {
    const entry = { pid: numericPid, resolved: false, processInfo: null, promise: null };
    entry.promise = Promise.resolve(_getProcessIdentity(numericPid))
      .catch(() => null)
      .then(processInfo => {
        entry.processInfo = processInfo || null;
        entry.resolved = true;
        entry.promise = null;
        return entry.processInfo;
      });
    _memtraceWorkspaceProcessInfoCache = entry;
  }
  if (_memtraceWorkspaceProcessInfoCache.resolved) return _memtraceWorkspaceProcessInfoCache.processInfo;
  return _memtraceWorkspaceProcessInfoCache.promise;
}

async function _getMemtraceProcessFacts(pid) {
  const { getProcessFamilyFacts } = require('./async-process-inspection.cjs');
  return _withMainHeavyOpAsync('startup:memtrace-process-facts', () => getProcessFamilyFacts(pid));
}

function _expectedMemtraceProcessDescriptor() {
  const spawnCommand = _resolveMemtraceSpawnCommand();
  return {
    ...spawnCommand,
    installDir: _getMemtraceLocalInstallDir(),
  };
}

async function _findMemtracePhantomPortSweepProcesses(expected, deadDaemonPids = []) {
  if (process.platform !== 'win32') return [];
  try {
    const { listWindowsProcesses } = require('./async-process-inspection.cjs');
    const processes = await _withMainHeavyOpAsync('startup:memtrace-phantom-process-sweep', () => listWindowsProcesses());
    const selectedPids = new Set(
      selectMemtracePhantomPortSweepPids(processes, _memtraceChild?.pid || null, expected, deadDaemonPids),
    );
    return processes
      .filter(p => selectedPids.has(Number(p?.pid ?? p?.ProcessId)))
      .map(p => ({
        pid: Number(p?.pid ?? p?.ProcessId),
        name: p?.name ?? p?.Name ?? '',
        executablePath: p?.executablePath ?? p?.ExecutablePath ?? '',
      }));
  } catch (err) {
    orbitStartupLog(`[memtrace] phantom port sweep enumeration failed: ${err?.message || err}`);
    return [];
  }
}

// Clears a stale "healthy pid=<dead>" record from the Memtrace shared state so the
// idle-gated-retry preflight cannot keep blocking auto-start on a daemon that already died.
function _invalidateStaleMemtraceSharedState(context = 'phantom-sweep') {
  try {
    const shared = _readMemtraceSharedState();
    const statePid = Number(shared?.pid);
    if (Number.isInteger(statePid) && statePid > 0 && !isPidAlive(statePid)) {
      orbitStartupLog(`[memtrace] ${context}: shared state claimed status=${shared?.status || 'unknown'} pid=${statePid} but that process is dead; clearing stale state`);
      _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'dead' }, false, { preserveExistingOwner: false });
      return true;
    }
    return false;
  } catch (err) {
    orbitStartupLog(`[memtrace] ${context}: shared-state invalidation failed: ${err?.message || err}`);
    return false;
  }
}

async function _tryCleanStaleMemtracePortOwner(ownerPid, probe) {
  const pid = Number(ownerPid);
  const conflictMessage = MEMTRACE_PORT_CONFLICT_MESSAGE;
  if (!Number.isInteger(pid) || pid <= 0) return { cleaned: false, message: conflictMessage };
  const identity = await _getProcessIdentity(pid);
  const expected = _expectedMemtraceProcessDescriptor();
  const ownerAlive = isPidAlive(pid);
  const ownerIsExpected = !!identity && isExpectedMemtraceProcess(identity, expected);
  const sharedState = _readMemtraceSharedState();
  let ownerEscalationState = _readMemtraceOwnerEscalationState();
  if (ownerAlive && !ownerIsExpected && Number(sharedState?.pid) === pid) {
    const facts = await _getMemtraceProcessFacts(pid);
    ownerEscalationState = appendMemtraceResourceObservation(ownerEscalationState, { pid, facts });
    _writeMemtraceOwnerEscalationState(ownerEscalationState);
  } else {
    _clearMemtraceOwnerEscalationState(pid);
    ownerEscalationState = null;
  }
  const recordedOwner = decideMemtraceRecordedOwnerAction({
    recordedOwnerPid: sharedState?.pid,
    portOwnerPid: pid,
    recordedOwnerAlive: ownerAlive,
    recordedOwnerIsExpected: ownerIsExpected,
    protectionStartedAt: sharedState?.seizeProtectionStartedAt || sharedState?.updatedAt,
    graceMs: MEMTRACE_SEIZE_PROBE_GRACE_MS,
    identityUnverifiedSince: ownerEscalationState?.firstObservedAt,
    resourceSamples: ownerEscalationState?.resourceSamples,
  });
  if (recordedOwner.action === 'adopt') {
    const livenessProbe = await _probeMemtraceLiveness(4000);
    const livenessState = classifyMemtraceLivenessState({ healthHealthy: false, repoProbeAlive: livenessProbe.alive === true });
    orbitStartupLog(`[memtrace] cleanup suppressed for pid=${pid}: pid alive, probes timing out — assuming indexing${recordedOwner.withinGrace ? ' (within 30-minute grace window)' : ''}`);
    return { cleaned: false, busy: true, tracked: (_memtraceChild?.pid || null) === pid, probe: livenessProbe, livenessState };
  }
  if (recordedOwner.action === 'blocked') {
    // Log only the first observation. Subsequent polls collect sustained evidence
    // without repeating the same pair of messages indefinitely.
    if (!ownerEscalationState?.blockedLoggedAt) {
      orbitStartupLog(`[memtrace] cleanup blocked for pid=${pid}: recorded owner identity could not be verified; bounded observation started`);
      ownerEscalationState.blockedLoggedAt = new Date().toISOString();
      _writeMemtraceOwnerEscalationState(ownerEscalationState);
    }
    return { cleaned: false, message: conflictMessage };
  }
  if (recordedOwner.action === 'escalate') {
    const escalation = {
      ...ownerEscalationState,
      escalatedAt: ownerEscalationState?.escalatedAt || new Date().toISOString(),
      unverifiedForMs: recordedOwner.unverifiedForMs,
      resourceEvidence: recordedOwner.resourceEvidence,
      backoffUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };
    _writeMemtraceOwnerEscalationState(escalation);
    if (!ownerEscalationState?.escalatedAt) {
      orbitStartupLog(`[memtrace] escalated unverifiable recorded owner pid=${pid} after ${recordedOwner.unverifiedForMs}ms; startup retries backed off for 24h`);
    }
    return { cleaned: false, escalated: true, backoff: true, message: conflictMessage, escalation };
  }
  if (!identity) {
    const bind = await _verifyMemtracePortBindable();
    if (bind.available) {
      const message = `Memtrace port ${MEMTRACE_PORT} reported a stale network entry, but Orbit confirmed the port is bindable.`;
      orbitStartupLog(`[memtrace] ${message}`);
      return { cleaned: true, phantom: true, message };
    }
    orbitStartupLog(`[memtrace] port ${MEMTRACE_PORT} owner pid=${pid} has no running process and bind still failed (${bind.reason})`);
    // The dead owner pid (and any stale shared-state pid) parent the orphaned conhost.exe hosts
    // that inherited the port handle, so pass them as dead-daemon parents for conhost selection.
    const sharedStatePid = Number(_readMemtraceSharedState()?.pid);
    const deadDaemonPids = [...new Set([pid, sharedStatePid].filter(p => Number.isInteger(p) && p > 0))];
    const sweepProcesses = await _findMemtracePhantomPortSweepProcesses(expected, deadDaemonPids);
    orbitStartupLog(`[memtrace] phantom port sweep candidates: ${sweepProcesses.length
      ? sweepProcesses.map(p => `${p.pid} (${p.name || 'unknown'} @ ${p.executablePath || 'unknown'})`).join('; ')
      : 'none'}`);
    for (const sweep of sweepProcesses) {
      const sweepPid = sweep.pid;
      let killError = null;
      try {
        killPid(sweepPid);
      } catch (err) {
        killError = err;
      }
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && isPidAlive(sweepPid)) {
        await _sleepMs(100);
      }
      const alive = isPidAlive(sweepPid);
      orbitStartupLog(`[memtrace] phantom port sweep kill pid=${sweepPid} (${sweep.name || 'unknown'}) result=${alive ? 'still-alive' : 'closed'}${killError ? ` error=${killError.message || killError}` : ''}`);
    }
    // Even if the port was already the only leftover, drop any "healthy pid=<dead>" record so
    // the idle-gated-retry preflight does not keep blocking the next auto-start.
    _invalidateStaleMemtraceSharedState('phantom-sweep');
    if (sweepProcesses.length) {
      const postSweepBind = await _verifyMemtracePortBindable();
      orbitStartupLog(`[memtrace] phantom port sweep bind result: available=${postSweepBind.available} reason=${postSweepBind.reason}`);
      if (postSweepBind.available) {
        const message = `Orbit found leftover Memtrace helper processes holding port ${MEMTRACE_PORT} and closed them.`;
        return { cleaned: true, phantom: true, message };
      }
    } else {
      orbitStartupLog('[memtrace] phantom port sweep bind result: skipped (no qualifying processes)');
    }
    return { cleaned: false, phantom: true, message: MEMTRACE_PHANTOM_PORT_MESSAGE };
  }
  const trackedPid = _memtraceChild?.pid || null;
  const trackedPidAlive = Number(trackedPid) === pid && isPidAlive(pid);
  const livenessProbe = await _probeMemtraceLiveness(4000);
  const livenessState = classifyMemtraceLivenessState({
    healthHealthy: false,
    repoProbeAlive: livenessProbe.alive === true,
  });
  if (ownerAlive && ownerIsExpected) {
    orbitStartupLog(`[memtrace] cleanup suppressed for pid=${pid}: adoptable-pending live Memtrace family daemon`);
    _logMemtraceDaemonEvent(`adoptable-pending pid=${pid} (${livenessState})`);
    return { cleaned: false, busy: true, tracked: trackedPidAlive, probe: livenessProbe, livenessState };
  }
  if (trackedPidAlive || livenessState === 'warming') {
    orbitStartupLog(`[memtrace] cleanup suppressed for pid=${pid}: ${trackedPidAlive ? 'tracked pid alive' : '/api/repos reachable — assuming indexing'}`);
    return { cleaned: false, started: trackedPidAlive, busy: true, tracked: trackedPidAlive, probe: livenessProbe, livenessState };
  }
  const rechecked = await _getProcessIdentity(pid);
  const decision = evaluateMemtracePortOwnerCleanup({
    ownerPid: pid,
    trackedPid,
    processInfo: identity,
    recheckedProcessInfo: rechecked,
    healthState: livenessState === 'query-ready' ? 'healthy' : 'busy',
    expected,
  });
  if (decision.action === 'attach') {
    return { cleaned: false, attach: true };
  }
  if (decision.reason === 'tracked-orbit-child') return { cleaned: false, started: true, busy: true, tracked: true, probe: livenessProbe, livenessState };
  if (decision.action !== 'cleanup') {
    return { cleaned: false, message: conflictMessage };
  }
  orbitStartupLog(`Memtrace: found dead/unreachable Memtrace process on port ${MEMTRACE_PORT}; closing pid=${pid}`);
  await _killMemtraceDaemonAndSidecars(pid, 'stale-port-cleanup');
  if (isPidAlive(pid)) {
    return { cleaned: false, message: 'Orbit found an old Memtrace process using port 3030 but could not close it. Close it manually, then try again.' };
  }
  const message = 'Found an old Memtrace process using port 3030. Orbit closed it and restarted Memtrace.';
  orbitStartupLog(`Memtrace: ${message}`);
  _logMemtraceDaemonEvent(message);
  return { cleaned: true, message };
}

function _runMemtraceStartupPortCleanupOnce() {
  if (_memtraceStartupPortCleanupPromise) return _memtraceStartupPortCleanupPromise;
  _memtraceStartupPortCleanupPromise = (async () => {
    try {
      orbitStartupLog(`[memtrace] startup port ${MEMTRACE_PORT} cleanup preflight running`);
      const ownerPid = await _findMemtracePortOwnerPid();
      if (!ownerPid) {
        const bind = await _verifyMemtracePortBindable();
        if (bind.available) {
          orbitStartupLog('[memtrace] startup port cleanup preflight skipped: port is bindable');
          return;
        }
        orbitStartupLog(`[memtrace] startup port cleanup preflight found no owner pid (${bind.reason})`);
        return;
      }
      const cleanup = await _tryCleanStaleMemtracePortOwner(ownerPid);
      if (cleanup.attach) {
        orbitStartupLog('[memtrace] startup port cleanup preflight found a healthy daemon');
        return;
      }
      if (cleanup.cleaned) {
        orbitStartupLog(`[memtrace] startup port cleanup preflight completed: ${cleanup.message}`);
        return;
      }
      if (cleanup.phantom) {
        orbitStartupLog(`[memtrace] warning: ${cleanup.message}`);
        _logMemtraceDaemonEvent(cleanup.message);
        _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: cleanup.message, lastPollAt: Date.now() };
        _pushMemtraceStatus();
      } else {
        orbitStartupLog('[memtrace] startup port cleanup preflight left non-Memtrace owner untouched');
      }
    } catch (err) {
      orbitStartupLog(`[memtrace] startup port cleanup preflight failed: ${err?.message || err}`);
    }
  })();
  return _memtraceStartupPortCleanupPromise;
}

function _setMemtraceDaemonState(next, isOwner = false, options = {}) {
  _memtraceDaemonState = { ..._memtraceDaemonState, ...next };
  // A changed owner PID means every attached client belongs to a dead
  // generation; the governor force-kills them rather than leaving them behind.
  memtraceChildGovernor.setGeneration(_memtraceDaemonState.pid ?? null, 'memtrace daemon generation changed');
  _writeMemtraceSharedState({}, isOwner, options);
}

function _clearMemtraceChildListeners(child = _memtraceChild) {
  if (!child) return;
  try { child.stdout?.removeAllListeners('data'); } catch { /* ignore */ }
  try { child.stderr?.removeAllListeners('data'); } catch { /* ignore */ }
  try { child.removeAllListeners('exit'); } catch { /* ignore */ }
  try { child.removeAllListeners('error'); } catch { /* ignore */ }
  try { child.removeAllListeners('close'); } catch { /* ignore */ }
}

function _killMemtraceChild(child = _memtraceChild) {
  if (!child || !child.pid) return;
  try { child.kill(); } catch { /* ignore */ }
  try {
    if (process.platform === 'win32') {
      const { spawnSync } = require('../src/managed-child-process.cjs');
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

function _cleanupMemtraceStartupLockArtifacts() {
  const daemonPidPath = join(projectRoot, '.memdb', 'daemon.pid');
  try {
    if (process.platform === 'win32') {
      const { spawnSync } = require('../src/managed-child-process.cjs');
      const _atomicSleep = (ms) => {
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
      };
      const _isProcessAlive = (imageName) => {
        try {
          const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/NH', '/FO', 'CSV'], {
            stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 2000,
          });
          return (r.stdout || '').toString().toLowerCase().includes(imageName.toLowerCase().replace('.exe', ''));
        } catch { return false; }
      };
      const _killAll = () => {
        for (const imageName of ['memtrace.exe', 'memcore-server.exe']) {
          try {
            spawnSync('taskkill', ['/F', '/IM', imageName, '/T'], {
              stdio: 'ignore', windowsHide: true, timeout: 3000,
            });
          } catch { /* ignore */ }
        }
      };
      // Initial kill pass
      _killAll();
      // Loop-kill until BOTH memtrace and memcore-server are confirmed gone.
      // daemon.pid is locked by memtrace.exe (not memcore-server), so we must
      // verify memtrace is actually dead before attempting the pid-file delete.
      // taskkill reports success before the process exits and a live memtrace may
      // respawn memcore-server — polling catches both cases. Max 8 seconds total.
      const pollDeadline = Date.now() + 8000;
      while (Date.now() < pollDeadline) {
        _atomicSleep(Math.min(300, pollDeadline - Date.now()));
        if (!_isProcessAlive('memtrace.exe') && !_isProcessAlive('memcore-server.exe')) break;
        _killAll();
      }
      // Extra settle time: Windows releases file handles asynchronously after
      // TerminateProcess completes. Even after tasklist shows the process gone,
      // the byte-range lock on daemon.pid may still be held briefly in the kernel.
      _atomicSleep(500);
    } else {
      try {
        const { spawnSync } = require('../src/managed-child-process.cjs');
        spawnSync('pkill', ['-f', 'memtrace'], { stdio: 'ignore', timeout: 3000 });
      } catch { /* ignore */ }
      try {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, deadline - Date.now())); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  // Retry-delete daemon.pid: even after the process exits, Windows may keep the
  // file handle open briefly while flushing kernel state. Spin until it deletes
  // or 3 seconds pass.
  if (process.platform === 'win32') {
    const { spawnSync } = require('../src/managed-child-process.cjs');
    const _atomicSleepDel = (ms) => {
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
    };
    const deleteDeadline = Date.now() + 3000;
    while (Date.now() < deleteDeadline) {
      try {
        if (!existsSync(daemonPidPath)) break;
        unlinkSync(daemonPidPath);
        break;
      } catch {
        _atomicSleepDel(200);
      }
    }
  } else {
    try {
      if (existsSync(daemonPidPath)) unlinkSync(daemonPidPath);
    } catch { /* ignore */ }
  }
}

async function _startMemtraceDaemonLocked({ explicitRepair = false } = {}) {
  if (_memtraceChild && !_memtraceChild.killed) {
    _setMemtraceDaemonState({ pid: _memtraceChild.pid || null, ownedBySpawn: true, status: 'healthy' }, true);
    return;
  }

  const detectedInstall = await _detectMemtraceInstall();
  if (!detectedInstall.installed) {
    const seeded = _seedMemtraceInstallFromBundledPackage();
    if (seeded.ok && (await _detectMemtraceInstall()).installed) {
      return _startMemtraceDaemonLocked({ explicitRepair });
    }
    const message = _memtraceInstallPromise ? 'Memtrace is still installing in the background.' : 'Memtrace is not installed yet.';
    orbitStartupLog(`[memtrace] daemon start skipped: ${message}`);
    _logMemtraceDaemonEvent(message);
    _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: message, lastPollAt: Date.now() };
    _pushMemtraceStatus();
    return;
  }

  await _syncMemtraceAgentMcpConfig('daemon-start');

  let preflight = await _preflightMemtraceDaemonBeforeSpawn({ source: 'locked-start-preflight', explicitRepair });
  if (preflight.action !== 'proceed') return;

  orbitStartupLog(`Memtrace: probing port ${MEMTRACE_PORT}...`);
  let probe = await _probeMemtraceWithRetry(2);
  if (probe.state === 'healthy') {
    const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-race', healthProbe: probe });
    if (!attached.attached) return;
    return;
  }
  if (probe.state === 'occupied') {
    orbitStartupLog(`Memtrace: port ${MEMTRACE_PORT} occupied — probing health before giving up...`);
    const recheck = await _probeMemtraceHealth(3000);
    if (recheck.state === 'healthy') {
      const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-occupied-race', healthProbe: recheck });
      if (!attached.attached) return;
      return;
    }
    const ownerPid = await _findMemtracePortOwnerPid();
    const cleanup = await _tryCleanStaleMemtracePortOwner(ownerPid, recheck);
    if (cleanup.attach) {
      const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-cleanup-attach', ownerPid, healthProbe: recheck });
      if (!attached.attached) return;
      return;
    }
    if (cleanup.started || cleanup.busy) {
      _adoptMemtraceStartupInProgress({
        source: 'locked-start-occupied-port',
        ownerPid,
        tracked: cleanup.tracked === true,
        livenessState: cleanup.livenessState,
      });
      return;
    }
    if (cleanup.cleaned) {
      probe = await _probeMemtraceWithRetry(2);
      if (probe.state === 'healthy') {
        const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-post-cleanup', healthProbe: probe });
        if (!attached.attached) return;
        return;
      }
    } else {
      orbitStartupLog(`Memtrace: port ${MEMTRACE_PORT} occupied by another process — cannot start`);
      orbitStartupLog(`[memtrace] warning: ${cleanup.message}`);
      _logMemtraceDaemonEvent(cleanup.message);
      _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'unknown' }, false);
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: cleanup.message, lastPollAt: Date.now() };
      _pushMemtraceStatus();
      return;
    }
  }

  const locked = await _acquireMemtraceSpawnLock();
  if (!locked) {
    orbitStartupLog('[memtrace] warning: daemon spawn lock busy; re-probing instead of spawning');
    probe = await _probeMemtraceWithRetry(3);
    if (probe.state === 'healthy') {
      _memtraceLastHealthyAt = Date.now();
      _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'healthy' }, false);
      _startMemtracePolling();
      return;
    }
    _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'unknown' }, false);
    return;
  }

  try {
    preflight = await _preflightMemtraceDaemonBeforeSpawn({ source: 'locked-start-after-lock', respectSpawnLock: false, explicitRepair });
    if (preflight.action !== 'proceed') return;

    orbitStartupLog(`Memtrace: probing port ${MEMTRACE_PORT}...`);
    probe = await _probeMemtraceWithRetry(2);
    if (probe.state === 'healthy') {
      const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-lock-race', healthProbe: probe });
      if (!attached.attached) return;
      return;
    }
    const portCheck = await _classifyMemtracePortAfterProbe(probe);
    const ownerPid = portCheck.ownerPid;
    if (portCheck.availability.state !== 'free') {
      const cleanup = await _tryCleanStaleMemtracePortOwner(ownerPid, probe);
      if (cleanup.attach) {
        const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-lock-cleanup-attach', ownerPid, healthProbe: probe });
        if (!attached.attached) return;
        return;
      }
      if (cleanup.started || cleanup.busy) {
        _adoptMemtraceStartupInProgress({
          source: 'locked-start-after-lock',
          ownerPid,
          tracked: cleanup.tracked === true,
          livenessState: cleanup.livenessState,
        });
        return;
      }
      if (cleanup.cleaned) {
        probe = await _probeMemtraceWithRetry(2);
      }
      const postCleanupPortCheck = await _classifyMemtracePortAfterProbe(probe);
      if (postCleanupPortCheck.availability.state === 'healthy') {
        const attached = await _attachLiveMemtraceDaemonIfWorkspaceMatches({ source: 'locked-start-lock-post-cleanup', ownerPid: postCleanupPortCheck.ownerPid, healthProbe: probe });
        if (!attached.attached) return;
        return;
      }
      if (postCleanupPortCheck.availability.state !== 'free') {
        orbitStartupLog(`Memtrace: port conflict — ${cleanup.message}`);
        orbitStartupLog(`[memtrace] warning: ${cleanup.message}`);
        _logMemtraceDaemonEvent(cleanup.message);
        _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'unknown' }, false);
        _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: cleanup.message, lastPollAt: Date.now() };
        _pushMemtraceStatus();
        throw new Error(cleanup.message);
      }
    }

    orbitStartupLog('Memtrace: port free — spawning daemon');
    _cleanupMemtraceStartupLockArtifacts();
    const { spawn } = await import('../src/managed-child-process.js');
    const userHome = process.env.USERPROFILE || process.env.HOME || homedir();
    const cwd = app.isPackaged ? userHome : projectRoot;

    const { loadConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    const railMode = cfg?.settings?.memtraceRailMode || 'nudge';
    _logMemtraceDaemonEvent(`spawning daemon with configured rail mode=${railMode}`);
    const memtraceEnv = await _buildMemtraceSpawnEnv();
    if (memtraceEnv?.[MEMTRACE_SPAWN_ENV_RETRY_FAILED]) {
      orbitStartupLog('[memtrace] spawn-env unavailable; continuing with local fallback environment');
    }

    let spawnFailed = false;
    let spawnFailureMessage = '';
    let notifySpawnExit = null;
    const spawnExitPromise = new Promise((resolve) => { notifySpawnExit = resolve; });
    const workspaceConfig = await _getMemtraceWorkspaceArgs();
    _clearMemtraceChildListeners();
    _memtraceChild = null;
    _resetMemtraceDaemonLogBuffer();
    try {
      const memtraceSpawn = _resolveMemtraceSpawnCommand();
      const launch = buildMemtraceResourceManagedLaunch(
        memtraceSpawn.command,
        [...memtraceSpawn.args, ...workspaceConfig.args],
        { env: memtraceEnv },
      );
      _memtraceChild = spawn(launch.command, launch.args, {
        cwd: workspaceConfig.cwd || cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: memtraceEnv,
        detached: process.platform !== 'win32',
        ...(process.platform === 'win32' && { windowsHide: true }),
      });
    } catch (err) {
      const message = 'Memtrace could not start. Check the server log.';
      orbitStartupLog(`Memtrace: spawn failed — ${err.message}`);
      orbitStartupLog(`[memtrace] warning: ${message}`);
      _logMemtraceDaemonEvent(message);
      console.warn('[memtrace] warning:', message);
      _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'dead' }, false);
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: message, lastPollAt: Date.now() };
      _pushMemtraceStatus();
      _clearMemtraceChildListeners();
      _memtraceChild = null;
      throw new Error(message);
    }

    _setMemtraceDaemonState({
      pid: _memtraceChild.pid || null,
      ownedBySpawn: true,
      status: 'unknown',
      seizeProtectionStartedAt: new Date().toISOString(),
      workspaceMode: workspaceConfig.workspaceMode,
      workspacePath: workspaceConfig.workspacePath,
      cwd: workspaceConfig.cwd || cwd,
    }, true);
    // #7223 task 4 — re-assert Orbit-owned settings on every fresh daemon
    // start (non-blocking: startup never waits on a CLI round trip).
    void _memtraceReassertOwnedSettingsOnStart();
    _memtraceChild.stdout?.on('data', (d) => {
      _appendMemtraceDaemonOutput('stdout', d);
      orbitStartupLog(`[memtrace] ${d.toString().trim()}`);
    });
    _memtraceChild.stderr?.on('data', (d) => {
      _appendMemtraceDaemonOutput('stderr', d);
      orbitStartupLog(`[memtrace] ERR ${d.toString().trim()}`);
    });
    _memtraceChild.once('exit', (code, signal) => {
      const message = `Memtrace daemon exited (code=${code ?? 'null'}, signal=${signal || 'null'})`;
      orbitStartupLog(`[memtrace] ${message}`);
      _logMemtraceDaemonEvent(message);
      const wasHealthy = _memtraceLastHealthyAt && Date.now() - _memtraceLastHealthyAt < 30_000;
      const failure = wasHealthy ? null : classifyMemtraceImmediateExitFailure({
        code,
        signal,
        output: _memtraceDaemonLogBuffer.join('\n'),
      });
      const wasRunningSuccessfully = wasHealthy
        || _memtraceDaemonState.status === 'healthy'
        || _memtraceStatus.state === 'healthy'
        || _memtraceStatus.state === 'indexed'
        || _memtraceStatus.state === 'indexing';
      const shouldScheduleCrashRecovery = !failure
        && !_memtraceExpectedStopInProgress
        && !app.isQuiting
        && (code !== 0 || !!signal)
        && wasRunningSuccessfully;
      if (!wasHealthy && !_memtraceExpectedStopInProgress && (code !== 0 || signal)) {
        const outcome = _memtraceStartBackoff.recordFailure(_memtraceDaemonLogBuffer.join('\n'));
        if (outcome.pauseSeconds) {
          orbitStartupLog(`[memtrace] Memtrace reported its own start pause of ${outcome.pauseSeconds}s; next attempt in ${Math.ceil(outcome.delayMs / 1000)}s`);
        }
      }
      if (failure) {
        spawnFailed = true;
        spawnFailureMessage = _memtraceStartBackoff.isPaused() ? _memtraceStartBackoff.panelMessage() : failure.message;
        orbitStartupLog(`[memtrace] warning: ${spawnFailureMessage}`);
        _logMemtraceDaemonEvent(spawnFailureMessage);
        _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: spawnFailureMessage, lastPollAt: Date.now() };
        _pushMemtraceStatus();
        if (failure.kind === 'license-invalid') void _fallbackImportedMemtraceLicenseToOem();
      }
      notifySpawnExit?.(failure || { kind: 'exit', message });
      const exitedChild = _memtraceChild;
      _clearMemtraceChildListeners(exitedChild);
      _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'dead' }, true);
      _memtraceChild = null;
      if (!failure && (wasHealthy || _memtraceStatus.state !== 'offline')) {
        _stopMemtracePolling();
        _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: 'Unexpected exit', lastPollAt: Date.now() };
        _pushMemtraceStatus();
      }
      if (shouldScheduleCrashRecovery) {
        orbitStartupLog('[memtrace] runtime exit detected; scheduling crash recovery through idle-gated auto-start');
        _resetDeferredMemtraceAutoStart();
        _scheduleMemtraceAutoStartAfterDashboard('runtime crash recovery', {
          crashRecoveryRequestedAt: Date.now(),
          crashRecoveryReason: message,
        });
      }
    });
    _memtraceChild.once('error', (err) => {
      spawnFailed = true;
      const message = 'Memtrace could not start. Check the server log.';
      spawnFailureMessage = message;
      orbitStartupLog(`Memtrace: spawn failed — ${err.message}`);
      orbitStartupLog(`[memtrace] warning: ${message}`);
      _logMemtraceDaemonEvent(message);
      console.warn('[memtrace] warning:', message);
      const failedChild = _memtraceChild;
      _clearMemtraceChildListeners(failedChild);
      _killMemtraceChild(failedChild);
      _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'dead' }, true);
      _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: message, lastPollAt: Date.now() };
      _pushMemtraceStatus();
      _memtraceChild = null;
      notifySpawnExit?.({ kind: 'error', message });
    });

    orbitStartupLog(`[memtrace] started owner daemon (pid=${_memtraceChild.pid})`);
    orbitStartupLog(`Memtrace: spawn succeeded — pid=${_memtraceChild.pid || 'unknown'}`);
    console.log('[memtrace] auto-started daemon');

    orbitStartupLog(`Memtrace: probing port ${MEMTRACE_PORT}...`);
    const startupT0 = Date.now();
    const hardDeadline = startupT0 + MEMTRACE_START_HARD_TIMEOUT_MS;
    let startupFacts = await _getMemtraceProcessFacts(_memtraceChild.pid);
    let startupLastActiveAt = startupT0;
    let warnedAt90 = false;
    const warnTimer = setTimeout(() => {
      if (warnedAt90 || spawnFailed) return;
      warnedAt90 = true;
      orbitStartupLog('Memtrace: still connecting — cold-start hydration may take up to 2 minutes on first open');
      console.warn('[memtrace] still connecting — cold-start hydration may take up to 2 minutes on first open');
    }, MEMTRACE_START_WARN_AT_MS);
    warnTimer.unref?.();

    try {
      if (spawnFailed) throw new Error(spawnFailureMessage || _memtraceStatus.lastError || 'Memtrace could not start.');
      let startupProbe = await Promise.race([
        _probeMemtraceHealth(MEMTRACE_START_FIRST_PROBE_TIMEOUT_MS),
        spawnExitPromise.then(() => ({ state: 'spawn-exited' })),
      ]);
      if (spawnFailed) throw new Error(spawnFailureMessage || _memtraceStatus.lastError || 'Memtrace could not start.');
      if (startupProbe.state === 'healthy') {
        orbitStartupLog('Memtrace: healthy daemon found — attaching');
        orbitStartupLog('[memtrace] daemon healthy');
        console.log('[memtrace] daemon healthy');
        _memtraceLastHealthyAt = Date.now();
        _setMemtraceDaemonState({
          pid: _memtraceChild.pid || null,
          ownedBySpawn: true,
          status: 'healthy',
          workspaceMode: workspaceConfig.workspaceMode,
          workspacePath: workspaceConfig.workspacePath,
          cwd: workspaceConfig.cwd || cwd,
        }, true);
        _startMemtracePolling();
        return;
      }
      let warnedOccupied = false;
      if (startupProbe.state === 'occupied') {
        orbitStartupLog('[memtrace] warning: non-Memtrace service appeared on port during startup');
        warnedOccupied = true;
      }
      while (true) {
        if (spawnFailed) throw new Error(spawnFailureMessage || _memtraceStatus.lastError || 'Memtrace could not start.');
        await Promise.race([
          _sleep(MEMTRACE_START_POLL_INTERVAL_MS),
          spawnExitPromise,
        ]);
        if (spawnFailed) throw new Error(spawnFailureMessage || _memtraceStatus.lastError || 'Memtrace could not start.');
        const nextFacts = await _getMemtraceProcessFacts(_memtraceChild?.pid);
        const recovery = evaluateMemtraceRecoveryBudget({
          startedAt: startupT0,
          lastActiveAt: startupLastActiveAt,
          now: Date.now(),
          pidAlive: !!_memtraceChild?.pid && isPidAlive(_memtraceChild.pid),
          previousFacts: startupFacts,
          facts: nextFacts,
          maxMs: hardDeadline - startupT0,
        });
        startupFacts = nextFacts || startupFacts;
        startupLastActiveAt = recovery.lastActiveAt;
        if (recovery.state === 'failed') {
          _memtraceStartupFailureDetail = recovery;
          break;
        }
        const recoveringMinutes = Math.floor(recovery.elapsed / 60_000);
        _setMemtraceDaemonState({ status: 'recovering', recoveryStartedAt: startupT0, recoveryLastActiveAt: startupLastActiveAt }, true);
        _memtraceStatus = { ..._memtraceStatus, state: 'recovering', lastError: null, lastPollAt: Date.now() };
        _pushMemtraceStatus();
        if (recovery.active || recoveringMinutes % 5 === 0) _logMemtraceDaemonEvent(`recovering (${recoveringMinutes}m): ${recovery.reason}`);
        startupProbe = await Promise.race([
          _probeMemtraceHealth(MEMTRACE_START_POLL_INTERVAL_MS),
          spawnExitPromise.then(() => ({ state: 'spawn-exited' })),
        ]);
        if (spawnFailed) throw new Error(spawnFailureMessage || _memtraceStatus.lastError || 'Memtrace could not start.');
        if (startupProbe.state === 'healthy') {
          orbitStartupLog('Memtrace: healthy daemon found \u2014 attaching');
          orbitStartupLog('[memtrace] daemon healthy');
          console.log('[memtrace] daemon healthy');
          _memtraceLastHealthyAt = Date.now();
          _setMemtraceDaemonState({
            pid: _memtraceChild.pid || null,
            ownedBySpawn: true,
            status: 'healthy',
            workspaceMode: workspaceConfig.workspaceMode,
            workspacePath: workspaceConfig.workspacePath,
            cwd: workspaceConfig.cwd || cwd,
          }, true);
          _startMemtracePolling();
          return;
        }
        if (startupProbe.state === 'occupied' && !warnedOccupied) {
          orbitStartupLog('[memtrace] warning: non-Memtrace service appeared on port during startup');
          warnedOccupied = true;
        }
      }
    } finally {
      clearTimeout(warnTimer);
    }

    // Name the actual reason. This used to print a fixed "budget exhausted or
    // inactive for 10 minutes" line for all three failure modes, including
    // 'pid-dead' 100 seconds into a 90-minute budget, which made the loop of
    // kill → dirtier shutdown → longer recovery impossible to read from the log.
    const failure = _memtraceStartupFailureDetail || { reason: 'unknown' };
    const failureDetail = `reason=${failure.reason}`
      + (Number.isFinite(failure.elapsed) ? ` elapsed=${Math.round(failure.elapsed / 1000)}s` : '')
      + (Number.isFinite(failure.inactiveFor) ? ` inactiveFor=${Math.round(failure.inactiveFor / 1000)}s` : '');
    orbitStartupLog(`[memtrace] warning: terminating startup child (${failureDetail})`);
    console.warn(`[memtrace] warning: terminating startup child (${failureDetail})`);
    _logMemtraceDaemonEvent(`Memtrace recovery failed (${failureDetail}).`);
    const timedOutChild = _memtraceChild;
    _memtraceStartBackoff.recordFailure('');
    _clearMemtraceChildListeners(timedOutChild);
    _killMemtraceChild(timedOutChild);
    _memtraceChild = null;
    _setMemtraceDaemonState({ pid: null, ownedBySpawn: false, status: 'dead' }, true);
    _memtraceStatus = { ..._memtraceStatus, state: 'offline', lastError: 'Memtrace recovery did not become active or healthy.', lastPollAt: Date.now() };
    _pushMemtraceStatus();
    throw new Error('Memtrace recovery did not become active or healthy.');
  } finally {
    _releaseMemtraceSpawnLock();
  }
}

// ── Memtrace status polling ───────────────────────────────────

function _pushMemtraceStatus() {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('memtrace:statusChanged', { ..._memtraceStatus, licenseSource: _readMemtraceLicenseSource() });
  } catch { /* ignore */ }
}

_memtraceLifecycle = {
  pushStatus: _pushMemtraceStatus,
  startDaemon: _startMemtraceDaemon,
  stopDaemon: _stopMemtraceDaemon,
};

function _startMemtracePolling() {
  _memtraceStartBackoff.recordSuccess();
  _memtracePollingActive = true;
  clearTimeout(_memtraceStatusTimer);
  _memtraceStatusTimer = setTimeout(_pollMemtraceStatus, 2000);
}

function _stopMemtracePolling() {
  _memtracePollingActive = false;
  clearTimeout(_memtraceStatusTimer);
  _memtraceStatusTimer = null;
  const prevState = _memtraceStatus.state;
  const spawnEnvSnapshot = _memtraceSpawnEnvBreaker.snapshot();
  _memtraceStatus = { state: 'offline', nodeCount: 0, edgeCount: 0, lastIndexedAt: null, activeProject: null, lastPollAt: Date.now() };
  _applyMemtraceSpawnEnvDegradedState(spawnEnvSnapshot);
  if (prevState !== 'offline') _pushMemtraceStatus();
}

function _readMemtraceReposStatus(timeoutMs = 2000) {
  return new Promise((resolveRequest) => {
    const http = require('node:http');
    let settled = false;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch { /* ignore */ }
      resolveRequest(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
    timer.unref?.();
    req = http.get(`http://${MEMTRACE_HOST}:${MEMTRACE_PORT}/api/repos`, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) {
          finish({ ok: false, reason: 'response-too-large', statusCode: res.statusCode || null });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          finish({ ok: false, reason: `http-${res.statusCode || 'unknown'}`, statusCode: res.statusCode || null });
          return;
        }
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const repos = Array.isArray(payload) ? payload : (Array.isArray(payload?.repos) ? payload.repos : (Array.isArray(payload?.repositories) ? payload.repositories : []));
          finish({ ok: true, statusCode: 200, payload, repos, status: summarizeMemtraceRepos(payload, { projectRoot, previous: _memtraceStatus }) });
        } catch {
          finish({ ok: false, reason: 'invalid-json', statusCode: 200 });
        }
      });
    });
    req.once('error', err => finish({ ok: false, reason: err?.code || err?.message || 'request-error' }));
  });
}

async function _readMemtraceJson(pathname, timeoutMs = 2_000) {
  try {
    const response = await fetch(`http://${MEMTRACE_HOST}:${MEMTRACE_PORT}${pathname}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  }
}

function _memtracePayloadList(payload, fields = []) {
  if (Array.isArray(payload)) return payload;
  for (const field of fields) {
    if (Array.isArray(payload?.[field])) return payload[field];
  }
  return [];
}

async function _readMemtraceFreshnessJobs() {
  const now = Date.now();
  if (_memtraceFreshnessJobsProbe.promise) return _memtraceFreshnessJobsProbe.promise;
  if (now - _memtraceFreshnessJobsProbe.at < 2_000) return _memtraceFreshnessJobsProbe.jobs;
  _memtraceFreshnessJobsProbe.promise = _readMemtraceJson('/api/jobs', 2_000)
    .then(payload => _memtracePayloadList(payload, ['jobs', 'items']))
    .catch(() => [])
    .then(jobs => {
      _memtraceFreshnessJobsProbe = { at: Date.now(), promise: null, jobs };
      return jobs;
    });
  return _memtraceFreshnessJobsProbe.promise;
}

async function _readMemtraceFreshnessFallbackEvidence(repo) {
  const repoId = repo?.repo_id || repo?.repoId || repo?.id || repo?.name || null;
  if (!repoId) return { jobs: [], episodes: [] };
  const encodedRepoId = encodeURIComponent(String(repoId));
  const hasGraphHead = !!(repo?.graph_head_sha || repo?.graphHeadSha);
  const [jobs, episodesPayload] = await Promise.all([
    _readMemtraceFreshnessJobs(),
    hasGraphHead ? Promise.resolve([]) : _readMemtraceJson(`/api/episodes?repo_id=${encodedRepoId}&limit=10`, 2_000),
  ]);
  return {
    jobs,
    episodes: _memtracePayloadList(episodesPayload, ['episodes', 'items']),
  };
}

async function _runMemtraceOwnerRoutedOperation({ repositories, indexRequest = null } = {}) {
  return runOwnerRoutedMemtraceOperation(await _buildMemtraceOwnerRoutedOptions({ repositories, indexRequest }));
}

async function _buildMemtraceOwnerRoutedOptions({ repositories, indexRequest = null } = {}) {
  const workspaceConfig = await _getMemtraceWorkspaceArgs();
  const namedWorkspace = workspaceConfig.workspaceMode === 'named' && !!workspaceConfig.workspaceName;
  const parentWorkspace = workspaceConfig.workspaceMode === 'parent' && !!workspaceConfig.workspacePath;
  if (!namedWorkspace && !parentWorkspace) {
    const error = new Error('Owner-routed catch-up requires a configured named or parent Memtrace workspace.');
    error.code = 'MEMTRACE_OWNER_MISMATCH';
    throw error;
  }
  const local = _resolveOrbitLocalMemtraceSpawnCommand();
  if (!local) {
    const error = new Error('Orbit’s packaged Memtrace installation is unavailable; the global installation will not be used for catch-up.');
    error.code = 'MEMTRACE_INDEXING_BLOCKED';
    throw error;
  }
  const spawnEnv = await _buildMemtraceSpawnEnv();
  return {
    command: local.command,
    commandArgs: local.args,
    installationSource: local.source,
    cwd: namedWorkspace ? (workspaceConfig.cwd || projectRoot) : workspaceConfig.workspacePath,
    env: spawnEnv,
    workspaceMode: workspaceConfig.workspaceMode,
    workspaceName: workspaceConfig.workspaceName,
    workspacePath: workspaceConfig.workspacePath,
    repositories,
    indexRequest,
    verifyOwner: () => _observeLiveMemtraceWorkspaceIdentity(workspaceConfig),
    log: orbitStartupLog,
  };
}

/**
 * Open the single owner-routed MCP client a whole reconcile cycle shares.
 * Opening it also restores workspace watchers, so a cycle that opens a session
 * does not need the separate watcher-recovery client as well.
 */
async function _openMemtraceOwnerRoutedSession({ repositories, excludedRepoIds = [] } = {}) {
  const session = await openOwnerRoutedMemtraceSession({
    ...(await _buildMemtraceOwnerRoutedOptions({ repositories })),
    excludedRepoIds,
  });
  const ownerPid = Number(_memtraceDaemonState?.pid);
  if (Number.isInteger(ownerPid) && ownerPid > 0 && Number(session.ownerPid) === ownerPid) {
    _memtraceWatchersRestoredForOwnerPid = ownerPid;
  }
  return session;
}

// Bounded wait for the daemon's own warmup (cache rebuild + embedding) to
// settle before a catch-up cycle attaches. A backend that remains busy is a
// reason to defer catch-up, not to compound the load with another index job.
async function _waitForMemtraceBackendIdle({ maxWaitMs = 90_000, pollMs = 3_000 } = {}) {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  let waited = false;
  for (;;) {
    const health = await _readMemtraceJson('/api/health', 2_000);
    if (!isMemtraceBackendBusy(health)) {
      if (waited) orbitStartupLog('[memtrace] backend warmup settled; starting freshness catch-up');
      return true;
    }
    if (Date.now() >= deadline) {
      orbitStartupLog('[memtrace] backend still reports warmup work after the stagger window; freshness catch-up deferred');
      return false;
    }
    waited = true;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      timer.unref?.();
    });
  }
}

async function _refreshMemtraceFreshnessRepository(repoId, previousRepo) {
  const repoResult = await _readMemtraceReposStatus(3_000);
  const repos = repoResult.ok ? repoResult.repos : [];
  const wanted = String(repoId || '').toLowerCase();
  const repo = repos.find(item => String(item?.repo_id || item?.repoId || item?.id || item?.name || '').toLowerCase() === wanted) || previousRepo;
  const fallback = repo?.graph_head_sha || repo?.graphHeadSha
    ? { jobs: [], episodes: [] }
    : await _readMemtraceFreshnessFallbackEvidence(repo);
  return { repo, ...fallback };
}

function _applyMemtraceFreshnessSnapshot(status) {
  const summary = summarizeMemtraceFreshness(_memtraceFreshnessSnapshot);
  if (!summary) return status;
  const affected = summary.repository ? `${summary.repository}: ` : '';
  return {
    ...status,
    freshness: _memtraceFreshnessSnapshot,
    operatorState: summary.state,
    operatorLabel: summary.label,
    operatorTone: summary.tone,
    statusNote: `${affected}${summary.detail || summary.explanation}`,
  };
}

function _getMemtraceFreshnessReconciler() {
  if (_memtraceFreshnessReconciler) return _memtraceFreshnessReconciler;
  _memtraceFreshnessReconciler = new MemtraceFreshnessReconciler({
    readFallbackEvidence: _readMemtraceFreshnessFallbackEvidence,
    refreshRepository: _refreshMemtraceFreshnessRepository,
    requestIncrementalIndex: async request => {
      const reposResult = await _readMemtraceReposStatus(3_000);
      if (!reposResult.ok) {
        const error = new Error(`Memtrace repository evidence is unavailable (${reposResult.reason || 'unknown'}).`);
        error.code = 'MEMTRACE_INDEXING_BLOCKED';
        throw error;
      }
      return _runMemtraceOwnerRoutedOperation({ repositories: reposResult.repos, indexRequest: request });
    },
    // One MCP client per reconcile cycle, shared by every stale repository.
    openIndexSession: async ({ excludedRepoIds = [] } = {}) => {
      const reposResult = await _readMemtraceReposStatus(3_000);
      if (!reposResult.ok) {
        const error = new Error(`Memtrace repository evidence is unavailable (${reposResult.reason || 'unknown'}).`);
        error.code = 'MEMTRACE_INDEXING_BLOCKED';
        throw error;
      }
      return _openMemtraceOwnerRoutedSession({ repositories: reposResult.repos, excludedRepoIds });
    },
    waitForBackendIdle: () => _waitForMemtraceBackendIdle(),
    log: orbitStartupLog,
    onStatus(snapshot) {
      _memtraceFreshnessSnapshot = snapshot;
      _memtraceStatus = _applyMemtraceFreshnessSnapshot(_memtraceStatus);
      const summary = summarizeMemtraceFreshness(snapshot);
      _writeMemtraceSharedState({
        freshness: snapshot,
        operatorState: summary?.state || null,
        operatorLabel: summary?.label || null,
        operatorStatusNote: _memtraceStatus.statusNote || null,
      }, false);
      _pushMemtraceStatus();
    },
  });
  return _memtraceFreshnessReconciler;
}

async function _ensureMemtraceWorkspaceWatchers(repositories) {
  const ownerPid = Number(_memtraceDaemonState?.pid);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0 || _memtraceWatchersRestoredForOwnerPid === ownerPid) return;
  if (_memtraceWatcherRestorePromise) return _memtraceWatcherRestorePromise;
  _memtraceWatcherRestorePromise = _runMemtraceOwnerRoutedOperation({ repositories, indexRequest: null })
    .then(result => {
      if (Number(result?.ownerPid) === ownerPid) _memtraceWatchersRestoredForOwnerPid = ownerPid;
      return result;
    })
    .catch(error => {
      orbitStartupLog(`[memtrace] watcher recovery deferred: ${error?.message || error}`);
      return null;
    })
    .finally(() => { _memtraceWatcherRestorePromise = null; });
  return _memtraceWatcherRestorePromise;
}

function _scheduleMemtraceFreshnessReconciliation(repositories, workspaceIdentity, source) {
  const repos = Array.isArray(repositories) ? repositories : [];
  if (!repos.length) return;
  // Watcher recovery is deliberately sequenced AFTER reconciliation rather than
  // alongside it: the reconcile cycle's own client restores watchers when it
  // opens, so this usually becomes a no-op instead of a second `memtrace mcp`
  // child competing for the same governed slot.
  void _getMemtraceFreshnessReconciler().reconcile(repos, { workspaceIdentity, source })
    .catch(error => orbitStartupLog(`[memtrace] freshness reconciliation failed: ${error?.message || error}`))
    .then(() => (workspaceIdentity?.state === 'correct' ? _ensureMemtraceWorkspaceWatchers(repos) : null))
    .catch(error => orbitStartupLog(`[memtrace] watcher recovery deferred: ${error?.message || error}`));
}

async function _readMemtraceStatusSpawnFallback() {
  const claim = _memtraceStatusFallbackBackoff.claimFallback();
  if (!claim.allowed) return { status: null, skipped: true, ...claim };

  const { spawn } = require('../src/managed-child-process.cjs');
  const command = _resolveMemtraceSpawnCommand({ allowElectronRuntime: false });
  if (!isWindowlessMemtraceStatusCommand(command.command, {
    platform: process.platform,
    electronExecPath: process.execPath,
  })) {
    orbitStartupLog(`[memtrace] status fallback skipped: no native windowless CLI; retryAfterMs=${claim.retryAfterMs}`);
    return { status: null, skipped: true, ...claim };
  }

  // The status probe is a self-spawned Memtrace CLI child like any other, so it
  // takes a governed slot. Its lane never waits: when catch-up and registration
  // already hold the cap, the probe is skipped and its existing backoff retries.
  let lease = null;
  try {
    lease = await memtraceChildGovernor.acquire(MEMTRACE_CHILD_LANES.STATUS, { label: 'memtrace status --json' });
  } catch {
    orbitStartupLog(`[memtrace] status fallback skipped: child slots busy; retryAfterMs=${claim.retryAfterMs}`);
    return { status: null, skipped: true, ...claim };
  }

  try {
    return await new Promise((resolveFallback) => {
      let proc = null;
      let settled = false;
      let timer = null;
      const chunks = [];
      const finish = (status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveFallback({ status, skipped: false, ...claim });
      };
      try {
        proc = spawn(command.command, [...command.args, 'status', '--json'], {
          cwd: projectRoot,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        lease.track(proc);
      } catch {
        finish(null);
        return;
      }
      timer = setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
        finish(null);
      }, 3000);
      timer.unref?.();
      proc.stdout?.on('data', chunk => chunks.push(chunk));
      proc.once('error', () => finish(null));
      proc.once('close', () => {
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { finish(null); }
      });
    });
  } finally {
    await memtraceChildGovernor.release(lease, 'status-probe-complete');
  }
}

async function _pollMemtraceStatus() {
  if (!_memtracePollingActive) return;
  if (_memtraceStatusPollInFlight) {
    if (_memtracePollingActive) _memtraceStatusTimer = setTimeout(_pollMemtraceStatus, 30_000);
    return;
  }
  _memtraceStatusPollInFlight = true;
  try {
    const prevState = _memtraceStatus.state;
    const prevNodeCount = _memtraceStatus.nodeCount || 0;
    const prevEdgeCount = _memtraceStatus.edgeCount || 0;
    const prevLastIndexedAt = _memtraceStatus.lastIndexedAt || null;
    const prevActiveProject = _memtraceStatus.activeProject || null;

    // /api/repos is both the non-blocking liveness check and the source for the
    // panel's repository totals. Never call /api/health from this recurring poll.
    const repoResult = await _readMemtraceReposStatus(2000);
    let statusData = repoResult.status || null;
    if (!repoResult.ok) {
      const fallback = await _readMemtraceStatusSpawnFallback();
      statusData = fallback.status;
      const next = {
        ..._memtraceStatus,
        state: statusData?.state || 'offline',
        lastPollAt: Date.now(),
        lastError: `Memtrace /api/repos unavailable (${repoResult.reason || 'unknown'}); fallback retry in ${fallback.retryAfterMs || 0}ms`,
      };
      const changed = prevState !== next.state;
      _memtraceStatus = next;
      _applyMemtraceSpawnEnvDegradedState();
      if (changed) _pushMemtraceStatus();
      return;
    }
    _memtraceStatusFallbackBackoff.noteHttpSuccess();

    // Status polling must not turn an unverified responder green/indexed.
    // Use this response's own repository payload only; never combine it with
    // shared-state metadata from a former port owner.
    const workspaceConfig = await _getMemtraceWorkspaceArgs();
    const knownOwnerPid = Number(_memtraceDaemonState?.pid || _memtraceChild?.pid);
    const ownerPid = Number.isInteger(knownOwnerPid) && knownOwnerPid > 0
      ? knownOwnerPid
      : await _findMemtracePortOwnerPid();
    const processInfo = await _getCachedMemtraceWorkspaceProcessInfo(ownerPid);
    const workspaceIdentity = validateMemtraceWorkspaceIdentity({
      workspaceMode: workspaceConfig.workspaceMode,
      workspacePath: workspaceConfig.workspacePath,
      workspaceName: workspaceConfig.workspaceName,
      projectRoot,
      repos: repoResult.repos,
      requiredRepoPaths: workspaceConfig.requiredRepoPaths,
      health: repoResult.payload,
      processInfo,
      responsive: true,
    });
    if (workspaceIdentity.state !== 'correct') {
      _recordMemtraceWorkspaceIdentityFailure(workspaceIdentity, workspaceConfig);
      return;
    }
    _memtraceLastHealthyAt = Date.now();
    _scheduleMemtraceFreshnessReconciliation(repoResult.repos, workspaceIdentity, 'periodic');

    // Map the HTTP summary to the existing renderer status contract.
    let nodeCount    = _memtraceStatus.nodeCount || 0;
    let edgeCount    = _memtraceStatus.edgeCount || 0;
    let lastIndexedAt = _memtraceStatus.lastIndexedAt;
    let activeProject = _memtraceStatus.activeProject;
    let newState;

    if (statusData) {
      nodeCount     = statusData.nodeCount     ?? statusData.nodes  ?? nodeCount;
      edgeCount     = statusData.edgeCount     ?? statusData.edges  ?? edgeCount;
      lastIndexedAt = statusData.lastIndexedAt ?? statusData.lastIndexed ?? lastIndexedAt;
      activeProject = statusData.activeProject ?? statusData.project ?? activeProject;
      if (statusData.state === 'indexing' || statusData.indexing === true) {
        newState = 'indexing';
      } else if (statusData.state === 'starting') {
        newState = 'starting';
      } else if (typeof statusData.state === 'string') {
        newState = statusData.state;
      } else {
        newState = nodeCount > 0 ? 'indexed' : 'starting';
      }
    } else {
      // Health responded but no status data — treat as starting if just came online
      newState = prevState === 'offline' ? 'starting' : (prevState || 'starting');
    }

    const spawnEnvSnapshot = _memtraceSpawnEnvBreaker.snapshot();
    const spawnEnv = {
      degraded: spawnEnvSnapshot.degraded === true,
      breakerState: spawnEnvSnapshot.state,
      consecutiveFailures: spawnEnvSnapshot.consecutiveFailures || 0,
      retryAfterMs: spawnEnvSnapshot.retryAfterMs || 0,
      openedUntil: spawnEnvSnapshot.openedUntil || 0,
      nextAttemptAt: spawnEnvSnapshot.nextAttemptAt || 0,
      lastFailure: spawnEnvSnapshot.lastFailure || null,
    };
    const warming = newState === 'starting' || newState === 'indexing';
    const capability = await _pollMemtraceCapability({ alive: true, warming, midInitialIndex: warming });
    const capabilityDegraded = capability.capability === 'degraded';
    const capabilityNote = capabilityDegraded ? (capability.needsAttention ? 'Memtrace search is not answering — impact analysis unavailable; needs attention.' : 'Memtrace is running but search is not answering — impact analysis unavailable.') : null;
    const next = _applyMemtraceFreshnessSnapshot({ state: newState, nodeCount, edgeCount, lastIndexedAt, activeProject, version: _memtraceStatus.version || null, lastPollAt: Date.now(), spawnEnv, capability: capability.capability, capabilityFailures: capability.failures, capabilityNeedsAttention: capability.needsAttention, memtraceAutoRestart: loadConfig()?.settings?.memtraceAutoRestart !== false, memtraceDegraded: spawnEnv.degraded || capabilityDegraded, statusNote: capabilityNote });
    const shouldPush = next.state !== prevState
      || nodeCount !== prevNodeCount
      || edgeCount !== prevEdgeCount
      || lastIndexedAt !== prevLastIndexedAt
      || activeProject !== prevActiveProject;
    _memtraceStatus = next;
    _writeMemtraceSpawnEnvSharedState(spawnEnvSnapshot);
    if (shouldPush) _pushMemtraceStatus();
  } finally {
    _memtraceStatusPollInFlight = false;
    if (_memtracePollingActive) {
      _memtraceStatusTimer = setTimeout(_pollMemtraceStatus, 30_000);
    }
  }
}

async function startImageStudio() {
  const isPath = _imageStudioCheckoutPath();
  const serverPath = join(isPath, 'server.js');
  const singleBackendGuardPath = _imageStudioGuardPath();

  if (!existsSync(serverPath)) {
    const missing = {
      action: 'unavailable',
      reason: 'server-missing',
      port: _isActivePort || IS_PORT,
      isPath,
      serverPath,
    };
    throw new ImageStudioLaunchError(describeImageStudioLaunchFailure(missing), {
      code: 'IMAGE_STUDIO_SERVER_MISSING',
      details: missing,
    });
  }
  if (_isChild && !_isChild.killed) {
    return { action: 'reuse-orbit-child', port: _isActivePort, pid: _isChildPid };
  }

  _imageStudioLastError = null;

  const launch = await prepareImageStudioLaunch({
    isPath,
    preferredPort: _isActivePort || IS_PORT,
    log: orbitStartupLog,
  });
  if (launch.action === 'reuse') {
    _isActivePort = launch.port;
    return launch;
  }
  if (launch.action !== 'spawn' || !launch.port) {
    throw new ImageStudioLaunchError(describeImageStudioLaunchFailure(launch), {
      code: 'IMAGE_STUDIO_BACKEND_UNAVAILABLE',
      details: launch,
    });
  }

  _isActivePort = launch.port;
  orbitStartupLog(`[image-studio] spawning from ${isPath} on port ${_isActivePort}`);
  let child;
  try {
    child = _spawnImageStudioBackendProcess({
      isPath,
      port: _isActivePort,
      serverPath,
      guardPath: singleBackendGuardPath,
      cwd: isPath,
    });
  } catch (cause) {
    throw new ImageStudioLaunchError(`Image Studio backend could not start: ${cause?.message || cause}`, {
      code: 'IMAGE_STUDIO_SPAWN_FAILED',
      details: { port: _isActivePort, serverPath },
      cause,
    });
  }
  orbitStartupLog(`[image-studio] started (pid=${child.pid}) on port ${_isActivePort}`);

  // Auto-register in orbit config if not already set
  try {
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const cfg = loadConfig();
    if (!cfg.image_studio || cfg.image_studio.port !== _isActivePort || cfg.image_studio.path !== isPath) {
      cfg.image_studio = { ...(cfg.image_studio || {}), port: _isActivePort, path: isPath };
      saveConfig(cfg);
      orbitStartupLog('[image-studio] registered in orbit config');
    }
  } catch (e) { orbitStartupLog(`[image-studio] config update error: ${e.message}`); }
  return { action: 'spawn', port: _isActivePort, pid: child.pid || null };
}

// ── App lifecycle ─────────────────────────────────────────────
const __ORBIT_BODY_DONE_T = Date.now();
const __ORBIT_BODY_DONE_UPTIME_MS = process.uptime() * 1000;
_coldStartPhases.note('main_body_eval', __ORBIT_BODY_DONE_UPTIME_MS - __ORBIT_UPTIME0_MS);
app.whenReady().then(async () => {
  _appReadyAt = Date.now();
  _coldStartPhases.note('when_ready_wait', process.uptime() * 1000 - __ORBIT_BODY_DONE_UPTIME_MS);
  // #boot-timing: one-line split of the pre-dashboard gap (see module-top capture).
  // electron+imports = Electron runtime boot + all static import evaluation;
  // body-eval = top-level main.js statements (Sentry.init, requires, etc.);
  // whenReady-wait = module end → Electron firing ready.
  orbitStartupLog(`[boot-timing] electron+imports=${__ORBIT_UPTIME0_MS}ms body-eval=${__ORBIT_BODY_DONE_T - __ORBIT_MODULE_T0}ms whenReady-wait=${Date.now() - __ORBIT_BODY_DONE_T}ms total-uptime=${Math.round(process.uptime() * 1000)}ms`);
  // Desktop parent is the sole packaged startup owner. It resolves any wipe
  // transaction before any path below can adopt or spawn the server sidecar.
  const previousUpdates = _updateLaunchBaseline = { ...loadConfig()?.updates };
  await _measureColdStartPhase('update_wipe_consume', null, () => _getUpdateWipeTransaction().consumeAtStartup({ mode: 'desktop-parent' }));
  // #7582 — a rollback's pending data restore is consumed here, before any path
  // below can adopt or spawn the server sidecar (and therefore before the queue
  // opens), and only for the version the request was made for.
  await _measureColdStartPhase('rollback_consume', null, () => _consumeRollbackStartupWork({ mode: 'desktop-parent' }));
  _reconcileUpdateLaunch(previousUpdates);
  // Ensure all Orbit directories exist
  _coldStartPhases.begin('startup_housekeeping');
  ensureOrbitDirs();

  // Auto-updater — checks GitHub Releases for new versions
  setupAutoUpdater();

  // Dev-mode: log bundled resource paths for verification (#115)
  if (!app.isPackaged) {
    const rp = process.resourcesPath;
    console.log(`[Orbit] resourcesPath: ${rp}`);
    console.log(`[Orbit] wake-receiver.exe exists: ${existsSync(join(rp, 'wake-receiver.exe'))}`);
    console.log(`[Orbit] cloudflared.exe exists: ${existsSync(join(rp, 'cloudflared.exe'))}`);
  }

  // ── Application menu ──
  // On Windows/Linux: replace the default Electron menu with a minimal Edit menu.
  // The default menu's Edit > Select All (Ctrl+A) calls webContents.selectAll() which
  // selects all page content instead of just the focused element. We exclude selectAll
  // here so Ctrl+A works natively in inputs, while Ctrl+C/V/X/Z still work globally.
  // Recovery actions remain main-process-owned. Their accelerators continue to
  // work while the frameless dashboard menu bar is hidden and do not require a
  // renderer click handler.
  const nativeRendererRecoveryMenu = {
    label: 'Recovery',
    submenu: [
      {
        label: 'Reload Dashboard',
        accelerator: 'CommandOrControl+Shift+R',
        click: () => _rendererUnresponsiveRecovery?.reloadDashboard?.('application-menu'),
      },
      {
        label: 'Restart Orbit',
        accelerator: 'CommandOrControl+Alt+R',
        click: () => _rendererUnresponsiveRecovery?.restart?.('application-menu'),
      },
    ],
  };
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
        ],
      },
      nativeRendererRecoveryMenu,
    ]));
  }

  // macOS requires an application menu for Cmd+C/V/X/A to work correctly.
  if (process.platform === 'darwin') {
    const template = [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
        ],
      },
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { role: 'close' },
        ],
      },
      nativeRendererRecoveryMenu,
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  // Keep Electron's default background throttling for idle/hidden dashboards.
  // Only a live terminal session gets a short-lived opt-out so streamed chunks
  // continue painting while Orbit is visible beside another application.
  _liveSessionBackgroundThrottling = createLiveSessionBackgroundThrottlingController({
    getWindow: () => win,
    log: console.debug,
  });

  // Initialize PTY manager for terminal tabs.
  ptyManager.init(ipcMain, {
    onSessionActivityChange: (count) => _liveSessionBackgroundThrottling?.setActiveSessionCount(count),
  });
  _coldStartPhases.end('startup_housekeeping');

  // Read port from config
  await _measureColdStartPhase('config_read', null, async () => {
    try {
      const { loadConfig } = await import('../src/config.js');
      // An explicit ORBIT_PORT outranks the stored config — otherwise config load would undo
      // the override above and put this instance back on the shared port.
      serverPort = resolveOrbitPort({ configuredPort: loadConfig().port });
    } catch { serverPort = resolveOrbitPort(); }
  });

  // The dashboard updater must modify the same managed package Electron uses
  // to launch the daemon. Without this prefix the server can update a global
  // memtrace install while Orbit keeps running its older private copy.
  process.env.ORBIT_MEMTRACE_UPDATE_PREFIX = _getMemtraceLocalInstallDir();

  void _runMemtraceStartupPortCleanupOnce();

  // #3077 — Codex session quota: same pattern, async and non-blocking.
  try {
    codexSession.initCodexSession({
      getServerPort: () => getServerPort() || resolveOrbitPort({ configuredPort: serverPort }),
      log: orbitStartupLog,
    });
  } catch (err) {
    orbitStartupLog(`[codex-session] init error: ${err.message}`);
  }

  // Create window — shows loading screen
  _coldStartPhases.begin('window_creation');
  const _bsCW = Date.now();
  const window = await createWindow();
  await _finalizeRemoteDebuggingLaunch();
  _liveSessionBackgroundThrottling?.setWindow();
  orbitStartupLog(`[boot-step] createWindow ${Date.now() - _bsCW}ms`);

  // A login-item/background/wake launch must not steal the foreground app.
  // Explicit re-open paths (tray, second instance, notification, dock) retain
  // their existing show()+focus() behavior below in their own handlers.
  if (window && !window.isDestroyed()) {
    if (_splashAlive()) {
      _keepSplashAboveMain('initial-launch-splash-visible');
      orbitStartupLog('[startup] initial main-window show skipped while splash owns startup');
    } else {
      if (window.isMinimized()) window.restore();
      const backgroundLaunch = _isBackgroundLaunch();
      if (!window.isVisible()) {
        if (backgroundLaunch) window.showInactive();
        else window.show();
      }
      if (!backgroundLaunch) window.focus();
      else orbitStartupLog('[startup] background launch kept main window inactive');
    }
  }
  _coldStartPhases.end('window_creation');

  // ── DevTools shortcuts (#594 — F12 via renderer keydown only) ────
  // Control+Shift+I registered as globalShortcut (works reliably on Windows).
  // F12 is NOT registered here — Windows blocks globalShortcut.register('F12').
  // F12 is handled by a renderer keydown listener in dashboard.html instead.
  {
    const toggleDevTools = () => {
      console.log('[Orbit] DevTools shortcut fired — win exists:', !!win, 'destroyed:', win?.isDestroyed());
      const target = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow();
      if (target && !target.isDestroyed()) target.webContents.toggleDevTools();
      else console.warn('[Orbit] DevTools: no target window available');
    };
    const ctrlShiftIok = globalShortcut.register('Control+Shift+I', toggleDevTools);
    console.log(`[Orbit] DevTools shortcuts registered — Control+Shift+I: ${ctrlShiftIok}`);
  }

  // Push server state changes to renderer
  onStateChange((newState) => {
    try {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send('server:stateChanged', newState);
      }
    } catch { /* ignore */ }
    // #3514a — the splash (loading.html) also drives its grace/failure UI off
    // server state. Route state changes to it so a real server failure (e.g.
    // port 4853 taken, server child dies) surfaces the error IN THE SPLASH.
    _splashSend('server:stateChanged', newState);

    // #3077 — resume Codex session polling if a chatgpt.com session exists.
    if ((newState === 'online' || newState === 'degraded') && !_codexQuotaResumed) {
      _codexQuotaResumed = true;
      codexSession.resumeIfLoggedIn().catch((err) => orbitStartupLog(`[codex-session] resume failed: ${err.message}`));
    }

    if (isSandbox) {
      if (newState === 'online' || newState === 'degraded') {
        // Server came up — reset crash counter (#663)
        _sandboxCrashCount = 0;
      } else if (newState === 'error') {
        _sandboxCrashCount++;
        orbitStartupLog(`sandbox startup error: ${getStartupError() || 'unknown'} (attempt ${_sandboxCrashCount}/3)`);

        if (_sandboxCrashCount >= 3) {
          // 3 consecutive failures — cancel any pending timer and exit immediately (#663)
          if (_sandboxAutoExitTimer) { clearTimeout(_sandboxAutoExitTimer); _sandboxAutoExitTimer = null; }
          orbitStartupLog('sandbox error: 3 consecutive failures — auto-exiting sandbox mode');
          const msg = "Sandbox couldn't start after 3 attempts. Returning to normal mode.";
          try {
            if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
              win.webContents.send('sandbox:exit-forced', msg);
            }
          } catch { /* ignore */ }
          setTimeout(() => { void (async () => {
            await killServerAsync({ waitMs: 1_000, label: 'sandbox-crash-limit' });
            try { unlinkSync(_sandboxFlagPath); } catch { /* ignore */ }
            app.relaunch(orbitRelaunchOptions(orbitRelaunchArgs(['--sandbox'])));
            await performQuit();
          })().catch(err => orbitStartupLog(`sandbox crash-limit cleanup failed: ${err?.message || err}`)); }, 2000);
        } else {
          // (#662) First/second failure — loading screen shows Cancel button; this is an 8s fallback.
          _sandboxAutoExitTimer = setTimeout(() => { void (async () => {
            _sandboxAutoExitTimer = null;
            orbitStartupLog('sandbox error: auto-exiting sandbox mode after timeout');
            await killServerAsync({ waitMs: 1_000, label: 'sandbox-auto-exit' });
            try { unlinkSync(_sandboxFlagPath); } catch { /* ignore */ }
            app.relaunch(orbitRelaunchOptions(orbitRelaunchArgs(['--sandbox'])));
            await performQuit();
          })().catch(err => orbitStartupLog(`sandbox auto-exit cleanup failed: ${err?.message || err}`)); }, 8000);
        }
      }
    }
  });

  // Create tray with server management
  createTray(window);
  updateUpdatesTray(_updatesStatus, {
    checkNow: _checkForUpdatesNow,
    applyDownloadedUpdate: () => _applyDownloadedUpdateWithQueueGate('tray-apply'),
  });
  setQuitHandler(() => { void _requestUserQuit('tray'); });

  // Poll relay/tunnel status and forward to tray indicator
  async function _pollRelayForTray() {
    try {
      const resp = await fetch(`${canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }))}/relay/status`);
      if (resp.ok) {
        const data = await resp.json();
        updateRelayStatus({ connected: !!data.connected, reconnecting: !!data.reconnecting });
        _refreshSharingTray();
      } else {
        updateRelayStatus({ connected: false, reconnecting: false });
      }
    } catch {
      updateRelayStatus({ connected: false, reconnecting: false });
    }
  }

  function _markAuthenticatedDashboardConfirmed() {
    _authenticatedDashboardConfirmed = true;
  }

  function _resetAuthenticatedDashboardConfirmation(reason) {
    if (!_authenticatedDashboardConfirmed && !_authenticatedDashboardHandoffsSent) return;
    _authenticatedDashboardConfirmed = false;
    _authenticatedDashboardHandoffsSent = false;
    if (reason) orbitStartupLog(`[startup] authenticated dashboard confirmation reset (${reason})`);
  }

  function _dispatchAuthenticatedDashboardHandoffs(reason) {
    if (_authenticatedDashboardHandoffsSent) return;
    _authenticatedDashboardHandoffsSent = true;
    win.webContents.send('server:stateChanged', 'online');
    if (_splashAlive()) _armDashboardReadyHandoffFallbacks(reason);
    _startTunnelSecretStaleNotifier();
    _sendFirstLaunchReady();
    _scheduleMemtraceAutoStartAfterDashboard(reason);
    _returningUserAuthRefresh.scheduleAfterDashboard(reason);
  }

  function _loadAuthenticatedDashboard() {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
    const currentUrl = win.webContents.getURL();
    const expectedUrlPrefix = canonicalLocalOrigin(getServerPort() || resolveOrbitPort({ configuredPort: serverPort }));
    const urlLooksLoaded = Boolean(
      currentUrl &&
      currentUrl.startsWith(expectedUrlPrefix) &&
      !win.webContents.isLoading() &&
      !win.webContents.isCrashed(),
    );
    // Once the dashboard is confirmed loaded, ignore steady-state onStateChange
    // ticks and routine timers. Re-enter only if the window left the dashboard.
    if (_authenticatedDashboardConfirmed && urlLooksLoaded) return;
    if (_authenticatedDashboardConfirmed && !urlLooksLoaded) {
      _resetAuthenticatedDashboardConfirmation('dashboard navigated away or crashed');
    }
    if (urlLooksLoaded) {
      // "Not loading + right URL" was accepted as "loaded". A navigation stopped
      // mid-parse satisfies both while showing a body-less blank page, so this
      // skip is what kept a blank window blank across every retry. Ask the DOM
      // once, and only override the skip on positive evidence the page is empty.
      const _probeNowMs = Date.now();
      if (_probeNowMs - _lastBlankDocumentProbeAt >= BLANK_DOCUMENT_PROBE_THROTTLE_MS) {
        _lastBlankDocumentProbeAt = _probeNowMs;
        _probeRendererDocument(win).then((probe) => {
          if (_rendererDefinitelyBlank(probe)) {
            orbitStartupLog('[startup] _loadAuthenticatedDashboard: url matches but the document has no body — forcing a reload');
            if (!win || win.isDestroyed()) return;
            _resetAuthenticatedDashboardConfirmation('blank-document reload');
            loadDashboard(win, getServerPort())
              .then(() => {
                _markAuthenticatedDashboardConfirmed();
                _scheduleMemtraceAutoStartAfterDashboard('blank-document reload');
              })
              .catch(err => orbitStartupLog(`[startup] blank-document reload failed: ${err?.message || err}`));
            return;
          }
          if (probe) _markAuthenticatedDashboardConfirmed();
        }).catch(() => { /* probe is best-effort */ });
      }
      orbitStartupLog(`[startup] _loadAuthenticatedDashboard skipped — already loaded url=${currentUrl}`);
      _dispatchAuthenticatedDashboardHandoffs('already-loaded dashboard-ready');
      return;
    }
    loadDashboard(win, getServerPort())
      .then(() => {
        _markAuthenticatedDashboardConfirmed();
        _scheduleMemtraceAutoStartAfterDashboard('loadDashboard resolved');
      })
      .catch((err) => {
        console.error('[Orbit] Failed to load dashboard:', err.message);
      });
    _startTunnelSecretStaleNotifier();
    startImageStudio().catch(e => orbitStartupLog(`[image-studio] start error: ${e.message}`));
    (async () => {
      try {
        // Diagnostic: kill all CSS animations and transitions on dashboard load.
        // Used to isolate compositor-driven jank from CSS animations. Toggle via
        // config.diagnostics.killAnimations OR live from DevTools:
        //   document.body.classList.toggle('diag-kill-anims')
        const { loadConfig } = await import('../src/config.js');
        const cfg = loadConfig();
        if (cfg?.diagnostics?.killAnimations === true) {
          win.webContents.once('did-finish-load', () => {
            win.webContents.executeJavaScript(
              "document.body.classList.add('diag-kill-anims');",
              true,
            ).catch(() => {});
            orbitStartupLog('[diag] diag-kill-anims body class applied from config');
          });
        }
      } catch (e) { orbitStartupLog(`[memtrace] config read error: ${e.message}`); }
    })();
    if (!_relayPollTimer) {
      _pollRelayForTray();
      _relayPollTimer = setInterval(_pollRelayForTray, 10_000);
    }
  }

  function _waitForStartupServerOnline(timeoutMs = STARTUP_GRACE_MS) {
    const current = getServerState();
    if (current === 'online' || current === 'degraded') return Promise.resolve(true);
    if (current === 'error') return Promise.resolve(false);

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);

      onStateChange((newState) => {
        if (settled) return;
        if (newState === 'online' || newState === 'degraded') {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        } else if (newState === 'error') {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      });
    });
  }

  // When server comes online, load the dashboard
  // _signInComplete gates dashboard load — false until OAuth finishes on first-run
  onStateChange((newState) => {
    if ((newState === 'online' || newState === 'degraded') && _signInComplete) {
      // Keep an already-pending Memtrace lifecycle timer across ordinary
      // online/degraded transitions. Clearing it here loses the only scheduled
      // start when the dashboard is already confirmed and the loader returns
      // early without scheduling a replacement.
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        // Use getServerPort() — may differ from config if port conflict required fallback (#662)
        _loadAuthenticatedDashboard();
      }
      return;
    } else if (newState === 'offline' || newState === 'stopping') {
      _resetAuthenticatedDashboardConfirmation(`server ${newState}`);
    } else if (newState === 'error') {
      _resetAuthenticatedDashboardConfirmation('server error');
      const errorFile = runtimeOrbitPath('startup-error.txt');
      if (existsSync(errorFile)) {
        const msg = readFileSync(errorFile, 'utf8');
        unlinkSync(errorFile);
        if (!_isStartupScreenVisible()) {
          dialog.showErrorBox('Orbit needs attention', msg);
          app.quit();
        } else {
          void _showStartupFailure(msg, { cause: 'Startup error', reason: msg });
        }
      } else {
        void _showStartupFailure('The Orbit server failed to start.');
      }
    }
  });

  // ── Auth gate — show sign-in if user has no valid JWT ──
  // _signInComplete gates dashboard load. Server always starts immediately so
  // the OAuth temp-listener and server startup are not chicken-and-egg.
  _signInComplete = false;
  orbitStartupLog('[auth] startup gate waiting for server online before JWT verification');

  // Start/adopt the server before evaluating auth. /auth/me is checked only
  // after server-manager has observed the ready/online state.
  orbitStartupLog('calling adoptIfRunning...');
  _startupServerIpcStartedAt = Date.now();
  _coldStartPhases.begin('server_adopt_health_probe', 'timeout');
  const startupAdopted = await adoptIfRunning();
  _coldStartPhases.end('server_adopt_health_probe');
  orbitStartupLog(`adoptIfRunning returned: ${startupAdopted}`);
  if (!startupAdopted) {
    // Local health already failed. A PID file is only a stale hint and may now
    // name an unrelated process after PID reuse; it cannot override the failed
    // localhost probe. Start a child and let server-manager verify the actual
    // port listener before cleanup.
    if (_devUseChildServer()) {
      // Dev-from-source default: run the server as a CHILD process (off the UI
      // thread). Opt out with ORBIT_DEV_CHILD_SERVER=0 for the legacy in-process
      // path below. See _startDevChildServer / _devUseChildServer.
      _coldStartSpawnedServer = true;
      await _measureColdStartPhase('server_start', null, () => _startDevChildServer());
    } else if (!app.isPackaged) {
      try {
        const { startOrbit } = await import('../src/server.js');

        const _progressBuf = [];
        let _progressReady = false;
        const _flushProgress = () => {
          _progressBuf.forEach((m, i) => {
            setTimeout(() => {
              try {
                if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed())
                  win.webContents.send('orbit:startupProgress', m);
              } catch { /* ignore */ }
            }, i * 150);
          });
          _progressBuf.length = 0;
          _progressReady = true;
        };
        win.webContents.once('did-finish-load', _flushProgress);
        const _sendProgress = (msg) => {
          orbitStartupLog(`[progress] ${msg}`);
          try {
            if (!_progressReady) {
              _progressBuf.push(msg);
            } else if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
              win.webContents.send('orbit:startupProgress', msg);
            }
          } catch { /* ignore */ }
        };

        const _targetPort = resolveOrbitPort();
        _coldStartSpawnedServer = true;
        await _measureColdStartPhase('port_reclaim', null, () => reclaimOrbitPort(_targetPort, { phaseClock: _coldStartPhases }));

        await _measureColdStartPhase('server_start', null, () => Promise.race([
          startOrbit({ port: _targetPort, onProgress: _sendProgress }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error(
                'startOrbit() hung for 60s. Likely cause: native module ABI mismatch. ' +
                'Fix: run `npm run rebuild` in the Orbit project root, then relaunch.',
              )),
              60_000,
            ),
          ),
        ]));
      } catch (err) {
        console.error('[dev-server] inline start error:', err.message);
        orbitStartupLog(`[dev-server] inline start error: ${err.message}`);
      }
      _coldStartPhases.begin('server_adopt_health_probe', 'timeout');
      const inlineAdopted = await adoptIfRunning();
      _coldStartPhases.end('server_adopt_health_probe');
      if (!inlineAdopted) {
        startPolling();
      }
    } else {
      _coldStartSpawnedServer = true;
      await _measureColdStartPhase('server_start', null, () => startServer());
    }
  }
  const startupOnline = await waitForStartupOnlineWithRetry({
    waitForOnline: _waitForStartupServerOnline,
    graceMs: STARTUP_GRACE_MS,
    getDiagnostics: getStartupDiagnostics,
    isTerminal: () => getServerState() === 'error',
    onTerminal: () => cleanupTerminalStartupFailure(),
    log: orbitStartupLog,
    phaseClock: _coldStartPhases,
  });
  _carveColdStartDatabasePhase();
  if (!startupOnline.ready) {
    await _showStartupFailure('The Orbit server exited before startup completed.');
    return;
  }
  _startupServerIpcEndedAt = Date.now();

  try {
    const { createInstallCounter } = await import('../src/install-count.js');
    installCounter = createInstallCounter({
      idPath: join(dirname(configPath), 'install-count-id'),
      enabled: () => {
        const { config, readable } = _readConfigForFirstLaunch();
        return readable ? config?.settings?.installCounting !== false : !existsSync(configPath);
      },
      version: app.getVersion(), os: process.platform, api: SIVANTS_API,
    });
    void installCounter.start().catch(() => {});
  } catch { /* Counting never blocks local startup. */ }
  let _needsSignIn = true;
  try {
    console.log('[startup-timing] auth-gate-start');
    _coldStartPhases.begin('vault_read');
    const _bsPM = Date.now();
    const cachedMasterPassword = await primeMasterPasswordCache();
    orbitStartupLog(`[boot-step] primeMasterPasswordCache ${Date.now() - _bsPM}ms`);
    const cachePrimed = !!cachedMasterPassword;
    orbitStartupLog(`[auth] vault master-password cache primed=${cachePrimed}`);
    const { getSecret, isVaultInitialized } = await import('../src/vault.js');
    const startupAuth = await evaluateStartupAuthState({
      apiBaseUrl: SIVANTS_API,
      tokenName: 'sivants-jwt',
      isVaultInitialized,
      getSecret,
      // Vault WRITE — proxied to the server child (#2168). startup-auth
      // deletes an invalid/expired token; that delete must not run as a
      // direct main-process vault write.
      getSessionReason: getSessionSignInReason,
      deleteSecret: (name, reason) => _vaultServerDeleteSecret(name, reason).catch((err) => {
        orbitStartupLog(`[auth] vault delete proxy failed (non-fatal): ${err.message}`);
      }),
      fetchImpl: fetch,
      cachePrimed,
      log: orbitStartupLog,
    });
    _needsSignIn = startupAuth.showLoginScreen;
    if (startupAuth.vaultDamaged) {
      orbitStartupLog(`Startup vault damage detected (${startupAuth.damageKind || 'unknown'}); signed-in state preserved for recovery`);
    } else {
      orbitStartupLog(`Startup JWT ${startupAuth.jwtValid ? 'authenticated' : 'needs sign-in'} (${startupAuth.reason})`);
    }
    if (startupAuth.jwtValid && startupAuth.token) {
      // #3970 — saved-JWT auto-login. Mark that credentials exist for telemetry
      // compatibility only; first-launch detection now comes from config state,
      // not keychain JWT presence.
      _savedJwtPresentForOnboarding = true;
      // A verified JWT is enough to enter the dashboard. Per-node API, tunnel,
      // relay, and local MCP refresh is best-effort returning-user maintenance;
      // waiting for it here previously added several network round trips before
      // navigation could even begin.
      _returningUserAuthRefresh.seedToken(startupAuth.token);
      void installCounter?.link(startupAuth.token).catch(() => {});
      orbitStartupLog('[auth] returning-user credential refresh deferred until dashboard-ready');
    }
    if (_needsSignIn && _getFirstLaunchState().firstLaunch) {
      orbitStartupLog('[auth] fresh profile; opening local setup');
      _needsSignIn = false;
    }
  } catch (err) {
    orbitStartupLog(`[auth] startup gate failed: ${err?.message}`);
    _needsSignIn = !_getFirstLaunchState().firstLaunch;
  } finally {
    _coldStartPhases.end('vault_read');
    console.log('[startup-timing] auth-gate-done');
  }

  if (!_needsSignIn) {
    // The existing Memtrace idle retry owns optional initialization. Awaiting
    // it here blocked navigation for 13.8–14.5 seconds in retained boots.
    // #4707: kick off Sweep first-run provisioning in the background (non-blocking).
    // Self-guards on bundled resources/sweep + npm; a no-op in dev and after the
    // first successful provision. Sweep capture/convergence stay readiness-gated
    // until it completes; the static viewer can boot from bundled source meanwhile.
    void _startSweepBackgroundProvision().catch(err => orbitStartupLog(`[sweep] provisioning error: ${err?.message || err}`));
  }

  // Local dashboard navigation is independent of the hosted account.
  _signInComplete = true;
  if (_signInComplete && (getServerState() === 'online' || getServerState() === 'degraded')) {
    _resetDeferredMemtraceAutoStart({ preserveEnabledAutoStartRequest: true });
    _loadAuthenticatedDashboard();
  }

  if (_needsSignIn) {
    const tunnelSubdomain = (() => {
      try {
        const raw = readFileSync(configPath, 'utf8');
        const cfg = JSON.parse(raw);
        return cfg.tunnel?.subdomain || null;
      } catch {
        return null;
      }
    })();

    try {
      _coldStartPhases.begin('relay_subdomain_poll', 'poll');
      const relayProbe = await _waitForRelaySubdomainClear(tunnelSubdomain, 5000);
      if (!relayProbe.clear) {
        orbitStartupLog(`[tunnel-check] RELAY OWNERSHIP CONFLICT: persisted subdomain is still occupied; this boot will not claim that relay identity (${relayProbe.url || 'no relay url'})`);
      } else {
        orbitStartupLog(`[tunnel-check] probe clear reason=${relayProbe.reason || 'ok'}`);
      }
    } catch (err) {
      orbitStartupLog(`[tunnel-check] ownership probe failed; relay client must verify ownership before connecting: ${err?.message || err}`);
    } finally {
      _coldStartPhases.end('relay_subdomain_poll');
    }

  }

  {
    // Start the server sidecar — adopt if already running, else spawn fresh
    const currentState = getServerState();
    orbitStartupLog(`[startup] post-auth gate — current server state: ${currentState}`);
    let adopted = false;
    if (currentState === 'online' || currentState === 'degraded' || currentState === 'starting') {
      orbitStartupLog('[startup] server is already online or starting — skipping redundant adopt/spawn');
      adopted = true;
    } else {
      orbitStartupLog('calling adoptIfRunning...');
      _coldStartPhases.begin('server_adopt_health_probe', 'timeout');
      adopted = await adoptIfRunning();
      _coldStartPhases.end('server_adopt_health_probe');
      orbitStartupLog(`adoptIfRunning returned: ${adopted}`);
    }
    if (!adopted) {
      let existingPid = null;
      try {
        if (existsSync(serverPid)) {
          const raw = readFileSync(serverPid, 'utf8').trim();
          const pid = parseInt(raw, 10);
          if (!isNaN(pid) && isPidAlive(pid)) {
            existingPid = pid;
          }
        }
      } catch {}

      if (existingPid) {
        orbitStartupLog(`[startup] existing server PID ${existingPid} is alive — adopting and polling instead of launching fresh`);
        startPolling();
      } else if (_devUseChildServer()) {
        // Dev-from-source default: run the server as a CHILD process. Defensive —
        // for an already-signed-in boot the pre-auth start above usually has the
        // server online by now, so this rarely runs. Opt out: ORBIT_DEV_CHILD_SERVER=0.
        _coldStartSpawnedServer = true;
        await _measureColdStartPhase('server_start', null, () => _startDevChildServer());
      } else if (!app.isPackaged) {
        // Dev mode: spawning a child process from within Electron is unreliable
        // on Windows. Run the server inline in this process instead.
        // If startOrbit throws (e.g. EADDRINUSE from an external process that raced
        // us to the port), the server is still up — fall through to adoptIfRunning.
        try {
          const { startOrbit } = await import('../src/server.js');

          // #752: relay startup progress steps to the loading screen.
          // #756: buffer messages so steps that fire before the loading page's
          // IPC listener is attached are not silently dropped. Replay them in
          // sequence (150ms apart) once did-finish-load confirms the renderer
          // is ready. Direct sends after that point go straight through.
          const _progressBuf = [];
          let _progressReady = false;
          const _flushProgress = () => {
            _progressBuf.forEach((m, i) => {
              setTimeout(() => {
                try {
                  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed())
                    win.webContents.send('orbit:startupProgress', m);
                } catch { /* ignore */ }
              }, i * 150);
            });
            _progressBuf.length = 0;
            _progressReady = true;
          };
          win.webContents.once('did-finish-load', _flushProgress);
          const _sendProgress = (msg) => {
            orbitStartupLog(`[progress] ${msg}`);
            try {
              if (!_progressReady) {
                _progressBuf.push(msg);
              } else if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
                win.webContents.send('orbit:startupProgress', msg);
              }
            } catch { /* ignore */ }
          };

          // #752: auto-kill anything holding port 4853 before trying to start
          // Prevents manual zombie-killing on every restart.
          const _targetPort = resolveOrbitPort();
          _coldStartSpawnedServer = true;
          await _measureColdStartPhase('port_reclaim', null, () => reclaimOrbitPort(_targetPort, { phaseClock: _coldStartPhases }));

          // #780: race against a 60s watchdog so a hung native module (e.g.
          // ABI-mismatched better-sqlite3) surfaces as a loud error instead
          // of silently blocking inline startup forever.
          await _measureColdStartPhase('server_start', null, () => Promise.race([
            startOrbit({ port: _targetPort, onProgress: _sendProgress }),
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error(
                  'startOrbit() hung for 60s. Likely cause: native module ABI mismatch. ' +
                  'Fix: run `npm run rebuild` in the Orbit project root, then relaunch.',
                )),
                60_000,
              ),
            ),
          ]));
        } catch (err) {
          console.error('[dev-server] inline start error:', err.message);
          orbitStartupLog(`[dev-server] inline start error: ${err.message}`);
        }
        // Server should now be running (started inline or already up externally).
        // Re-run adoptIfRunning so server-manager transitions to 'online'.
        _coldStartPhases.begin('server_adopt_health_probe', 'timeout');
        const secondAdopted = await adoptIfRunning();
        _coldStartPhases.end('server_adopt_health_probe');
        if (!secondAdopted) {
          startPolling();
        }
      } else {
        _coldStartSpawnedServer = true;
        await _measureColdStartPhase('server_start', null, () => startServer());
      }
    }
    _carveColdStartDatabasePhase();

    // Wire relay IPC push events to renderer (dev mode only — server runs inline in this
    // process, so relay-client.js is the same module instance used by server.js).
    // In packaged/sidecar mode, main.js and the server are separate processes; the
    // existing HTTP polling in _startRelayStatusPoll() serves as the fallback there.
    if (!app.isPackaged) {
      _coldStartPhases.begin('relay_event_bind');
      try {
        const { onRelayEvents } = await import('../src/relay-client.js');
        onRelayEvents({
          onStatusChange: (status) => {
            if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
              win.webContents.send('sivants:relayStatus', status);
            }
          },
          onNodesUpdate: (nodes) => {
            if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
              win.webContents.send('sivants:nodesUpdate', nodes);
            }
          },
          // Phase C.3 — relay output/completion echo for the originating node.
          // Routed through _broadcastRendererEvent (the codebase's
          // destroyed-window-safe multi-window IPC helper) rather than a raw
          // per-window webContents.send.
          onRelayPromptEvent: (kind, payload) => {
            // C.4 (#2236b) adds sync:partial / sync:miss kinds — route each to a
            // dedicated channel so the renderer can show the partial-loss and
            // complete-unknown states distinctly from ordinary output.
            const channel = {
              'prompt:complete': 'sivants:relay-prompt-complete',
              'output:chunk': 'sivants:relay-output-chunk',
              'sync:partial': 'sivants:relay-sync-partial',
              'sync:miss': 'sivants:relay-sync-miss',
            }[kind] || 'sivants:relay-output-chunk';
            _broadcastRendererEvent(channel, payload);
          },
        });
        orbitStartupLog('[relay-ipc] relay IPC push callbacks registered');
      } catch (err) {
        orbitStartupLog(`[relay-ipc] failed to wire relay IPC callbacks: ${err.message}`);
      } finally {
        _coldStartPhases.end('relay_event_bind');
      }
    }

    _startVaultApprovalEventBridge();

    // Note: if adopted, setState('online') already fired inside adoptIfRunning() which
    // triggers the onStateChange listener above to call loadDashboard(). No direct call
    // needed — two simultaneous loadURL calls race and ERR_ABORT each other.

    // #927b: user was already signed in on launch (skipped OAuth this session),
    // so _handleOAuthToken never ran — its side effects (ensure api-key, restart
    // relay) never fired either. Users upgrading to a build that introduced
    // sivants-api-key generation or the /relay/restart flow would otherwise
    // stay broken forever until they manually signed out and back in.
    // Preserve the safety net, but let dashboard readiness own execution so
    // account/tunnel network calls cannot compete with first navigation.
    setTimeout(async () => {
      try {
        if (authSideEffectsLifecycle.hasCompleted() || authSideEffectsLifecycle.isInFlight()) {
          orbitStartupLog('[post-launch] already signed in safety net skipped — auth side effects already ran');
          return;
        }
        const jwt = await _getSivantsVaultKey('sivants-jwt');
        if (!jwt) return;
        _returningUserAuthRefresh.seedToken(jwt);
        const scheduled = _returningUserAuthRefresh.scheduleAfterDashboard('post-launch safety net');
        if (scheduled.reason === 'dashboard-not-ready') {
          orbitStartupLog('[post-launch] already signed in safety net waiting for dashboard-ready');
        }
      } catch (err) {
        orbitStartupLog(`[post-launch] returning-user credential refresh scheduling failed: ${err?.message}`);
      }
    }, 2000); // seed the fallback early; dashboard-ready owns actual execution
  }

  // ── IPC: legacy setup completion (backward compat) ──────────
  // Note: setup:initConfig and setup:startServer are registered at module
  // level (before app.whenReady) to avoid a race condition where setup.html
  // calls setupInitConfig() immediately on page load.
  ipcMain.handle('setup:complete', async () => {
    try {
      orbitStartupLog('setup:complete received — initializing config');
      const { initQueue }          = await import('../src/queue.js');
      const { defaultProjectsRoot, invalidateConfigCache, isSandboxDataDir, loadConfig, saveConfig } = await import('../src/config.js');
      const { ensureOrbitDirs, orbitDir } = await import('../src/paths.js');
      ensureOrbitDirs();
      await initQueue();
      if (!existsSync(configPath)) {
        saveConfig({ port: 4853, global_context_dir: join(orbitDir, 'global'),
          projectsRoot: isSandboxDataDir() ? join(orbitDir, 'projects') : defaultProjectsRoot(), projects: {} });
        invalidateConfigCache({ drop: true, source: 'first-boot-defaults' });
        saveConfig(loadConfig());
        invalidateConfigCache({ drop: true, source: 'first-boot-defaults' });
        saveConfig(loadConfig());
      }
      orbitStartupLog('setup:complete — config written, starting server');
      const adopted = await adoptIfRunning();
      if (!adopted) await startServer();
      return { ok: true };
    } catch (err) {
      orbitStartupLog(`setup:complete error: ${err.message}`);
      return { ok: false, error: _ipcUserFacingError(err, 'electron-ipc') };
    }
  });

  // ── Wake listener on 127.0.0.1:4855 (#113) ────────────────
  _wakeServer = createHttpServer((req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    // #7593 — the Orbit server (POST /image-studio/restart) and Image Studio's
    // own `npm run server:restart` route through the server, which asks THIS
    // process because it is the one that spawned Image Studio's backend. The
    // marker header is what tells the caller it reached Orbit's main process and
    // not some other listener that happens to hold the port.
    if (req.method === 'POST' && requestUrl.pathname === '/image-studio/restart') {
      const force = requestUrl.searchParams.get('force') === '1';
      const actor = requestUrl.searchParams.get('actor') || 'orbit-server';
      restartImageStudioFromMain({ force, actor })
        .then((report) => {
          const status = report?.ok ? 200 : (report?.refused ? 409 : 502);
          res.writeHead(status, { 'Content-Type': 'application/json', 'x-orbit-main-process': '1' });
          res.end(JSON.stringify(report || { ok: false, error: 'Image Studio restart produced no report' }));
        })
        .catch((err) => {
          console.error('[Orbit] Image Studio restart failed:', err?.message || err);
          res.writeHead(500, { 'Content-Type': 'application/json', 'x-orbit-main-process': '1' });
          res.end(JSON.stringify({ ok: false, restarted: false, error: err?.message || 'Image Studio restart failed' }));
        });
      return;
    }
    if (req.method === 'POST' && requestUrl.pathname === '/restart') {
      const force = requestUrl.searchParams.get('mode') === 'force';
      restartServer({ force })
        .then((result) => {
          if (result?.ok === false) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: result.error,
              runningSessions: result.runningSessions,
              activeMcpToolCalls: result.activeMcpToolCalls,
            }));
            return;
          }
          const { path, portFreed } = result;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'restarted', path, portFreed }));
        })
        .catch((err) => {
          console.error('[Orbit] Wake restart failed:', err.message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Server restart failed' }));
        });
      return;
    }

    // Respond 202 immediately — don't block the wake receiver.
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'accepted' }));
    // Start server if not already running.
    const s = getServerState();
    if (s !== 'starting' && s !== 'online') {
      console.log('[Orbit] Wake signal received — starting server');
      startServer();
    }
  });
  _wakeServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`[Orbit] Port ${ORBIT_MAIN_WAKE_PORT} in use — wake listener not started (dev hot-reload?)`);
    } else {
      console.error('[Orbit] Wake listener error:', err.message);
    }
  });
  _wakeServer.listen(ORBIT_MAIN_WAKE_PORT, '127.0.0.1', () => {
    console.log(`[Orbit] Wake listener on 127.0.0.1:${ORBIT_MAIN_WAKE_PORT}`);
  });

  // Don't start the MCP proxy when running as a sandbox server — port 4856 is used by the sandbox HTTP server
  if (!process.env.ORBIT_SANDBOX) {
    // ── MCP reverse proxy on :4856 — survives server restarts ──
    _coldStartPhases.begin('mcp_proxy_start');
    try {
      startMcpProxy(getServerPort());
    } finally {
      _coldStartPhases.end('mcp_proxy_start');
    }
  }

  // ── Wake flag check (after initial state is known) (#113) ──
  // Wait for first state change (initial health poll result) before checking flag
  const _flagCheckDone = new Promise((resolve) => {
    const unsub = () => { resolve(); };
    // If server is already online or idle, check immediately
    const initState = getServerState();
    if (initState !== 'idle') { unsub(); checkWakeFlag(); return; }
    // Otherwise wait for first state change
    onStateChange(function _onceFlag(newState) {
      checkWakeFlag();
      // onStateChange doesn't support removeListener, but flag check is idempotent
    });
    // Also check after a small delay in case no state change comes
    setTimeout(() => { checkWakeFlag(); }, 5000);
  });

  function checkWakeFlag() {
    try {
      if (existsSync(wakeFlagPath)) {
        // Delete BEFORE starting server
        try { unlinkSync(wakeFlagPath); } catch { /* ENOENT ok */ }
        const s = getServerState();
        if (s !== 'starting' && s !== 'online') {
          console.log('[Orbit] Wake flag found — starting server');
          startServer();
        }
      }
    } catch { /* ignore */ }
  }

  // Create Apollo AI window after dashboard is ready
  if (window && !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed()) {
    window.webContents.once('did-finish-load', async () => {
      try {
        if (!window || window.isDestroyed() || !window.webContents || window.webContents.isDestroyed()) return;
        // Restore saved zoom factor
        try {
          const { loadConfig } = await import('../src/config.js');
          const config = loadConfig();
          const savedZoom = config?.settings?.zoomFactor;
          if (savedZoom && typeof savedZoom === 'number' && savedZoom >= 0.3 && savedZoom <= 3.0) {
            if (window && !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed()) {
              window.webContents.setZoomFactor(savedZoom);
            }
          }
        } catch { /* ignore */ }

        if (!window || window.isDestroyed() || !window.webContents || window.webContents.isDestroyed()) return;

        _scheduleProviderModelRefreshAfterDashboard('dashboard-load');

        const apolloWindow = createApolloWindow(window, requestHostedFeature);
        // Register all configurable hotkeys (snip, apollo AI, etc.) instead of just apollo shortcut
        registerAllHotkeys(window);

        // Ctrl+Shift+R — hard reload (clears cache) only when Orbit window is focused.
        const handleHardReload = (event, input) => {
          if (input.type !== 'keyDown') return;
          const isMod = process.platform === 'darwin' ? input.meta : input.control;
          if (isMod && input.shift && input.key.toLowerCase() === 'r') {
            const focused = BrowserWindow.getFocusedWindow() || window;
            if (focused && !focused.isDestroyed() && focused.webContents && !focused.webContents.isDestroyed()) {
              focused.webContents.reloadIgnoringCache();
              event.preventDefault();
            }
          }
        };
        if (window && !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed()) {
          window.webContents.on('before-input-event', handleHardReload);
        }
        if (apolloWindow && !apolloWindow.isDestroyed() && apolloWindow.webContents && !apolloWindow.webContents.isDestroyed()) {
          apolloWindow.webContents.on('before-input-event', handleHardReload);
        }

        // ── First-run experience (#116) ──────────────────────────
        // Gated on vault not existing — shows once, never again
        if (!existsSync(vaultPath)) {
          handleFirstRun(window).catch(err => {
            console.error('[Orbit] First-run error:', err.message);
          });
        }
      } catch (err) {
        console.error('[Orbit] error in did-finish-load handler:', err);
      }
    });
  }

  // Dev mode: open DevTools after dashboard loads
  if (isDev && !process.env.ORBIT_NO_DEVTOOLS && window && !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed()) {
    window.webContents.once('did-finish-load', () => {
      if (!window || window.isDestroyed() || !window.webContents || window.webContents.isDestroyed()) return;
      window.webContents.openDevTools();
    });
  }

  // ── Clipboard auto-capture ──────────────────────────────────
  let _lastClipboardImage = null;
  const _pendingCapturePath = runtimeOrbitPath('captures-pending.json');

  async function _autoSaveClipboardCapture(img) {
    const pngBuffer = img.toPNG();
    const timestamp = Date.now();
    const filename      = `capture-${timestamp}.png`;
    const thumbFilename = `capture-${timestamp}-thumb.png`;

    await fsp.mkdir(screenshotsDir, { recursive: true });
    await fsp.mkdir(screenshotThumbsDir, { recursive: true });

    await fsp.writeFile(join(screenshotsDir, filename), pngBuffer);

    try {
      const resized = nativeImage.createFromBuffer(pngBuffer).resize({ width: 300 });
      await fsp.writeFile(join(screenshotThumbsDir, thumbFilename), resized.toPNG());
    } catch { /* thumbnail is best-effort */ }

    await _postClipboardCapture({ filename, thumbFilename, timestamp, source: 'clipboard' });
  }

  async function _postClipboardCapture(payload) {
    try {
      const port = getServerPort() || resolveOrbitPort();
      const resp = await fetch(`${canonicalLocalOrigin(port)}/api/captures`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      _flushPendingClipboardCaptures();
    } catch {
      try {
        let pending = [];
        try { pending = JSON.parse(readFileSync(_pendingCapturePath, 'utf8')); } catch { /* none yet */ }
        pending.push(payload);
        writeFileSync(_pendingCapturePath, JSON.stringify(pending), 'utf8');
      } catch { /* ignore */ }
    }
  }

  function _flushPendingClipboardCaptures() {
    try {
      if (!existsSync(_pendingCapturePath)) return;
      const pending = JSON.parse(readFileSync(_pendingCapturePath, 'utf8'));
      if (!pending.length) return;
      unlinkSync(_pendingCapturePath);
      for (const payload of pending) {
        _postClipboardCapture(payload).catch(() => {});
      }
    } catch { /* ignore */ }
  }

  // Clipboard auto-capture poll. clipboard.readImage().toDataURL() PNG-encodes
  // the ENTIRE clipboard bitmap every tick — on a large screenshot that is
  // 100ms+ of synchronous MAIN-process work. At the old 800ms interval, with
  // a big image parked on the clipboard, this alone drove the main process to
  // ~67% CPU and stuttered window dragging and hover app-wide (the main
  // process owns the OS window). Two guards: (1) skip entirely unless an Orbit
  // window is focused — a backgrounded app has no reason to encode the
  // clipboard; (2) poll at 1500ms. Capture still feels instant because it only
  // needs to fire before the user pastes, and they must focus Orbit to paste.
  const _clipboardPollInterval = setInterval(() => {
    try {
      if (!BrowserWindow.getFocusedWindow()) return;
      const img = clipboard.readImage();
      if (img.isEmpty()) return;
      const dataUrl = img.toDataURL();
      if (dataUrl === _lastClipboardImage) return;
      _lastClipboardImage = dataUrl;
      _autoSaveClipboardCapture(img).catch(() => {});
    } catch { /* never crash */ }
  }, 1500);

  app.on('before-quit', (event) => {
    clearInterval(_clipboardPollInterval);
    if (_relayPollTimer) { clearInterval(_relayPollTimer); _relayPollTimer = null; }
    // No self-spawned Memtrace client may survive Orbit's exit.
    memtraceChildGovernor.killAllSync('orbit-before-quit');
    void _closeBrowserControllerResources();
    const hardTimeout = setTimeout(() => _forceImmediateQuit('before-quit-hard-timeout'), QUIT_GRACEFUL_CHECK_TIMEOUT_MS);
    hardTimeout.unref?.();
    void _getUpdateWipeTransaction().handleBeforeQuit(event).catch((error) => {
      orbitStartupLog(`[updates] before-quit state machine failed: ${error?.message || error}`);
      _forceImmediateQuit('before-quit-transaction-failed');
    }).finally(() => clearTimeout(hardTimeout));
  });
});

// If a second instance launches, focus the existing window
app.on('second-instance', (_event, _commandLine) => {
  // #3514a — during boot the main window is hidden behind the splash; focus the
  // splash instead of revealing the unpopulated main window.
  if (_splashAlive()) {
    startupWindows.focusStartupSurface({ splashWindow: splashWin, mainWindow: win, userInitiated: true });
    return;
  }
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }
});

// macOS: clicking dock icon re-shows window
app.on('activate', () => {
  // #3514a — keep the splash in front while booting; don't reveal the hidden
  // unpopulated main window.
  if (_splashAlive()) {
    startupWindows.focusStartupSurface({ splashWindow: splashWin, mainWindow: win, userInitiated: true });
    return;
  }
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }
});

// Don't quit when all windows close — we live in the tray
app.on('window-all-closed', () => {});

} // end else (non-server-mode)

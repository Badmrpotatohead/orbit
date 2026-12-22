import { copyFileSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from '../instrumented-child-process.js';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, rename as renameArtifact } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, dirname, basename as artifactBasename } from 'node:path';
import { logsDir } from '../paths.js';
import { loadConfig, patchProject } from '../config.js';
import { getDb, getManualQueuePauseStateWithDb } from '../queue.js';
import { createFileLock, releaseFileLocksByOwner, setFileLockBuildOwnerActiveResolver } from '../file-locks.js';
import { getSecret } from '../vault.js';
import { buildChildEnv, spawnAgent } from '../spawn-helpers.js';
import { ensureIosFastfileCompatibility, generateIosFastfile, resolveAndroidPackageName, runFastlaneUpload, runIosFastlaneUpload } from '../fastfile-gen.js';
import {
  prepareAppleReleaseNotes,
  recordAppleSubmissionOutcome,
  resolveDispatchReleaseIdentity,
} from '../release-notes-dispatch.js';
import { getActiveBuild as getActiveMobileBuild } from '../build-runner.js';
import {
  resolveIosProjectPath,
  resolveIosUploadLane,
} from '../mobile-build-helpers.js';
import { authorizeMobileUpload, mobileUploadAuthorizationMessage } from '../mobile-upload-authorization.js';
import { refreshProtectedReleaseBranch } from './release-provenance.js';
import {
  acquireReleaseBuildLock,
  captureSelfBuildProcessIdentity,
  DEFAULT_BUILD_TIMEOUT_MS,
  cleanupReleaseWorktreeAsync,
  createIsolatedBuildEnvironment,
  dispatchReleaseBuildEnvironment,
  isolatedBuildForwardedVariables,
  createReleaseWorktreeAsync,
  createSelfBuildRequest,
  getReleaseHostIdentity,
  getSelfBuildRecord,
  getSelfBuildProcessStartMarker,
  inspectOwnedProcessTree,
  markSelfBuildCommandComplete,
  markSelfBuildVerified,
  releaseReleaseBuildLock,
  resolveDependencyCommand,
  resolvePinnedCommit,
  resolvePinnedCommitAsync,
  SELF_BUILD_TIMEOUT_OUTCOME,
  setSelfBuildDependencyBootstrapEvidence,
  transitionSelfBuild,
  validateSelfBuildHostTarget,
} from './release-self-build.js';
import { terminateOrphanedSelfBuild } from './orphaned-self-builds.js';
import {
  BUILD_CANCELLATION_GRACE_POLICY,
  createOwnedProcessOwnership,
  terminateOwnedBuildProcessTree,
} from './owned-process-termination.js';
import { freezeArtifactRequest, normalizeArtifactSpec, stageSelfBuildArtifacts } from './artifact-staging.js';
import { bootstrapNativeDependencies, dependencyBootstrapIsVerified, prepareProjectDependencies } from './native-dependency-bootstrap.js';
import {
  describeDependencyFailure,
  describeReleaseDependencyPlan,
  describeReleaseSourceIdentity,
  readProjectManifest,
  requiredDependencyNames,
  resolveReleaseDependencyPlan,
  resolveReleaseSourceIdentity,
} from './release-dependency-plan.js';
import { recordIsolationTelemetry } from '../worktree-run-isolation.js';
import { runAndroidPostBuildUpload, verifyAndroidAabArtifact } from './android-upload.js';
import {
  LEGACY_VERIFICATION_NOT_RUN,
  VERIFICATION_FAILED,
  VERIFICATION_PASSED,
  applyBuiltInVerification,
  formatVerificationOutcome,
  isVerificationPass,
} from './build-verification-result.js';
import { verifyMacBuild } from './mac-build-verifier.js';
import { verifyApkSignature } from './apk-signature-verifier.js';
import { verifyWindowsSigning } from './windows-authenticode-verifier.js';
import { startDirectCommand, validateCommandSpecV1 } from '../direct-command-engine.js';
import {
  createReleaseExecSpec,
  RELEASE_ARTIFACT_PATH_ARG,
  releaseCommandAuthority,
  releaseCommandState,
  releaseCommandToExecSpec,
  resolveNpmInvocation,
} from './release-command.js';
import { deriveBuildArtifactManifest } from './artifact-retention.js';
import {
  readSigningReport,
  recordArtifactSigningOutcomes,
  stampArtifactSigning,
  summarizeArtifactSigning,
} from './artifact-signing-outcome.js';
import { isAsarPathSegment, withoutAsar } from '../no-asar-fs.js';
import { runMobileReleasePipeline, verifyRetainedMobileUpload } from '../mobile-release-pipeline.js';
import { assertReleaseNotesReady } from '../release-notes.js';
import { deriveIosReleaseStateFromHistory, resolveIosReleaseNumbers } from '../appstore.js';
import {
  capturePinnedBuildSourceSnapshot,
  cleanupBuildSnapshotWorkspace,
  createBuildSnapshotWorkspaceInWorker,
  validateBuildSourceSnapshot,
} from './build-source-snapshot.js';

const BUILD_LOG_MAX_TAIL_BYTES = 256 * 1024;
const BUILD_LOG_MAX_BYTES = 8 * 1024 * 1024;
const COMMAND_OUTPUT_CAPTURE_BYTES = 128 * 1024;
// Cancellation grace/escalation timings. Separate, by design, from
// SELF_BUILD_TIMEOUT_OUTCOME, which is the self-build execution deadline.
const BUILD_CANCEL_GRACE_MS = BUILD_CANCELLATION_GRACE_POLICY.graceMs;
const BUILD_CANCEL_FORCE_WAIT_MS = BUILD_CANCELLATION_GRACE_POLICY.forceWaitMs;
const BUILD_CANCEL_POLL_MS = BUILD_CANCELLATION_GRACE_POLICY.pollMs;
const NON_TERMINAL_QUEUE_STATUSES = [
  'pending',
  // 'pending_approval' intentionally excluded: approval-gated rows are inert
  // until a human approves them, so they cannot race a self-build. Caveat:
  // approving a prompt DURING a self-build can still start work — the deeper
  // fix is to hold approvals while a self-build runs.
  'running',
  'waiting',
  'awaiting_input',
  'needs_input',
  'retrying',
];

const activeBuilds = new Map();

setFileLockBuildOwnerActiveResolver((ownerId) => {
  try { return buildOwnerIsActive(ownerId); } catch { return true; }
});

function safeLog(log, message) {
  try {
    if (typeof log === 'function') log(message);
  } catch {}
}

function safeWarn(log, message) {
  try {
    if (typeof log?.warn === 'function') log.warn(message);
    else if (typeof log === 'function') log(`[warn] ${message}`);
  } catch {}
}

function nowSql() {
  return new Date().toISOString();
}

function sanitizeSlug(slug) {
  return String(slug || 'project').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'project';
}

function readProjectVersion(projectRoot) {
  try {
    const pkgPath = join(projectRoot, 'package.json');
    if (!existsSync(pkgPath)) return null;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    return version || null;
  } catch {
    return null;
  }
}

function isCanonicalCapacitorMobileRelease(projectRoot, targetConfig) {
  if (targetConfig?.kind !== 'ipa' && targetConfig?.kind !== 'aab' && targetConfig?.kind !== 'apk') return false;
  try {
    const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
    const dependencies = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    return !!dependencies['@capacitor/cli'];
  } catch {
    return false;
  }
}

function activeBuildKey(project, target) {
  return `${String(project || '').trim()}:${String(target || '').trim()}`;
}

function buildsLogDir() {
  const dir = join(logsDir, 'builds');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function generateBuildId(db = getDb()) {
  for (let i = 0; i < 10; i++) {
    const candidate = String(BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)));
    const existing = db.prepare('SELECT 1 FROM builds WHERE id = ?').get(candidate);
    if (!existing) return candidate;
  }
  throw new Error('Could not allocate a build id.');
}

function clipOutput(value) {
  const text = String(value || '');
  if (Buffer.byteLength(text, 'utf8') <= COMMAND_OUTPUT_CAPTURE_BYTES) return text;
  const buf = Buffer.from(text, 'utf8');
  return buf.subarray(buf.length - COMMAND_OUTPUT_CAPTURE_BYTES).toString('utf8');
}

function appendLog(stream, text) {
  stream.write(String(text || ''));
}

function rebaseSnapshotPath(value, sourceRoot, workspaceRoot) {
  if (typeof value !== 'string' || !isAbsolute(value)) return value;
  const rel = relative(resolve(sourceRoot), resolve(value));
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) return value;
  return resolve(workspaceRoot, rel);
}

function rebaseSnapshotCommandRecord(record, sourceRoot, workspaceRoot) {
  if (!record?.spec) return record;
  return {
    ...record,
    spec: {
      ...record.spec,
      executable: rebaseSnapshotPath(record.spec.executable, sourceRoot, workspaceRoot),
      args: Array.isArray(record.spec.args)
        ? record.spec.args.map(value => rebaseSnapshotPath(value, sourceRoot, workspaceRoot))
        : record.spec.args,
    },
  };
}

function rebaseSnapshotReleaseConfig(config, targetId, sourceRoot, workspaceRoot) {
  const rebaseRecords = records => Object.fromEntries(
    Object.entries(records || {}).map(([role, record]) => [role, rebaseSnapshotCommandRecord(record, sourceRoot, workspaceRoot)]),
  );
  const target = config?.targets?.[targetId];
  const rebasedTarget = target ? { ...target, commandRecords: rebaseRecords(target.commandRecords) } : target;
  return {
    config: {
      ...config,
      commandRecords: rebaseRecords(config?.commandRecords),
      targets: { ...(config?.targets || {}), ...(target ? { [targetId]: rebasedTarget } : {}) },
    },
    targetConfig: rebasedTarget,
  };
}

function createBoundedBuildLogStream(logPath, maxBytes = BUILD_LOG_MAX_BYTES) {
  const file = createWriteStream(logPath, { flags: 'a' });
  let written = 0;
  let truncated = false;
  return {
    write(value) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''), 'utf8');
      const remaining = Math.max(0, maxBytes - written);
      if (remaining > 0) {
        const accepted = chunk.subarray(0, remaining);
        written += accepted.length;
        file.write(accepted);
      }
      if (chunk.length > remaining && !truncated) {
        truncated = true;
        file.write('\n[typed-output] build log truncated; process pipes continue draining.\n');
      }
      return remaining > 0;
    },
    end() { file.end(); },
    get bytesWritten() { return written; },
    get outputTruncated() { return truncated; },
  };
}

export function redactBuildOutput(value, secrets = []) {
  let text = String(value || '');
  for (const secret of secrets.filter(Boolean).sort((a, b) => String(b).length - String(a).length)) {
    text = text.split(String(secret)).join('[REDACTED]');
  }
  return text;
}

function createRedactingLogWriter(logStream, secrets = []) {
  const values = secrets.filter(Boolean).map(String);
  let pending = '';

  const write = (text, flush = false) => {
    if (!values.length) return appendLog(logStream, text);
    pending += String(text || '');
    let output = '';
    while (pending) {
      const matched = values.find(secret => pending.endsWith(secret));
      if (matched) {
        pending = pending.slice(0, -matched.length);
        output += '[REDACTED]';
        continue;
      }
      const keep = flush ? 0 : Math.max(0, ...values.map(secret => {
        const limit = Math.min(secret.length - 1, pending.length);
        for (let size = limit; size > 0; size -= 1) {
          if (pending.endsWith(secret.slice(0, size))) return size;
        }
        return 0;
      }));
      const emitLength = pending.length - keep;
      if (emitLength <= 0) break;
      output += pending.slice(0, emitLength);
      pending = pending.slice(emitLength);
    }
    if (output) appendLog(logStream, output);
  };

  return { write, flush: () => write('', true) };
}

// #8053 - targetConfig.platform names the BUILD HOST (release-detect proposes a
// Capacitor Android target as platform 'win' and the iOS target as 'mac'), not
// the platform the artifact is signed for. Build settings offers iOS and Android
// signing rows, which a host-keyed lookup never read for those targets. A mobile
// artifact kind now selects its mobile signing block when one is configured, and
// keeps the host block as the fallback that existing configs rely on.
const MOBILE_SIGNING_PLATFORM_BY_KIND = Object.freeze({ ipa: 'ios', aab: 'android', apk: 'android' });

function isSigningEnvMap(env) {
  return Boolean(env) && typeof env === 'object' && !Array.isArray(env);
}

export function signingPlatformFor(targetConfig, config) {
  const host = String(targetConfig?.platform || '').trim() || null;
  const mobile = MOBILE_SIGNING_PLATFORM_BY_KIND[String(targetConfig?.kind || '').trim().toLowerCase()] || null;
  if (mobile && isSigningEnvMap(config?.signing?.[mobile]?.env)) return mobile;
  return host;
}

function signingSpecFor(targetConfig, config) {
  const platform = signingPlatformFor(targetConfig, config);
  return platform ? config?.signing?.[platform] : undefined;
}

export function resolveSigningEnv({ targetConfig, config, getSecretFn = getSecret } = {}) {
  const signing = signingSpecFor(targetConfig, config);
  if (!signing?.env || typeof signing.env !== 'object' || Array.isArray(signing.env)) {
    return { env: null, secrets: [], configured: false };
  }
  try {
    const env = {};
    const secrets = [];
    for (const [envName, source] of Object.entries(signing.env)) {
      const vaultService = typeof source === 'string' ? source : source?.vault;
      const secret = String(getSecretFn(vaultService) || '').trim();
      if (!secret) return { env: null, secrets: [], configured: true };
      env[envName] = secret;
      secrets.push(secret);
    }
    return { env, secrets, configured: true };
  } catch {
    return { env: null, secrets: [], configured: true };
  }
}

export function shouldAutoPublishTarget(config, targetId) {
  const publish = config?.publish;
  if (publish?.provider !== 'github' || publish?.draft === false) return false;
  return Array.isArray(publish.autoTargets) && publish.autoTargets.includes(targetId);
}

/**
 * One shared desktop draft-publication path for regular and isolated self-build
 * lifecycles. Callers persist the same verified build contract before the
 * publisher inspects it; no lifecycle owns a second copy of publication logic.
 */
export async function publishVerifiedDesktopBuild({
  db,
  buildId,
  project,
  projectRoot,
  targetId,
  config,
  node = 'local',
  log = null,
  logStream,
  status,
  buildFields,
  versionRecordState = null,
  startPublishDraftFn = null,
} = {}) {
  if (status !== 'succeeded' || !shouldAutoPublishTarget(config, targetId)) return { status, published: false };
  updateBuild(db, buildId, buildFields);
  if (['unrecorded', 'unpublishable'].includes(String(versionRecordState || '').toLowerCase())) {
    appendLog(logStream, '[dispatch] automatic publishing skipped because no commit records this built version. The build remains successful.\n');
    return { status, published: false, skipped: 'version-unrecorded' };
  }

  appendLog(logStream, '\n[dispatch] verified build; creating or joining the GitHub draft release.\n');
  const startPublishDraft = startPublishDraftFn || (await import('./publish-runner.js')).startPublishDraft;
  const publish = await startPublishDraft({ buildId, config, projectRoot, localNode: node, db, log });
  if (!publish.ok) {
    appendLog(logStream, `[dispatch-build-error] Draft publish was not started: ${publish.error}\n`);
    updateBuild(db, buildId, { publish_state: 'failed' });
    appendLog(logStream, '[dispatch] build remains successful; draft publishing can be retried separately.\n');
    return { status, published: false, error: publish.error };
  }
  const published = await publish.promise;
  if (!published.ok) {
    appendLog(logStream, `[dispatch-build-error] Draft publish failed: ${published.error || 'unknown error'}\n`);
    updateBuild(db, buildId, { publish_state: 'failed' });
    appendLog(logStream, '[dispatch] build remains successful; draft publishing can be retried separately.\n');
    return { status, published: false, error: published.error || 'unknown error' };
  }
  appendLog(logStream, `[dispatch] draft release ready: ${published.publish_url || 'GitHub release URL unavailable'}\n`);
  return { status, published: true, publishUrl: published.publish_url || null };
}

function regularBuildProcessStartMarker(pid, platform = process.platform) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  if (platform === 'win32') {
    return null; // fail closed; Windows identity inspection is async
  }
  if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${numeric}/stat`, 'utf8').trim();
      const fieldsAfterCommand = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
      const startTicks = fieldsAfterCommand[19];
      return startTicks ? `linux-start-ticks:${startTicks}` : null;
    } catch {
      return null;
    }
  }
  const probe = spawnSync('ps', ['-p', String(numeric), '-o', 'lstart='], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  const marker = String(probe.stdout || '').trim().replace(/\s+/g, ' ');
  return probe.status === 0 && marker ? marker : null;
}

function pidIsAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function processTargetIsAlive({ pid, processGroup = false } = {}) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  if (processGroup && process.platform !== 'win32') {
    try {
      process.kill(-numeric, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  }
  return pidIsAlive(numeric);
}

async function waitForProcessTargetExit(processRef, {
  timeoutMs,
  pollMs = BUILD_CANCEL_POLL_MS,
  isAlive = processTargetIsAlive,
} = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  do {
    if (!isAlive(processRef)) return true;
    await new Promise(resolveWait => setTimeout(resolveWait, Math.max(10, Number(pollMs) || BUILD_CANCEL_POLL_MS)));
  } while (Date.now() < deadline);
  return !isAlive(processRef);
}

function requestGracefulProcessStop(processRef, { log = null, platform = process.platform } = {}) {
  const pid = Number(processRef?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'win32') {
    // taskkill without /F is Windows' available non-forceful termination
    // request. It may not stop console/build tools, so cancellation polls and
    // escalates to the existing taskkill /F /T primitive when necessary.
    try {
      execFileSync('taskkill', ['/T', '/PID', String(pid)], { stdio: 'pipe', timeout: 5_000, windowsHide: true });
      safeLog(log, `[dispatch-cancel] requested non-forceful Windows process-tree stop pid=${pid}`);
      return true;
    } catch (error) {
      safeLog(log, `[dispatch-cancel] non-forceful Windows stop failed pid=${pid}: ${error?.message || error}`);
      return false;
    }
  }
  try {
    if (processRef.processGroup) process.kill(-pid, 'SIGTERM');
    else if (processRef.child) processRef.child.kill('SIGTERM');
    else process.kill(pid, 'SIGTERM');
    safeLog(log, `[dispatch-cancel] sent SIGTERM ${processRef.processGroup ? 'to process group ' : 'to pid '}${pid}`);
    return true;
  } catch (error) {
    safeLog(log, `[dispatch-cancel] SIGTERM failed pid=${pid}: ${error?.message || error}`);
    return false;
  }
}

function killProcessTree(pid, child, label = '', { log = null, processGroup = false } = {}) {
  if (!pid && !child) return false;
  let killed = false;
  if (process.platform === 'win32' && pid) {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'pipe', timeout: 5000 });
      killed = true;
      safeLog(log, `[dispatch-kill] forced Windows process-tree termination pid=${pid} label=${label || 'command'}`);
    } catch (error) {
      safeLog(log, `[dispatch-kill] taskkill /F /T failed pid=${pid} label=${label || 'command'}: ${error?.message || error}`);
    }
  } else {
    try {
      if (pid && processGroup) process.kill(-Number(pid), 'SIGKILL');
      else if (pid) process.kill(Number(pid), 'SIGKILL');
      else child?.kill('SIGKILL');
      killed = true;
      safeLog(log, `[dispatch-kill] sent SIGKILL ${processGroup ? 'to process group ' : 'to pid '}${pid || child?.pid} label=${label || 'command'}`);
    } catch (error) {
      safeLog(log, `[dispatch-kill] SIGKILL failed pid=${pid || child?.pid} label=${label || 'command'}: ${error?.message || error}`);
    }
  }
  return killed;
}

function signingEnvironmentDescriptors(targetConfig, config) {
  const env = signingSpecFor(targetConfig, config)?.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
  return Object.fromEntries(Object.entries(env).map(([name, source]) => [
    name,
    {
      kind: 'secretRef',
      service: String(typeof source === 'string' ? source : source?.vault || '').trim(),
      // Signing credentials degrade gracefully — a target with a signing block
      // pointing at a vault service that isn't configured on this node still
      // builds (unsigned, or via its own local notarization env file) rather
      // than dying before spawn. Every other secretRef stays fail-closed.
      optional: true,
    },
  ]));
}

function signingCaptureEnvironment(logPath) {
  const reportPath = `${String(logPath || '')}.signing.json`;
  return { reportPath, environment: { ORBIT_SIGNING_REPORT_PATH: reportPath } };
}

function captureSigningOutcomes({ artifacts, platform, signingPlatform = platform, config, droppedSecrets, reportPath }) {
  const outcomes = recordArtifactSigningOutcomes({
    artifacts,
    platform,
    signingConfigured: Boolean(config?.signing?.[signingPlatform]?.env),
    droppedSecrets,
    report: readSigningReport(reportPath),
  });
  return {
    artifacts: stampArtifactSigning(artifacts, outcomes),
    signingOutcomes: outcomes,
  };
}

function persistSigningOutcomes(artifactManifest, signingCapture, { platform, signingPlatform = platform, config, droppedSecrets }) {
  const captured = captureSigningOutcomes({
    artifacts: artifactManifest,
    platform,
    signingPlatform,
    config,
    droppedSecrets,
    reportPath: signingCapture.reportPath,
  });
  return captured;
}

function logDroppedSigningSecrets(logStream, log, platform, droppedSecrets) {
  if (!Array.isArray(droppedSecrets) || !droppedSecrets.length) return;
  const degradation = platform === 'mac'
    ? 'mac release will use its local notarization env file'
    : 'build will be unsigned';
  for (const { name, service } of droppedSecrets) {
    const message = `[dispatch] signing env ${name} references missing vault service '${service}' — ${degradation}.\n`;
    appendLog(logStream, message);
    safeLog(log, message.trim());
  }
}

function explicitRuntimeEnvironment(source = {}) {
  const set = {};
  for (const [name, value] of Object.entries(source || {})) {
    if (name === 'PATH' || value === undefined || value === null) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const upperName = name.toUpperCase();
    if (upperName === 'NODE_PATH' && value !== '') continue;
    if (['NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'PYTHONPATH', 'PYTHONHOME'].includes(upperName)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      set[name] = { kind: 'literal', value: String(value) };
    }
  }
  return set;
}

function dependencyBootstrapCommandEnvironment(source = {}, isolatedVariables = {}) {
  const environment = { ...isolatedVariables };
  for (const name of ['npm_config_ignore_scripts', 'ELECTRON_RUN_AS_NODE', 'NODE_PATH']) {
    if (Object.hasOwn(source, name)) environment[name] = source[name];
  }
  return environment;
}

function executionSpec(commandRecord, authority, {
  timeoutMs,
  environment = {},
  signing = {},
} = {}) {
  const base = releaseCommandToExecSpec(commandRecord, authority);
  const artifactPath = String(environment?.ORBIT_ARTIFACT_PATH || '').trim();
  const needsArtifactPath = base.args.includes(RELEASE_ARTIFACT_PATH_ARG);
  if (needsArtifactPath && !artifactPath) {
    const error = new Error('The verifier requires an artifact path, but no built artifact was available.');
    error.code = 'artifact_path_missing';
    throw error;
  }
  return validateCommandSpecV1({
    ...base,
    args: base.args.map(arg => arg === RELEASE_ARTIFACT_PATH_ARG ? artifactPath : arg),
    timeout: {
      ...base.timeout,
      milliseconds: Math.min(base.timeout.milliseconds, Math.max(100, Number(timeoutMs) || base.timeout.milliseconds)),
    },
    environment: {
      inherit: 'orbit-safe-v1',
      set: {
        ...base.environment.set,
        ...explicitRuntimeEnvironment(environment),
        ...signing,
      },
      unset: [...base.environment.unset],
    },
  });
}

export async function runReleaseCommand(commandRecord, {
  authority,
  timeoutMs,
  logStream,
  label,
  project,
  requestKey,
  environment = {},
  signing = {},
  getSecretFn = getSecret,
  processController = null,
  audit = null,
  signal = null,
} = {}) {
  const state = releaseCommandState(commandRecord, authority);
  if (!state.executable) {
    const code = state.approvalRequired ? 'command_approval_required' : (state.disabledReason || 'command_validation_failed');
    return {
      exitCode: null,
      timedOut: false,
      error: code,
      stdout: '',
      stderr: '',
      typedResult: {
        resultVersion: 1,
        outcome: code === 'command_platform_incompatible' ? code : 'failed_to_spawn',
        error: { code, message: 'The release command is inactive or invalid.' },
      },
    };
  }
  const spec = executionSpec(state.record, authority, { timeoutMs, environment, signing });
  appendLog(logStream, `\n[typed-command] role=${label || state.role} mode=${state.mode} argvCount=${spec.args.length}\n`);
  const auditSink = (evidence) => {
    if (typeof audit === 'function') audit(evidence);
    appendLog(logStream, `[typed-audit] ${JSON.stringify(evidence)}\n`);
  };
  const handle = await startDirectCommand({
    spec,
    authority,
    requestKey,
    project,
    site: `release-build:${label || state.role}`,
    sourceEnvironment: { ...process.env, ...environment },
    resolveSecret: ({ service }) => getSecretFn(service),
    onStdout: chunk => appendLog(logStream, chunk),
    onStderr: chunk => appendLog(logStream, chunk),
    audit: auditSink,
  });
  if (signal?.aborted) void handle.cancel();
  else signal?.addEventListener?.('abort', () => { void handle.cancel(); }, { once: true });
  await processController?.register(handle.child, label || state.role, logStream, handle);
  const typedResult = await handle.result;
  appendLog(logStream, `\n[typed-result] role=${label || state.role} outcome=${typedResult.outcome} exit=${typedResult.exitCode ?? 'null'} truncated=${typedResult.outputTruncated === true}\n`);
  // A non-exit outcome (executable_missing, unsafe_executable, node_unavailable, ...)
  // used to propagate its bare machine code as the error string, so the dispatch UI
  // showed a naked token like "executable_missing" and NOTHING was written to any log
  // on either node. The engine already carries a plain-language sentence alongside the
  // code (direct-command-engine.js:803) — prefer it, and record the failure here so a
  // rejected command leaves a trail in the build log instead of only on screen.
  const failureCode = ['completed', 'nonzero_exit'].includes(typedResult.outcome)
    ? null
    : (typedResult.error?.code || typedResult.outcome);
  if (failureCode) {
    const failureMessage = typedResult.error?.message || '';
    appendLog(
      logStream,
      `[typed-failure] role=${label || state.role} code=${failureCode}`
      + `${failureMessage ? ` reason=${failureMessage}` : ''}\n`,
    );
  }
  return {
    exitCode: typedResult.exitCode,
    signal: typedResult.signal,
    timedOut: typedResult.timedOut === true,
    error: failureCode
      ? (typedResult.error?.message
        ? `${typedResult.error.message} (${failureCode})`
        : failureCode)
      : null,
    stdout: clipOutput(typedResult.stdout),
    stderr: clipOutput(typedResult.stderr),
    typedResult,
    handle,
  };
}

function pathInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeRelPath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function globToRegExp(glob) {
  let re = '';
  const normalized = normalizeRelPath(glob);
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        re += '.*';
        i++;
        if (normalized[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

function staticGlobBase(pattern) {
  const normalized = normalizeRelPath(pattern);
  const globIndex = normalized.search(/[*?]/);
  const prefix = globIndex === -1 ? normalized : normalized.slice(0, globIndex);
  const slash = prefix.lastIndexOf('/');
  if (slash === -1) return '.';
  return prefix.slice(0, slash) || '.';
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && !isAsarPathSegment(full)) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const RESTART_MANAGER_PID_SCRIPT = [
  'Add-Type @"',
  'using System; using System.Runtime.InteropServices;',
  'public static class OrbitRestartManager {',
  ' [StructLayout(LayoutKind.Sequential)] public struct Proc { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME started; }',
  ' [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Info { public Proc Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string App; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service; public uint Type; public uint Status; public uint Session; [MarshalAs(UnmanagedType.Bool)] public bool Restartable; }',
  ' [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint handle, int flags, System.Text.StringBuilder key);',
  ' [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint handle);',
  ' [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint handle, uint files, string[] names, uint apps, IntPtr processes, uint services, string[] serviceNames);',
  ' [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Info[] list, ref uint reasons);',
  ' public static Info[] Holders(string path) { uint h; var key=new System.Text.StringBuilder(64); if (RmStartSession(out h,0,key)!=0) return new Info[0]; try { if(RmRegisterResources(h,1,new[]{path},0,IntPtr.Zero,0,null)!=0)return new Info[0]; uint n=0,c=0,r=0; int x=RmGetList(h,out n,ref c,null,ref r); if(x!=234 && x!=0)return new Info[0]; c=n; var a=new Info[c]; x=RmGetList(h,out n,ref c,a,ref r); return a; } finally { RmEndSession(h); } }',
  '}',
  '"@; [OrbitRestartManager]::Holders($orbitLockPath) | ForEach-Object { $processPath=$null; try { $processPath=(Get-CimInstance Win32_Process -Filter ("ProcessId = " + $_.Process.pid) -ErrorAction Stop).ExecutablePath } catch {}; [PSCustomObject]@{ pid=$_.Process.pid; name=$_.App; path=$processPath } } | ConvertTo-Json -Compress',
].join('\n');

function powershellSingleQuote(value) {
  return `'${String(value || '').replace(/'/g, "''")}'`;
}

export function findWindowsLockingProcesses(filePath, {
  platform = process.platform,
  spawn = spawnSync,
  log = null,
} = {}) {
  if (platform !== 'win32') return [];
  try {
    const command = `$orbitLockPath=${powershellSingleQuote(filePath)};${RESTART_MANAGER_PID_SCRIPT}`;
    const result = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    if (result.error || result.status !== 0) {
      const exit = result.status === null || result.status === undefined ? 'spawn-error' : result.status;
      const stderr = String(result.stderr || '').trim() || String(result.error?.message || 'no stderr');
      safeWarn(log, `[build-lock] Restart Manager detector failed exit=${exit}: ${stderr}`);
      return null;
    }
    const parsed = JSON.parse(String(result.stdout || '[]'));
    return (Array.isArray(parsed) ? parsed : [parsed])
      .map(holder => ({
        pid: Number(holder?.pid),
        name: String(holder?.name || '').trim(),
        path: String(holder?.path || '').trim(),
      }))
      .filter(holder => Number.isInteger(holder.pid) && holder.pid > 0);
  } catch (error) {
    safeWarn(log, `[build-lock] Restart Manager detector failed: ${error?.message || error}`);
    return null;
  }
}

export function isOrbitLockHolder(holder) {
  const imagePath = typeof holder === 'string' ? holder : holder?.path;
  const normalized = String(imagePath || '').replace(/\\/g, '/').toLowerCase();
  const isOrbitCheckout = /(?:^|\/)orbit(?:\/|$)/.test(normalized);
  return /(?:^|\/)orbit(?: by sivants)?\.exe$/.test(normalized)
    || (isOrbitCheckout && /(?:^|\/)node_modules\/electron\/dist\/electron\.exe$/.test(normalized));
}

function describeLockHolders(holders, { detectorFailed = false } = {}) {
  if (detectorFailed) {
    return {
      pidText: ' The lock holder could not be identified because the Windows Restart Manager detector failed; see the build log for the exit code and stderr.',
      allOrbit: false,
    };
  }
  if (!holders.length) return { pidText: ' The file is locked by an unidentified process.', allOrbit: false };
  const described = holders.map(({ pid, name, path }) => {
    const image = path || name;
    if (!image) return `unidentified process (PID ${pid})`;
    const basename = image.replace(/\\/g, '/').split('/').pop();
    return `${basename} (PID ${pid})`;
  });
  const allOrbit = holders.every(holder => isOrbitLockHolder(holder));
  return {
    pidText: ` Holding process${described.length === 1 ? '' : 'es'}: ${described.join(', ')}.`,
    allOrbit,
  };
}

/**
 * Electron Builder removes win-unpacked before packaging. Probe its app.asar
 * with a rename (the Windows delete-share check) before spawning the builder,
 * then remove any husk a previous interrupted/locked attempt left behind.
 *
 * A build failure may name only the cause it has actually established. In
 * particular, the quit-delete-relaunch remedy is allowed only when every
 * identified lock holder is an Orbit process; otherwise name the known holder(s)
 * and give the operator the next diagnostic step without attributing the lock to Orbit.
 */
export function preflightOrbitSelfBuildOutput(projectRoot, {
  outputDir = join(projectRoot, 'dist'),
  platform = process.platform,
  rename = renameSync,
  remove = rmSync,
  exists = existsSync,
  lockingProcesses = findWindowsLockingProcesses,
  log = null,
} = {}) {
  if (platform !== 'win32') return { ok: true, skipped: true };
  const unpacked = join(outputDir, 'win-unpacked');
  const asar = join(unpacked, 'resources', 'app.asar');
  if (exists(asar)) {
    const probe = `${asar}.orbit-preflight-${process.pid}`;
    try {
      rename(asar, probe);
      rename(probe, asar);
    } catch (error) {
      // Best effort rollback in case a non-lock error occurred after the first rename.
      try { if (exists(probe) && !exists(asar)) rename(probe, asar); } catch {}
      const holders = lockingProcesses(asar, { log });
      const detectorFailed = holders === null;
      const { pidText, allOrbit } = describeLockHolders(holders || [], { detectorFailed });
      const nextStep = allOrbit
        ? ' Quit Orbit completely, delete dist\\win-unpacked while Orbit is closed, relaunch Orbit, then run the build again.'
        : ' Use Task Manager or Resource Monitor to find and close it, then try again.';
      const failure = new Error(`Orbit's previous build output is locked at ${asar}.${pidText}${nextStep}`);
      failure.code = 'orbit_self_build_output_locked';
      failure.pids = (holders || []).map(holder => holder.pid);
      failure.holders = holders || [];
      failure.detectorFailed = detectorFailed;
      failure.cause = error;
      throw failure;
    }
  }
  if (exists(unpacked)) withoutAsar(() => remove(unpacked, { recursive: true, force: true }));
  return { ok: true, outputDir, cleanedHusk: exists(unpacked) === false };
}

// #6976-follow-up: mobile release worktrees are detached `git worktree` checkouts, so any
// native project file the mobile project's .gitignore keeps out of version control (Android's
// gradle wrapper, generated launcher/splash resources, keystore.properties, local.properties,
// iOS Pods config, etc.) exists on disk in the canonical project folder but is absent from the
// worktree. Seed those files in — real copies only, and only where the worktree doesn't already
// have a git-tracked version of the same path.
const NATIVE_RELEASE_SEED_DIRS = ['android', 'ios'];
const NATIVE_RELEASE_SEED_EXCLUDED_DIRS = new Set(['build', '.gradle', '.idea', 'Pods', 'DerivedData', 'node_modules', '.git']);

function isExcludedNativeSeedFileName(name) {
  return name.endsWith('.iml');
}

function collectNativeFileSeeds(canonicalDir, worktreeDir, relSegments, plan, { existsFn = existsSync, readdirFn = readdirSync } = {}) {
  let entries;
  try {
    entries = readdirFn(canonicalDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    const nextSegments = relSegments.concat(name);
    if (entry.isDirectory()) {
      if (NATIVE_RELEASE_SEED_EXCLUDED_DIRS.has(name)) continue;
      collectNativeFileSeeds(join(canonicalDir, name), join(worktreeDir, name), nextSegments, plan, { existsFn, readdirFn });
      continue;
    }
    // Symlinks, sockets, etc. are deliberately not entry.isFile() and are skipped: we only
    // ever want to copy real file content, never re-create a link of any kind.
    if (!entry.isFile()) continue;
    if (isExcludedNativeSeedFileName(name)) continue;
    const destPath = join(worktreeDir, name);
    if (existsFn(destPath)) continue; // a tracked/checked-out file always wins over disk state
    plan.push({ relativePath: nextSegments.join('/'), sourcePath: join(canonicalDir, name), destPath });
  }
}

/**
 * Pure(ish) planning function: given a canonical project root and a target worktree root,
 * returns the list of native project files that should be copied into the worktree. Does not
 * touch the worktree — only reads the canonical tree and checks for existing worktree files.
 * Exported for unit testing against real temporary directories.
 */
export function planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot, nativeDirs = NATIVE_RELEASE_SEED_DIRS, existsFn = existsSync, readdirFn = readdirSync } = {}) {
  const plan = [];
  for (const dirName of nativeDirs) {
    const canonicalDir = join(canonicalRoot, dirName);
    if (!existsFn(canonicalDir)) continue;
    collectNativeFileSeeds(canonicalDir, join(worktreeRoot, dirName), [dirName], plan, { existsFn, readdirFn });
  }
  return plan;
}

/**
 * Applies the plan from planNativeReleaseFileSeeds: copies each file's real content into the
 * worktree (fs.copyFileSync — never a link) and logs one summary line naming the native
 * directories touched. Never logs a seeded file's contents; secrets like keystore.properties
 * and local.properties are copied silently along with everything else.
 */
export function seedMobileNativeReleaseFiles({
  canonicalRoot,
  worktreeRoot,
  nativeDirs = NATIVE_RELEASE_SEED_DIRS,
  log = null,
  existsFn = existsSync,
  readdirFn = readdirSync,
  mkdirFn = mkdirSync,
  copyFn = copyFileSync,
} = {}) {
  const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot, nativeDirs, existsFn, readdirFn });
  if (plan.length === 0) return { seeded: 0, dirs: [] };
  const dirsSeeded = new Set();
  for (const { sourcePath, destPath, relativePath } of plan) {
    try {
      mkdirFn(dirname(destPath), { recursive: true });
      copyFn(sourcePath, destPath);
    } catch (error) {
      // Never interpolate file contents here — only the relative path, which is not secret.
      throw new Error(`Failed to seed native mobile release file "${relativePath}" into the release worktree: ${error?.message || error}`);
    }
    dirsSeeded.add(relativePath.split('/')[0]);
  }
  const dirs = Array.from(dirsSeeded).sort();
  if (log) appendLog(log, `[dispatch] Seeded ${plan.length} native file(s) into the mobile release worktree (${dirs.join(', ')}).\n`);
  return { seeded: plan.length, dirs };
}

const MOBILE_RELEASE_ENV_FILES = ['.env', '.env.local', '.env.production', '.env.production.local'];

/**
 * Copies untracked root Vite/mobile env files (for example .env.local holding
 * VITE_RC_IOS_API_KEY) as real files into a detached mobile release worktree,
 * without overwriting git-tracked files or following symlinks. Never logs contents.
 */
export function seedMobileReleaseEnvFiles({
  canonicalRoot,
  worktreeRoot,
  envFiles = MOBILE_RELEASE_ENV_FILES,
  log = null,
  existsFn = existsSync,
  lstatFn = lstatSync,
  copyFn = copyFileSync,
} = {}) {
  const seededFiles = [];
  for (const name of envFiles) {
    const sourcePath = join(canonicalRoot, name);
    const destPath = join(worktreeRoot, name);
    if (!existsFn(sourcePath) || existsFn(destPath)) continue;
    let stat;
    try {
      stat = lstatFn(sourcePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    try {
      copyFn(sourcePath, destPath);
    } catch (error) {
      throw new Error(`Failed to seed mobile release env file "${name}" into the release worktree: ${error?.message || error}`);
    }
    seededFiles.push(name);
  }
  if (seededFiles.length > 0 && log) {
    appendLog(log, `[dispatch] Seeded ${seededFiles.length} mobile env file(s) into the release worktree (${seededFiles.join(', ')}).\n`);
  }
  return { seeded: seededFiles.length, files: seededFiles };
}

export function isTaggedMobileSourceRef(ref) {
  const value = String(ref || '').trim();
  return /^refs\/tags\/v\d+\.\d+\.\d+$/.test(value)
    || /^refs\/orbit\/release-pending\/[A-Za-z0-9._-]{6,200}$/.test(value);
}

function sha512File(file) {
  const hash = createHash('sha512');
  return new Promise((resolveHash, rejectHash) => {
    const stream = createReadStream(file);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

export async function resolveArtifacts(projectRoot, patterns) {
  const root = resolve(projectRoot);
  const out = [];
  const seen = new Set();
  for (const pattern of patterns || []) {
    const normalized = normalizeRelPath(pattern);
    const parts = normalized.split('/').filter(Boolean);
    if (!normalized || isAbsolute(pattern) || parts.includes('..')) {
      throw new Error(`Artifact pattern escapes project root: ${pattern}`);
    }
    const base = resolve(root, staticGlobBase(normalized));
    if (!pathInside(root, base)) throw new Error(`Artifact pattern escapes project root: ${pattern}`);
    const rx = globToRegExp(normalized);
    for (const file of walkFiles(base)) {
      const resolved = resolve(file);
      if (!pathInside(root, resolved)) throw new Error(`Artifact path escapes project root: ${file}`);
      const rel = normalizeRelPath(relative(root, resolved));
      if (!rx.test(rel) || seen.has(resolved)) continue;
      const stat = statSync(resolved);
      const sha512 = await sha512File(resolved);
      seen.add(resolved);
      out.push({ path: resolved, relativePath: rel, size: stat.size, sha512 });
    }
  }
  return out;
}

function writeReleaseNotes(project, buildId, stdout, projectRoot) {
  const text = String(stdout || '').trim();
  if (text) {
    const candidate = resolve(projectRoot, text);
    if (existsSync(candidate)) {
      const canonical = realpathSync(candidate);
      if (pathInside(realpathSync(projectRoot), canonical)) return canonical;
    }
    if (existsSync(text)) {
      const resolved = realpathSync(text);
      if (pathInside(realpathSync(projectRoot), resolved)) return resolved;
    }
  }
  const notesPath = join(buildsLogDir(), `${sanitizeSlug(project)}-${buildId}-notes.md`);
  const notes = String(stdout || '')
    .split(/\r?\n/)
    .filter(line => !/^\s*\[(?:release-notes|exit|dispatch)\]\s*/i.test(line))
    .join('\n')
    .trim();
  writeFileSync(notesPath, notes, 'utf8');
  return notesPath;
}

export function hasActiveBuild(project, target = null) {
  const slug = String(project || '').trim();
  if (target !== null && target !== undefined) return activeBuilds.has(activeBuildKey(slug, target));
  for (const key of activeBuilds.keys()) {
    if (key === slug || key.startsWith(`${slug}:`)) return true;
  }
  return false;
}

export function getLiveBuildStatus(buildId) {
  for (const entry of activeBuilds.values()) {
    if (String(entry.buildId) === String(buildId)) return { running: true, startedAt: entry.startedAt };
  }
  return { running: false };
}

export function orbitQueueHasNonTerminalRows(db = getDb()) {
  const placeholders = NON_TERMINAL_QUEUE_STATUSES.map(() => '?').join(',');
  const row = db.prepare(`SELECT COUNT(*) AS count FROM prompts WHERE project = ? AND status IN (${placeholders})`)
    .get('orbit', ...NON_TERMINAL_QUEUE_STATUSES);
  return Number(row?.count || 0) > 0;
}

function withImmediateTransaction(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn).immediate();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  }
}

export function acquireOrbitSelfBuildLock({ buildId, db = getDb(), log = null } = {}) {
  const ownerId = `dispatch-build:${buildId}`;
  let lock = null;
  try {
    return withImmediateTransaction(db, () => {
      // Preserve the original all-non-terminal-rows-idle gate exactly. The
      // alternate path is only available while the authoritative dispatch
      // pause is held and no Orbit prompt is already running.
      const queueIsIdle = !orbitQueueHasNonTerminalRows(db);
      const pauseState = queueIsIdle ? null : getManualQueuePauseStateWithDb(db);
      const runningRows = queueIsIdle ? 0 : Number(db.prepare(
        "SELECT COUNT(*) AS count FROM prompts WHERE project = ? AND status = 'running'",
      ).get('orbit')?.count || 0);
      const pausedWithNoRunningWork = pauseState?.paused === true && runningRows === 0;
      if (!queueIsIdle && !pausedWithNoRunningWork) {
        return {
          ok: false,
          error: 'Orbit cannot build itself while queue work is active. Pause the queue and wait for running work to finish, then retry.',
        };
      }

      // Keep the check and lock creation inside the same SQLite IMMEDIATE
      // transaction used by queue pause/resume and claim operations. A resume
      // or claim cannot commit between validating the alternate path and
      // acquiring the self-build lock.
      lock = createFileLock({
        project: 'orbit',
        pattern: 'src/**',
        reason: `Dispatch self-build ${buildId}`,
        ownerId,
      });
      safeLog(log, `[dispatch] acquired Orbit self-build src/** lock owner=${ownerId}`);
      return { ok: true, ownerId, lock };
    });
  } catch (error) {
    if (lock) releaseFileLocksByOwner(ownerId, { log });
    throw error;
  }
}

export function releaseOrbitSelfBuildLock(ownerId, { log = null } = {}) {
  return releaseFileLocksByOwner(ownerId, { log });
}

function insertRunningBuild(db, row) {
  db.prepare(`
    INSERT INTO builds
      (id, project, version, platform, target, kind, node, source_node_id, target_node_id,
       started_at, finished_at, status,
       artifact_manifest, verify_result, verify_output, release_notes_path,
       publish_state, publish_url, upload_intent, upload_outcome, upload_message, log_path)
    VALUES
      (@id, @project, NULL, @platform, @target, @kind, @node, @source_node_id, @target_node_id,
       @started_at, NULL, @status,
       '[]', NULL, NULL, NULL, 'none', NULL, @upload_intent, NULL, NULL, @log_path)
  `).run({
    source_node_id: row.source_node_id ?? null,
    target_node_id: row.target_node_id ?? null,
    ...row,
    status: row.status || 'running',
  });
}

export function recordReleaseBuildFailure({
  project,
  target,
  platform = 'unknown',
  kind = 'unknown',
  node = 'unknown',
  sourceNodeId = null,
  targetNodeId = null,
  error,
  code = 'build_preflight_failed',
  statusCode = 400,
  db = getDb(),
} = {}) {
  const buildId = generateBuildId(db);
  const logPath = join(buildsLogDir(), `${sanitizeSlug(project || 'project')}-${buildId}.log`);
  insertRunningBuild(db, {
    id: buildId,
    project: String(project || 'unknown'),
    platform: String(platform || 'unknown'),
    target: String(target || platform || 'unknown'),
    kind: String(kind || 'unknown'),
    node,
    source_node_id: String(sourceNodeId || '').trim() || null,
    target_node_id: String(targetNodeId || '').trim() || null,
    started_at: nowSql(),
    status: 'failed',
    log_path: logPath,
    upload_intent: null,
  });
  updateBuild(db, buildId, { status: 'failed', finished_at: nowSql() });
  writeFileSync(logPath, `[dispatch-error] ${String(error || 'Build preflight failed.')}\n`, 'utf8');
  return { ok: false, statusCode, code, error: String(error || 'Build preflight failed.'), buildId, logPath };
}

function updateBuild(db, buildId, fields) {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (!entries.length) return;
  const sets = entries.map(([key]) => `${key} = @${key}`).join(', ');
  const finishedAt = Object.prototype.hasOwnProperty.call(fields, 'finished_at') ? fields.finished_at : null;
  const durationSet = finishedAt != null && !Object.prototype.hasOwnProperty.call(fields, 'duration_ms')
    ? ', duration_ms = MAX(0, ROUND((julianday(@finished_at) - julianday(started_at)) * 86400000))'
    : '';
  db.prepare(`UPDATE builds SET ${sets}${durationSet} WHERE id = @id`).run({ id: buildId, ...Object.fromEntries(entries) });
}

function mobileReleaseTerminalStatus(db, buildId, targetConfig, uploadIntent, status) {
  if (!['ipa', 'aab', 'apk'].includes(targetConfig.kind) || uploadIntent === 'build_only') return status;
  const outcome = db.prepare('SELECT * FROM builds WHERE id = ?').get(buildId)?.upload_outcome;
  if (outcome === 'upload-failed' && status === 'succeeded') return 'failed';
  if (status === 'succeeded' && outcome !== 'upload-completed') return 'upload-refused';
  return status;
}

function getLocalIosReleaseState(db, project, projectConfig, projectRoot) {
  try {
    const rows = db.prepare(`
      SELECT version, build_number, upload_outcome
      FROM builds
      WHERE project = ? AND platform = 'ios' AND upload_outcome = 'upload-completed'
      ORDER BY id DESC
    `).all(project);
    return deriveIosReleaseStateFromHistory(rows, { projectConfig, projectRoot });
  } catch {
    return deriveIosReleaseStateFromHistory([], { projectConfig, projectRoot });
  }
}

function createRegularBuildProcessController({ db, buildId, log = null } = {}) {
  const controller = {
    current: null,
    cancelRequested: false,
    cancelPromise: null,
    cancelFinalStatus: null,
    register(child, label, logStream = null, commandHandle = null) {
      const pid = Number(child?.pid);
      const startedAt = regularBuildProcessStartMarker(pid);
      const hostIdentity = getReleaseHostIdentity();
      // Stable process identity, captured once at launch. Every later
      // re-validation compares against this record, never against a value
      // refreshed from the live process.
      const ownership = createOwnedProcessOwnership({
        pid,
        startedAt,
        hostIdentity,
        processGroup: process.platform !== 'win32',
        groupId: Number.isInteger(pid) && pid > 0 ? `tree-root:${pid}` : null,
        child,
        label: label || 'command',
      });
      const processRef = {
        child,
        pid,
        startedAt,
        label: label || 'command',
        logStream,
        processGroup: process.platform !== 'win32',
        commandHandle,
        ownership,
      };
      controller.current = processRef;
      updateBuild(db, buildId, {
        process_pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        process_started_at: startedAt,
        process_identity: ownership.identity,
        host_identity: hostIdentity || null,
        process_group_or_job_id: ownership.groupId,
        command_role: processRef.label,
      });
      if (!startedAt) {
        safeLog(log, `[dispatch] build ${buildId} spawned pid=${pid || 'unknown'} but its process start identity could not be recorded; cancellation will fail closed`);
      } else {
        safeLog(log, `[dispatch] build ${buildId} command=${processRef.label} pid=${pid} start=${startedAt}`);
      }
      child?.once?.('close', () => {
        if (controller.current === processRef) controller.current = null;
      });
    },
  };
  return controller;
}

export function resolveIosDispatchConfig(projectConfig, project, targetConfig, getSecretFn) {
  const mobileIos = projectConfig?.mobile?.ios || {};
  const resolved = {
    workspace: mobileIos.workspace || 'ios/App/App.xcworkspace',
    scheme: mobileIos.scheme || 'App',
    outputDir: mobileIos.output_dir || 'ios/App/build',
    fastlaneDir: mobileIos.fastlane_dir || 'ios/App/fastlane',
    uploadLane: mobileIos.upload_lane || targetConfig?.uploadLane || 'orbit_testflight',
    uploadBranch: mobileIos.upload_branch || targetConfig?.uploadBranch || 'main',
    buildTimeoutMs: Number.isFinite(mobileIos.build_timeout_ms) ? mobileIos.build_timeout_ms : 1_800_000,
    uploadTimeoutMs: Number.isFinite(mobileIos.upload_timeout_ms) ? mobileIos.upload_timeout_ms : 1_200_000,
    ascKeyPath: mobileIos.appstore_key_path || null,
    ascKeyId: mobileIos.appstore_key_id || null,
    ascIssuerId: mobileIos.appstore_issuer_id || null,
    appleAppId: mobileIos.apple_app_id || projectConfig?.apple_app_id || null,
    autoUploadDisabled: mobileIos.auto_upload === false,
  };
  try {
    for (const [service, field] of [
      ['appstore_key_path', 'ascKeyPath'],
      ['appstore_key_id', 'ascKeyId'],
      ['appstore_issuer_id', 'ascIssuerId'],
    ]) {
      const value = getSecretFn(service, project) || getSecretFn(service);
      if (value) resolved[field] = value;
    }
  } catch {}
  return resolved;
}

function iosUploadBlockedMessage({ gate, uploadIntent }) {
  if (uploadIntent === 'build_only') return 'Built without uploading because you chose Build only.';
  return mobileUploadAuthorizationMessage(gate);
}

async function runNativeIosBuild({ db, buildId, project, projectRoot, projectConfig, targetConfig, uploadIntent, logStream, getSecretFn, iosFastlane, processController = null, sourceCommit = null, versionCommit = null, releaseVersion = null }) {
  const cfg = resolveIosDispatchConfig(projectConfig, project, targetConfig, getSecretFn);
  const strategy = {
    autoUpload: targetConfig?.autoUpload === true,
    uploadLane: targetConfig?.uploadLane,
    uploadBranch: targetConfig?.uploadBranch,
  };
  const opts = { skipUpload: uploadIntent === 'build_only' };
  const gate = await authorizeMobileUpload({
    projectRoot,
    strategy,
    request: opts,
    mobileConfig: cfg,
    sourceCommit,
    versionCommit,
    releaseVersion,
  });
  let willUpload = gate.allowed && strategy.autoUpload === true;
  let lane = willUpload ? resolveIosUploadLane(cfg.uploadLane) : 'build_only';
  let uploadOutcome = uploadIntent === 'build_only' ? 'build-only-by-request' : 'build-only-by-safety-gate';
  let uploadMessage = iosUploadBlockedMessage({ gate, uploadIntent });
  const ascCredentialsMissing = [cfg.ascKeyPath, cfg.ascKeyId, cfg.ascIssuerId]
    .some(value => !String(value ?? '').trim());

  if (willUpload && ascCredentialsMissing) {
    willUpload = false;
    lane = 'build_only';
    uploadOutcome = 'build-only-by-safety-gate';
    uploadMessage = 'Built without uploading. App Store Connect credentials are incomplete for this project.';
    appendLog(logStream, `[dispatch-upload-error] ${uploadMessage}\n`);
  }
  if (willUpload && cfg.uploadLane !== 'orbit_testflight' && cfg.uploadLane !== 'testflight') {
    uploadOutcome = 'upload-failed';
    const uploadError = `The configured TestFlight upload lane '${cfg.uploadLane}' is not supported. Use 'orbit_testflight' or 'testflight'.`;
    uploadMessage = "Built without uploading. This project's TestFlight upload setting is invalid.";
    updateBuild(db, buildId, { upload_outcome: uploadOutcome, upload_message: uploadMessage });
    appendLog(logStream, `[dispatch-upload-error] ${uploadError}\n`);
    return { ok: false };
  }
  if (willUpload) {
    uploadOutcome = 'upload-attempted';
    uploadMessage = `Uploading to TestFlight. ${gate.reason}`;
  }
  updateBuild(db, buildId, { upload_outcome: uploadOutcome, upload_message: uploadMessage });

  const workspacePath = resolveIosProjectPath(projectRoot, cfg.workspace);
  const outputDir = resolveIosProjectPath(projectRoot, cfg.outputDir);
  const secrets = [cfg.ascKeyPath, cfg.ascKeyId, cfg.ascIssuerId].filter(Boolean);
  const writeLine = (line) => appendLog(logStream, `${redactBuildOutput(line, secrets)}\n`);

  appendLog(logStream, `\n[dispatch] ${uploadMessage}\n`);
  appendLog(logStream, `[dispatch] native iOS Fastlane lane=${lane}\n`);
  let result;
  try {
    iosFastlane.generateIosFastfile(projectRoot, cfg.fastlaneDir);
    result = await iosFastlane.runIosFastlaneUpload(projectRoot, lane, {
      ...buildChildEnv(),
      ORBIT_IOS_WORKSPACE: workspacePath,
      ORBIT_IOS_SCHEME: cfg.scheme,
      ORBIT_IOS_OUTPUT_DIR: outputDir,
      ORBIT_ASC_KEY_PATH: cfg.ascKeyPath || '',
      ORBIT_ASC_KEY_ID: cfg.ascKeyId || '',
      ORBIT_ASC_ISSUER_ID: cfg.ascIssuerId || '',
      ORBIT_TESTFLIGHT_CHANGELOG: '',
    }, {
      fastlaneDir: cfg.fastlaneDir,
      timeoutMs: willUpload ? cfg.uploadTimeoutMs : cfg.buildTimeoutMs,
      onStdoutLine: writeLine,
      onStderrLine: writeLine,
      onSpawn: child => processController?.register(child, `fastlane-ios:${lane}`, logStream),
    });
  } catch (err) {
    result = { exitCode: -1, error: err?.message || String(err) };
  }
  if (result?.error || result?.exitCode !== 0) {
    const detail = redactBuildOutput(result?.error || `Fastlane exited with code ${result?.exitCode ?? 'unknown'}.`, secrets);
    if (willUpload) {
      uploadOutcome = 'upload-failed';
      uploadMessage = 'The TestFlight upload failed. Review the build log for details.';
      updateBuild(db, buildId, { upload_outcome: uploadOutcome, upload_message: uploadMessage });
    }
    appendLog(logStream, `[dispatch-build-error] native iOS ${lane} failed: ${detail}\n`);
    return { ok: false };
  }
  if (willUpload) {
    uploadOutcome = 'upload-completed';
    uploadMessage = 'Uploaded to TestFlight.';
    updateBuild(db, buildId, { upload_outcome: uploadOutcome, upload_message: uploadMessage });
    appendLog(logStream, `[dispatch] ${uploadMessage}\n`);
  }
  return { ok: true };
}

async function runBuildLifecycle({ db, buildId, project, projectRoot, projectConfig, targetId, targetConfig, uploadIntent, config, timeoutMs, logPath, log, getSecretFn, iosFastlane, androidFastlane, iosReleaseNumbering, node = 'local', processController = null, authority, requestedVersion = null, requestedBuildNumber = null, prepareVersion = null, pinnedSourceCommit = null, immutableSnapshot = false, versionRecordCommit = null }) {
  const logStream = createBoundedBuildLogStream(logPath);
  let status = 'failed';
  let version = null;
  let buildNumber = null;
  let verifyResult = null;
  let verifyOutput = null;
  let rootVerifyPassed = false;
  let releaseNotesPath = null;
  let artifactManifest = [];
  let versionRecordState = null;
  let versionCommit = null;
  let versionRecordMessage = null;
  let sourceCommit = pinnedSourceCommit;
  let canonicalMobileRelease = false;
  let targetVerifierRan = false;
  let droppedSigningSecrets = [];
  let signingOutcomes = [];
  const signingCapture = signingCaptureEnvironment(logPath);
  try {
    appendLog(logStream, `[dispatch] build ${buildId} project=${project} target=${targetId} platform=${targetConfig.platform} cwd=${projectRoot}\n`);
    const runRole = async (commandRecord, label, options = {}) => {
      if (processController?.cancelRequested) {
        const error = new Error('Build cancellation was requested before the next command started.');
        error.name = 'AbortError';
        throw error;
      }
      const result = await runReleaseCommand(commandRecord, {
        authority,
        timeoutMs,
        logStream,
        label,
        project,
        requestKey: `release:${authority.nodeId}:${buildId}:${label}`,
        getSecretFn,
        processController,
        ...options,
      });
      updateBuild(db, buildId, {
        typed_result: JSON.stringify(result.typedResult || null),
        execution_id: result.typedResult?.executionId || null,
        request_key: result.typedResult?.requestKey || null,
        command_role: label,
      });
      return result;
    };

    canonicalMobileRelease = isCanonicalCapacitorMobileRelease(projectRoot, targetConfig);
    if (['ipa', 'aab', 'apk'].includes(targetConfig.kind) && uploadIntent !== 'build_only' && /^[0-9a-f]{40}$/i.test(String(sourceCommit || '')) && (versionRecordCommit || immutableSnapshot)) {
      const mobile = projectConfig?.mobile?.[targetConfig.kind === 'ipa' ? 'ios' : 'android'] || {};
      try {
        await refreshProtectedReleaseBranch(projectRoot, {
          branch: mobile.upload_branch || targetConfig.uploadBranch || 'main',
          remote: projectConfig?.gitPublish?.remote || projectConfig?.git?.remote || 'origin',
          sourceCommit,
        });
      } catch (error) {
        // Keep the unchanged authorization gate authoritative on failure.
        appendLog(logStream, `[dispatch] Protected branch refresh failed: ${error.message}\n`);
      }
    }
    if (canonicalMobileRelease && versionRecordCommit) {
      versionCommit = String(versionRecordCommit).trim() || null;
      versionRecordState = versionCommit ? 'recorded' : null;
      versionRecordMessage = versionCommit
        ? `This mobile release is recorded by ${versionCommit.slice(0, 12)}.`
        : null;
    }
    if (canonicalMobileRelease && targetConfig.kind === 'ipa' && uploadIntent === 'testflight') {
      const iosCfg = resolveIosDispatchConfig(projectConfig, project, targetConfig, getSecretFn);
      try {
        const resolved = await iosReleaseNumbering({
          projectConfig: projectConfig || {},
          projectRoot,
          credentials: {
            appleAppId: iosCfg.appleAppId,
            keyPath: iosCfg.ascKeyPath,
            keyId: iosCfg.ascKeyId,
            issuerId: iosCfg.ascIssuerId,
          },
          requestedVersion,
          requestedBuildNumber,
          localState: getLocalIosReleaseState(db, project, projectConfig || {}, projectRoot),
          persistAppleAppId: async ({ appleAppId }) => {
            try {
              patchProject(project, current => ({
                mobile: {
                  ...(current.mobile && typeof current.mobile === 'object' ? current.mobile : {}),
                  ios: {
                    ...(current.mobile?.ios && typeof current.mobile.ios === 'object' ? current.mobile.ios : {}),
                    apple_app_id: appleAppId,
                  },
                },
              }));
            } catch (error) {
              appendLog(logStream, `[dispatch] App Store app ID ${appleAppId} was cached for this run but could not be persisted: ${error?.message || error}\n`);
            }
          },
        });
        version = resolved.version;
        buildNumber = resolved.buildNumber;
        updateBuild(db, buildId, { version, build_number: buildNumber });
        appendLog(logStream, `[dispatch] Orbit resolved iOS ${version} (${buildNumber}); version=${resolved.versionSource} build=${resolved.buildNumberSource} latest=${resolved.latestReleasedVersion || 'none'}/${resolved.latestUploadedBuildNumber}.\n`);
        if (resolved.reconciliationWarning) {
          appendLog(logStream, `[dispatch-warning] Apple history was unavailable; Orbit used its confirmed local release history. ${resolved.reconciliationWarning}\n`);
        }
      } catch (error) {
        verifyResult = 'failed';
        verifyOutput = clipOutput(error?.message || String(error));
        appendLog(logStream, `[dispatch-build-error] ${verifyOutput}\n`);
        status = 'failed-verify';
        return;
      }
    }
    if (!canonicalMobileRelease && requestedVersion !== null && requestedVersion !== undefined && !versionRecordCommit) {
      if (typeof prepareVersion !== 'function') throw new Error('The requested release version could not be prepared.');
      if (!immutableSnapshot) throw new Error('Requested release versions require an isolated build workspace.');
      await prepareVersion(projectRoot, config, requestedVersion);
      versionCommit = String(versionRecordCommit || '').trim() || null;
      versionRecordState = versionCommit ? 'recorded' : 'unrecorded';
      versionRecordMessage = versionCommit
        ? `Version ${requestedVersion} is recorded by ${versionCommit.slice(0, 12)}.`
        : 'The requested version was applied only inside the immutable build workspace.';
      appendLog(logStream, versionCommit
        ? `[dispatch] prepared recorded version ${requestedVersion} from ${versionCommit.slice(0, 12)} inside the immutable build workspace.\n`
        : `[dispatch] prepared version ${requestedVersion} only inside the immutable build workspace.\n`);
      updateBuild(db, buildId, { source_commit: sourceCommit });
    } else if (!canonicalMobileRelease && versionRecordCommit) {
      versionCommit = String(versionRecordCommit).trim() || null;
      versionRecordState = versionCommit ? 'recorded' : null;
      versionRecordMessage = versionCommit
        ? `Version ${requestedVersion || readProjectVersion(projectRoot)} is recorded by ${versionCommit.slice(0, 12)}.`
        : null;
    }

    const rootVerifyRecord = config.commandRecords?.verify;
    if (rootVerifyRecord && rootVerifyRecord.migration?.state !== 'disabled') {
      const rootVerify = await runRole(rootVerifyRecord, 'rootVerify');
      if (rootVerify.timedOut || rootVerify.error || rootVerify.exitCode !== 0) {
        verifyResult = 'failed';
        verifyOutput = clipOutput(`${rootVerify.stdout || ''}${rootVerify.stderr ? `\n${rootVerify.stderr}` : ''}`.trim());
        status = rootVerify.timedOut ? 'timeout' : 'failed-verify';
        return;
      }
      rootVerifyPassed = true;
      appendLog(logStream, '\n[dispatch] root verification passed.\n');
    }

    const targetVerifyRecord = targetConfig.commandRecords?.verify;
    if (canonicalMobileRelease) {
      const platform = targetConfig.kind === 'ipa' ? 'ios' : 'android';
      const pipelineBuildNumber = platform === 'ios' && uploadIntent === 'testflight'
        ? buildNumber
        : (projectConfig?.mobile?.[platform]?.build_number ?? targetConfig.buildNumber ?? null);
      const pipelineVersion = platform === 'ios' && uploadIntent === 'testflight' ? version : requestedVersion;
      let builtArtifacts = [];
      const iosCfg = platform === 'ios'
        ? resolveIosDispatchConfig(projectConfig, project, targetConfig, getSecretFn)
        : null;
      const iosGate = platform === 'ios'
        ? await authorizeMobileUpload({
          projectRoot,
          strategy: { autoUpload: targetConfig?.autoUpload === true, uploadLane: targetConfig?.uploadLane, uploadBranch: targetConfig?.uploadBranch },
          request: { skipUpload: uploadIntent === 'build_only' },
          mobileConfig: iosCfg,
          sourceCommit,
          versionCommit,
          releaseVersion: pipelineVersion,
        })
        : null;
      let iosWillUpload = platform === 'ios' && iosGate.allowed && targetConfig?.autoUpload === true;
      const iosCredentialsMissing = platform === 'ios'
        && [iosCfg.ascKeyPath, iosCfg.ascKeyId, iosCfg.ascIssuerId].some(value => !String(value || '').trim());
      if (iosWillUpload && iosCredentialsMissing) {
        iosWillUpload = false;
      }
      const shouldUpload = platform === 'ios' ? iosWillUpload : uploadIntent === 'upload';
      try {
        if (platform === 'ios') {
          const compatibility = (iosFastlane.ensureIosFastfileCompatibility || ensureIosFastfileCompatibility)(projectRoot, iosCfg.fastlaneDir);
          appendLog(logStream, `[dispatch] iOS Fastfile compatibility: ${compatibility.state}\n`);
        }
        if (platform === 'ios' && iosGate.allowed && !['orbit_testflight', 'testflight'].includes(iosCfg.uploadLane)) {
          throw new Error(`The configured TestFlight upload lane '${iosCfg.uploadLane}' is not supported. Use 'orbit_testflight' or 'testflight'.`);
        }
        if (platform === 'ios' && !shouldUpload) {
          updateBuild(db, buildId, {
            upload_outcome: uploadIntent === 'build_only' ? 'build-only-by-request' : 'build-only-by-safety-gate',
            upload_message: iosCredentialsMissing
              ? 'Built without uploading. App Store Connect credentials are incomplete for this project.'
              : iosUploadBlockedMessage({ gate: iosGate, uploadIntent }),
          });
        }
        const pipeline = await runMobileReleasePipeline({
          platform,
          projectRoot,
          projectConfig,
          targetConfig,
          version: pipelineVersion,
          buildNumber: pipelineBuildNumber,
          buildArtifact: async () => {
            if (platform === 'ios') {
              const outputDir = resolveIosProjectPath(projectRoot, iosCfg.outputDir);
              const secrets = [iosCfg.ascKeyPath, iosCfg.ascKeyId, iosCfg.ascIssuerId].filter(Boolean);
              const writeLine = line => appendLog(logStream, `${redactBuildOutput(line, secrets)}\n`);
              const build = await iosFastlane.runIosFastlaneUpload(projectRoot, 'orbit_build', {
                ...buildChildEnv(),
                ORBIT_IOS_WORKSPACE: resolveIosProjectPath(projectRoot, iosCfg.workspace),
                ORBIT_IOS_SCHEME: iosCfg.scheme,
                ORBIT_IOS_OUTPUT_DIR: outputDir,
              }, {
                fastlaneDir: iosCfg.fastlaneDir,
                timeoutMs: iosCfg.buildTimeoutMs,
                onStdoutLine: writeLine,
                onStderrLine: writeLine,
                onSpawn: child => processController?.register(child, 'fastlane-ios:orbit_build', logStream),
              });
              if (build?.error || build?.exitCode !== 0) throw new Error(build?.error || `Fastlane build exited with code ${build?.exitCode}.`);
            } else {
              const build = await runRole(targetConfig.commandRecords?.build, 'targetBuild', {
                signing: signingEnvironmentDescriptors(targetConfig, config),
                environment: signingCapture.environment,
              });
              droppedSigningSecrets = build.typedResult?.droppedSecrets || [];
              if (build.timedOut) throw new Error('Android native build timed out.');
              if (build.error || build.exitCode !== 0) throw new Error(`Android native build failed with exit code ${build.exitCode ?? 'unknown'}.`);
            }
            builtArtifacts = await resolveArtifacts(projectRoot, targetConfig.artifacts);
            if (platform === 'ios' && builtArtifacts.length === 0) {
              const outputDir = resolveIosProjectPath(projectRoot, iosCfg.outputDir);
              if (existsSync(outputDir)) {
                builtArtifacts = readdirSync(outputDir)
                  .filter(name => name.toLowerCase().endsWith('.ipa'))
                  .map(name => ({ path: join(outputDir, name), relativePath: relative(projectRoot, join(outputDir, name)).replace(/\\/g, '/') }));
              }
            }
            const extension = platform === 'ios' ? '.ipa' : `.${targetConfig.kind}`;
            const artifact = builtArtifacts.find(item => String(item.path || '').toLowerCase().endsWith(extension));
            if (!artifact) throw new Error(`Native ${platform} build completed without a ${extension} artifact.`);
            return artifact.path;
          },
          verifyProjectArtifact: targetVerifyRecord && targetVerifyRecord.migration?.state !== 'disabled'
            ? async ({ artifactPath }) => {
              targetVerifierRan = true;
              const verify = await runRole(targetVerifyRecord, 'targetVerify', {
                environment: { ORBIT_ARTIFACT_PATH: artifactPath },
              });
              verifyResult = verify.exitCode === 0 && !verify.timedOut && !verify.error ? 'passed' : 'failed';
              verifyOutput = clipOutput(`${verify.stdout || ''}${verify.stderr ? `\n${verify.stderr}` : ''}`.trim());
              if (verifyResult !== 'passed') {
                throw new Error(`Project artifact verifier failed${verifyOutput ? `: ${verifyOutput}` : '.'}`);
              }
              appendLog(logStream, '\n[dispatch] project artifact verification passed before upload.\n');
            }
            : null,
          shouldUpload,
          uploadArtifact: async ({ artifactPath, gate: releaseGate }) => {
            // Reaching this callback proves both canonical and project artifact
            // verification passed. Preserve that evidence even if notes block
            // publication; the upload gate is not a build/verifier failure.
            artifactManifest = builtArtifacts;
            verifyResult = 'passed';
            updateBuild(db, buildId, { artifact_manifest: JSON.stringify(builtArtifacts), verify_result: 'passed',
              release_channel: targetConfig?.uploadLane || (platform === 'ios' ? 'testflight' : 'internal'),
              release_destination: platform === 'ios' ? 'testflight' : 'google_play' });
            // Reviewed release notes are resolved from the complete release
            // identity. A target/channel pair without a trustworthy source
            // range yields no identity, and the store adapters then refuse the
            // customer-facing upload instead of guessing a range.
            const notesIdentity = resolveDispatchReleaseIdentity(db, {
              project,
              target: targetId,
              targetConfig,
              channel: targetConfig?.uploadLane || (platform === 'ios' ? 'testflight' : 'internal'),
              destination: platform === 'ios' ? 'testflight' : 'google_play',
              version: pipelineVersion,
              buildIdentifier: String(platform === 'ios' ? buildNumber : pipelineBuildNumber ?? ''),
              headCommit: sourceCommit,
              publishProvider: config?.publish?.provider || null,
            });
            // Fail closed: a customer-facing store upload with no resolvable
            // release identity has no approved notes either, so it stops here
            // rather than shipping unreviewed. The verified artifact is kept.
            if (!notesIdentity.ok) {
              updateBuild(db, buildId, {
                upload_outcome: 'awaiting-notes',
                upload_message: `Upload was blocked: ${notesIdentity.reason} The verified artifact is still available, and building without uploading remains available.`,
              });
              throw new Error(notesIdentity.reason || 'Approved release notes are required before a store upload.');
            }
            if (platform === 'android') {
              const upload = await runAndroidPostBuildUpload({
                releaseNotesContext: { db, identity: notesIdentity.identity, metadataPath: 'fastlane/metadata' },
                buildId,
                project,
                projectRoot,
                projectConfig,
                targetConfig,
                uploadIntent,
                verifyResult: 'passed',
                artifactManifest: builtArtifacts,
                getSecretFn,
                androidFastlane,
                releaseGate,
                sourceCommit,
                versionCommit,
                releaseVersion: pipelineVersion,
                persistUpload: fields => updateBuild(db, buildId, fields),
                getUploadOutcome: () => db.prepare('SELECT * FROM builds WHERE id = ?').get(buildId)?.upload_outcome || null,
                logLine: message => appendLog(logStream, message),
                onSpawn: child => processController?.register(child, 'fastlane-android-upload', logStream),
              });
              if (!upload.ok) {
                if (upload.releaseNotesBlocked) updateBuild(db, buildId, { upload_outcome: 'awaiting-notes' });
                throw new Error(upload.error || upload.message || 'Play Store upload failed.');
              }
              return;
            }
            // TestFlight gets the approved "What to Test" text, never an
            // invented one. Without approved notes the customer-facing upload
            // stops here and the verified IPA stays on disk.
            const prepared = prepareAppleReleaseNotes(db, {
              identity: notesIdentity.identity,
              destination: 'testflight',
              artifactReference: { path: artifactPath, buildId },
            });
            if (!prepared.ok) {
              updateBuild(db, buildId, {
                upload_outcome: 'awaiting-notes',
                upload_message: `TestFlight upload was blocked: ${prepared.reason} The verified IPA is still available.`,
              });
              throw new Error(prepared.reason || 'Approved release notes are required before submitting to TestFlight.');
            }
            const applePublicationId = prepared.record?.id || null;
            const testFlightNotes = prepared.body || '';
            updateBuild(db, buildId, { upload_outcome: 'upload-attempted', upload_message: 'Uploading verified IPA to TestFlight.' });
            const secrets = [iosCfg.ascKeyPath, iosCfg.ascKeyId, iosCfg.ascIssuerId].filter(Boolean);
            const writeLine = line => appendLog(logStream, `${redactBuildOutput(line, secrets)}\n`);
            const upload = await iosFastlane.runIosFastlaneUpload(projectRoot, resolveIosUploadLane(iosCfg.uploadLane), {
              ...buildChildEnv(),
              ORBIT_IPA_PATH: artifactPath,
              ORBIT_ASC_KEY_PATH: iosCfg.ascKeyPath,
              ORBIT_ASC_KEY_ID: iosCfg.ascKeyId,
              ORBIT_ASC_ISSUER_ID: iosCfg.ascIssuerId,
              ORBIT_TESTFLIGHT_CHANGELOG: testFlightNotes,
            }, {
              releaseGate,
              fastlaneDir: iosCfg.fastlaneDir,
              timeoutMs: iosCfg.uploadTimeoutMs,
              onStdoutLine: writeLine,
              onStderrLine: writeLine,
              onSpawn: child => processController?.register(child, 'fastlane-ios:orbit_testflight', logStream),
            });
            if (upload?.error || upload?.exitCode !== 0) {
              if (applePublicationId) {
                recordAppleSubmissionOutcome(db, applePublicationId, {
                  uploaded: false, response: upload?.error || `Fastlane upload exited with code ${upload?.exitCode}.`,
                });
              }
              throw new Error(upload?.error || `Fastlane upload exited with code ${upload?.exitCode}.`);
            }
            if (applePublicationId) {
              // The binary reached App Store Connect with the approved text.
              // Processing and tester release are Apple's, so Orbit records
              // submitted-and-confirmed, never "released".
              recordAppleSubmissionOutcome(db, applePublicationId, {
                uploaded: true,
                confirmed: true,
                released: false,
                destinationIdentifier: `testflight:${pipelineVersion}:${buildNumber}`,
                response: 'upload_to_testflight completed with the approved What to Test text.',
              });
            }
            updateBuild(db, buildId, { upload_outcome: 'upload-completed', upload_message: 'Uploaded verified IPA to TestFlight.' });
          },
          onLine: line => appendLog(logStream, `${line}\n`),
        });
        artifactManifest = builtArtifacts;
        version = pipeline.provenance.version || version;
        buildNumber = pipeline.provenance.buildNumber == null ? buildNumber : Number(pipeline.provenance.buildNumber);
        const canonicalVerification = `Canonical mobile release verification passed. commit=${pipeline.provenance.sourceCommit} web=${pipeline.webManifest.digest} build=${pipeline.provenance.buildIdentity}`;
        verifyResult = 'passed';
        verifyOutput = clipOutput([canonicalVerification, targetVerifierRan ? verifyOutput : ''].filter(Boolean).join('\n'));
      } catch (error) {
        const awaitingNotes = getBuild(buildId, { db })?.upload_outcome === 'awaiting-notes';
        const verified = verifyResult === 'passed' && artifactManifest.length > 0;
        if (!verified) verifyResult = 'failed';
        const failureMessage = error?.message || String(error);
        verifyOutput = clipOutput([verifyOutput, failureMessage].filter(Boolean).join('\n'));
        appendLog(logStream, `[dispatch-build-error] canonical mobile release failed: ${failureMessage}\n`);
        status = awaitingNotes ? 'awaiting-notes' : (verified ? 'failed' : 'failed-verify');
        return;
      }
    } else if (targetConfig.kind === 'ipa') {
      const nativeBuild = await runNativeIosBuild({
        db, buildId, project, projectRoot, projectConfig, targetConfig, uploadIntent, logStream, getSecretFn, iosFastlane, processController,
        sourceCommit, versionCommit, releaseVersion: version || requestedVersion,
      });
      if (!nativeBuild.ok) return;
    } else {
      if (project === 'orbit' && targetConfig.platform === 'win') {
        const preflight = preflightOrbitSelfBuildOutput(projectRoot, { log });
        appendLog(logStream, `[dispatch] self-build output preflight passed; cleanedHusk=${preflight.cleanedHusk === true}\n`);
      }
      const build = await runRole(targetConfig.commandRecords?.build, 'targetBuild', {
        signing: signingEnvironmentDescriptors(targetConfig, config),
        environment: {
          ...signingCapture.environment,
          ...dispatchReleaseBuildEnvironment(projectRoot, { project }),
        },
      });
      droppedSigningSecrets = build.typedResult?.droppedSecrets || [];
      logDroppedSigningSecrets(logStream, log, targetConfig.platform, droppedSigningSecrets);
      if (build.timedOut) {
        status = 'timeout';
        return;
      }
      if (build.error || build.exitCode !== 0) {
        appendLog(logStream, `[dispatch-build-error] buildCommand failed${build.exitCode !== null && build.exitCode !== undefined ? ` (exit ${build.exitCode})` : ''}. See the build output above for the specific cause.\n`);
        status = 'failed';
        return;
      }
    }

    if (targetVerifyRecord && targetVerifyRecord.migration?.state !== 'disabled' && !targetVerifierRan) {
      if (artifactManifest.length === 0) artifactManifest = await resolveArtifacts(projectRoot, targetConfig.artifacts);
      const verificationArtifact = artifactManifest.find(item => {
        const path = String(item?.path || '');
        return targetConfig.kind === 'ipa' ? path.toLowerCase().endsWith('.ipa') : !!path;
      }) || artifactManifest[0] || null;
      const verify = await runRole(targetVerifyRecord, 'targetVerify', {
        environment: verificationArtifact?.path ? { ORBIT_ARTIFACT_PATH: verificationArtifact.path } : {},
      });
      verifyResult = verify.exitCode === 0 && !verify.timedOut && !verify.error ? 'passed' : 'failed';
      verifyOutput = clipOutput(`${verify.stdout || ''}${verify.stderr ? `\n${verify.stderr}` : ''}`.trim());
      if (targetConfig.kind === 'aab') {
        const aabVerify = verifyAndroidAabArtifact(artifactManifest, targetConfig);
        verifyResult = verifyResult === 'passed' && aabVerify.passed ? 'passed' : 'failed';
        verifyOutput = clipOutput([verifyOutput, aabVerify.output].filter(Boolean).join('\n'));
        appendLog(logStream, `\n[dispatch] built-in AAB verifier ${aabVerify.passed ? 'passed' : 'failed'}: ${aabVerify.output}\n`);
      }
    } else if (canonicalMobileRelease) {
      if (!targetVerifierRan) {
        appendLog(logStream, '\n[dispatch] canonical mobile preparation and built-in artifact verification passed; no project verifier is configured.\n');
      }
    } else {
      artifactManifest = await resolveArtifacts(projectRoot, targetConfig.artifacts);
      if (targetConfig.kind === 'aab') {
        const verify = verifyAndroidAabArtifact(artifactManifest, targetConfig);
        verifyResult = verify.passed ? 'passed' : 'failed';
        verifyOutput = clipOutput(verify.output);
        appendLog(logStream, `\n[dispatch] built-in AAB verifier ${verifyResult}: ${verifyOutput}\n`);
      } else {
        verifyResult = rootVerifyPassed ? VERIFICATION_PASSED : LEGACY_VERIFICATION_NOT_RUN;
        verifyOutput = '';
        appendLog(
          logStream,
          rootVerifyPassed
            ? '\n[dispatch] target verifyCommand not configured; preserving the passed root verification result.\n'
            : `\n[dispatch] verifyCommand not configured; marking verify_result=${LEGACY_VERIFICATION_NOT_RUN}.\n`,
        );
      }
    }

    // Built-in macOS verifier (#7508). Capability negotiation lives in the
    // module: a non-mac target is not-applicable, an artifact kind or host the
    // script does not cover is not-run:verifier-unavailable, and only a real
    // scripts/verify-mac-build.mjs run can report passed or failed.
    {
      const macOutcome = await verifyMacBuild({
        project,
        targetConfig,
        root: projectRoot,
        artifactManifest,
      });
      if (!macOutcome.notApplicable) {
        const note = formatVerificationOutcome(macOutcome);
        appendLog(logStream, `\n[dispatch] built-in ${note}\n`);
        verifyOutput = clipOutput([verifyOutput, note].filter(Boolean).join('\n'));
        verifyResult = applyBuiltInVerification(verifyResult, macOutcome).result;
      }
    }

    // Built-in APK signature verifier (#7510). Real signature verification via
    // apksigner from the Android SDK build-tools — never a hand-rolled parse of
    // the APK Signing Block. A host without apksigner reports
    // not-run:verifier-unavailable; the structural AAB verifier above still
    // owns `aab` targets and is untouched.
    {
      const apkOutcome = await verifyApkSignature({
        targetConfig,
        root: projectRoot,
        artifactManifest,
      });
      if (!apkOutcome.notApplicable) {
        const note = formatVerificationOutcome(apkOutcome);
        appendLog(logStream, `\n[dispatch] built-in ${note}\n`);
        verifyOutput = clipOutput([verifyOutput, note].filter(Boolean).join('\n'));
        verifyResult = applyBuiltInVerification(verifyResult, apkOutcome).result;
      }
    }

    // Built-in Windows Authenticode verifier (#7509). Two separately named
    // outcomes from one signtool run: `windows-authenticode` answers whether a
    // cryptographically valid, trusted, untampered signature exists, and
    // `windows-signer-policy` answers whether the certificate that produced it
    // is the signer this project is configured to ship under. A build signed by
    // the wrong certificate passes the first and fails the second, so they are
    // never merged. Both are additive to scripts/verify-asar.mjs, which checks
    // archive integrity and is untouched.
    {
      const windowsOutcomes = await verifyWindowsSigning({
        targetConfig,
        root: projectRoot,
        artifactManifest,
        signingReportPath: signingCapture.reportPath,
      });
      for (const windowsOutcome of [windowsOutcomes.signature, windowsOutcomes.signerPolicy]) {
        if (windowsOutcome.notApplicable) continue;
        const note = formatVerificationOutcome(windowsOutcome);
        appendLog(logStream, `\n[dispatch] built-in ${note}\n`);
        verifyOutput = clipOutput([verifyOutput, note].filter(Boolean).join('\n'));
        verifyResult = applyBuiltInVerification(verifyResult, windowsOutcome).result;
      }
    }

    if (canonicalMobileRelease && version) {
      appendLog(logStream, `\n[dispatch] preserving canonical mobile version ${version} from release provenance.\n`);
    } else if (config.commandRecords?.version && config.commandRecords.version.migration?.state !== 'disabled') {
      const versionRun = await runRole(config.commandRecords?.version, 'version');
      version = String(versionRun.stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || null;
      if (versionRun.timedOut || versionRun.error || versionRun.exitCode !== 0 || !version) {
        status = versionRun.timedOut ? 'timeout' : 'failed';
        return;
      }
    } else {
      version = readProjectVersion(projectRoot);
      appendLog(logStream, `\n[dispatch] versionCommand not configured; using package.json version ${version || 'null'}.\n`);
    }
    const capturedSigning = persistSigningOutcomes(artifactManifest, signingCapture, {
      platform: targetConfig.platform,
      signingPlatform: signingPlatformFor(targetConfig, config),
      config,
      droppedSecrets: droppedSigningSecrets,
    });
    signingOutcomes = capturedSigning.signingOutcomes;
    artifactManifest = stampArtifactSigning(
      deriveBuildArtifactManifest({ project, version, targetConfig, artifacts: artifactManifest }),
      signingOutcomes,
    );
    const signingSummary = summarizeArtifactSigning(signingOutcomes);
    if (signingSummary) appendLog(logStream, `[dispatch] signing ${signingSummary.label}\n`);

    if (config.commandRecords?.releaseNotes && config.commandRecords.releaseNotes.migration?.state !== 'disabled') {
      const notes = await runRole(config.commandRecords?.releaseNotes, 'releaseNotes');
      if (notes.timedOut || notes.error || notes.exitCode !== 0) {
        status = notes.timedOut ? 'timeout' : 'failed';
        return;
      }
      releaseNotesPath = writeReleaseNotes(project, buildId, notes.stdout || '', projectRoot);
    } else {
      appendLog(logStream, '\n[dispatch] releaseNotesCommand not configured; leaving release_notes_path null.\n');
    }
    status = isVerificationPass(verifyResult) ? 'succeeded' : 'failed-verify';
    if (immutableSnapshot && artifactManifest.length) {
      artifactManifest = await retainBuildArtifactManifest({ project, buildId, manifest: artifactManifest });
      appendLog(logStream, '[dispatch] Snapshot artifacts retained and checksums verified.\n');
    }
    if (!canonicalMobileRelease && targetConfig.kind === 'aab' && targetConfig.autoUpload === true) {
      // Keep the row running until upload and terminal-state reconciliation.
      updateBuild(db, buildId, {
        version,
        status: 'running',
        artifact_manifest: JSON.stringify(artifactManifest),
        signing_outcomes: JSON.stringify(signingOutcomes),
        verify_result: verifyResult,
        verify_output: verifyOutput,
        release_notes_path: releaseNotesPath,
      });
      await runAndroidPostBuildUpload({
        buildId,
        project,
        projectRoot,
        projectConfig,
        targetConfig,
        uploadIntent,
        verifyResult,
        artifactManifest,
        getSecretFn,
        androidFastlane,
        releaseGate: null,
        sourceCommit,
        versionCommit,
        releaseVersion: version,
        persistUpload: fields => updateBuild(db, buildId, fields),
        getUploadOutcome: () => db.prepare('SELECT * FROM builds WHERE id = ?').get(buildId)?.upload_outcome || null,
        logLine: message => appendLog(logStream, message),
        onSpawn: child => processController?.register(child, 'fastlane-android-upload', logStream),
      });
    }
    status = mobileReleaseTerminalStatus(db, buildId, targetConfig, uploadIntent, status);
    const publication = await publishVerifiedDesktopBuild({
      db,
      buildId,
      project,
      projectRoot,
      targetId,
      config,
      node,
      log,
      logStream,
      status,
      versionRecordState,
      buildFields: {
        version,
        finished_at: nowSql(),
        status,
        artifact_manifest: JSON.stringify(artifactManifest),
        signing_outcomes: JSON.stringify(signingOutcomes),
        verify_result: verifyResult,
        verify_output: verifyOutput,
        release_notes_path: releaseNotesPath,
        source_commit: sourceCommit,
        version_commit: versionCommit,
        version_record_state: versionRecordState,
        version_record_message: versionRecordMessage,
      },
    });
    status = publication.status;
  } catch (err) {
    appendLog(logStream, `\n[dispatch-error] ${err?.message || err}\n`);
    status = 'failed';
  } finally {
    status = mobileReleaseTerminalStatus(db, buildId, targetConfig, uploadIntent, status);
    if (processController?.cancelRequested) {
      if (processController.cancelPromise) {
        try { await processController.cancelPromise; } catch { /* cancellation persists its own honest terminal state */ }
      }
      status = processController.cancelFinalStatus || 'cancellation-unconfirmed';
    }
    updateBuild(db, buildId, {
      version,
      build_number: buildNumber,
      finished_at: nowSql(),
      status,
      artifact_manifest: JSON.stringify(artifactManifest),
      signing_outcomes: JSON.stringify(signingOutcomes),
      verify_result: verifyResult,
      verify_output: verifyOutput,
      release_notes_path: releaseNotesPath,
      source_commit: sourceCommit,
      version_commit: versionCommit,
      version_record_state: versionRecordState,
      version_record_message: versionRecordMessage,
    });
    appendLog(logStream, `\n[dispatch] finished status=${status}\n`);
    logStream.end();
    safeLog(log, `[dispatch] build ${buildId} finished status=${status}`);
  }
}

function failSelfBuild(db, buildId, reason) {
  const row = getSelfBuildRecord(buildId, { db });
  if (!row || ['failed', 'cancelled', 'cancellation_unconfirmed', 'interrupted', 'verified'].includes(row.phase)) return row;
  return transitionSelfBuild({
    db,
    buildId,
    from: row.phase,
    to: 'failed',
    fields: { terminal_failure_reason: String(reason || 'Self-build failed.') },
  });
}

async function runSelfBuildLifecycle({
  db,
  buildId,
  legacyBuildId,
  project,
  projectRoot,
  worktreePath,
  buildRoot,
  targetId,
  targetConfig,
  config,
  timeoutMs,
  logPath,
  log,
  getSecretFn,
  lockKey,
  dependencyBootstrapFn,
  projectDependencyFn = prepareProjectDependencies,
  signal,
  authority,
  node = 'local',
  snapshotWorkspace = false,
  requestedVersion = null,
  versionRecordCommit = null,
  pinnedCommit = null,
  // Write-through sink so the owning activeBuilds entry can reach the
  // launch-time process ownership recorded when the build command starts.
  processOwnership = null,
}) {
  const logStream = createBoundedBuildLogStream(logPath);
  let status = 'failed';
  let version = null;
  let verifyResult = null;
  let verifyOutput = null;
  let releaseNotesPath = null;
  let artifactManifest = [];
  let versionRecordState = null;
  let versionCommit = null;
  let versionRecordMessage = null;
  let droppedSigningSecrets = [];
  let signingOutcomes = [];
  const signingCapture = signingCaptureEnvironment(logPath);
  try {
    appendLog(logStream, `[dispatch] isolated self-build ${buildId} project=${project} target=${targetId} cwd=${worktreePath}\n`);
    const isolatedEnv = createIsolatedBuildEnvironment({ buildRoot, buildId, projectRoot, project });
    const worktreeAuthority = releaseCommandAuthority(worktreePath, {
      nodeId: authority.nodeId,
      platform: authority.platform,
      nodeKind: authority.nodeKind,
      available: authority.available,
      capabilities: authority.capabilities,
    });
    const signing = signingEnvironmentDescriptors(targetConfig, config);
    const isolatedVariables = isolatedBuildForwardedVariables(isolatedEnv);
    if (pinnedCommit && existsSync(join(worktreePath, 'scripts', 'release-test-gate.mjs'))) {
      isolatedVariables.ORBIT_RELEASE_TEST_SOURCE_COMMIT = pinnedCommit === versionRecordCommit
        ? await resolvePinnedCommitAsync(worktreePath, `${pinnedCommit}^`) : pinnedCommit;
    }
    isolatedVariables.ORBIT_SIGNING_REPORT_PATH = signingCapture.reportPath;
    const runSelfRole = async (commandRecord, label, options = {}) => {
      const result = await runReleaseCommand(commandRecord, {
        authority: worktreeAuthority,
        timeoutMs,
        logStream,
        label,
        project,
        requestKey: `release:${worktreeAuthority.nodeId}:${buildId}:${label}`,
        environment: isolatedVariables,
        getSecretFn,
        signal,
        ...options,
      });
      updateBuild(db, legacyBuildId, {
        typed_result: JSON.stringify(result.typedResult || null),
        execution_id: result.typedResult?.executionId || null,
        request_key: result.typedResult?.requestKey || null,
        command_role: label,
      });
      return result;
    };
    let fixedSequence = 0;
    const fixedRecord = (command, cwd, label) => {
      const rel = relative(worktreePath, cwd).replace(/\\/g, '/') || '.';
      const spec = createReleaseExecSpec({
        executable: command.executable,
        args: [...command.args],
        authority: worktreeAuthority,
        cwd: rel,
        timeoutMilliseconds: timeoutMs,
        label: `Orbit-owned dependency step: ${label}`,
      });
      return {
        recordVersion: 1,
        role: 'targetBuild',
        spec,
        migration: {
          classifierVersion: 1,
          state: 'migrated_exec_active',
          role: 'targetBuild',
          sourceField: 'orbit-owned-fixed-operation',
          sourceDigest: createHash('sha256').update(JSON.stringify({ executable: command.executable, args: command.args })).digest('hex'),
          legacy: { original: '' },
          originPlatform: worktreeAuthority.platform,
          reasonCodes: ['orbit_owned_fixed_typed_operation'],
        },
      };
    };
    // Dependency preparation is derived from THIS project and THIS target.
    // Electron hydration and Orbit's native-module contract only apply when the
    // project declares Electron and the target builds a desktop artifact.
    const dependencyPlan = resolveReleaseDependencyPlan({ worktreePath, project, targetId, targetConfig });
    const buildSourceCommit = String(pinnedCommit || getSelfBuildRecord(buildId, { db })?.pinned_commit || '').trim();
    const sourceIdentity = resolveReleaseSourceIdentity({
      worktreePath,
      sourceRef: getSelfBuildRecord(buildId, { db })?.source_ref || '',
      pinnedCommit: buildSourceCommit,
      requestedVersion,
      versionRecordCommit,
    });
    appendLog(logStream, `[dispatch] ${describeReleaseSourceIdentity(sourceIdentity)}\n`);
    if (!sourceIdentity.tiedToSource) throw new Error(sourceIdentity.error);
    updateBuild(db, legacyBuildId, {
      ...(sourceIdentity.versionKnown ? { version: sourceIdentity.version } : {}),
      source_commit: sourceIdentity.commit,
    });
    appendLog(logStream, `[dispatch] ${describeReleaseDependencyPlan(dependencyPlan)}\n`);
    const dependencyCommand = resolveDependencyCommand(worktreePath, targetConfig, config);
    if (dependencyCommand !== 'npm ci --ignore-scripts') {
      throw new Error(describeDependencyFailure({
        plan: dependencyPlan,
        stage: 'lockfile-check',
        packageName: 'package-lock.json',
        project,
        targetId,
        sourceCommit: sourceIdentity.commit,
        detail: 'A detached release installs exactly the locked dependency set, so package-lock.json must be committed.',
      }));
    }
    const prepareDependencies = dependencyPlan.mode === 'orbit-native-bootstrap'
      ? dependencyBootstrapFn
      : projectDependencyFn;
    let dependencyEvidence;
    try {
      dependencyEvidence = await prepareDependencies({
        worktreePath,
        projectRoot,
        buildId,
        env: isolatedEnv,
        timeoutMs,
        plan: dependencyPlan,
        runCommand: (command, cwd, options) => runReleaseCommand(fixedRecord(command, cwd, options.label), {
          authority: worktreeAuthority,
          timeoutMs: options.timeoutMs,
          logStream,
          label: `dependency:${options.label || ++fixedSequence}`,
          project,
          requestKey: `release:${worktreeAuthority.nodeId}:${buildId}:dependency:${fixedSequence++}`,
          environment: dependencyBootstrapCommandEnvironment(options.env, isolatedVariables),
          signing,
          getSecretFn,
          signal,
        }),
        persistEvidence: evidence => setSelfBuildDependencyBootstrapEvidence({ db, buildId, evidence }),
      });
    } catch (error) {
      const evidence = error?.dependencyBootstrapEvidence || null;
      throw new Error(describeDependencyFailure({
        plan: dependencyPlan,
        stage: error?.dependencyFailure?.stage || evidence?.failedStage || 'dependency-preparation',
        packageName: error?.dependencyFailure?.packageName || evidence?.failedPackage || '',
        project,
        targetId,
        sourceCommit: sourceIdentity.commit,
        detail: error?.message || String(error),
      }));
    }
    if (!dependencyBootstrapIsVerified(dependencyEvidence)) {
      throw new Error(describeDependencyFailure({
        plan: dependencyPlan,
        stage: 'dependency-verification',
        project,
        targetId,
        sourceCommit: sourceIdentity.commit,
        detail: dependencyEvidence?.failureReason || 'Dependency preparation did not produce verified evidence.',
      }));
    }
    transitionSelfBuild({ db, buildId, from: 'worktree_created', to: 'dependencies_ready' });

    const rootVerifyRecord = config.commandRecords?.verify;
    if (rootVerifyRecord && rootVerifyRecord.migration?.state !== 'disabled') {
      const rootVerify = await runSelfRole(rootVerifyRecord, 'rootVerify');
      if (rootVerify.timedOut || rootVerify.error || rootVerify.exitCode !== 0) {
        status = rootVerify.timedOut ? 'timeout' : 'failed';
        verifyResult = 'failed';
        verifyOutput = clipOutput(`${rootVerify.stdout || ''}${rootVerify.stderr ? `\n${rootVerify.stderr}` : ''}`.trim());
        failSelfBuild(db, buildId, rootVerify.error || `Root verification failed (exit ${rootVerify.exitCode}).`);
        return;
      }
      verifyResult = 'passed';
      appendLog(logStream, '\n[dispatch] isolated root verification passed.\n');
    }

    const selfProcessController = {
      async register(child, label, stream, commandHandle) {
        const hostIdentity = getReleaseHostIdentity();
        const identity = await captureSelfBuildProcessIdentity(child?.pid, { hostIdentity });
        transitionSelfBuild({
          db,
          buildId,
          from: 'dependencies_ready',
          to: 'building',
          fields: identity,
        });
        // Same launch-time identity capture the regular builds record, so both
        // cancel paths hand the shared termination primitive the same shape.
        const ownership = createOwnedProcessOwnership({
          pid: child?.pid,
          startedAt: identity.process_started_at,
          hostIdentity,
          processGroup: false,
          groupId: child?.pid ? `tree-root:${child.pid}` : null,
          child,
          label: label || 'targetBuild',
        });
        this.current = { child, commandHandle, label, logStream: stream, ownership };
        if (processOwnership) processOwnership.ownership = ownership;
      },
    };
    if (project === 'orbit' && targetConfig.platform === 'win') {
      const preflight = preflightOrbitSelfBuildOutput(worktreePath, { log });
      appendLog(logStream, `[dispatch] isolated self-build output preflight passed; cleanedHusk=${preflight.cleanedHusk === true}\n`);
    }
    const build = await runReleaseCommand(targetConfig.commandRecords?.build, {
      authority: worktreeAuthority,
      timeoutMs,
      logStream,
      label: 'targetBuild',
      project,
      requestKey: `release:${worktreeAuthority.nodeId}:${buildId}:targetBuild`,
      environment: isolatedVariables,
      signing,
      getSecretFn,
      processController: selfProcessController,
      signal,
    });
    droppedSigningSecrets = build.typedResult?.droppedSecrets || [];
    logDroppedSigningSecrets(logStream, log, targetConfig.platform, droppedSigningSecrets);
    if (build.timedOut) {
      status = 'timeout';
      failSelfBuild(db, buildId, SELF_BUILD_TIMEOUT_OUTCOME.terminalFailureReason);
      return;
    }
    if (build.typedResult?.cancelled || ['cancelled', 'killed_after_grace'].includes(build.typedResult?.outcome)) {
      const error = new Error('Isolated self-build cancellation requested.');
      error.name = 'AbortError';
      throw error;
    }
    if (build.error || build.exitCode !== 0) {
      status = 'failed';
      failSelfBuild(db, buildId, build.error || `Build command failed (exit ${build.exitCode}).`);
      return;
    }

    const targetVerifyRecord = targetConfig.commandRecords?.verify;
    if (targetVerifyRecord && targetVerifyRecord.migration?.state !== 'disabled') {
      const targetVerify = await runSelfRole(targetVerifyRecord, 'targetVerify');
      verifyResult = targetVerify.exitCode === 0 && !targetVerify.timedOut && !targetVerify.error ? 'passed' : 'failed';
      verifyOutput = clipOutput(`${targetVerify.stdout || ''}${targetVerify.stderr ? `\n${targetVerify.stderr}` : ''}`.trim());
      if (verifyResult !== 'passed') {
        status = targetVerify.timedOut ? 'timeout' : 'failed';
        failSelfBuild(db, buildId, targetVerify.error || `Target verification failed (exit ${targetVerify.exitCode}).`);
        return;
      }
    } else if (verifyResult === null) {
      verifyResult = LEGACY_VERIFICATION_NOT_RUN;
      verifyOutput = '';
    }

    // Built-in macOS verifier (#7508), isolated self-build path. Runs against
    // the immutable build worktree before artifact staging moves anything.
    {
      const macOutcome = await verifyMacBuild({
        project,
        targetConfig,
        root: worktreePath,
        artifactManifest,
      });
      if (!macOutcome.notApplicable) {
        const note = formatVerificationOutcome(macOutcome);
        appendLog(logStream, `\n[dispatch] built-in ${note}\n`);
        verifyOutput = clipOutput([verifyOutput, note].filter(Boolean).join('\n'));
        verifyResult = applyBuiltInVerification(verifyResult, macOutcome).result;
        if (verifyResult === VERIFICATION_FAILED) {
          status = 'failed';
          failSelfBuild(db, buildId, `Built-in Mac build verification failed: ${note}`);
          return;
        }
      }
    }

    // Built-in APK signature verifier (#7510), isolated self-build path.
    {
      const apkOutcome = await verifyApkSignature({
        targetConfig,
        root: worktreePath,
        artifactManifest,
      });
      if (!apkOutcome.notApplicable) {
        const note = formatVerificationOutcome(apkOutcome);
        appendLog(logStream, `\n[dispatch] built-in ${note}\n`);
        verifyOutput = clipOutput([verifyOutput, note].filter(Boolean).join('\n'));
        verifyResult = applyBuiltInVerification(verifyResult, apkOutcome).result;
        if (verifyResult === VERIFICATION_FAILED) {
          status = 'failed';
          failSelfBuild(db, buildId, `Built-in APK signature verification failed: ${note}`);
          return;
        }
      }
    }

    // Built-in Windows Authenticode verifier (#7509), isolated self-build path.
    // Runs against the immutable build worktree before artifact staging moves
    // anything. Signature validity and signer policy are folded as two
    // separately named outcomes, so a wrong-signer build fails on its own check
    // rather than hiding behind a valid-signature pass.
    {
      const windowsOutcomes = await verifyWindowsSigning({
        targetConfig,
        root: worktreePath,
        artifactManifest,
        signingReportPath: signingCapture.reportPath,
      });
      for (const windowsOutcome of [windowsOutcomes.signature, windowsOutcomes.signerPolicy]) {
        if (windowsOutcome.notApplicable) continue;
        const note = formatVerificationOutcome(windowsOutcome);
        appendLog(logStream, `\n[dispatch] built-in ${note}\n`);
        verifyOutput = clipOutput([verifyOutput, note].filter(Boolean).join('\n'));
        verifyResult = applyBuiltInVerification(verifyResult, windowsOutcome).result;
        if (verifyResult === VERIFICATION_FAILED) {
          status = 'failed';
          failSelfBuild(db, buildId, `Built-in Windows signing verification failed: ${note}`);
          return;
        }
      }
    }

    const versionRecord = config.commandRecords?.version;
    if (versionRecord && versionRecord.migration?.state !== 'disabled') {
      const versionRun = await runSelfRole(versionRecord, 'version');
      version = String(versionRun.stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || null;
      if (versionRun.timedOut || versionRun.error || versionRun.exitCode !== 0 || !version) {
        status = versionRun.timedOut ? 'timeout' : 'failed';
        failSelfBuild(db, buildId, versionRun.error || 'Version command failed.');
        return;
      }
    } else {
      version = readProjectVersion(worktreePath);
    }
    if ((requestedVersion !== null && requestedVersion !== undefined) || versionRecordCommit) {
      versionCommit = String(versionRecordCommit || '').trim() || null;
      versionRecordState = versionCommit ? 'recorded' : 'unrecorded';
      versionRecordMessage = versionCommit
        ? `Version ${version} is recorded by ${versionCommit.slice(0, 12)}.`
        : 'The requested version exists only inside the immutable build workspace.';
    }

    const notesRecord = config.commandRecords?.releaseNotes;
    if (notesRecord && notesRecord.migration?.state !== 'disabled') {
      const notesRun = await runSelfRole(notesRecord, 'releaseNotes');
      if (notesRun.timedOut || notesRun.error || notesRun.exitCode !== 0) {
        status = notesRun.timedOut ? 'timeout' : 'failed';
        failSelfBuild(db, buildId, notesRun.error || 'Release notes command failed.');
        return;
      }
      releaseNotesPath = writeReleaseNotes(project, legacyBuildId, notesRun.stdout || '', worktreePath);
    }

    markSelfBuildCommandComplete({ db, buildId });
    transitionSelfBuild({ db, buildId, from: 'building', to: 'artifact_staging' });
    const stagingRow = getSelfBuildRecord(buildId, { db });
    const staging = await stageSelfBuildArtifacts({
      db,
      buildRow: stagingRow,
      signal,
      processStartedAt: getSelfBuildProcessStartMarker(process.pid) || nowSql(),
    });
    if (!['staged', 'completed_after_abort', 'recovered_final', 'recovered_missing_complete_marker', 'resumed_temp_ready'].includes(staging.outcome)) {
      throw new Error(`Artifact staging did not complete: ${staging.outcome}.`);
    }
    artifactManifest = staging.manifest?.entries
      || staging.inspection?.manifest?.entries
      || staging.recovery?.inspection?.manifest?.entries
      || [];
    const stagedBuild = getSelfBuildRecord(buildId, { db });
    const capturedSigning = persistSigningOutcomes(artifactManifest, signingCapture, {
      platform: targetConfig.platform,
      signingPlatform: signingPlatformFor(targetConfig, config),
      config,
      droppedSecrets: droppedSigningSecrets,
    });
    signingOutcomes = capturedSigning.signingOutcomes;
    artifactManifest = stampArtifactSigning(
      deriveBuildArtifactManifest({
        project,
        version,
        targetConfig,
        artifacts: capturedSigning.artifacts,
        artifactRoot: stagedBuild?.artifact_root,
      }),
      signingOutcomes,
    );
    const signingSummary = summarizeArtifactSigning(signingOutcomes);
    if (signingSummary) appendLog(logStream, `[dispatch] signing ${signingSummary.label}\n`);
    if (stagedBuild?.phase !== 'verifying') {
      throw new Error(`Self-build ${buildId} was not in verifying after artifact staging (phase=${stagedBuild?.phase || 'missing'}).`);
    }
    if (verifyResult === 'failed') {
      status = 'failed';
      failSelfBuild(db, buildId, 'Verification failed after artifact staging.');
      return;
    }
    const successFields = {
      version,
      finished_at: nowSql(),
      status: 'succeeded',
      artifact_manifest: JSON.stringify(artifactManifest),
      signing_outcomes: JSON.stringify(signingOutcomes),
      verify_result: verifyResult,
      verify_output: verifyOutput,
      release_notes_path: releaseNotesPath,
      version_commit: versionCommit,
      version_record_state: versionRecordState,
      version_record_message: versionRecordMessage,
    };
    const persistVerifiedSuccess = () => {
      markSelfBuildVerified({
        db,
        buildId,
        report: {
          verify_result: verifyResult || LEGACY_VERIFICATION_NOT_RUN,
          contract: isVerificationPass(verifyResult) ? 'verifyCommand' : 'none',
        },
      });
      updateBuild(db, legacyBuildId, successFields);
    };
    if (typeof db.transaction === 'function') db.transaction(persistVerifiedSuccess)();
    else persistVerifiedSuccess();
    status = 'succeeded';
    const publication = await publishVerifiedDesktopBuild({
      db,
      buildId: legacyBuildId,
      project,
      projectRoot,
      targetId,
      config,
      node,
      log,
      logStream,
      status,
      versionRecordState,
      buildFields: successFields,
    });
    status = publication.status;
    if (status !== 'succeeded') return;
    try {
      recordIsolationTelemetry(db, {
        slug: project, eventType: 'runner-isolation-confirmed', severity: 'info',
        detail: 'Orbit self-build completed in its dedicated release worktree.',
        metadata: { runnerFamily: 'self-build', canonicalUntouchedByRun: true, buildId },
      });
    } catch (telemetryError) {
      safeLog(log, `[dispatch] self-build isolation evidence could not be recorded: ${telemetryError?.message || telemetryError}`);
    }
  } catch (err) {
    appendLog(logStream, `\n[dispatch-error] ${err?.message || err}\n`);
    const row = getSelfBuildRecord(buildId, { db });
    if (row?.phase === 'verified') {
      status = 'succeeded';
    } else if (err?.name === 'AbortError' || signal?.aborted) {
      if (row?.phase === 'artifact_staging') {
        transitionSelfBuild({
          db,
          buildId,
          from: 'artifact_staging',
          to: 'cancelling',
          fields: { terminal_failure_reason: 'artifact_staging_aborted_before_rename' },
        });
        transitionSelfBuild({ db, buildId, from: 'cancelling', to: 'cancelled' });
      } else {
        failSelfBuild(db, buildId, err?.message || String(err));
      }
      status = 'cancelled';
    } else {
      failSelfBuild(db, buildId, err?.message || String(err));
      status = 'failed';
    }
  } finally {
    updateBuild(db, legacyBuildId, {
      version,
      finished_at: nowSql(),
      status,
      artifact_manifest: JSON.stringify(artifactManifest),
      signing_outcomes: JSON.stringify(signingOutcomes),
      verify_result: verifyResult,
      verify_output: verifyOutput,
      release_notes_path: releaseNotesPath,
      version_commit: versionCommit,
      version_record_state: versionRecordState,
      version_record_message: versionRecordMessage,
    });
    releaseReleaseBuildLock({ db, buildId, lockKey });
    appendLog(logStream, `\n[dispatch] isolated self-build command finished status=${status}\n`);
    logStream.end();
    const cleanup = snapshotWorkspace
      ? cleanupBuildSnapshotWorkspace({ workspacePath: worktreePath, buildRoot })
      : await cleanupReleaseWorktreeAsync({ worktreePath, buildRoot });
    if (!cleanup.ok) {
      safeLog(log, `[dispatch] isolated self-build ${buildId} cleanup failed: ${cleanup.error || 'owned worktree remains'}`);
    }
    safeLog(log, `[dispatch] isolated self-build ${buildId} command finished status=${status}`);
  }
}

function startSnapshotReleaseBuild({
  project,
  projectRoot,
  targetId,
  targetConfig,
  config,
  db,
  node,
  timeoutMs,
  log,
  getSecretFn,
  requestedVersion,
  prepareWorktree,
  prepareVersion,
  releaseBuildRoot,
  dependencyBootstrapFn,
  signal,
  authority,
  sourceSnapshot,
  captureSnapshotFn,
  sourceRef,
  versionRecordCommit,
}) {
  const host = validateSelfBuildHostTarget({ target: targetId, targetConfig });
  if (!host.ok) return { ok: false, statusCode: 400, error: host.error };

  const artifactSpec = normalizeArtifactSpec(targetConfig);
  const legacyBuildId = generateBuildId(db);
  const hostIdentity = getReleaseHostIdentity();
  let selfBuild = null;
  db.transaction(() => {
    insertRunningBuild(db, {
      id: legacyBuildId,
      project,
      platform: targetConfig.platform,
      target: targetId,
      kind: targetConfig.kind,
      node,
      started_at: nowSql(),
      status: 'preparing',
      upload_intent: null,
      log_path: null,
    });
    selfBuild = createSelfBuildRequest({
      db,
      legacyBuildId,
      project,
      target: targetId,
      sourceRef: 'snapshot',
      hostPlatform: host.hostPlatform,
      hostIdentity,
      pinnedCommit: '0'.repeat(64),
      artifactSpec,
    });
  })();

  const buildId = selfBuild.build_id;
  const logPath = join(buildsLogDir(), `${sanitizeSlug(project)}-${buildId}.log`);
  updateBuild(db, legacyBuildId, { log_path: logPath });
  const preparationLog = createBoundedBuildLogStream(logPath);
  appendLog(preparationLog, '[dispatch] Preparing a copy of your current project.\n');

  const lock = acquireReleaseBuildLock({ db, buildId, hostIdentity });
  if (!lock.ok) {
    failSelfBuild(db, buildId, lock.error);
    updateBuild(db, legacyBuildId, { status: 'failed', finished_at: nowSql() });
    appendLog(preparationLog, `[dispatch-error] ${lock.error}\n`);
    preparationLog.end();
    return { ok: false, statusCode: 409, error: lock.error, buildId, legacyBuildId, logPath };
  }

  const activeKey = activeBuildKey(project, targetId);
  const abortController = new AbortController();
  if (signal?.aborted) abortController.abort();
  else signal?.addEventListener?.('abort', () => abortController.abort(), { once: true });
  const processOwnership = { ownership: null };

  const promise = (async () => {
    let workspace = null;
    try {
      transitionSelfBuild({ db, buildId, from: 'requested', to: 'locked' });
      if (abortController.signal.aborted) throw Object.assign(new Error('Build cancelled while preparing its source snapshot.'), { name: 'AbortError' });
      const snapshot = sourceSnapshot
        ? validateBuildSourceSnapshot(sourceSnapshot)
        : await captureSnapshotFn({
          projectRoot,
          sourceRef,
          buildId: `${project}-${buildId}-source`,
          releaseRoot: releaseBuildRoot,
        });
      if (abortController.signal.aborted) {
        throw Object.assign(new Error('Build cancelled while preparing its source snapshot.'), { name: 'AbortError' });
      }
      updateBuild(db, legacyBuildId, { status: 'running', source_commit: snapshot.digest });
      const frozenSnapshotArtifacts = freezeArtifactRequest({
        artifactSpec,
        requestedTarget: targetId,
        pinnedCommit: snapshot.digest,
      });
      const frozenUpdate = db.prepare(`
        UPDATE self_builds
           SET pinned_commit = ?, artifact_request_json = ?
         WHERE build_id = ? AND phase = 'locked'
      `).run(snapshot.digest, JSON.stringify(frozenSnapshotArtifacts), buildId);
      if (frozenUpdate.changes !== 1) throw new Error('The immutable snapshot artifact request could not be frozen.');
      transitionSelfBuild({
        db,
        buildId,
        from: 'locked',
        to: 'pinned',
        fields: { pinned_commit: snapshot.digest },
      });
      appendLog(preparationLog, `[dispatch] Source snapshot ${snapshot.digest} captured with ${snapshot.entries.length} entries.\n`);
      workspace = await createBuildSnapshotWorkspaceInWorker(snapshot, { temporaryRoot: releaseBuildRoot || undefined });
      transitionSelfBuild({
        db,
        buildId,
        from: 'pinned',
        to: 'worktree_created',
        fields: { worktree_path: workspace.workspacePath },
      });
      if (requestedVersion !== undefined) {
        if (typeof prepareWorktree === 'function') await prepareWorktree(workspace.workspacePath, config, requestedVersion);
        else if (typeof prepareVersion === 'function') await prepareVersion(workspace.workspacePath, config, requestedVersion);
      }
      preparationLog.end();
      return await runSelfBuildLifecycle({
        db,
        buildId,
        legacyBuildId,
        project,
        projectRoot,
        worktreePath: workspace.workspacePath,
        buildRoot: workspace.buildRoot,
        targetId,
        targetConfig,
        config,
        timeoutMs,
        logPath,
        log,
        getSecretFn,
        lockKey: lock.lockKey,
        dependencyBootstrapFn,
        signal: abortController.signal,
        authority,
        node,
        snapshotWorkspace: true,
        requestedVersion,
        versionRecordCommit,
        pinnedCommit: snapshot.digest,
        processOwnership,
      });
    } catch (err) {
      appendLog(preparationLog, `[dispatch-error] ${err?.message || err}\n`);
      preparationLog.end();
      failSelfBuild(db, buildId, err?.message || String(err));
      updateBuild(db, legacyBuildId, {
        status: err?.name === 'AbortError' ? 'cancelled' : 'failed',
        finished_at: nowSql(),
      });
      releaseReleaseBuildLock({ db, buildId, lockKey: lock.lockKey });
      if (workspace) cleanupBuildSnapshotWorkspace(workspace);
      safeLog(log, `[dispatch] source snapshot preparation failed for build ${buildId}: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    }
  })().finally(() => {
    activeBuilds.delete(activeKey);
  });

  activeBuilds.set(activeKey, {
    buildId,
    legacyBuildId,
    project,
    kind: targetConfig.kind,
    startedAt: nowSql(),
    promise,
    system: 'snapshot-build',
    abortController,
    processOwnership,
    cancelPromise: null,
  });
  void promise;
  return {
    ok: true,
    buildId,
    legacyBuildId,
    logPath,
    status: 'preparing',
    statusMessage: 'Preparing a copy of your current project.',
    snapshotDigest: null,
    promise,
  };
}

function startRegularSnapshotReleaseBuild({
  project,
  projectRoot,
  projectConfig,
  targetId,
  targetConfig,
  uploadIntent,
  config,
  db,
  node,
  timeoutMs,
  log,
  getSecretFn,
  requestedVersion,
  requestedBuildNumber,
  prepareVersion,
  releaseBuildRoot,
  signal,
  authority,
  sourceSnapshot,
  captureSnapshotFn,
  sourceRef,
  iosFastlane,
  androidFastlane,
  iosReleaseNumbering,
  versionRecordCommit,
}) {
  const activeKey = activeBuildKey(project, targetId);
  if (activeBuilds.has(activeKey)) return { ok: false, statusCode: 409, error: 'Build already running for this target.' };
  if (targetConfig.kind === 'ipa') {
    const anotherIosBuild = Array.from(activeBuilds.values()).some(entry => entry.project === project && entry.kind === 'ipa');
    if (anotherIosBuild) return { ok: false, statusCode: 409, error: 'An iOS build is already running for this project.' };
  }
  const resolvedProjectConfig = targetConfig.kind === 'ipa' || (targetConfig.kind === 'aab' && targetConfig.autoUpload === true)
    ? (projectConfig || loadConfig()?.projects?.[project] || null)
    : projectConfig;

  const buildId = generateBuildId(db);
  const logPath = join(buildsLogDir(), `${sanitizeSlug(project)}-${buildId}.log`);
  insertRunningBuild(db, {
    id: buildId,
    project,
    platform: targetConfig.platform,
    target: targetId,
    kind: targetConfig.kind,
    node,
    started_at: nowSql(),
    status: 'preparing',
    log_path: logPath,
    upload_intent: uploadIntent,
  });
  const preparationLog = createBoundedBuildLogStream(logPath);
  appendLog(preparationLog, '[dispatch] Preparing a copy of your current project.\n');
  const processController = createRegularBuildProcessController({ db, buildId, log });
  const activeEntry = {
    buildId,
    project,
    kind: targetConfig.kind,
    startedAt: nowSql(),
    promise: null,
    system: 'regular-dispatch',
    processController,
    authority,
    requestedVersion,
    requestedBuildNumber,
    cancelPromise: null,
  };
  activeBuilds.set(activeKey, activeEntry);
  const promise = (async () => {
    let workspace = null;
    let lifecycleStarted = false;
    try {
      if (signal?.aborted) throw Object.assign(new Error('Build cancelled while preparing its source snapshot.'), { name: 'AbortError' });
      const snapshot = sourceSnapshot
        ? validateBuildSourceSnapshot(sourceSnapshot)
        : await captureSnapshotFn({
          projectRoot,
          sourceRef,
          buildId: `${project}-${buildId}-source`,
          releaseRoot: releaseBuildRoot,
        });
      if (processController.cancelRequested || signal?.aborted) {
        throw Object.assign(new Error('Build cancelled while preparing its source snapshot.'), { name: 'AbortError' });
      }
      updateBuild(db, buildId, { status: 'running', source_commit: snapshot.digest });
      appendLog(preparationLog, `[dispatch] Source snapshot ${snapshot.digest} captured with ${snapshot.entries.length} entries.\n`);
      workspace = await createBuildSnapshotWorkspaceInWorker(snapshot, { temporaryRoot: releaseBuildRoot || undefined });
      const snapshotAuthority = releaseCommandAuthority(workspace.workspacePath, {
        nodeId: authority.nodeId,
        platform: authority.platform,
        nodeKind: authority.nodeKind,
        available: authority.available,
        capabilities: authority.capabilities,
      });
      const snapshotRelease = rebaseSnapshotReleaseConfig(config, targetId, projectRoot, workspace.workspacePath);
      preparationLog.end();
      lifecycleStarted = true;
      return await runBuildLifecycle({
        db,
        buildId,
        project,
        projectRoot: workspace.workspacePath,
        projectConfig: resolvedProjectConfig,
        targetId,
        targetConfig: snapshotRelease.targetConfig,
        uploadIntent,
        config: snapshotRelease.config,
        timeoutMs,
        logPath,
        log,
        getSecretFn,
        iosFastlane,
        androidFastlane,
        iosReleaseNumbering,
        node,
        processController,
        authority: snapshotAuthority,
        requestedVersion,
        requestedBuildNumber,
        prepareVersion,
        pinnedSourceCommit: snapshot.digest,
        immutableSnapshot: true,
        versionRecordCommit,
      });
    } catch (err) {
      if (!lifecycleStarted) {
        appendLog(preparationLog, `[dispatch-error] ${err?.message || err}\n`);
        preparationLog.end();
        updateBuild(db, buildId, {
          status: err?.name === 'AbortError' ? 'cancelled' : 'failed',
          finished_at: nowSql(),
        });
      }
      safeLog(log, `[dispatch] source snapshot preparation failed for build ${buildId}: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      if (workspace) cleanupBuildSnapshotWorkspace(workspace);
    }
  })().finally(() => {
    activeBuilds.delete(activeKey);
  });
  activeEntry.promise = promise;
  void promise;
  return {
    ok: true,
    buildId,
    logPath,
    status: 'preparing',
    statusMessage: 'Preparing a copy of your current project.',
    snapshotDigest: null,
    promise,
  };
}

async function installTaggedMobileDependencies({
  worktreePath,
  timeoutMs,
  logStream,
  processController,
  signal,
  authority,
  plan = null,
  project = '',
  targetId = '',
  sourceCommit = '',
}) {
  const failure = (stage, packageName, detail) => new Error(describeDependencyFailure({
    plan, stage, packageName, project, targetId, sourceCommit, detail,
  }));
  if (!existsSync(join(worktreePath, 'package-lock.json'))) {
    throw failure('lockfile-check', 'package-lock.json', 'A tagged mobile release installs exactly the locked dependency set, so package-lock.json must be committed.');
  }
  appendLog(logStream, '[dispatch] Installing exact dependencies in the detached mobile release worktree.\n');
  const npm = resolveNpmInvocation(authority);
  if (!npm) throw failure('npm-resolution', 'npm', 'Orbit could not find a safe native npm entry point for this build machine.');
  const result = await spawnAgent({
    cmd: npm.executable,
    args: [...npm.prefixArgs, 'ci'],
    cwd: worktreePath,
    projectRoot: worktreePath,
    timeoutMs,
    label: 'tagged-mobile-dependencies',
    onStdout: chunk => appendLog(logStream, chunk),
    onStderr: chunk => appendLog(logStream, chunk),
    onSpawn: child => {
      processController?.register(child, 'tagged-mobile-dependencies', logStream);
      if (signal?.aborted) child.kill('SIGTERM');
      else signal?.addEventListener?.('abort', () => child.kill('SIGTERM'), { once: true });
    },
  });
  if (result.code !== 0) {
    throw failure(
      'dependency-install',
      '',
      `${[npm.executable, ...npm.prefixArgs, 'ci'].join(' ')} exited with code ${result.code ?? 'unknown'}.`,
    );
  }
  // A declared package that is absent after the install is named exactly, so the
  // operator sees the missing dependency instead of a generic start failure.
  const { manifest, error: manifestError } = readProjectManifest(worktreePath);
  if (manifestError) throw failure('manifest-read', 'package.json', manifestError);
  const missing = [...requiredDependencyNames(manifest)]
    .filter(name => !existsSync(join(worktreePath, 'node_modules', ...name.split('/'))));
  if (missing.length) {
    throw failure('declared-dependency-check', missing[0], `${missing.length} declared package(s) are absent after the install: ${missing.slice(0, 8).join(', ')}.`);
  }
}

function startTaggedMobileReleaseBuild({
  project,
  projectRoot,
  projectConfig,
  targetId,
  targetConfig,
  uploadIntent,
  config,
  db,
  node,
  timeoutMs,
  log,
  getSecretFn,
  sourceRef,
  requestedVersion,
  requestedBuildNumber,
  releaseBuildRoot,
  signal,
  authority,
  versionRecordCommit,
  iosFastlane,
  androidFastlane,
  iosReleaseNumbering,
  installDependenciesFn,
}) {
  const activeKey = activeBuildKey(project, targetId);
  if (activeBuilds.has(activeKey)) return { ok: false, statusCode: 409, error: 'Build already running for this target.' };
  if (targetConfig.kind === 'ipa') {
    const anotherIosBuild = Array.from(activeBuilds.values()).some(entry => entry.project === project && entry.kind === 'ipa');
    if (anotherIosBuild) return { ok: false, statusCode: 409, error: 'An iOS build is already running for this project.' };
  }
  const resolvedProjectConfig = projectConfig || loadConfig()?.projects?.[project] || null;

  const buildId = generateBuildId(db);
  const logPath = join(buildsLogDir(), `${sanitizeSlug(project)}-${buildId}.log`);
  insertRunningBuild(db, {
    id: buildId,
    project,
    platform: targetConfig.platform,
    target: targetId,
    kind: targetConfig.kind,
    node,
    started_at: nowSql(),
    status: 'preparing',
    log_path: logPath,
    upload_intent: uploadIntent,
  });
  const preparationLog = createBoundedBuildLogStream(logPath);
  appendLog(preparationLog, `[dispatch] Preparing detached mobile release worktree from ${sourceRef}.\n`);
  const processController = createRegularBuildProcessController({ db, buildId, log });
  const activeEntry = {
    buildId,
    project,
    kind: targetConfig.kind,
    startedAt: nowSql(),
    promise: null,
    system: 'regular-dispatch',
    processController,
    authority,
    requestedVersion,
    requestedBuildNumber,
    cancelPromise: null,
  };
  activeBuilds.set(activeKey, activeEntry);
  const promise = (async () => {
    let worktree = null;
    let lifecycleStarted = false;
    try {
      if (signal?.aborted) throw Object.assign(new Error('Build cancelled while preparing its release worktree.'), { name: 'AbortError' });
      const pinnedCommit = await resolvePinnedCommitAsync(projectRoot, sourceRef);
      updateBuild(db, buildId, { source_commit: pinnedCommit });
      worktree = await createReleaseWorktreeAsync({
        projectRoot,
        buildId: `${project}-${buildId}-mobile`,
        pinnedCommit,
        releaseRoot: releaseBuildRoot,
      });
      // #6976-follow-up: the detached worktree is a real `git worktree` checkout, so any
      // native project file the mobile project's .gitignore keeps untracked (gradle wrapper,
      // generated launcher/splash resources, keystore.properties, local.properties, iOS Pods
      // config, etc.) is on disk in the canonical project folder but missing here. Seed it in
      // before any dependency install or `cap sync` step touches the worktree.
      seedMobileNativeReleaseFiles({
        canonicalRoot: projectRoot,
        worktreeRoot: worktree.worktreePath,
        log: preparationLog,
      });
      seedMobileReleaseEnvFiles({
        canonicalRoot: projectRoot,
        worktreeRoot: worktree.worktreePath,
        log: preparationLog,
      });
      const worktreeAuthority = releaseCommandAuthority(worktree.worktreePath, {
        nodeId: authority.nodeId,
        platform: authority.platform,
        nodeKind: authority.nodeKind,
        available: authority.available,
        capabilities: authority.capabilities,
      });
      const release = rebaseSnapshotReleaseConfig(config, targetId, projectRoot, worktree.worktreePath);
      // Mobile releases prepare only what the project declares. Electron setup
      // and Orbit's native-module contract never apply to this target.
      const dependencyPlan = resolveReleaseDependencyPlan({
        worktreePath: worktree.worktreePath,
        project,
        targetId,
        targetConfig,
      });
      const sourceIdentity = resolveReleaseSourceIdentity({
        worktreePath: worktree.worktreePath,
        sourceRef,
        pinnedCommit,
        requestedVersion,
        versionRecordCommit,
      });
      appendLog(preparationLog, `[dispatch] ${describeReleaseSourceIdentity(sourceIdentity)}\n`);
      if (!sourceIdentity.tiedToSource) throw new Error(sourceIdentity.error);
      updateBuild(db, buildId, {
        ...(sourceIdentity.versionKnown ? { version: sourceIdentity.version } : {}),
        source_commit: pinnedCommit,
      });
      appendLog(preparationLog, `[dispatch] ${describeReleaseDependencyPlan(dependencyPlan)}\n`);
      if (dependencyPlan.mode !== 'project-dependencies') {
        throw new Error(describeDependencyFailure({
          plan: dependencyPlan,
          stage: 'dependency-plan',
          project,
          targetId,
          sourceCommit: pinnedCommit,
          detail: 'A mobile release must never run Orbit\'s Electron or native-module bootstrap.',
        }));
      }
      await installDependenciesFn({
        worktreePath: worktree.worktreePath,
        timeoutMs,
        logStream: preparationLog,
        processController,
        signal,
        authority: worktreeAuthority,
        plan: dependencyPlan,
        project,
        targetId,
        sourceCommit: pinnedCommit,
      });
      if (processController.cancelRequested || signal?.aborted) {
        throw Object.assign(new Error('Build cancelled while preparing its release worktree.'), { name: 'AbortError' });
      }
      const releaseVersion = sourceIdentity.version ?? requestedVersion ?? readProjectVersion(worktree.worktreePath);
      const effectiveVersionRecordCommit = versionRecordCommit
        || (sourceIdentity.declaredVersion && releaseVersion === sourceIdentity.declaredVersion ? pinnedCommit : null);
      updateBuild(db, buildId, { status: 'running' });
      preparationLog.end();
      lifecycleStarted = true;
      return await runBuildLifecycle({
        db,
        buildId,
        project,
        projectRoot: worktree.worktreePath,
        projectConfig: resolvedProjectConfig,
        targetId,
        targetConfig: release.targetConfig,
        uploadIntent,
        config: release.config,
        timeoutMs,
        logPath,
        log,
        getSecretFn,
        iosFastlane,
        androidFastlane,
        iosReleaseNumbering,
        node,
        processController,
        authority: worktreeAuthority,
        requestedVersion: releaseVersion,
        requestedBuildNumber,
        pinnedSourceCommit: pinnedCommit,
        immutableSnapshot: true,
        versionRecordCommit: effectiveVersionRecordCommit,
      });
    } catch (err) {
      if (!lifecycleStarted) {
        appendLog(preparationLog, `[dispatch-error] ${err?.message || err}\n`);
        preparationLog.end();
        updateBuild(db, buildId, {
          status: err?.name === 'AbortError' ? 'cancelled' : 'failed',
          finished_at: nowSql(),
        });
      }
      safeLog(log, `[dispatch] tagged mobile release preparation failed for build ${buildId}: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      if (worktree) {
        // Mobile artifacts used to disappear with the owned worktree, including
        // a verified IPA held at the notes gate. Retain the existing checksummed
        // manifest before cleanup; if retention fails preserve the worktree.
        try {
          await retainMobileBuildArtifacts({ db, buildId, project });
          await cleanupReleaseWorktreeAsync(worktree);
        } catch (error) {
          safeLog(log, `[dispatch] preserving mobile worktree ${buildId}: ${error.message}`);
        }
      }
    }
  })().finally(() => {
    activeBuilds.delete(activeKey);
  });
  activeEntry.promise = promise;
  void promise;
  return {
    ok: true,
    buildId,
    logPath,
    status: 'preparing',
    statusMessage: `Preparing detached mobile release worktree from ${sourceRef}.`,
    promise,
  };
}

function startOrbitReleaseBuild({
  project,
  projectRoot,
  targetId,
  targetConfig,
  config,
  db,
  node,
  timeoutMs,
  log,
  getSecretFn,
  sourceRef,
  requestedVersion,
  prepareWorktree,
  releaseBuildRoot,
  dependencyBootstrapFn,
  signal,
  authority,
  versionRecordCommit,
}) {
  const host = validateSelfBuildHostTarget({ target: targetId, targetConfig });
  if (!host.ok) return { ok: false, statusCode: 400, error: host.error };

  const artifactSpec = normalizeArtifactSpec(targetConfig);
  const legacyBuildId = generateBuildId(db);
  const hostIdentity = getReleaseHostIdentity();
  let selfBuild = null;
  db.transaction(() => {
    insertRunningBuild(db, {
      id: legacyBuildId,
      project,
      platform: targetConfig.platform,
      target: targetId,
      kind: targetConfig.kind,
      node,
      started_at: nowSql(),
      upload_intent: null,
      log_path: null,
    });
    selfBuild = createSelfBuildRequest({
      db,
      legacyBuildId,
      project,
      target: targetId,
      sourceRef,
      hostPlatform: host.hostPlatform,
      hostIdentity,
      pinnedCommit: '0'.repeat(40),
      artifactSpec,
    });
  })();

  const buildId = selfBuild.build_id;
  const logPath = join(buildsLogDir(), `${sanitizeSlug(project)}-${buildId}.log`);
  updateBuild(db, legacyBuildId, { log_path: logPath });
  const preparationLog = createBoundedBuildLogStream(logPath);
  appendLog(preparationLog, `[dispatch] Preparing detached release worktree from ${sourceRef}.\n`);
  const lock = acquireReleaseBuildLock({ db, buildId, hostIdentity });
  if (!lock.ok) {
    failSelfBuild(db, buildId, lock.error);
    updateBuild(db, legacyBuildId, { status: 'failed', finished_at: nowSql() });
    appendLog(preparationLog, `[dispatch-error] ${lock.error}\n`);
    preparationLog.end();
    return { ok: false, statusCode: 409, error: lock.error, buildId, legacyBuildId, logPath };
  }

  const activeKey = activeBuildKey(project, targetId);
  const abortController = new AbortController();
  if (signal?.aborted) abortController.abort();
  else signal?.addEventListener?.('abort', () => abortController.abort(), { once: true });
  const processOwnership = { ownership: null };
  const promise = (async () => {
    let worktree = null;
    let lifecycleStarted = false;
    try {
      transitionSelfBuild({ db, buildId, from: 'requested', to: 'locked' });
      if (abortController.signal.aborted) throw Object.assign(new Error('Build cancelled while preparing its release worktree.'), { name: 'AbortError' });
      const pinnedCommit = await resolvePinnedCommitAsync(projectRoot, sourceRef);
      updateBuild(db, legacyBuildId, { status: 'running', source_commit: pinnedCommit });
      const frozenArtifacts = freezeArtifactRequest({ artifactSpec, requestedTarget: targetId, pinnedCommit });
      const frozenUpdate = db.prepare(`
        UPDATE self_builds
           SET pinned_commit = ?, artifact_request_json = ?
         WHERE build_id = ? AND phase = 'locked'
      `).run(pinnedCommit, JSON.stringify(frozenArtifacts), buildId);
      if (frozenUpdate.changes !== 1) throw new Error('The immutable tag artifact request could not be frozen.');
      transitionSelfBuild({ db, buildId, from: 'locked', to: 'pinned', fields: { pinned_commit: pinnedCommit } });
      worktree = await createReleaseWorktreeAsync({ projectRoot, buildId, pinnedCommit, releaseRoot: releaseBuildRoot });
      transitionSelfBuild({
        db,
        buildId,
        from: 'pinned',
        to: 'worktree_created',
        fields: { worktree_path: worktree.worktreePath },
      });
      if (requestedVersion !== undefined && typeof prepareWorktree === 'function') {
        await prepareWorktree(worktree.worktreePath, config, requestedVersion);
      }
      preparationLog.end();
      lifecycleStarted = true;
      return await runSelfBuildLifecycle({
        db,
        buildId,
        legacyBuildId,
        project,
        projectRoot,
        worktreePath: worktree.worktreePath,
        buildRoot: worktree.buildRoot,
        targetId,
        targetConfig,
        config,
        timeoutMs,
        logPath,
        log,
        getSecretFn,
        lockKey: lock.lockKey,
        dependencyBootstrapFn,
        signal: abortController.signal,
        authority,
        node,
        requestedVersion,
        versionRecordCommit,
        pinnedCommit,
        processOwnership,
      });
    } catch (err) {
      appendLog(preparationLog, `[dispatch-error] ${err?.message || err}\n`);
      preparationLog.end();
      if (!lifecycleStarted) {
        if (worktree?.worktreePath) await cleanupReleaseWorktreeAsync(worktree);
        failSelfBuild(db, buildId, err?.message || String(err));
        releaseReleaseBuildLock({ db, buildId, lockKey: lock.lockKey });
        updateBuild(db, legacyBuildId, {
          status: err?.name === 'AbortError' ? 'cancelled' : 'failed',
          finished_at: nowSql(),
        });
      }
      return { ok: false, error: err?.message || String(err) };
    }
  })().finally(() => {
    activeBuilds.delete(activeKey);
  });
  activeBuilds.set(activeKey, {
    buildId,
    legacyBuildId,
    project,
    kind: targetConfig.kind,
    startedAt: nowSql(),
    promise,
    system: 'isolated-self-build',
    abortController,
    processOwnership,
    cancelPromise: null,
  });
  void promise;
  return {
    ok: true,
    buildId,
    legacyBuildId,
    logPath,
    status: 'preparing',
    statusMessage: `Preparing detached release worktree from ${sourceRef}.`,
    promise,
  };
}

export function startReleaseBuild({
  project,
  projectRoot,
  projectConfig = null,
  target,
  platform,
  uploadIntent,
  config,
  db = getDb(),
  node = 'local',
  timeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
  log = null,
  getSecretFn = getSecret,
  sourceRef = 'HEAD',
  requestedVersion,
  versionRecordCommit,
  requestedBuildNumber,
  prepareWorktree = null,
  prepareVersion = null,
  releaseBuildRoot = null,
  isolatedSelfBuild = false,
  snapshotBuild = false,
  sourceSnapshot = null,
  captureSnapshotFn = capturePinnedBuildSourceSnapshot,
  dependencyBootstrapFn = bootstrapNativeDependencies,
  installTaggedDependenciesFn = installTaggedMobileDependencies,
  signal = null,
  iosFastlane = { ensureIosFastfileCompatibility, generateIosFastfile, runIosFastlaneUpload },
  iosReleaseNumbering = resolveIosReleaseNumbers,
  androidFastlane = { resolveAndroidPackageName, runFastlaneUpload },
  getActiveMobileBuildFn = getActiveMobileBuild,
} = {}) {
  const slug = String(project || '').trim();
  const targetId = String(target || platform || '').trim();
  const targetConfig = targetId ? config?.targets?.[targetId] : null;
  if (!slug || !projectRoot || !targetId || !targetConfig) {
    return { ok: false, statusCode: 400, error: 'Release config is missing or invalid.' };
  }
  const rejectPreflight = ({ error, code = 'build_preflight_failed', statusCode = 400 }) => recordReleaseBuildFailure({
    project: slug,
    target: targetId,
    platform: targetConfig.platform,
    kind: targetConfig.kind,
    node,
    error,
    code,
    statusCode,
    db,
  });
  const requiresIsolatedVersionWorkspace = requestedVersion !== null && requestedVersion !== undefined;
  if (requiresIsolatedVersionWorkspace && snapshotBuild !== true) {
    return rejectPreflight({
      code: 'isolated_version_workspace_required',
      error: 'Release version preparation requires an isolated build workspace.',
    });
  }
  const authority = releaseCommandAuthority(projectRoot);
  const commandRecords = [
    targetConfig.kind === 'ipa' ? null : targetConfig.commandRecords?.build,
    targetConfig.commandRecords?.verify,
    config?.commandRecords?.verify,
    config?.commandRecords?.version,
    config?.commandRecords?.releaseNotes,
  ].filter(Boolean);
  if (targetConfig.kind !== 'ipa' && !targetConfig.commandRecords?.build) {
    return rejectPreflight({ code: 'command_validation_failed', error: 'The target build command is not typed and active.' });
  }
  for (const commandRecord of commandRecords) {
    if (commandRecord.migration?.state === 'disabled') continue;
    const state = releaseCommandState(commandRecord, authority);
    if (!state.executable) {
      return rejectPreflight({
        statusCode: state.disabledReason === 'command_platform_incompatible' ? 409 : 400,
        code: state.disabledReason || (state.approvalRequired ? 'command_approval_required' : 'command_validation_failed'),
        error: 'A release command is inactive, incompatible, or invalid.',
      });
    }
  }
  const normalizedUploadIntent = targetConfig.kind === 'ipa'
    ? (uploadIntent === 'testflight' || uploadIntent === 'build_only' ? uploadIntent : (uploadIntent == null || uploadIntent === '' ? 'build_only' : null))
    : (targetConfig.kind === 'aab' && targetConfig.autoUpload === true
      ? (uploadIntent === 'upload' ? 'upload' : 'build_only')
      : null);
  if (targetConfig.kind === 'ipa' && !normalizedUploadIntent) {
    return rejectPreflight({ error: "uploadIntent must be 'testflight' or 'build_only' for an iOS build." });
  }
  const taggedMobileRelease = !sourceSnapshot
    && ['ipa', 'aab', 'apk'].includes(targetConfig.kind)
    && (isolatedSelfBuild === true || isTaggedMobileSourceRef(sourceRef));
  if (taggedMobileRelease) {
    return startTaggedMobileReleaseBuild({
      project: slug,
      projectRoot,
      projectConfig,
      targetId,
      targetConfig,
      uploadIntent: normalizedUploadIntent,
      config,
      db,
      node,
      timeoutMs,
      log,
      getSecretFn,
      sourceRef,
      requestedVersion,
      requestedBuildNumber,
      releaseBuildRoot,
      signal,
      authority,
      versionRecordCommit,
      iosFastlane,
      androidFastlane,
      iosReleaseNumbering,
      installDependenciesFn: installTaggedDependenciesFn,
    });
  }
  if (snapshotBuild === true) {
    const snapshotArgs = {
      project: slug,
      projectRoot,
      projectConfig,
      targetId,
      targetConfig,
      uploadIntent: normalizedUploadIntent,
      config,
      db,
      node,
      timeoutMs,
      log,
      getSecretFn,
      requestedVersion,
      versionRecordCommit,
      prepareWorktree,
      releaseBuildRoot,
      dependencyBootstrapFn,
      signal,
      authority,
      sourceSnapshot,
      captureSnapshotFn,
      sourceRef,
      requestedBuildNumber,
      prepareVersion,
      iosFastlane,
      androidFastlane,
      iosReleaseNumbering,
    };
    if (slug === 'orbit' && (targetConfig.platform === 'win' || targetConfig.platform === 'mac')) {
      return startSnapshotReleaseBuild(snapshotArgs);
    }
    return startRegularSnapshotReleaseBuild(snapshotArgs);
  }
  // Legacy callers can still request the earlier Git-pinned self-build mode.
  if (isolatedSelfBuild === true) {
    return startOrbitReleaseBuild({
      project: slug,
      projectRoot,
      targetId,
      targetConfig,
      config,
      db,
      node,
      timeoutMs,
      log,
      getSecretFn,
      sourceRef,
      requestedVersion,
      prepareWorktree,
      releaseBuildRoot,
      dependencyBootstrapFn,
      signal,
      authority,
    });
  }

  const activeKey = activeBuildKey(slug, targetId);
  if (activeBuilds.has(activeKey)) return { ok: false, statusCode: 409, error: 'Build already running for this target.' };
  if (targetConfig.kind === 'ipa') {
    const dispatchIpaRunning = Array.from(activeBuilds.values()).some(entry => entry.project === slug && entry.kind === 'ipa');
    const mobileBuild = getActiveMobileBuildFn(slug);
    const legacyIosRunning = String(mobileBuild?.target || '').startsWith('ios');
    if (dispatchIpaRunning || legacyIosRunning) {
      return { ok: false, statusCode: 409, error: 'An iOS build is already running for this project.' };
    }
  }

  let pinnedSourceCommit;
  try {
    pinnedSourceCommit = resolvePinnedCommit(projectRoot, sourceRef);
  } catch (error) {
    return {
      ok: false,
      statusCode: 409,
      code: 'source_commit_unavailable',
      error: error?.message || 'The exact build source commit could not be resolved.',
    };
  }

  const buildId = generateBuildId(db);
  const logPath = join(buildsLogDir(), `${sanitizeSlug(slug)}-${buildId}.log`);
  const resolvedProjectConfig = targetConfig.kind === 'ipa' || (targetConfig.kind === 'aab' && targetConfig.autoUpload === true)
    ? (projectConfig || loadConfig()?.projects?.[slug] || null)
    : projectConfig;
  let ownerId = null;
  try {
    if (slug === 'orbit') {
      const lockResult = acquireOrbitSelfBuildLock({ buildId, db, log });
      if (!lockResult.ok) return { ok: false, statusCode: 409, error: lockResult.error };
      ownerId = lockResult.ownerId;
    }

    insertRunningBuild(db, {
      id: buildId,
      project: slug,
      platform: targetConfig.platform,
      target: targetId,
      kind: targetConfig.kind,
      node,
      started_at: nowSql(),
      log_path: logPath,
      upload_intent: normalizedUploadIntent,
    });
    updateBuild(db, buildId, { source_commit: pinnedSourceCommit });

    const processController = createRegularBuildProcessController({ db, buildId, log });
    const activeEntry = {
      buildId,
      project: slug,
      kind: targetConfig.kind,
      startedAt: nowSql(),
      promise: null,
      system: 'regular-dispatch',
      processController,
      authority,
      requestedVersion,
      requestedBuildNumber,
      cancelPromise: null,
    };
    activeBuilds.set(activeKey, activeEntry);
    const promise = runBuildLifecycle({
      db,
      buildId,
      project: slug,
      projectRoot,
      projectConfig: resolvedProjectConfig,
      targetId,
      targetConfig,
      uploadIntent: normalizedUploadIntent,
      config,
      timeoutMs,
      logPath,
      log,
      getSecretFn,
      iosFastlane,
      androidFastlane,
      iosReleaseNumbering,
      node,
      processController,
      authority,
      requestedVersion,
      requestedBuildNumber,
      prepareVersion,
      pinnedSourceCommit,
    }).finally(() => {
      if (ownerId) releaseOrbitSelfBuildLock(ownerId, { log });
      activeBuilds.delete(activeKey);
    });
    activeEntry.promise = promise;
    void promise;
    return { ok: true, buildId, logPath, sourceCommit: pinnedSourceCommit, promise };
  } catch (err) {
    if (ownerId) releaseOrbitSelfBuildLock(ownerId, { log });
    activeBuilds.delete(activeKey);
    return { ok: false, statusCode: 500, error: err?.message || 'Build failed to start.' };
  }
}

export function listBuilds(project, { limit = 20, db = getDb() } = {}) {
  const capped = Math.max(1, Math.min(Number(limit) || 20, 100));
  return db.prepare(`
    SELECT builds.*, CAST(builds.id AS TEXT) AS id, self_builds.build_id AS self_build_id
      FROM builds
      LEFT JOIN self_builds ON self_builds.legacy_build_id = builds.id
     WHERE builds.project = ?
     ORDER BY builds.started_at DESC, builds.id DESC
     LIMIT ?
  `).all(project, capped);
}

export async function retainMobileBuildArtifacts({ db, buildId, project }) {
  const row = getBuild(buildId, { db });
  if (row?.verify_result !== 'passed' || !['ipa', 'aab', 'apk'].includes(row.kind)) return;
  const manifest = JSON.parse(row.artifact_manifest || '[]');
  if (!manifest.length) return;
  const retained = await retainBuildArtifactManifest({ project, buildId: row.id, manifest });
  updateBuild(db, row.id, { artifact_manifest: JSON.stringify(retained), artifact_path: retained[0]?.path });
}

export async function retainBuildArtifactManifest({ project, buildId, manifest }) {
  const retained = [];
  const root = join(buildsLogDir(), 'artifacts', `${sanitizeSlug(project)}-${sanitizeSlug(buildId)}`);
  await mkdir(root, { recursive: true });
  for (const [index, artifact] of manifest.entries()) {
    const sha512 = artifact.sha512 || await sha512File(artifact.path);
    const destination = join(root, `${index}-${artifactBasename(artifact.path)}`);
    const temporary = `${destination}.tmp`;
    try {
      await copyFile(artifact.path, temporary);
      if (await sha512File(temporary) !== sha512) throw new Error('Build artifact changed during retention.');
      await renameArtifact(temporary, destination);
    } finally {
      rmSync(temporary, { force: true });
    }
    retained.push({ ...artifact, path: destination, sha512 });
  }
  return retained;
}

// Continue the existing store transport for retained verified bytes. No build,
// version allocation, source stamping or automatic approval happens here.
export async function resumeMobileReleaseUpload({
  buildId, db = getDb(), projectRoot, projectConfig, config, log = null,
  getSecretFn = getSecret, iosFastlane = { runIosFastlaneUpload },
  androidFastlane, authorizeUpload = authorizeMobileUpload,
} = {}) {
  const row = getBuild(buildId, { db });
  if (!row || row.provenance === 'legacy-mobile' || row.self_build_id || row.release_group_id) {
    return { ok: false, error: 'This build cannot resume a mobile store upload.' };
  }
  if (db.prepare('SELECT 1 FROM release_intents WHERE build_id = ? AND group_id IS NOT NULL').get(row.id)) {
    return { ok: false, error: 'A grouped release must continue through its group publication path.' };
  }
  const targetConfig = config?.targets?.[row.target];
  if (!targetConfig || !['ipa', 'aab'].includes(row.kind) || targetConfig.kind !== row.kind
    || row.verify_result !== 'passed' || !['awaiting-notes', 'upload-refused', 'succeeded'].includes(row.status)
    || !row.source_commit || !row.version || row.build_number == null) {
    return { ok: false, error: 'This build has no reusable verified artifact identity.' };
  }
  const key = activeBuildKey(row.project, row.target);
  if (activeBuilds.has(key)) return { ok: false, error: 'This target already has active work.' };
  if (row.upload_outcome === 'upload-completed') return { ok: true, reused: true, buildId: row.id };
  const resolved = resolveDispatchReleaseIdentity(db, {
    project: row.project, target: row.target, targetConfig, version: row.version,
    buildIdentifier: String(row.build_number), headCommit: row.source_commit,
    channel: row.release_channel || (row.upload_intent === 'testflight' ? 'testflight' : null),
    destination: row.release_destination || (row.kind === 'ipa' ? 'testflight' : 'google_play'),
  });
  if (!resolved.ok) return { ok: false, error: resolved.reason };
  const notesGate = assertReleaseNotesReady(db, { identity: resolved.identity, action: 'publish', maxLength: resolved.adapter.maxLength });
  if (!notesGate.allowed) return { ok: false, error: notesGate.reason };
  const processController = createRegularBuildProcessController({ db, buildId: row.id, log });
  const entry = { buildId: row.id, project: row.project, kind: row.kind, system: 'regular-dispatch', processController, startedAt: nowSql() };
  activeBuilds.set(key, entry);
  const promise = (async () => {
    let stream;
    try {
      const manifest = JSON.parse(row.artifact_manifest || '[]');
      const artifact = manifest.find(item => String(item.path || '').endsWith(`.${row.kind}`));
      const releaseGate = await verifyRetainedMobileUpload({ row, artifact });
      if (processController.cancelRequested) return { ok: false, error: 'Upload cancelled.' };
      const cfg = row.kind === 'ipa' ? resolveIosDispatchConfig(projectConfig, row.project, targetConfig, getSecretFn) : null;
      const authorization = await authorizeUpload({ projectRoot, strategy: targetConfig, request: {},
        mobileConfig: cfg || { ...projectConfig?.mobile?.android, uploadBranch: projectConfig?.mobile?.android?.upload_branch,
          autoUploadDisabled: projectConfig?.mobile?.android?.auto_upload === false },
        sourceCommit: row.source_commit, versionCommit: row.version_commit, releaseVersion: row.version });
      if (!authorization.allowed) return { ok: false, error: authorization.reason };
      if (processController.cancelRequested) return { ok: false, error: 'Upload cancelled.' };
      if (cfg && [cfg.ascKeyPath, cfg.ascKeyId, cfg.ascIssuerId].some(value => !String(value || '').trim())) {
        return { ok: false, error: 'App Store Connect credentials are incomplete.' };
      }
      stream = createBoundedBuildLogStream(row.log_path);
      const writeLine = line => appendLog(stream, `${redactBuildOutput(line, cfg ? [cfg.ascKeyPath, cfg.ascKeyId, cfg.ascIssuerId] : [])}\n`);
      if (row.kind === 'aab') {
        const upload = await runAndroidPostBuildUpload({ db, buildId: row.id, project: row.project, projectRoot, projectConfig, targetConfig,
          uploadIntent: 'upload', verifyResult: 'passed', artifactManifest: manifest, releaseGate,
          sourceCommit: row.source_commit, versionCommit: row.version_commit, releaseVersion: row.version,
          getSecretFn, androidFastlane, authorizeUpload,
          getUploadOutcome: () => getBuild(row.id, { db })?.upload_outcome,
          persistUpload: fields => updateBuild(db, row.id, fields),
          releaseNotesContext: { db, identity: resolved.identity }, logLine: writeLine,
          onSpawn: child => processController.register(child, 'fastlane-android-upload', stream) });
        updateBuild(db, row.id, { status: processController.cancelFinalStatus || (upload.ok ? 'succeeded' : 'upload-refused') });
        return { ...upload, ok: upload.ok && !processController.cancelRequested, buildId: row.id };
      }
      const prepared = prepareAppleReleaseNotes(db, { identity: resolved.identity, artifactReference: { path: artifact.path, buildId: row.id } });
      if (!prepared.ok) return { ok: false, error: prepared.reason };
      if (prepared.skipUpload) {
        updateBuild(db, row.id, { status: 'succeeded', upload_outcome: 'upload-completed' });
        return { ok: true, reused: true, buildId: row.id };
      }
      if (processController.cancelRequested) return { ok: false, error: 'Upload cancelled.' };
      updateBuild(db, row.id, { status: 'running', finished_at: null, upload_outcome: 'upload-attempted', upload_message: 'Uploading the retained verified IPA with approved notes.' });
      const result = await iosFastlane.runIosFastlaneUpload(projectRoot, resolveIosUploadLane(cfg.uploadLane), {
        ...buildChildEnv(), ORBIT_IPA_PATH: artifact.path, ORBIT_ASC_KEY_PATH: cfg.ascKeyPath,
        ORBIT_ASC_KEY_ID: cfg.ascKeyId, ORBIT_ASC_ISSUER_ID: cfg.ascIssuerId, ORBIT_TESTFLIGHT_CHANGELOG: prepared.body,
      }, { releaseGate, fastlaneDir: cfg.fastlaneDir, timeoutMs: cfg.uploadTimeoutMs,
        onStdoutLine: writeLine, onStderrLine: writeLine,
        onSpawn: child => processController.register(child, 'fastlane-ios-upload', stream) });
      const uploaded = !processController.cancelRequested && !result.error && result.exitCode === 0;
      recordAppleSubmissionOutcome(db, prepared.record.id, { uploaded, confirmed: uploaded, released: false,
        destinationIdentifier: uploaded ? `testflight:${row.version}:${row.build_number}` : null,
        response: uploaded ? 'TestFlight accepted the verified IPA and approved What to Test text.' : (result.error || `Fastlane exited ${result.exitCode}.`) });
      updateBuild(db, row.id, { status: processController.cancelFinalStatus || (uploaded ? 'succeeded' : 'upload-refused'), finished_at: nowSql(),
        upload_outcome: uploaded ? 'upload-completed' : 'upload-failed',
        upload_message: uploaded ? 'Uploaded retained verified IPA to TestFlight.' : 'Retained IPA upload failed; inspect the build log.' });
      return { ok: uploaded, buildId: row.id, error: uploaded ? null : 'TestFlight upload failed.' };
    } catch (error) {
      if (getBuild(row.id, { db })?.upload_outcome === 'upload-attempted') {
        updateBuild(db, row.id, { status: processController.cancelFinalStatus || 'upload-refused', finished_at: nowSql(),
          upload_outcome: 'upload-failed', upload_message: 'Retained artifact upload failed; inspect the build log.' });
      }
      return { ok: false, error: error.message };
    } finally {
      stream?.end();
      activeBuilds.delete(key);
    }
  })();
  entry.promise = promise;
  return promise;
}

export function getBuild(buildId, { db = getDb() } = {}) {
  if (typeof buildId === 'number' && !Number.isSafeInteger(buildId)) return null;
  const raw = String(buildId ?? '').trim();
  if (/^\d+$/.test(raw)) {
    const row = db.prepare('SELECT *, CAST(id AS TEXT) AS id FROM builds WHERE id = ?').get(raw);
    if (!row) return null;
    // Both branches must answer with the same self-build id. Dispatch polls a
    // running build by its numeric id, and the panel keys rows on this field to
    // recognise the intent row and the history row as one build. Omitting it here
    // made every polled row a second row, and a second, permanently empty log pane.
    const self = db.prepare('SELECT build_id FROM self_builds WHERE legacy_build_id = ?').get(raw);
    return self?.build_id ? { ...row, self_build_id: self.build_id } : row;
  }
  const selfBuild = db.prepare('SELECT CAST(legacy_build_id AS TEXT) AS legacy_build_id FROM self_builds WHERE build_id = ?').get(raw);
  if (!selfBuild) return null;
  const row = db.prepare('SELECT *, CAST(id AS TEXT) AS id FROM builds WHERE id = ?').get(selfBuild.legacy_build_id);
  return row ? { ...row, self_build_id: raw } : null;
}

function activeRegularBuildEntry(buildId) {
  for (const entry of activeBuilds.values()) {
    if (entry?.system === 'regular-dispatch' && String(entry.buildId) === String(buildId)) return entry;
  }
  return null;
}

export async function cancelReleaseBuild(buildId, {
  db = getDb(),
  log = null,
  graceMs = BUILD_CANCEL_GRACE_MS,
  forceWaitMs = BUILD_CANCEL_FORCE_WAIT_MS,
  pollMs = BUILD_CANCEL_POLL_MS,
  platform = process.platform,
  processStartMarker = regularBuildProcessStartMarker,
  targetIsAlive = processTargetIsAlive,
  rootPidIsAlive = pidIsAlive,
  gracefulStop = requestGracefulProcessStop,
  forceKill = killProcessTree,
  waitForExit = waitForProcessTargetExit,
  inspectOwnership = inspectOwnedProcessTree,
  enumerateProcesses = null,
  terminate = terminateOwnedBuildProcessTree,
  cancelOrphaned = terminateOrphanedSelfBuild,
  detectWorktreeProcesses = undefined,
  terminateWorktreeProcesses = undefined,
  cleanupOrphanWorktree = undefined,
} = {}) {
  // One shared termination seam for BOTH cancel paths. The primitive only
  // terminates and reports; each state machine below decides on its own what
  // the evidence means for its lifecycle.
  const terminationPolicy = { graceMs, forceWaitMs, pollMs, platform, log };
  const terminationHooks = {
    inspect: inspectOwnership,
    enumerateProcesses,
    rootPidIsAlive,
    processStartMarker,
    gracefulStop,
    forceKill,
    waitForExit,
    isAlive: targetIsAlive,
  };
  const row = getBuild(buildId, { db });
  if (!row) return { ok: false, statusCode: 404, code: 'build-not-found', error: 'Build not found.' };
  if (row.self_build_id) {
    const entry = Array.from(activeBuilds.values()).find(candidate => (
      (candidate?.system === 'isolated-self-build' || candidate?.system === 'snapshot-build')
      && String(candidate.buildId) === String(row.self_build_id)
    ));
    if (!entry) {
      return cancelOrphaned({
        db,
        buildId: row.self_build_id,
        terminalPhase: 'cancelled',
        source: 'operator_cancel',
        platform,
        hostIdentity: getReleaseHostIdentity(),
        inspectOwnership,
        enumerateProcesses,
        detectWorktreeProcesses,
        terminateWorktreeProcesses,
        cleanupWorktree: cleanupOrphanWorktree,
        log,
      });
    }
    if (entry.cancelPromise) return { ...(await entry.cancelPromise), alreadyCancelling: true };
    entry.cancelPromise = (async () => {
      // The abort unwinds the isolated lifecycle; the shared primitive is what
      // actually proves the owned process tree is gone.
      entry.abortController.abort();
      const ownership = entry.processOwnership?.ownership || null;
      const termination = ownership
        ? await terminate(ownership, `isolated-self-build-cancel:${row.self_build_id}`, terminationPolicy, terminationHooks)
        : null;
      if (termination) {
        safeLog(log, `[dispatch-cancel] isolated self-build ${row.self_build_id} termination outcome=${termination.outcome}`
          + `${termination.refusalReason ? ` refusal=${termination.refusalReason}` : ''}`);
      }
      try { await entry.promise; } catch {}
      const terminal = getBuild(row.self_build_id, { db });
      // Self-build lifecycle meaning: the build's own phase machine decides
      // whether it reached 'cancelled'. A refused force kill is reported
      // truthfully instead of being folded into success.
      let status = terminal?.status === 'cancelled' ? 'cancelled' : (terminal?.status || 'cancellation-unconfirmed');
      let code = status === 'cancelled' ? 'cancelled' : 'termination-unconfirmed';
      let message = status === 'cancelled'
        ? 'The isolated self-build and its typed command tree were cancelled.'
        : 'The isolated self-build cancellation could not be confirmed.';
      if (termination?.forceKillRefused) {
        status = 'cancellation-unconfirmed';
        code = 'process-identity-changed';
        message = 'Orbit refused to force-kill the isolated self-build because the process identity could no longer be confirmed at escalation time.';
      }
      return {
        ok: status === 'cancelled',
        statusCode: status === 'cancelled' ? 200 : 500,
        code,
        status,
        message,
        termination,
      };
    })();
    return entry.cancelPromise;
  }
  if (row.status === 'cancelled') {
    return {
      ok: true,
      statusCode: 200,
      code: 'already-cancelled',
      status: 'cancelled',
      alreadyCancelled: true,
      message: 'This build is already cancelled.',
    };
  }
  if (row.status !== 'running' && row.status !== 'preparing') {
    return {
      ok: false,
      statusCode: 409,
      code: 'build-terminal',
      error: `This build has already finished with status '${row.status || 'unknown'}' and cannot be cancelled.`,
    };
  }

  const entry = activeRegularBuildEntry(row.id);
  if (!entry) {
    return {
      ok: false,
      statusCode: 409,
      code: 'no-live-process',
      error: 'This build has no live process attached to this Orbit session, so it cannot be cancelled safely.',
    };
  }
  if (entry.cancelPromise) {
    const result = await entry.cancelPromise;
    return { ...result, alreadyCancelling: true };
  }

  const controller = entry.processController;
  const processRef = controller?.current;
  if (!processRef || !targetIsAlive(processRef)) {
    controller.cancelRequested = true;
    controller.cancelFinalStatus = 'cancelled';
    updateBuild(db, row.id, { status: 'cancelled', finished_at: nowSql() });
    return {
      ok: true,
      statusCode: 200,
      code: 'cancelled',
      status: 'cancelled',
      message: 'Cancellation was recorded before the next typed command started.',
    };
  }
  const storedPid = Number(row.process_pid);
  const liveStartMarker = processStartMarker(processRef.pid, platform);
  const identityMatches = typeof processRef.commandHandle?.cancel === 'function' || (Number.isInteger(storedPid)
    && storedPid === Number(processRef.pid)
    && !!row.process_started_at
    && row.process_started_at === processRef.startedAt
    && row.process_started_at === liveStartMarker);
  if (!identityMatches) {
    safeLog(log, `[dispatch-cancel] refused build ${row.id}: process identity mismatch storedPid=${row.process_pid || 'none'} livePid=${processRef.pid || 'none'} storedStart=${row.process_started_at || 'none'} liveStart=${liveStartMarker || 'none'}`);
    return {
      ok: false,
      statusCode: 409,
      code: 'process-identity-mismatch',
      error: 'Orbit refused to stop this build because the live process identity no longer matches the process recorded at spawn time.',
    };
  }

  controller.cancelRequested = true;
  const cancellation = (async () => {
    const logLine = (message) => {
      safeLog(log, message);
      try { appendLog(processRef.logStream, `\n${message}\n`); } catch {}
    };
    const finish = (status, message, code) => {
      controller.cancelFinalStatus = status;
      updateBuild(db, row.id, { status, finished_at: nowSql() });
      logLine(`[dispatch-cancel] build ${row.id} ${message}`);
      return { ok: status === 'cancelled', statusCode: status === 'cancelled' ? 200 : 500, code, status, message };
    };

    logLine(`[dispatch-cancel] build ${row.id} cancellation requested for pid=${processRef.pid} command=${processRef.label}`);
    try {
      if (processRef.commandHandle?.cancel) {
        const typed = await processRef.commandHandle.cancel();
        updateBuild(db, row.id, {
          typed_result: JSON.stringify(typed),
          execution_id: typed.executionId || null,
          request_key: typed.requestKey || null,
          command_role: processRef.label,
        });
        const confirmed = ['cancelled', 'killed_after_grace'].includes(typed.outcome);
        if (confirmed) {
          return finish('cancelled', `cancelled by the typed executor (${typed.outcome}).`, 'cancelled');
        }
        logLine(`[dispatch-cancel] build ${row.id} typed executor could not confirm cancellation (${typed.outcome || 'unknown'}); escalating to the shared owned-process termination primitive.`);
      }

      // Every regular-build termination now runs through the same primitive the
      // isolated self-builds use. It re-validates the launch-time identity
      // before the graceful signal AND again immediately before any force kill.
      const ownership = processRef.ownership || createOwnedProcessOwnership({
        pid: processRef.pid,
        startedAt: processRef.startedAt,
        hostIdentity: row.host_identity || null,
        processGroup: processRef.processGroup,
        groupId: row.process_group_or_job_id || null,
        child: processRef.child,
        label: processRef.label,
        platform,
      });
      const termination = await terminate(
        ownership,
        `regular-dispatch-cancel:${row.id}`,
        terminationPolicy,
        terminationHooks,
      );
      logLine(`[dispatch-cancel] build ${row.id} termination evidence ${JSON.stringify({
        outcome: termination.outcome,
        terminated: termination.terminated,
        forceKillRefused: termination.forceKillRefused,
        refusalReason: termination.refusalReason,
        inspections: termination.inspections.map(item => ({ stage: item.stage, state: item.state, method: item.method, note: item.note })),
      })}`);

      // Regular-build lifecycle meaning lives here, not in the primitive.
      if (termination.terminated) {
        return finish('cancelled', `cancelled (${termination.outcome}).`, 'cancelled');
      }
      if (termination.forceKillRefused || termination.outcome === 'refused-before-graceful') {
        return finish(
          'cancellation-unconfirmed',
          `could not confirm termination because the process identity could not be re-validated before escalation (${termination.refusalReason || 'unknown'}).`,
          'process-identity-changed',
        );
      }
      return finish(
        'cancellation-unconfirmed',
        'could not confirm that the build process ended after termination was attempted.',
        'termination-unconfirmed',
      );
    } catch (error) {
      safeLog(log, `[dispatch-cancel] build ${row.id} cancellation error: ${error?.message || error}`);
      return finish(
        'cancellation-unconfirmed',
        'could not confirm that the build process ended because cancellation encountered an error.',
        'termination-unconfirmed',
      );
    }
  })();
  controller.cancelPromise = cancellation;
  entry.cancelPromise = cancellation;
  return cancellation;
}

export function buildOwnerIsActive(ownerId, { db = getDb() } = {}) {
  const match = String(ownerId || '').match(/^dispatch-build:(\d+)$/);
  if (!match) return false;
  const row = getBuild(match[1], { db });
  return row?.status === 'running';
}

export function tailBuildLog(logPath, { lines = 200, maxBytes = BUILD_LOG_MAX_TAIL_BYTES } = {}) {
  if (!logPath || !existsSync(logPath)) return '';
  const stat = statSync(logPath);
  const start = Math.max(0, stat.size - Math.max(1, maxBytes));
  const fd = createReadStream(logPath, { start, end: stat.size > 0 ? stat.size - 1 : 0 });
  return new Promise((resolveTail, rejectTail) => {
    let data = '';
    fd.on('data', chunk => { data += chunk.toString(); });
    fd.on('error', rejectTail);
    fd.on('end', () => {
      const count = Math.max(1, Math.min(Number(lines) || 200, 1000));
      resolveTail(data.split(/\r?\n/).slice(-count).join('\n'));
    });
  });
}

export { DEFAULT_BUILD_TIMEOUT_MS, BUILD_LOG_MAX_TAIL_BYTES, activeBuilds as _activeReleaseBuildsForTests };

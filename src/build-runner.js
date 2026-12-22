// ============================================================
// Orbit — Mobile Build Runner
// ============================================================
// Spawns native build processes (Gradle, etc.) for mobile projects.
// Completely separate from the prompt queue runner — builds are
// tracked in their own SQLite table and do not appear in Queue.

import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, statSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { mobileBuildsDb } from './paths.js';
import { getDatabase } from './db-driver.js';
import { log } from './logger.js';
import { getBuildNumber, incrementBuildNumber, decrementBuildNumber } from './build-numbers.js';
import { spawnAgent, buildChildEnv } from './spawn-helpers.js';
import { ensureIosFastfileCompatibility, resolveAndroidPackageName, runFastlaneUpload, runIosFastlaneUpload } from './fastfile-gen.js';
import { getSecret } from './vault.js';
import { spawnSync } from './instrumented-child-process.js';
import { runGitInWorker } from './git-executor.js';
import {
  getCurrentGitBranch,
  resolveIosProjectPath,
  resolveIosUploadLane,
  shouldAutoUpload,
} from './mobile-build-helpers.js';
import { authorizeMobileUpload, mobileUploadAuthorizationMessage, resolveMobileUploadSourceCommit } from './mobile-upload-authorization.js';
import { runMobileReleasePipeline, stampMobileVersion } from './mobile-release-pipeline.js';
import { deriveIosReleaseStateFromHistory, resolveIosReleaseNumbers } from './appstore.js';
import { patchProject } from './config.js';

export {
  getCurrentGitBranch,
  resolveIosProjectPath,
  resolveIosUploadLane,
  shouldAutoUpload,
};

// ---------------------------------------------------------------------------
// Build strategies — one entry per target. Path B adds ios-* and fastlane
// ---------------------------------------------------------------------------

export const BUILD_STRATEGIES = {
  'android-debug': {
    label: 'Debug APK',
    steps: [
      { name: 'Build web bundle', cwd: '.', cmd: 'npm', args: ['run', 'build'] },
      { name: 'Capacitor sync', cwd: '.', cmd: 'npx', args: ['cap', 'sync', 'android'] },
      { name: 'Gradle assembleDebug', cwd: 'android', cmd: process.platform === 'win32' ? 'gradlew.bat' : './gradlew', args: ['assembleDebug'] },
    ],
    artifactPath: 'android/app/build/outputs/apk/debug/app-debug.apk',
    requiresSigning: false,
    requiresMac: false,
    supported: true,
  },
  'android-release-apk': {
    label: 'Release APK',
    steps: [
      { name: 'Build web bundle', cwd: '.', cmd: 'npm', args: ['run', 'build'] },
      { name: 'Capacitor sync', cwd: '.', cmd: 'npx', args: ['cap', 'sync', 'android'] },
      { name: 'Gradle assembleRelease', cwd: 'android', cmd: process.platform === 'win32' ? 'gradlew.bat' : './gradlew', args: ['assembleRelease'] },
    ],
    artifactPath: 'android/app/build/outputs/apk/release/app-release.apk',
    requiresSigning: false,
    requiresMac: false,
    supported: true,
  },
  'android-release-aab': {
    label: 'Release AAB',
    steps: [
      { name: 'Build web bundle', cwd: '.', cmd: 'npm', args: ['run', 'build'] },
      { name: 'Capacitor sync', cwd: '.', cmd: 'npx', args: ['cap', 'sync', 'android'] },
      { name: 'Gradle bundleRelease', cwd: 'android', cmd: process.platform === 'win32' ? 'gradlew.bat' : './gradlew', args: ['bundleRelease'] },
    ],
    artifactPath: 'android/app/build/outputs/bundle/release/app-release.aab',
    requiresSigning: false,
    requiresMac: false,
    supported: true,
    versionCodeBump: true,
    autoUpload: true,
    uploadLane: 'internal',
    uploadBranch: 'main',
  },
  'ios-debug': {
    label: 'iOS Debug',
    cwd: 'ios',
    cmd: 'xcodebuild',
    args: [],
    artifactPath: null,
    requiresSigning: false,
    requiresMac: true,
    supported: true,
    remote: true,
    autoUpload: false,
  },
  'ios-release': {
    label: 'iOS Release',
    cwd: 'ios',
    cmd: 'xcodebuild',
    args: [],
    artifactPath: null,
    requiresSigning: true,
    requiresMac: true,
    supported: true,
    remote: true,
    autoUpload: true,
    uploadLane: 'orbit_testflight',
    uploadBranch: 'main',
  },
};

// ---------------------------------------------------------------------------
// versionCode auto-increment for Play Store submissions
// Uses the canonical build-numbers directory as source of truth, then updates build.gradle.
// ---------------------------------------------------------------------------

function bumpVersionCode(projectSlug, projectPath) {
  const newCode = incrementBuildNumber(projectSlug, 'android');
  const gradlePath = join(projectPath, 'android', 'app', 'build.gradle');
  if (existsSync(gradlePath)) {
    const content = readFileSync(gradlePath, 'utf8');
    const match = content.match(/(\bversionCode\s+)\d+/);
    if (match) {
      writeFileSync(gradlePath, content.replace(/(\bversionCode\s+)\d+/, `${match[1]}${newCode}`), 'utf8');
    }
  }
  return newCode;
}

function revertVersionCode(projectSlug) {
  decrementBuildNumber(projectSlug, 'android');
}

// ---------------------------------------------------------------------------
// SQLite — build history
// ---------------------------------------------------------------------------

let db = null;

function ensureDb() {
  if (db) return db;
  db = getDatabase(mobileBuildsDb);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 3000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_builds (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      project_slug  TEXT NOT NULL,
      target        TEXT NOT NULL,
      started_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      ended_at      DATETIME,
      exit_code     INTEGER,
      artifact_path TEXT,
      duration_ms   INTEGER,
      error_message TEXT,
      version       TEXT,
      build_number  INTEGER,
      upload_outcome TEXT,
      upload_message TEXT,
      source_commit TEXT,
      protected_branch TEXT
    );
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(mobile_builds)').all().map(column => column.name));
  if (!columns.has('error_message')) db.exec('ALTER TABLE mobile_builds ADD COLUMN error_message TEXT');
  if (!columns.has('version')) db.exec('ALTER TABLE mobile_builds ADD COLUMN version TEXT');
  if (!columns.has('build_number')) db.exec('ALTER TABLE mobile_builds ADD COLUMN build_number INTEGER');
  if (!columns.has('upload_outcome')) db.exec('ALTER TABLE mobile_builds ADD COLUMN upload_outcome TEXT');
  if (!columns.has('upload_message')) db.exec('ALTER TABLE mobile_builds ADD COLUMN upload_message TEXT');
  if (!columns.has('source_commit')) db.exec('ALTER TABLE mobile_builds ADD COLUMN source_commit TEXT');
  if (!columns.has('protected_branch')) db.exec('ALTER TABLE mobile_builds ADD COLUMN protected_branch TEXT');
  return db;
}

export function getRecentBuilds(projectSlug, limit = 10) {
  const d = ensureDb();
  const rows = d.prepare(
    `SELECT * FROM mobile_builds WHERE project_slug = ? ORDER BY id DESC LIMIT ?`
  ).all(projectSlug, limit);
  return rows.map(r => ({
    ...r,
    artifactExists: r.artifact_path ? existsSync(r.artifact_path) : false,
  }));
}

function insertBuild(projectSlug, target) {
  const d = ensureDb();
  const info = d.prepare(
    `INSERT INTO mobile_builds (project_slug, target) VALUES (?, ?)`
  ).run(projectSlug, target);
  return info.lastInsertRowid;
}

function completeBuild(id, exitCode, artifactPath, durationMs, errorMessage = null) {
  const d = ensureDb();
  d.prepare(
    `UPDATE mobile_builds SET ended_at = CURRENT_TIMESTAMP, exit_code = ?, artifact_path = ?, duration_ms = ?, error_message = ? WHERE id = ?`
  ).run(exitCode, artifactPath, durationMs, errorMessage, id);
}

function persistBuildNumbers(id, version, buildNumber) {
  ensureDb().prepare('UPDATE mobile_builds SET version = ?, build_number = ? WHERE id = ?')
    .run(version == null ? null : String(version), buildNumber == null ? null : Number(buildNumber), id);
}

function persistUploadOutcome(id, outcome, message = null, authorization = null) {
  ensureDb().prepare(`
    UPDATE mobile_builds
    SET upload_outcome = ?, upload_message = ?, source_commit = ?, protected_branch = ?
    WHERE id = ?
  `).run(
    outcome,
    message,
    authorization?.sourceCommit || null,
    authorization?.protectedBranch || null,
    id,
  );
}

function getLocalIosReleaseState(projectSlug, projectConfig, projectRoot) {
  const rows = ensureDb().prepare(`
    SELECT version, build_number, upload_outcome
    FROM mobile_builds
    WHERE project_slug = ? AND target = 'ios-release' AND upload_outcome = 'upload-completed'
    ORDER BY id DESC
  `).all(projectSlug);
  return deriveIosReleaseStateFromHistory(rows, { projectConfig, projectRoot });
}

// ---------------------------------------------------------------------------
// Active build registry — one build per project at a time
// ---------------------------------------------------------------------------

const _activeBuilds = new Map();

export function getActiveBuild(projectSlug) {
  return _activeBuilds.get(projectSlug) || null;
}

// ---------------------------------------------------------------------------
// BuildRunner class
// ---------------------------------------------------------------------------

export class BuildRunner extends EventEmitter {
  constructor(projectSlug, projectPath, target, opts = {}) {
    super();
    this.projectSlug = projectSlug;
    this.projectPath = projectPath;
    this.target = target;
    this.opts = opts;
    this.strategy = BUILD_STRATEGIES[target];
    this._proc = null;
    this._status = 'pending';
    this._startedAt = null;
    this._exitCode = null;
    this._artifactPath = null;
    this._errorMessage = null;
    this._version = null;
    this._resolvedBuildNumber = null;
    this._uploadSourceCommit = null;
    this._buildId = null;
    this._stderrLines = [];
    // #6536 — this class emits 'error' (lines ~317, ~349, ~593) and Node's
    // EventEmitter RETHROWS an 'error' that has no registered listener. No caller
    // registered one: both construction sites handle stdout, stderr,
    // build-warning, build-error, upload-* and exit — 'build-error' is handled,
    // 'error' is not, and the two are one word apart. index.js catches
    // uncaughtException and exits the process, so ONE failed App Store / Play
    // Store / mobile build took down the entire server: every project, every
    // in-flight prompt. The guard lives here rather than at the call sites
    // because any future caller that forgets is otherwise a whole-server outage.
    // EventEmitter invokes EVERY registered listener, so a caller that attaches
    // its own handler still receives the error — this removes the crash, not the
    // handling.
    this.on('error', (err) => {
      if (this.listenerCount('error') > 1) return; // a real handler is attached
      this._errorMessage = err?.message || String(err);
      try {
        (this.opts?.log || console.error)(`[build-runner] ${this.projectSlug}/${this.target} unhandled error: ${this._errorMessage}`);
      } catch { /* logging must never be the thing that crashes a build */ }
    });
  }

  getState() {
    return {
      buildId: this._buildId,
      status: this._status,
      startedAt: this._startedAt,
      durationMs: this._startedAt ? Date.now() - this._startedAt : 0,
      exitCode: this._exitCode,
      artifactPath: this._artifactPath,
      errorMessage: this._errorMessage,
      version: this._version,
      buildNumber: this._resolvedBuildNumber,
    };
  }

  async start() {
    if (!this.strategy) throw new Error(`Unknown build target: ${this.target}`);
    if (!this.strategy.supported) throw new Error(`Build target ${this.target} is not supported in v1`);
    if (_activeBuilds.has(this.projectSlug)) throw new Error('Build already in progress for this project');

    _activeBuilds.set(this.projectSlug, this);
    this._buildId = insertBuild(this.projectSlug, this.target);
    this._startedAt = Date.now();
    this._status = 'running';
    if (this.strategy.autoUpload === true) {
      this._uploadSourceCommit = await resolveMobileUploadSourceCommit(this.projectPath);
    }

    if (this._isCanonicalCapacitorRelease() && !(this.strategy.remote === true && process.platform !== 'darwin')) {
      try {
        return await this._runCanonicalMobileRelease();
      } finally {
        _activeBuilds.delete(this.projectSlug);
      }
    }

    // Path B (#2636): if the strategy is marked `remote` and we are not on
    // darwin, delegate the entire build to the Mac peer over HTTPS+SSE. The
    // local active-build slot is still held so the dashboard sees one build
    // per project; the remote relay re-emits events into this runner so the
    // SSE consumer in server.js requires no special-case handling.
    if (this.strategy.remote === true && process.platform !== 'darwin') {
      try {
        return await this._runRemote();
      } finally {
        _activeBuilds.delete(this.projectSlug);
      }
    }

    // Mac-side iOS execution path. The strategy's xcodebuild stub is bypassed
    // — `fastlane testflight` runs build_app and upload_to_testflight in a
    // single lane, so the build-and-upload events come from one process.
    if (this.target.startsWith('ios') && process.platform === 'darwin') {
      try {
        return await this._runIosLocal();
      } finally {
        _activeBuilds.delete(this.projectSlug);
      }
    }

    let finalExitCode = 0;
    let failedStepInfo = null;
    let artifactAbsPath = null;
    let durationMs = 0;

    try {
      if (this.strategy.versionCodeBump) {
        try {
          const newCode = bumpVersionCode(this.projectSlug, this.projectPath);
          this.emit('stdout', `[mobile-builds] versionCode bumped to ${newCode}`);
          log(`[build] versionCode bumped to ${newCode}`);
        } catch (err) {
          finalExitCode = -1;
          failedStepInfo = { name: 'Bump versionCode', stepNumber: 0, totalSteps: 1 };
          durationMs = Date.now() - this._startedAt;
          completeBuild(this._buildId, -1, null, durationMs);
          this._exitCode = -1;
          this._status = 'failed';
          this.emit('error', err);
          this.emit('exit', -1, null, durationMs, failedStepInfo);
          return;
        }
      }

      // Normalize: single-command strategies (cmd/args at top level) → one-element steps array
      const steps = this.strategy.steps
        ? this.strategy.steps
        : [{ name: this.strategy.label || this.target, cwd: this.strategy.cwd || '.', cmd: this.strategy.cmd, args: this.strategy.args || [] }];

      const total = steps.length;

      try {
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const stepNumber = i + 1;
          const header = `[${stepNumber}/${total}] ${step.name}...`;
          this.emit('stdout', header);
          log(`[build] ${header}`);

          const cwd = join(this.projectPath, step.cwd || '.');
          const exitCode = await this._runStep(step.cmd, step.args || [], cwd, step.name);

          if (exitCode !== 0) {
            failedStepInfo = { name: step.name, stepNumber, totalSteps: total };
            finalExitCode = exitCode;
            break;
          }
        }
      } catch (err) {
        finalExitCode = -1;
        this.emit('error', err);
      }

      durationMs = Date.now() - this._startedAt;
      this._exitCode = finalExitCode;
      this._status = finalExitCode === 0 ? 'success' : 'failed';

      // Revert build number on failure if we bumped it
      if (finalExitCode !== 0 && this.strategy.versionCodeBump) {
        revertVersionCode(this.projectSlug);
        this.emit('stdout', '[mobile-builds] Build failed — reverted build number');
      }

      if (finalExitCode === 0 && this.strategy.artifactPath) {
        artifactAbsPath = join(this.projectPath, this.strategy.artifactPath);
        if (!existsSync(artifactAbsPath)) artifactAbsPath = null;
      }
      this._artifactPath = artifactAbsPath;

      completeBuild(this._buildId, finalExitCode, artifactAbsPath, durationMs);
      log(`[build] ${this.target} for ${this.projectSlug} exited code=${finalExitCode} duration=${durationMs}ms artifact=${artifactAbsPath || 'none'}${failedStepInfo ? ` failedStep="${failedStepInfo.name}" (${failedStepInfo.stepNumber}/${failedStepInfo.totalSteps})` : ''}`);
      this.emit('exit', finalExitCode, artifactAbsPath, durationMs, failedStepInfo);

      if (finalExitCode === 0 && this.strategy.autoUpload === true) {
        await this._runAutoUpload(artifactAbsPath);
      }
    } finally {
      _activeBuilds.delete(this.projectSlug);
    }
  }

  _isCanonicalCapacitorRelease() {
    if (!this.target.startsWith('android') && !this.target.startsWith('ios')) return false;
    try {
      const pkg = JSON.parse(readFileSync(join(this.projectPath, 'package.json'), 'utf8'));
      const dependencies = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      return !!dependencies['@capacitor/cli'];
    } catch {
      return false;
    }
  }

  async _runCanonicalMobileRelease() {
    const platform = this.target.startsWith('ios') ? 'ios' : 'android';
    const cfg = platform === 'ios'
      ? this._resolveIosAscCredentials(this._getIosMobileConfig())
      : this._getMobileConfig();
    let gate = null;
    let willUpload = false;
    const requiresAppStoreNumbers = platform === 'ios'
      && this.target === 'ios-release'
      && this.opts?.skipUpload !== true;
    let buildNumber = null;
    let version = null;
    let artifactPath = null;
    try {
      if (requiresAppStoreNumbers) {
        const resolver = this.opts?.iosReleaseNumbering || resolveIosReleaseNumbers;
        const resolved = await resolver({
          projectConfig: this.opts?.projectConfig || {},
          projectRoot: this.projectPath,
          credentials: {
            appleAppId: cfg.appleAppId,
            keyPath: cfg.ascKeyPath,
            keyId: cfg.ascKeyId,
            issuerId: cfg.ascIssuerId,
          },
          requestedVersion: this.opts?.version,
          requestedBuildNumber: this.opts?.buildNumber,
          localState: getLocalIosReleaseState(this.projectSlug, this.opts?.projectConfig || {}, this.projectPath),
          persistAppleAppId: async ({ appleAppId }) => {
            try {
              patchProject(this.projectSlug, current => ({
                mobile: {
                  ...(current.mobile && typeof current.mobile === 'object' ? current.mobile : {}),
                  ios: {
                    ...(current.mobile?.ios && typeof current.mobile.ios === 'object' ? current.mobile.ios : {}),
                    apple_app_id: appleAppId,
                  },
                },
              }));
            } catch (error) {
              log(`[mobile-release] App Store app ID ${appleAppId} was cached for this run but could not be persisted: ${error?.message || error}`);
            }
          },
        });
        version = resolved.version;
        buildNumber = resolved.buildNumber;
        this._version = version;
        this._resolvedBuildNumber = buildNumber;
        persistBuildNumbers(this._buildId, version, buildNumber);
        this.emit('stdout', `[mobile-release] Orbit resolved iOS ${version} (${buildNumber}); version=${resolved.versionSource} build=${resolved.buildNumberSource}`);
        if (resolved.reconciliationWarning) {
          this.emit('build-warning', `Apple history was unavailable; Orbit used its confirmed local release history. ${resolved.reconciliationWarning}`);
        }
      }
      if (platform === 'ios') {
        const compatibility = ensureIosFastfileCompatibility(this.projectPath, cfg.fastlaneDir);
        this.emit('stdout', `[mobile-release] iOS Fastfile compatibility: ${compatibility.state}`);
      }
      if (platform === 'android' && this.strategy.versionCodeBump) {
        buildNumber = incrementBuildNumber(this.projectSlug, 'android');
      }
      gate = await authorizeMobileUpload({
        projectRoot: this.projectPath,
        strategy: this.strategy,
        request: this.opts,
        mobileConfig: cfg,
        sourceCommit: this._uploadSourceCommit || 'unresolved-at-build-start',
        releaseVersion: version || this.opts?.version || null,
      });
      willUpload = gate.allowed && this.strategy.autoUpload === true;
      if (!gate.allowed && this.strategy.autoUpload === true) {
        const outcome = this.opts?.skipUpload === true ? 'build-only-by-request' : 'build-only-by-safety-gate';
        const message = mobileUploadAuthorizationMessage(gate);
        persistUploadOutcome(this._buildId, outcome, message, gate);
        this.emit('upload-skipped', { reason: message, authorization: gate });
      }
      if (platform === 'ios' && willUpload && [cfg.ascKeyPath, cfg.ascKeyId, cfg.ascIssuerId].some(value => !String(value || '').trim())) {
        willUpload = false;
        this.emit('upload-skipped', { reason: 'App Store Connect credentials are incomplete.' });
      }
      const result = await runMobileReleasePipeline({
        platform,
        projectRoot: this.projectPath,
        projectConfig: this.opts?.projectConfig || {},
        targetConfig: this.strategy,
        runCommand: async (command, options) => {
          this.emit('stdout', `[mobile-release] ${options.label}: ${command}`);
          const exitCode = await this._runStep(
            process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
            process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command],
            this.projectPath,
            options.label,
          );
          if (exitCode !== 0) throw new Error(`${options.label} failed with exit code ${exitCode}.`);
        },
        version,
        buildNumber,
        stamp: options => stampMobileVersion({ ...options, version, buildNumber }),
        buildArtifact: async ({ contract }) => {
          if (platform === 'android') {
            const step = this.strategy.steps?.at(-1);
            const exitCode = await this._runStep(step.cmd, step.args || [], join(this.projectPath, step.cwd || '.'), step.name);
            if (exitCode !== 0) throw new Error(`${step.name} failed with exit code ${exitCode}.`);
            const built = join(this.projectPath, this.strategy.artifactPath);
            if (!existsSync(built)) throw new Error(`Native Android build succeeded but artifact '${this.strategy.artifactPath}' is missing.`);
            return built;
          }
          const iosPreflight = this.iosPreflight(cfg, { requireAscCredentials: willUpload });
          if (!iosPreflight.ok) throw new Error(`${iosPreflight.reason}${iosPreflight.hint ? ` ${iosPreflight.hint}` : ''}`);
          const outputDir = resolveIosProjectPath(this.projectPath, cfg.outputDir);
          const fastlaneBuild = await runIosFastlaneUpload(this.projectPath, 'orbit_build', {
            ...buildChildEnv(),
            ORBIT_IOS_WORKSPACE: resolveIosProjectPath(this.projectPath, cfg.workspace),
            ORBIT_IOS_SCHEME: cfg.scheme,
            ORBIT_IOS_OUTPUT_DIR: outputDir,
          }, {
            fastlaneDir: cfg.fastlaneDir,
            timeoutMs: cfg.buildTimeoutMs,
            onStdoutLine: line => this.emit('stdout', line),
            onStderrLine: line => this.emit('stderr', line),
          });
          if (fastlaneBuild?.error || fastlaneBuild?.exitCode !== 0) throw new Error(fastlaneBuild?.error || `Fastlane build exited with code ${fastlaneBuild?.exitCode}.`);
          const ipa = existsSync(outputDir)
            ? readdirSync(outputDir).find(name => name.toLowerCase().endsWith('.ipa'))
            : null;
          if (!ipa) throw new Error(`Fastlane completed but no IPA was found in '${outputDir}'.`);
          return join(outputDir, ipa);
        },
        shouldUpload: willUpload,
        uploadArtifact: async ({ artifactPath: verifiedArtifact, gate: releaseGate }) => {
          if (platform === 'android') {
            const upload = await this._runAutoUpload(verifiedArtifact, releaseGate);
            if (!upload?.ok) throw new Error(upload?.error || 'Play Store upload failed.');
            return;
          }
          this.emit('upload-start', { lane: cfg.uploadLane });
          const upload = await runIosFastlaneUpload(this.projectPath, resolveIosUploadLane(cfg.uploadLane), {
            ...buildChildEnv(),
            ORBIT_IPA_PATH: verifiedArtifact,
            ORBIT_ASC_KEY_PATH: cfg.ascKeyPath,
            ORBIT_ASC_KEY_ID: cfg.ascKeyId,
            ORBIT_ASC_ISSUER_ID: cfg.ascIssuerId,
            ORBIT_TESTFLIGHT_CHANGELOG: await this._iosChangelog(),
          }, {
            releaseGate,
            fastlaneDir: cfg.fastlaneDir,
            timeoutMs: cfg.uploadTimeoutMs,
            onStdoutLine: line => this.emit('upload-stdout', line),
            onStderrLine: line => this.emit('upload-stderr', line),
          });
          if (upload?.error || upload?.exitCode !== 0) throw new Error(upload?.error || `Fastlane upload exited with code ${upload?.exitCode}.`);
          persistUploadOutcome(this._buildId, 'upload-completed');
          this.emit('upload-complete', { exitCode: 0, lane: cfg.uploadLane });
        },
        onLine: line => this.emit('stdout', line),
      });
      artifactPath = result.artifactPath;
      const durationMs = Date.now() - this._startedAt;
      this._artifactPath = artifactPath;
      this._exitCode = 0;
      this._status = 'success';
      completeBuild(this._buildId, 0, artifactPath, durationMs);
      this.emit('exit', 0, artifactPath, durationMs, null);
    } catch (err) {
      if (buildNumber != null && platform === 'android') revertVersionCode(this.projectSlug);
      const durationMs = Date.now() - this._startedAt;
      this._exitCode = -1;
      this._status = 'failed';
      this._errorMessage = err?.message || String(err);
      completeBuild(this._buildId, -1, artifactPath, durationMs, this._errorMessage);
      this.emit('build-error', { message: this._errorMessage });
      this.emit('exit', -1, artifactPath, durationMs, { name: 'Canonical mobile release pipeline', stepNumber: 0, totalSteps: 1 });
    }
  }

  async _runStep(cmd, args, cwd, stepName) {
    // On Windows, .cmd/.bat shims (npm, npx, gradlew.bat) cannot execute under
    // shell:false directly. Route through cmd.exe /c as discrete args — same
    // pattern used in servers.js Sprint 3.4.
    let spawnCmd, spawnArgs;
    if (process.platform === 'win32') {
      spawnCmd = 'cmd.exe';
      spawnArgs = ['/c', cmd, ...args];
    } else {
      spawnCmd = cmd;
      spawnArgs = args;
    }

    let result;
    try {
      result = await spawnAgent({
        cmd: spawnCmd,
        args: spawnArgs,
        cwd,
        projectRoot: this.projectPath,
        env: buildChildEnv(),
        timeoutMs: 600_000,
        label: `build-${stepName}:${this.projectSlug}`,
        onSpawn: (child) => { this._proc = child; },
        onStdout: (chunk) => {
          for (const line of chunk.toString().split('\n')) {
            if (line.trim()) this.emit('stdout', line);
          }
        },
        onStderr: (chunk) => {
          for (const line of chunk.toString().split('\n')) {
            if (line.trim()) {
              this.emit('stderr', line);
              this._stderrLines.push(line);
              if (this._stderrLines.length > 200) this._stderrLines.shift();
            }
          }
        },
      });
    } catch (err) {
      log(`[build] Spawn error: ${err.message}`);
      this.emit('error', err);
      return -1;
    }
    return result.code ?? -1;
  }

  cancel() {
    if (!this._proc || this._status !== 'running') return false;
    log(`[build] Cancelling ${this.target} for ${this.projectSlug}`);
    try {
      if (process.platform === 'win32') {
        spawnAgent({
          cmd: 'taskkill',
          args: ['/pid', String(this._proc.pid), '/t', '/f'],
          cwd: this.projectPath,
          projectRoot: this.projectPath,
          timeoutMs: 30_000,
          label: `build-cancel:${this.projectSlug}`,
        }).catch((err) => {
          log(`[build] Cancel error: ${err.message}`);
        });
      } else {
        this._proc.kill('SIGTERM');
      }
    } catch (err) {
      log(`[build] Cancel error: ${err.message}`);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Auto-upload (Path B): Fastlane → Play Store
  // ---------------------------------------------------------------------------

  _getMobileConfig() {
    const m = this.opts?.projectConfig?.mobile?.android || {};
    return {
      uploadLane: m.upload_lane || this.strategy?.uploadLane || 'internal',
      uploadBranch: m.upload_branch || this.strategy?.uploadBranch || 'main',
      uploadTimeoutMs: Number.isFinite(m.upload_timeout_ms) ? m.upload_timeout_ms : 300_000,
      playStoreKeyPath: m.playstore_service_account_path || null,
      autoUploadDisabled: m.auto_upload === false,
      developerId: m.play_developer_id || null,
      appId: m.play_app_id || null,
    };
  }

  _getCurrentBranch() {
    return getCurrentGitBranch(this.projectPath);
  }

  async _runAutoUpload(artifactAbsPath, releaseGate = null) {
    const cfg = this._getMobileConfig();
    const authorization = await authorizeMobileUpload({
      projectRoot: this.projectPath,
      strategy: this.strategy,
      request: this.opts,
      mobileConfig: cfg,
      sourceCommit: releaseGate?.provenance?.sourceCommit || this._uploadSourceCommit || 'unresolved-at-build-start',
      releaseVersion: releaseGate?.provenance?.version || this._version || this.opts?.version || null,
    });
    if (!authorization.allowed) {
      const outcome = this.opts?.skipUpload === true ? 'build-only-by-request' : 'build-only-by-safety-gate';
      const message = mobileUploadAuthorizationMessage(authorization);
      persistUploadOutcome(this._buildId, outcome, message, authorization);
      this.emit('upload-skipped', { reason: message, authorization });
      return { ok: true, skipped: true, authorization };
    }
    if (!artifactAbsPath || !existsSync(artifactAbsPath)) {
      this.emit('build-warning', 'Build reported success but artifact is missing or invalid — skipping upload.');
      this.emit('upload-skipped', { reason: 'Artifact missing after successful build' });
      return { ok: true, skipped: true, authorization };
    }
    let artifactSize = 0;
    try { artifactSize = statSync(artifactAbsPath).size; } catch { artifactSize = 0; }
    if (artifactSize < 1024 * 1024) {
      this.emit('build-warning', 'Build reported success but artifact is missing or invalid — skipping upload.');
      this.emit('upload-skipped', { reason: `Artifact too small (${artifactSize} bytes, expected >1MB)` });
      return { ok: true, skipped: true, authorization };
    }
    const lane = cfg.uploadLane;

    if (lane !== 'internal' && lane !== 'alpha') {
      this.emit('upload-error', {
        message: `Upload lane '${lane}' not supported in v1. Use 'internal' or 'alpha'.`,
      });
      return { ok: false, error: `Upload lane '${lane}' is not supported.` };
    }

    const packageName = resolveAndroidPackageName(this.projectPath, cfg.appId);
    if (!packageName) {
      this.emit('upload-error', {
        message: 'No Android package name configured or discoverable. Set `mobile.android.play_app_id` or define `applicationId` in android/app/build.gradle.',
      });
      return { ok: false, error: 'Android package name is missing.' };
    }

    let keyPath = null;
    try {
      const vaultPath = getSecret('playstore_service_account_path', this.projectSlug)
        || getSecret('playstore_service_account_path');
      if (vaultPath) keyPath = vaultPath;
    } catch (err) {
      log(`[build] vault lookup error: ${err.message}`);
    }
    if (!keyPath) keyPath = cfg.playStoreKeyPath;

    if (!keyPath) {
      this.emit('upload-error', {
        message: 'No Play Store service account key configured. Set vault key `playstore_service_account_path` or project config `mobile.android.playstore_service_account_path`.',
      });
      return { ok: false, error: 'Play Store service account key is missing.' };
    }
    if (!existsSync(keyPath)) {
      this.emit('upload-error', {
        message: `Service account key file not found at: ${keyPath}.`,
      });
      return { ok: false, error: 'Play Store service account key file was not found.' };
    }

    this.emit('upload-start', { lane });
    persistUploadOutcome(this._buildId, 'upload-attempted', authorization.reason, authorization);
    log(`[build] Auto-upload starting for ${this.projectSlug} via fastlane lane=${lane}`);

    const env = {
      ...buildChildEnv(),
      ORBIT_AAB_PATH: artifactAbsPath,
      ORBIT_PLAY_KEY_PATH: keyPath,
      ORBIT_ANDROID_DIR: join(this.projectPath, 'android'),
      ORBIT_ANDROID_PACKAGE: packageName,
    };

    let result;
    try {
      result = await runFastlaneUpload(this.projectPath, lane, env, {
        releaseGate,
        timeoutMs: cfg.uploadTimeoutMs,
        onStdoutLine: (line) => this.emit('upload-stdout', line),
        onStderrLine: (line) => this.emit('upload-stderr', line),
      });
    } catch (err) {
      persistUploadOutcome(this._buildId, 'upload-failed', `The Play Store upload failed after authorization. ${authorization.reason}`, authorization);
      this.emit('upload-error', { message: err?.message || String(err) });
      return { ok: false, error: err?.message || String(err) };
    }

    if (result.error) {
      persistUploadOutcome(this._buildId, 'upload-failed', `The Play Store upload failed after authorization. ${authorization.reason}`, authorization);
      this.emit('upload-error', { message: result.error, stderrTail: this._tail(result.stderr) });
      return { ok: false, error: result.error };
    }
    if (result.exitCode !== 0) {
      persistUploadOutcome(this._buildId, 'upload-failed', `The Play Store upload failed after authorization. ${authorization.reason}`, authorization);
      this.emit('upload-error', {
        message: `Fastlane exited with code ${result.exitCode}`,
        stderrTail: this._tail(result.stderr),
        exitCode: result.exitCode,
        lane,
      });
      return { ok: false, error: `Fastlane exited with code ${result.exitCode}` };
    }

    persistUploadOutcome(this._buildId, 'upload-completed', `Uploaded to Play Store. ${authorization.reason}`, authorization);
    this.emit('upload-complete', { exitCode: 0, lane });
    log(`[build] Auto-upload completed for ${this.projectSlug} lane=${lane}`);
    return { ok: true };
  }

  _tail(text, n = 5) {
    if (!text) return [];
    return String(text).split(/\r?\n/).filter(Boolean).slice(-n);
  }

  // ---------------------------------------------------------------------------
  // Remote delegation (Path B — #2636)
  // ---------------------------------------------------------------------------

  _getIosMobileConfig() {
    const m = this.opts?.projectConfig?.mobile?.ios || {};
    return {
      workspace: m.workspace || 'ios/App/App.xcworkspace',
      scheme: m.scheme || 'App',
      outputDir: m.output_dir || 'ios/App/build',
      fastlaneDir: m.fastlane_dir || 'ios/App/fastlane',
      uploadLane: m.upload_lane || this.strategy?.uploadLane || 'orbit_testflight',
      uploadBranch: m.upload_branch || this.strategy?.uploadBranch || 'main',
      buildTimeoutMs: Number.isFinite(m.build_timeout_ms) ? m.build_timeout_ms : 1_800_000,
      uploadTimeoutMs: Number.isFinite(m.upload_timeout_ms) ? m.upload_timeout_ms : 1_200_000,
      ascKeyPath: m.appstore_key_path || null,
      ascKeyId: m.appstore_key_id || null,
      ascIssuerId: m.appstore_issuer_id || null,
      appleAppId: m.apple_app_id || this.opts?.projectConfig?.apple_app_id || null,
      autoUploadDisabled: m.auto_upload === false,
    };
  }

  _resolveIosAscCredentials(cfg) {
    const resolved = { ...cfg };
    const vaultKeys = [
      ['appstore_key_path', 'ascKeyPath'],
      ['appstore_key_id', 'ascKeyId'],
      ['appstore_issuer_id', 'ascIssuerId'],
    ];

    try {
      for (const [service, field] of vaultKeys) {
        const value = getSecret(service, this.projectSlug) || getSecret(service);
        if (value) resolved[field] = value;
      }
    } catch (err) {
      log(`[build] vault lookup error: ${err.message}`);
    }

    return resolved;
  }

  async _runRemote() {
    // #5378: legacy BuildRunner is local-only.  iOS is dispatched through the
    // generic authenticated release relay before this runner is ever created.
    this.emit('build-error', { message: 'iOS builds must be started from Mobile Builds through a connected Mac release node.' });
    this._exitCode = -1; this._status = 'failed';
    const durationMs = Date.now() - this._startedAt;
    completeBuild(this._buildId, -1, null, durationMs);
    this.emit('exit', -1, null, durationMs, { name: 'Remote iOS release required', stepNumber: 0, totalSteps: 1 });
    return;

    /* Retired direct-tunnel legacy implementation retained below for historical
       context; it is unreachable and has no active transport. {
      skipUpload: this.opts?.skipUpload === true,
      timeoutMs: this._getIosMobileConfig().buildTimeoutMs,
    });
    this._remote = relay;

    // Re-emit all known relay events through this runner so server.js's SSE
    // forwarder is unchanged. Track build state from the remote `exit` event.
    let finalExitCode = 0;
    let artifactPath = null;
    let durationMs = 0;
    let failedStepInfo = null;

    relay.events.on('stdout', (line) => this.emit('stdout', line));
    relay.events.on('stderr', (line) => this.emit('stderr', line));
    relay.events.on('build-warning', (msg) => this.emit('build-warning', msg));
    relay.events.on('build-error', (data) => this.emit('build-error', data));
    relay.events.on('upload-start', (data) => this.emit('upload-start', data));
    relay.events.on('upload-stdout', (line) => this.emit('upload-stdout', line));
    relay.events.on('upload-stderr', (line) => this.emit('upload-stderr', line));
    relay.events.on('upload-complete', (data) => this.emit('upload-complete', data));
    relay.events.on('upload-error', (data) => this.emit('upload-error', data));
    relay.events.on('upload-skipped', (data) => this.emit('upload-skipped', data));
    relay.events.on('exit', (code, artifact, dur, failed) => {
      finalExitCode = code;
      artifactPath = artifact;
      durationMs = dur || (Date.now() - this._startedAt);
      failedStepInfo = failed;
      this.emit('exit', code, artifact, durationMs, failed);
    });

    let exitResolve;
    const exitPromise = new Promise((resolve) => { exitResolve = resolve; });
    const terminalEvents = ['exit', 'upload-complete', 'upload-error', 'upload-skipped'];
    let resolvedOnce = false;
    for (const t of terminalEvents) {
      relay.events.on(t, () => {
        if (resolvedOnce) return;
        // Give a tiny grace window so upload-* terminals after a successful
        // exit can still be picked up before we record final state.
        setTimeout(() => {
          if (!resolvedOnce) {
            resolvedOnce = true;
            exitResolve();
          }
        }, 50);
      });
    }

    try {
      await relay.start();
    } catch (err) {
      this.emit('stderr', `Build relay failed to start: ${err.message}`);
      finalExitCode = -1;
      failedStepInfo = { name: 'Mac node /api/builds/start', stepNumber: 0, totalSteps: 1 };
    }

    if (finalExitCode === 0 || finalExitCode > 0) {
      await exitPromise;
    }

    durationMs = durationMs || (Date.now() - this._startedAt);
    this._exitCode = finalExitCode;
    this._status = finalExitCode === 0 ? 'success' : 'failed';
    this._artifactPath = artifactPath;
    completeBuild(this._buildId, finalExitCode, artifactPath, durationMs);
    if (!resolvedOnce) {
      // Ensure server.js SSE consumer always sees a final exit even if the
      // Mac stream ended without one.
      this.emit('exit', finalExitCode, artifactPath, durationMs, failedStepInfo);
    }
    log(`[build] (remote) ${this.target} for ${this.projectSlug} exited code=${finalExitCode} duration=${durationMs}ms`); */
  }

  // ---------------------------------------------------------------------------
  // Mac-side iOS execution (preflight + Fastlane orbit_testflight in one lane)
  // ---------------------------------------------------------------------------

  async _runIosLocal() {
    const cfg = this._resolveIosAscCredentials(this._getIosMobileConfig());

    // 1. Decide upload. For ios-debug (autoUpload=false), Fastlane runs the
    //    `build_only` lane via xcodebuild but does not upload. For ios-release,
    //    immutable provenance + skipUpload gate decides whether to invoke `orbit_testflight` (which
    //    is build+upload combined) or just `build_only`.
    const gate = await authorizeMobileUpload({
      projectRoot: this.projectPath,
      strategy: this.strategy,
      request: this.opts,
      mobileConfig: cfg,
      sourceCommit: this._uploadSourceCommit || 'unresolved-at-build-start',
      releaseVersion: this._version || this.opts?.version || null,
    });

    let willUpload = gate.allowed && this.strategy.autoUpload === true;
    let lane = willUpload ? resolveIosUploadLane(cfg.uploadLane) : 'build_only';
    const ascCredentialsMissing = [cfg.ascKeyPath, cfg.ascKeyId, cfg.ascIssuerId]
      .some(value => !String(value ?? '').trim());
    const ascCredentialsError = 'App Store Connect credentials missing (need appstore_key_path / appstore_key_id / appstore_issuer_id in vault or mobile.ios config)';

    if (willUpload && ascCredentialsMissing) {
      this.emit('build-error', { message: ascCredentialsError });
      this.emit('upload-error', { message: ascCredentialsError });
      willUpload = false;
      lane = 'build_only';
    }

    // 2. Pre-flight — emit a single build-error and halt if anything fails.
    //    ASC credentials are checked by the upload gate above so a missing
    //    credential can still fall back to the build_only lane.
    const pre = this.iosPreflight(cfg, { requireAscCredentials: willUpload });
    if (!pre.ok) {
      this.emit('build-error', { message: pre.reason, detail: pre.hint || null });
      const durationMs = Date.now() - this._startedAt;
      this._exitCode = -1;
      this._status = 'failed';
      completeBuild(this._buildId, -1, null, durationMs);
      this.emit('exit', -1, null, durationMs, { name: 'iOS pre-flight', stepNumber: 0, totalSteps: 1 });
      return;
    }

    const workspacePath = resolveIosProjectPath(this.projectPath, cfg.workspace);
    const outputDir = resolveIosProjectPath(this.projectPath, cfg.outputDir);

    if (this.strategy.autoUpload && !willUpload) {
      // Build still runs, but no upload — surface the skip reason early.
      const outcome = this.opts?.skipUpload === true ? 'build-only-by-request' : 'build-only-by-safety-gate';
      const message = mobileUploadAuthorizationMessage(gate);
      persistUploadOutcome(this._buildId, outcome, message, gate);
      this.emit('upload-skipped', { reason: message, authorization: gate });
    }

    this.emit('stdout', `[1/1] Fastlane lane: ${lane}...`);
    if (willUpload) {
      // Match Android's upload-start contract so the dashboard switches state.
      persistUploadOutcome(this._buildId, 'upload-attempted', gate.reason, gate);
      this.emit('upload-start', { lane: cfg.uploadLane });
    }

    let result;
    try {
      result = await runIosFastlaneUpload(this.projectPath, lane, {
        ...buildChildEnv(),
        ORBIT_IOS_WORKSPACE: workspacePath,
        ORBIT_IOS_SCHEME: cfg.scheme,
        ORBIT_IOS_OUTPUT_DIR: outputDir,
        ORBIT_ASC_KEY_PATH: cfg.ascKeyPath || '',
        ORBIT_ASC_KEY_ID: cfg.ascKeyId || '',
        ORBIT_ASC_ISSUER_ID: cfg.ascIssuerId || '',
        ORBIT_TESTFLIGHT_CHANGELOG: await this._iosChangelog(),
      }, {
        fastlaneDir: cfg.fastlaneDir,
        timeoutMs: cfg.buildTimeoutMs,
        onStdoutLine: (line) => {
          if (willUpload) this.emit('upload-stdout', line);
          else this.emit('stdout', line);
        },
        onStderrLine: (line) => {
          if (willUpload) this.emit('upload-stderr', line);
          else this.emit('stderr', line);
        },
      });
    } catch (err) {
      const durationMs = Date.now() - this._startedAt;
      this._exitCode = -1;
      this._status = 'failed';
      if (willUpload) {
        persistUploadOutcome(this._buildId, 'upload-failed', `The TestFlight upload failed after authorization. ${gate.reason}`, gate);
        this.emit('upload-error', { message: err.message || String(err) });
      } else {
        this.emit('build-error', { message: err.message || String(err) });
      }
      completeBuild(this._buildId, -1, null, durationMs);
      this.emit('exit', -1, null, durationMs, { name: `fastlane ${lane}`, stepNumber: 1, totalSteps: 1 });
      return;
    }

    const durationMs = Date.now() - this._startedAt;
    const exitCode = result.exitCode ?? -1;
    this._exitCode = exitCode;
    this._status = exitCode === 0 ? 'success' : 'failed';
    completeBuild(this._buildId, exitCode, null, durationMs);

    if (exitCode === 0 && willUpload) {
      persistUploadOutcome(this._buildId, 'upload-completed', `Uploaded to TestFlight. ${gate.reason}`, gate);
      this.emit('upload-complete', { exitCode: 0, lane: cfg.uploadLane });
    } else if (exitCode !== 0) {
      if (willUpload) {
        persistUploadOutcome(this._buildId, 'upload-failed', `The TestFlight upload failed after authorization. ${gate.reason}`, gate);
        this.emit('upload-error', {
          message: `Fastlane exited with code ${exitCode}`,
          stderrTail: this._tail(result.stderr),
          exitCode,
          lane: cfg.uploadLane,
        });
      }
    }

    this.emit('exit', exitCode, null, durationMs, exitCode === 0 ? null : { name: `fastlane ${lane}`, stepNumber: 1, totalSteps: 1 });
  }

  async _iosChangelog() {
    try {
      const r = await runGitInWorker(this.projectPath, ['log', '-1', '--pretty=%s'], {
        encoding: 'utf8', label: 'build-ios-changelog',
      });
      if (r.status === 0) {
        const subject = String(r.stdout || '').trim().slice(0, 250);
        if (subject) return subject;
      }
    } catch { /* fall through to build number */ }
    try {
      const n = getBuildNumber(this.projectSlug, 'ios');
      return `Build ${n}`;
    } catch {
      return `Build ${Date.now()}`;
    }
  }

  // ---------------------------------------------------------------------------
  // iOS pre-flight (runs on the Mac side before invoking Fastlane)
  // ---------------------------------------------------------------------------

  /**
   * Validate everything Fastlane needs before xcodebuild + testflight upload
   * can run. Halts on the first failure and returns a descriptive reason that
   * the caller surfaces as a `build-error` event. Never throws.
   *
   * @returns {{ ok: boolean, reason?: string, hint?: string }}
   */
  iosPreflight(cfg = this._getIosMobileConfig(), { requireAscCredentials = true } = {}) {
    const workspacePath = resolveIosProjectPath(this.projectPath, cfg.workspace);

    // 1. Workspace exists
    if (!existsSync(workspacePath)) {
      return {
        ok: false,
        reason: `iOS workspace not found at ${workspacePath}`,
        hint: 'Set mobile.ios.workspace in project config (default: ios/App/App.xcworkspace).',
      };
    }

    // 2. Scheme exists in workspace
    try {
      const listed = spawnSync('xcodebuild', ['-list', '-workspace', workspacePath], { encoding: 'utf8', timeout: 30_000 });
      if (listed.status !== 0) {
        return {
          ok: false,
          reason: `xcodebuild -list failed (status ${listed.status}): ${(listed.stderr || '').slice(0, 200)}`,
          hint: 'Verify Xcode command-line tools are installed on the Mac.',
        };
      }
      const text = `${listed.stdout || ''}\n${listed.stderr || ''}`;
      const schemesBlock = text.split(/Schemes:/)[1] || '';
      const schemes = schemesBlock.split(/\n/).map(s => s.trim()).filter(Boolean);
      if (!schemes.includes(cfg.scheme)) {
        return {
          ok: false,
          reason: `Scheme '${cfg.scheme}' not found in workspace`,
          hint: `Available schemes: ${schemes.slice(0, 5).join(', ') || '(none parsed)'}. Update mobile.ios.scheme.`,
        };
      }
    } catch (err) {
      return { ok: false, reason: `xcodebuild -list crashed: ${err.message}`, hint: 'Install Xcode and ensure xcodebuild is on PATH.' };
    }

    if (requireAscCredentials) {
      // 3. ASC key file exists, 4. perms 0600
      if (!cfg.ascKeyPath || !existsSync(cfg.ascKeyPath)) {
        return {
          ok: false,
          reason: `App Store Connect API key file not found at ${cfg.ascKeyPath || '(unset)'}`,
          hint: 'Set vault key appstore_key_path or project config mobile.ios.appstore_key_path.',
        };
      }
      try {
        const st = statSync(cfg.ascKeyPath);
        const perms = (st.mode & 0o777);
        if (perms !== 0o600) {
          return {
            ok: false,
            reason: `ASC key file permissions are ${perms.toString(8)} — must be 0600`,
            hint: `Run: chmod 600 '${cfg.ascKeyPath}'`,
          };
        }
      } catch (err) {
        return { ok: false, reason: `Could not stat ASC key file: ${err.message}` };
      }

      // 5. KEY_ID + ISSUER_ID non-empty
      if (!cfg.ascKeyId || !cfg.ascIssuerId) {
        return {
          ok: false,
          reason: 'App Store Connect KEY_ID or ISSUER_ID is missing',
          hint: 'Set vault keys appstore_key_id + appstore_issuer_id or project config mobile.ios.appstore_key_id + appstore_issuer_id.',
        };
      }
    }

    // 6. Distribution signing identity exists
    try {
      const sec = spawnSync('security', ['find-identity', '-p', 'codesigning', '-v'], { encoding: 'utf8', timeout: 15_000 });
      const out = `${sec.stdout || ''}\n${sec.stderr || ''}`;
      if (!/Apple Distribution:/.test(out)) {
        return {
          ok: false,
          reason: 'No "Apple Distribution" signing identity found in this Mac\'s keychain',
          hint: 'Install the Apple Distribution certificate via Xcode → Preferences → Accounts, or import the .p12 manually.',
        };
      }
    } catch (err) {
      return { ok: false, reason: `security find-identity crashed: ${err.message}` };
    }

    // 7. Output directory writable
    const outputDir = join(this.projectPath, cfg.outputDir);
    try {
      mkdirSync(outputDir, { recursive: true });
      // Touch a probe file to confirm write access
      const probe = join(outputDir, '.orbit-write-probe');
      writeFileSync(probe, 'ok');
      try { unlinkSync(probe); } catch { /* ignore */ }
    } catch (err) {
      return { ok: false, reason: `Output dir ${outputDir} is not writable: ${err.message}` };
    }

    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // iOS auto-upload (TestFlight) — runs on Mac side after a successful build
  // ---------------------------------------------------------------------------

  async _runIosAutoUpload(artifactAbsPath) {
    const cfg = this._getIosMobileConfig();
    const authorization = await authorizeMobileUpload({
      projectRoot: this.projectPath,
      strategy: this.strategy,
      request: this.opts,
      mobileConfig: cfg,
      sourceCommit: this._uploadSourceCommit || 'unresolved-at-build-start',
      releaseVersion: this._version || this.opts?.version || null,
    });
    if (!authorization.allowed) {
      const outcome = this.opts?.skipUpload === true ? 'build-only-by-request' : 'build-only-by-safety-gate';
      const message = mobileUploadAuthorizationMessage(authorization);
      persistUploadOutcome(this._buildId, outcome, message, authorization);
      this.emit('upload-skipped', { reason: message, authorization });
      return { ok: true, skipped: true, authorization };
    }
    const configuredLane = cfg.uploadLane;
    const lane = resolveIosUploadLane(configuredLane);

    if (configuredLane !== 'orbit_testflight' && configuredLane !== 'testflight') {
      this.emit('upload-error', {
        message: `Upload lane '${configuredLane}' not supported for iOS in v1. Use 'orbit_testflight'.`,
      });
      return;
    }

    // ASC creds — vault first, then project config. All three required.
    let keyPath = null, keyId = null, issuerId = null;
    try {
      keyPath = getSecret('appstore_key_path', this.projectSlug) || getSecret('appstore_key_path') || null;
      keyId = getSecret('appstore_key_id', this.projectSlug) || getSecret('appstore_key_id') || null;
      issuerId = getSecret('appstore_issuer_id', this.projectSlug) || getSecret('appstore_issuer_id') || null;
    } catch (err) {
      log(`[build] vault lookup error: ${err.message}`);
    }
    if (!keyPath) keyPath = cfg.ascKeyPath;
    if (!keyId) keyId = cfg.ascKeyId;
    if (!issuerId) issuerId = cfg.ascIssuerId;

    if (!keyPath || !keyId || !issuerId) {
      const missing = [
        !keyPath ? 'appstore_key_path' : null,
        !keyId ? 'appstore_key_id' : null,
        !issuerId ? 'appstore_issuer_id' : null,
      ].filter(Boolean).join(', ');
      this.emit('upload-error', {
        message: `App Store Connect API auth incomplete — missing: ${missing}. Set in vault or project config (mobile.ios.*).`,
      });
      return;
    }

    // Changelog: latest commit subject, truncated to 250 chars. Fallback to build number.
    let changelog = '';
    try {
      const r = await runGitInWorker(this.projectPath, ['log', '-1', '--pretty=%s'], {
        encoding: 'utf8', label: 'build-ios-upload-changelog',
      });
      if (r.status === 0) changelog = String(r.stdout || '').trim().slice(0, 250);
    } catch { /* ignore */ }
    if (!changelog) {
      const iosBuildNum = getBuildNumber(this.projectSlug, 'ios');
      changelog = `Build ${iosBuildNum}`;
    }

    this.emit('upload-start', { lane });
    persistUploadOutcome(this._buildId, 'upload-attempted', authorization.reason, authorization);
    log(`[build] iOS auto-upload starting for ${this.projectSlug} via fastlane lane=${lane}`);

    const env = {
      ...buildChildEnv(),
      ORBIT_IOS_WORKSPACE: resolveIosProjectPath(this.projectPath, cfg.workspace),
      ORBIT_IOS_SCHEME: cfg.scheme,
      ORBIT_IOS_OUTPUT_DIR: resolveIosProjectPath(this.projectPath, cfg.outputDir),
      ORBIT_ASC_KEY_PATH: keyPath,
      ORBIT_ASC_KEY_ID: keyId,
      ORBIT_ASC_ISSUER_ID: issuerId,
      ORBIT_TESTFLIGHT_CHANGELOG: changelog,
    };

    let result;
    try {
      result = await runIosFastlaneUpload(this.projectPath, lane, env, {
        fastlaneDir: cfg.fastlaneDir,
        timeoutMs: cfg.uploadTimeoutMs,
        onStdoutLine: (line) => this.emit('upload-stdout', line),
        onStderrLine: (line) => this.emit('upload-stderr', line),
      });
    } catch (err) {
      persistUploadOutcome(this._buildId, 'upload-failed', `The TestFlight upload failed after authorization. ${authorization.reason}`, authorization);
      this.emit('upload-error', { message: err?.message || String(err) });
      return;
    }

    if (result.error) {
      persistUploadOutcome(this._buildId, 'upload-failed', `The TestFlight upload failed after authorization. ${authorization.reason}`, authorization);
      this.emit('upload-error', { message: result.error, stderrTail: this._tail(result.stderr) });
      return;
    }
    if (result.exitCode !== 0) {
      persistUploadOutcome(this._buildId, 'upload-failed', `The TestFlight upload failed after authorization. ${authorization.reason}`, authorization);
      this.emit('upload-error', {
        message: `Fastlane exited with code ${result.exitCode}`,
        stderrTail: this._tail(result.stderr),
        exitCode: result.exitCode,
        lane,
      });
      return;
    }

    persistUploadOutcome(this._buildId, 'upload-completed', `Uploaded to TestFlight. ${authorization.reason}`, authorization);
    this.emit('upload-complete', { exitCode: 0, lane });
    log(`[build] iOS auto-upload completed for ${this.projectSlug} lane=${lane}`);
  }
}

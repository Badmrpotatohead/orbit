import { execFileSync } from '../instrumented-child-process.js';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  describeDependencyFailure,
  MOBILE_TARGET_KINDS,
  planDependencyInstallArgs,
  readProjectManifest,
  requiredDependencyNames,
  resolveReleaseDependencyPlan,
} from './release-dependency-plan.js';

export const NODE_PTY_ARTIFACT_MANIFESTS = Object.freeze({
  win32: Object.freeze([
    'pty.node',
    'conpty.node',
    'conpty_console_list.node',
    'winpty-agent.exe',
    'winpty.dll',
    'conpty/conpty.dll',
    'conpty/OpenConsole.exe',
    'pty.pdb',
    'conpty.pdb',
    'conpty_console_list.pdb',
    'winpty-agent.pdb',
    'winpty.pdb',
  ]),
  darwin: Object.freeze(['pty.node', 'spawn-helper']),
});

const REQUIRED_NATIVE_MODULES = Object.freeze(['better-sqlite3', 'keytar', 'node-pty']);
const INSTALL_SCRIPT_PACKAGES = Object.freeze([
  { name: 'esbuild', command: { executable: 'node', args: ['install.js'] }, subdir: 'node_modules/esbuild' },
  { name: 'protobufjs', command: { executable: 'node', args: ['scripts/postinstall'] }, subdir: 'node_modules/protobufjs' },
  { name: 'sharp', command: { executable: 'node', args: ['install/check.js'] }, subdir: 'node_modules/sharp' },
]);

function windowsPathDirectories(env) {
  const value = env?.Path ?? env?.PATH ?? env?.path ?? '';
  return String(value)
    .split(';')
    .map(entry => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function nodeRuntimeVersion(executable) {
  try {
    return String(execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    })).trim();
  } catch {
    return null;
  }
}

function versionMajor(version) {
  const match = String(version || '').trim().match(/^v?(\d+)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

export function fixedNpmCommand(args, {
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  isElectronRuntime = !!process.versions.electron,
  expectedNodeVersion = null,
  resolveNodeVersion = nodeRuntimeVersion,
} = {}) {
  if (platform !== 'win32') return { executable: 'npm', args: [...args] };

  const bundledNpmCli = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(bundledNpmCli)) {
    return {
      executable: execPath,
      args: [bundledNpmCli, ...args],
      ...(isElectronRuntime ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
    };
  }

  const pathDirectories = windowsPathDirectories(env);
  const systemNodeCandidates = pathDirectories
    .map(directory => {
      const executable = join(directory, 'node.exe');
      const npmCli = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      return { executable, npmCli };
    })
    .filter(candidate => existsSync(candidate.executable) && existsSync(candidate.npmCli));
  const expectedMajor = versionMajor(expectedNodeVersion);
  const inspectedCandidates = systemNodeCandidates.map(candidate => {
    const nodeVersion = expectedMajor === null ? null : resolveNodeVersion(candidate.executable);
    return { ...candidate, nodeVersion, nodeMajor: versionMajor(nodeVersion) };
  });
  const selectedNode = inspectedCandidates.find(candidate => candidate.nodeMajor === expectedMajor)
    || inspectedCandidates[0];
  if (selectedNode) {
    const mismatch = expectedMajor !== null && selectedNode.nodeMajor !== expectedMajor
      ? {
          expectedNodeVersion: String(expectedNodeVersion),
          expectedNodeMajor: expectedMajor,
          selectedNodeVersion: selectedNode.nodeVersion,
          selectedNodeMajor: selectedNode.nodeMajor,
          selectedNodeExecutable: selectedNode.executable,
          npmCli: selectedNode.npmCli,
        }
      : null;
    return {
      executable: selectedNode.executable,
      args: [selectedNode.npmCli, ...args],
      ...(mismatch ? { npmRuntimeMismatch: mismatch } : {}),
    };
  }

  const npmNames = ['npm.exe', 'npm.cmd', 'npm.bat', 'npm'];
  const pathNpmCandidates = pathDirectories.flatMap(directory => npmNames
    .map(name => ({ executable: join(directory, name), nodeExecutable: join(directory, 'node.exe') }))
    .filter(candidate => existsSync(candidate.executable)))
    .map(candidate => {
      const nodeVersion = expectedMajor !== null && existsSync(candidate.nodeExecutable)
        ? resolveNodeVersion(candidate.nodeExecutable)
        : null;
      return { ...candidate, nodeVersion, nodeMajor: versionMajor(nodeVersion) };
    });
  const selectedNpm = pathNpmCandidates.find(candidate => candidate.nodeMajor === expectedMajor)
    || pathNpmCandidates[0];
  if (selectedNpm) {
    const mismatch = expectedMajor !== null && selectedNpm.nodeMajor !== expectedMajor
      ? {
          expectedNodeVersion: String(expectedNodeVersion),
          expectedNodeMajor: expectedMajor,
          selectedNodeVersion: selectedNpm.nodeVersion,
          selectedNodeMajor: selectedNpm.nodeMajor,
          selectedNodeExecutable: existsSync(selectedNpm.nodeExecutable) ? selectedNpm.nodeExecutable : null,
          npmExecutable: selectedNpm.executable,
        }
      : null;
    return {
      executable: selectedNpm.executable,
      args: [...args],
      ...(mismatch ? { npmRuntimeMismatch: mismatch } : {}),
    };
  }

  const pathNodeLocations = pathDirectories.map(directory => join(directory, 'node.exe'));
  throw new Error(
    `The Orbit-owned native npm CLI is unavailable. Searched ${bundledNpmCli}; npm-cli.js beside node.exe on PATH (${pathNodeLocations.join(', ') || 'PATH was empty'}); and npm.exe, npm.cmd, npm.bat, or npm on PATH.`,
  );
}

function isoNow() {
  return new Date().toISOString();
}

export function pathIsInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readJson(file, label = file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read ${label}: ${err?.message || err}`);
  }
}

export function readLockedPackageVersion(worktreePath, moduleName) {
  const lock = readJson(join(worktreePath, 'package-lock.json'), 'the isolated package-lock.json');
  const record = lock?.packages?.[`node_modules/${moduleName}`];
  const version = String(record?.version || '').trim();
  if (!version) throw new Error(`package-lock.json does not contain a locked ${moduleName} version.`);
  return version;
}

export function assertLockedVersionMatches(worktreePath, moduleName) {
  const lockedVersion = readLockedPackageVersion(worktreePath, moduleName);
  const packageVersion = String(readJson(
    join(worktreePath, 'node_modules', moduleName, 'package.json'),
    `${moduleName}/package.json`,
  )?.version || '').trim();
  if (lockedVersion !== packageVersion) {
    throw new Error(`${moduleName} version mismatch: package-lock.json has ${lockedVersion}, package.json has ${packageVersion || 'unknown'}.`);
  }
  return lockedVersion;
}

export function getNodePtyManifest(platform) {
  const manifest = NODE_PTY_ARTIFACT_MANIFESTS[platform];
  if (!manifest) throw new Error(`node-pty artifact verification is unsupported on ${platform}.`);
  return [...manifest];
}

export function inspectArtifactSet(directory, manifest, { expected = null } = {}) {
  const artifacts = [];
  const missing = [];
  for (const relativePath of manifest) {
    const file = resolve(directory, relativePath);
    if (!pathIsInside(directory, file) || !existsSync(file) || !statSync(file).isFile()) {
      missing.push(relativePath);
      continue;
    }
    const size = statSync(file).size;
    const sha256 = sha256File(file);
    const expectedFile = expected?.find(item => item.relativePath === relativePath);
    artifacts.push({
      relativePath: relativePath.replace(/\\/g, '/'),
      size,
      sha256Before: expectedFile?.sha256Before || sha256,
      sha256After: sha256,
    });
    if (expectedFile && (expectedFile.size !== size || expectedFile.sha256Before !== sha256)) {
      throw new Error(`Native artifact integrity mismatch for ${relativePath}.`);
    }
  }
  if (missing.length) throw new Error(`Native artifact set is incomplete; missing: ${missing.join(', ')}.`);
  return artifacts;
}

function fsyncFile(file) {
  const fd = openSync(file, 'r+');
  try {
    try { fsyncSync(fd); } catch (err) {
      if (err?.code !== 'EINVAL' && err?.code !== 'EPERM') throw err;
    }
  } finally { closeSync(fd); }
}

export function copyArtifactSet(sourceDir, tempDir, manifest) {
  const before = inspectArtifactSet(sourceDir, manifest);
  for (const artifact of before) {
    const source = resolve(sourceDir, artifact.relativePath);
    const destination = resolve(tempDir, artifact.relativePath);
    if (!pathIsInside(tempDir, destination)) throw new Error(`Native artifact copy escaped its temporary directory: ${artifact.relativePath}.`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
    fsyncFile(destination);
  }
  return inspectArtifactSet(tempDir, manifest, { expected: before });
}

/**
 * npm publishes node-pty's darwin prebuilds with spawn-helper at 0644 — the
 * node-pty@1.1.0 tarball itself carries the file that way — and
 * lib/unixTerminal.js posix_spawnp's that path directly. A worktree installed
 * with --ignore-scripts has no build/Release to shadow prebuilds/, so every pty
 * spawn dies as the bare "posix_spawnp failed" that killed the mac self-build.
 *
 * The bit is the only thing wrong: the shipped binary is a valid adhoc-signed
 * arm64 Mach-O that runs the moment it is marked executable. Restoring it is
 * not the "delete, truncate, chmod, or overwrite" that
 * assertHydrationDestinationAbsent refuses — that rule keeps hydration from
 * papering over a stale or wrong artifact, and this artifact is neither. So the
 * repair is deliberately narrow: only spawn-helper, only the exec bits, and
 * only inside directories the worktree owns. The source checkout we copy from
 * is never modified.
 */
export function ensureSpawnHelperExecutable(directory, platform = process.platform) {
  if (platform !== 'darwin') return null;
  const helper = join(directory, 'spawn-helper');
  if (!existsSync(helper) || !statSync(helper).isFile()) return null;
  const mode = statSync(helper).mode;
  if ((mode & 0o111) === 0o111) return { path: helper, changed: false, mode: mode & 0o777 };
  const repaired = mode | 0o111;
  chmodSync(helper, repaired);
  return { path: helper, changed: true, mode: repaired & 0o777 };
}

export function assertVerifierPassed(verification, label = 'Native dependency') {
  if (verification?.verificationOutcome !== 'passed') {
    throw new Error(verification?.failureReason || `${label} verification failed.`);
  }
  return verification;
}

function checkoutIdentity(projectRoot) {
  try {
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
    const identity = String(execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, env,
    })).trim();
    const dirty = String(execFileSync('git', ['-C', projectRoot, 'status', '--porcelain'], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, env,
    })).trim().length > 0;
    return { identity, dirty };
  } catch {
    return { identity: 'unknown', dirty: true };
  }
}

export function resolveWorktreeElectron(worktreePath) {
  const electronDir = join(worktreePath, 'node_modules', 'electron');
  const relativeExecutable = String(readFileSync(join(electronDir, 'path.txt'), 'utf8')).trim();
  if (!relativeExecutable) throw new Error('Electron hydration completed without an executable path.');
  const executable = resolve(electronDir, 'dist', relativeExecutable);
  if (!pathIsInside(electronDir, executable) || !existsSync(executable)) {
    throw new Error(`The isolated Electron executable is missing: ${executable}`);
  }
  return executable;
}

function parseJsonMarker(output, marker) {
  const line = String(output || '').split(/\r?\n/).find(value => value.startsWith(marker));
  if (!line) throw new Error(`Verifier did not emit ${marker}.`);
  try { return JSON.parse(line.slice(marker.length)); } catch { throw new Error(`Verifier emitted invalid ${marker} JSON.`); }
}

function commandEvidence(command, cwd) {
  return {
    command: { executable: command.executable, args: [...command.args] },
    cwd,
    startedAt: isoNow(),
    finishedAt: null,
    exitStatus: null,
    output: '',
  };
}

async function runStage({ runCommand, evidence, name, command, cwd, env, timeoutMs }) {
  const record = commandEvidence(command, cwd);
  evidence.commands.push({ name, ...record });
  const index = evidence.commands.length - 1;
  const result = await runCommand(command, cwd, {
    timeoutMs,
    env: command.env ? { ...env, ...command.env } : env,
    label: name,
  });
  evidence.commands[index] = {
    ...evidence.commands[index],
    finishedAt: isoNow(),
    exitStatus: result.exitCode,
    timedOut: !!result.timedOut,
    error: result.error || null,
    output: `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`.trim(),
  };
  if (result.timedOut || result.error || result.exitCode !== 0) {
    throw new Error(`${name} failed${result.timedOut ? ' (timed out)' : result.exitCode !== null && result.exitCode !== undefined ? ` (exit ${result.exitCode})` : ''}: ${result.error || result.stderr || result.stdout || 'no output'}`);
  }
  return result;
}

async function inspectElectron({ worktreePath, electronPath, runCommand, evidence, env, timeoutMs }) {
  const marker = 'ORBIT_ELECTRON_RUNTIME=';
  const result = await runStage({
    runCommand,
    evidence,
    name: 'electron-runtime-probe',
    command: { executable: electronPath, args: ['scripts/report-electron-runtime.cjs'] },
    cwd: worktreePath,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    timeoutMs,
  });
  return parseJsonMarker(result.stdout, marker);
}

async function runVerifier({
  worktreePath,
  electronPath,
  runCommand,
  evidence,
  env,
  timeoutMs,
  mode = 'all',
  artifactDir = null,
  expectedNativeRoot = null,
}) {
  const marker = 'ORBIT_NATIVE_VERIFY=';
  const args = ['scripts/verify-native-dependencies.cjs', '--mode', mode];
  if (artifactDir) args.push('--artifact-dir', artifactDir);
  if (expectedNativeRoot) args.push('--expected-native-root', expectedNativeRoot);
  const result = await runStage({
    runCommand,
    evidence,
    name: `native-verifier:${mode}`,
    command: { executable: electronPath, args },
    cwd: worktreePath,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    timeoutMs: Math.min(timeoutMs, 60_000),
  });
  const verification = parseJsonMarker(result.stdout, marker);
  return assertVerifierPassed(verification, mode);
}

function nativeModuleEvidence(name, version, runtime) {
  return {
    moduleName: name,
    moduleVersion: version,
    electronVersion: runtime.electronVersion,
    observedNodeModuleVersion: runtime.observedNodeModuleVersion,
    platform: runtime.platform,
    architecture: runtime.architecture,
    sourceKind: null,
    sourceCheckoutIdentity: null,
    sourceWorktreeDirty: null,
    spawnHelperModeRepaired: null,
    artifacts: [],
    resolutionPath: null,
    resolvedPathInsideWorktree: false,
    loadChecks: [],
    functionalSmoke: null,
    verificationOutcome: 'pending',
    commandStartedAt: null,
    commandFinishedAt: null,
    verifiedAt: null,
    failureReason: null,
  };
}

function applyVerification(moduleEvidence, verification) {
  moduleEvidence.resolutionPath = verification.resolutionPath || null;
  moduleEvidence.resolvedPathInsideWorktree = verification.resolvedPathInsideWorktree === true;
  moduleEvidence.loadChecks = verification.loadChecks || [];
  moduleEvidence.functionalSmoke = verification.functionalSmoke || null;
  moduleEvidence.verificationOutcome = verification.verificationOutcome;
  moduleEvidence.verifiedAt = verification.verifiedAt || isoNow();
  moduleEvidence.failureReason = verification.failureReason || null;
}

function singleArtifact(worktreePath, moduleName, relativePath) {
  const packageDir = join(worktreePath, 'node_modules', moduleName);
  return inspectArtifactSet(packageDir, [relativePath]);
}

function assertHydrationDestinationAbsent(worktreePath, moduleName, relativePath) {
  const destination = join(worktreePath, 'node_modules', moduleName, relativePath);
  if (existsSync(destination)) {
    throw new Error(`Native hydration would replace the existing artifact ${destination}. The isolated bootstrap will not delete, truncate, chmod, or overwrite it; preserve the worktree and retry from a fresh npm ci --ignore-scripts installation.`);
  }
}

function nodePtyFailureMessage(version, runtime, detail = '') {
  const platform = runtime.platform === 'win32' ? `Windows ${runtime.architecture}` : `macOS ${runtime.architecture}`;
  const requirement = runtime.platform === 'darwin'
    ? 'the required pty.node or spawn-helper artifact'
    : 'the required Visual Studio Build Tools';
  return `Orbit could not prepare node-pty ${version} for Electron ${runtime.electronVersion} on ${platform} in the isolated build worktree. No verified node-pty binary was available, and the isolated rebuild did not complete. From that worktree, run npm run rebuild:pty with ${requirement}, then retry the self-build. A binary from the running Orbit checkout is not accepted unless it passes the worktree-Electron verification.${detail ? ` ${detail}` : ''}`;
}

async function tryVerifiedNodePtyCopy({
  projectRoot,
  worktreePath,
  buildId,
  runtime,
  version,
  electronPath,
  runCommand,
  evidence,
  env,
  timeoutMs,
}) {
  if (!projectRoot || resolve(projectRoot) === resolve(worktreePath)) return null;
  if (assertLockedVersionMatches(projectRoot, 'node-pty') !== version) return null;
  const manifest = getNodePtyManifest(runtime.platform);
  const sourceDir = join(projectRoot, 'node_modules', 'node-pty', 'prebuilds', `${runtime.platform}-${runtime.architecture}`);
  if (!existsSync(sourceDir)) return null;
  await runVerifier({ worktreePath, electronPath, runCommand, evidence, env, timeoutMs, mode: 'artifact-dir', artifactDir: sourceDir });

  const packagePrebuilds = join(worktreePath, 'node_modules', 'node-pty', 'prebuilds');
  const destination = join(packagePrebuilds, `${runtime.platform}-${runtime.architecture}`);
  const tempDir = join(packagePrebuilds, `node-pty.native.${buildId}.tmp`);
  const backupDir = join(packagePrebuilds, `node-pty.native.${buildId}.backup`);
  if (existsSync(tempDir) || existsSync(backupDir)) {
    throw new Error(`Native artifact staging path already exists: ${existsSync(tempDir) ? tempDir : backupDir}`);
  }
  mkdirSync(tempDir, { recursive: true });
  const artifacts = copyArtifactSet(sourceDir, tempDir, manifest);
  const spawnHelperModeRepaired = ensureSpawnHelperExecutable(tempDir, runtime.platform)?.changed === true;
  await runVerifier({ worktreePath, electronPath, runCommand, evidence, env, timeoutMs, mode: 'artifact-dir', artifactDir: tempDir });
  try {
    if (existsSync(destination)) renameSync(destination, backupDir);
    renameSync(tempDir, destination);
  } catch (err) {
    if (!existsSync(destination) && existsSync(backupDir)) {
      try { renameSync(backupDir, destination); } catch {}
    }
    throw new Error(`Could not atomically promote native artifacts at ${destination}. The staged evidence remains at ${tempDir}. Close Orbit or the process holding the locked/read-only path, then retry. ${err?.message || err}`);
  }
  inspectArtifactSet(destination, manifest, { expected: artifacts });
  const source = checkoutIdentity(projectRoot);
  return { artifacts, sourceCheckoutIdentity: source.identity, sourceWorktreeDirty: source.dirty, spawnHelperModeRepaired };
}

export function dependencyBootstrapIsVerified(evidence) {
  if (!evidence || evidence.dependencyBootstrapStatus !== 'verified') return false;
  // A project-dependency preparation is only acceptable when the evidence also
  // proves Electron was genuinely not required. Orbit's own desktop self-build
  // can never satisfy that, so it still has to pass the full native contract.
  if (evidence.dependencyPreparationMode === 'project-dependencies') {
    // Either the project declares no Electron at all, or the target is a mobile
    // artifact, which never runs Electron whatever the repository declares.
    const electronCannotApply = evidence.projectDeclaredElectron === false
      || MOBILE_TARGET_KINDS.includes(String(evidence.targetKind || '').toLowerCase());
    return evidence.electronRequired === false
      && electronCannotApply
      && Array.isArray(evidence.modules)
      && evidence.modules.length === 0;
  }
  if (evidence.scriptsDisabled !== true) return false;
  const modules = Array.isArray(evidence.modules) ? evidence.modules : [];
  // Only the native modules this project actually declares are demanded. The
  // three-module default stands for evidence written before plans existed.
  const required = Array.isArray(evidence.requiredNativeModules)
    ? evidence.requiredNativeModules
    : REQUIRED_NATIVE_MODULES;
  return required.every(name => modules.some(module => (
    module.moduleName === name
      && module.verificationOutcome === 'passed'
      && module.resolvedPathInsideWorktree === true
  )));
}

/**
 * Install exactly the dependencies a project declares, with no Electron
 * hydration and no Orbit native-module contract. This is the preparation an
 * unrelated project's release uses: Android, iOS, web, or any target whose
 * project does not declare Electron.
 */
export async function prepareProjectDependencies({
  worktreePath,
  buildId,
  env,
  timeoutMs,
  runCommand,
  persistEvidence = () => {},
  plan = null,
} = {}) {
  if (!worktreePath || !buildId || typeof runCommand !== 'function') {
    throw new Error('Project dependency preparation requires a worktree, build id, and command runner.');
  }
  const resolvedPlan = plan || resolveReleaseDependencyPlan({ worktreePath });
  const installArgs = planDependencyInstallArgs(resolvedPlan);
  const evidence = {
    dependencyPreparationMode: 'project-dependencies',
    dependencyBootstrapCommand: fixedNpmCommand(installArgs, { env }),
    dependencyBootstrapStatus: 'running',
    scriptsDisabled: installArgs.includes('--ignore-scripts'),
    electronRequired: false,
    projectDeclaredElectron: resolvedPlan.electronDeclared === true,
    targetKind: resolvedPlan.targetKind || null,
    targetId: resolvedPlan.targetId || null,
    planReason: resolvedPlan.reason || null,
    requiredNativeModules: [],
    lockfileSha256: null,
    startedAt: isoNow(),
    finishedAt: null,
    platform: process.platform,
    architecture: process.arch,
    commands: [],
    installScripts: [],
    modules: [],
    failureReason: null,
  };
  const save = () => persistEvidence(structuredClone(evidence));
  const fail = (stage, packageName, detail) => {
    const message = describeDependencyFailure({
      plan: resolvedPlan,
      stage,
      packageName,
      sourceCommit: resolvedPlan.pinnedCommit || '',
      detail,
    });
    const error = new Error(message);
    error.dependencyFailure = { stage, packageName: packageName || null, mode: 'project-dependencies' };
    return error;
  };
  try {
    if (!existsSync(resolvedPlan.lockfilePath)) {
      throw fail('lockfile-check', 'package-lock.json', 'A detached release installs exactly the locked dependency set, so package-lock.json must be committed.');
    }
    evidence.lockfileSha256 = sha256File(resolvedPlan.lockfilePath);
    await save();
    await runStage({
      runCommand,
      evidence,
      name: 'dependency-install',
      command: fixedNpmCommand(installArgs, { env }),
      cwd: worktreePath,
      env,
      timeoutMs,
    });
    await save();
    const { manifest, error: manifestError } = readProjectManifest(worktreePath);
    if (manifestError) throw fail('manifest-read', 'package.json', manifestError);
    const missing = [...requiredDependencyNames(manifest)]
      .filter(name => !existsSync(join(worktreePath, 'node_modules', ...name.split('/'))));
    if (missing.length) {
      throw fail('declared-dependency-check', missing[0], `${missing.length} declared package(s) are absent after the install: ${missing.slice(0, 8).join(', ')}.`);
    }
    evidence.dependencyBootstrapStatus = 'verified';
    evidence.finishedAt = isoNow();
    await save();
    return evidence;
  } catch (err) {
    evidence.dependencyBootstrapStatus = 'failed';
    evidence.finishedAt = isoNow();
    evidence.failureReason = err?.message || String(err);
    evidence.failedStage = err?.dependencyFailure?.stage
      || evidence.commands.find(entry => entry.exitStatus !== 0 && entry.exitStatus !== null)?.name
      || 'dependency-install';
    evidence.failedPackage = err?.dependencyFailure?.packageName || null;
    await save();
    const failure = new Error(evidence.failureReason);
    failure.dependencyBootstrapEvidence = evidence;
    failure.dependencyFailure = { stage: evidence.failedStage, packageName: evidence.failedPackage, mode: 'project-dependencies' };
    throw failure;
  }
}

export function sourceRebuildIsExplicitlyAllowed(allowSourceRebuild = false) {
  return allowSourceRebuild === true;
}

export function napiPrebuildInstallCommand() {
  return {
    executable: 'node',
    args: ['../prebuild-install/bin.js', '--force'],
  };
}

export async function bootstrapNativeDependencies({
  worktreePath,
  projectRoot,
  buildId,
  env,
  timeoutMs,
  runCommand,
  persistEvidence = () => {},
  allowSourceRebuild = false,
  plan = null,
} = {}) {
  if (!worktreePath || !buildId || typeof runCommand !== 'function') throw new Error('Native dependency bootstrap requires a worktree, build id, and command runner.');
  const resolvedPlan = plan || resolveReleaseDependencyPlan({ worktreePath });
  // Electron hydration and Orbit's native-module contract are only ever run for
  // a project that genuinely declares Electron on a target that builds a desktop
  // artifact. Anything else prepares its own declared dependencies instead.
  if (resolvedPlan.requiresElectron !== true) {
    throw new Error(describeDependencyFailure({
      plan: resolvedPlan,
      stage: 'dependency-plan',
      detail: `Electron setup was requested for a target that does not need it. ${resolvedPlan.reason} Use project dependency preparation instead.`,
    }));
  }
  const requiredModules = new Set(resolvedPlan.requiredNativeModules);
  const evidence = {
    dependencyPreparationMode: 'orbit-native-bootstrap',
    dependencyBootstrapCommand: fixedNpmCommand(['ci', '--ignore-scripts'], { env }),
    dependencyBootstrapStatus: 'running',
    scriptsDisabled: true,
    electronRequired: true,
    projectDeclaredElectron: true,
    targetKind: resolvedPlan.targetKind || null,
    targetId: resolvedPlan.targetId || null,
    planReason: resolvedPlan.reason || null,
    requiredNativeModules: [...requiredModules],
    lockfileSha256: null,
    startedAt: isoNow(),
    finishedAt: null,
    worktreeElectronPath: null,
    worktreeElectronVersion: null,
    worktreeNodeVersion: null,
    worktreeObservedNodeModuleVersion: null,
    npmRuntimeMismatch: null,
    platform: null,
    architecture: null,
    commands: [],
    installScripts: [],
    modules: [],
    failureReason: null,
  };
  const save = () => persistEvidence(structuredClone(evidence));
  const commandEnv = { ...env, npm_config_ignore_scripts: 'true' };

  try {
    const lockfile = join(worktreePath, 'package-lock.json');
    if (!existsSync(lockfile)) throw new Error('The isolated self-build requires package-lock.json so it can run exactly npm ci --ignore-scripts.');
    evidence.lockfileSha256 = sha256File(lockfile);
    await save();
    await runStage({ runCommand, evidence, name: 'dependency-install', command: fixedNpmCommand(['ci', '--ignore-scripts'], { env }), cwd: worktreePath, env: commandEnv, timeoutMs });
    await save();

    await runStage({ runCommand, evidence, name: 'electron-install', command: { executable: 'node', args: ['node_modules/electron/install.js'] }, cwd: worktreePath, env: commandEnv, timeoutMs });
    const electronPath = resolveWorktreeElectron(worktreePath);
    const runtime = await inspectElectron({ worktreePath, electronPath, runCommand, evidence, env: commandEnv, timeoutMs });
    evidence.worktreeElectronPath = electronPath;
    evidence.worktreeElectronVersion = runtime.electronVersion;
    evidence.worktreeNodeVersion = runtime.nodeVersion;
    evidence.worktreeObservedNodeModuleVersion = runtime.observedNodeModuleVersion;
    evidence.platform = runtime.platform;
    evidence.architecture = runtime.architecture;
    const isolatedCheckout = checkoutIdentity(worktreePath);
    await save();

    const declaredInstallScripts = new Set(resolvedPlan.installScriptPackages);
    for (const installer of INSTALL_SCRIPT_PACKAGES) {
      if (!declaredInstallScripts.has(installer.name)) {
        evidence.installScripts.push({ package: installer.name, status: 'skipped-not-declared', command: null });
        continue;
      }
      const packageDir = join(worktreePath, installer.subdir);
      if (!existsSync(packageDir)) throw new Error(`${installer.name} is missing after npm ci --ignore-scripts.`);
      await runStage({ runCommand, evidence, name: `${installer.name}-install`, command: installer.command, cwd: packageDir, env: commandEnv, timeoutMs });
      evidence.installScripts.push({ package: installer.name, status: 'passed', command: installer.command });
      await save();
    }
    evidence.installScripts.push(runtime.platform === 'darwin'
      ? { package: 'fsevents', status: existsSync(join(worktreePath, 'node_modules', 'fsevents')) ? 'passed' : 'failed', command: null }
      : { package: 'fsevents', status: 'skipped-non-applicable', command: null });
    if (runtime.platform === 'darwin' && evidence.installScripts.at(-1).status !== 'passed') throw new Error('The Darwin-only optional fsevents package is missing.');
    await save();

    if (requiredModules.has('better-sqlite3')) {
      const better = nativeModuleEvidence('better-sqlite3', assertLockedVersionMatches(worktreePath, 'better-sqlite3'), runtime);
      evidence.modules.push(better);
      better.sourceKind = 'electron-prebuild';
      better.sourceCheckoutIdentity = isolatedCheckout.identity;
      better.sourceWorktreeDirty = isolatedCheckout.dirty;
      better.commandStartedAt = isoNow();
      assertHydrationDestinationAbsent(worktreePath, 'better-sqlite3', 'build/Release/better_sqlite3.node');
      await runStage({ runCommand, evidence, name: 'better-sqlite3-hydration', command: { executable: 'node', args: ['scripts/fix-better-sqlite3.cjs'] }, cwd: worktreePath, env: commandEnv, timeoutMs });
      better.commandFinishedAt = isoNow();
      better.artifacts = singleArtifact(worktreePath, 'better-sqlite3', 'build/Release/better_sqlite3.node');
      await save();
    }

    if (requiredModules.has('keytar')) {
      const keytar = nativeModuleEvidence('keytar', assertLockedVersionMatches(worktreePath, 'keytar'), runtime);
      evidence.modules.push(keytar);
      keytar.sourceKind = 'electron-prebuild';
      keytar.sourceCheckoutIdentity = isolatedCheckout.identity;
      keytar.sourceWorktreeDirty = isolatedCheckout.dirty;
      keytar.commandStartedAt = isoNow();
      assertHydrationDestinationAbsent(worktreePath, 'keytar', 'build/Release/keytar.node');
      const keytarCommand = napiPrebuildInstallCommand();
      await runStage({ runCommand, evidence, name: 'keytar-hydration', command: keytarCommand, cwd: join(worktreePath, 'node_modules', 'keytar'), env: commandEnv, timeoutMs });
      keytar.commandFinishedAt = isoNow();
      keytar.artifacts = singleArtifact(worktreePath, 'keytar', 'build/Release/keytar.node');
      await save();
    }

    if (requiredModules.has('node-pty')) {
      const ptyVersion = assertLockedVersionMatches(worktreePath, 'node-pty');
      const nodePty = nativeModuleEvidence('node-pty', ptyVersion, runtime);
      evidence.modules.push(nodePty);
      const manifest = getNodePtyManifest(runtime.platform);
      const upstreamDir = join(worktreePath, 'node_modules', 'node-pty', 'prebuilds', `${runtime.platform}-${runtime.architecture}`);
      nodePty.commandStartedAt = isoNow();
      let selected = false;
      try {
        nodePty.spawnHelperModeRepaired = ensureSpawnHelperExecutable(upstreamDir, runtime.platform)?.changed === true;
        nodePty.artifacts = inspectArtifactSet(upstreamDir, manifest);
        const upstreamVerify = await runVerifier({
          worktreePath, electronPath, runCommand, evidence, env: commandEnv, timeoutMs,
          mode: 'node-pty', expectedNativeRoot: upstreamDir,
        });
        applyVerification(nodePty, upstreamVerify.modules?.find(module => module.moduleName === 'node-pty') || upstreamVerify);
        nodePty.sourceKind = 'upstream-prebuild';
        nodePty.sourceCheckoutIdentity = isolatedCheckout.identity;
        nodePty.sourceWorktreeDirty = isolatedCheckout.dirty;
        selected = true;
      } catch (upstreamError) {
        nodePty.failureReason = `Upstream prebuild rejected: ${upstreamError?.message || upstreamError}`;
      }

      if (!selected) {
        try {
          const copied = await tryVerifiedNodePtyCopy({ projectRoot, worktreePath, buildId, runtime, version: ptyVersion, electronPath, runCommand, evidence, env: commandEnv, timeoutMs });
          if (copied) {
            nodePty.artifacts = copied.artifacts;
            nodePty.sourceKind = 'verified-copy';
            nodePty.sourceCheckoutIdentity = copied.sourceCheckoutIdentity;
            nodePty.sourceWorktreeDirty = copied.sourceWorktreeDirty;
            nodePty.spawnHelperModeRepaired = copied.spawnHelperModeRepaired;
            const copiedDir = join(worktreePath, 'node_modules', 'node-pty', 'prebuilds', `${runtime.platform}-${runtime.architecture}`);
            const copyVerify = await runVerifier({
              worktreePath, electronPath, runCommand, evidence, env: commandEnv, timeoutMs,
              mode: 'node-pty', expectedNativeRoot: copiedDir,
            });
            applyVerification(nodePty, copyVerify.modules?.find(module => module.moduleName === 'node-pty') || copyVerify);
            selected = true;
          }
        } catch (copyError) {
          nodePty.failureReason = `${nodePty.failureReason || ''} Verified copy rejected: ${copyError?.message || copyError}`.trim();
        }
      }

      if (!selected) {
        if (!sourceRebuildIsExplicitlyAllowed(allowSourceRebuild)) {
          const rebuildCommand = fixedNpmCommand(['run', 'rebuild:pty'], {
            env,
            expectedNodeVersion: evidence.worktreeNodeVersion,
          });
          evidence.npmRuntimeMismatch = rebuildCommand.npmRuntimeMismatch || null;
          evidence.commands.push({
            name: 'node-pty-source-rebuild-required',
            command: rebuildCommand,
            cwd: worktreePath,
            startedAt: null,
            finishedAt: null,
            exitStatus: null,
            status: 'user-action-required',
            output: 'Source compilation is not started automatically by the isolated self-build.',
          });
          nodePty.failureReason = nodePtyFailureMessage(ptyVersion, runtime, nodePty.failureReason);
          throw new Error(nodePty.failureReason);
        }
        try {
          const rebuildCommand = fixedNpmCommand(['run', 'rebuild:pty'], {
            env,
            expectedNodeVersion: evidence.worktreeNodeVersion,
          });
          evidence.npmRuntimeMismatch = rebuildCommand.npmRuntimeMismatch || null;
          await runStage({ runCommand, evidence, name: 'node-pty-explicit-source-rebuild', command: rebuildCommand, cwd: worktreePath, env: commandEnv, timeoutMs });
          await runStage({
            runCommand,
            evidence,
            name: 'node-pty-explicit-postinstall',
            command: { executable: 'node', args: ['node_modules/node-pty/scripts/post-install.js'] },
            cwd: worktreePath,
            env: commandEnv,
            timeoutMs,
          });
          nodePty.sourceKind = 'source-rebuild';
          nodePty.sourceCheckoutIdentity = isolatedCheckout.identity;
          nodePty.sourceWorktreeDirty = isolatedCheckout.dirty;
          const rebuiltDir = runtime.platform === 'win32'
            ? join(worktreePath, 'node_modules', 'node-pty', 'build', 'Release')
            : upstreamDir;
          nodePty.artifacts = inspectArtifactSet(rebuiltDir, manifest);
          const rebuiltVerify = await runVerifier({
            worktreePath, electronPath, runCommand, evidence, env: commandEnv, timeoutMs,
            mode: 'node-pty', expectedNativeRoot: rebuiltDir,
          });
          applyVerification(nodePty, rebuiltVerify.modules?.find(module => module.moduleName === 'node-pty') || rebuiltVerify);
          selected = true;
        } catch (rebuildError) {
          nodePty.failureReason = nodePtyFailureMessage(ptyVersion, runtime, rebuildError?.message || rebuildError);
          throw new Error(nodePty.failureReason);
        }
      }
      nodePty.commandFinishedAt = isoNow();
      await save();
    }

    const finalVerification = await runVerifier({ worktreePath, electronPath, runCommand, evidence, env: commandEnv, timeoutMs, mode: 'all' });
    for (const moduleEvidence of evidence.modules) {
      const result = finalVerification.modules?.find(module => module.moduleName === moduleEvidence.moduleName);
      if (!result) throw new Error(`Final verifier omitted ${moduleEvidence.moduleName}.`);
      applyVerification(moduleEvidence, result);
    }
    evidence.dependencyBootstrapStatus = dependencyBootstrapIsVerified({ ...evidence, dependencyBootstrapStatus: 'verified' }) ? 'verified' : 'failed';
    evidence.finishedAt = isoNow();
    if (evidence.dependencyBootstrapStatus !== 'verified') throw new Error('One or more required native dependencies did not pass worktree-contained verification.');
    await save();
    return evidence;
  } catch (err) {
    evidence.dependencyBootstrapStatus = 'failed';
    evidence.finishedAt = isoNow();
    evidence.failureReason = err?.message || String(err);
    for (const module of evidence.modules) {
      if (module.verificationOutcome === 'pending') {
        module.verificationOutcome = 'failed';
        module.failureReason = module.failureReason || evidence.failureReason;
      }
    }
    await save();
    const failure = new Error(evidence.failureReason);
    failure.dependencyBootstrapEvidence = evidence;
    throw failure;
  }
}

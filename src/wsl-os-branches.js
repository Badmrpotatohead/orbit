import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statfsSync,
} from 'node:fs';
import { posix } from 'node:path';

export const WSL_NATIVE_NPM_SETUP_ERROR =
  'Node.js and npm must be installed inside the selected WSL distro before Orbit can install sandbox dependencies.';
export const WSL_EDITOR_CONTROLLER_REQUIRED = 'wsl_editor_controller_required';

const WINDOWS_SUFFIX = /\.(?:exe|cmd|bat|com|ps1)$/i;
const WINDOWS_PATH = /^(?:[a-z]:[\\/]|\\\\|\/\/|\/mnt\/[a-z](?:\/|$))/i;
const NATIVE_FILESYSTEM_TYPES = new Set([
  0xef53, // ext2/ext3/ext4
  0x9123683e, // btrfs
  0x58465342, // xfs
  0x01021994, // tmpfs
  0x794c7630, // overlayfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
]);

export class WslNativeToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WslNativeToolError';
    this.code = code;
  }
}

function dependencies(overrides = {}) {
  return {
    exists: existsSync,
    lstat: lstatSync,
    readFile: readFileSync,
    realpath: realpathSync.native,
    statfs: statfsSync,
    ...overrides,
  };
}

function reject(code, message) {
  throw new WslNativeToolError(code, message);
}

function filesystemType(path, deps) {
  const value = deps.statfs(path)?.type;
  return typeof value === 'bigint' ? Number(value) : Number(value);
}

export function assertWslNativePath(inputPath, options = {}) {
  const deps = dependencies(options.deps);
  const label = options.label || 'executable';
  const value = String(inputPath || '').trim();
  if (!value || !posix.isAbsolute(value) || value.includes('\\') || WINDOWS_PATH.test(value) || WINDOWS_SUFFIX.test(value)) {
    reject('wsl_native_path_rejected', `${label} must be an absolute native Linux path.`);
  }
  let canonical;
  try {
    canonical = deps.realpath(value);
  } catch {
    reject('wsl_native_path_rejected', `${label} does not resolve to a native Linux file.`);
  }
  if (!posix.isAbsolute(canonical) || canonical.includes('\\') || WINDOWS_PATH.test(canonical) || WINDOWS_SUFFIX.test(canonical)) {
    reject('wsl_native_path_rejected', `${label} resolves outside native Linux storage.`);
  }
  const type = filesystemType(canonical, deps);
  if (!NATIVE_FILESYSTEM_TYPES.has(type)) {
    reject('wsl_native_filesystem_rejected', `${label} is not stored on an approved native Linux filesystem.`);
  }
  return canonical;
}

function safeNativePathEntries(env, deps) {
  const entries = String(env.PATH || '').split(':').map(value => value.trim()).filter(Boolean);
  const safe = [];
  for (const entry of entries) {
    if (!posix.isAbsolute(entry) || entry.includes('\\') || WINDOWS_PATH.test(entry)) continue;
    try {
      const canonical = assertWslNativePath(entry, { deps, label: 'PATH entry' });
      if (deps.lstat(canonical).isDirectory()) safe.push(canonical);
    } catch {
      // Unsafe inherited WSL-interop entries are removed from the child PATH.
    }
  }
  return [...new Set(safe)];
}

function inspectInterpreterChain(executable, pathEntries, deps, visited = new Set()) {
  if (visited.has(executable)) reject('wsl_native_interpreter_rejected', 'Executable interpreter chain contains a cycle.');
  visited.add(executable);
  const raw = deps.readFile(executable);
  const prefix = raw.subarray?.(0, 4096) ?? String(raw).slice(0, 4096);
  const text = Buffer.isBuffer(prefix) ? prefix.toString('utf8') : String(prefix);
  if (!text.startsWith('#!')) return;
  const firstLine = text.split(/\r?\n/, 1)[0];
  if (firstLine.length > 512 || /\r/.test(firstLine)) {
    reject('wsl_native_interpreter_rejected', 'Executable has an ambiguous interpreter declaration.');
  }
  const fields = firstLine.slice(2).trim().split(/[ \t]+/).filter(Boolean);
  if (!fields.length) reject('wsl_native_interpreter_rejected', 'Executable has no interpreter.');
  const interpreter = assertWslNativePath(fields[0], { deps, label: 'interpreter' });
  if (interpreter === '/usr/bin/env' || interpreter === '/bin/env') {
    if (fields.length !== 2 || /[=/]/.test(fields[1]) || WINDOWS_SUFFIX.test(fields[1])) {
      reject('wsl_native_interpreter_rejected', 'Executable uses an unsupported env interpreter chain.');
    }
    const resolved = resolveFromEntries(fields[1], pathEntries, deps, true);
    inspectInterpreterChain(resolved, pathEntries, deps, visited);
    return;
  }
  if (fields.length !== 1) {
    reject('wsl_native_interpreter_rejected', 'Executable interpreter arguments are not allowed.');
  }
  inspectInterpreterChain(interpreter, pathEntries, deps, visited);
}

function resolveFromEntries(command, pathEntries, deps, interpreter = false) {
  const candidates = posix.isAbsolute(command)
    ? [command]
    : pathEntries.map(entry => posix.join(entry, command));
  for (const candidate of candidates) {
    if (!deps.exists(candidate)) continue;
    const canonical = assertWslNativePath(candidate, { deps, label: interpreter ? 'interpreter' : command });
    const stat = deps.lstat(canonical);
    if (!stat.isFile() || (stat.mode & fsConstants.X_OK) === 0) continue;
    return canonical;
  }
  reject(
    command === 'npm' ? 'wsl_native_npm_required' : 'wsl_native_executable_missing',
    command === 'npm' ? WSL_NATIVE_NPM_SETUP_ERROR : `Native Linux executable '${command}' was not found.`,
  );
}

export function resolveWslNativeExecutable(command, { env = process.env, deps: overrides } = {}) {
  const deps = dependencies(overrides);
  const name = String(command || '').trim();
  if (!name || name.includes('\\') || WINDOWS_PATH.test(name) || WINDOWS_SUFFIX.test(name)) {
    reject('wsl_native_executable_rejected', 'Windows executables are not allowed in WSL-node mode.');
  }
  const pathEntries = safeNativePathEntries(env, deps);

  // If an unsafe inherited entry contains the requested command, surface the
  // attempted interop selection rather than silently treating it as native.
  for (const entry of String(env.PATH || '').split(':').map(value => value.trim()).filter(Boolean)) {
    const unsafe = !posix.isAbsolute(entry) || entry.includes('\\') || WINDOWS_PATH.test(entry);
    const leaked = [name, `${name}.cmd`, `${name}.exe`, `${name}.bat`]
      .some(candidate => deps.exists(posix.join(entry.replace(/\\/g, '/'), candidate)));
    if (unsafe && leaked) {
      reject('wsl_native_executable_rejected', `Refusing Windows-interoperability ${name} from PATH.`);
    }
  }

  const executable = resolveFromEntries(name, pathEntries, deps);
  inspectInterpreterChain(executable, pathEntries, deps);
  return { executable, env: { ...env, PATH: pathEntries.join(':') } };
}

export function runWslNativeNpmInstall({
  cwd,
  env = process.env,
  spawn,
  onOutput = () => {},
  timeoutMs = 120_000,
  maxOutputBytes = 8 * 1024 * 1024,
  deps,
} = {}) {
  const resolved = resolveWslNativeExecutable('npm', { env, deps });
  const args = ['install', '--prefer-offline'];
  return new Promise((resolveRun, rejectRun) => {
    let child;
    let settled = false;
    let outputBytes = 0;
    let timer = null;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectRun(error);
      else resolveRun(result);
    };
    try {
      child = spawn(resolved.executable, args, {
        cwd,
        env: resolved.env,
        shell: false,
      });
    } catch (error) {
      rejectRun(error);
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      finish(new WslNativeToolError('wsl_npm_timeout', `Native WSL npm timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();
    const output = chunk => {
      const bytes = Buffer.byteLength(chunk);
      outputBytes += bytes;
      if (outputBytes > maxOutputBytes) {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        finish(new WslNativeToolError('wsl_npm_output_limit', 'Native WSL npm exceeded its output limit.'));
        return;
      }
      onOutput(chunk);
    };
    child.stdout?.on('data', output);
    child.stderr?.on('data', output);
    child.once('error', error => finish(error));
    child.once('exit', (code, signal) => {
      if (code === 0) finish(null, { code: 0, signal, executable: resolved.executable, args });
      else finish(new WslNativeToolError('wsl_npm_failed', `npm install failed with code ${code ?? 'unknown'}`));
    });
  });
}

export function buildWslEditorControllerResult({
  projectRoot,
  filePath,
  line = 1,
  column = 1,
  deps: overrides,
} = {}) {
  const deps = dependencies(overrides);
  const canonicalProject = assertWslNativePath(projectRoot, { deps, label: 'registered WSL project' });
  if (!deps.lstat(canonicalProject).isDirectory()) {
    reject('wsl_editor_path_rejected', 'Registered WSL project path must be a directory.');
  }
  let canonicalFile = null;
  if (filePath) {
    canonicalFile = assertWslNativePath(filePath, { deps, label: 'editor file' });
    const within = posix.relative(canonicalProject, canonicalFile);
    if (!within || within.startsWith('../') || posix.isAbsolute(within)) {
      reject('wsl_editor_path_rejected', 'Editor path must remain inside the registered WSL project.');
    }
  }
  const safeLine = Number.isSafeInteger(Number(line)) && Number(line) > 0 ? Number(line) : 1;
  const safeColumn = Number.isSafeInteger(Number(column)) && Number(column) > 0 ? Number(column) : 1;
  return {
    opened: false,
    controllerRequired: true,
    code: WSL_EDITOR_CONTROLLER_REQUIRED,
    projectPath: canonicalProject,
    filePath: canonicalFile,
    line: safeLine,
    column: safeColumn,
  };
}

export function resolveWslNodePtyArtifact(moduleEntry, { deps: overrides } = {}) {
  const deps = dependencies(overrides);
  const entry = assertWslNativePath(moduleEntry, { deps, label: 'node-pty module' });
  const packageRoot = posix.resolve(posix.dirname(entry), '..');
  const artifact = posix.join(packageRoot, 'build', 'Release', 'pty.node');
  const canonicalArtifact = assertWslNativePath(artifact, { deps, label: 'node-pty Linux artifact' });
  if (/conpty/i.test(canonicalArtifact)) {
    reject('wsl_node_pty_artifact_rejected', 'ConPTY cannot be selected in WSL-node mode.');
  }
  return { entry, artifact: canonicalArtifact };
}

export function resolveWslPosixShell({ env = process.env, deps } = {}) {
  for (const candidate of [env.SHELL, '/bin/bash', '/bin/sh']) {
    if (!candidate) continue;
    try {
      return resolveWslNativeExecutable(candidate, { env, deps }).executable;
    } catch { /* try the next fixed POSIX shell */ }
  }
  reject('wsl_native_shell_required', 'A native Linux POSIX shell is required in WSL-node mode.');
}

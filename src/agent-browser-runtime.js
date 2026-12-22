import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { orbitDir } from './paths.js';

import { toUnpackedPath } from './asar-unpacked.js';
import { createAgentHostRuntime, installedMacAutomationBrowsers } from './agent-host-runtime.js';
import { nodeRuntimePath } from './linked-worktree-git-boundary.js';
import { nativeHttpBrowserCapability, supportedNativeCapability } from './native-verification-contract.js';

export const AGENT_BROWSER_POLICY = 'managed-headless-v1';

// q13255 needed three ordinary verification scripts. Two is therefore a
// concurrency ceiling, not a lifetime allowance. Twelve total launches keeps
// the original runaway protection while fitting four sequential checks plus a
// single crash retry for each with headroom.
export const MAX_AGENT_BROWSER_CONCURRENT = 2;
export const MAX_AGENT_BROWSER_TOTAL_LAUNCHES = 12;
export const AGENT_BROWSER_SLOT_WAIT_MS = 2 * 60_000;
// Compatibility for callers/tests that used the old name as the profile count.
export const MAX_AGENT_BROWSER_LAUNCH_ATTEMPTS = MAX_AGENT_BROWSER_CONCURRENT;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const AGENT_BROWSER_PRELOAD_PATH = toUnpackedPath(join(MODULE_DIR, 'agent-browser-preload.cjs'));
export const AGENT_BROWSER_HELPER_PATH = toUnpackedPath(join(MODULE_DIR, '..', 'scripts', 'orbit-agent-browser.mjs'));
export const AGENT_HOST_HELPER_PATH = toUnpackedPath(join(MODULE_DIR, '..', 'scripts', 'orbit-agent-host.mjs'));

export function cleanupAgentBrowserScope(scopeDir, reason = 'run-end', { kill = process.kill } = {}) {
  const attemptsDir = join(scopeDir, 'attempts');
  try {
    for (const name of readdirSync(attemptsDir)) {
      if (!/^slot-\d+\.claim$/.test(name)) continue;
      try {
        const claim = JSON.parse(readFileSync(join(attemptsDir, name), 'utf8'));
        const pid = Number(claim?.browserPid);
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) kill(pid, 'SIGTERM');
      } catch { /* stale or already-exited browser; scope removal still follows */ }
    }
  } catch { /* no initialized attempt directory */ }
  try {
    rmSync(scopeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return { cleaned: true, reason, scopeDir };
  } catch (error) {
    return { cleaned: false, reason, scopeDir, error: String(error?.message || error) };
  }
}

function safeQueueRowId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('agent browser runtime requires a positive queue row id');
  return id;
}

function quoteNodeOptionPath(path) {
  // NODE_OPTIONS treats backslashes as escapes even on Windows. Forward slashes
  // retain the drive-qualified path while quoted spaces survive tokenization.
  const portable = String(path).replace(/\\/g, '/').replace(/"/g, '\\"');
  return `--require="${portable}"`;
}

export function appendNodePreloadOption(nodeOptions, preloadPath) {
  const current = String(nodeOptions || '').trim();
  const option = quoteNodeOptionPath(preloadPath);
  const portablePath = String(preloadPath).replace(/\\/g, '/');
  if (current.replace(/\\/g, '/').includes(portablePath)) return current;
  return [current, option].filter(Boolean).join(' ');
}

// #8070 — commands agents run through orbit_exec_shell / orbit_run_script
// start Node processes Orbit never sees, and those start more. A script that
// detaches itself (to outlive the 30 s exec timeout) has no console, so every
// child it spawns without windowsHide opens a visible console window; closing
// one only kills that child and the next opens (explainer-engine
// batch-tts.mjs, 2026-10-06). Preloading Orbit's Windows child-process policy
// through NODE_OPTIONS makes every Node descendant default to a hidden window,
// whatever the script passes.
export const MANAGED_CHILD_PROCESS_PRELOAD_PATH = toUnpackedPath(join(MODULE_DIR, 'managed-child-process.cjs'));

export function withHeadlessNodeDescendants(env = {}, {
  platform = process.platform,
  preloadPath = MANAGED_CHILD_PROCESS_PRELOAD_PATH,
} = {}) {
  if (platform !== 'win32') return env;
  return { ...env, NODE_OPTIONS: appendNodePreloadOption(env.NODE_OPTIONS, preloadPath) };
}

export function resolveAgentBrowserScope({ executionRoot, queueRowId } = {}) {
  if (!String(executionRoot || '').trim()) throw new Error('agent browser runtime requires an execution root');
  const root = resolve(String(executionRoot));
  if (!isAbsolute(root)) throw new Error('agent browser runtime requires an absolute execution root');
  const id = safeQueueRowId(queueRowId);
  const scopeDir = resolve(root, '.orbit', 'tmp', `q${id}-browser`);
  const relative = scopeDir.slice(root.length);
  if (!relative || !/^[\\/]/.test(relative) || relative.includes('..')) {
    throw new Error('agent browser scope escaped the execution root');
  }
  return {
    root,
    scopeDir,
    binDir: join(scopeDir, 'bin'),
    attemptsDir: join(scopeDir, 'attempts'),
    profilesDir: join(scopeDir, 'profiles'),
    eventFile: join(scopeDir, 'browser-events.jsonl'),
  };
}

export function browserAutomationMetadataFromEvent(event = {}) {
  const state = String(event.state || '').trim().toLowerCase();
  if (!state) return null;
  const attempt = Number(event.attempt);
  const maxAttempts = Number(event.maxAttempts);
  return {
    policy: AGENT_BROWSER_POLICY,
    state,
    attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : null,
    maxAttempts: Number.isSafeInteger(maxAttempts) && maxAttempts > 0
      ? maxAttempts
      : MAX_AGENT_BROWSER_LAUNCH_ATTEMPTS,
    message: String(event.message || '').trim().slice(0, 500) || null,
    executable: String(event.executable || '').trim().slice(0, 260) || null,
    profileDir: isAbsolute(String(event.profileDir || '')) ? String(event.profileDir) : null,
  };
}

/**
 * Create the entire browser sandbox before the coding agent starts. Individual
 * launchers only claim one of these already-absolute, already-created profiles;
 * they never choose a profile path themselves.
 */
export function prepareAgentBrowserRuntime({
  executionRoot,
  queueRowId,
  promptNumber = null,
  inheritedNodeOptions = process.env.NODE_OPTIONS,
  inheritedPath = process.env.PATH || process.env.Path || '',
  preloadPath = AGENT_BROWSER_PRELOAD_PATH,
  helperPath = AGENT_BROWSER_HELPER_PATH,
  hostHooks = {},
  nativeVerification = null,
  dependencyMode = null,
  nativeSocketRoot = orbitDir,
  nativeFirebaseAuthRoot = join(orbitDir, 'native-tools', 'firebase-auth'),
  platform = process.platform,
} = {}) {
  const paths = resolveAgentBrowserScope({ executionRoot, queueRowId });
  const dependencies = join(paths.root, 'node_modules');
  // 3ffe015c3 froze even private pool installs, blocking Prisma generation.
  // Reuse the provisioner's mode: only its physical private installs inherit
  // the worktree write grant. Canonical links/hardlink mirrors stay read-only.
  const privateDependencies = ['pool', 'install'].includes(dependencyMode)
    && existsSync(dependencies) && !lstatSync(dependencies).isSymbolicLink()
    && !existsSync(join(dependencies, '.orbit-hardlink-mirror'));
  if (nativeVerification && (platform !== 'darwin' || !supportedNativeCapability(nativeVerification))) {
    throw new Error('Unsupported scoped native verification capability');
  }
  // Full Chrome creates ProcessSingleton storage in macOS-wide temp even with
  // TMPDIR set to the run profile (observed q8401 fixture, 2026-10-30). The
  // installed headless shell passed with profile-only writes; do not widen the
  // native capability to the operator's temp or browser data.
  const nativeBrowsers = nativeHttpBrowserCapability(nativeVerification)
    ? installedMacAutomationBrowsers().filter(path => path.endsWith('/chrome-headless-shell')) : [];
  if (nativeHttpBrowserCapability(nativeVerification) && !nativeBrowsers.length) {
    throw new Error('Scoped HTTP/browser verification requires an installed automation headless shell');
  }
  if (!isAbsolute(preloadPath) || !isAbsolute(helperPath)) {
    throw new Error('agent browser preload and helper paths must be absolute');
  }
  if (!existsSync(preloadPath)) throw new Error(`agent browser preload is missing: ${preloadPath}`);
  if (!existsSync(helperPath)) throw new Error(`agent browser helper is missing: ${helperPath}`);

  const profileDirs = [];
  try {
    mkdirSync(paths.attemptsDir, { recursive: true });
    mkdirSync(paths.profilesDir, { recursive: true });
    mkdirSync(paths.binDir, { recursive: true });
    const blockedShellNames = ['chrome', 'chromium', 'msedge', 'google-chrome', 'chrome-headless-shell'];
    for (const name of blockedShellNames) {
      if (process.platform === 'win32') {
        writeFileSync(join(paths.binDir, `${name}.cmd`), [
          '@echo off',
          'echo Orbit blocked a direct browser command. Run the project visual command through ORBIT_AGENT_BROWSER_HELPER. 1>&2',
          'exit /b 73',
          '',
        ].join('\r\n'));
      } else {
        const shim = join(paths.binDir, name);
        writeFileSync(shim, '#!/bin/sh\necho "Orbit blocked a direct browser command. Use ORBIT_AGENT_BROWSER_HELPER." >&2\nexit 73\n');
        chmodSync(shim, 0o755);
      }
    }
    for (let attempt = 1; attempt <= MAX_AGENT_BROWSER_CONCURRENT; attempt += 1) {
      const profileDir = resolve(paths.profilesDir, `slot-${attempt}`);
      mkdirSync(profileDir, { recursive: true });
      profileDirs.push(profileDir);
    }
    writeFileSync(paths.eventFile, '', { flag: 'a' });
  } catch (error) {
    try { rmSync(paths.scopeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch (cleanupError) {
      error.message = `${error.message}; partial browser scope cleanup failed: ${cleanupError?.message || cleanupError}`;
    }
    throw error;
  }

  let observer = null;
  let consumedLines = 0;
  const drainEvents = (onEvent) => {
    let lines = [];
    try { lines = readFileSync(paths.eventFile, 'utf8').split(/\r?\n/).filter(Boolean); }
    catch { return; }
    for (const line of lines.slice(consumedLines)) {
      try {
        const normalized = browserAutomationMetadataFromEvent(JSON.parse(line));
        if (normalized) onEvent(normalized);
      } catch { /* a partial or foreign line never breaks the run */ }
    }
    consumedLines = lines.length;
  };

  const hostNode = platform === 'darwin' ? nodeRuntimePath() : null;
  // Replace direct sandbox-inherited initdb with a fixed operation in the
  // EXISTING run host. Its child/socket/PTY lifetime remains the sole owner.
  const nativePrivateDir = nativeVerification ? join(paths.scopeDir, 'native-private') : null;
  const nativeProgram = toUnpackedPath(join(MODULE_DIR, '..', 'scripts', 'run-native-postgres.py'));
  let nativeDescriptor = null;
  let socketDir = null;
  if (nativePrivateDir) {
    try {
    mkdirSync(nativePrivateDir, { mode: 0o700 });
    if (!existsSync(nativeProgram)) throw new Error('Native PostgreSQL provider program is missing');
    const source = readFileSync(nativeProgram);
    const pinnedProgram = join(nativePrivateDir, 'provider.py');
    writeFileSync(pinnedProgram, source, { mode: 0o500, flag: 'wx' });
    // IPC handles use the existing application runtime directory; cluster data
    // and code remain in the external run scope. Darwin sun_path is bounded:
    // #8388a's 188-byte scratch socket name failed with EADDRINUSE. Refuse an
    // oversized runtime root instead of silently truncating or widening scope.
    mkdirSync(nativeSocketRoot, { recursive: true, mode: 0o700 });
    // Network Unix-socket rules match the pathname, not just the inode.
    // The hook's /var/folders root aliases /private/var/folders; libpq/provider
    // realpath resolution must receive the exact same path as Codex's rule.
    socketDir = realpathSync(mkdtempSync(join(realpathSync(nativeSocketRoot), 'n-')));
    const socketPaths = [join(socketDir, 'host.sock'), join(socketDir, '.s.PGSQL.5432')];
    const authArgs = [];
    let firebaseAuthRuntimeSha256 = null;
    if (nativeVerification.kind === 'postgres16-firebase-auth' || nativeHttpBrowserCapability(nativeVerification)) {
      // Optional operator-installed tool, outside every agent-writable path.
      // Queue metadata cannot choose an executable or runtime location.
      const packageRoot = realpathSync(join(nativeFirebaseAuthRoot, 'node_modules', 'firebase-tools'));
      if (packageRoot === paths.root || packageRoot.startsWith(`${paths.root}${sep}`)) throw new Error('Native Auth runtime must be outside the agent-writable checkout');
      const metadata = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
      const firebase = join(packageRoot, 'lib', 'bin', 'firebase.js');
      if (metadata.name !== 'firebase-tools' || metadata.version !== '15.34.2' || !existsSync(firebase)) throw new Error('Native Auth requires the operator-installed official Firebase emulator 15.34.2');
      firebaseAuthRuntimeSha256 = createHash('sha256').update(readFileSync(firebase)).digest('hex');
      authArgs.push(hostNode, firebase);
      socketPaths.push(join(socketDir, 'auth.sock'));
    }
    const httpSocket = nativeHttpBrowserCapability(nativeVerification) ? join(socketDir, 'http.sock') : null;
    if (httpSocket) socketPaths.push(httpSocket);
    if (socketPaths.some(path => Buffer.byteLength(path) >= 104)) throw new Error('Native IPC runtime path exceeds Darwin sun_path');
    nativeDescriptor = { ...nativeVerification, privateDir: nativePrivateDir, socketDir, socketPaths,
      ...(httpSocket ? { httpSocket } : {}),
      providerSha256: createHash('sha256').update(source).digest('hex'),
      ...(firebaseAuthRuntimeSha256 ? { firebaseAuthRuntimeSha256 } : {}) };
    hostHooks = { ...hostHooks, postgres: {
      command: '/opt/homebrew/bin/python3',
      args: [pinnedProgram, nativePrivateDir, String(queueRowId), '/opt/homebrew/opt/postgresql@16/bin', socketDir, ...authArgs],
      interactive: true, exclusive: true,
    } };
    } catch (error) {
      if (socketDir) cleanupAgentBrowserScope(socketDir, 'native-setup-failed');
      cleanupAgentBrowserScope(paths.scopeDir, 'native-setup-failed');
      throw error;
    }
  }
  if (hostNode && !existsSync(AGENT_HOST_HELPER_PATH)) throw new Error(`agent host helper is missing: ${AGENT_HOST_HELPER_PATH}`);
  if (platform === 'darwin' && !nativeVerification) {
    // q1609's tsx hook used a 139-byte pipe under the external checkout's
    // TMPDIR, exceeding Darwin sun_path. Reuse the short IPC directory and
    // its existing run/broker cleanup owner; browser profiles stay external.
    try {
      mkdirSync(nativeSocketRoot, { recursive: true, mode: 0o700 });
      socketDir = realpathSync(mkdtempSync(join(realpathSync(nativeSocketRoot), 'n-')));
    } catch (error) {
      cleanupAgentBrowserScope(paths.scopeDir, 'temp-setup-failed');
      throw error;
    }
  }
  const host = platform === 'darwin' ? createAgentHostRuntime({
    executionRoot: paths.root, profileDirs, maxAttempts: MAX_AGENT_BROWSER_CONCURRENT, hooks: hostHooks,
    ...(nativeVerification ? { browsers: nativeBrowsers } : {}),
    ...(nativeDescriptor?.httpSocket ? { http: { socketPath: nativeDescriptor.httpSocket } } : {}),
    ...(nativeVerification ? { socketPath: nativeDescriptor.socketPaths[0] } : {}),
  }) : null;
  const runtimeEnv = {
      ...(host ? { ORBIT_AGENT_HOST_HELPER: AGENT_HOST_HELPER_PATH, ORBIT_AGENT_HOST_NODE: hostNode, TMPDIR: nativeVerification ? paths.scopeDir : socketDir, ...host.env } : {}),
      ...(nativeVerification ? { ORBIT_NATIVE_POSTGRES: 'run-host-v1' } : {}),
      ...(nativeBrowsers.length ? { ORBIT_NATIVE_BROWSER_EXECUTABLE: nativeBrowsers[0] } : {}),
  };
  const ready = host ? host.ready.then(() => Object.assign(runtimeEnv, host.env)) : Promise.resolve();
  return {
    ...paths,
    profileDirs,
    nativePrivateDir,
    nativeDescriptor,
    readWriteDirs: socketDir && !nativeVerification ? [socketDir] : [],
    // The same runtime is injected into every queued runner. Its dependencies,
    // rather than a runner-name allowlist, determine the sandbox read grants.
    readOnlyDirs: [...new Set([dirname(preloadPath), dirname(helperPath),
      ...(nativeVerification && existsSync(dependencies) && !privateDependencies
        ? [realpathSync(dependencies)] : []),
      ...(host ? [dirname(AGENT_HOST_HELPER_PATH)] : [])])],
    env: {
      ...runtimeEnv,
      ORBIT_AGENT_BROWSER_POLICY: AGENT_BROWSER_POLICY,
      ORBIT_AGENT_BROWSER_SCOPE_DIR: paths.scopeDir,
      ORBIT_AGENT_BROWSER_ATTEMPTS_DIR: paths.attemptsDir,
      ORBIT_AGENT_BROWSER_PROFILES_DIR: paths.profilesDir,
      ORBIT_AGENT_BROWSER_EVENT_FILE: paths.eventFile,
      ORBIT_AGENT_BROWSER_MAX_ATTEMPTS: String(MAX_AGENT_BROWSER_CONCURRENT),
      ORBIT_AGENT_BROWSER_MAX_CONCURRENT: String(MAX_AGENT_BROWSER_CONCURRENT),
      ORBIT_AGENT_BROWSER_MAX_TOTAL_LAUNCHES: String(MAX_AGENT_BROWSER_TOTAL_LAUNCHES),
      ORBIT_AGENT_BROWSER_SLOT_WAIT_MS: String(AGENT_BROWSER_SLOT_WAIT_MS),
      ORBIT_AGENT_BROWSER_HELPER: helperPath,
      ORBIT_AGENT_BROWSER_QUEUE_ROW_ID: String(safeQueueRowId(queueRowId)),
      ORBIT_AGENT_BROWSER_PROMPT_NUMBER: String(promptNumber || ''),
      NODE_OPTIONS: appendNodePreloadOption(inheritedNodeOptions, preloadPath),
      PATH: [paths.binDir, String(inheritedPath || '')].filter(Boolean).join(process.platform === 'win32' ? ';' : ':'),
    },
    // Publish the bound ephemeral port before probe/task argv are built.
    async ready() { await ready; Object.assign(this.env, runtimeEnv); },
    async handoff() {
      if (!host) return null;
      await ready;
      const spec = host.launchSpec();
      await host.close();
      return { ...spec, scopeDir: paths.scopeDir, ...(socketDir ? { socketDir } : {}) };
    },
    async stop() { await host?.close(); },
    observe(onEvent) {
      if (typeof onEvent !== 'function' || observer) return;
      drainEvents(onEvent);
      observer = watch(paths.eventFile, { persistent: false }, () => drainEvents(onEvent));
      observer.on?.('error', () => {});
    },
    record(event) {
      appendFileSync(paths.eventFile, `${JSON.stringify(event)}\n`, 'utf8');
    },
    close(reason = 'run-end') {
      host?.close();
      try { observer?.close?.(); } catch { /* best effort */ }
      observer = null;
      if (socketDir) cleanupAgentBrowserScope(socketDir, reason);
      return cleanupAgentBrowserScope(paths.scopeDir, reason);
    },
  };
}

// Orbit's single Node child-process launch authority. Install in Orbit's main
// processes and Electron test preload; import the ES facade from application
// modules and worker threads. This never changes Unix launch options.
'use strict';

const builtin = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { promisify } = require('node:util');
const { resolveGitExecution, setGitEnvironmentReader } = require('./git-execution-contract.cjs');
const visibleContract = Symbol.for('orbit.child-process.visible-contract');

const VISIBLE_WINDOW_CONTRACTS = Object.freeze({
  browserController: 'browser-controller: operator-requested external browser',
  providerSignIn: 'server: operator-requested provider CLI sign-in terminal',
  wslAgentSignIn: 'electron-main: operator-requested WSL agent sign-in terminal',
  projectTerminal: 'electron-main: operator-requested project terminal through cmd start',
});

function visibleWindowOptions(options, contract) {
  if (!Object.values(VISIBLE_WINDOW_CONTRACTS).includes(contract)) {
    throw new TypeError('A reviewed UI launch contract is required for a visible child window');
  }
  return { ...(options || {}), [visibleContract]: contract };
}

function headlessWindowsOptions(options, platform = process.platform) {
  if (platform !== 'win32') return options;
  const supplied = options && typeof options === 'object' ? options : {};
  const { [visibleContract]: contract, ...plain } = supplied;
  // `cmd /c start` is a hidden launcher for a separate visible terminal. Keep
  // that existing outer-console contract while naming the visible UI boundary.
  const visibleChild = contract && Object.values(VISIBLE_WINDOW_CONTRACTS).includes(contract);
  return { ...plain, windowsHide: visibleChild && contract !== VISIBLE_WINDOW_CONTRACTS.projectTerminal ? false : true };
}

function withOptions(call, index) {
  if (process.platform !== 'win32') return call;
  const args = [...call];
  if (typeof args[index] === 'function') args.splice(index, 0, headlessWindowsOptions());
  else args[index] = headlessWindowsOptions(args[index]);
  return args;
}

const originals = Object.freeze({
  spawn: builtin.spawn,
  spawnSync: builtin.spawnSync,
  exec: builtin.exec,
  execSync: builtin.execSync,
  execFile: builtin.execFile,
  execFileSync: builtin.execFileSync,
  fork: builtin.fork,
});
setGitEnvironmentReader((...args) => execFileSync(...args));

let terminationGuard;
function prepare(call, index, shellCommand = false) {
  const args = withOptions(call, index);
  if (!shellCommand && /^(?:git|git\.exe)$/i.test(args[0])) {
    const options = typeof args[index] === 'object' && args[index] ? args[index] : {};
    const execution = resolveGitExecution(options.env);
    if (!execution.executable) throw Object.assign(new Error('Git executable is absent.'), { code: 'ENOENT' });
    args[0] = execution.executable;
    if (typeof args[index] === 'function') args.splice(index, 0, { ...options, env: execution.env });
    else args[index] = { ...options, env: execution.env };
  }
  if (shellCommand && /(?:^|[;&|])\s*git(?:\.exe)?(?:\s|$)/i.test(String(args[0]))) {
    const options = typeof args[index] === 'object' && args[index] ? args[index] : {};
    const execution = resolveGitExecution(options.env);
    if (!execution.executable) throw Object.assign(new Error('Git executable is absent.'), { code: 'ENOENT' });
    const quotedExecutable = process.platform === 'win32' ? `"${execution.executable}"`
      : `'${execution.executable.replace(/'/g, `'"'"'`)}'`;
    args[0] = String(args[0]).replace(/(^|[;&|])(\s*)git(?:\.exe)?(?=\s|$)/gi,
      (_match, separator, whitespace) => `${separator}${whitespace}${quotedExecutable}`);
    if (typeof args[index] === 'function') args.splice(index, 0, { ...options, env: execution.env });
    else args[index] = { ...options, env: execution.env };
  }
  if (!terminationGuard || process.env.ORBIT_TEST_PROCESS_GUARD !== '1') return args;
  terminationGuard.assertSafeLaunch(args[0], Array.isArray(args[1]) ? args[1] : [],
    { shell: shellCommand || Boolean(args[index]?.shell), cwd: args[index]?.cwd });
  if (typeof args[index] === 'function') args.splice(index, 0, terminationGuard.guardedOptions());
  else args[index] = terminationGuard.guardedOptions(args[index]);
  return args;
}

function guardedChild(child, options) {
  if (!terminationGuard || process.env.ORBIT_TEST_PROCESS_GUARD !== '1') return child;
  const kill = child.kill.bind(child);
  terminationGuard.registerChild(child, options);
  child.kill = (signal) => {
    // Node 20's Windows ProcessWrap converts handle signal 0 to SIGKILL.
    // Use process.kill's separate read-only binding for a liveness probe.
    if (signal === 0 || signal === '0') {
      try { process.kill(child.pid, 0); return true; }
      catch (error) { if (error.code === 'ESRCH') return false; throw error; }
    }
    if (child.pid && child.exitCode == null && child.signalCode == null) {
      terminationGuard.assertOwnedPid(child.pid, 'ChildProcess.kill');
    }
    return kill(signal);
  };
  return child;
}

function armTestProcessGuard(directory, { newRoot = false } = {}) {
  terminationGuard ||= require('./test-process-termination-guard.cjs');
  terminationGuard.install(originals.spawnSync, directory, newRoot);
}

function spawn(...args) {
  const index = Array.isArray(args[1]) ? 2 : 1;
  const prepared = prepare(args, index);
  return guardedChild(originals.spawn(...prepared), prepared[index]);
}
function spawnSync(...args) {
  return originals.spawnSync(...prepare(args, Array.isArray(args[1]) ? 2 : 1));
}
function exec(...args) {
  return guardedChild(originals.exec(...prepare(args, 1, true)));
}
function execSync(...args) {
  return originals.execSync(...prepare(args, 1, true));
}
function execFile(...args) {
  return guardedChild(originals.execFile(...prepare(args, Array.isArray(args[1]) ? 2 : 1)));
}
function execFileSync(...args) {
  return originals.execFileSync(...prepare(args, Array.isArray(args[1]) ? 2 : 1));
}
function fork(...args) {
  const index = Array.isArray(args[1]) ? 2 : 1;
  const prepared = prepare(args, index);
  return guardedChild(originals.fork(...prepared), prepared[index]);
}

// Native exec/execFile promisifiers return both streams. Preserve that custom
// contract while ensuring promisified launches still pass through this policy.
for (const launch of [exec, execFile]) {
  Object.defineProperty(launch, promisify.custom, { value: (...args) => new Promise((resolve, reject) => {
    launch(...args, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  }) });
}

function installManagedChildProcessPolicy() {
  if (process.env.ORBIT_TEST_PROCESS_GUARD === '1') armTestProcessGuard();
  // A later process-guard preload can revisit this installer. The browser
  // wrapper already delegates to this policy; replacing it would silently
  // remove headless/profile/host enforcement from every Playwright launch.
  if (builtin.spawn === spawn || builtin.spawn[Symbol.for('orbit.agent-browser-spawn')]) return;
  Object.assign(builtin, { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork });
  syncBuiltinESMExports();
}

module.exports = {
  VISIBLE_WINDOW_CONTRACTS, visibleWindowOptions, headlessWindowsOptions,
  installManagedChildProcessPolicy, spawn, spawnSync, exec, execSync,
  execFile, execFileSync, fork,
  armTestProcessGuard,
};

// Apply before sibling ES modules evaluate, including worker entrypoints.
if (/(?:^|[\\/])\.worktrees(?:[\\/]|$)/i.test(process.cwd())
    && process.env.ORBIT_TEST_PROCESS_GUARD !== '1') {
  // Git changes hook cwd to the repository parent of a nested project. Keep
  // the existing ownership proofs in its already assigned writable run scope,
  // rather than trying to create scratch in that read-only parent.
  armTestProcessGuard(process.env.ORBIT_AGENT_BROWSER_SCOPE_DIR
    || require('node:path').join(process.cwd(), '.orbit', 'tmp'));
}
installManagedChildProcessPolicy();

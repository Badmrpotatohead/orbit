#!/usr/bin/env node
'use strict';

const { execFileSync } = require('../src/managed-child-process.cjs');
const { existsSync, realpathSync, statSync } = require('node:fs');
const Module = require('node:module');
const { isAbsolute, join, relative, resolve } = require('node:path');

const MARKER = 'ORBIT_NATIVE_VERIFY=';

/**
 * macOS resolves /var through a symlink to /private/var, and Node hands back
 * realpaths for both process.cwd() and the filenames it loads native addons
 * from — while the bootstrap passes worktree-derived directories through argv
 * in whatever spelling it built them from (the tmpdir() /var form). resolve()
 * collapses '..' but not symlinks, so the two spellings of one directory
 * compare as different and a path that genuinely is inside the verified
 * artifact set gets rejected as outside it. Normalise everything that takes
 * part in a containment check through the same realpath.
 */
function real(target) {
  try { return realpathSync(resolve(target)); } catch { return resolve(target); }
}

const worktree = real(process.cwd());

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function resolveInside(moduleName) {
  const resolutionPath = require.resolve(moduleName, { paths: [worktree] });
  if (!inside(worktree, resolutionPath)) throw new Error(`${moduleName} resolved outside the isolated worktree: ${resolutionPath}`);
  return resolutionPath;
}

function moduleResult(moduleName) {
  return {
    moduleName,
    resolutionPath: null,
    resolvedPathInsideWorktree: false,
    loadChecks: [],
    functionalSmoke: null,
    verificationOutcome: 'failed',
    verifiedAt: new Date().toISOString(),
    failureReason: null,
  };
}

function directLoad(file, result) {
  const absolute = resolve(file);
  if (!inside(worktree, absolute)) throw new Error(`Native entry point escapes the worktree: ${absolute}`);
  if (!existsSync(absolute)) throw new Error(`Native entry point is missing: ${absolute}`);
  require(absolute);
  result.loadChecks.push({ path: absolute, loaded: true });
}

function verifyBetterSqlite() {
  const result = moduleResult('better-sqlite3');
  try {
    result.resolutionPath = resolveInside('better-sqlite3');
    result.resolvedPathInsideWorktree = true;
    const Database = require(result.resolutionPath);
    const db = new Database(':memory:');
    db.pragma('user_version');
    db.close();
    result.loadChecks.push({ path: result.resolutionPath, loaded: true });
    result.verificationOutcome = 'passed';
  } catch (err) { result.failureReason = err?.message || String(err); }
  return result;
}

function verifyKeytar() {
  const result = moduleResult('keytar');
  try {
    result.resolutionPath = resolveInside('keytar');
    result.resolvedPathInsideWorktree = true;
    require(result.resolutionPath);
    result.loadChecks.push({ path: result.resolutionPath, loaded: true });
    result.verificationOutcome = 'passed';
  } catch (err) { result.failureReason = err?.message || String(err); }
  return result;
}

function processExists(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForGone(pid) {
  const started = Date.now();
  while (processExists(pid) && Date.now() - started < 2000) {
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  return !processExists(pid);
}

async function terminateExactTerminal(term, alreadyExited = false) {
  const pid = Number(term?.pid || 0);
  if (alreadyExited && await waitForGone(pid)) return;
  try { term?.kill(); } catch {}
  if (pid && process.platform === 'win32') {
    try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'pipe', timeout: 3000 }); } catch {}
  } else if (pid && processExists(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  if (await waitForGone(pid)) return;
  if (pid && process.platform !== 'win32') {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  if (!(await waitForGone(pid))) throw new Error(`Could not prove terminal process ${pid} was cleaned up.`);
}

async function smokeNodePty(pty) {
  const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'exit 0'] : ['-c', 'exit 0'];
  const spawnOptions = { name: 'xterm', cols: 80, rows: 24, cwd: worktree, env: { ...process.env, NODE_PATH: '' } };
  if (process.platform === 'win32') {
    spawnOptions.useConpty = true;
    spawnOptions.useConptyDll = true;
  }
  let term = null;
  let settled = false;
  try {
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      term = pty.spawn(shell, args, spawnOptions);
      const timer = setTimeout(() => {
        if (!settled) rejectExit(new Error('node-pty functional smoke timed out after 5 seconds.'));
      }, 5000);
      term.onExit(({ exitCode: code }) => {
        settled = true;
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    if (exitCode !== 0) throw new Error(`node-pty functional smoke exited with code ${exitCode}.`);
    return { status: 'passed', shell, args, exitCode };
  } finally {
    await terminateExactTerminal(term);
  }
}

function parseArgs() {
  const args = process.argv.slice(2);
  const value = name => {
    const index = args.indexOf(name);
    return index === -1 ? null : args[index + 1];
  };
  return {
    mode: value('--mode') || 'all',
    artifactDir: value('--artifact-dir'),
    expectedNativeRoot: value('--expected-native-root'),
  };
}

async function verifyNodePty({ artifactDir = null, expectedNativeRoot = null } = {}) {
  const result = moduleResult('node-pty');
  try {
    const packageDir = join(worktree, 'node_modules', 'node-pty');
    const platformDir = artifactDir ? real(artifactDir) : join(packageDir, 'prebuilds', `${process.platform}-${process.arch}`);
    if (artifactDir && !inside(worktree, platformDir)) {
      // Known-good copy candidates may live in the primary checkout, but every
      // loaded file still has to be explicitly named and freshly tested under
      // this worktree's Electron before it can be copied.
      result.loadChecks.push({ path: platformDir, externalCopyCandidate: true });
    }
    const nativeEntries = process.platform === 'win32'
      ? ['pty.node', 'conpty.node', 'conpty_console_list.node']
      : ['pty.node'];
    if (process.platform === 'darwin') {
      const helper = join(platformDir, 'spawn-helper');
      if (!existsSync(helper)) {
        throw new Error(`macOS node-pty spawn-helper is missing from ${platformDir}.`);
      }
      // node-pty posix_spawnp's this file directly, so a present-but-non-executable
      // spawn-helper passes every load check and then surfaces only as the bare
      // "posix_spawnp failed" from the functional smoke — the failure that has to
      // be traced back to a permission bit by hand. Name it here instead.
      //
      // Only enforced for directories inside the worktree, because those are the
      // ones the build actually spawns from. An external copy candidate is exempt:
      // the bootstrap restores the bit on the copy it stages in the worktree, and
      // the verifier must not demand that the host checkout it reads be repaired
      // first.
      if (inside(worktree, platformDir) && (statSync(helper).mode & 0o111) === 0) {
        const mode = (statSync(helper).mode & 0o777).toString(8).padStart(3, '0');
        throw new Error(`macOS node-pty spawn-helper is not executable (mode ${mode}): ${helper}. node-pty spawns this file directly, so every pty spawn would fail as "posix_spawnp failed".`);
      }
    }
    if (artifactDir) {
      for (const entry of nativeEntries) {
        const absolute = resolve(platformDir, entry);
        if (!inside(platformDir, absolute)) throw new Error(`Native entry point escapes its artifact directory: ${absolute}`);
        if (!existsSync(absolute)) throw new Error(`Native entry point is missing: ${absolute}`);
        require(absolute);
        result.loadChecks.push({ path: absolute, loaded: true });
      }
      result.resolutionPath = platformDir;
      result.resolvedPathInsideWorktree = inside(worktree, platformDir);
      result.functionalSmoke = { status: 'not-run-unpromoted-artifact-set' };
    } else {
      result.resolutionPath = resolveInside('node-pty');
      result.resolvedPathInsideWorktree = true;
      const nativeLoads = [];
      const expectedRoot = expectedNativeRoot ? real(expectedNativeRoot) : null;
      const originalNativeLoader = Module._extensions['.node'];
      Module._extensions['.node'] = function orbitTrackedNativeLoad(module, filename) {
        nativeLoads.push(real(filename));
        return originalNativeLoader(module, filename);
      };
      try {
        const pty = require(result.resolutionPath);
        result.loadChecks.push({ path: result.resolutionPath, loaded: true, normalLoader: true });
        result.functionalSmoke = await smokeNodePty(pty);
      } finally {
        Module._extensions['.node'] = originalNativeLoader;
      }
      if (!nativeLoads.length) throw new Error('The normal node-pty loader did not expose a native entry point.');
      for (const nativePath of nativeLoads) {
        if (!inside(worktree, nativePath)) throw new Error(`The normal node-pty loader escaped the isolated worktree: ${nativePath}`);
        if (expectedRoot && !inside(expectedRoot, nativePath)) {
          throw new Error(`The normal node-pty loader selected ${nativePath}, outside the verified artifact set ${expectedNativeRoot}.`);
        }
        result.loadChecks.push({ path: nativePath, loaded: true, normalLoaderNativeEntry: true });
      }
      for (const entry of nativeEntries) {
        const absolute = resolve(platformDir, entry);
        if (!inside(platformDir, absolute)) throw new Error(`Native entry point escapes its artifact directory: ${absolute}`);
        if (!existsSync(absolute)) throw new Error(`Native entry point is missing: ${absolute}`);
        require(absolute);
        result.loadChecks.push({ path: absolute, loaded: true, directEntryPoint: true });
      }
    }
    result.verificationOutcome = 'passed';
  } catch (err) { result.failureReason = err?.message || String(err); }
  return result;
}

async function main() {
  const { mode, artifactDir, expectedNativeRoot } = parseArgs();
  const modules = [];
  if (mode === 'all') modules.push(verifyBetterSqlite(), verifyKeytar(), await verifyNodePty({ expectedNativeRoot }));
  else if (mode === 'node-pty') modules.push(await verifyNodePty({ expectedNativeRoot }));
  else if (mode === 'artifact-dir') modules.push(await verifyNodePty({ artifactDir }));
  else throw new Error(`Unknown verifier mode: ${mode}`);
  const failed = modules.find(module => module.verificationOutcome !== 'passed');
  const result = {
    verificationOutcome: failed ? 'failed' : 'passed',
    failureReason: failed?.failureReason || null,
    modules,
  };
  await new Promise(resolveWrite => process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`, resolveWrite));
  return failed ? 1 : 0;
}

main()
  .then(exitCode => process.exit(exitCode))
  .catch((err) => {
    process.stdout.write(
      `${MARKER}${JSON.stringify({ verificationOutcome: 'failed', failureReason: err?.message || String(err), modules: [] })}\n`,
      () => process.exit(1),
    );
  });

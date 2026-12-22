#!/usr/bin/env node
'use strict';

const { execFileSync } = require('../src/managed-child-process.cjs');
const { createHash } = require('node:crypto');
const { chmodSync, constants: fsConstants, accessSync, existsSync, readFileSync, readdirSync, statSync } = require('node:fs');
const { createRequire } = require('node:module');
const { isAbsolute, join, relative, resolve } = require('node:path');

const MARKER = 'ORBIT_WORKTREE_NATIVE_VERIFY=';
const worktree = resolve(process.cwd());
const requireFromWorktree = createRequire(join(worktree, 'package.json'));

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function declarations() {
  let parsed;
  try {
    parsed = JSON.parse(process.env.ORBIT_NATIVE_DECLARATIONS || '[]');
  } catch {
    throw new Error('ORBIT_NATIVE_DECLARATIONS is not valid JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('ORBIT_NATIVE_DECLARATIONS must be an array');
  return parsed.map((entry, index) => {
    const name = String(entry?.name || '').trim();
    const verifier = String(entry?.verifier || '').trim();
    if (!name || !verifier) throw new Error(`native declaration ${index} is incomplete`);
    return { name, verifier };
  });
}

function resolveInsideWorktree(moduleName) {
  const resolutionPath = requireFromWorktree.resolve(moduleName);
  if (!inside(worktree, resolutionPath)) {
    throw new Error(`${moduleName} resolved outside the isolated worktree: ${resolutionPath}`);
  }
  return resolutionPath;
}

function packageRoot(moduleName) {
  const direct = join(worktree, 'node_modules', ...moduleName.split('/'));
  if (!inside(worktree, direct) || !existsSync(join(direct, 'package.json'))) {
    throw new Error(`${moduleName} has no slot-local package root`);
  }
  return direct;
}

function collectNativeBinaries(moduleName) {
  const root = packageRoot(moduleName);
  const binaries = [];
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (!inside(root, full)) throw new Error(`${moduleName} native scan escaped its package root`);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.node')) {
        binaries.push({
          name: moduleName,
          path: relative(worktree, full).replace(/\\/g, '/'),
          sha256: createHash('sha256').update(readFileSync(full)).digest('hex'),
        });
      }
    }
  };
  visit(root);
  if (!binaries.length) throw new Error(`${moduleName} has no slot-local native binary`);
  return binaries.sort((a, b) => a.path.localeCompare(b.path));
}

function processExists(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForGone(pid) {
  const started = Date.now();
  while (processExists(pid) && Date.now() - started < 2_000) {
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  return !processExists(pid);
}

async function terminateTerminal(term) {
  const pid = Number(term?.pid || 0);
  try { term?.kill(); } catch {}
  if (pid && process.platform === 'win32' && processExists(pid)) {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'pipe',
        timeout: 3_000,
      });
    } catch {}
  } else if (pid && processExists(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  if (await waitForGone(pid)) return;
  if (pid && process.platform !== 'win32') {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  if (!(await waitForGone(pid))) throw new Error(`node-pty child ${pid} survived cleanup`);
}

// node-pty launches the requested shell through a helper executable
// (build/Release/spawn-helper on macOS) via posix_spawnp. When that helper is
// missing, non-executable, or the wrong architecture the native layer throws a
// bare `posix_spawnp failed.` that names neither the binary nor why. Resolve the
// helper up front so any failure can be reported with the path, mode, arch, and
// searched PATH — and self-heal the one benign, common cause: npm/git dropping
// the executable bit inside a freshly provisioned pool slot.
function nodePtyHelper() {
  if (process.platform === 'win32') return null;
  const root = packageRoot('node-pty');
  const helper = join(root, 'build', 'Release', 'spawn-helper');
  const info = { path: helper, exists: existsSync(helper), mode: null, executable: false, magic: null };
  if (!info.exists) return info;
  try { info.mode = (statSync(helper).mode & 0o777).toString(8); } catch {}
  try { accessSync(helper, fsConstants.X_OK); info.executable = true; } catch {}
  try {
    const head = readFileSync(helper).subarray(0, 4);
    info.magic = [...head].map(b => b.toString(16).padStart(2, '0')).join('');
  } catch {}
  return info;
}

function describeHelper(info) {
  if (!info) return '';
  const parts = [`helper=${info.path}`, `exists=${info.exists}`];
  if (info.mode != null) parts.push(`mode=${info.mode}`);
  parts.push(`executable=${info.executable}`);
  if (info.magic) parts.push(`mach-o-magic=0x${info.magic}`);
  parts.push(`PATH=${process.env.PATH || '(unset)'}`);
  return parts.join(' ');
}

async function verifyNodePty(resolutionPath) {
  const pty = requireFromWorktree(resolutionPath);
  const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'exit 0'] : ['-c', 'exit 0'];
  // Diagnostics only — the real pty.spawn below is authoritative (node-pty may
  // ship its helper from a prebuild dir we don't guess here, so we never fail
  // pre-emptively on "missing"). We DO self-heal the one benign, common cause:
  // an existing helper at the canonical path that simply lost its executable bit
  // in a freshly provisioned pool slot.
  const helper = nodePtyHelper();
  if (helper && helper.exists && !helper.executable) {
    try { chmodSync(helper.path, 0o755); helper.executable = true; helper.healed = true; } catch {}
  }
  let term = null;
  try {
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      term = pty.spawn(shell, args, {
        name: 'xterm',
        cols: 80,
        rows: 24,
        cwd: worktree,
        env: { ...process.env, NODE_PATH: '' },
        ...(process.platform === 'win32' ? { useConpty: true } : {}),
      });
      const timer = setTimeout(() => rejectExit(new Error('node-pty smoke timed out')), 5_000);
      term.onExit(({ exitCode: code }) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    if (exitCode !== 0) throw new Error(`node-pty smoke exited ${exitCode}`);
    return { shell, exitCode, ...(helper?.healed ? { helperExecBitHealed: true } : {}) };
  } catch (error) {
    const raw = error?.message || String(error);
    // The native layer's `posix_spawnp failed.` names nothing. Re-throw with the
    // shell it tried to launch and the full helper/PATH diagnostics.
    if (/posix_spawnp|spawn/i.test(raw)) {
      throw new Error(`node-pty could not spawn '${shell}' (${raw.trim()}) — ${describeHelper(helper)}`);
    }
    throw error;
  } finally {
    await terminateTerminal(term);
  }
}

async function verifyDeclaration(declaration) {
  const resolutionPath = resolveInsideWorktree(declaration.name);
  let functionalSmoke = null;
  if (declaration.verifier === 'better-sqlite3') {
    const Database = requireFromWorktree(resolutionPath);
    const db = new Database(':memory:');
    try { db.pragma('user_version'); } finally { db.close(); }
    functionalSmoke = { kind: 'memory-database', passed: true };
  } else if (declaration.verifier === 'node-pty') {
    functionalSmoke = { kind: 'terminal-spawn', passed: true, ...(await verifyNodePty(resolutionPath)) };
  } else {
    requireFromWorktree(resolutionPath);
    functionalSmoke = { kind: 'require', passed: true };
  }
  return {
    name: declaration.name,
    verifier: declaration.verifier,
    resolutionPath,
    resolvedInsideWorktree: inside(worktree, resolutionPath),
    functionalSmoke,
    nativeBinaries: collectNativeBinaries(declaration.name),
  };
}

async function main() {
  const runtimeType = String(process.env.ORBIT_NATIVE_RUNTIME || '').trim();
  if (!['electron', 'node'].includes(runtimeType)) throw new Error('ORBIT_NATIVE_RUNTIME must be electron or node');
  const declared = declarations();
  const modules = [];
  for (const declaration of declared) modules.push(await verifyDeclaration(declaration));
  const result = {
    passed: true,
    runtime: {
      type: runtimeType,
      executable: process.execPath,
      version: runtimeType === 'electron' ? process.versions.electron : process.versions.node,
      abi: process.versions.modules,
      platform: process.platform,
      arch: process.arch,
    },
    modules,
    verifiedNativeBinaryChecksums: modules.flatMap(module => module.nativeBinaries),
  };
  await new Promise(resolveWrite => process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`, resolveWrite));
  return 0;
}

main()
  .then(exitCode => process.exit(exitCode))
  .catch(async error => {
    await new Promise(resolveWrite => process.stdout.write(`${MARKER}${JSON.stringify({
      passed: false,
      error: error?.message || String(error),
    })}\n`, resolveWrite));
    process.exit(1);
  });

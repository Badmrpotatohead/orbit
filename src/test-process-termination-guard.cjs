// Test processes have authority over descendants, never over matching paths.
// This is a test safety fence, not a security sandbox for hostile native code.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
let rawSpawnSync;
let installed = false;
const originalKill = process.kill.bind(process);
const children = new Map();
const detachedGroups = new Set();
const snapshotScript = `$ErrorActionPreference='Stop'; @((Get-CimInstance Win32_Process) | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; birth=$_.CreationDate.ToFileTimeUtc().ToString() } }) | ConvertTo-Json -Compress`;

function snapshot(onlyPid = null) {
  // Reuse the inventory's #8041 cancellation retry profile: three reads, the
  // existing 15s query ceiling, and 500ms between reads. Refuse on exhaustion.
  let result;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Root identity needs no WMI inventory. Match WMI's whole microseconds
    // using integer ticks; floating-point flooring can change the birth value.
    // Windows measurements: git-probe-runtime-gate/CIM OS before 61.730s/2.087s;
    // after 29.233s/2.287s (same PC; full WMI inventory remains unchanged).
    const script = onlyPid
      ? `$ErrorActionPreference='Stop'; [long]$ft=(Get-Process -Id ${Number(onlyPid)}).StartTime.ToFileTimeUtc(); [pscustomobject]@{ pid=${Number(onlyPid)}; parent=${process.ppid}; birth=($ft - $ft % 10).ToString() } | ConvertTo-Json -Compress`
      : snapshotScript;
    result = process.platform === 'win32'
      ? rawSpawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 })
      : rawSpawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', timeout: 15000 });
    if (result.status === 0 || process.platform !== 'win32') break;
    if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  if (result.status !== 0) throw Object.assign(
    new Error(`process ownership inventory unavailable (${result.error?.code || result.status})`),
    { code: 'ORBIT_TEST_PROCESS_INVENTORY_UNAVAILABLE' });
  if (process.platform === 'win32') {
    const rows = JSON.parse(result.stdout || '[]');
    return Array.isArray(rows) ? rows : [rows];
  }
  return String(result.stdout).trim().split('\n').map(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    return match && { pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), birth: match[4] };
  }).filter(Boolean);
}

function violation(detail) {
  const message = `TEST PROCESS TERMINATION REFUSED: ${detail}`;
  const record = JSON.stringify({ pid: process.pid, message, stack: new Error().stack }) + '\n';
  fs.appendFileSync(process.env.ORBIT_TEST_PROCESS_VIOLATIONS, record);
  console.error(message);
  const error = new Error(message);
  error.code = 'ORBIT_TEST_FOREIGN_PROCESS';
  throw error;
}

function ownedProcessIds(rows, { root, birth, proofs = new Map(), platform = process.platform }) {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const owned = new Set(rows.filter(row => proofs.get(row.pid) === row.birth).map(row => row.pid));
  if (rows.some(row => row.pid === root && row.birth === birth)) owned.add(root);
  let changed;
  do {
    changed = false;
    for (const row of rows) {
      const parent = byPid.get(row.parent);
      // A reused parent pid on an orphan cannot establish descent for an older child.
      const ordered = parent && (platform === 'win32'
        ? BigInt(parent.birth) <= BigInt(row.birth)
        : Date.parse(parent.birth) <= Date.parse(row.birth));
      if (!owned.has(row.pid) && owned.has(row.parent) && ordered) {
        owned.add(row.pid); changed = true;
      }
    }
  } while (changed);
  return owned;
}

function ownedRows(rows) {
  const root = Number(process.env.ORBIT_TEST_PROCESS_ROOT_PID);
  const birth = process.env.ORBIT_TEST_PROCESS_ROOT_BIRTH;
  const proofs = new Map();
  // Retain birth identities of descendants observed before their parent exits.
  // A reused pid never inherits an old proof.
  for (const line of fs.readFileSync(process.env.ORBIT_TEST_PROCESS_PROOFS, 'utf8').split('\n')) {
    try { const row = JSON.parse(line); proofs.set(row.pid, row.birth); } catch { /* concurrent trailing line */ }
  }
  const owned = ownedProcessIds(rows, { root, birth, proofs });
  const fresh = rows.filter(row => owned.has(row.pid) && proofs.get(row.pid) !== row.birth);
  if (fresh.length) fs.appendFileSync(process.env.ORBIT_TEST_PROCESS_PROOFS,
    fresh.map(row => JSON.stringify(row)).join('\n') + '\n');
  return owned;
}

function numericTreeIds(rows, root) {
  const targets = new Set([root]);
  let changed;
  do {
    changed = false;
    for (const row of rows) {
      if (targets.has(row.parent) && !targets.has(row.pid)) {
        targets.add(row.pid); changed = true;
      }
    }
  } while (changed);
  return targets;
}

function assertOwnedPid(pid, operation = 'terminate', includeTree = false) {
  if (process.env.ORBIT_TEST_PROCESS_GUARD !== '1') return;
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 0) violation(`${operation}: invalid pid ${pid}`);
  const protectedIds = [process.env.ORBIT_ELECTRON_MAIN_PID, process.env.ORBIT_SERVER_PROCESS_PID].map(Number);
  if (protectedIds.includes(target)) violation(`${operation}: protected Orbit pid ${target}`);
  // Direct-child termination uses its native handle below. Numeric operations
  // (taskkill and job assignment) require the fresh identity inventory.
  const child = children.get(target);
  if (target === process.pid || ((operation === 'ChildProcess.kill' || operation.startsWith('process.kill('))
      && child && child.exitCode == null && child.signalCode == null && child._handle)) return;
  let rows;
  try { rows = snapshot(); } catch (error) { violation(`${operation}: ${error.message}`); }
  // An already-dead pid is harmless. The native API retains its normal ESRCH.
  if (!rows.some(row => row.pid === target)) return;
  const owned = ownedRows(rows);
  const targets = includeTree ? numericTreeIds(rows, target) : [target];
  for (const member of targets) {
    if (protectedIds.includes(member)) violation(`${operation}: protected Orbit pid ${member}`);
    if (!owned.has(member)) violation(`${operation}: foreign pid ${member}`);
  }
}

function inspectPidOwnership(pid) {
  if (process.env.ORBIT_TEST_PROCESS_GUARD !== '1') throw new Error('test process guard required for PID cleanup');
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 0) return { owned: false, reason: 'invalid-pid' };
  if ([process.env.ORBIT_ELECTRON_MAIN_PID, process.env.ORBIT_SERVER_PROCESS_PID].map(Number).includes(target))
    return { owned: false, reason: 'protected-orbit-pid' };
  const rows = snapshot();
  if (!rows.some(row => row.pid === target)) return { owned: false, reason: 'already-exited' };
  return ownedRows(rows).has(target) ? { owned: true } : { owned: false, reason: 'foreign-or-reused-pid' };
}

function assertSafeLaunch(command, args = [], { shell = false, cwd = process.cwd() } = {}) {
  if (process.env.ORBIT_TEST_PROCESS_GUARD !== '1') return;
  const name = path.basename(String(command)).toLowerCase().replace(/\.exe$/, '');
  if (/^(taskkill|kill)$/.test(name)) {
    const values = args.map(String);
    if (name === 'taskkill') {
      if (values.some(value => /^\/(im|fi|s|u|p)$/i.test(value))) violation('taskkill: only literal owned /PID targets are permitted');
      for (let index = 0; index < values.length; index++) {
        if (/^\/pid$/i.test(values[index]) && /^\d+$/.test(values[index + 1] || '')) { index++; continue; }
        if (!/^\/(f|t)$/i.test(values[index])) violation('taskkill: unsupported argument');
      }
      const targets = values.flatMap((value, index) => /^\/pid$/i.test(value) ? [values[index + 1]] : []);
      if (!targets.length || targets.some(value => !/^\d+$/.test(value || ''))) violation('taskkill: missing literal /PID');
      for (const pid of targets) assertOwnedPid(pid, 'taskkill', values.some(value => /^\/t$/i.test(value)));
    } else {
      if (/^-(?:\d+|SIG[A-Z]+|[A-Z]+)$/i.test(values[0] || '')) values.shift();
      if (values.some(value => !/^\d+$/.test(value) || Number(value) <= 0)) violation('kill: only literal positive owned pids are permitted');
      const targets = values;
      if (!targets.length) violation('kill: missing literal pid');
      for (const pid of targets) assertOwnedPid(Number(pid), 'kill');
    }
    return;
  }
  if (/^(pkill|killall)$/.test(name)) violation(`${name}: name matching is not ownership`);
  // These executables receive our --require before any -e code executes. A
  // JavaScript process.kill expression is handled by that preload, rather than
  // mistaken for a native PowerShell/.NET Kill call in a shell command.
  if (!shell && /^(node|electron|orbit)$/.test(name)) return;
  if (!shell && !/^(powershell|pwsh|cmd|sh|bash|zsh)$/.test(name)) return;
  let text = [command, ...args].join(' ');
  const encoded = args.findIndex(arg => {
    const flag = String(arg).toLowerCase();
    return flag.startsWith('-') && flag.length > 1
      && ('encodedcommand'.startsWith(flag.slice(1)) || flag === '-ec');
  });
  if (encoded >= 0) text += ' ' + Buffer.from(String(args[encoded + 1]), 'base64').toString('utf16le');
  // Inspect PowerShell file bodies too; dynamic native termination must not
  // disappear behind -File. The job holder contains no termination call.
  for (const arg of args) {
    if (/\.ps1$/i.test(String(arg))) {
      const directory = cwd instanceof URL ? require('node:url').fileURLToPath(cwd) : String(cwd);
      const script = path.resolve(directory, String(arg));
      if (fs.existsSync(script)) text += ' ' + fs.readFileSync(script, 'utf8');
    }
  }
  if (/\b(taskkill|Stop-Process|spps|TerminateProcess|kill(?=\s)|killall|pkill)\b|\.Kill\s*\(/i.test(text)) {
    const literal = text.match(/Stop-Process\s+-Id\s+(\d+(?:\s*,\s*\d+)*)\s+-Force(?:\s+-ErrorAction\s+SilentlyContinue)?\s*$/i);
    const calls = text.match(/\b(taskkill|Stop-Process|spps|TerminateProcess|kill(?=\s)|killall|pkill)\b|\.Kill\s*\(/gi);
    if (!literal || calls.length !== 1 || !/^(powershell|pwsh)$/.test(name)
        || /[;|&\r\n]/.test(text)) violation(`opaque termination command via ${/^[\w.-]+$/.test(name) ? name : 'shell'}`);
    for (const pid of literal[1].split(',')) assertOwnedPid(pid.trim(), 'Stop-Process');
  }
}

function guardedOptions(options = {}) {
  if (process.env.ORBIT_TEST_PROCESS_GUARD !== '1') return options;
  const env = { ...(options.env || process.env) };
  for (const key of Object.keys(process.env).filter(key => key.startsWith('ORBIT_TEST_PROCESS_'))) env[key] = process.env[key];
  const preload = `--require="${__filename.replace(/\\/g, '/')}"`;
  if (!(env.NODE_OPTIONS || '').replace(/\\/g, '/').includes(__filename.replace(/\\/g, '/')))
    env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} ${preload}`.trim();
  return { ...options, env };
}

function install(spawnSync, directory, newRoot = false) {
  rawSpawnSync = spawnSync;
  if (newRoot) {
    children.clear();
    detachedGroups.clear();
    for (const key of ['ROOT_PID', 'ROOT_BIRTH', 'PROOFS', 'VIOLATIONS']) delete process.env[`ORBIT_TEST_PROCESS_${key}`];
  }
  if (installed && !newRoot) return;
  if (!process.env.ORBIT_TEST_PROCESS_ROOT_PID) {
    fs.mkdirSync(directory, { recursive: true });
    let row;
    try {
      row = snapshot(process.pid).find(candidate => candidate.pid === process.pid);
      if (!row) throw new Error('cannot establish test process root');
    } catch (error) {
      if (error.code !== 'ORBIT_TEST_PROCESS_INVENTORY_UNAVAILABLE') throw error;
      // A sandbox may forbid process inventory. Arm the fence without any
      // numeric ownership proof; direct children still have native handles.
      // PID/group termination must obtain the same fresh inventory as before.
    }
    process.env.ORBIT_TEST_PROCESS_ROOT_PID = String(process.pid);
    process.env.ORBIT_TEST_PROCESS_ROOT_BIRTH = row?.birth || '';
    process.env.ORBIT_TEST_PROCESS_PROOFS = path.join(directory, `process-proofs-${process.pid}.jsonl`);
    process.env.ORBIT_TEST_PROCESS_VIOLATIONS = path.join(directory, `process-violations-${process.pid}.jsonl`);
    fs.writeFileSync(process.env.ORBIT_TEST_PROCESS_PROOFS, row ? JSON.stringify(row) + '\n' : '');
    fs.writeFileSync(process.env.ORBIT_TEST_PROCESS_VIOLATIONS, '');
  }
  process.env.ORBIT_TEST_PROCESS_GUARD = '1';
  process.kill = (pid, signal = 'SIGTERM') => {
    if (signal !== 0 && signal !== '0') {
      if (Number(pid) < 0 && process.platform !== 'win32') {
        const group = -Number(pid);
        if (!detachedGroups.has(group)) violation(`process.kill(${signal}): foreign process group ${group}`);
        const rows = snapshot();
        const owned = ownedRows(rows);
        if (rows.some(row => row.group === group && !owned.has(row.pid)))
          violation(`process.kill(${signal}): foreign member of process group ${group}`);
        return originalKill(pid, signal);
      }
      assertOwnedPid(Number(pid), `process.kill(${signal})`);
      const child = Number(pid) > 0 && children.get(Number(pid));
      // Keep direct-child termination on the native handle: do not re-resolve
      // a validated pid after exit, when Windows could reuse that number.
      if (child?._handle && child.exitCode == null && child.signalCode == null) {
        if (child.kill(signal)) return true;
        const error = new Error(`kill ESRCH ${pid}`);
        error.code = 'ESRCH';
        throw error;
      }
    }
    return originalKill(pid, signal);
  };
  installed = true;
  syncBuiltinESMExports();
}

function registerChild(child, options) {
  if (child.pid) {
    children.set(child.pid, child);
    if (process.platform !== 'win32' && options?.detached) {
      detachedGroups.add(child.pid);
      // Launch does not require numeric termination authority. Keep the native
      // child handle; group/PID termination still requires a fresh inventory.
    }
    child.once('exit', () => children.delete(child.pid));
  }
}

module.exports = { install, assertOwnedPid, inspectPidOwnership, assertSafeLaunch, guardedOptions, registerChild, ownedProcessIds, numericTreeIds };

// NODE_OPTIONS --require keeps the fence in rebuilt child environments, before
// their imports run. The managed policy supplies the original inventory API.
if (process.env.ORBIT_TEST_PROCESS_GUARD === '1') {
  require('./managed-child-process.cjs').installManagedChildProcessPolicy();
}

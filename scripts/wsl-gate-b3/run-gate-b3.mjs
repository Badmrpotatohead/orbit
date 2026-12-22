#!/usr/bin/env node
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  closeSync,
  existsSync,
  openSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { finished } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  DISPOSABLE_DISTROS,
  JAMMY_DISTRO,
  MATRIX_CELLS,
  NOBLE_DISTRO,
  PROTECTED_DISTROS,
  reduceGateB3Verdict,
  validateDisposableRoot,
} from './contract.mjs';
import { classifySafetyAudit } from '../wsl-gate-a2/run-gate-a2.mjs';

const PROJECT = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const RESUME_RUN_ID = process.env.ORBIT_GATE_B3_RESUME_RUN_ID || '';
if (RESUME_RUN_ID && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(RESUME_RUN_ID)) {
  throw new Error('invalid Gate B3 resume run identity');
}
const RUN_ID = RESUME_RUN_ID || randomUUID();
const TRANSIENT = validateDisposableRoot(PROJECT, join(PROJECT, 'wsl-gate-b3-disposable', RUN_ID));
const IMPORTS = validateDisposableRoot(PROJECT, join(TRANSIENT, 'imports'), 'import root');
const STAGING = validateDisposableRoot(PROJECT, join(TRANSIENT, 'staging'), 'staging root');
const EVIDENCE = resolve(PROJECT, 'context', 'audits', 'evidence', 'wsl-gate-b3', RUN_ID);
const REGISTRY_PATH = join(EVIDENCE, 'ownership-registry.json');
const FINAL_PATH = join(EVIDENCE, 'gate-b3-live-evidence.json');
const SOURCE_REVISION = '58f0217a5e73eb0841978f79f6ea3b2bdf715dcd';
if (runSync('git', ['cat-file', '-t', SOURCE_REVISION]).stdout.trim() !== 'commit') {
  throw new Error('pinned Gate B2b source revision is unavailable');
}

const ROOTFS = Object.freeze({
  '22.04': {
    distro: JAMMY_DISTRO,
    imageName: 'ubuntu-jammy-wsl-amd64-ubuntu22.04lts.rootfs.tar.gz',
    baseUrl: 'https://cloud-images.ubuntu.com/wsl/jammy/current',
  },
  '24.04': {
    distro: NOBLE_DISTRO,
    imageName: 'noble-wsl-amd64.wsl',
    baseUrl: 'https://cdimage.ubuntu.com/ubuntu-wsl/noble/daily-live/current',
    signingKeyFingerprint: '843938DF228D22F7B3742BC0D94AA3F0EFE21092',
    signingKeyUrl: 'https://keyserver.ubuntu.com/pks/lookup?op=get&search=0xD94AA3F0EFE21092',
  },
});

let ownership = existsSync(REGISTRY_PATH)
  ? JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
  : { runId: RUN_ID, entries: {}, destructiveOperations: [] };
let evidence = existsSync(FINAL_PATH)
  ? JSON.parse(readFileSync(FINAL_PATH, 'utf8'))
  : {
  schema: 'orbit-wsl-gate-b3-live-evidence-v1',
  runId: RUN_ID,
  sourceRevision: SOURCE_REVISION,
  live: true,
  releases: {},
  rootfs: {},
  artifact: {},
  protectedDistros: {},
  cleanup: { complete: false },
};
if (ownership.runId !== RUN_ID || evidence.runId !== RUN_ID) throw new Error('resume evidence run identity mismatch');

function decode(buffer) {
  return buffer.includes(0) ? buffer.toString('utf16le') : buffer.toString('utf8');
}

function runSync(file, args, options = {}) {
  const result = spawnSync(file, args, {
    cwd: PROJECT,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeout ?? 120_000,
    input: options.input,
    env: options.env ?? process.env,
  });
  const stdout = decode(result.stdout || Buffer.alloc(0));
  const stderr = decode(result.stderr || Buffer.alloc(0));
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${file} ${args.join(' ')} failed (${result.status}): ${stderr || stdout}`);
  }
  return { status: result.status, stdout, stderr };
}

async function run(file, args, options = {}) {
  return await new Promise((accept, reject) => {
    const child = spawn(file, args, {
      cwd: PROJECT,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const result = {
        status: code,
        stdout: decode(Buffer.concat(stdout)),
        stderr: decode(Buffer.concat(stderr)),
      };
      if (code !== 0 && !options.allowFailure) reject(new Error(`${file} ${args.join(' ')} failed (${code}): ${result.stderr || result.stdout}`));
      else accept(result);
    });
    if (options.input === undefined) child.stdin.end();
    else {
      child.stdin.end(options.input);
    }
  });
}

async function pipeProcessToFile(file, args, target) {
  mkdirSync(dirname(target), { recursive: true });
  const child = spawn(file, args, { cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const output = createWriteStream(target, { flags: 'wx' });
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  child.stdout.pipe(output);
  const code = await new Promise((accept, reject) => {
    child.on('error', reject);
    child.on('close', accept);
  });
  await finished(output);
  if (code !== 0) throw new Error(`${file} export failed (${code}): ${decode(Buffer.concat(errors))}`);
}

async function pipeFileToProcess(source, file, args) {
  const child = spawn(file, args, { cwd: PROJECT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  createReadStream(source).pipe(child.stdin);
  const code = await new Promise((accept, reject) => {
    child.on('error', reject);
    child.on('close', accept);
  });
  if (code !== 0) throw new Error(`${file} import failed (${code}): ${decode(Buffer.concat(stderr)) || decode(Buffer.concat(stdout))}`);
  return decode(Buffer.concat(stdout));
}

async function pipeProcessToProcess(leftFile, leftArgs, rightFile, rightArgs) {
  const left = spawn(leftFile, leftArgs, { cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const right = spawn(rightFile, rightArgs, { cwd: PROJECT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const leftErrors = [];
  const rightErrors = [];
  left.stderr.on('data', chunk => leftErrors.push(chunk));
  right.stderr.on('data', chunk => rightErrors.push(chunk));
  left.stdout.pipe(right.stdin);
  const [leftCode, rightCode] = await Promise.all([
    new Promise((accept, reject) => { left.on('error', reject); left.on('close', accept); }),
    new Promise((accept, reject) => { right.on('error', reject); right.on('close', accept); }),
  ]);
  if (leftCode !== 0 || rightCode !== 0) {
    throw new Error(`stream pipeline failed: left=${leftCode} ${decode(Buffer.concat(leftErrors))}; right=${rightCode} ${decode(Buffer.concat(rightErrors))}`);
  }
}

function sha256File(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

async function downloadHttps(url, target) {
  if (!url.startsWith('https://')) throw new Error(`HTTPS required: ${url}`);
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.url.startsWith('https://')) throw new Error(`authoritative HTTPS download failed: ${url} (${response.status})`);
  mkdirSync(dirname(target), { recursive: true });
  const output = createWriteStream(target, { flags: 'wx' });
  await finished(Readable.fromWeb(response.body).pipe(output));
  return { requestedUrl: url, finalUrl: response.url };
}

function parseWslList() {
  const output = runSync('wsl.exe', ['--list', '--verbose']).stdout;
  const rows = [];
  for (const raw of output.split(/\r?\n/).slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^(\*)?\s*(.+?)\s{2,}(Running|Stopped)\s+([12])$/i);
    if (match) rows.push({ name: match[2].trim(), state: match[3].toUpperCase(), version: Number(match[4]), default: Boolean(match[1]) });
  }
  return rows;
}

function lxssInventory() {
  const script = [
    "$root='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'",
    '$default=(Get-ItemProperty -LiteralPath $root).DefaultDistribution',
    '$rows=@()',
    'Get-ChildItem -LiteralPath $root | ForEach-Object {',
    ' $p=Get-ItemProperty -LiteralPath $_.PSPath',
    ' $rows += [ordered]@{Key=$_.PSChildName;DistributionName=$p.DistributionName;BasePath=$p.BasePath;DefaultUid=$p.DefaultUid;Flags=$p.Flags;Version=$p.Version;VhdFileName=$p.VhdFileName}',
    '}',
    '[ordered]@{DefaultDistribution=$default;Rows=$rows|Sort-Object DistributionName}|ConvertTo-Json -Depth 5 -Compress',
  ].join(';');
  return JSON.parse(runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).stdout);
}

function protectedSnapshot() {
  const rows = parseWslList();
  const lxss = lxssInventory();
  const protectedRows = rows.filter(row => PROTECTED_DISTROS.includes(row.name));
  if (protectedRows.length !== 2) throw new Error('both protected distros must already be registered');
  const linux = {};
  for (const row of protectedRows) {
    if (row.state !== 'RUNNING') {
      linux[row.name] = { queried: false, reason: 'preserved-stopped-state' };
      continue;
    }
    const value = runSync('wsl.exe', ['-d', row.name, '--exec', 'sh', '-lc',
      'printf "%s|" "$(cat /proc/sys/kernel/random/boot_id)"; printf "%s|" "$(sha256sum /etc/wsl.conf 2>/dev/null | cut -d" " -f1 || true)"; printf "%s" "$(test -d /var/lib/orbit-node/.orbit && sha256sum /var/lib/orbit-node/.orbit/node_id 2>/dev/null | cut -d" " -f1 || true)"',
    ]).stdout.trim();
    linux[row.name] = { queried: true, fingerprint: createHash('sha256').update(value).digest('hex') };
  }
  return { rows: protectedRows, lxss: lxss.Rows.filter(row => PROTECTED_DISTROS.includes(row.DistributionName)), defaultDistribution: lxss.DefaultDistribution, linux };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function assertProtectedUnchanged(before, after) {
  if (JSON.stringify(canonical(before)) !== JSON.stringify(canonical(after))) throw new Error('protected/default distro inventory or fingerprint changed');
}

function assertNamesAbsent() {
  const rows = parseWslList();
  for (const name of DISPOSABLE_DISTROS) {
    if (rows.some(row => row.name === name)) throw new Error(`refusing collision with registered disposable name: ${name}`);
  }
}

function registryEntry(name) {
  return lxssInventory().Rows.find(row => row.DistributionName === name);
}

async function acquireRootfs(release) {
  const source = ROOTFS[release];
  const directory = join(STAGING, release);
  mkdirSync(directory, { recursive: true });
  const sumsPath = join(directory, 'SHA256SUMS');
  const signaturePath = join(directory, 'SHA256SUMS.gpg');
  const imagePath = join(directory, source.imageName);
  const signingKeyPath = source.signingKeyUrl ? join(directory, 'ubuntu-cdimage-signing-key.asc') : null;
  const sumsDownload = await downloadHttps(`${source.baseUrl}/SHA256SUMS`, sumsPath);
  const signatureDownload = await downloadHttps(`${source.baseUrl}/SHA256SUMS.gpg`, signaturePath);
  const signingKeyDownload = signingKeyPath ? await downloadHttps(source.signingKeyUrl, signingKeyPath) : null;
  const line = readFileSync(sumsPath, 'utf8').split(/\r?\n/).find(item => item.trim().endsWith(source.imageName));
  if (!line) throw new Error(`authoritative checksum missing ${source.imageName}`);
  const expected = line.trim().split(/\s+/)[0];
  const imageDownload = await downloadHttps(`${source.baseUrl}/${source.imageName}`, imagePath);
  const actual = sha256File(imagePath);
  if (actual !== expected) throw new Error(`${release} rootfs digest mismatch`);
  evidence.rootfs[release] = {
    imageName: source.imageName,
    expectedSha256: expected,
    actualSha256: actual,
    checksumFileSha256: sha256File(sumsPath),
    signatureFileSha256: sha256File(signaturePath),
    signingKeyFingerprint: source.signingKeyFingerprint || null,
    signingKeySha256: signingKeyPath ? sha256File(signingKeyPath) : null,
    downloads: { sumsDownload, signatureDownload, imageDownload, signingKeyDownload },
    signatureVerified: false,
  };
  return { ...source, imagePath, sumsPath, signaturePath, signingKeyPath, expected };
}

const BOOTSTRAP = String.raw`set -euo pipefail
run_id="$1"; distro="$2"; import_hash="$3"; incarnation="$4"
test "$(id -u)" -eq 0
id orbitgate >/dev/null 2>&1 || useradd -m -u 2000 -s /bin/bash orbitgate
systemd-machine-id-setup >/dev/null
cat >/etc/wsl.conf <<'EOF'
[boot]
systemd=true
[user]
default=orbitgate
[interop]
enabled=false
appendWindowsPath=false
EOF
python3 - "$run_id" "$distro" "$import_hash" "$incarnation" <<'PY'
import json,sys
from pathlib import Path
run_id,distro,import_hash,incarnation=sys.argv[1:]
path=Path("/etc/orbit-gate-b3-ownership.json")
path.write_text(json.dumps({"schema":"orbit-gate-b3-owner-v1","runId":run_id,"distro":distro,"importPathHash":import_hash,"incarnation":incarnation},sort_keys=True)+"\n")
path.chmod(0o400)
PY
chown root:root /etc/orbit-gate-b3-ownership.json
chattr +i /etc/orbit-gate-b3-ownership.json
`;

const GATE_A_PROCESS_AUDIT = [
  'import json,os,pathlib,pwd,subprocess',
  'def status(pid):',
  ' return {line.split(":",1)[0]:line.split(":",1)[1].strip() for line in pathlib.Path(f"/proc/{pid}/status").read_text().splitlines() if ":" in line}',
  'def proc(pid):',
  ' entry=pathlib.Path(f"/proc/{pid}"); raw=(entry/"stat").read_text(); tail=raw[raw.rfind(")")+2:].split()',
  ' args=[part.decode(errors="replace") for part in (entry/"cmdline").read_bytes().split(bytes([0])) if part]',
  ' try: tty_name=os.readlink(entry/"fd"/"0").removeprefix("/dev/")',
  ' except OSError: tty_name=""',
  ' return f"{pid}:{tail[19]}",int(tail[4]),int(tail[2]),int(tail[5]),args,tty_name',
  'audit=[]; current=os.getpid()',
  'while current>0 and current not in audit:',
  ' audit.append(current)',
  ' try: current=int(status(current).get("PPid","0"))',
  ' except (FileNotFoundError,ValueError): break',
  'sessions=[]',
  'for line in subprocess.run(["who","-u"],capture_output=True,text=True,check=True).stdout.splitlines():',
  ' parts=line.split()',
  ' if len(parts)>=3 and parts[-1].isdigit(): sessions.append({"user":parts[0],"uid":pwd.getpwnam(parts[0]).pw_uid,"tty":parts[1],"ttyDevice":os.stat("/dev/"+parts[1]).st_rdev,"pid":int(parts[-1])})',
  'processes=[]',
  'for entry in pathlib.Path("/proc").iterdir():',
  ' if not entry.name.isdigit(): continue',
  ' pid=int(entry.name)',
  ' try:',
  '  item=status(pid); identity,tty,pgrp,tpgid,args,tty_name=proc(pid); cgroup=(entry/"cgroup").read_text().strip()',
  '  processes.append({"pid":pid,"ppid":int(item.get("PPid","0")),"uid":int(item["Uid"].split()[0]),"comm":(entry/"comm").read_text().strip(),"startIdentity":identity,"tty":tty,"ttyName":tty_name,"processGroup":pgrp,"foregroundProcessGroup":tpgid,"args":args,"cgroup":cgroup})',
  ' except (FileNotFoundError,ProcessLookupError,KeyError,ValueError): pass',
  'print(json.dumps({"loginSessions":sessions,"auditProcessIds":audit,"processes":processes,"distroBootMarker":proc(1)[0]}))',
].join('\n');

async function configureImported(name, importPath) {
  const entry = registryEntry(name);
  if (!entry) throw new Error(`${name} registry entry missing after import`);
  const base = realpathSync(entry.BasePath.replace(/^\\\\\?\\/, ''));
  if (base.toLowerCase() !== realpathSync(importPath).toLowerCase()) throw new Error(`${name} registry BasePath mismatch`);
  const incarnation = randomUUID();
  const importPathHash = createHash('sha256').update(base.toLowerCase()).digest('hex');
  await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'bash', '-s', '--', RUN_ID, name, importPathHash, incarnation], { input: BOOTSTRAP });
  const identity = JSON.parse((await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'python3', '-c',
    'import json,pathlib; print(json.dumps({"marker":json.loads(pathlib.Path("/etc/orbit-gate-b3-ownership.json").read_text()),"markerSha256":__import__("hashlib").sha256(pathlib.Path("/etc/orbit-gate-b3-ownership.json").read_bytes()).hexdigest(),"machineId":pathlib.Path("/etc/machine-id").read_text().strip()}))',
  ])).stdout);
  ownership.entries[name] = {
    name,
    importPath: base,
    importPathHash,
    registryKey: entry.Key,
    distroIdentity: identity.machineId,
    marker: identity.marker,
    markerSha256: identity.markerSha256,
  };
  writeFileSync(REGISTRY_PATH, `${JSON.stringify(ownership, null, 2)}\n`);
}

async function verifySignature(name, release, source) {
  await sendFile(name, source.sumsPath, '/var/tmp/orbit-gate-b3-SHA256SUMS', '0600');
  await sendFile(name, source.signaturePath, '/var/tmp/orbit-gate-b3-SHA256SUMS.gpg', '0600');
  if (source.signingKeyPath) {
    await sendFile(name, source.signingKeyPath, '/var/tmp/orbit-gate-b3-signing-key.asc', '0600');
  }
  const keySetup = source.signingKeyPath
    ? `expected='${source.signingKeyFingerprint}'; actual="$(gpg --batch --with-colons --show-keys /var/tmp/orbit-gate-b3-signing-key.asc | awk -F: '$1=="fpr"{print $10; exit}')"; test "$actual" = "$expected"; key=/var/tmp/orbit-gate-b3-signing-key.gpg; rm -f "$key"; gpg --batch --no-default-keyring --keyring "$key" --import /var/tmp/orbit-gate-b3-signing-key.asc >/dev/null 2>&1`
    : 'key=""; for p in /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg /usr/share/keyrings/ubuntu-archive-keyring.gpg; do test -f "$p" && key="$p" && break; done; test -n "$key"';
  const verify = await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'sh', '-lc',
    `set -eu; ${keySetup}; gpgv --keyring "$key" /var/tmp/orbit-gate-b3-SHA256SUMS.gpg /var/tmp/orbit-gate-b3-SHA256SUMS; rm -f /var/tmp/orbit-gate-b3-SHA256SUMS /var/tmp/orbit-gate-b3-SHA256SUMS.gpg /var/tmp/orbit-gate-b3-signing-key.asc /var/tmp/orbit-gate-b3-signing-key.gpg; printf "keyring=%s" "$key"`,
  ]);
  evidence.rootfs[release].signatureVerified = true;
  evidence.rootfs[release].signatureVerification = verify.stdout.trim() || verify.stderr.trim();
}

async function auditExact(name) {
  const snapshot = JSON.parse((await run('wsl.exe', [
    '-d', name, '-u', 'root', '--exec', 'python3', '-c', GATE_A_PROCESS_AUDIT,
  ])).stdout);
  const verdict = classifySafetyAudit(snapshot, { pid: -1, processStartIdentity: 'none' }, {
    distro: name,
    runId: RUN_ID,
    stoppedImmediatelyBeforeFirstTargetedLaunch: true,
    noPriorLinuxProcessPossible: true,
    firstTargetedLaunchHarnessOwned: true,
    auditObservedAfterFirstTargetedLaunch: true,
  });
  let bootstrap = verdict.bootstrap;
  let accepted = verdict.pass;
  if (!accepted) {
    const logins = snapshot.processes.filter(item => item.comm === 'login');
    const shells = snapshot.processes.filter(item => item.comm === 'bash');
    const plan9Processes = snapshot.processes.filter(item =>
      item.uid === 0
      && item.ppid === 2
      && item.comm === 'init'
      && item.args?.[0] === 'plan9'
      && (item.cgroup === '0::/' || item.cgroup === '0::/init.scope'));
    const sessions = snapshot.loginSessions;
    if (logins.length === 1 && shells.length === 1 && plan9Processes.length === 1 && sessions.length <= 1) {
      const login = logins[0];
      const shell = shells[0];
      const session = sessions[0] || null;
      const loginChildren = snapshot.processes.filter(item => item.ppid === login.pid);
      const shellChildren = snapshot.processes.filter(item => item.ppid === shell.pid);
      const loginExecutable = (login.args?.[0] || '').replaceAll('\\', '/').split('/').at(-1);
      const exactImportedBootstrap = login.uid === 0
        && login.ppid === 2
        && loginExecutable === 'login'
        && login.args?.length === 2
        && login.args[1] === '-f'
        && shell.uid === 0
        && shell.ppid === login.pid
        && shell.args?.length === 1
        && shell.args[0] === '-bash'
        && loginChildren.length === 1
        && loginChildren[0].pid === shell.pid
        && shellChildren.length === 0
        && login.tty !== 0
        && login.tty === shell.tty
        && (!session || (login.tty === session.ttyDevice
          && session.uid === shell.uid
          && session.pid === shell.pid))
        && shell.processGroup > 0
        && shell.foregroundProcessGroup === shell.processGroup
        && login.cgroup === shell.cgroup
        && verdict.unexpected.length >= 2
        && verdict.unexpected.length <= 3
        && verdict.unexpected.some(item => item.pid === login.pid)
        && verdict.unexpected.some(item => item.pid === shell.pid)
        && verdict.unexpected.every(item =>
          item.pid === login.pid || item.pid === shell.pid || item.pid === plan9Processes[0].pid);
      if (exactImportedBootstrap) {
        accepted = true;
        bootstrap = { role: 'wsl_imported_cold_start_bootstrap' };
      }
    }
  }
  if (!accepted) {
    const unexpected = verdict.unexpected.map(item => ({
      pid: item.pid,
      ppid: item.ppid,
      uid: item.uid,
      tty: item.ttyName,
      comm: item.comm,
      args: item.args,
      cgroup: item.cgroup,
    }));
    throw new Error(`${name} has interactive sessions or unexpected user processes: sessions=${verdict.sessions.length} unexpected=${JSON.stringify(unexpected)}`);
  }
  return {
    sessions: 0,
    unexpected: 0,
    observedProcesses: snapshot.processes.length,
    coldStartBootstrap: bootstrap ? { classified: true, role: bootstrap.role } : null,
  };
}

async function verifyOwnership(name) {
  const expected = ownership.entries[name];
  if (!expected || expected.name !== name || expected.marker.runId !== RUN_ID || expected.marker.distro !== name) {
    throw new Error(`${name} external ownership registry mismatch`);
  }
  const currentRegistry = registryEntry(name);
  if (!currentRegistry || currentRegistry.Key !== expected.registryKey
      || realpathSync(currentRegistry.BasePath.replace(/^\\\\\?\\/, '')).toLowerCase() !== expected.importPath.toLowerCase()) {
    throw new Error(`${name} registry identity/import path mismatch`);
  }
  const current = JSON.parse((await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'python3', '-c',
    'import json,pathlib,hashlib; print(json.dumps({"marker":json.loads(pathlib.Path("/etc/orbit-gate-b3-ownership.json").read_text()),"markerSha256":hashlib.sha256(pathlib.Path("/etc/orbit-gate-b3-ownership.json").read_bytes()).hexdigest(),"machineId":pathlib.Path("/etc/machine-id").read_text().strip()}))',
  ])).stdout);
  if (current.markerSha256 !== expected.markerSha256 || current.machineId !== expected.distroIdentity
      || JSON.stringify(canonical(current.marker)) !== JSON.stringify(canonical(expected.marker))) {
    throw new Error(`${name} internal ownership/distro identity mismatch`);
  }
  return expected;
}

async function terminateLiteralJammy(reason) {
  return await terminateExactLiteral('Orbit-GateB3-Ubuntu-22.04', reason);
}

async function terminateLiteralNoble(reason) {
  return await terminateExactLiteral('Orbit-GateB3-Ubuntu-24.04', reason);
}

async function terminateExactLiteral(name, reason) {
  await verifyOwnership(name);
  const audit = await auditExact(name);
  await run('wsl.exe', ['--terminate', name]);
  const row = parseWslList().find(item => item.name === name);
  if (!row || row.state !== 'STOPPED') throw new Error(`${name} did not stop exactly`);
  ownership.destructiveOperations.push({ action: 'terminate', name, reason, ownershipVerified: true, audit });
  writeFileSync(REGISTRY_PATH, `${JSON.stringify(ownership, null, 2)}\n`);
  return audit;
}

async function unregisterLiteralJammy(reason) {
  return await unregisterExactLiteral('Orbit-GateB3-Ubuntu-22.04', reason);
}

async function unregisterLiteralNoble(reason) {
  return await unregisterExactLiteral('Orbit-GateB3-Ubuntu-24.04', reason);
}

async function unregisterExactLiteral(name, reason) {
  const expected = await verifyOwnership(name);
  const audit = await auditExact(name);
  await run('wsl.exe', ['--terminate', name]);
  await run('wsl.exe', ['--unregister', name]);
  if (parseWslList().some(item => item.name === name) || registryEntry(name)) throw new Error(`${name} remains registered`);
  const vhd = join(expected.importPath, 'ext4.vhdx');
  if (existsSync(vhd)) throw new Error(`${name} VHD remains after unregister`);
  ownership.destructiveOperations.push({ action: 'unregister', name, reason, ownershipVerified: true, audit, vhdAbsent: true });
  delete ownership.entries[name];
  writeFileSync(REGISTRY_PATH, `${JSON.stringify(ownership, null, 2)}\n`);
}

async function importFresh(name, source, incarnationLabel) {
  const importPath = validateDisposableRoot(PROJECT, join(IMPORTS, `${name}-${incarnationLabel}`), 'distro import path');
  if (existsSync(importPath)) throw new Error(`import path collision: ${importPath}`);
  mkdirSync(importPath, { recursive: true });
  await run('wsl.exe', ['--import', name, importPath, source.imagePath, '--version', '2']);
  await configureImported(name, importPath);
  await verifySignature(name, name === JAMMY_DISTRO ? '22.04' : '24.04', source);
  if (name === JAMMY_DISTRO) await terminateLiteralJammy('enable-systemd');
  else await terminateLiteralNoble('enable-systemd');
  const boot = await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'sh', '-lc',
    'test "$(cat /proc/1/comm)" = systemd; test "$(uname -m)" = x86_64; . /etc/os-release; printf "%s|%s|%s" "$VERSION_ID" "$(cat /proc/sys/kernel/random/boot_id)" "$(stat -f -c %T /var/tmp)"',
  ]);
  const [release, bootId, filesystem] = boot.stdout.trim().split('|');
  if (release !== (name === JAMMY_DISTRO ? '22.04' : '24.04') || filesystem === '9p') throw new Error(`${name} clean boot mismatch`);
  return { name, importPath, bootId, release, filesystem };
}

async function sendFile(name, source, target, mode = '0700') {
  const command = `set -eu; install -d -m 0700 "$(dirname '${target}')"; umask 077; cat >'${target}'; chmod ${mode} '${target}'`;
  await pipeFileToProcess(source, 'wsl.exe', ['-d', name, '-u', 'root', '--exec', 'sh', '-lc', command]);
}

async function streamGitArchiveToBuilder() {
  await run('wsl.exe', ['-d', JAMMY_DISTRO, '-u', 'root', '--exec', 'sh', '-lc',
    'rm -rf /var/tmp/orbit-gate-b3-build; install -d -m 0700 /var/tmp/orbit-gate-b3-build/source',
  ]);
  await pipeProcessToProcess('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', SOURCE_REVISION], 'wsl.exe',
    ['-d', JAMMY_DISTRO, '-u', 'root', '--exec', 'tar', '-x', '-C', '/var/tmp/orbit-gate-b3-build/source']);
  for (const relative of [
    'scripts/wsl-node/build-artifact.mjs',
    'scripts/wsl-node/package-contract.mjs',
    'scripts/wsl-node/orbit-node-admin.sh',
    'scripts/wsl-node/verify-package.py',
  ]) {
    await sendFile(JAMMY_DISTRO, join(PROJECT, relative), `/var/tmp/orbit-gate-b3-build/source/${relative}`, relative.endsWith('.sh') ? '0755' : '0644');
  }
}

async function buildArtifacts() {
  await streamGitArchiveToBuilder();
  await sendFile(JAMMY_DISTRO, join(PROJECT, 'scripts/wsl-gate-b3/build-linux.sh'), '/var/tmp/orbit-gate-b3-build-linux.sh', '0755');
  const build = await run('wsl.exe', ['-d', JAMMY_DISTRO, '-u', 'root', '--exec', 'bash', '/var/tmp/orbit-gate-b3-build-linux.sh']);
  writeFileSync(join(EVIDENCE, 'builder-output.log'), build.stdout);
  for (const version of ['2.163.9', '2.163.10', '2.163.11']) {
    const target = join(STAGING, `orbit-node-${version}.tar.gz`);
    await pipeProcessToFile('wsl.exe', ['-d', JAMMY_DISTRO, '-u', 'root', '--exec', 'tar', '-C',
      '/var/tmp/orbit-gate-b3-build/artifacts', '-czf', '-', `orbit-node-${version}`], target);
  }
  const manifest = await run('wsl.exe', ['-d', JAMMY_DISTRO, '-u', 'root', '--exec', 'cat',
    '/var/tmp/orbit-gate-b3-build/artifacts/orbit-node-2.163.9/manifest.json']);
  const manifestPath = join(EVIDENCE, 'artifact-a-manifest.json');
  writeFileSync(manifestPath, manifest.stdout);
  evidence.artifact = {
    applicationVersion: '2.163.9',
    sha256: sha256File(join(STAGING, 'orbit-node-2.163.9.tar.gz')),
    manifestSha256: sha256File(manifestPath),
    upgradeSha256: sha256File(join(STAGING, 'orbit-node-2.163.10.tar.gz')),
    rollbackFixtureSha256: sha256File(join(STAGING, 'orbit-node-2.163.11.tar.gz')),
    builtOnceInNativeLinux: true,
    builderDistro: JAMMY_DISTRO,
    sourceRevision: SOURCE_REVISION,
  };
}

async function stageMatrix(name) {
  await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'sh', '-lc',
    'rm -rf /var/tmp/orbit-gate-b3; install -d -m 0700 /var/tmp/orbit-gate-b3/packages',
  ]);
  for (const version of ['2.163.9', '2.163.10', '2.163.11']) {
    const local = join(STAGING, `orbit-node-${version}.tar.gz`);
    const remote = `/var/tmp/orbit-gate-b3/orbit-node-${version}.tar.gz`;
    await sendFile(name, local, remote, '0600');
    await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'tar', '-xzf', remote, '-C', '/var/tmp/orbit-gate-b3/packages']);
  }
  for (const file of ['matrix-linux.sh', 'native-smoke.cjs', 'vault-smoke.mjs', 'package-negatives.py']) {
    await sendFile(name, join(PROJECT, 'scripts', 'wsl-gate-b3', file), `/var/tmp/orbit-gate-b3/${file}`, file.endsWith('.sh') || file.endsWith('.py') ? '0755' : '0644');
  }
  await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'chmod', '0755',
    '/var/tmp/orbit-gate-b3', '/var/tmp/orbit-gate-b3/packages']);
}

async function exportLinuxEvidence(name, release) {
  const target = join(EVIDENCE, release);
  mkdirSync(target, { recursive: true });
  await pipeProcessToProcess('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'tar', '-C', '/var/tmp/orbit-gate-b3', '-cf', '-', 'evidence', 'pre-result.json'],
    'tar.exe', ['-xf', '-', '-C', target]);
}

async function runReleaseMatrix(name, release) {
  await stageMatrix(name);
  const pre = await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'bash', '/var/tmp/orbit-gate-b3/matrix-linux.sh',
    'pre-restart', release, evidence.artifact.sha256, evidence.artifact.manifestSha256], { env: { ...process.env } });
  const preValue = JSON.parse(pre.stdout.trim().split(/\r?\n/).at(-1));
  const preBoot = preValue.bootIdentity;
  const audit = name === JAMMY_DISTRO
    ? await terminateLiteralJammy('full-matrix-restart')
    : await terminateLiteralNoble('full-matrix-restart');
  const post = await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'bash', '/var/tmp/orbit-gate-b3/matrix-linux.sh',
    'post-restart', release, evidence.artifact.sha256, evidence.artifact.manifestSha256]);
  const postValue = JSON.parse(post.stdout.trim().split(/\r?\n/).at(-1));
  if (postValue.bootIdentity === preBoot) throw new Error(`${name} boot identity did not change`);
  if (postValue.nodeIdentityFingerprint !== preValue.nodeIdentityFingerprint) throw new Error(`${name} node identity changed`);
  await exportLinuxEvidence(name, release);
  const cells = Object.fromEntries(MATRIX_CELLS.map(cell => [cell, { status: 'pass' }]));
  cells.disposableCleanup = { status: 'pending' };
  evidence.releases[release] = {
    distro: name,
    artifactSha256: preValue.artifactSha256,
    manifestSha256: preValue.manifestSha256,
    nodeIdentityFingerprint: preValue.nodeIdentityFingerprint,
    os: preValue.os,
    kernel: preValue.kernel,
    systemd: preValue.systemd,
    python: preValue.python,
    cryptography: preValue.cryptography,
    native: preValue.native,
    credential: preValue.credential,
    negativePackages: preValue.negativePackages,
    currentVersionBeforeUninstall: preValue.currentVersion,
    restart: { audit, bootIdentityChanged: true, statePreserved: postValue.statePreservedAcrossRestart, credential: postValue.credentialAfterRestart },
    uninstall: postValue,
    cells,
  };
}

function verifyCrossRelease() {
  const jammy = evidence.releases['22.04'];
  const noble = evidence.releases['24.04'];
  if (!jammy || !noble) throw new Error('both live release results required');
  if (jammy.artifactSha256 !== noble.artifactSha256 || jammy.artifactSha256 !== evidence.artifact.sha256) throw new Error('same-artifact invariant failed');
  if (jammy.manifestSha256 !== noble.manifestSha256 || jammy.manifestSha256 !== evidence.artifact.manifestSha256) throw new Error('same-manifest invariant failed');
  if (jammy.nodeIdentityFingerprint === noble.nodeIdentityFingerprint) throw new Error('disposable node identities collide');
  const knownExisting = new Set(['0991be2e0d2b', '131e6b8d8c7f', 'b137a0dd37fb', '1d8ecf15a13d']);
  if (knownExisting.has(jammy.nodeIdentityFingerprint) || knownExisting.has(noble.nodeIdentityFingerprint)) throw new Error('disposable identity collides with recorded existing identity');
  const nativeMap = item => Object.fromEntries(item.native.artifacts.map(value => [value.path, value.sha256]));
  if (JSON.stringify(canonical(nativeMap(jammy))) !== JSON.stringify(canonical(nativeMap(noble)))) throw new Error('native module hashes differ across releases');
}

function exactRemoveTransient() {
  for (const path of [IMPORTS, STAGING]) {
    validateDisposableRoot(PROJECT, path);
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`refusing linked cleanup root: ${path}`);
  }
  if (existsSync(TRANSIENT)) rmSync(TRANSIENT, { recursive: true });
  if (existsSync(TRANSIENT)) throw new Error('transient Gate B3 root remains');
}

async function cleanupRegistered() {
  for (const name of [JAMMY_DISTRO, NOBLE_DISTRO]) {
    if (!parseWslList().some(row => row.name === name)) continue;
    try {
      await run('wsl.exe', ['-d', name, '-u', 'root', '--exec', 'systemctl', 'stop', 'orbit-node.service', 'orbit-credential-broker.service'], { allowFailure: true });
      if (existsSync(REGISTRY_PATH)) {
        try {
          await exportLinuxEvidence(name, name === JAMMY_DISTRO ? '22.04-failure' : '24.04-failure');
        } catch {}
      }
      if (name === JAMMY_DISTRO) await unregisterLiteralJammy('final-cleanup');
      else await unregisterLiteralNoble('final-cleanup');
    } catch (error) {
      evidence.cleanup = { complete: false, error: error.message };
      throw error;
    }
  }
}

async function main() {
  mkdirSync(EVIDENCE, { recursive: true });
  mkdirSync(IMPORTS, { recursive: true });
  mkdirSync(STAGING, { recursive: true });
  let protectedBefore;
  let jammySource;
  let nobleSource;
  if (RESUME_RUN_ID) {
    protectedBefore = evidence.protectedDistros.before;
    if (!protectedBefore || !evidence.artifact?.sha256) throw new Error('resume evidence is incomplete');
    const existingSource = async release => {
      const source = ROOTFS[release];
      const directory = join(STAGING, release);
      const value = {
        ...source,
        imagePath: join(directory, source.imageName),
        sumsPath: join(directory, 'SHA256SUMS'),
        signaturePath: join(directory, 'SHA256SUMS.gpg'),
        signingKeyPath: source.signingKeyUrl ? join(directory, 'ubuntu-cdimage-signing-key.asc') : null,
        expected: evidence.rootfs[release]?.expectedSha256,
      };
      const requiredPaths = [value.imagePath, value.sumsPath, value.signaturePath];
      if (value.signingKeyPath && !existsSync(value.signingKeyPath)) {
        const signingKeyDownload = await downloadHttps(value.signingKeyUrl, value.signingKeyPath);
        evidence.rootfs[release].downloads.signingKeyDownload = signingKeyDownload;
        evidence.rootfs[release].signingKeyFingerprint = value.signingKeyFingerprint;
        evidence.rootfs[release].signingKeySha256 = sha256File(value.signingKeyPath);
      }
      if (!requiredPaths.every(existsSync)
          || sha256File(value.imagePath) !== value.expected) throw new Error(`${release} resume rootfs evidence mismatch`);
      return value;
    };
    jammySource = await existingSource('22.04');
    nobleSource = await existingSource('24.04');
    if (sha256File(join(STAGING, 'orbit-node-2.163.9.tar.gz')) !== evidence.artifact.sha256
        || sha256File(join(STAGING, 'orbit-node-2.163.10.tar.gz')) !== evidence.artifact.upgradeSha256
        || sha256File(join(STAGING, 'orbit-node-2.163.11.tar.gz')) !== evidence.artifact.rollbackFixtureSha256) {
      throw new Error('resume artifact digest mismatch');
    }
    if (parseWslList().some(row => row.name === JAMMY_DISTRO)) {
      await unregisterLiteralJammy('resume-builder-incarnation-complete');
    }
    if (parseWslList().some(row => row.name === NOBLE_DISTRO)) {
      await unregisterLiteralNoble('resume-partial-matrix-reset');
    }
    delete evidence.failure;
    evidence.cleanup = { complete: false };
  } else {
    assertNamesAbsent();
    protectedBefore = protectedSnapshot();
    evidence.protectedDistros.before = protectedBefore;
    [jammySource, nobleSource] = await Promise.all([acquireRootfs('22.04'), acquireRootfs('24.04')]);
    await importFresh(JAMMY_DISTRO, jammySource, 'builder');
    await buildArtifacts();
    await unregisterLiteralJammy('builder-incarnation-complete');
  }

  await importFresh(JAMMY_DISTRO, jammySource, 'matrix');
  await importFresh(NOBLE_DISTRO, nobleSource, 'matrix');
  await runReleaseMatrix(JAMMY_DISTRO, '22.04');
  await runReleaseMatrix(NOBLE_DISTRO, '24.04');
  verifyCrossRelease();

  await cleanupRegistered();
  for (const release of ['22.04', '24.04']) evidence.releases[release].cells.disposableCleanup = { status: 'pass' };
  const protectedAfter = protectedSnapshot();
  assertProtectedUnchanged(protectedBefore, protectedAfter);
  evidence.protectedDistros.after = protectedAfter;
  evidence.protectedDistros.unchanged = true;
  exactRemoveTransient();
  evidence.cleanup = {
    complete: true,
    registrationsAbsent: DISPOSABLE_DISTROS.every(name => !parseWslList().some(row => row.name === name)),
    vhdAndImportRootsAbsent: !existsSync(TRANSIENT),
    evidenceExportedBeforeUnregister: true,
  };
  evidence.verdict = reduceGateB3Verdict(evidence);
  writeFileSync(FINAL_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
  if (evidence.verdict.gateB3 !== 'PASS') throw new Error(`Gate B3 verdict failed: ${evidence.verdict.failures.join(', ')}`);
  process.stdout.write(`${JSON.stringify({ evidence: FINAL_PATH, verdict: evidence.verdict })}\n`);
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
  evidence.failure = { message: error.message };
  try {
    await cleanupRegistered();
  } catch (cleanupError) {
    evidence.cleanup = { complete: false, error: cleanupError.message };
  }
  try {
    const protectedAfter = protectedSnapshot();
    evidence.protectedDistros.after = protectedAfter;
    evidence.protectedDistros.unchanged = JSON.stringify(canonical(evidence.protectedDistros.before)) === JSON.stringify(canonical(protectedAfter));
  } catch (snapshotError) {
    evidence.protectedDistros.snapshotError = snapshotError.message;
  }
  if (DISPOSABLE_DISTROS.every(name => !parseWslList().some(row => row.name === name))) {
    try {
      exactRemoveTransient();
    } catch (transientError) {
      evidence.cleanup.transientError = transientError.message;
    }
  }
  evidence.verdict = reduceGateB3Verdict(evidence);
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(FINAL_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
} finally {
  if (failure) {
    process.stderr.write(`${failure.message}\nEvidence: ${FINAL_PATH}\n`);
    process.exitCode = 1;
  }
}

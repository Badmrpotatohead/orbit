#!/usr/bin/env node
import { execFile, spawn } from '../../src/managed-child-process.js';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DISPOSABLE_DISTRO, PROTECTED_DISTRO } from './contract.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const STAGING = '/root/orbit-gate-b2a-staging';
const COMMAND_TIMEOUT = 20_000;

function decodeWsl(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return buffer.includes(0) ? buffer.toString('utf16le') : buffer.toString('utf8');
}

export function parseWslList(text) {
  const rows = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replaceAll('\0', '').trimEnd();
    if (!line.trim() || /^\s*NAME\s+STATE\s+VERSION/i.test(line)) continue;
    const match = /^\s*(\*)?\s*(.+?)\s{2,}(Running|Stopped)\s+([12])\s*$/i.exec(line);
    if (match) {
      rows.push({
        default: Boolean(match[1]),
        name: match[2].trim(),
        state: match[3].toUpperCase(),
        version: Number(match[4]),
      });
    }
  }
  return rows;
}

async function run(file, args, options = {}) {
  return execFileAsync(file, args, {
    encoding: options.encoding ?? 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: options.timeout ?? COMMAND_TIMEOUT,
    windowsHide: true,
  });
}

async function inventory() {
  const result = await run('wsl.exe', ['--list', '--verbose'], { encoding: 'buffer' });
  return parseWslList(decodeWsl(result.stdout));
}

function assertBoundary(rows, disposableState) {
  const disposable = rows.find((row) => row.name === DISPOSABLE_DISTRO);
  const protectedRow = rows.find((row) => row.name === PROTECTED_DISTRO);
  if (!disposable || disposable.version !== 2 || disposable.state !== disposableState) {
    throw new Error(`${DISPOSABLE_DISTRO} must be WSL2 and ${disposableState}`);
  }
  if (
    !protectedRow
    || protectedRow.version !== 2
    || protectedRow.state !== 'RUNNING'
    || !protectedRow.default
  ) {
    throw new Error(`${PROTECTED_DISTRO} must remain the running default WSL2 distro`);
  }
}

const PROTECTED_PROBE = [
  'import hashlib,json,os,pathlib',
  'def start(pid):',
  ' p=pathlib.Path(f"/proc/{pid}/stat").read_text(); t=p[p.rfind(")")+2:].split(); return f"{pid}:{t[19]}"',
  'anc=set(); p=os.getpid()',
  'while p>0 and p not in anc:',
  ' anc.add(p)',
  ' try:',
  '  s={x.split(":",1)[0]:x.split(":",1)[1].strip() for x in pathlib.Path(f"/proc/{p}/status").read_text().splitlines() if ":" in x}; p=int(s.get("PPid","0"))',
  ' except Exception: break',
  'procs=[]',
  'for e in pathlib.Path("/proc").iterdir():',
  ' if not e.name.isdigit() or int(e.name) in anc: continue',
  ' try:',
  '  comm=(e/"comm").read_text().strip()',
  '  if comm not in {"SessionLeader","(udev-worker)"} and not comm.startswith("Relay("): procs.append({"comm":comm,"start":start(int(e.name))})',
  ' except Exception: pass',
  'h=hashlib.sha256()',
  'for n in ["/etc/os-release","/etc/wsl.conf","/etc/fstab"]:',
  ' p=pathlib.Path(n); h.update(n.encode()); h.update(p.read_bytes() if p.exists() else b"<missing>")',
  'print(json.dumps({"pid1":start(1),"configuration":h.hexdigest(),"processes":sorted(procs,key=lambda x:x["start"])}))',
].join('\n');

export async function protectedSnapshot() {
  const result = await run('wsl.exe', [
    '-d', PROTECTED_DISTRO, '--exec', 'python3', '-c', PROTECTED_PROBE,
  ]);
  return JSON.parse(result.stdout.trim());
}

export function protectedComparison(before, after) {
  const afterProcesses = new Set(after.processes.map((item) => item.start));
  const missing = before.processes.filter((item) => !afterProcesses.has(item.start));
  const result = {
    baselineProcessesRetained: missing.length === 0,
    configuration: before.configuration === after.configuration,
    lifecycle: before.pid1 === after.pid1,
    missingBaselineProcesses: missing,
  };
  return {
    ...result,
    all: result.baselineProcessesRetained && result.configuration && result.lifecycle,
  };
}

async function writeStagedFile(name) {
  const content = await readFile(join(HERE, name));
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('wsl.exe', [
      '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec', 'python3', '-c',
      'import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_bytes(sys.stdin.buffer.read())',
      `${STAGING}/${name}`,
    ], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', rejectPromise);
    child.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`failed to stage ${name}: ${stderr.slice(-500)}`));
    });
    child.stdin.end(content);
  });
}

async function runLinux(name, args = [], timeout = 60_000) {
  const result = await run('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec',
    name.endsWith('.sh') ? 'bash' : 'python3',
    `${STAGING}/${name}`,
    ...args,
  ], { timeout });
  return result.stdout.trim();
}

async function verifyCleanup() {
  const code = [
    'import json,pathlib,pwd,subprocess',
    'paths=["/run/orbit-gate-b2a","/var/lib/orbit-gate-b2a","/etc/orbit-gate-b2a","/usr/local/lib/orbit-gate-b2a","/root/orbit-gate-b2a-staging"]',
    'users=[]',
    'for name in ["orbit-gate-b2a-broker","orbit-gate-b2a-client"]:',
    ' try: pwd.getpwnam(name); users.append(name)',
    ' except KeyError: pass',
    'anc=set(); current=pathlib.Path("/proc/self/status")',
    'pid=pathlib.Path("/proc/self").resolve().name',
    'while int(pid)>0 and pid not in anc:',
    ' anc.add(pid)',
    ' try:',
    '  status={line.split(":",1)[0]:line.split(":",1)[1].strip() for line in pathlib.Path(f"/proc/{pid}/status").read_text().splitlines() if ":" in line}; pid=status.get("PPid","0")',
    ' except Exception: break',
    'process=False',
    'for entry in pathlib.Path("/proc").iterdir():',
    ' if not entry.name.isdigit() or entry.name in anc: continue',
    ' try:',
    '  args=(entry/"cmdline").read_bytes().split(bytes([0])); process=process or any(arg==b"/usr/local/lib/orbit-gate-b2a/broker.py" for arg in args)',
    ' except Exception: pass',
    'print(json.dumps({"paths":[p for p in paths if pathlib.Path(p).exists()],"users":users,"process":process}))',
  ].join('\n');
  const result = await run('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec', 'python3', '-c', code,
  ]);
  return JSON.parse(result.stdout.trim());
}

async function main() {
  const starting = await inventory();
  assertBoundary(starting, 'STOPPED');
  const protectedBefore = await protectedSnapshot();
  let provisioned = false;
  let phase1;
  let phase2;
  let terminationAudit;
  try {
    await run('wsl.exe', [
      '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec',
      'install', '-d', '-m', '0700', STAGING,
    ]);
    for (const name of [
      'broker.py',
      'client.py',
      'orbit-gate-b2a.service',
      'provision-linux.sh',
      'cleanup-linux.sh',
      'safety-audit.py',
      'live-test.py',
    ]) {
      await writeStagedFile(name);
    }
    await run('wsl.exe', [
      '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec',
      'chmod', '0700',
      `${STAGING}/provision-linux.sh`,
      `${STAGING}/cleanup-linux.sh`,
      `${STAGING}/safety-audit.py`,
      `${STAGING}/live-test.py`,
    ]);
    await runLinux('provision-linux.sh');
    provisioned = true;
    phase1 = JSON.parse(await runLinux('live-test.py', ['phase1'], 120_000));
    terminationAudit = JSON.parse(await runLinux('safety-audit.py'));
    if (!terminationAudit.pass) {
      throw new Error(`termination safety audit failed: ${JSON.stringify(terminationAudit)}`);
    }

    await run('wsl.exe', ['--terminate', DISPOSABLE_DISTRO]);
    assertBoundary(await inventory(), 'STOPPED');

    await run('wsl.exe', [
      '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec',
      'systemctl', 'is-active', '--quiet', 'orbit-gate-b2a.service',
    ], { timeout: 20_000 });
    phase2 = JSON.parse(await runLinux('live-test.py', ['phase2'], 60_000));
    if (phase1.lifecycleDigest !== phase2.lifecycleDigest) {
      throw new Error('post-WSL-restart credential digest changed');
    }
  } finally {
    if (provisioned) {
      try {
        await runLinux('cleanup-linux.sh', [], 30_000);
      } catch (error) {
        process.stderr.write(`cleanup failure: ${error.message}\n`);
      }
    }
  }

  const cleanup = await verifyCleanup();
  const finalAuditSource = await readFile(join(HERE, 'safety-audit.py'));
  const finalAudit = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('wsl.exe', [
      '-d', DISPOSABLE_DISTRO, '-u', 'root', '--exec', 'python3', '-',
    ], { shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (value) => { stdout += value; });
    child.stderr.on('data', (value) => { stderr += value; });
    child.on('exit', (code) => {
      if (code === 0) resolvePromise(JSON.parse(stdout.trim()));
      else rejectPromise(new Error(`final safety audit failed: ${stderr || stdout}`));
    });
    child.stdin.end(finalAuditSource);
  });
  const protectedAfter = await protectedSnapshot();
  const protectedEvidence = protectedComparison(protectedBefore, protectedAfter);
  const result = {
    cleanup,
    finalAudit,
    phase1,
    phase2,
    protectedDistroEvidence: protectedEvidence,
    protectedDistroUnchanged: protectedEvidence.all,
    terminationAudit,
    verdict: (
      phase1.authorizedFreshProcessGet
      && phase1.brokerRestarted
      && phase2.postWslRestartFreshProcessGet
      && phase2.deleted
      && phase2.freshProcessAbsent
      && cleanup.paths.length === 0
      && cleanup.users.length === 0
      && cleanup.process === false
      && finalAudit.pass
      && protectedEvidence.all
    ) ? 'PASS' : 'FAIL',
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.verdict !== 'PASS') process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}

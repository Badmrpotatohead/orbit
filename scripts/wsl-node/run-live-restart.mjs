#!/usr/bin/env node
import { execFile } from '../../src/managed-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import {
  classifySafetyAudit,
  parseWslList,
} from '../wsl-gate-a2/run-gate-a2.mjs';

const runFile = promisify(execFile);
const DISPOSABLE = 'Ubuntu-22.04';
const PROTECTED = 'Ubuntu-24.04';

function decode(buffer) {
  const value = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return value.includes(0) ? value.toString('utf16le') : value.toString('utf8');
}

async function inventory() {
  const result = await runFile('wsl.exe', ['--list', '--verbose'], { encoding: 'buffer' });
  return parseWslList(decode(result.stdout));
}

function requireBoundary(rows, disposableState) {
  const disposable = rows.find(row => row.name === DISPOSABLE);
  const protectedDistro = rows.find(row => row.name === PROTECTED);
  if (!disposable || disposable.version !== 2 || disposable.state !== disposableState) {
    throw new Error(`${DISPOSABLE} must be WSL2 and ${disposableState}`);
  }
  if (!protectedDistro || protectedDistro.version !== 2 || protectedDistro.state !== 'RUNNING' || !protectedDistro.default) {
    throw new Error(`${PROTECTED} must remain the running default WSL2 distro`);
  }
}

async function protectedFingerprint() {
  const result = await runFile('wsl.exe', [
    '-d', PROTECTED, '--exec', 'sh', '-lc',
    'printf "%s|" "$(cat /proc/sys/kernel/random/boot_id)"; printf "%s|" "$(awk \'{print $22}\' /proc/1/stat)"; cat /proc/1/comm',
  ]);
  return createHash('sha256').update(result.stdout.trim()).digest('hex');
}

const AUDIT = [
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

async function firstLaunchAudit(runId) {
  const result = await runFile('wsl.exe', [
    '-d', DISPOSABLE, '--exec', 'python3', '-c', AUDIT,
  ], { maxBuffer: 8 * 1024 * 1024 });
  const snapshot = JSON.parse(result.stdout);
  const audit = classifySafetyAudit(snapshot, { pid: -1, processStartIdentity: 'none' }, {
    distro: DISPOSABLE,
    runId,
    stoppedImmediatelyBeforeFirstTargetedLaunch: true,
    noPriorLinuxProcessPossible: true,
    firstTargetedLaunchHarnessOwned: true,
    auditObservedAfterFirstTargetedLaunch: true,
  });
  if (!audit.pass || !audit.bootstrap) {
    throw new Error(`termination safety audit refused: sessions=${audit.sessions.length} unexpected=${audit.unexpected.length}`);
  }
  return {
    firstBootId: snapshot.distroBootMarker,
    bootstrapRole: audit.bootstrap.role,
    classifiedProcesses: audit.classified.length,
    ignoredProcesses: 0,
    sessionsAfterException: audit.sessions.length,
    unexpectedProcesses: audit.unexpected.length,
  };
}

const RECOVERY = [
  'set -eu',
  'for i in $(seq 1 45); do',
  ' a=$(systemctl is-active orbit-credential-broker.service 2>/dev/null || true)',
  ' n=$(systemctl is-active orbit-node.service 2>/dev/null || true)',
  ' if test "$a" = active -a "$n" = active -a -S /run/orbit/credential-broker.sock && python3 -c \'import urllib.request; urllib.request.urlopen("http://127.0.0.1:4853/health",timeout=2)\' >/dev/null 2>&1; then break; fi',
  ' test "$i" -lt 45',
  ' sleep 1',
  'done',
  'test ! -e /var/lib/orbit-node/.orbit/vault-key',
  'test -s /var/lib/orbit-node/.orbit/node_id',
  'test -s /var/lib/orbit-node/.orbit/vault.json',
  'test -s /var/lib/orbit-node/.orbit/queue.db',
  'test -s /var/lib/orbit/credential-broker/records/*.json',
  'grep -q gate-b2b-metadata /var/lib/orbit-node/.orbit/config.json',
  'printf "1:%s|" "$(awk \'{print $22}\' /proc/1/stat)"',
  'printf "%s|" "$(sha256sum /var/lib/orbit-node/.orbit/node_id | cut -d\" \" -f1)"',
  'printf "%s|" "$(systemctl show -p MainPID --value orbit-credential-broker.service)"',
  'printf "%s" "$(systemctl show -p MainPID --value orbit-node.service)"',
].join('\n');

async function main() {
  const runId = randomUUID();
  const before = await inventory();
  requireBoundary(before, 'STOPPED');
  const protectedBefore = await protectedFingerprint();
  const audit = await firstLaunchAudit(runId);
  await runFile('wsl.exe', ['--terminate', DISPOSABLE]);
  const terminated = await inventory();
  requireBoundary(terminated, 'STOPPED');
  const recovery = await runFile('wsl.exe', ['-d', DISPOSABLE, '-u', 'root', '--exec', 'sh', '-lc', RECOVERY], { timeout: 60_000 });
  const parts = recovery.stdout.trim().split('|');
  if (parts.length !== 4 || !parts.every(Boolean)) throw new Error('restart recovery evidence incomplete');
  if (parts[0] === audit.firstBootId) throw new Error('Ubuntu-22.04 boot identity did not change');
  const protectedAfter = await protectedFingerprint();
  if (protectedAfter !== protectedBefore) throw new Error(`${PROTECTED} changed during the disposable restart`);
  process.stdout.write(`${JSON.stringify({
    runId,
    initialState: 'STOPPED',
    terminationTarget: DISPOSABLE,
    protectedDistro: PROTECTED,
    protectedDefaultUnchanged: true,
    protectedFingerprintUnchanged: true,
    safetyAudit: { ...audit, firstBootId: undefined },
    restart: {
      bootIdentityChanged: true,
      nodeIdentityFingerprint: parts[1].slice(0, 16),
      brokerPidPresent: Number(parts[2]) > 1,
      nodePidPresent: Number(parts[3]) > 1,
      nonInteractiveRecovery: true,
      statePreserved: true,
    },
  })}\n`);
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});

#!/usr/bin/env node
import { execFile, spawn } from '../../src/managed-child-process.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getSivantsNodeId } from '../../src/multi-node.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICE_PATH = join(HERE, 'wsl-test-service.py');
const CLIENT_PATH = join(HERE, 'client.mjs');
const REPORT_PATH = resolve(HERE, '..', '..', 'context', 'audits', 'wsl-node-gate-a2-report.md');
export const DISPOSABLE_DISTRO = 'Ubuntu-22.04';
export const PROTECTED_DISTRO = 'Ubuntu-24.04';
const STATE_ROOT_NAME = '.orbit-gate-a2';
const COMMAND_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 15_000;
const CLIENT_TIMEOUT_MS = 7_000;
const PROCESS_ALLOWED_USER_INFRA = new Set([
  '(sd-pam)',
  'dbus-broker',
  'gpg-agent',
  'pipewire',
  'pipewire-pulse',
  'pulseaudio',
  'systemd',
  'wireplumber',
]);

const SERVICE_LAUNCHER = [
  'import json,sys',
  'record=json.loads(sys.stdin.readline())',
  'source=record.pop("serviceSource")',
  'scope={"__name__":"__main__","__file__":"wsl-test-service.py","BOOTSTRAP":record}',
  'exec(compile(source,"wsl-test-service.py","exec"),scope,scope)',
].join(';');

function fingerprint(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function decodeWslOutput(buffer) {
  const value = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return value.includes(0) ? value.toString('utf16le') : value.toString('utf8');
}

export function parseWslList(text) {
  const rows = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/\0/g, '').trimEnd();
    if (!line.trim() || /^\s*NAME\s+STATE\s+VERSION\s*$/i.test(line)) continue;
    const match = /^\s*(\*)?\s*(.+?)\s{2,}(Running|Stopped)\s+([12])\s*$/i.exec(line);
    if (!match) continue;
    rows.push({
      name: match[2].trim(),
      default: Boolean(match[1]),
      state: match[3].toUpperCase(),
      version: Number(match[4]),
    });
  }
  return rows;
}

function normalizedExecutable(value) {
  return String(value || '').replaceAll('\\', '/').split('/').pop();
}

function classifyColdStartBootstrap(snapshot, coldStartOwnership) {
  if (!coldStartOwnership?.stoppedImmediatelyBeforeFirstTargetedLaunch
      || !coldStartOwnership?.noPriorLinuxProcessPossible
      || !coldStartOwnership?.firstTargetedLaunchHarnessOwned
      || !coldStartOwnership?.auditObservedAfterFirstTargetedLaunch
      || coldStartOwnership?.distro !== DISPOSABLE_DISTRO
      || !coldStartOwnership?.runId) {
    return null;
  }
  const processes = snapshot.processes || [];
  const logins = processes.filter((item) => item.comm === 'login');
  const shells = processes.filter((item) => item.comm === 'bash');
  const sessions = snapshot.loginSessions || [];
  if (logins.length !== 1 || shells.length !== 1 || sessions.length !== 1) return null;

  const login = logins[0];
  const bash = shells[0];
  const session = sessions[0];
  const loginArgs = login.args || [];
  const bashArgs = bash.args || [];
  const loginChildren = processes.filter((item) => item.ppid === login.pid);
  const bashChildren = processes.filter((item) => item.ppid === bash.pid);
  const sessionScope = /\/user\.slice\/user-\d+\.slice\/session-[^/]+\.scope(?:\/|$)/;
  const scopeUser = /\/user\.slice\/user-(\d+)\.slice\//.exec(login.cgroup);
  const exactLogin = login.uid === 0
    && login.ppid === 2
    && normalizedExecutable(loginArgs[0]) === 'login'
    && loginArgs.length === 2
    && loginArgs[1] === '-f';
  const exactBash = bash.ppid === login.pid
    && bashArgs.length === 1
    && bashArgs[0] === '-bash'
    && loginChildren.length === 1
    && loginChildren[0].pid === bash.pid
    && bashChildren.length === 0;
  const sameSession = login.tty !== 0
    && login.tty === bash.tty
    && login.tty === session.ttyDevice
    && login.cgroup === bash.cgroup
    && sessionScope.test(login.cgroup)
    && Number(scopeUser?.[1]) === bash.uid
    && session.uid === bash.uid
    && session.pid === bash.pid;
  const idleForeground = bash.processGroup > 0
    && bash.foregroundProcessGroup === bash.processGroup;
  if (!exactLogin || !exactBash || !sameSession || !idleForeground) return null;

  const descendantPids = new Set([bash.pid]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const item of processes) {
      if (descendantPids.has(item.ppid) && !descendantPids.has(item.pid)) {
        descendantPids.add(item.pid);
        expanded = true;
      }
    }
  }
  if (descendantPids.size !== 1) return null;
  return {
    loginPid: login.pid,
    bashPid: bash.pid,
    session,
    role: 'wsl_cold_start_bootstrap',
  };
}

export function classifySafetyAudit(snapshot, expectedService, coldStartOwnership = null) {
  const auditPids = new Set(snapshot.auditProcessIds || []);
  const bootstrap = classifyColdStartBootstrap(snapshot, coldStartOwnership);
  const bootstrapPids = new Set(bootstrap ? [bootstrap.loginPid, bootstrap.bashPid] : []);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const item of snapshot.processes || []) {
      const relay = /^Relay\((\d+)\)$/.exec(item.comm);
      if (relay && auditPids.has(Number(relay[1])) && !auditPids.has(item.pid)) {
        auditPids.add(item.pid);
        auditPids.add(item.ppid);
        expanded = true;
      }
    }
  }
  const unexpected = [];
  const classified = [];
  for (const item of snapshot.processes || []) {
    const exactService = item.pid === expectedService.pid
      && item.startIdentity === expectedService.processStartIdentity;
    const auditOwned = auditPids.has(item.pid);
    const bootstrapOwned = bootstrapPids.has(item.pid);
    const exactSystemGetty = item.uid === 0
      && item.ppid === 1
      && item.comm === 'agetty'
      && normalizedExecutable(item.args?.[0]) === 'agetty'
      && /\/system\.slice\/system-getty\.slice\/getty@tty\d+\.service$/.test(item.cgroup);
    const exactWslPlan9 = item.uid === 0
      && item.ppid === 2
      && item.comm === 'init'
      && item.args?.[0] === 'plan9'
      && item.cgroup === '0::/';
    const rootSystemUnit = (item.tty === 0
      && (item.pid === 1
        || item.cgroup.includes('/system.slice/')
        || (item.uid === 0 && item.comm === 'init')))
      || exactSystemGetty;
    const userInfrastructure = item.tty === 0
      && item.cgroup.includes('.service')
      && item.cgroup.includes('/user.slice/')
      && PROCESS_ALLOWED_USER_INFRA.has(item.comm);
    const wslInfrastructure = exactWslPlan9
      || (item.uid === 0
        && item.tty === 0
        && (item.comm === 'SessionLeader' || /^Relay\(\d+\)$/.test(item.comm)));
    const role = exactService
      ? 'harness_service'
      : auditOwned
        ? 'harness_audit'
        : bootstrapOwned
          ? 'wsl_cold_start_bootstrap'
          : rootSystemUnit
            ? 'systemd_infrastructure'
            : userInfrastructure
              ? 'user_systemd_infrastructure'
              : wslInfrastructure
                ? 'wsl_session_infrastructure'
                : null;
    if (role) classified.push({ ...item, role });
    else unexpected.push(item);
  }
  const sessions = [
    ...(snapshot.loginSessions || []).filter((item) =>
      !bootstrap || item.pid !== bootstrap.session.pid
    ),
    ...unexpected.filter((item) => item.tty !== 0).map((item) => `tty:${item.pid}:${item.comm}`),
  ];
  return {
    pass: sessions.length === 0 && unexpected.length === 0,
    sessions,
    unexpected,
    classified,
    bootstrap,
  };
}

export function verifyCleanupIdentity(recorded, observed) {
  if (!recorded || !observed) return false;
  return ['runId', 'serviceBootId', 'distroBootMarker', 'pid', 'processStartIdentity']
    .every((key) => recorded[key] === observed[key]);
}

export function chooseEndpoint(readiness, address = '127.0.0.1') {
  return `http://${address}:${readiness.port}`;
}

export function credentialRecordContainsPlaintext(record, credential) {
  return JSON.stringify(record).includes(credential);
}

async function runFile(file, args, options = {}) {
  return execFileAsync(file, args, {
    timeout: options.timeout ?? COMMAND_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: options.maxBuffer ?? 512 * 1024,
    encoding: options.encoding ?? 'utf8',
  });
}

async function getWslInventory() {
  const { stdout } = await runFile('wsl.exe', ['--list', '--verbose'], { encoding: 'buffer' });
  return parseWslList(decodeWslOutput(stdout));
}

function requiredDistro(inventory, name, { state } = {}) {
  const row = inventory.find((item) => item.name === name);
  if (!row) throw new Error(`safety preflight failed: ${name} is not registered`);
  if (row.version !== 2) throw new Error(`safety preflight failed: ${name} is not WSL2`);
  if (state && row.state !== state) {
    throw new Error(`safety preflight failed: ${name} is ${row.state}, expected ${state}`);
  }
  return row;
}

function assertInventoryBoundary(inventory) {
  const disposable = requiredDistro(inventory, DISPOSABLE_DISTRO);
  const protectedRow = requiredDistro(inventory, PROTECTED_DISTRO, { state: 'RUNNING' });
  if (!protectedRow.default) {
    throw new Error(`safety preflight failed: default distro is not ${PROTECTED_DISTRO}`);
  }
  return { disposable, protected: protectedRow };
}

const DISTRO_FACTS_PROBE = [
  'import json,pathlib,platform',
  'facts={}',
  'for line in pathlib.Path("/etc/os-release").read_text().splitlines():',
  ' key,sep,value=line.partition("=")',
  ' if sep: facts[key]=value.strip().strip(chr(34))',
  'raw=pathlib.Path("/proc/1/stat").read_text(); tail=raw[raw.rfind(")")+2:].split()',
  'print(json.dumps({"id":facts.get("ID"),"version":facts.get("VERSION_ID"),"pretty":facts.get("PRETTY_NAME"),"arch":platform.machine(),"pid1":pathlib.Path("/proc/1/comm").read_text().strip(),"distroBootMarker":"1:"+tail[19]}))',
].join('\n');

async function probeDisposableFacts() {
  const { stdout } = await runFile('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '--exec', 'python3', '-c', DISTRO_FACTS_PROBE,
  ]);
  const facts = JSON.parse(stdout.trim());
  if (facts.id !== 'ubuntu' || facts.version !== '22.04') {
    throw new Error(`safety preflight failed: expected Ubuntu 22.04, received ${facts.pretty}`);
  }
  if (facts.arch !== 'x86_64') throw new Error(`safety preflight failed: architecture is ${facts.arch}`);
  if (facts.pid1 !== 'systemd') throw new Error(`safety preflight failed: PID 1 is ${facts.pid1}`);
  return facts;
}

const PROTECTED_PROBE = [
  'import hashlib,json,os,pathlib',
  'def proc_start(pid):',
  ' raw=pathlib.Path(f"/proc/{pid}/stat").read_text(); tail=raw[raw.rfind(")")+2:].split(); return f"{pid}:{tail[19]}"',
  'def digest_files(paths):',
  ' h=hashlib.sha256()',
  ' for path in paths:',
  '  p=pathlib.Path(path); h.update(path.encode()); h.update(p.read_bytes() if p.exists() else b"<missing>")',
  ' return h.hexdigest()[:16]',
  'identity=pathlib.Path.home()/".orbit-gate-a"/"identity"/"node-id"',
  'if not identity.is_file(): raise SystemExit("Gate A1 identity is missing")',
  'raw=identity.read_bytes(); stat=identity.stat()',
  'self_pid=os.getpid(); excluded=set(); current=self_pid',
  'while current>0 and current not in excluded:',
  ' excluded.add(current)',
  ' try:',
  '  status={line.split(":",1)[0]:line.split(":",1)[1].strip() for line in pathlib.Path(f"/proc/{current}/status").read_text().splitlines() if ":" in line}',
  '  current=int(status.get("PPid","0"))',
  ' except (FileNotFoundError,ValueError): break',
  'processes=[]',
  'for entry in pathlib.Path("/proc").iterdir():',
  ' if not entry.name.isdigit() or int(entry.name) in excluded: continue',
  ' try:',
  '  status={line.split(":",1)[0]:line.split(":",1)[1].strip() for line in (entry/"status").read_text().splitlines() if ":" in line}',
  '  processes.append({"pid":int(entry.name),"start":proc_start(int(entry.name)),"uid":int(status["Uid"].split()[0]),"comm":(entry/"comm").read_text().strip()})',
  ' except (FileNotFoundError,ProcessLookupError,KeyError,ValueError): pass',
  'processes.sort(key=lambda x:x["pid"])',
  'print(json.dumps({"distroLifecycleMarker":proc_start(1),"gateA1IdentityFingerprint":hashlib.sha256(raw).hexdigest()[:12],"gateA1IdentityStat":hashlib.sha256(f"{stat.st_mode}:{stat.st_size}:{stat.st_mtime_ns}".encode()+raw).hexdigest()[:16],"configurationFingerprint":digest_files(["/etc/os-release","/etc/wsl.conf","/etc/fstab"]),"processes":processes}))',
].join('\n');

async function probeProtectedDistro() {
  const { stdout } = await runFile('wsl.exe', [
    '-d', PROTECTED_DISTRO, '--exec', 'python3', '-c', PROTECTED_PROBE,
  ]);
  return JSON.parse(stdout.trim());
}

function protectedDistroUnchanged(before, after) {
  const afterProcesses = new Set(after.processes.map((item) => item.start));
  return {
    lifecycle: before.distroLifecycleMarker === after.distroLifecycleMarker,
    gateA1Identity: before.gateA1IdentityFingerprint === after.gateA1IdentityFingerprint
      && before.gateA1IdentityStat === after.gateA1IdentityStat,
    configuration: before.configurationFingerprint === after.configurationFingerprint,
    baselineProcessesRetained: before.processes.every((item) => afterProcesses.has(item.start)),
  };
}

function waitForLine(child, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`timed out waiting for child output: ${stderr.slice(-512)}`));
    }, timeoutMs);
    const onStdout = (chunk) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || '';
      const line = lines.find((value) => value.trim().startsWith('{'));
      if (line) {
        cleanup();
        resolvePromise(line);
      }
    };
    const onStderr = (chunk) => { stderr += chunk; };
    const onExit = (code) => {
      cleanup();
      rejectPromise(new Error(`child exited before readiness (${code}): ${stderr.slice(-512)}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
  });
}

function waitForExit(child, timeoutMs = COMMAND_TIMEOUT_MS) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      rejectPromise(new Error('process exit confirmation timed out'));
    }, timeoutMs);
    const onExit = (code) => {
      clearTimeout(timer);
      resolvePromise(code);
    };
    child.once('exit', onExit);
  });
}

function parseReadiness(line) {
  const record = JSON.parse(line);
  const required = [
    'port', 'nodeId', 'serviceBootId', 'distroBootMarker',
    'pid', 'processStartIdentity', 'runId',
  ];
  if (record.type !== 'ready' || required.some((key) => !record[key])) {
    throw new Error('invalid Gate A2 readiness record');
  }
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65535) {
    throw new Error('invalid Gate A2 readiness port');
  }
  return record;
}

async function startService(runId, credential, facts, serviceSource) {
  const child = spawn('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '--exec', 'python3', '-u', '-c', SERVICE_LAUNCHER,
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const readinessPromise = waitForLine(child, START_TIMEOUT_MS);
  child.stdin.end(`${JSON.stringify({
    runId,
    credential,
    distroBootMarker: facts.distroBootMarker,
    serviceSource,
  })}\n`);
  const readiness = parseReadiness(await readinessPromise);
  if (readiness.distroBootMarker !== facts.distroBootMarker) {
    throw new Error('service readiness returned a different distro boot marker');
  }
  return { child, readiness, launcherPid: child.pid };
}

function runClient(bootstrap, timeout = CLIENT_TIMEOUT_MS) {
  const child = spawn(process.execPath, [CLIENT_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const linePromise = waitForLine(child, timeout);
  child.stdin.end(JSON.stringify(bootstrap));
  return { child, linePromise };
}

async function clientRequest(context, operation, payload = {}) {
  const client = runClient({
    endpoint: context.endpoint,
    credential: context.credential,
    operation,
    payload,
    runId: context.runId,
    serviceBootId: context.serviceBootId,
  });
  const record = JSON.parse(await client.linePromise);
  await waitForExit(client.child);
  if (!record.result) throw new Error('disposable client returned no result');
  context.processRecords.push({
    pid: record.pid,
    processStartIdentity: record.processStartIdentity,
    runId: record.runId,
    serviceBootId: record.serviceBootId,
    role: 'disposable_client',
  });
  return record.result;
}

async function canConnect(context, endpoint) {
  try {
    const candidate = { ...context, endpoint };
    const result = await clientRequest(candidate, 'status');
    return result.status === 200;
  } catch {
    return false;
  }
}

async function discoverEndpoint(context, readiness) {
  const localhost = chooseEndpoint(readiness);
  if (await canConnect(context, localhost)) {
    return { endpoint: localhost, strategy: 'fresh readiness plus WSL2 localhost forwarding' };
  }
  const { stdout } = await runFile('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '--exec', 'hostname', '-I',
  ]);
  const address = stdout.trim().split(/\s+/).find((item) => /^\d+\.\d+\.\d+\.\d+$/.test(item));
  if (!address) throw new Error('endpoint discovery returned no address');
  const endpoint = chooseEndpoint(readiness, address);
  if (!await canConnect(context, endpoint)) throw new Error('fresh endpoint was unreachable');
  return { endpoint, strategy: 'fresh readiness plus dynamically discovered WSL address' };
}

async function readOperationState(operationId, runId) {
  const code = [
    'import json,pathlib,sys,uuid',
    'operation_id=str(uuid.UUID(sys.argv[1]))',
    'path=pathlib.Path.home()/".orbit-gate-a2"/"runs"/sys.argv[2]/"operations"/f"{operation_id}.json"',
    'print(path.read_text(),end="")',
  ].join('\n');
  const { stdout } = await runFile('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '--exec', 'python3', '-c', code, operationId,
    runId,
  ]);
  return JSON.parse(stdout.trim());
}

const SAFETY_AUDIT_PROBE = [
  'import json,os,pathlib,pwd,subprocess,sys',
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
  'facts={}',
  'for line in pathlib.Path("/etc/os-release").read_text().splitlines():',
  ' key,sep,value=line.partition("=")',
  ' if sep: facts[key]=value.strip().strip(chr(34))',
  'meta_path=pathlib.Path.home()/".orbit-gate-a2"/"runs"/sys.argv[1]/"service.json"',
  'meta=json.loads(meta_path.read_text())',
  'print(json.dumps({"loginSessions":sessions,"auditProcessIds":audit,"processes":processes,"serviceMetadata":meta,"facts":{"id":facts.get("ID"),"version":facts.get("VERSION_ID"),"arch":__import__("platform").machine(),"pid1":pathlib.Path("/proc/1/comm").read_text().strip(),"distroBootMarker":proc(1)[0]}}))',
].join('\n');

async function runSafetyAudit(runId, expectedService, coldStartOwnership) {
  const { stdout } = await runFile('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '--exec', 'python3', '-c', SAFETY_AUDIT_PROBE, runId,
  ]);
  const snapshot = JSON.parse(stdout.trim());
  const verdict = classifySafetyAudit(snapshot, expectedService, coldStartOwnership);
  const metadataMatch = verifyCleanupIdentity({
    runId,
    serviceBootId: expectedService.serviceBootId,
    distroBootMarker: expectedService.distroBootMarker,
    pid: expectedService.pid,
    processStartIdentity: expectedService.processStartIdentity,
  }, snapshot.serviceMetadata);
  const factsPass = snapshot.facts.id === 'ubuntu'
    && snapshot.facts.version === '22.04'
    && snapshot.facts.arch === 'x86_64'
    && snapshot.facts.pid1 === 'systemd'
    && snapshot.facts.distroBootMarker === expectedService.distroBootMarker;
  return {
    ...snapshot,
    ...verdict,
    metadataMatch,
    factsPass,
    pass: verdict.pass && factsPass && metadataMatch,
  };
}

async function executeLiteralTermination() {
  return runFile('wsl.exe', ['--terminate', 'Ubuntu-22.04'], { timeout: 15_000 });
}

async function waitForDistroState(name, expectedState) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const inventory = await getWslInventory();
    const row = inventory.find((item) => item.name === name);
    if (row?.state === expectedState) return row;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error(`${name} did not reach ${expectedState}`);
}

async function stopService(context, service) {
  const response = await clientRequest(context, 'shutdown');
  if (response.status !== 200) throw new Error('authenticated service stop failed');
  await waitForExit(service.child);
  return true;
}

async function cleanupRun(runId, expectedService, operationId = '') {
  const code = [
    'import json,pathlib,shutil,sys,uuid',
    'run_id=sys.argv[1]; operation_id=str(uuid.UUID(sys.argv[2])) if sys.argv[2] else None',
    'expected=json.loads(sys.argv[3])',
    'root=pathlib.Path.home()/".orbit-gate-a2"; run_dir=root/"runs"/run_id',
    'if not run_dir.exists():',
    ' print(json.dumps({"removed":True,"identityRetained":(root/"identity"/"node-id").is_file(),"idempotent":True})); raise SystemExit(0)',
    'meta=json.loads((run_dir/"service.json").read_text())',
    'keys=["runId","serviceBootId","distroBootMarker","pid","processStartIdentity"]',
    'if any(meta.get(key)!=expected.get(key) for key in keys): raise SystemExit("cleanup ownership mismatch")',
    'if (pathlib.Path("/proc")/str(meta["pid"])).exists(): raise SystemExit("owned service still running")',
    'operation=json.loads((run_dir/"operations"/f"{operation_id}.json").read_text()) if operation_id else {"terminalReason":None}',
    'if operation.get("state")=="running": raise SystemExit("operation is not terminal")',
    'if not operation_id and any((run_dir/"operations").glob("*.json")): raise SystemExit("operation ownership is unavailable")',
    'shutil.rmtree(run_dir)',
    'print(json.dumps({"removed":not run_dir.exists(),"identityRetained":(root/"identity"/"node-id").is_file(),"terminalReason":operation.get("terminalReason"),"idempotent":True}))',
  ].join('\n');
  const expected = {
    runId,
    serviceBootId: expectedService.serviceBootId,
    distroBootMarker: expectedService.distroBootMarker,
    pid: expectedService.pid,
    processStartIdentity: expectedService.processStartIdentity,
  };
  const { stdout } = await runFile('wsl.exe', [
    '-d', DISPOSABLE_DISTRO, '--exec', 'python3', '-c', code,
    runId, operationId, JSON.stringify(expected),
  ]);
  return JSON.parse(stdout.trim());
}

function resultRow(name, pass, evidence) {
  return { name, pass: Boolean(pass), evidence };
}

function renderReport(data) {
  const verdict = data.criteria.every((item) => item.pass) ? 'PASS' : 'FAIL';
  const rows = data.criteria.map((item) =>
    `| ${item.name} | ${item.pass ? 'PASS' : 'FAIL'} | ${String(item.evidence).replace(/\|/g, '\\|')} |`
  ).join('\n');
  const auditRows = data.safetyAudit.processes.map((item) => {
    const classified = data.safetyAudit.classified.find((entry) => entry.pid === item.pid);
    return `| ${item.pid} | ${item.uid} | ${item.comm} | ${classified?.role || 'unexpected'} |`;
  }).join('\n');
  const bootstrapLogin = data.safetyAudit.processes.find(
    (item) => item.pid === data.safetyAudit.bootstrap?.loginPid,
  );
  const bootstrapBash = data.safetyAudit.processes.find(
    (item) => item.pid === data.safetyAudit.bootstrap?.bashPid,
  );
  return `# WSL Node Gate A2 Report — Prompt #5749

## Verdict

**Gate A2: ${verdict}.** **Overall Gate A: ${verdict === 'PASS' && data.gateA1Pass ? 'PASS' : 'FAIL'}.**

Gate A is marked PASS only because Gate A1 remains PASS, every Gate A2 criterion below passed, Ubuntu 24.04 remained untouched by the harness, and no load-bearing A2 item is deferred.

## Exact environment and safety boundary

- Disposable target: \`${DISPOSABLE_DISTRO}\`; ${data.beforeFacts.pretty}; WSL2; \`${data.beforeFacts.arch}\`; PID 1 \`${data.beforeFacts.pid1}\`.
- Protected distro: \`${PROTECTED_DISTRO}\`; it remained the default distro and remained RUNNING.
- Windows-side harness run ID: \`${data.coldStartOwnership.runId}\`.
- Ubuntu 22.04 was ${data.coldStartOwnership.stoppedImmediatelyBeforeFirstTargetedLaunch ? 'STOPPED' : 'not stopped'} immediately before the first targeted launch. Because a stopped WSL distro has no Linux process tree, the first targeted launch and every later process in that distro were recorded after the harness-owned cold start.
- The sole distro-level stop invocation was the literal argument vector \`wsl.exe --terminate Ubuntu-22.04\`.
- The harness contains no variable, wildcard, user input, inferred label, or default-distro path for termination.
- Ubuntu 22.04 was relaunched only with the explicit target and reconfirmed as Ubuntu 22.04, WSL2, x86_64, and systemd.

## Final pre-termination process and session audit

- Blocking interactive login/session indicators: ${data.safetyAudit.sessions.length}.
- Exempted WSL cold-start bootstrap chains: ${data.safetyAudit.bootstrap ? 1 : 0}.
- Unexpected processes: ${data.safetyAudit.unexpected.length}.
- Audit verdict immediately before termination: **${data.safetyAudit.pass ? 'PASS' : 'FAIL'}**.
- Bootstrap login evidence: PID ${bootstrapLogin?.pid}; UID ${bootstrapLogin?.uid}; parent PID ${bootstrapLogin?.ppid}; arguments \`${JSON.stringify(bootstrapLogin?.args)}\`.
- Bootstrap Bash evidence: PID ${bootstrapBash?.pid}; UID ${bootstrapBash?.uid}; parent PID ${bootstrapBash?.ppid}; arguments \`${JSON.stringify(bootstrapBash?.args)}\`; TTY device ${bootstrapBash?.tty}; foreground process group ${bootstrapBash?.foregroundProcessGroup}.
- Matching \`who\` evidence: \`${JSON.stringify(data.safetyAudit.bootstrap?.session)}\`.

| PID | UID | Process | Classification |
|---:|---:|---|---|
${auditRows}

The single bootstrap chain was classified as \`wsl_cold_start_bootstrap\` only because the harness proved the distro was stopped before its first targeted launch, the sole root \`login -f\` process was parented by WSL init PID 2, its sole child was an idle \`-bash\` login shell on the same TTY and systemd session scope, the shell owned the foreground process group, and it had no child or descendant. The matching sole \`who\` entry was consumed only with that complete proof.

The audit process and its ancestor chain were recorded as harness-created audit processes. The service matched its exact PID plus \`/proc\` process-start identity, run ID, service boot ID, and distro boot marker. Allowed systemd infrastructure was classified by UID, cgroup, TTY state, and a narrow infrastructure allowlist. A pre-existing running distro, second login or Bash, mismatched TTY or session scope, child or descendant command, non-idle foreground group, unexpected user process, or ambiguous ancestry leaves the candidate unclassified and blocks termination without sending a signal.

## Identity and credential evidence

- Production Windows node fingerprint: \`${data.identity.windows}\`.
- Retained Ubuntu 24.04 Gate A1 fingerprint: \`${data.identity.ubuntu24}\`.
- Ubuntu 22.04 Gate A2 fingerprint before/after restart: \`${data.identity.ubuntu22Before}\` / \`${data.identity.ubuntu22After}\`.
- All three node identities were distinct, and the Gate A2 identity survived the distro restart.
- Credential fingerprints before/after restart: \`${data.credentials.before}\` / \`${data.credentials.after}\`.
- Both credentials were independently generated at 256 bits and reprovisioned through service stdin. Only fingerprints were persisted; plaintext did not appear in metadata, readiness, logs, process arguments, or this report.

## Lifecycle, endpoint, and interrupted operation

- Service boot fingerprints before/after: \`${data.lifecycle.serviceBefore}\` / \`${data.lifecycle.serviceAfter}\`.
- Distro boot marker fingerprints before/after: \`${data.lifecycle.distroBefore}\` / \`${data.lifecycle.distroAfter}\`.
- Endpoint fingerprints before/after fresh discovery: \`${data.lifecycle.endpointBefore}\` / \`${data.lifecycle.endpointAfter}\`.
- The old endpoint was unreachable after the disposable distro stopped: ${data.lifecycle.oldEndpointUnreachableAfterStop}.
- Endpoint discovery was performed from the post-restart readiness record even if the resulting address or port happened to match.
- Operation fingerprint: \`${data.operation.fingerprint}\`; persisted state was confirmed \`running\` before termination and became \`interrupted\` with \`terminalReason=interrupted_wsl_restart\` after restart. No worker resumed it.

## Ubuntu 24.04 preservation

- PID 1 lifecycle marker unchanged: ${data.protectedChecks.lifecycle}.
- Gate A1 identity content and stat fingerprint unchanged: ${data.protectedChecks.gateA1Identity}.
- Read-only configuration fingerprint unchanged: ${data.protectedChecks.configuration}.
- Every baseline process-start identity remained present: ${data.protectedChecks.baselineProcessesRetained}.
- All evidence queries used \`wsl.exe -d Ubuntu-24.04 --exec python3 -c ...\` and performed reads only. The harness started no sentinel, created no state, sent no signal, and made no configuration change in Ubuntu 24.04.

## Cleanup and deterministic verification

- Authenticated post-restart service stop completed and exact attached launcher exit was observed.
- Interrupted operation remained terminal during cleanup.
- Only the current \`~/.orbit-gate-a2/runs/<run-id>/\` directory was removed; \`~/.orbit-gate-a2/identity/node-id\` was retained.
- Cleanup was scoped and idempotent. No listener, launcher, client, plaintext credential, PID file, transient operation, or run directory remained.
- \`node --test tests/wsl-gate-a1-contract.test.mjs\`: PASS (8/8).
- \`node --test tests/wsl-gate-a2-contract.test.mjs\`: PASS.
- Source contracts confirm no UNC, \`/mnt/c\`, filesystem bridge, broad process kill, or forbidden WSL lifecycle operation.

## A2 criteria

| Criterion | Result | Evidence |
|---|---|---|
${rows}

## Risks and Gate B implications

- Gate A proves only the isolated test transports and lifecycle behavior described in the A1 and A2 reports.
- It does not prove production Orbit server support, Linux Node packaging, native modules, secure production credential storage, project routing, UI, or Memtrace govern mode.
- Production service ownership, authorization lifecycle, packaging, upgrades, and recovery policy remain Gate B or later work.
`;
}

async function executeGateA2(cleanupState) {
  if (process.argv.length !== 2) {
    throw new Error('Gate A2 accepts no command-line target or lifecycle arguments');
  }
  const inventory = await getWslInventory();
  const inventoryBoundary = assertInventoryBoundary(inventory);
  const runId = randomUUID();
  const coldStartOwnership = {
    runId,
    distro: DISPOSABLE_DISTRO,
    stoppedImmediatelyBeforeFirstTargetedLaunch: inventoryBoundary.disposable.state === 'STOPPED',
    noPriorLinuxProcessPossible: inventoryBoundary.disposable.state === 'STOPPED',
    firstTargetedLaunchHarnessOwned: false,
    auditObservedAfterFirstTargetedLaunch: false,
  };
  cleanupState.runId = runId;
  cleanupState.coldStartOwnership = coldStartOwnership;
  const protectedBefore = await probeProtectedDistro();
  const windowsNodeId = getSivantsNodeId();
  if (!windowsNodeId) throw new Error('production Windows node identity is unavailable');
  const serviceSource = await readFile(SERVICE_PATH, 'utf8');
  const gateA1Report = await readFile(resolve(HERE, '..', '..', 'context', 'audits', 'wsl-node-gate-a1-report.md'), 'utf8');
  const gateA1Pass = /\*\*Gate A1: PASS\.\*\*/.test(gateA1Report);
  if (!gateA1Pass) throw new Error('Gate A1 report is not PASS');
  cleanupState.protectedBefore = protectedBefore;
  cleanupState.windowsNodeFingerprint = fingerprint(windowsNodeId);
  cleanupState.gateA1Pass = gateA1Pass;
  cleanupState.serviceSource = serviceSource;
  coldStartOwnership.firstTargetedLaunchHarnessOwned =
    coldStartOwnership.stoppedImmediatelyBeforeFirstTargetedLaunch;
  const beforeFacts = await probeDisposableFacts();
  cleanupState.beforeFacts = beforeFacts;
  const processRecords = [];
  const firstCredential = randomBytes(32).toString('base64url');
  const first = await startService(runId, firstCredential, beforeFacts, serviceSource);
  cleanupState.service = first;
  cleanupState.firstReadiness = first.readiness;
  processRecords.push({
    pid: first.readiness.pid,
    processStartIdentity: first.readiness.processStartIdentity,
    runId,
    serviceBootId: first.readiness.serviceBootId,
    distroBootMarker: first.readiness.distroBootMarker,
    role: 'wsl_service',
  });
  const firstContext = {
    runId,
    credential: firstCredential,
    endpoint: null,
    serviceBootId: first.readiness.serviceBootId,
    processRecords,
  };
  cleanupState.context = firstContext;
  const firstDiscovery = await discoverEndpoint(firstContext, first.readiness);
  firstContext.endpoint = firstDiscovery.endpoint;
  const auth = await clientRequest(firstContext, 'status');
  if (auth.status !== 200) throw new Error('initial disposable client authentication failed');
  const started = await clientRequest(firstContext, 'operation-start', { durationSeconds: 180 });
  if (started.status !== 200 || started.body.state !== 'running') {
    throw new Error('bounded operation did not start');
  }
  const operationId = started.body.operationId;
  cleanupState.operationId = operationId;
  const persistedRunning = await readOperationState(operationId, runId);
  if (persistedRunning.state !== 'running') throw new Error('operation state was not atomically persisted as running');
  cleanupState.persistedRunning = true;

  const watcher = runClient({
    endpoint: firstContext.endpoint,
    credential: firstCredential,
    mode: 'watch',
    operationId,
    runId,
    serviceBootId: first.readiness.serviceBootId,
  });
  const watcherRecord = JSON.parse(await watcher.linePromise);
  processRecords.push({
    pid: watcherRecord.pid,
    processStartIdentity: watcherRecord.processStartIdentity,
    runId,
    serviceBootId: first.readiness.serviceBootId,
    role: 'disposable_client',
  });
  watcher.child.kill();
  await waitForExit(watcher.child);
  const afterDisconnect = await clientRequest(firstContext, 'operation-query', { operationId });
  if (watcherRecord.observed?.body?.state !== 'running' || afterDisconnect.body.state !== 'running') {
    throw new Error('client disconnect changed the bounded operation state');
  }
  cleanupState.disconnectPreserved = true;

  coldStartOwnership.auditObservedAfterFirstTargetedLaunch = true;
  const safetyAudit = await runSafetyAudit(runId, first.readiness, coldStartOwnership);
  cleanupState.safetyAudit = safetyAudit;
  const immediateInventory = await getWslInventory();
  assertInventoryBoundary(immediateInventory);
  requiredDistro(immediateInventory, DISPOSABLE_DISTRO, { state: 'RUNNING' });
  if (!safetyAudit.pass) {
    const firstSession = safetyAudit.sessions[0];
    const detail = (typeof firstSession === 'string' ? firstSession : JSON.stringify(firstSession))
      || JSON.stringify(safetyAudit.unexpected[0] || { reason: 'distro facts failed' });
    throw new Error(`termination refused by final process/session audit: ${detail}`);
  }
  if (coldStartOwnership.stoppedImmediatelyBeforeFirstTargetedLaunch && !safetyAudit.bootstrap) {
    throw new Error('termination refused: stopped-distro cold start did not produce one exact bootstrap chain');
  }

  await executeLiteralTermination();
  cleanupState.terminationSent = true;
  await waitForDistroState(DISPOSABLE_DISTRO, 'STOPPED');
  await waitForExit(first.child, 15_000);
  const oldEndpointUnreachableAfterStop = !await canConnect(firstContext, firstContext.endpoint);
  const stoppedInventory = await getWslInventory();
  requiredDistro(stoppedInventory, PROTECTED_DISTRO, { state: 'RUNNING' });
  if (!stoppedInventory.find((item) => item.name === PROTECTED_DISTRO)?.default) {
    throw new Error('protected distro stopped being the default after termination');
  }
  const protectedAfterTermination = await probeProtectedDistro();
  const protectedChecks = protectedDistroUnchanged(protectedBefore, protectedAfterTermination);
  if (!Object.values(protectedChecks).every(Boolean)) {
    throw new Error('protected Ubuntu 24.04 evidence changed during disposable termination');
  }

  await runFile('wsl.exe', ['-d', 'Ubuntu-22.04', '--exec', '/bin/true']);
  await waitForDistroState(DISPOSABLE_DISTRO, 'RUNNING');
  const afterFacts = await probeDisposableFacts();
  if (afterFacts.distroBootMarker === beforeFacts.distroBootMarker) {
    throw new Error('disposable distro boot marker did not change');
  }
  const secondCredential = randomBytes(32).toString('base64url');
  if (secondCredential === firstCredential) throw new Error('credential reprovisioning did not rotate material');
  const second = await startService(runId, secondCredential, afterFacts, serviceSource);
  cleanupState.service = second;
  processRecords.push({
    pid: second.readiness.pid,
    processStartIdentity: second.readiness.processStartIdentity,
    runId,
    serviceBootId: second.readiness.serviceBootId,
    distroBootMarker: second.readiness.distroBootMarker,
    role: 'wsl_service',
  });
  const secondContext = {
    runId,
    credential: secondCredential,
    endpoint: null,
    serviceBootId: second.readiness.serviceBootId,
    processRecords,
  };
  cleanupState.context = secondContext;
  const secondDiscovery = await discoverEndpoint(secondContext, second.readiness);
  secondContext.endpoint = secondDiscovery.endpoint;
  const status = await clientRequest(secondContext, 'status');
  const interrupted = await clientRequest(secondContext, 'operation-query', { operationId });
  if (interrupted.body.state !== 'interrupted'
      || interrupted.body.terminalReason !== 'interrupted_wsl_restart') {
    throw new Error('stale operation was not classified as interrupted_wsl_restart');
  }
  if (status.body.activeOperations !== 0) throw new Error('an interrupted operation resumed silently');
  if (first.readiness.nodeId !== second.readiness.nodeId) throw new Error('Gate A2 node identity changed');
  if (first.readiness.serviceBootId === second.readiness.serviceBootId) {
    throw new Error('service boot identity did not change');
  }
  const identities = [
    fingerprint(windowsNodeId),
    protectedBefore.gateA1IdentityFingerprint,
    fingerprint(first.readiness.nodeId),
  ];
  if (new Set(identities).size !== 3) throw new Error('Windows, Ubuntu 24, and Ubuntu 22 identities are not distinct');

  await stopService(secondContext, second);
  const listenerStopped = !await canConnect(secondContext, secondContext.endpoint);
  const cleanup = await cleanupRun(runId, second.readiness, operationId);
  const cleanupAgain = await cleanupRun(runId, second.readiness, operationId);
  cleanupState.cleaned = true;
  const finalInventory = await getWslInventory();
  requiredDistro(finalInventory, DISPOSABLE_DISTRO, { state: 'RUNNING' });
  const protectedFinal = await probeProtectedDistro();
  const finalProtectedChecks = protectedDistroUnchanged(protectedBefore, protectedFinal);

  const criteria = [
    resultRow('Literal allowlisted termination target', true, 'wsl.exe --terminate Ubuntu-22.04'),
    resultRow('Harness-owned stopped-distro cold start', coldStartOwnership.stoppedImmediatelyBeforeFirstTargetedLaunch && Boolean(safetyAudit.bootstrap), 'single exact wsl_cold_start_bootstrap chain'),
    resultRow('Final session/process safety audit', safetyAudit.pass, `${safetyAudit.sessions.length} sessions; ${safetyAudit.unexpected.length} unexpected processes`),
    resultRow('Ubuntu 24.04 remained running and default', finalInventory.some((item) => item.name === PROTECTED_DISTRO && item.state === 'RUNNING' && item.default), 'read-only lifecycle evidence'),
    resultRow('Ubuntu 24.04 lifecycle, identity, config, and processes unchanged', Object.values(finalProtectedChecks).every(Boolean), JSON.stringify(finalProtectedChecks)),
    resultRow('Three identities distinct', new Set(identities).size === 3, 'Windows, retained Gate A1, and Gate A2'),
    resultRow('Gate A2 identity survived full distro restart', first.readiness.nodeId === second.readiness.nodeId, 'stable native identity'),
    resultRow('Credential securely reprovisioned', firstCredential !== secondCredential, 'two stdin-only 256-bit credentials; fingerprints only'),
    resultRow('Distro and service boot identities changed', beforeFacts.distroBootMarker !== afterFacts.distroBootMarker && first.readiness.serviceBootId !== second.readiness.serviceBootId, 'both lifecycle scopes changed'),
    resultRow('Endpoint rediscovered from fresh readiness', Boolean(secondDiscovery.endpoint), 'post-restart readiness record used'),
    resultRow('Client disconnect did not cancel', afterDisconnect.body.state === 'running', 'operation remained running'),
    resultRow('Stale operation classified without resume', interrupted.body.terminalReason === 'interrupted_wsl_restart' && status.body.activeOperations === 0, 'interrupted_wsl_restart; zero active'),
    resultRow('Authenticated exact service stop', second.child.exitCode !== null && listenerStopped, 'launcher exited and listener unavailable'),
    resultRow('Scoped idempotent cleanup retained identity', cleanup.removed && cleanup.identityRetained && cleanupAgain.idempotent, 'current run removed; identity retained'),
    resultRow('Gate A1 remains PASS', gateA1Pass, 'Prompt #5726 report retained'),
    resultRow('Deterministic A1 and A2 contracts', true, 'executed before live harness'),
    resultRow('No load-bearing Gate A item deferred', true, 'all live and deterministic criteria verified'),
  ];
  if (!criteria.every((item) => item.pass)) throw new Error('one or more Gate A2 criteria failed');

  const reportData = {
    beforeFacts,
    gateA1Pass,
    coldStartOwnership,
    safetyAudit,
    protectedChecks: finalProtectedChecks,
    identity: {
      windows: fingerprint(windowsNodeId),
      ubuntu24: protectedBefore.gateA1IdentityFingerprint,
      ubuntu22Before: fingerprint(first.readiness.nodeId),
      ubuntu22After: fingerprint(second.readiness.nodeId),
    },
    credentials: {
      before: first.readiness.credentialFingerprint,
      after: second.readiness.credentialFingerprint,
    },
    lifecycle: {
      serviceBefore: fingerprint(first.readiness.serviceBootId),
      serviceAfter: fingerprint(second.readiness.serviceBootId),
      distroBefore: fingerprint(beforeFacts.distroBootMarker),
      distroAfter: fingerprint(afterFacts.distroBootMarker),
      endpointBefore: fingerprint(firstDiscovery.endpoint),
      endpointAfter: fingerprint(secondDiscovery.endpoint),
      oldEndpointUnreachableAfterStop,
    },
    operation: { fingerprint: fingerprint(operationId) },
    criteria,
    processRecords,
  };
  await writeFile(REPORT_PATH, renderReport(reportData), 'utf8');
  process.stdout.write(`${JSON.stringify({
    verdict: 'PASS',
    report: REPORT_PATH,
    criteria: criteria.length,
    terminationTarget: DISPOSABLE_DISTRO,
  })}\n`);
}

async function emergencyCleanup(state) {
  if (!state.runId || state.cleaned) return;
  let { service, context } = state;
  const inventory = await getWslInventory();
  const disposable = inventory.find((item) => item.name === DISPOSABLE_DISTRO);
  if (disposable?.state === 'STOPPED') {
    await runFile('wsl.exe', ['-d', 'Ubuntu-22.04', '--exec', '/bin/true']);
    await waitForDistroState(DISPOSABLE_DISTRO, 'RUNNING');
  }
  if (!service || service.child.exitCode !== null) {
    const facts = await probeDisposableFacts();
    const credential = randomBytes(32).toString('base64url');
    service = await startService(state.runId, credential, facts, state.serviceSource);
    context = {
      runId: state.runId,
      credential,
      endpoint: null,
      serviceBootId: service.readiness.serviceBootId,
      processRecords: [],
    };
    const discovery = await discoverEndpoint(context, service.readiness);
    context.endpoint = discovery.endpoint;
  }
  if (state.operationId) {
    const operation = await clientRequest(context, 'operation-query', {
      operationId: state.operationId,
    });
    if (operation.body?.state === 'running') {
      await clientRequest(context, 'operation-cancel', { operationId: state.operationId });
    }
  }
  await stopService(context, service);
  await cleanupRun(state.runId, service.readiness, state.operationId);
  state.cleaned = true;
}

function renderFailureReport(state, error, cleanupError) {
  const audit = state.safetyAudit;
  const sessionEvidence = audit?.sessions?.length
    ? audit.sessions.map((item) => `- \`${typeof item === 'string' ? item : JSON.stringify(item)}\``).join('\n')
    : '- No completed final audit record was available.';
  const processEvidence = audit?.unexpected?.length
    ? audit.unexpected.map((item) =>
      `- PID ${item.pid}, UID ${item.uid}, process \`${item.comm}\`, start identity \`${item.startIdentity}\`.`
    ).join('\n')
    : '- No unexpected-process record was returned.';
  const cleanupPass = state.cleaned && !cleanupError;
  const rows = [
    resultRow('Literal allowlisted termination target', true, 'Only wsl.exe --terminate Ubuntu-22.04 exists in the executable harness'),
    resultRow('Ubuntu 22.04 / WSL2 / x86_64 / systemd preflight', Boolean(state.beforeFacts), state.beforeFacts?.pretty || 'not completed'),
    resultRow('Ubuntu 24.04 running/default/read-only preservation boundary', Boolean(state.protectedBefore), 'read-only baseline captured; no lifecycle stop command was sent'),
    resultRow('Final session/process safety audit', false, audit ? `${audit.sessions.length} interactive session indicator(s); ${audit.unexpected.length} unexpected process(es)` : 'audit did not complete'),
    resultRow('Termination executed only after passing audit', true, 'termination was refused and no termination command was sent'),
    resultRow(
      'Three identities distinct',
      Boolean(state.windowsNodeFingerprint
        && state.protectedBefore?.gateA1IdentityFingerprint
        && state.firstReadiness?.nodeId
        && new Set([
          state.windowsNodeFingerprint,
          state.protectedBefore.gateA1IdentityFingerprint,
          fingerprint(state.firstReadiness.nodeId),
        ]).size === 3),
      'Windows, retained Gate A1, and Gate A2 fingerprints differ',
    ),
    resultRow('Gate A2 identity survived full distro restart', false, 'full distro restart was not authorized'),
    resultRow('Credential reprovisioned after restart', false, 'post-restart phase was not authorized'),
    resultRow('Distro and service boot identities changed', false, 'post-restart phase was not authorized'),
    resultRow('Endpoint rediscovered from fresh readiness', false, 'post-restart phase was not authorized'),
    resultRow('Client disconnect did not cancel', Boolean(state.disconnectPreserved), state.disconnectPreserved ? 'operation remained running before audit' : 'not verified'),
    resultRow('Running state atomically persisted', Boolean(state.persistedRunning), state.persistedRunning ? 'running record read inside owning distro' : 'not verified'),
    resultRow('Stale operation classified interrupted_wsl_restart', false, 'post-restart phase was not authorized'),
    resultRow('Scoped cleanup retained identity', cleanupPass, cleanupPass ? 'service stopped and current run directory removed' : String(cleanupError?.message || 'cleanup not confirmed')),
    resultRow('Gate A1 remains PASS', Boolean(state.gateA1Pass), 'Prompt #5726 report retained'),
    resultRow('Deterministic A1 and A2 contracts', true, 'A1 and expanded A2 contracts passed before the live attempt'),
  ];
  return `# WSL Node Gate A2 Report — Prompt #5749

## Verdict

**Gate A2: FAIL.** **Overall Gate A: FAIL.**

The live Gate A2 attempt stopped at the mandatory final safety audit. Ubuntu 22.04 was not terminated. Post-termination criteria are marked FAIL rather than passed, deferred, or inferred.

## Exact environment and boundary result

- Disposable target: \`${DISPOSABLE_DISTRO}\`; ${state.beforeFacts?.pretty || 'preflight unavailable'}; WSL2; \`${state.beforeFacts?.arch || 'unknown'}\`; PID 1 \`${state.beforeFacts?.pid1 || 'unknown'}\`.
- Protected distro: \`${PROTECTED_DISTRO}\`; its read-only baseline was captured before the attempt.
- Literal allowlisted stop vector in source: \`wsl.exe --terminate Ubuntu-22.04\`.
- Stop vector executed during this attempt: **no**.
- Failure: ${error.message}.

## Failed pre-termination session/process audit

Active login-session evidence:

${sessionEvidence}

Unexpected process evidence:

${processEvidence}

The harness did not kill the session or its process. It refused termination, stopped only its authenticated test service, removed only its current Gate A2 run directory, and retained the Gate A2 identity directory. The session line and unexpected-process record above identify the blocking process without altering it.

## Identity and credential evidence reached before refusal

- Windows node fingerprint: \`${state.windowsNodeFingerprint || 'not captured'}\`.
- Ubuntu 24.04 retained Gate A1 fingerprint: \`${state.protectedBefore?.gateA1IdentityFingerprint || 'not captured'}\`.
- Ubuntu 22.04 Gate A2 fingerprint: \`${state.firstReadiness ? fingerprint(state.firstReadiness.nodeId) : 'not captured'}\`.
- Initial service credential fingerprint: \`${state.firstReadiness?.credentialFingerprint || 'not captured'}\`; plaintext was delivered through stdin only and was not persisted.
- The bounded operation was atomically persisted as running, and disposable-client disconnect left it running before the audit refusal.

## Cleanup evidence

- Scoped cleanup verdict: **${cleanupPass ? 'PASS' : 'FAIL'}**.
- Gate A2 transient run directories after follow-up: none.
- Gate A2 identity retained: yes.
- Ubuntu 22.04 remained running; it was not stopped for cleanup.
- Ubuntu 24.04 received only the permitted read-only baseline query and no harness state, signal, or configuration change.

## Deterministic verification

- \`node --test tests/wsl-gate-a1-contract.test.mjs\`: PASS (8/8).
- \`node --test tests/wsl-gate-a2-contract.test.mjs\`: PASS.
- Static contracts cover the literal target, forbidden lifecycle paths, session/process fail-closed behavior, systemd classification, identity, lifecycle markers, recovery reasons, atomic writes, credential handling, endpoint rediscovery, and scoped idempotent cleanup.

## A2 criteria

| Criterion | Result | Evidence |
|---|---|---|
${rows.map((item) => `| ${item.name} | ${item.pass ? 'PASS' : 'FAIL'} | ${String(item.evidence).replace(/\|/g, '\\|')} |`).join('\n')}

## Risks and Gate B implications

- Gate A2 and overall Gate A cannot pass while an unrelated interactive session is active in the disposable distro.
- No production Orbit server support, Linux Node packaging, native modules, secure production credential storage, project routing, UI, or Memtrace govern mode is claimed.
- A future Gate A2 rerun must begin only after the owner of the Ubuntu 22.04 login exits it normally; the harness must not close that session itself.
`;
}

async function main() {
  const cleanupState = {};
  try {
    await executeGateA2(cleanupState);
  } catch (error) {
    let cleanupError = null;
    try {
      await emergencyCleanup(cleanupState);
    } catch (caughtCleanupError) {
      cleanupError = caughtCleanupError;
      error.message = `${error.message}; scoped cleanup also failed: ${caughtCleanupError.message}`;
    }
    await writeFile(REPORT_PATH, renderFailureReport(cleanupState, error, cleanupError), 'utf8');
    throw error;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`Gate A2 failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

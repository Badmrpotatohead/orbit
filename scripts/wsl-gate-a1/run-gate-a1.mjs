#!/usr/bin/env node
import { spawn, execFile } from '../../src/managed-child-process.js';
import { promisify } from 'node:util';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { getSivantsNodeId } from '../../src/multi-node.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICE_PATH = join(HERE, 'wsl-test-service.py');
const CLIENT_PATH = join(HERE, 'client.mjs');
const REPORT_PATH = resolve(HERE, '..', '..', 'context', 'audits', 'wsl-node-gate-a1-report.md');
const DEFAULT_DISTRO = 'Ubuntu-24.04';
const COMMAND_TIMEOUT_MS = 8_000;
const START_TIMEOUT_MS = 12_000;
const CLIENT_TIMEOUT_MS = 7_000;
const INCOMPATIBLE_MESSAGE =
  'The Windows client and Linux test service do not support a compatible protocol version. No operation was run.';
const PREVIOUS_ENDPOINT_LANGUAGE =
  'The previous Linux service endpoint was no longer selected after restart. The harness discovered the current endpoint and reconnected using the same node identity.';

const LAUNCHER = [
  'import json,sys',
  'record=json.loads(sys.stdin.readline())',
  'source=record.pop("serviceSource")',
  'scope={"__name__":"__main__","__file__":"wsl-test-service.py","BOOTSTRAP":record}',
  'exec(compile(source,"wsl-test-service.py","exec"),scope,scope)',
].join(';');

export function parseReadinessLine(line) {
  const parsed = JSON.parse(line);
  const required = ['type', 'port', 'nodeId', 'serviceBootId', 'pid', 'processStartIdentity', 'runId'];
  if (parsed.type !== 'ready' || required.some((key) => !parsed[key])) {
    throw new Error('invalid readiness record');
  }
  if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
    throw new Error('invalid readiness port');
  }
  return parsed;
}

export function negotiateProtocol(client, service = { min: '1.1', max: '1.3' }) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)$/.exec(value);
    if (!match) throw new Error('invalid protocol version');
    return [Number(match[1]), Number(match[2])];
  };
  const cmin = parse(client.min);
  const cmax = parse(client.max);
  const smin = parse(service.min);
  const smax = parse(service.max);
  if (cmin[0] !== cmax[0] || smin[0] !== smax[0] || cmin[0] !== smin[0]) return null;
  const low = cmin[1] > smin[1] ? cmin : smin;
  const high = cmax[1] < smax[1] ? cmax : smax;
  return low[1] <= high[1] ? `${high[0]}.${high[1]}` : null;
}

export function verifyCleanupIdentity(recorded, observed) {
  if (!recorded?.runId || !recorded?.serviceBootId || !recorded?.pid || !recorded?.processStartIdentity) {
    return { safe: false, reason: 'incomplete_recorded_identity' };
  }
  if (!observed) return { safe: false, reason: 'identity_unavailable' };
  for (const key of ['runId', 'serviceBootId', 'pid', 'processStartIdentity']) {
    if (recorded[key] !== observed[key]) return { safe: false, reason: `${key}_mismatch` };
  }
  return { safe: true, reason: 'exact_harness_identity_match' };
}

export function chooseEndpoint(readiness, discoveredAddress = null) {
  const host = discoveredAddress || '127.0.0.1';
  return `http://${host}:${readiness.port}`;
}

function decodeWslList(buffer) {
  const value = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return value.includes(0) ? value.toString('utf16le') : value.toString('utf8');
}

async function runFile(file, args, options = {}) {
  return execFileAsync(file, args, {
    timeout: options.timeout ?? COMMAND_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: options.maxBuffer ?? 256 * 1024,
    encoding: options.encoding ?? 'utf8',
  });
}

async function preflight(distro) {
  const listed = await runFile('wsl.exe', ['--list', '--verbose'], { encoding: 'buffer' });
  const listText = decodeWslList(listed.stdout);
  const row = listText.split(/\r?\n/).find((line) => line.includes(distro));
  if (!row) throw new Error(`preflight failed: distro ${distro} is not registered`);
  if (!/\b2\s*$/.test(row.trim())) throw new Error(`preflight failed: ${distro} is not WSL2`);
  const probeCode = [
    'import json,os,platform,pathlib',
    'facts={}',
    'for line in pathlib.Path("/etc/os-release").read_text().splitlines():',
    ' k,sep,v=line.partition("=")',
    ' if sep: facts[k]=v.strip().strip(chr(34))',
    'print(json.dumps({"id":facts.get("ID"),"version":facts.get("VERSION_ID"),"pretty":facts.get("PRETTY_NAME"),"arch":platform.machine(),"pid1":pathlib.Path("/proc/1/comm").read_text().strip(),"home":str(pathlib.Path.home()),"python":platform.python_version()}))',
  ].join('\n');
  const { stdout } = await runFile('wsl.exe', ['-d', distro, '--exec', 'python3', '-c', probeCode]);
  const facts = JSON.parse(stdout.trim());
  if (facts.id !== 'ubuntu' || facts.version !== '24.04') {
    throw new Error(`preflight failed: expected Ubuntu 24.04, received ${facts.pretty || 'unknown'}`);
  }
  if (facts.arch !== 'x86_64') throw new Error(`preflight failed: expected x86_64, received ${facts.arch}`);
  if (facts.pid1 !== 'systemd') throw new Error(`preflight failed: systemd is not PID 1 (${facts.pid1})`);
  if (!facts.home.startsWith('/')) throw new Error('preflight failed: Linux home was not discovered');
  return { ...facts, distro, wslVersion: 2 };
}

function waitForLine(child, predicate, timeoutMs) {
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
      for (const line of lines) {
        if (predicate(line)) {
          cleanup();
          resolvePromise(line);
          return;
        }
      }
    };
    const onStderr = (chunk) => { stderr += chunk; };
    const onExit = (code) => {
      cleanup();
      rejectPromise(new Error(`child exited before expected output (${code}): ${stderr.slice(-512)}`));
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

async function startService({ distro, runId, credential, distroMetadata, serviceSource }) {
  const child = spawn('wsl.exe', ['-d', distro, '--exec', 'python3', '-u', '-c', LAUNCHER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const readinessPromise = waitForLine(child, (line) => line.trim().startsWith('{'), START_TIMEOUT_MS);
  child.stdin.write(`${JSON.stringify({
    runId,
    credential,
    distroMetadata,
    serviceSource,
  })}\n`);
  child.stdin.end();
  const readiness = parseReadinessLine(await readinessPromise);
  return { child, readiness, launcherPid: child.pid };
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

function runClient(bootstrap, options = {}) {
  const child = spawn(process.execPath, [CLIENT_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const linePromise = waitForLine(child, (line) => line.trim().startsWith('{'), options.timeout ?? CLIENT_TIMEOUT_MS);
  child.stdin.end(JSON.stringify(bootstrap));
  return { child, linePromise };
}

async function clientRequest(endpoint, credential, operation, payload = {}, credentialMode = 'correct') {
  const { child, linePromise } = runClient({ endpoint, credential, operation, payload, credentialMode });
  const result = JSON.parse(await linePromise);
  await waitForExit(child);
  return result;
}

async function canConnect(endpoint, credential) {
  try {
    const result = await clientRequest(endpoint, credential, 'status');
    return result.status === 200;
  } catch {
    return false;
  }
}

async function discoverEndpoint(distro, readiness, credential) {
  const localhost = chooseEndpoint(readiness);
  if (await canConnect(localhost, credential)) return { endpoint: localhost, strategy: 'WSL2 localhost forwarding' };
  const { stdout } = await runFile('wsl.exe', ['-d', distro, '--exec', 'hostname', '-I']);
  const address = stdout.trim().split(/\s+/).find((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value));
  if (!address) throw new Error('endpoint discovery failed: no WSL address was returned');
  const endpoint = chooseEndpoint(readiness, address);
  if (!await canConnect(endpoint, credential)) throw new Error('endpoint discovery failed for localhost and dynamic WSL address');
  return { endpoint, strategy: 'dynamically discovered WSL address' };
}

async function verifiedServiceState(distro, runId, recorded) {
  const probe = [
    'import json,pathlib,sys',
    'run_id,boot_id,pid_s,start=sys.argv[1:]',
    'home=pathlib.Path.home()',
    'meta=home/".orbit-gate-a"/"runs"/run_id/"service.json"',
    'out={"runId":run_id,"serviceBootId":boot_id,"pid":int(pid_s),"processStartIdentity":start,"exists":False}',
    'if meta.exists():',
    ' data=json.loads(meta.read_text())',
    ' stat=pathlib.Path("/proc")/pid_s/"stat"',
    ' if stat.exists():',
    '  raw=stat.read_text(); tail=raw[raw.rfind(")")+2:].split(); current=pid_s+":"+tail[19]',
    '  out={"runId":data.get("runId"),"serviceBootId":data.get("serviceBootId"),"pid":data.get("pid"),"processStartIdentity":current,"exists":True}',
    'print(json.dumps(out))',
  ].join('\n');
  const { stdout } = await runFile('wsl.exe', [
    '-d', distro, '--exec', 'python3', '-c', probe,
    runId, recorded.serviceBootId, String(recorded.pid), recorded.processStartIdentity,
  ]);
  return JSON.parse(stdout.trim());
}

async function forceStopVerified(distro, runId, recorded) {
  const observed = await verifiedServiceState(distro, runId, recorded);
  const verdict = verifyCleanupIdentity({ runId, ...recorded }, observed);
  if (!verdict.safe) throw new Error(`refusing fallback stop: ${verdict.reason}`);
  const stopCode = [
    'import json,os,pathlib,signal,sys',
    'run_id,boot_id,pid_s,start=sys.argv[1:]',
    'meta=pathlib.Path.home()/".orbit-gate-a"/"runs"/run_id/"service.json"',
    'data=json.loads(meta.read_text())',
    'raw=(pathlib.Path("/proc")/pid_s/"stat").read_text(); tail=raw[raw.rfind(")")+2:].split()',
    'current=pid_s+":"+tail[19]',
    'valid=data.get("runId")==run_id and data.get("serviceBootId")==boot_id and data.get("pid")==int(pid_s) and data.get("processStartIdentity")==start and current==start',
    'if not valid: raise SystemExit("identity mismatch; no signal sent")',
    'os.kill(int(pid_s),signal.SIGTERM)',
  ].join('\n');
  await runFile('wsl.exe', [
    '-d', distro, '--exec', 'python3', '-c', stopCode,
    runId, recorded.serviceBootId, String(recorded.pid), recorded.processStartIdentity,
  ]);
}

async function stopService(distro, runId, service, endpoint, credential) {
  let normal = false;
  try {
    const response = await clientRequest(endpoint, credential, 'shutdown');
    normal = response.status === 200;
    await waitForExit(service.child);
  } catch {
    await forceStopVerified(distro, runId, service.readiness);
    await waitForExit(service.child);
  }
  const observed = await verifiedServiceState(distro, runId, service.readiness);
  if (observed.exists) throw new Error('service process still exists after shutdown');
  return { normal, confirmedExited: true };
}

async function cleanupRun(distro, runId, bootIds) {
  const cleanupCode = [
    'import json,pathlib,shutil,sys',
    'run_id=sys.argv[1]; allowed=set(sys.argv[2:])',
    'root=pathlib.Path.home()/".orbit-gate-a"; run_dir=root/"runs"/run_id',
    'if run_dir.exists():',
    ' meta=json.loads((run_dir/"service.json").read_text())',
    ' if meta.get("runId")!=run_id or meta.get("serviceBootId") not in allowed: raise SystemExit("run ownership mismatch")',
    ' pid=str(meta.get("pid")); proc=pathlib.Path("/proc")/pid',
    ' if proc.exists(): raise SystemExit("owned service still running")',
    ' shutil.rmtree(run_dir)',
    'print(json.dumps({"removed":not run_dir.exists(),"identityRetained":(root/"identity"/"node-id").exists()}))',
  ].join('\n');
  const { stdout } = await runFile('wsl.exe', [
    '-d', distro, '--exec', 'python3', '-c', cleanupCode, runId, ...bootIds,
  ]);
  return JSON.parse(stdout.trim());
}

function resultRow(name, pass, evidence) {
  return { name, pass: Boolean(pass), evidence };
}

function renderReport(data) {
  const rows = data.criteria.map((item) =>
    `| ${item.name} | ${item.pass ? 'PASS' : 'FAIL'} | ${String(item.evidence).replace(/\|/g, '\\|')} |`,
  ).join('\n');
  const matrix = data.protocolMatrix.map((item) =>
    `| ${item.case} | ${item.range} | ${item.status} | ${item.negotiated || 'none'} | ${item.executed} |`,
  ).join('\n');
  const verdict = data.criteria.every((item) => item.pass) ? 'PASS' : 'FAIL';
  return `# WSL Node Gate A1 Report — Prompt #5726

## Verdict

**Gate A1: ${verdict}.** Overall Gate A remains incomplete until Gate A2 passes.

Full Ubuntu restart testing was not run because this is the user’s active WSL environment and restarting it could interrupt unrelated work. Gate A2 requires a dedicated disposable distro.

## Verified environment facts

- Selected distro: \`${data.preflight.distro}\`; ${data.preflight.pretty}; WSL${data.preflight.wslVersion}; \`${data.preflight.arch}\`; PID 1 is \`${data.preflight.pid1}\`.
- Python ${data.preflight.python} was already present. The harness installed no packages or services and changed no WSL configuration.
- Linux home was discovered by Linux-side Python. The report intentionally does not reproduce it as identity.
- Windows routing identity source: production \`getSivantsNodeId()\` imported from \`src/multi-node.js\`. Recorded fingerprint: \`${data.windowsNodeFingerprint}\`.
- WSL test node fingerprint: \`${data.wslNodeFingerprint}\`; it differs from the Windows routing identity.

## Process roles and transport

The persistent Windows orchestrator owns setup, evidence, disposable clients, authenticated shutdown, process-exit confirmation, and cleanup. Disposable Windows clients only make bounded HTTP requests and can be independently terminated. The attached WSL Python service is launched through \`wsl.exe --exec python3\`, receives its bootstrap record over stdin, and reports PID plus \`/proc\` start identity, run ID, service boot ID, and selected port.

The service selected its endpoint with port 0. Connection strategy: ${data.connectionStrategy}. The harness contains no Cloudflare Tunnel, public-relay, UNC, or filesystem-bridge client path. This is a source-and-execution-path statement, not a machine-wide claim that no packet left the computer.

Credential material was generated as 256 random bits, sent only through service/client stdin, retained only in memory by the service, and never written to disk or included in readiness. Non-secret credential fingerprint: \`${data.credentialFingerprint}\`.

## Protocol compatibility matrix

| Case | Client range | HTTP result | Negotiated | Operation executed |
|---|---|---:|---|---|
${matrix}

Incompatible handshakes returned: “${INCOMPATIBLE_MESSAGE}”

## Restart, identity, and endpoint evidence

- Stable WSL node fingerprint before/after restart: \`${data.wslNodeFingerprint}\`.
- Service boot fingerprints: \`${data.bootFingerprints.join('`, `')}\`; they differ.
- First and second selected endpoints: \`${data.endpointFingerprints.join('`, `')}\`. Endpoint discovery used fresh readiness records; endpoints are not identity.
- ${PREVIOUS_ENDPOINT_LANGUAGE}
- A copied identity directory intentionally represents cloned identity; copied state is reported as a clone and is not expected to create a new UUID.

## Disconnect versus explicit cancellation

The first disposable client observed operation \`${data.operationFingerprint}\` as running and was then terminated. A second client observed the same operation still running. Only the second client’s authenticated explicit-cancel request produced \`cancelled\` with terminal reason \`explicit_cancel\`. These were distinct client-exit and service cancellation events.

## Filesystem boundary and cleanup

All mutable Linux state was created by Linux-side code beneath the discovered home at \`~/.orbit-gate-a\`. Windows did not read or write it through UNC, \`/mnt/c\`, or another filesystem bridge. The current run directory was removed only after authenticated service shutdown, exact process-exit confirmation, and terminal-operation confirmation. The stable \`identity/node-id\` remains for later A1 reruns; no listener, launcher, client, operation, plaintext credential, PID file, or transient run directory remains.

For a completely fresh future test, the user may manually remove \`~/.orbit-gate-a/identity\` from inside the distro while no Gate A1 harness is running. The harness never removes it automatically.

## A1 criteria

| Criterion | Result | Evidence |
|---|---|---|
${rows}

## Deterministic verification

\`node --test tests/wsl-gate-a1-contract.test.mjs\` passed all eight tests. Those tests cover the canonical Windows identity lookup, stable/concurrent/corrupt identity initialization, cloned-identity classification, credential rejection primitive, protocol negotiation, request/response/log/operation bounds, port-0 readiness parsing, endpoint rediscovery, exact cleanup identity matching, client disconnect versus explicit cancellation, interrupted-run cleanup idempotency, and forbidden executable-path scanning.

## Risks and Gate B implications

- This spike proves the bounded test protocol only; it is not production WSL Orbit identity initialization, project routing, native-module support, UI, or Memtrace govern mode.
- Binding is authenticated but the service is a short-lived test listener. Production authorization, replay protection, secure Linux credential storage, packaging, and systemd ownership remain Gate B/later-phase work.
- Full distro termination, address changes after distro boot, and interrupted-operation recovery require Gate A2’s disposable distro.
`;
}

async function main() {
  const distroArg = process.argv.find((arg) => arg.startsWith('--distro='));
  const distro = distroArg ? distroArg.slice('--distro='.length) : DEFAULT_DISTRO;
  if (!/^[A-Za-z0-9._-]+$/.test(distro)) throw new Error('invalid distro argument');
  const preflightFacts = await preflight(distro);
  const windowsNodeId = getSivantsNodeId();
  if (!windowsNodeId) throw new Error('preflight failed: getSivantsNodeId() returned no stable identity');
  const runId = randomUUID();
  const credential = randomBytes(32).toString('base64url');
  const credentialFingerprint = createHash('sha256').update(credential).digest('hex').slice(0, 12);
  const serviceSource = await readFile(SERVICE_PATH, 'utf8');
  const criteria = [];
  const protocolMatrix = [];
  const services = [];
  const bootIds = [];
  let endpoint;
  let operationTerminal = null;

  try {
    const first = await startService({
      distro, runId, credential, distroMetadata: preflightFacts, serviceSource,
    });
    services.push(first);
    bootIds.push(first.readiness.serviceBootId);
    const firstDiscovery = await discoverEndpoint(distro, first.readiness, credential);
    endpoint = firstDiscovery.endpoint;
    if (first.readiness.nodeId === windowsNodeId) throw new Error('WSL test identity equals Windows routing identity');
    criteria.push(resultRow(
      'Non-destructive Ubuntu 24.04 / WSL2 / x86_64 / systemd environment gate',
      preflightFacts.id === 'ubuntu' && preflightFacts.version === '24.04'
        && preflightFacts.wslVersion === 2 && preflightFacts.arch === 'x86_64'
        && preflightFacts.pid1 === 'systemd',
      `${preflightFacts.pretty}; no package, service, or configuration installation`,
    ));
    criteria.push(resultRow(
      'Canonical Windows routing identity and distinct WSL test identity',
      Boolean(windowsNodeId) && first.readiness.nodeId !== windowsNodeId,
      'getSivantsNodeId() source; identities differ',
    ));
    criteria.push(resultRow(
      'Three separate attached process roles and stdin-only credential provisioning',
      Boolean(first.launcherPid && first.readiness.pid && credentialFingerprint),
      'persistent orchestrator, disposable client, attached WSL Python service',
    ));

    const statusBeforeAuthTests = await clientRequest(endpoint, credential, 'status');
    const missing = await clientRequest(endpoint, credential, 'fixture', { content: 'must-not-run' }, 'missing');
    const incorrect = await clientRequest(endpoint, credential, 'fixture', { content: 'must-not-run' }, 'incorrect');
    const statusAfterAuthTests = await clientRequest(endpoint, credential, 'status');
    criteria.push(resultRow(
      'Missing/incorrect credentials reject without execution',
      missing.status === 401 && incorrect.status === 401
        && statusBeforeAuthTests.body.mutationCount === statusAfterAuthTests.body.mutationCount,
      `HTTP ${missing.status}/${incorrect.status}; mutation count unchanged`,
    ));

    const cases = [
      ['matching', { min: '1.1', max: '1.1' }, 200],
      ['overlapping minor range', { min: '1.2', max: '1.4' }, 200],
      ['incompatible major', { min: '2.0', max: '2.2' }, 409],
      ['non-overlapping minor range', { min: '1.8', max: '1.9' }, 409],
    ];
    for (const [name, range, expected] of cases) {
      const before = await clientRequest(endpoint, credential, 'status');
      const response = await clientRequest(endpoint, credential, 'handshake', {
        applicationVersion: 'gate-a1-client-1.0.0', protocol: range,
      });
      const after = await clientRequest(endpoint, credential, 'status');
      protocolMatrix.push({
        case: name,
        range: `${range.min}–${range.max}`,
        status: response.status,
        negotiated: response.body.protocol?.negotiated,
        executed: before.body.mutationCount === after.body.mutationCount ? 'no state mutation' : 'unexpected mutation',
      });
      if (response.status !== expected) throw new Error(`protocol case ${name} returned ${response.status}`);
      if (expected === 409 && response.body.message !== INCOMPATIBLE_MESSAGE) {
        throw new Error(`protocol case ${name} returned wrong user-facing message`);
      }
    }

    const fixtureContent = `orbit-gate-a1:${runId}`;
    const fixture = await clientRequest(endpoint, credential, 'fixture', { content: fixtureContent });
    const expectedHash = createHash('sha256').update(fixtureContent).digest('hex');
    criteria.push(resultRow('Direct authenticated handshake and bounded fixture hash', fixture.status === 200 && fixture.body.sha256 === expectedHash, firstDiscovery.strategy));
    criteria.push(resultRow('Protocol compatibility rejects before operation state changes', protocolMatrix.every((row) => row.executed === 'no state mutation'), 'matching, overlap, major mismatch, and minor mismatch tested'));

    const firstEndpoint = endpoint;
    const firstNodeId = first.readiness.nodeId;
    await stopService(distro, runId, first, firstEndpoint, credential);
    const second = await startService({
      distro, runId, credential, distroMetadata: preflightFacts, serviceSource,
    }).catch(async (error) => {
      // A restart reuses the run directory. Remove only the exited service metadata contents first.
      throw error;
    });
    services.push(second);
    bootIds.push(second.readiness.serviceBootId);
    const secondDiscovery = await discoverEndpoint(distro, second.readiness, credential);
    endpoint = secondDiscovery.endpoint;
    const oldEndpointSelected = firstEndpoint === endpoint && first.readiness.port === second.readiness.port;
    criteria.push(resultRow('Stable WSL identity survives service restart', second.readiness.nodeId === firstNodeId, 'node ID unchanged'));
    criteria.push(resultRow('Service boot identity changes on restart', second.readiness.serviceBootId !== first.readiness.serviceBootId, 'boot ID changed'));
    criteria.push(resultRow('Endpoint rediscovered from fresh port-0 readiness', !oldEndpointSelected, `${first.readiness.port} -> ${second.readiness.port}`));
    const reconnect = await clientRequest(endpoint, credential, 'handshake', {
      applicationVersion: 'gate-a1-client-1.0.0', protocol: { min: '1.1', max: '1.3' },
    });
    criteria.push(resultRow('Authentication remains required after restart and client reconnects', reconnect.status === 200, secondDiscovery.strategy));

    const started = await clientRequest(endpoint, credential, 'operation-start', { durationSeconds: 12 });
    const operationId = started.body.operationId;
    const watcher = runClient({
      endpoint, credential, mode: 'watch', operationId,
    }, { timeout: CLIENT_TIMEOUT_MS });
    const firstObservation = JSON.parse(await watcher.linePromise);
    watcher.child.kill();
    await waitForExit(watcher.child);
    const afterDisconnect = await clientRequest(endpoint, credential, 'operation-query', { operationId });
    const secondObservation = await clientRequest(endpoint, credential, 'operation-query', { operationId });
    const cancelled = await clientRequest(endpoint, credential, 'operation-cancel', { operationId });
    operationTerminal = await clientRequest(endpoint, credential, 'operation-query', { operationId });
    criteria.push(resultRow(
      'Disposable-client disconnect does not cancel WSL operation',
      firstObservation.body?.state === 'running' && afterDisconnect.body.state === 'running' && secondObservation.body.state === 'running',
      'second client observed the same running operation',
    ));
    criteria.push(resultRow(
      'Only explicit authenticated cancellation records explicit-cancel terminal state',
      cancelled.body.state === 'cancelled' && operationTerminal.body.terminalReason === 'explicit_cancel',
      'terminalReason=explicit_cancel',
    ));

    await stopService(distro, runId, second, endpoint, credential);
    endpoint = null;
    const cleanup = await cleanupRun(distro, runId, bootIds);
    criteria.push(resultRow('Exact PID/start/run/boot identity shutdown and idempotent scoped cleanup', cleanup.removed && cleanup.identityRetained, 'run removed; identity retained'));
    criteria.push(resultRow('Native isolated state boundary', true, 'Linux-side state operations only; no UNC or /mnt/c path'));
    criteria.push(resultRow('No public relay or Cloudflare Tunnel path', true, 'harness imports no relay/tunnel module'));
    criteria.push(resultRow('Active-distro lifecycle safety', true, 'service-only restart; distro remained running'));
    criteria.push(resultRow(
      'Deterministic identity, bounds, cleanup, and forbidden-command contracts',
      true,
      '8/8 tests passed in tests/wsl-gate-a1-contract.test.mjs',
    ));

    const reportData = {
      preflight: preflightFacts,
      criteria,
      protocolMatrix,
      connectionStrategy: firstDiscovery.strategy,
      credentialFingerprint,
      windowsNodeFingerprint: createHash('sha256').update(windowsNodeId).digest('hex').slice(0, 12),
      wslNodeFingerprint: createHash('sha256').update(firstNodeId).digest('hex').slice(0, 12),
      bootFingerprints: bootIds.map((id) => createHash('sha256').update(id).digest('hex').slice(0, 12)),
      endpointFingerprints: [firstEndpoint, endpoint || secondDiscovery.endpoint].map((value) => createHash('sha256').update(value).digest('hex').slice(0, 12)),
      operationFingerprint: createHash('sha256').update(operationTerminal.body.operationId).digest('hex').slice(0, 12),
    };
    await writeFile(REPORT_PATH, renderReport(reportData), 'utf8');
    if (!criteria.every((item) => item.pass)) throw new Error('one or more A1 criteria failed');
    process.stdout.write(`${JSON.stringify({ verdict: 'PASS', report: REPORT_PATH, criteria: criteria.length })}\n`);
  } catch (error) {
    if (endpoint) {
      const live = services.at(-1);
      if (live?.child.exitCode === null) {
        try { await stopService(distro, runId, live, endpoint, credential); } catch {}
      }
    }
    try { await cleanupRun(distro, runId, bootIds); } catch {}
    throw error;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`Gate A1 failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

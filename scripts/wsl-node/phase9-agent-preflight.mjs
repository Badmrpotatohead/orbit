import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLifecycleCommand,
  captureProtectedState,
  compareProtectedState,
  listDistributions,
} from './phase7e2-protected-distro-guard.mjs';

const TARGET = 'Ubuntu-22.04';
const ALLOWED_TARGETS = [TARGET];
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const evidencePath = resolve(
  repoRoot,
  process.argv[2] ?? 'context/audits/evidence/wsl-phase9/preflight-and-cleanup.json',
);

function run(file, args, { allowFailure = false, encoding = 'utf8' } = {}) {
  const result = spawnSync(file, args, {
    cwd: repoRoot,
    encoding,
    windowsHide: true,
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw result.error ?? new Error(
      `${file} failed (${result.status}): ${String(result.stderr ?? '').trim()}`,
    );
  }
  return result;
}

function wsl(user, executable, args = [], options = {}) {
  return run('wsl.exe', [
    '--distribution', TARGET,
    '--user', user,
    '--exec', executable,
    ...args,
  ], options);
}

function protectedSummary(state) {
  return {
    name: state.name,
    registryIdentity: state.registryIdentity,
    running: state.running,
    default: state.default,
    bootId: state.bootId,
    machineIdSha256: state.machineIdSha256,
    osReleaseSha256: state.osReleaseSha256,
    wslConfSha256: state.wslConfSha256,
    packageInventorySha256: state.packageInventorySha256,
    orbitAuthorityState: state.orbitAuthorityState,
  };
}

function parseKeyValues(output) {
  return Object.fromEntries(
    String(output).trim().split(/\r?\n/)
      .map((line) => line.split('|'))
      .filter((parts) => parts.length === 2),
  );
}

function linuxStateSummary() {
  const script = String.raw`set -eu
. /etc/os-release
printf 'ubuntuVersion|%s\n' "$VERSION_ID"
printf 'architecture|%s\n' "$(uname -m)"
if [ -d /run/systemd/system ]; then printf 'systemd|available\n'; else printf 'systemd|unavailable\n'; fi
printf 'rootFilesystem|%s\n' "$(stat -f -c '%T' /)"
printf 'packageInventorySha256|%s\n' "$(dpkg-query -W -f='\${binary:Package}\t\${Version}\t\${Architecture}\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1)"
printf 'osReleaseSha256|%s\n' "$(sha256sum /etc/os-release | cut -d' ' -f1)"
if [ -f /etc/wsl.conf ]; then
  printf 'wslConfSha256|%s\n' "$(sha256sum /etc/wsl.conf | cut -d' ' -f1)"
else
  printf 'wslConfSha256|missing\n'
fi`;
  return parseKeyValues(wsl('root', '/bin/sh', ['-c', script]).stdout);
}

function selectLinuxUser() {
  const configured = String(process.env.ORBIT_PHASE9_LINUX_USER ?? '').trim();
  if (configured) {
    assert.match(configured, /^[a-z_][a-z0-9_-]*$/i, 'invalid ORBIT_PHASE9_LINUX_USER');
    return configured;
  }
  const script = String.raw`getent passwd | awk -F: '$3 >= 1000 && $3 < 60000 && $7 !~ /(nologin|false)$/ { print $1; exit }'`;
  const user = wsl('root', '/bin/sh', ['-c', script]).stdout.trim();
  assert.match(user, /^[a-z_][a-z0-9_-]*$/i, 'no ordinary Linux login user is available');
  return user;
}

function classifyAgentCandidates(user) {
  const script = String.raw`set -eu
for command_name in claude codex gemini aider opencode; do
  resolved="$(command -v "$command_name" 2>/dev/null || true)"
  if [ -z "$resolved" ]; then
    class=missing
  else
    case "$resolved" in
      /mnt/*|*.exe) class=windows_interop ;;
      /*) class=linux_native ;;
      *) class=untrusted_resolution ;;
    esac
  fi
  printf '%s|%s\n' "$command_name" "$class"
done`;
  const result = wsl(user, '/bin/bash', ['-lc', script]);
  return String(result.stdout).trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const [id, locationClass] = line.split('|');
    return {
      id,
      installed: locationClass !== 'missing',
      locationClass,
      executed: false,
      authenticationChecked: false,
    };
  });
}

function probeNativeAuthentication(user, candidate) {
  const commands = {
    codex: {
      version: 'codex --version',
      status: 'codex login status',
    },
    claude: {
      version: 'claude --version',
      status: 'claude auth status',
    },
  };
  const probe = commands[candidate.id];
  if (!probe) {
    return {
      ...candidate,
      authenticationChecked: false,
      authenticationProbe: 'unsupported',
    };
  }
  const versionResult = wsl(user, '/bin/bash', ['-lc', probe.version], { allowFailure: true });
  const versionMatch = `${versionResult.stdout}\n${versionResult.stderr}`
    .match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/);
  const statusResult = wsl(user, '/bin/bash', ['-lc', probe.status], { allowFailure: true });
  const statusText = `${statusResult.stdout}\n${statusResult.stderr}`;
  const negative = /\b(not logged in|not authenticated|unauthenticated|signed out)\b/i.test(statusText);
  return {
    ...candidate,
    executed: true,
    authenticationChecked: true,
    authenticated: statusResult.status === 0 && !negative,
    version: versionMatch?.[0] ?? 'unreported',
  };
}

const initialDistributions = listDistributions();
assert.equal(initialDistributions.get(TARGET)?.state, 'stopped',
  `${TARGET} must begin stopped so Phase 9 can restore its initial lifecycle state`);

const protectedBefore = captureProtectedState();
const evidence = {
  prompt: '#5864',
  verdict: 'PARTIAL',
  phase: 'mandatory_linux_agent_preflight',
  sourceCommit: run('git', ['rev-parse', 'HEAD']).stdout.trim(),
  hardGate: {
    requirement: 'pre-existing Linux-local installed and authenticated coding-agent CLI',
    result: 'not_run',
    linuxUserPresent: false,
    candidates: [],
    windowsCliExecuted: false,
    agentCredentialRead: false,
    agentCredentialCopied: false,
  },
  productionMatrix: {
    orbitArtifactPackaged: false,
    orbitArtifactInstalled: false,
    authenticatedAgentTaskCompleted: false,
    ubuntu2204SoakExecuted: false,
    ubuntu2404ParityExecuted: false,
    reason: 'blocked_before_production_matrix',
  },
  topology: {
    projectCreated: false,
    projectHotPathExecuted: false,
    windowsOrUncProjectPathUsed: false,
    windowsFallbackUsed: false,
  },
  cleanup: {
    ubuntu2204InitialState: 'stopped',
    ubuntu2204FinalState: 'unknown',
    protectedLifecycleTargeted: false,
    globalShutdownIssued: false,
  },
  protectedDistribution: {
    before: protectedSummary(protectedBefore),
    after: null,
    unchanged: false,
  },
};

let linuxStateBefore = null;
let linuxStateAfter = null;
let runError = null;

try {
  assertLifecycleCommand('start', TARGET, ALLOWED_TARGETS);
  wsl('root', '/bin/true');
  linuxStateBefore = linuxStateSummary();
  const user = selectLinuxUser();
  evidence.hardGate.linuxUserPresent = true;
  let candidates = classifyAgentCandidates(user);

  const nativeCandidates = candidates.filter((candidate) => candidate.locationClass === 'linux_native');
  if (nativeCandidates.length === 0) {
    evidence.hardGate.result = 'blocked_no_linux_native_agent_cli';
  } else {
    candidates = candidates.map((candidate) => candidate.locationClass === 'linux_native'
      ? probeNativeAuthentication(user, candidate)
      : candidate);
    if (candidates.some((candidate) => candidate.authenticated === true)) {
      evidence.hardGate.result = 'ready';
      evidence.productionMatrix.reason = 'preflight_ready_production_matrix_not_started';
    } else {
      evidence.hardGate.result = 'blocked_no_authenticated_linux_native_agent_cli';
      evidence.productionMatrix.reason = 'linux_native_agent_authentication_not_proved';
    }
  }
  evidence.hardGate.candidates = candidates;
  linuxStateAfter = linuxStateSummary();
  assert.deepEqual(linuxStateAfter, linuxStateBefore,
    `${TARGET} package and configuration summary changed during preflight`);
} catch (error) {
  runError = error;
  evidence.hardGate.result = 'preflight_error';
  evidence.productionMatrix.reason = 'preflight_error';
} finally {
  try {
    const running = listDistributions().get(TARGET)?.state === 'running';
    if (running) {
      assertLifecycleCommand('stop', TARGET, ALLOWED_TARGETS);
      run('wsl.exe', ['--terminate', TARGET]);
    }
    evidence.cleanup.ubuntu2204FinalState = listDistributions().get(TARGET)?.state ?? 'missing';
    const protectedAfter = captureProtectedState();
    compareProtectedState(protectedBefore, protectedAfter, 'phase9-agent-preflight');
    evidence.protectedDistribution.after = protectedSummary(protectedAfter);
    evidence.protectedDistribution.unchanged = true;
  } catch (cleanupError) {
    evidence.cleanup.failure = cleanupError.message;
    runError ??= cleanupError;
  }
  evidence.ubuntu2204ReadOnlyState = {
    before: linuxStateBefore,
    after: linuxStateAfter,
    unchanged: Boolean(linuxStateBefore && linuxStateAfter)
      && JSON.stringify(linuxStateBefore) === JSON.stringify(linuxStateAfter),
  };
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
}

console.log(JSON.stringify(evidence, null, 2));
if (runError) {
  console.error(runError.message);
  process.exitCode = 1;
} else if (evidence.hardGate.result !== 'ready') {
  process.exitCode = 2;
}

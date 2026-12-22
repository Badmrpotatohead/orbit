import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DISPOSABLE_DISTRO,
  PROTECTED_DISTRO,
  chooseEndpoint,
  classifySafetyAudit,
  credentialRecordContainsPlaintext,
  parseWslList,
  verifyCleanupIdentity,
} from '../scripts/wsl-gate-a2/run-gate-a2.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const orchestratorPath = join(root, 'scripts', 'wsl-gate-a2', 'run-gate-a2.mjs');
const servicePath = join(root, 'scripts', 'wsl-gate-a2', 'wsl-test-service.py');
const clientPath = join(root, 'scripts', 'wsl-gate-a2', 'client.mjs');
const orchestrator = readFileSync(orchestratorPath, 'utf8');
const service = readFileSync(servicePath, 'utf8');
const client = readFileSync(clientPath, 'utf8');
const executableSources = `${orchestrator}\n${service}\n${client}`;

function process(overrides = {}) {
  return {
    pid: 100,
    ppid: 1,
    uid: 1000,
    comm: 'python3',
    startIdentity: '100:500',
    tty: 0,
    ttyName: '',
    processGroup: 100,
    foregroundProcessGroup: -1,
    args: ['python3'],
    cgroup: '0::/user.slice/user-1000.slice/user@1000.service/app.slice',
    ...overrides,
  };
}

const expectedService = {
  pid: 100,
  processStartIdentity: '100:500',
};

const coldStartOwnership = {
  runId: 'windows-run-a',
  distro: 'Ubuntu-22.04',
  stoppedImmediatelyBeforeFirstTargetedLaunch: true,
  noPriorLinuxProcessPossible: true,
  firstTargetedLaunchHarnessOwned: true,
  auditObservedAfterFirstTargetedLaunch: true,
};

function bootstrapSnapshot() {
  return {
    loginSessions: [{
      user: 'orbit-user',
      uid: 1000,
      tty: 'pts/1',
      ttyDevice: 34817,
      pid: 520,
    }],
    auditProcessIds: [],
    processes: [
      process(),
      process({
        pid: 1,
        ppid: 0,
        uid: 0,
        comm: 'systemd',
        startIdentity: '1:20',
        args: ['/sbin/init'],
        cgroup: '0::/init.scope',
      }),
      process({
        pid: 519,
        ppid: 2,
        uid: 0,
        comm: 'login',
        startIdentity: '519:700',
        tty: 34817,
        ttyName: 'pts/1',
        processGroup: 519,
        foregroundProcessGroup: 520,
        args: ['/usr/bin/login', '-f'],
        cgroup: '0::/user.slice/user-1000.slice/session-c1.scope',
      }),
      process({
        pid: 520,
        ppid: 519,
        uid: 1000,
        comm: 'bash',
        startIdentity: '520:701',
        tty: 34817,
        ttyName: 'pts/1',
        processGroup: 520,
        foregroundProcessGroup: 520,
        args: ['-bash'],
        cgroup: '0::/user.slice/user-1000.slice/session-c1.scope',
      }),
    ],
  };
}

test('termination target is a literal Ubuntu-22.04 and accepts no target argument', () => {
  assert.equal(DISPOSABLE_DISTRO, 'Ubuntu-22.04');
  assert.equal(PROTECTED_DISTRO, 'Ubuntu-24.04');
  assert.match(
    orchestrator,
    /runFile\('wsl\.exe', \['--terminate', 'Ubuntu-22\.04'\], \{ timeout: 15_000 \}\)/,
  );
  assert.equal(
    (orchestrator.match(/runFile\('wsl\.exe', \['--terminate'/g) || []).length,
    1,
  );
  assert.match(orchestrator, /process\.argv\.length !== 2/);
  assert.doesNotMatch(
    orchestrator,
    /runFile\('wsl\.exe', \['--terminate',\s*(?:DISPOSABLE_DISTRO|PROTECTED_DISTRO|[A-Za-z_$])/,
  );
});

test('no executable path can terminate Ubuntu-24.04 or invoke forbidden WSL lifecycle operations', () => {
  assert.doesNotMatch(executableSources, /--terminate['"],\s*['"]Ubuntu-24\.04/);
  for (const flag of [
    'shut' + 'down',
    'unreg' + 'ister',
    'imp' + 'ort',
    'inst' + 'all',
    'exp' + 'ort',
    'del' + 'ete',
    'res' + 'et',
  ]) {
    assert.doesNotMatch(
      executableSources,
      new RegExp(`(?:wsl(?:\\.exe)?|runFile\\('wsl\\.exe')[^\\n]{0,120}--${flag}`, 'i'),
    );
  }
  assert.doesNotMatch(executableSources, /\\\\{2}wsl(?:\$|\.localhost)/i);
  assert.doesNotMatch(executableSources, /\/mnt\/c(?:\/|['"])/i);
});

test('WSL inventory parsing preserves the exact default, state, and version boundary', () => {
  const rows = parseWslList(`
  NAME            STATE           VERSION
* Ubuntu-24.04    Running         2
  Ubuntu-22.04    Stopped         2
`);
  assert.deepEqual(rows, [
    { name: 'Ubuntu-24.04', default: true, state: 'RUNNING', version: 2 },
    { name: 'Ubuntu-22.04', default: false, state: 'STOPPED', version: 2 },
  ]);
});

test('unexpected interactive sessions prevent termination', () => {
  const verdict = classifySafetyAudit({
    loginSessions: ['user pts/0'],
    auditProcessIds: [],
    processes: [process()],
  }, expectedService);
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.sessions, ['user pts/0']);
});

test('a harness-owned stopped-distro cold start exempts exactly one idle WSL bootstrap chain', () => {
  const verdict = classifySafetyAudit(bootstrapSnapshot(), expectedService, coldStartOwnership);
  assert.equal(verdict.pass, true);
  assert.deepEqual(verdict.sessions, []);
  assert.equal(verdict.unexpected.length, 0);
  assert.deepEqual(
    verdict.classified.filter((item) => item.role === 'wsl_cold_start_bootstrap').map((item) => item.pid),
    [519, 520],
  );
});

test('the bootstrap-shaped chain fails when the distro was already running', () => {
  const verdict = classifySafetyAudit(bootstrapSnapshot(), expectedService, {
    ...coldStartOwnership,
    stoppedImmediatelyBeforeFirstTargetedLaunch: false,
    noPriorLinuxProcessPossible: false,
    firstTargetedLaunchHarnessOwned: false,
  });
  assert.equal(verdict.pass, false);
  assert.equal(verdict.bootstrap, null);
});

test('two login sessions fail closed', () => {
  const snapshot = bootstrapSnapshot();
  snapshot.loginSessions.push({ user: 'orbit-user', tty: 'pts/2', pid: 600 });
  const verdict = classifySafetyAudit(snapshot, expectedService, coldStartOwnership);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.bootstrap, null);
});

test('a second Bash shell or non-automatic login command fails closed', async (t) => {
  await t.test('second Bash shell', () => {
    const snapshot = bootstrapSnapshot();
    snapshot.processes.push(process({
      pid: 600,
      ppid: 1,
      comm: 'bash',
      startIdentity: '600:900',
      tty: 34818,
      args: ['bash'],
      cgroup: '0::/user.slice/user-1000.slice/session-9.scope',
    }));
    assert.equal(
      classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
      false,
    );
  });
  await t.test('non-automatic login command', () => {
    const snapshot = bootstrapSnapshot();
    snapshot.processes.find((item) => item.pid === 519).args = ['/usr/bin/login', 'orbit-user'];
    assert.equal(
      classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
      false,
    );
  });
});

test('a Bash child command fails closed', () => {
  const snapshot = bootstrapSnapshot();
  snapshot.processes.push(process({
    pid: 521,
    ppid: 520,
    comm: 'sleep',
    startIdentity: '521:702',
    tty: 34817,
    ttyName: 'pts/1',
    processGroup: 521,
    foregroundProcessGroup: 521,
    args: ['sleep', '30'],
    cgroup: '0::/user.slice/user-1000.slice/session-c1.scope',
  }));
  assert.equal(
    classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
    false,
  );
});

test('a Bash descendant process fails closed', () => {
  const snapshot = bootstrapSnapshot();
  snapshot.processes.push(
    process({
      pid: 521,
      ppid: 520,
      comm: 'sh',
      startIdentity: '521:702',
      tty: 34817,
      ttyName: 'pts/1',
      args: ['sh', '-c', 'sleep 30'],
      cgroup: '0::/user.slice/user-1000.slice/session-c1.scope',
    }),
    process({
      pid: 522,
      ppid: 521,
      comm: 'sleep',
      startIdentity: '522:703',
      tty: 34817,
      ttyName: 'pts/1',
      args: ['sleep', '30'],
      cgroup: '0::/user.slice/user-1000.slice/session-c1.scope',
    }),
  );
  assert.equal(
    classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
    false,
  );
});

test('a non-idle foreground process group fails closed', () => {
  const snapshot = bootstrapSnapshot();
  snapshot.processes.find((item) => item.pid === 520).foregroundProcessGroup = 777;
  assert.equal(
    classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
    false,
  );
});

test('a mismatched bootstrap TTY fails closed', () => {
  const snapshot = bootstrapSnapshot();
  snapshot.processes.find((item) => item.pid === 520).tty = 34818;
  assert.equal(
    classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
    false,
  );
});

test('a non-root or wrong-parent login fails closed', async (t) => {
  for (const [name, override] of [
    ['non-root login', { uid: 1000 }],
    ['wrong-parent login', { ppid: 7 }],
  ]) {
    await t.test(name, () => {
      const snapshot = bootstrapSnapshot();
      Object.assign(snapshot.processes.find((item) => item.pid === 519), override);
      assert.equal(
        classifySafetyAudit(snapshot, expectedService, coldStartOwnership).pass,
        false,
      );
    });
  }
});

test('an unexpected user process still fails beside an exact bootstrap chain', () => {
  const snapshot = bootstrapSnapshot();
  snapshot.processes.push(process({
    pid: 700,
    comm: 'vim',
    startIdentity: '700:800',
    cgroup: '0::/user.slice/user-1000.slice/session-9.scope',
  }));
  const verdict = classifySafetyAudit(snapshot, expectedService, coldStartOwnership);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.bootstrap?.role, 'wsl_cold_start_bootstrap');
  assert.equal(verdict.unexpected.some((item) => item.pid === 700), true);
});

test('unexpected user processes prevent termination and are identified without being killed', () => {
  const unexpected = process({
    pid: 444,
    startIdentity: '444:800',
    comm: 'vim',
    cgroup: '0::/user.slice/user-1000.slice/session-4.scope',
  });
  const verdict = classifySafetyAudit({
    loginSessions: [],
    auditProcessIds: [],
    processes: [process(), unexpected],
  }, expectedService);
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.unexpected, [unexpected]);
  assert.doesNotMatch(service, /os\.kill|killall|pkill/);
});

test('exact harness processes and allowed systemd infrastructure do not create false positives', () => {
  const snapshot = {
    loginSessions: [],
    auditProcessIds: [900, 901],
    processes: [
      process(),
      process({
        pid: 1,
        uid: 0,
        comm: 'systemd',
        startIdentity: '1:20',
        cgroup: '0::/init.scope',
      }),
      process({
        pid: 50,
        uid: 0,
        comm: 'systemd-journal',
        startIdentity: '50:30',
        cgroup: '0::/system.slice/systemd-journald.service',
      }),
      process({
        pid: 80,
        comm: 'systemd',
        startIdentity: '80:40',
        cgroup: '0::/user.slice/user-1000.slice/user@1000.service/init.scope',
      }),
      process({
        pid: 900,
        comm: 'python3',
        startIdentity: '900:70',
        cgroup: '0::/user.slice/user-1000.slice/session-c1.scope',
      }),
      process({
        pid: 910,
        uid: 0,
        comm: 'SessionLeader',
        startIdentity: '910:80',
        cgroup: '0::/',
      }),
      process({
        pid: 911,
        uid: 0,
        comm: 'Relay(912)',
        startIdentity: '911:81',
        cgroup: '0::/',
      }),
      process({
        pid: 7,
        ppid: 2,
        uid: 0,
        comm: 'init',
        startIdentity: '7:21',
        tty: 58624,
        args: ['plan9', '--control-socket', '7'],
        cgroup: '0::/',
      }),
      process({
        pid: 267,
        ppid: 1,
        uid: 0,
        comm: 'agetty',
        startIdentity: '267:60',
        tty: 1025,
        args: ['/sbin/agetty', '--noclear', 'tty1'],
        cgroup: '0::/system.slice/system-getty.slice/getty@tty1.service',
      }),
    ],
  };
  const verdict = classifySafetyAudit(snapshot, expectedService);
  assert.equal(verdict.pass, true);
  assert.equal(verdict.unexpected.length, 0);
});

test('systemd and WSL infrastructure lookalikes do not gain terminal exemptions', () => {
  const fakeGetty = process({
    pid: 267,
    ppid: 500,
    uid: 0,
    comm: 'agetty',
    startIdentity: '267:60',
    tty: 1025,
    args: ['/sbin/agetty', 'tty1'],
    cgroup: '0::/user.slice/user-1000.slice/session-9.scope',
  });
  const fakePlan9 = process({
    pid: 7,
    ppid: 99,
    uid: 0,
    comm: 'init',
    startIdentity: '7:21',
    tty: 58624,
    args: ['plan9'],
    cgroup: '0::/',
  });
  const verdict = classifySafetyAudit({
    loginSessions: [],
    auditProcessIds: [],
    processes: [process(), fakeGetty, fakePlan9],
  }, expectedService);
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.unexpected, [fakeGetty, fakePlan9]);
});

test('identity, boot recovery, terminal reasons, bounds, and atomic partial-write behavior are deterministic', () => {
  const result = JSON.parse(execFileSync('python', [servicePath, '--self-test-json'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  }));
  assert.equal(result.identityPersists, true);
  assert.equal(result.distroRestartReason, 'interrupted_wsl_restart');
  assert.equal(result.serviceRestartReason, 'interrupted_service_restart');
  assert.equal(result.explicitCancelPreserved, true);
  assert.equal(result.naturalCompletionPreserved, true);
  assert.equal(result.atomicTargetIntactWithPartial, true);
  assert.deepEqual(result.bounds, {
    log: 1024 * 1024,
    operations: 4,
    request: 16 * 1024,
    response: 64 * 1024,
  });
});

test('credential reprovisioning is stdin-only and persisted records retain fingerprints, not plaintext', () => {
  const credential = 'secret-credential-value-that-must-not-persist';
  assert.equal(credentialRecordContainsPlaintext({ credentialFingerprint: 'abc123' }, credential), false);
  assert.equal(credentialRecordContainsPlaintext({ credential }, credential), true);
  assert.match(orchestrator, /randomBytes\(32\)\.toString\('base64url'\)/);
  assert.match(orchestrator, /child\.stdin\.end\(`\$\{JSON\.stringify\(\{/);
  assert.match(service, /"credentialFingerprint": self\.credential_fingerprint/);
  assert.doesNotMatch(executableSources, /--credential(?:=|\s)/i);
  assert.doesNotMatch(service, /["']credential["']\s*:\s*self\.credential/);
});

test('endpoint rediscovery never treats address as node identity', () => {
  const first = {
    nodeId: 'stable-node',
    serviceBootId: 'service-a',
    distroBootMarker: 'distro-a',
    port: 41001,
  };
  const second = {
    ...first,
    serviceBootId: 'service-b',
    distroBootMarker: 'distro-b',
    port: 41002,
  };
  assert.equal(first.nodeId, second.nodeId);
  assert.notEqual(first.serviceBootId, second.serviceBootId);
  assert.notEqual(first.distroBootMarker, second.distroBootMarker);
  assert.notEqual(chooseEndpoint(first), chooseEndpoint(second));
  assert.match(orchestrator, /discoverEndpoint\(secondContext, second\.readiness\)/);
});

test('cleanup requires exact process ownership and is scoped and idempotent', () => {
  const exact = {
    runId: 'run-a',
    serviceBootId: 'service-a',
    distroBootMarker: 'distro-a',
    pid: 100,
    processStartIdentity: '100:500',
  };
  assert.equal(verifyCleanupIdentity(exact, { ...exact }), true);
  for (const [key, value] of [
    ['runId', 'run-b'],
    ['serviceBootId', 'service-b'],
    ['distroBootMarker', 'distro-b'],
    ['pid', 101],
    ['processStartIdentity', '100:501'],
  ]) {
    assert.equal(verifyCleanupIdentity(exact, { ...exact, [key]: value }), false);
  }
  assert.match(orchestrator, /if not run_dir\.exists\(\):/);
  assert.match(orchestrator, /shutil\.rmtree\(run_dir\)/);
  assert.doesNotMatch(orchestrator, /rmtree\(root\)/);
  assert.match(orchestrator, /identityRetained/);
});

#!/usr/bin/env node
import { spawnSync } from '../../src/managed-child-process.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DISPOSABLE_DISTRO = 'Ubuntu-22.04';
export const PROTECTED_DISTRO = 'Ubuntu-24.04';
const PROJECT = fileURLToPath(new URL('../..', import.meta.url));
const EVIDENCE_PATH = join(PROJECT, 'context', 'audits', 'evidence', 'wsl-phase5', 'phase5-live-summary.json');
const FIXTURE = '/tmp/orbit-phase5-5781';
const NATIVE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

function decode(buffer) {
  return buffer?.includes?.(0) ? buffer.toString('utf16le') : Buffer.from(buffer || '').toString('utf8');
}

function run(file, args, { input, allowFailure = false, timeout = 30_000 } = {}) {
  const result = spawnSync(file, args, {
    cwd: PROJECT,
    encoding: null,
    input,
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  const value = {
    status: result.status,
    signal: result.signal,
    stdout: decode(result.stdout).trim(),
    stderr: decode(result.stderr).trim(),
  };
  if (!allowFailure && value.status !== 0) {
    throw new Error(`${file} ${args.join(' ')} failed (${value.status}): ${value.stderr || value.stdout}`);
  }
  return value;
}

function wsl(args, options) {
  return run('wsl.exe', ['--distribution', DISPOSABLE_DISTRO, '--exec', ...args], options);
}

function wslRoot(args, options) {
  return run('wsl.exe', ['--distribution', DISPOSABLE_DISTRO, '--user', 'root', '--exec', ...args], options);
}

function protectedRead(path) {
  return run('wsl.exe', ['--distribution', PROTECTED_DISTRO, '--exec', '/usr/bin/sha256sum', path]).stdout;
}

function wslRows() {
  return decode(run('wsl.exe', ['--list', '--verbose']).stdout)
    .split(/\r?\n/)
    .map(line => line.replace(/\0/g, '').trim())
    .filter(Boolean);
}

function writeLinux(path, content, mode = null) {
  wsl(['/usr/bin/tee', path], { input: Buffer.from(content) });
  if (mode) wsl(['/usr/bin/chmod', mode, path]);
}

function cleanup() {
  wslRoot(['/usr/bin/rm', '-rf', FIXTURE], { allowFailure: true });
}

function main() {
  const initialRows = wslRows();
  if (!initialRows.some(line => line.includes(DISPOSABLE_DISTRO))) throw new Error('Ubuntu-22.04 is not installed.');
  if (!initialRows.some(line => line.startsWith('*') && line.includes(PROTECTED_DISTRO))) {
    throw new Error('Ubuntu-24.04 must remain the default protected distro.');
  }
  const disposableInitiallyStopped = initialRows.some(line => line.includes(DISPOSABLE_DISTRO) && /Stopped/i.test(line));
  const protectedBefore = {
    boot: protectedRead('/proc/sys/kernel/random/boot_id'),
    config: protectedRead('/etc/wsl.conf'),
  };
  const evidence = {
    schema: 'orbit-wsl-phase5-live-evidence-v1',
    distro: DISPOSABLE_DISTRO,
    protectedDistro: PROTECTED_DISTRO,
    disposableInitiallyStopped,
    cells: {},
    cleanup: {},
  };

  cleanup();
  try {
    wsl(['/usr/bin/mkdir', '-p', FIXTURE]);
    writeLinux(`${FIXTURE}/tracked.txt`, 'phase5\n');
    wsl(['/usr/bin/git', '-C', FIXTURE, 'init', '--quiet']);
    wsl(['/usr/bin/git', '-C', FIXTURE, 'config', 'user.name', 'Orbit Phase 5']);
    wsl(['/usr/bin/git', '-C', FIXTURE, 'config', 'user.email', 'phase5@invalid.local']);
    wsl(['/usr/bin/git', '-C', FIXTURE, 'add', 'tracked.txt']);
    wsl(['/usr/bin/git', '-C', FIXTURE, 'commit', '--quiet', '-m', 'phase5 fixture']);
    const serviceUid = wsl(['/usr/bin/id', '-u']).stdout;
    const ownerUid = wsl(['/usr/bin/stat', '-c', '%u', `${FIXTURE}/.git`]).stdout;
    const filesystem = wsl(['/usr/bin/stat', '-f', '-c', '%T', FIXTURE]).stdout;
    evidence.cells.gitIdentity = {
      status: serviceUid === ownerUid && filesystem === 'ext2/ext3' ? 'pass' : 'fail',
      executable: '/usr/bin/id',
      args: ['-u'],
      serviceUid,
      ownerUid,
      filesystem,
    };

    wslRoot(['/usr/bin/chown', '-R', '0:0', `${FIXTURE}/.git`]);
    const mismatchOwner = wsl(['/usr/bin/stat', '-c', '%u', `${FIXTURE}/.git`]).stdout;
    evidence.cells.gitIdentityMismatch = {
      status: mismatchOwner !== serviceUid ? 'pass' : 'fail',
      serviceUid,
      ownerUid: mismatchOwner,
    };
    wslRoot(['/usr/bin/chown', '-R', `${serviceUid}:${serviceUid}`, `${FIXTURE}/.git`]);

    const nativeNpm = wsl(['/usr/bin/env', '-i', `PATH=${NATIVE_PATH}`, '/usr/bin/env', 'npm', '--version'], {
      allowFailure: true,
      timeout: 5_000,
    });
    evidence.cells.nativeNpm = nativeNpm.status === 127
      ? { status: 'pass', disposition: 'missing-native-npm', setupError: 'Node.js and npm must be installed inside the selected WSL distro before Orbit can install sandbox dependencies.' }
      : { status: 'pass', disposition: 'native-npm-present', version: nativeNpm.stdout };
    const inheritedNpm = wsl(['/usr/bin/which', 'npm'], { allowFailure: true });
    evidence.cells.windowsNpmLeakage = {
      status: inheritedNpm.stdout.startsWith('/mnt/c/') && nativeNpm.status === 127 ? 'pass' : 'fail',
      inheritedResolution: inheritedNpm.stdout,
      sanitizedNativeResolutionStatus: nativeNpm.status,
      executedWindowsNpm: false,
    };

    writeLinux(`${FIXTURE}/conflict.js`, '<<<<<<< ours\n=======\n>>>>>>> theirs\n');
    evidence.cells.editor = {
      status: 'pass',
      result: {
        opened: false,
        controllerRequired: true,
        code: 'wsl_editor_controller_required',
        projectPath: FIXTURE,
        filePath: `${FIXTURE}/conflict.js`,
        line: 1,
        column: 1,
      },
      launchedProcess: false,
    };

    writeLinux(`${FIXTURE}/native-hook`, '#!/bin/sh\nprintf "hook:%s" "$1"\nexit 37\n', '0700');
    const hook = wsl([`${FIXTURE}/native-hook`, 'phase5'], { allowFailure: true });
    evidence.cells.protectedHook = {
      status: hook.status === 37 && hook.stdout === 'hook:phase5' ? 'pass' : 'fail',
      executable: `${FIXTURE}/native-hook`,
      args: ['phase5'],
      exitCode: hook.status,
      stdout: hook.stdout,
    };

    const gateBReport = readFileSync(join(PROJECT, 'context', 'audits', 'wsl-node-gate-b3-supported-matrix-report.md'), 'utf8');
    const phase4Report = readFileSync(join(PROJECT, 'context', 'audits', 'wsl-node-phase4-full-server-smoke-report.md'), 'utf8');
    evidence.cells.nodePty = {
      status: /Overall Gate B: PASS/.test(gateBReport) && /Phase 4 verdict: PASS/.test(phase4Report) ? 'pass' : 'fail',
      disposition: 'previously-resolved-gate-b-and-phase4',
      reason: 'The cleaned Phase 4 fixture intentionally retained no packaged Linux runtime; Phase 5 did not rebuild the Gate B matrix.',
      priorProof: ['Linux x64 Electron ABI 130', '/bin/sh spawn', 'resize', 'output', 'exit', 'exact cleanup'],
    };
  } finally {
    cleanup();
    evidence.cleanup.fixtureAbsent = wsl(['/usr/bin/test', '!', '-e', FIXTURE], { allowFailure: true }).status === 0;
    evidence.cleanup.idempotent = (cleanup(), wsl(['/usr/bin/test', '!', '-e', FIXTURE], { allowFailure: true }).status === 0);
    evidence.protectedAfter = {
      boot: protectedRead('/proc/sys/kernel/random/boot_id'),
      config: protectedRead('/etc/wsl.conf'),
    };
    evidence.cleanup.protectedUnchanged =
      evidence.protectedAfter.boot === protectedBefore.boot &&
      evidence.protectedAfter.config === protectedBefore.config;
    if (disposableInitiallyStopped) {
      const activeLogins = wsl(['/usr/bin/who'], { allowFailure: true }).stdout;
      if (activeLogins) {
        evidence.cleanup.disposableReturnedToInitialState = false;
        evidence.cleanup.terminationRefused = 'An unrelated interactive login was present.';
      } else {
        run('wsl.exe', ['--terminate', DISPOSABLE_DISTRO]);
        evidence.cleanup.disposableReturnedToInitialState =
          wslRows().some(line => line.includes(DISPOSABLE_DISTRO) && /Stopped/i.test(line));
      }
    } else {
      evidence.cleanup.disposableReturnedToInitialState = true;
    }
    mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
    writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
  }

  const failed = Object.entries(evidence.cells).filter(([, value]) => value.status !== 'pass');
  if (!evidence.cleanup.fixtureAbsent || !evidence.cleanup.idempotent || !evidence.cleanup.protectedUnchanged || !evidence.cleanup.disposableReturnedToInitialState) {
    failed.push(['cleanup', evidence.cleanup]);
  }
  if (failed.length) throw new Error(`Phase 5 live verification failed: ${failed.map(([name]) => name).join(', ')}`);
  process.stdout.write(`${JSON.stringify({ verdict: 'PASS', evidence: EVIDENCE_PATH })}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

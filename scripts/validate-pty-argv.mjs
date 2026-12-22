import { createRequire } from 'node:module';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';
import { randomUUID } from 'node:crypto';
import { buildAgentPtyPowerShellCommand } from '../src/server.js';

const require = createRequire(import.meta.url);
const pty = require('node-pty');

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const captureScript = join(root, 'scripts', '_argv-echo.mjs');
const nodeCommand = process.execPath;

const promptFixture = [
  'quotes: "double" and \'single\'',
  'newline:',
  'line two',
  'adjacent slash quote one: \\"',
  'adjacent slash quote two: \\\\"',
].join('\n');

const shapes = [
  {
    name: 'claude',
    args: ['--permission-mode', 'bypassPermissions', promptFixture],
  },
  {
    name: 'codex',
    args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'never', promptFixture],
  },
];

function findPwsh() {
  const probe = spawnSync('where.exe', ['pwsh.exe'], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  return String(probe.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
}

function probePwsh(pwshPath) {
  const probe = spawnSync(pwshPath, [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "$ErrorActionPreference='Stop'; $PSNativeCommandArgumentPassing='Standard'; $v=$PSVersionTable.PSVersion; \"$($v.Major).$($v.Minor).$($v.Patch)|$PSNativeCommandArgumentPassing\"",
  ], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  const out = String(probe.stdout || '').trim();
  const [version, argMode] = out.split('|');
  const [major, minor] = String(version || '').split('.').map((n) => Number.parseInt(n, 10));
  const ok = Number.isFinite(major) && (major > 7 || (major === 7 && minor >= 3)) && argMode === 'Standard';
  return { version, argMode, ok };
}

function extractJsonArray(output) {
  const text = String(output || '');
  const candidates = text.match(/\[(?:"(?:\\.|[^"\\])*"(?:,"(?:\\.|[^"\\])*")*)?\]/g) || [];
  for (const trimmed of candidates) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Keep scanning; PTY output may contain prompts or banners.
    }
  }
  return null;
}

function formatValue(value) {
  return JSON.stringify(value);
}

function diffArgs(expected, received) {
  const max = Math.max(expected.length, received.length);
  const rows = [];
  for (let i = 0; i < max; i++) {
    if (expected[i] !== received[i]) {
      rows.push(`  [${i}] expected=${formatValue(expected[i])} received=${formatValue(received[i])}`);
    }
  }
  return rows.join('\n');
}

function runShape({ name, args }, pwshPath) {
  return new Promise((resolve) => {
    const markerFile = join(tmpdir(), `orbit-pty-argv-${name}-${randomUUID()}.marker`);
    const expected = args;
    const commandArgs = [captureScript, ...args];
    const shellCommand = buildAgentPtyPowerShellCommand({
      command: nodeCommand,
      args: commandArgs,
      cwd: root,
      markerFile,
      standardArgPassing: true,
    });
    const shellArgs = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-Command', shellCommand];
    const child = pty.spawn(pwshPath, shellArgs, {
      name: 'xterm-256color',
      cols: 220,
      rows: 50,
      cwd: root,
      env: {
        ...process.env,
        LANG: 'en_US.UTF-8',
        FORCE_COLOR: '0',
        TERM: 'xterm-256color',
      },
      useConpty: process.platform === 'win32',
    });

    let output = '';
    let done = false;
    const finish = (status, details = '') => {
      if (done) return;
      done = true;
      clearInterval(markerPoll);
      clearTimeout(timeout);
      try { child.write('exit\r'); } catch { /* already gone */ }
      try { if (existsSync(markerFile)) unlinkSync(markerFile); } catch { /* best effort */ }
      setTimeout(() => resolve({ name, status, details, output, expected }), 300);
    };

    child.onData((data) => {
      output += data;
    });
    child.onExit(({ exitCode }) => {
      if (!done && exitCode !== 0) finish('FAIL', `PTY shell exited early with code ${exitCode}`);
    });

    let markerSeen = false;
    const markerPoll = setInterval(() => {
      if (!existsSync(markerFile)) return;
      if (markerSeen) return;
      markerSeen = true;
      setTimeout(() => {
        const received = extractJsonArray(output);
        if (!received) {
          finish('FAIL', 'Capture JSON was not found in PTY output');
          return;
        }
        const pass = JSON.stringify(received) === JSON.stringify(expected);
        finish(pass ? 'PASS' : 'FAIL', pass ? 'byte-identical argv' : `argv mismatch\n${diffArgs(expected, received)}`);
      }, 500);
    }, 100);

    const timeout = setTimeout(() => {
      finish('FAIL', 'Timed out waiting for PTY argv capture marker');
    }, 10000);
  });
}

const pwshPath = findPwsh();
if (!pwshPath) {
  console.log('pwsh: NOT FOUND');
  process.exit(1);
}

const pwsh = probePwsh(pwshPath);
console.log(`pwsh: ${pwsh.version || 'unknown'} (${pwshPath})`);
console.log(`PSNativeCommandArgumentPassing after forcing Standard: ${pwsh.argMode || 'unknown'}`);
console.log('branch: pwsh-Standard');

if (!pwsh.ok) {
  console.log('FAIL: pwsh >= 7.3 with Standard argument passing is required');
  process.exit(1);
}

let failed = false;
for (const shape of shapes) {
  const result = await runShape(shape, pwshPath);
  console.log(`${result.name}: ${result.status} - ${result.details}`);
  if (result.status !== 'PASS') {
    console.log('expected:', JSON.stringify(result.expected));
    const received = extractJsonArray(result.output);
    console.log('received:', JSON.stringify(received));
    failed = true;
  }
}

console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
process.exit(failed ? 1 : 0);

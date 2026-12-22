import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resolveSecurityNpmCommand,
  SECURITY_NPM_AUDIT_ARGS,
} from '../src/security/commands.js';

const auditArgs = [...SECURITY_NPM_AUDIT_ARGS];

function fixtureFiles(...paths) {
  const files = new Set(paths);
  return (value) => files.has(value);
}

// Windows fixtures use real drive-letter paths with spaces so the resolver is
// exercised with Windows path rules on every host operating system.
test('security npm command keeps the direct npm argv on POSIX', () => {
  const command = resolveSecurityNpmCommand(auditArgs, { platform: 'darwin' });
  assert.deepEqual(command, { command: 'npm', args: auditArgs });
});

test('Windows Electron uses its bundled npm CLI through run-as-node', () => {
  const execPath = 'C:\\Users\\Example User\\AppData\\Local\\Programs\\Orbit by Sivants\\Orbit by Sivants.exe';
  const npmCli = 'C:\\Users\\Example User\\AppData\\Local\\Programs\\Orbit by Sivants\\node_modules\\npm\\bin\\npm-cli.js';
  const command = resolveSecurityNpmCommand(auditArgs, {
    platform: 'win32',
    execPath,
    env: { Path: '' },
    isElectronRuntime: true,
    fileExists: fixtureFiles(npmCli),
  });
  assert.deepEqual(command, {
    command: execPath,
    args: [npmCli, ...auditArgs],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });
});

test('Windows resolves a PATH Node/npm-cli pair and preserves audit argv', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const npmCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  const command = resolveSecurityNpmCommand(auditArgs, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\Orbit by Sivants\\Orbit by Sivants.exe',
    env: { PATH: 'C:\\Windows\\System32;"C:\\Program Files\\nodejs";D:\\Other Tools' },
    fileExists: fixtureFiles(node, npmCli),
  });
  assert.deepEqual(command, { command: node, args: [npmCli, ...auditArgs] });
  assert.equal(command.args.some((value) => value.includes('&') || value.includes('|')), false);
});

test('Windows permits a direct npm.exe fallback but never returns npm.cmd', () => {
  const npmExe = 'D:\\npm only\\npm.exe';
  const npmCmd = 'D:\\npm only\\npm.cmd';
  const command = resolveSecurityNpmCommand(auditArgs, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\Orbit by Sivants\\Orbit by Sivants.exe',
    env: { Path: 'D:\\npm only' },
    fileExists: fixtureFiles(npmExe, npmCmd),
  });
  assert.deepEqual(command, { command: npmExe, args: auditArgs });
  assert.equal(/\.(?:cmd|bat)$/i.test(command.command), false);
});

test('Windows npm.cmd-only installations fail closed for coverage-gap handling', () => {
  assert.throws(
    () => resolveSecurityNpmCommand(auditArgs, {
      platform: 'win32',
      execPath: 'C:\\Program Files\\Orbit by Sivants\\Orbit by Sivants.exe',
      env: { Path: 'D:\\npm only' },
      fileExists: fixtureFiles('D:\\npm only\\npm.cmd', 'D:\\npm only\\npm.bat'),
    }),
    (error) => error?.code === 'SECURITY_NPM_UNAVAILABLE',
  );
});

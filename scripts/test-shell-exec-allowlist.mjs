import assert from 'node:assert/strict';

import {
  isReadOnlyShellCommand,
  validateExecCommand,
  validateReadOnlyPowerShellScript,
} from '../src/shell-exec-policy.js';

const psAccept = [
  'Get-Date',
  'Get-Location',
  "Get-Content 'package.json'",
  "Test-Path 'package.json'",
  "Get-ChildItem 'C:\\X' | Select-Object Name,Length",
  "get-childitem 'C:\\X' | select-object Name,Length",
];

const psReject = [
  'Remove-Item x',
  'Get-ChildItem | Remove-Item',
  'Get-ChildItem | where-object { Remove-Item }',
  'Get-ChildItem | Where-Object Name',
  'Get-ChildItem | ForEach-Object Name',
  'Get-Process | Select-Object @{e={Remove-Item x}}',
  'Get-Content ..\\..\\secret',
  'Stop-Process -Name x',
];

const shellAccept = [
  'where pwsh',
  'WHERE pwsh',
  "git -C 'C:\\path' status",
  'git log --pretty=format:"%h %s"',
];

const shellReject = [
  'git commit -m x',
  'echo a && echo b',
  'git log | echo a',
  'git push',
  'git checkout main',
  'git reset --hard',
  'npm install',
  'rm file',
  'del file',
];

const macAccept = [
  'cat package.json',
  'ls src',
  'grep version package.json',
  'pwd',
  'echo hello',
  'test -f package.json',
  'date',
  'node -e "console.log(1)"',
  'git log --oneline',
  'npm list',
];

const macReject = [
  'rm file',
  'mv a b',
  'chmod 777 file',
  'sudo ls',
  'curl https://example.com',
  'wget https://example.com',
  'echo a > file',
  'powershell -Command "Get-Content package.json"',
];

for (const command of psAccept) {
  assert.equal(validateReadOnlyPowerShellScript(command).ok, true, `expected PowerShell accept: ${command}`);
}

for (const command of psReject) {
  assert.equal(validateReadOnlyPowerShellScript(command).ok, false, `expected PowerShell reject: ${command}`);
}

for (const command of shellAccept) {
  assert.equal(isReadOnlyShellCommand(command), true, `expected shell accept: ${command}`);
}

for (const command of shellReject) {
  assert.equal(isReadOnlyShellCommand(command), false, `expected shell reject: ${command}`);
}

for (const command of macAccept) {
  assert.equal(validateExecCommand(command, { platform: 'darwin' }).error, undefined, `expected macOS accept: ${command}`);
}

for (const command of macReject) {
  assert.notEqual(validateExecCommand(command, { platform: 'darwin' }).error, undefined, `expected macOS reject: ${command}`);
}

console.log('shell exec allowlist self-check passed');

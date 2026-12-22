import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const macReset = readFileSync(new URL('../scripts/reset-orbit.command', import.meta.url), 'utf8');
const windowsReset = readFileSync(new URL('../scripts/reset-orbit.cmd', import.meta.url), 'utf8');

test('mac reset resolves config before deletion and removes only guarded Qubic', () => {
  assert.ok(macReset.indexOf('CONFIG_PROJECTS_ROOT=') < macReset.indexOf('rm -rf "${HOME}/.orbit"'));
  assert.match(macReset, /QUBIC_DIR="\$\{PROJECTS_ROOT%\/\}\/Qubic"/);
  assert.match(macReset, /\[ "\$\{QUBIC_DIR##\*\/\}" = "Qubic" \]/);
  assert.match(macReset, /rm -rf -- "\$\{QUBIC_DIR\}"/);
  assert.doesNotMatch(macReset, /rm -rf(?: --)? "\$\{PROJECTS_ROOT\}"/);
  assert.match(macReset, /Other project directories under .* are untouched/);
});

test('Windows reset resolves config before deletion and removes only guarded Qubic', () => {
  assert.ok(windowsReset.indexOf('ConvertFrom-Json') < windowsReset.indexOf('rmdir /s /q "%USERPROFILE%\\.orbit"'));
  assert.match(windowsReset, /set "QUBIC_DIR=%PROJECTS_ROOT%\\Qubic"/);
  assert.match(windowsReset, /GetFileName\(\$qubic\) -eq 'Qubic'/);
  assert.match(windowsReset, /GetDirectoryName\(\$qubic\).* -eq \$root/);
  assert.match(windowsReset, /Remove-Item -LiteralPath \$qubic/);
  assert.doesNotMatch(windowsReset, /Remove-Item -LiteralPath \$root/);
  assert.doesNotMatch(windowsReset, /rmdir \/s \/q "%PROJECTS_ROOT%"/i);
  assert.match(windowsReset, /Other project directories under .* are untouched/);
});

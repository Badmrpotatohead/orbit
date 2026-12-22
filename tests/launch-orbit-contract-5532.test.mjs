import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const launcher = readFileSync(new URL('../launch-orbit.vbs', import.meta.url), 'utf8');

test('launcher contains no broad inline process sweep', () => {
  assert.doesNotMatch(launcher, /Get-CimInstance/i);
  assert.doesNotMatch(launcher, /Stop-Process/i);
  assert.doesNotMatch(launcher, /Where-Object/i);
});

test('launcher runs the safe sweep synchronously and hidden before Electron', () => {
  assert.match(launcher, /sweepScript\s*=\s*orbitDir\s*&\s*"\\scripts\\kill-stale-orbit\.mjs"/i);
  assert.match(launcher, /sweepCommand\s*=\s*""""\s*&\s*nodeExe\s*&\s*""" """\s*&\s*sweepScript\s*&\s*""""/i);

  const sweepRun = launcher.search(/WshShell\.Run\s+sweepCommand\s*,\s*0\s*,\s*True/i);
  const electronRun = launcher.search(/WshShell\.Run\s+""""\s*&\s*electronExe[\s\S]*?,\s*0\s*,\s*False/i);
  assert.ok(sweepRun >= 0, 'safe sweep must run with hidden window style and wait enabled');
  assert.ok(electronRun >= 0, 'Electron launch contract must remain hidden and asynchronous');
  assert.ok(sweepRun < electronRun, 'safe sweep must finish before Electron starts');
});

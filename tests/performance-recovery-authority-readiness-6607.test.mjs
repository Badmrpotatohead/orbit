import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'verify-performance-authority-readiness-6607.mjs');
const output = path.join(root, '.orbit', 'tmp', 'performance-recovery-authority-readiness-6607.json');
const marker = 'ORBIT_AUTHORITY_READINESS_6607=';

test('Prompt #6607 preflight proves isolated authority runtime readiness', () => {
  const result = spawnSync(process.execPath, [script, `--output=${output}`], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = String(result.stdout).split(/\r?\n/).find((value) => value.startsWith(marker));
  assert.ok(line, `missing ${marker}`);
  const evidence = JSON.parse(line.slice(marker.length));
  assert.equal(evidence.ok, true);
  assert.equal(evidence.promptNumber, 6607);
  assert.equal(evidence.dependencies.colour.local, true);
  assert.equal(evidence.dependencies.sharp.loaded, true);
  assert.equal(evidence.dependencies.electron.executableExists, true);
  assert.equal(evidence.entryPoints.length, 6);
  assert.equal(evidence.entryPoints.every((entry) => entry.parsed === true), true);
  assert.equal(existsSync(output), true);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), evidence);
});

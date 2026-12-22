import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const runner = join(repoRoot, 'scripts', 'run-electron-node-test-globs.mjs');
const measurementPath = join(repoRoot, '.orbit', 'tmp', `full-coverage-runner-7072-${process.pid}.json`);

function runRunner(args) {
  return spawnSync(process.execPath, [runner, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
}

test.after(() => rmSync(measurementPath, { force: true }));

test('full-coverage globs select every on-disk suite without starting tests', () => {
  const result = runRunner([
    '--require-full-coverage',
    '--coverage-check-only',
    `--measurement-out=${measurementPath}`,
    'test/*.test.js',
    'tests/*.test.js',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Test coverage: selected (\d+) of \1 test file\(s\) on disk\./);
  assert.match(result.stdout, /Coverage check only: no tests were run\./);
  const measurement = JSON.parse(readFileSync(measurementPath, 'utf8'));
  assert.equal(measurement.coverage.selectedCount, measurement.coverage.onDiskCount);
  assert.deepEqual(measurement.coverage.missingFiles, []);
  assert.deepEqual(measurement.batches, []);
});

test('required coverage rejects a short explicit list before starting tests', () => {
  const result = runRunner([
    '--require-full-coverage',
    'tests/full-test-coverage-runner-7072.test.mjs',
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /Test coverage: selected 1 of \d+ test file\(s\) on disk\./);
  assert.match(result.stderr, /FULL COVERAGE REQUIRED: selected 1 of \d+ test file\(s\); missing \d+:/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Baseline check:|BATCH TIMEOUT:|UNBASELINED FAILURE:/);
});

test('npm and weekly workflow keep the full lane isolated from push coverage', () => {
  const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    packageJson.scripts['test:default'],
    'node scripts/run-electron-node-test-globs.mjs test/*.test.js tests/*.test.js',
  );
  assert.match(packageJson.scripts['test:full'], /"test\/\*\.test\.js" "tests\/\*\.test\.js" --require-full-coverage$/);

  const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /weekly-electron-abi-suite:[\s\S]*if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /weekly-electron-abi-suite:[\s\S]*timeout-minutes: 120/);
  assert.match(workflow, /npm run test:full -- --measurement-out=\.orbit\/full-coverage-measurement\.json/);
  assert.match(workflow, /uses: actions\/upload-artifact@v4[\s\S]*name: full-coverage-measurement/);
});

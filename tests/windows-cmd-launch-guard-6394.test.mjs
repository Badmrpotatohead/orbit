import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const guard = join(root, 'scripts', 'lint-windows-cmd-launches.mjs');

async function runGuard(file) {
  try {
    await execFileAsync(process.execPath, [guard, file], { cwd: root });
    return { status: 0, stdout: '', stderr: '' };
  } catch (error) {
    return { status: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

test('Windows .cmd/.bat launch guard rejects a bad call and accepts process.execPath', async () => {
  await mkdir(join(root, '.orbit', 'tmp'), { recursive: true });
  const temp = await mkdtemp(join(root, '.orbit', 'tmp', 'windows-cmd-guard-'));
  try {
    const bad = join(temp, 'bad.mjs');
    const good = join(temp, 'good.mjs');
    await writeFile(bad, "import { spawnSync } from 'node:child_process';\nspawnSync('npm.cmd', ['run', 'build']);\n");
    await writeFile(good, "import { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['npm-cli.js', 'run', 'build']);\n");

    const badResult = await runGuard(bad);
    assert.notEqual(badResult.status, 0);
    assert.match(badResult.stderr, /Windows \.cmd\/.bat launch without shell/);

    const goodResult = await runGuard(good);
    assert.equal(goodResult.status, 0, goodResult.stderr);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { spawn } from '../src/managed-child-process.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function stdioPipeListenerSetup() {
  const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const begin = '// STDIO_PIPE_ERROR_LISTENERS_BEGIN';
  const end = '// STDIO_PIPE_ERROR_LISTENERS_END';
  const startAt = source.indexOf(begin);
  const endAt = source.indexOf(end);
  if (startAt < 0 || endAt < 0 || endAt <= startAt) return '';
  return source.slice(startAt + begin.length, endAt);
}

function runBrokenStdoutChild({ listenerSource, configDir }) {
  const loggerUrl = pathToFileURL(join(repoRoot, 'src', 'logger.js')).href;
  const childCode = `
    import { log } from ${JSON.stringify(loggerUrl)};
    new Function('log', ${JSON.stringify(listenerSource)})(log);
    let uncaught = null;
    process.on('uncaughtException', error => {
      uncaught = error?.code || error?.message || String(error);
      process.stderr.write('uncaughtException:' + uncaught + '\\n');
      process.exit(42);
    });
    process.stderr.write('ready\\n');
    process.stdin.once('data', () => {
      let writes = 0;
      const writeAgain = () => {
        console.log('stdout pipe regression ' + writes);
        writes += 1;
        if (writes < 10000) setImmediate(writeAgain);
        else setTimeout(() => process.exit(uncaught ? 42 : 0), 100);
      };
      writeAgain();
    });
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'node.exe' : process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: repoRoot,
      env: { ...process.env, ORBIT_CONFIG_DIR: configDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let ready = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
      ready += chunk.toString();
      if (ready.includes('ready\n') && !child.stdout.destroyed) {
        child.stdout.once('close', () => child.stdin.end('start'));
        child.stdout.destroy();
      }
    });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

test('server stdout EPIPE is absorbed after the parent closes its pipe', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'orbit-stdio-pipe-8165-'));
  try {
    const result = await runBrokenStdoutChild({ listenerSource: stdioPipeListenerSetup(), configDir });
    assert.equal(result.code, 0, `child should survive a broken stdout pipe; stderr: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /uncaughtException:/);

    const logPath = join(configDir, 'orbit.log');
    assert.ok(existsSync(logPath), `the child should log the pipe error; stderr: ${result.stderr}`);
    const fileLog = readFileSync(logPath, 'utf8');
    const notices = fileLog.match(/\[stdio\] stdout pipe closed \(EPIPE\) — console output disabled, file log continues/g) || [];
    assert.equal(notices.length, 1, 'the file log should record the first stdout pipe failure exactly once');
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { getDatabase } = await import('../src/db-driver.js');
const productionQueue = join(homedir(), '.orbit', 'queue.db');

test('the test harness rejects the resolved production queue database path', () => {
  assert.throws(
    () => getDatabase(productionQueue),
    /Test harness refused to open the production queue database/,
  );
});

test('the guard also reaches child test processes', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const script = `import(${JSON.stringify(new URL('../src/db-driver.js', import.meta.url).href)}).then(({ getDatabase }) => getDatabase(${JSON.stringify(productionQueue)}))`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Test harness refused to open the production queue database/);
});

test('a queue test can still open an isolated temporary database', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-production-queue-guard-'));
  const databasePath = join(stateRoot, 'queue.db');
  try {
    const db = getDatabase(databasePath);
    db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY)');
    db.close();
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

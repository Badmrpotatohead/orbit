import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import test from 'node:test';
import Database from 'better-sqlite3';

import { electronBinary } from './helpers/electron-binary.mjs';

const execFileAsync = promisify(execFile);
const queueSource = new URL('../src/queue.js', import.meta.url);

function buildCreateTableColumns(source) {
  const match = source.match(/CREATE TABLE IF NOT EXISTS builds \(\r?\n([\s\S]*?)\r?\n    \);/);
  assert.ok(match, 'builds CREATE TABLE definition must be present');
  return match[1].split(/\r?\n/).filter(Boolean).map((line) => {
    const column = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s+/);
    assert.ok(column, `unrecognized builds column definition: ${line}`);
    return column[1];
  });
}

async function initQueueInFreshProcess(configDir) {
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueSource.href)});
    await queue.initQueue();
    const db = queue.getDb();
    const columns = db.prepare('PRAGMA table_info(builds)').all().map((row) => row.name);
    db.close();
    console.log(JSON.stringify({ columns }));
  `;
  const execution = await execFileAsync(electronBinary, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  const stdout = typeof execution === 'string' || Buffer.isBuffer(execution)
    ? execution
    : execution.stdout;
  assert.ok(stdout, 'schema fixture must emit its result');
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

function makeConfigDir() {
  const configDir = mkdtempSync(join(tmpdir(), 'orbit-queue-schema-7534-'));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    projectsRoot: configDir,
    projects: {},
    settings: {},
  }), 'utf8');
  return configDir;
}

test('builds CREATE TABLE column list has no duplicate names', () => {
  const columns = buildCreateTableColumns(readFileSync(queueSource, 'utf8'));
  assert.equal(new Set(columns).size, columns.length, `duplicate builds columns: ${columns.join(', ')}`);
});

test('initQueue creates a fresh builds table with exactly one duration_ms column', async () => {
  const configDir = makeConfigDir();
  try {
    const { columns } = await initQueueInFreshProcess(configDir);
    assert.equal(columns.filter((name) => name === 'duration_ms').length, 1);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('initQueue adds duration_ms once to an existing pre-duration builds table', async () => {
  const configDir = makeConfigDir();
  const database = new Database(join(configDir, 'queue.db'));
  database.exec(`
    CREATE TABLE builds (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      status TEXT,
      provenance TEXT NOT NULL DEFAULT 'dispatch'
    )
  `);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('builds') WHERE name = 'duration_ms'").get().count, 0);
  database.close();
  try {
    const { columns } = await initQueueInFreshProcess(configDir);
    assert.equal(columns.filter((name) => name === 'duration_ms').length, 1);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

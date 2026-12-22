#!/usr/bin/env node

import { spawnSync } from '../src/managed-child-process.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const options = { dryRun: true, explicitDryRun: false, write: false, dbPath: null, limit: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--dry-run') options.explicitDryRun = true;
    else if (arg === '--write') {
      options.write = true;
    }
    else if (arg === '--limit') options.limit = Number(argv[++index]);
    else if (arg === '--db') options.dbPath = argv[++index] || null;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.explicitDryRun && options.write) throw new Error('--dry-run and --write are mutually exclusive');
  options.dryRun = !options.write;
  if (options.write && (!Number.isSafeInteger(options.limit) || options.limit <= 0)) {
    throw new Error('A write pass requires --limit N with a positive integer');
  }
  if (!options.write && options.limit != null) throw new Error('--limit is only valid with --write');
  return options;
}

function printResult(result, mode) {
  console.log(`[verdict-heal] ${mode} candidates=${result.candidates.length}`);
  console.log('[verdict-heal] class_counts=' + JSON.stringify(result.classCounts));
  console.log('[verdict-heal] sample_per_class=3');
  console.log(formatVerdictHealTable(result.samples));
  console.log(`[verdict-heal] unresolved=${result.unresolved.length}`);
  for (const finding of result.unresolved) {
    console.log(`[verdict-heal] unresolved q${finding.queueRowId ?? '?'} reason=${finding.reason}`);
  }
  if (mode === 'write') {
    console.log(`[verdict-heal] evaluated=${result.evaluatedCount} healed=${result.healedCount}`);
  }
}

const options = parseArgs(process.argv.slice(2));
const dbPath = resolve(options.dbPath || join(process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'), 'queue.db'));
if (!existsSync(dbPath)) throw new Error(`Queue database not found: ${dbPath}`);
process.env.ORBIT_CONFIG_DIR = dirname(dbPath);
const {
  formatVerdictHealTable,
  healVerdictSplit,
} = await import('../src/verdict-heal.js');

// The repository's better-sqlite3 binary is built for Electron. Keep dry-run on
// node:sqlite, but transparently use Electron-as-Node for the opt-in write path.
if (!options.dryRun && !process.versions.electron) {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const electronBin = process.platform === 'win32'
    ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : join(repoRoot, 'node_modules', '.bin', 'electron');
  const child = spawnSync(electronBin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: process.platform === 'win32',
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

if (options.dryRun) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const result = healVerdictSplit({ db, dryRun: true });
    printResult(result, 'dry-run');
    if (result.candidates.length === 0) {
      console.error('[verdict-heal] ALERT candidates=0; zero candidates is not proof that the healer is healthy');
      process.exitCode = 2;
    }
  } finally {
    db.close();
  }
} else {
  process.env.ORBIT_SKIP_VERDICT_HEAL_STARTUP = '1';
  const queue = await import('../src/queue.js');
  const { createIoGovernor } = await import('../src/io-governor.js');
  await queue.initQueue();
  const governor = createIoGovernor({ log: message => console.log(message) });
  const result = await governor.run('verdictHeal.6137', () => healVerdictSplit({
      db: queue.getDb(),
      setVerdict: queue.setVerdict,
      normalizeVerdict: queue.normalizeLegacyVerdict,
      dryRun: false,
      limit: options.limit,
    }), {
      priority: 1,
      maxRuntimeMs: 5 * 60 * 1000,
  });
  printResult(result, 'write');
  // queue.js owns recurring process timers; the one-shot Electron-as-Node CLI
  // must terminate after its synchronous transaction and result output finish.
  process.exit(0);
}

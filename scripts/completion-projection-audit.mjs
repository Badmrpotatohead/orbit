#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { loadConfig } from '../src/config.js';
import { auditCompletionProjection } from '../src/completion-projection-audit.js';
import { queueDb } from '../src/paths.js';

function parseArgs(argv) {
  const options = { project: null, databasePath: queueDb };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--project') options.project = argv[++index] || null;
    else if (arg.startsWith('--project=')) options.project = arg.slice('--project='.length);
    else if (arg === '--db') options.databasePath = resolve(argv[++index] || '');
    else if (arg.startsWith('--db=')) options.databasePath = resolve(arg.slice('--db='.length));
    else if (arg === '--apply' || arg === '--repair') throw new Error('This diagnostic is dry-run only; repair requires an explicit integration-owned transaction.');
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.project) throw new Error('Usage: completion-projection-audit.mjs --project <slug> [--db <queue.db>]');
  return options;
}

const options = parseArgs(process.argv.slice(2));
const config = loadConfig();
const project = config.projects?.[options.project];
if (!project?.path) throw new Error(`Unknown registered project '${options.project}'.`);
const db = existsSync(options.databasePath)
  ? new Database(options.databasePath, { readonly: true, fileMustExist: true })
  : null;
try {
  process.stdout.write(`${JSON.stringify(auditCompletionProjection({
    db,
    project: options.project,
    projectPath: project.path,
    logRelativePath: project.completion_log || 'COMPLETION_LOG.md',
  }), null, 2)}\n`);
} finally {
  db?.close();
}

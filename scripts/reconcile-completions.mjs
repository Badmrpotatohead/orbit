#!/usr/bin/env node

import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { ensureCompletionMutationBackup, reconcileCompletionHistory as reconcileStore, repairGitReconcilerRegistrations } from '../src/completion-registration.js';
import { queueDb } from '../src/paths.js';
import { initQueue, reconcileCompletionHistory } from '../src/queue.js';

let requestedOutputPath = null;

function parseArgs(argv) {
  const result = { apply: false, project: null, since: null, allHistory: false, output: null, repair: true };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--apply') result.apply = true;
    else if (arg === '--project') result.project = argv[++index] || null;
    else if (arg.startsWith('--project=')) result.project = arg.slice('--project='.length);
    else if (arg === '--dry-run') result.apply = false;
    else if (arg === '--since') result.since = argv[++index] || null;
    else if (arg.startsWith('--since=')) result.since = arg.slice('--since='.length);
    else if (arg === '--all-history') result.allHistory = true;
    else if (arg === '--no-repair') result.repair = false;
    else if (arg === '--output') result.output = argv[++index] || null;
    else if (arg.startsWith('--output=')) result.output = arg.slice('--output='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!result.project) throw new Error('Usage: reconcile-completions.mjs --project <slug> [--apply] [--since <date>] [--all-history] [--output <path>]');
  requestedOutputPath = result.output;
  return result;
}

try {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const project = config.projects?.[args.project];
  if (!project?.path) throw new Error(`Unknown registered project '${args.project}'.`);
  let report;
  if (args.apply) {
    const preflightDb = new Database(queueDb, { fileMustExist: true });
    try { ensureCompletionMutationBackup(preflightDb); } finally { preflightDb.close(); }
    await initQueue();
    let repair = null;
    if (args.repair) {
      const repairDb = new Database(queueDb, { fileMustExist: true });
      try { repair = await repairGitReconcilerRegistrations({ db: repairDb, project: args.project, projectPath: project.path, projectConfig: project, apply: true, logFn: () => {} }); }
      finally { repairDb.close(); }
    }
    report = await reconcileCompletionHistory({
      project: args.project,
      projectPath: project.path,
      projectConfig: project,
      apply: true,
      since: args.since,
      allHistory: args.allHistory,
      logFn: () => {},
    });
    if (repair) report.repair = repair;
  } else {
    const readonlyDb = new Database(queueDb, { readonly: true, fileMustExist: true });
    try {
      const repair = args.repair ? await repairGitReconcilerRegistrations({ db: readonlyDb, project: args.project, projectPath: project.path, projectConfig: project, apply: false, logFn: () => {} }) : null;
      report = await reconcileStore({
        db: readonlyDb,
        project: args.project,
        projectPath: project.path,
        projectConfig: project,
        apply: false,
        since: args.since,
        allHistory: args.allHistory,
        logFn: () => {},
      });
      if (repair) report.repair = repair;
    } finally {
      readonlyDb.close();
    }
  }
  const output = `${JSON.stringify(report, null, 2)}\n`;
  if (args.output) writeFileSync(args.output, output, 'utf8');
  else process.stdout.write(output);
} catch (error) {
  const output = `${JSON.stringify({
    schema_version: 1,
    mode: process.argv.includes('--apply') ? 'apply' : 'dry-run',
    error: String(error?.message || error),
  }, null, 2)}\n`;
  const outputArg = requestedOutputPath || process.argv.find((arg) => arg.startsWith('--output='))?.slice('--output='.length);
  if (outputArg) writeFileSync(outputArg, output, 'utf8');
  else process.stdout.write(output);
  process.exitCode = 1;
}

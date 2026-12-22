#!/usr/bin/env node

import { loadConfig } from '../src/config.js';
import { registerExternalDiaryRun } from '../src/diary-registration.js';

function parseArgs(argv) {
  const options = { project: null, runId: null, diaryPath: null, json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--project') options.project = argv[++index] || null;
    else if (arg.startsWith('--project=')) options.project = arg.slice('--project='.length);
    else if (arg === '--run-id') options.runId = argv[++index] || null;
    else if (arg.startsWith('--run-id=')) options.runId = arg.slice('--run-id='.length);
    else if (arg === '--diary-path') options.diaryPath = argv[++index] || null;
    else if (arg.startsWith('--diary-path=')) options.diaryPath = arg.slice('--diary-path='.length);
    else if (arg === '--json') options.json = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.project || !options.runId) {
    throw new Error('Usage: register-diary.mjs --project <slug> --run-id <id> [--diary-path <relative>] [--json]');
  }
  return options;
}

function printText(result) {
  process.stdout.write(
    `Status: ${result.status}\n`
    + `Run ID: ${result.runId}\n`
    + `Diary file: ${result.diaryFile}\n`
    + `Feedback file: ${result.feedbackFile}\n`
    + `Instruction block:\n${result.instructionBlock}\n`,
  );
}

try {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const project = config.projects?.[args.project];
  if (!project?.path) {
    throw new Error(`Project '${args.project}' not found. Available: ${Object.keys(config.projects || {}).join(', ')}`);
  }
  const result = registerExternalDiaryRun({
    project,
    runId: args.runId,
    diaryPath: args.diaryPath,
  });
  if (args.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printText(result);
} catch (error) {
  process.stderr.write(`Diary registration failed: ${String(error?.message || error)}\n`);
  process.exitCode = 1;
}

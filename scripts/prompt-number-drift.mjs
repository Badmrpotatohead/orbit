#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { configPath, queueDb } from '../src/paths.js';
import { getDatabase } from '../src/db-driver.js';
import { inspectPromptNumberDrift } from '../src/prompt-number-drift.js';

// Do not import config.js or queue.js: their startup migrations can write.
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const db = getDatabase(queueDb, { readonly: true, fileMustExist: true, queueHistory: false });
try {
  const projects = inspectPromptNumberDrift(config, db);
  console.log(JSON.stringify({ projects }, null, 2));
  if (projects.some(project => project.state === 'unavailable')) process.exitCode = 1;
} finally {
  db.close();
}

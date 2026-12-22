#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfig } from '../src/config.js';
import { loadVault } from '../src/vault.js';
import { refreshVaultRedactionCache } from '../src/vault-boundary.js';
import { getVaultRedactionEntries } from '../src/vault-redaction.js';
import { scrubVaultSecretFiles } from '../src/vault-scrub.js';
import { promptLogsDir } from '../src/paths.js';

function collectFiles() {
  const files = new Set();
  const promptDir = join(promptLogsDir, 'prompts');
  if (existsSync(promptDir)) {
    for (const entry of readdirSync(promptDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.log')) files.add(join(promptDir, entry.name));
    }
  }

  const config = loadConfig();
  for (const project of Object.values(config.projects || {})) {
    const projectPath = project?.path ? resolve(project.path) : null;
    if (!projectPath || !existsSync(projectPath)) continue;
    const completionLog = join(projectPath, project.completion_log || 'COMPLETION_LOG.md');
    const completionDir = dirname(completionLog);
    const activeName = basename(completionLog);
    if (existsSync(completionLog) && statSync(completionLog).isFile()) files.add(completionLog);
    if (!existsSync(completionDir)) continue;
    for (const entry of readdirSync(completionDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === activeName) continue;
      if (/^COMPLETION_LOG\.archive(?:[.-].*)?\.md$/i.test(entry.name)) {
        files.add(join(completionDir, entry.name));
      }
    }
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

const fix = process.argv.includes('--fix');
refreshVaultRedactionCache(loadVault, { force: true });
const entries = getVaultRedactionEntries();
if (!entries.length) {
  console.error('No current vault values were available; nothing was scanned.');
  process.exitCode = 1;
} else {
  const results = scrubVaultSecretFiles(collectFiles(), { entries, fix });
  const hitFiles = results.filter((result) => result.total > 0);
  const errors = results.filter((result) => result.error);
  for (const result of hitFiles) {
    console.log(JSON.stringify(result));
  }
  console.log(JSON.stringify({
    mode: fix ? 'fix' : 'report',
    filesScanned: results.length,
    filesWithHits: hitFiles.length,
    totalHits: hitFiles.reduce((sum, result) => sum + result.total, 0),
    errors: errors.length,
  }));
  if (errors.length) process.exitCode = 2;
}

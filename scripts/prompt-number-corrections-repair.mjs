// Dry-run prompt-number correction repair inventory (#6478).
//
// Inventories every numbering surface for one or all configured projects and
// reports the proposed canonical changes WITHOUT mutating anything — no queue
// rows, completion logs, assignments, or ledger files are touched. The later
// data-migration prompt uses this exact inventory to perform portfolio-wide
// historical repairs.
//
// Usage (from the Orbit repo root):
//   node scripts/prompt-number-corrections-repair.mjs --project <slug>
//   node scripts/prompt-number-corrections-repair.mjs --all --json
//
// Exit codes: 0 = inventory produced (even with conflicts/diagnostics);
//             1 = config unreadable or project not found;
//             2 = a requested ledger file failed validation.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../src/managed-child-process.js';

const REPO_ROOT = new URL('..', import.meta.url);
const { inventoryPromptNumberCorrectionRepair } = await import(
  new URL('./src/prompt-number-correction-ledger.js', REPO_ROOT).href
);

function readArgs(argv) {
  const args = { project: null, all: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project' && argv[i + 1]) { args.project = argv[i + 1].trim().toLowerCase(); i += 1; }
    else if (arg === '--all') args.all = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

function configPath() {
  return join(process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'), 'config.json');
}

function readProjectConfig() {
  const path = configPath();
  if (!existsSync(path)) return { path, config: null, error: `Orbit config not found at '${path}'` };
  try {
    return { path, config: JSON.parse(readFileSync(path, 'utf8')), error: null };
  } catch (error) {
    return { path, config: null, error: `Could not parse '${path}': ${error?.message || error}` };
  }
}

function readCompletionLogContent(logPath) {
  try { return readFileSync(logPath, 'utf8'); } catch { return ''; }
}

function readGitHistory(projectPath) {
  try {
    const result = spawnSync('git', ['-C', projectPath, 'log', '--no-merges', '--format=%H%x1f%s'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return result.status === 0 ? String(result.stdout || '') : '';
  } catch {
    return '';
  }
}

function inventoryProject(slug, projectConfig) {
  const logPath = projectConfig.path
    ? join(projectConfig.path, projectConfig.completion_log || 'COMPLETION_LOG.md')
    : null;
  return inventoryPromptNumberCorrectionRepair(projectConfig, {
    db: null, // CLI runs outside the app process; queue/assignment surfaces are skipped
    readCompletionLogContent: logPath ? () => readCompletionLogContent(logPath) : null,
    readGitHistory: projectConfig.path ? () => readGitHistory(projectConfig.path) : null,
  });
}

function printTextReport(slug, report) {
  console.log(`=== Prompt-number correction repair DRY-RUN — ${slug} ===`);
  console.log(`ledger: ${report.ledgerPath || '(no repository ledger)'} [source=${report.ledgerSource}]`);
  console.log(`corrections: ${report.ledgerCorrections} (${report.legacyImported} imported from legacy config)`);
  console.log(`stats: total=${report.stats.total} renumber=${report.stats.canonicalized} void=${report.stats.voided} foreign=${report.stats.foreign} unchanged=${report.stats.unchanged}`);
  if (report.conflicts.length) {
    console.log(`conflicts (${report.conflicts.length}):`);
    for (const conflict of report.conflicts) console.log(`  - ${conflict.reason} (entry ${conflict.entryId || '?'})`);
  }
  if (report.diagnostics.length) {
    console.log(`diagnostics (${report.diagnostics.length}):`);
    for (const diagnostic of report.diagnostics) console.log(`  - [${diagnostic.severity}] ${diagnostic.message}`);
  }
  if (report.repairs.length) {
    console.log(`proposed repairs (${report.repairs.length}):`);
    for (const repair of report.repairs.slice(0, 250)) {
      console.log(`  - ${repair.surface} #${repair.observed}: ${repair.proposal}`);
    }
    if (report.repairs.length > 250) console.log(`  ... ${report.repairs.length - 250} more (pass --json for the full list)`);
  }
  console.log('mutated: false (dry-run only)');
}

const args = readArgs(process.argv.slice(2));
if (args.help) {
  console.log('Usage: node scripts/prompt-number-corrections-repair.mjs [--project <slug> | --all] [--json]');
  console.log('Dry-run only: inventories numbering surfaces and reports proposed canonical changes without mutation.');
  process.exit(0);
}

const { path, config, error } = readProjectConfig();
if (error) {
  console.error(error);
  process.exit(1);
}

const slugs = args.all
  ? Object.keys(config?.projects || {})
  : [args.project].filter(Boolean);
if (!slugs.length) {
  console.error('Pass --project <slug> or --all.');
  process.exit(1);
}

let failedValidation = false;
const reports = {};
for (const slug of slugs) {
  const projectConfig = config?.projects?.[slug];
  if (!projectConfig) {
    console.error(`Project '${slug}' is not configured.`);
    process.exit(1);
  }
  const report = inventoryProject(slug, projectConfig);
  reports[slug] = report;
  if (args.json) {
    console.log(JSON.stringify({ slug, ...report }, null, 2));
  } else {
    printTextReport(slug, report);
  }
  if (report.diagnostics.some(d => d.severity === 'error')) failedValidation = true;
}

process.exit(failedValidation ? 2 : 0);

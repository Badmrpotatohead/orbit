/**
 * Retroactive scaffold pass — creates missing Orbit context files for existing projects.
 * Generates scaffold_log.json with revert commands for every project touched.
 *
 * Usage:
 *   node scripts/scaffold-retroactive.mjs [--dry-run] [slug1 slug2 ...]
 *   node scripts/scaffold-retroactive.mjs --all [--dry-run]
 *
 * Examples:
 *   node scripts/scaffold-retroactive.mjs --dry-run people foundation crew
 *   node scripts/scaffold-retroactive.mjs --all
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

// Load project-scaffold utilities (use file:// URLs for Windows path compatibility)
const { scaffoldProject } = await import(pathToFileURL(join(PROJECT_ROOT, 'src', 'project-scaffold.js')));

// Load config
const { loadConfig } = await import(pathToFileURL(join(PROJECT_ROOT, 'src', 'config.js')));

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const doAll = args.includes('--all');
const slugArgs = args.filter(a => !a.startsWith('--'));

const config = loadConfig();
const allProjects = config.projects || {};

let targetSlugs = slugArgs.length > 0 ? slugArgs : [];
if (doAll) {
  targetSlugs = Object.keys(allProjects);
}

if (targetSlugs.length === 0) {
  console.error('Usage: node scripts/scaffold-retroactive.mjs [--dry-run] [--all] [slug1 slug2 ...]');
  process.exit(1);
}

const SCAFFOLD_FILES = [
  'context/handoff-default.md',
  'ORBIT.md',
  'COMPLETION_LOG.md',
  'context/workflow.md',
];

const logEntries = [];
let totalCreated = 0;
let totalSkipped = 0;
let totalErrors = 0;

console.log(`Scaffold retroactive pass — ${dryRun ? 'DRY RUN' : 'LIVE'}`);
console.log(`Projects: ${targetSlugs.join(', ')}\n`);

for (const slug of targetSlugs) {
  const project = allProjects[slug];
  if (!project) {
    console.warn(`  [SKIP] "${slug}" — not found in config`);
    logEntries.push({ slug, status: 'not_found', files_created: [], files_skipped: [], revert: null });
    totalSkipped++;
    continue;
  }

  const projectPath = project.path;
  const projectName = project.display_name || slug;

  if (!existsSync(projectPath)) {
    console.warn(`  [SKIP] "${slug}" — path does not exist: ${projectPath}`);
    logEntries.push({ slug, status: 'path_missing', path: projectPath, files_created: [], files_skipped: [], revert: null });
    totalSkipped++;
    continue;
  }

  const missing = SCAFFOLD_FILES.filter(f => !existsSync(join(projectPath, f)));
  const existing = SCAFFOLD_FILES.filter(f => existsSync(join(projectPath, f)));

  if (missing.length === 0) {
    console.log(`  [OK]   "${slug}" — fully scaffolded (${SCAFFOLD_FILES.length} files present)`);
    logEntries.push({ slug, status: 'already_complete', path: projectPath, files_created: [], files_skipped: existing, revert: null });
    continue;
  }

  console.log(`  [WORK] "${slug}" — ${missing.length} missing: ${missing.join(', ')}`);

  if (dryRun) {
    logEntries.push({ slug, status: 'dry_run', path: projectPath, files_created: missing, files_skipped: existing, revert: null });
    totalCreated += missing.length;
    continue;
  }

  let created = [];
  let error = null;
  try {
    const result = scaffoldProject(projectPath, projectName, slug);
    created = result.filesWritten;
    totalCreated += created.length;
    console.log(`         Created: ${created.join(', ') || '(none)'}`);
  } catch (err) {
    error = err.message;
    totalErrors++;
    console.error(`  [ERR]  "${slug}" — ${err.message}`);
  }

  // Build revert command: git rm each created file
  const revertCmd = created.length > 0
    ? `cd "${projectPath}" && git rm -f ${created.map(f => `"${f}"`).join(' ')}`
    : null;

  logEntries.push({
    slug,
    status: error ? 'error' : 'scaffolded',
    path: projectPath,
    files_created: created,
    files_skipped: existing,
    error: error || undefined,
    revert: revertCmd,
  });
}

// Write scaffold_log.json
const logPath = join(PROJECT_ROOT, 'scaffold_log.json');
const logData = {
  timestamp: new Date().toISOString(),
  dry_run: dryRun,
  projects: logEntries,
  summary: {
    total: targetSlugs.length,
    files_created: totalCreated,
    skipped: totalSkipped,
    errors: totalErrors,
  },
};

writeFileSync(logPath, JSON.stringify(logData, null, 2), 'utf8');

console.log(`\n── Summary ────────────────────────────────`);
console.log(`  Files created : ${totalCreated}`);
console.log(`  Projects skipped: ${totalSkipped}`);
console.log(`  Errors        : ${totalErrors}`);
console.log(`  Log written   : ${logPath}`);
if (dryRun) console.log(`\n  Dry run complete. Re-run without --dry-run to apply.`);

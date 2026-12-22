// scripts/qa/universal/runner.mjs
// Universal QA harness — runs project-agnostic QA scripts cross-fleet.
//
// Usage:
//   node scripts/qa/universal/runner.mjs                          # default fleet
//   node scripts/qa/universal/runner.mjs orbit hereforit blc      # specific projects
//   node scripts/qa/universal/runner.mjs --script qa-module-integrity orbit
//
// Resolves project paths from ~/.orbit/config.json. Runs each requested universal
// QA script in the target project's CWD. Captures stdout to
// scripts/qa/universal/.runs/<project>-<timestamp>.log. Prints a fleet summary.

import { spawnSync } from '../../../src/managed-child-process.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ORBIT_ROOT = resolve(__dirname, '..', '..', '..');
const RUNS_DIR = resolve(__dirname, '.runs');
const ORBIT_UNIVERSAL_QA_DIR = __dirname;
const ORBIT_QA_DIR = resolve(ORBIT_ROOT, 'scripts', 'qa');

const DEFAULT_FLEET = ['orbit', 'hereforit', 'blc', 'sivants-api', 'imagestudio'];
const DEFAULT_SCRIPTS = ['qa-module-integrity'];

function loadOrbitConfig() {
  const cfgPath = resolve(homedir(), '.orbit', 'config.json');
  if (!existsSync(cfgPath)) {
    throw new Error(`Orbit config not found at ${cfgPath}`);
  }
  return JSON.parse(readFileSync(cfgPath, 'utf8'));
}

function resolveProjectPath(slug, cfg) {
  const project = cfg?.projects?.[slug];
  if (!project) throw new Error(`Project '${slug}' not found in Orbit config`);
  if (!project.path) throw new Error(`Project '${slug}' has no path configured`);
  if (!existsSync(project.path)) throw new Error(`Project '${slug}' path does not exist: ${project.path}`);
  return project.path;
}

function ensureRunsDir() {
  if (!existsSync(RUNS_DIR)) mkdirSync(RUNS_DIR, { recursive: true });
}

function tsStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function runScriptForProject(slug, projectPath, scriptName) {
  const scriptInProject = resolve(projectPath, 'scripts', 'qa', `${scriptName}.mjs`);
  const universalScript = resolve(ORBIT_UNIVERSAL_QA_DIR, `${scriptName}.mjs`);
  const projectScopeScript = resolve(ORBIT_QA_DIR, `${scriptName}.mjs`);

  // Always run the canonical Orbit copy (single source of truth) inside the
  // project's CWD. Prefer the universal/ folder so stale per-project
  // deployments cannot mask discovery improvements.
  let scriptPath;
  if (existsSync(universalScript)) scriptPath = universalScript;
  else if (existsSync(projectScopeScript)) scriptPath = projectScopeScript;
  else scriptPath = scriptInProject;
  if (!existsSync(scriptPath)) {
    return {
      slug,
      script: scriptName,
      pass: false,
      duration_ms: 0,
      error: `Script not found: ${scriptName}.mjs`,
    };
  }

  const started = Date.now();
  const result = spawnSync(process.execPath, ['--max-old-space-size=512', scriptPath], {
    cwd: projectPath,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ORBIT_QA_UNIVERSAL: '1' },
    maxBuffer: 5 * 1024 * 1024,
  });
  const duration_ms = Date.now() - started;

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    /* leave parsed = null */
  }

  ensureRunsDir();
  const logPath = resolve(RUNS_DIR, `${slug}-${scriptName}-${tsStamp()}.log`);
  writeFileSync(
    logPath,
    [
      `# Universal QA run`,
      `project: ${slug}`,
      `path: ${projectPath}`,
      `script: ${scriptName}`,
      `started: ${new Date(started).toISOString()}`,
      `duration_ms: ${duration_ms}`,
      `exit_code: ${result.status ?? 'null'}`,
      `signal: ${result.signal || 'none'}`,
      `--- stdout ---`,
      stdout,
      `--- stderr ---`,
      stderr,
    ].join('\n'),
    'utf8',
  );

  return {
    slug,
    script: scriptName,
    pass: parsed?.pass === true,
    duration_ms,
    exitCode: result.status,
    parsed,
    logPath,
    stderr: stderr.slice(0, 4096),
  };
}

function parseArgs(argv) {
  const args = { scripts: [], projects: [] };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--script' || tok === '-s') {
      args.scripts.push(argv[++i]);
    } else if (tok === '--help' || tok === '-h') {
      args.help = true;
    } else if (!tok.startsWith('-')) {
      args.projects.push(tok);
    }
  }
  if (args.scripts.length === 0) args.scripts = DEFAULT_SCRIPTS;
  if (args.projects.length === 0) args.projects = DEFAULT_FLEET;
  return args;
}

function printHelp() {
  console.log(
    `Usage: node scripts/qa/universal/runner.mjs [--script <name>]... [<project-slug>]...
  Default scripts: ${DEFAULT_SCRIPTS.join(', ')}
  Default projects: ${DEFAULT_FLEET.join(', ')}
  Logs: scripts/qa/universal/.runs/<slug>-<script>-<timestamp>.log`,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const cfg = loadOrbitConfig();
  const fleetStarted = Date.now();
  const results = [];

  for (const slug of args.projects) {
    let projectPath;
    try {
      projectPath = resolveProjectPath(slug, cfg);
    } catch (err) {
      results.push({ slug, script: '*', pass: false, error: err.message });
      continue;
    }
    for (const scriptName of args.scripts) {
      const r = runScriptForProject(slug, projectPath, scriptName);
      results.push(r);
    }
  }

  const fleetDuration = Date.now() - fleetStarted;

  // Console summary
  console.log('');
  console.log('=== Universal QA Fleet Summary ===');
  for (const r of results) {
    const tag = r.pass ? 'PASS' : 'FAIL';
    const entry = r.parsed?.notes?.entryPoints?.length ?? 0;
    const probed = r.parsed?.notes?.filesProbed ?? 0;
    const fb = r.parsed?.notes?.discoveryFallback || '';
    const err = r.error ? ` error=${r.error}` : '';
    const failedSummary = r.parsed?.failed?.length
      ? ` failures=${r.parsed.failed.length}`
      : '';
    console.log(
      `${tag}  ${r.slug}/${r.script}  entries=${entry}  filesProbed=${probed}  ` +
      `${fb ? `fallback=${fb}  ` : ''}duration=${r.duration_ms}ms${failedSummary}${err}`,
    );
    if (r.logPath) console.log(`      log=${r.logPath.replace(/\\/g, '/')}`);
  }
  console.log('');
  console.log(`Fleet wall time: ${fleetDuration}ms (${(fleetDuration / 1000).toFixed(2)}s)`);

  // Emit machine-readable JSON tail (last line)
  const summary = {
    fleet_duration_ms: fleetDuration,
    results: results.map(r => ({
      slug: r.slug,
      script: r.script,
      pass: r.pass,
      duration_ms: r.duration_ms,
      entryPoints: r.parsed?.notes?.entryPoints || [],
      filesProbed: r.parsed?.notes?.filesProbed ?? null,
      discoveryFallback: r.parsed?.notes?.discoveryFallback || null,
      failed: r.parsed?.failed || [],
      logPath: r.logPath || null,
      error: r.error || null,
    })),
  };
  console.log('---SUMMARY-JSON---');
  console.log(JSON.stringify(summary, null, 2));

  const allPass = results.every(r => r.pass);
  process.exit(allPass ? 0 : 1);
}

main().catch(err => {
  console.error('Universal runner crashed:', err);
  process.exit(2);
});

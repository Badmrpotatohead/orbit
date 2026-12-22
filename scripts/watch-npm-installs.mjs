#!/usr/bin/env node
// Find — and next time, catch in the act — whatever runs a tree-mutating npm
// command against the CANONICAL Orbit checkout.
//
// WHY THIS EXISTS
// Three times in two days the canonical dependency tree was gutted. On 2026-09-05
// npm's own log named the culprit command exactly:
//
//   argv "install" "--no-save" "--ignore-scripts" "--no-audit" "--no-fund" "--loglevel" "error"
//   cwd  C:\Sivants Projects\Orbit
//
// A bare `npm install` in a checkout whose tree doesn't match the lockfile makes
// npm RECONCILE the tree — the log shows it marking packages "retired", which is
// npm's word for moved-aside-for-deletion. 17 of 40 production dependencies went.
//
// What npm does NOT record is the PARENT process, so the caller stayed anonymous.
// --watch fixes that: it notices the log the moment npm creates it and snapshots
// the process tree while the install is still running.
//
// Note that --ignore-scripts means a package.json `preinstall` guard cannot stop
// this. Detection and attribution are the available defenses, not prevention.
//
// Usage:
//   node scripts/watch-npm-installs.mjs --scan            # what already happened
//   node scripts/watch-npm-installs.mjs --scan --all      # include slot/worktree installs
//   node scripts/watch-npm-installs.mjs --watch           # sit and catch the next one
//
// Zero dependencies on purpose — it must run when the tree is broken.

import { readFileSync, existsSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execFile } from '../src/managed-child-process.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const mode = args.includes('--watch') ? 'watch' : 'scan';
const includeAll = args.includes('--all');
const intervalMs = Number(args[args.indexOf('--interval') + 1]) || 2000;
const forensicsDir = join(repoRoot, '.orbit', 'tmp', 'npm-install-forensics');

// Commands that can DELETE from node_modules. `run`, `exec`, `pack`, `view` cannot.
const MUTATING = new Set([
  'install', 'i', 'add', 'ci', 'update', 'up', 'upgrade',
  'prune', 'dedupe', 'ddp', 'uninstall', 'remove', 'rm', 'r', 'unlink',
]);

function npmLogsDir() {
  const candidates = [
    process.env.npm_config_cache && join(process.env.npm_config_cache, '_logs'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'npm-cache', '_logs'),
    join(homedir(), 'AppData', 'Local', 'npm-cache', '_logs'),
    join(homedir(), '.npm', '_logs'),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || null;
}

const samePath = (a, b) => String(a || '').replace(/[\\/]+$/, '').toLowerCase()
  === String(b || '').replace(/[\\/]+$/, '').toLowerCase();

// npm writes the header (argv, cwd) as the run starts, so a partial log still parses.
function parseLog(file) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const head = text.slice(0, 8000);

  const argvLine = head.match(/^\d+ verbose argv (.+)$/m);
  const argv = argvLine
    ? argvLine[1].match(/"([^"]*)"/g)?.map((s) => s.slice(1, -1)) || []
    : [];

  // npm records cwd via the config files it loaded from the project directory.
  let cwd = null;
  const projectNpmrc = head.match(/^\d+ silly config load:file:(.+)\\\.npmrc$/m);
  if (projectNpmrc) cwd = projectNpmrc[1];
  const titleCwd = head.match(/^\d+ verbose cwd (.+)$/m);
  if (titleCwd) cwd = titleCwd[1];

  const command = argv.find((a) => !a.startsWith('-')) || null;
  const retired = [...text.matchAll(/silly reify\s+'([^']+)'/g)].map((m) => m[1]);

  return { file, argv, cwd, command, retired, mutating: MUTATING.has(String(command)) };
}

function listLogs(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.log'))
    .map((f) => {
      const full = join(dir, f);
      let mtime = 0;
      try { mtime = statSync(full).mtimeMs; } catch { /* ignore */ }
      return { name: f, full, mtime };
    })
    .sort((a, b) => a.mtime - b.mtime);
}

function relevant(parsed) {
  if (!parsed || !parsed.mutating) return false;
  if (includeAll) return true;
  return samePath(parsed.cwd, repoRoot); // canonical root only, not pool slots
}

function snapshotProcesses() {
  return new Promise((res) => {
    if (process.platform !== 'win32') {
      execFile('ps', ['-eo', 'pid,ppid,lstart,command'], { maxBuffer: 8 * 1024 * 1024 },
        (e, out) => res(e ? `ps failed: ${e.message}` : out));
      return;
    }
    const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Depth 3 -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { maxBuffer: 32 * 1024 * 1024 },
      (e, out) => res(e ? `snapshot failed: ${e.message}` : out));
  });
}

const logsDir = npmLogsDir();
if (!logsDir) {
  console.error('watch-npm-installs: could not locate npm\'s _logs directory');
  process.exit(2);
}

if (mode === 'scan') {
  const rows = listLogs(logsDir).map(({ full, mtime }) => ({ mtime, ...parseLog(full) }))
    .filter(relevant);
  if (!rows.length) {
    console.log(`no tree-mutating npm runs recorded against ${repoRoot}`);
    console.log(`(scanned ${listLogs(logsDir).length} logs in ${logsDir}${includeAll ? '' : '; pass --all for slot installs'})`);
    process.exit(0);
  }
  console.log(`tree-mutating npm runs against ${includeAll ? 'this repo (incl. worktrees)' : 'the CANONICAL root'}:\n`);
  for (const r of rows) {
    const when = new Date(r.mtime).toISOString().replace('T', ' ').slice(0, 19);
    console.log(`  ${when}  npm ${r.argv.join(' ')}`);
    console.log(`      cwd: ${r.cwd}`);
    if (r.retired.length) {
      const pkgs = [...new Set(r.retired.map((p) => p.split(/node_modules[\\/]/).pop()))].slice(0, 6);
      console.log(`      RETIRED ${r.retired.length} paths, e.g. ${pkgs.join(', ')}`);
    }
    console.log(`      log: ${r.file}`);
    console.log('');
  }
  process.exit(0);
}

// watch
mkdirSync(forensicsDir, { recursive: true });
const seen = new Set(listLogs(logsDir).map((l) => l.name));
console.log(`watching ${logsDir}`);
console.log(`for tree-mutating npm runs in ${repoRoot}`);
console.log(`forensics -> ${forensicsDir}`);
console.log(`(polling every ${intervalMs}ms; Ctrl+C to stop)\n`);

setInterval(async () => {
  let logs = [];
  try { logs = listLogs(logsDir); } catch { return; }
  for (const l of logs) {
    if (seen.has(l.name)) continue;
    seen.add(l.name);
    const parsed = parseLog(l.full);
    if (!relevant(parsed)) continue;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    console.error(`\n!! ${new Date().toISOString()} — tree-mutating npm run in the canonical root`);
    console.error(`   npm ${parsed.argv.join(' ')}`);
    console.error('   capturing process tree...');

    const processes = await snapshotProcesses();
    const out = join(forensicsDir, `${stamp}.json`);
    writeFileSync(out, JSON.stringify({
      detectedAt: new Date().toISOString(),
      npmLog: parsed.file,
      argv: parsed.argv,
      cwd: parsed.cwd,
      repoRoot,
      processes: (() => { try { return JSON.parse(processes); } catch { return processes; } })(),
    }, null, 2));
    console.error(`   wrote ${out}`);
    console.error('   the caller is the PARENT of the npm/node process in that snapshot.\n');
  }
}, intervalMs);

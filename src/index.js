#!/usr/bin/env node
import { installManagedChildProcessPolicy } from './managed-child-process.js';
installManagedChildProcessPolicy();
import { isCancellationException, isFileWatcherException } from './process-error-policy.js';
import { getLogPath, clearLog, log } from './logger.js';
if (process.env.ORBIT_SERVER_MODE === '1'
  && process.argv.slice(2).some((arg) => String(arg) === 'start')) {
  // Direct foreground-server launches are the other queue authority.  This is
  // intentionally narrower than ORBIT_SERVER_MODE because agent shells inherit
  // that variable for unrelated commands.
  process.env.ORBIT_QUEUE_INITIALIZATION_AUTHORITY = '1';
  process.env.ORBIT_SERVER_PROCESS_PID = String(process.pid);
}
// ============================================================
// Orbit — CLI Entry Point (Multi-Project)
// ============================================================
// Commands: orbit init, orbit add, orbit remove, orbit list,
//           orbit start, orbit stop, orbit status, orbit watch,
//           orbit handoff

// Process-level crash handlers — registered before any async work begins.
// ES module imports are hoisted and bound before any module body code executes,
// so mkdirSync/writeFileSync/readFileSync (imported below) are safe to call here.

const ORBIT_DOT_DIR = `.${'orbit'}`;
const ORBIT_SANDBOX_DOT_DIR = `${ORBIT_DOT_DIR}-sandbox`;

// Synchronously write a crash report to the active Orbit data directory before the process dies.
// Duplicates the orbitDir path logic to avoid depending on paths.js being ready.
function _writeCrashReport(type, err) {
  try {
    const isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
    // join and homedir are hoisted ES module bindings — available before module body runs
    const dir = join(homedir(), isSandbox ? ORBIT_SANDBOX_DOT_DIR : ORBIT_DOT_DIR);
    mkdirSync(dir, { recursive: true });
    let recentLog = null;
    try {
      const logPath = join(dir, 'orbit.log');
      const size = statSync(logPath).size;
      const bytesToRead = Math.min(size, 256 * 1024);
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const fd = openSync(logPath, 'r');
      let bytesRead;
      try {
        bytesRead = readSync(fd, buffer, 0, bytesToRead, size - bytesToRead);
      } finally {
        closeSync(fd);
      }
      recentLog = buffer.subarray(0, bytesRead).toString('utf8').split('\n').slice(-50).join('\n');
    } catch { /* log may not exist yet */ }
    const report = {
      id: `crash_${Date.now()}_${Math.floor(Math.random() * 0xffff).toString(16)}`,
      timestamp: new Date().toISOString(),
      type,
      error: {
        message: err?.message || String(err),
        stack:   err?.stack   || null,
        name:    err?.name    || null,
      },
      recentLog,
    };
    writeFileSync(join(dir, `crash-report-${Date.now()}.json`), JSON.stringify(report, null, 2), 'utf8');
    globalThis.__orbitCrashReportWritten = true;
    // Cap the backlog so restarts/one-offs can't accumulate unbounded (they were
    // piling up in ~/.orbit — 17+ on one machine). Keep only the most recent files;
    // crash-report-<epoch>.json sorts chronologically by name.
    try {
      const KEEP = 25;
      const reports = readdirSync(dir)
        .filter((f) => f.startsWith('crash-report-') && f.endsWith('.json'))
        .sort();
      for (const stale of reports.slice(0, Math.max(0, reports.length - KEEP))) {
        try { unlinkSync(join(dir, stale)); } catch { /* best-effort */ }
      }
    } catch { /* pruning is best-effort */ }
  } catch { /* never let crash reporting crash the process */ }
}

// Silent-death instrumentation: the residual server death mode is an in-process
// process.exit(1) with NO stderr, NO [CRASH] line, and healthy heap vitals —
// preceded by ~30s of "degraded" health (a blocked event loop). Because nothing
// logs the exit's origin and orbit.log rotates, the culprit call site is invisible.
// Wrap process.exit so ANY non-zero exit in the foreground server writes a
// crash-report (type 'exit-nonzero') carrying the full call stack + recent log,
// and mirrors a one-line stack to the log. Deliberate clean exits (code 0) and
// short-lived CLI subcommand exits are ignored to avoid noise.
{
  const _origProcessExit = process.exit.bind(process);
  // ORBIT_SERVER_MODE=1 is set on the SERVER CHILD's env (server-manager.js), and
  // every agent CLI session Orbit spawns inherits it. So an agent that runs
  // `node src/index.js <anything>` in its shell was being diagnosed as the
  // foreground server killing itself: on 2026-07-22 a plain usage error
  // (commander printed help and exited 1) surfaced to the user as
  // "server process.exit(1) — self-terminated" with a full crash dialog.
  // The real server child is always spawned with `start --foreground`
  // (server-manager.js serverArgs), so require that — the env var alone only
  // counts when this process is genuinely running the start command.
  const _firstPositionalArg = () => process.argv.slice(2).find(arg => !String(arg).startsWith('-'));
  const _isForegroundServer = () =>
    process.argv.includes('--foreground')
    || (process.env.ORBIT_SERVER_MODE === '1' && _firstPositionalArg() === 'start');
  process.exit = (code = process.exitCode) => {
    try {
      const n = Number(code);
      // A graceful SIGTERM/SIGINT stop (app quit / server restart) sets
      // globalThis.__orbitSignalShutdown before exiting non-zero. That's a
      // deliberate, signal-initiated shutdown — not the silent-death this
      // instrument hunts — so don't file a crash report for it (it was logging
      // every normal quit/restart as an "exit-nonzero" crash).
      if (_isForegroundServer() && Number.isInteger(n) && n !== 0 && !globalThis.__orbitSignalShutdown) {
        const reason = new Error(`server process.exit(${n}) — self-terminated`);
        _writeCrashReport('exit-nonzero', reason);
        try { log(`[EXIT] server process.exit(${n}) — origin stack: ${reason.stack}`); } catch { /* logger may not be ready */ }
      }
    } catch { /* exit instrumentation must never block the exit */ }
    return _origProcessExit(code);
  };
}

// Native / worker-thread fatal capture that JS handlers CANNOT see. The silent deaths
// (code=1, signal=null, no [EXIT], no [CRASH], no stderr) are native aborts or worker
// heap-OOM. NODE_OPTIONS --report-* flags are UNRELIABLE here: Electron filters
// NODE_OPTIONS and strips them even under ELECTRON_RUN_AS_NODE (confirmed — the flags
// were set on the child yet no report was written). Enable Node's diagnostic report
// PROGRAMMATICALLY instead: Electron cannot filter this, and because it lives in the
// server child's own entry it takes effect on the NEXT server respawn without a full app
// relaunch. Writes report.*.json (full C++ + JS stack) on fatal error / OOM / abort.
try {
  // Same inherited-env caveat as the exit wrapper above: an agent's CLI session
  // inherits ORBIT_SERVER_MODE=1 and would otherwise arm diagnostic reports for
  // every short-lived subcommand.
  const _firstPositionalSrvArg = process.argv.slice(2).find(arg => !String(arg).startsWith('-'));
  const _isForegroundSrv = process.argv.includes('--foreground')
    || (process.env.ORBIT_SERVER_MODE === '1' && _firstPositionalSrvArg === 'start');
  if (_isForegroundSrv && process.report) {
    const isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
    const reportDir = join(homedir(), isSandbox ? ORBIT_SANDBOX_DOT_DIR : ORBIT_DOT_DIR, 'logs');
    mkdirSync(reportDir, { recursive: true });
    process.report.directory = reportDir;
    process.report.reportOnFatalError = true;
    process.report.reportOnUncaughtException = true;
  }
} catch { /* diagnostic report is best-effort — never block startup */ }

// STDIO_PIPE_ERROR_LISTENERS_BEGIN
const _stdioPipeClosedErrorCodes = new Set(['EPIPE', 'EIO', 'ERR_STREAM_DESTROYED']);
function _installStdioPipeErrorListener(stream, streamName) {
  let pipeFailureLogged = false;
  stream.on('error', (err) => {
    if (!_stdioPipeClosedErrorCodes.has(err?.code)) throw err;
    if (pipeFailureLogged) return;
    pipeFailureLogged = true;
    log(`[stdio] ${streamName} pipe closed (${err.code}) — console output disabled, file log continues`);
  });
}
_installStdioPipeErrorListener(process.stdout, 'stdout');
_installStdioPipeErrorListener(process.stderr, 'stderr');
// STDIO_PIPE_ERROR_LISTENERS_END

process.on('uncaughtException', (err) => {
  // A file-watcher syscall error (EPERM/ENOENT on the 'watch' syscall) is
  // benign — a watched path was rotated or deleted out from under an
  // fs.watch handle (routine on Windows during git pull/stash and log
  // rotation). The watcher is dead but the process is healthy; do NOT take
  // the whole app down for it. Mirrors the unhandledRejection policy below.
  if (isFileWatcherException(err)) {
    log('[CRASH] file-watcher error treated as non-fatal — process continues');
    return;
  }
  // Same policy, different benign cause: a cancelled operation must not take the
  // server and every live run down with it. Still reported, never fatal.
  if (isCancellationException(err)) {
    _writeCrashReport('cancellation-nonfatal-process-continues', err);
    return;
  }
  _writeCrashReport('uncaughtException', err);
  log(`[CRASH] uncaughtException: ${err?.stack || err?.message || String(err)}`);
  // Detect ABI mismatch (better-sqlite3 or node-pty rebuilt for wrong Electron version)
  if (err?.message?.includes('NODE_MODULE_VERSION')) {
    try {
      const isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
      const dir = join(homedir(), isSandbox ? ORBIT_SANDBOX_DOT_DIR : ORBIT_DOT_DIR);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'startup-error.txt'),
        `Orbit needs a quick fix after an update.\n\nRun this command in the Orbit folder:\n  npm install\n\nThen restart Orbit.\n\nTechnical details: ${err.message}`
      );
    } catch { /* never let error reporting crash the process */ }
  }
  // Give the log a moment to flush, then exit so Electron can restart
  setTimeout(() => process.exit(1), 500);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error
    ? (reason.stack || reason.message)
    : String(reason);
  // unhandledRejections are often recoverable (fetch timeouts etc.) — still write a
  // crash report for visibility but do NOT exit the process.
  _writeCrashReport('unhandledRejection', reason instanceof Error ? reason : new Error(msg));
  log(`[CRASH] unhandledRejection: ${msg}`);
  // Do NOT exit on unhandledRejection — many are recoverable (fetch timeouts, etc.)
});

import { Command } from 'commander';
import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync, readdirSync, statSync, watch, openSync, readSync, closeSync } from 'node:fs';
import { resolveStartPort } from './orbit-port.js';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import { vaultKeyPath, vaultPath } from './paths.js';
import { spawnSync } from './instrumented-child-process.js';
import readline from 'node:readline';

// The one death path nothing above can see: process.exitCode is set somewhere, then
// the event loop drains and Node exits on its own. That never calls process.exit, so
// the wrapper above stays silent; it is not a throw, so uncaughtException stays silent;
// and it is not a native abort, so process.report writes nothing either. On 2026-09-10
// the server died exactly this way twice (03:38:54 and 04:45:34, code=1, signal=null)
// with no stderr, no crash report and no diagnostic report, taking seven live runs with
// it. Every existing instrument was armed and none of them fired.
//
// process.exitCode cannot be intercepted: Node defines it non-configurable, so a
// property setter that would capture the assigning stack throws on redefine. What is
// observable is WHEN it changed and what was still holding the loop open at that moment,
// so an unref'd sampler records the first non-zero reading (an unref'd timer cannot
// itself keep the process alive, so it never masks the drain it is watching for).
// beforeExit then proves the loop drained rather than someone exiting deliberately, and
// exit files the report synchronously when nothing else has.
{
  const _exitInstrForegroundServer = () => {
    const first = process.argv.slice(2).find(arg => !String(arg).startsWith('-'));
    return process.argv.includes('--foreground')
      || (process.env.ORBIT_SERVER_MODE === '1' && first === 'start');
  };
  if (_exitInstrForegroundServer()) {
    let _exitCodeFirstSeen = null;
    let _lastSample = null;
    let _resourcesAtChange = null;
    let _loopDrained = false;

    const _activeResources = () => {
      try {
        const counts = new Map();
        for (const kind of process.getActiveResourcesInfo?.() || []) {
          counts.set(kind, (counts.get(kind) || 0) + 1);
        }
        return [...counts].sort((a, b) => b[1] - a[1]).map(([k, n]) => k + '=' + n).join(' ');
      } catch { return '(unavailable)'; }
    };

    // A rolling snapshot, not a change-detector. An unref'd timer gets no tick if the
    // loop drains right after the assignment, so watching for the change is unreliable
    // by construction; keeping the most recent reading always is not.
    const _sampler = setInterval(() => {
      _lastSample = { at: new Date().toISOString(), code: process.exitCode ?? 0, open: _activeResources() };
      const code = process.exitCode;
      if (_exitCodeFirstSeen || code == null || Number(code) === 0) return;
      _exitCodeFirstSeen = { code, at: _lastSample.at };
      _resourcesAtChange = _lastSample.open;
      try {
        log('[EXIT] process.exitCode became ' + code + ' at ' + _exitCodeFirstSeen.at
          + ' - still open: ' + _resourcesAtChange);
      } catch { /* logger may not be ready */ }
    }, 5000);
    _sampler.unref?.();

    process.on('beforeExit', (code) => {
      if (_loopDrained) return;
      _loopDrained = true;
      try {
        log('[EXIT] event loop drained with exitCode=' + code
          + ' - nothing left holding the server open; still tracked: ' + _activeResources());
      } catch { /* ignore */ }
    });

    process.on('exit', (code) => {
      if (Number(code) === 0) return;
      if (globalThis.__orbitCrashReportWritten || globalThis.__orbitSignalShutdown) return;
      const err = new Error('server exited with code ' + code + ' without calling process.exit');
      err.stack = err.message
        + '\n  loopDrained=' + _loopDrained
        + '\n  exitCodeFirstSeen=' + (_exitCodeFirstSeen ? _exitCodeFirstSeen.code + ' at ' + _exitCodeFirstSeen.at : '(never sampled non-zero)')
        + '\n  openWhenItChanged=' + (_resourcesAtChange || '(not captured)');
      try { _writeCrashReport('exit-drained', err); } catch { /* best-effort */ }
      try { log('[EXIT] ' + err.stack); } catch { /* ignore */ }
    });
  }
}

import { startFlightRecorder } from './flight-recorder.js';
import { getDb, initQueue } from './queue.js';
import { formatRunBranchReport, landRunBranch, reconcileRunBranches } from './run-branch-reconciler.js';
import { createApp, startServer, startOrbit, signalBootReadiness } from './server.js';
import { installNativeDialogBridge } from './compute/native-dialog-bridge.js';

// #8636: only in the server child that server-manager spawned (it sets the env flag).
installNativeDialogBridge(process);

process.on('message', (message) => {
  if (message?.type !== 'orbit:boot-readiness') return;
  signalBootReadiness(message.payload || {});
});
import { startWatcher } from './watcher.js';
import { buildStatusForProject, buildAllStatuses, formatStatusMarkdown } from './parser.js';
import { readCompletionLog } from './completion-log.js';
import { generateHandoff } from './handoff.js';
import {
  forkDaemon,
  readPidFile,
  cleanPidFile,
  isProcessAlive,
  killProcess,
  writePidFile,
} from './daemon.js';
import { isOtherLiveOrbitServer } from './server-pid-adoption.js';
import {
  getConfigPath,
  getOrbitDir,
  loadConfig,
  defaultProjectsRoot,
  isSandboxDataDir,
  invalidateConfigCache,
  saveConfig,
  removeProject,
  getAllProjects,
  getProject,
  getGlobalContextDir,
} from './config.js';
import { PROJECT_REGISTRATION_SOURCES, registerProject } from './project-registration.js';
import { watchMemtraceProject } from './memtrace-watch.js';
import { repairStubHandoffDefault, scaffoldProject, scaffoldHandoffDefault, getMissingScaffoldFiles } from './project-scaffold.js';
import { auditProjectRuleFiles, auditRuleContractCoverage, ensureProjectRuleFiles } from './project-rule-file-service.js';
import { getDefaultsGlobalDir } from './context.js';
import { composeServerAppConfig } from './server-app-config.js';
import { ensureProjectAgentTemplates } from './reference-doc.js';
import { ensureProjectOrbitMcpAccess } from './orbit-session-bootstrap-runtime.js';
import { checkReferenceStaleness, formatReferenceStalenessReport } from './reference-staleness.js';
import { migrateOrbitTmpGitignores, ORBIT_TMP_GITIGNORE_BLOCK } from './scratch-conventions.js';
import {
  initVault,
  getSecret,
  setSecret,
  deleteSecret,
  listSecrets,
  isVaultInitialized,
  setMasterPassword,
  repinVaultKey,
  unpinVaultKey,
  getVaultKeyStatus,
} from './vault.js';
import { KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT } from './vault-key.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

const program = new Command();

program
  .name('orbit')
  .description('Give Claude chat real-time visibility into your Claude Code sessions.')
  .version(pkg.version);

// ---------------------------------------------------------------------------
// orbit init
// ---------------------------------------------------------------------------

program
  .command('init')
  .description('Initialize Orbit: create config, global context, and queue database')
  .action(async () => {
    const configPath = getConfigPath();
    const orbitDir = getOrbitDir();
    const globalDir = join(orbitDir, 'global');

    if (existsSync(configPath)) {
      console.log(`Orbit is already initialized (${configPath}).`);
      console.log('Use `orbit add <slug> --path <dir>` to register projects.');
      return;
    }

    // Create directories + queue database
    mkdirSync(globalDir, { recursive: true });
    await initQueue();

    // First boot can leave config absent: the migration snapshot records that
    // fact before the queue is created. Materialize the complete defaults if
    // queue initialization did not already save them.
    if (!existsSync(configPath)) {
      saveConfig({
        port: 4853,
        global_context_dir: globalDir,
        projectsRoot: isSandboxDataDir() ? join(orbitDir, 'projects') : defaultProjectsRoot(),
        projects: {},
      });
      invalidateConfigCache({ drop: true, source: 'first-boot-defaults' });
      saveConfig(loadConfig());
      // The initial orbit_ai migration removes the legacy review model; the
      // next defaults pass settles that field and the remaining settings.
      invalidateConfigCache({ drop: true, source: 'first-boot-defaults' });
      saveConfig(loadConfig());
    }

    // Starter global context file
    const starterMd = `# Global Context

This file is shared across all Orbit projects.
Add cross-project conventions, team norms, or shared knowledge here.
`;
    writeFileSync(join(globalDir, 'claude.md'), starterMd, 'utf8');

    console.log(`Orbit initialized.`);
    console.log(`  Config:  ${configPath}`);
    console.log(`  Global:  ${globalDir}`);
    console.log('');
    console.log('Next: add a project with `orbit add <slug> --path <dir>`');
  });

// ---------------------------------------------------------------------------
// orbit add
// ---------------------------------------------------------------------------

program
  .command('add <slug>')
  .description('Register a project with Orbit')
  .requiredOption('--path <dir>', 'Absolute or relative path to the project directory')
  .option('--display-name <name>', 'Human-readable project name')
  .action(async (slug, opts) => {
    const absPath = resolve(opts.path);

    if (!existsSync(absPath)) {
      console.error(`Error: Path does not exist: ${absPath}`);
      process.exit(1);
    }

    // Create config file if it doesn't exist yet
    const configPath = getConfigPath();
    if (!existsSync(configPath)) {
      mkdirSync(getOrbitDir(), { recursive: true });
      saveConfig({ port: 4853, global_context_dir: join(getOrbitDir(), 'global'), projects: {} });
    }

    registerProject({
      slug,
      path: absPath,
      displayName: opts.displayName,
      source: PROJECT_REGISTRATION_SOURCES.CLI,
    });
    await ensureProjectOrbitMcpAccess(slug);

    await watchMemtraceProject(absPath, { projectSlug: slug, repoId: slug });

    const project = getProject(slug);
    try {
      ensureProjectRuleFiles(project, project.path, slug);
    } catch (e) {
      console.warn(`  Warning: ORBIT.md/AGENTS.md generation failed (non-fatal): ${e.message}`);
    }
    console.log(`Project '${slug}' added.`);
    console.log(`  Display name: ${project.display_name}`);
    console.log(`  Path:         ${project.path}`);
    console.log(`  Completion log: ${project.completion_log}`);
  });

// ---------------------------------------------------------------------------
// orbit rules — fleet audit and controlled reconciliation of rule files
// ---------------------------------------------------------------------------

program
  .command('rules [slug]')
  .description('Audit Orbit-managed project rule files (ORBIT.md / AGENTS.md / CLAUDE.md / GEMINI.md) across registered projects')
  .option('--fix', 'Apply safe repairs: missing files, generated drift, and legacy upgrades')
  .option('--adopt-custom', 'Also migrate custom rule-file content into context/rules.md (backed up first)')
  .option('--json', 'Print the raw audit report as JSON')
  .action((slug, options) => {
    const allProjects = getAllProjects();
    if (slug && !allProjects[slug]) {
      console.error(`Project '${slug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
      process.exit(1);
    }
    const dryRun = options.fix !== true;
    const report = auditProjectRuleFiles({
      slugs: slug ? [slug] : null,
      dryRun,
      adoptCustom: options.adoptCustom === true,
      // #8549: --fix keeps hand-written files and only adds/refreshes the Orbit managed block.
      augmentCustom: options.fix === true,
    });
    const coverage = auditRuleContractCoverage({ slugs: slug ? [slug] : null });

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Orbit rule contract v${report.contractVersion} — ${dryRun ? 'dry run (no files changed)' : 'repair'}`);
      for (const project of report.projects) {
        console.log(`\n${project.slug}  [${project.overall}]  ${project.projectPath || '(no path)'}`);
        if (project.error) console.log(`  error: ${project.error}`);
        for (const action of project.actions || []) {
          const applied = !dryRun && (project.changedPaths || []).includes(action.path);
          console.log(`  ${action.name.padEnd(10)} ${action.status.padEnd(17)} ${action.action}${applied ? ' (applied)' : ''} — ${action.detail}`);
        }
        if (project.migratedRulesPath) console.log(`  migrated custom rules into ${project.migratedRulesPath}`);
        if (project.backupDir) console.log(`  backup: ${project.backupDir}`);
      }
      console.log('\nContract coverage (file, contract version, PROJECT WIKI):');
      for (const row of coverage.rows) {
        const version = row.version === null || row.version === undefined ? 'none' : `v${row.version}`;
        console.log(`  ${row.slug.padEnd(22)} ${row.file.padEnd(10)} ${version.padEnd(5)} wiki=${row.hasWiki ? 'yes' : 'no'}  [${row.status}]`);
      }
      const t = report.totals;
      console.log(`\n${t.projects} project(s): ${t.current} current, ${t.repairable} repairable, ${t.customDrift} custom drift, ${t.blocked} blocked.`);
      console.log(dryRun
        ? `${t.wouldChangeFiles} file(s) would change. Re-run with --fix to apply safe repairs.`
        : `${t.changedFiles} file(s) changed.`);
      if (t.customDrift && options.adoptCustom !== true) {
        console.log('Custom drift is preserved, never rewritten. Re-run with --fix --adopt-custom to migrate it into context/rules.md.');
      }
    }

    if (report.totals.blocked) process.exitCode = 1;
  });

// ---------------------------------------------------------------------------
// orbit remove
// ---------------------------------------------------------------------------

program
  .command('remove <slug>')
  .description('Remove a registered project from Orbit')
  .action((slug) => {
    const project = getProject(slug);
    if (!project) {
      console.error(`Project '${slug}' is not registered.`);
      process.exit(1);
    }

    removeProject(slug);
    console.log(`Project '${slug}' (${project.display_name}) removed from Orbit.`);
  });

// ---------------------------------------------------------------------------
// orbit list
// ---------------------------------------------------------------------------

program
  .command('list')
  .description('List all registered projects')
  .action(() => {
    const projects = getAllProjects();
    const slugs = Object.keys(projects);

    if (slugs.length === 0) {
      console.log('No projects registered.');
      console.log('Use `orbit add <slug> --path <dir>` to register one.');
      return;
    }

    // Column widths
    const slugW = Math.max(4, ...slugs.map(s => s.length));
    const nameW = Math.max(12, ...slugs.map(s => projects[s].display_name.length));
    const pathW = Math.max(4, ...slugs.map(s => Math.min(projects[s].path.length, 45)));

    const hr = (w) => '-'.repeat(w);
    const pad = (s, w) => s.substring(0, w).padEnd(w);

    console.log(
      `${pad('SLUG', slugW)}  ${pad('DISPLAY NAME', nameW)}  ${pad('PATH', pathW)}  LOG`,
    );
    console.log(
      `${hr(slugW)}  ${hr(nameW)}  ${hr(pathW)}  ---`,
    );

    for (const slug of slugs) {
      const p = projects[slug];
      const logExists = readCompletionLog(join(p.path, p.completion_log), { includeContent: false }).existingFiles.length ? '✓' : '✗';
      const displayPath = p.path.length > 45 ? '...' + p.path.slice(-42) : p.path;

      console.log(
        `${pad(slug, slugW)}  ${pad(p.display_name, nameW)}  ${pad(displayPath, pathW)}  ${logExists}`,
      );
    }
  });

// ---------------------------------------------------------------------------
// orbit start
// ---------------------------------------------------------------------------

program
  .command('start')
  .description('Launch Orbit in the background (watcher + HTTP server)')
  .option('-p, --port <number>', 'HTTP server port (default: ORBIT_PORT, else the saved Orbit port, else 4853)')
  .option('--foreground', "Run in foreground (don't daemonize)")
  .option('--token <token>', 'Bearer token for endpoint auth')
  .action(async (opts) => {
    const configPath = getConfigPath();
    if (!existsSync(configPath)) {
      console.error('No Orbit config found. Run `orbit init` first.');
      process.exit(1);
    }

    let savedConfig = null;
    try { savedConfig = JSON.parse(readFileSync(configPath, 'utf8')); } catch { /* unreadable config: fall back to the default port */ }
    const { port, source: portSource } = resolveStartPort({ portOption: opts.port, config: savedConfig });
    const token = opts.token || null;

    // Check if already running
    const existing = readPidFile();
    // server-manager writes the spawned child's PID immediately. A child that
    // initializes slowly can therefore read its OWN live PID and must not treat
    // that as a competing Orbit server (the worktree launch made this race
    // deterministic). Only a different live PID blocks startup.
    if (isOtherLiveOrbitServer(existing, { isAlive: isProcessAlive })) {
      console.log(`Orbit is already running (PID ${existing.pid}, port ${existing.port}).`);
      return;
    }

    if (opts.foreground) {
      // ── Foreground mode ──
      // Flight recorder (black box): persist vitals continuously so a SILENT
      // death (SIGKILL / OOM-kill / full-app crash) that no in-process handler
      // can catch still surfaces — as a crash-report emitted on the next boot
      // from the last recorded vitals. Only the real foreground server records.
      try { startFlightRecorder({ role: 'server' }); } catch { /* never break server startup */ }

      const projectCount = Object.keys(getAllProjects()).length;

      if (projectCount === 0) {
        console.log('No projects registered. Use `orbit add <slug> --path <dir>` to add one.');
        console.log('Starting server anyway (no projects to watch).');
      }

      try {
        await startOrbit({
          port,
          token,
          onProjectChange: (slug) => {
            console.log(`[orbit] [${slug}] files changed — status refreshed on next request`);
          },
        });
      } catch (error) {
        // A child that loses a last-moment port race has already created app
        // resources. Leaving its rejected start promise to the global handler
        // keeps that non-listening Electron process alive indefinitely.
        console.error(`[start] Orbit server failed to start: ${error?.message || error}`);
        process.exit(1);
        return;
      }

      console.log(`Orbit address: http://127.0.0.1:${port} (port from ${portSource})`);
      console.log(`  Watching ${projectCount} project(s)`);

      // Write PID file
      writePidFile({
        pid: process.pid,
        port,
        // Preserve the manager-issued cleanup credential in the durable
        // server identity record so a replacement Electron process can
        // authenticate cleanup after the original manager disappears.
        shutdownToken: process.env.ORBIT_SERVER_SHUTDOWN_TOKEN || null,
      });

      // Cleanup on exit
      process.on('SIGINT', () => {
        cleanPidFile();
        process.exit(0);
      });
      process.on('SIGTERM', () => {
        cleanPidFile();
        process.exit(0);
      });
    } else {
      // ── Daemon mode ──
      const pid = forkDaemon({ port, token });
      const config = loadConfig();
      const projectCount = Object.keys(config.projects || {}).length;

      console.log(`Orbit started (PID ${pid}, port ${port}, from ${portSource}).`);
      console.log(`  Address:  http://127.0.0.1:${port}`);
      console.log(`  Projects: ${projectCount}`);
      console.log(`  Status:   http://localhost:${port}/status`);
      console.log(`  MCP:      http://localhost:${port}/mcp`);
    }
  });

// ---------------------------------------------------------------------------
// orbit stop
// ---------------------------------------------------------------------------

program
  .command('stop')
  .description('Stop the running Orbit daemon')
  .action(() => {
    const pidInfo = readPidFile();

    if (!pidInfo) {
      console.log('Orbit is not running.');
      return;
    }

    if (!isProcessAlive(pidInfo.pid)) {
      console.log('Orbit process is no longer running. Cleaning up PID file.');
      cleanPidFile();
      return;
    }

    const killed = killProcess(pidInfo.pid);
    cleanPidFile();

    if (killed) {
      console.log(`Orbit stopped (PID ${pidInfo.pid}).`);
    } else {
      console.log(`Failed to stop Orbit (PID ${pidInfo.pid}).`);
    }
  });

// ---------------------------------------------------------------------------
// orbit status [project]
// ---------------------------------------------------------------------------

program
  .command('status [project]')
  .description('Show project status. Pass a slug for one project, or omit for all.')
  .action(async (projectSlug) => {
    const pidInfo = readPidFile();

    // If server is running, fetch from it
    if (pidInfo && isProcessAlive(pidInfo.pid)) {
      try {
        const url = projectSlug
          ? `http://localhost:${pidInfo.port}/status/${projectSlug}`
          : `http://localhost:${pidInfo.port}/status`;
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            // All projects
            for (const status of data) {
              console.log(formatStatusMarkdown(status));
              console.log('');
            }
          } else {
            console.log(formatStatusMarkdown(data));
          }
          return;
        }
      } catch {
        // Fall through to direct parse
      }
    }

    // Direct parse (one-shot, no server needed)
    const allProjects = getAllProjects();

    if (Object.keys(allProjects).length === 0) {
      console.log('No projects registered. Use `orbit add <slug> --path <dir>` to add one.');
      return;
    }

    if (projectSlug) {
      const project = allProjects[projectSlug];
      if (!project) {
        console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
        process.exit(1);
      }
      const status = buildStatusForProject(projectSlug, project);
      console.log(formatStatusMarkdown(status));
    } else {
      const statuses = buildAllStatuses(allProjects);
      for (const status of statuses) {
        console.log(formatStatusMarkdown(status));
        console.log('');
      }
    }
  });

// ---------------------------------------------------------------------------
// orbit watch
// ---------------------------------------------------------------------------

program
  .command('watch')
  .description('Run in foreground with live status updates on file changes (all projects)')
  .option('-p, --port <number>', 'HTTP server port', '4853')
  .option('--token <token>', 'Bearer token for endpoint auth')
  .action(async (opts) => {
    const configPath = getConfigPath();
    if (!existsSync(configPath)) {
      console.error('No Orbit config found. Run `orbit init` first.');
      process.exit(1);
    }

    const port = parseInt(opts.port, 10);
    const token = opts.token || null;
    const allProjects = getAllProjects();
    const _watchCfg = loadConfig();

    const appConfig = composeServerAppConfig(_watchCfg, {
      projects: allProjects,
      globalContextDir: getGlobalContextDir(),
      defaultsGlobalDir: getDefaultsGlobalDir(),
      token: token || _watchCfg.token || null,
      runtime: {
        isPackaged: process.env.ORBIT_IS_PACKAGED === '1',
        runtimeMode: process.env.ORBIT_RUNTIME_MODE || 'development',
      },
    });
    const app = await createApp(appConfig);
    await startServer(app, port);

    const printAll = () => {
      process.stdout.write('\x1B[2J\x1B[H');
      const statuses = buildAllStatuses(allProjects);
      if (statuses.length === 0) {
        console.log('No projects registered.');
      } else {
        for (const status of statuses) {
          console.log(formatStatusMarkdown(status));
          console.log('');
        }
      }
      console.log('---');
      console.log(`Orbit watching ${statuses.length} project(s) on :${port} — Ctrl+C to stop`);
    };

    printAll();

    // startWatcher is async (it probes each repo's tracked files concurrently);
    // the CLI dashboard does not depend on the returned watcher, so fire-and-forget.
    void startWatcher(allProjects, (slug) => {
      // Reload the project's latest data (it was mutated by the watcher callback)
      printAll();
    });

    process.on('SIGINT', () => {
      console.log('\nOrbit stopped.');
      process.exit(0);
    });
  });

// ---------------------------------------------------------------------------
// orbit handoff
// ---------------------------------------------------------------------------

program
  .command('handoff <project>')
  .description('Generate a session handoff document for a project')
  .option('--copy', 'Copy output to clipboard instead of printing')
  .action((projectSlug, opts) => {
    const allProjects = getAllProjects();
    if (!allProjects[projectSlug]) {
      console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
      process.exit(1);
    }

    const appConfig = { projects: allProjects, globalContextDir: getGlobalContextDir() };
    const doc = generateHandoff(projectSlug, appConfig);

    if (opts.copy) {
      let success = false;
      try {
        if (process.platform === 'win32') {
          // Write to temp file, then use PowerShell Set-Clipboard to read it
          const tmp = join(tmpdir(), `orbit_clip_${Date.now()}.txt`);
          writeFileSync(tmp, doc, 'utf8');
          const r = spawnSync('powershell', [
            '-NoProfile', '-Command',
            `Get-Content -Raw '${tmp.replace(/\\/g, '\\\\')}' | Set-Clipboard`,
          ], { encoding: 'utf8', windowsHide: true });
          try { unlinkSync(tmp); } catch { /* */ }
          success = r.status === 0;
        } else if (process.platform === 'darwin') {
          success = spawnSync('pbcopy', [], { input: doc, encoding: 'utf8' }).status === 0;
        } else {
          // Wayland sessions use wl-copy; X11 has xclip or xsel. Try each.
          const linuxClipboards = [
            ...(process.env.WAYLAND_DISPLAY ? [['wl-copy', []]] : []),
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];
          success = linuxClipboards.some(([cmd, args]) => spawnSync(cmd, args, { input: doc, encoding: 'utf8' }).status === 0);
        }
      } catch {
        success = false;
      }

      if (success) {
        console.log(`Handoff for '${projectSlug}' copied to clipboard.`);
      } else {
        console.error('Could not copy to clipboard. Printing instead:\n');
        console.log(doc);
      }
    } else {
      console.log(doc);
    }
  });

// ---------------------------------------------------------------------------
// orbit scaffold
// ---------------------------------------------------------------------------

program
  .command('scaffold <slug>')
  .description('Scaffold missing Orbit context files for an existing project. Never overwrites existing files.')
  .option('--dry-run', 'Report what would be created without writing anything')
  .option('--apply', 'Apply changes without interactive confirmation')
  .option('--repair-handoff-default', 'For override projects, replace context/handoff-default.md only if it is the old generated placeholder stub')
  .option('--check-staleness', 'Report reference registry reconciliation staleness without writing files')
  .action((slug, opts) => {
    const allProjects = getAllProjects();
    const project = allProjects[slug];
    if (!project) {
      console.error(`Project '${slug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
      process.exit(1);
    }

    const projectPath = project.path;
    const projectName = project.display_name || slug;

    if (opts.checkStaleness && !opts.apply && !opts.repairHandoffDefault) {
      try {
        console.log(formatReferenceStalenessReport(slug, checkReferenceStaleness(project, { slug })));
      } catch (err) {
        console.error(`Reference staleness check failed: ${err.message}`);
        process.exit(1);
      }
      return;
    }

    const missing = getMissingScaffoldFiles(projectPath, slug);

    if (missing.length === 0 && !opts.repairHandoffDefault) {
      console.log(`Project '${slug}' is fully scaffolded — no files are missing.`);
      return;
    }

    const summary = missing.length > 0
      ? `Missing files for '${slug}' (${projectPath}):\n${missing.map(f => `  • ${f}`).join('\n')}`
      : `No missing scaffold files for '${slug}' (${projectPath}).`;
    console.log(summary);

    if (opts.dryRun) {
      console.log('\nDry run — no files written. Pass --apply to create them.');
      return;
    }

    const applyFn = () => {
      try {
        const result = scaffoldProject(projectPath, projectName, slug);
        if (opts.repairHandoffDefault) {
          const repair = repairStubHandoffDefault(projectPath, projectName, slug, project.handoffDefaultMode);
          if (repair.repaired && !result.filesWritten.includes('context/handoff-default.md')) {
            result.filesWritten.push('context/handoff-default.md');
          } else if (!repair.repaired) {
            console.log(`\nHandoff default not repaired: ${repair.reason}.`);
          }
        }
        if (result.filesWritten.length > 0) {
          console.log(`\nCreated:\n${result.filesWritten.map(f => `  + ${f}`).join('\n')}`);
        } else {
          console.log('\nNo files were written (all already existed).');
        }
        if (opts.checkStaleness) {
          console.log(`\n${formatReferenceStalenessReport(slug, checkReferenceStaleness(project, { slug }))}`);
        }
      } catch (err) {
        console.error(`Scaffold failed: ${err.message}`);
        process.exit(1);
      }
    };

    if (opts.apply || opts.repairHandoffDefault || missing.length === 1) {
      applyFn();
      return;
    }

    // Multiple files missing — prompt for confirmation
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`\nCreate ${missing.length} missing files? (y/N) `, (answer) => {
      rl.close();
      if (answer.trim().toLowerCase() === 'y') {
        applyFn();
      } else {
        console.log('Aborted.');
      }
    });
  });

// ---------------------------------------------------------------------------
// orbit migrate-orbit-tmp-ignore
// ---------------------------------------------------------------------------

program
  .command('migrate-orbit-tmp-ignore [slug]')
  .description('Explicitly merge the Orbit scratch rule into registered project .gitignore files.')
  .option('--dry-run', 'Report projects and exact appended blocks without writing anything')
  .option('--apply', 'Write missing rules; without this flag the command is a dry run')
  .action((slug, opts) => {
    const allProjects = getAllProjects();
    if (slug && !allProjects[slug]) {
      console.error(`Project '${slug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
      process.exit(1);
    }

    const projects = slug ? { [slug]: allProjects[slug] } : allProjects;
    const dryRun = opts.dryRun || !opts.apply;
    const migration = migrateOrbitTmpGitignores(projects, { dryRun });
    console.log(`Orbit scratch ignore migration — ${dryRun ? 'DRY RUN' : 'APPLY'}`);

    for (const result of migration.results) {
      if (result.status === 'would_modify' || result.status === 'modified') {
        console.log(`\n[${result.status === 'would_modify' ? 'WOULD APPEND' : 'MODIFIED'}] ${result.slug}: ${result.path}`);
        console.log(result.appendedBlock);
      } else if (result.status === 'conflict') {
        console.log(`[SKIP CONFLICT] ${result.slug}: ${result.path || '(missing path)'} — ${result.reason}`);
      } else if (result.status === 'already_covered') {
        console.log(`[OK] ${result.slug}: ${result.path} — scratch rule already covered`);
      } else {
        console.log(`[SKIP] ${result.slug}: ${result.path || '(missing path)'} — project path is missing`);
      }
    }

    const reportedFiles = dryRun ? migration.wouldModifyFiles : migration.modifiedFiles;
    console.log(`\n${dryRun ? 'Files that would be modified' : 'Files modified'}: ${reportedFiles.length}`);
    for (const file of reportedFiles) console.log(`  ${file}`);
    if (dryRun) {
      console.log('\nExact managed block:');
      console.log(ORBIT_TMP_GITIGNORE_BLOCK);
      console.log('\nPass --apply to write the append-only changes.');
    }
  });

// ---------------------------------------------------------------------------
// orbit sync-rules
// ---------------------------------------------------------------------------

program
  .command('sync-rules [slug]')
  .description('Regenerate and synchronize rule files (CLAUDE.md, AGENTS.md, GEMINI.md, CODEX.md) for a project.')
  .action((slug) => {
    let projectSlug = slug;
    let project = null;
    const allProjects = getAllProjects();

    if (projectSlug) {
      project = allProjects[projectSlug];
      if (!project) {
        console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
        process.exit(1);
      }
    } else {
      // Auto-detect based on current directory
      const currentDir = resolve(process.cwd()).replace(/[\\/]+$/, '');
      const currentDirNorm = process.platform === 'win32' ? currentDir.toLowerCase() : currentDir;
      for (const [s, p] of Object.entries(allProjects)) {
        if (p && p.path) {
          const pPath = resolve(p.path).replace(/[\\/]+$/, '');
          const pPathNorm = process.platform === 'win32' ? pPath.toLowerCase() : pPath;
          if (pPathNorm === currentDirNorm) {
            projectSlug = s;
            project = p;
            break;
          }
        }
      }
    }

    if (!project) {
      console.error('No project specified and current directory is not a registered Orbit project.');
      process.exit(1);
    }

    const projectPath = project.path;
    const projectName = project.display_name || projectSlug;

    try {
      console.log(`Synchronizing rules for project '${projectName}' (${projectSlug}) at ${projectPath}...`);
      const touched = ensureProjectAgentTemplates(projectPath, projectName, projectSlug);
      if (touched.length > 0) {
        console.log(`Successfully synchronized: ${touched.join(', ')}`);
      } else {
        console.log('No rule files were updated.');
      }
    } catch (err) {
      console.error(`Sync rules failed: ${err.message}`);
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// orbit logs
// ---------------------------------------------------------------------------

program
  .command('logs')
  .description('Tail the Orbit log file. Ctrl+C to stop.')
  .option('--clear', 'Truncate the log file and exit')
  .action((opts) => {
    const logPath = getLogPath();

    if (opts.clear) {
      clearLog();
      console.log(`Log cleared: ${logPath}`);
      return;
    }

    if (!existsSync(logPath)) {
      console.log(`Log file does not exist yet: ${logPath}`);
      console.log('Start Orbit and make some requests to generate logs.');
      return;
    }

    // Print existing content, then stream new appends (cross-platform tail -f)
    const existing = readFileSync(logPath, 'utf8');
    process.stdout.write(existing);

    let offset = statSync(logPath).size;

    console.log('--- following (Ctrl+C to stop) ---');

    let watcher;
    try {
      watcher = watch(logPath, () => {
        try {
          const newSize = statSync(logPath).size;
          if (newSize > offset) {
            const buf = Buffer.alloc(newSize - offset);
            const fd = openSync(logPath, 'r');
            readSync(fd, buf, 0, buf.length, offset);
            closeSync(fd);
            process.stdout.write(buf.toString('utf8'));
            offset = newSize;
          } else if (newSize < offset) {
            // File was truncated (orbit logs --clear while following)
            offset = newSize;
          }
        } catch {
          // ignore transient errors during watch
        }
      });
      watcher.on('error', (err) => {
        log(`[logs] file watcher error: ${err?.message || err}`);
      });
    } catch (watchErr) {
      log(`[logs] failed to start file watcher: ${watchErr?.message || watchErr}`);
    }

    process.on('SIGINT', () => {
      watcher?.close();
      process.exit(0);
    });
  });

// ---------------------------------------------------------------------------
// orbit set <slug>
// ---------------------------------------------------------------------------

program
  .command('set <slug>')
  .description('Update a project\'s status or progress percentage')
  .option('--status <state>', 'Set project state: active | shipped | paused')
  .option('--progress <0-100>', 'Set completion percentage (0-100)')
  .action((slug, opts) => {
    const project = getProject(slug);
    if (!project) {
      console.error(`Project '${slug}' not found. Available: ${Object.keys(getAllProjects()).join(', ')}`);
      process.exit(1);
    }

    const validStatuses = ['active', 'shipped', 'paused'];
    if (opts.status && !validStatuses.includes(opts.status)) {
      console.error(`Invalid status '${opts.status}'. Must be one of: ${validStatuses.join(', ')}`);
      process.exit(1);
    }

    const progress = opts.progress !== undefined ? parseInt(opts.progress, 10) : undefined;
    if (progress !== undefined && (isNaN(progress) || progress < 0 || progress > 100)) {
      console.error('Progress must be a number between 0 and 100.');
      process.exit(1);
    }

    if (opts.status === undefined && progress === undefined) {
      console.error('Specify at least one of --status or --progress.');
      process.exit(1);
    }

    const config = loadConfig();
    if (!config.projects[slug]) {
      console.error(`Project '${slug}' not in config.`);
      process.exit(1);
    }

    if (opts.status  !== undefined) config.projects[slug].status   = opts.status;
    if (progress     !== undefined) config.projects[slug].progress = progress;
    saveConfig(config);

    if (opts.status  !== undefined) console.log(`${slug}: status → ${opts.status}`);
    if (progress     !== undefined) console.log(`${slug}: progress → ${progress}%`);
  });

// ---------------------------------------------------------------------------
// Vault helpers
// ---------------------------------------------------------------------------

function promptInput(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer); });
  });
}

function promptPassword(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    process.stdout.write(question);
    // Mute output so password isn't echoed
    rl.stdoutMuted = true;
    rl._writeToOutput = function(s) { if (!rl.stdoutMuted) rl.output.write(s); };
    rl.question('', (answer) => {
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
  });
}

async function clipboardWrite(text) {
  try {
    const clipboard = (await import('clipboardy')).default;
    await clipboard.write(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// orbit vault
// ---------------------------------------------------------------------------

const vault = program.command('vault').description('Manage encrypted secrets in the Orbit vault.');

vault
  .command('init')
  .description('Initialize the vault with a master password')
  .action(async () => {
    if (isVaultInitialized()) {
      const answer = await promptInput('Vault already initialized. Re-initialize (wipes all secrets)? (y/N) ');
      if (answer.toLowerCase() !== 'y') { console.log('Cancelled.'); return; }
    }

    const password = await promptPassword('Master password: ');
    if (!password) { console.error('Password cannot be empty.'); process.exit(1); }

    const confirm = await promptPassword('Confirm password: ');
    if (password !== confirm) { console.error('Passwords do not match.'); process.exit(1); }

    try {
      // CLI `orbit vault init` is an explicit, user-confirmed reset
      // (line 683 prompts the user before re-init). Pass allowOverwrite
      // so initVault's safety guard (added after the post-#1663 vault
      // corruption — see context/audits/audit-vault-corruption-post-
      // 1663.md) does not refuse the operation.
      const result = await initVault(password, { allowOverwrite: true });
      console.log('Vault initialized.');
      if (result.storedIn === 'keychain') {
        console.log(`  Master password: stored in OS keychain (${KEYCHAIN_SERVICE} / ${KEYCHAIN_ACCOUNT})`);
      } else {
        console.log(`  Master password: stored in ${vaultKeyPath} (keychain unavailable; restricted to current user)`);
      }
      console.log(`  Vault:    ${vaultPath} (AES-256-GCM encrypted)`);
    } catch (err) {
      console.error(`Failed to initialize vault: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('list')
  .description('List stored services (no key values shown)')
  .action(() => {
    if (!isVaultInitialized()) {
      console.log('Vault not initialized. Run `orbit vault init` first.');
      return;
    }
    const secrets = listSecrets();
    if (secrets.length === 0) {
      console.log('Vault is empty. Use `orbit vault set <service> <key>` to add a secret.');
      return;
    }

    const svcW  = Math.max(8,  ...secrets.map(s => s.service.length));
    const lblW  = Math.max(5,  ...secrets.map(s => (s.label || '').length));
    const pad   = (s, w) => String(s || '').substring(0, w).padEnd(w);
    const hr    = (w) => '-'.repeat(w);

    console.log(`${pad('SERVICE', svcW)}  ${pad('LABEL', lblW)}  LAST ACCESSED`);
    console.log(`${hr(svcW)}  ${hr(lblW)}  -------------`);
    for (const s of secrets) {
      const accessed = s.lastAccessed ? new Date(s.lastAccessed).toLocaleDateString() : 'never';
      console.log(`${pad(s.service, svcW)}  ${pad(s.label, lblW)}  ${accessed}`);
    }
  });

vault
  .command('get <service>')
  .description('Copy a secret to the clipboard')
  .action(async (service) => {
    if (!isVaultInitialized()) {
      console.error('Vault not initialized. Run `orbit vault init` first.');
      process.exit(1);
    }
    try {
      const key = getSecret(service);
      if (key === null) {
        console.error(`Service '${service}' not found. Use \`orbit vault list\` to see available services.`);
        process.exit(1);
      }
      const ok = await clipboardWrite(key);
      if (ok) {
        console.log(`Copied to clipboard.`);
      } else {
        // MED-011: refuse to print the secret to stdout when the clipboard
        // is unavailable. stdout is captured by parent processes / terminal
        // scrollback / build logs and turns a single CLI invocation into a
        // long-lived leak surface. The audit's recommendation is refuse,
        // not redact — there is no useful redaction of a vault secret the
        // user explicitly asked to retrieve.
        console.error(
          'clipboard unavailable — install xclip/wl-copy or run on a system ' +
          'with clipboard support; refusing to print secret to stdout',
        );
        process.exit(1);
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('set <service> <key>')
  .description('Store or update a secret')
  .option('--label <text>', 'Human-readable description')
  .action(async (service, key, opts) => {
    if (!isVaultInitialized()) {
      console.error('Vault not initialized. Run `orbit vault init` first.');
      process.exit(1);
    }
    try {
      await setSecret(service, key, opts.label);
      console.log(`Stored: ${service}${opts.label ? ` (${opts.label})` : ''}`);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('delete <service>')
  .description('Delete a secret from the vault')
  .action(async (service) => {
    if (!isVaultInitialized()) {
      console.error('Vault not initialized. Run `orbit vault init` first.');
      process.exit(1);
    }
    const answer = await promptInput(`Delete '${service}' from vault? (y/N) `);
    if (answer.toLowerCase() !== 'y') { console.log('Cancelled.'); return; }
    try {
      const result = await deleteSecret(service);
      if (!result.ok) { console.error(result.error); process.exit(1); }
      console.log(`Deleted: ${service}`);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('set-password')
  .description('Change the vault master password and pin it (atomic re-key)')
  .action(async () => {
    if (!isVaultInitialized()) {
      console.error('Vault not initialized. Run `orbit vault init` first.');
      process.exit(1);
    }
    const status = getVaultKeyStatus();
    if (status.locked && status.lockState?.code === 'key-mismatch') {
      console.error(
        'Vault is locked (key mismatch) — the saved key does not decrypt the ' +
        'vault. Restore from a backup before setting a new password.',
      );
      process.exit(1);
    }
    const password = await promptPassword('New master password: ');
    if (!password) { console.error('Password cannot be empty.'); process.exit(1); }
    const confirm = await promptPassword('Confirm new password: ');
    if (password !== confirm) { console.error('Passwords do not match.'); process.exit(1); }
    try {
      const result = await setMasterPassword(password);
      if (result.pinned) {
        console.log('Master password changed and pinned. The vault is re-keyed; the new key is now the pinned anchor.');
      } else {
        console.log(`Master password changed. ${result.warning || 'Not pinned yet — run \`orbit vault pin\`.'}`);
      }
    } catch (err) {
      console.error(`Failed to set master password: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('pin')
  .description('Pin the current vault key so it can never be silently changed')
  .action(async () => {
    if (!isVaultInitialized()) {
      console.error('Vault not initialized. Run `orbit vault init` first.');
      process.exit(1);
    }
    try {
      await repinVaultKey();
      console.log('Vault key pinned. Orbit will refuse to start or write the vault under any other key.');
    } catch (err) {
      console.error(`Failed to pin vault key: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('unpin')
  .description('Remove the vault key pin (drops the safety anchor)')
  .action(async () => {
    const status = getVaultKeyStatus();
    if (!status.pinned) { console.log('No vault key pin is set.'); return; }
    console.log('Unpinning removes the anchor that detects unexpected vault key changes.');
    const answer = await promptInput('Type UNPIN to confirm: ');
    if (answer.trim() !== 'UNPIN') { console.log('Cancelled.'); return; }
    const result = unpinVaultKey();
    if (result.ok) {
      console.log('Vault key unpinned.');
    } else {
      console.error('Failed to remove the pin file.');
      process.exit(1);
    }
  });

vault
  .command('set-recovery-passphrase')
  .description('Set the recovery passphrase that seals restorable vault backups')
  .action(async () => {
    const pidInfo = readPidFile();
    if (!pidInfo || !isProcessAlive(pidInfo.pid)) {
      console.error('Orbit is not running. Start it with `orbit start` first so it can save the recovery passphrase in OS secure storage.');
      process.exit(1);
    }
    console.log('The recovery passphrase is a SECOND secret, separate from your vault master password.');
    console.log('Orbit saves it in this computer\'s protected credential store and loads it automatically after restart.');
    console.log('Keep a separate off-machine copy too. If both copies are lost, sealed backups cannot be restored.');
    const pp = await promptPassword('Recovery passphrase (min 8 chars): ');
    if (!pp || pp.length < 8) { console.error('Passphrase must be at least 8 characters.'); process.exit(1); }
    const confirm = await promptPassword('Confirm recovery passphrase: ');
    if (pp !== confirm) { console.error('Passphrases do not match.'); process.exit(1); }
    try {
      const res = await fetch(`http://localhost:${pidInfo.port}/api/vault/set-recovery-passphrase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: pp }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      console.log('Recovery passphrase set. New backups will be sealed so they can be restored with it.');
      if (d.secureStorage?.persisted) {
        console.log(`Saved in ${d.secureStorage.provider}; no re-entry is needed after a normal restart.`);
      } else {
        console.warn(d.secureStorage?.message || 'Secure storage is unavailable; the phrase is active in memory only.');
        console.warn(d.secureStorage?.action || 'Unlock or configure OS secure storage, then retry from the Vault panel.');
      }
    } catch (err) {
      console.error(`Failed to set recovery passphrase: ${err.message}`);
      process.exit(1);
    }
  });

vault
  .command('restore <backupFile>')
  .description('Restore the vault from a backup file (re-keys via the atomic rekey path)')
  .action(async (backupFile) => {
    const { resolve } = await import('node:path');
    const { readFileSync, existsSync } = await import('node:fs');
    const abs = resolve(backupFile);
    if (!existsSync(abs)) { console.error(`Backup file not found: ${abs}`); process.exit(1); }
    let recoveryPassphrase = null;
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8'));
      if (Number(parsed.version) >= 2 && parsed.recovery) {
        recoveryPassphrase = await promptPassword('Recovery passphrase for this backup: ');
      }
    } catch (err) {
      console.error(`Cannot read backup file: ${err.message}`);
      process.exit(1);
    }
    try {
      const { restoreVaultFromBackup } = await import('./vault-restore.js');
      const res = await restoreVaultFromBackup(abs, recoveryPassphrase);
      console.log(res.message);
      if (res.restored) console.log('The vault is now re-keyed to the restored key and pinned.');
    } catch (err) {
      console.error(`Restore failed: ${err.message}`);
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// orbit reconcile [project]
// ---------------------------------------------------------------------------

program
  .command('reconcile [project]')
  .description('Report preserved run/salvage branches not reachable from the default branch')
  .option('--land [branch]', 'Land all clean branches, or one named branch, with --no-ff merges')
  .option('--json', 'Print machine-readable JSON')
  .action(async (projectSlug, opts) => {
    const allProjects = getAllProjects();
    if (projectSlug && !allProjects[projectSlug]) {
      console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(allProjects).join(', ')}`);
      process.exitCode = 1;
      return;
    }
    if (opts.land && !projectSlug) {
      console.error('--land requires an explicit project slug.');
      process.exitCode = 1;
      return;
    }
    await initQueue();
    const selected = projectSlug ? { [projectSlug]: allProjects[projectSlug] } : allProjects;
    const results = [];
    for (const [slug, project] of Object.entries(selected)) {
      try {
        if (opts.land) {
          const candidates = opts.land === true
            ? reconcileRunBranches({ projectSlug: slug, project, db: getDb() }).branches.filter(item => item.landable).map(item => item.branch)
            : [opts.land];
          const landed = [];
          for (const branch of candidates) landed.push(landRunBranch({ projectSlug: slug, project, db: getDb(), branch }));
          results.push({ project: slug, landed });
        } else {
          const report = reconcileRunBranches({ projectSlug: slug, project, db: getDb() });
          results.push(report);
          if (!opts.json) console.log(`${formatRunBranchReport(report)}\n`);
        }
      } catch (error) {
        results.push({ project: slug, error: error?.message || String(error) });
        if (!opts.json) console.error(`[${slug}] ${error?.message || error}`);
        process.exitCode = 1;
      }
    }
    if (opts.json) console.log(JSON.stringify(results, null, 2));
    else if (opts.land && results[0]?.landed) {
      const landed = results[0].landed;
      if (!landed.length) console.log('No clean unreachable branches are currently landable.');
      for (const item of landed) console.log(`Landed ${item.branch} as ${item.mergeCommit.slice(0, 12)}${item.completionLogWritten ? ' and wrote its missing completion entry' : ''}.`);
    }
  });

// ---------------------------------------------------------------------------
// orbit up <project> [server]
// ---------------------------------------------------------------------------

program
  .command('up <project> [server]')
  .description('Start dev server(s) for a project. Omit [server] to start all.')
  .action(async (projectSlug, serverName) => {
    const pidInfo = readPidFile();
    if (!pidInfo || !isProcessAlive(pidInfo.pid)) {
      console.error('Orbit is not running. Start it with `orbit start` first.');
      process.exit(1);
    }

    const project = getProject(projectSlug);
    if (!project) {
      console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(getAllProjects()).join(', ')}`);
      process.exit(1);
    }

    const servers = project.servers || [];
    if (servers.length === 0) {
      console.error(`Project '${projectSlug}' has no servers configured.`);
      process.exit(1);
    }

    const targets = serverName ? servers.filter(s => s.name === serverName) : servers;
    if (serverName && targets.length === 0) {
      console.error(`Server '${serverName}' not found. Available: ${servers.map(s => s.name).join(', ')}`);
      process.exit(1);
    }

    for (const sc of targets) {
      try {
        const res = await fetch(`http://localhost:${pidInfo.port}/servers/${projectSlug}/${sc.name}/start`, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          console.log(`✓ ${sc.name}: started (PID ${data.pid})`);
        } else {
          console.error(`✗ ${sc.name}: ${data.error}`);
        }
      } catch (err) {
        console.error(`✗ ${sc.name}: ${err.message}`);
      }
    }
  });

// ---------------------------------------------------------------------------
// orbit down <project> [server]
// ---------------------------------------------------------------------------
// orbit connect
// ---------------------------------------------------------------------------

program
  .command('connect')
  .description('Connect Claude Code, Codex and Gemini on this computer to Orbit. No Sivants sign-in needed.')
  .option('-p, --port <number>', 'Port of the Orbit server (default: the running server, else the configured port)')
  .option('--no-gemini', 'Skip the Gemini config')
  .option('--dry-run', 'Print what would be written; write nothing and create no access token')
  .option('--profile <profile>', 'Tool profile for all three clients: "core" (a short list plus orbit_list_tools/orbit_call) or "full" (every tool)')
  .action(async (opts) => {
    if (!existsSync(getConfigPath())) {
      console.error('No Orbit config found. Run `orbit init` first.');
      process.exit(1);
    }
    const { normalizeOperatorToolProfile } = await import('./mcp-agent-tool-profile.js');
    const toolProfile = opts.profile === undefined ? null : normalizeOperatorToolProfile(opts.profile);
    if (opts.profile !== undefined && !toolProfile) {
      console.error('--profile must be "core" or "full".');
      process.exit(1);
    }
    const pidInfo = readPidFile();
    const serverRunning = Boolean(pidInfo && isProcessAlive(pidInfo.pid));
    // Resolve the port here so all three writers get the same one. Left null,
    // the Codex writer would fall back to 4853 and ignore the saved port.
    let savedConfig = null;
    try { savedConfig = JSON.parse(readFileSync(getConfigPath(), 'utf8')); } catch { /* unreadable config: default port */ }
    const port = parseInt(opts.port, 10)
      || (serverRunning ? Number(pidInfo.port) : null)
      || resolveStartPort({ config: savedConfig }).port;
    const { runConnect } = await import('./connect-command.js');
    const outcome = await runConnect({ port, serverRunning, includeGemini: opts.gemini !== false, dryRun: Boolean(opts.dryRun), syncOptions: toolProfile ? { toolProfile } : {} });
    for (const line of outcome.lines) console.log(line);
    process.exit(outcome.ok ? 0 : 1);
  });

// ---------------------------------------------------------------------------
// orbit doctor (#8509)
// ---------------------------------------------------------------------------

program
  .command('doctor')
  .description('Check what is set up for agents on this computer and what is missing. Read-only; no Sivants sign-in needed.')
  .option('-p, --port <number>', 'Port of the Orbit server (default: the running server, else the configured port)')
  .option('--json', 'Print the structured result as JSON')
  .action(async (opts) => {
    const { runDoctorCli } = await import('./setup-status.js');
    const outcome = await runDoctorCli({
      configPath: getConfigPath(),
      portOption: opts.port,
      pidInfo: readPidFile(),
      isProcessAlive,
    });
    if (opts.json) console.log(JSON.stringify(outcome.result, null, 2));
    else for (const line of outcome.lines) console.log(line);
    process.exit(outcome.ok ? 0 : 1);
  });

// ---------------------------------------------------------------------------
// orbit setup (#8519)
// ---------------------------------------------------------------------------

program
  .command('setup')
  .description('Get this computer ready to run Orbit\'s server under plain Node: report the runtime, place the plain-Node database module if missing, run the doctor checks, and print the start command and MCP URL. Never signs in or writes credentials.')
  .option('-p, --port <number>', 'Port the server will use (default: ORBIT_PORT, else the configured port)')
  .option('--dry-run', 'Show what would happen; no download and no writes')
  .option('--json', 'Print the structured result as JSON')
  .action(async (opts) => {
    const { runSetupCli } = await import('./setup-command.js');
    const exitCode = await runSetupCli({
      json: Boolean(opts.json),
      dryRun: Boolean(opts.dryRun),
      configPath: getConfigPath(),
      portOption: opts.port || null,
      pidInfo: readPidFile(),
      isProcessAlive,
    });
    process.exit(exitCode);
  });

// ---------------------------------------------------------------------------

program
  .command('down <project> [server]')
  .description('Stop dev server(s) for a project. Omit [server] to stop all.')
  .action(async (projectSlug, serverName) => {
    const pidInfo = readPidFile();
    if (!pidInfo || !isProcessAlive(pidInfo.pid)) {
      console.error('Orbit is not running.');
      process.exit(1);
    }

    const project = getProject(projectSlug);
    if (!project) {
      console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(getAllProjects()).join(', ')}`);
      process.exit(1);
    }

    if (serverName) {
      try {
        const res = await fetch(`http://localhost:${pidInfo.port}/servers/${projectSlug}/${serverName}/stop`, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          console.log(`✓ ${serverName}: stopped`);
        } else {
          console.error(`✗ ${serverName}: ${data.error}`);
        }
      } catch (err) {
        console.error(`✗ ${serverName}: ${err.message}`);
      }
    } else {
      // Stop all running servers for the project
      try {
        const res = await fetch(`http://localhost:${pidInfo.port}/servers/${projectSlug}`);
        const servers = await res.json();
        const running = servers.filter(s => s.status === 'running');
        if (running.length === 0) {
          console.log(`No servers running for '${projectSlug}'.`);
          return;
        }
        for (const s of running) {
          const r = await fetch(`http://localhost:${pidInfo.port}/servers/${projectSlug}/${s.name}/stop`, { method: 'POST' });
          const data = await r.json();
          console.log(data.ok ? `✓ ${s.name}: stopped` : `✗ ${s.name}: ${data.error}`);
        }
      } catch (err) {
        console.error(`Error: ${err.message}`);
      }
    }
  });

// ---------------------------------------------------------------------------
// orbit restart <project> [server]
// ---------------------------------------------------------------------------

program
  .command('restart <project> [server]')
  .description('Restart dev server(s) for a project.')
  .action(async (projectSlug, serverName) => {
    const pidInfo = readPidFile();
    if (!pidInfo || !isProcessAlive(pidInfo.pid)) {
      console.error('Orbit is not running. Start it with `orbit start` first.');
      process.exit(1);
    }

    const project = getProject(projectSlug);
    if (!project) {
      console.error(`Project '${projectSlug}' not found. Available: ${Object.keys(getAllProjects()).join(', ')}`);
      process.exit(1);
    }

    const servers = project.servers || [];
    if (servers.length === 0) {
      console.error(`Project '${projectSlug}' has no servers configured.`);
      process.exit(1);
    }

    const targets = serverName ? servers.filter(s => s.name === serverName) : servers;
    if (serverName && targets.length === 0) {
      console.error(`Server '${serverName}' not found. Available: ${servers.map(s => s.name).join(', ')}`);
      process.exit(1);
    }

    for (const sc of targets) {
      try {
        const res = await fetch(`http://localhost:${pidInfo.port}/servers/${projectSlug}/${sc.name}/restart`, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          console.log(`✓ ${sc.name}: restarted (PID ${data.pid})`);
        } else {
          console.error(`✗ ${sc.name}: ${data.error}`);
        }
      } catch (err) {
        console.error(`✗ ${sc.name}: ${err.message}`);
      }
    }
  });

// Parse as plain Node argv (script at argv[1], args from argv[2]). Forcing
// from:'node' is required when this CLI is launched via electron-as-node
// (ELECTRON_RUN_AS_NODE=1) — Commander otherwise auto-detects Electron from
// process.versions.electron, sees process.defaultApp falsy, and mis-slices argv
// so the script path is read as the command name ("unknown command …/index.js").
// Identical to the default for a normal `node src/index.js …` invocation.
program.parse(process.argv, { from: 'node' });

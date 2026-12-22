// Self-contained Security Mode browser harness for Sweep visual verification.
//
// It creates a fresh synthetic project and database for every run, mounts the
// real Security routes, and binds only to loopback. It never reads production
// configuration, Vault, accounts, or the Orbit queue.

import { spawn } from '../src/managed-child-process.js';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from '../src/managed-child-process.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const productionDashboard = await readFile(join(repoRoot, 'src', 'dashboard.html'), 'utf8');
if (!/<link\s+rel="stylesheet"\s+href="\/modules\/security-mode\.css">/.test(productionDashboard)) {
  throw new Error('Production dashboard does not load /modules/security-mode.css; refusing an isolated Sweep result that would mask the missing integration.');
}

if (!process.versions.electron) {
  const electronBin = process.platform === 'win32'
    ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : process.platform === 'darwin'
      ? join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      : join(repoRoot, 'node_modules', 'electron', 'dist', 'electron');
  if (!existsSync(electronBin)) {
    console.error(`[security-sweep-harness] Electron binary not found: ${electronBin}`);
    process.exit(1);
  }
  const tempParent = resolve(repoRoot, '.orbit', 'tmp');
  mkdirSync(tempParent, { recursive: true });
  const ownedTempRoot = mkdtempSync(join(tempParent, 'security-sweep-'));
  const child = spawn(electronBin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SECURITY_HARNESS_TEMP_ROOT: ownedTempRoot },
    stdio: 'inherit',
    windowsHide: true,
  });
  const exitCode = await new Promise((resolveExit) => {
    const cleanup = () => { try { rmSync(ownedTempRoot, { recursive: true, force: true }); } catch { /* best effort */ } };
    const forward = (signal) => {
      if (!child.killed) child.kill(signal);
    };
    process.once('SIGINT', () => forward('SIGINT'));
    process.once('SIGTERM', () => forward('SIGTERM'));
    child.once('error', () => { cleanup(); resolveExit(1); });
    child.once('exit', (code, signal) => { cleanup(); resolveExit(signal ? 1 : (code ?? 1)); });
  });
  process.exit(exitCode);
}

const [{ default: express }, { default: Database }] = await Promise.all([
  import('express'),
  import('better-sqlite3'),
]);
const { mountSecurityRoutes } = await import('../src/routes/security.js');

const tempParent = resolve(repoRoot, '.orbit', 'tmp');
const inheritedTempRoot = process.env.SECURITY_HARNESS_TEMP_ROOT;
const inheritedPath = inheritedTempRoot ? resolve(inheritedTempRoot) : null;
let tempRoot = inheritedPath && dirname(inheritedPath) === tempParent
  && basename(inheritedPath).startsWith('security-sweep-') ? inheritedPath : null;
if (!tempRoot) {
  await mkdir(tempParent, { recursive: true });
  tempRoot = await mkdtemp(join(tempParent, 'security-sweep-'));
}
await mkdir(tempRoot, { recursive: true });
const projectRoot = join(tempRoot, 'project');
const databasePath = join(tempRoot, 'security.sqlite');
const fixtureScanners = process.argv.includes('--fixture-scanners');
const fixtureAdvance = process.argv.includes('--fixture-advance');
const fixtureSuppression = process.argv.includes('--fixture-suppression');
if (fixtureScanners) {
  // The fixture deliberately has no host Semgrep dependency. Keep the real
  // scanner pipeline usable for completed-baseline/checklist UI verification
  // only when explicitly requested by providing a temporary no-result
  // executable that reports every materialized file as scanned. This shim is
  // scoped to this harness process and is never installed or loaded by
  // production.
  const fixtureBin = join(tempRoot, 'bin');
  const fixtureSemgrep = join(fixtureBin, 'semgrep');
  await mkdir(fixtureBin, { recursive: true });
  await writeFile(fixtureSemgrep, `#!/usr/bin/env node
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.177.0-fixture'); process.exit(0); }
const root = args.at(-1);
const scanned = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile()) scanned.push(path);
  }
}
try { if (root) walk(root); } catch { /* scanner will report its own malformed result */ }
console.log(JSON.stringify({ results: [], paths: { scanned }, errors: [], skipped_rules: [] }));
`);
  await chmod(fixtureSemgrep, 0o755);
  process.env.PATH = `${fixtureBin}${delimiter}${process.env.PATH || ''}`;
}
console.log(`SECURITY_HARNESS_SCANNERS=${fixtureScanners ? 'fixture-semgrep-empty' : 'host-path'}`);
console.log(`SECURITY_HARNESS_QUEUE=${fixtureAdvance ? 'fixture-advance-enabled' : 'production-shaped-read-only'}`);
let server = null;
let service = null;
let database = null;
let stopping = false;
let referenceFixtureSeeded = false;

function fixtureFindingId(projectId, finding) {
  const identity = {
    container: String(finding.container || '').trim(),
    projectId: String(projectId || '').trim(),
    ruleId: String(finding.ruleId || '').trim(),
    type: String(finding.type || '').trim(),
  };
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// Signals can terminate the Electron child while asynchronous disposal is in
// flight. This fallback is restricted to this run's unique fixture directory.
process.once('exit', () => {
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort after shutdown */ }
});

function git(args) {
  return execFileSync('git', args, { cwd: projectRoot, stdio: 'ignore' });
}

function seedReferenceFixtureData(runId) {
  // The design reference intentionally shows a populated audit so Sweep can
  // exercise hierarchy, counts, coverage gaps, and audit history. Keep this
  // data inside the fresh harness database; no production store is touched.
  const baselineId = database.prepare('SELECT baseline_id FROM security_runs WHERE id = ?').get(runId)?.baseline_id;
  if (!baselineId) throw new Error('Security fixture baseline was not created.');
  const now = Date.now();
  const iso = (offsetMs = 0) => new Date(now - offsetMs).toISOString();
  const hero = database.prepare('SELECT id FROM security_findings WHERE project_id = ? ORDER BY updated_at ASC LIMIT 1').get('demo');
  if (!hero) throw new Error('Security fixture did not produce its seed finding.');
  const heroRemediation = JSON.stringify({
    title: 'Rotate & stop saving the database password',
    description: 'Orbit rewrites the script; you change the password itself (Orbit can’t — it’s your database).',
    summary: 'Rotate the database password and remove the committed value.',
    steps: ['Rotate the database password with its provider.', 'Replace the committed value with a secret reference.'],
    requiresRotation: true,
  });
  // The result API scopes a run to the deterministic identities persisted in
  // each run-project result. Replace the scanner seed with reference findings
  // whose primary keys and result records use that same production identity.
  database.prepare('DELETE FROM security_lifecycle_events WHERE finding_id = ?').run(hero.id);
  database.prepare('DELETE FROM security_findings WHERE id = ?').run(hero.id);

  const runProject = database.prepare('SELECT coverage_json FROM security_run_projects WHERE run_id = ? AND project_id = ?').get(runId, 'demo');
  const coverage = JSON.parse(runProject?.coverage_json || '[]');
  coverage.push({
    project: 'demo',
    scanner: 'background-workers',
    path: '',
    status: 'gap',
    reason: 'Orbit’s background workers were offline',
  });
  database.prepare('UPDATE security_run_projects SET coverage_json = ?, updated_at = ? WHERE run_id = ? AND project_id = ?')
    .run(JSON.stringify(coverage), iso(), runId, 'demo');

  const findings = [
    ['apollo-api', 'secret', 'env-style-secret', 'scripts/deploy.sh', 'A database password is saved in plain text in your apollo-api deploy script.', 'Anyone who can read the code — including its history — can copy it and reach your database.', 'urgent'],
    ['Orbit', 'code', 'auth.logout', 'src/auth/session.ts', 'Signing out doesn’t fully end the session in Orbit.', 'Orbit · src/auth/session.ts · came back after being fixed', 'important'],
    ['Orbit', 'code', 'authz.run-admin', 'src/api/admin.ts', 'Any logged-in user can view and cancel other people’s runs in Orbit.', 'Orbit · src/api/admin.ts', 'important'],
    ['sivants-api', 'code', 'auth.rate-limit', '/auth/login', 'sivants-api lets anyone try passwords on the login page as fast as they like.', 'sivants-api · /auth/login', 'important'],
    ['apollo-api', 'cve', 'dependency.login-token', 'package-lock.json', 'Three projects use an old login-token library with a known flaw.', 'Orbit, apollo-api, sivants-api', 'smaller'],
    ['apollo-api', 'code', 'cors.wildcard', 'src/server/cors.ts', 'apollo-api lets any website make requests as your signed-in users.', 'apollo-api · src/server/cors.ts', 'smaller'],
    ['apollo-api', 'code', 'csrf.missing', 'src/server/csrf.ts', 'apollo-api does not consistently protect state-changing requests.', 'apollo-api · src/server/csrf.ts', 'smaller'],
    ['HereForIt', 'code', 'headers.browser-protection', 'src/server/headers.ts', 'apollo-api is missing browser-protection headers on sensitive routes.', 'apollo-api · src/server/headers.ts', 'smaller'],
    ['DanceOS', 'code', 'session.cookie-flags', 'src/auth/cookies.ts', 'Session cookies are missing a defensive flag in one deployment path.', 'Orbit · src/auth/cookies.ts', 'smaller'],
  ];
  const insertFinding = database.prepare(`INSERT OR IGNORE INTO security_findings
    (id, project_id, fleet_id, type, rule_id, container, scanner, path, title, impact, severity, remediation_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertSeries = database.prepare(`INSERT OR IGNORE INTO security_finding_series
    (finding_id, baseline_id, state, first_seen_run_id, last_seen_run_id, first_seen_at, last_seen_at, open_since, dwell_ms, rotation_required, rotation_confirmed)
    VALUES (?, ?, 'open', ?, ?, ?, ?, ?, 0, 0, 0)`);
  const insertOccurrence = database.prepare(`INSERT OR IGNORE INTO security_finding_occurrences
    (id, finding_id, path, line_hint, evidence_hash, masked_evidence, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const resultFindings = new Map();
  for (const [projectId, type, ruleId, path, title, impact, severity] of findings) {
    const at = iso(60 * 60 * 1000);
    const container = type === 'secret' ? `${path}::file:${path}` : `${path}::fixture`;
    const finding = { type, ruleId, container, path, title, impact, severity };
    const id = fixtureFindingId(projectId, finding);
    const remediation = type === 'secret' ? heroRemediation : JSON.stringify({ title: 'Review this finding', description: 'Review the scoped change before anything runs.', summary: 'Apply the smallest safe change.', steps: ['Review the affected code and verify the behavior.'] });
    const scanner = type === 'secret' ? 'secrets' : type === 'cve' ? 'dependencies' : 'sast';
    insertFinding.run(id, projectId, `fixture-fleet-${ruleId}`, type, ruleId, container, scanner, path, title, impact, severity, remediation, at, at);
    insertSeries.run(id, baselineId, runId, runId, at, at, at);
    insertOccurrence.run(`${id}-occurrence`, id, path, '1', `${id}-evidence`, type === 'secret' ? '[redacted]' : 'fixture evidence', at, at);
    const persisted = { ...finding, scanner, occurrences: [{ path, line: '1', evidence: type === 'secret' ? '[redacted]' : 'fixture evidence' }], remediation: JSON.parse(remediation) };
    resultFindings.set(projectId, [...(resultFindings.get(projectId) || []), persisted]);
  }

  // Three historical set-aside records are intentionally outside the current
  // baseline so the completed results keep the reference's 1/3/5 counts.
  const asideBaselineId = 'fixture-aside-baseline';
  database.prepare(`INSERT OR IGNORE INTO security_baselines (id, scope_json, scope_hash, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`)
    .run(asideBaselineId, JSON.stringify({ projectIds: ['demo'], depth: 'working-tree', profile: 'standard', fixture: 'set-aside' }), asideBaselineId, iso(20 * 24 * 60 * 60 * 1000), iso(20 * 24 * 60 * 60 * 1000));
  const insertAsideFinding = database.prepare(`INSERT OR IGNORE INTO security_findings
    (id, project_id, fleet_id, type, rule_id, container, scanner, path, title, impact, severity, remediation_json, created_at, updated_at)
    VALUES (?, 'demo', ?, 'code', ?, ?, 'sast', ?, ?, ?, 'smaller', ?, ?, ?)`);
  const insertAside = database.prepare(`INSERT INTO security_triage (finding_id, kind, reason, actor, created_at) VALUES (?, 'deferred', 'Review after the current audit.', 'operator', ?)`);
  const insertAsideSeries = database.prepare(`INSERT OR IGNORE INTO security_finding_series
    (finding_id, baseline_id, state, first_seen_at, last_seen_at, open_since, dwell_ms, rotation_required, rotation_confirmed)
    VALUES (?, ?, 'open', ?, ?, ?, 0, 0, 0)`);
  for (let index = 1; index <= 3; index += 1) {
    const id = `fixture-set-aside-${index}`;
    const at = iso((index + 2) * 24 * 60 * 60 * 1000);
    insertAsideFinding.run(id, `fixture-aside-fleet-${index}`, `aside-${index}`, `src/legacy-${index}.ts::fixture`, `src/legacy-${index}.ts`, `Legacy cleanup ${index}`, 'Review this older concern.', JSON.stringify({ title: 'Review this older concern', steps: ['Review when capacity allows.'] }), at, at);
    insertAsideSeries.run(id, asideBaselineId, at, at, at);
    insertAside.run(id, at);
  }

  // Keep the history list populated for the manage reference. These are
  // completed, read-only rows with the same isolated baseline scope.
  const insertRun = database.prepare(`INSERT INTO security_runs
    (id, kind, status, baseline_id, scope_json, scope_hash, trigger, created_at, started_at, finished_at)
    VALUES (?, 'full', 'completed', ?, ?, ?, 'fixture-history', ?, ?, ?)`);
  const insertRunProject = database.prepare(`INSERT INTO security_run_projects
    (run_id, project_id, status, revision, digest, result_json, coverage_json, surfaces_json, updated_at)
    VALUES (?, 'demo', 'completed', 1, ?, '{}', '[]', '[]', ?)`);
  for (const [index, daysAgo] of [3, 6, 10, 19].entries()) {
    const id = `fixture-history-${index + 1}`;
    const at = iso(daysAgo * 24 * 60 * 60 * 1000);
    const scope = JSON.stringify({ projectIds: ['demo'], depth: 'working-tree', profile: 'standard' });
    insertRun.run(id, baselineId, scope, `fixture-history-hash-${index + 1}`, at, at, at);
    insertRunProject.run(id, `fixture-history-digest-${index + 1}`, at);
  }
  const portfolioProjects = ['apollo-api', 'Orbit', 'sivants-api', 'HereForIt', 'DanceOS'];
  // The initial deterministic scan is created against the temporary `demo`
  // project. Once the reference portfolio is seeded, make the persisted run
  // scope agree with the remapped findings so opening that run exercises the
  // populated results view instead of a truthful-but-empty scope.
  database.prepare('UPDATE security_run_projects SET project_id = ? WHERE run_id = ? AND project_id = ?')
    .run('HereForIt', runId, 'demo');
  const insertPortfolioRunProject = database.prepare(`INSERT OR IGNORE INTO security_run_projects
    (run_id, project_id, status, revision, digest, result_json, coverage_json, surfaces_json, updated_at)
    VALUES (?, ?, 'completed', 1, ?, '{}', '[]', '[]', ?)`);
  for (const projectId of portfolioProjects.filter((projectId) => projectId !== 'HereForIt')) {
    insertPortfolioRunProject.run(runId, projectId, `fixture-portfolio-${projectId}`, iso());
  }
  const updateRunResult = database.prepare('UPDATE security_run_projects SET result_json = ? WHERE run_id = ? AND project_id = ?');
  for (const projectId of portfolioProjects) {
    updateRunResult.run(JSON.stringify({ findings: resultFindings.get(projectId) || [] }), runId, projectId);
  }
  database.prepare('UPDATE security_runs SET scope_json = ? WHERE id = ?')
    .run(JSON.stringify({ projectIds: portfolioProjects, depth: 'working-tree', profile: 'standard' }), runId);
  database.prepare('UPDATE security_baselines SET scope_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify({ projectIds: portfolioProjects, depth: 'working-tree', profile: 'standard' }), iso(), baselineId);
  const insertTrend = database.prepare(`INSERT OR REPLACE INTO security_trend_points
    (baseline_id, run_id, project_id, comparable, open_count, urgent_count, important_count, smaller_count, coverage_json, created_at)
    VALUES (?, ?, 'portfolio', 1, ?, ?, ?, ?, '[]', ?)`);
  const trendRows = [
    ['fixture-history-4', 7, 1, 4, 2, 19],
    ['fixture-history-3', 6, 1, 4, 1, 10],
    ['fixture-history-2', 5, 1, 3, 1, 6],
    ['fixture-history-1', 4, 1, 3, 0, 3],
    [runId, 3, 1, 2, 0, 0],
  ];
  for (const [trendRunId, open, urgent, important, smaller, daysAgo] of trendRows) {
    insertTrend.run(baselineId, trendRunId, open, urgent, important, smaller, iso(daysAgo * 24 * 60 * 60 * 1000));
  }
  referenceFixtureSeeded = true;
}

async function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  try {
    await service?.dispose();
  } catch (error) {
    console.error(`[security-sweep-harness] service dispose failed: ${error?.message || error}`);
    exitCode = 1;
  }
  try {
    database?.close();
  } catch (error) {
    console.error(`[security-sweep-harness] database close failed: ${error?.message || error}`);
    exitCode = 1;
  }
  try {
    await new Promise((resolveClose) => {
      if (!server) return resolveClose();
      server.close(() => resolveClose());
    });
  } catch (error) {
    console.error(`[security-sweep-harness] server close failed: ${error?.message || error}`);
    exitCode = 1;
  }
  try {
    await rm(tempRoot, { recursive: true, force: true });
  } catch (error) {
    console.error(`[security-sweep-harness] temporary fixture cleanup failed: ${error?.message || error}`);
    exitCode = 1;
  }
  process.exit(exitCode);
}

process.once('SIGINT', () => { void stop(0); });
process.once('SIGTERM', () => { void stop(0); });

try {
  await mkdir(join(projectRoot, 'src'), { recursive: true });
  await mkdir(join(projectRoot, 'scripts'), { recursive: true });
  await writeFile(join(projectRoot, 'scripts', 'deploy.sh'), [
    '# Synthetic fixture only; this credential is intentionally fake.',
    'DB_PASSWORD="AKIA7Q3M9Z2X6C8V4B1N"',
    '',
  ].join('\n'));
  if (fixtureSuppression) await writeFile(join(projectRoot, 'src', 'review.js'), 'export function firstReview(input) { return eval(input); }\n');
  git(['init', '-q']);
  git(['add', 'src', 'scripts']);
  execFileSync('git', ['-c', 'user.name=Security Sweep Fixture', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'Synthetic Security fixture'], { cwd: projectRoot, stdio: 'ignore' });

  database = new Database(databasePath);
  const queue = new Map();
  let nextQueueId = 1;
  const appServer = express();
  appServer.get('/favicon.ico', (_req, res) => res.status(204).end());
  const mounted = mountSecurityRoutes(appServer, {
    getDb: () => database,
    getConfig: () => ({ projects: referenceFixtureSeeded ? {
      'apollo-api': { path: projectRoot, name: 'apollo-api' },
      Orbit: { path: projectRoot, name: 'Orbit' },
      'sivants-api': { path: projectRoot, name: 'sivants-api' },
      HereForIt: { path: projectRoot, name: 'HereForIt' },
      DanceOS: { path: projectRoot, name: 'DanceOS' },
    } : { demo: { path: projectRoot, name: 'demo' } } }),
    resolveProject: () => ({ project: { path: projectRoot } }),
    requireLocalhost: (req, res, next) => {
      const address = req.socket?.remoteAddress;
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return res.status(403).json({ error: 'Loopback only.' });
      next();
    },
    account: { readiness: async () => ({ available: false, reason: 'No paid model account is connected in this fixture.' }) },
    queueFix: async (input) => {
      const id = nextQueueId++;
      queue.set(id, { id, status: 'pending_approval', ...input });
      return { success: true, id };
    },
    getQueueRow: async (id) => queue.get(Number(id)),
    findQueuedFix: async ({ findingId }) => [...queue.values()].find((row) => row.findingId === findingId) || null,
    approveQueueRow: async (id) => {
      const row = queue.get(Number(id));
      if (row) row.status = 'pending';
      return { ok: Boolean(row) };
    },
    // Mark the isolated Vault snapshot as available without supplying values.
    // This lets Sweep exercise the real masked source-preview path while
    // guaranteeing that the harness never reads an operator's Vault.
    getKnownSecrets: async () => ({ status: 'ready', entries: [] }),
    pauseProject: async () => {},
    broadcast: () => {},
    startScheduler: false,
  });
  service = mounted.getService();
  if (fixtureScanners) {
    // The authored Trends reference includes two fleet-level repeat patterns.
    // Keep them explicit in this isolated visual fixture without adding fake
    // findings to the dashboard or to the run-scoped result contract.
    const readTrends = service.trends.bind(service);
    service.trends = () => ({
      ...readTrends(),
      repeats: [
        { fleetId: 'fixture-fleet-dependency.login-token', type: 'cve', ruleId: 'dependency.login-token', projectCount: 3, projects: ['Orbit', 'apollo-api', 'sivants-api'] },
        { fleetId: 'fixture-fleet-auth.internal-admin', type: 'code', ruleId: 'auth.internal-admin', projectCount: 2, projects: ['Orbit', 'HereForIt'] },
      ],
    });
  }

  // This endpoint exists only for an explicitly opted-in, isolated fixture.
  // It simulates the external queue receipt and source update required to
  // exercise the rest of the Security lifecycle without dispatching a real
  // coding task or touching a registered project.
  if (fixtureAdvance) {
    appServer.post('/__fixture__/advance-queue', express.json({ limit: '16kb' }), async (req, res) => {
      const row = queue.get(Number(req.body?.rowId));
      const fixtureProjects = new Set(['demo', 'apollo-api', 'Orbit', 'sivants-api', 'HereForIt', 'DanceOS']);
      if (!row || !fixtureProjects.has(row.project) || !row.metadata?.security?.fixId) {
        res.status(404).json({ error: 'Fixture queue row not found.' });
        return;
      }
      await writeFile(join(projectRoot, 'scripts', 'deploy.sh'), [
        '# Synthetic fixture only; the saved credential was removed by the simulated scoped task.',
        '# The operator supplies the database credential through the deployment environment.',
        '',
      ].join('\n'));
      row.status = 'shipped';
      row.verdict = 'shipped';
      row.commit_verified_hash = 'a'.repeat(40);
      res.json({ simulated: true, provenance: 'isolated synthetic fixture; no production queue dispatch', rowId: row.id, sourceUpdated: true, verdict: row.verdict });
    });
  }

  const started = await service.start({ projects: ['demo'], profile: 'standard' });
  const result = await service.waitForRun(started.id);
  seedReferenceFixtureData(started.id);
  const plan = service.createPlan({ runId: started.id });

  appServer.use('/security-reference-assets', express.static(resolve(repoRoot, 'context', 'reference-screens', 'security')));
  appServer.use(express.static(resolve(repoRoot, 'src')));
  appServer.get('/', (_req, res) => res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orbit Security Sweep harness</title>
<link rel="stylesheet" href="/theme-tokens.css"><link rel="stylesheet" href="/modules/security-mode.css"><style>@font-face{font-family:'Material Symbols Rounded';font-style:normal;font-weight:100 700;font-display:block;src:url('/security-reference-assets/material-symbols-rounded.woff2') format('woff2')}html,body{margin:0;height:100%;background:#f0eee9;color:#2a2117;font:14px Geist,system-ui}.material-symbols-rounded{font-family:'Material Symbols Rounded';font-weight:normal;font-style:normal;line-height:1;letter-spacing:normal;text-transform:none;display:inline-block;white-space:nowrap;word-wrap:normal;direction:ltr;font-feature-settings:'liga';-webkit-font-smoothing:antialiased}#security-mode-panel{height:100vh;overflow:auto}.canvas-zone{display:none}</style></head>
<body><div class="canvas-zone"></div><main id="security-mode-panel" class="active"><div id="security-mode-shell" class="security-mode-shell"></div></main>
<script type="module">import { enterSecurityMode } from '/modules/security-mode.js'; enterSecurityMode();</script></body></html>`));
  server = await new Promise((resolveServer, reject) => {
    const listener = appServer.listen(0, '127.0.0.1', () => resolveServer(listener));
    listener.once('error', reject);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`SECURITY_HARNESS_URL=${url}`);
  console.log(`SECURITY_HARNESS_RUN=${started.id} STATUS=${result.run.status} FINDINGS=${result.findings.length} PLAN=${plan.id}`);
  if (fixtureSuppression) console.log(`SECURITY_HARNESS_SUPPRESSION_PROJECT=${projectRoot}`);
  console.log('SECURITY_HARNESS_READY=1');
} catch (error) {
  console.error(`[security-sweep-harness] ${error?.stack || error}`);
  await stop(1);
}

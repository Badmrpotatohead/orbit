import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import vm from 'node:vm';

import { resolveVersionAvailability } from '../src/version-availability.js';

const execFileAsync = promisify(execFile);
const SCRATCH_ROOT = resolve('.orbit', 'tmp');

function completionLog(...numbers) {
  return `# Completion Log — Orbit\n\n${numbers.map(number => `## PROMPT #${number} — Fixture\n**Status:** ✅ Shipped\n**Commit:** fixture\n**Files changed:** fixture.txt\n**Notes:** fixture\n`).join('\n')}`;
}

async function git(cwd, args) {
  const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return { stdout: result.stdout, stderr: result.stderr };
}

async function commit(cwd, subject) {
  await git(cwd, ['add', '--all']);
  await git(cwd, ['-c', 'core.hooksPath=.orbit-test-no-hooks', 'commit', '-m', subject]);
}

async function fixture(t) {
  await mkdir(SCRATCH_ROOT, { recursive: true });
  const root = await mkdtemp(join(SCRATCH_ROOT, 'version-availability-6761-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  await git(root, ['init', '-b', 'published/main']);
  await git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  await git(root, ['config', 'user.name', 'Orbit Test']);
  await writeFile(join(root, 'COMPLETION_LOG.md'), completionLog(6708), 'utf8');
  await writeFile(join(root, 'fixture.txt'), 'baseline\n', 'utf8');
  await commit(root, '[Orbit] Prompt #6708 — baseline');
  await git(root, ['branch', 'orbit/workspace']);
  await writeFile(join(root, 'COMPLETION_LOG.md'), completionLog(6720, 6708), 'utf8');
  await writeFile(join(root, 'fixture.txt'), 'canonical 6720\n', 'utf8');
  await commit(root, '[Orbit] Prompt #6720 — canonical update');
  return root;
}

function options(root, running) {
  return {
    logPath: join(root, 'COMPLETION_LOG.md'),
    fallbackVersion: running,
    projectConfig: {
      path: root,
      settings: { worktree: { canonicalBranch: 'published/main' } },
    },
    runGit: git,
  };
}

function dashboardViews() {
  return readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8').then(source => {
    const start = source.indexOf('const _syncStatusPresentation');
    const end = source.indexOf('function _nodeSyncStatusView', start);
    assert.ok(start >= 0 && end > start, 'shared sync/version presentation helpers must remain discoverable');
    const context = vm.createContext({});
    vm.runInContext(`${source.slice(start, end)}\nglobalThis.result = { _syncStatusPresentation, _versionAvailabilityView };`, context);
    return { source, ...context.result };
  });
}

test('a workspace branch behind configured canonical is a red divergence with canonical availability', async (t) => {
  const root = await fixture(t);
  await git(root, ['switch', 'orbit/workspace']);

  const result = await resolveVersionAvailability(options(root, '2.6708'));
  assert.equal(result.state, 'divergence');
  assert.equal(result.available, '2.6720');
  assert.equal(result.logVersion, '2.6720');
  assert.equal(result.corroboratedVersion, '2.6720');
  assert.ok(result.checkoutBehind > 0);

  const { _versionAvailabilityView } = await dashboardViews();
  const view = _versionAvailabilityView('2.6708', result.available, result);
  assert.equal(view.state, 'divergence');
  assert.equal(view.version, '2.6720');
  assert.equal(view.color, '#b91c1c');
  assert.match(view.text, /v2\.6708.*v2\.6720/);
});

test('a landed prompt missing from the canonical completion log is undetermined, then healthy evidence is green', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'fixture.txt'), 'canonical 6737\n', 'utf8');
  await commit(root, '[Orbit] Prompt #6737 — shipped repair');

  const missingEntry = await resolveVersionAvailability(options(root, '2.6720'));
  assert.equal(missingEntry.state, 'undetermined');
  assert.equal(missingEntry.reason, 'canonical_evidence_mismatch');
  assert.equal(missingEntry.logVersion, '2.6720');
  assert.equal(missingEntry.corroboratedVersion, '2.6737');
  assert.equal(missingEntry.available, '2.6737');

  await writeFile(join(root, 'COMPLETION_LOG.md'), completionLog(6737, 6720, 6708), 'utf8');
  await commit(root, 'chore: project completion projection');
  const healthy = await resolveVersionAvailability(options(root, '2.6737'));
  assert.equal(healthy.state, 'current');
  assert.equal(healthy.trustworthy, true);

  const { _versionAvailabilityView } = await dashboardViews();
  const unknownView = _versionAvailabilityView('2.6720', missingEntry.available, missingEntry);
  assert.equal(unknownView.state, 'undetermined');
  assert.equal(unknownView.version, '2.6720');
  assert.equal(unknownView.text, '');
  assert.match(unknownView.title, /Running Orbit v2\.6720/);
  const healthyView = _versionAvailabilityView('2.6737', healthy.available, healthy);
  assert.equal(healthyView.state, 'current');
  assert.equal(healthyView.version, '2.6737');
  assert.equal(healthyView.color, '#4d9b62');
});

test('canonical availability accepts direct prompt subjects from another node without a local queue row', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'COMPLETION_LOG.md'), completionLog(7419, 6720, 6708), 'utf8');
  await writeFile(join(root, 'fixture.txt'), 'canonical 7419\n', 'utf8');
  await commit(root, '#7419 — shipped from the primary node');
  await writeFile(join(root, 'fixture.txt'), 'unrelated issue reference\n', 'utf8');
  await commit(root, 'fix: retain upstream behavior from issue #9001');

  const result = await resolveVersionAvailability(options(root, '2.7419'));
  assert.equal(result.logVersion, '2.7419');
  assert.equal(result.corroboratedVersion, '2.7419');
  assert.equal(result.state, 'current');

  const workerSource = await readFile(new URL('../src/version-availability-worker.js', import.meta.url), 'utf8');
  assert.doesNotMatch(workerSource, /getDatabase|promptExists|FROM prompts/);
});

test('the sidebar displays only the version while retaining availability detection for its tooltip', async () => {
  const { source, _versionAvailabilityView } = await dashboardViews();
  const start = source.indexOf("const _verEl = document.getElementById('sidebar-version');");
  const end = source.indexOf('// (icon strip removed', start);
  const renderer = source.slice(start, end);
  assert.match(renderer, /_verEl\.textContent = _running \? `v\$\{String\(_running\)\.replace\(\/\^v\/, ''\)\}`/);
  assert.match(renderer, /if \(_badge\) _badge\.remove\(\)/);
  assert.doesNotMatch(source, /id="sidebar-version"[^>]*>v—</);
  assert.doesNotMatch(source, /VERSION CHECK UNAVAILABLE|shipped version could not be checked or trusted/i);

  const behind = _versionAvailabilityView('2.6720', '2.6737', {
    state: 'behind',
    trustworthy: true,
    available: '2.6737',
  });
  assert.equal(behind.version, '2.6737');
  assert.match(behind.text, /v2\.6720.*v2\.6737/);
  assert.match(behind.title, /restart may be needed/i);

  const unavailableCases = [
    null,
    { state: 'undetermined', trustworthy: false, reason: 'request_failed' },
    { state: 'undetermined', trustworthy: false, reason: 'request_timeout' },
    { state: 'undetermined', trustworthy: false, reason: 'canonical_unreadable' },
    { state: 'current', trustworthy: false, available: '2.6737', reason: 'untrusted_response' },
    { state: 'unexpected', trustworthy: true, available: '2.6737', reason: 'indeterminate_response' },
    { state: 'current', trustworthy: true, available: '' },
  ];
  for (const availability of unavailableCases) {
    const view = _versionAvailabilityView('2.6737', '2.6737', availability);
    assert.deepEqual(
      { state: view.state, version: view.version, text: view.text, title: view.title },
      {
        state: 'undetermined',
        version: '2.6737',
        text: '',
        title: 'Running Orbit v2.6737. Shipped-version status is unavailable.',
      },
    );
  }
});

test('the version endpoint stays cache-only and failed polling explicitly becomes undetermined', async () => {
  const [server, dashboard] = await Promise.all([
    readFile(new URL('../src/server.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
  ]);
  const routeStart = server.indexOf("app.get('/version'");
  const routeEnd = server.indexOf('// Gemini Quota Events', routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.match(route, /getCachedVersionAvailability\(/);
  assert.match(route, /availability: \{ \.\.\.effectiveAvailability/);
  assert.match(route, /available: effectiveAvailability\.available \|\| null/);
  assert.doesNotMatch(route, /readFileSync|statSync|spawn|execFile|execSync|getDb/);

  const fetchStart = dashboard.indexOf('async function fetchAll()');
  const fetchEnd = dashboard.indexOf('async function fetchProjectData(', fetchStart);
  const fetchAll = dashboard.slice(fetchStart, fetchEnd);
  assert.match(fetchAll, /reason: 'request_failed'/);
  assert.match(fetchAll, /state\.versionAvailability = \{ state: 'undetermined'/);
});

test('canonical read failure never falls back to the working-tree log', async () => {
  let workingTreeRead = false;
  const result = await resolveVersionAvailability({
    logPath: resolve('COMPLETION_LOG.md'),
    fallbackVersion: '2.6737',
    projectConfig: {
      path: resolve('.'),
      settings: { worktree: { canonicalBranch: 'published/main' } },
    },
    runGit: async () => { throw new Error('canonical ref unavailable'); },
    parseFileEntries: async () => {
      workingTreeRead = true;
      return [{ number: '9999' }];
    },
  });
  assert.equal(result.state, 'undetermined');
  assert.equal(result.reason, 'canonical_unreadable');
  assert.equal(workingTreeRead, false);
});

test('projects without canonicalBranch keep working-tree completion-log resolution', async () => {
  const result = await resolveVersionAvailability({
    logPath: resolve('COMPLETION_LOG.md'),
    fallbackVersion: '2.10',
    projectConfig: {},
    parseFileEntries: async () => [{ number: '12' }],
  });
  assert.equal(result.state, 'behind');
  assert.equal(result.available, '2.12');
  assert.equal(result.reason, 'working_tree_legacy');
});

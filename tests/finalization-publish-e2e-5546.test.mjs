import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'tests', 'fixtures');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function git(cwd, ...args) {
  return (await execFileAsync('git', args, { cwd, windowsHide: true })).stdout.trim();
}

async function request(baseUrl, route, { method = 'GET', body, token } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-orbit-smoke-token': token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  assert.equal(response.ok, true, `${method} ${route} failed: ${response.status} ${text}`);
  return payload;
}

test('real queued agent commit publishes and records its decision', { timeout: 180_000 }, async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-publish-5546-'));
  const configDir = path.join(state, 'state');
  const project = path.join(configDir, 'project');
  const origin = path.join(configDir, 'origin.git');
  const token = 'publish-5546-token';
  const runId = `publish-5546-${process.pid}`;
  const localElectron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  let child;
  let output = '';

  try {
    await mkdir(project, { recursive: true });
    await writeFile(path.join(configDir, 'node_id'), '55460000-0000-4000-8000-000000000001');
    await git(configDir, 'init', '--bare', origin);
    await git(project, 'init');
    await git(project, 'config', 'user.email', 'publish-5546@example.invalid');
    await git(project, 'config', 'user.name', 'Orbit Publish Probe');
    await writeFile(path.join(project, 'README.md'), 'publish probe\n');
    await writeFile(path.join(project, 'COMPLETION_LOG.md'), '# Completion Log — Publish Probe\n');
    await writeFile(path.join(project, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Publish Probe\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-m', 'fixture baseline');
    await git(project, 'remote', 'add', 'origin', origin);
    await git(project, 'push', '-u', 'origin', 'HEAD');

    const stubPath = path.join(configDir, 'agent.mjs');
    await copyFile(path.join(fixtureDir, 'release-gate-stub-agent.mjs'), stubPath);
    const configPath = path.join(configDir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      settings: {
        claudePath: localElectron,
        usePTYAgents: false,
        parallelMode: 'shared',
        maxParallelSessions: 1,
        maxGlobalParallelSessions: 1,
        codeImpactCheckEnabled: false,
        smokeRunner: { enabled: true, command: localElectron, args: [stubPath] },
      },
      modelTiers: { low: { model: 'claude-haiku-4-5', provider: 'anthropic', authMode: 'subscription' } },
      projects: {
        gate_push: {
          path: project,
          completion_log: 'COMPLETION_LOG.md',
          autoExecute: true,
          gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
          settings: { worktree: { isolation: 'disabled', dependencyMode: 'none' } },
        },
      },
    }, null, 2));

    child = spawn(localElectron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
      cwd: root,
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_CONFIG_DIR: configDir,
        ORBIT_RELEASE_GATE_CONFIG: configPath,
        ORBIT_RELEASE_GATE_PORT: '0',
        ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
        ORBIT_RELEASE_GATE_RUN_ID: runId,
        ORBIT_SMOKE_AUTO_APPROVE: '1',
        ORBIT_SMOKE_RUN_ID: runId,
        ORBIT_SMOKE_TOKEN: token,
        ORBIT_SMOKE_STARTED_AT_MS: String(Date.now() - 1000),
        ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });

    const readyDeadline = Date.now() + 45_000;
    while (!output.includes('RELEASE_GATE_READY') && Date.now() < readyDeadline) {
      if (child.exitCode != null) assert.fail(`server exited ${child.exitCode}:\n${output}`);
      await sleep(100);
    }
    const port = output.match(/RELEASE_GATE_READY (\d+)/)?.[1];
    assert.ok(port, `server did not start:\n${output}`);
    const baseUrl = `http://127.0.0.1:${port}`;

    const queuedAtMs = Date.now();
    const queued = await request(baseUrl, '/prompt/gate_push', {
      method: 'POST',
      token,
      body: {
        content: '[Orbit] Prompt #1 — Publish agent commit\ncomplexity: low\nSTUB_VARIANT: disagree-status\nSTUB_FILE: runs/publish-5546.txt\n',
        complexity: 'low',
        model: 'claude-haiku-4-5',
        source: 'release-gate',
        metadata: { smokeTest: true, smokeRunId: runId, smokeQueuedAtMs: queuedAtMs },
      },
    });
    const rowId = queued.id;
    assert.ok(rowId);
    const approval = await request(baseUrl, '/api/smoke/auto-approve', { method: 'POST', token, body: { ids: [rowId] } });
    assert.deepEqual(approval.rejected || [], []);

    let row;
    let pushResult = null;
    let publishLine = null;
    const terminalDeadline = Date.now() + 120_000;
    while (Date.now() < terminalDeadline) {
      let payload;
      try {
        payload = await request(baseUrl, `/api/queue/item/${rowId}`);
      } catch (error) {
        assert.fail(`server became unavailable (${error.message}):\n${output}`);
      }
      row = payload.item || payload.prompt || payload.row || payload.data || payload;
      pushResult = typeof row.push_result === 'string' ? JSON.parse(row.push_result) : row.push_result;
      const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
      publishLine = orbitLog.split(/\r?\n/).find(line => line.includes(`[publish] gate_push q${rowId}:`)) || null;
      if (
        ['finalizing', 'completed', 'partial'].includes(String(row.status))
        && pushResult?.reason
        && publishLine
        && row.owner_pid == null
        && row.owner_session_id == null
      ) break;
      await sleep(100);
    }
    assert.ok(['finalizing', 'completed', 'partial'].includes(row?.status), JSON.stringify(row));
    assert.equal(row.owner_pid, null);
    assert.equal(row.owner_session_id, null);
    assert.ok(pushResult && typeof pushResult === 'object', JSON.stringify(row));
    assert.equal(pushResult.attempted, true);
    assert.equal(pushResult.exitCode, 0);
    assert.ok(pushResult.reason);

    let ahead = null;
    const pushDrainDeadline = Date.now() + 20_000;
    while (Date.now() < pushDrainDeadline) {
      await git(project, 'fetch', 'origin');
      ahead = await git(project, 'rev-list', '--count', 'origin/master..master');
      if (ahead === '0') break;
      await sleep(100);
    }
    assert.equal(ahead, '0');

    assert.ok(publishLine);
    const cleanPublishLine = publishLine.slice(publishLine.indexOf('[publish]'));
    const commitRowsWithNullPush = row.reported_commit_hash && !row.push_result ? 1 : 0;
    assert.equal(commitRowsWithNullPush, 0);

    const printablePushResult = { ...pushResult };
    delete printablePushResult.startedAt;
    delete printablePushResult.finishedAt;
    console.log(`ACTUAL_PUBLISH_LOG ${cleanPublishLine}`);
    console.log(`ACTUAL_PUSH_RESULT ${JSON.stringify(printablePushResult)}`);
    console.log(`ACTUAL_AHEAD_COUNT ${ahead}`);
    console.log(`ACTUAL_NULL_COMMIT_PUSH_RESULTS ${commitRowsWithNullPush}`);
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    await rm(state, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// #5570: the release gate includes the real git-transaction matrix (true
// fast-forward, exact single-commit cherry-pick, conflict + clean abort).
import './worktree-run-integration-phase2.test.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'tests', 'fixtures');
const terminal = new Set(['completed', 'partial', 'failed', 'evidence_incomplete', 'launch_failed', 'failed_setup']);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const releaseGateEnv = () => {
  const env = { ...process.env, MEMTRACE_PRECOMMIT: 'off' };
  delete env.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return env;
};
const run = (command, args, cwd) => execFileAsync(command, args, {
  cwd, env: releaseGateEnv(), windowsHide: true, maxBuffer: 8 * 1024 * 1024,
});

async function git(cwd, ...args) {
  return (await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd)).stdout.trim();
}

async function gitWithEnv(cwd, extraEnv, ...args) {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...releaseGateEnv(), ...extraEnv },
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

async function createHiddenRetryCommit(repo, sessionDir, number, file) {
  const parent = await git(repo.work, 'rev-parse', 'HEAD');
  const contentPath = path.join(sessionDir, `${number}.hidden-content`);
  const indexPath = path.join(sessionDir, `${number}.hidden-index`);
  await writeFile(contentPath, `release-gate ${number} attempt 2\n`);
  try {
    await gitWithEnv(repo.work, { GIT_INDEX_FILE: indexPath }, 'read-tree', parent);
    const blob = await git(repo.work, 'hash-object', '-w', contentPath);
    await gitWithEnv(repo.work, { GIT_INDEX_FILE: indexPath }, 'update-index', '--add', '--cacheinfo', `100644,${blob},${file}`);
    const tree = await gitWithEnv(repo.work, { GIT_INDEX_FILE: indexPath }, 'write-tree');
    const nextCommit = await git(repo.work, 'commit-tree', tree, '-p', parent, '-m', `[Fixture] Prompt #${number} implementation`);
    return { parent, nextCommit };
  } finally {
    await rm(indexPath, { force: true });
    await rm(contentPath, { force: true });
  }
}

async function readRetryAudit(configDir, queueRowId) {
  const databasePath = path.join(configDir, 'queue.db');
  const script = `
    const { DatabaseSync } = await import('./tests/helpers/sqlite.mjs');
    const db = new DatabaseSync(${JSON.stringify(databasePath)}, { readOnly: true });
    const row = db.prepare('SELECT model, verdict_write_seq, retries, launch_attempt_id, started_at FROM prompts WHERE id = ?').get(${Number(queueRowId)});
    const history = db.prepare('SELECT event_type, new_verdict, message, transition_key, write_seq FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id').all(${Number(queueRowId)});
    db.close();
    process.stdout.write(JSON.stringify({ row, history }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: root,
    windowsHide: true,
    env: releaseGateEnv(),
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim());
}

async function makeRepo(base, name, pushMode) {
  const work = path.join(base, name);
  const origin = path.join(base, `${name}-origin.git`);
  await mkdir(work, { recursive: true });
  await git(base, 'init', '--bare', origin);
  await git(work, 'init');
  await git(work, 'config', 'user.email', 'release-gate@example.invalid');
  await git(work, 'config', 'user.name', 'Orbit Release Gate');
  await writeFile(path.join(work, 'README.md'), `${name}\n`);
  await writeFile(path.join(work, 'COMPLETION_LOG.md'), '# Completion Log — Release Gate\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Release Gate\n');
  await git(work, 'add', '.');
  await git(work, 'commit', '-m', 'fixture baseline');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-u', 'origin', 'HEAD');
  return { work, origin, pushMode };
}

async function request(baseUrl, route, { method = 'GET', body, token, allowFailure = false } = {}) {
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { Accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-orbit-smoke-token': token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      break;
    } catch (error) {
      if (method !== 'GET' || attempt >= 4) throw error;
      await sleep(200);
    }
  }
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  if (allowFailure) {
    return { ...payload, responseOk: response.ok, responseStatus: response.status };
  }
  assert.equal(response.ok, true, `${method} ${route} failed: ${response.status} ${text}`);
  return payload;
}

async function requestSmokeRetry(baseUrl, id, token, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let result = null;
  let activeFinalizerRefusals = 0;
  while (Date.now() < deadline) {
    try {
      result = await request(baseUrl, `/api/smoke/retry/${id}`, {
        method: 'POST',
        token,
        body: {},
        allowFailure: true,
      });
    } catch {
      await sleep(200);
      continue;
    }
    if (result.responseOk) return { ...result, activeFinalizerRefusals };
    assert.equal(result.responseStatus, 409, JSON.stringify(result));
    if (result.error === 'row was not approved by this smoke runtime') {
      return { ...result, responseOk: true, responseRecovered: true, activeFinalizerRefusals };
    }
    assert.ok(
      ['previous attempt finalization is still active', 'previous attempt terminal state is still settling'].includes(result.error),
      JSON.stringify(result),
    );
    if (result.error === 'previous attempt finalization is still active') activeFinalizerRefusals += 1;
    await sleep(100);
  }
  assert.fail(`smoke retry q${id} did not become available: ${JSON.stringify(result)}`);
}

async function waitRow(baseUrl, id, logs, wanted = terminal, timeoutMs = 120_000, token = null, recoverDead = false) {
  const deadline = Date.now() + timeoutMs;
  let row;
  let finalizingPolls = 0;
  while (Date.now() < deadline) {
    row = await request(baseUrl, `/api/queue/item/${id}`);
    row = row.item || row.prompt || row.row || row.data || row;
    if (wanted.has(String(row.status))) return row;
    if (token && String(row.status) === 'finalizing' && finalizingPolls++ % 10 === 0) {
      await request(baseUrl, '/api/smoke/reconcile-verdict', {
        method: 'POST',
        token,
        body: { project: row.project },
      });
    }
    if (token && recoverDead && ['running', 'finalizing'].includes(String(row.status)) && finalizingPolls++ % 10 === 0) {
      await request(baseUrl, '/api/smoke/recover-dead-process', {
        method: 'POST',
        token,
        body: { queueRowId: id },
      });
    }
    await sleep(100);
  }
  row = await request(baseUrl, `/api/queue/item/${id}`)
    .then(payload => payload.item || payload.prompt || payload.row || payload.data || payload)
    .catch(() => row);
  if (wanted.has(String(row?.status))) return row;
  assert.fail(`q${id} timed out at ${row?.status}: ${JSON.stringify(row)}; server log:\n${logs().slice(-6000)}`);
}

function evidence(row) {
  try { return JSON.parse(row.verdict_evidence || '{}'); } catch { return {}; }
}

async function queue(baseUrl, token, runId, project, number, variant, file, extraPrompt = '') {
  const queuedAt = Date.now();
  const result = await request(baseUrl, `/prompt/${project}`, {
    method: 'POST',
    token,
    body: {
      content: `[Orbit] Prompt #${number} — Release gate ${variant}\ncomplexity: low\nSTUB_VARIANT: ${variant}\nSTUB_FILE: ${file}\n${extraPrompt}`,
      complexity: 'low',
      model: 'claude-sonnet-4-6',
      source: 'release-gate',
      metadata: { smokeTest: true, smokeRunId: runId, smokeQueuedAtMs: queuedAt },
      ...(variant === 'retry-kill'
        ? { expectedOutcome: 'commit', outcomePaths: [file] }
        : {}),
    },
  });
  const id = result.id || result.queueId || result.promptId;
  assert.ok(id, `queue response missing id: ${JSON.stringify(result)}`);
  await request(baseUrl, '/api/smoke/auto-approve', { method: 'POST', token, body: { ids: [id] } });
  return id;
}

async function waitForFile(filePath, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const content = await readFile(filePath, 'utf8').catch(() => null);
    if (content != null) return content;
    await sleep(50);
  }
  assert.fail(`timed out waiting for fixture file ${filePath}`);
}

function assertNoManual(row) {
  assert.doesNotMatch(JSON.stringify(row), /"(?:source|verdict_source)"\s*:\s*"manual"/i);
}

async function assertShipped(row, repo, { remote = false } = {}) {
  const ev = evidence(row);
  assert.equal(row.status, 'completed', JSON.stringify(row));
  assert.equal(row.report_status, 'Shipped');
  assert.equal(ev.source, 'git_commit');
  assert.ok(row.reported_commit_hash && row.reported_commit_hash !== 'none');
  assert.equal(row.commit_verified_hash, row.reported_commit_hash, JSON.stringify(row));
  assert.equal(row.error, null);
  assertNoManual(row);
  await git(repo.work, 'cat-file', '-e', `${row.reported_commit_hash}^{commit}`);
  if (remote) {
    const branch = await git(repo.work, 'rev-parse', '--abbrev-ref', 'HEAD');
    await git(repo.work, 'merge-base', '--is-ancestor', row.reported_commit_hash, `origin/${branch}`);
  }
}

async function assertConcurrentCompletion(row, repo) {
  assert.equal(row.status, 'completed', JSON.stringify(row));
  assertNoManual(row);
  const implementation = await git(repo.work, 'log', '-n', '1', '--format=%H', '--grep', `#${row.prompt_number}`);
  assert.ok(implementation, `concurrent fixture did not preserve its implementation commit: ${JSON.stringify(row)}`);
  await git(repo.work, 'cat-file', '-e', `${implementation}^{commit}`);
}

async function runVerdictMatrix(repetition, { usePTYAgents = false, ptyOnly = false } = {}) {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-release-gate-'));
  const configDir = path.join(state, 'orbit-state');
  await mkdir(configDir, { recursive: true });
  await writeFile(path.join(configDir, 'node_id'), '58210000-0000-4000-8000-000000000001');
  const commitRepo = await makeRepo(state, 'commit-project', false);
  const pushRepo = await makeRepo(state, 'push-project', true);
  const concurrentRepos = await Promise.all([
    makeRepo(state, 'concurrent-a-project', false),
    makeRepo(state, 'concurrent-b-project', false),
    makeRepo(state, 'concurrent-fail-project', false),
  ]);
  const stubPath = path.join(configDir, 'release-gate-stub-agent.mjs');
  await copyFile(path.join(fixtureDir, 'release-gate-stub-agent.mjs'), stubPath);
  const localElectron = require('electron');
  const token = 'release-gate-token';
  const runId = `release-gate-${process.pid}-${ptyOnly ? 'pty' : 'headless'}-${repetition}`;
  const startedAt = Date.now() - 1000;
  const configPath = path.join(configDir, 'config.json');
  const config = {
    usePTYAgents,
    settings: {
      claudePath: localElectron,
      usePTYAgents,
      parallelMode: 'shared',
      maxParallelSessions: 6,
      maxGlobalParallelSessions: 8,
      codeImpactCheckEnabled: false,
      smokeRunner: { enabled: true, command: localElectron, args: [stubPath] },
    },
    modelTiers: { low: { model: 'claude-haiku-4-5', provider: 'anthropic', authMode: 'subscription' } },
    projects: {
      gate_commit: { path: commitRepo.work, completion_log: 'COMPLETION_LOG.md', autoExecute: true, gitPublish: { mode: 'commit-only' } },
      gate_push: { path: pushRepo.work, completion_log: 'COMPLETION_LOG.md', autoExecute: true, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
      gate_concurrent_a: { path: concurrentRepos[0].work, completion_log: 'COMPLETION_LOG.md', autoExecute: true, gitPublish: { mode: 'commit-only' } },
      gate_concurrent_b: { path: concurrentRepos[1].work, completion_log: 'COMPLETION_LOG.md', autoExecute: true, gitPublish: { mode: 'commit-only' } },
      gate_concurrent_fail: { path: concurrentRepos[2].work, completion_log: 'COMPLETION_LOG.md', autoExecute: true, gitPublish: { mode: 'commit-only' } },
    },
  };
  await writeFile(configPath, JSON.stringify(config, null, 2));
  const child = spawn(localElectron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
    cwd: root,
    windowsHide: true,
    env: {
      ...releaseGateEnv(),
      ELECTRON_RUN_AS_NODE: '1',
      ORBIT_CONFIG_DIR: configDir,
      ORBIT_RELEASE_GATE_CONFIG: configPath,
      ORBIT_RELEASE_GATE_PORT: '0',
      ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
      ORBIT_SMOKE_AUTO_APPROVE: '1',
      ORBIT_SMOKE_RUN_ID: runId,
      ORBIT_SMOKE_TOKEN: token,
      ORBIT_SMOKE_STARTED_AT_MS: String(startedAt),
      ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
      ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const logs = () => output;
  let baseUrl;

  try {
    const readyDeadline = Date.now() + 45_000;
    while (!output.includes('RELEASE_GATE_READY') && Date.now() < readyDeadline) {
      if (child.exitCode != null) assert.fail(`test server exited ${child.exitCode}:\n${output}`);
      await sleep(100);
    }
    const ready = output.match(/RELEASE_GATE_READY (\d+)/);
    assert.ok(ready, `server did not start:\n${output}`);
    baseUrl = `http://127.0.0.1:${ready[1]}`;
    const runtime = await request(baseUrl, '/api/smoke/runtime-paths', { token });
    assert.equal(path.resolve(runtime.orbitConfigDir), path.resolve(configDir));
    assert.equal(path.resolve(runtime.paths.queueDb).startsWith(path.resolve(configDir)), true);
    assert.equal(path.resolve(await realpath(runtime.runner.command)), path.resolve(await realpath(localElectron)));
    assert.equal(path.resolve(await realpath(runtime.runner.args[0])), path.resolve(await realpath(stubPath)));
    const numbers = {
      gate_commit: 0,
      gate_push: 0,
      gate_concurrent_a: 0,
      gate_concurrent_b: 0,
      gate_concurrent_fail: 0,
    };
    const nextNumber = project => (numbers[project] += 1);
    const scenarioStart = Number(process.env.ORBIT_RELEASE_GATE_SCENARIO_START || 0);
    const scenarioLimit = Number(process.env.ORBIT_RELEASE_GATE_SCENARIO_LIMIT || 9);
    const extendedStressEnabled = process.env.ORBIT_RELEASE_GATE_EXTENDED === '1';
    if (ptyOnly) {
      const ptyVariants = [
        'pty-midstream-report',
        'pty-report-then-nonzero',
        'pty-no-commit-report-shipped',
      ];
      let observedDiagLines = 0;
      for (const variant of ptyVariants) {
        const number = nextNumber('gate_commit');
        const expectedSummary = `PTY résumé α — ${variant}`;
        const id = await queue(baseUrl, token, runId, 'gate_commit', number, variant, `runs/${repetition}-${variant}-${number}.txt`);
        const row = await waitRow(baseUrl, id, logs, terminal, 180_000, token);
        const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8');
        const diagLines = orbitLog.split(/\r?\n/).filter(line => line.includes('[pty-diag]'));
        const newDiag = diagLines.slice(observedDiagLines);
        observedDiagLines = diagLines.length;
        const decisionLine = newDiag.findLast(line => /decision=(?:pty|headless)/.test(line)) || '';
        assert.match(decisionLine, /\[pty-diag\].*decision=pty/, `${variant} did not execute the PTY path:\n${newDiag.join('\n')}`);
        assert.doesNotMatch(decisionLine, /decision=headless/);
        console.log(decisionLine);
        assert.equal(row.report_summary, expectedSummary);
        assertNoManual(row);

        if (variant === 'pty-no-commit-report-shipped') {
          assert.notEqual(row.status, 'completed', JSON.stringify(row));
          assert.ok(['partial', 'failed', 'evidence_incomplete'].includes(row.status), JSON.stringify(row));
          continue;
        }
        await assertShipped(row, commitRepo);
      }
    } else {
      const scenarios = [
        ['gate_commit', 'log-in-archive', false],
        ['gate_push', 'disagree-status', true],
        ['gate_commit', 'chore-top', false],
        ['gate_commit', 'retry-kill', false],
        ['gate_commit', 'slow-exit', false],
        ['gate_commit', 'late-commit', false],
      ];
      const runScenario = async ([project, variant, remote]) => {
        const number = nextNumber(project);
        const repo = project === 'gate_push' ? pushRepo : commitRepo;
        const retryBarrier = path.join(repo.work, '.orbit', 'stub-sessions', `${number}.attempt-2-release`);
        const extraPrompt = variant === 'retry-kill'
          ? `STUB_RETRY_BARRIER_FILE: ${retryBarrier}\n`
          : '';
        const id = await queue(
          baseUrl,
          token,
          runId,
          project,
          number,
          variant,
          `runs/${repetition}-${variant}-${number}.txt`,
          extraPrompt,
        );
        let row = await waitRow(
          baseUrl,
          id,
          logs,
          variant === 'retry-kill' ? new Set([...terminal, 'finalizing']) : new Set(['completed']),
          variant === 'retry-kill' ? 120_000 : 300_000,
          token,
          variant === 'retry-kill',
        );
        if (variant === 'retry-kill') {
          assert.ok(
            ['failed', 'evidence_incomplete', 'finalizing'].includes(row.status),
            `killed first attempt must reach a retryable non-success terminal: ${JSON.stringify(row)}`,
          );
          const retryBaseline = {
            model: row.model,
          };
          const firstAttemptId = String(row.launch_attempt_id || '').trim();
          assert.ok(firstAttemptId, JSON.stringify(row));
          const sessionDir = path.join(repo.work, '.orbit', 'stub-sessions');
          const retryReadyDeadline = Date.now() + 120_000;
          let retryState = null;
          while (Date.now() < retryReadyDeadline) {
            retryState = await request(baseUrl, `/api/smoke/retry-state/${id}`, { token });
            if (retryState.retryReady) break;
            await sleep(100);
          }
          assert.equal(retryState?.retryReady, true, JSON.stringify(retryState));
          let stableHead = null;
          let stableHeadPolls = 0;
          let lastRelevantDirty = '';
          while (Date.now() < retryReadyDeadline && stableHeadPolls < 2) {
            const dirty = (await git(repo.work, 'status', '--porcelain'))
              .split(/\r?\n/)
              .filter(line => {
                const statusLine = String(line || '');
                const repoPath = (statusLine.match(/^(?:[ MADRCU?!]{2}\s+|[MADRCU?!]\s+)(.+)$/)?.[1] || statusLine)
                  .trim()
                  .replace(/^"|"$/g, '')
                  .replace(/\\/g, '/');
                return repoPath
                  && !/^\.orbit(?:\/|$)/i.test(repoPath)
                  && !/(?:^|\/)COMPLETION_LOG(?:\.archive)?\.md$/i.test(repoPath);
              })
              .join('\n');
            lastRelevantDirty = dirty;
            const head = await git(repo.work, 'rev-parse', 'HEAD');
            if (!dirty && head === stableHead) stableHeadPolls += 1;
            else stableHeadPolls = 0;
            stableHead = head;
            await sleep(250);
          }
          assert.equal(stableHeadPolls, 2, `first-attempt completion maintenance did not quiesce; relevant dirty=${lastRelevantDirty || 'none'}`);
          const hidden = await createHiddenRetryCommit(
            repo,
            sessionDir,
            number,
            `runs/${repetition}-${variant}-${number}.txt`,
          );
          await writeFile(path.join(sessionDir, `${number}.hidden-commit.json`), JSON.stringify(hidden));
          await assert.rejects(git(repo.work, 'merge-base', '--is-ancestor', hidden.nextCommit, 'HEAD'));
          const injected = await request(baseUrl, `/api/smoke/completion-evidence/${id}`, {
            method: 'POST',
            token,
            body: {
              launchAttemptId: firstAttemptId,
              status: 'completed',
              commitHash: hidden.nextCommit,
              summary: 'Synthetic stale first-attempt completion evidence.',
              finalState: 'SHIPPED',
            },
          });
          assert.equal(injected.ok, true, JSON.stringify(injected));
          const retryAccepted = await requestSmokeRetry(baseUrl, id, token);
          assert.equal(retryAccepted.responseOk, true, JSON.stringify(retryAccepted));
          const resetGap = await request(baseUrl, `/api/smoke/completion-authority/${id}`, { token });
          assert.equal(resetGap.decision.authoritative, false, JSON.stringify(resetGap));
          assert.equal(resetGap.decision.reason, 'conflicting-exact-run-evidence', JSON.stringify(resetGap));
          const retryAgain = await request(baseUrl, `/api/smoke/retry/${id}`, {
            method: 'POST',
            token,
            body: {},
            allowFailure: true,
          });
          assert.equal(retryAgain.responseStatus, 409, JSON.stringify(retryAgain));
          assert.equal(retryAgain.error, 'row was not approved by this smoke runtime');
          const readyPath = path.join(sessionDir, `${number}.attempt-2-ready`);
          await waitForFile(readyPath);
          const claimedAttempt = await request(baseUrl, `/api/smoke/completion-authority/${id}`, { token });
          assert.equal(claimedAttempt.decision.authoritative, false, JSON.stringify(claimedAttempt));
          assert.equal(claimedAttempt.decision.reason, 'attempt-attribution-mismatch', JSON.stringify(claimedAttempt));
          assert.notEqual(claimedAttempt.row.launch_attempt_id, firstAttemptId);
          await writeFile(retryBarrier, 'release\n');
          // The real process-exit finalizer owns this transition. Repeatedly
          // forcing the separate completion-log reconciler while Git/publish
          // evidence is still being gathered only saturates the fixture repo.
          row = await waitRow(baseUrl, id, logs, new Set(['completed']), 300_000);
          assert.equal(row.status, 'completed', JSON.stringify(row));
          assert.equal(await git(repo.work, 'merge-base', '--is-ancestor', hidden.nextCommit, 'HEAD'), '');
          const attemptFiles = (await readdir(sessionDir))
            .filter(name => name.startsWith(`${number}-attempt-`) && name.endsWith('.jsonl'))
            .sort();
          assert.deepEqual(attemptFiles, [`${number}-attempt-1.jsonl`, `${number}-attempt-2.jsonl`]);
          const anchors = await Promise.all(attemptFiles.map(name => readFile(path.join(sessionDir, name), 'utf8')));
          assert.equal(anchors.length, 2);
          let audit = null;
          const auditDeadline = Date.now() + 120_000;
          while (Date.now() < auditDeadline) {
            audit = await readRetryAudit(configDir, id);
            const clearIndex = audit.history.findIndex(entry =>
              entry.new_verdict == null
              && String(entry.message || '').startsWith('Verdict cleared for explicit requeue/retry:'));
            if (clearIndex >= 0 && audit.history.slice(clearIndex + 1)
              .some(entry => entry.event_type === 'terminal_verdict')) break;
            await sleep(100);
          }
          const clears = audit.history.filter(entry =>
            entry.new_verdict == null
            && String(entry.message || '').startsWith('Verdict cleared for explicit requeue/retry:'));
          assert.equal(clears.length, 1, JSON.stringify(audit.history));
          const clearIndex = audit.history.indexOf(clears[0]);
          const preClearWriteSeq = Math.max(
            0,
            ...audit.history.slice(0, clearIndex).map(entry => Number(entry.write_seq || 0)),
          );
          assert.equal(Number(clears[0].write_seq), preClearWriteSeq + 1, JSON.stringify(audit.history));
          assert.equal(audit.row.model, retryBaseline.model);
          const postClearTerminal = audit.history.slice(clearIndex + 1)
            .filter(entry => entry.event_type === 'terminal_verdict');
          assert.equal(postClearTerminal.length, 1, JSON.stringify(audit.history));
          assert.equal(audit.row.retries, 1);
          assert.ok(audit.row.launch_attempt_id);
          assert.ok(audit.row.started_at);
          const completionEvidence = await request(baseUrl, `/api/smoke/completion-authority/${id}`, { token });
          assert.equal(completionEvidence.records.length, 3, JSON.stringify(completionEvidence));
          assert.deepEqual(
            completionEvidence.records.map(record => record.launch_attempt_id).sort(),
            [firstAttemptId, firstAttemptId, String(audit.row.launch_attempt_id)].sort(),
          );
          assert.deepEqual(
            completionEvidence.records.map(record => record.status).sort(),
            ['completed', 'completed', 'failed'],
          );
        }
        if (variant !== 'retry-kill') await assertShipped(row, repo, { remote });
      };
      const selectedScenarios = scenarios.slice(scenarioStart, scenarioLimit);
      const isolatedVariants = new Set(['retry-kill', 'late-commit']);
      const ordinaryScenarios = selectedScenarios.filter(([, variant]) => !isolatedVariants.has(variant));
      // These scenarios share one fixture repository. Running all of them at
      // once saturates Git and turns bounded 5–10s production probes into
      // fixture timeouts before the deliberate concurrency case below runs.
      for (const ordinaryScenario of ordinaryScenarios) await runScenario(ordinaryScenario);
      for (const isolatedVariant of isolatedVariants) {
        const isolatedScenario = selectedScenarios.find(([, variant]) => variant === isolatedVariant);
        if (isolatedScenario) await runScenario(isolatedScenario);
      }
      if (scenarioLimit >= scenarios.length && extendedStressEnabled) {

      const preExistingNumber = nextNumber('gate_commit');
      const preFile = `runs/${repetition}-pre-existing.txt`;
      await mkdir(path.dirname(path.join(commitRepo.work, preFile)), { recursive: true });
      await writeFile(path.join(commitRepo.work, preFile), 'already done\n');
      await git(commitRepo.work, 'add', '--', preFile);
      await git(commitRepo.work, 'commit', '-m', `[Fixture] Prompt #${preExistingNumber} already done`);
      const partialNumber = nextNumber('gate_push');
      const goodOrigin = (await git(pushRepo.work, 'remote', 'get-url', 'origin')).trim();
      await git(pushRepo.work, 'remote', 'set-url', 'origin', path.join(state, 'disabled-origin.git'));
      const preId = await queue(baseUrl, token, runId, 'gate_commit', preExistingNumber, 'pre-existing', preFile);
      const pre = await waitRow(baseUrl, preId, logs, terminal, 120_000, token);
      assert.notEqual(pre.status, 'failed', `pre-existing work was falsely failed: ${JSON.stringify(pre)}`);
      assertNoManual(pre);
      const partialId = await queue(baseUrl, token, runId, 'gate_push', partialNumber, 'plain', `runs/${repetition}-push-recovery.txt`);
      let partial = await waitRow(baseUrl, partialId, logs, new Set(['partial']), 180_000, token);
      assert.match(String(partial.terminal_reason || ''), /REMOTE_STATUS_UNKNOWN/);
      assertNoManual(partial);
      await git(pushRepo.work, 'remote', 'set-url', 'origin', goodOrigin);
      await git(pushRepo.work, 'push', 'origin', 'HEAD');
      await request(baseUrl, '/api/smoke/reconcile-push', { method: 'POST', token, body: { project: 'gate_push' } });
      partial = await waitRow(baseUrl, partialId, logs, new Set(['completed']), 15_000, token);
      assert.equal(partial.status, 'completed');
      assertNoManual(partial);

      // Run the explicit overlap proof last. Its background completion-log
      // projections cannot perturb a subsequent verdict scenario.
      const concurrentDefinitions = [
        ['gate_concurrent_a', concurrentRepos[0], `runs/${repetition}-concurrent-a.txt`],
        ['gate_concurrent_b', concurrentRepos[1], `runs/${repetition}-concurrent-b.txt`],
      ];
      const concurrent = [];
      for (const [project, , file] of concurrentDefinitions) {
        concurrent.push(await queue(baseUrl, token, runId, project, nextNumber(project), 'plain', file));
      }
      const failId = await queue(
        baseUrl,
        token,
        runId,
        'gate_concurrent_fail',
        nextNumber('gate_concurrent_fail'),
        'no-commit',
        `runs/${repetition}-fail.txt`,
      );
      const [concurrentRows, failed] = await Promise.all([
        Promise.all(concurrent.map(id => waitRow(baseUrl, id, logs, new Set(['completed']), 180_000, token))),
        waitRow(baseUrl, failId, logs, terminal, 180_000, token),
      ]);
      for (let index = 0; index < concurrentRows.length; index += 1) {
        await assertConcurrentCompletion(concurrentRows[index], concurrentDefinitions[index][1]);
      }
      const latestConcurrentStart = concurrentRows.map(row => String(row.started_at || '')).sort().at(-1);
      const earliestConcurrentCompletion = concurrentRows.map(row => String(row.completed_at || '')).sort()[0];
      assert.ok(
        latestConcurrentStart && earliestConcurrentCompletion && latestConcurrentStart <= earliestConcurrentCompletion,
        `concurrent fixtures did not overlap: ${JSON.stringify(concurrentRows)}`,
      );
      assert.ok(['partial', 'failed', 'evidence_incomplete'].includes(failed.status));
      assert.doesNotMatch(String(failed.error || ''), /deterministic release gate/i);
      assertNoManual(failed);
      }
    }

    const liveDb = path.resolve(process.env.ORBIT_CONFIG_DIR || path.join(os.homedir(), '.orbit'), 'queue.db');
    assert.notEqual(path.resolve(configDir, 'queue.db'), liveDb);
  } catch (error) {
    const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => 'orbit.log unavailable');
    const relevantLog = orbitLog.split(/\r?\n/).filter(line => /release-gate|\[code\]|run-result|report-ingest|git-finalize|process-exit|spawned claude|completion-finalization|completion-log|completion-verdict/i.test(line)).join('\n');
    throw new Error(`${error.stack || error}\nServer exit: code=${child.exitCode} signal=${child.signalCode}\nRelease-gate server excerpt:\n${output.slice(-8000)}\nRelevant Orbit log:\n${relevantLog.slice(-16000)}`);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
    if (child.exitCode == null) child.kill('SIGKILL');
    await rm(state, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

const repetitions = Number(process.env.ORBIT_RELEASE_GATE_REPETITIONS || 1);
const ptyRepetitionEnabled = process.env.ORBIT_RELEASE_GATE_PTY === '1';

async function ptyUnavailableReason() {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await run('pwsh.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $PSNativeCommandArgumentPassing='Standard'; $v=$PSVersionTable.PSVersion; Write-Output \"$($v.Major).$($v.Minor)|$PSNativeCommandArgumentPassing\"",
    ], root);
    const [version, mode] = String(stdout || '').trim().split('|');
    const [major, minor] = version.split('.').map(Number);
    if (!(major > 7 || (major === 7 && minor >= 3)) || mode !== 'Standard') {
      return `PTY release gate requires pwsh >= 7.3 with Standard argument passing; found ${version || 'unknown'} (${mode || 'unknown'})`;
    }
    return null;
  } catch (error) {
    return `PTY release gate requires pwsh >= 7.3; probe failed: ${error?.code || error?.message || error}`;
  }
}
// Timeout ceiling: warm runs complete in ~85-145s, but the FIRST run on a cold
// machine or under heavy concurrent I/O (e.g. right after a multi-repo git push)
// can exceed 5 min purely from contention — a slow-but-correct run must not read
// as a red build. 900s is ~6x the warm median: generous enough that only a true
// hang trips it, tight enough to still surface one. (2026-07-19: a 299s ceiling
// false-failed a first-of-batch run that then passed cleanly at 84-143s.)
test('release gate drives one fresh-process real server runner through the verdict matrix', {
  timeout: 1_200_000,
}, async () => {
  // Determinism is proved by the Prompt #5813 verification invoking this exact
  // command twice from fresh processes. Optional repetitions remain available
  // for local stress runs without forcing two servers into one test process.
  for (let index = 0; index < repetitions; index += 1) {
    await runVerdictMatrix(index + 1);
  }
});

test('release gate executes completion-report finalization through the real PTY path', {
  timeout: 1_200_000,
  skip: ptyRepetitionEnabled ? false : 'set ORBIT_RELEASE_GATE_PTY=1 to enable the explicit PTY repetition',
}, async (t) => {
  const unavailable = await ptyUnavailableReason();
  if (unavailable) {
    console.log(`[pty-diag] SKIP: ${unavailable}`);
    t.skip(unavailable);
    return;
  }
  await runVerdictMatrix(1, { usePTYAgents: true, ptyOnly: true });
});

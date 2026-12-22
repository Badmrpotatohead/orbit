import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  cleanupTempDir,
  credentialPreflight,
  createSmokeSandboxDir,
  formatFullReport,
  selectSmokeRowsForAutoApproval,
  terminateLaunchedInstance,
} from '../scripts/smoke/orbit-full-smoke-test.mjs';

test('full smoke sandboxes are fresh and unique across consecutive runs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orbit-full-smoke-test-'));
  try {
    const first = await createSmokeSandboxDir({ root, now: new Date('2026-07-08T12:00:00.000Z'), random: 'aaaaaa' });
    await writeFile(path.join(first, 'state.txt'), 'carried-state', 'utf8');
    const second = await createSmokeSandboxDir({ root, now: new Date('2026-07-08T12:00:00.000Z'), random: 'bbbbbb' });

    assert.notEqual(first, second);
    assert.equal(path.basename(first).startsWith('orbit-smoke-'), true);
    assert.equal(path.basename(second).startsWith('orbit-smoke-'), true);
    assert.equal(existsSync(path.join(second, 'state.txt')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('auto approval selects only rows matching every smoke invariant', () => {
  const startedAtMs = 1000;
  const context = { autoApprove: true, sandboxOk: true, runId: 'run-a', startedAtMs };
  const rows = [
    { id: 1, metadata: { smokeTest: true, smokeRunId: 'run-a', smokeQueuedAtMs: 1001 } },
    { id: 2, metadata: { smokeTest: true, smokeRunId: 'run-a', smokeQueuedAtMs: 1001 } },
    { id: 3, metadata: { smokeTest: true, smokeRunId: 'run-b', smokeQueuedAtMs: 1001 } },
    { id: 4, metadata: { smokeTest: true, smokeRunId: 'run-a', smokeQueuedAtMs: 999 } },
    { id: 5, metadata: { smokeRunId: 'run-a', smokeQueuedAtMs: 1001 } },
  ];

  assert.deepEqual(
    selectSmokeRowsForAutoApproval(rows, context).filter((item) => item.approve).map((item) => item.row.id),
    [1, 2],
  );
  assert.equal(selectSmokeRowsForAutoApproval([rows[0]], { ...context, autoApprove: false })[0].approve, false);
  assert.equal(selectSmokeRowsForAutoApproval([rows[0]], { ...context, sandboxOk: false })[0].approve, false);
});

test('launched instance termination is verified beyond sending a kill signal', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const result = await terminateLaunchedInstance({ child }, 'http://127.0.0.1:9', { timeoutMs: 5000 });

  assert.equal(result.ok, true);
  assert.equal(result.exited, true);
  assert.equal(result.healthDown, true);
});

test('temp directory cleanup retries transient Windows-style delete failures', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'orbit-delete-retry-'));
  await writeFile(path.join(dir, 'held.txt'), 'x', 'utf8');
  let attempts = 0;
  const result = await cleanupTempDir(dir, {
    timeoutMs: 5000,
    intervalMs: 1,
    rmFn: async (target, options) => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error('busy');
        error.code = 'EBUSY';
        throw error;
      }
      await rm(target, options);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(attempts, 3);
  assert.equal(existsSync(dir), false);
});

test('credential preflight proves auth outside the sandbox and hard-stops unavailable Antigravity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orbit-cred-preflight-'));
  const home = path.join(root, 'home');
  const sandbox = path.join(root, 'sandbox');
  await mkdir(path.join(home, '.claude'), { recursive: true });
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  await mkdir(sandbox, { recursive: true });
  await writeFile(path.join(home, '.claude.json'), '{"ok":true}', 'utf8');
  await writeFile(path.join(home, '.codex', 'auth.json'), '{"access_token":"token"}', 'utf8');
  await writeFile(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"account":"ok"}', 'utf8');

  try {
    const ok = await credentialPreflight({
      homeDir: home,
      sandboxDir: sandbox,
      agyCliCandidates: ['agy'],
      commandRunner: async () => ({ ok: true, code: 0, stdout: 'agy 1.0', stderr: '' }),
    });
    assert.equal(ok.claude.ok, true);
    assert.equal(ok.codex.ok, true);
    assert.equal(ok.antigravity.ok, true);
    assert.equal(ok.claude.sandboxVaultTouched, false);

    await rm(path.join(home, '.gemini'), { recursive: true, force: true });
    await assert.rejects(
      credentialPreflight({
        homeDir: home,
        sandboxDir: sandbox,
        agyCliCandidates: ['agy'],
        commandRunner: async () => ({ ok: true, code: 0, stdout: 'agy 1.0', stderr: '' }),
      }),
      /isolated Antigravity auth unavailable/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('full final report includes verifier outcome plus actual runner provider and model', () => {
  const report = formatFullReport({
    sandboxPass: true,
    sandboxDir: 'C:/Temp/orbit-smoke-demo',
    startupPass: true,
    autoApprovalPass: true,
    autoApproved: 3,
    nonSmokeApproved: 0,
    cleanupPass: true,
    cleanupMessage: 'app closed and sandbox deleted',
    overallPass: true,
    results: [
      {
        runner: { key: 'claude', label: 'Claude Code', expectedRunner: 'claude' },
        outcome: 'PASS',
        message: 'shipped #4803 and wrote smoke/smoke-claude.txt',
        runnerMetadata: { actualRunner: 'claude', resolvedProvider: 'anthropic', resolvedModel: 'claude-haiku-4-5' },
      },
      {
        runner: { key: 'codex', label: 'Codex', expectedRunner: 'codex' },
        outcome: 'PASS',
        message: 'shipped #4803 and wrote smoke/smoke-codex.txt',
        runnerMetadata: { actualRunner: 'codex', resolvedProvider: 'openai', resolvedModel: 'gpt-5.4-mini' },
      },
      {
        runner: { key: 'agy', label: 'Antigravity', expectedRunner: 'antigravity' },
        outcome: 'PASS',
        message: 'shipped #4803 and wrote smoke/smoke-antigravity.txt',
        runnerMetadata: { actualRunner: 'antigravity', resolvedProvider: 'google', resolvedModel: 'gemini-3.5-flash-low' },
      },
    ],
  });

  assert.match(report, /Auto-approval: PASS - approved 3 smoke prompts, 0 non-smoke prompts/);
  assert.match(report, /Claude Code: PASS - shipped #4803 and wrote smoke\/smoke-claude\.txt \(runner=claude, provider=anthropic, model=claude-haiku-4-5, assignedRunner=match, artifact=verified, finalizationMismatch=none\)/);
  assert.match(report, /Codex: PASS - shipped #4803 and wrote smoke\/smoke-codex\.txt \(runner=codex, provider=openai, model=gpt-5\.4-mini, assignedRunner=match, artifact=verified, finalizationMismatch=none\)/);
  assert.match(report, /Antigravity: PASS - shipped #4803 and wrote smoke\/smoke-antigravity\.txt \(runner=antigravity, provider=google, model=gemini-3\.5-flash-low, assignedRunner=match, artifact=verified, finalizationMismatch=none\)/);
  assert.match(report, /Cleanup: PASS - app closed and sandbox deleted/);
});

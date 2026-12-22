// #5865k5 — a live-monitor kill must leave its reason on the row.
//
// The live monitor (max-runtime, quota, cost-ceiling, lease-expired,
// wait-loop-stall, liveness-watchdog) composes a human-readable kill reason —
// "Session killed: exceeded 30-minute maximum runtime (ran 30 min)" — and then
// settles the run through beginCompletionFinalization(). That settlement writer
// forwards no error text to applyCanonicalVerdict, so `error` defaults to null,
// and applyCanonicalVerdict's terminal UPDATE writes NULL unconditionally when
// error == null. The operator is left with a settled row and no statement of
// why the session died.
//
// The contract encoded here:
//   (a) a kill reason handed to beginCompletionFinalization is PERSISTED to the
//       row's `error` column;
//   (b) settling with NO reason still leaves `error` null — the shipped/clear
//       path is unchanged;
//   (c) a GENERIC incoming reason ("Process terminated by signal 9") must not
//       displace a SPECIFIC reason already on the row — the floor-not-veto rule
//       in src/terminal-reason-preference.js still applies to this path.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { isGenericTerminalReason } from '../src/terminal-reason-preference.js';

const execFileAsync = promisify(execFile);

const MAX_RUNTIME_KILL = 'Session killed: exceeded 30-minute maximum runtime (ran 30 min)';
const SIGNAL_ONLY = 'Process terminated by signal 9';

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

// Guards the fixture strings themselves: case (c) is only meaningful if the
// incoming reason genuinely classifies as generic and the existing one does not.
test('the fixture reasons classify as the preference rule expects', () => {
  assert.equal(isGenericTerminalReason(SIGNAL_ONLY), true, 'signal-only text must be generic');
  assert.equal(isGenericTerminalReason(MAX_RUNTIME_KILL), false, 'a monitor kill reason must be specific');
});

test('(a) a live-monitor kill reason is persisted to the settled row', async () => {
  const configDir = join(process.cwd(), '.tmp', `monitor-kill-error-text-a-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const id = Number(db.prepare(
        "INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome)" +
        " VALUES ('orbit', 'max-runtime kill fixture', 'running', '5865k5a', CURRENT_TIMESTAMP, 'commit')"
      ).run().lastInsertRowid);
      const settled = queue.beginCompletionFinalization(id, {
        processEnded: true,
        startedAt: '2026-08-20T12:00:00.000Z',
        error: ${JSON.stringify(MAX_RUNTIME_KILL)},
      });
      // Read the persisted row back — the return value is not the contract.
      const row = db.prepare('SELECT status, verdict, error FROM prompts WHERE id = ?').get(id);
      process.stdout.write(JSON.stringify({ settled, row }));
    `);
    assert.equal(result.settled.changed, true, 'the kill must settle the row');
    assert.equal(result.row.status, 'failed');
    assert.equal(result.row.verdict, 'failed');
    assert.match(
      String(result.row.error ?? ''),
      /session killed/i,
      `the live-monitor kill reason must survive settlement; row.error was ${JSON.stringify(result.row.error)}`,
    );
    assert.match(
      String(result.row.error ?? ''),
      /maximum runtime/i,
      `the settled row must name the maximum-runtime kill; row.error was ${JSON.stringify(result.row.error)}`,
    );
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('(b) settling with no reason leaves the error column null', async () => {
  const configDir = join(process.cwd(), '.tmp', `monitor-kill-error-text-b-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const hash = 'c'.repeat(40);
      const clean = Number(db.prepare(
        "INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome, push_result)" +
        " VALUES ('orbit', 'clean exit fixture', 'running', '5865k5b1', CURRENT_TIMESTAMP, 'commit', ?)"
      ).run(JSON.stringify({ attempted: true, exitCode: 0 })).lastInsertRowid);
      const cleanSettled = queue.beginCompletionFinalization(clean, {
        processEnded: true,
        attributedCommit: hash,
        startedAt: '2026-08-20T12:01:00.000Z',
      });
      const cleanRow = db.prepare('SELECT status, verdict, error FROM prompts WHERE id = ?').get(clean);

      const bare = Number(db.prepare(
        "INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome)" +
        " VALUES ('orbit', 'reasonless exit fixture', 'running', '5865k5b2', CURRENT_TIMESTAMP, 'commit')"
      ).run().lastInsertRowid);
      const bareSettled = queue.beginCompletionFinalization(bare, {
        processEnded: true,
        startedAt: '2026-08-20T12:02:00.000Z',
      });
      const bareRow = db.prepare('SELECT status, verdict, error FROM prompts WHERE id = ?').get(bare);

      process.stdout.write(JSON.stringify({ cleanSettled, cleanRow, bareSettled, bareRow }));
    `);
    assert.equal(result.cleanSettled.changed, true);
    assert.equal(result.cleanRow.verdict, 'shipped');
    assert.equal(result.cleanRow.error, null, 'a shipped run with no reason must keep a null error');
    assert.equal(result.bareSettled.changed, true);
    assert.equal(result.bareRow.verdict, 'failed');
    assert.equal(result.bareRow.error, null, 'a reasonless settlement must not invent error text');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('(c) a generic incoming reason does not displace the specific one already on the row', async () => {
  const configDir = join(process.cwd(), '.tmp', `monitor-kill-error-text-c-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      // The exact payload beginCompletionFinalization forwards for a no-commit
      // exit, plus the second writer's signal-only text. The monitor's kill
      // reason is already on the row from the kill itself.
      const settleWith = (promptNumber, existingError, incomingError) => {
        const id = Number(db.prepare(
          "INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome, error)" +
          " VALUES ('orbit', 'reason precedence fixture', 'running', ?, CURRENT_TIMESTAMP, 'commit', ?)"
        ).run(promptNumber, existingError).lastInsertRowid);
        const applied = queue.applyCanonicalVerdict(id, {
          verdict: 'failed',
          source: 'classifier',
          evidence: {
            writer: 'process-exit-attribution',
            commit: null,
            noCommitReason: 'no-attributable-commit-at-exit',
          },
          terminalReason: {
            state: 'ATTRIBUTION_NONE',
            headline: 'The run ended with no attributable commit',
            evidence: {
              source: 'process-exit-attribution',
              noCommitReason: 'no-attributable-commit-at-exit',
              expectedOutcome: 'commit',
              attributedAt: 'process-exit',
            },
          },
          error: incomingError,
        });
        const row = db.prepare('SELECT status, verdict, error FROM prompts WHERE id = ?').get(id);
        return { applied, row };
      };
      const generic = settleWith('5865k5c1', ${JSON.stringify(MAX_RUNTIME_KILL)}, ${JSON.stringify(SIGNAL_ONLY)});
      const emptySlot = settleWith('5865k5c2', null, ${JSON.stringify(SIGNAL_ONLY)});
      process.stdout.write(JSON.stringify({ generic, emptySlot }));
    `);
    assert.equal(result.generic.applied.changed, true);
    assert.equal(
      result.generic.row.error,
      MAX_RUNTIME_KILL,
      `a signal-only reason must not overwrite the monitor kill reason; row.error was ${JSON.stringify(result.generic.row.error)}`,
    );
    // Floor, not veto: the same generic text still fills an empty slot.
    assert.equal(result.emptySlot.applied.changed, true);
    assert.equal(result.emptySlot.row.error, SIGNAL_ONLY);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

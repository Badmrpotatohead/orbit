import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createIoGovernor } from '../src/io-governor.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('startup recovery cannot defer its own governed Git dependencies', async () => {
  const logs = [];
  const governor = createIoGovernor({
    log: message => logs.push(message),
    degradedRecheckMs: 1_000,
    maxDeferMs: 60_000,
    getHealthSnapshot: () => ({
      status: 'degraded',
      currentHeavyOp: { label: 'startup:queue-recovery' },
    }),
  });

  let runs = 0;
  const jobs = Array.from({ length: 25 }, (_, index) => governor.run(
    `launch-worktree-isolation-${index}`,
    async () => { runs += 1; return index; },
    { allowDuringHeavyOp: 'startup:queue-recovery' },
  ));
  const result = await Promise.race([
    Promise.all(jobs),
    // Windows timer granularity makes the governor's deliberate setTimeout(0)
    // yield visible across 25 serial jobs. This remains far below the 60s
    // starvation window that caused the production boot regression.
    wait(1_500).then(() => 'timed-out'),
  ]);

  assert.notEqual(result, 'timed-out', 'nested recovery jobs waited on the starvation ceiling');
  assert.equal(runs, 25);
  assert.equal(governor.statusSnapshot().queuedCount, 0);
  assert.equal(governor.statusSnapshot().deferredCount, 0);
  assert.ok(logs.some(line => line.includes('self-owned admission')));
  assert.ok(logs.every(line => !line.includes('starvation override')));
});

test('exact-label admission does not bypass an unrelated heavy operation', async () => {
  let currentHeavyOp = 'startup:other-maintenance';
  let ran = false;
  const governor = createIoGovernor({
    degradedRecheckMs: 5,
    maxDeferMs: 60_000,
    getHealthSnapshot: () => currentHeavyOp
      ? { status: 'degraded', currentHeavyOp: { label: currentHeavyOp } }
      : { status: 'ok' },
  });

  const job = governor.run('launch-worktree-isolation', async () => { ran = true; }, {
    allowDuringHeavyOp: 'startup:queue-recovery',
  });
  await wait(25);
  assert.equal(ran, false);
  assert.equal(governor.statusSnapshot().deferredCount, 1);

  currentHeavyOp = null;
  await job;
  assert.equal(ran, true);
});

test('settlement Git reads are admitted only by deferred maintenance', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const isolation = readFileSync(join(process.cwd(), 'src', 'worktree-run-isolation.js'), 'utf8');
  const executor = readFileSync(join(process.cwd(), 'src', 'git-executor.js'), 'utf8');

  const recoveryStart = server.indexOf('const _runSettlementMaintenance = async');
  const recoveryEnd = server.indexOf('// Phase 2 startup repair', recoveryStart);
  assert.ok(recoveryStart > 0 && recoveryEnd > recoveryStart, 'deferred settlement maintenance block not found');
  const recoveryBlock = server.slice(recoveryStart, recoveryEnd);
  assert.match(recoveryBlock, /allowDuringHeavyOp:\s*'maintenance:settlement-janitor'/);
  assert.match(recoveryBlock, /runGit:\s*maintenanceRunGit/);
  assert.match(server, /_settlementStartupTimer = setTimeout\([\s\S]*?5 \* 60 \* 1000/);
  // Post-outage contract (audit Part 3.7, executed by #6292/#6293): launch
  // worktree git goes STRAIGHT to the worker pool — it must not consult the
  // governor at all, so self-defer through governed admission is impossible
  // by construction. Exit-status-as-data (#6277's contract) must survive.
  assert.match(isolation, /runGitInWorker\(cwd, gitArgs, \{[\s\S]*?label:\s*'launch-worktree-isolation'/);
  assert.doesNotMatch(isolation, /runGitJob\(/);
  assert.match(executor, /allowDuringHeavyOp,[\s\S]*?configuredGitJobGovernor\(\)\.run/);
});

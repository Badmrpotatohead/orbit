// #8368 — the ten-round slot-leak stress case, split from
// slot-leak-8368.stress.test.mjs so each file stays inside the runner's 240s
// per-file limit (see tests/helpers/slot-leak-8368-fixture.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as iso from '../src/worktree-run-isolation.js';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';
import { processStartIdentity } from '../src/process-identity-authority.js';
import { DEAD_PID, fixture, finishedPreviousHolder, provisionRunWorktree, cleanupArgs } from './helpers/slot-leak-8368-fixture.mjs';

// A bounded repetition of the leak sequence: every round reuses one slot
// across a failed holder, a stale marker and a successor, and the slot must
// come back every time. On master it is stranded after the first round.
test('stress: ten consecutive leak rounds on one slot always return it', async t => {
  const f = fixture(t);
  let previous = finishedPreviousHolder(f, { id: 1000 });
  f.buildSlot(1, { state: 'available', marker: previous });
  for (let round = 1; round <= 10; round += 1) {
    const id = 1000 + round;
    const ownership = f.ownership(id, `run-${id}`, `attempt-${id}`);
    f.addRow(id, 'launching', { launchAttemptId: ownership.launchAttemptId });
    f.attempt(id, ownership.launchAttemptId, 'claimed');
    f.db.prepare(`UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = ?, owner_run_token = ?,
      owner_pid = ?, owner_process_started_at = ? WHERE slot_id = 1`).run(id, ownership.runToken, process.pid, processStartIdentity());
    f.lifecycleRow(ownership, 'provisioning', process.pid);
    mkdirSync(join(f.slotPath(1), '.orbit', 'tmp'), { recursive: true });
    writeFileSync(join(f.slotPath(1), '.orbit', 'tmp', `round-${round}.txt`), 'scratch\n');
    const provisioned = await provisionRunWorktree(f, ownership);
    assert.equal(provisioned.pooled, true, `round ${round}`);
    // The run never registers; it fails and is settled terminal.
    f.db.prepare("UPDATE prompts SET status = 'launch_failed', launch_attempt_id = NULL WHERE id = ?").run(id);
    f.settle(id, ownership.launchAttemptId, 'launch_released', { childExitConfirmed: true });
    f.db.prepare(`UPDATE worktree_dependency_pool SET owner_pid = NULL, owner_process_started_at = NULL WHERE slot_id = 1`).run();
    f.db.prepare(`UPDATE worktree_run_lifecycle SET owner_pid = NULL, state = 'cleanup-pending' WHERE queue_row_id = ?`).run(id);
    // Leave the stale marker of the previous holder in place half the time.
    if (round % 2 === 0) writeFileSync(join(f.slotPath(1), POOL_OWNER_MARKER), `${JSON.stringify(previous)}\n`);
    const cleaned = await iso.cleanupRunWorktree(cleanupArgs(f, id));
    assert.equal(cleaned.ok, true, `round ${round}: ${JSON.stringify(cleaned)}`);
    const slot = f.row(1);
    assert.ok(['available', 'rebuilding'].includes(slot.state) && slot.owner_queue_row_id == null,
      `round ${round}: ${slot.state} owner=${slot.owner_queue_row_id} ${slot.last_error || ''}`);
    if (slot.state !== 'available') {
      f.db.prepare("UPDATE worktree_dependency_pool SET state = 'available', last_error = NULL WHERE slot_id = 1").run();
    }
    if (!existsSync(f.slotPath(1))) break; // reclaimed by release reclaim; nothing left to leak
    previous = { queueRowId: id, runToken: ownership.runToken, launchAttemptId: ownership.launchAttemptId,
      slotId: 1, ownerRole: 'provisioner', ownerPid: DEAD_PID };
  }
});
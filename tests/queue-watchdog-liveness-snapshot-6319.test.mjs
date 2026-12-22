import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createQueueWatchdogLivenessProvider } from '../src/queue-spawn-watchdog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('#6319: one watchdog pass reads durable rows and sessions once across hundreds of project checks', () => {
  let rowReads = 0;
  let sessionReads = 0;
  let processChecks = 0;
  const rows = [{ project: 'project-137' }];
  const sessions = new Map([
    ['live', { slug: 'project-42', source: 'queue', pid: 4242, exitCode: null }],
    ['reservation', { slug: 'project-99', source: 'queue', pid: -1, _slotReservation: true, exitCode: null }],
  ]);
  const provider = createQueueWatchdogLivenessProvider({
    readSlotClaimingRows: () => { rowReads += 1; return rows; },
    getSessions: () => { sessionReads += 1; return sessions.values(); },
    isProcessAlive: (pid) => { processChecks += 1; return pid === 4242; },
  });

  provider.withSnapshot(() => {
    for (let index = 0; index < 250; index += 1) {
      const slug = `project-${index}`;
      const first = provider.read(slug);
      const second = provider.read(slug);
      assert.deepEqual(second, first, 'repeated invariant observation uses the pass snapshot');
    }
    assert.deepEqual(provider.read('project-42'), { liveProcess: true, activeRow: false });
    assert.deepEqual(provider.read('project-137'), { liveProcess: false, activeRow: true });
    assert.deepEqual(provider.read('project-99'), { liveProcess: false, activeRow: false });
  });

  assert.equal(rowReads, 1, 'the synchronous slot query runs once per pass, not once per project/read');
  assert.equal(sessionReads, 1, 'the active-session registry is walked once per pass');
  assert.equal(processChecks, 1, 'each candidate process is checked once per pass');
});

test('watchdog liveness snapshots expire at the end of each pass', () => {
  let rows = [{ project: 'orbit' }];
  const provider = createQueueWatchdogLivenessProvider({
    readSlotClaimingRows: () => rows,
  });

  provider.withSnapshot(() => {
    assert.equal(provider.read('orbit').activeRow, true);
    rows = [];
    assert.equal(provider.read('orbit').activeRow, true, 'the current pass remains internally consistent');
  });
  provider.withSnapshot(() => {
    assert.equal(provider.read('orbit').activeRow, false, 'the next pass reads current durable truth');
  });
});

test('production watchdog query is indexed, pass-scoped, and excludes terminal stale claims', () => {
  const queueSource = readFileSync(path.join(root, 'src', 'queue.js'), 'utf8');
  const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');

  assert.match(queueSource, /idx_prompts_launch_state_project[\s\S]*ON prompts\(launch_state, project\)/);
  assert.equal((serverSource.match(/_watchdogLiveness\.withSnapshot\(\(\) => \{/g) || []).length, 2);
  assert.match(serverSource, /\.all\(\.\.\.statuses\)\.filter\(row => !queueIsTerminalStatus\(row\?\.status\)\)/);
  assert.match(queueSource, /launch_state = 'terminal',[\s\S]*claimed_by = NULL,[\s\S]*lease_started_at = NULL/);
});

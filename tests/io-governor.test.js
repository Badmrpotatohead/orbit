import test from 'node:test';
import assert from 'node:assert/strict';

import { createIoGovernor, PROMPT_VERIFICATION_IO_LANE } from '../src/io-governor.js';

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('serializes concurrent jobs with concurrency 1', async () => {
  const order = [];
  const governor = createIoGovernor({ log: () => {}, maxRuntimeMs: 1000 });

  const first = governor.run('first', async () => {
    order.push('first:start');
    await wait(30);
    order.push('first:end');
  });
  const second = governor.run('second', async () => {
    order.push('second:start');
    order.push('second:end');
  });

  await Promise.all([first, second]);
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('defers while degraded and resumes when health is ok', async () => {
  let health = 'degraded';
  let ran = false;
  const governor = createIoGovernor({
    log: () => {},
    degradedRecheckMs: 10,
    getHealthSnapshot: () => ({ status: health, reason: 'test degraded' }),
  });

  const job = governor.run('deferred.job', async () => { ran = true; }, { coalesce: true });
  await wait(25);
  assert.equal(ran, false);
  assert.equal(governor.statusSnapshot().degraded, true);
  assert.equal(governor.statusSnapshot().deferredCount, 1);

  health = 'ok';
  await job;
  assert.equal(ran, true);
});

test('coalesces duplicate queued labels', async () => {
  let runs = 0;
  const governor = createIoGovernor({ log: () => {} });
  const first = governor.run('same.label', async () => {
    runs += 1;
    await wait(25);
  }, { coalesce: true });
  const second = await governor.run('same.label', async () => {
    runs += 1;
  }, { coalesce: true });

  await first;
  assert.deepEqual(second, { skipped: true, coalesced: true, label: 'same.label' });
  assert.equal(runs, 1);
});

test('coalesces by coalesceKey without dropping unrelated rows under the same label', async () => {
  let runs = 0;
  const governor = createIoGovernor({ log: () => {} });
  const first = governor.run('completionLog.targetedReconcile', async () => {
    runs += 1;
    await wait(25);
  }, { coalesce: true, coalesceKey: 'completionLog.targetedReconcile:orbit:q1' });
  const duplicate = await governor.run('completionLog.targetedReconcile', async () => {
    runs += 1;
  }, { coalesce: true, coalesceKey: 'completionLog.targetedReconcile:orbit:q1' });
  const unrelated = governor.run('completionLog.targetedReconcile', async () => {
    runs += 1;
  }, { coalesce: true, coalesceKey: 'completionLog.targetedReconcile:orbit:q2' });

  await Promise.all([first, unrelated]);
  assert.deepEqual(duplicate, { skipped: true, coalesced: true, label: 'completionLog.targetedReconcile' });
  assert.equal(runs, 2);
  assert.ok(governor.statusSnapshot().recentEvents.some(event =>
    event.type === 'coalesced'
    && event.label === 'completionLog.targetedReconcile'
    && event.coalesceKey === 'completionLog.targetedReconcile:orbit:q1'));
});

test('queued diagnostics include project-specific coalesce keys when present', async () => {
  const governor = createIoGovernor({ log: () => {} });
  await governor.run('completionLog.logOnlyHeal', async () => {}, {
    coalesce: true,
    coalesceKey: 'completionLog.logOnlyHeal:orbit',
  });

  assert.ok(governor.statusSnapshot().recentEvents.some(event =>
    event.type === 'queued'
    && event.label === 'completionLog.logOnlyHeal'
    && event.coalesceKey === 'completionLog.logOnlyHeal:orbit'));
});

test('non-abortable watchdog logs timeout but keeps lane occupied until settle', async () => {
  const events = [];
  const governor = createIoGovernor({ log: (msg) => events.push(msg) });
  const order = [];

  const first = governor.run('slow.nonabortable', async () => {
    order.push('slow:start');
    await wait(60);
    order.push('slow:end');
  }, { maxRuntimeMs: 10 });
  const second = governor.run('after.slow', async () => {
    order.push('after:start');
  }, { maxRuntimeMs: 100 });

  await wait(30);
  assert.deepEqual(order, ['slow:start']);
  assert.equal(governor.statusSnapshot().running, 'slow.nonabortable');
  assert.ok(events.some(line => line.includes('timeout label=slow.nonabortable')));

  await Promise.all([first, second]);
  assert.deepEqual(order, ['slow:start', 'slow:end', 'after:start']);
});

test('queued jobs can fail closed before a stuck lane strands their caller', async () => {
  const events = [];
  const governor = createIoGovernor({ log: message => events.push(message) });
  let releaseBlocker;
  const blocker = governor.run('stuck.lane', () => new Promise(resolve => {
    releaseBlocker = resolve;
  }));
  await wait(10);

  await assert.rejects(
    governor.run('bounded.queue.wait', async () => {}, { maxQueueMs: 20 }),
    error => error?.code === 'IO_GOVERNOR_QUEUE_TIMEOUT',
  );
  assert.ok(events.some(line => line.includes('queue timeout label=bounded.queue.wait')));
  assert.equal(governor.statusSnapshot().queuedCount, 0);

  releaseBlocker();
  await blocker;
});

test('#6222 reserved verification lane runs beside default work and remains concurrency one', async () => {
  const governor = createIoGovernor({ log: () => {} });
  const order = [];
  let releaseDefault;
  let releaseVerification;
  const defaultJob = governor.run('settlement.blocker', () => new Promise(resolve => {
    releaseDefault = resolve;
  }));
  await wait(10);

  const firstVerification = governor.run('verification.first', () => new Promise(resolve => {
    order.push('verification:first:start');
    releaseVerification = resolve;
  }), { lane: PROMPT_VERIFICATION_IO_LANE });
  await wait(10);
  const secondVerification = governor.run('verification.second', async () => {
    order.push('verification:second:start');
  }, { lane: PROMPT_VERIFICATION_IO_LANE });
  await wait(10);

  assert.deepEqual(order, ['verification:first:start']);
  assert.equal(governor.statusSnapshot().running, 'settlement.blocker');
  assert.equal(
    governor.statusSnapshot().runningByLane[PROMPT_VERIFICATION_IO_LANE],
    'verification.first',
  );

  releaseVerification();
  await Promise.all([firstVerification, secondVerification]);
  assert.deepEqual(order, ['verification:first:start', 'verification:second:start']);
  releaseDefault();
  await defaultJob;
});

test('abortable watchdog aborts on timeout', async () => {
  const governor = createIoGovernor({ log: () => {} });
  let observedAbort = false;

  await assert.rejects(
    governor.run('slow.abortable', (signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        observedAbort = true;
        reject(new Error('aborted'));
      });
    }), { maxRuntimeMs: 10, abortable: true }),
    /aborted/,
  );
  assert.equal(observedAbort, true);
});

test('recent events and lastError are bounded', async () => {
  const governor = createIoGovernor({ log: () => {}, lastErrorMaxChars: 40 });

  for (let i = 0; i < 60; i += 1) {
    await governor.run(`job.${i}`, async () => {});
  }
  assert.equal(governor.statusSnapshot().recentEvents.length, 50);

  await assert.rejects(
    governor.run('bad.job', async () => {
      throw new Error('x'.repeat(200));
    }, { retries: 0 }),
    /x/,
  );
  const last = governor.statusSnapshot().lastRunByLabel['bad.job'];
  assert.ok(last.lastError.length <= 40);
});

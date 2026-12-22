// #5028 — /queue/all completion-log overlay must not block the event loop.
// Guards two behaviors:
//  1. selectQueueAllCompletionOverlayProjects only scans relevant projects
//     (active queue rows / running processes) unless showAll is set — idle
//     projects incur no per-poll log read.
//  2. CompletionOverlayCache parses off-thread, serves a cache hit on an
//     unchanged log, and invalidates when the log file changes on disk.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from '../src/managed-child-process.js';

import {
  mergeQueueAllProjectionTerminals,
  resolveQueueAllHistoryTimestamps,
  selectQueueAllCompletionOverlayProjects,
} from '../src/routes/queue.js';
import { CompletionOverlayCache } from '../src/completion-overlay-cache.js';

test('a pending overlay parse keeps a standalone process alive through repeated reads', async (t) => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'orbit-overlay-child-'));
  t.after(() => rmSync(runtimeDir, { recursive: true, force: true }));
  const source = `
    import { CompletionOverlayCache } from ${JSON.stringify(new URL('../src/completion-overlay-cache.js', import.meta.url).href)};
    import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    import { tmpdir } from 'node:os';
    const dir = mkdtempSync(join(tmpdir(), 'orbit-overlay-liveness-'));
    writeFileSync(join(dir, 'COMPLETION_LOG.md'), '## PROMPT #1 — first\\n**Status:** ✅ Shipped\\n');
    const cache = new CompletionOverlayCache({ workerCount: 1 });
    try {
      for (let i = 0; i < 3; i++) {
        const result = await cache.get('fixture', { path: dir });
        if (result.entries.length !== 1) throw new Error('missing parsed entry');
      }
      console.log('all reads completed');
    } finally { cache.close(); rmSync(dir, { recursive: true, force: true }); }
  `;
  const scriptPath = join(runtimeDir, 'probe.mjs');
  writeFileSync(scriptPath, source);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /all reads completed/);
});

test('selectQueueAllCompletionOverlayProjects returns every project when showAll', () => {
  const projects = { a: { path: '/a' }, b: { path: '/b' }, c: { path: '/c' } };
  const selected = selectQueueAllCompletionOverlayProjects({
    projects,
    showAll: true,
    items: [],
    activeCodeProcesses: new Map(),
  });
  assert.deepEqual(selected.map(([slug]) => slug).sort(), ['a', 'b', 'c']);
});

test('selectQueueAllCompletionOverlayProjects skips idle projects', () => {
  const projects = { a: { path: '/a' }, b: { path: '/b' }, c: { path: '/c' } };
  // Only project "a" has an active queue row; "c" has a live process; "b" is idle.
  const items = [
    { project: 'a', status: 'running' },
    { project: 'b', status: 'completed' }, // terminal → not relevant
  ];
  const activeCodeProcesses = new Map([
    ['sess-c', { slug: 'c', pid: 1234, exitCode: null }],
    ['sess-dead', { slug: 'b', pid: 999, exitCode: 0 }], // exited → not relevant
  ]);
  const selected = selectQueueAllCompletionOverlayProjects({
    projects,
    showAll: false,
    items,
    activeCodeProcesses,
  });
  assert.deepEqual(selected.map(([slug]) => slug).sort(), ['a', 'c']);
});

test('selectQueueAllCompletionOverlayProjects drops unknown projects', () => {
  const projects = { a: { path: '/a' } };
  const selected = selectQueueAllCompletionOverlayProjects({
    projects,
    showAll: false,
    items: [{ project: 'ghost', status: 'running' }],
    activeCodeProcesses: new Map(),
  });
  assert.deepEqual(selected, []);
});

test('history timestamps prefer queue-row full timestamps over date-only completion entries', () => {
  assert.deepEqual(
    resolveQueueAllHistoryTimestamps(
      { date: '2026-07-18', timestamp: '2026-07-18' },
      {
        started_at: '2026-07-18T10:00:00.000Z',
        completed_at: '2026-07-18T11:30:12.000Z',
      },
    ),
    {
      startedAt: '2026-07-18T10:00:00.000Z',
      completedAt: '2026-07-18T11:30:12.000Z',
    },
  );
  assert.deepEqual(
    resolveQueueAllHistoryTimestamps({ date: '2026-07-18' }),
    { startedAt: null, completedAt: '2026-07-18' },
  );
});

test('projection history cards carry matched queue-row timestamps', () => {
  const items = [];
  mergeQueueAllProjectionTerminals({
    items,
    projects: { orbit: { display_name: 'Orbit' } },
    projectionEntriesByProject: new Map([['orbit', [{
      number: '5477',
      status: 'completed',
      date: '2026-07-18',
      queueRowId: 77,
    }]]]),
    showAll: true,
    queueRowsById: new Map([[
      77,
      {
        id: 77,
        started_at: '2026-07-18T10:00:00.000Z',
        completed_at: '2026-07-18T11:30:12.000Z',
      },
    ]]),
  });

  assert.deepEqual(
    items[0] && {
      time: items[0].time,
      startedAt: items[0].startedAt,
      completedAt: items[0].completedAt,
    },
    {
      time: '2026-07-18T11:30:12.000Z',
      startedAt: '2026-07-18T10:00:00.000Z',
      completedAt: '2026-07-18T11:30:12.000Z',
    },
  );
});

test('CompletionOverlayCache reparses without retaining row text and observes the shared archive', async () => {
  const dir = join(tmpdir(), `orbit-overlay-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, '## PROMPT #1 — first\n**Status:** ✅ Shipped\n**Date:** 2026-07-11\n');

  const cache = new CompletionOverlayCache({ workerCount: 1 });
  try {
    const project = { path: dir, completion_log: 'COMPLETION_LOG.md' };
    const first = await cache.get('proj', project, 100);
    assert.ok(first.entries, 'first parse returns entries');
    assert.ok(first.archiveNotes instanceof Map, 'archiveNotes is a Map');
    const firstSig = first.signature;

    // #6969 intentionally removed retained parse results to bound row text.
    // An unchanged file still produces the same content on the next read.
    const second = await cache.get('proj', project, 100);
    assert.deepEqual(second, first, 'unchanged log produces equivalent content');

    // Per-node shards are retired. The authoritative shared archive must
    // invalidate the signature even while the compact index is unchanged.
    writeFileSync(join(dir, 'COMPLETION_LOG.archive.md'), '## PROMPT #2 — second\n**Status:** ✅ Shipped\n**Date:** 2026-07-11\n');
    const third = await cache.get('proj', project, 100);
    assert.notStrictEqual(third.signature, firstSig, 'shared archive invalidates the signature');
    assert.ok(third.entries.some(entry => String(entry.number) === '2'), 'archive entry is parsed');
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

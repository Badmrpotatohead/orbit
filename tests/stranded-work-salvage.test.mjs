// A run that reaches FAILED/PARTIAL without committing leaves its edits in the shared
// worktree with nothing owning them. The next run to commit sweeps them in under its own
// prompt number, or a reset discards them.
//
// Observed on BLC 2026-07-26: #1034, #1035 and #1038 all hit FAILED with no commit inside
// ~20 minutes while #1037 and #1039 kept running in the same tree. HEAD stayed at #1033
// while 27 files / 859 insertions piled up uncommitted — booking work from #1035,
// contrast tokens from #1034, admin work from #1037, indistinguishable from each other.
//
// None had actually failed at the work: their headlines were scraped terminal fragments
// ("Failed: [15:16:38] </completion_report>") with null evidence.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureStrandedWorkAsync,
  planStrandedWorkSalvage,
  buildStrandedSalvageManifest,
  SALVAGE_LOOKBACK_MS,
} from '../src/stranded-work-salvage.js';

const NOW = Date.parse('2026-07-26T20:00:00Z');
const at = (iso) => iso;
const PATHS = ['api/booking.js', 'www/app.js', 'www/styles/blc-tokens.css'];

const row = (id, number, status, completedAt, extra = {}) => ({
  id, prompt_number: String(number), status, started_at: '2026-07-26 19:08:00',
  completed_at: completedAt, ...extra,
});

describe('when to capture', () => {
  test('the live BLC shape: three failed runs, no commits, dirty tree', () => {
    const plan = planStrandedWorkSalvage({
      rows: [
        row(46, 1034, 'failed', at('2026-07-26 19:25:51')),
        row(47, 1035, 'failed', at('2026-07-26 19:20:38')),
        row(50, 1038, 'failed', at('2026-07-26 19:36:21')),
      ],
      changedPaths: PATHS,
      now: NOW,
    });
    assert.equal(plan.salvage, true);
    assert.deepEqual(plan.candidates.map(c => c.promptNumber), ['1038', '1034', '1035'],
      'most recently completed first');
  });

  test('a clean tree is nothing to salvage', () => {
    const plan = planStrandedWorkSalvage({ rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51'))], changedPaths: [], now: NOW });
    assert.equal(plan.salvage, false);
    assert.equal(plan.reason, 'tree-clean');
  });

  test('a dirty tree with no stranded run is left alone', () => {
    // Uncommitted bytes with every run accounted for is somebody else's business.
    const plan = planStrandedWorkSalvage({
      rows: [row(45, 1033, 'completed', at('2026-07-26 18:25:27'))],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false);
    assert.equal(plan.reason, 'no-stranded-runs');
  });
});

describe('fail closed while anything is live', () => {
  test('a running run means the bytes may still be being written', () => {
    const plan = planStrandedWorkSalvage({
      rows: [
        row(46, 1034, 'failed', at('2026-07-26 19:25:51')),
        row(49, 1037, 'running', null),
      ],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false);
    assert.equal(plan.reason, 'live-run');
    assert.deepEqual(plan.liveRunIds, [49]);
  });

  test('every live status blocks, not just running', () => {
    for (const status of ['running', 'launching', 'awaiting_input', 'needs_input', 'finalizing', 'pending_confirmation']) {
      const plan = planStrandedWorkSalvage({
        rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51')), row(99, 9999, status, null)],
        changedPaths: PATHS, now: NOW,
      });
      assert.equal(plan.salvage, false, `${status} must block salvage`);
      assert.equal(plan.reason, 'live-run');
    }
  });
});

describe('what counts as stranded', () => {
  test('a failed run that DID commit is not stranded', () => {
    const plan = planStrandedWorkSalvage({
      rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51'), { commit_verified_hash: 'b94fa6233895fb8d' })],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false);
    assert.equal(plan.reason, 'no-stranded-runs');
  });

  test('a reported commit also disqualifies', () => {
    const plan = planStrandedWorkSalvage({
      rows: [row(46, 1034, 'partial', at('2026-07-26 19:25:51'), { reported_commit_hash: '8fbb59e2e156' })],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false);
  });

  test('a placeholder commit value does not count as a commit', () => {
    // All of these are below the 7-character floor for a real hash, so the row is still
    // stranded and must be captured. "none" in particular is what runners actually write.
    for (const value of ['', '   ', 'none', null, undefined, 'n/a']) {
      const plan = planStrandedWorkSalvage({
        rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51'), { commit_verified_hash: value })],
        changedPaths: PATHS, now: NOW,
      });
      assert.equal(plan.salvage, true, `${JSON.stringify(value)} must be treated as no commit, leaving the row stranded`);
    }
  });

  test('a real hash disqualifies, so the floor is not simply always-true', () => {
    const plan = planStrandedWorkSalvage({
      rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51'), { commit_verified_hash: 'b94fa6233895fb8dee732585' })],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false, 'the previous test must be capable of failing');
  });

  test('partial and cancelled are salvage candidates too', () => {
    for (const status of ['failed', 'partial', 'cancelled']) {
      const plan = planStrandedWorkSalvage({
        rows: [row(46, 1034, status, at('2026-07-26 19:25:51'))],
        changedPaths: PATHS, now: NOW,
      });
      assert.equal(plan.salvage, true, `${status} leaves work behind just as failed does`);
    }
  });

  test('a completed run is never a candidate', () => {
    const plan = planStrandedWorkSalvage({
      rows: [row(45, 1033, 'completed', at('2026-07-26 19:25:51'))],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false);
  });
});

describe('the lookback window', () => {
  test('an old failure is not blamed for today’s bytes', () => {
    const plan = planStrandedWorkSalvage({
      rows: [row(10, 900, 'failed', at('2026-07-20 10:00:00'))],
      changedPaths: PATHS, now: NOW,
    });
    assert.equal(plan.salvage, false);
    assert.equal(plan.reason, 'no-stranded-runs');
  });

  test('a run just inside the window still counts', () => {
    const inside = new Date(NOW - SALVAGE_LOOKBACK_MS + 60_000).toISOString();
    const plan = planStrandedWorkSalvage({ rows: [row(10, 900, 'failed', inside)], changedPaths: PATHS, now: NOW });
    assert.equal(plan.salvage, true);
  });

  test('a row with no completion time is skipped rather than guessed at', () => {
    const plan = planStrandedWorkSalvage({ rows: [row(10, 900, 'failed', null)], changedPaths: PATHS, now: NOW });
    assert.equal(plan.salvage, false);
  });
});

describe('the manifest', () => {
  test('records the candidates and is explicit that this is not attribution', () => {
    const plan = planStrandedWorkSalvage({
      rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51')), row(47, 1035, 'failed', at('2026-07-26 19:20:38'))],
      changedPaths: PATHS, now: NOW,
    });
    const manifest = buildStrandedSalvageManifest({
      project: 'blc', plan, patchFile: 'stranded-2026-07-26.patch', capturedAt: '2026-07-26T20:00:00Z',
    });
    assert.equal(manifest.project, 'blc');
    assert.deepEqual(manifest.changedPaths, PATHS);
    assert.deepEqual(manifest.candidates.map(c => c.promptNumber), ['1034', '1035']);
    assert.match(manifest.note, /rather than\s+an attribution/, 'must not overclaim authorship');
    assert.match(manifest.note, /git apply/, 'must say how to restore the work');
  });

  test('an empty plan yields an empty manifest rather than throwing', () => {
    const manifest = buildStrandedSalvageManifest({ project: 'blc', plan: null, patchFile: null, capturedAt: null });
    assert.deepEqual(manifest.candidates, []);
    assert.deepEqual(manifest.changedPaths, []);
  });
});

describe('capture is write-only', () => {
  const REAL_INDEX = 'C:/repo/.git/index';
  const SALVAGE = '/tmp/salvage';

  // A fake filesystem and a git that writes its --output file, like the real one.
  function harness(overrides = {}, { patchText = 'diff --git a/x b/x\n+work\n' } = {}) {
    const files = new Map();
    const calls = { git: [], written: [], copied: [] };
    const io = {
      git: async (args, options = {}) => {
        calls.git.push({ args, env: options.env || null });
        if (args[0] === 'rev-parse') return { ok: true, stdout: `${REAL_INDEX}\n` };
        const output = args.find(arg => arg.startsWith('--output='));
        if (output) files.set(output.slice('--output='.length), patchText);
        return { ok: true, stdout: '' };
      },
      mkdir: async () => {},
      writeFile: async (path, data) => { calls.written.push({ path, data }); files.set(path, data); },
      copyFile: async (from, to) => { calls.copied.push({ from, to }); files.set(to, 'index'); },
      removeFile: async (path) => { files.delete(path); },
      fileSize: async (path) => String(files.get(path) ?? '').length,
      now: () => '2026-07-26T20:00:00.000Z',
      ...overrides,
    };
    return { calls, files, io };
  }
  const plan = planStrandedWorkSalvage({
    rows: [row(46, 1034, 'failed', at('2026-07-26 19:25:51'))], changedPaths: PATHS, now: NOW,
  });
  const capture = (io, capturePlan = plan) => captureStrandedWorkAsync({ project: 'blc', plan: capturePlan, salvageDir: SALVAGE, io });

  test('leaves a patch and a manifest, and nothing else', async () => {
    const { files, io } = harness();
    const result = await capture(io);
    assert.equal(result.captured, true);
    assert.deepEqual([...files.keys()].sort(), [
      `${SALVAGE}/${result.patchFile}`,
      `${SALVAGE}/${result.patchFile}.json`,
    ], 'the temporary index must be removed');
  });

  test('the project index is never written', async () => {
    const { calls, io } = harness();
    await capture(io);
    assert.deepEqual(calls.copied.map(c => c.from), [REAL_INDEX], 'the index is copied, not used');
    const tempIndex = calls.copied[0].to;
    assert.ok(tempIndex.startsWith(`${SALVAGE}/`));
    const staging = calls.git.filter(call => call.args[0] === 'add');
    assert.equal(staging.length, 2);
    for (const call of calls.git.filter(c => c.args[0] !== 'rev-parse')) {
      assert.equal(call.env?.GIT_INDEX_FILE, tempIndex, `git ${call.args[0]} must use the temporary index`);
    }
    for (const forbidden of ['commit', 'reset', 'checkout', 'restore', 'rm', 'clean', 'stash', 'update-index']) {
      assert.ok(!calls.git.some(c => c.args[0] === forbidden), `git ${forbidden} must never be issued`);
    }
  });

  // Through a runner's stdout the patch was clamped at 64K, trimmed of its final
  // newline and decoded as UTF-8; git writing the file keeps every byte.
  test('git writes the patch file itself', async () => {
    const { calls, io } = harness();
    const result = await capture(io);
    const patchPath = `${SALVAGE}/${result.patchFile}`;
    const diff = calls.git.find(c => c.args[0] === 'diff');
    assert.ok(diff.args.includes(`--output=${patchPath}`));
    assert.ok(diff.args.includes('--cached') && diff.args.includes('--binary'));
    assert.deepEqual(calls.written.filter(w => w.path === patchPath).map(w => w.data), [''],
      'the patch is only ever pre-created empty, never written from a JS string');
  });

  test('a blocked plan captures nothing', async () => {
    const { calls, io } = harness();
    const blocked = planStrandedWorkSalvage({
      rows: [row(49, 1037, 'running', null)], changedPaths: PATHS, now: NOW,
    });
    const result = await capture(io, blocked);
    assert.equal(result.captured, false);
    assert.equal(result.reason, 'live-run');
    assert.equal(calls.git.length, 0, 'a blocked plan must not even read the tree');
  });

  test('an empty diff leaves nothing behind', async () => {
    const { files, io } = harness({}, { patchText: '' });
    const result = await capture(io);
    assert.equal(result.captured, false);
    assert.equal(result.reason, 'empty-diff');
    assert.equal(files.size, 0);
  });

  test('a failed staging step leaves nothing behind', async () => {
    const base = harness();
    const { files, io } = harness({
      git: async (args, options) => (args[0] === 'add' ? { ok: false, stdout: '' } : base.io.git(args, options)),
    });
    const result = await capture(io);
    assert.equal(result.reason, 'diff-failed');
    assert.equal(files.size, 0);
  });

  test('a write failure is reported, not thrown', async () => {
    const { files, io } = harness({ writeFile: async () => { throw new Error('disk full'); } });
    const result = await capture(io);
    assert.equal(result.captured, false);
    assert.equal(result.reason, 'write-failed');
    assert.equal(files.size, 0);
  });

  // The launch path rethrows its phase timeout; the capture must not swallow it.
  test('a git timeout propagates after the temporary files are removed', async () => {
    const base = harness();
    const { files, io } = harness({
      git: async (args, options) => {
        if (args[0] === 'diff') throw Object.assign(new Error('timed out'), { code: 'ISOLATION_PHASE_TIMEOUT' });
        return base.io.git(args, options);
      },
    });
    await assert.rejects(capture(io), { code: 'ISOLATION_PHASE_TIMEOUT' });
    assert.equal(files.size, 0);
  });
});

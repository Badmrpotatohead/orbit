import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  decideBlastRadiusOverlap,
  decideQueueParallelConflict,
  filterBlastRadiusPreflight,
  filterBlastRadiusDirectFiles,
  _normalizeBlastPath,
} from '../src/blast-radius-overlap.js';

// #3100 — Parallel execution guard. These tests cover the pure decision core
// extracted from server.js's _hasBlastRadiusOverlap(). The env-flag and setting
// bypasses are passed in as booleans (server.js reads process.env / loadConfig).
// FAIL OPEN is the contract: every uncertain path returns false (spawn allowed).

const cand = (likelyFiles, status) => ({ status: status || 'ready', likelyFiles });
const running = (id, likelyFiles) => ({ id, preflight: likelyFiles == null ? null : { likelyFiles } });
const scoped = (file, name) => ({ file: path.resolve(file), name });

test('no candidate preflight → spawn allowed', () => {
  assert.equal(decideBlastRadiusOverlap({ candidatePreflight: null, runningPreflights: [running(2, ['src/a.js'])] }), false);
});

test("status='unavailable' → spawn allowed", () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src/a.js'], 'unavailable'),
    runningPreflights: [running(2, ['src/a.js'])],
  }), false);
});

test("status='loading' → spawn allowed", () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src/a.js'], 'loading'),
    runningPreflights: [running(2, ['src/a.js'])],
  }), false);
});

test('candidate has no likelyFiles → spawn allowed', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand([]),
    runningPreflights: [running(2, ['src/a.js'])],
  }), false);
});

test('no running rows → spawn allowed', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src/a.js']),
    runningPreflights: [],
  }), false);
});

test('running row with non-overlapping files → spawn allowed', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src/a.js', 'src/b.js']),
    runningPreflights: [running(2, ['src/c.js', 'src/d.js'])],
  }), false);
});

test('running row with 1+ overlapping files → spawn blocked', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src/a.js', 'src/shared.js']),
    runningPreflights: [running(2, ['src/c.js', 'src/shared.js'])],
  }), true);
});

test('running row with null preflight is skipped → spawn allowed', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src/a.js']),
    runningPreflights: [running(2, null), running(3, ['src/z.js'])],
  }), false);
});

test('ORBIT_MEMTRACE_PREFLIGHT_DISABLED (envDisabled) → spawn allowed even with overlap', () => {
  assert.equal(decideBlastRadiusOverlap({
    envDisabled: true,
    candidatePreflight: cand(['src/a.js']),
    runningPreflights: [running(2, ['src/a.js'])],
  }), false);
});

test('blastRadiusGuardEnabled=false (settingDisabled) → spawn allowed even with overlap', () => {
  assert.equal(decideBlastRadiusOverlap({
    settingDisabled: true,
    candidatePreflight: cand(['src/a.js']),
    runningPreflights: [running(2, ['src/a.js'])],
  }), false);
});

test('decider throws internally → spawn allowed (fail open)', () => {
  const exploding = { status: 'ready', likelyFiles: { length: 1, map() { throw new Error('boom'); } } };
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: exploding,
    runningPreflights: [running(2, ['src/a.js'])],
  }), false);
});

test('path normalization: src\\foo.ts (Windows) matches src/foo.ts (POSIX) → blocked', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['src\\foo.ts']),
    runningPreflights: [running(2, ['src/foo.ts'])],
  }), true);
});

test('path normalization: case-insensitive match → blocked', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: cand(['SRC/Foo.TS']),
    runningPreflights: [running(2, ['src/foo.ts'])],
  }), true);
});

test('_normalizeBlastPath lowercases and forward-slashes', () => {
  assert.equal(_normalizeBlastPath('SRC\\Foo\\Bar.JS'), path.resolve('SRC\\Foo\\Bar.JS').toLowerCase().replace(/\\/g, '/'));
});

test('ready likelyFiles remain impact even when prompt text names no path', () => {
  const files = filterBlastRadiusDirectFiles({
    directFiles: ['src/pipeline.js'],
    likelyFiles: ['src/pipeline.js', 'src/server.js'],
  }, 'Refine queue behavior');
  assert.ok(files.some(file => file.endsWith('/src/pipeline.js')));
  assert.ok(files.some(file => file.endsWith('/src/server.js')));
});

test('a file named only in prompt text is unioned into impact', () => {
  const files = filterBlastRadiusDirectFiles({ likelyFiles: ['src/server.js'] }, 'Update src/modules/pipeline.js queue controls');
  assert.ok(files.some(file => file.endsWith('/src/server.js')));
  assert.ok(files.some(file => file.endsWith('/src/modules/pipeline.js')));
});

test('impact conventions exclude generated and audit artifacts before comparison', () => {
  const files = filterBlastRadiusDirectFiles({
    likelyFiles: ['.wrangler/cache/a.json', 'context/audits/audit.json', 'node_modules/pkg/a.js', 'dist/app.js', 'context/design_handoff_blc/nav.js', 'qa-output/run.json', 'src/live.js'],
  }, 'No path named', 10, {
    projectRoot: '/projects/blc',
    conventions: { excludedPathPatterns: ['.wrangler/**', 'context/audits/**', 'node_modules/**', 'dist/**', 'context/design_handoff_blc/**', 'qa-output/**'] },
  });
  assert.equal(files.length, 1);
  assert.match(files[0], /\/projects\/blc\/src\/live\.js$/);
});

test('known overlapping likelyFiles remain blocked after filtering', () => {
  const candidatePreflight = filterBlastRadiusPreflight({
    likelyFiles: ['src/modules/pipeline.js', 'src/server.js'],
  }, 'Fix src/modules/pipeline.js display state');
  const runningPreflight = filterBlastRadiusPreflight({
    likelyFiles: ['src/server.js'],
  }, 'Fix src/server.js queue guard');

  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight,
    runningPreflights: [{ id: 2, preflight: runningPreflight }],
  }), true);
});

test('queue conflict helper warns but allows direct candidate file overlap with a running prompt', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Fix queue dispatch',
      preflight: { directFiles: ['src/queue.js'], likelyFiles: ['src/queue.js', 'src/server.js'] },
    },
    runningRows: [{
      id: 11,
      promptNumber: 4653,
      content: 'Update queue storage',
      preflight: { editedFiles: ['src/queue.js'], likelyFiles: ['src/server.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.expectConflict, true);
  assert.equal(decision.warnings[0].source, 'parallel_overlap');
  assert.equal(decision.warnings[0].owner, 4653);
  assert.match(decision.warnings[0].message, /both isolated runs may launch/i);
});

test('queue conflict helper allows non-overlapping direct files', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Fix queue dispatch',
      preflight: { directFiles: ['src/queue.js'], likelyFiles: ['src/server.js'] },
    },
    runningRows: [{
      id: 11,
      content: 'Update settings route',
      preflight: { directFiles: ['src/routes/settings.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
});

test('queue conflict helper warns on overlapping ready likelyFiles without serializing', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Refine queue parallel scheduling',
      preflight: { likelyFiles: ['src/server.js'] },
    },
    runningRows: [{
      id: 11,
      content: 'Adjust dashboard review panel',
      preflight: { likelyFiles: ['src/server.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.expectConflict, true);
});

test('queue conflict helper records the same concrete outcome path as an integration expectation', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Write archive entry',
      outcomePaths: ['COMPLETION_LOG.archive.md'],
      preflight: { likelyFiles: ['src/server.js'] },
    },
    runningRows: [{
      id: 11,
      promptNumber: 4654,
      content: 'Record completion',
      outcomePaths: ['COMPLETION_LOG.archive.md'],
      preflight: { directFiles: ['src/server.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.expectConflict, true);
  assert.equal(decision.warnings[0].source, 'parallel_overlap');
  assert.match(decision.warnings[0].message, /prompt #4654 may also change .*completion_log\.archive\.md/i);
});

test('queue conflict helper warns on overlapping known impact', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Refine src/routes/queue.js waiting copy',
      preflight: { likelyFiles: ['src/routes/queue.js'] },
    },
    runningRows: [{
      id: 11,
      promptNumber: 4655,
      content: 'Inspect src/routes/queue.js response shape',
      preflight: { likelyFiles: ['src/routes/queue.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.expectConflict, true);
});

test('queue conflict helper fails open for unavailable candidate preflight', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Edit src/queue.js',
      preflight: { status: 'unavailable', directFiles: ['src/queue.js'], likelyFiles: ['src/queue.js'] },
    },
    runningRows: [{
      id: 11,
      content: 'Edit src/queue.js',
      preflight: { directFiles: ['src/queue.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
});

test('unknown candidate impact remains observable without becoming a project lock', () => {
  const decision = decideQueueParallelConflict({
    conservativeUnknown: true,
    candidate: {
      id: 10,
      content: 'Edit queue launch behavior',
      preflight: { status: 'unavailable', likelyFiles: [] },
    },
    runningRows: [{
      id: 11,
      promptNumber: 5836,
      content: 'Edit src/server.js',
      preflight: { directFiles: ['src/server.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.impactUnknown, true);
});

test('unknown running impact remains observable without becoming a project lock', () => {
  const decision = decideQueueParallelConflict({
    conservativeUnknown: true,
    candidate: {
      id: 10,
      content: 'Edit src/queue.js',
      preflight: { directFiles: ['src/queue.js'] },
    },
    runningRows: [{
      id: 11,
      promptNumber: 5841,
      content: 'Refine prompt review',
      preflight: { status: 'unavailable', likelyFiles: [] },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.impactUnknown, true);
});

test('report adjudication without indexed impact does not hold an isolated launch', () => {
  const decision = decideQueueParallelConflict({
    conservativeUnknown: true,
    candidate: { id: 10, content: 'No indexed impact yet' },
    runningRows: [{
      id: 11,
      promptNumber: 1051,
      content: 'Finished work; report is being checked',
      awaitingReportAdjudication: true,
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.impactUnknown, true);
});

test('shared-tree queue conflict helper still allows known non-overlapping files', () => {
  const decision = decideQueueParallelConflict({
    conservativeUnknown: true,
    candidate: {
      id: 10,
      content: 'Edit src/queue.js',
      preflight: { directFiles: ['src/queue.js'] },
    },
    runningRows: [{
      id: 11,
      content: 'Edit src/routes/settings.js',
      preflight: { directFiles: ['src/routes/settings.js'] },
    }],
  });

  assert.equal(decision.blocked, false);
});

test('only excluded impact remains unknown and fails open for isolated runs', () => {
  const decision = decideQueueParallelConflict({
    conservativeUnknown: true,
    projectRoot: '/projects/blc',
    conventions: { excludedPathPatterns: ['.wrangler/**', 'context/audits/**', 'node_modules/**'] },
    candidate: { content: 'Refresh cache', preflight: { status: 'ready', likelyFiles: ['.wrangler/cache/a.json', 'context/audits/audit.json'] } },
    runningRows: [{ id: 11, promptNumber: 1081, content: 'Edit app', preflight: { likelyFiles: ['www/app.js'] } }],
  });
  assert.equal(decision.blocked, false);
  assert.equal(decision.impactUnknown, true);
});

test('mis-rooted files outside the prompt project do not create overlap', () => {
  const decision = decideQueueParallelConflict({
    projectRoot: '/projects/blc',
    candidate: { preflight: { likelyFiles: ['/Users/sivants/code-orbit/www/app.js'] } },
    runningRows: [{ id: 11, preflight: { likelyFiles: ['www/app.js'] } }],
  });
  assert.equal(decision.blocked, false);
  assert.equal(decision.candidateFiles.length, 0);
});

test('legacy one-shot override is unnecessary because overlap is warning-only', () => {
  const base = {
    candidate: { preflight: { likelyFiles: ['www/app.js'] } },
    runningRows: [{ id: 11, promptNumber: 1088, preflight: { likelyFiles: ['www/app.js'] } }],
  };
  const held = decideQueueParallelConflict(base);
  const override = decideQueueParallelConflict({
    ...base,
    candidate: {
      ...base.candidate,
      parallelGuardOverride: { oneShot: true, actor: 'local_user', timestamp: '2026-07-28T00:00:00.000Z', guardReason: held.reason },
    },
  });
  assert.equal(held.blocked, false);
  assert.equal(held.expectConflict, true);
  assert.equal(override.blocked, false);
  assert.equal(override.expectConflict, true);
});

test('queue conflict helper bypass switches disable concrete-file blocking', () => {
  const input = {
    candidate: { preflight: { directFiles: ['src/queue.js'] } },
    runningRows: [{ id: 11, preflight: { directFiles: ['src/queue.js'] } }],
  };

  assert.equal(decideQueueParallelConflict({ ...input, envDisabled: true }).blocked, false);
  assert.equal(decideQueueParallelConflict({ ...input, settingDisabled: true }).blocked, false);
});

test('queue conflict helper does not block a large shared file with different symbols', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      content: 'Edit src/server.js queue conflict decision',
      preflight: {
        directFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_queueParallelConflictDecision')],
      },
    },
    runningRows: [{
      id: 11,
      content: 'Edit src/server.js overlap helper',
      preflight: {
        editedFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
      },
    }],
  });

  assert.equal(decision.blocked, false);
});

test('share server.js with different symbols → spawn allowed', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: {
      status: 'ready',
      likelyFiles: ['src/server.js'],
      likelySymbols: [scoped('src/server.js', '_queueParallelConflictDecision')],
    },
    runningPreflights: [{
      id: 2,
      preflight: {
        likelyFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
      },
    }],
  }), false);
});

test('share server.js with same symbol → spawn blocked', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: {
      status: 'ready',
      likelyFiles: ['src/server.js'],
      likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
    },
    runningPreflights: [{
      id: 2,
      preflight: {
        likelyFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
      },
    }],
  }), true);
});

test('share a small file → spawn blocked without symbol proof', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: {
      status: 'ready',
      likelyFiles: ['src/routes/settings.js'],
      likelySymbols: [scoped('src/routes/settings.js', 'saveSettings')],
    },
    runningPreflights: [{
      id: 2,
      preflight: {
        likelyFiles: ['src/routes/settings.js'],
        likelySymbols: [scoped('src/routes/settings.js', 'loadSettings')],
      },
    }],
  }), true);
});

test('large shared file with one side missing symbols → spawn blocked', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: {
      status: 'ready',
      likelyFiles: ['src/server.js'],
      likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
    },
    runningPreflights: [{
      id: 2,
      preflight: {
        likelyFiles: ['src/server.js'],
        likelySymbols: [],
      },
    }],
  }), true);
});

test('no shared files → spawn allowed with scoped symbols', () => {
  assert.equal(decideBlastRadiusOverlap({
    candidatePreflight: {
      status: 'ready',
      likelyFiles: ['src/server.js'],
      likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
    },
    runningPreflights: [{
      id: 2,
      preflight: {
        likelyFiles: ['src/queue.js'],
        likelySymbols: [scoped('src/queue.js', 'setPreflight')],
      },
    }],
  }), false);
});

test('queue conflict helper allows shared server.js with different symbols', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Fix src/server.js queue conflict decision',
      preflight: {
        likelyFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_queueParallelConflictDecision')],
      },
    },
    runningRows: [{
      id: 11,
      content: 'Fix src/server.js blast radius overlap',
      preflight: {
        likelyFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_hasBlastRadiusOverlap')],
      },
    }],
  });

  assert.equal(decision.blocked, false);
});

test('queue conflict helper warns on direct shared server.js when symbol narrowing lacks proof', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Fix src/server.js queue conflict decision',
      preflight: {
        directFiles: ['src/server.js'],
        likelyFiles: ['src/server.js'],
        likelySymbols: [scoped('src/server.js', '_queueParallelConflictDecision')],
      },
    },
    runningRows: [{
      id: 11,
      content: 'Fix src/server.js blast radius overlap',
      preflight: {
        likelyFiles: ['src/server.js'],
        likelySymbols: [],
      },
    }],
  });

  assert.equal(decision.blocked, false);
  assert.equal(decision.expectConflict, true);
  assert.equal(decision.warnings[0].source, 'parallel_overlap');
});

test('queue conflict helper hard-blocks only explicit Orbit-owned hard locks', () => {
  const decision = decideQueueParallelConflict({
    candidate: {
      id: 10,
      content: 'Fix src/chat.js',
      preflight: { directFiles: ['src/chat.js'], likelyFiles: ['src/chat.js'] },
    },
    runningRows: [],
    hardLocks: [{
      file: 'src/chat.js',
      files: ['src/chat.js'],
      promptNumber: '4648',
      source: 'file_lock',
    }],
  });

  assert.equal(decision.blocked, true);
  assert.equal(decision.hardLock, true);
  assert.match(decision.reason, /Waiting: this prompt is blocked by a hard lock on src\/chat\.js from #4648\./);
});

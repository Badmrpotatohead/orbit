// Run: node --test src/completion-projection.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjection, toViewEntry, computeNextPromptNumber, hasSubstantivePromptCommit, titleFromMessage } from './completion-projection.js';
import { buildTerminalCardCopy } from './completion-summary-resolver.js';

test('terminal card copy preserves an agent partial report over commit-attribution boilerplate', () => {
  const copy = buildTerminalCardCopy({
    state: 'WORK_NOT_COMMITTED',
    attributedCommit: 'abc',
    agentReport: { status: 'Partial', summary: 'X blocked by Y' },
    terminalReason: { state: 'WORK_NOT_COMMITTED', headline: 'Work not committed' },
  });
  assert.equal(copy.primary, 'Agent reported: X blocked by Y');
  assert.doesNotMatch(copy.primary, /may belong to another prompt/i);
  assert.equal(copy.agentStatus, 'Partial');
});

test('terminal card copy keeps an unpushed shipped report integrated but not published', () => {
  const copy = buildTerminalCardCopy({
    state: 'SHIPPED',
    attributedCommit: 'abcdef123456',
    agentReport: { status: 'Shipped', summary: 'Completed the change.' },
    canonicalVerdict: {
      terminalState: 'SHIPPED',
      commitEvidence: { hash: 'a'.repeat(40), attributed: true, reachable: true, authoritativeRef: 'registered-primary-checkout:HEAD' },
      publishState: 'COMMITTED_NOT_PUSHED',
    },
  });
  assert.equal(copy.primary, 'Integrated, not published · abcdef123456');
  assert.equal(copy.secondary, 'The work is on the canonical branch and is awaiting remote publication.');
  assert.equal(copy.action, 'publish');
});

test('legacy committed-not-pushed enum alone cannot manufacture Shipped copy', () => {
  const copy = buildTerminalCardCopy({
    state: 'COMMITTED_NOT_PUSHED',
    attributedCommit: 'abcdef123456',
  });
  assert.notEqual(copy.primary, 'Shipped');
});

test('completion-log auto-commit reachability ignores chores and recognizes substantive ownership', () => {
  const commits = [
    'chore: completion log for prompt #5038 [orbit-auto]',
    '[Orbit] Prompt #5038 - Stop projection cache stalls',
  ];
  assert.equal(hasSubstantivePromptCommit(commits, '5038'), true);
  assert.equal(hasSubstantivePromptCommit([commits[0]], '5038'), false);
  assert.equal(hasSubstantivePromptCommit(commits, '5039'), false);
});

test('DB-only terminal rows render as queue-stub records with sanitized fields', () => {
  const entries = buildProjection({
    commits: [],
    promptRows: [{
      id: 10,
      prompt_number: '3604',
      status: 'failed',
      content: '[Orbit] Prompt #3604 - Show failed completions\ncomplexity: medium',
      started_at: '2026-06-17T07:29:00.000Z',
      completed_at: '2026-06-17 07:30:37',
      error: 'Agent exited with code 1',
      reported_commit_hash: 'abcdef1234567890',
      // Old rows may still carry the retired apollo_autopsy column (#8579).
      apollo_autopsy: JSON.stringify({ status: 'done', writeup: 'retired autopsy text' }),
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'queue-stub');
  assert.equal(entries[0].commit, 'abcdef1234567890');
  assert.equal(entries[0].date, '2026-06-17T07:30:37.000Z');
  assert.match(entries[0].description, /Show failed completions/);
  assert.equal('apolloAutopsy' in entries[0], false);

  const view = toViewEntry(entries[0]);
  assert.equal(view.status, '❌ Failed');
  assert.equal(view.source, 'queue-stub');
});

test('git-backed rows win over DB-only rows for the same prompt number', () => {
  const entries = buildProjection({
    commits: [{
      hash: '1111111222222233333334444444555555566666',
      shortHash: '1111111',
      committedAt: '2026-06-17T07:31:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #3604 - Real ship',
    }],
    promptRows: [{
      id: 10,
      prompt_number: '3604',
      status: 'failed',
      content: '[Orbit] Prompt #3604 - Failed attempt',
      completed_at: '2026-06-17T07:30:37.000Z',
      reported_commit_hash: 'abcdef1234567890',
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'orbit-prompt');
  assert.equal(entries[0].commit, '1111111222222233333334444444555555566666');
});

test('missing_visual_evidence metadata surfaces as a projection flag on a git-backed ship', () => {
  const entries = buildProjection({
    commits: [{
      hash: '3333333444444455555556666666777777788888',
      shortHash: '3333333',
      committedAt: '2026-06-17T07:31:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4719 - Reskin settings panel',
      files: ['src/dashboard.html'],
    }],
    promptRows: [{
      id: 47,
      prompt_number: '4719',
      status: 'completed',
      content: '[Orbit] Prompt #4719 - Reskin settings panel',
      completed_at: '2026-06-17T07:31:00.000Z',
      metadata: JSON.stringify({ notes: 'Reskinned the panel.', missing_visual_evidence: true }),
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'orbit-prompt');
  assert.ok(entries[0].flags.includes('missing_visual_evidence'), 'flag should be present on entry');
  const view = toViewEntry(entries[0]);
  assert.ok(view.flags.includes('missing_visual_evidence'), 'flag should survive toViewEntry');
});

test('no missing_visual_evidence flag when metadata does not set it', () => {
  const entries = buildProjection({
    commits: [{
      hash: '4444444555555566666667777777888888899999',
      shortHash: '4444444',
      committedAt: '2026-06-17T07:31:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4720 - Backend fix',
      files: ['src/server.js'],
    }],
    promptRows: [{
      id: 48,
      prompt_number: '4720',
      status: 'completed',
      content: '[Orbit] Prompt #4720 - Backend fix',
      completed_at: '2026-06-17T07:31:00.000Z',
      metadata: JSON.stringify({ notes: 'Fixed it.' }),
    }],
  });
  assert.equal(entries[0].flags.includes('missing_visual_evidence'), false);
});

test('completion projection sort is stable by completed_at then prompt_number', () => {
  const entries = buildProjection({
    commits: [],
    promptRows: [
      { id: 1, prompt_number: '3601', status: 'partial', content: '#3601 - one', completed_at: '2026-06-17T07:30:00.000Z' },
      { id: 2, prompt_number: '3603', status: 'partial', content: '#3603 - three', completed_at: '2026-06-17T07:30:00.000Z' },
      { id: 3, prompt_number: '3602', status: 'partial', content: '#3602 - two', completed_at: '2026-06-17T07:31:00.000Z' },
    ],
  });

  assert.deepEqual(entries.map(e => e.number), ['3602', '3603', '3601']);
});

test('DB report_summary feeds projection notes when metadata notes are absent', () => {
  const entries = buildProjection({
    commits: [{
      hash: '2222222333333344444445555555666666677777',
      shortHash: '2222222',
      committedAt: '2026-06-17T07:31:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #3610 - Report summary ship',
    }],
    promptRows: [{
      id: 11,
      prompt_number: '3610',
      status: 'completed',
      content: '[Orbit] Prompt #3610 - Report summary ship',
      completed_at: '2026-06-17T07:30:37.000Z',
      report_summary: 'Completion report text from the queue row.',
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].notes, 'Completion report text from the queue row.');
  assert.equal(entries[0].fieldNotes.authorType, 'agent');
  assert.equal(entries[0].fieldNotes.humanWritten, false);
  assert.equal(entries[0].fieldNotes.trustMarker, 'Agent-written');

  const view = toViewEntry(entries[0]);
  assert.equal(view.fieldNotes.source, 'queue-report');
});

test('retry rows use assignedNumber so their agent report remains visible', () => {
  const entries = buildProjection({
    commits: [{
      hash: '2323232333333344444445555555666666677777',
      shortHash: '2323232',
      committedAt: '2026-06-17T07:31:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #3611 - Retry report ship',
    }],
    promptRows: [{
      id: 12,
      prompt_number: null,
      authoritative_prompt_number: null,
      status: 'completed',
      content: '[Orbit] Prompt #3611 - Retry report ship',
      completed_at: '2026-06-17T07:30:37.000Z',
      report_summary: 'Agent note from the retry row.',
      metadata: JSON.stringify({ assignedNumber: '3611' }),
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].number, '3611');
  assert.equal(entries[0].notes, 'Agent note from the retry row.');
  assert.equal(entries[0].fieldNotes.authorType, 'agent');
});

test('manual commit bodies are not broadcast as completion notes', () => {
  const entries = buildProjection({
    commits: [{
      hash: '7777777888888899999990000000111111122222',
      shortHash: '7777777',
      committedAt: '2026-06-17T07:31:00.000Z',
      author: 'Casey',
      message: 'Manual production note',
      body: 'Notes: Human observation from the deploy console.',
    }],
    promptRows: [],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'manual');
  assert.equal(entries[0].description, 'Manual production note');
  assert.equal(entries[0].notes, null);
  assert.equal(entries[0].fieldNotes, null);

  const view = toViewEntry(entries[0]);
  assert.equal(view.notes, null);
  assert.equal(view.displaySummary, null);
});

test('commit subjects retain meaningful text while dropping conventional prefixes and trailing markers', () => {
  assert.equal(
    titleFromMessage('security(exec_shell): reject node code-eval flags — RCE bypass [vercel skip]'),
    'reject node code-eval flags — RCE bypass',
  );
  assert.equal(titleFromMessage('chore: update completion cache [orbit-auto]'), 'update completion cache');
});

test('suffixed commit-body notes do not merge into placeholder base entries', () => {
  const entries = buildProjection({
    commits: [
      {
        hash: '3333333444444455555556666666777777788888',
        shortHash: '3333333',
        committedAt: '2026-06-17T07:31:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #3620 - Base ship',
      },
      {
        hash: '4444444555555566666667777777888888899999',
        shortHash: '4444444',
        committedAt: '2026-06-17T07:32:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #3620a - Completion notes workaround',
        body: 'Real notes from the suffixed workaround entry.',
      },
    ],
    promptRows: [{
      id: 12,
      prompt_number: '3620',
      status: 'completed',
      content: '[Orbit] Prompt #3620 - Base ship',
      completed_at: '2026-06-17T07:31:37.000Z',
      report_summary: '[Agent did not produce a structured completion report]',
    }],
  });

  assert.deepEqual(entries.map(e => e.number), ['3620']);
  assert.match(entries[0].notes, /^Deterministic note: Shipped /);
  assert.equal(/Real notes from the suffixed workaround entry/.test(entries[0].notes), false);
});

test('suffixed entry does not overwrite real base notes', () => {
  const entries = buildProjection({
    commits: [
      {
        hash: '5555555666666677777778888888999999900000',
        shortHash: '5555555',
        committedAt: '2026-06-17T07:31:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #3630 - Base ship',
      },
      {
        hash: '6666666777777788888889999999000000011111',
        shortHash: '6666666',
        committedAt: '2026-06-17T07:32:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #3630a - Completion notes workaround',
        body: 'Suffix notes should stay separate.',
      },
    ],
    promptRows: [{
      id: 13,
      prompt_number: '3630',
      status: 'completed',
      content: '[Orbit] Prompt #3630 - Base ship',
      completed_at: '2026-06-17T07:31:37.000Z',
      report_summary: 'Real base notes.',
    }],
  });

  assert.deepEqual(entries.map(e => e.number), ['3630a', '3630']);
  assert.equal(entries.find(e => e.number === '3630').notes, 'Real base notes.');
});

test('four duplicate prompt tags suppress to the newest substantive canonical entry', () => {
  const entries = buildProjection({
    commits: [
      {
        hash: 'aaaaaaaabbbbbbbbccccccccddddddddeeeeeeee',
        shortHash: 'aaaaaaaa',
        committedAt: '2026-06-17T10:09:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #4410 - completion log for prompt #4410',
        files: ['COMPLETION_LOG.archive.md'],
      },
      {
        hash: '2222222233333333444444445555555566666666',
        shortHash: '22222222',
        committedAt: '2026-06-17T10:05:00.000Z',
        author: 'Mac Node',
        message: '[Orbit] Prompt #4410 - Custom worlds get a DeepSeek-designed animated ambient scene',
        files: ['src/modules/qubic.js'],
      },
      {
        hash: 'bbbbbbbbccccccccddddddddeeeeeeeeffffffff',
        shortHash: 'bbbbbbbb',
        committedAt: '2026-06-17T10:03:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #4410 - completion log for prompt #4410',
        files: ['COMPLETION_LOG.archive.md'],
      },
      {
        hash: '9999999900000000111111112222222233333333',
        shortHash: '99999999',
        committedAt: '2026-06-17T10:02:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #4410a - Coordinator phase child remains distinct',
        files: ['src/coordinator.js'],
      },
      {
        hash: '1111111122222222333333334444444455555555',
        shortHash: '11111111',
        committedAt: '2026-06-17T10:00:00.000Z',
        author: 'PC',
        message: '[Orbit] Prompt #4410 - require dashboard approval after confirmation',
        files: ['src/server.js'],
      },
    ],
    promptRows: [
      {
        id: 90,
        prompt_number: '4410',
        status: 'completed',
        content: '[Orbit] Prompt #4410 - require dashboard approval after confirmation\ncomplexity: high',
        completed_at: '2026-06-17T10:01:00.000Z',
        reported_commit_hash: '1111111122222222333333334444444455555555',
        report_summary: 'Approval fix shipped from the PC queue.',
        metadata: JSON.stringify({ sourceNode: 'Windows PC' }),
      },
      {
        id: 91,
        prompt_number: '4410',
        status: 'completed',
        content: '[Orbit] Prompt #4410 - Custom worlds get a DeepSeek-designed animated ambient scene\ncomplexity: medium',
        completed_at: '2026-06-17T10:06:00.000Z',
        reported_commit_hash: '2222222233333333444444445555555566666666',
        report_summary: 'Animated ambient scene shipped from the Mac node.',
        metadata: JSON.stringify({ sourceNode: 'Mac Mini' }),
      },
    ],
  });

  const base = entries.find(e => e.number === '4410');
  assert.equal(entries.filter(e => e.number === '4410').length, 1);
  assert.equal(entries.some(e => e.number === '4410b'), false);
  assert.equal(base.description, 'Custom worlds get a DeepSeek-designed animated ambient scene');
  assert.equal(base.commit, '2222222233333333444444445555555566666666');
  assert.equal(base.notes, 'Animated ambient scene shipped from the Mac node.');
  assert.equal(base.sourceNode, 'Mac Mini');
  assert.deepEqual(base.secondary.map(s => s.shortCommit), ['11111111', 'aaaaaaaa', 'bbbbbbbb']);
  assert.equal(base.suppressedDuplicateCount, 1);
  assert.ok(base.flags.includes('suppressed-duplicate-tag'));
  assert.ok(!base.flags.includes('duplicate-tag'));

  const existingSuffix = entries.find(e => e.number === '4410a');
  assert.equal(existingSuffix.description, 'Coordinator phase child remains distinct');
  assert.equal(existingSuffix.commit, '9999999900000000111111112222222233333333');
});

test('single real commit with chore commits stays one clean entry with secondary chores', () => {
  const entries = buildProjection({
    commits: [
      {
        hash: 'ccccccccddddddddeeeeeeeeffffffff00000000',
        shortHash: 'cccccccc',
        committedAt: '2026-06-17T11:01:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #4412 - completion log for prompt #4412',
        files: ['COMPLETION_LOG.archive.md'],
      },
      {
        hash: 'ddddddddeeeeeeeeffffffff0000000011111111',
        shortHash: 'dddddddd',
        committedAt: '2026-06-17T11:00:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #4412 - Normal one-commit ship',
        files: ['src/server.js'],
      },
    ],
    promptRows: [],
  });

  assert.deepEqual(entries.map(e => e.number), ['4412']);
  assert.equal(entries[0].description, 'Normal one-commit ship');
  assert.equal(entries[0].secondary.length, 1);
  assert.equal(entries[0].secondary[0].chore, true);
  assert.ok(!entries[0].flags.includes('duplicate-tag'));
});

test('orbit-auto and completion_log chore commits do not count as duplicate prompt tags', () => {
  const entries = buildProjection({
    commits: [
      {
        hash: 'eeeeeeeeffffffff000000001111111122222222',
        shortHash: 'eeeeeeee',
        committedAt: '2026-07-03T12:03:00.000Z',
        author: 'Orbit',
        message: '[orbit-auto] chore: completion_log for prompt #4556 [vercel skip]',
        files: ['COMPLETION_LOG.md'],
      },
      {
        hash: 'ffffffff00000000111111112222222233333333',
        shortHash: 'ffffffff',
        committedAt: '2026-07-03T12:02:00.000Z',
        author: 'Orbit',
        message: 'chore: completion-log hash for prompt #4556 [vercel skip]',
        files: ['COMPLETION_LOG.archive.md'],
      },
      {
        hash: '3333333344444444555555556666666677777777',
        shortHash: '33333333',
        committedAt: '2026-07-03T12:00:00.000Z',
        author: 'PC',
        message: '[Orbit] Prompt #4556 - Real ship',
        files: ['src/server.js'],
      },
    ],
    promptRows: [],
  });

  assert.deepEqual(entries.map(e => e.number), ['4556']);
  assert.equal(entries[0].commit, '3333333344444444555555556666666677777777');
  assert.equal(entries[0].secondary.length, 2);
  assert.ok(entries[0].secondary.every(s => s.chore === true));
  assert.ok(!entries[0].flags.includes('duplicate-tag'));
});

test('git-backed shipped rows normalize stale failed terminal reasons', () => {
  const entries = buildProjection({
    commits: [{
      hash: '1234567890abcdef1234567890abcdef12345678',
      shortHash: '12345678',
      committedAt: '2026-07-05T12:00:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4635 - Normalize finalization',
      files: ['src/completion-projection.js'],
    }],
    promptRows: [{
      id: 4635,
      prompt_number: '4635',
      status: 'failed',
      content: '[Orbit] Prompt #4635 - Normalize finalization',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'Failed: exited 1', evidence: { exitCode: 1 } }),
      report_summary: 'Implemented deterministic finalization.',
    }],
  });

  const entry = entries[0];
  const view = toViewEntry(entry);
  assert.equal(entry.status, 'completed');
  assert.equal(entry.finalState, 'SHIPPED');
  assert.equal(view.status, '✅ Shipped');
  assert.equal(view.finalState, 'SHIPPED');
  assert.equal(view.terminalReason.state, 'SHIPPED');
  assert.equal(view.originalTerminalReason.state, 'FAILED');
  assert.notEqual(view.terminalReason.state, 'FAILED');
});

test('completed-unverified rows stay consistent across projection and view', () => {
  const reason = {
    state: 'COMPLETED_UNVERIFIED',
    headline: 'Completed unverified — audit artifact recovered from result file',
    evidence: { exitCode: 1, exitCodeDiagnosticOnly: true },
  };
  const entries = buildProjection({
    commits: [],
    promptRows: [{
      id: 8302,
      prompt_number: '4643',
      status: 'completed',
      content: '[Orbit] Prompt #4643 - Registry reconciliation audit',
      expected_outcome: 'none',
      terminal_reason: JSON.stringify(reason),
      report_summary: 'Completed the read-only registry reconciliation audit.',
      reported_commit_hash: '24505915634152fe56dbf6dffab88c3e0ca85e0a',
      commit_verified_hash: '24505915634152fe56dbf6dffab88c3e0ca85e0a',
    }],
  });

  assert.equal(entries.length, 1);
  const view = toViewEntry(entries[0]);
  assert.equal(entries[0].status, 'completed');
  assert.equal(entries[0].finalState, 'COMPLETED_UNVERIFIED');
  assert.equal(view.status, 'Completed - unverified');
  assert.equal(view.finalState, 'COMPLETED_UNVERIFIED');
  assert.equal(view.terminalReason.state, 'COMPLETED_UNVERIFIED');
  assert.doesNotMatch(String(view.notes || ''), /no live agent process|no commit landed/i);
  assert.doesNotMatch(String(view.status || ''), /Failed/i);
});

test('template-leaked report notes are ignored on shipped commit rows', () => {
  const entries = buildProjection({
    commits: [{
      hash: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
      shortHash: 'abcdefab',
      committedAt: '2026-07-05T12:05:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4636 - Commit-derived safe summary',
      files: ['src/completion-log.js'],
    }],
    promptRows: [{
      id: 4636,
      prompt_number: '4636',
      status: 'failed',
      content: '[Orbit] Prompt #4636 - Commit-derived safe summary',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'stale failure' }),
      report_summary: [
        'STATUS: Shipped (Write exactly one of: Shipped, Partial, or Failed; no brackets)',
        'SUMMARY: Implement feature X and fix bug Y',
        'FILES: src/components/Button.jsx, src/utils/helpers.js',
        'COMMIT: 8a4b2c1d',
      ].join('\n'),
    }],
  });

  const view = toViewEntry(entries[0]);
  assert.equal(view.status, '✅ Shipped');
  assert.equal(view.terminalReason.state, 'SHIPPED');
  assert.match(view.notes, /^Deterministic note: Shipped /);
  assert.doesNotMatch(String(view.notes || ''), /Implement feature X|Button\.jsx|8a4b2c1d|no brackets/i);
});

test('no-commit template report cannot mark commit-expected work shipped', () => {
  const entries = buildProjection({
    commits: [],
    promptRows: [{
      id: 4637,
      prompt_number: '4637',
      status: 'completed',
      content: '[Orbit] Prompt #4637 - No implementation commit',
      expected_outcome: 'commit',
      report_summary: [
        'STATUS: Shipped',
        'SUMMARY: Implement feature X and fix bug Y',
        'FILES: src/components/Button.jsx, src/utils/helpers.js',
        'COMMIT: 8a4b2c1d',
      ].join('\n'),
    }],
  });

  const view = toViewEntry(entries[0]);
  assert.ok(view.status.includes('Failed'));
  assert.doesNotMatch(view.status, /Shipped/);
  assert.equal(view.commit, null);
  assert.doesNotMatch(String(view.notes || ''), /Implement feature X|Button\.jsx|8a4b2c1d/i);
});

test('bookkeeping-only commits do not ship commit-expected rows', () => {
  const entries = buildProjection({
    commits: [{
      hash: 'feedfeedfeedfeedfeedfeedfeedfeedfeedfeed',
      shortHash: 'feedfeed',
      committedAt: '2026-07-05T12:10:00.000Z',
      author: 'Orbit',
      message: '[orbit-auto] chore: completion_log for prompt #4638 [vercel skip]',
      files: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
    }],
    promptRows: [{
      id: 4638,
      prompt_number: '4638',
      status: 'completed',
      content: '[Orbit] Prompt #4638 - Bookkeeping only',
      expected_outcome: 'commit',
    }],
  });

  const view = toViewEntry(entries[0]);
  assert.equal(view.commit, null);
  assert.doesNotMatch(view.status, /Shipped/);
});

test('artifact-only audit commit does not ship commit-expected stopped rows', () => {
  const entries = buildProjection({
    commits: [{
      hash: '4631463146314631463146314631463146314631',
      shortHash: '46314631',
      committedAt: '2026-07-05T13:00:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4631 - Completion audit watch projection lock',
      files: ['context/audits/audit-4631-completion-audit-watch-projection-lock.md'],
    }],
    promptRows: [{
      id: 4631,
      prompt_number: '4631',
      status: 'failed',
      content: '[Orbit] Prompt #4631 - Completion audit watch projection lock',
      expected_outcome: 'commit',
      report_summary: 'Stopped before implementation due to overlap stop conditions.',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'Stopped before implementation' }),
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'queue-stub');
  assert.equal(entries[0].commit, '4631463146314631463146314631463146314631');
  assert.equal(entries[0].hasImplementationCommit, false);
  assert.ok(entries[0].flags.includes('artifact-only-commit'));
  assert.ok(entries[0].flags.includes('stopped-before-implementation'));
  assert.ok(entries[0].flags.includes('no-implementation-files'));
  assert.deepEqual(entries[0].changedFiles, ['context/audits/audit-4631-completion-audit-watch-projection-lock.md']);
  assert.match(entries[0].notes, /Stopped before implementation\nArtifact-only commit\nNo implementation files changed/);

  const view = toViewEntry(entries[0]);
  assert.equal(view.commit, '4631463146314631463146314631463146314631');
  assert.doesNotMatch(view.status, /Shipped/);
});

test('artifact-only notes distinguish expected documents from missing implementation', () => {
  const entries = buildProjection({
    commits: [
      {
        hash: '6842684268426842684268426842684268426842',
        shortHash: '68426842',
        committedAt: '2026-08-30T10:00:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #6842 — Investigation document',
        files: ['context/audits/6842-investigation.md'],
      },
      {
        hash: '6843684368436843684368436843684368436843',
        shortHash: '68436843',
        committedAt: '2026-08-30T10:01:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #6843 — Implementation without code',
        files: ['context/audits/6843-run.md'],
      },
      {
        hash: '6844684468446844684468446844684468446844',
        shortHash: '68446844',
        committedAt: '2026-08-30T10:02:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #6844 — Stopped implementation',
        files: ['context/audits/6844-run.md'],
      },
      {
        hash: '6845684568456845684568456845684568456845',
        shortHash: '68456845',
        committedAt: '2026-08-30T10:03:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #6845 — Normal implementation',
        files: ['src/example.js'],
      },
    ],
    promptRows: [
      {
        id: 6842,
        prompt_number: '6842',
        status: 'completed',
        content: '[Orbit] Prompt #6842 — Investigation document',
        expected_outcome: 'file_write',
        report_summary: 'Produced the investigation document.',
      },
      {
        id: 6843,
        prompt_number: '6843',
        status: 'failed',
        content: '[Orbit] Prompt #6843 — Implementation without code',
        expected_outcome: 'commit',
        report_summary: 'The run ended without a qualifying commit.',
      },
      {
        id: 6844,
        prompt_number: '6844',
        status: 'failed',
        content: '[Orbit] Prompt #6844 — Stopped implementation',
        expected_outcome: 'commit',
        report_summary: 'Stopped before implementation.',
        terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'Stopped before implementation' }),
      },
      {
        id: 6845,
        prompt_number: '6845',
        status: 'completed',
        content: '[Orbit] Prompt #6845 — Normal implementation',
        expected_outcome: 'commit',
        report_summary: 'Implemented the requested change.',
      },
    ],
  });

  const notesByNumber = new Map(entries.map(entry => [entry.number, entry.notes]));
  assert.equal(
    notesByNumber.get('6842'),
    'Artifact-only commit\nProduced: context/audits/6842-investigation.md\nNo code change was expected\n\nProduced the investigation document.',
  );
  assert.equal(
    notesByNumber.get('6843'),
    'Artifact-only commit\nNo implementation files changed\n\nThe run ended without a qualifying commit.',
  );
  assert.equal(
    notesByNumber.get('6844'),
    'Stopped before implementation\nArtifact-only commit\nNo implementation files changed\n\nStopped before implementation.',
  );
  assert.equal(notesByNumber.get('6845'), 'Implemented the requested change.');
});

test('stopped report with implementation-looking commit is flagged as projection conflict', () => {
  const entries = buildProjection({
    commits: [{
      hash: '4635463546354635463546354635463546354635',
      shortHash: '46354635',
      committedAt: '2026-07-05T13:05:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4635 - Normalize finalization',
      files: ['src/queue-finalization.js', 'src/completion-projection.js'],
    }],
    promptRows: [{
      id: 4635,
      prompt_number: '4635',
      status: 'failed',
      content: '[Orbit] Prompt #4635 - Normalize finalization',
      expected_outcome: 'commit',
      report_summary: 'Stopped before editing. No files were changed.',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'No files were changed' }),
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'queue-stub');
  assert.equal(entries[0].commit, '4635463546354635463546354635463546354635');
  assert.equal(entries[0].hasImplementationCommit, false);
  assert.ok(entries[0].flags.includes('projection-conflict'));
  const view = toViewEntry(entries[0]);
  assert.doesNotMatch(view.status, /Shipped/);
  assert.equal(view.finalState, 'FAILED');
});

test('intentional file_write artifact commit can ship when it matches outcome_paths', () => {
  const entries = buildProjection({
    commits: [{
      hash: '7777777788888888999999990000000011111111',
      shortHash: '77777777',
      committedAt: '2026-07-05T13:10:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4640 - Write audit artifact',
      files: ['context/audits/audit-4640-example.md'],
    }],
    promptRows: [{
      id: 4640,
      prompt_number: '4640',
      status: 'completed',
      content: '[Orbit] Prompt #4640 - Write audit artifact',
      expected_outcome: 'file_write',
      outcome_paths: JSON.stringify(['context/audits/audit-4640-example.md']),
      report_summary: 'Wrote the requested audit artifact.',
    }],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'orbit-prompt');
  assert.equal(entries[0].status, 'completed');
  assert.equal(entries[0].hasImplementationCommit, true);
  assert.equal(toViewEntry(entries[0]).status, '✅ Shipped');
});

test('duplicate cancelled stubs do not alter shipped projection or next number', () => {
  const entries = buildProjection({
    commits: [{
      hash: '9999999988888888777777776666666655555555',
      shortHash: '99999999',
      committedAt: '2026-07-05T12:20:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #4639 - Real implementation',
      files: ['src/server.js'],
    }],
    promptRows: [
      {
        id: 9001,
        prompt_number: '4639',
        status: 'completed',
        content: '[Orbit] Prompt #4639 - Real implementation',
        completed_at: '2026-07-05T12:20:30.000Z',
      },
      {
        id: 9002,
        prompt_number: '4639',
        status: 'cancelled',
        content: '[Orbit] Prompt #4639 - Real implementation duplicate',
        completed_at: '2026-07-05T12:21:00.000Z',
      },
    ],
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].queueRowId, 9001);
  assert.equal(entries[0].status, 'completed');
  assert.equal(entries[0].commit, '9999999988888888777777776666666655555555');
  assert.equal(computeNextPromptNumber(entries), 4640);
});

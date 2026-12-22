import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createToolExecutor } from '../src/tools.js';

async function withProject(fn) {
  const projectPath = await mkdtemp(join(tmpdir(), 'orbit-get-completions-6908-'));
  try {
    await writeFile(join(projectPath, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
    return await fn(projectPath);
  } finally {
    await rm(projectPath, { recursive: true, force: true });
  }
}

function projectionEntry(number, { matchesSearch = false } = {}) {
  const deepEvidence = {
    commit: 'abcdef0123456789',
    shortHash: 'abcdef01',
    publish: { integrationMethod: 'fast_forward', postPublishAssertions: { passed: true } },
    authoritativePublication: { integrationMethod: 'fast_forward', receipts: [{ id: 'large-receipt' }] },
    lookupResult: { git: { commits: Array.from({ length: 20 }, () => ({ hash: 'abcdef0123456789' })) } },
  };
  return {
    number: String(number),
    description: `${matchesSearch ? 'needle' : 'ordinary'} completion ${number}`,
    status: '✅ Shipped',
    finalState: 'SHIPPED',
    commit: 'abcdef0123456789',
    commitDisplay: { state: 'verified', hash: 'abcdef0123456789', provenance: { hash: '1234567' } },
    date: '2026-08-30',
    reportSummary: 'x'.repeat(5000),
    notes: 'short completion note',
    flags: ['verified-owned-task-commit'],
    terminalReason: { state: 'SHIPPED', headline: 'Shipped and integrated', evidence: deepEvidence },
  };
}

test('historical and corrected completion lookups resolve the same work (#8434)', async () => {
  await withProject(async projectPath => {
    await mkdir(join(projectPath, 'context'));
    await writeFile(join(projectPath, 'context/prompt-number-corrections.json'), JSON.stringify({
      schemaVersion: 1, project: 'orbit', corrections: [{id:'repair',type:'renumber',from:'8409',to:'7975',identity:{labels:['8409'],assignmentUuids:['original-work']}}],
    }));
    const entries=[{number:'7975',description:'original work',status:'✅ Shipped',commit:'abcdef0123456789',notes:'original evidence'}];
    const execute=createToolExecutor({projects:{orbit:{path:projectPath,completion_log:'COMPLETION_LOG.md'}}},{getCompletionEntries:async()=>entries,getProjectionViewEntries:async()=>entries});
    for(const number of ['8409','7975']) {
      const list=await execute('orbit_get_completions',{project:'orbit',number});
      assert.equal(list.entries.length,1);assert.equal(list.entries[0].number,'7975');assert.equal(list.entries[0].commit,entries[0].commit);
      const full=await execute('orbit_get_completion_full',{project:'orbit',number});
      assert.equal(full.entry.number,'7975');assert.equal(full.entry.notes,'original evidence');
    }
  });
});

test('Apollo completion tool awaits projection data and returns 20 compact entries', async () => {
  await withProject(async (projectPath) => {
    const rawEntries = Array.from({ length: 20 }, (_, index) => ({
      number: String(200 - index),
      description: `completion ${200 - index}`,
      status: '✅ Shipped',
      commit: 'abcdef0123456789',
      date: '2026-08-30',
      notes: 'short completion note',
    }));
    let projectionCalls = 0;
    const execute = createToolExecutor(
      { projects: { orbit: { path: projectPath, completion_log: 'COMPLETION_LOG.md' } } },
      {
        getCompletionEntries: async () => rawEntries,
        getProjectionViewEntries: async () => {
          projectionCalls += 1;
          return rawEntries.map((entry) => projectionEntry(entry.number));
        },
      },
    );

    const result = await execute('orbit_get_completions', { project: 'orbit', count: 20 });
    assert.equal(projectionCalls, 1);
    assert.equal(result.entries.length, 20);
    assert.ok(JSON.stringify(result).length <= 10_000, 'compact result must fit the transport limit');

    const entry = result.entries[0];
    assert.deepEqual(Object.keys(entry).sort(), [
      'commit', 'commitDisplay', 'date', 'description', 'finalState', 'flags', 'notes',
      'notesTruncated', 'number', 'reportSummary', 'status', 'terminalReason',
    ]);
    assert.equal(entry.commit, 'abcdef0123456789');
    assert.equal(entry.commitDisplay.state, 'verified');
    assert.equal(entry.finalState, 'SHIPPED');
    assert.equal(entry.terminalReason.state, 'SHIPPED');
    assert.deepEqual(entry.terminalReason.evidence, {
      commit: 'abcdef0123456789',
      shortHash: 'abcdef01',
      integrationMethod: 'fast_forward',
    });
    assert.equal(entry.terminalReason.evidence.lookupResult, undefined);
    assert.equal(entry.notesTruncated, true);
  });
});

test('Apollo completion search returns every match up to count and full lookup stays untruncated', async () => {
  await withProject(async (projectPath) => {
    const rawEntries = Array.from({ length: 30 }, (_, index) => ({
      number: String(300 - index),
      description: `completion ${300 - index}`,
      status: '✅ Shipped',
      commit: 'abcdef0123456789',
      date: '2026-08-30',
      notes: index < 10 ? 'needle result' : 'other result',
    }));
    const execute = createToolExecutor(
      { projects: { orbit: { path: projectPath, completion_log: 'COMPLETION_LOG.md' } } },
      {
        getCompletionEntries: async () => rawEntries,
        getProjectionViewEntries: async () => rawEntries.map((entry, index) => projectionEntry(entry.number, { matchesSearch: index < 10 })),
      },
    );

    const searchResult = await execute('orbit_get_completions', { project: 'orbit', count: 60, search: 'needle' });
    assert.equal(searchResult.entries.length, 10);
    assert.equal(searchResult.total_scanned, 30);

    const fullNotes = 'untruncated '.repeat(500);
    await writeFile(join(projectPath, 'COMPLETION_LOG.md'), [
      '## PROMPT #301 — Full detail',
      '**Status:** ✅ Shipped',
      '**Commit:** abcdef0123456789',
      '**Date:** 2026-08-30',
      `**Notes:** ${fullNotes}`,
      '',
    ].join('\n'), 'utf8');
    const fullResult = await execute('orbit_get_completion_full', { project: 'orbit', number: '301' });
    assert.equal(fullResult.entry.notes, fullNotes.trim());
  });
});

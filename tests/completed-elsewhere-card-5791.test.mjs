import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import actionPolicy from '../src/modules/pipeline-action-policy.cjs';

const source = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
  'utf8',
);
const dashboardSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html'),
  'utf8',
);

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist in the desktop pipeline source`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return source.slice(match.index, index);
}

const evidenceLine = new Function(
  `${extractFunction('_rpCompletedElsewhereEvidence')}\n${extractFunction('_rpCompletedElsewhereEvidenceLine')}\nreturn _rpCompletedElsewhereEvidenceLine;`,
)();

test('completed-elsewhere cards explain the outcome and expose all contest actions', () => {
  assert.match(source, /Completed elsewhere/);
  assert.match(source, /This work was finished by something else/);
  assert.match(source, /View evidence/);
  assert.match(source, /Disagree — Re-queue/);
  assert.ok(source.includes('>Dismiss</button>'));
  assert.ok(source.includes('Resolved without direct evidence — review recommended.'));
  assert.equal(source.includes('>SUPERSEDED<'), false);
  assert.equal(source.includes('>Superseded<'), false);
  assert.ok(dashboardSource.includes('Completed elsewhere — re-queued as'));
  assert.ok(dashboardSource.includes('Disagree — Re-queue'));
  assert.ok(dashboardSource.includes('rpPipelineDismissFailed'));
  assert.equal(dashboardSource.includes('>SUPERSEDED<'), false);
  assert.equal(dashboardSource.includes('>Superseded<'), false);
});

test('stored commit and prompt evidence is rendered without invention', () => {
  assert.equal(
    evidenceLine({
      status: 'superseded',
      terminalReason: { evidence: { commit: '7c1e6a627', commitMessage: 'Ship the capability' } },
    }),
    'Fulfilled by commit 7c1e6a627 — Ship the capability',
  );
  assert.equal(
    evidenceLine({
      status: 'superseded',
      terminalReason: { evidence: 'completion-log', commit: '7c1e6a627' },
    }),
    'Fulfilled by commit 7c1e6a627 — commit message not recorded in the verdict.',
  );
  assert.equal(
    evidenceLine({ status: 'superseded', terminalReason: { evidence: { promptNumber: 5765 } } }),
    'Fulfilled by prompt #5765.',
  );
  assert.equal(
    evidenceLine({ status: 'superseded', terminalReason: { evidence: {} } }),
    'Resolved without direct evidence — review recommended.',
  );
});

test('superseded rows allow re-queue and produce approval-state clones', () => {
  assert.equal(actionPolicy.evaluatePipelineAction('requeue', {
    id: 'done-orbit-q10048',
    queueRowId: 10048,
    status: 'superseded',
  }).allowed, true);
  assert.match(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'queue.js'), 'utf8'),
    /completedElsewhere \? 'pending_approval' : 'pending'/);
});

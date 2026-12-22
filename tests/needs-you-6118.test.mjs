import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { buildNeedsYouEntries, buildNeedsYouInventory, needsYouCount } from '../src/needs-you.js';
import { isCountableQueueError } from '../src/queue.js';

function row(id, project, status, extra = {}) {
  return {
    id, project, status, prompt_number: String(6100 + id),
    content: `[${project}] Prompt #${6100 + id} — fixture ${id}`,
    created_at: `2026-08-08T00:${String(id).padStart(2, '0')}:00.000Z`,
    ...extra,
  };
}

test('#6118 fixture inventory includes every human decision exactly once with a reason and inline action', () => {
  const rows = [
    row(1, 'orbit', 'pending_approval'),
    row(2, 'orbit', 'verification_failed', { terminal_reason: JSON.stringify({ evidence: { verificationState: 'verification_failed' } }) }),
    row(3, 'orbit', 'finalizing_blocked', {
      terminal_reason: JSON.stringify({ headline: 'Conflicts in src/app.js', evidence: { conflictingPaths: ['src/app.js', 'src/checkout.js'], runBranch: 'run/q3' } }),
      run_commit_hash: '5f9c1b9e80a5',
    }),
    row(4, 'qubic', 'needs_input', { needs_input_question: 'Ship blue or green?' }),
  ];
  const incidents = [{
    id: 8, condition_id: 'canonical-worktree-dirty', instance_key: 'orbit:/repo', project: 'orbit',
    entity: 'orbit canonical checkout', diagnosis: 'Canonical checkout contains deliberate changes; automation declined to overwrite them.',
    metadata_json: JSON.stringify({ paths: ['src/app.js'], trackedPaths: ['src/app.js'] }), alarmed_at: '2026-08-08T01:00:00.000Z', cleared_at: null,
  }];
  const salvageRefsByProject = { qubic: [{ ref: 'refs/salvage/q55', fileCount: 2, staleBase: false }] };
  const inventory = buildNeedsYouInventory({
    rows, incidents, salvageRefsByProject,
    partialMasterStatesByQueueRowId: new Map([[2, { state: 'unintegrated', availability: 'loaded' }]]),
    // Pin the fixture's clock: #7472 folds week-old dirty checkouts, and this
    // incident is meant to be a fresh one.
    now: Date.parse('2026-08-08T02:00:00.000Z'),
  });
  const entries = inventory.needsYou;

  assert.deepEqual(entries.map(entry => entry.kind).sort(), [
    'autonomy_alarm', 'finalizing_blocked', 'needs_input', 'pending_approval', 'verification_failed',
  ].sort());
  assert.deepEqual(inventory.reference.map(entry => entry.kind), ['salvage_ref']);
  assert.equal(new Set(entries.map(entry => entry.key)).size, entries.length);
  for (const entry of entries) {
    assert.ok(entry.reason.length > 12, `${entry.key} reason`);
    assert.ok(entry.actions.length > 0, `${entry.key} action`);
  }
  const blocked = entries.find(entry => entry.kind === 'finalizing_blocked');
  assert.deepEqual(blocked.actions.map(action => action.type), ['retry-integration', 'supersede', 'open-preserved-branch']);
  assert.match(blocked.reason, /Prompt #6103 in orbit/);
  assert.match(blocked.reason, /src\/app\.js, src\/checkout\.js/);
  assert.match(blocked.reason, /5f9c1b9e80a5/);
  assert.deepEqual(entries.find(entry => entry.kind === 'pending_approval').actions.map(action => action.type), ['approve', 'cancel']);
  assert.deepEqual(entries.find(entry => entry.kind === 'verification_failed').actions.map(action => action.type), ['accept-verification', 'retry', 'supersede']);
  assert.match(entries.find(entry => entry.kind === 'needs_input').reason, /Ship blue or green/);
  assert.equal(entries.find(entry => entry.kind === 'needs_input').actions[0].type, 'answer-input');
  assert.equal(entries.find(entry => entry.kind === 'needs_input').actions[0].resume, true);
});

test('a stale approval refusal tells the operator to approve and never offers retry', () => {
  const inventory = buildNeedsYouInventory({
    rows: [row(61, 'orbit', 'pending_approval', {
      metadata: JSON.stringify({
        approvalChangeDecision: {
          message: 'Approval is needed because the approved execution subject changed: content. Review the change, then choose Approve & run.',
          changedFields: ['content'],
        },
      }),
    })],
  });
  const [entry] = inventory.needsYou;
  assert.equal(entry.conditionId, 'approval-subject-changed');
  assert.match(entry.reason, /Review the change, then choose Approve & run/);
  assert.deepEqual(entry.actions.map(action => action.type), ['approve', 'cancel']);
  assert.equal(entry.actions.some(action => action.type === 'retry' || action.type === 'reset'), false);
});

test('#6118 waiting belongs only when its dependency is awaiting approval', () => {
  const waiting = row(10, 'orbit', 'waiting', { depends_on: '6111' });
  const runningParent = row(11, 'orbit', 'running', { prompt_number: '6111' });
  assert.deepEqual(buildNeedsYouEntries({ rows: [waiting, runningParent] }), []);

  const approvalParent = { ...runningParent, status: 'pending_approval' };
  const inventory = buildNeedsYouInventory({ rows: [waiting, approvalParent] });
  assert.deepEqual(inventory.needsYou.map(entry => entry.queueRowId), [11]);
  const child = inventory.reference.find(entry => entry.queueRowId === 10);
  assert.match(child.reason, /needs your approval/i);
  assert.deepEqual(child.actions, []);
});

test('#6118 clean cross-project inventory has a trustworthy zero', () => {
  const rows = [row(20, 'orbit', 'running'), row(21, 'qubic', 'waiting', { depends_on: '6122' }), row(22, 'qubic', 'running', { prompt_number: '6122' })];
  assert.equal(needsYouCount({ rows, incidents: [], salvageRefsByProject: {} }), 0);
});

test('#6118 queue-backed AU1 alarm is deduplicated against its human-blocked row', () => {
  const rows = [row(30, 'orbit', 'finalizing_blocked')];
  const incidents = [{
    condition_id: 'finalizing-blocked', instance_key: 'q30:finalizing_blocked', project: 'orbit',
    entity: 'q30', diagnosis: 'still blocked', metadata_json: JSON.stringify({ queueRowId: 30 }),
    alarmed_at: '2026-08-08T02:00:00.000Z', cleared_at: null,
  }];
  const entries = buildNeedsYouEntries({ rows, incidents });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'finalizing_blocked');
});

test('#6223 studioanchor-store q579 gives the operator conflict evidence and only one Needs You home', () => {
  const blocked = {
    id: 579,
    project: 'studioanchor-store',
    status: 'finalizing_blocked',
    authoritative_prompt_number: '103',
    content: '[studioanchor-store] Prompt #103 — Store ticket feature',
    run_commit_hash: '5f9c1b9e80a5',
    terminal_reason: JSON.stringify({
      state: 'FINALIZING_BLOCKED',
      headline: "Couldn't add this work to the main project — its changes conflict with newer work. The run branch was kept safely for review.",
      evidence: {
        runBranch: 'run/q579',
        conflictingPaths: [
          'src/app/api/stripe/checkout/route.ts',
          'src/app/store/[slug]/success/OrderStatusPoller.tsx',
          'src/app/store/[slug]/success/page.tsx',
        ],
      },
    }),
  };
  const inventory = buildNeedsYouInventory({
    rows: [blocked],
    incidents: [{
      id: 579, condition_id: 'finalizing-blocked', instance_key: 'q579:finalizing_blocked',
      project: 'studioanchor-store', entity: 'q579', diagnosis: 'still blocked',
      metadata_json: JSON.stringify({ queueRowId: 579 }), alarmed_at: '2026-08-08T02:00:00.000Z', cleared_at: null,
    }],
  });
  assert.equal(inventory.needsYou.length, 1);
  assert.equal(inventory.reference.length, 0);
  assert.equal(isCountableQueueError(blocked), false, 'a blocked integration belongs only in Needs You, never error notifications');
  const [entry] = inventory.needsYou;
  assert.equal(entry.key, 'queue:studioanchor-store:579');
  assert.match(entry.reason, /Prompt #103 in studioanchor-store/);
  for (const path of JSON.parse(blocked.terminal_reason).evidence.conflictingPaths) assert.match(entry.reason, new RegExp(path.replace(/[.[\]\\]/g, '\\$&')));
  assert.match(entry.reason, /5f9c1b9e80a5/);
  assert.deepEqual(entry.actions.map(action => action.type), ['retry-integration', 'supersede', 'open-preserved-branch']);
  assert.deepEqual(buildNeedsYouInventory({ rows: [{ ...blocked, status: 'superseded' }] }).needsYou, []);
});

test('#6118 multiple projects aggregate into the same inventory', () => {
  const entries = buildNeedsYouEntries({ rows: [row(40, 'orbit', 'pending_approval'), row(41, 'qubic', 'needs_input')] });
  assert.deepEqual(new Set(entries.map(entry => entry.project)), new Set(['orbit', 'qubic']));
});

test('#6118 desktop surface and guarded action endpoints are wired to the canonical inventory', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const spawn = readFileSync(resolve('src/spawn/spawn-claude-code.js'), 'utf8');
  for (const marker of ['needs-you-nav', 'needs-you-badge', 'openNeedsYou()', 'needsYouRunAction', "fetch('/api/needs-you'"]) {
    assert.ok(dashboard.includes(marker), marker);
  }
  for (const action of ['approve', 'answer-input', 'supersede', 'retry-integration', 'open-preserved-branch', 'view-conflict', 'abandon-integration', 'reset-stranded', 'release-slot', 'retire-transaction', 'land-salvage', 'discard-salvage']) {
    assert.ok(dashboard.includes(action), action);
  }
  const coverage = readFileSync(resolve('src/needs-you-coverage.js'), 'utf8');
  assert.match(server, /app\.get\('\/api\/needs-you', requireLocalhostOrToken/);
  assert.match(server, /respondToNeedsYouInventory/);
  assert.match(server, /app\.post\('\/api\/queue\/:id\/answer-input', requireLocalhostOrToken/);
  // #7806: the answer submits through the shared paste-then-Enter writer, and
  // the parked question is cleared only after delivery was confirmed.
  assert.match(server, /await submitPromptToLivePty\(entry, answer, \{[\s\S]*?if \(!entry\._clearNeedsInput\(answer\)\)/);
  assert.doesNotMatch(server, /pty\.write\(`\$\{answer\}\\r`\)/);
  assert.match(server, /status === 'needs_input'[\s\S]*?queueResumeParkedNeedsInput\(id, answer\)[\s\S]*?spawnClaudeCode\(row\.project, 'needs-input-answer'\)/);
  assert.match(spawn, /ORBIT NEEDS-INPUT RESPONSE[\s\S]*?Treat this response as context for the existing task, not as a scope change/);
  assert.match(coverage, /count: null[\s\S]*?Needs You could not be loaded/);
});

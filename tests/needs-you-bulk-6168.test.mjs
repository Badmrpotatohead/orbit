import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  needsYouBulkConfirmation,
  needsYouConfirmationTier,
  runNeedsYouBulk,
} from '../src/needs-you-bulk.js';

test('#6168 confirmation tiers depend on reversibility, not item count', () => {
  for (const count of [1, 38, 500]) {
    assert.equal(needsYouConfirmationTier('dismiss'), 'confirm');
    assert.equal(needsYouBulkConfirmation({ kind: 'dismiss', count }), null);
  }
  const typed = [
    ['approve', { kind: 'pending_approval', action: 'approve', count: 1 }, 'APPROVE ALL 1 PROMPTS'],
    ['cancel', { kind: 'pending_approval', action: 'cancel', count: 1 }, 'CANCEL ALL 1 PROMPTS'],
    ['land-salvage', { kind: 'salvage_ref', action: 'land-salvage', count: 1 }, 'LAND ALL 1 SALVAGE REFS'],
    ['discard-salvage', { kind: 'salvage_ref', action: 'discard-salvage', count: 1 }, 'DISCARD ALL 1 SALVAGE REFS'],
    ['push-branch', { kind: 'repair', conditionId: 'default-branch-ahead', action: 'push-branch', count: 1 }, 'PUSH ALL 1 DEFAULT BRANCHES'],
    ['park-overlay', { kind: 'repair', conditionId: 'canonical-worktree-dirty', action: 'park-overlay', count: 1 }, 'PARK ALL 1 DIRTY WORKTREES'],
  ];
  for (const [action, input, phrase] of typed) {
    assert.equal(needsYouConfirmationTier(action), 'typed');
    assert.equal(needsYouBulkConfirmation(input), phrase);
  }
});

test('#6168 all four Needs You kinds expose selection and appropriate bulk actions', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  for (const kind of ['autonomy_alarm', 'salvage_ref', 'canonical_worktree_drift', 'pending_approval']) {
    assert.ok(dashboard.includes(`'${kind}'`), `${kind} is a selectable kind`);
    assert.ok(dashboard.includes(`_needsYouBulkToolbar('${kind}'`), `${kind} has a bulk toolbar`);
  }
  for (const marker of [
    'needsYouDismissSelectedAlarms()', "needsYouRunSelectedApprovals('approve')", "needsYouRunSelectedApprovals('cancel')",
    "needsYouRunSelectedSalvage('land-salvage')", "needsYouRunSelectedSalvage('discard-salvage')",
  ]) assert.ok(dashboard.includes(marker), marker);
});

test('#6168 UI and server share plain dismiss and typed work-moving contracts', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const queueRoutes = readFileSync(resolve('src/routes/queue.js'), 'utf8');
  assert.match(dashboard, /function needsYouDismissAlarms\(items\)[\s\S]{0,900}endpoint: '\/api\/needs-you\/bulk\/dismiss'[\s\S]{0,900}This action is reversible, auditable, and does not require a typed phrase/);
  assert.doesNotMatch(dashboard, /DISMISS ALL \$\{count\} AUTONOMY ALARMS/);
  assert.match(server, /needsYouConfirmationTier\('dismiss'\) !== 'confirm' \|\| !_operatorConfirmation\(req\)/);
  assert.match(server, /needsYouConfirmationTier\(action\) !== 'typed' \|\| !_operatorConfirmation\(req, expected\)/);
  assert.match(queueRoutes, /needsYouConfirmationTier\(action\) !== 'typed'[\s\S]{0,180}confirmText/);
});

test('#6168 bulk runner attempts every item and preserves individual failures', async () => {
  const visited = [];
  const summary = await runNeedsYouBulk([{ id: 1 }, { id: 2 }, { id: 3 }], item => {
    visited.push(item.id);
    if (item.id === 2) throw new Error('stale selection');
    return { done: true };
  });
  assert.deepEqual(visited, [1, 2, 3]);
  assert.deepEqual([summary.attempted, summary.succeeded, summary.failed], [3, 2, 1]);
  assert.match(summary.results[1].error, /stale selection/);
});

test('#6168 dismissed alarms remain rendered from the dismissed inventory', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /function _needsYouDismissedMarkup\(\)/);
  assert.match(dashboard, /Dismissed items \(\$\{_needsYouDismissedItems\.length\}\)/);
  assert.match(dashboard, /_needsYouDismissedItems = Array\.isArray\(data\.dismissedItems\)/);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { previewFilewatchIgnored } from '../src/filewatch-ignore.js';

test('preview live-reload never descends into worktrees or dependency trees', () => {
  assert.equal(previewFilewatchIgnored('C:\\repo\\.worktrees\\dependency-pool\\slot-1'), true);
  assert.equal(previewFilewatchIgnored('C:\\repo\\.worktrees\\dependency-pool\\slot-1\\node_modules\\electron'), true);
  assert.equal(previewFilewatchIgnored('/repo/.worktrees/run-q42/src/index.js'), true);
  assert.equal(previewFilewatchIgnored('/repo/node_modules/electron/dist/electron'), true);
  assert.equal(previewFilewatchIgnored('/repo/src/worktree-run-isolation.js'), false);
  assert.equal(previewFilewatchIgnored('/repo/context/audits/pool.md'), false);
});

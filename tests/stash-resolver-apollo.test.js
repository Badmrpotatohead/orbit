import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit, spawnGit } from './helpers/git.mjs';

import { formatToolsForProvider } from '../src/tools.js';
import { executeApolloStashResolve } from '../src/apollo/stash-tool.js';

function runGit(cwd, args) {
  return sanitizedGit(cwd, args);
}

function createRepoWithStash() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-stash-apollo-'));
  runGit(root, ['init']);
  runGit(root, ['config', 'user.email', 'test@example.com']);
  runGit(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'file.txt'), 'base\n', 'utf8');
  runGit(root, ['add', 'file.txt']);
  runGit(root, ['commit', '-m', 'base']);
  writeFileSync(join(root, 'file.txt'), 'base\nstash content\n', 'utf8');
  runGit(root, ['stash', 'push', '-m', 'apollo stash test']);
  return root;
}

// #7648 - the tool no longer owns an approval transport, a settle endpoint or an
// executor. It stages on the shared action gate, so the harness supplies the same
// stageAction the server injects (apolloStageToolAction) and inspects what landed.
function routeHarness(projectPath) {
  const staged = new Map();
  const config = {
    projects: {
      fake: {
        display_name: 'Fake',
        path: projectPath,
        completion_log: 'COMPLETION_LOG.md',
      },
    },
    settings: { qaEnabled: false, testMode: true },
    modelTiers: {},
  };
  const call = (args) => executeApolloStashResolve({
    toolArgs: args,
    conversationId: 'test-conversation',
    turnId: 'test-turn',
    config,
    resolveProject(slug) {
      const project = config.projects[slug];
      return project ? { project } : { error: `Project '${slug}' not found.` };
    },
    stageAction(record) {
      const approvalId = `apollo:staged-${staged.size + 1}`;
      staged.set(approvalId, record);
      return approvalId;
    },
    gitStashFingerprint(cwd) {
      return spawnGit(cwd, ['stash', 'list', '--format=%H %s']).stdout.trim();
    },
  });
  call.staged = staged;
  return call;
}

test('formatToolsForProvider google exposes the read surface plus the gated write surface', () => {
  const tools = formatToolsForProvider('google');
  const names = tools[0].functionDeclarations.map(t => t.name);
  assert.ok(names.includes('orbit_exec_shell'));
  // #7123 made the google surface strictly the curated read-only set, which kept
  // orbit_stash_resolve out because it matches the mutating stem pattern. #7648
  // put every write back on the surface behind the one action gate, so the tool is
  // offered again and pop/drop stage instead of running. See the route tests below.
  assert.ok(names.includes('orbit_stash_resolve'));
});

test('/api/apollo/tool-call orbit_stash_resolve show returns stash content', async () => {
  const repo = createRepoWithStash();
  try {
    const body = await routeHarness(repo)({ project: 'fake', action: 'show', stash_id: 'stash@{0}' });
    assert.equal(body.result.success, true);
    assert.match(body.result.stdout, /stash content/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('/api/apollo/tool-call orbit_stash_resolve drop stages on the shared gate and does not execute', async () => {
  const repo = createRepoWithStash();
  try {
    const harness = routeHarness(repo);
    const body = await harness({ project: 'fake', action: 'drop', stash_id: 'stash@{0}' });
    assert.equal(body.result.confirmation_required, true);
    assert.equal(body.result.confirmationCard.title, 'Drop Stash');
    assert.equal(body.result.confirmationCard.action, 'Approve');
    assert.equal(body.result.confirmationCard.cancel, 'Deny');
    assert.equal(body.result.confirmationCard.command, 'git stash drop stash@{0}');
    assert.equal(body.result.confirmationCard.warning, 'This cannot be undone.');
    // The card carries the tool name and the exact arguments that will run.
    assert.equal(body.result.confirmationCard.params.tool, 'orbit_stash_resolve');
    assert.deepEqual(body.result.confirmationCard.arguments, {
      project: 'fake', action: 'drop', stash_id: 'stash@{0}',
    });
    const staged = harness.staged.get(body.result.approvalId);
    assert.equal(staged.binding, 'stashResolve');
    assert.equal(staged.params.name, 'orbit_stash_resolve');
    assert.deepEqual(staged.params.params, { project: 'fake', action: 'drop', stash_id: 'stash@{0}' });
    assert.ok(staged.params.gitFingerprint, 'stale-state fingerprint is captured at staging time');
    assert.match(runGit(repo, ['stash', 'list']), /apollo stash test/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('/api/apollo/tool-call orbit_stash_resolve pop stages on the shared gate and does not execute', async () => {
  const repo = createRepoWithStash();
  try {
    const harness = routeHarness(repo);
    const body = await harness({ project: 'fake', action: 'pop', stash_id: 'stash@{0}' });
    assert.equal(body.result.confirmation_required, true);
    assert.equal(body.result.confirmationCard.title, 'Apply Stash');
    assert.equal(body.result.confirmationCard.action, 'Approve');
    assert.equal(body.result.confirmationCard.cancel, 'Deny');
    assert.equal(body.result.confirmationCard.command, 'git stash pop stash@{0}');
    assert.equal(harness.staged.get(body.result.approvalId).binding, 'stashResolve');
    assert.match(runGit(repo, ['stash', 'list']), /apollo stash test/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// #6810 — tracked completion evidence and the two runtime projection routes.
// The actual write/commit transaction is exercised in the Phase 3 fixture;
// this guard prevents a future policy change from silently routing its output
// back into ignored, uncommitted canonical files.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve('.');
const read = path => readFileSync(resolve(root, path), 'utf8');

test('#6810 completion-log projection keeps canonical evidence tracked and uses the transactional writer on every runtime route', () => {
  const gitignore = read('.gitignore');
  const server = read('src/server.js');
  const integration = read('src/worktree-run-integration.js');

  assert.doesNotMatch(gitignore, /^COMPLETION_LOG\.md$/m);
  assert.doesNotMatch(gitignore, /^COMPLETION_LOG\*\.archive\.md$/m);

  // Normal finalization and the already-terminal race both bind projection to
  // an integration outcome. Startup catch-up remains the third recovery route.
  const integrationRoutes = server.match(/_isoProjectCompletionAfterIntegration\(\{/g) || [];
  const startupRoutes = server.match(/_isoProjectCompletionEntry\(\{/g) || [];
  assert.equal(integrationRoutes.length, 2, 'normal and already-terminal finalization must project every integrated outcome');
  assert.equal(startupRoutes.length, 1, 'startup catch-up must retain the transactional projection writer');
  const terminalGuard = server.slice(
    server.indexOf('if (PROMPT_FINAL_STATUSES.has(rowAtFinalize.status))'),
    server.indexOf("return;", server.indexOf('if (PROMPT_FINAL_STATUSES.has(rowAtFinalize.status))')),
  );
  assert.match(terminalGuard, /_isoProjectCompletionAfterIntegration\(\{/,
    'an already-terminal settlement must project before its early return');

  // projectCompletionEntry writes only in its disposable integration worktree,
  // stages the explicit completion-log family, and commits that same path before
  // it publishes the canonical ref.
  assert.match(integration, /integrationWorktree = await ensureIntegrationWorktree/);
  assert.match(integration, /\['add', '--', \.\.\.stagedPaths\]/);
  assert.match(integration, /\['commit', '-m', subject, '--', \.\.\.stagedPaths\]/);
  assert.match(integration, /publishCanonicalCommitWithAuthorityRouting\(\{/);
});

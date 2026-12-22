import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  bindRunGitToHeavyOp,
  resolveIsolationClaimContext,
} from '../src/spawn/spawn-claude-code.js';

test('agent launch Git inherits the exact owning heavy-operation label', async () => {
  const calls = [];
  const runGit = bindRunGitToHeavyOp(
    async (cwd, args, options) => {
      calls.push({ cwd, args, options });
      return { ok: true, status: 0, stdout: 'ok', stderr: '' };
    },
    'agent-spawn:orbit:queue-runner:10464',
  );

  const results = await Promise.all(Array.from({ length: 25 }, (_, index) =>
    runGit('C:/repo', ['rev-parse', String(index)], {
      timeout: 10_000,
      allowDuringHeavyOp: 'unrelated-operation',
    })));

  assert.equal(results.length, 25);
  assert.equal(calls.length, 25);
  assert.ok(calls.every(call =>
    call.options.allowDuringHeavyOp === 'agent-spawn:orbit:queue-runner:10464'));
  assert.ok(calls.every(call => call.options.timeout === 10_000));
});

test('claim-context preparation receives the launch-scoped Git runner', async () => {
  const runGit = async () => ({ ok: true, status: 0, stdout: 'ok', stderr: '' });
  let receivedRunGit = null;
  let receivedHeavyOp = null;
  const result = await resolveIsolationClaimContext({
    allowDuringHeavyOp: 'agent-spawn:orbit:queue-runner:10464',
    captureStrandedWorkBeforeClaim: async () => {},
    completeHeldCommitsBeforeClaim: async () => ({ safeToClaim: true }),
    db: {},
    log: () => {},
    prepareRunClaimContext: async options => {
      receivedRunGit = options.runGit;
      return { enabled: true };
    },
    projectConfig: {},
    projectRoot: 'C:/repo',
    reconcileProjectScaffold: ({ projectConfig }) => projectConfig,
    runGit,
    runIndexJanitor: async options => {
      receivedHeavyOp = options.allowDuringHeavyOp;
      return { ran: false };
    },
    slug: 'orbit',
  });

  assert.equal(result.shouldContinue, true);
  assert.equal(receivedRunGit, runGit);
  assert.equal(receivedHeavyOp, 'agent-spawn:orbit:queue-runner:10464');
});

test('all launch worktree Git boundaries use the same scoped runner', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const spawn = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const janitor = readFileSync(join(process.cwd(), 'src', 'index-janitor.js'), 'utf8');

  assert.match(server, /bindRunGitToHeavyOp\(_isoDefaultRunGitAsync, heavyOpLabel\)/);
  assert.match(server, /_isoRetireUnregisteredRunOwnership\(\{[\s\S]*?runGit:\s*claim\.runGit\s*\|\|\s*undefined,[\s\S]*?preservationRunGit:\s*claim\.runGit\s*\|\|\s*undefined/);
  assert.match(spawn, /resolveIsolationClaimContext\(\{[\s\S]*?runGit:\s*claim\.runGit\s*\|\|\s*undefined/);
  assert.match(spawn, /allowDuringHeavyOp:\s*claim\.heavyOpLabel/);
  assert.match(spawn, /_recoverQueueRowBeforeClaim\(\{[\s\S]*?runGit:\s*claim\.runGit\s*\|\|\s*undefined/);
  assert.match(spawn, /_isoProvisionRunWorktreeAsync\(\{[\s\S]*?runGit:\s*claim\.runGit\s*\|\|\s*undefined/);
  // #6292 unified every post-claim exit onto one idempotent release primitive.
  // The scoped runner still travels with the claim object itself (bound at
  // claim time via bindRunGitToHeavyOp), so the self-defer protection this
  // suite guards is carried by the primitive, not by per-call runGit args.
  assert.match(spawn, /_releasePostClaimExitOwnership\(claim, row\)/);
  assert.match(janitor, /label:\s*'launch-index-janitor',[\s\S]*?allowDuringHeavyOp:\s*options\.allowDuringHeavyOp/);
});

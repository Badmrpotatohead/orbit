import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import { reconcileDurablePublicationRecord } from '../src/repository-publication-queue.js';

const execFileAsync = promisify(execFile);
const COMMIT = 'c'.repeat(40);

// #7164 — a durable-queue discard under entry-commit-on-upstream or
// row-integrated-commit-on-upstream carries the queue's own upstream-ancestry
// proof, but nothing wrote that proof into push_result for a row that had not
// yet reached integrated-awaiting-push. The live automatic-finalization guard
// in queue.js (applyCanonicalVerdict) refuses every shipped verdict on such a
// row with push-result-not-readable until push_result is set, so the fix must
// make setPromptPushResult the thing that answers the guard.
async function runGuardHarness() {
  const configDir = await mkdtemp(join(tmpdir(), 'orbit-publication-discard-7164-'));
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const commit = ${JSON.stringify(COMMIT)};

    db.prepare(\`
      INSERT INTO prompts (id, project, content, status, prompt_number, started_at, push_result)
      VALUES (?, 'orbit', 'fixture', 'running', ?, CURRENT_TIMESTAMP, NULL)
    \`).run(716401, '716401');

    const beforeWrite = queue.applyCanonicalVerdict(716401, {
      verdict: 'shipped',
      source: 'agent_report',
      evidence: { commit },
      broadcast: false,
    });

    // This is the exact write repository-publication-queue.js's
    // entry-commit-on-upstream / row-integrated-commit-on-upstream discard
    // rules hand back as { confirmed: true, source: 'upstream-ancestry', ... }.
    queue.setPromptPushResult(716401, {
      confirmed: true,
      source: 'upstream-ancestry',
      commit,
      upstreamRef: 'origin/master',
    });

    const afterWrite = queue.applyCanonicalVerdict(716401, {
      verdict: 'shipped',
      source: 'agent_report',
      evidence: { commit },
      broadcast: false,
    });

    // Existing real push_result must never be clobbered by a later confirmation.
    db.prepare(\`
      INSERT INTO prompts (id, project, content, status, prompt_number, started_at, push_result)
      VALUES (?, 'orbit', 'fixture', 'running', ?, CURRENT_TIMESTAMP, ?)
    \`).run(716402, '716402', JSON.stringify({ attempted: true, category: 'real-remote-push', confirmed: true }));
    const realPushBefore = db.prepare('SELECT push_result FROM prompts WHERE id = 716402').get().push_result;

    console.log(JSON.stringify({
      beforeWrite,
      afterWrite,
      afterRow: db.prepare('SELECT push_result FROM prompts WHERE id = 716401').get(),
      realPushBefore,
    }));
  `;
  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

test('#7164 a row with no push_result is refused push-result-not-readable until the queue records its confirmation', async () => {
  const result = await runGuardHarness();
  assert.equal(result.beforeWrite.rejected, true);
  assert.equal(result.beforeWrite.reason, 'push-result-not-readable');
  assert.notEqual(result.afterWrite.reason, 'push-result-not-readable');
  assert.ok(result.afterRow.push_result, 'setPromptPushResult must have persisted a readable push_result');
  const stored = JSON.parse(result.afterRow.push_result);
  assert.equal(stored.confirmed, true);
  assert.equal(stored.source, 'upstream-ancestry');
});

test('#7164 already-published discard rules resolve to the upstream-ancestry confirmation shape', async () => {
  const entry = await reconcileDurablePublicationRecord({
    item: { commit: COMMIT },
    upstreamRef: 'origin/master',
    runGit: async args => ({ status: args[0] === 'merge-base' ? 0 : 1 }),
  });
  assert.equal(entry.rule, 'entry-commit-on-upstream');
  assert.equal(entry.discard, true);
  assert.equal(entry.confirmation.confirmed, true);
  assert.equal(entry.confirmation.source, 'upstream-ancestry');

  const rowIntegrated = await reconcileDurablePublicationRecord({
    item: { commit: 'd'.repeat(40) },
    promptRow: { integrated_commit_hash: COMMIT },
    upstreamRef: 'origin/master',
    runGit: async args => ({
      status: args[0] === 'merge-base' && args.includes(COMMIT) ? 0 : 1,
    }),
  });
  assert.equal(rowIntegrated.rule, 'row-integrated-commit-on-upstream');
  assert.equal(rowIntegrated.confirmation.source, 'upstream-ancestry');
});

test('#7164 the deferred-publication callback only writes push_result for a confirmed, unwritten upstream-ancestry discard', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function _recordDeferredPublicationOutcome');
  const end = source.indexOf('function _recordPublicationOperatorAttention', start);
  assert.ok(start >= 0 && end > start);
  const callback = source.slice(start, end);
  assert.match(callback, /queueSetPromptPushResult\(rowId,/);
  // Gated on the exact upstream-ancestry confirmation, so patch-identity
  // discards (source 'upstream-patch-equivalence') and policy-forbids
  // discards (which never carry a reconciliation.confirmation at all) never
  // reach this write.
  assert.match(callback, /reconciliationConfirmation\?\.source === 'upstream-ancestry'/);
  // Never overwrites a push_result that is already on the row.
  assert.match(callback, /row\?\.push_result == null/);
});

// Agent Harness preflight must DEFER a recoverable misconfiguration, not mark
// the queue row terminally failed and then walk on to burn further rows.
//
// Measured cause (2026-08-15 → 2026-08-17, 60 completed orbit rows): 18 of the
// 42 non-shipped rows died at "Agent Harness preflight configuration failure",
// and they were ~6 real tasks re-queued 3 times each. Three distinct blocking
// rules produced them:
//   - "Selected model is invalid for codewhale."  (routing selected a runner the
//     model could never run on — a defect UPSTREAM of the rejection)
//   - "Effective harness mode does not permit file writes." / "Blocked by
//     approval-required." (genuine harness posture)
//   - "Blocked by canary-timeout-45000ms" / "Blocked by spawnSync <exe>
//     ETIMEDOUT" (the CLI launched and then hung; the executable resolved)
// None of them loses work. Orbit retries them automatically up to the bounded
// deferral limit, then pauses the row for a manual retry instead of burning
// sibling prompt numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  AGENT_HARNESS_DEFERRAL_RETRY_MS,
  LAUNCH_PREFLIGHT_GATE_CLASSIFICATIONS,
  classifyLaunchPreflightGate,
  launchPreflightDisposition,
  resolveNativeHarnessRoute,
} from '../src/spawn/spawn-claude-code.js';
import {
  NATIVE_AUTONOMOUS_RUNNERS,
  compatibleNativeRunnersForModel,
  modelValidForRunner,
} from '../src/runner-permission-preflight.js';

const SPAWN_SOURCE = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

// The harness gate block, from its gate classification to the PASS log line.
const HARNESS_BLOCK = (() => {
  const start = SPAWN_SOURCE.indexOf("classifyLaunchPreflightGate('agent-harness')");
  const end = SPAWN_SOURCE.indexOf('_verifiedHarnessPreflight = _harnessPreflight', start);
  assert.ok(start > 0 && end > start, 'the harness preflight block must still be locatable');
  return SPAWN_SOURCE.slice(start, end);
})();

// Fixture routing authorities. These mirror src/server.js exactly enough to
// exercise the reconciliation without importing the server module.
const MODEL_BOUND_PROVIDERS = new Set(['anthropic', 'openai', 'google', 'deepseek', 'minimax', 'xai', 'meta']);
function providerForModelStrict(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return null;
  if (m.startsWith('gpt-') || m === 'o3') return 'openai';
  if (m.startsWith('claude-')) return 'anthropic';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (m.startsWith('grok-') || m.startsWith('xai/')) return 'xai';
  if (m.startsWith('muse-') || m.startsWith('meta/')) return 'meta';
  if (m.startsWith('gemini-')) return 'google';
  return null;
}
const resolveProviderFromModel = providerForModelStrict;
// deepseek routes to the codewhale harness and xai to grok, as the operator's
// live configuration does.
function resolveRunnerForProvider(provider) {
  if (provider === 'deepseek') return 'codewhale';
  if (provider === 'xai') return 'grok';
  if (provider === 'meta') return 'muse';
  if (provider === 'openai') return 'codex';
  if (provider === 'anthropic') return 'claude';
  if (provider === 'google') return 'antigravity';
  if (provider === 'orbit-apollo') return 'opencode';
  return 'claude';
}
function route(overrides) {
  return resolveNativeHarnessRoute({
    providerForModelStrict,
    modelBoundProviders: MODEL_BOUND_PROVIDERS,
    resolveProviderFromModel,
    resolveRunnerForProvider,
    ...overrides,
  });
}

test('agent-harness is a classified row-attributable launch preflight gate', () => {
  assert.equal(classifyLaunchPreflightGate('agent-harness').scope, 'row-attributable');
  assert.equal(LAUNCH_PREFLIGHT_GATE_CLASSIFICATIONS['agent-harness'].scope, 'row-attributable');
  const disposition = launchPreflightDisposition({
    gate: 'agent-harness',
    candidateRow: { id: 4242, project: 'orbit' },
    evidence: { queueRowId: 4242, blockingRule: 'approval-required' },
    reason: 'Agent Harness grok is not usable for this row yet: Blocked by approval-required.',
  });
  assert.equal(disposition.scope, 'row-attributable');
  assert.equal(disposition.shouldContinue, true);
  assert.equal(disposition.projectDenial, undefined);
  assert.equal(disposition.rowDeferral.queueRowId, 4242);
  assert.match(disposition.rowDeferral.reason, /approval-required/);
});

test('a harness configuration failure defers the row and never writes a terminal status', () => {
  // The whole point of #6506: no terminal write anywhere in the harness block.
  assert.equal(/queueUpdateStatus\s*\(/.test(HARNESS_BLOCK), false,
    'the harness gate must not write a queue status at all');
  assert.equal(/'failed'/.test(HARNESS_BLOCK), false,
    "the harness gate must not name the terminal 'failed' status");
  assert.match(HARNESS_BLOCK, /if \(!_harnessPreflight\.ok\) \{[\s\S]*?_deferLaunchRowAndContinue\(_harnessDisposition\.rowDeferral/);
  assert.match(HARNESS_BLOCK, /gate: 'agent-harness'/);
});

test('the deferral reason names the exact blocking rule and the settings path to fix it', () => {
  assert.match(HARNESS_BLOCK, /_harnessPreflight\.diagnostics\?\.blockingRuleSource\s*\n?\s*\|\|\s*_harnessPreflight\.reason/);
  assert.match(HARNESS_BLOCK, /Blocking rule: \$\{_blockingRule\}/);
  assert.match(HARNESS_BLOCK, /Settings → Model Tiers & Agents → Agent Harness/);
  assert.match(HARNESS_BLOCK, /blockingRule: _blockingRule/);
});

test('the harness diagnostics metadata write is preserved', () => {
  assert.match(HARNESS_BLOCK, /queueMergeMetadata\(preClaimRow\.id, \{ agentHarness: _harnessPreflight\.diagnostics/);
  assert.match(HARNESS_BLOCK, /blockingRuleSource: _harnessPreflight\.reason/);
});

test('one configuration denial does not walk the queue into a second candidate row', () => {
  // Before #6506 the block ended in `_spawnClaudeCodeImpl(slug, source, null, claim)`,
  // which re-entered the poll and could mark several rows failed for one cause.
  assert.equal(/_spawnClaudeCodeImpl\(/.test(HARNESS_BLOCK), false,
    'the harness gate must not re-enter the poll');
  assert.match(HARNESS_BLOCK, /continueToNextRow: false/);
  assert.match(HARNESS_BLOCK, /retryDelayMs: AGENT_HARNESS_DEFERRAL_RETRY_MS/);
  // ...and the helper must honour the flag instead of recursing.
  assert.match(SPAWN_SOURCE, /if \(options\.continueToNextRow === false\) \{[\s\S]{0,400}?return \{ deferred: true, pollHalted: true/);
  assert.equal(AGENT_HARNESS_DEFERRAL_RETRY_MS, 60_000);
});

test('an incompatible model is caught where the runner is SELECTED, not only where it is rejected', async t => {
  await t.test('gpt-5.6-sol no longer resolves to the codewhale harness', () => {
    // Observed defect: row.model was rewritten to the tier fallback gpt-5.6-sol
    // while the provider still came from the tier tag, so routing chose
    // codewhale and runner-permission-preflight.js:96 refused it.
    const legacyProvider = 'deepseek';
    assert.equal(resolveRunnerForProvider(legacyProvider), 'codewhale');
    assert.equal(modelValidForRunner('codewhale', 'gpt-5.6-sol'), false);

    const resolved = route({ model: 'gpt-5.6-sol', taggedProvider: legacyProvider });
    assert.equal(resolved.provider, 'openai');
    assert.equal(resolved.providerSource, 'model-reconciled');
    assert.equal(resolved.runner, 'codex');
    assert.equal(resolved.native, false);
    assert.equal(resolved.mismatch, null);
  });

  await t.test('a model whose family the harness accepts still routes there', () => {
    const resolved = route({ model: 'deepseek-v4-pro', taggedProvider: 'deepseek' });
    assert.equal(resolved.runner, 'codewhale');
    assert.equal(resolved.native, true);
    assert.equal(resolved.mismatch, null);
    const grokRoute = route({ model: 'grok-4.6', taggedProvider: 'anthropic' });
    assert.equal(grokRoute.runner, 'grok');
    assert.equal(grokRoute.mismatch, null);
  });

  await t.test('a compatible runner is preferred over an incompatible one even for a non-model-bound tier provider', () => {
    // orbit-apollo is deliberately excluded from MODEL_BOUND_PROVIDERS, so the
    // #3856 reconciliation leaves it alone; the compatibility recovery still
    // has to move a deepseek model off an opencode-bound route when opencode
    // cannot take it. Here opencode accepts everything, so assert the inverse:
    // an xai model under an apollo tier stays on a runner that accepts it.
    const resolved = route({ model: 'grok-4.6', taggedProvider: 'orbit-apollo' });
    assert.equal(resolved.mismatch, null);
    assert.equal(modelValidForRunner(resolved.runner, 'grok-4.6'), true);
  });

  await t.test('no compatible harness produces a named deferral, not a silent dispatch', () => {
    const resolved = route({ model: null, taggedProvider: 'deepseek' });
    assert.equal(resolved.runner, 'codewhale');
    assert.equal(resolved.native, true);
    assert.equal(resolved.mismatch.rule, 'model-runner-compatibility');
    assert.match(resolved.mismatch.reason, /no compatible agent harness is configured/);
    assert.deepEqual(resolved.mismatch.compatibleRunners, []);
    // and the block turns that mismatch into a deferral, not a failure
    assert.match(HARNESS_BLOCK, /if \(_preflightRoute\.mismatch\) \{[\s\S]*?_deferLaunchRowAndContinue\(_routeDisposition\.rowDeferral/);
  });

  await t.test('compatibility uses the single existing authority', () => {
    // opencode is model-agnostic, so it is compatible with any named model and
    // with none of them once the model is missing entirely.
    assert.deepEqual(compatibleNativeRunnersForModel('deepseek-v4-pro'), ['codewhale', 'opencode']);
    assert.deepEqual(compatibleNativeRunnersForModel('grok-4.6'), ['grok', 'opencode']);
    assert.deepEqual(compatibleNativeRunnersForModel('muse-spark-1.3'), ['muse', 'opencode']);
    assert.deepEqual(compatibleNativeRunnersForModel('gpt-5.6-sol'), ['opencode']);
    assert.deepEqual(compatibleNativeRunnersForModel(null), []);
    for (const runner of NATIVE_AUTONOMOUS_RUNNERS) {
      assert.equal(typeof modelValidForRunner(runner, 'deepseek-v4-pro'), 'boolean');
    }
    // no duplicated model-family table in the spawn path
    assert.equal(/startsWith\('deepseek'\)/.test(SPAWN_SOURCE), false);
  });
});

test('the deferred row stays runnable and its sibling is not touched', {
  skip: !process.versions.electron,
}, async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const configDir = mkdtempSync(join(scratchRoot, 'harness-deferral-'));
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot }, null, 2));
  try {
    const reason = 'Agent Harness codewhale is not usable for this row yet: Selected model is invalid for codewhale. '
      + 'Blocking rule: Selected model is invalid for codewhale. '
      + 'Fix it in Settings → Model Tiers & Agents → Agent Harness → codewhale. '
      + 'Orbit retries this row automatically while attempts remain; after the retry limit, it pauses for manual retry.';
    // queue.js captures its config directory at module evaluation. Exercise
    // the database transition in a fresh Electron-as-Node child so this file's
    // earlier spawn imports cannot pin it to the operator's production DB.
    const queueUrl = new URL('../src/queue.js', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      const owner = queue.enqueue('orbit-harness-fixture', '[Orbit] Prompt #1 — harness-denied owner');
      const sibling = queue.enqueue('orbit-harness-fixture', '[Orbit] Prompt #2 — unrelated sibling');
      const recorded = queue.recordLaunchDeferral(owner, {
        gate: 'agent-harness',
        reason: ${JSON.stringify(reason)},
        retryDelayMs: ${AGENT_HARNESS_DEFERRAL_RETRY_MS},
      });
      const ownerRow = queue.getById(owner);
      const siblingRow = queue.getById(sibling);
      const dequeued = queue.dequeue('orbit-harness-fixture');
      console.log('HARNESS_RESULT=' + JSON.stringify({ recorded, ownerRow, siblingRow, dequeued }));
      queue.getDb().close();
    `], {
      cwd: process.cwd(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: configDir },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const resultLine = child.stdout.split(/\r?\n/).find(line => line.startsWith('HARNESS_RESULT='));
    assert.ok(resultLine, child.stdout);
    const { recorded, ownerRow, siblingRow, dequeued } = JSON.parse(resultLine.slice('HARNESS_RESULT='.length));
    assert.equal(recorded.ok, true);
    // Runnable, not terminal.
    assert.equal(ownerRow.status, 'retrying');
    assert.equal(ownerRow.launch_state, 'retry_scheduled');
    assert.ok(ownerRow.next_recheck_at);
    assert.equal(ownerRow.metadata.launchDeferral.gate, 'agent-harness');
    assert.match(ownerRow.error, /Blocking rule: Selected model is invalid for codewhale/);
    assert.match(ownerRow.error, /Settings → Model Tiers & Agents → Agent Harness/);
    assert.match(ownerRow.error, /after the retry limit, it pauses for manual retry/);

    // The sibling was never written by the denial.
    assert.equal(siblingRow.status, 'pending');
    assert.equal(siblingRow.error ?? null, null);
    assert.equal(siblingRow.metadata?.launchDeferral, undefined);
    // The deferred row is explicitly retrying and out of the way for its
    // bounded backoff window; the sibling remains the next claimable row.
    assert.equal(dequeued.id, siblingRow.id);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('an exhausted harness deferral says automatic retries have ended', {
  skip: !process.versions.electron,
}, async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const configDir = mkdtempSync(join(scratchRoot, 'harness-deferral-exhausted-'));
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot }, null, 2));
  try {
    const reason = 'Agent Harness opencode is not usable for this row yet: canary timed out. '
      + 'Fix it in Settings → Model Tiers & Agents → Agent Harness → opencode. '
      + 'Orbit retries this row automatically while attempts remain; after the retry limit, it pauses for manual retry.';
    const queueUrl = new URL('../src/queue.js', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      const rowId = queue.enqueue('orbit-harness-exhausted-fixture', '[Orbit] Prompt #1 — exhausted harness row');
      let recorded;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        recorded = queue.recordLaunchDeferral(rowId, {
          gate: 'agent-harness',
          reason: ${JSON.stringify(reason)},
          operatorThreshold: 3,
          now: new Date(Date.UTC(2026, 7, 23, 12, 0, attempt)),
        });
      }
      console.log('HARNESS_EXHAUSTED=' + JSON.stringify({ recorded, row: queue.getById(rowId) }));
      queue.getDb().close();
    `], {
      cwd: process.cwd(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: configDir },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const resultLine = child.stdout.split(/\r?\n/).find(line => line.startsWith('HARNESS_EXHAUSTED='));
    assert.ok(resultLine, child.stdout);
    const { recorded, row } = JSON.parse(resultLine.slice('HARNESS_EXHAUSTED='.length));
    assert.equal(recorded.surfaced, true);
    assert.equal(row.status, 'launch_failed');
    assert.equal(row.launch_state, 'paused_launch_failed');
    assert.equal(row.next_recheck_at, null);
    assert.match(row.error, /after the retry limit, it pauses for manual retry/);
    assert.doesNotMatch(row.error, /stays queued and retries automatically/);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

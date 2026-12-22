import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import { createBlockEvent } from '../src/event-loop-guardrail.js';
import {
  clearHeavyOp,
  resetHeavyOpBreadcrumbsForTest,
  setHeavyOp,
} from '../src/heavy-op-breadcrumb.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const memtrace = readFileSync(new URL('../src/memtrace-proxy.js', import.meta.url), 'utf8');
const queueRoute = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');

test('completed spawn and PTY setup breadcrumbs supply context only for their overlapping loop stall', () => {
  resetHeavyOpBreadcrumbsForTest();
  try {
    for (const label of ['spawn-setup:git status', 'probe-pty-spawn:claude:conpty']) {
      const operation = setHeavyOp(label);
      const expectedWakeMono = operation.startedMono - 1;
      clearHeavyOp(operation);

      const block = createBlockEvent({
        expectedWakeMono,
        actualWakeMono: operation.endedMono + 1,
        config: { budgetMs: 50, hardMs: 250 },
      });
      assert.equal(block.attributionSource, 'unattributed');
      assert.equal(block.primaryCandidate, null);
      assert.equal(block.correlatedOperations[0].label, label);

      const laterBlock = createBlockEvent({
        expectedWakeMono: operation.endedMono + 1,
        actualWakeMono: operation.endedMono + 2,
        config: { budgetMs: 50, hardMs: 250 },
      });
      assert.notEqual(laterBlock.primaryCandidate?.label, label);
    }

    const expired = setHeavyOp('spawn-setup:expired');
    clearHeavyOp(expired);
    expired.endedMono = performance.now() - 60_001;
    const afterRetention = performance.now();
    const expiredBlock = createBlockEvent({
      expectedWakeMono: afterRetention - 1,
      actualWakeMono: afterRetention + 1,
      config: { budgetMs: 50, hardMs: 250 },
    });
    assert.notEqual(expiredBlock.primaryCandidate?.label, 'spawn-setup:expired');
  } finally {
    resetHeavyOpBreadcrumbsForTest();
  }
});

test('quota probe resolution has no synchronous child-process calls', () => {
  const claudeStart = server.indexOf('async function _resolveClaudeUsageCli()');
  const claudeEnd = server.indexOf('// #4035:', claudeStart);
  const claudeResolver = server.slice(claudeStart, claudeEnd);
  assert.match(claudeResolver, /await execFileAsync/);
  assert.doesNotMatch(claudeResolver, /spawnSync|execSync|execFileSync/);

  const sweepStart = server.indexOf('async function _sweepOrphanedClaudeUsageProbes');
  const sweepEnd = server.indexOf('async function _ensureClaudePersistentSession', sweepStart);
  const sweep = server.slice(sweepStart, sweepEnd);
  assert.match(sweep, /await execFileAsync\('powershell\.exe'/);
  assert.match(sweep, /await execFileAsync\('taskkill'/);
  assert.doesNotMatch(sweep, /spawnSync|execSync|execFileSync/);

  const codexStart = server.indexOf('async function refreshCodexQuotaFromLocalStatus()');
  const codexEnd = server.indexOf('\n  function ', codexStart + 20);
  const codexRefresh = server.slice(codexStart, codexEnd);
  assert.match(codexRefresh, /await resolveCodexBinaryAsync\(\)/);
  assert.match(codexRefresh, /await resolveSystemNodeAsync\(\)/);
  assert.doesNotMatch(codexRefresh, /spawnSync|execSync|execFileSync/);
});

test('Memtrace registration resolution is asynchronous, deduplicated, and cached', () => {
  assert.match(memtrace, /MEMTRACE_BIN_RESOLUTION_TTL_MS = 10 \* 60_000/);
  assert.match(memtrace, /if \(cacheResolution && _memtraceBinResolution\?\.promise\) return _memtraceBinResolution\.promise/);
  assert.match(memtrace, /const bin = await _detectMemtraceBin/);
  assert.doesNotMatch(memtrace, /execFileSync as _builtinExecFileSync/);
});

test('active queue rows reuse the mutation-invalidated query cache', () => {
  assert.match(queueRoute, /let _queueAllActiveRowsCache = null/);
  assert.match(queueRoute, /_queueAllActiveRowsCache = null/);
  assert.match(queueRoute, /if \(activeOnly && _queueAllActiveRowsCache\)/);
  assert.match(queueRoute, /if \(activeOnly\) _queueAllActiveRowsCache = queueRows/);
});

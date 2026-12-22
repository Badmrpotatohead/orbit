import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runScan } from '../scripts/verdict-integrity-scan.mjs';

const HISTORICAL_NUMBERS = [
  '5873', '5872', '5871', '5870', '5869', '5868', '5865g',
  '5860', '5848c', '5848b', '5803c', '5803b', '5657', '5359',
];

function makeCompletionLog() {
  const historical = HISTORICAL_NUMBERS.map((number, index) => (
    `| #${number} | ✅ | historical ghost ${index} | dead${index} | ${index % 2 ? '2026-07-28' : '2026-07-27'} |`
  ));
  return [
    '# Completion Log — cutoff fixture',
    ...historical,
    '| #5934 | ✅ | live ghost | 3c7d05c67 | 2026-08-02 |',
    '',
  ].join('\n');
}

async function scanFixture(root, options = {}) {
  return runScan({
    windowDays: 30,
    silent: true,
    writeOutputs: false,
    configOverride: { projects: { orbit: { path: root } } },
    runGit: async () => ({ status: 1, stdout: '', stderr: '' }),
    ...options,
  });
}

test('historical ghosts are visible but excluded from live disagreement totals', async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'verdict-cutoff-6162-'));
  try {
    writeFileSync(join(root, 'COMPLETION_LOG.md'), makeCompletionLog(), 'utf8');

    const status = await scanFixture(root, {
      historicalCutoff: '2026-08-01T00:00:00Z',
    });

    assert.equal(status.totalDisagreements, 1);
    assert.equal(status.ghosts, 1);
    assert.equal(status.historicalGhosts, 14);
    assert.deepEqual(status.findings.ghosts.map(item => item.number), ['5934']);
    assert.deepEqual(
      status.findings.historicalGhosts.map(item => item.number),
      HISTORICAL_NUMBERS,
    );
    assert.equal(status.historicalGhostCutoff, '2026-08-01T00:00:00.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('changing the configured cutoff repartitions the same entries without code changes', async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'verdict-cutoff-config-6162-'));
  try {
    writeFileSync(join(root, 'COMPLETION_LOG.md'), makeCompletionLog(), 'utf8');

    const allLive = await scanFixture(root, {
      configOverride: {
        verdictIntegrity: { historicalCutoff: '2026-07-01T00:00:00Z' },
        projects: { orbit: { path: root } },
      },
    });
    assert.equal(allLive.totalDisagreements, 15);
    assert.equal(allLive.ghosts, 15);
    assert.equal(allLive.historicalGhosts, 0);

    const allHistorical = await scanFixture(root, {
      configOverride: {
        verdictIntegrity: { historicalCutoff: '2026-08-03T00:00:00Z' },
        projects: { orbit: { path: root } },
      },
    });
    assert.equal(allHistorical.totalDisagreements, 0);
    assert.equal(allHistorical.ghosts, 0);
    assert.equal(allHistorical.historicalGhosts, 15);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

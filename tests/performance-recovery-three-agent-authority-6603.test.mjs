import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateProductionAuthorityEvidence6603 } from '../scripts/performance-recovery-production-authority-6603.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const controllerSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak.mjs'), 'utf8');
const electronSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.mjs'), 'utf8');
const productionSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-production-authority-6603.mjs'), 'utf8');
const preloadSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-preload.cjs'), 'utf8');

function validEvidence() {
  return {
    schemaVersion: 3,
    promptNumber: 6603,
    authorityKind: 'production-three-real-agent',
    mode: 'stabilized',
    sandboxIsolated: true,
    agents: ['stream', 'git', 'cpu'].map((role, index) => ({
      role,
      status: 'completed',
      launchTruth: { runner: 'codex', ownerPid: 6_603 + index },
    })),
    actionRows: { approval: 1, retry: 2, cancel: 3, selection: 4 },
    processSamples: [{ elapsedMs: 0, processes: [] }],
    serverBlockEvents: [],
    postTerminalCleanup: {
      1: { aliveAfter30s: false },
      2: { aliveAfter30s: false },
      3: { aliveAfter30s: false },
    },
  };
}

test('Prompt #6603 authority schema requires real Codex launch truth and cleanup evidence', () => {
  assert.deepEqual(validateProductionAuthorityEvidence6603(validEvidence(), { requireTerminal: true }), {
    valid: true,
    errors: [],
  });
  const projected = validEvidence();
  projected.agents[1].launchTruth = null;
  projected.postTerminalCleanup['2'].aliveAfter30s = true;
  const invalid = validateProductionAuthorityEvidence6603(projected, { requireTerminal: true });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join('\n'), /real Codex launch truth missing/);
  assert.match(invalid.errors.join('\n'), /owned descendant cleanup/);
});

test('Prompt #6603 production lane keeps #6596 on and toggles only #6602', () => {
  assert.match(controllerSource, /pipelineBoundedDomReconciliation:\s*true/);
  assert.match(controllerSource, /pipelineKeyedNodeIndex:\s*true/);
  assert.match(controllerSource, /pipelineBoundedRefreshAuthority:\s*mode === 'stabilized'/);
  assert.match(electronSource, /preserveIntegratedDomTreatment/);
  assert.match(electronSource, /pipelineBoundedRefreshAuthority:\s*mode === 'stabilized'/);
});

test('Prompt #6603 uses production queue, real agents, hidden Electron, and no memory-treatment GC', () => {
  assert.match(productionSource, /createApp, startServer/);
  assert.match(productionSource, /queue\.enqueue\([\s\S]*'pending_approval'[\s\S]*'gpt-5\.6-luna'/);
  assert.match(productionSource, /\/api\/smoke\/auto-approve/);
  assert.match(productionSource, /launchTruthByRow/);
  assert.match(productionSource, /AUTHORITY_6603_READY/);
  assert.match(electronSource, /show:\s*false/);
  assert.match(electronSource, /offscreen:\s*true/);
  assert.match(electronSource, /if \(!scenarioConfig\.realAgents\)[\s\S]*HeapProfiler\.collectGarbage/);
  assert.match(preloadSource, /ORBIT_PERFORMANCE_AUTHORITY_FLAGS_JSON/);
});

test('Prompt #6603 interactive schema proves usability, follow-up responsiveness, and banner source', () => {
  assert.match(electronSource, /remainedUsable/);
  assert.match(electronSource, /followUpInteractionP95Ms/);
  assert.match(electronSource, /rendererEventLoopDelayMs/);
  assert.match(electronSource, /source: 'server-data-source'/);
  assert.match(electronSource, /source: 'sse-transport'/);
});

test('Prompt #6696 finalize settle window scales with the workload and stays bounded', async () => {
  const { authorityAgentSettleWindowMs6603 } = await import('../scripts/performance-recovery-production-authority-6603.mjs');
  assert.equal(authorityAgentSettleWindowMs6603(20_000), 90_000);
  assert.equal(authorityAgentSettleWindowMs6603(30 * 60_000), 10 * 60_000);
  assert.equal(authorityAgentSettleWindowMs6603(2 * 60 * 60_000), 15 * 60_000);
  assert.equal(authorityAgentSettleWindowMs6603(undefined), 90_000);
  assert.match(productionSource, /authorityAgentSettleWindowMs6603\(manifest\.workloadDurationMs\)/);
});

test('Prompt #6697 long workloads split into watchdog-visible segments', async () => {
  const { authorityWorkloadSegments6603 } = await import('../scripts/performance-recovery-production-authority-6603.mjs');
  assert.deepEqual(authorityWorkloadSegments6603(20_000), [20_000]);
  assert.deepEqual(authorityWorkloadSegments6603(8 * 60_000), [8 * 60_000]);
  const thirty = authorityWorkloadSegments6603(30 * 60_000);
  assert.equal(thirty.length, 6);
  assert.ok(thirty.every(ms => ms <= 5 * 60_000 + 1_000));
  assert.ok(thirty.reduce((t, x) => t + x, 0) >= 30 * 60_000);
  assert.match(productionSource, /SEGMENT <k>/);
});

test('Prompt #6698 the authority runs PTY agents exactly like production', () => {
  // Production has been PTY-only for months; a headless authority measures a
  // transport production does not use and its silent long turns read as
  // hung agents to the liveness watchdog. Never flip this back silently.
  assert.equal((productionSource.match(/usePTYAgents: true/g) || []).length, 2);
  assert.doesNotMatch(productionSource, /usePTYAgents: false/);
});

test('Prompt #6708 finalize travels a transport that outlives the settle window', () => {
  assert.match(productionSource, /requestWithoutHeaderTimeout\(baseUrl, '\/__soak\/finalize'/);
  assert.match(productionSource, /deadlineMs = 20 \* 60_000/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  QUALIFICATION_MODES_6803B,
  evaluateQualificationGates6803b,
} from '../scripts/performance-recovery-release-authority-6803b.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(root, 'scripts', 'performance-recovery-release-authority-6803b.mjs'), 'utf8');
const rendererController = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak.mjs'), 'utf8');

test('Prompt #6803b qualification modes preserve required duration and cycle floors', () => {
  assert.equal(QUALIFICATION_MODES_6803B.routine.durationMs, 5 * 60_000);
  assert.equal(QUALIFICATION_MODES_6803B.routine.minimumCycles, 5);
  assert.equal(QUALIFICATION_MODES_6803B.release.durationMs, 30 * 60_000);
  assert.equal(QUALIFICATION_MODES_6803B.release.minimumCycles, 30);
});

test('Prompt #6803b composes all three existing authorities without a fourth fixture', () => {
  assert.match(source, /concurrent-launch-recovery-6801\.mjs/);
  assert.match(source, /server-memory-retention-soak-6802\.mjs/);
  assert.match(source, /performance-recovery-renderer-soak\.mjs/);
  assert.match(source, /--candidate-only/);
  assert.match(rendererController, /candidateOnly/);
  assert.match(rendererController, /runMode\('stabilized', candidatePath\)/);
  assert.match(source, /rm\(memoryPath, \{ force: true \}\)/);
});

test('Prompt #6803b reports each release gate independently and keeps failures open', () => {
  const result = evaluateQualificationGates6803b({
    mode: 'routine',
    renderer: {},
    launch: {},
    memory: {},
    laneResults: { renderer: { status: 'failed' }, launch: { status: 'failed' }, memory: { status: 'failed' } },
  });
  assert.equal(result.gates.length, 17);
  assert.equal(result.gates.every(entry => ['PASS', 'FAIL'].includes(entry.status)), true);
  assert.equal(result.failedGates.length > 0, true);
  assert.equal(result.passed, false);
});

test('Prompt #6803b never manipulates a visible window', () => {
  assert.doesNotMatch(source, /show:\s*true/);
  assert.match(readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.mjs'), 'utf8'), /show:\s*false/);
});

test('Prompt #6803b candidate-only authority records hidden dismissal coverage', () => {
  const electronSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.mjs'), 'utf8');
  const productionSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-production-authority-6603.mjs'), 'utf8');
  assert.match(electronSource, /measureAction\('dismissal'/);
  assert.match(electronSource, /rpPipelineDismissFailed/);
  assert.match(productionSource, /dismissal row/);
});

test('Prompt #6803b failed memory lanes cannot inherit a prior passing report', () => {
  const result = evaluateQualificationGates6803b({
    mode: 'release',
    renderer: { browser: { samples: [] }, renderer: { longTasks: {} }, fixture: {}, lifecycle: {} },
    launch: { requests: { outcomes: { timedOut: 0 } }, eventLoop: {} },
    memory: { ok: true, metrics: { steadyStateHourlyRssPercent: 0, steadyStateHourlyPrivatePercent: 0 } },
    laneResults: { renderer: { status: 'passed' }, launch: { status: 'passed' }, memory: { status: 'failed' } },
  });
  assert.equal(result.gates.find(entry => entry.label === 'Terminal memory reaches its documented bound.').status, 'FAIL');
  assert.equal(result.gates.find(entry => entry.label.startsWith('Renderer and server memory')).status, 'FAIL');
});

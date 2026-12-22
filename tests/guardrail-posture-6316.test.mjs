import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { evaluateOperatorMessage } from '../src/operator-message-contract.js';

const testRoot = join(tmpdir(), `orbit-guardrail-6316-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeFileSync(join(testRoot, 'config.json'), `${JSON.stringify({ projectsRoot: testRoot })}\n`);
process.env.ORBIT_CONFIG_DIR = testRoot;

const queue = await import('../src/queue.js');
await queue.initQueue();

test.after(() => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

function metadata(id) {
  const value = queue.getById(id)?.metadata;
  return typeof value === 'object' ? value : JSON.parse(value || '{}');
}

test('stash present records an operator concern while the row remains dispatchable', () => {
  const project = `stash-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #6316 — stash advisory');
  const message = evaluateOperatorMessage({
    kind: 'stale-stash',
    severity: 'warning',
    whatHappened: 'Orbit found a preserved stash from an earlier session.',
    evidenceSummary: 'stash abc123 remains recoverable; queue dispatch continues.',
    actionRequired: true,
    action: { label: 'Review, pop, or drop the preserved stash when convenient.' },
    evidence: { stashSha: 'abc123', stashFiles: ['notes.txt'] },
  });

  assert.equal(queue.recordOperatorConcern(id, 'stale-stash', message).ok, true);
  assert.equal(metadata(id).operatorMessages['stale-stash'].evidence.stashSha, 'abc123');
  assert.equal(queue.dequeue(project)?.id, id, 'the recorded stash concern must not alter dispatch eligibility');

  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(pipeline, /data-rp-operator-message/);
  assert.match(pipeline, /item\?\.metadata\?\.operatorMessages/);
});

test('a clean re-check clears the concern instead of leaving a manual latch', () => {
  const project = `clear-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #6316 — self clearing concern');
  const message = evaluateOperatorMessage({
    kind: 'files-gate',
    severity: 'warning',
    whatHappened: 'Canonical files were dirty.',
    evidenceSummary: 'notes.txt was modified.',
    actionRequired: true,
    action: { label: 'Review the file.' },
    evidence: { files: ['notes.txt'] },
  });
  queue.recordOperatorConcern(id, 'files-gate', message);
  assert.ok(metadata(id).operatorMessages['files-gate']);
  assert.equal(queue.clearOperatorConcern(id, 'files-gate').changed, true);
  assert.equal(metadata(id).operatorMessages, undefined);
});

test('rebase or marker pause is re-scanned and released within the next queue poll', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const poll = source.slice(
    source.indexOf('phase3:system-pause-revalidation:'),
    source.indexOf('if (isBuildOnlyProject', source.indexOf('phase3:system-pause-revalidation:')),
  );
  assert.match(poll, /scanQueueMergeMarkers\(slug\)/);
  assert.match(poll, /queueGetProjectPauseState\(slug\)/);
  const scan = source.slice(source.indexOf('async function _scanQueueMergeMarkersNow'), source.indexOf('function _refreshQueueMergeMarkerScan'));
  assert.match(scan, /setQueuePauseState\(slug, null, broadcastDeployEvent\)/);
  assert.match(scan, /merge_conflict_markers/);
});

test('only confirmed destruction risks remain blocking in the audited gates', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const publisher = readFileSync(new URL('../src/canonical-ref-publisher.js', import.meta.url), 'utf8');
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const integration = readFileSync(new URL('../src/worktree-run-integration.js', import.meta.url), 'utf8');
  assert.match(server, /BLOCK: launching into confirmed unresolved conflicts/);
  assert.match(publisher, /BLOCK: without a baseline snapshot publication cannot prove it preserved/);
  assert.match(spawn, /proceeding with recorded concern outcome=/);
  assert.doesNotMatch(spawn, /blocked outcome=\$\{_cleanWorktreeGate\.outcome\}/);
  assert.match(integration, /persistPublicationConcern\(db, queueRowId, cas\)/);
  assert.match(integration, /metadata\.operatorMessages/);
});

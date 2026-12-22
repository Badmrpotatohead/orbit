import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  scanContentForMergeMarkers,
  startMergeMarkerGuard,
  stopMergeMarkerGuard,
} from '../src/merge-marker-guard.js';

function tempRoot(name) {
  const root = join(tmpdir(), `orbit-guard-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(root, 'project', 'context'), { recursive: true });
  process.env.ORBIT_HOME = join(root, '.orbit');
  return root;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

{
  const result = scanContentForMergeMarkers('<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n');
  assert.equal(result.hasMarkers, true);
  assert.deepEqual(result.markerLines, [1, 3, 5]);
}

{
  assert.equal(scanContentForMergeMarkers('<<<<<<< HEAD\nours\n').hasMarkers, false);
  assert.equal(scanContentForMergeMarkers('<<<<<<< HEAD\n=======\n').hasMarkers, false);
}

{
  const markdown = '```diff\n<<<<<<< HEAD\n=======\n>>>>>>> branch\n```\n';
  assert.equal(scanContentForMergeMarkers(markdown).hasMarkers, false);
}

{
  const root = tempRoot('incident');
  const projectRoot = join(root, 'project');
  const file = join(projectRoot, 'context', 'notes.md');
  writeFileSync(file, 'ok\n', 'utf8');
  let incidents = 0;
  startMergeMarkerGuard({ projectRoot, onIncident: () => { incidents++; } });
  await delay(250);
  writeFileSync(file, '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n', 'utf8');
  await delay(1000);
  stopMergeMarkerGuard();
  const logPath = join(process.env.ORBIT_HOME, 'logs', 'merge-marker-incidents.log');
  assert.equal(existsSync(logPath), true);
  assert.match(readFileSync(logPath, 'utf8'), /notes\.md/);
  assert.equal(incidents, 1);
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('debounce');
  const projectRoot = join(root, 'project');
  const file = join(projectRoot, 'context', 'roadmap.md');
  writeFileSync(file, 'ok\n', 'utf8');
  let incidents = 0;
  startMergeMarkerGuard({ projectRoot, onIncident: () => { incidents++; } });
  await delay(250);
  for (let i = 0; i < 5; i++) {
    writeFileSync(file, `<<<<<<< HEAD\nours ${i}\n=======\ntheirs\n>>>>>>> branch\n`, 'utf8');
  }
  await delay(1000);
  stopMergeMarkerGuard();
  assert.equal(incidents, 1);
  rmSync(root, { recursive: true, force: true });
}

console.log('merge-marker-guard tests passed');

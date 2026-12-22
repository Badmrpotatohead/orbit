import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const operate = readFileSync(new URL('../src/apollo/bindings/operate.js', import.meta.url), 'utf8');

const autoSalvage = server.slice(
  server.indexOf('async function _autoSalvageWholeFiles'),
  server.indexOf('function _publishTierOneTriageDecision'),
);

test('#5812 auto-salvage fails closed before its pathspec commit', () => {
  assert.match(autoSalvage, /_repairPoisonedGitIndex\(projectRoot, row\.project\)/);
  assert.match(autoSalvage, /evaluateWholeFileAutoSalvage/);
  assert.match(autoSalvage, /\['diff', '--cached', '--name-only', '--'\]/);
  assert.match(autoSalvage, /\['diff', '--cached', '--stat', '--'\]/);
  assert.match(autoSalvage, /foreign-staged-index-entries/);
  assert.match(autoSalvage, /commit-not-git-verified/);
});

test('#5812 preserves pathspec boundaries at commit time and emits provenance', () => {
  assert.match(operate, /\['commit', '--only', '-m', message, '--', \.\.\.paths\]/);
  assert.match(server, /type: 'pipeline-auto-salvage'/);
  assert.match(server, /provenance: 'auto-salvage-whole-file-v1'/);
  assert.match(server, /autoSalvage: salvageProvenance/);
});

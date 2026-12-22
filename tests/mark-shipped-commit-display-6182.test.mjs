import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { resolvePromptCommitDisplay } from '../src/prompt-commit-display.js';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function sourceSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return source.slice(start, end);
}

test('q565-style evidence resolves the verified hash and retains disagreement provenance', () => {
  const display = resolvePromptCommitDisplay({
    status: 'partial',
    reported_commit_hash: 'abc1234',
    commit_verified_hash: '8d806aec0c13',
  });
  assert.equal(display.hash, '8d806aec0c13');
  assert.equal(display.provenance.hash, 'abc1234');
  assert.equal(display.provenance.differsFromVerified, true);
});

test('Mark shipped consumes canonical commitDisplay data and never uses the report as the input value', () => {
  const evidence = sourceSlice(pipeline, 'function _rpResolutionEvidence', 'function _rpNeedsReviewResolutionHtml');
  const dialog = sourceSlice(pipeline, 'function rpMoveOutcomeToShipped', 'function rpResolvePartialAsSuperseded');

  assert.match(evidence, /item\?\.commitDisplay/);
  assert.match(evidence, /commitDisplay\?\.provenance\?\.hash/);
  assert.match(evidence, /commitDisplay\?\.hash/);
  assert.doesNotMatch(evidence, /item\?\.(?:reportedCommitHash|reportedCommit|commitVerifiedHash|verifiedCommitHash)/);

  assert.match(dialog, /value="\$\{esc\(evidence\.verifiedCommit\)\}"/);
  assert.match(dialog, /readonly aria-readonly/);
  assert.match(dialog, /Agent-reported commit \(unverified\)/);
  assert.match(dialog, /Orbit-verified commit/);
  assert.match(dialog, /does not match the agent report/);
  assert.match(dialog, /required if no verified commit/);
  assert.match(dialog, /if \(!commit && !note\)/);
  assert.doesNotMatch(dialog, /abc1234/);
  assert.doesNotMatch(dialog, /value="[^\n]*reportedCommit/);
});

test('manual operator assertion audit evidence remains intact', () => {
  const resolutionRoute = sourceSlice(server, "app.post('/api/queue/:id/resolve-shipped'", "app.post('/api/queue/:id/resolve-superseded'");
  assert.match(resolutionRoute, /writer: 'manual-resolve-shipped'/);
  assert.match(resolutionRoute, /operatorAsserted: !attributedCommit/);
  assert.match(resolutionRoute, /const actor = req\.user\?\.id/);
  assert.match(resolutionRoute, /verdictSource: COMPLETION_VERDICT_SOURCES\.MANUAL/);
});

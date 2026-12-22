import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Vercel auto-deploy push targets gitPublish.branch without reading checkout HEAD', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function runVercelAutoDeployGitPush');
  const end = source.indexOf('\n  function _autoPushRecoveryIncidentKey', start);
  assert.ok(start >= 0 && end > start, 'runVercelAutoDeployGitPush source must be locatable');
  const body = source.slice(start, end);

  assert.match(body, /normalizeGitPublishPolicy\(config\.projects\?\.\[slug\]/);
  assert.match(body, /refs\/heads\/\$\{branch\}:refs\/heads\/\$\{branch\}/);
  assert.doesNotMatch(body, /abbrev-ref['"],?\s*['"]HEAD|symbolic-ref[^\n]*HEAD/);
  assert.doesNotMatch(body, /\|\|\s*['"]master['"]/);
});

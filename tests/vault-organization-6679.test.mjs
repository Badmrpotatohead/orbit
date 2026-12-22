import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

test('dashboard fallback classifier routes managed Bridge and webhook secrets to System keys', () => {
  const { isSystemVaultService, isSystemVaultEntry } = vm.runInNewContext([
    extractFunction(dashboardSource, 'isSystemVaultService'),
    extractFunction(dashboardSource, 'isSystemVaultEntry'),
    '({ isSystemVaultService, isSystemVaultEntry });',
  ].join('\n'));

  assert.equal(isSystemVaultService('bridge_token_channel-123'), true);
  assert.equal(isSystemVaultService('github_webhook_secret_orbit'), true);
  assert.equal(isSystemVaultService('github_webhook_secret'), false);
  assert.equal(isSystemVaultService('github_token'), false);
  const entries = [
    { service: 'bridge_token_channel-123', system: true },
    { service: 'github_webhook_secret_orbit', system: true },
    { service: 'github_token', system: false },
  ];
  assert.deepEqual(
    entries.filter(isSystemVaultEntry).map(entry => entry.service),
    ['bridge_token_channel-123', 'github_webhook_secret_orbit'],
  );
});

// #7492 — the multi-node alpha warning, its dismissal routes, and its legacy
// vault cleanup were replaced by a plain, non-dismissable tip.
test('multi-node alpha warning is replaced by a quiet tip (#7492)', () => {
  assert.doesNotMatch(dashboardSource, /Multi-node is in alpha|MultiNodeAlphaBanner/);
  assert.doesNotMatch(serverSource, /alpha-banner|MultiNodeAlphaBanner/);
  assert.match(dashboardSource, /<strong>Multi-node<\/strong> connects every machine signed into your Sivants account/);
  assert.match(dashboardSource, /One machine per project is recommended\. Working on the same project from several machines is supported if you keep git clean and pushed\./);
});

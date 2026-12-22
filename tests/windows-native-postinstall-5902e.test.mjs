import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));

// #5902e originally pinned postinstall to the literal
// `electron-rebuild -f -o better-sqlite3,keytar` and asserted node-pty stayed
// OUT of it. That hardcoded list is exactly what drifted from the native
// profile (#5994): node-pty was declared required, never rebuilt, and no pool
// slot could produce build/Release/spawn-helper. The rule these tests now
// enforce is the one that cannot drift — postinstall derives its list from the
// declaration rather than restating any part of it.
test('postinstall derives its rebuild list instead of hardcoding one', () => {
  const postinstall = packageJson.scripts?.postinstall;

  assert.match(postinstall, /dirname\(process\.env\.npm_package_json\)/);
  assert.match(postinstall, /scripts', 'rebuild-declared-native-modules\.mjs/);
  assert.doesNotMatch(postinstall, /(?:^|\s)(?:-o|--only)(?:\s|=|$)/);
  for (const name of ['better-sqlite3', 'keytar', 'node-pty']) {
    assert.doesNotMatch(
      postinstall,
      new RegExp(`(?:^|[\\s,])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[\\s,]|$)`),
      `postinstall must not name '${name}' — the list comes from the native profile`,
    );
  }
});

test('the derived rebuild script ships with the published package', () => {
  assert.ok(packageJson.files?.includes('scripts/rebuild-declared-native-modules.mjs'));
});

test('node-pty remains declared and packaged', () => {
  assert.equal(typeof packageJson.dependencies?.['node-pty'], 'string');
  assert.ok(packageJson.build?.asarUnpack?.includes('node_modules/node-pty/**'));
});

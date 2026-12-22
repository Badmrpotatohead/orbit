import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));

test('#6362: root postinstall resolves its script from npm_package_json, not cwd', () => {
  const postinstall = packageJson.scripts.postinstall;
  assert.match(postinstall, /dirname\(process\.env\.npm_package_json\)/);
  assert.match(postinstall, /join\(dirname\(process\.env\.npm_package_json\), 'scripts', 'rebuild-declared-native-modules\.mjs'\)/);
  assert.doesNotMatch(postinstall, /^node scripts\/rebuild-declared-native-modules\.mjs$/);
});

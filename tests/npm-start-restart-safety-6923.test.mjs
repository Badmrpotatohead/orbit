import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const packageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));

test('the npm start lifecycle does not invoke the stale-process sweep implicitly', () => {
  for (const hook of ['prestart', 'predev']) {
    assert.doesNotMatch(packageJson.scripts[hook], /kill-stale-orbit/,
      `${hook} must not run the destructive stale-process sweep`);
  }
  assert.equal(packageJson.scripts.start, 'electron .');
  assert.equal(packageJson.scripts['kill-stale-orbit'], 'node scripts/kill-stale-orbit.mjs');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('Project Window offers Push when committed changes are ahead of upstream', () => {
  const visibilityRule = dashboard.match(/const hasCommitsToPush = (?<expression>[^;]+);/);
  assert.ok(visibilityRule?.groups?.expression, 'Push visibility rule should be present');
  const showsPush = new Function('aheadCount', `return (${visibilityRule.groups.expression});`);

  assert.equal(showsPush(19), true);
  assert.equal(showsPush(1), true);
  assert.equal(showsPush(0), false);
  assert.equal(showsPush(null), false);
  assert.match(
    dashboard,
    /const pushButton = hasCommitsToPush \? `<button onclick="gitPush/,
  );
});

test('Push visibility does not depend on staged files', () => {
  assert.doesNotMatch(
    dashboard,
    /const pushButton = s\.staged\.length > 0/,
  );
  assert.match(
    dashboard,
    /disabledBehavior: 'shown when the current branch has commits ahead of its upstream'/,
  );
});

import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  lintFiles,
  partitionBlockingFindings,
} from '../scripts/precommit-scope-guard.mjs';

test('no-use-before-define is a blocking scope-guard rule', async () => {
  const relativeFixture = `src/.scope-guard-6129-${process.pid}.js`;
  const fixture = join(process.cwd(), relativeFixture);
  writeFileSync(fixture, 'void futureValue;\nconst futureValue = 1;\n');
  try {
    const { blocking } = await lintFiles([relativeFixture]);
    assert.ok(
      blocking.some((finding) => finding.ruleId === 'no-use-before-define'),
      'a newly introduced variable use-before-define must block',
    );
  } finally {
    unlinkSync(fixture);
  }
});

test('baseline counts suppress only the recorded number of matching findings', () => {
  const finding = {
    file: 'src/server.js',
    line: 1,
    column: 1,
    ruleId: 'no-use-before-define',
    message: "'app' was used before it was defined.",
  };
  const key = 'src/server.js|no-use-before-define|app';
  const result = partitionBlockingFindings(
    [finding, { ...finding, line: 2 }],
    { [key]: 1 },
  );

  assert.equal(result.baselined.length, 1);
  assert.equal(result.blocking.length, 1);
  assert.equal(result.blocking[0].line, 2);
});

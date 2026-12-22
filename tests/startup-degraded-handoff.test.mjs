import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const mainSource = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');

function extractFunctionSource(name) {
  const marker = `function ${name}`;
  const start = mainSource.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist`);
  const bodyStart = mainSource.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < mainSource.length; i += 1) {
    const ch = mainSource[i];
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (depth === 0) return mainSource.slice(start, i + 1);
  }
  throw new Error(`could not extract ${name}`);
}

test('startup handoff accepts already-degraded server state', () => {
  const source = extractFunctionSource('_waitForStartupServerOnline');
  assert.match(source, /current === 'online' \|\| current === 'degraded'/);
  assert.match(source, /newState === 'online' \|\| newState === 'degraded'/);
});

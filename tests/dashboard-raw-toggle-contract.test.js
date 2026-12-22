import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboard = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');

test('Code Output raw line handler stores raw transport without rendering in structured mode', () => {
  assert.match(dashboard, /function _coHandleRawLine\(evt\)[\s\S]*co\.rawBuffer\?\.push\(evt\);[\s\S]*if \(_coEffectiveMode\(\) === 'raw'\) \{[\s\S]*_coLineBatcher\.add\(\{ type: 'raw', evt \}\);/);
});

test('Code Output full rerender only uses rawBuffer in Raw mode', () => {
  assert.match(dashboard, /else if \(effectiveMode === 'raw' && co\.rawBuffer && co\.rawBuffer\.length > 0\)/);
});

test('Agent Transcript stream handles normalized agent-event separately from raw transport', () => {
  assert.match(dashboard, /evt\.type === 'agent-event'/);
  assert.match(dashboard, /evt\.type === 'stdout' \|\| evt\.type === 'stderr' \|\| evt\.type === 'raw'/);
});

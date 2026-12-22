import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');

test('completed cards remain neutral white and do not receive complexity rails or wash', () => {
  assert.ok(
    pipelineSrc.includes('const _complexityCardColor = (_costScale?.tierRail && !isCompleted) ? _costScale.color : null;'),
    'pipeline.js should only assign _complexityCardColor to non-completed cards',
  );
  assert.ok(
    pipelineSrc.includes('const tierRailStyle = (_costScale?.tierRail && !isCompleted)'),
    'pipeline.js should only apply tier rail borders to non-completed cards',
  );
});

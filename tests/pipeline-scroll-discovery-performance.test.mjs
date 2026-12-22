import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist in production source`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  return source.slice(match.index, index);
}

test('pipeline discovery does not scan the document while its surface is absent', () => {
  let idLookups = 0;
  let selectorScans = 0;
  const context = vm.createContext({
    document: {
      getElementById(id) {
        idLookups += 1;
        assert.equal(id, 'rp-pipeline-list');
        return null;
      },
      querySelector() {
        selectorScans += 1;
        return null;
      },
    },
  });

  vm.runInContext(extractFunction(pipelineSource, '_rpFindPipelineScrollContainer'), context);
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    assert.equal(context._rpFindPipelineScrollContainer(), null);
  }

  assert.equal(idLookups, 1_000);
  assert.equal(selectorScans, 0);
});

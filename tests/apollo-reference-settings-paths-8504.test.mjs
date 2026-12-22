import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApolloReferenceLibrary } from '../src/apollo/reference-library.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = {
  projects: { orbit: { path: root, context_dir: 'context' } },
  coreContextDir: join(root, 'defaults/core'),
  defaultsGlobalDir: join(root, 'defaults/global'),
};

test('Apollo indexed references contain no retired Coding Agent settings path', () => {
  const entries = buildApolloReferenceLibrary(config, 'orbit', root);
  const ids = new Set(entries.map(entry => entry.id));

  // The index scans these superseded snapshots too, so keep them covered until
  // the index stops advertising historical reference documents.
  assert.ok(ids.has('project/orbit-reference-v1'));
  for (const version of [3, 4, 5, 6]) {
    assert.ok(ids.has(`project/core/orbit-reference-v${version}`));
  }

  for (const entry of entries) {
    assert.doesNotMatch(readFileSync(entry.file, 'utf8'), /Settings\s*(?:→|>)\s*Coding Agent/i, entry.id);
  }
});

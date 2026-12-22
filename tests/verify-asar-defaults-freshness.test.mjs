import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDefaultsFreshness } from '../scripts/verify-asar.mjs';

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'verify-asar-defaults-'));
  mkdirSync(join(root, 'context', 'core'), { recursive: true });
  mkdirSync(join(root, 'defaults', 'core'), { recursive: true });
  return root;
}

test('passes when defaults/ matches every canonical source', () => {
  const root = makeFixture();
  try {
    writeFileSync(join(root, 'context', 'core', 'orbit-reference-v6.md'), 'v6 content\n');
    writeFileSync(join(root, 'context', 'core', 'orbit-reference-v3.md'), 'stale v3\n');
    writeFileSync(join(root, 'defaults', 'core', 'orbit-reference.md'), 'v6 content\n');
    writeFileSync(join(root, 'defaults', 'core', 'other.md'), 'authored, not a copy\n');
    const manifestPath = join(root, 'defaults', 'sync-manifest.json');
    writeFileSync(manifestPath, JSON.stringify({
      manifestVersion: '1.0',
      entries: [
        { destination: 'core/orbit-reference.md', kind: 'copy', project: 'orbit', source: { kind: 'latest-reference', directory: 'context/core', slug: 'orbit' } },
        { destination: 'core/other.md', kind: 'authored' },
      ],
    }));
    const problems = checkDefaultsFreshness({ manifestPath, root });
    assert.deepEqual(problems, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails when the bundled default is stale relative to its source', () => {
  const root = makeFixture();
  try {
    writeFileSync(join(root, 'context', 'core', 'orbit-reference-v6.md'), 'fresh content\n');
    writeFileSync(join(root, 'defaults', 'core', 'orbit-reference.md'), 'old content\n');
    const manifestPath = join(root, 'defaults', 'sync-manifest.json');
    writeFileSync(manifestPath, JSON.stringify({
      manifestVersion: '1.0',
      entries: [
        { destination: 'core/orbit-reference.md', kind: 'copy', project: 'orbit', source: { kind: 'latest-reference', directory: 'context/core', slug: 'orbit' } },
      ],
    }));
    const problems = checkDefaultsFreshness({ manifestPath, root });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /stale/);
    assert.match(problems[0], /orbit-reference\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails when a manifest destination is missing entirely', () => {
  const root = makeFixture();
  try {
    writeFileSync(join(root, 'context', 'core', 'orbit-reference-v6.md'), 'fresh content\n');
    const manifestPath = join(root, 'defaults', 'sync-manifest.json');
    writeFileSync(manifestPath, JSON.stringify({
      manifestVersion: '1.0',
      entries: [
        { destination: 'core/orbit-reference.md', kind: 'copy', project: 'orbit', source: { kind: 'latest-reference', directory: 'context/core', slug: 'orbit' } },
      ],
    }));
    const problems = checkDefaultsFreshness({ manifestPath, root });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /missing defaults\/core\/orbit-reference\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

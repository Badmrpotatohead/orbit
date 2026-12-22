import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  extractPromptEvidenceFromFile,
  extractPromptIndicesFromFile,
  extractPromptIndicesFromText,
  hashCompletionLogFiles,
} from '../src/completion-log-index.js';
import { parseCompletionLogPromptNumbers } from '../src/prompt-number-repo-floor.js';

test('prompt indexing extracts numbers without retaining the source string', () => {
  const huge = `${'x'.repeat(50_000)}\n## PROMPT #6482 — Memory\n**Queue Row ID:** q99\n`;
  const index = extractPromptIndicesFromText(huge);
  assert.deepEqual(index.numbers, ['6482']);
  assert.equal(index.queueRowIds[0]?.id, 99);
  assert.ok(!Object.values(index).some(value => typeof value === 'string' && value.includes('x'.repeat(100))));
});

test('file indexer streams a large log and keeps only prompt indices', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-log-index-'));
  const path = join(dir, 'COMPLETION_LOG.md');
  const body = [
    '# Completion Log',
    '| #12 | ✅ | Seed | abc1234 | 2026-08-01 |',
    '## PROMPT #6482 — Memory footprint',
    '**Status:** ✅ Shipped',
    '**Queue Row ID:** q10710',
    `${'notes '.repeat(20_000)}`,
  ].join('\n');
  await writeFile(path, body, 'utf8');
  try {
    const index = extractPromptIndicesFromFile(path);
    assert.ok(index.numbers.includes('12'));
    assert.ok(index.numbers.includes('6482'));
    assert.equal(index.queueRowIds[0]?.id, 10710);
    const evidence = extractPromptEvidenceFromFile(path);
    assert.ok(evidence.some(item => item.label === '6482'));
    const hashed = hashCompletionLogFiles([{ path, exists: true, kind: 'active', size: body.length }]);
    assert.match(hashed.contentSig, /^[a-f0-9]{64}$/);
    assert.equal(parseCompletionLogPromptNumbers(body).includes('6482'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

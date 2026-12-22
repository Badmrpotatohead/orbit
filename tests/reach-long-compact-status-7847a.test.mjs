import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCompletionEntriesContent } from '../src/parser.js';
import { extractPromptIndicesFromText } from '../src/completion-log-index.js';
import { inspectRepoSharedPromptNumberSources } from '../src/prompt-number-repo-floor.js';
import { computePromptNumberFloor } from '../src/prompt-number-core.js';

const compact = `# Completion Log — Reach
| Prompt | Status | Description | Commit | Date |
| #596 | ✅ Verified: 87 tests pass, migration applied and confirmed on Neon, production 200/401 | Ryla persistence — attached images survive a reload, plus suite-wide and Reach-specific studio style preferences she reads, records, and you edit in Settings | 6a038ec | 2026-09-22T13:25:00-04:00 |
| #595 | ✅ Verified: tests pass, wrapper output measured in-browser | Center the composer mode pill, keep Ryla seeing attached images on later turns, and stop oversized images from stretching simple emails | 6f7a4f7 | 2026-09-22T12:50:00-04:00 |
| #594 | ✅ Production OAuth runtime repaired and verified | Add the Reach membership/capability boundary, durable hashed OAuth tables, restricted Reach and Marketing runtime grants, and daily retention cleanup required by Marketing MCP OAuth | current candidate | 2026-09-22T13:44:00-04:00 |
`;

test('long compact status cells remain completion entries and taken labels', () => {
  const entries = parseCompletionEntriesContent(compact);
  const taken = new Set(entries.map(entry => entry.number));
  assert.deepEqual([...taken].sort(), ['594', '595', '596']);
  assert.deepEqual(extractPromptIndicesFromText(compact).numbers.sort(), ['594', '595', '596']);
});

test('oversized compact row is ignored within the bounded parser', () => {
  const entries = parseCompletionEntriesContent(`${compact}| #597 | ${'x'.repeat(801)} | bad | abc | today |\n`);
  assert.deepEqual(entries.map(entry => entry.number).sort(), ['594', '595', '596']);
});

test('Reach repository authority maps the shipped duplicate commit to #597 and selects #598 next', () => {
  const root = mkdtempSync(join(tmpdir(), 'reach-number-truth-'));
  try {
    const repo = inspectRepoSharedPromptNumberSources({ path: root, slug: 'studioanchor-reach', display_name: 'Reach' }, {
      readCompletionSnapshot: () => ({ signature: 'reach-long-status', content: compact, existingFiles: [] }),
      readGitSubjects: () => '361d0b45f11bed5b11eddc3f9637c1f7ef8058aa\x1f[Reach] Prompt #595 — Prevent premature cold contact deletion',
    });
    assert.equal(repo.logNums.includes('595'), true);
    assert.equal(repo.logNums.includes('596'), true);
    assert.equal(repo.gitNums.includes('597'), true);
    assert.equal(computePromptNumberFloor({ gitNums: repo.gitNums, logNums: repo.logNums }), 598);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

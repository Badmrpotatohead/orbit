import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendMainEntry,
  readCompletionLog,
} from '../src/completion-log.js';
import { completionEntryPresent } from '../src/run-branch-reconciler.js';
import { defaultLogEntryHasHash } from '../src/runner-commit.js';
import { resolveSourceFiles } from './helpers/declared-vocabulary-writers.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SOURCE_FILES = resolveSourceFiles(['src/**/*.js'], { root: ROOT })
  .filter(file => !file.endsWith('.test.js'));

function entry(number, node) {
  return `## PROMPT #${number} — Cross-node entry\n**Status:** ✅ Shipped\n**Queue Row ID:** q99146\n**Commit:** abc${number}\n**Date:** 2026-08-09T01:00:00.000Z\n**Source Node:** ${node}\n**Notes:** Written on another node.\n\n`;
}

test('#6146 source-derived coverage permits only the accessor to open a completion-log path directly', () => {
  const directSites = [];
  const accessorSites = [];
  const accessorModules = [];
  const familyExemptions = [];
  const uncommentedFamilyScopes = [];
  const directCall = /\b(?:[A-Za-z_$][\w$]*\.)?(?:readFileSync|readFile|statSync|stat|existsSync|accessSync|createReadStream)|\bfsStatSync/g;
  const completionArgument = /COMPLETION_LOG|completion_log|getCompletionArchivePath|completion(?:Log|Archive)[A-Za-z0-9_]*Path/i;

  for (const file of SOURCE_FILES) {
    const source = readFileSync(join(ROOT, file), 'utf8');
    if (/export function readCompletionLog\s*\(/.test(source)) accessorModules.push(file);
    for (const exemption of source.matchAll(/COMPLETION_LOG_FAMILY_READ_EXEMPTION:\s*([^\n]+)/g)) {
      familyExemptions.push({ file, reason: exemption[1].trim() });
    }
    for (const familyScope of source.matchAll(/scope:\s*'family'/g)) {
      const rationale = source.slice(Math.max(0, familyScope.index - 700), familyScope.index);
      if (!/(?:COMPLETION_LOG_FAMILY_READ_EXEMPTION|explicit single-family|shared (?:completion-)?log|node writer|node-owned|owning node|supplied node|this node's|legacy (?:active|entry|external|projection)|one node's)/i.test(rationale)) {
        const line = source.slice(0, familyScope.index).split('\n').length;
        uncommentedFamilyScopes.push(`${file}:${line}`);
      }
    }
    for (const operation of source.matchAll(directCall)) {
      const callTail = source.slice(operation.index + operation[0].length).match(/^\s*\(\s*([^\n;]{0,240})/)?.[1];
      if (callTail == null) continue;
      const line = source.slice(0, operation.index).split('\n').length;
      const sourceLines = source.split('\n');
      const lineText = `${sourceLines[line - 2] || ''}\n${sourceLines[line - 1] || ''}`;
      const site = `${file}:${line}`;
      if (lineText.includes('COMPLETION_LOG_DIRECT_READ_ACCESSOR')) {
        accessorSites.push(site);
        continue;
      }
      if (completionArgument.test(callTail)) directSites.push(site);
    }
  }

  assert.deepEqual(directSites, [], `completion-log files bypass the accessor at:\n${directSites.join('\n')}`);
  assert.equal(accessorModules.length, 1, `expected one accessor module, found ${accessorModules.join(', ')}`);
  assert.equal(accessorSites.length, 1, `expected one direct-read implementation, found ${accessorSites.join(', ')}`);
  assert.equal(accessorSites[0].split(':')[0], accessorModules[0]);
  // Explicit single-family mutation exemptions are discovered from source,
  // never maintained as a hand-copied module list. Each must explain why it is
  // intentionally narrower than merge-on-read.
  assert.ok(familyExemptions.every(exemption => exemption.reason.length >= 20),
    `unreviewable family exemptions: ${familyExemptions.map(item => item.file).join(', ')}`);
  assert.deepEqual(uncommentedFamilyScopes, [],
    `single-family accessor scopes need an adjacent rationale:\n${uncommentedFamilyScopes.join('\n')}`);
});

test('#6146 legacy parser entry points are source-derived adapters to merge-on-read', () => {
  const source = readFileSync(join(ROOT, 'src', 'parser.js'), 'utf8');
  for (const name of ['parseCompletionEntriesAsync', 'parseCompletionEntries']) {
    const body = source.match(new RegExp(`export (?:async )?function ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`))?.[1] || '';
    assert.match(body, /parseMergedCompletionEntries(?:Sync)?\(/, `${name} must remain a merge-on-read adapter`);
  }
});

test('#6146 completionEntryPresent sees a queue row and prompt in the shared log', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-6146-reconciler-'));
  const legacyPath = join(root, 'COMPLETION_LOG.md');
  writeFileSync(legacyPath, '# Preserved legacy history\n');
  appendMainEntry(legacyPath, entry('6146', 'ChrisPC'));

  assert.equal(completionEntryPresent(root, { completion_log: 'COMPLETION_LOG.md' }, {
    promptLabel: '6146', queueRowId: 99146,
  }), true);
  assert.equal(defaultLogEntryHasHash({ projectPath: root, promptNumber: '6146' }), true);
  assert.match(readCompletionLog(legacyPath).content, /Written on another node/);
});

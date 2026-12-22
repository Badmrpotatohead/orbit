import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { QUEUE_TERMINAL_STATUSES } from '../src/queue-terminal-status.js';
import { PLUGIN_QUEUE_PHASES } from '../src/plugins/plugin-queue-phase.js';

// Enumerate literal SQL status lists/writes for prompts, plus the named sets
// used for parameterized writes. Do not collect coordinator/audit/session states.
function queueStatuses(source) {
  const statuses = new Set(QUEUE_TERMINAL_STATUSES);
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'TemplateLiteral' || (node.type === 'Literal' && typeof node.value === 'string')) {
      const sql = node.type === 'Literal' ? node.value : node.quasis.map(q => q.value.cooked).join('?');
      const firstTable = sql.match(/\b(?:FROM|UPDATE|INTO|TABLE IF NOT EXISTS)\s+([\w.]+)/i)?.[1];
      if (firstTable === 'prompts') {
        for (const match of sql.matchAll(/(?<![\w.])(?:p\.)?status\s+(?:NOT\s+)?IN\s*\(([^)]*)\)|(?<![\w.])(?:p\.)?status\s*=\s*'([^']+)'|\bstatus\s+TEXT[^,]*DEFAULT\s*'([^']+)'/gi)) {
          if (match[1]) for (const value of match[1].matchAll(/'([a-z_-]+)'/g)) statuses.add(value[1]);
          else statuses.add(match[2] || match[3]);
        }
      }
    }
    if (node.type === 'VariableDeclarator' && /^(?:QUEUE_(?:CLAIMABLE|PENDING_FALLBACK_CANCEL)|COORDINATOR_(?:CHILD_PENDING_CANCEL|CHILD_RUNNING_CANCEL|BLOCKING_CHILD|CLEANUP_REQUIRED|CHILD_RETIRED))_STATUSES$/.test(node.id?.name || '')) {
      function literals(value) {
        if (!value || typeof value !== 'object') return;
        if (value.type === 'Literal' && typeof value.value === 'string') statuses.add(value.value);
        for (const child of Object.values(value)) if (Array.isArray(child)) child.forEach(literals); else if (child && typeof child === 'object') literals(child);
      }
      literals(node.init);
    }
    // Canonical verdict -> queue status projection (not the verdict CHECK).
    if (node.type === 'Property' && node.key?.name === 'status' && node.value?.type === 'Literal'
        && source.slice(node.start - 30, node.start).includes('Object.freeze({')) statuses.add(node.value.value);
    for (const child of Object.values(node)) if (Array.isArray(child)) child.forEach(walk); else if (child && typeof child === 'object') walk(child);
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return statuses;
}

function assertCoverage(statuses) {
  const phases = new Set(['review', 'approval', 'confirmation', 'scheduled', 'starting', 'running', 'needs_input', 'attention', 'finalizing', 'terminal']);
  for (const status of statuses) assert.ok(phases.has(PLUGIN_QUEUE_PHASES[status]), `Missing queue phase: ${status}`);
}

test('every queue status has an explicit plugin phase', () => {
  const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assertCoverage(queueStatuses(source));
  // Demonstrate that extending a status IN list cannot silently escape coverage.
  assert.throws(() => assertCoverage(queueStatuses(`${source}\nconst fixture = \`UPDATE prompts SET status = 'future_fixture_status' WHERE id = ?\`;`)), /Missing queue phase: future_fixture_status/);
});

test('literal queue status writers outside queue.js also have phases', () => {
  const statuses = new Set();
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) scan(path);
      else if (entry.name.endsWith('.js')) {
        const source = readFileSync(path, 'utf8');
        for (const match of source.matchAll(/(?:queueUpdateStatus|updateStatus)\(\s*[^,\n]+,\s*['"]([a-z_-]+)['"]|UPDATE\s+prompts\s+SET\s+status\s*=\s*'([a-z_-]+)'/gi)) statuses.add(match[1] || match[2]);
      }
    }
  }
  scan(fileURLToPath(new URL('../src/', import.meta.url)));
  assertCoverage(statuses);
});

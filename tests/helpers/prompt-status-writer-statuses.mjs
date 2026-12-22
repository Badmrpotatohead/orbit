import fs from 'node:fs';
import path from 'node:path';

const PRODUCTION_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

function productionFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'build'].includes(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...productionFiles(absolute));
    else if (PRODUCTION_EXTENSIONS.has(path.extname(entry.name)) && !entry.name.includes('.test.')) files.push(absolute);
  }
  return files;
}

// Shared #6105/#6418 writer enumeration. Literal writes are discovered from
// production source; dynamic writer paths are represented by their checked-in
// QUEUE_ROW_STATUSES contract so a parameterized status cannot evade coverage.
export function mechanicallyEnumeratePromptStatusWriters(root, declaredStatuses) {
  const writers = new Map((declaredStatuses || []).map((status) => [status, new Set([
    'src/queue-all-row-schema.js:QUEUE_ROW_STATUSES (dynamic writer contract)',
  ])]));
  const add = (status, file, kind) => {
    const normalized = status.toLowerCase();
    if (!writers.has(normalized)) writers.set(normalized, new Set());
    writers.get(normalized).add(`${path.relative(root, file)}:${kind}`);
  };
  for (const file of productionFiles(path.join(root, 'src'))) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:queueUpdateStatus|updateStatus)\s*\(\s*[^,]+,\s*['"]([a-zA-Z0-9_-]+)['"]/g)) {
      add(match[1], file, 'status-call');
    }
    for (const match of source.matchAll(/UPDATE\s+prompts\s+SET[\s\S]{0,1200}?\bstatus\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/gi)) {
      add(match[1], file, 'SQL UPDATE prompts.status');
    }
  }
  return writers;
}

// Static import guard: verifies all node:fs helpers used by _streamSessionLog()
// are exported from node:fs and imported in src/routes/agent.js.
// Regression guard for: "openSync is not defined" (Prompt #1879).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as nodefs from 'node:fs';

const REQUIRED = ['readdirSync', 'openSync', 'readSync', 'closeSync', 'watch'];

// Verify all helpers actually exist in node:fs
for (const name of REQUIRED) {
  assert.ok(typeof nodefs[name] === 'function', `node:fs.${name} is not a function`);
}

// Verify the import line in agent.js names each required helper
const src = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
const importMatch = src.match(/import\s*\{([^}]+)\}\s*from\s*['"]node:fs['"]/);
assert.ok(importMatch, 'Could not find node:fs import in src/routes/agent.js');

const imported = importMatch[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0].trim());

for (const name of REQUIRED) {
  assert.ok(
    imported.includes(name),
    `MISSING: '${name}' is not in the node:fs import in src/routes/agent.js`
  );
}

console.log('PASS: all required node:fs helpers are imported in src/routes/agent.js');

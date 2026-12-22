// Scope-bug family regression guard (2026-07-18).
//
// resolveTerminalReasonForRow is a MODULE-level function in server.js, but it
// historically referenced identifiers that only exist inside createApp's
// closure. Each was a latent ReferenceError firing only on specific verdict
// branches: `config` killed canary q9591's completion-log grace; then
// `resolveFinalizationProjectRoot` killed canary q9595's the same way. The fix
// routes closure access through the registerFinalizationHelpers bridge.
//
// This test statically scans the resolver's source for DIRECT references to
// the known closure-only names (and bare `config`). It cannot prove scope
// correctness in general, but it makes this exact disease unrepeatable for the
// names that have already burned us.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const src = readFileSync(serverPath, 'utf8');

function extractFunction(name, { isAsync = true } = {}) {
  const start = src.indexOf(`${isAsync ? 'async ' : ''}function ${name}(`);
  assert.notEqual(start, -1, `${name} not found in server.js`);
  // Walk braces from the function's opening brace to its matching close.
  // Both guarded functions use default object parameters (`args = {}`), so the
  // first brace after the name is not the function body.
  const signatureEnd = src.indexOf(') {', start);
  assert.notEqual(signatureEnd, -1, `${name} signature terminator not found`);
  const braceStart = signatureEnd + 2;
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`unbalanced braces extracting ${name}`);
}

const body = extractFunction('resolveTerminalReasonForRow');
const persistBody = extractFunction('_persistTerminalReasonNow', { isAsync: false });

const CLOSURE_ONLY = [
  'resolveFinalizationProjectRoot',
  '_runFinalizationGitAsync',
  '_commitReachableFromHead',
  '_filesArrayForCommitSync',
];

for (const name of CLOSURE_ONLY) {
  test(`resolver never calls closure-only ${name} directly (bridge required)`, () => {
    // Allowed: helpers.<name> / _finalizationHelpers?.<name> / comments.
    // Forbidden: a bare call `name(` not preceded by a property accessor.
    const bare = new RegExp(`(?<![.\\w])${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\(`, 'g');
    const stripped = body.replace(/\/\/[^\n]*/g, ''); // ignore comment mentions
    const matches = stripped.match(bare) || [];
    assert.deepEqual(matches, [], `${name} referenced directly ${matches.length}x — route through the finalization-helpers bridge`);
  });

  test(`terminal persistence never calls closure-only ${name} directly (bridge required)`, () => {
    const bare = new RegExp(`(?<![.\\w])${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\(`, 'g');
    const stripped = persistBody.replace(/\/\/[^\n]*/g, '');
    const matches = stripped.match(bare) || [];
    assert.deepEqual(matches, [], `${name} referenced directly ${matches.length}x — route through the finalization-helpers bridge`);
  });
}

test('stale report refresh uses the registered files helper conservatively', () => {
  assert.match(
    persistBody,
    /typeof _finalizationHelpers\?\.filesArrayForCommitSync === 'function'/,
  );
  assert.match(
    persistBody,
    /_finalizationHelpers\.filesArrayForCommitSync\(projectRoot, commit\)/,
  );
});

test('resolver never references bare `config` (use loadConfig())', () => {
  const stripped = body.replace(/\/\/[^\n]*/g, '');
  // `config.` or `config?.` or `config)` style bare identifier usage, excluding
  // property names (`.config`), locals (`projectConfig`, `Config`), strings.
  const bare = /(?<![.\w'"`])config(?:\?\.|\.|\s*\))/g;
  const matches = (stripped.match(bare) || [])
    // `typeof config` is scope-safe (returns 'undefined' rather than throwing).
    .filter((m, i, arr) => !stripped.includes(`typeof config`));
  // Allow zero direct uses; typeof-guarded reads are tolerated by the filter.
  const strict = [];
  let m;
  while ((m = bare.exec(stripped)) !== null) {
    const before = stripped.slice(Math.max(0, m.index - 8), m.index);
    if (!/typeof\s*$/.test(before)) strict.push(m[0]);
  }
  assert.deepEqual(strict, [], `bare \`config\` referenced — use loadConfig() (matches: ${strict.join(', ')})`);
});

test('registerFinalizationHelpers bridge is registered inside createApp', () => {
  const appStart = src.indexOf('export async function createApp(');
  assert.notEqual(appStart, -1);
  const registerIdx = src.indexOf('registerFinalizationHelpers({', appStart);
  assert.notEqual(registerIdx, -1, 'createApp must register the finalization helpers on the bridge');
});

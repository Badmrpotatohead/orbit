import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildVaultEnvEntries, sanitizeDeployEnvKey } from '../src/routes/deploy.js';

const dashboardHtml = readFileSync('src/dashboard.html', 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Function ${name} not found`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth) {
    const char = source[cursor++];
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return source.slice(match.index, cursor);
}

test('vault deploy-key sanitizer accepts Vercel-safe transformations', () => {
  assert.equal(sanitizeDeployEnvKey('sivants-jwt'), 'SIVANTS_JWT');
  assert.equal(sanitizeDeployEnvKey('fal.ai'), 'FAL_AI');
  assert.equal(sanitizeDeployEnvKey('keystore pw'), 'KEYSTORE_PW');
  assert.equal(sanitizeDeployEnvKey('gemini-cli:api_key'), 'GEMINI_CLI_API_KEY');
  assert.equal(sanitizeDeployEnvKey('9lives'), '_9LIVES');
});

test('vault entry builder preserves project eligibility and reports both collision sources', () => {
  const vault = { secrets: {
    'global-key': { key: 'global-value', projects: [] },
    'belongs-here': { key: 'project-value', projects: ['project-a'] },
    'not-here': { key: 'other-value', projects: ['project-b'] },
    'sivants-jwt': { key: 'first-value', projects: [] },
    sivants_jwt: { key: 'second-value', projects: [] },
  } };
  const result = buildVaultEnvEntries(vault, 'project-a');
  assert.deepEqual(result.sourceEntries.map(entry => entry.source), ['global-key', 'belongs-here', 'sivants-jwt', 'sivants_jwt']);
  assert.equal(result.entries.GLOBAL_KEY, undefined, '#8057 global keys are offered for selection, never synced automatically');
  assert.equal(result.sourceEntries.find(entry => entry.source === 'global-key').scope, 'global');
  assert.equal(result.entries.BELONGS_HERE, 'project-value');
  assert.equal(result.entries.SIVANTS_JWT, undefined, 'collisions must not silently select a value');
  assert.deepEqual(result.collisions, [{ key: 'SIVANTS_JWT', sources: ['sivants-jwt', 'sivants_jwt'] }]);
});

test('new-project deploy completion distinguishes success, partial, and failure', () => {
  const source = extractFunction(dashboardHtml, '_npwDeployOutcome');
  const resolveOutcome = new Function(`${source}; return _npwDeployOutcome;`)();
  assert.equal(resolveOutcome([{ synced: 2, failed: [] }], []), 'success');
  assert.equal(resolveOutcome([{ synced: 1, failed: [{ key: 'NOPE', error: 'rejected' }] }], ['Vercel env sync: 1 synced, 1 failed']), 'partial');
  assert.equal(resolveOutcome([{ synced: 0, failed: [{ key: 'NOPE', error: 'rejected' }] }], ['Vercel env sync: 0 synced, 1 failed']), 'failure');
});

test('wizard defaults to no selected vault values and renders safe outcome copy', () => {
  assert.match(dashboardHtml, /deploySelectedVaultEntries:\s*\{\}/);
  assert.match(dashboardHtml, /Vault environment variables \(\$\{selectedCount\} selected\)/);
  assert.match(dashboardHtml, /Deploy Setup Partially Applied/);
  assert.match(dashboardHtml, /Deploy Setup Failed/);
  assert.doesNotMatch(dashboardHtml, /Deploy Setup Complete/);
  assert.match(dashboardHtml, /report\.failed\.map\(failure =>.*failure\.error/s);
});

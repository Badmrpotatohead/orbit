// qa-syntax-check.mjs - Tier 1 universal QA script
// Runs node --check on JS/MJS/CJS files changed in the last commit

import { spawnSync } from '../../src/managed-child-process.js';
import { existsSync } from 'fs';
import { resolve } from 'path';

const checks = [];
const failed = [];
const start = Date.now();

function checkValue(name, value, message) {
  checks.push({ name, pass: !!value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return !!value;
}

// Get files changed in last commit
const diffResult = spawnSync('git', ['diff', '--name-only', 'HEAD~1'], {
  cwd: process.cwd(),
  encoding: 'utf8',
  timeout: 10000,
});

if (diffResult.error || diffResult.status === null) {
  // Might be first commit - try listing all tracked files instead
  const lsResult = spawnSync('git', ['ls-files', '--cached'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 10000,
  });
  if (lsResult.error) {
    checkValue('git diff succeeded', false, lsResult.error?.message ?? 'git error');
    console.log(JSON.stringify({ script: 'qa-syntax-check', pass: false, checks, failed, skipped: false, environment_error: lsResult.error?.message ?? null, duration_ms: Date.now() - start }));
    process.exit(1);
  }
}

const changedFiles = (diffResult.stdout || '')
  .trim()
  .split('\n')
  .map(f => f.trim())
  .filter(f => f && /\.(js|mjs|cjs)$/.test(f))
  .map(f => resolve(process.cwd(), f))
  .filter(f => existsSync(f));

const syntaxErrors = [];
for (const file of changedFiles) {
  const result = spawnSync(process.execPath, ['--check', file], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (result.status !== 0) {
    const errMsg = (result.stderr || result.stdout || '').trim().split('\n')[0];
    syntaxErrors.push({ file: file.replace(process.cwd(), '').replace(/^[\\/]/, ''), error: errMsg });
  }
}

if (changedFiles.length === 0) {
  checks.push({ name: 'syntax check changed JS files', pass: true, message: 'OK - no JS/MJS/CJS files changed in last commit' });
} else {
  checkValue(
    `syntax check ${changedFiles.length} file(s)`,
    syntaxErrors.length === 0,
    `${syntaxErrors.length} file(s) have syntax errors:\n${syntaxErrors.map(e => `  ${e.file}: ${e.error}`).join('\n')}`
  );
}

if (checks.every(c => c.pass)) {
  checks.forEach(c => {
    if (c.name.startsWith('syntax check')) c.message = `OK - ${changedFiles.length} file(s) checked, no syntax errors`;
  });
}

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-syntax-check', pass, checks, failed, skipped: false, environment_error: null, duration_ms: Date.now() - start }));
process.exit(pass ? 0 : 1);

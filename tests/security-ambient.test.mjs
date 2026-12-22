import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { scanSecurityIntroductions } from '../src/security/ambient.js';
import { scanSecrets } from '../src/security/scanners.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const PARENT = 'abcdef0123456789abcdef0123456789abcdef01';
const token = 'AKIA7Q3M9Z2X6C8V4B1N';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-ambient-'));
  await writeFile(join(root, 'tracked.js'), 'existing();\n');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
function runnerFor(diff, calls = [], { cancel = false } = {}) {
  return async ({ command, args, shell, signal }) => {
    calls.push({ command, args, shell });
    assert.equal(shell, false);
    if (command !== 'git') return { code: 1, stdout: '', stderr: '' };
    if (args[0] === 'rev-list') return { code: 0, stdout: `${HEAD} ${PARENT}\n`, stderr: '' };
    if (args[0] === 'diff') {
      if (cancel) signal?.dispatchEvent?.(new Event('abort'));
      return cancel ? { code: null, cancelled: true, stdout: '', stderr: '' } : { code: 0, stdout: diff, stderr: '' };
    }
    return { code: 0, stdout: `${HEAD}\n`, stderr: '' };
  };
}

test('known-value introductions share committed semantic identity with a full scan and remain masked', async () => {
  const f = await fixture();
  try {
    const value = 'fixture-value-with-no-provider-pattern';
    const source = `export function handler() {\n  return '${value}';\n}\n`;
    await writeFile(join(f.root, 'tracked.js'), source);
    const knownSecretsResult = {status:'ready',entries:[{id:'fixture-id',value,provider:'Vault'}]};
    const diff = ['diff --git a/tracked.js b/tracked.js','--- a/tracked.js','+++ b/tracked.js','@@ -1,2 +1,3 @@', ' export function handler() {',`+  return '${value}';`,' }',''].join('\n');
    const baseRunner = runnerFor(diff);
    const runCommand = input => input.args[0] === 'show' && input.args[1] === `${HEAD}:tracked.js`
      ? {code:0,stdout:source,stderr:''} : baseRunner(input);
    const ambient = await scanSecurityIntroductions({root:f.root,commit:HEAD,previousCommit:PARENT,knownSecretsResult,runCommand});
    const full = await scanSecrets({root:f.root,knownSecretsResult});
    assert.equal(ambient.findings.length, 1);
    assert.equal(full.findings.length, 1);
    assert.equal(ambient.findings[0].container, full.findings[0].container);
    assert.equal(ambient.findings[0].scanner, 'vault');
    assert.ok(!JSON.stringify(ambient).includes(value));
  } finally { await f.cleanup(); }
});

test('reports secrets introduced on added lines with actual new-file anchors', async () => {
  const f = await fixture();
  try {
    const diff = [
      `diff --git a/tracked.js b/tracked.js`,
      `--- a/tracked.js`, `+++ b/tracked.js`, `@@ -1 +1,3 @@`,
      ` existing();`, `+// introduced`, `+const key = '${token}';`,
      `diff --git a/removed.js b/removed.js`, `deleted file mode 100644`,
      `--- a/removed.js`, `+++ /dev/null`, `@@ -1 +0,0 @@`, `-${token}`,
      '',
    ].join('\n');
    const result = await scanSecurityIntroductions({ project: { path: f.root }, root: f.root, commit: HEAD, previousCommit: PARENT, knownSecretsResult: { status: 'ready', entries: [] }, runCommand: runnerFor(diff) });
    assert.equal(result.status, 'completed');
    assert.equal(result.introductionsOnly, true);
    assert.equal(result.fullHistory, false);
    const finding = result.findings.find((item) => item.ruleId === 'aws-access-key');
    assert.ok(finding);
    assert.equal(finding.occurrences[0].path, 'tracked.js');
    assert.equal(finding.occurrences[0].line, 3);
    assert.equal(finding.occurrences[0].evidence.includes(token), false);
    assert.ok(result.coverage.some((item) => item.path === 'removed.js' && item.status === 'scanned'));
  } finally { await f.cleanup(); }
});

test('binary and pure rename records are represented without findings', async () => {
  const f = await fixture();
  try {
    const diff = [
      'diff --git a/old.js b/new.js', 'similarity index 100%', 'rename from old.js', 'rename to new.js',
      'diff --git a/icon.png b/icon.png', 'index 1111111..2222222 100644', 'Binary files a/icon.png and b/icon.png differ', '',
    ].join('\n');
    const result = await scanSecurityIntroductions({ project: { path: f.root }, root: f.root, commit: HEAD, previousCommit: PARENT, knownSecretsResult: { status: 'ready', entries: [] }, runCommand: runnerFor(diff) });
    assert.equal(result.findings.length, 0);
    assert.ok(result.coverage.some((item) => item.path === 'icon.png' && item.status === 'not_applicable'));
    assert.ok(result.coverage.some((item) => item.path === 'new.js' && item.status === 'scanned'));
  } finally { await f.cleanup(); }
});

test('rejects arbitrary revision arguments before invoking Git', async () => {
  const f = await fixture(); const calls = [];
  try {
    const result = await scanSecurityIntroductions({ project: { path: f.root }, root: f.root, commit: `${HEAD};touch pwned`, previousCommit: PARENT, knownSecretsResult: { status: 'ready', entries: [] }, runCommand: runnerFor('', calls) });
    assert.equal(result.status, 'partial');
    assert.equal(calls.length, 0);
    assert.match(result.coverage[0].reason, /hexadecimal/);
  } finally { await f.cleanup(); }
});

test('cancellation leaves an explicit gap and cancelled status', async () => {
  const f = await fixture(); const calls = [];
  try {
    const result = await scanSecurityIntroductions({ project: { path: f.root }, root: f.root, commit: HEAD, previousCommit: PARENT, signal: new AbortController().signal, runCommand: runnerFor('', calls, { cancel: true }) });
    assert.equal(result.status, 'cancelled');
    assert.ok(result.coverage.some((item) => item.status === 'gap'));
  } finally { await f.cleanup(); }
});

test('default revision resolution uses bounded read-only Git commands', async () => {
  const f = await fixture(); const calls = [];
  try {
    const result = await scanSecurityIntroductions({ project: { path: f.root }, root: f.root, runCommand: runnerFor('', calls) });
    assert.equal(result.revision.commit, HEAD);
    assert.equal(result.revision.previousCommit, PARENT);
    assert.equal(calls.every((call) => call.command !== 'npm' && call.shell === false), true);
    assert.equal(calls.some((call) => call.args.includes('diff')), true);
    assert.equal(calls.some((call) => ['reset', 'checkout', 'write-tree'].includes(call.args[0])), false);
  } finally { await f.cleanup(); }
});

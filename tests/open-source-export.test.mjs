import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';

const script = fileURLToPath(new URL('../scripts/open-source-export.mjs', import.meta.url));

test('export check identifies credential families, private paths and forbidden entries', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-export-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payload = 'ExampleOnly'.repeat(4);
  const tokens = [
    ['anthropic', 'sk-ant-' + payload], ['openai', 'sk-proj-' + payload],
    ['stripe', 'sk_test_' + payload], ['github', 'ghp_' + payload],
    ['aws', 'AKIA' + 'X'.repeat(16)], ['google', 'AIza' + 'x'.repeat(35)],
    ['slack', 'xoxb-' + payload], ['neon', 'npg_' + payload],
    ['sendgrid', ['SG', payload, payload].join('.')], ['private-key', ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')],
    ['database-password', 'postgres://' + 'example:fixture@localhost/db'],
    ['jwt', ['eyJmaXh0dXJl', 'cGF5bG9hZA', 'c2ln'].join('.')],
    ['gmail', 'example@' + 'gmail.com'], ['author-email', 'chris@' + 'sivants.com'],
    ['username', 'csa' + 'ru'], ['drive-path', ['D:', 'work'].join('\\')],
    ['user-path', ['C:', 'Users', 'example'].join('\\')],
  ];
  const probe = join(root, 'probe.txt');
  writeFileSync(probe, Buffer.from(tokens.map(([, value]) => value).join('\n'), 'utf16le'));
  mkdirSync(join(root, 'context'));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const result = run('--check', root);
  assert.equal(result.status, 1, result.stderr);
  for (const [rule] of tokens) assert.ok(result.stderr.includes(rule + ' in "probe.txt"'), rule);
  assert.match(result.stderr, /excluded path in "context"/);
  assert.ok(!result.stderr.includes(payload));
  rmSync(probe);
  rmSync(join(root, 'context'), { recursive: true });
  const clean = run('--check', root);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).fileCount, 0);

  // Simulate a linked-worktree marker without initializing a repository.
  writeFileSync(join(root, '.git'), 'gitdir: fixture\n');
  const nested = join(root, 'staging');
  const unsafe = run(nested);
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /worktree/);
  assert.equal(existsSync(nested), false);
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gitAsync } from './helpers/git.mjs';

import { writeClaudeProjectMcpConfig } from '../src/claude-project-mcp-config.js';
import { writeProjectOrbitCodexConfig } from '../src/codex-config.js';
import { gitAddCommitPush, _setRunGit } from '../src/apollo/bindings/operate.js';
import {
  rejectCredentialBearingStagePaths,
  scanRegisteredProjectsForTrackedCredentials,
} from '../src/project-credential-guard.js';

const roots = [];

function git(args, cwd) {
  return gitAsync(cwd, args);
}

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-credential-5705-'));
  roots.push(root);
  await git(['init'], root);
  return root;
}

test.after(async () => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

test('fresh project configs are ignored before credential-bearing files are written', async () => {
  const root = await repository();
  await writeClaudeProjectMcpConfig({ projectRoot: root, mode: 'enabled', endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: '[REDACTED]', projectSlug: 'fixture' });
  const afterClaude = await git(['status', '--porcelain', '--', '.mcp.json'], root);
  assert.equal(afterClaude.stdout.trim(), '');
  await writeProjectOrbitCodexConfig({ projectRoot: root, mode: 'enabled', endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: '[REDACTED]', projectSlug: 'fixture' });

  const { stdout } = await git(['status', '--porcelain', '--', '.mcp.json', '.codex/config.toml'], root);
  assert.equal(stdout.trim(), '');
  const gitignore = await readFile(join(root, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\/\.mcp\.json$/m);
  assert.match(gitignore, /^\/\.codex\/config\.toml$/m);
});

test('tracked credential path yields an actionable warning instead of a silent rewrite', async () => {
  const root = await repository();
  await writeFile(join(root, '.mcp.json'), '{"mcpServers":{}}\n', 'utf8');
  await git(['add', '--', '.mcp.json'], root);

  const result = await writeClaudeProjectMcpConfig({ projectRoot: root, mode: 'enabled', endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: '[REDACTED]', projectSlug: 'fixture' });
  assert.equal(result.conflict, true);
  assert.match(result.reason, /\.mcp\.json is already tracked/);
  assert.match(result.reason, /next commit/);
  assert.match(await readFile(join(root, '.gitignore'), 'utf8'), /^\/\.mcp\.json$/m);
});

test('startup scan reports registered tracked credential paths without secret values', async () => {
  const root = await repository();
  await writeFile(join(root, '.mcp.json'), '{"mcpServers":{}}\n', 'utf8');
  await git(['add', '--', '.mcp.json'], root);
  const messages = [];
  const result = await scanRegisteredProjectsForTrackedCredentials({ projects: { fixture: { path: root } } }, { log: (message) => messages.push(message) });
  assert.deepEqual(result.targets[0].trackedPaths, ['.mcp.json']);
  assert.match(messages[0], /fixture/);
  assert.match(messages[0], /\.mcp\.json/);
});

test('Commit & Push path guard refuses credential-bearing paths and artifacts', () => {
  assert.deepEqual(rejectCredentialBearingStagePaths(['src/app.js', '.mcp.json', '.codex\\config.toml', '.orbit/artifacts/run.json']), [
    '.mcp.json', '.codex/config.toml', '.orbit/artifacts/run.json',
  ]);
});

test('Apollo Commit & Push refuses a credential-bearing staging set before git add', async () => {
  let calls = 0;
  _setRunGit(() => { calls += 1; throw new Error('git must not run'); });
  const result = await gitAddCommitPush({ projects: { fixture: { path: process.cwd() } } }, {
    projectSlug: 'fixture', message: 'test', paths: ['.mcp.json'], allowProtectedBranch: true,
  });
  assert.equal(calls, 0);
  assert.match(result.reason, /credential-bearing path/);
});

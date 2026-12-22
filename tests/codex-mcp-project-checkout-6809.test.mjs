import './helpers/codex-mcp-sandbox.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { git as gitSync, gitAsync } from './helpers/git.mjs';
import { writeProjectOrbitCodexConfig, syncCodexMcpConfig } from '../src/codex-config.js';

const fixtureRoots = [];
const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

async function git(args, cwd) {
  return gitAsync(cwd, args);
}

async function createFixture() {
  const root = await mkdtemp(join(scratchRoot, 'codex-mcp-project-6809-'));
  fixtureRoots.push(root);
  await git(['init', '-q'], root);
  await git(['config', 'user.email', 'orbit-test@sivants.local'], root);
  await git(['config', 'user.name', 'Orbit Test'], root);
  await writeFile(join(root, '.gitignore'), [
    '/.mcp.json',
    '/.codex/config.toml',
    '/.orbit/artifacts',
    '/.orbit-artifacts',
    '',
  ].join('\n'), 'utf8');
  await git(['add', '--', '.gitignore'], root);
  await git(['commit', '-q', '-m', 'fixture baseline'], root);
  return root;
}

test.after(async () => {
  await Promise.all(fixtureRoots.map((root) => rm(root, { recursive: true, force: true })));
});

test('project Codex MCP writers leave the fixture status byte-identical', async () => {
  const projectRoot = await createFixture();
  const before = (await git(['status', '--porcelain'], projectRoot)).stdout;

  await writeProjectOrbitCodexConfig({
    projectRoot,
    mode: 'enabled',
    endpoint: 'http://127.0.0.1:1/mcp-v2',
    credential: 'fixture-token',
    projectSlug: 'fixture',
  });
  const afterProjectWriter = (await git(['status', '--porcelain'], projectRoot)).stdout;
  assert.equal(afterProjectWriter, before);
  assert.equal(gitSync(projectRoot, ['check-ignore', '--quiet', '--', '.codex/orbit-mcp-managed.json']), '');

  const siblingRoot = await createFixture();
  const siblingBefore = (await git(['status', '--porcelain'], siblingRoot)).stdout;
  await syncCodexMcpConfig({
    codexDir: join(siblingRoot, '.codex'),
    credential: 'tok_fixture_global_6809',
  });
  const siblingAfter = (await git(['status', '--porcelain'], siblingRoot)).stdout;
  assert.equal(siblingAfter, siblingBefore);
  assert.equal(gitSync(siblingRoot, ['check-ignore', '--quiet', '--', '.codex/orbit-mcp-managed.json']), '');

  assert.match(await readFile(join(projectRoot, '.codex', 'orbit-mcp-managed.json'), 'utf8'), /managedNames/);
  assert.match(await readFile(join(siblingRoot, '.codex', 'orbit-mcp-managed.json'), 'utf8'), /managedNames/);
});

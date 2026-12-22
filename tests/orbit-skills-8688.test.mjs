import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSkillsToolCategory } from '../src/mcp-tools/skills.js';
import { MCP_READ_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { seedOrbitSkills, startOrbitSkillSync, syncOrbitSkills } from '../src/orbit-skills.js';
import { _buildProjectRuleContent } from '../src/project-rule-files.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const targetParts = {
  claude: ['.claude', 'skills'],
  agents: ['.agents', 'skills'],
  codex: ['.codex', 'skills'],
  gemini: ['.gemini', 'skills'],
  opencode: ['.config', 'opencode', 'skills'],
  grok: ['.grok', 'skills'],
  antigravityCli: ['.gemini', 'antigravity-cli', 'skills'],
  antigravityShared: ['.gemini', 'config', 'skills'],
};
const bundledDefaults = resolve('defaults', 'skills');
const legacyBundles = ['blind-app-critique', 'blind-game-critique', 'orbit-benchmark', 'orbit-brainstorm'];
const newBundles = ['orbit-ledger', 'orbit-security', 'orbit-studio', 'orbit-sweep', 'orbit-triage'];

async function fixture(t, targets = ['codex']) {
  const scratch = resolve('.orbit', 'tmp');
  await mkdir(scratch, { recursive: true });
  const home = await mkdtemp(join(scratch, 'skills-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const target of targets) await mkdir(join(home, ...targetParts[target]), { recursive: true });
  return home;
}

function sourcePath(home, name) {
  return join(home, '.orbit', 'skills', name);
}

function targetPath(home, name, id = 'codex') {
  return join(home, ...targetParts[id], name);
}

async function writeSkill(path, description = 'A workflow skill.') {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'SKILL.md'), `---\nname: example\ndescription: ${description}\n---\n\n# Example\n`);
}

async function list(home) {
  const reply = await createSkillsToolCategory({ home }).execute('orbit_skills_list');
  assert.equal(reply.isError, undefined, reply.content[0].text);
  return JSON.parse(reply.content[0].text);
}

test('A new skill reaches all present targets', async t => {
  const home = await fixture(t, Object.keys(targetParts));
  const source = sourcePath(home, 'example');
  await writeSkill(source, '>\n  A workflow skill\n  with a folded description.');
  await mkdir(join(source, 'support', 'empty'), { recursive: true });
  const bytes = Buffer.from([0, 200, 255]);
  await writeFile(join(source, 'support', 'sample.bin'), bytes);

  assert.equal((await list(home)).skills[0].sync.codex.status, 'missing');
  await assert.rejects(lstat(targetPath(home, 'example')), { code: 'ENOENT' });
  await syncOrbitSkills({ home });

  const [skill] = (await list(home)).skills;
  assert.equal(skill.name, 'example');
  assert.equal(skill.description, 'A workflow skill with a folded description.');
  assert.equal(skill.path, join(source, 'SKILL.md'));
  for (const id of Object.keys(targetParts)) {
    const copy = targetPath(home, 'example', id);
    assert.deepEqual(skill.sync[id], { path: copy, status: 'in_sync' });
    assert.equal((await lstat(copy)).isSymbolicLink(), false);
    assert.equal((await lstat(join(copy, 'support', 'empty'))).isDirectory(), true);
    assert.deepEqual(await readFile(join(copy, 'support', 'sample.bin')), bytes);
    assert.match(JSON.parse(await readFile(join(copy, '.orbit-managed'), 'utf8')).hash, /^[a-f0-9]{64}$/);
  }
});

test('An unmanaged skill with the same name is left untouched and reported', async t => {
  const home = await fixture(t);
  const source = sourcePath(home, 'example');
  const userSkill = targetPath(home, 'example');
  await writeSkill(source, 'Orbit content');
  await writeSkill(userSkill, 'User content');
  const original = await readFile(join(userSkill, 'SKILL.md'));
  await syncOrbitSkills({ home });
  const result = await list(home);
  assert.equal(result.skills[0].sync.codex.status, 'unmanaged');
  assert.equal(result.skills[0].sync.agents.status, 'target_missing');
  await assert.rejects(lstat(join(home, '.agents')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(userSkill, '.orbit-managed')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(userSkill, 'SKILL.md')), original);
  await rm(source, { recursive: true });
  await syncOrbitSkills({ home });
  assert.deepEqual(await readFile(join(userSkill, 'SKILL.md')), original);
});

test('An in-place edit to a managed copy is reported as a conflict and not overwritten', async t => {
  const home = await fixture(t, ['codex', 'agents']);
  const source = sourcePath(home, 'example');
  await writeSkill(source);
  await syncOrbitSkills({ home });
  const codex = targetPath(home, 'example');
  const marker = await readFile(join(codex, '.orbit-managed'));
  await writeFile(join(codex, 'local.txt'), 'Local edit in a supporting file');
  await writeSkill(source, 'New source');
  await syncOrbitSkills({ home });

  const [skill] = (await list(home)).skills;
  assert.equal(skill.sync.codex.status, 'conflict');
  assert.equal(skill.sync.agents.status, 'in_sync');
  assert.deepEqual(await readFile(join(codex, '.orbit-managed')), marker);
  assert.equal(await readFile(join(codex, 'local.txt'), 'utf8'), 'Local edit in a supporting file');
  assert.match(await readFile(join(codex, 'SKILL.md'), 'utf8'), /A workflow skill/);
  assert.match(await readFile(join(targetPath(home, 'example', 'agents'), 'SKILL.md'), 'utf8'), /New source/);
});

test('Deleting a source skill removes only managed copies whose contents still match their marker. Preserve and report any edited managed copy as a conflict.', async t => {
  const home = await fixture(t, ['codex', 'agents', 'claude', 'grok']);
  const source = sourcePath(home, 'example');
  await writeSkill(source);
  await writeSkill(targetPath(home, 'example', 'claude'), 'User original');
  const grok = targetPath(home, 'example', 'grok');
  await syncOrbitSkills({ home });
  const codex = targetPath(home, 'example');
  await writeSkill(codex, 'Edited copy');
  // A copied marker must not grant ownership over another directory.
  await rm(grok, { recursive: true });
  await cp(targetPath(home, 'example', 'agents'), grok, { recursive: true });
  await rm(source, { recursive: true });
  await syncOrbitSkills({ home });

  const [skill] = (await list(home)).skills;
  assert.equal(skill.sourceMissing, true);
  assert.equal(skill.sync.codex.status, 'conflict');
  assert.match(await readFile(join(codex, 'SKILL.md'), 'utf8'), /Edited copy/);
  assert.equal(skill.sync.claude.status, 'unmanaged');
  assert.match(await readFile(join(targetPath(home, 'example', 'claude'), 'SKILL.md'), 'utf8'), /User original/);
  assert.equal(skill.sync.grok.status, 'conflict');
  assert.match(await readFile(join(grok, 'SKILL.md'), 'utf8'), /A workflow skill/);
  await assert.rejects(lstat(targetPath(home, 'example', 'agents')), { code: 'ENOENT' });
});

test("Seeding doesn't clobber an edited source", async t => {
  const home = await fixture(t);
  const edited = sourcePath(home, 'orbit-brainstorm');
  const benchmark = sourcePath(home, 'orbit-benchmark');
  await writeSkill(edited, 'Edited source');
  const original = await readFile(join(edited, 'SKILL.md'));
  await seedOrbitSkills({ home, defaults: bundledDefaults });
  assert.deepEqual(await readFile(join(edited, 'SKILL.md')), original);
  assert.deepEqual(await readFile(join(benchmark, 'SKILL.md')), await readFile('defaults/skills/orbit-benchmark/SKILL.md'));
  await rm(benchmark, { recursive: true });
  await seedOrbitSkills({ home, defaults: bundledDefaults });
  await assert.rejects(lstat(benchmark), { code: 'ENOENT' });
  await rm(edited, { recursive: true });
  await seedOrbitSkills({ home, defaults: bundledDefaults });
  await assert.rejects(lstat(edited), { code: 'ENOENT' });
});

test('A fresh home receives every bundled skill', async t => {
  const home = await fixture(t, []);
  await seedOrbitSkills({ home, defaults: bundledDefaults });
  const names = await readdir(bundledDefaults);
  for (const name of [...legacyBundles, ...newBundles]) assert.ok(names.includes(name), name);
  for (const name of names) {
    assert.deepEqual(await readFile(join(sourcePath(home, name), 'SKILL.md')),
      await readFile(join(bundledDefaults, name, 'SKILL.md')));
  }
});

test('Startup upgrades a legacy home, syncs new bundles to every target and honors deletions', async t => {
  const home = await fixture(t, Object.keys(targetParts));
  for (const name of legacyBundles) await cp(join(bundledDefaults, name), sourcePath(home, name), { recursive: true });
  await writeFile(join(home, '.orbit', '.skills-seeded'), '');
  await syncOrbitSkills({ home });
  const deletedLegacy = 'orbit-brainstorm';
  await rm(sourcePath(home, deletedLegacy), { recursive: true });

  const stop = await startOrbitSkillSync({ home, defaults: bundledDefaults });
  try {
    for (const name of newBundles) {
      const expected = await readFile(join(bundledDefaults, name, 'SKILL.md'));
      assert.deepEqual(await readFile(join(sourcePath(home, name), 'SKILL.md')), expected);
      for (const id of Object.keys(targetParts)) {
        assert.deepEqual(await readFile(join(targetPath(home, name, id), 'SKILL.md')), expected);
        assert.ok((await lstat(join(targetPath(home, name, id), '.orbit-managed'))).isFile());
      }
    }
    await rm(sourcePath(home, newBundles[0]), { recursive: true });
  } finally {
    await stop();
  }

  const stopAgain = await startOrbitSkillSync({ home, defaults: bundledDefaults });
  try {
    for (const name of [deletedLegacy, newBundles[0]]) {
      await assert.rejects(lstat(sourcePath(home, name)), { code: 'ENOENT' });
      for (const id of Object.keys(targetParts)) {
        await assert.rejects(lstat(targetPath(home, name, id)), { code: 'ENOENT' });
      }
    }
  } finally {
    await stopAgain();
  }
});

test('New skill instructions name only registered MCP tools', async () => {
  const registry = new Set(extractBuiltInMcpToolNames(process.cwd()));
  for (const name of newBundles) {
    const instructions = await readFile(join(bundledDefaults, name, 'SKILL.md'), 'utf8');
    const tools = new Set(instructions.match(/\b(?:orbit|is)_[a-z][a-z0-9_]*\b/g));
    assert.ok(tools.size, `${name} has no tool references`);
    for (const tool of tools) assert.ok(registry.has(tool), `${name} references unknown MCP tool ${tool}`);
  }
});

test('Skill sync never writes through linked targets or copies linked supporting files', async t => {
  const home = await fixture(t);
  const linked = join(home, 'other-skills');
  await mkdir(linked);
  await mkdir(join(home, '.agents'));
  await symlink(linked, join(home, '.agents', 'skills'), 'junction');
  const source = sourcePath(home, 'example');
  await writeSkill(source);
  await syncOrbitSkills({ home });
  assert.equal((await list(home)).skills[0].sync.agents.status, 'error');
  await assert.rejects(lstat(join(linked, 'example')), { code: 'ENOENT' });

  await symlink(linked, join(source, 'linked-data'), 'junction');
  await writeSkill(source, 'Changed with a linked file');
  await syncOrbitSkills({ home });
  assert.equal((await list(home)).skills[0].sync.codex.status, 'source_invalid');
  assert.match(await readFile(join(targetPath(home, 'example'), 'SKILL.md'), 'utf8'), /A workflow skill/);
});

test('Service reconciles on startup and after a nested source edit', async t => {
  const home = await fixture(t);
  const stop = await startOrbitSkillSync({ home, defaults: bundledDefaults });
  try {
    const before = await list(home);
    assert.equal(before.skills.find(skill => skill.name === 'orbit-benchmark').sync.codex.status, 'in_sync');
    const source = sourcePath(home, 'orbit-benchmark');
    await mkdir(join(source, 'support'));
    await writeFile(join(source, 'support', 'notes.txt'), 'New support notes');

    const copy = join(targetPath(home, 'orbit-benchmark'), 'support', 'notes.txt');
    for (let attempt = 0; attempt < 100; attempt++) {
      const skill = (await list(home)).skills.find(item => item.name === 'orbit-benchmark');
      if (skill?.sync.codex.status === 'in_sync') break;
      await delay(50);
    }
    assert.equal(await readFile(copy, 'utf8'), 'New support notes');
    assert.equal((await list(home)).skills.find(skill => skill.name === 'orbit-benchmark').sync.codex.status, 'in_sync');
  } finally {
    await stop();
  }
});

test('MCP advertises a read-only skills tool and generated interactive rules point to the source', async t => {
  const home = await fixture(t, []);
  assert.ok(extractBuiltInMcpToolNames(process.cwd()).includes('orbit_skills_list'));
  assert.ok(MCP_READ_TOOL_NAMES.has('orbit_skills_list'));
  const rules = _buildProjectRuleContent({}, home, 'test', { projectRules: '', globalContext: '' });
  assert.match(rules, /## GLOBAL CONVENTIONS\s+Orbit skills live in `~\/.orbit\/skills`/);
});

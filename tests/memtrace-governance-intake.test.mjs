import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MemtraceGovernanceIntake, isMemtraceGovernanceIntakeEnabled } from '../src/memtrace-governance-intake.js';

async function makeScratch(t) {
  const parent = resolve('.orbit/tmp');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'governance-intake-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('governance intake is default-on with Memtrace and honors its explicit toggle', () => {
  assert.equal(isMemtraceGovernanceIntakeEnabled({ memtrace: { enabled: true }, settings: {} }), true);
  assert.equal(isMemtraceGovernanceIntakeEnabled({ memtrace: { enabled: true }, settings: { memtraceGovernanceIntakeEnabled: false } }), false);
  assert.equal(isMemtraceGovernanceIntakeEnabled({ memtrace: { enabled: false }, settings: {} }), false);
});

test('governance preview is idle-gated, safe, and only reruns for meaningful changes', async t => {
  const root = await makeScratch(t);
  const projectPath = join(root, 'project');
  const rulePath = join(projectPath, 'AGENTS.md');
  const calls = [];
  let gateCalls = 0;
  await mkdir(projectPath, { recursive: true });
  await writeFile(rulePath, '# Rules\nfirst\n', 'utf8');
  const intake = new MemtraceGovernanceIntake({
    statePath: join(root, 'state.json'),
    queueIdle: async () => ({ idle: ++gateCalls > 1, runningCount: gateCalls > 1 ? 0 : 1 }),
    idleGateDelayMs: 1,
    commandCwd: projectPath,
    resolveBinary: async () => ({ exe: 'memtrace-test' }),
    execFileAsync: async (exe, args, options) => { calls.push({ exe, args, options }); },
    log: () => {},
  });
  t.after(() => intake.stop());

  const first = await intake.schedule([rulePath]);
  assert.equal(first[0].ok, true);
  assert.equal(gateCalls >= 2, true);
  assert.deepEqual(calls[0].args, ['govern', resolve(rulePath)]);
  assert.equal(calls[0].args.includes('--accept-all'), false);
  assert.equal(calls[0].options.cwd, resolve(projectPath));

  const unchanged = await intake.schedule([rulePath]);
  assert.equal(unchanged[0].reason, 'unchanged');
  assert.equal(calls.length, 1);

  await writeFile(rulePath, '# Rules\nsecond\n', 'utf8');
  await intake.schedule([rulePath]);
  assert.equal(calls.length, 2);
});

test('one-time backfill previews each existing managed rule file once', async t => {
  const root = await makeScratch(t);
  const projectPath = join(root, 'project');
  await mkdir(projectPath, { recursive: true });
  await writeFile(join(projectPath, 'ORBIT.md'), '# Orbit\n', 'utf8');
  await writeFile(join(projectPath, 'AGENTS.md'), '# Agents\n', 'utf8');
  const calls = [];
  const statePath = join(root, 'backfill-state.json');
  const intake = new MemtraceGovernanceIntake({
    statePath,
    queueIdle: async () => true,
    resolveBinary: async () => ({ exe: 'memtrace-test' }),
    execFileAsync: async (_exe, args) => { calls.push(args); },
    log: () => {},
  });
  t.after(() => intake.stop());

  const first = await intake.backfill({ orbit: { path: projectPath } });
  const second = await intake.backfill({ orbit: { path: projectPath } });
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(first, { ok: true, paths: 2 });
  assert.equal(second.skipped, true);
  assert.equal(calls.length, 2);
  assert.equal(calls.every(args => args[0] === 'govern' && !args.includes('--accept-all')), true);
  assert.equal(state.backfillVersion, 1);
});

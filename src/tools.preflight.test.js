import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createToolExecutor, ORBIT_TOOL_DEFS } from './tools.js';

async function withTempProject(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-preflight-tools-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('orbit_write_file direct writes project files', async () => {
  await withTempProject(async (projectPath) => {
    const calls = [];
    const enqueues = [];
    const execute = createToolExecutor(
      { projects: { test: { path: projectPath } } },
      {
        queueEnqueueForApproval: (...args) => {
          enqueues.push(args);
          return 501;
        },
        kickOffMemtracePreflight: (...args) => calls.push(args),
      },
    );

    const target = join(projectPath, 'new-file.txt');
    const result = await execute('orbit_write_file', { path: target, content: 'hello' });

    assert.equal(result.written, true);
    assert.equal(result.created, true);
    assert.equal(result.bytes, 5);
    assert.equal(readFileSync(target, 'utf8'), 'hello');
    assert.equal(enqueues.length, 0);
    assert.equal(calls.length, 0);
  });
});

test('orbit_write_file description starts with the destructive overwrite warning', () => {
  const def = ORBIT_TOOL_DEFS.find((tool) => tool.name === 'orbit_write_file');
  assert.ok(def, 'orbit_write_file tool definition missing');
  assert.equal(
    def.description.startsWith('WARNING: OVERWRITES the ENTIRE file. All existing content is destroyed. Use orbit_edit_file or str_replace for partial changes. Only use this tool when you intend to replace the complete file contents.'),
    true,
  );
});

test('orbit_write_file requires confirmation for existing files above 5KB unless force is true', async () => {
  await withTempProject(async (projectPath) => {
    const logs = [];
    const execute = createToolExecutor(
      { projects: { test: { path: projectPath } } },
      {
        logFn: (...args) => logs.push(args.join(' ')),
      },
    );

    const target = join(projectPath, 'large-existing.txt');
    writeFileSync(target, 'x'.repeat(6 * 1024), 'utf8');

    const gated = await execute('orbit_write_file', { path: target, content: 'replacement text' });
    assert.equal(gated.status, 'requires_confirmation');
    assert.equal(gated.data.action_id, 'orbit_write_file_confirm');
    assert.match(gated.data.message, /large-existing\.txt/i);
    assert.equal(readFileSync(target, 'utf8'), 'x'.repeat(6 * 1024));

    const forced = await execute('orbit_write_file', { path: target, content: 'replacement text', force: true });
    assert.equal(forced.written, true);
    assert.equal(forced.created, false);
    assert.equal(readFileSync(target, 'utf8'), 'replacement text');
    assert.match(logs.join('\n'), /\[write-file\] WARNING: overwrote existing file .*large-existing\.txt \([0-9.]+KB\)/);
  });
});

test('orbit_write_file blocks protected files unless force is true', async () => {
  await withTempProject(async (projectPath) => {
    const calls = [];
    const enqueues = [];
    const execute = createToolExecutor(
      { projects: { test: { path: projectPath } } },
      {
        queueEnqueueForApproval: (...args) => {
          enqueues.push(args);
          return 601;
        },
        kickOffMemtracePreflight: (...args) => calls.push(args),
      },
    );

    const blockedTarget = join(projectPath, '.env.local');
    const blocked = await execute('orbit_write_file', { path: blockedTarget, content: 'SECRET=1' });
    assert.match(blocked.error, /orbit_write_file blocked.*\.env\.local.*pass force=true/i);
    assert.equal(enqueues.length, 0);
    assert.equal(calls.length, 0);

    const forcedTarget = join(projectPath, 'AGENTS.md');
    const forced = await execute('orbit_write_file', { path: forcedTarget, content: '# Updated', force: true });
    assert.equal(forced.written, true);
    assert.equal(forced.created, true);
    assert.equal(forced.bytes, 9);
    assert.equal(readFileSync(forcedTarget, 'utf8'), '# Updated');
    assert.equal(enqueues.length, 0);
    assert.equal(calls.length, 0);
  });
});

test('orbit_delete_file approval staging kicks off Memtrace preflight', async () => {
  await withTempProject(async (projectPath) => {
    const calls = [];
    const enqueues = [];
    const target = join(projectPath, 'delete-me.txt');
    writeFileSync(target, 'delete me', 'utf8');
    const execute = createToolExecutor(
      { projects: { test: { path: projectPath } } },
      {
        queueEnqueueForApproval: (...args) => {
          enqueues.push(args);
          return 502;
        },
        kickOffMemtracePreflight: (...args) => calls.push(args),
      },
    );

    const result = await execute('orbit_delete_file', { path: target });

    assert.equal(result.staged, true);
    assert.equal(result.id, 502);
    assert.equal(enqueues.length, 1);
    assert.equal(enqueues[0][0], 'test');
    assert.equal(enqueues[0][3], 'pending_approval');
    assert.match(enqueues[0][1], /^FILE DELETE:/);
    assert.deepEqual(calls, [[502, 'test', enqueues[0][1]]]);
  });
});

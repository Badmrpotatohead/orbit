import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const source = path => readFileSync(join(root, path), 'utf8');
const sourceFiles = (directory = join(root, 'src')) => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const path = join(directory, entry.name);
  if (entry.isDirectory()) return sourceFiles(path);
  return entry.isFile() && entry.name.endsWith('.js') ? [path] : [];
});

test('#6845 pool availability has exactly one SQL writer', () => {
  const writers = sourceFiles().flatMap(path => {
    const matches = readFileSync(path, 'utf8').match(/SET\s+state\s*=\s*'available'/g) || [];
    return matches.map(() => path.replace(`${root}\\`, '').replaceAll('\\', '/'));
  });
  assert.deepEqual(writers, ['src/dependency-pool-slot-release.js']);
  assert.match(source('src/worktree-run-isolation.js'), /if \(state === 'available'\)[\s\S]*releaseDependencyPoolSlotToAvailable/);
});

test('#6845 verdict-gated slot release is deleted', () => {
  assert.equal(existsSync(join(root, 'src', 'terminal-verdict-slot-release.js')), false);
  assert.doesNotMatch(source('src/queue.js'), /terminal-verdict-slot-release|terminalSlotRelease/);
});

test('#7826 exit observation defers verdict selection to completion finalization', () => {
  const server = source('src/server.js');
  const start = server.indexOf('async function handleProcessExit');
  const end = server.indexOf('function _getSpawnClaudeCodeImplementation', start);
  const handler = server.slice(start, end);
  assert.doesNotMatch(handler, /effectiveFinalStatus === 'completed' && code === 0 && !signal && _madeCommit/);
  assert.match(handler, /_terminalStatusWriteDeferred = true/);
  assert.match(server, /single-path verdict=/);
  assert.doesNotMatch(server, /scheduleDeferredFinalization|_deferredFinalizationScheduled/);
});

test('#6845 dispatch occupancy reads process exit, not settlement state', () => {
  const accounting = source('src/queue-live-slot-accounting.js');
  const server = source('src/server.js');
  assert.match(accounting, /entry\.exitCode != null/);
  assert.doesNotMatch(accounting, /_dispatchSlotReleased/);
  assert.match(server, /_exitEntry\.exitCode = code \?\?/);
});

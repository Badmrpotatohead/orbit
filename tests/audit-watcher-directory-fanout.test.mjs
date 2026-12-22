import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { startAuditWatcher } from '../src/audit-auto-queue.js';

function createProjectRoot(parent, name, auditFileCount) {
  const projectRoot = join(parent, name);
  const auditsDir = join(projectRoot, 'context', 'audits');
  mkdirSync(auditsDir, { recursive: true });
  for (let index = 0; index < auditFileCount; index += 1) {
    writeFileSync(join(auditsDir, `audit-${name}-${index}.md`), `# Audit ${index}\n`, 'utf8');
  }
  return { projectRoot, auditsDir };
}

function createFakeWatchDirectory() {
  const calls = [];
  const active = new Set();

  function watchDirectoryFn(directoryPath, options, listener) {
    const errorListeners = [];
    const handle = {
      closed: false,
      close() {
        if (handle.closed) return;
        handle.closed = true;
        active.delete(handle);
      },
      on(eventName, callback) {
        if (eventName === 'error') errorListeners.push(callback);
        return handle;
      },
    };
    calls.push({ directoryPath, options, listener, handle, errorListeners });
    active.add(handle);
    return handle;
  }

  return { active, calls, watchDirectoryFn };
}

async function waitFor(predicate, turns = 200) {
  for (let turn = 0; turn < turns; turn += 1) {
    if (predicate()) return true;
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
  }
  return false;
}

test('audit watcher keeps native handle count proportional to directories, not existing audit files', async (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-audit-watch-fanout-'));
  const first = createProjectRoot(fixtureRoot, 'first', 500);
  const second = createProjectRoot(fixtureRoot, 'second', 350);
  const unknown = createProjectRoot(fixtureRoot, 'unknown', 25);
  const fake = createFakeWatchDirectory();
  const logs = [];
  const scheduledIngestPaths = [];
  const config = {
    projects: {
      first: { path: first.projectRoot },
      firstAlias: { path: first.projectRoot },
      second: { path: second.projectRoot },
    },
  };

  let watcher = startAuditWatcher(config, {
    log: message => logs.push(message),
    watchDirectoryFn: fake.watchDirectoryFn,
    scheduleIngestPath: filePath => scheduledIngestPaths.push(resolve(filePath)),
  });
  t.after(async () => {
    await watcher?.close?.();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  assert.ok(watcher);
  assert.equal(fake.calls.length, 2, '850 existing files across two directories must create two handles');
  assert.equal(fake.active.size, 2);
  assert.ok(fake.calls.every(call => call.options.recursive === false));
  assert.ok(fake.calls.every(call => call.options.persistent === true));
  assert.match(logs.join('\n'), /Watching 2 audit directories/);

  await watcher.ready();
  const nullFilenameAudit = join(first.auditsDir, 'audit-null-filename-recovery.md');
  writeFileSync(nullFilenameAudit, '# Audit null filename recovery\n', 'utf8');
  fake.calls[0].listener('rename', null);
  assert.equal(await waitFor(() => scheduledIngestPaths.includes(resolve(nullFilenameAudit))), true,
    'a null Windows fs.watch filename must trigger bounded shallow reconciliation');

  watcher.add([first.auditsDir, second.auditsDir, unknown.auditsDir]);
  assert.equal(fake.calls.length, 2, 'add is idempotent and refuses directories outside configured projects');

  // Native fs.watch can surface directory names and relative-looking names.
  // None may escape the top-level context/audits boundary.
  assert.doesNotThrow(() => {
    fake.calls[0].listener('rename', 'archive/audit-nested.md');
    fake.calls[0].listener('rename', '..\\audit-outside.md');
    fake.calls[0].listener('rename', null);
  });

  await watcher.unwatch(first.auditsDir);
  assert.equal(fake.active.size, 1, 'build-only role changes close only that project directory');
  watcher.add(first.auditsDir);
  assert.equal(fake.calls.length, 3);
  assert.equal(fake.active.size, 2);

  await watcher.close();
  assert.equal(fake.active.size, 0);

  watcher = startAuditWatcher(config, { watchDirectoryFn: fake.watchDirectoryFn });
  assert.ok(watcher, 'close resets the singleton so a server restart can create a fresh watcher');
  assert.equal(fake.calls.length, 5);
  assert.equal(fake.active.size, 2);
  await watcher.close();
  watcher = null;
  assert.equal(fake.active.size, 0);
});

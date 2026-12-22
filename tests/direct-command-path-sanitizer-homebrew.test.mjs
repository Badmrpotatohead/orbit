// Regression cover for the macOS release-build outage: PROMPT #5803 (4ec48f736) routed
// release commands through the typed command engine, whose PATH sanitizer dropped every
// group-writable directory on non-Windows authorities. Homebrew ships /opt/homebrew/bin
// as 0o775 owned by the installing user, so `node` and `npm` became unresolvable and
// macOS builds failed with a bare `executable_missing`.
//
// These run the POSIX branch on any host by injecting stat/realpath, so they still cover
// the fix when the suite executes on Windows (where the branch is otherwise skipped).
import test from 'node:test';
import assert from 'node:assert/strict';
import { delimiter } from 'node:path';
import { _directCommandInternalsForTests } from '../src/direct-command-engine.js';

const { sanitizedPathEntries } = _directCommandInternalsForTests;

const darwin = { platform: 'darwin', nodeKind: 'desktop', available: true };
const windows = { platform: 'windows', nodeKind: 'desktop', available: true };

const MINE = typeof process.getuid === 'function' ? process.getuid() : 501;
const SOMEONE_ELSE = MINE + 1000;
const ROOT = 0;

// stat() doubles: mode is the permission bits, uid the owner.
function fakeFs(byPath) {
  return {
    realpath: (p) => p,
    stat: (p) => {
      const entry = byPath[p];
      if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isDirectory: () => true, mode: entry.mode, uid: entry.uid };
    },
  };
}

function sanitize(entries, authority, byPath) {
  const { stat, realpath } = fakeFs(byPath);
  return sanitizedPathEntries(entries.join(delimiter), authority, { stat, realpath, getuid: () => MINE });
}

test('group-writable directory owned by the current user is kept (Homebrew 0o775)', () => {
  const dir = '/opt/homebrew/bin';
  const kept = sanitize([dir], darwin, { [dir]: { mode: 0o775, uid: MINE } });
  assert.deepEqual(kept, [dir], 'the real-world Homebrew layout must resolve');
});

test('world-writable directory is rejected even when the current user owns it', () => {
  const dir = '/tmp/evil-bin';
  const kept = sanitize([dir], darwin, { [dir]: { mode: 0o777, uid: MINE } });
  assert.deepEqual(kept, [], 'world-writable is an escalation vector regardless of owner');
});

test('group-writable directory owned by another user is rejected', () => {
  const dir = '/usr/local/shared-bin';
  const kept = sanitize([dir], darwin, { [dir]: { mode: 0o775, uid: SOMEONE_ELSE } });
  assert.deepEqual(kept, [], 'another account could plant a binary there');
});

test('root-owned group-writable directory is still rejected', () => {
  const dir = '/usr/local/bin';
  const kept = sanitize([dir], darwin, { [dir]: { mode: 0o775, uid: ROOT } });
  assert.deepEqual(kept, [], 'group members other than this user could write to it');
});

test('ordinary non-writable directories are unaffected', () => {
  const mineTight = '/opt/tools/bin';
  const rootTight = '/usr/bin';
  const kept = sanitize([mineTight, rootTight], darwin, {
    [mineTight]: { mode: 0o755, uid: MINE },
    [rootTight]: { mode: 0o755, uid: ROOT },
  });
  assert.deepEqual(kept, [mineTight, rootTight]);
});

test('Windows authorities are unaffected by the POSIX permission rules', () => {
  const dir = 'C:\\Program Files\\nodejs';
  const kept = sanitize([dir], windows, { [dir]: { mode: 0o777, uid: MINE } });
  assert.deepEqual(kept, [dir], 'the permission branch is gated to non-Windows');
});

test('a directory that cannot be stat-ed is skipped rather than throwing', () => {
  const good = '/opt/homebrew/bin';
  const kept = sanitize([good, '/does/not/exist'], darwin, { [good]: { mode: 0o775, uid: MINE } });
  assert.deepEqual(kept, [good]);
});

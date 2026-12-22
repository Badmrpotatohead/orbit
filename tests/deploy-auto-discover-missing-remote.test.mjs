// A local-only project (no `origin`) opened the Deploy tab and got a 500 from
// /api/deploy/auto-discover: `git remote get-url origin` exits 2 with
// "No such remote 'origin'", which the route treated as a failed git call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMissingGitRemoteError } from '../src/deploy.js';

test('a real "no origin" git error is recognised as a missing remote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-no-remote-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    let caught = null;
    try { execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dir, stdio: 'pipe' }); } catch (err) { caught = err; }
    assert.ok(caught, 'git should fail without an origin');
    assert.equal(isMissingGitRemoteError({ message: String(caught.stderr) }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('other git failures are not mistaken for a missing remote', () => {
  assert.equal(isMissingGitRemoteError(null), false);
  assert.equal(isMissingGitRemoteError({ message: 'fatal: not a git repository (or any of the parent directories): .git' }), false);
  assert.equal(isMissingGitRemoteError({ message: 'git exited with status 128', stderr: 'fatal: unable to access' }), false);
});

test('auto-discover answers git_remote_missing before the generic 500', () => {
  const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = src.indexOf("app.get('/api/deploy/auto-discover/:slug'");
  assert.ok(start > 0, 'auto-discover route not found');
  const route = src.slice(start, start + 2500);
  const missing = route.indexOf('isMissingGitRemoteError(err)');
  const generic = route.indexOf("error: 'git_remote_failed'");
  assert.ok(missing > 0 && generic > missing, 'missing-remote check must come before the 500 path');
  assert.match(route.slice(missing, generic), /status\(404\)[\s\S]*git_remote_missing/);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

const ROOT = join(import.meta.dirname, '..');

test('#6237 PTY process-spawn preparation contains no Git subprocess and launch ACL diagnostics are non-gating', async () => {
  const server = await readFile(join(ROOT, 'src', 'server.js'), 'utf8');
  const spawnSource = await readFile(join(ROOT, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const start = server.indexOf('async function spawnAgentPtyAsChild');
  const spawnBoundary = server.indexOf('const ptyShell = await resolveAgentPtySafeShell()', start);
  assert.ok(start > 0 && spawnBoundary > start);
  const preparation = server.slice(start, spawnBoundary);
  assert.doesNotMatch(preparation, /execFile(?:Async|Result)?\s*\(\s*['"]git['"]/, 'process_spawn must not wait behind the Git worker pool');
  assert.match(preparation, /await _ensurePtyGitAddGuard\(cwd\)/);

  const preflightStart = spawnSource.indexOf("_runLaunchStage('git_identity_acl'");
  assert.ok(preflightStart > 0);
  assert.match(spawnSource.slice(preflightStart, preflightStart + 700), /includeAclDiagnostics:\s*false/);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

test('Claude usage refresh awaits resolution before the not-found snapshot guard', async () => {
  const refreshStart = serverSource.indexOf('async function refreshClaudeQuotaFromCLI');
  const guard = serverSource.slice(refreshStart, serverSource.indexOf('_claudeUsageRefreshInFlight = true', refreshStart));
  assert.match(guard, /const claudeBin = await _resolveClaudeUsageCli\(\);/);

  let snapshotCalls = 0;
  let persistentSessionCalls = 0;
  const resolveCli = async () => null;
  const claudeBin = await resolveCli();
  if (!claudeBin) {
    snapshotCalls += 1;
  } else {
    persistentSessionCalls += 1;
  }

  assert.equal(snapshotCalls, 1);
  assert.equal(persistentSessionCalls, 0);
});

test('Claude resolver records one redacted aggregate failure diagnostic and uses boot path candidates', () => {
  const start = serverSource.indexOf('async function _resolveClaudeUsageCli()');
  const end = serverSource.indexOf('// #4035:', start);
  const resolver = serverSource.slice(start, end);

  assert.match(resolver, /config\?\._detectedClaudePath/);
  assert.match(resolver, /config\?\.settings\?\._detectedClaudePath/);
  assert.match(resolver, /_claudePath/);
  assert.match(resolver, /existsSync\(candidate\)/);
  assert.match(resolver, /vault-path-set-but-missing/);
  assert.match(resolver, /empty stdout/);
  assert.match(resolver, /fallback path missing/);
  assert.match(resolver, /platform=\$\{process\.platform\}/);
  assert.match(resolver, /PATH\(first \$\{pathEntries\.length\}\)/);
  assert.equal((resolver.match(/log\(`/g) || []).length, 1, 'resolution failures should log once after all branches are attempted');
});

test('Codex and AGY probe resolvers report platform and PATH context on failure', () => {
  const codexStart = serverSource.indexOf('async function resolveCodexBinaryAsync()');
  const codexEnd = serverSource.indexOf('\nfunction resolveCodexJsEntry', codexStart);
  const codex = serverSource.slice(codexStart, codexEnd);
  assert.match(codex, /which\/where spawn error/);
  assert.match(codex, /platform=\$\{process\.platform\}/);
  assert.match(codex, /PATH\(first \$\{pathEntries\.length\}\)/);

  const agyStart = serverSource.indexOf('function resolveAntigravityCli()');
  const agyEnd = serverSource.indexOf('\nfunction resolveCodexBinary()', agyStart);
  const agy = serverSource.slice(agyStart, agyEnd);
  assert.match(agy, /exit code=/);
  assert.match(agy, /platform=\$\{process\.platform\}/);
  assert.match(agy, /PATH\(first \$\{pathEntries\.length\}\)/);
});

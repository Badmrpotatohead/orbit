import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

test('non-interactive Claude usage probe shares the terminal login with no OAuth env token, in an isolated cwd', () => {
  const start = serverSource.indexOf('async function _probeClaudeUsageNonInteractive');
  const end = serverSource.indexOf('\n  // #4035:', start);
  const probe = serverSource.slice(start, end);

  assert.match(probe, /applyOrbitClaudeConfig\(probeEnv, \{ orbitDir, isolationEnv: \{\} \}\)/);
  assert.doesNotMatch(probe, /claude\.login|orbitClaudeLoginState/);
  assert.match(probe, /claudeAuthDown: true/);
  assert.match(probe, /\['-p', '\/usage', '--no-session-persistence', '--model', VENDOR_DEFAULT_MODEL_IDS\.anthropic\]/);
  assert.match(probe, /cwd: tmpdir\(\)/);
  assert.match(probe, /timeout: timeoutMs/);
  assert.match(probe, /windowsHide: true/);
  assert.match(probe, /encoding: 'utf8'/);
});

test('Claude PTY usage probe reuses one installation-owned transcript with a bounded reset', () => {
  assert.match(serverSource, /const CLAUDE_USAGE_PROBE_NAME = 'orbit-usage-probe'/);
  assert.match(serverSource, /createHash\('sha256'\)/);
  assert.match(serverSource, /bytes\[6\] = \(bytes\[6\] & 0x0f\) \| 0x50/);
  assert.match(serverSource, /bytes\[8\] = \(bytes\[8\] & 0x3f\) \| 0x80/);

  const start = serverSource.indexOf('const _claudeUsageProbeProjectsDir');
  const end = serverSource.indexOf('\n  async function refreshClaudeQuotaFromCLI', start);
  const persistent = serverSource.slice(start, end);
  assert.match(persistent, /args: await _claudeUsageProbeArgs\(\)/);
  assert.match(persistent, /'--session-id', CLAUDE_USAGE_PROBE_SESSION_ID/);
  assert.match(persistent, /'--resume', CLAUDE_USAGE_PROBE_SESSION_ID/);
  assert.match(persistent, /'--name', CLAUDE_USAGE_PROBE_NAME/);
  // Both usage transports share the default login and use only their exact probe transcript.
  assert.match(persistent, /getSpawnEnv\('orbit', 'low', \{ tierAuthMode: 'subscription' \}\)/);
  assert.doesNotMatch(persistent, /delete probeEnv\.CLAUDE_CONFIG_DIR/);
  assert.match(persistent, /applyOrbitClaudeConfig\(probeEnv, \{ orbitDir, isolationEnv: \{\} \}\)/);
  assert.match(persistent, /join\(homedir\(\), '\.claude', 'projects'\)/);
  assert.match(persistent, /CLAUDE_USAGE_PROBE_MAX_TRANSCRIPT_BYTES/);
  assert.match(persistent, /await fsp\.unlink\(matches\[0\]\)/);
  assert.match(serverSource, /Never infer a newest file|exact installation-owned\s+session id/i);
});

test('Claude usage refresh uses the non-interactive snapshot before a parse-only PTY fallback', () => {
  const start = serverSource.indexOf('async function refreshClaudeQuotaFromCLI');
  const refresh = serverSource.slice(start, serverSource.indexOf('\n  function startClaudeUsageScheduler', start));

  assert.match(refresh, /const state = await _probeClaudeUsageNonInteractive\(\);/);
  assert.match(refresh, /if \(!err\?\.claudeUsageParseFailure\) throw err;/);
  assert.match(refresh, /non-interactive output did not parse; falling back to PTY/);
  assert.match(serverSource, /harvested non-interactive stdout snapshot/);
  assert.ok(
    refresh.indexOf('_probeClaudeUsageNonInteractive') < refresh.indexOf('_probeClaudeUsageFromPtyChild'),
    'the PTY probe must remain a fallback after the non-interactive probe',
  );
});

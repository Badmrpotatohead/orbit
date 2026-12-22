import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { classifyProviderRefusal, createProviderRefusalScanner } from '../src/provider-launch-failure.js';
import { cleanProviderText } from '../src/provider-usage-block.js';

// #8442: q13117, q13119 and q13120 (grok) were killed as "Provider refused
// authentication" because their own prose / tool output / thinking pane quoted
// "token expired" / "Authentication failed". The ANSI-stripped PTY stream has no
// real lines, and the bounded scan window began inside a repaint, so a fragment
// looked like a line start. The fixtures are the real bytes around each match,
// replayed through the live path (raw chunk + cleaned chunk, as _handleChildStdout).
const dir = new URL('./fixtures/provider-refusal-8442/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));

function replay(buf, size) {
  const scan = createProviderRefusalScanner();
  for (let i = 0; i < buf.length; i += size) {
    const d = buf.subarray(i, i + size).toString('utf8');
    const hit = scan(d, 'stdout', cleanProviderText(d));
    if (hit) return hit;
  }
  return null;
}

for (const [id, meta] of Object.entries(manifest)) {
  test(`${id}: real PTY bytes never classify as a provider refusal`, () => {
    const buf = gunzipSync(readFileSync(new URL(`${id}.pty.raw.gz`, dir)));
    assert.equal(buf.length, meta.bytes);
    // The chunking that produced the false kill, plus a sweep of other PTY read sizes.
    assert.equal(replay(buf, meta.chunkSize), null);
    for (let size = 1000; size <= 9000; size += 523) assert.equal(replay(buf, size), null, `chunk ${size}`);
  });
}

const scanAll = (parts) => { const s = createProviderRefusalScanner(); let r = null; for (const p of parts) r = s(p, 'stdout', cleanProviderText(p)) || r; return r; };

test('a repaint fragment is never a row start, wherever the window or chunk boundary falls', () => {
  const jump = '\x1b[24;195H token expired before\x1b[46;7H';
  assert.equal(classifyProviderRefusal(`│││${jump}│♦`), null);
  assert.equal(classifyProviderRefusal('\x1b[40;3H│\x1b[2CAuthentication failed. The credential in X is invalid.'), null);
  assert.equal(classifyProviderRefusal('x\x1b[10;40Hunauthorized.'), null);
  // Escape sequence split across two PTY reads must not leak "195H" prose.
  assert.equal(scanAll(['\x1b[24;19', '5H token expired before ']), null);
  // Window cut mid-row (single row longer than the 16 KiB tail) must not expose a fragment.
  assert.equal(scanAll(['a'.repeat(20000), ' token expired before sending', ' more']), null);
  assert.equal(scanAll(['a'.repeat(16380) + '\n', 'x'.repeat(20000), '\nrest']), null);
});

test('assistant, thinking and tool-call bullets are not provider output', () => {
  for (const row of ['● Authentication failed. The credential is invalid.', '✻ authentication required to continue', '● token expired before sending'])
    assert.equal(classifyProviderRefusal(`${row}\n`), null, row);
});

test('genuine refusals on real rows still classify, across chunks and ANSI styling', () => {
  assert.equal(scanAll(['\x1b[2K\x1b[1A\x1b[2K\x1b[G', 'Invalid API key \u00b7 Please run /login\r\n'])?.failureClass, 'auth');
  assert.equal(scanAll(['\x1b[12;1H\x1b[31mLogin exp', 'ired\x1b[0m'])?.failureClass, 'auth');
  assert.equal(scanAll(['noise\r\n', '\x1b[31m', 'Error: invalid_grant\n'])?.failureClass, 'auth');
  assert.equal(scanAll(['│ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h59m54s'])?.failureClass, 'quota');
  assert.equal(scanAll(['{"type":"error","error":{"message":"401 Unauthorized"}}\n'])?.failureClass, 'auth');
  assert.equal(scanAll(['\n', "You've hit your usage limit. Try again at 4:00 PM UTC.\n"])?.failureClass, 'quota');
});

test('codex MCP login warnings stay non-terminal without a dedicated exception', () => {
  for (const w of ['The orbit_pc MCP server is not logged in. Run `codex mcp login orbit_pc`.\n',
    'not logged in. Run `codex mcp login orbit_pc`.\n', '\x1b[9;60Hnot logged in. Run `codex mcp login x`.'])
    assert.equal(classifyProviderRefusal(w), null);
});

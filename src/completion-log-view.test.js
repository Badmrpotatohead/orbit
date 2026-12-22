import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompletionAgentLogDownloadHref,
  buildCompletionAgentLogModalHtml,
  formatCompletionAgentLogPreview,
} from './modules/completion-log-view.js';

function makeAsciiBuffer(size) {
  return Buffer.from('a'.repeat(size), 'utf8');
}

test('completion log preview leaves logs at or below 50 KB untruncated', () => {
  const preview49 = formatCompletionAgentLogPreview(makeAsciiBuffer(49 * 1024));
  assert.equal(preview49.truncated, false);
  assert.equal(preview49.byteLength, 49 * 1024);
  assert.equal(Buffer.byteLength(preview49.content, 'utf8'), 49 * 1024);

  const preview50 = formatCompletionAgentLogPreview(makeAsciiBuffer(50 * 1024));
  assert.equal(preview50.truncated, false);
  assert.equal(preview50.byteLength, 50 * 1024);
  assert.equal(Buffer.byteLength(preview50.content, 'utf8'), 50 * 1024);
});

test('completion log preview shows first and last 25 KB when over 50 KB', () => {
  const preview = formatCompletionAgentLogPreview(makeAsciiBuffer(51 * 1024));
  assert.equal(preview.truncated, true);
  assert.equal(preview.byteLength, 51 * 1024);
  assert.equal(preview.omittedBytes, 1024);
  assert.match(preview.content, /Log truncated\. Showing first 25 KB and last 25 KB\./);
  assert.match(preview.content, /Total 1 KB omitted from middle/);
  assert.match(preview.content, /BEGIN LOG \(first slice\)/);
  assert.match(preview.content, /END LOG \(last slice\)/);
});

test('completion log preview does not corrupt multibyte characters at slice boundaries', () => {
  const prefix = 'a'.repeat((25 * 1024) - 1);
  const suffix = 'b'.repeat((25 * 1024) + 128);
  const preview = formatCompletionAgentLogPreview(Buffer.from(`${prefix}😀${suffix}`, 'utf8'));
  assert.equal(preview.truncated, true);
  assert.equal(preview.content.includes('�'), false);
});

test('completion log modal includes a download link when truncated', () => {
  const preview = { content: 'hello', truncated: true, omittedBytes: 1024 };
  const href = buildCompletionAgentLogDownloadHref({ slug: 'orbit', promptToken: '2578', queueRowId: 42 });
  const html = buildCompletionAgentLogModalHtml({ preview, downloadHref: href });
  assert.match(html, /Download full log/);
  assert.match(html, /href="\/api\/completions\/orbit\/2578\/log\?download=1&amp;queueRowId=42"/);
  assert.match(html, /download/);
});

test('completion log download href can omit queue row id', () => {
  const href = buildCompletionAgentLogDownloadHref({ slug: 'imagestudio', promptToken: '236' });
  assert.equal(href, '/api/completions/imagestudio/236/log?download=1');
});

test('completion log modal has an in-place raw toggle and raw download route', () => {
  const href = buildCompletionAgentLogDownloadHref({ slug: 'orbit', promptToken: '2578', queueRowId: 42, raw: true });
  const html = buildCompletionAgentLogModalHtml({
    preview: { content: 'raw', truncated: false },
    downloadHref: href,
    rawToggleOnclick: 'openCompletionAgentLog("orbit", "2578", 42, false)',
  });
  assert.equal(href, '/api/completions/orbit/2578/raw-log?download=1&queueRowId=42');
  assert.match(html, />Raw<\/button>/);
  assert.match(html, /openCompletionAgentLog\(&quot;orbit&quot;/);
});

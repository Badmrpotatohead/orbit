import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';

import { readRecentOrbitLogAttachment, redactOrbitLogLine, redactOrbitLogText } from '../src/feedback-log.js';

test('feedback log redacts observed GEMINI_API_KEY line with AIzaSy value', () => {
  const line = '[vault] GEMINI_API_KEY resolved from vault entry "sivants-google-api-key" \u2014 AIzaSyCoArABC1234567890\u2026';
  const redacted = redactOrbitLogLine(line);

  assert.match(redacted, /GEMINI_API_KEY \[REDACTED\]$/);
  assert.doesNotMatch(redacted, /AIzaSy/);
  assert.doesNotMatch(redacted, /sivants-google-api-key/);
  assert.doesNotMatch(redacted, /CoArABC/);
});

test('feedback log redacts common secret prefixes even without key labels', () => {
  const redacted = redactOrbitLogLine('provider returned token sk-ant-api03-abcdefghijklmnopqrstuvwxyz');

  assert.equal(redacted, 'provider returned token [REDACTED]');
  assert.doesNotMatch(redacted, /sk-ant-api03/);
});

test('feedback log redacts multi-line text conservatively', () => {
  const redacted = redactOrbitLogText([
    'normal startup line',
    'Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz1234567890',
    'done',
  ].join('\n'));

  assert.match(redacted, /normal startup line/);
  assert.match(redacted, /Authorization: Bearer \[REDACTED\]/);
  assert.doesNotMatch(redacted, /ghp_/);
});

test('feedback log attachment is capped to the last 500 lines', async () => {
  const fixturePath = resolve('tests/tmp-feedback-log-4788.log');
  const lines = Array.from({ length: 520 }, (_, idx) => `line-${idx + 1}`);
  await writeFile(fixturePath, lines.join('\n'), 'utf8');
  try {
    const result = await readRecentOrbitLogAttachment({ logPath: fixturePath });
    assert.equal(result.found, true);
    assert.equal(result.lineCount, 500);
    assert.ok(result.content.startsWith('line-21\n'));
    assert.ok(result.content.endsWith('line-520\n'));
    assert.doesNotMatch(result.content, /^line-20$/m);
  } finally {
    await unlink(fixturePath).catch(() => {});
  }
});

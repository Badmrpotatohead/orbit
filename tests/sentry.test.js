import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { orbitSentryBeforeSend } = require('../src/sentry-scrub.cjs');

test('Sentry beforeSend scrubs sensitive values and prompt content', () => {
  const event = {
    message: 'Failed with api_key=sk_test_dummySensitiveValue123456789 and token=tok_dummySensitiveValue123456789',
    extra: {
      promptContent: 'Build the private feature using re_dummySensitiveValue123456789',
      nested: {
        harmless: 'keep this',
        header: 'Authorization: Bearer ghp_dummySensitiveValue123456789',
      },
    },
  };

  const scrubbed = orbitSentryBeforeSend(event);
  const serialized = JSON.stringify(scrubbed);

  assert.equal(scrubbed.extra.promptContent, '<redacted>');
  assert.match(scrubbed.message, /api_key=<redacted>/);
  assert.match(scrubbed.message, /token=<redacted>/);
  assert.equal(scrubbed.extra.nested.harmless, 'keep this');
  assert.ok(!serialized.includes('sk_test_dummySensitiveValue123456789'));
  assert.ok(!serialized.includes('tok_dummySensitiveValue123456789'));
  assert.ok(!serialized.includes('re_dummySensitiveValue123456789'));
  assert.ok(!serialized.includes('ghp_dummySensitiveValue123456789'));
});

test('Sentry beforeSend replaces home-directory user names and email addresses', () => {
  const event = {
    message: String.raw`ENOENT C:\Users\chris\.orbit\config.json while mailing chris@example.com`,
    extra: {
      mac: 'Error at /Users/chris/Projects/app.js:10',
      linux: 'cwd=/home/chris/work',
      unrelated: String.raw`C:\Program Files\Orbit\resources`,
    },
  };
  const scrubbed = orbitSentryBeforeSend(event);
  assert.equal(scrubbed.message, String.raw`ENOENT C:\Users\<user>\.orbit\config.json while mailing <email>`);
  assert.equal(scrubbed.extra.mac, 'Error at /Users/<user>/Projects/app.js:10');
  assert.equal(scrubbed.extra.linux, 'cwd=/home/<user>/work');
  assert.equal(scrubbed.extra.unrelated, String.raw`C:\Program Files\Orbit\resources`);
});

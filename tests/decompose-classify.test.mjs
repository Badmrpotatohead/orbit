import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDecomposeResult } from '../src/decompose-classify.js';

const FAKE = [/model.*(?:does not exist|not found)/i, /rate limit/i];
const detectFailure = (stderr) => FAKE.find(re => re.test(stderr)) || null;

test('stdout content is NOT scanned — ok:true when stderr is clean', () => {
  const result = classifyDecomposeResult(
    { code: 0, stderr: '', stdout: 'if the model is not found, return 404' },
    { detectFailure }
  );
  assert.equal(result.ok, true);
});

test('non-zero exit with stderr error — ok:false, category cli, message contains actual stderr text', () => {
  const result = classifyDecomposeResult(
    { code: 1, stderr: 'model claude-bogus does not exist', stdout: '' },
    { detectFailure }
  );
  assert.equal(result.ok, false);
  assert.equal(result.category, 'cli');
  assert.ok(result.message.includes('model claude-bogus does not exist'), `message should contain actual stderr text, got: ${result.message}`);
  assert.ok(!result.message.includes('model.*'), 'message must not contain regex source');
});

test('stderr rate limit — ok:false, category rate_limit', () => {
  const result = classifyDecomposeResult(
    { code: 0, stderr: 'rate limit exceeded', stdout: '' },
    { detectFailure }
  );
  assert.equal(result.ok, false);
  assert.equal(result.category, 'rate_limit');
});

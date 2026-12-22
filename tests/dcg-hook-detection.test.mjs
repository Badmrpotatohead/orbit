// The Developer panel reported "Hooks need repair — claude · hook missing" on a machine
// where dcg was installed, configured, and actively blocking commands. The detector
// required the character before "dcg" to be a path separator or the very start of the
// file (and carried no /m flag), so it only recognised an absolute-path registration:
//
//   "command": "/Users/me/.local/bin/dcg"   -> matched
//   "command": "dcg"                        -> NOT matched (preceded by a quote)
//
// `dcg install` writes the bare form for Claude Code, so every bare-command install was
// reported missing and the panel offered to "repair" a healthy setup. Note the sibling
// `antigravity` entry already carries a comment warning against exactly this class of
// false negative; the same care had not been applied to the format check itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const MAIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'main.js');
const src = readFileSync(MAIN, 'utf8');

// Lift the shipped pattern rather than restating it, so the test cannot drift from it.
function shippedPattern() {
  const m = src.match(/const hasDcgHook = \(files\) => files\.some\(\(file\) => \{\s*try \{ return (\/.+?\/i)\.test/s);
  assert.ok(m, 'hasDcgHook pattern not found in electron/main.js');
  return new RegExp(m[1].slice(1, -2), 'i');
}

const re = shippedPattern();

test('a bare command that resolves through PATH is recognised', () => {
  // This is what `dcg install` writes into ~/.claude/settings.json.
  assert.ok(re.test('{"type":"command","command":"dcg"}'));
  assert.ok(re.test('{"command": "dcg"}'));
  assert.ok(re.test('{"command":"dcg --hook"}'));
});

test('an absolute path is still recognised, on both platforms', () => {
  assert.ok(re.test('{"command":"/Users/me/.local/bin/dcg"}'));
  assert.ok(re.test('{"command":"C:\\\\Users\\\\me\\\\.local\\\\bin\\\\dcg.exe"}'));
});

test('a file with no dcg hook is not a false positive', () => {
  assert.ok(!re.test(''));
  assert.ok(!re.test('{"hooks":{}}'));
  // "dcg" embedded inside another word must not count as a registration.
  assert.ok(!re.test('{"note":"abcdcgxyz"}'));
});

test('the detector no longer demands a path separator before dcg', () => {
  // The specific regression: a quote is a legitimate opening delimiter.
  assert.ok(re.test('"dcg"'), 'a quoted bare command must match');
});

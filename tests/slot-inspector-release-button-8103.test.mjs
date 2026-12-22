import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// #8103: the Slot Inspector's "Clear stale error" and "Terminate holders"
// buttons failed in Electron ("prompt() is not supported") and, even with a
// prompt, posted `confirmation`, which the server never reads. The click is
// the confirmation; the body carries the server's exact confirmText.
const inspector = readFileSync(resolve('src/modules/slot-capacity.js'), 'utf8');
const server = readFileSync(resolve('src/server.js'), 'utf8');

test('slot inspector guarded buttons never call window.prompt', () => {
  assert.doesNotMatch(inspector, /\bprompt\?\.\(|\bglobal\.prompt\b|window\.prompt/);
});

test('slot inspector sends the confirm/confirmText fields the server checks', () => {
  assert.match(inspector, /confirm: true, confirmText: expected/);
  assert.doesNotMatch(inspector, /\.\.\.body, confirmation \}/);
  assert.match(server, /req\.body\?\.confirm === true/);
  assert.match(server, /String\(req\.body\?\.confirmText \|\| ''\)\.trim\(\) === expected/);
});

test('both guarded buttons still name the exact server phrases', () => {
  assert.match(inspector, /`RELEASE \$\{projection\.project\}\/slot-\$\{slot\.slotId\} OWNERLESS`/);
  assert.match(inspector, /`TERMINATE \$\{projection\.project\}\/slot-\$\{slot\.slotId\} HOLDERS`/);
});

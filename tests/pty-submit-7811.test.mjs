import assert from 'node:assert/strict';
import test from 'node:test';
import { submitPromptToLivePty, writePromptAmendmentToPty } from '../src/prompt-amendments.js';

// Supplemental regression coverage; the actual acceptance authority is
// scripts/qa/qa-pty-submit-7811.mjs, which launches real Windows TUIs.
test('Windows waits for paste settling even when an echo arrives immediately', { skip: process.platform !== 'win32' }, async () => {
  const writes = [];
  const start = performance.now();
  await writePromptAmendmentToPty({ write: value => writes.push({ value, ms: performance.now() - start }) }, 'two lines\nwith spaces', {
    hasObservedPaste: () => true,
    waitForPaste: () => { throw new Error('Windows must not enter the literal echo gate'); },
  });
  assert.equal(writes.length, 2);
  assert.equal(writes[1].value, '\r');
  assert.ok(writes[1].ms - writes[0].ms >= 99, '100 ms timer must not be bypassed by an echo');
});

test('an owner change during Windows paste settling prevents Enter and cleans the observer', { skip: process.platform !== 'win32' }, async () => {
  const writes = [];
  let live = true;
  const entry = { _child: { _ptyChild: { write(value) {
    writes.push(value);
    setImmediate(() => { live = false; });
  } } } };
  await assert.rejects(submitPromptToLivePty(entry, 'answer', { isSessionLive: () => live }), /exited before the submit key/);
  assert.equal(writes.length, 1);
  assert.equal(entry._orbitPtyPasteEchoObservers.size, 0);
});

test('an already replaced session receives no paste', async () => {
  const writes = [];
  await assert.rejects(writePromptAmendmentToPty({ write: value => writes.push(value) }, 'answer', { isSessionLive: () => false }), /exited before the paste/);
  assert.deepEqual(writes, []);
});

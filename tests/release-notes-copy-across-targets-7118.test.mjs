// Release notes are bound to one Dispatch target, but a release that ships on
// both Windows and macOS almost always wants the same words. These cover the
// copy actions, and in particular that copying never destroys another target's
// draft without asking — including when Orbit cannot tell whether one exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ORBIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(ORBIT_ROOT, 'src', 'modules', 'release-notes-panel.js'), 'utf8');

/**
 * Loads the panel the way the renderer does: as a plain browser script against a
 * window object. Returns the globals it publishes plus the recording stubs.
 */
function loadPanel({ reviewResponse, revisionResponse, confirmAnswers = [], clipboard } = {}) {
  const calls = { fetches: [], confirms: [], clipboard: [] };
  const answers = [...confirmAnswers];
  const hostState = {};

  const windowStub = {
    confirm(message) {
      calls.confirms.push(message);
      return answers.length ? answers.shift() : true;
    },
  };
  const context = {
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    document: { getElementById: () => null, querySelector: () => null },
    navigator: clipboard === undefined
      ? { clipboard: { writeText: async (text) => { calls.clipboard.push(text); } } }
      : { clipboard },
    async fetch(url, options) {
      calls.fetches.push({ url: String(url), options: options || null });
      const isReview = String(url).includes('/review?');
      const reply = isReview ? reviewResponse : revisionResponse;
      if (typeof reply === 'function') return reply();
      return {
        ok: reply?.ok !== false,
        json: async () => reply?.payload ?? { ok: true, review: { note: { body: '' } } },
      };
    },
    // Renderer globals the panel expects to exist. _pbState must return the SAME
    // object for a given key — the panel hangs its own state off it, so a stub
    // that returns a fresh object each call silently discards every mutation.
    esc: (v) => String(v == null ? '' : v),
    escJsAttr: (v) => String(v == null ? '' : v),
    _pbState: (key) => (hostState[key] || (hostState[key] = {})),
    _pbSectionLabel: () => '',
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
  };
  context.window = windowStub;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'release-notes-panel.js' });
  Object.assign(windowStub, context);
  return { context, calls, windowStub };
}

function primeState(context, overrides = {}) {
  const rn = context.rnState('ckey');
  Object.assign(rn, {
    target: 'win',
    currentTargetLabel: 'Windows installer',
    channel: 'production',
    locale: 'en-US',
    version: '2.163.35',
    buildIdentifier: '4201',
    fromCommit: '',
    actor: 'operator',
    draftBody: 'Fixed the thing.',
    otherTargets: [{ id: 'mac', label: 'macOS DMG' }],
    copyTarget: 'mac',
    busy: false,
    error: '',
    notice: '',
  }, overrides);
  return rn;
}

const revisionCalls = (calls) => calls.fetches.filter((c) => c.url.includes('/revision'));

test('copying to another target posts that target at the same version and build', async () => {
  const { context, calls } = loadPanel({
    reviewResponse: { payload: { ok: true, review: { note: { body: '' } } } },
    revisionResponse: { payload: { ok: true, review: { note: { body: 'Fixed the thing.' } } } },
  });
  primeState(context);
  await context.rnReleaseNotesCopyToTarget('ckey', 'orbit');

  const posted = revisionCalls(calls);
  assert.equal(posted.length, 1, 'exactly one revision should be saved');
  const body = JSON.parse(posted[0].options.body);
  assert.equal(body.target, 'mac');
  assert.equal(body.body, 'Fixed the thing.');
  assert.equal(body.version, '2.163.35');
  assert.equal(body.buildIdentifier, '4201');
});

test('an existing draft on the destination is quoted and needs confirmation', async () => {
  const { context, calls } = loadPanel({
    reviewResponse: { payload: { ok: true, review: { note: { body: 'Hand-written mac notes.' } } } },
    revisionResponse: { payload: { ok: true, review: { note: { body: '' } } } },
    confirmAnswers: [false],
  });
  primeState(context);
  await context.rnReleaseNotesCopyToTarget('ckey', 'orbit');

  assert.equal(calls.confirms.length, 1);
  assert.match(calls.confirms[0], /Hand-written mac notes\./);
  assert.equal(revisionCalls(calls).length, 0, 'cancelling must not write anything');
  assert.equal(context.rnState('ckey').busy, false, 'the busy flag must be released');
});

test('confirming the replacement writes it and says what happened', async () => {
  const { context, calls } = loadPanel({
    reviewResponse: { payload: { ok: true, review: { note: { body: 'Older mac notes.' } } } },
    revisionResponse: { payload: { ok: true, review: { note: { body: 'Fixed the thing.' } } } },
    confirmAnswers: [true],
  });
  primeState(context);
  await context.rnReleaseNotesCopyToTarget('ckey', 'orbit');

  assert.equal(revisionCalls(calls).length, 1);
  assert.match(context.rnState('ckey').notice, /Replaced/i);
});

test('an unverifiable destination asks before copying, and cancelling writes nothing', async () => {
  // The check failing does not mean the destination is empty. Treating unknown
  // as empty would silently destroy someone's draft.
  const { context, calls } = loadPanel({
    reviewResponse: () => { throw new Error('network down'); },
    revisionResponse: { payload: { ok: true, review: { note: { body: '' } } } },
    confirmAnswers: [false],
  });
  primeState(context);
  await context.rnReleaseNotesCopyToTarget('ckey', 'orbit');

  assert.equal(calls.confirms.length, 1, 'an unverifiable destination must still prompt');
  assert.match(calls.confirms[0], /could not check/i);
  assert.equal(revisionCalls(calls).length, 0);
  assert.equal(context.rnState('ckey').busy, false);
});

test('a rejected clipboard is reported, not thrown, and never wedges the panel', async () => {
  const { context } = loadPanel({
    clipboard: { writeText: async () => { throw new Error('denied'); } },
  });
  primeState(context);
  await context.rnReleaseNotesCopyToClipboard('ckey', 'orbit');

  const rn = context.rnState('ckey');
  assert.ok(rn.error, 'the failure must surface in the panel');
  assert.equal(rn.busy, false);
});

test('a missing Clipboard API is handled the same way', async () => {
  const { context } = loadPanel({ clipboard: null });
  primeState(context);
  await context.rnReleaseNotesCopyToClipboard('ckey', 'orbit');

  const rn = context.rnState('ckey');
  assert.ok(rn.error);
  assert.equal(rn.busy, false);
});

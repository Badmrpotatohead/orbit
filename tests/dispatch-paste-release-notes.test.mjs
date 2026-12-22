// The operator wants to paste release notes once, before Dispatch starts a
// build, instead of retyping target/channel/version/build-identifier in the
// review panel. These cover the two halves of that feature:
//   1. dashboard.html's _pbStartLaneBuild attaches notes using the build's
//      OWN identity (never inventing one), for both local and remote lanes,
//      without ever awaiting the attach call (so it cannot delay a build).
//   2. release-notes-panel.js's rnAttachDispatchNotesToBuild saves those
//      notes through the existing revision endpoint, and turns a failure —
//      including an incomplete identity — into a panel-visible result
//      instead of throwing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync('src/dashboard.html', 'utf8');
const start = dashboard.indexOf('async function _pbStartLaneBuild(');
const end = dashboard.indexOf('\nasync function pdBuildsStartBuild(', start);
assert.ok(start > 0 && end > start, 'could not locate _pbStartLaneBuild in dashboard.html');
const laneBuildSource = dashboard.slice(start, end);

function loadLaneBuild({ fetchResponse, activeBuilds = {} } = {}) {
  const calls = { fetchJson: [], attachDispatchNotes: [] };
  const st = {
    activeBuilds,
    streamableLogKeys: new Set(),
  };
  const context = {
    console,
    _pbState: () => st,
    _pbPlatformName: (p) => String(p || 'unknown'),
    _pbSelectedVersion: () => '9.9.9',
    _pbBuildKey: (row) => String(row?.id ?? row?.legacyBuildId ?? Math.random()),
    _pbNormalizeBuildRow: (row) => ({ ...row }),
    _pbMergeBuilds: () => {},
    async _pbFetchJson(url, options) {
      calls.fetchJson.push({ url, options });
      if (typeof fetchResponse === 'function') return fetchResponse(url, options);
      return fetchResponse || { buildId: 'b-1' };
    },
    rnAttachDispatchNotesToBuild(cKey, slug, build) {
      calls.attachDispatchNotes.push({ cKey, slug, build });
      // Real implementation is async; return a pending-looking promise so the
      // caller's "never await this" contract is exercised the same way.
      return new Promise(() => {});
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(laneBuildSource, context, { filename: '_pbStartLaneBuild.js' });
  return { context, calls };
}

const localLane = { targetId: 'win', platform: 'windows', state: 'active', source: 'local', config: { label: 'Windows installer', kind: 'installer' } };
const remoteLane = {
  targetId: 'mac', platform: 'darwin', state: 'active', source: 'remote',
  config: { label: 'macOS DMG', kind: 'dmg' }, node: { nodeId: 'mac-mini', nodeLabel: 'Mac mini' },
};

test('a local build attaches notes with target, version, build id, and the version commit', async () => {
  const { context, calls } = loadLaneBuild({
    fetchResponse: { buildId: 42, version: '9.9.9', versionCommit: 'a'.repeat(40), status: 'running' },
  });
  await context._pbStartLaneBuild('ckey', 'orbit', localLane);

  assert.equal(calls.attachDispatchNotes.length, 1);
  const build = calls.attachDispatchNotes[0].build;
  assert.equal(build.target, 'win');
  assert.equal(build.targetLabel, 'Windows installer');
  assert.equal(build.version, '9.9.9');
  assert.equal(build.buildIdentifier, '42');
  assert.equal(build.toCommit, 'a'.repeat(40));
  assert.equal(calls.attachDispatchNotes[0].cKey, 'ckey');
  assert.equal(calls.attachDispatchNotes[0].slug, 'orbit');
});

test('a remote build falls back to sourceCommit, which is where that route puts the version commit', async () => {
  // /release/remote-build/:node/:project returns `sourceCommit`, not
  // `versionCommit` (see src/routes/release.js) — the identity must still
  // resolve to the real commit, not silently end up null.
  const { context, calls } = loadLaneBuild({
    fetchResponse: { buildId: 77, sourceCommit: 'b'.repeat(40), status: 'preparing' },
  });
  await context._pbStartLaneBuild('ckey', 'orbit', remoteLane);

  const build = calls.attachDispatchNotes[0].build;
  assert.equal(build.target, 'mac');
  assert.equal(build.targetLabel, 'macOS DMG');
  assert.equal(build.buildIdentifier, '77');
  assert.equal(build.toCommit, 'b'.repeat(40));
});

test('requestedVersion passed by the caller (Build All) wins over the panel default', async () => {
  const { context, calls } = loadLaneBuild({
    fetchResponse: { buildId: 5, versionCommit: 'c'.repeat(40) },
  });
  await context._pbStartLaneBuild('ckey', 'orbit', localLane, null, '3.4.5');
  assert.equal(calls.attachDispatchNotes[0].build.version, '3.4.5');
});

test('the build itself resolves without waiting on the notes attach', async () => {
  // rnAttachDispatchNotesToBuild above returns a promise that never resolves,
  // so if _pbStartLaneBuild awaited it this test would time out instead of
  // completing. That the surrounding test() call finishes is the assertion.
  const { context } = loadLaneBuild({ fetchResponse: { buildId: 1, versionCommit: 'd'.repeat(40) } });
  const active = await context._pbStartLaneBuild('ckey', 'orbit', localLane);
  assert.equal(active.id, 1);
});

// ── The panel side: saving through the existing revision endpoint ──────────

const panelSource = readFileSync('src/modules/release-notes-panel.js', 'utf8');

function loadPanel({ revisionResponse } = {}) {
  const calls = { fetches: [] };
  const hostState = {};
  const context = {
    console,
    esc: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    escJsAttr: (v) => String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
    _pbState: (key) => (hostState[key] || (hostState[key] = {})),
    _pbSectionLabel: () => '',
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
    async fetch(url, options) {
      calls.fetches.push({ url: String(url), options });
      return {
        ok: revisionResponse?.ok !== false,
        json: async () => revisionResponse?.payload ?? { ok: true, note: { id: 'n1' } },
      };
    },
  };
  context.window = {};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(panelSource, context, { filename: 'release-notes-panel.js' });
  return { context, calls };
}

test('an empty draft is never saved as a revision', async () => {
  const { context, calls } = loadPanel();
  context.rnState('ckey').dispatchDraft = '   ';
  await context.rnAttachDispatchNotesToBuild('ckey', 'orbit', {
    target: 'win', targetLabel: 'Windows installer', version: '1.0.0', buildIdentifier: '4', toCommit: 'a'.repeat(40),
  });
  assert.equal(calls.fetches.length, 0);
});

test('a complete identity is posted to the existing revision endpoint, not a new route', async () => {
  const { context, calls } = loadPanel({ revisionResponse: { payload: { ok: true, note: { id: 'n1' } } } });
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'Fixed the crash on launch.';
  rn.actor = 'operator';
  await context.rnAttachDispatchNotesToBuild('ckey', 'orbit', {
    target: 'win', targetLabel: 'Windows installer', version: '1.0.0', buildIdentifier: '4', toCommit: 'a'.repeat(40),
  });

  assert.equal(calls.fetches.length, 1);
  assert.equal(calls.fetches[0].url, '/release/notes/orbit/revision');
  const body = JSON.parse(calls.fetches[0].options.body);
  assert.equal(body.target, 'win');
  assert.equal(body.version, '1.0.0');
  assert.equal(body.buildIdentifier, '4');
  assert.equal(body.toCommit, 'a'.repeat(40));
  assert.equal(body.body, 'Fixed the crash on launch.');
  assert.equal(body.origin, 'dispatched');
  assert.equal(body.actor, 'operator');
  // Channel, locale, and destination are deliberately omitted so the server's
  // own defaults apply — the feature must not invent values for them.
  assert.equal('channel' in body, false);
  assert.equal('locale' in body, false);
  assert.equal('destination' in body, false);

  assert.deepEqual(JSON.parse(JSON.stringify(rn.dispatchResults)), [{ target: 'win', label: 'Windows installer', ok: true }]);
});

test('an incomplete identity is reported and never posted — Orbit will not guess a commit', async () => {
  const { context, calls } = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'Notes for a build with no commit yet.';
  await context.rnAttachDispatchNotesToBuild('ckey', 'orbit', {
    target: 'mac', targetLabel: 'macOS DMG', version: '1.0.0', buildIdentifier: '9', toCommit: null,
  });

  assert.equal(calls.fetches.length, 0, 'an incomplete identity must never be posted');
  assert.equal(rn.dispatchResults.length, 1);
  assert.equal(rn.dispatchResults[0].ok, false);
  assert.match(rn.dispatchResults[0].error, /will not guess|never guess/i);
});

test('a server rejection (e.g. no trustworthy source range) surfaces as a per-target result, not a throw', async () => {
  const { context } = loadPanel({
    revisionResponse: { ok: false, payload: { ok: false, error: 'Supply an explicit source commit range: Orbit has no trustworthy published revision for this target and channel.' } },
  });
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'First release notes for this target.';
  await context.rnAttachDispatchNotesToBuild('ckey', 'orbit', {
    target: 'win', targetLabel: 'Windows installer', version: '1.0.0', buildIdentifier: '4', toCommit: 'a'.repeat(40),
  });

  assert.equal(rn.dispatchResults.length, 1);
  assert.equal(rn.dispatchResults[0].ok, false);
  assert.match(rn.dispatchResults[0].error, /no trustworthy published revision/);
});

test('the notes box is a compact character-count control, not an echo of the draft body', () => {
  // #7219b turned this from an inline textarea into a popout-modal trigger (see
  // dispatch-notes-modal.test.mjs for the modal's own escaping coverage). The box
  // itself never prints the draft body anymore, so an HTML-bearing draft simply
  // cannot leak through it — it isn't rendered here at all.
  const { context } = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = '<script>alert(1)</script> & "quotes"';
  const html = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag must not appear in the rendered markup');
  assert.ok(!html.includes('alert(1)'), 'the draft body must not be echoed into the compact control at all');
  const length = '<script>alert(1)</script> & "quotes"'.length;
  assert.ok(html.includes(String(length)), 'the control should report the staged character count');
});

test('a second result for the same target replaces the first instead of stacking', async () => {
  const { context } = loadPanel({ revisionResponse: { payload: { ok: true, note: { id: 'n1' } } } });
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'v1';
  await context.rnAttachDispatchNotesToBuild('ckey', 'orbit', { target: 'win', targetLabel: 'Windows installer', version: '1.0.0', buildIdentifier: '1', toCommit: 'a'.repeat(40) });
  rn.dispatchDraft = 'v2';
  await context.rnAttachDispatchNotesToBuild('ckey', 'orbit', { target: 'win', targetLabel: 'Windows installer', version: '1.0.1', buildIdentifier: '2', toCommit: 'a'.repeat(40) });
  assert.equal(rn.dispatchResults.filter((r) => r.target === 'win').length, 1);
});

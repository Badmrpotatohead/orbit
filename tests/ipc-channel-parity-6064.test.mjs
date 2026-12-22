// Prompt #6064 — IPC channel parity safety net (Cleanup S1.5, series 5 of 6).
//
// Statically extracts every ipcMain.on()/ipcMain.handle() channel registered
// in electron/main.js and diffs it against the set of channels reachable
// through electron/preload.cjs's send()/invoke()/sendSync() calls, including
// the generic `orbit.send(channel, ...)` bridge's `allowed` allowlist.
//
// Reports both directions:
//   - handlersWithNoSender:  main.js registers a handler, but preload.cjs has
//                            no code path that can ever call it.
//   - allowlistedWithNoHandler: preload.cjs exposes/allows a channel that
//                            electron/main.js never registers a handler for.
//                            NOTE: this repo also registers ipcMain handlers
//                            in electron/apollo-window.js, electron/pty-manager.cjs,
//                            and electron/apollo-approval-registry.js. Those
//                            channels are real (not orphaned) but show up here
//                            as "no handler" because this test — per #6064's
//                            scope — only extracts from main.js. Each such
//                            entry below is annotated with where it's actually
//                            handled, distinguishing it from a genuine gap.
//
// This test seeds the remaining known mismatches from the 2026-08-06 audit.
// Each entry is annotated for its owning cleanup pass.
//
// Known unverifiable dynamic channels (documented, not silently skipped):
//   - electron/preload.cjs's `pty.onData`/`pty.offData` and `pty.onExit`/
//     `pty.offExit` listen on template-literal channels `pty:data:${tabId}`
//     and `pty:exit:${tabId}` (electron/preload.cjs ~L486-489). These are
//     main -> renderer event channels (ipcRenderer.on), not renderer -> main
//     sends, so they fall outside this test's ipcMain.on/handle <-> preload
//     send/invoke scope — but static extraction genuinely cannot resolve the
//     `${tabId}` suffix, so they're called out explicitly rather than
//     silently absent from either extracted set.
//   - preload.cjs's generic `send(channel, ...args)` bridge (~L93-96) passes
//     a *variable* `channel` to ipcRenderer.send — not a static string — but
//     the reachable set is fully enumerable because it's gated by a static
//     `allowed` array literal in the same function, which this test parses
//     directly. No other dynamic (variable/template) channel names were
//     found in either file's ipcMain.* or ipcRenderer.* call sites.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = process.cwd();
const mainSrc = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
const preloadSrc = readFileSync(join(root, 'electron', 'preload.cjs'), 'utf8');
const setupSrc = readFileSync(join(root, 'electron', 'setup.html'), 'utf8');

// --- Extraction -------------------------------------------------------

function extractMainHandlerChannels(src) {
  const re = /ipcMain\.(on|handle)\(\s*(['"`])((?:\\.|(?!\2).)*)\2/g;
  const chans = new Set();
  let m;
  while ((m = re.exec(src))) chans.add(m[3]);
  return chans;
}

function extractPreloadReachableChannels(src) {
  // Direct literal channel names passed to ipcRenderer.invoke/send/sendSync.
  const re = /ipcRenderer\.(invoke|send|sendSync)\(\s*(['"`])((?:\\.|(?!\2).)*)\2/g;
  const chans = new Set();
  let m;
  while ((m = re.exec(src))) chans.add(m[3]);

  // The generic `send(channel, ...args)` bridge gates a *variable* channel
  // through a static `allowed` array — parse that array directly so those
  // channels count as reachable too.
  const allowedMatch = src.match(/const allowed = \[([\s\S]*?)\];/);
  assert.ok(allowedMatch, 'expected preload.cjs to still define a static `allowed` array for orbit.send() — extraction logic depends on this shape');
  const allowedArr = JSON.parse(`[${allowedMatch[1].replace(/'/g, '"')}]`);
  for (const c of allowedArr) chans.add(c);

  return chans;
}

const mainChannels = extractMainHandlerChannels(mainSrc);
const preloadReachable = extractPreloadReachableChannels(preloadSrc);

const handlersWithNoSender = [...mainChannels].filter((c) => !preloadReachable.has(c)).sort();
const allowlistedWithNoHandler = [...preloadReachable].filter((c) => !mainChannels.has(c)).sort();

// --- Seeded expected mismatches (2026-08-06) ---------------------------
// Cleanup Series 9 owns fixing these. Do not silently grow this list without
// annotating the new entry — that defeats the point of the safety net.

// main.js registers a handler; nothing in preload.cjs can ever reach it.
const EXPECTED_HANDLERS_WITH_NO_SENDER = [
  'image-studio:ready',             // TODO(Series 9): likely fired from the Image Studio's OWN preload, not preload.cjs — verify before assuming dead.
  'server:restart',                 // TODO(Series 9): possibly superseded by orbit:restart-server — audit and remove one.
  'sivants:getMcpConnectJwt',       // TODO(Series 9): dead handler — no preload bridge exposes this.
  'snip:cancel',                    // TODO(Series 9): likely fired from the snip overlay's OWN preload (snip-preload.cjs), not preload.cjs — verify before assuming dead.
  'snip:capture',                   // TODO(Series 9): same as snip:cancel — verify against snip-preload.cjs before assuming dead.
];

// preload.cjs exposes/allows a channel; electron/main.js has no ipcMain.on/handle for it.
const EXPECTED_ALLOWLISTED_WITH_NO_HANDLER = [
  // --- Handled elsewhere (NOT a gap — main.js-only extraction artifact) ---
  'apollo-live:open',                  // #8152 handled in electron/apollo-live-window.js
  'apollo-live:get-state',             // #8152 handled in electron/apollo-live-window.js
  'apollo-live:set-pinned',            // #8152 handled in electron/apollo-live-window.js
  'apollo-live:set-mode',              // #8152 handled in electron/apollo-live-window.js
  'apollo-live:open-review',           // #8152 handled in electron/apollo-live-window.js
  'apollo-live:update-meeting-state',  // #8152 handled in electron/apollo-live-window.js
  'apollo:approval-response',            // handled in electron/apollo-approval-registry.js
  'apollo:hide',                         // handled in electron/apollo-window.js
  'apollo:renderer-ready',               // handled in electron/apollo-window.js
  'apollo:start-tour',                   // handled in electron/apollo-window.js
  'apollo:state',                        // handled in electron/apollo-window.js
  'apollo:taskbar-state',                // handled in electron/apollo-window.js
  'apollo:toggle',                       // handled in electron/apollo-window.js
  'apollo:toggle-global',                // handled in electron/apollo-window.js
  'get-window-screen-position',          // handled in electron/apollo-window.js
  'main:open-panel',                     // handled in electron/apollo-window.js
  'onboarding:clear-all-highlights',     // handled in electron/apollo-window.js
  'onboarding:clear-highlight',          // handled in electron/apollo-window.js
  'onboarding:highlight',                // handled in electron/apollo-window.js
  'pty:create',                          // handled in electron/pty-manager.cjs
  'pty:kill',                            // handled in electron/pty-manager.cjs
  'pty:ready',                           // handled in electron/pty-manager.cjs
  'pty:resize',                          // handled in electron/pty-manager.cjs
  'pty:write',                           // handled in electron/pty-manager.cjs

  // --- Genuine gaps (TODO Series 9) ---
  'orbit:sandbox-server-kill',   // TODO(Series 9): no ipcMain handler found ANYWHERE in electron/ or src/ — sandboxServer.kill() is a dead call.
  'orbit:sandbox-server-spawn',  // TODO(Series 9): same — sandboxServer.spawn() is a dead call.
  'orbit:sandbox-server-status', // TODO(Series 9): same — sandboxServer.status() is a dead call.
];

test('Apollo Live elsewhere-handled entries have real native handlers and preload senders', () => {
  const liveChannels = extractMainHandlerChannels(readFileSync(join(root, 'electron', 'apollo-live-window.js'), 'utf8'));
  const entries = EXPECTED_ALLOWLISTED_WITH_NO_HANDLER.filter(channel => channel.startsWith('apollo-live:'));
  const dedicatedSource = readFileSync(join(root, 'electron', 'apollo-live-preload.cjs'), 'utf8');
  const dedicatedChannels = new Set([...dedicatedSource.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(match => match[1]));
  const dedicatedOnly = ['apollo-live:ready', 'apollo-live:minimize', 'apollo-live:close'];
  assert.deepEqual([...liveChannels].sort(), [...entries, ...dedicatedOnly].sort());
  for (const channel of liveChannels) assert.ok(preloadReachable.has(channel) || dedicatedChannels.has(channel), `${channel} needs a reachable sender`);
  for (const channel of dedicatedChannels) assert.ok(liveChannels.has(channel), `${channel} needs a native handler`);
});

test('every ipcMain channel in electron/main.js has a reachable sender in electron/preload.cjs, except seeded known gaps', () => {
  assert.deepEqual(
    handlersWithNoSender,
    [...EXPECTED_HANDLERS_WITH_NO_SENDER].sort(),
    'main.js ipcMain.on/handle channels with no reachable preload.cjs sender changed. ' +
      'If you fixed one, remove it from EXPECTED_HANDLERS_WITH_NO_SENDER (Series 9). ' +
      'If you added a new orphaned handler, wire up a preload sender instead of seeding it here.',
  );
});

test('every allowlisted/reachable preload.cjs channel has an electron/main.js handler, except seeded known gaps/elsewhere-handled channels', () => {
  assert.deepEqual(
    allowlistedWithNoHandler,
    [...EXPECTED_ALLOWLISTED_WITH_NO_HANDLER].sort(),
    'preload.cjs channels with no electron/main.js handler changed. ' +
      'If you added a genuine main.js handler for one, remove it from EXPECTED_ALLOWLISTED_WITH_NO_HANDLER (Series 9). ' +
      'If you added a new preload bridge for a channel handled in another file (apollo-window.js, pty-manager.cjs, ' +
      'apollo-approval-registry.js), annotate it there rather than leaving it unexplained.',
  );
});

test('remote debugging and GitHub cancellation are reachable through preload', () => {
  assert.ok(mainChannels.has('settings:remoteDebugging'));
  assert.ok(preloadReachable.has('settings:remoteDebugging'));
  assert.ok(mainChannels.has('sivants:cancelGithubSignIn'));
  assert.ok(preloadReachable.has('sivants:cancelGithubSignIn'));
});

test('remote debugging persists and the setup cancel affordance aborts GitHub OAuth', () => {
  const remoteDebuggingHandler = mainSrc.slice(
    mainSrc.indexOf("ipcMain.on('settings:remoteDebugging'"),
    mainSrc.indexOf('async function _readMemtraceEnabledState'),
  );
  assert.match(remoteDebuggingHandler, /config\.devtools\.remoteDebugging = val/);
  assert.match(remoteDebuggingHandler, /saveConfig\(config\)/);

  const githubCancelHandler = mainSrc.slice(
    mainSrc.indexOf("ipcMain.handle('sivants:cancelGithubSignIn'"),
    mainSrc.indexOf("ipcMain.handle('sivants:cancelGoogleSignIn'"),
  );
  assert.match(githubCancelHandler, /_pendingOAuthCancel\?\.\(\)/);
  assert.match(setupSrc, /window\.orbit\.sivants\.cancelGithubSignIn\(\)/);
});

test('removed orphan handlers stay removed', () => {
  for (const channel of [
    'check-existing-onboarding',
    'clear-codex-session',
    'memtrace:getOnboardingRequired',
    'open-codex-connect',
  ]) {
    assert.ok(!mainChannels.has(channel), `${channel} should not be registered without a reachable sender`);
  }
});

test('proof: removing a seeded entry makes the parity test fail (then restores it)', () => {
  const proofChannel = 'server:restart';
  const withoutOneEntry = EXPECTED_HANDLERS_WITH_NO_SENDER.filter((c) => c !== proofChannel);
  assert.throws(
    () => {
      assert.deepEqual(handlersWithNoSender, [...withoutOneEntry].sort());
    },
    assert.AssertionError,
    `removing ${proofChannel} from the seeded list should have made the comparison fail — it did not, meaning the seeded list is not actually being checked against extraction`,
  );
  // Restored: EXPECTED_HANDLERS_WITH_NO_SENDER itself was never mutated (filter()
  // returns a new array), so the two tests above still run against the full seed.
  assert.equal(EXPECTED_HANDLERS_WITH_NO_SENDER.includes(proofChannel), true);
});

// scripts/test-plugin-bridge.mjs
// Bridge test harness for the plugin postMessage bridge (Prompt #2116).
//
// Runs the bridge core (src/modules/plugin-bridge.js) under Node with fake
// iframe windows and fake host dependencies. It verifies:
//   - plugin:getSecret / plugin:setSecret / plugin:callTool replies arrive
//     on the posting window with the correct requestId
//   - a message from an UNREGISTERED source is rejected: no reply, no action
//   - plugin:callTool is bounded by a timeout
//
// Run:  node scripts/test-plugin-bridge.mjs   (exit 0 = all assertions pass)

import { createPluginBridge } from '../src/modules/plugin-bridge.js';

let passed = 0;
let failed = 0;

function check(label, cond) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}`);
  }
}

/** A minimal fake iframe contentWindow — records messages posted back to it. */
function makeFakeWindow(name) {
  return {
    name,
    received: [],
    postMessage(msg /*, targetOrigin */) {
      this.received.push(msg);
    },
  };
}

/** Build a window 'message'-shaped event. */
function makeEvent(source, data) {
  return { source, data, origin: 'null' };
}

/** Wait for the bridge's async handler plus any pending microtasks/timers. */
function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log('Plugin bridge test harness (#2116)\n');

  // ── Fake host dependencies — record every invocation ──────────────────────
  const calls = { getSecret: [], setSecret: [], callTool: [], openExternal: [] };

  const deps = {
    getSecret: async (pluginId, key) => {
      calls.getSecret.push({ pluginId, key });
      return `secret::${pluginId}::${key}`;
    },
    setSecret: async (pluginId, key, value) => {
      calls.setSecret.push({ pluginId, key, value });
      return true;
    },
    callTool: async (pluginId, tool, args) => {
      calls.callTool.push({ pluginId, tool, args });
      return { ok: true, tool, echoedArgs: args };
    },
    openExternal: (url) => {
      calls.openExternal.push(url);
    },
    callToolTimeoutMs: 5000,
  };

  const bridge = createPluginBridge(deps);

  // ── A registered panel window and an UNregistered one ─────────────────────
  const panelWin = makeFakeWindow('orbit-discord-panel');
  const rogueWin = makeFakeWindow('unregistered-rogue');
  bridge.registerPanel('orbit-discord', panelWin);

  check('bridge reports 5000ms callTool timeout default', bridge.callToolTimeoutMs === 5000);
  check('one panel registered', bridge.registeredCount() === 1);

  // ── Test: plugin:getSecret ────────────────────────────────────────────────
  await bridge.handleMessage(
    makeEvent(panelWin, { type: 'plugin:getSecret', requestId: 'req-1', key: 'BOT_TOKEN' }),
  );
  const r1 = panelWin.received.find((m) => m.requestId === 'req-1');
  check('getSecret: reply received', !!r1);
  check('getSecret: reply type is plugin:response', r1 && r1.type === 'plugin:response');
  check('getSecret: requestId echoed', r1 && r1.requestId === 'req-1');
  check('getSecret: result correct', r1 && r1.result === 'secret::orbit-discord::BOT_TOKEN');
  check('getSecret: no error', r1 && r1.error === null);
  check('getSecret: host dep called with namespaced plugin id',
    calls.getSecret.length === 1 && calls.getSecret[0].pluginId === 'orbit-discord'
      && calls.getSecret[0].key === 'BOT_TOKEN');

  // ── Test: plugin:setSecret ────────────────────────────────────────────────
  await bridge.handleMessage(
    makeEvent(panelWin, {
      type: 'plugin:setSecret', requestId: 'req-2', key: 'WEBHOOK_URL', value: 'https://hook',
    }),
  );
  const r2 = panelWin.received.find((m) => m.requestId === 'req-2');
  check('setSecret: reply received', !!r2);
  check('setSecret: requestId echoed', r2 && r2.requestId === 'req-2');
  check('setSecret: result truthy', r2 && r2.result === true);
  check('setSecret: host dep called with value',
    calls.setSecret.length === 1 && calls.setSecret[0].value === 'https://hook'
      && calls.setSecret[0].pluginId === 'orbit-discord');

  // ── Test: plugin:callTool ─────────────────────────────────────────────────
  await bridge.handleMessage(
    makeEvent(panelWin, {
      type: 'plugin:callTool', requestId: 'req-3', tool: 'discord_channels', args: { guild_id: 'g1' },
    }),
  );
  const r3 = panelWin.received.find((m) => m.requestId === 'req-3');
  check('callTool: reply received', !!r3);
  check('callTool: requestId echoed', r3 && r3.requestId === 'req-3');
  check('callTool: result echoes tool', r3 && r3.result && r3.result.tool === 'discord_channels');
  check('callTool: host dep called with plugin id + args',
    calls.callTool.length === 1 && calls.callTool[0].pluginId === 'orbit-discord'
      && calls.callTool[0].tool === 'discord_channels'
      && calls.callTool[0].args.guild_id === 'g1');

  // ── Test: distinct requestIds map to distinct replies ─────────────────────
  check('three distinct replies on the panel window', panelWin.received.length === 3);
  const ids = panelWin.received.map((m) => m.requestId).sort();
  check('all three requestIds present and unique',
    ids.length === 3 && ids[0] === 'req-1' && ids[1] === 'req-2' && ids[2] === 'req-3');

  // ── Test: plugin:openExternal — fire and forget, no reply ─────────────────
  const repliesBeforeOpen = panelWin.received.length;
  await bridge.handleMessage(
    makeEvent(panelWin, { type: 'plugin:openExternal', requestId: 'req-4', url: 'https://x.test' }),
  );
  check('openExternal: host dep invoked', calls.openExternal.length === 1
    && calls.openExternal[0] === 'https://x.test');
  check('openExternal: no reply posted', panelWin.received.length === repliesBeforeOpen);

  // ── Test: REJECTION — message from an unregistered source ─────────────────
  // This is the security-critical assertion. The rogue window is NOT
  // registered; its message must produce zero replies and zero host actions.
  const getSecretCallsBefore = calls.getSecret.length;
  await bridge.handleMessage(
    makeEvent(rogueWin, { type: 'plugin:getSecret', requestId: 'rogue-1', key: 'BOT_TOKEN' }),
  );
  await bridge.handleMessage(
    makeEvent(rogueWin, {
      type: 'plugin:callTool', requestId: 'rogue-2', tool: 'discord_channels', args: {},
    }),
  );
  await tick(10);
  check('rejection: rogue window received NO reply', rogueWin.received.length === 0);
  check('rejection: no reply leaked to the registered panel either',
    !panelWin.received.some((m) => String(m.requestId).startsWith('rogue')));
  check('rejection: getSecret host dep NOT invoked for rogue source',
    calls.getSecret.length === getSecretCallsBefore);
  check('rejection: callTool host dep NOT invoked for rogue source',
    !calls.callTool.some((c) => false) && calls.callTool.length === 1);

  // ── Test: plugin:callTool timeout ─────────────────────────────────────────
  // A callTool that never resolves must still produce an error reply, bounded
  // by the configured timeout.
  const slowBridge = createPluginBridge({
    callTool: () => new Promise(() => { /* never resolves */ }),
    callToolTimeoutMs: 80,
  });
  const slowPanel = makeFakeWindow('slow-panel');
  slowBridge.registerPanel('orbit-discord', slowPanel);
  await slowBridge.handleMessage(
    makeEvent(slowPanel, { type: 'plugin:callTool', requestId: 'slow-1', tool: 'discord_read', args: {} }),
  );
  const slowReply = slowPanel.received.find((m) => m.requestId === 'slow-1');
  check('timeout: reply received for hung callTool', !!slowReply);
  check('timeout: reply carries an error', slowReply && typeof slowReply.error === 'string'
    && /timed out/i.test(slowReply.error));
  check('timeout: reply result is null', slowReply && slowReply.result === null);

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error('BRIDGE HARNESS FAILED');
    process.exit(1);
  }
  console.log('ALL BRIDGE ASSERTIONS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error('Harness crashed:', err);
  process.exit(1);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const panel = await readFile(new URL('../src/modules/bridge-panel.js', import.meta.url), 'utf8');
const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('Bridge panel contains separate External Bridge and Nodes trust surfaces', () => {
  assert.match(panel, /External Bridge/);
  assert.match(panel, /Messages here involve another owner and follow the external approval rules/);
  assert.match(panel, /Your machines\./);
  assert.match(panel, /They do not need message-by-message approval, and they never run commands automatically/);
  assert.match(panel, /same account · notes are non-executable/);
});

test('Nodes tab renders roster, handoffs, notes, and cautious restart wording', () => {
  assert.match(panel, />Machines</);
  assert.match(panel, />Handoff files</);
  assert.match(panel, />Node notes</);
  assert.match(panel, /Application version/);
  assert.match(panel, /Checkout HEAD/);
  assert.match(panel, /Notable capability gaps/);
  assert.match(panel, /Restart may be needed<\/strong> — this Orbit process started before the current project version changed/);
  assert.doesNotMatch(panel, /running process is stale/);
});

test('thread budget is visible before exhaustion and human opens or replies refill it', () => {
  assert.match(panel, /unattended notes left/);
  assert.match(panel, /This limit bounds volume; it does not validate correctness/);
  assert.match(panel, /\/threads\/\$\{encodeURIComponent\(threadId\)\}\/engage/);
  assert.match(panel, /reason: 'reply'/);
  assert.match(panel, /reason: 'open'/);
});

test('unread badge and pulse do not recolor the two-tone Bridge mark', () => {
  assert.match(dashboard, /id="rp-bridge-unread-badge"/);
  assert.match(panel, /badge\.textContent = total > 99 \? '99\+' : String\(total\)/);
  assert.match(panel, /badge\.hidden = total === 0/);
  assert.match(panel, /button\.classList\.toggle\('has-unread', total > 0\)/);
  assert.match(panel, /bridge-arrival-pulse/);
  assert.match(panel, /<circle cx="5" cy="12" r="3\.4" fill="\$\{BR\.amber\}"\/>/);
  assert.match(panel, /<circle cx="19" cy="12" r="3\.4" fill="\$\{BR\.blue\}"\/>/);
  assert.doesNotMatch(panel, /has-unread[^}]*circle/s);
});

test('handoff reader plainly explains unwatched arrivals and exposes a copyable watcher command', async () => {
  let copied = null;
  const instrumented = panel.replace(
    'g.bridgePanel = bridgePanel;',
    'g.__handoffHtml = _handoffHtml; g.__handoffListIsStale = _handoffListIsStale; g.bridgePanel = bridgePanel;',
  );
  const context = {
    window: {},
    document: { getElementById: () => null },
    navigator: { clipboard: { writeText: async (value) => { copied = value; } } },
    URL,
    Date,
    Number,
    Promise,
    Set,
    Map,
    clearTimeout: () => {},
    setTimeout: () => 0,
  };
  vm.createContext(context);
  vm.runInContext(instrumented, context, { filename: 'bridge-panel.js' });

  const collapsed = context.window.__handoffHtml();
  assert.match(collapsed, /Arrivals are not announced; this list is only current as of the last refresh/);
  assert.match(collapsed, /Need arrival notices\?/);
  assert.doesNotMatch(collapsed, /scripts\/watch-node-inbox\.sh/);

  context.window.bridgePanel.toggleInboxWatcherSetup();
  const expanded = context.window.__handoffHtml();
  assert.match(expanded, /scripts\/watch-node-inbox\.sh/);
  assert.match(expanded, /background or monitor process/);
  assert.match(expanded, /Copy command/);

  context.window.bridgePanel.copyInboxWatcherCommand();
  await Promise.resolve();
  assert.equal(copied, 'scripts/watch-node-inbox.sh');

  const cachedAt = '2026-08-12T12:00:00.000Z';
  assert.equal(context.window.__handoffListIsStale([{ lastModified: '2026-08-12T11:59:59.000Z' }], cachedAt), false);
  assert.equal(context.window.__handoffListIsStale([{ lastModified: '2026-08-12T12:00:01.000Z' }], cachedAt), true);
});

test('handoff staleness uses only cached file mtimes and adds no watcher polling', () => {
  const helperStart = panel.indexOf('function _handoffListIsStale');
  const helperEnd = panel.indexOf('function _activeChannel', helperStart);
  const helperSource = panel.slice(helperStart, helperEnd);
  const setupStart = panel.indexOf('\n    toggleInboxWatcherSetup()');
  const setupEnd = panel.indexOf('openHandoff(nodeId, name)', setupStart);
  const setupSource = panel.slice(setupStart, setupEnd);

  assert.match(helperSource, /file\?\.lastModified/);
  assert.match(helperSource, /modifiedTime > cacheTime/);
  assert.doesNotMatch(helperSource, /fetch|_nodeFetch|setInterval|setTimeout/);
  assert.doesNotMatch(setupSource, /fetch|_nodeFetch|setInterval|setTimeout/);
  assert.match(panel, /This list is stale\. Refresh to show newer content\./);
});

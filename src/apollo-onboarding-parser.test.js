import test from 'node:test';
import assert from 'node:assert/strict';

// APOLLO_ACTION_PARSE_RE and APOLLO_ACTIONS are not exported from dashboard.html.
// This test mirrors the regex at src/dashboard.html:40174 and the dispatch keys
// at src/dashboard.html:40292 so parser behavior can be verified headlessly.
const APOLLO_ACTION_PARSE_RE = /\[ACTION:([A-Za-z_][A-Za-z0-9_]*)(?:\|([\s\S]*?))?\]/g;

const APOLLO_ACTIONS = {
  generate_image: () => {},
  embed_icons: () => {},
  set_sidebar_icon: () => {},
};

function parseAction(input) {
  APOLLO_ACTION_PARSE_RE.lastIndex = 0;
  const match = APOLLO_ACTION_PARSE_RE.exec(input);
  assert.ok(match, 'expected action marker to match');
  return { name: match[1], params: match[2] || '' };
}

test('embed_icons action parses to correct name and params', () => {
  const action = parseAction('[ACTION:embed_icons]');

  assert.deepEqual(action, { name: 'embed_icons', params: '' });
  assert.equal(typeof APOLLO_ACTIONS[action.name], 'function');
});

test('set_sidebar_icon action parses to correct name and params', () => {
  const action = parseAction('[ACTION:set_sidebar_icon|qubic|assets/app-icon.png]');

  assert.deepEqual(action, { name: 'set_sidebar_icon', params: 'qubic|assets/app-icon.png' });
  assert.equal(typeof APOLLO_ACTIONS[action.name], 'function');
});

test('generate_image action parses to correct name and params', () => {
  const action = parseAction('[ACTION:generate_image|geometric tic-tac-toe app icon, 512x512]');

  assert.deepEqual(action, { name: 'generate_image', params: 'geometric tic-tac-toe app icon, 512x512' });
  assert.equal(typeof APOLLO_ACTIONS[action.name], 'function');
});

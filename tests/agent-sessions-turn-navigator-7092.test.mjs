import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { measuredContextForEvent } from '../src/agent-sessions/session-controls.js';
import '../src/modules/agent-session-conversation.js';

const C = globalThis.OrbitAgentSessionConversation;
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function assistant(consumedTokens, contextLimit) {
  return {
    type: 'agent-event',
    kind: 'assistant',
    context: { consumedTokens },
    contextLimit,
    event: { message: { id: `msg-${consumedTokens}` } },
    blocks: { text: [`reply ${consumedTokens}`], toolUses: [] },
  };
}

test('#7092 — structured result boundaries produce one navigator mark per turn', () => {
  const state = C.createConversation();
  C.appendUserTurn(state, 'first');
  C.reduceFrame(state, assistant(200, 1_000));
  C.reduceFrame(state, { type: 'agent-event', kind: 'result', event: {} });
  C.appendUserTurn(state, 'second');
  C.reduceFrame(state, assistant(400, 1_000));
  C.reduceFrame(state, { type: 'agent-event', kind: 'result', event: {} });

  const turns = C.turnsForNavigator(state);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map(turn => turn.complete), [true, true]);
  assert.deepEqual(turns.map(turn => turn.context.consumedTokens), [200, 400]);
});

test('#7092 — navigator colours only known measured context at stated handoff thresholds', () => {
  assert.equal(C.contextNavigatorTone({ consumedTokens: 699 }, 1_000).name, 'low');
  assert.equal(C.contextNavigatorTone({ consumedTokens: 700 }, 1_000).name, 'handoff');
  assert.equal(C.contextNavigatorTone({ consumedTokens: 900 }, 1_000).name, 'urgent');
  assert.equal(C.contextNavigatorTone({ consumedTokens: 900 }, null).name, 'unknown');
  assert.equal(C.contextNavigatorTone(null, 1_000).name, 'unknown');
  assert.match(css, /\.apollo-as-turn-mark\.is-unknown[^}]*background:transparent/);
});

test('#7092 — only an answering model message can supply a turn measurement', () => {
  const usage = { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 7 };
  assert.equal(measuredContextForEvent({ message: { model: 'claude-opus-5', usage } }).consumedTokens, 17);
  assert.equal(measuredContextForEvent({ message: { model: '<synthetic>', usage } }), null);
});

test('#7092 — a mark scrolls to its turn without making the navigator a focus trap', () => {
  const navigate = dashboard.slice(
    dashboard.indexOf('function _apolloAgentSessionNavigateToTurn'),
    dashboard.indexOf('function _apolloAgentSessionToolCardHtml'),
  );
  const navigator = dashboard.slice(
    dashboard.indexOf('function _apolloAgentSessionTurnNavigatorHtml'),
    dashboard.indexOf('function _apolloAgentSessionPaintTurnNavigator'),
  );
  assert.match(navigate, /stream\.scrollTop = anchor\.offsetTop - 20/);
  assert.match(navigator, /onmousedown="event\.preventDefault\(\)"/);
  assert.match(navigator, /<button type="button"/);
});

test('#7092 — terminal sessions mount no turn navigator', () => {
  const terminalStart = dashboard.indexOf('function _apolloAgentSessionMountTerminalSurface');
  const terminalEnd = dashboard.indexOf('\n}\n\n\n// ═', terminalStart) + 2;
  const terminal = dashboard.slice(terminalStart, terminalEnd);
  assert.doesNotMatch(terminal, /turn-navigator/);
  assert.match(dashboard, /id="apollo-as-turn-navigator"/);
  const raw = C.createConversation();
  C.reduceFrame(raw, { type: 'data', data: 'ordinary terminal bytes\n\nnot a turn' });
  assert.equal(C.turnsForNavigator(raw).length, 0);
});


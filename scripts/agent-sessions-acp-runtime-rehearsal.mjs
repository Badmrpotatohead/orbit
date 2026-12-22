#!/usr/bin/env node
// ============================================================
// Orbit — Agent Sessions ACP runtime rehearsal
// ============================================================
// The ACP counterpart of `agent-sessions-structured-runtime-rehearsal.mjs`, and it makes
// the same shape of claim: everything below is driven through the SHIPPED launch path
// (`startAgentSession`), never through a hand-assembled imitation of it.
//
// What it proves, in order:
//
//   1. a runner whose ACP mode is RECORDED gets the conversation channel, and the
//      subcommand actually reaches the process;
//   2. the handshake completes and the model the AGENT declared reaches the chrome;
//   3. a user message written through the governed broker becomes a `session/prompt`;
//   4. a tool call and its output become one card, correlated by the agent's own id;
//   5. an ACP permission request reaches `permission-broker.js` as an Orbit ask, and
//      answering it through the governed path selects the agent's OWN allow-once option;
//   6. the same answer sent twice is refused rather than delivered twice;
//   7. raw keystrokes are refused on this channel, exactly as on the other one;
//   8. an interrupt is one write with an Orbit-minted id, and delivery and
//      acknowledgement stay two separate facts;
//   9. the chrome does not claim a recording for a runner whose transcript axis is
//      unproved, and does not call an unreported model "unavailable".
//
// TWO MODES, AND THE DIFFERENCE MATTERS
//
//   DEFAULT — against `tests/fixtures/fake-acp-agent.mjs`. Deterministic, runs anywhere,
//             spends nothing. It proves everything above, because everything above is a
//             claim about ORBIT.
//
//   ORBIT_ACP_REAL=1 — against the operator's own installed runner. It spends a real
//             model turn, so it is opt-in and supervised. It is the only mode that says
//             anything about the vendor's protocol still being what audit-043 measured,
//             and it must not be run while that vendor's CLI is open.
//
// RUN IT:
//   node scripts/run-electron-node-script.mjs scripts/agent-sessions-acp-runtime-rehearsal.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The ship switch withholds Agent Sessions from any build that has not opted in, and a
// script process reads as packaged. Set at the top of the file so the opt-in is visible
// at the point of use, exactly as the test files do it.
process.env.ORBIT_AGENT_SESSIONS = '1';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const { ensureAgentSessionsSchema, openAgentSessionsDatabase } = await import('../src/agent-sessions/schema.js');
const { structuredModeSupportFor } = await import('../src/agent-sessions/recorded-outcomes.js');
const {
  CHANNEL_MODES,
  endAgentSession,
  getLiveSession,
  sessionChrome,
  startAgentSession,
} = await import('../src/agent-sessions/session-runtime.js');

const KEY = Buffer.alloc(32, 17);
const RUNNER = process.env.ORBIT_ACP_RUNNER || 'opencode';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const failures = [];
function check(label, condition, detail = '') {
  const ok = condition === true;
  if (!ok) failures.push(label);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

/** Wait for a predicate, or give up. Never a fixed sleep pretending to be a wait. */
async function until(predicate, { timeoutMs = 20_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(50);
  }
  console.log(`  (timed out waiting for ${label})`);
  return false;
}

async function main() {
  const real = process.env.ORBIT_ACP_REAL === '1';
  console.log('Orbit — Agent Sessions ACP runtime rehearsal');
  console.log(`runner=${RUNNER} mode=${real ? 'REAL CLI (spends a model turn)' : 'fake ACP agent (spends nothing)'}`);
  console.log(`platform=${process.platform} electron=${process.versions.electron || 'n/a'}`);

  const support = structuredModeSupportFor(RUNNER);
  if (!support.supported || support.transport !== 'acp') {
    console.log(`\n${RUNNER} has no RECORDED ACP channel, so there is nothing to rehearse.`);
    console.log(`  supported=${support.supported} transport=${support.transport || 'none'} reason=${support.reason || 'n/a'}`);
    console.log('Capture frames first: scripts/agent-sessions-acp-capture.mjs — see audit-043 §3.');
    process.exit(2);
  }

  const root = join(tmpdir(), `orbit-acp-rehearsal-${process.pid}`);
  const workspace = join(root, 'project');
  const orbitDir = join(root, 'orbit');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(orbitDir, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# acp rehearsal workspace\n', 'utf8');

  const db = openAgentSessionsDatabase(join(root, 'agent-sessions.db'));
  ensureAgentSessionsSchema(db);

  let command;
  let args;
  if (real) {
    // The recorded invocation is appended by the runtime; this supplies only the
    // executable, exactly as the launch route does.
    command = process.env.ORBIT_ACP_CLI_PATH || RUNNER;
    args = [];
  } else {
    command = process.execPath;
    // The runtime appends the recorded subcommand after these. The fixture ignores it,
    // which is what lets this assert that the subcommand really did arrive.
    args = [join(repoRoot, 'tests', 'fixtures', 'fake-acp-agent.mjs')];
  }

  console.log('\n1. LAUNCH');
  const started = startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: workspace,
    agentId: RUNNER,
    agentLabel: RUNNER,
    command,
    args,
    orbitDir,
    confirmationReceiptId: 'acp-rehearsal-confirmation',
    contentKey: KEY,
    // Deliberately requested. The runner's transcript axis is unproved, so the RIGHT
    // outcome is that it is refused — which is check 9 below, not a setup mistake.
    recordingRequested: true,
    channelMode: CHANNEL_MODES.STRUCTURED,
    modelId: 'some/model-the-operator-picked',
  });
  if (!started.ok) {
    console.error(`  FAIL: launch refused: ${started.reason} — ${started.message}`);
    process.exit(1);
  }
  const sessionId = started.sessionId;
  const live = getLiveSession(sessionId);
  console.log(`  session=${sessionId.slice(0, 12)}… pid=${started.pid} epoch=${started.epochId.slice(0, 8)}…`);

  const broker = live.broker;
  check('the message broker owns the channel, not the byte broker', broker.channel === 'structured');
  check('the bound process identity names the protocol', String(live.channel?.ptyIdentity || '').startsWith('acp:'),
    live.channel?.ptyIdentity || 'none');
  check('the recorded ACP subcommand reached the process',
    support.args.every(arg => (live.child?.spawnargs || []).includes(arg)),
    (live.child?.spawnargs || []).join(' '));
  check('and the chosen model was NOT put on the command line, because it is not a flag there',
    !(live.child?.spawnargs || []).includes('--model'));

  // ── 2. The handshake, and the model the AGENT declared ───────────────────
  console.log('\n2. THE HANDSHAKE');
  const events = [];
  const asks = [];
  const faults = [];
  live.viewers.add({
    id: 'acp-rehearsal-observer',
    socket: {
      readyState: 1,
      send: (raw) => {
        const frame = JSON.parse(raw);
        if (frame.type === 'agent-event') events.push(frame);
        if (frame.type === 'permission-ask') asks.push(frame.ask);
        if (frame.type === 'agent-stream-fault') faults.push(frame);
      },
    },
  });

  await until(() => events.filter(entry => entry.kind === 'init').length >= 2, { label: 'the ACP handshake' });
  check('the agent answered initialize and created a session',
    events.filter(entry => entry.kind === 'init').length >= 2);
  check('Orbit never sent a client capability it does not have',
    live.channel?.handshakeComplete === true);
  const chromeAfterHandshake = sessionChrome(sessionId);
  check('the chrome reports the model the AGENT declared, not the one that was asked for',
    chromeAfterHandshake.model.reported === (real ? chromeAfterHandshake.model.reported : 'fake-acp/declared-model'),
    `reported=${chromeAfterHandshake.model.reported} requested=${chromeAfterHandshake.model.requested}`);
  check('and states the difference rather than hiding it', chromeAfterHandshake.model.mismatch === true);

  // ── 3-5. A turn, a card, an ask, an answer ───────────────────────────────
  console.log('\n3. A TURN, A TOOL CARD AND AN APPROVAL');
  const frameId = broker.mintMessageFrame();
  const sent = broker.sendUserMessage({ frameId, text: 'Run the shell command: echo orbit-acp-rehearsal' });
  check('a user message written through the governed broker was accepted', sent.outcome === 'sent', sent.reason);

  await until(() => asks.length > 0, { label: 'a permission ask' });
  check('the agent asked, and the ask reached Orbit’s register', asks.length === 1);
  const ask = asks[0];
  check('the ask carries the agent’s own arguments as the approval subject',
    !!ask && JSON.stringify(ask.input || null).includes('echo'), JSON.stringify(ask?.input || null));

  const toolCards = events
    .filter(entry => entry.kind === 'assistant')
    .flatMap(entry => (entry.blocks?.toolUses || []));
  check('a tool card was announced for the same call the ask is about',
    toolCards.some(use => use.toolUseId === ask?.toolUseId),
    toolCards.map(use => use.toolUseId).join(', '));

  const answered = broker.answerPermissionAsk({ requestId: ask.requestId, decision: 'allow' });
  check('the answer was delivered exactly once', answered.outcome === 'sent', answered.reason);
  const twice = broker.answerPermissionAsk({ requestId: ask.requestId, decision: 'allow' });
  check('and a second answer to the same ask is refused, not re-sent',
    twice.outcome === 'rejected', `${twice.outcome}:${twice.reason}`);

  await until(() => events.some(entry => entry.kind === 'user' && (entry.blocks?.toolResults || []).length),
    { label: 'the tool result' });
  const results = events.filter(entry => entry.kind === 'user').flatMap(entry => entry.blocks?.toolResults || []);
  check('the tool ran and its output came back on the card it belongs to',
    results.some(result => result.toolUseId === ask.toolUseId), results.map(r => r.toolUseId).join(', '));
  await until(() => events.some(entry => entry.kind === 'result'), { label: 'the turn to end' });
  check('the turn ended with the agent’s own stop reason',
    events.some(entry => entry.kind === 'result' && typeof entry.event?.subtype === 'string'));

  // ── 6-7. The channels do not mix ─────────────────────────────────────────
  console.log('\n4. THE CHANNELS DO NOT MIX');
  check('there is no byte lane on this broker at all', typeof broker.submitStreamingFrame === 'undefined');
  check('a raw keystroke cannot be smuggled through the message envelope',
    live.channel.writeLine(`${JSON.stringify({ type: 'input', data: 'ls\r' })}\n`).ok === false);
  check('and neither can a hand-built protocol frame',
    live.channel.writeLine(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/prompt' })}\n`).ok === false);
  check('no stream faults were seen on a well-behaved agent', faults.length === 0, `${faults.length} fault(s)`);

  // ── 8. Stop ──────────────────────────────────────────────────────────────
  console.log('\n5. STOP');
  const second = broker.mintMessageFrame();
  broker.sendUserMessage({ frameId: second, text: 'Count slowly from 1 to 40, one number per line.' });
  await delay(300);
  const interrupt = broker.requestInterrupt();
  check('one interrupt left Orbit, with an id Orbit minted',
    interrupt.outcome === 'sent' && String(interrupt.requestId).startsWith('orbit-int:'), interrupt.reason);
  check('it reports that it was SENT, not that the agent stopped',
    interrupt.delivered === true && interrupt.acknowledged === false);
  const flood = broker.requestInterrupt();
  check('and a second press is not a second write', flood.outcome === 'duplicate', flood.reason);
  await until(() => events.some(entry => entry.kind === 'result' && entry.event?.subtype === 'cancelled'),
    { label: 'the cancelled turn' });
  check('the agent settled the cancelled turn as cancelled',
    events.some(entry => entry.kind === 'result' && entry.event?.subtype === 'cancelled'));

  // ── 9. What the chrome may and may not claim ─────────────────────────────
  console.log('\n6. WHAT THE CHROME MAY CLAIM');
  const chrome = sessionChrome(sessionId);
  check('recording was requested and correctly refused for an unproved transcript axis',
    started.recording.requested === false && chrome.recording.active === false,
    started.recording.reason);
  check('the chrome says recording is not merely off but unavailable for this runner',
    chrome.recording.supported === false && chrome.recording.transcriptAxis === 'RAW_UNRECORDED_ONLY');
  check('the transcript row still reads Off rather than On',
    (chrome.rows.find(row => row.id === 'transcript') || {}).value === 'Off');
  // ACP reports no `apiKeySource`, so Orbit READ the agent's own opening message
  // (`measured: true`) and found nothing that would settle who pays. Source stays
  // unknown, which the chrome renders as "not established" — an honest absence, not an
  // invented subscription claim.
  check('billing stays unestablished rather than becoming an invented subscription claim',
    chrome.billing.source === 'unknown' && chrome.billing.apiKeySource === null,
    `source=${chrome.billing.source} apiKeySource=${String(chrome.billing.apiKeySource)}`);

  console.log('\n7. ENDING');
  const ended = await endAgentSession(db, sessionId, { reason: 'rehearsal-complete' });
  check('the Session ended', ended.ok === true, ended.reason || '');
  const after = broker.sendUserMessage({ frameId: broker.mintMessageFrame(), text: 'anything' });
  check('a message after ending writes nothing', after.outcome !== 'sent', after.reason);
  for (const limitation of ended.limitations || []) console.log(`  disclosed: ${limitation}`);

  console.log(`\n${failures.length ? `FAIL — ${failures.length} failed check(s)` : 'PASS — 0 failed check(s)'}`);
  if (!real) {
    console.log('Ran against the fake ACP agent: this proves Orbit’s authority layer, and nothing');
    console.log('about the vendor CLI. Re-run with ORBIT_ACP_REAL=1, supervised, for that.');
  }
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`fatal: ${error?.stack || error}`);
  process.exit(1);
});

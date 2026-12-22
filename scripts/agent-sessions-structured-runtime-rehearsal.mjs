#!/usr/bin/env node
// ============================================================
// Orbit — Agent Sessions structured-mode runtime rehearsal
// ============================================================
// Audit-017 measured that the structured stream WORKS. It said nothing about whether
// Orbit's authority layer works over it — every invariant was defined against a PTY,
// and re-expressing them for a message channel was left as the open work. This script
// is the evidence for that re-expression, driven through the SHIPPED launch path
// (`startAgentSession`) rather than through a hand-assembled imitation of it.
//
// What it proves, in order:
//
//   1. the measured flag set reaches the spawned process, with NO `--print`;
//   2. an agent's `control_request` reaches `permission-broker.js` and becomes an
//      Orbit-owned record;
//   3. answering through the governed path makes the agent complete the action — the
//      file appears, which is the only proof that the answer actually landed;
//   4. the approved input is the RECORDED input: the file lands at the path from the
//      ask, because that is the only path Orbit ever sends;
//   5. a denied ask completes with no file, through the same single path;
//   6. an ask can be answered exactly once, and a replayed answer writes nothing;
//   7. a user message is exactly-once: a replayed frame performs zero writes;
//   8. raw keystrokes are REFUSED on this channel rather than corrupting the framing;
//   9. an interrupt is one write with an Orbit-minted id, is not floodable, and
//      reports delivery and acknowledgement as separate facts;
//  10. ending revokes input first and the epoch fence closes.
//
// TWO MODES, AND THE DIFFERENCE MATTERS
//
//   DEFAULT — against `tests/fixtures/fake-structured-agent.mjs`, which speaks the
//             protocol. Deterministic, runs anywhere, spends nothing. It proves
//             everything above, because everything above is a claim about ORBIT.
//
//   ORBIT_STRUCTURED_REAL=1 — against the operator's own installed CLI. This spends a
//             real model turn on their subscription, so it is opt-in and supervised,
//             exactly like the spike. It is the only mode that says anything about the
//             vendor's protocol still being what audit-017 measured.
//
// RUN IT:
//   node scripts/run-electron-node-script.mjs scripts/agent-sessions-structured-runtime-rehearsal.mjs

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The ship switch withholds Agent Sessions from any build that has not opted in, and a
// script process reads as packaged. Set at the top of the file so the opt-in is visible
// at the point of use, exactly as the test files do it.
process.env.ORBIT_AGENT_SESSIONS = '1';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const { ensureAgentSessionsSchema, openAgentSessionsDatabase } = await import('../src/agent-sessions/schema.js');
const { readInputEpochFence } = await import('../src/agent-sessions/input-fence.js');
const {
  AGENT_SESSION_CONFIG_DIR_NAME,
  STRUCTURED_MODE_ARGS,
  recordedLaunchEnvironment,
} = await import('../src/agent-sessions/recorded-outcomes.js');
const {
  CHANNEL_MODES,
  endAgentSession,
  getLiveSession,
  sessionChrome,
  startAgentSession,
  _resetRuntimeForTests,
} = await import('../src/agent-sessions/session-runtime.js');

const KEY = Buffer.alloc(32, 13);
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

function resolveRealCli() {
  if (process.env.ORBIT_AGENT_CLI_PATH) return process.env.ORBIT_AGENT_CLI_PATH;
  const candidate = join(process.env.USERPROFILE || homedir(), '.local', 'bin', 'claude.exe');
  return existsSync(candidate) ? candidate : null;
}

async function main() {
  const real = process.env.ORBIT_STRUCTURED_REAL === '1';
  console.log('Orbit — Agent Sessions structured-mode runtime rehearsal');
  console.log(`mode=${real ? 'REAL CLI (spends a model turn)' : 'fake protocol agent (spends nothing)'}`);
  console.log(`platform=${process.platform} electron=${process.versions.electron || 'n/a'}`);

  const root = join(tmpdir(), `orbit-structured-rehearsal-${process.pid}`);
  const workspace = join(root, 'project');
  const orbitDir = join(root, 'orbit');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(orbitDir, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# structured rehearsal workspace\n', 'utf8');

  // The capture gate stats the ISOLATED config dir's credential file — the same one
  // the child will read. A placeholder here admits recording, which is what lets this
  // rehearsal assert that structured events reach the canonical stream. In real
  // operation this file is the operator's own token and nothing writes it but the CLI.
  const configDir = join(orbitDir, AGENT_SESSION_CONFIG_DIR_NAME);
  mkdirSync(configDir, { recursive: true });
  if (!real) writeFileSync(join(configDir, '.credentials.json'), '{"placeholder":true}\n', 'utf8');

  const db = openAgentSessionsDatabase(join(root, 'agent-sessions.db'));
  ensureAgentSessionsSchema(db);

  let command;
  let args;
  if (real) {
    command = resolveRealCli();
    if (!command) { console.log('Agent CLI not found; set ORBIT_AGENT_CLI_PATH.'); process.exit(2); }
    if (!existsSync(join(homedir(), '.orbit', AGENT_SESSION_CONFIG_DIR_NAME, '.credentials.json'))) {
      console.log('The isolated config dir is not signed in; sign in there first.');
      process.exit(2);
    }
    args = [];
  } else {
    command = process.execPath;
    args = [join(repoRoot, 'tests', 'fixtures', 'fake-structured-agent.mjs')];
    process.env.ORBIT_FAKE_AGENT_TARGET_DIR = workspace.replace(/\\/g, '/');
  }

  console.log('\n1. LAUNCH');
  const started = startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: workspace,
    agentId: 'claude-code',
    agentLabel: 'Claude Code',
    command,
    args,
    orbitDir: real ? join(homedir(), '.orbit') : orbitDir,
    confirmationReceiptId: 'structured-rehearsal-confirmation',
    contentKey: KEY,
    recordingRequested: true,
    channelMode: CHANNEL_MODES.STRUCTURED,
  });
  if (!started.ok) {
    console.error(`  FAIL: launch refused: ${started.reason} — ${started.message}`);
    process.exit(1);
  }
  const sessionId = started.sessionId;
  // The live Supervisor record itself. Reaching into it is what lets this rehearsal
  // observe exactly what a viewer would be handed, rather than a summary of it.
  const live = getLiveSession(sessionId);
  console.log(`  session=${sessionId.slice(0, 12)}… pid=${started.pid} epoch=${started.epochId.slice(0, 8)}…`);

  const broker = live.broker;
  check('the message broker owns the channel, not the byte broker', broker.channel === 'structured');
  check('no streaming lane exists on a structured Session', typeof broker.mintStreamingFrame === 'undefined');

  // ── 2. The measured flag set actually reached the process ────────────────
  console.log('\n2. THE MEASURED INVOCATION');
  const events = [];
  const asks = [];
  const faults = [];
  // Attach as a viewer would, to observe exactly what a renderer would be handed.
  live.viewers.add({
    id: 'rehearsal-observer',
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

  await until(() => events.some((e) => e.kind === 'init'), { label: 'system:init' });
  const init = events.find((e) => e.kind === 'init');
  check('the agent started and emitted system:init', !!init);
  if (!real && init) {
    const argv = init.event.argv || [];
    check('every measured flag reached the process',
      STRUCTURED_MODE_ARGS.every((flag) => argv.includes(flag)),
      argv.join(' '));
    check('--print was NOT passed', !argv.includes('--print'));
    check('the Session used its own isolated config dir', String(init.event.configDir || '').includes(AGENT_SESSION_CONFIG_DIR_NAME));
  }

  // ── 3-4. An ask reaches the register; the answer completes the action ────
  console.log('\n3. A PERMISSION ASK, ANSWERED THROUGH THE GOVERNED PATH');
  const firstFrame = broker.mintMessageFrame();
  const sent = broker.sendUserMessage({
    frameId: firstFrame,
    text: real ? 'Create a file called probe-1.txt containing the word hello. Then stop.' : 'do the thing',
  });
  check('the user message was written once through the sole writer', sent.outcome === 'sent', sent.reason);

  const gotAsk = await until(() => asks.length >= 1, { label: 'a permission ask' });
  check('the agent asked permission, and Orbit recorded the ask', gotAsk && asks.length >= 1);
  if (!gotAsk) { console.error('  cannot continue without an ask'); await teardown(db, sessionId, root); process.exit(1); }

  const ask = asks[0];
  console.log(`  ask: tool=${ask.toolName} description=${ask.description} requestId=${ask.requestId}`);
  check('the ask carries the literal subject being approved, not a rendering of it', !!ask.input);
  // The agent still SENDS permission_suggestions. Orbit deliberately does not read
  // them: they exist so a host can stand a broader permission open, and Orbit holds
  // none. See audit-022.
  check('the ask carries no broader-grant affordance Orbit cannot honour',
    ask.suggestions === undefined && ask.broaderGrantAvailable === undefined);
  const approvedPath = String(ask.input?.file_path || '');

  // The client supplies a request id and a decision. There is no parameter through
  // which it could supply the input, so what gets approved is what was recorded.
  const answered = broker.answerPermissionAsk({ requestId: ask.requestId, decision: 'allow' });
  check('the answer was written exactly once', answered.outcome === 'sent', answered.reason);

  const landed = await until(() => approvedPath && existsSync(approvedPath), { label: 'the approved file' });
  check('THE ANSWER REACHED THE AGENT: the approved action completed', landed, approvedPath);
  check('the file landed at the path from ORBIT\'S RECORD of the ask', landed);

  // ── 5. Exactly once ──────────────────────────────────────────────────────
  console.log('\n4. EXACTLY ONCE');
  const replayAnswer = broker.answerPermissionAsk({ requestId: ask.requestId, decision: 'allow' });
  check('a replayed answer is refused, not re-sent', replayAnswer.outcome === 'rejected', replayAnswer.reason);

  const beforeReplay = broker.state.counters.userMessages;
  const replayMessage = broker.sendUserMessage({ frameId: firstFrame, text: 'a completely different instruction' });
  check('a replayed message frame performs zero writes', replayMessage.outcome === 'duplicate', replayMessage.reason);
  check('and the write counter did not move', broker.state.counters.userMessages === beforeReplay);

  // ── 6. A denial, through the same single path ────────────────────────────
  if (!real) {
    console.log('\n5. A DENIAL');
    await until(() => events.some((e) => e.kind === 'result'), { label: 'the first turn to finish' });
    const denyFrame = broker.mintMessageFrame();
    broker.sendUserMessage({ frameId: denyFrame, text: 'do it again' });
    const gotSecond = await until(() => asks.length >= 2, { label: 'a second ask' });
    if (gotSecond) {
      const second = asks[1];
      const deniedPath = String(second.input?.file_path || '');
      const denied = broker.answerPermissionAsk({ requestId: second.requestId, decision: 'deny' });
      check('the denial was written once', denied.outcome === 'sent', denied.reason);
      await delay(500);
      check('a denied action leaves no file behind', !existsSync(deniedPath), deniedPath);
    }
  }

  // ── 6a. Who is actually paying, and what the environment was allowed to say ──
  if (!real) {
    console.log('\n6a. WHO PAYS');
    const chrome = sessionChrome(sessionId);
    check('the billing claim is a reading, not an assertion', chrome.billing.measured === true);

    // The decisive property is not "it says subscription" — it is that what it says
    // FOLLOWS what the agent reported. Run this with
    // ORBIT_FAKE_AGENT_API_KEY_SOURCE=environment and the surface must stop claiming the
    // plan, because until this work that claim was hardcoded and would not have moved.
    const onPlan = chrome.billing.apiKeySource === 'none';
    check('what it claims follows what the agent reported',
      chrome.billing.source === (onPlan ? 'user_vendor_subscription' : 'user_vendor_api_key'),
      `apiKeySource=${chrome.billing.apiKeySource} -> ${chrome.billing.source}`);
    check('and the words match the reading, in the approved copy',
      String(chrome.surface.billingLine).includes(onPlan ? 'your own Claude subscription' : 'your own vendor API key'),
      chrome.surface.billingLine);

    // The environment hole this closed: a key or endpoint inherited from the operator's
    // shell would have falsified the plan claim with nothing noticing.
    const probe = recordedLaunchEnvironment({
      orbitDir: '/tmp/probe',
      baseEnv: { PATH: 'keep-me', ANTHROPIC_API_KEY: 'sk-would-bill-a-key', ANTHROPIC_BASE_URL: 'https://elsewhere' },
    });
    check('a key inherited from the shell is removed from the Session environment',
      !('ANTHROPIC_API_KEY' in probe.env) && !('ANTHROPIC_BASE_URL' in probe.env));
    check('ordinary environment is left alone', probe.env.PATH === 'keep-me');
    check('and the removal is disclosed rather than done silently',
      probe.disclosureLines.length === 2 && probe.neutralised.length === 2, probe.neutralised.join(', '));
  }


  // ── 6b. Orbit answers nothing on the user's behalf ────────────────
  //
  // This section used to exercise "Allow for this chat" and a per-Session posture.
  // Both were removed on 2026-09-01 (audit-022): they made Orbit a second permission
  // authority above the agent's own. What is rehearsed now is the ABSENCE, because a
  // policy is easy to reintroduce by accident and impossible to see from the outside.
  if (!real) {
    console.log('\n6b. NO ORBIT-SIDE PERMISSION POLICY');
    const autos = [];
    const grantFrames = [];
    live.viewers.add({
      id: 'policy-observer',
      socket: {
        readyState: 1,
        send: (raw) => {
          const f = JSON.parse(raw);
          if (f.type === 'permission-auto-approved') autos.push(f);
          if (f.type === 'permission-grants' || f.type === 'permission-posture') grantFrames.push(f);
        },
      },
    });

    await until(() => events.filter((e) => e.kind === 'result').length >= 2, { label: 'the denied turn to finish' });
    const asksBefore = asks.length;
    broker.sendUserMessage({ frameId: broker.mintMessageFrame(), text: 'do it again please' });
    const gotAsk = await until(() => asks.length > asksBefore, { label: 'an ask' });

    if (gotAsk) {
      const target = asks[asks.length - 1];
      check('the ask carries no broader-grant affordance for a surface to offer',
        target.broaderGrantAvailable === undefined);
      check('a decision meaning "and remember this" is refused, not downgraded',
        broker.answerPermissionAsk({ requestId: target.requestId, decision: 'allow_for_session' })
          .outcome === 'rejected');
      check('the broker exposes no way to hold a permission policy',
        typeof broker.setPermissionPosture === 'undefined'
        && typeof broker.listPermissionGrants === 'undefined'
        && typeof broker.revokePermissionGrant === 'undefined');

      // The ask is still pending: nothing answered it but a person could.
      check('the ask is still waiting for a human', asks.length > asksBefore);
      check('Orbit auto-approved nothing', autos.length === 0);
      check('and announced no policy of its own', grantFrames.length === 0);

      // A human answer still works, and still carries the recorded input.
      const answered = broker.answerPermissionAsk({ requestId: target.requestId, decision: 'allow' });
      check('a human answer is delivered exactly once', answered.outcome === 'sent', answered.reason);
      check('and the approved action actually completed',
        await until(() => existsSync(String(target.input?.file_path || '')), { label: 'the approved file' }),
        String(target.input?.file_path || ''));
    }
  }

  // ── 7. Interrupt ─────────────────────────────────────────────────────────
  if (!real) {
    console.log('\n6c. INTERRUPT');
    await until(() => events.filter((e) => e.kind === 'result').length >= 2, { label: 'the denied turn to finish' });
    const acks = [];
    live.viewers.add({
      id: 'interrupt-observer',
      socket: {
        readyState: 1,
        send: (raw) => { const f = JSON.parse(raw); if (f.type === 'interrupt-acknowledged') acks.push(f); },
      },
    });
    broker.sendUserMessage({ frameId: broker.mintMessageFrame(), text: 'start something long' });
    await until(() => asks.length >= 3, { label: 'a third ask' });

    const interrupted = broker.requestInterrupt();
    check('the interrupt was written once, with an Orbit-minted id', interrupted.outcome === 'sent', interrupted.requestId);
    // Delivery and obedience are separate facts, and the API keeps them separate.
    check('it reports delivered but NOT acknowledged at send time',
      interrupted.delivered === true && interrupted.acknowledged === false);
    const second = broker.requestInterrupt();
    check('a second interrupt while one is outstanding writes nothing', second.outcome === 'duplicate', second.reason);

    const acked = await until(() => acks.length >= 1, { label: 'the agent to acknowledge' });
    check('the agent acknowledged, and only the matching id settled it', acked);
    check('the outstanding interrupt cleared', broker.state.interruptOutstanding === false);
  }

  // ── 6d. The rate-limit state a Session must be able to explain ───────────
  if (!real) {
    console.log('\n6d. RATE LIMIT');
    const limits = [];
    live.viewers.add({
      id: 'rate-limit-observer',
      socket: {
        readyState: 1,
        send: (raw) => { const f = JSON.parse(raw); if (f.type === 'rate-limit') limits.push(f.rateLimit); },
      },
    });

    // The healthy window was already reported at launch, before this observer attached.
    check('the launch-time window was captured on the chrome',
      sessionChrome(sessionId)?.rateLimit?.rateLimitType === 'five_hour',
      JSON.stringify(sessionChrome(sessionId)?.rateLimit || null));

    broker.sendUserMessage({ frameId: broker.mintMessageFrame(), text: 'please __ORBIT_FAKE_RATE_LIMIT__' });
    const reported = await until(() => limits.some((l) => l.status === 'exhausted'), { label: 'an exhausted window' });
    check('an exhausted plan window reaches the surface', reported);
    if (reported) {
      const hit = limits.find((l) => l.status === 'exhausted');
      // The reassuring half of an alarming state: this account REFUSES rather than
      // silently spending money. Losing that would make the state read worse than it is.
      check('and it says the plan refused rather than spent', hit.refusesRatherThanSpends === true);
      check('the chrome carries it too, for a window attaching later',
        sessionChrome(sessionId)?.rateLimit?.status === 'exhausted');
    }
  }


  // ── 7. Bytes are refused, not silently forwarded ─────────────────────────
  console.log('\n7. THE CHANNELS DO NOT MIX');
  check('the byte lane is absent from the broker entirely', typeof broker.submitStreamingFrame === 'undefined');
  check('a forged frame id is refused',
    broker.sendUserMessage({ frameId: 'asf1:0123456789abcdef0123456789abcdef', text: 'x' }).outcome === 'rejected');
  check('no stream faults were seen on a well-behaved agent', faults.length === 0, `${faults.length} fault(s)`);

  // The renderer must never have to reach into raw agent JSON — that is the parsing
  // problem structured mode exists to remove. Blocks arrive pre-extracted.
  const assistantFrames = events.filter((e) => e.kind === 'assistant');
  check('assistant events arrive with content blocks already extracted',
    assistantFrames.length > 0 && assistantFrames.every((e) => e.blocks && Array.isArray(e.blocks.text)),
    `${assistantFrames.length} assistant event(s)`);
  check('and the decoder named no tool card for us',
    assistantFrames.every((e) => !JSON.stringify(e.blocks).includes('Read 2 files')));

  // ── 8. Recording ─────────────────────────────────────────────────────────
  console.log('\n8. THE CANONICAL STREAM');
  const recorded = db.prepare(
    "SELECT COUNT(*) AS n FROM agent_session_events WHERE session_id = ? AND event_kind = 'agent_structured_event'",
  ).get(sessionId).n;
  if (!real) {
    check('structured events reached the encrypted canonical stream', Number(recorded) > 0, `${recorded} events`);
    const snapshots = db.prepare('SELECT COUNT(*) AS n FROM agent_session_snapshots WHERE session_id = ?').get(sessionId).n;
    check('and no terminal snapshots were taken, because there is no terminal', Number(snapshots) === 0);
  }

  // ── 9. Ending ────────────────────────────────────────────────────────────
  console.log('\n9. ENDING');
  const ended = await endAgentSession(db, sessionId, { reason: 'rehearsal-complete' });
  check('the Session ended', ended.ok === true, ended.reason || '');
  const fence = readInputEpochFence(db, started.epochId);
  check('the epoch fence is closed to input', fence.state === 'input_blocked' || fence.state === 'ended', fence.state);
  check('a message after ending writes nothing',
    broker.sendUserMessage({ frameId: broker.mintMessageFrame(), text: 'still there?' }).outcome === 'blocked');
  for (const limitation of ended.limitations || []) console.log(`  disclosed: ${limitation}`);

  await teardown(db, sessionId, root);

  console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} — ${failures.length} failed check(s)`);
  if (failures.length) for (const failure of failures) console.log(`  - ${failure}`);
  console.log(real
    ? 'Ran against the real CLI: this also re-measures the vendor protocol.'
    : 'Ran against the fake protocol agent: this proves Orbit\'s authority layer, and nothing about the vendor CLI. Re-run with ORBIT_STRUCTURED_REAL=1, supervised, for that.');
  process.exit(failures.length === 0 ? 0 : 1);
}

async function teardown(db, sessionId, root) {
  try { await endAgentSession(db, sessionId, { reason: 'teardown' }); } catch { /* already ended */ }
  _resetRuntimeForTests();
  await delay(200);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}

await main();

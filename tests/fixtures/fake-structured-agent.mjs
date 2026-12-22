#!/usr/bin/env node
// ============================================================
// Orbit — a fake agent that speaks the structured-stream protocol
// ============================================================
// Stands in for the real CLI so the whole governed structured path — spawn, decode,
// register a permission ask, answer it through the broker, observe the effect — can be
// exercised deterministically, on any machine, without spending a model turn on the
// operator's own subscription.
//
// WHY A FAKE IS THE RIGHT TOOL HERE, and where it stops being one. What this rehearses
// is ORBIT'S authority layer: whether the flags reach the process, whether an ask
// reaches the register, whether an answer built from Orbit's record reaches the agent,
// and whether the epoch fence holds. None of that is a claim about the vendor's CLI,
// so none of it needs the vendor's CLI to be true.
//
// What it CANNOT prove is anything about the real protocol: that the flag set still
// works, that billing still reads as a subscription, that the event shapes have not
// changed. Those are measured against the real CLI by
// scripts/agent-sessions-stream-mode-spike.mjs, and the rehearsal has a supervised
// mode that runs against the real binary for exactly that reason. A fake that everyone
// forgot was a fake would be worse than no fixture at all, so this file says so at the
// top and the rehearsal prints which mode it ran in.
//
// The event shapes below are copied from the real captured stream recorded in
// context/audits/audit-017-agent-sessions-structured-stream-spike.md.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const emit = (event) => { process.stdout.write(`${JSON.stringify(event)}\n`); };

// The fake reports its own argv so the rehearsal can assert that the MEASURED flag set
// actually reached the process, rather than trusting that it was assembled correctly.
emit({
  type: 'system',
  subtype: 'init',
  // The rehearsal flips this to prove Orbit READS the billing posture rather than
  // asserting it: a session on a key must not be described as being on the plan.
  apiKeySource: process.env.ORBIT_FAKE_AGENT_API_KEY_SOURCE || 'none',
  claude_code_version: 'fake-structured-agent',
  model: 'fake',
  permissionMode: 'default',
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  configDir: process.env.CLAUDE_CONFIG_DIR || null,
});
emit({
  type: 'rate_limit_event',
  rate_limit_info: { rateLimitType: 'five_hour', status: 'allowed', overageStatus: 'rejected' },
});

let turn = 0;
let buffer = '';

/** The tool call this fake asks permission for, one per user turn. */
function askFor(index) {
  const target = `${process.env.ORBIT_FAKE_AGENT_TARGET_DIR || process.cwd()}/probe-${index}.txt`;
  return {
    type: 'control_request',
    request_id: `fake-req-${index}`,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      display_name: 'Write',
      description: `probe-${index}.txt`,
      input: { file_path: target, content: `written after approval ${index}\n` },
      permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      tool_use_id: `toolu_fake_${index}`,
    },
  };
}

function handle(message) {
  // A cue the rehearsal uses to make the agent report an EXHAUSTED plan window, which
  // is otherwise unreachable without actually running an account out of quota. The
  // shape is the one audit-017 measured, with `status` flipped off `allowed`.
  if (message?.type === 'user' && /__ORBIT_FAKE_RATE_LIMIT__/.test(JSON.stringify(message))) {
    emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        rateLimitType: 'five_hour',
        status: 'exhausted',
        overageStatus: 'rejected',
        resetsAt: '2026-09-01T12:00:00.000Z',
      },
    });
    emit({ type: 'result', subtype: 'success', is_error: false, num_turns: turn, stop_reason: 'rate_limit' });
    return;
  }

  if (message?.type === 'user') {
    turn += 1;
    // Streaming deltas, so the decoder's stream_event path is exercised too.
    emit({ type: 'stream_event', event: { type: 'message_start' } });
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working' } } });
    emit(askFor(turn));
    return;
  }

  // An interrupt Orbit sent. The fake honours it: acknowledge, then end the turn.
  // This exercises ORBIT's interrupt authority path end to end. It says nothing about
  // whether the real CLI honours the same message — audit-017 never measured that, and
  // message-broker.js labels the protocol side [UNVERIFIED] for exactly this reason.
  if (message?.type === 'control_request' && message?.request?.subtype === 'interrupt') {
    emit({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id },
    });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: turn,
      stop_reason: 'interrupted',
      permission_denials: [],
    });
    return;
  }

  if (message?.type === 'control_response') {
    const response = message?.response?.response;
    // THE POINT OF THE WHOLE EXERCISE: the file is written from the input carried on
    // the control_response, not from anything this process remembered. If Orbit ever
    // sent something other than its own record of the ask, that is what would land on
    // disk, and the rehearsal would see it.
    if (response?.behavior === 'allow') {
      const input = response.updatedInput || {};
      try {
        mkdirSync(dirname(String(input.file_path)), { recursive: true });
        writeFileSync(String(input.file_path), String(input.content ?? ''), 'utf8');
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `wrote ${input.file_path}` }] } });
        emit({ type: 'result', subtype: 'success', is_error: false, num_turns: turn, permission_denials: [] });
      } catch (error) {
        emit({ type: 'result', subtype: 'success', is_error: true, error: String(error?.code || 'write-failed') });
      }
      return;
    }
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'denied, doing nothing' }] } });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: turn,
      permission_denials: [{ tool_name: 'Write', tool_use_id: `toolu_fake_${turn}` }],
    });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch { emit({ type: 'system', subtype: 'status', note: 'unparseable-input' }); }
  }
});
process.stdin.on('end', () => { process.exit(0); });

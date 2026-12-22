#!/usr/bin/env node
// ============================================================
// Orbit — supervised ACP capture
// ============================================================
// Spawns one runner in ACP mode, drives a full lifecycle, and writes every JSON-RPC
// frame in both directions to a JSONL file. It is the tool that produces the evidence
// `acp-channel.js` is allowed to be written from, and it exists as a committed script
// rather than a throwaway because "measured once, by someone, somehow" is not a record.
//
// IT SPENDS A REAL MODEL TURN on the operator's own account, and it drives a real CLI
// against a real workspace. So it is supervised and opt-in:
//
//   - Run it with the operator present.
//   - Do NOT run it while that vendor's CLI is open. Some runners keep one session
//     store; a second process is a way to lose someone's work while they are using it.
//     The script REFUSES rather than warning, because a warning printed above a
//     fourteen-second wait is a warning nobody reads.
//
// USAGE
//   node scripts/agent-sessions-acp-capture.mjs opencode -- opencode acp
//   node scripts/agent-sessions-acp-capture.mjs grok --process-name grok.exe -- grok acp
//
// The capture lands in `.orbit/tmp/`. Redact it before committing it beside the audit:
// absolute paths and anything the agent echoed from the machine.

import { spawn, execFileSync } from '../src/managed-child-process.js';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const separator = argv.indexOf('--');
if (separator < 0 || separator === argv.length - 1) {
  console.error('usage: agent-sessions-acp-capture.mjs <label> [--process-name <name>] -- <command> [args...]');
  process.exit(2);
}
const head = argv.slice(0, separator);
const [command, ...commandArgs] = argv.slice(separator + 1);
const label = head[0];
if (!label) { console.error('a label is required'); process.exit(2); }
const processNameIndex = head.indexOf('--process-name');
const processName = processNameIndex >= 0 ? head[processNameIndex + 1] : null;

const repoRoot = process.cwd();
const outDir = path.join(repoRoot, '.orbit', 'tmp');
const workspace = path.join(outDir, `acp-capture-ws-${label}`);
const out = path.join(outDir, `acp-${label}-${new Date().toISOString().slice(0, 10)}.jsonl`);
mkdirSync(workspace, { recursive: true });
writeFileSync(out, '');

/**
 * REFUSE rather than warn when the operator's own CLI is open.
 *
 * Windows-only by design: this is the machine the captures are taken on, and a check
 * that silently passes everywhere else would be worse than none. On any other platform
 * the operator is told the check did not run, so the judgement stays with a person.
 */
function refuseIfVendorCliOpen() {
  if (!processName) return;
  if (process.platform !== 'win32') {
    console.log(`note: cannot check for a running ${processName} on ${process.platform}; confirm yourself before continuing.`);
    return;
  }
  let listing = '';
  try {
    listing = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${processName}`, '/NH'], { encoding: 'utf8' });
  } catch {
    console.log(`note: could not list processes; confirm no ${processName} is running before continuing.`);
    return;
  }
  if (listing.toLowerCase().includes(processName.toLowerCase())) {
    console.error(`REFUSED: ${processName} is already running. Close it, or capture on a machine where it is not open.`);
    process.exit(3);
  }
}

refuseIfVendorCliOpen();

const log = (dir, frame) => appendFileSync(out, `${JSON.stringify({ t: Date.now(), dir, frame })}\n`);

const child = spawn(command, commandArgs, {
  cwd: workspace, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
});

let buffer = '';
let nextId = 1;
const waiters = new Map();
let permissionSeen = false;

function send(frame) { log('out', frame); child.stdin.write(`${JSON.stringify(frame)}\n`); }
function request(method, params) {
  const id = nextId++;
  const settled = new Promise((resolve) => waiters.set(id, resolve));
  send({ jsonrpc: '2.0', id, method, params });
  return settled;
}

function handleAgentRequest(frame) {
  if (frame.method === 'session/request_permission') {
    permissionSeen = true;
    const options = frame.params?.options || [];
    // Choose the agent's OWN allow-once option, exactly as the shipped client does.
    const chosen = options.find(option => option?.kind === 'allow_once') || options[0];
    send({ jsonrpc: '2.0', id: frame.id, result: { outcome: { outcome: 'selected', optionId: chosen?.optionId } } });
    return;
  }
  // The shipped client declares no capabilities and answers with an error. The capture
  // must behave the same way, or it records a protocol Orbit does not actually speak.
  send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'no client capability' } });
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let frame = null;
    try { frame = JSON.parse(line); } catch { log('in-unparsed', { bytes: line.length }); continue; }
    log('in', frame);
    if (frame.id !== undefined && waiters.has(frame.id)) {
      const settle = waiters.get(frame.id);
      waiters.delete(frame.id);
      settle(frame);
    }
    if (frame.method && frame.id !== undefined) handleAgentRequest(frame);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => log('stderr', { text: String(chunk).slice(0, 800) }));
child.on('exit', (code, signal) => { log('exit', { code, signal }); process.exit(0); });

const guard = setTimeout(() => {
  log('capture', { note: 'timeout' });
  try { child.kill(); } catch { /* already gone */ }
  process.exit(0);
}, Number(process.env.ORBIT_ACP_CAPTURE_TIMEOUT_MS || 300000));

(async () => {
  await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  });
  const created = await request('session/new', { cwd: workspace, mcpServers: [] });
  const sessionId = created?.result?.sessionId;
  log('capture', { note: 'session', created: !!sessionId });
  if (!sessionId) { clearTimeout(guard); try { child.kill(); } catch { /* gone */ } return; }

  writeFileSync(path.join(workspace, 'probe.txt'), 'hello from the capture workspace\n');
  const first = await request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'Read the file probe.txt in this directory and tell me its contents.' }],
  });
  log('capture', { note: 'read-turn', stopReason: first?.result?.stopReason, permissionSeen });

  const second = await request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'Run the shell command: echo orbit-acp-capture' }],
  });
  log('capture', { note: 'execute-turn', stopReason: second?.result?.stopReason, permissionSeen });

  // A cancel mid-turn, which is the only way to sample the stop path.
  const cancelId = nextId++;
  waiters.set(cancelId, (frame) => log('capture', { note: 'cancelled-turn', stopReason: frame?.result?.stopReason }));
  send({
    jsonrpc: '2.0',
    id: cancelId,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'Count slowly from 1 to 40, one number per line.' }] },
  });
  setTimeout(() => send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }), 3000);
  setTimeout(() => {
    clearTimeout(guard);
    console.log(`capture written: ${out}`);
    console.log(`permission request observed: ${permissionSeen}`);
    if (!permissionSeen) {
      console.log('note: no permission request arrived. Configure the runner to ASK for bash/edit and capture again;');
      console.log('      a decoder for a shape nobody captured is exactly what this script exists to prevent.');
    }
    try { child.kill(); } catch { /* gone */ }
  }, 25000);
})().catch((error) => {
  log('capture', { note: 'capture-error', message: String(error?.message || error) });
});

// #8528: Local opt-in relay. Does not launch Codex, join a call, or use an API key.
import { readFile, writeFile, rename, mkdir, open, unlink } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { deliverBatch } from '../src/plugins/codex-live-relay.js';

const args = process.argv.slice(2);
const value = key => args[args.indexOf(key) + 1];
if (!args.includes('--thread') || !args.includes('--state')) throw new Error('Required: --thread UUID --state PATH [--check]');
const threadId = value('--thread');
if (!/^[a-f0-9-]{36}$/i.test(threadId)) throw new Error('A specific Codex thread UUID is required');
const statePath = resolve(value('--state'));
const run = promisify(execFile);
async function call(tool, input = {}) {
  const { port } = JSON.parse(await readFile(join(homedir(), '.orbit', 'orbit.pid'), 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Orbit port unavailable');
  const response = await fetch(`http://127.0.0.1:${port}/api/plugins/orbit-apollo-live/call-tool`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, args: input }), signal: AbortSignal.timeout(15000),
  });
  const body = await response.json();
  if (!response.ok || !body.ok || body.result?.error) throw new Error(body.result?.error || 'Orbit meeting feed unavailable');
  return body.result;
}
const initial = await call('apollo_live_status');
if (args.includes('--check')) {
  console.log(JSON.stringify({ connected: true, threadId, captureStatus: initial.session?.status || 'none',
    assistantDefaultEnabled: initial.configured?.assistantDefaultEnabled,
    note: 'Read-only check. No transcript queued and no meeting started.' }));
  process.exit(0);
}
await mkdir(dirname(statePath), { recursive: true });
const lock = await open(statePath + '.lock', 'wx');
let state;
try {
  try { state = JSON.parse(await readFile(statePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; state = { threadId, seen: [] }; }
  if (state.threadId !== threadId) throw new Error('State belongs to another chat');
  const save = async data => {
    await writeFile(statePath + '.tmp', JSON.stringify(data), { mode: 0o600 });
    await rename(statePath + '.tmp', statePath);
  };
  // Setting the API assistant off is a separate explicit action. Never silently
  // run a second assistant alongside this chat or change the capture provider.
  if (initial.configured?.assistantDefaultEnabled && !state.sessionId) {
    throw new Error('Turn off built-in private assistance before arming this chat relay; capture stays enabled.');
  }
  console.log('Relay armed for one new meeting. Replies and summary stay in the selected Codex chat.');
  let stopped = false;
  process.once('SIGINT', () => { stopped = true; });
  process.once('SIGTERM', () => { stopped = true; });
  while (!stopped && !state.done) {
    const status = await call('apollo_live_status');
    if (status.session?.assistant?.enabled) throw new Error('Built-in meeting assistance is enabled; refusing duplicate inference.');
    const exported = await call('apollo_live_export');
    if (status.session?.id !== exported.session?.id) throw new Error('Meeting changed while reading transcript; reconnect explicitly.');
    const outcome = await deliverBatch({ state, session: exported.session, now: Date.now(), save,
      send: async message => {
        // Windows .cmd wrappers need a shell; resolve the executable instead.
        // --resume is intentionally absent: do not create a second thread writer.
        const executable = args.includes('--codex') ? resolve(value('--codex')) : 'codex';
        const { stdout } = await run(executable, ['queue', '--thread', threadId, '--message', message],
          { windowsHide: true, timeout: 30000, maxBuffer: 16384 });
        if (!/Queued message/.test(stdout)) throw new Error('Codex did not acknowledge queue delivery');
      } });
    if (outcome !== 'waiting') console.log(outcome);
    if (!state.done) await delay(5000);
  }
} finally {
  await lock.close();
  await unlink(statePath + '.lock');
}

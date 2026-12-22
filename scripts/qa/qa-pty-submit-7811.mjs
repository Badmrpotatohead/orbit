// Opt-in real Windows TUI QA. Never connects to Orbit or its queue.
// Run: node scripts/qa/qa-pty-submit-7811.mjs codex|claude|opencode [--baseline]
// Optional: ORBIT_PTY_QA_PAYLOAD_CHARS=900 pads the single-line message to that length;
// ORBIT_PTY_QA_CASES=idle:single limits the matrix; ORBIT_PTY_QA_BASELINE_REF=<commit>
// selects the --baseline src/prompt-amendments.js (default f916eff2a).
import assert from 'node:assert/strict';
import { execFileSync } from '../../src/managed-child-process.js';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pty from 'node-pty';
import xterm from '@xterm/headless';
import * as current from '../../src/prompt-amendments.js';
import { createLiveAgentMessageService } from '../../src/live-agent-messages.js';

assert.equal(process.platform, 'win32', 'Real Windows ConPTY is required');
const runner = process.argv[2];
assert.ok(['codex', 'claude', 'opencode'].includes(runner));
const baseline = process.argv.includes('--baseline');
const repeats = Number(process.env.ORBIT_PTY_QA_REPEATS || 1);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0, 'Repeat count must be a positive integer');
const artifacts = resolve('.orbit/tmp/qa-7811');
mkdirSync(artifacts, { recursive: true });
let delivery = current;
if (baseline) {
  const source = execFileSync('git', ['show', `${process.env.ORBIT_PTY_QA_BASELINE_REF || 'f916eff2a'}:src/prompt-amendments.js`], { encoding: 'utf8', windowsHide: true });
  const modulePath = join(artifacts, 'baseline.mjs');
  writeFileSync(modulePath, source.replace("'./agent-retained-metadata.js'", JSON.stringify(pathToFileURL(resolve('src/agent-retained-metadata.js')).href)));
  delivery = await import(pathToFileURL(modulePath).href);
}
const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const cols = 160, rows = 45;

async function runCase(state, shape, iteration) {
  const name = `${runner}-${baseline ? 'baseline' : 'fixed'}-${state}-${shape}-${iteration}`;
  const root = mkdtempSync(join(tmpdir(), 'orbit-7811-'));
  const env = { ...process.env, TERM: 'xterm-256color' };
  for (const key of Object.keys(env)) if (/^(ORBIT|CODEX|CLAUDE|ELECTRON|FORCE_COLOR|NO_COLOR)/.test(key)) delete env[key];
  let executable, args;
  if (runner === 'codex') {
    const home = join(root, 'codex-home');
    mkdirSync(home);
    const auth = join(homedir(), '.codex/auth.json');
    if (existsSync(auth)) copyFileSync(auth, join(home, 'auth.json'));
    env.CODEX_HOME = home;
    writeFileSync(join(home, 'config.toml'), 'model = "gpt-5.6-luna"\nmodel_reasoning_effort = "low"\n[features]\nplugins = false\n');
    executable = process.env.ORBIT_QA_CODEX_EXE || join(process.env.APPDATA, 'npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
    args = ['--no-alt-screen', '-a', 'never', '-s', 'read-only'];
  } else if (runner === 'claude') {
    executable = process.env.ORBIT_QA_CLAUDE_EXE || join(homedir(), '.local/bin/claude.exe');
    args = ['--model', 'sonnet', '--strict-mcp-config', '--setting-sources', 'project', '--settings', '{"disableAllHooks":true}'];
  } else {
    executable = process.env.ORBIT_QA_OPENCODE_EXE || join(process.env.LOCALAPPDATA, 'Microsoft/WinGet/Links/opencode.exe');
    args = [];
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ mcp: { orbit: { enabled: false }, memtrace: { enabled: false } }, plugin: [], permission: { '*': 'deny' } });
  }
  const terminal = new xterm.Terminal({ cols, rows, allowProposedApi: true, scrollback: 1500 });
  const child = pty.spawn(executable, args, { name: 'xterm-256color', cols, rows, cwd: root, env, useConpty: true });
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const events = [];
  let raw = '', live = true, targetStarted = false, submitAt = null;
  const entry = { sessionId: name, slug: 'fixture', queueRowId: 7811, harness: runner, _executionRoot: root, readPtyScreen: async () => screen(), exitCode: null, _harnessInputState: 'working', _child: { _ptyChild: { write(value) {
    events.push({ ms: elapsed(), direction: 'input', value });
    if (targetStarted && value === '\r') submitAt = elapsed();
    child.write(value);
  } } } };
  const row = { id: 7811, project: 'fixture', status: 'running', content: 'isolated QA' };
  const service = createLiveAgentMessageService({
    sessions: new Map([[name, entry]]), getQueueRow: id => id === row.id ? row : null,
    persistAmendment: async (_id, record, { onRecorded }) => {
      await onRecorded({ block: record.text, content: record.text });
      return { ok: true };
    }, storageRoot: join(root, 'attachments'),
  });
  const screen = () => Array.from({ length: terminal.buffer.active.length }, (_, index) => terminal.buffer.active.getLine(index)?.translateToString(true) || '').join('\n');
  const conversation = () => screen().split('\n').map(line => runner === 'opencode' ? line.slice(0, 110) : line).join('\n');
  terminal.onData(data => child.write(data)); // Terminal protocol replies only, never submit keys.
  child.onData(data => {
    raw += data;
    events.push({ ms: elapsed(), direction: 'output', value: data });
    terminal.write(data);
    current.observePtyPasteEcho(entry, data);
  });
  child.onExit(({ exitCode }) => { live = false; entry.exitCode = exitCode; });
  const waitUntil = async (predicate, label, limit = 45000) => {
    const begin = performance.now();
    while (!predicate()) {
      assert.ok(live, `${label}: runner exited`);
      assert.ok(performance.now() - begin < limit, `${label}: deadline exceeded`);
      await sleep(20);
    }
  };
  const result = { name, runner, state, shape, path: shape === 'single' ? 'Message Agent service' : 'Needs You shared writer', status: 'FAIL' };
  try {
    let trusted = false, sandboxDismissed = false;
    await waitUntil(() => {
      const view = screen();
      if (!trusted && view.includes('Yes, continue')) { trusted = true; child.write('\r'); return false; }
      if (!trusted && view.includes('Yes, I trust this folder')) {
        trusted = true;
        void sleep(300).then(() => { child.write('\x1b[B'); return sleep(100); }).then(() => child.write('\r'));
        return false;
      }
      if (!sandboxDismissed && view.includes('Use non-admin sandbox')) { sandboxDismissed = true; child.write('\x1b'); return false; }
      return runner === 'codex' ? !view.includes('loading') && view.includes('Ask Codex to do anything') && !/Yes, continue|Yes, I trust this folder|Use non-admin sandbox/.test(view) : runner === 'claude' ? view.includes('❯') && view.includes('Claude Code v') && !view.includes('Yes, I trust this folder') : view.includes('tab agents');
    }, 'ready');
    // This is test setup pacing, not part of the production submit algorithm.
    await sleep(Number(process.env.ORBIT_PTY_QA_SETTLE_MS || 300));
    if (state === 'busy') {
      await current.submitPromptToLivePty(entry, 'Do not use tools. Print BUSY_STARTED on its own line, then count from 1 to 500, one number per line.');
      await waitUntil(() => /esc (?:to )?interrupt/i.test(conversation()) || /^\s*[•●]?\s*BUSY_STARTED\s*$/m.test(conversation()), 'active turn');
      const view = conversation();
      assert.ok(!/^\s*500\s*$/m.test(view), 'counting already finished');
      result.busyEvidence = view.split('\n').map(line => line.trim()).filter(line => /BUSY_STARTED|esc to|tab to|interrupt|ctrl.c/.test(line)).slice(-6);
    }
    const marker = `QA_${runner.toUpperCase()}_${state.toUpperCase()}_${shape.toUpperCase()}_${iteration}`;
    const payloadChars = Number(process.env.ORBIT_PTY_QA_PAYLOAD_CHARS || 0);
    const base = shape === 'single' ? `Stop counting. Reply only with ${marker}. Do not use tools.` : `Stop counting.\nReply only with ${marker}.\nDo not use tools.`;
    const text = shape === 'single' && payloadChars > base.length
      ? `${base} ${'Background detail that needs no action. '.repeat(Math.ceil(payloadChars / 40))}`.slice(0, payloadChars).trim()
      : base;
    result.payloadChars = text.length;
    targetStarted = true;
    result.pasteAt = elapsed();
    try {
      if (baseline) {
        result.deliveryOutcome = (await delivery.submitPromptToLivePty(entry, text, { isSessionLive: () => live })).outcome;
      } else if (shape === 'single') {
        const message = await service.enqueueMessage({ queueRowId: row.id, text, actor: 'isolated-qa', clientMessageId: name });
        // Record the delivery verdict, then keep waiting for the real reply: the verdict and the
        // harness behaviour are separate observations (#8475).
        result.messageState = message.state;
        result.deliveryOutcome = message.state === 'acknowledged' ? 'acknowledged' : message.state;
      } else {
        entry._awaitingInput = true;
        result.deliveryOutcome = (await current.submitPromptToLivePty(entry, text, { isSessionLive: () => live && entry._awaitingInput })).outcome;
        entry._awaitingInput = false;
      }
      // A queued Codex message reaches the agent as a file reference; this QA sandbox is read-only, so
      // the agent cannot read it and ends its turn instead of echoing the marker. A completed turn after
      // the reference echo is that path's receipt.
      const carrier = !baseline && runner === 'codex' && /\.orbit\/tmp\/messages\//.test(screen());
      await waitUntil(() => new RegExp(`^\\s*[•●]?\\s*${marker}[.!]?\\s*$`, 'm').test(conversation()) || (carrier && /Worked for/.test(conversation())), 'assistant response');
      result.carrier = carrier;
      result.responseAfterMs = elapsed() - result.pasteAt;
      result.status = 'PASS';
    } catch (error) { result.error = error.message; }
    result.holdMs = submitAt === null ? null : submitAt - result.pasteAt;
    result.submitWrites = events.filter(event => event.direction === 'input' && event.ms >= result.pasteAt && event.value === '\r').length;
    result.responseLine = conversation().split('\n').map(line => line.trim()).find(line => new RegExp(`^[•●]?\\s*${marker}[.!]?$`).test(line)) || null;
    result.composerExcerpt = screen().split('\n').map(line => line.trim()).filter(line => line.includes(marker));
    writeFileSync(join(artifacts, `${name}.screen.txt`), screen());
  } catch (error) { result.error = error.message; }
  finally {
    writeFileSync(join(artifacts, `${name}.screen.txt`), screen());
    writeFileSync(join(artifacts, `${name}.events.json`), JSON.stringify(events, null, 2));
    writeFileSync(join(artifacts, `${name}.raw.txt`), raw);
    service.dispose();
    const exited = new Promise(resolve => { if (!live) resolve(); else child.onExit(resolve); });
    if (live) child.kill();
    await Promise.race([exited, sleep(3000)]);
    terminal.dispose();
    // Remove only this owned throwaway tree; credentials are never artifacts.
    assert.ok(root.startsWith(join(tmpdir(), 'orbit-7811-')));
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch { result.cleanup = 'runner still held a throwaway file'; }
  }
  results.push(result);
  writeFileSync(join(artifacts, `${runner}-${baseline ? 'baseline' : 'fixed'}-results.json`), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(result));
}
for (let iteration = 1; iteration <= repeats; iteration++) {
  for (const state of ['idle', 'busy']) for (const shape of ['single', 'multi']) {
    if (process.env.ORBIT_PTY_QA_CASES && !process.env.ORBIT_PTY_QA_CASES.split(',').includes(`${state}:${shape}`)) continue;
    await runCase(state, shape, iteration);
  }
}
process.exit(results.every(result => baseline || result.status === 'PASS') ? 0 : 1);

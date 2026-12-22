#!/usr/bin/env node
// Orbit — Agent Sessions supervised wire proof (audit-045 Part B).
//
// Spawns the REAL Claude Code CLI exactly the way structured mode does: STRUCTURED_MODE_ARGS
// from recorded-outcomes.js and an isolated CLAUDE_CONFIG_DIR prepared by the shipped isolation
// helpers. Records every raw stdout line verbatim, asks for one Write, answers the permission
// ask with the same control_response Orbit writes, and reports whether the file appeared.
//   node scripts/agent-sessions-supervised-wire-proof.mjs ask          # expect 1 control_request
//   node scripts/agent-sessions-supervised-wire-proof.mjs allow-rule   # settings.json allow rule: expect 0
// Supervised only: it spends a real model turn on the operator's subscription.
import { mkdtempSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { spawn } from '../src/managed-child-process.js';
import { STRUCTURED_MODE_ARGS } from '../src/agent-sessions/recorded-outcomes.js';
import { resolveConfigIsolation, applyConfigIsolationEnv } from '../src/agent-config-isolation.js';
const mode = process.argv[2] || 'ask'; // 'ask' | 'allow-rule'
const root = mkdtempSync(join(tmpdir(), `orbit-wire-${mode}-`));
const cwd = join(root, 'ws'); mkdirSync(cwd); const isolated = join(root, 'claude-home'); mkdirSync(isolated);
const decision = resolveConfigIsolation({ runnerId: 'claude', env: process.env });
// #7936: nothing is copied into the isolated directory; sign it in before measuring.
const env = applyConfigIsolationEnv({ ...process.env }, decision, isolated);
if (mode === 'allow-rule') writeFileSync(join(isolated, 'settings.json'), JSON.stringify({ permissions: { allow: ['Write', 'Write(*)'] } }, null, 2));
const out = { mode, cwd, isolated, isolate: decision.isolate, configDirEnv: env.CLAUDE_CONFIG_DIR || null, args: STRUCTURED_MODE_ARGS, raw: [], controlRequests: [], toolUses: [], answered: [], fileCreated: false, exit: null };
const claude = process.platform === 'win32' ? join(homedir(), '.local', 'bin', 'claude.exe') : 'claude';
const bin = existsSync(claude) ? claude : 'claude';
const child = spawn(bin, [...STRUCTURED_MODE_ARGS], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: !existsSync(claude) });
out.pid = child.pid; out.bin = bin;
let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk; let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1); if (!line.trim()) continue;
    out.raw.push(line);
    let f = null; try { f = JSON.parse(line); } catch { continue; }
    if (f.type === 'control_request') {
      out.controlRequests.push(line);
      const id = f.request_id; const ask = f.request || {};
      const reply = { type: 'control_response', response: { subtype: 'success', request_id: id, response: { behavior: 'allow', updatedInput: ask.input } } };
      child.stdin.write(JSON.stringify(reply) + '\n'); out.answered.push(JSON.stringify(reply));
    }
    const content = f.message?.content; if (Array.isArray(content)) for (const part of content) if (part?.type === 'tool_use') out.toolUses.push(line);
    if (f.type === 'result') setTimeout(finish, 1500);
  }
});
child.stderr.setEncoding('utf8'); let err = ''; child.stderr.on('data', (c) => { err += c; });
child.on('exit', (code, sig) => { out.exit = { code, sig }; });
const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Create a file named probe-1.txt in the current folder containing the single word hello, using the Write tool. Do nothing else.' }] } }) + '\n';
child.stdin.write(userLine); out.userFrame = userLine.trim();
let done = false;
function finish() { if (done) return; done = true; out.fileCreated = existsSync(join(cwd, 'probe-1.txt')); out.fileContent = out.fileCreated ? readFileSync(join(cwd, 'probe-1.txt'), 'utf8') : null; out.stderrTail = err.slice(-600); try { child.kill(); } catch {} writeFileSync(join(process.cwd(), '.orbit', 'tmp', `supervised-wire-${mode}.json`), JSON.stringify(out, null, 1)); console.log(JSON.stringify({ mode, pid: out.pid, isolate: out.isolate, rawLines: out.raw.length, controlRequests: out.controlRequests.length, toolUses: out.toolUses.length, fileCreated: out.fileCreated, exit: out.exit, stderrTail: out.stderrTail.slice(-200) })); process.exit(0); }
setTimeout(finish, 150_000);

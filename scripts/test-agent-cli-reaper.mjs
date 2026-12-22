import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
const queue = readFileSync(join(root, 'src', 'queue.js'), 'utf8');

assert.match(queue, /CREATE TABLE IF NOT EXISTS agent_cli_processes/, 'agent CLI PID ownership table is missing');
assert.match(queue, /UNIQUE\(session_id, pid\)/, 'agent CLI PID ownership table must persist one row per session PID');
assert.match(server, /function _registerAgentCliProcess/, 'agent CLI spawn registration helper is missing');
assert.match(server, /_registerAgentCliProcess\(\{[\s\S]*queueId: row\.id[\s\S]*runner[\s\S]*command:/, 'queue runner does not persist spawned agent PID ownership');
assert.match(server, /function _markAgentCliProcessExited/, 'agent CLI natural-exit persistence helper is missing');
assert.match(server, /_markAgentCliProcessExited\(\{ sessionId, pid: _exitedAgentPid/, 'PTY/headless exit path does not mark persisted PID rows exited');
assert.match(server, /AGENT_CLI_TERM_GRACE_MS = 5000/, 'two-stage termination grace is missing or not 5 seconds');
assert.match(server, /process\.kill\(pid, 'SIGTERM'\)[\s\S]*setTimeout\(resolveTimer, AGENT_CLI_TERM_GRACE_MS\)[\s\S]*_forceKillPidTree/, 'agent CLI termination is not SIGTERM then force-kill');
assert.match(server, /function _agentProcessMatchesExpected/, 'executable/path validation helper is missing');
assert.match(server, /skipped to avoid PID reuse/, 'PID reuse safety log is missing');
assert.match(server, /FROM agent_cli_processes[\s\S]*terminal-owner-[\s\S]*_terminateExpectedAgentCliProcess/, 'zombie sweep does not reap terminal-owner persisted PIDs');
assert.match(server, /Owner-less Orbit-fingerprinted model CLIs[\s\S]*OWNERLESS_AGENT_CLI_MIN_AGE_MS[\s\S]*ownerless-model-cli/, 'zombie sweep does not reap older owner-less model CLIs');
assert.match(server, /spawnGeminiHeadless[\s\S]*detached: false/, 'Gemini headless spawn must explicitly use detached:false');
assert.match(server, /spawnCodexHeadless[\s\S]*detached: false/, 'Codex headless spawn must explicitly use detached:false');
assert.match(server, /spawnAntigravityHeadless[\s\S]*detached: false/, 'Antigravity headless spawn must explicitly use detached:false');
assert.match(server, /spawnClaudeHeadless[\s\S]*detached: false/, 'Claude headless spawn must explicitly use detached:false');

console.log('agent CLI reaper checks passed');

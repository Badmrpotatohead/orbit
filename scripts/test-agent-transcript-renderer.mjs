import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/agent-transcript.js', import.meta.url), 'utf8');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'agent-transcript.js' });

const T = sandbox.window.AgentTranscript;
assert.ok(T, 'AgentTranscript global should be registered');

const attacks = [
  '<img src=x onerror=alert(1)>',
  '<script>alert(1)</script>',
  '`"><svg/onload=alert(1)>',
];

for (const attack of attacks) {
  const evt = T.makeEvent({ agent: 'codex', type: 'message', text: attack });
  const html = T.renderAgentEventHtml(evt);
  assert.ok(!html.includes('<script>'), 'script tag must not render as HTML');
  assert.ok(!html.includes('<img'), 'img tag must not render as HTML');
  assert.ok(!html.includes('<svg'), 'svg tag must not render as HTML');
  assert.ok(html.includes('&lt;') || html.includes('&quot;'), 'dangerous markup should be escaped');
}

const ansi = '\x1b[31mFAIL\x1b[0m\r\n\x1b]0;title\x07ok\x00';
const ansiHtml = T.renderAgentEventHtml(T.makeEvent({ agent: 'gemini', type: 'diagnostic', text: ansi }));
assert.ok(!ansiHtml.includes('\x1b'), 'ANSI escape byte must not reach pretty HTML');
assert.ok(!ansiHtml.includes('\x00'), 'control byte must not reach pretty HTML');
assert.ok(ansiHtml.includes('FAIL'), 'text content should remain after stripping ANSI');

const start = T.makeEvent({ id: 'cmd-1', agent: 'codex', type: 'command', status: 'Running', command: 'npm test' });
const done = T.makeEvent({ id: 'cmd-1', agent: 'codex', type: 'command', status: 'Succeeded', command: 'npm test', output: 'ok' });
const merged = T.mergeAgentRenderEvents([start], done);
assert.equal(merged.length, 1, 'command start/completion should merge by id');
assert.equal(merged[0].status, 'Succeeded');
assert.equal(merged[0].output, 'ok');

const fallbackStart = T.makeEvent({ agent: 'gemini', type: 'tool', status: 'Running', name: 'read_file' });
const fallbackDone = T.makeEvent({ agent: 'gemini', type: 'tool', status: 'Succeeded', name: 'read_file', output: 'result' });
const fallbackMerged = T.mergeAgentRenderEvents([fallbackStart], fallbackDone);
assert.equal(fallbackMerged.length, 1, 'tool start/completion should merge by fallback key');

const codexStarted = T.codexToAgentEvent({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } });
const codexCompleted = T.codexToAgentEvent({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } });
const codexCommandMerged = T.mergeAgentRenderEvents([codexStarted], codexCompleted);
assert.equal(codexCommandMerged.length, 1, 'Codex command completion should merge into the active command when ids are missing');
assert.equal(codexCommandMerged[0].status, 'Succeeded');
assert.equal(codexCommandMerged[0].command, 'npm test');

const warningA = T.codexToAgentEvent({ type: 'codex-diagnostic', reason: 'malformed_event', bufferSize: 1234, message: 'A Codex event could not be parsed even after PTY repair (length 1234). Discarded to prevent display corruption.' });
const warningB = T.codexToAgentEvent({ type: 'codex-diagnostic', reason: 'malformed_event', bufferSize: 4321, message: 'A Codex event could not be parsed even after PTY repair (length 4321). Discarded to prevent display corruption.' });
const warningMerged = T.mergeAgentRenderEvents([warningA], warningB);
assert.equal(warningMerged.length, 1, 'repeated Codex malformed fragments should merge into one warning');
assert.equal(warningMerged[0].count, 2);
assert.match(warningMerged[0].title, /2 fragments/);
assert.match(warningMerged[0].text, /malformed Codex stream fragment was skipped/);
assert.doesNotMatch(warningMerged[0].text, /length 1234|PTY repair/);
assert.match(warningMerged[0].details, /Fragment length: 1234/);
const warningHtml = T.renderAgentEventHtml(warningMerged[0]);
assert.ok(!warningHtml.includes('<details class="agent-transcript-event agent-transcript-block agent-tone-warning" open'), 'aggregated warning should be collapsed by default');

const fatalDiag = T.codexToAgentEvent({ type: 'codex-diagnostic', level: 'error', reason: 'parser_failure', message: 'Parser exploded', fallbackRendered: true });
assert.equal(fatalDiag.type, 'error', 'fatal Codex parser failures should render as errors');

const rawStdout = T.makeEvent({ agent: 'gemini', type: 'stdout', text: 'raw transport' });
assert.equal(rawStdout.type, 'diagnostic', 'stdout is not a semantic AgentRenderEvent type');

const patchFailure = T.makeEvent({ agent: 'codex', type: 'patch-failure', text: 'patch failed', details: 'raw patch output' });
assert.match(T.renderAgentEventHtml(patchFailure), /Patch failure/);

const cleanupLine = 'SUCCESS: The process with PID 1234 (child process of PID 99) has been terminated.';
const cleanupInfo = T.classifyInternalDiagnosticLine(cleanupLine);
assert.equal(cleanupInfo.category, 'process-cleanup');
assert.equal(cleanupInfo.important, false);

const transportInfo = T.classifyInternalDiagnosticLine('rmcp::transport::async_rw serde decode error while reading stream');
assert.equal(transportInfo.category, 'transport-serde');
assert.equal(transportInfo.important, true);

const visibleError = T.classifyInternalDiagnosticLine('ERROR: command failed with exit code 1');
assert.equal(visibleError, null, 'actual command failures should not be hidden as internal diagnostics');

const host = { innerHTML: '' };
const entry = {
  _agentRenderEvents: [
    T.makeEvent({ id: 'tool-1', agent: 'codex', type: 'tool', status: 'Running', name: 'shell_command' }),
    T.makeEvent({ id: 'cmd-1', agent: 'codex', type: 'command', status: 'Succeeded', command: 'git status', output: 'ok' }),
  ],
  _prettyContainer: { querySelector: () => host },
};
T.finalizeOpenEvents(entry, { failed: false });
assert.equal(entry._agentRenderEvents[0].status, 'Succeeded', 'running tool cards should be resolved when the session ends');
assert.doesNotMatch(host.innerHTML, />Running</, 'finalized transcript should not leave the tool card Running');

const longOutput = Array.from({ length: 31 }, (_, i) => `line ${i}`).join('\n');
const longHtml = T.renderAgentEventHtml(T.makeEvent({ agent: 'codex', type: 'command', command: 'long', output: longOutput }));
assert.match(longHtml, /Output was too large/);
assert.match(longHtml, /Show full output/);

const diffHtml = T.renderAgentEventHtml(T.makeEvent({ agent: 'codex', type: 'patch', text: '+added\n-removed\n context' }));
assert.match(diffHtml, /agent-transcript-diff-line add/);
assert.match(diffHtml, /agent-transcript-diff-line del/);

const geminiTool = T.geminiToAgentEvent({ type: 'tool_use', tool_id: 'read_file_1', tool_name: 'read_file', input: { path: '<x>' } });
assert.equal(geminiTool.agent, 'gemini');
assert.equal(geminiTool.type, 'tool');
assert.equal(geminiTool.status, 'Running');

const codexUnknown = T.codexToAgentEvent({ type: 'new.future.event', payload: '<raw>' });
assert.equal(codexUnknown.type, 'meta');
assert.match(codexUnknown.text, /Unrecognized Codex event/);

const claudeText = T.claudeToAgentEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } });
assert.equal(claudeText.type, 'message');
assert.equal(claudeText.text, 'hello');

console.log('agent transcript renderer tests passed');

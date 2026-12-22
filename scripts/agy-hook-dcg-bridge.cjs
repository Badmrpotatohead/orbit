#!/usr/bin/env node
'use strict';

// #5420 — Antigravity documents run_command as its shell-execution tool, with
// CommandLine as the command argument. This hook deliberately gates no other tool.
const SHELL_EXEC_TOOL = 'run_command';

function redactCommandForLog(command) {
  return String(command)
    .replace(/\b(?:[A-Za-z_][A-Za-z0-9_]*)(?:TOKEN|SECRET|PASSWORD|PASS|KEY|CREDENTIAL|AUTH)\s*=\s*([^\s;&|]+)/gi, (match) => match.replace(/=.*/, '=REDACTED'))
    .replace(/\b(Bearer\s+)[^\s;&|]+/gi, '$1REDACTED');
}

function logDecision(command, response) {
  const reason = response.reason ? ` reason=${redactCommandForLog(response.reason)}` : '';
  process.stderr.write(`[agy-dcg-hook] command=${redactCommandForLog(command)} decision=${response.decision}${reason}\n`);
}

function emit(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

async function readPayload() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
}

function evaluatePayload(payload, evaluateDestructiveCommand) {
  const command = payload?.toolCall?.args?.CommandLine;
  if (payload?.toolCall?.name !== SHELL_EXEC_TOOL || typeof command !== 'string' || !command.trim()) {
    return { response: { decision: 'allow' }, command: null };
  }
  try {
    const verdict = evaluateDestructiveCommand({
      command,
      runner: 'antigravity',
      sessionId: payload?.conversationId || null,
    });
    const response = verdict.allowed
      ? { decision: 'allow' }
      : { decision: 'deny', reason: verdict.error || 'Destructive-command guard denied this command.' };
    return { response, command };
  } catch (error) {
    const response = { decision: 'deny', reason: `Destructive-command hook failed closed: ${error?.message || error}` };
    return { response, command };
  }
}

async function main() {
  let payload;
  try {
    payload = await readPayload();
  } catch (error) {
    const response = { decision: 'deny', reason: `Destructive-command hook received invalid input: ${error?.message || error}` };
    logDecision('', response);
    emit(response);
    return;
  }

  const command = payload?.toolCall?.args?.CommandLine;
  if (payload?.toolCall?.name !== SHELL_EXEC_TOOL || typeof command !== 'string' || !command.trim()) {
    emit({ decision: 'allow' });
    return;
  }
  try {
    const { evaluateDestructiveCommand } = await import('../src/destructive-command-guard.js');
    const result = evaluatePayload(payload, evaluateDestructiveCommand);
    if (result.command !== null) logDecision(result.command, result.response);
    emit(result.response);
  } catch (error) {
    const response = { decision: 'deny', reason: `Destructive-command hook failed closed: ${error?.message || error}` };
    logDecision(typeof command === 'string' ? command : '', response);
    emit(response);
  }
}

if (require.main === module) main();

module.exports = { evaluatePayload, redactCommandForLog };

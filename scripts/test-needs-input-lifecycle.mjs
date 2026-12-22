import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  finalNonEmptyLine,
  findStandaloneNeedsInputSentinel,
  isDirectQuestionLine,
  isIgnoredNeedsInputQuestion,
} from '../src/needs-input.js';

const root = resolve(import.meta.dirname, '..');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');
const queueRouteSrc = readFileSync(resolve(root, 'src/routes/queue.js'), 'utf8');
const mcpSrc = readFileSync(resolve(root, 'src/mcp-server.js'), 'utf8');
const pipelineSrc = readFileSync(resolve(root, 'src/modules/pipeline.js'), 'utf8');

function detectedQuestion(text) {
  const found = findStandaloneNeedsInputSentinel(text);
  if (!found) return null;
  if (isIgnoredNeedsInputQuestion(found.question)) return null;
  return found.question;
}

assert.equal(
  detectedQuestion('{"orbit":"needs_input","question":"your question here"}'),
  null,
  'documentation placeholder sentinel must not fire',
);
assert.equal(
  detectedQuestion('{"orbit":"needs_input","question":"Your question here?"}'),
  null,
  'capitalized/punctuated placeholder sentinel must not fire',
);
assert.equal(
  detectedQuestion('{"orbit":"needs_input","question":"Which port should I use?"}'),
  'Which port should I use?',
  'real sentinel must fire',
);
assert.equal(
  detectedQuestion('{"orbit":"needs_input","question":"Which port should I use?"}\ntrailing log line'),
  'Which port should I use?',
  'real sentinel followed by trailing non-empty output must still fire',
);
assert.equal(
  detectedQuestion('CLAUDE.md: {"orbit":"needs_input","question":"Which port should I use?"}'),
  null,
  'embedded read/edit-context sentinel must not fire',
);

function heuristicWouldFlip({ madeCommit, sentinelDetected, status, text }) {
  return status === 'completed'
    && !madeCommit
    && !sentinelDetected
    && isDirectQuestionLine(finalNonEmptyLine(text));
}

assert.equal(
  heuristicWouldFlip({ madeCommit: true, sentinelDetected: false, status: 'completed', text: 'Implemented and committed.\nShould I continue?' }),
  false,
  'question-looking output with a commit must stay completed',
);
assert.equal(
  heuristicWouldFlip({ madeCommit: false, sentinelDetected: false, status: 'completed', text: 'I need one choice before continuing.\nWhich port should I use?' }),
  true,
  'no-commit direct final question remains a needs_input safety net',
);

assert.match(serverSrc, /question-pattern observed; heuristic gated/i, 'server logs gated heuristic observations');
assert.match(serverSrc, /!_madeCommit && !_sentinelDetected && isDirectQuestionLine/i, 'server hard-gates question heuristic by no commit, no sentinel, and final direct question');
assert.match(queueRouteSrc, /entry\.status === 'needs_input' \|\| entry\.status === 'awaiting_input'[\s\S]*activeCodeProcesses\.delete\(sessionId\)[\s\S]*releaseLock\(sessionId\)[\s\S]*markCancelledByUser/i, 'HTTP cancel tears down needs_input/awaiting_input sessions before marking cancelled');
assert.match(mcpSrc, /entry\.status !== 'pending'[\s\S]*entry\.status !== 'awaiting_input'[\s\S]*entry\.status !== 'needs_input'/i, 'orbit_cancel_prompt accepts needs_input and awaiting_input rows');
assert.match(mcpSrc, /activeCodeProcesses\.delete\(sessionId\)[\s\S]*releaseLock\(sessionId\)[\s\S]*markCancelledByUser/i, 'orbit_cancel_prompt tears down needs_input/awaiting_input sessions before marking cancelled');
assert.match(pipelineSrc, /Dismiss this request\? The agent won't continue\./, 'UI dismiss shows required confirmation copy');
assert.match(pipelineSrc, /rpPipelineDismissNeedsInput[\s\S]*\/queue\/\$\{encodeURIComponent\(project\)\}\/\$\{queueRowId\}\/cancel/, 'UI dismiss routes through cancel path');
assert.match(serverSrc, /hasLiveSession[\s\S]*hasLiveLock[\s\S]*if \(!hasLiveSession && !hasLiveLock\)/, 'zombie sweep still skips needs_input rows with live session or PID lock');
assert.match(serverSrc, /queueMarkAwaitingInput[\s\S]*type:\s*'needs-input'[\s\S]*sessionId/, 'interactive sentinel marks awaiting_input and includes sessionId in the notification');
assert.doesNotMatch(queueRouteSrc, /Answered — continued as|Continuation — prompt #/i, 'respond endpoint no longer creates continuation rows for needs_input responses');
assert.match(queueRouteSrc, /entry\.status === 'awaiting_input'[\s\S]*Open its CLI tab and type your answer there/i, 'respond endpoint points live awaiting_input rows back to the CLI');

console.log('needs_input lifecycle checks passed');

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildSystemPrompt } from '../src/apollo/system-prompt.js';
import {
  APOLLO_MODEL_FACING_READ_TOOL_NAMES,
  APOLLO_MODEL_FACING_TOOL_NAMES,
  APOLLO_MODEL_FACING_WRITE_TOOL_NAMES,
  buildApolloModelToolDefinitions,
  isApolloGatedWriteTool,
  isApolloReadOnlyTool,
} from '../src/apollo/apollo-tool-schema.js';
import { APOLLO_GATE_DECISIONS, classifyApolloAction } from '../src/apollo/action-gate.js';
import { formatToolsForProvider, ORBIT_TOOL_DEFS } from '../src/tools.js';
import { ALLOWED_APOLLO_TOOLS, APOLLO_GATED_WRITE_TOOLS } from '../src/config/tools.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const chatSrc = readFileSync(resolve(root, 'src/chat.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(root, 'src/dashboard.html'), 'utf8');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');

test('Apollo model-facing tool schema is the curated read set plus the gated write set', () => {
  const tools = formatToolsForProvider('google', { allowedToolNames: APOLLO_MODEL_FACING_TOOL_NAMES });
  const names = tools[0].functionDeclarations.map(t => t.name).sort();

  assert.deepEqual(names, [...APOLLO_MODEL_FACING_TOOL_NAMES].sort());
  assert.deepEqual(
    [...ALLOWED_APOLLO_TOOLS, ...APOLLO_GATED_WRITE_TOOLS].sort(),
    [...APOLLO_MODEL_FACING_TOOL_NAMES].sort(),
  );
  assert.ok(names.includes('orbit_get_context_file'));
  assert.ok(names.includes('orbit_read_file'));
  assert.ok(!names.includes('get_project_status'));
  assert.ok(!names.includes('queue_prompt'));

  // #7123 curated the read half by rule rather than by count; #7648 added the
  // write half under the same discipline. Assert both rules, not a number.
  assert.deepEqual(
    APOLLO_MODEL_FACING_READ_TOOL_NAMES.slice().sort(),
    [...ALLOWED_APOLLO_TOOLS].filter((name) => isApolloReadOnlyTool(name)).sort(),
  );
  assert.deepEqual(
    APOLLO_MODEL_FACING_WRITE_TOOL_NAMES.slice().sort(),
    [...APOLLO_GATED_WRITE_TOOLS].filter((name) => isApolloGatedWriteTool(name)).sort(),
  );

  // #7648 - exposure is not permission. Every writer on the surface must be one
  // the action gate stages; the only exceptions are the two tools that ask for
  // this exact call themselves.
  const selfGated = new Set(['orbit_exec_shell', 'orbit_image_generate']);
  for (const name of names) {
    const decision = classifyApolloAction(name, {});
    if (decision.tier === 'read' || selfGated.has(name)) continue;
    assert.equal(decision.decision, APOLLO_GATE_DECISIONS.GATE, `${name} must be gated, not runnable`);
  }

  // Secret VALUES stay out at every tier - no Approve button can make them safe.
  assert.ok(!names.includes('orbit_vault_get'));
  assert.ok(!names.includes('orbit_vault_search'));
  assert.equal(classifyApolloAction('orbit_vault_get', {}).decision, APOLLO_GATE_DECISIONS.REJECT);
  assert.equal(classifyApolloAction('orbit_vault_search', {}).decision, APOLLO_GATE_DECISIONS.REJECT);
});

test('default Gemini tool formatting uses the same canonical Apollo surface', () => {
  const explicit = formatToolsForProvider('google', { allowedToolNames: APOLLO_MODEL_FACING_TOOL_NAMES })[0].functionDeclarations.map(t => t.name).sort();
  const defaulted = formatToolsForProvider('google')[0].functionDeclarations.map(t => t.name).sort();
  const neutral = buildApolloModelToolDefinitions(ORBIT_TOOL_DEFS).map(t => t.name).sort();

  assert.deepEqual(defaulted, explicit);
  assert.deepEqual(neutral, explicit);
});

test('non-Apollo systemOverride remains toolless', () => {
  assert.match(
    chatSrc,
    /const tools\s*=\s*apolloGuidedQuestionRail[\s\S]*?: systemOverride && _apollo !== true\s*\?\s*\[\]/,
    'systemOverride must keep tools disabled unless the request is strictly Apollo',
  );
  assert.match(chatSrc, /_apollo === true && systemOverride/);
  assert.match(chatSrc, /APOLLO_MODEL_FACING_TOOL_NAMES/);
});


test('Apollo dashboard no longer loads ignored model tool definitions', () => {
  assert.doesNotMatch(dashboardSrc, /_apolloToolDefs/);
  assert.doesNotMatch(dashboardSrc, /res\.tools \|\| \[\]/);
});

test('every canonical Apollo model-facing tool has a definition and dispatch path', () => {
  const definitionNames = new Set(ORBIT_TOOL_DEFS.map(t => t.name));
  for (const name of APOLLO_MODEL_FACING_TOOL_NAMES) {
    assert.ok(definitionNames.has(name), `${name} must have an ORBIT_TOOL_DEFS definition`);
  }
  assert.doesNotMatch(serverSrc, /orbit_chat_history', 'orbit_web_fetch/);
  // #7648 - the dispatcher classifies every call instead of testing one allowlist.
  assert.match(serverSrc, /const gateDecision = classifyApolloAction\(resolvedCall\.name, resolvedCall\.args/);
  assert.match(serverSrc, /gateDecision\.decision === APOLLO_GATE_DECISIONS\.GATE/);
});




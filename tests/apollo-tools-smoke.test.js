import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  APOLLO_MODEL_FACING_TOOL_NAMES,
  APOLLO_READ_ONLY_RUNTIME_GUARDED_TOOLS,
  buildApolloExternalMcpToolDefinitions,
  buildApolloModelToolDefinitions,
  buildApolloToolDiagnostics,
  getApolloModelToolContracts,
  isApolloGatedWriteTool,
  isApolloReadOnlyTool,
  APOLLO_MUTATING_TOOL_NAME_PATTERN,
} from '../src/apollo/apollo-tool-schema.js';
import { APOLLO_GATE_DECISIONS, classifyApolloAction } from '../src/apollo/action-gate.js';
import {
  APOLLO_IMAGE_GENERATE_TOOL,
  APOLLO_IMAGE_TOOL_ALIASES,
  apolloImageErrorEnvelope,
  apolloImageSuccessEnvelope,
  normalizeApolloImageToolName,
} from '../src/apollo/image-tool.js';
import {
  describeMcpBindingClassification,
  legacyMcpNameToCanonical,
  normalizeApolloMcpToolName,
} from '../src/apollo/bindings/mcp-namespace.js';
import { callMCPTool, processMCPContentBlocks } from '../src/apollo/bindings/mcp-adapter.js';
import {
  normalizeAnthropicToolCalls,
  normalizeApolloToolCalls,
  normalizeGeminiToolCalls,
  normalizeOpenAiToolCalls,
  normalizeXmlToolCalls,
} from '../src/apollo/tool-call-normalizer.js';
import {
  currentGuidedAnswerStep,
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
} from '../src/apollo/onboarding-state.js';
import {
  ONBOARDING_WORKFLOW_TOOL_DEFS,
  ONBOARDING_WORKFLOW_TOOL_NAMES,
  expectedOnboardingQuestionId,
  validateOnboardingQuestionId,
} from '../src/apollo/onboarding-workflow-tools.js';
import { classifyPlan } from '../src/apollo/approval-modes.js';
import { classifyToolFailure, isToolConfirmationGate, normalizeAssistantTextToolCalls } from '../src/chat.js';
import { ALLOWED_APOLLO_TOOLS } from '../src/config/tools.js';
import { formatToolsForProvider, ORBIT_TOOL_DEFS } from '../src/tools.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');
const chatSrc = readFileSync(resolve(root, 'src/chat.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(root, 'src/dashboard.html'), 'utf8');

function diag({ tool = 'unknown', source = 'unknown', dispatcher = 'api/apollo/tool-call', failure = 'assertion', expected, actual }) {
  return [
    `tool=${tool}`,
    `schema=${source}`,
    `dispatcher=${dispatcher}`,
    `failure=${failure}`,
    `expected=${expected}`,
    `actual=${actual}`,
  ].join(' ');
}

const safeRepresentativeArgs = Object.freeze({
  orbit_status: {},
  orbit_status_markdown: {},
  orbit_list_projects: {},
  orbit_get_context: { project: 'orbit' },
  orbit_get_context_file: { project: 'orbit', name: 'orbit-workflow' },
  orbit_list_context: { project: 'orbit' },
  orbit_get_completions: { project: 'orbit', count: 1 },
  orbit_get_completion_full: { project: 'orbit', number: '1' },
  orbit_read_file: { project: 'orbit', path: 'package.json', startLine: 1, endLine: 20 },
  orbit_grep_file: { project: 'orbit', path: 'package.json', pattern: '"name"' },
  orbit_list_files: { project: 'orbit', directory: '.', maxFiles: 20 },
  orbit_web_fetch: { url: 'http://localhost:4853/api/apollo/tool-schema' },
  orbit_exec_shell: { project: 'orbit', command: 'git status --short' },
  orbit_stash_resolve: { project: 'orbit', action: 'show', stash_id: 'stash@{0}' },
  orbit_image_generate: { prompt: 'fixture image', project: 'orbit', size: 64 },
  // Core tools promoted by 887dd3a0. Presence-checked here, not executed — keep the
  // writer/delegator args inert if this table ever starts driving real calls.
  orbit_find_tool: { query: 'vercel deploy' },
  orbit_queue_list: { project: 'orbit' },
  orbit_git_status: { project: 'orbit' },
  orbit_git_log: { project: 'orbit', count: 1 },
  orbit_git_diff: { project: 'orbit' },
  orbit_vault_list: {},
  orbit_queue_prompt: { project: 'orbit', content: 'fixture prompt' },
  orbit_create_project: { slug: 'smoke-fixture-probe', name: 'Smoke Fixture Probe' },
  orbit_call_tool: { name: 'orbit_status', args: {} },
});


test('dispatcher smoke contract fails closed and keeps destructive tools behind confirmation', () => {
  for (const name of APOLLO_MODEL_FACING_TOOL_NAMES) {
    assert.doesNotMatch(name, /not available to Apollo/i, diag({ tool: name, source: 'canonical names', failure: 'advertised_unavailable', expected: 'callable name', actual: name }));
  }

  // #7648 - unknown names are refused by the gate classifier before staging, and
  // every write on the surface is staged rather than run.
  assert.match(serverSrc, /Rejected tool call: \$\{resolvedCall\.name \|\| name\} \(\$\{gateDecision\.reason\}\)/, diag({ tool: 'unknown', source: 'server dispatcher', failure: 'unknown_not_closed', expected: 'reject log', actual: 'missing' }));
  assert.match(serverSrc, /is not available to Apollo/, diag({ tool: 'unknown', source: 'server dispatcher', failure: 'unknown_error_shape', expected: 'typed unavailable error', actual: 'missing' }));

  const selfGated = new Set(['orbit_exec_shell', 'orbit_image_generate']);
  for (const name of APOLLO_MODEL_FACING_TOOL_NAMES) {
    const decision = classifyApolloAction(name, safeRepresentativeArgs[name] || {});
    if (decision.tier === 'read' || selfGated.has(name)) continue;
    assert.equal(decision.decision, APOLLO_GATE_DECISIONS.GATE, diag({ tool: name, source: 'action gate', failure: 'writer_not_gated', expected: 'gate', actual: decision.decision }));
  }

  assert.ok(APOLLO_MODEL_FACING_TOOL_NAMES.includes('orbit_stash_resolve'));
  assert.match(serverSrc, /case 'orbit_stash_resolve'/, diag({ tool: 'orbit_stash_resolve', source: 'server dispatcher', failure: 'missing_dispatch_case', expected: 'switch case', actual: 'missing' }));
  assert.match(serverSrc, /confirmation_required/, diag({ tool: 'orbit_stash_resolve', source: 'server dispatcher', failure: 'missing_confirmation_gate', expected: 'confirmation_required', actual: 'missing' }));

  assert.equal(isToolConfirmationGate({ result: { confirmation_required: true, approvalId: 'apollo:test' } }), true);
  assert.equal(classifyToolFailure({ error: true, message: 'Tool failed safely.', status: 400 }).kind, 'failed_recoverable');
});

test('read-only classifier admits the operator surface and rejects every mutating definition', () => {
  const required = [
    'orbit_vercel_status', 'orbit_vercel_logs', 'orbit_vercel_domains',
    'orbit_railway_deployments', 'orbit_railway_logs', 'orbit_github_prs',
    'orbit_github_actions', 'orbit_sentry_issues', 'orbit_neon_schema',
    'orbit_supabase_schema', 'orbit_firestore_schema', 'orbit_appstore_status',
    'orbit_playstore_status', 'orbit_get_presence_checks', 'orbit_get_semantic_diffs',
  ];
  for (const name of required) assert.ok(APOLLO_MODEL_FACING_TOOL_NAMES.includes(name), name);
  // #7648 - a mutating name may now appear on the surface, but only when the gate
  // will stage it. The invariant is "never runnable unapproved", not "never present".
  for (const tool of ORBIT_TOOL_DEFS) {
    if (!APOLLO_MUTATING_TOOL_NAME_PATTERN.test(tool.name)) continue;
    if (APOLLO_READ_ONLY_RUNTIME_GUARDED_TOOLS.has(tool.name)) continue;
    if (!APOLLO_MODEL_FACING_TOOL_NAMES.includes(tool.name)) continue;
    assert.equal(
      classifyApolloAction(tool.name, {}).decision,
      APOLLO_GATE_DECISIONS.GATE,
      `${tool.name} is on the model surface and must be gated`,
    );
  }
});

test('parser normalization covers OpenAI, Anthropic, Gemini, DSML/XML, and legacy markers', () => {
  const openai = normalizeOpenAiToolCalls({
    tool_calls: [{ id: 'openai-1', function: { name: 'orbit_status', arguments: '{"project":"orbit"}' } }],
  });
  const anthropic = normalizeAnthropicToolCalls([
    { type: 'tool_use', id: 'anthropic-1', name: 'orbit_list_projects', input: { includeHidden: false } },
  ]);
  const gemini = normalizeGeminiToolCalls([
    { functionCall: { name: 'orbit_get_completions', args: { project: 'orbit', count: 1 } } },
  ]);
  const raw = normalizeApolloToolCalls([
    { id: 'raw-1', name: 'orbit_read_file', args: { project: 'orbit', path: 'package.json' } },
  ]);
  const xml = normalizeXmlToolCalls(`
    <|DSML|invoke name="orbit_status">{"project":"orbit"}</|DSML|invoke>
    <tool_call name="orbit_list_files">{"project":"orbit","directory":"."}</tool_call>
    [Calling orbit_get_context] {"project":"orbit"}
  `);

  for (const call of [...openai, ...anthropic, ...gemini, ...raw, ...xml]) {
    assert.ok(call.id, diag({ tool: call.name, source: 'tool-call-normalizer', failure: 'missing_id', expected: 'id', actual: call.id }));
    assert.ok(call.name, diag({ tool: call.name, source: 'tool-call-normalizer', failure: 'missing_name', expected: 'name', actual: call.name }));
    assert.equal(typeof call.input, 'object', diag({ tool: call.name, source: 'tool-call-normalizer', failure: 'bad_input_type', expected: 'object', actual: typeof call.input }));
    assert.equal(call.args, call.input, diag({ tool: call.name, source: 'tool-call-normalizer', failure: 'noncanonical_args_alias', expected: 'same object', actual: 'different object' }));
  }

  assert.deepEqual(openai[0].input, { project: 'orbit' });
  assert.equal(xml.length, 3);
});

test('live chat detects Orbit DSML text and converts it to canonical Apollo tool calls', () => {
  const dsmlText = `<orbit_tool_call>
<tool>orbit_get_completions</tool>
<parameters>
{
  "project": "orbit",
  "count": 10
}
</parameters>
</orbit_tool_call>`;
  const normalized = normalizeAssistantTextToolCalls({ text: dsmlText, toolCalls: [], _raw: { content: { parts: [{ text: dsmlText }] } } }, 'google');

  assert.equal(normalized.status, 'xml_tool_calls');
  assert.equal(normalized.callResult.text, '');
  assert.equal(normalized.toolCalls.length, 1);
  assert.equal(normalized.toolCalls[0].name, 'orbit_get_completions');
  assert.deepEqual(normalized.toolCalls[0].input, { project: 'orbit', count: 10 });
  assert.doesNotMatch(JSON.stringify(normalized.callResult), /<orbit_tool_call>/);
});

test('live chat DSML tool calls are shaped for dispatch and reinjection before final answer', () => {
  const normalized = normalizeAssistantTextToolCalls({
    text: '<orbit_tool_call><tool>orbit_get_completion_full</tool><parameters>{"project":"orbit","number":"4651"}</parameters></orbit_tool_call>',
    toolCalls: [],
    _raw: { content: { parts: [] } },
  }, 'google');

  assert.equal(normalized.status, 'xml_tool_calls');
  assert.equal(normalized.callResult.toolCalls[0].name, 'orbit_get_completion_full');
  assert.equal(normalized.callResult._raw.content.parts[0].functionCall.name, 'orbit_get_completion_full');
  assert.deepEqual(normalized.callResult._raw.content.parts[0].functionCall.args, { project: 'orbit', number: '4651' });
  assert.match(chatSrc, /executeApolloToolCallsAllSettled\(\{[\s\S]*toolCalls: callResult\.toolCalls/);
  assert.match(chatSrc, /apiMessages = appendToolMessages\(wireProvider, apiMessages, callResult, toolResults\)/);
  assert.match(chatSrc, /_recordApolloToolLifecycle\(tr\.record, 'reinjected'\)/);
});

test('malformed DSML text produces a structured parse failure without rendering raw XML', () => {
  const malformed = '<orbit_tool_call><tool>orbit_get_completions</tool><parameters>{"project":</parameters></orbit_tool_call>';
  const normalized = normalizeAssistantTextToolCalls({ text: malformed, toolCalls: [], _raw: {} }, 'google');

  assert.equal(normalized.status, 'parse_failed');
  assert.equal(normalized.failure.code, 'APOLLO_TOOL_PARSE_FAILED');
  assert.equal(normalized.callResult.text, '');
  assert.deepEqual(normalized.callResult.toolCalls, []);
  assert.doesNotMatch(JSON.stringify(normalized.failure), /<orbit_tool_call>/);
});

test('native structured tool calls bypass DSML parsing unchanged', () => {
  const nativeCall = { id: 'native-1', name: 'orbit_status', input: {}, args: {} };
  const normalized = normalizeAssistantTextToolCalls({
    text: '<orbit_tool_call>not parsed because native tool calls won</orbit_tool_call>',
    toolCalls: [nativeCall],
    _raw: { content: { parts: [{ functionCall: { name: 'orbit_status', args: {} } }] } },
  }, 'google');

  assert.equal(normalized.status, 'native_tool_calls');
  assert.equal(normalized.callResult.toolCalls[0], nativeCall);
});

test('DeepSeek, Gemini, and plain-text provider fallbacks get provider-specific synthetic raw tool calls', () => {
  const text = '<orbit_tool_call><tool>orbit_get_completions</tool><parameters>{"project":"orbit","count":1}</parameters></orbit_tool_call>';
  const gemini = normalizeAssistantTextToolCalls({ text, toolCalls: [], _raw: { content: { parts: [{ text }] } } }, 'google');
  const deepseek = normalizeAssistantTextToolCalls({ text, toolCalls: [], _raw: { content: { parts: [{ text }] }, response: { _sivantsProvider: 'deepseek' } } }, 'google');
  const openai = normalizeAssistantTextToolCalls({ text, toolCalls: [], _raw: { message: { content: text } } }, 'openai');
  const anthropic = normalizeAssistantTextToolCalls({ text, toolCalls: [], _raw: { content: [{ type: 'text', text }] } }, 'anthropic');

  assert.equal(gemini.callResult._raw.content.parts[0].functionCall.name, 'orbit_get_completions');
  assert.equal(deepseek.callResult._raw.response._sivantsProvider, 'deepseek');
  assert.equal(deepseek.callResult._raw.content.parts[0].functionCall.name, 'orbit_get_completions');
  assert.equal(openai.callResult._raw.message.tool_calls[0].function.name, 'orbit_get_completions');
  assert.equal(anthropic.callResult._raw.content[0].type, 'tool_use');
  assert.equal(anthropic.callResult._raw.content[0].name, 'orbit_get_completions');
});

test('DSML onboarding answers normalize, dispatch, store answers, and advance guided state', () => {
  const cfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingPlanner: 'apollo',
    },
    onboarding: {
      pathChosen: 'guided',
    },
  };
  const expected = [
    // #4968 — `value` is the raw DSML answer; `stored` is the normalized (title-cased) value persisted.
    { answerKey: 'vibe', value: 'cosmic glass arcade', stored: 'Cosmic Glass Arcade', nextStep: 'q3_theme' },
    { answerKey: 'object', value: 'a racing comet', stored: 'A Racing Comet', nextStep: 'build_prompt_prepare' },
  ];

  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
  for (const step of expected) {
    const before = cfg.settings.apolloGuidedOnboarding;
    assert.equal(currentGuidedAnswerStep(before)?.answerKey, step.answerKey);

    const questionId = expectedOnboardingQuestionId(before);
    const dsml = normalizeXmlToolCalls(`
      <|DSML|invoke name="orbit_onboarding_answer">${JSON.stringify({
        answer: step.value,
        questionId,
        conversationId: 'apollo-smoke-onboarding',
      })}</|DSML|invoke>
    `);
    assert.equal(dsml.length, 1, diag({
      tool: 'orbit_onboarding_answer',
      source: 'tool-call-normalizer',
      failure: 'dsml_answer_not_normalized',
      expected: 1,
      actual: dsml.length,
    }));

    const call = dsml[0];
    assert.equal(call.name, 'orbit_onboarding_answer');
    assert.equal(call.input.answer, step.value);
    assert.equal(validateOnboardingQuestionId(before, call.input.questionId).ok, true);

    const result = recordGuidedOnboardingAnswer(cfg, {
      value: call.input.answer,
      source: `tool:${call.name}`,
    });
    assert.equal(result.ok, true, diag({
      tool: call.name,
      source: 'recordGuidedOnboardingAnswer',
      failure: result.reason || 'answer_not_recorded',
      expected: true,
      actual: result.ok,
    }));
    assert.equal(result.step.answerKey, step.answerKey);
    assert.equal(result.state.answers[step.answerKey], step.stored);
    assert.equal(result.state.currentStep, step.nextStep, diag({
      tool: call.name,
      source: 'recordGuidedOnboardingAnswer',
      failure: 'current_step_not_advanced',
      expected: step.nextStep,
      actual: result.state.currentStep,
    }));
  }
});

test('guided question rail exposes only onboarding workflow tools to the model', () => {
  const mixedTools = [
    ...ONBOARDING_WORKFLOW_TOOL_DEFS,
    { name: 'orbit_status', parameters: { type: 'object', properties: {} } },
    { name: 'mcp.fixture.echo', parameters: { type: 'object', properties: {} } },
    { name: 'start_server', parameters: { type: 'object', properties: {} } },
  ];
  const seenToolNames = new Set();
  const guidedModelTools = mixedTools.filter((tool) => {
    if (!ONBOARDING_WORKFLOW_TOOL_NAMES.has(tool.name)) return false;
    if (seenToolNames.has(tool.name)) return false;
    seenToolNames.add(tool.name);
    return true;
  });

  assert.deepEqual(
    guidedModelTools.map((tool) => tool.name).sort(),
    [...ONBOARDING_WORKFLOW_TOOL_NAMES].sort(),
    diag({
      source: 'guided rail model-facing tools',
      failure: 'non_onboarding_tool_leak',
      expected: [...ONBOARDING_WORKFLOW_TOOL_NAMES].sort().join(','),
      actual: guidedModelTools.map((tool) => tool.name).sort().join(','),
    }),
  );
  assert.ok(guidedModelTools.every((tool) => ONBOARDING_WORKFLOW_TOOL_NAMES.has(tool.name)));
  assert.match(serverSrc, /isGuidedQuestionRail && !ONBOARDING_WORKFLOW_TOOL_NAMES\.has\(t\.name\)\) return false/, diag({
    source: 'server guided rail filter',
    failure: 'filter_guard_missing',
    expected: 'ONBOARDING_WORKFLOW_TOOL_NAMES guard',
    actual: 'missing',
  }));
  assert.match(serverSrc, /const modelFacingTools = isGuidedQuestionRail\s*\?\s*dedupedTools\s*:\s*\[\.\.\.canonicalModelToolDefs, \.\.\.externalMcpToolDefs\]/, diag({
    source: 'server guided rail filter',
    failure: 'guided_model_surface_not_deduped',
    expected: 'guided rail uses filtered dedupedTools',
    actual: 'missing',
  }));
});

test('onboarding prepare build prompt is app-owned and takes no model-designed theme', () => {
  const prepareDef = ONBOARDING_WORKFLOW_TOOL_DEFS.find((tool) => tool.name === 'orbit_onboarding_prepare_build_prompt');
  assert.ok(prepareDef, 'prepare build prompt tool definition missing');
  assert.deepEqual(prepareDef.parameters, { type: 'object', properties: {} });
  const raw = normalizeApolloToolCalls([
    { id: 'match-raw', name: 'orbit_onboarding_prepare_build_prompt', args: {} },
  ]);
  const dsml = normalizeXmlToolCalls(`
    <|DSML|invoke name="orbit_onboarding_prepare_build_prompt">{}</|DSML|invoke>
  `);

  assert.deepEqual(raw[0].input, {});
  assert.deepEqual(dsml[0].input, {});
});

test('MCP fixtures cover routing, legacy namespace, safety classification, and result envelopes', async () => {
  const binding = (name, extra = {}) => ({
    name,
    tier: 'Read',
    destructive: false,
    affectsProduction: false,
    batchable: true,
    maxResultKb: 1,
    _mcpMeta: { connectionId: 'fixture', serverName: 'fixture', toolName: name.split('.').slice(2).join('.') },
    ...extra,
  });
  const manager = {
    async callTool(_connectionId, toolName) {
      if (toolName === 'echo') return { content: [{ type: 'text', text: 'echo-ok' }] };
      if (toolName === 'largeText') return { content: [{ type: 'text', text: 'x'.repeat(6000) }] };
      if (toolName === 'binary') return { content: [{ type: 'image', data: 'base64' }] };
      if (toolName === 'error') return { isError: true, content: [{ type: 'text', text: 'fixture failed' }] };
      return { content: [{ type: 'text', text: 'unknown' }] };
    },
  };

  assert.deepEqual(legacyMcpNameToCanonical('mcp__fixture__echo'), {
    ok: true,
    name: 'mcp.fixture.echo',
    legacyName: 'mcp__fixture__echo',
  });
  assert.deepEqual(normalizeApolloMcpToolName('mcp.fixture.echo'), { ok: true, name: 'mcp.fixture.echo', legacyName: null });

  const defs = buildApolloExternalMcpToolDefinitions([
    binding('mcp.fixture.echo'),
    binding('mcp.fixture.write', { tier: 'Operate', affectsProduction: true }),
  ]);
  assert.deepEqual(defs.map((tool) => tool.name).sort(), ['mcp.fixture.echo', 'mcp.fixture.write']);

  const readPlan = classifyPlan([{ binding: 'mcp.fixture.echo', params: {}, meta: binding('mcp.fixture.echo') }]);
  const writeMeta = binding('mcp.fixture.write', { tier: 'Operate', affectsProduction: true });
  const writePlan = classifyPlan([{ binding: 'mcp.fixture.write', params: {}, meta: writeMeta }]);
  assert.equal(readPlan.mode, 'mode1');
  assert.equal(writePlan.mode, 'mode2');
  assert.equal(describeMcpBindingClassification(writeMeta), 'write');

  assert.deepEqual(await callMCPTool(binding('mcp.fixture.echo'), {}, manager), {
    status: 'ok',
    // 3c9c8dbf3 deliberately strips object prototypes while cleaning tool data.
    data: [Object.assign(Object.create(null), { type: 'text', text: 'echo-ok' })],
    summary: null,
    _truncated: false,
    _suspicious: false,
  });
  const large = await callMCPTool(binding('mcp.fixture.largeText'), {}, manager);
  assert.equal(large.status, 'ok');
  assert.equal(large._truncated, true);
  assert.match(JSON.stringify(large.data), /truncated/);

  const binary = await callMCPTool(binding('mcp.fixture.binary'), {}, manager);
  assert.equal(binary.data[0]._omitted, true);

  const failed = await callMCPTool(binding('mcp.fixture.error'), {}, manager);
  assert.equal(failed.status, 'failed_recoverable');
  assert.match(failed.summary, /fixture tool failed/);

  assert.equal(processMCPContentBlocks([{ type: 'resource', blob: 'x' }], 1024).data[0]._omitted, true);
});



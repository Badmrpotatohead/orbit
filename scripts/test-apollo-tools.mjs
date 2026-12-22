// Tests the API dispatch path Apollo uses for every model-facing tool contract.
// Usage: npm run test:apollo-tools

import { getApolloModelToolContracts } from '../src/apollo/apollo-tool-schema.js';

const BASE = process.env.ORBIT_APOLLO_TEST_BASE_URL || 'http://localhost:4853';
const TEST_PROJECT = process.env.ORBIT_APOLLO_TEST_PROJECT || 'orbit-test-probe';
const TEST_CONVERSATION_ID = `apollo-tool-harness-${process.pid}`;
const requestedCompletionCount = 2;

const state = {
  contextFileName: null,
  firstCompletionNumber: null,
  testProjectPath: null,
};

function error(message) {
  throw new Error(message);
}

function summarize(value) {
  const text = JSON.stringify(value);
  return text.length > 220 ? `${text.slice(0, 217)}...` : text;
}

function resultFor(body, contract) {
  if (body?.error === true) {
    error(`top-level error envelope: ${summarize(body)}`);
  }
  if (!Object.hasOwn(body || {}, 'result') || body.result == null) {
    error(`missing result for expected ${contract.expectedEnvelope}: ${summarize(body)}`);
  }
  const result = body.result;
  if (String(result?.status || '').toLowerCase().includes('failed')) {
    error(`result status reports failure: ${summarize(result)}`);
  }
  return result;
}

function requireObject(value, description) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    error(`${description} must be an object: ${summarize(value)}`);
  }
  return value;
}

function requireTypedError(result, expectedCode) {
  requireObject(result, 'typed error');
  if (result.error !== true || result.code !== expectedCode || typeof result.message !== 'string') {
    error(`expected typed ${expectedCode} error: ${summarize(result)}`);
  }
}

async function callApollo(name, args = {}) {
  const response = await fetch(`${BASE}/api/apollo/tool-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: TEST_CONVERSATION_ID,
      turnId: `${TEST_CONVERSATION_ID}-${name}`,
      name,
      args,
    }),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    error(`HTTP ${response.status} returned non-JSON: ${text.slice(0, 220)}`);
  }
  return { response, body };
}

async function requireLiveServer() {
  try {
    const response = await fetch(`${BASE}/mcp-health`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) error(`server probe returned HTTP ${response.status}`);
  } catch (cause) {
    console.error(`Apollo tool verification could not reach ${BASE}. Start the live Orbit server on port 4853, then rerun this command.`);
    console.error(`Cause: ${cause.message}`);
    process.exit(2);
  }
}

// Every case is deliberately named after a contract tool. The coverage gate below
// rejects a schema addition before any network request is sent.
const TEST_CASES = {
  orbit_find_tool: async (contract) => {
    const { body } = await callApollo(contract.name, { query: 'status' });
    const result = resultFor(body, contract);
    if (!Array.isArray(result.matches) || result.matches.length === 0) error(`expected tool matches: ${summarize(result)}`);
  },
  orbit_call_tool: async (contract) => {
    const { body } = await callApollo(contract.name, { name: 'orbit_status', args: {} });
    const result = resultFor(body, contract);
    if (!Array.isArray(result) && !result.projects && !result.slug) error(`unexpected delegated status result: ${summarize(result)}`);
  },
  orbit_status: async (contract) => {
    const { body } = await callApollo(contract.name);
    const result = resultFor(body, contract);
    if (!Array.isArray(result) || result.length === 0) error(`expected registered projects: ${summarize(result)}`);
  },
  orbit_status_markdown: async (contract) => {
    const { body } = await callApollo(contract.name);
    const result = resultFor(body, contract);
    if (typeof result.markdown !== 'string' || result.markdown.length === 0) error(`expected status markdown: ${summarize(result)}`);
  },
  orbit_list_projects: async (contract) => {
    const { body } = await callApollo(contract.name);
    const result = resultFor(body, contract);
    if (!Array.isArray(result.projects)) error(`expected projects array: ${summarize(result)}`);
    const probe = result.projects.find((project) => project?.slug === TEST_PROJECT);
    if (!probe?.path) error(`required test project '${TEST_PROJECT}' is not registered`);
    state.testProjectPath = probe.path;
  },
  orbit_list_context: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT });
    const result = resultFor(body, contract);
    const file = result.files?.find((entry) => typeof entry?.name === 'string' && entry.name && !entry.name.startsWith('handoffs/'));
    if (!file) error(`expected an accessible context file: ${summarize(result)}`);
    state.contextFileName = file.name;
  },
  orbit_get_context: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT });
    const result = resultFor(body, contract);
    if (typeof result.context !== 'string' || result.context.length === 0) error(`expected merged context: ${summarize(result)}`);
  },
  orbit_get_context_file: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, name: state.contextFileName });
    const result = resultFor(body, contract);
    if (typeof result.content !== 'string' || result.name !== state.contextFileName) error(`expected selected context file: ${summarize(result)}`);
  },
  orbit_get_completions: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, count: requestedCompletionCount });
    const result = resultFor(body, contract);
    if (!Array.isArray(result.entries) || result.entries.length < requestedCompletionCount) {
      error(`expected ${requestedCompletionCount} completion entries, received ${result.entries?.length ?? 'none'}: ${summarize(result)}`);
    }
    if (result.degraded?.truncated === true && (!Number.isInteger(result.degraded.droppedEntries) || result.degraded.droppedEntries < 1)) {
      error(`truncated completions must surface droppedEntries: ${summarize(result.degraded)}`);
    }
    state.firstCompletionNumber = result.entries[0]?.number;
    if (state.firstCompletionNumber == null) error(`first completion entry has no number: ${summarize(result.entries[0])}`);
  },
  orbit_get_completion_full: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, number: state.firstCompletionNumber });
    const result = resultFor(body, contract);
    if (!result.entry || String(result.entry.number) !== String(state.firstCompletionNumber)) error(`expected full completion entry: ${summarize(result)}`);
  },
  orbit_read_file: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, path: 'COMPLETION_LOG.md', startLine: 1, endLine: 3 });
    const result = resultFor(body, contract);
    if (result.type !== 'text' || typeof result.content !== 'string') error(`expected text file result: ${summarize(result)}`);
  },
  orbit_grep_file: async (contract) => {
    const { body } = await callApollo(contract.name, { path: `${state.testProjectPath}/COMPLETION_LOG.md`, pattern: 'PROMPT', maxMatches: 2 });
    const result = resultFor(body, contract);
    if (!Array.isArray(result.matches) || typeof result.totalMatches !== 'number') error(`expected grep result: ${summarize(result)}`);
  },
  orbit_list_files: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, path: '' });
    const result = resultFor(body, contract);
    if (!Array.isArray(result.entries) || result.entries.length === 0) error(`expected project files: ${summarize(result)}`);
  },
  orbit_web_fetch: async (contract) => {
    const { body } = await callApollo(contract.name, { url: `${BASE}/mcp-health`, maxChars: 500 });
    const result = resultFor(body, contract);
    if (typeof result.text !== 'string' || result.length < 1) error(`expected fetched localhost health text: ${summarize(result)}`);
  },
  orbit_exec_shell: async (contract) => {
    const allowed = await callApollo(contract.name, {
      project: TEST_PROJECT,
      command: 'powershell -Command "Get-Content COMPLETION_LOG.md -Tail 3"',
    });
    const allowedResult = resultFor(allowed.body, contract);
    if (allowedResult.exitCode !== 0 || typeof allowedResult.stdout !== 'string') error(`allowlisted command did not succeed: ${summarize(allowedResult)}`);

    const rejected = await callApollo(contract.name, {
      project: TEST_PROJECT,
      command: 'powershell -Command "Get-Content COMPLETION_LOG.md -Tail 3; Get-ChildItem | Select-Object Name | Where-Object { $_.Name }"',
    });
    const rejectedResult = resultFor(rejected.body, contract);
    if (rejectedResult.code !== 'COMMAND_REJECTED' || typeof rejectedResult.error !== 'string' || !/rejected|not allowed/i.test(rejectedResult.error) || rejectedResult.stdout) {
      error(`policy-violating command was not rejected without execution: ${summarize(rejectedResult)}`);
    }
  },
  orbit_stash_resolve: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, action: 'drop', stash_id: 'stash@{0}' });
    const result = resultFor(body, contract);
    if (result.confirmation_required !== true || !result.approvalId || !result.confirmationCard) error(`destructive stash action did not stop at confirmation gate: ${summarize(result)}`);
  },
  orbit_image_generate: async (contract) => {
    // Omit prompt intentionally: this exercises the real dispatch and typed image
    // envelope without issuing a metered generation request.
    const { body } = await callApollo(contract.name, {});
    const result = resultFor(body, contract);
    requireTypedError(result, 'MISSING_PROMPT');
  },
  orbit_queue_list: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, limit: 1 });
    const result = resultFor(body, contract);
    if (!Array.isArray(result.entries) || typeof result.total !== 'number') error(`expected queue listing: ${summarize(result)}`);
  },
  orbit_git_status: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT });
    const result = resultFor(body, contract);
    if (typeof result.status !== 'string' || typeof result.isClean !== 'boolean') error(`expected git status: ${summarize(result)}`);
  },
  orbit_git_log: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, count: 1 });
    const result = resultFor(body, contract);
    if (!Array.isArray(result.entries)) error(`expected git log entries: ${summarize(result)}`);
  },
  orbit_git_diff: async (contract) => {
    const { body } = await callApollo(contract.name, { project: TEST_PROJECT, stat: true });
    const result = resultFor(body, contract);
    if (typeof result.diff !== 'string' || result.stat !== true) error(`expected git diff stat: ${summarize(result)}`);
  },
  orbit_vault_list: async (contract) => {
    const { body } = await callApollo(contract.name);
    const result = resultFor(body, contract);
    if (!Array.isArray(result.secrets) || typeof result.initialized !== 'boolean') error(`expected vault metadata: ${summarize(result)}`);
  },
  orbit_queue_prompt: async (contract) => {
    const { body } = await callApollo(contract.name, {
      project: TEST_PROJECT,
      content: '[Apollo harness] Probe queue row\ncomplexity: low\nexpected_outcome: none\n\nThis row is created only to verify Apollo dispatch, then immediately cancelled.',
      expected_outcome: 'none',
      provisional_number_override: true,
    });
    const result = resultFor(body, contract);
    if (result.code === 'QUEUE_REJECTED') {
      if (!/numbering authority|queue/i.test(String(result.error || ''))) {
        error(`probe queue rejection was not a typed queue gate: ${summarize(result)}`);
      }
      return;
    }
    if (result.queued !== true || !Number.isInteger(result.id)) error(`expected probe queue confirmation: ${summarize(result)}`);
    const cleanup = await callApollo('orbit_call_tool', {
      name: 'orbit_cancel_prompt',
      args: { project: TEST_PROJECT, prompt_id: result.id },
    });
    const cleanupResult = resultFor(cleanup.body, { expectedEnvelope: 'result' });
    if (cleanupResult.cancelled !== true) error(`probe queue cleanup failed: ${summarize(cleanupResult)}`);
  },
  orbit_create_project: async (contract) => {
    // Missing required fields selects the typed validation envelope before scaffolding.
    const { body } = await callApollo(contract.name, {});
    const result = resultFor(body, contract);
    if (result.success !== false || result.code !== 'VALIDATION_ERROR' || typeof result.error !== 'string') error(`invalid project creation must be rejected without scaffolding: ${summarize(result)}`);
  },
};

function verifyCoverage(contracts) {
  const contractNames = contracts.map((contract) => contract.name);
  const uncovered = contractNames.filter((name) => typeof TEST_CASES[name] !== 'function');
  const staleCases = Object.keys(TEST_CASES).filter((name) => !contractNames.includes(name));
  if (uncovered.length || staleCases.length) {
    const details = [
      uncovered.length ? `uncovered contract tools: ${uncovered.join(', ')}` : null,
      staleCases.length ? `test cases without a contract: ${staleCases.join(', ')}` : null,
    ].filter(Boolean).join('; ');
    error(`Apollo tool coverage gate failed — ${details}`);
  }
}

async function initializeProbeState() {
  const contract = { expectedEnvelope: 'result' };
  const projects = resultFor((await callApollo('orbit_list_projects')).body, contract);
  const probe = projects.projects?.find((project) => project?.slug === TEST_PROJECT);
  if (!probe?.path) error(`required test project '${TEST_PROJECT}' is not registered`);
  state.testProjectPath = probe.path;

  const context = resultFor((await callApollo('orbit_list_context', { project: TEST_PROJECT })).body, contract);
  const file = context.files?.find((entry) => typeof entry?.name === 'string' && entry.name && !entry.name.startsWith('handoffs/'));
  if (!file) error(`expected an accessible context file: ${summarize(context)}`);
  state.contextFileName = file.name;

  const completions = resultFor((await callApollo('orbit_get_completions', {
    project: TEST_PROJECT,
    count: requestedCompletionCount,
  })).body, contract);
  if (!Array.isArray(completions.entries) || completions.entries.length < requestedCompletionCount) {
    error(`expected ${requestedCompletionCount} completion entries, received ${completions.entries?.length ?? 'none'}: ${summarize(completions)}`);
  }
  state.firstCompletionNumber = completions.entries[0]?.number;
  if (state.firstCompletionNumber == null) error(`first completion entry has no number: ${summarize(completions.entries[0])}`);
}

async function run() {
  const contracts = getApolloModelToolContracts();
  verifyCoverage(contracts);
  await requireLiveServer();
  try {
    await initializeProbeState();
  } catch (cause) {
    console.error(`Apollo tool verification cannot initialize its ${TEST_PROJECT} probe state: ${cause.message}`);
    process.exit(2);
  }

  console.log('=== Apollo Tool Verification (real API dispatch path) ===');
  console.log('TOOL | STATUS | DETAILS');
  console.log('-----|--------|--------');

  let failed = 0;
  for (const contract of contracts) {
    try {
      await TEST_CASES[contract.name](contract);
      console.log(`${contract.name} | PASS | ${contract.expectedEnvelope}`);
    } catch (cause) {
      failed += 1;
      console.log(`${contract.name} | FAIL | ${cause.message}`);
    }
  }

  console.log(`\n=== ${contracts.length - failed} passed, ${failed} failed ===`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((cause) => {
  console.error(`[FATAL] ${cause.message}`);
  process.exit(1);
});

// Executes the production prompt builder with isolated state and real bundled docs.
// No server, provider call, user config write, or external project access.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { get_encoding } from 'tiktoken';
import { ORBIT_TOOL_DEFS, formatToolsForProvider } from '../src/tools.js';
import * as schema from '../src/apollo/apollo-tool-schema.js';
import * as refs from '../src/apollo/reference-context.js';
import * as personality from '../src/apollo-personality.js';
import * as onboarding from '../src/apollo/onboarding-milestones.js';
import { buildManifestContextSection } from '../src/context.js';
import { buildApolloReferenceLibrary, buildApolloReferenceIndex } from '../src/apollo/reference-library.js';
import { apolloSection, APOLLO_VOLATILE_BOUNDARY, apolloPromptBreakdown } from '../src/apollo/prompt-metrics.js';
import { APOLLO_EXECUTION_INSTRUCTIONS } from '../src/apollo/turn-tools.js';
import { classifyApolloAction, APOLLO_GATE_DECISIONS } from '../src/apollo/action-gate.js';
import { ONBOARDING_WORKFLOW_TOOL_DEFS, ONBOARDING_WORKFLOW_TOOL_NAMES } from '../src/apollo/onboarding-workflow-tools.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const productionSource = readFileSync(join(root, 'src/server.js'), 'utf8');
const encoder = get_encoding('cl100k_base');
export const tokens = value => encoder.encode(typeof value === 'string' ? value : JSON.stringify(value ?? '')).length;

export async function measureApolloPrompt(scenario = 'global', additions = {}) {
  const source = additions.sourceText || productionSource;
  const span = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const legacy = source.includes('  const _apolloContextCache =');
  const guided = scenario === 'guided';
  const cfg = {
    projects: { orbit: { path: root } },
    coreContextDir: join(root, 'defaults/core'), defaultsGlobalDir: join(root, 'defaults/global'),
    globalContextDir: join(root, '.orbit/tmp/absent-global-8396'),
    settings: guided ? { onboardingPath: 'guided', apolloGuidedOnboarding: { currentStep: 'icons_intro', answers: {} }, onboardingMilestones: { readyForIcons: true } }
      : { onboardingMilestones: { completedOnboarding: true } },
    onboarding: { pathChosen: guided ? 'guided' : 'power' },
  };
  let measured;
  const sandbox = {
    ...schema, ...refs, ...personality, ...onboarding, ...additions,
    buildApolloReferenceLibrary, buildApolloReferenceIndex, apolloSection, APOLLO_VOLATILE_BOUNDARY, apolloPromptBreakdown,
    config: cfg, loadConfig: () => cfg, __dirname: join(root, 'src'),
    join, existsSync, statSync, readFileSync, console: { warn() {} }, log() {},
    ORBIT_TOOL_DEFS: legacy ? ORBIT_TOOL_DEFS.filter(def => def.name !== 'orbit_read_reference') : ORBIT_TOOL_DEFS, classifyApolloAction, APOLLO_GATE_DECISIONS,
    APOLLO_READ_ONLY_TOOLS: schema.getApolloModelToolNameSet(),
    ONBOARDING_WORKFLOW_TOOL_DEFS, ONBOARDING_WORKFLOW_TOOL_NAMES,
    _isApolloPlannerOnboardingActive: () => guided,
    normalizeApolloContextSlug: slug => slug || null,
    _resolveApolloContextModel: () => ({ model: 'claude-haiku-5-5', source: 'included' }),
    randomUUID: () => 'measurement', withApolloContext: (_ids, fn) => fn(),
    assembleContext: async () => ({ recentCompletions: { entries: [] } }),
    getApolloActiveQueueSummary: () => ({ rows: [], total: 0, projectCounts: {} }),
    buildStatusForProjectAsync: async () => ({ code_status: 'idle', progress: 0 }),
    detectServices: () => [], readMemoryFile: () => '',
    getDb: () => ({ prepare: () => ({ get: () => null }) }),
    _normalizeApolloIconStep: () => 'sword',
    _getApolloGuidedQuestionRailState: () => ({ sessionAnswers: {}, isBuildPromptPhase: false, isGuidedQuestionRail: false }),
    _parseMemoryEntries: () => [], mapVibeToBuiltin: () => null,
    getMCPBindings: () => [], buildThirdPartyToolMetadataBlock: () => '',
    captureLiveApolloOnboardingPrompt() {}, buildManifestContextSection,
    measure: sections => { measured = sections; },
  };
  vm.createContext(sandbox);
  const refFunctions = legacy ? span('  const _apolloContextCache =', '  // Pre-warm Apollo context cache')
    : span('  function _apolloBuildReferenceBlock(', "  app.post('/api/apollo/read-qubic'");
  const conventions = span('  let _apolloToolIndexBlock =', '  const APOLLO_READ_ONLY_TOOLS =');
  const stepBuilder = span('  function buildOnboardingStepBlock(', '  function _resolveApolloContextModel(');
  let builder = span('  async function buildApolloSystemPrompt(', '  // #6905 — one id per failed setup attempt');
  builder = builder.replace('    return {\n      systemPrompt: _apolloPrompt,', `    measure({
      persona: staticPromptSections.slice(0, -5).join('\\n'),
      referenceBlock: ${legacy ? "isOnboardingActive ? '' : referenceBlock" : 'referenceBlock'}, piecesReferenceBlock,
      actionMarkerBlock, APOLLO_CONVENTIONS, toolIndex: isOnboardingActive ? '' : buildApolloToolIndexBlock(),
      manifest: ${legacy ? "isGuidedQuestionRail ? '' : buildManifestContextSection(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, 'ui')" : "''"},
      parts, onboardingBlock, toolGuidance: toolGuidance.join('\\n'), system: _apolloPrompt,
      definitions: modelFacingTools,
    });
    return {\n      systemPrompt: _apolloPrompt,`);
  const build = vm.runInContext(`${refFunctions}\n${conventions}\n${stepBuilder}\n${builder}\nbuildApolloSystemPrompt`, sandbox);
  const context = await build({ slug: scenario === 'project' ? 'orbit' : null, _singleFlight: true, turnRevision: { revision: 'measurement' } });
  const chatDefinitions = formatToolsForProvider('anthropic', { allowedToolNames: schema.APOLLO_MODEL_FACING_TOOL_NAMES.filter(name => !legacy || name !== 'orbit_read_reference'), apolloCompact: !legacy, apolloOnboarding: !legacy && guided });
  const executionInstructions = APOLLO_EXECUTION_INSTRUCTIONS + `\nTask project for this turn: ${scenario === 'project' ? 'orbit' : 'global; resolve the requested project before repository work'}.`;
  const history = [{ role: 'user', content: 'How do I use Orbit?' }];
  return { context, dispatchSystemPrompt: context.systemPrompt + executionInstructions, sections: measured, counts: Object.fromEntries(Object.entries(measured).map(([k, v]) => [k, tokens(v)])),
    chatDefinitions: tokens(chatDefinitions), executionInstructions: tokens(executionInstructions), conversationHistory: tokens(history),
    total: tokens(context.systemPrompt + executionInstructions) + tokens(chatDefinitions) + tokens(history) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const before = process.argv.indexOf('--baseline');
  const sourceText = before >= 0 ? readFileSync(process.argv[before + 1], 'utf8') : undefined;
  for (const scenario of ['global', 'project', 'guided']) {
    const result = await measureApolloPrompt(scenario, { sourceText });
    console.log(JSON.stringify({ scenario, tokenizer: 'cl100k_base (local estimate, not Anthropic billing)', ...result.counts, executionInstructions: result.executionInstructions, conversationHistory: result.conversationHistory, chatDefinitions: result.chatDefinitions, total: result.total }));
  }
}

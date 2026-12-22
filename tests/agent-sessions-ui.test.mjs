import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { fullAccessDisclosureLines } from '../src/agent-sessions/capability-grant.js';
import { LAUNCH_VENDOR_POLICY_DISCLOSURES } from '../src/agent-sessions/recorded-outcomes.js';
import { DIRECT_EDITS_DISCLOSURE, PROVENANCE_LABELS } from '../src/agent-sessions/pipeline-candidate.js';
import { BEST_EFFORT_DELETION_CLAIM } from '../src/agent-sessions/transcript-store.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

const agentUiStart = dashboardSource.indexOf('// ── Agent Sessions inline panel');
// #8579: the Apollo-window preferences panel that followed this section is gone;
// the section now ends where the shared preference save helper begins.
const agentUiEnd = dashboardSource.indexOf('function _apolloSavePref(', agentUiStart);
assert.ok(agentUiStart >= 0 && agentUiEnd > agentUiStart, 'Agent Sessions dashboard section must be bounded');
const agentUiSource = dashboardSource.slice(agentUiStart, agentUiEnd);

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(dashboardSource);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const paramsStart = dashboardSource.indexOf('(', start);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '(') paramsDepth += 1;
    if (dashboardSource[i] === ')' && --paramsDepth === 0) { paramsEnd = i; break; }
  }
  assert.ok(paramsEnd > paramsStart, `could not bound ${name} parameters`);
  let depth = 0;
  const bodyStart = dashboardSource.indexOf('{', paramsEnd);
  for (let i = bodyStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '{') depth += 1;
    if (dashboardSource[i] === '}' && --depth === 0) return dashboardSource.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function declarationSource(prefix, terminator) {
  const start = dashboardSource.indexOf(prefix);
  assert.ok(start >= 0, `${prefix} must exist`);
  const end = dashboardSource.indexOf(terminator, start);
  assert.ok(end > start, `${prefix} must have terminator ${terminator}`);
  return dashboardSource.slice(start, end + terminator.length);
}



test('New chat paints a skeleton, warms the setup contract, and runner lists are lazy', () => {
  const newChat = functionSource('_apolloAgentSessionNewChat');
  assert.doesNotMatch(newChat, /await\s/);
  assert.match(newChat, /_apolloAgentSessionOpenSetup/);
  const prefetch = functionSource('_apolloAgentSessionPrefetchSetup');
  assert.match(prefetch, /\/api\/agent-sessions\/agents/);
  assert.match(prefetch, /\/api\/agent-sessions\/setup/);
  assert.match(dashboardSource, /_APOLLO_AGENT_SESSION_PREFETCH_TTL_MS = 60\s*\*\s*1000/);
  const sidebar = functionSource('_apolloAgentSessionRepaintSidebar');
  assert.match(sidebar, /_apolloAgentSessionPrefetchSetup\(\)\.catch/);
  const render = functionSource('_apolloAgentSessionRenderSetup');
  assert.match(render, /Loading agents/);
  assert.match(render, /Loading models/);
  assert.match(render, /_APOLLO_RUNNER_SUPPLIED_MODELS/);
  // claude-code and codex joined this list so their dropdowns stop drawing from
  // Apollo's own BYOK-gated chat-model picker — see
  // tests/agent-sessions-new-chat-model-lists.test.mjs for the incident this fixes.
  assert.match(dashboardSource, /_APOLLO_RUNNER_SUPPLIED_MODELS = \['claude-code', 'codex', 'opencode', 'grok', 'antigravity'\]/);
  const helper = functionSource('_apolloAgentSessionModelHelper');
  assert.match(helper, /Showing \$\{supplied\.models\.length\}/);
  assert.match(helper, /your configured providers/);
});

test('setup renders the eight Full Access lines, then the mandated vendor-policy lines', () => {
  const declaration = declarationSource(
    'const _APOLLO_AGENT_SESSION_DISCLOSURE_FALLBACK',
    ']);',
  );
  const context = { Object, result: null };
  vm.createContext(context);
  vm.runInContext(`${declaration}; result = [..._APOLLO_AGENT_SESSION_DISCLOSURE_FALLBACK];`, context);
  assert.equal(
    JSON.stringify(context.result),
    JSON.stringify([...fullAccessDisclosureLines({ normalConfiguration: false }), ...LAUNCH_VENDOR_POLICY_DISCLOSURES]),
  );
  assert.equal(context.result.length, 8 + LAUNCH_VENDOR_POLICY_DISCLOSURES.length);

  const render = functionSource('_apolloAgentSessionRenderSetup');
  assert.match(render, /fullAccessDisclosure|access\?\.disclosures/,
    'setup should prefer disclosure content supplied by the backend');
  assert.match(render, /disclosures\.map/);
});

test('setup offers only Full Access, and states the configuration case this launch is in', () => {
  const render = functionSource('_apolloAgentSessionRenderSetup');
  assert.match(render, /<strong>Full Access<\/strong>/);
  assert.match(render, /Project Access is not offered yet/);
  assert.doesNotMatch(render, /<(?:button|option|input)[^>]*>[^<]*Project Access/i,
    'Project Access may be explained, but must not be selectable');

  // #7059: the configuration section used to be one fixed sentence claiming an isolated
  // configuration on every launch of every agent. It is now the measured per-agent case,
  // rendered by a helper, and the branches must be honest in BOTH directions — promising
  // an isolation the Session does not have, and warning of a sign-in that will not
  // happen, are the same defect.
  assert.match(render, /_apolloAgentSessionConfigurationChoice\(selectedAgent\)/);
  const choice = functionSource('_apolloAgentSessionConfigurationChoice');
  assert.match(choice, /<strong>Isolated Session configuration<\/strong>/);
  assert.match(choice, /reusesExistingLogin === true/);
  assert.match(choice, /Your existing \$\{vendorLabel\} login/);
  assert.match(choice, /will not copy, refresh or change that login/);
  // #7936: no Session starts from a copy of the terminal login, so there is no seeded case.
  assert.doesNotMatch(choice, /isolated-seeded-from-existing-login/);
  assert.match(choice, /You may need to sign in once inside the Session/);
  assert.match(choice, /Configuration not established/,
    'when Orbit cannot work the plan out it must claim neither case');
  assert.doesNotMatch(choice, /onclick=|<button/i,
    'the configuration case is stated, never offered as a control');

  const agree = functionSource('_apolloAgentSessionAgreeAndStart');
  assert.match(agree, /const path = _apolloAgentSessionChosenPath\(\);\s*\n\s*if \(!path\) return;/,
    'a launch still requires an explicitly chosen folder and never guesses one');
  assert.match(agree, /confirmationReceiptId:\s*receipt/);
  const launch = functionSource('_apolloAgentSessionLaunchIn');
  for (const field of ['projectId', 'projectName', 'confirmationReceiptId', 'recordingRequested']) {
    assert.match(launch, new RegExp(`(?:options|setup|launch)\\.${field}|${field}\\s*:`),
      `launch must carry the explicit setup field ${field}`);
  }
  assert.match(launch, /profileKind:\s*['"]full_access['"]/);
  assert.doesNotMatch(launch, /normalConfiguration:\s*true/);
});

test('capacity, refusal, and Problem have three distinct semantic tones', () => {
  const home = functionSource('_apolloAgentSessionRenderHome');
  const refusal = functionSource('_apolloAgentSessionRenderRefusal');
  const problem = functionSource('_apolloAgentSessionRenderProblem');
  assert.match(home, /apollo-as-state-capacity/);
  assert.match(home, /nothing went wrong/);
  assert.match(refusal, /apollo-as-state-refusal/,
    'gate refusal must use its amber state class');
  assert.match(refusal, /launch gate working, not an error/i);
  assert.match(problem, /apollo-as-state-problem/,
    'non-gate failures must use the red Problem state class');
  assert.match(problem, /Something(?:&apos;|&#39;|')s wrong|Nothing was started|projects are untouched/i);
  assert.doesNotMatch(problem, /apollo-as-state-refusal/);

  assert.match(dashboardCss, /\.apollo-as-state-capacity\s*\{[^}]*(?:#eeece7|var\(--surface-container\)|var\(--theme-longtail-b8ea59af77\))/s);
  assert.match(dashboardCss, /\.apollo-as-state-refusal[\s\S]*var\(--primary\)/);
  assert.match(dashboardCss, /\.apollo-as-state-problem[\s\S]*var\(--error\)/);
});

test('end receipts, deletion, and Pipeline provenance preserve backend-owned strings', () => {
  const endLimitations = [
    'Ending this Session does not undo changes already made to the project.',
    'It does not reverse commands the agent already ran, or their effects on other systems.',
    'It does not remove anything you copied to the clipboard or saved to a file.',
    'Full Access may have started processes or services outside this Session. Orbit ends only the process it owns and cannot end those.',
  ];
  const endReceipt = functionSource('_apolloAgentSessionRenderEndReceipt');
  assert.match(endReceipt, /limitations\.map|receipt\.limitations/,
    'the receipt must render the backend limitations without rewriting them');
  for (const line of endLimitations) {
    assert.ok(dashboardSource.includes(line) || /limitations\.map|receipt\.limitations/.test(endReceipt),
      `end limitation must be rendered verbatim: ${line}`);
  }

  assert.ok(dashboardSource.includes(BEST_EFFORT_DELETION_CLAIM),
    'the exact best-effort deletion claim must appear in deletion/return UI');
  for (const label of Object.values(PROVENANCE_LABELS)) {
    assert.ok(dashboardSource.includes(label), `missing exact provenance label: ${label}`);
  }

  const pipelineOpen = functionSource('_apolloAgentSessionOpenPipeline');
  const candidateState = functionSource('_apolloAgentSessionRenderCandidateState');
  assert.match(pipelineOpen, /setup\?\.provenance(?:Labels)?/,
    'direct-session provenance should prefer the backend setup contract');
  assert.match(candidateState, /candidate\.provenanceLabel/,
    'candidate provenance should prefer the backend candidate DTO');
});

test('Pipeline candidate UI covers the complete single-use transfer lifecycle', () => {
  const prepare = functionSource('_apolloAgentSessionOpenCandidateSheet');
  assert.match(prepare, /value="dispatch_time_policy" checked/,
    'dispatch-time policy must be the safe default when no exact commit is proved');
  assert.match(prepare, /value="exact_commit"[^>]*\$\{exactCommit \? '' : 'disabled'\}/,
    'exact-commit selection must be unavailable until the backend supplies an exact identity');
  assert.doesNotMatch(prepare, /chrome\?\.projectId/,
    'Pipeline destination must not be guessed from Session chrome');
  assert.match(functionSource('_apolloAgentSessionCandidateDefaultProject'), /selectedProject|sessions/,
    'the destination may be prefilled only from the explicit setup selection or Session record');

  const review = functionSource('_apolloAgentSessionOpenCandidateApprovalSheet');
  assert.match(review, /Exact prompt bytes/);
  assert.match(review, /<pre[^>]*><code>\$\{_apolloAgentSessionEscape\(content\)\}<\/code><\/pre>/,
    'the approval subject must be rendered as a non-editable exact-byte preview');
  for (const field of ['Goes to', 'Runs as', 'Which code it runs against']) assert.match(review, new RegExp(field));
  assert.match(review, /Approving is single-use\. It sends once/);
  assert.match(review, /auto-run settings can't approve this for you/);
  assert.match(review, /candidate\.executionModeLabel/,
    'the approval sheet should prefer the backend plain-English execution label');
  assert.match(review, /executionMode === 'default' \? 'Project default'/,
    'the internal default execution value must be translated for users');

  const state = functionSource('_apolloAgentSessionRenderCandidateState');
  for (const copy of [
    'Review and approve',
    'Send to the Pipeline',
    'waiting on the Pipeline',
    'Pipeline ownership confirmed',
    'Resolve this',
    'Review and approve again',
    "There's no Pipeline item from this transfer",
    'Tedious on purpose',
  ]) assert.match(state, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const action = functionSource('_apolloAgentSessionCandidateAction');
  assert.match(action, /\/candidates\/\$\{encodeURIComponent\(candidateId\)\}\/\$\{action\}/);
  assert.match(functionSource('_apolloAgentSessionApproveCandidate'), /'approve'/);
  assert.match(functionSource('_apolloAgentSessionSendCandidate'), /'transfer'/);
  assert.match(functionSource('_apolloAgentSessionResolveCandidate'), /'resolve'/);
  assert.match(functionSource('_apolloAgentSessionRefreshCandidate'), /method:\s*['"]POST['"]|await fetch/);
});

test('desktop owner-link loss blocks the lease and a fresh attach restores only its own viewer', () => {
  const sockets = [];
  const output = [];
  const state = { term: { write: text => output.push(text), reset() {} }, ws: null };
  const context = vm.createContext({
    _apolloAgentSessionState: state,
    WebSocket: class { constructor() { sockets.push(this); } close() { this.closed = true; } },
    _apolloAgentSessionResetConnectionState: () => { state.ended = false; state.ownerLinkLost = false; },
    _apolloAgentSessionLoadCandidates() {}, _apolloAgentSessionWsUrl: () => 'fixture',
    _apolloAgentSessionApplyChrome() {}, _apolloAgentSessionPaintFooterModel() {},
    _apolloAgentSessionConvActive: () => false,
    _apolloAgentSessionSetInputMode: mode => { state.inputMode = mode; },
  });
  vm.runInContext(functionSource('_apolloAgentSessionConnect'), context);
  context._apolloAgentSessionConnect('one');
  const frame = value => sockets.at(-1).onmessage({ data: JSON.stringify(value) });
  frame({ type: 'attached', hasLease: true, chrome: { channelMode: 'pty' } });
  assert.equal(state.hasLease, true);
  frame({ type: 'node-unreachable' });
  assert.equal(state.hasLease, false);
  assert.equal(state.ended, false, 'link loss must not invent an exit');
  assert.match(output.at(-1), /delivery is unconfirmed/);
  frame({ type: 'lease', hasLease: true });
  assert.equal(state.hasLease, false, 'lease frames cannot override loss without reattach');
  frame({ type: 'attached', hasLease: true, stale: false, chrome: { channelMode: 'pty' } });
  assert.equal(state.hasLease, true);
  context._apolloAgentSessionConnect('one');
  assert.equal(sockets[0].closed, true);
  assert.equal(sockets[0].onmessage, null);
  frame({ type: 'attached', hasLease: true, stale: true, chrome: { channelMode: 'pty' } });
  assert.equal(state.hasLease, false);
  assert.match(output.at(-1), /Start a new Session/);
});

test('recorded return renders delivered bytes read-only and closes the hidden live viewer', async () => {
  const writes = [];
  const state = { ws: { close() { this.closed = true; } }, term: null };
  const oldSocket = state.ws;
  const host = { appendChild() {} };
  let html = '';
  let detail = { return: { grade: 'recorded_restart', recovery: { format: 'ansi', content: 'saved screen', readOnly: true } }, process: { state: 'ended' } };
  const context = vm.createContext({
    _apolloAgentSessionState: state,
    fetch: async () => ({ json: async () => ({ session: detail }) }),
    _apolloAgentSessionEscape: text => String(text),
    _apolloAgentSessionRenderWorkspace: value => { html = value; },
    document: { getElementById: () => host },
    Terminal: class {
      constructor(options) { assert.equal(options.disableStdin, true); }
      open() {} write(bytes) { writes.push(bytes); } dispose() {}
    },
  });
  vm.runInContext(functionSource('_apolloAgentSessionOpenReturn'), context);
  await context._apolloAgentSessionOpenReturn('one', 'recorded_restart');
  assert.equal(oldSocket.closed, true);
  assert.equal(state.ws, null);
  assert.equal(state.hasLease, false);
  assert.deepEqual(writes, ['saved screen']);
  detail = { return: { grade: 'recorded_restart', recovery: null }, process: { state: 'ended' } };
  await context._apolloAgentSessionOpenReturn('one', 'recorded_restart');
  assert.match(html, /This Session cannot accept input/);
  assert.doesNotMatch(html, /Read the saved recording/);
  assert.deepEqual(writes, ['saved screen'], 'a metadata-only server grade cannot render nonexistent content');
});

test('history, four return grades, and recording controls are present and honest', () => {
  const history = functionSource('_apolloAgentSessionRenderHistory');
  for (const copy of ['Session history', 'Never recorded', 'nothing to search or save']) {
    assert.match(history, new RegExp(copy, 'i'));
  }
  assert.match(history, /Searching only the sessions that were recorded/i);

  const returns = functionSource('_apolloAgentSessionOpenReturn');
  for (const copy of [
    'Read the saved recording',
    "There's nothing to come back to",
    'This Session cannot accept input',
    'Deleted',
  ]) assert.match(returns, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  assert.match(returns, /live_supervisor_reattach/,
    'live supervisor reattach must be recognized and bypass a false restart screen');

  const setup = functionSource('_apolloAgentSessionRenderSetup');
  assert.match(setup, /recordingDisclosure\?\.message/);
  assert.match(setup, /This Session will not be recorded/);
  assert.match(agentUiSource, /Stop recording/);
  assert.doesNotMatch(agentUiSource, /Start recording/i,
    'capture may stop mid-Session but can never start again in the same epoch');
  assert.match(functionSource('_apolloAgentSessionStopRecording'), /type:\s*['"]stop-recording['"]/);
});

test('#7340 — empty session pages stay plain and do not repeat agent availability', () => {
  const home = functionSource('_apolloAgentSessionRenderHome');
  assert.match(home, /No sessions running\./);
  assert.match(home, /class="apollo-as-empty-plain"/);
  assert.match(home, /class="apollo-as-inline-link"[^>]*>New session<\/button>/);
  assert.doesNotMatch(home, /Let an agent do the work|Start Claude Code|Start your first session|What can it reach\?|Claude Code is the only agent available today/);
  assert.doesNotMatch(home, /apollo-as-empty-icon|apollo-as-state-empty|apollo-as-empty(?:[\s"']|$)/);

  const history = functionSource('_apolloAgentSessionRenderHistory');
  assert.match(history, /No past sessions\./);
  assert.doesNotMatch(history, /No Session history yet\. New Sessions are recorded by default/);
});



test('#7052 — the six input surfaces are driven by the broker, not inferred', () => {
  const copy = dashboardSource.slice(
    dashboardSource.indexOf('const _APOLLO_AGENT_SESSION_INPUT_MODE_COPY'),
    dashboardSource.indexOf('const _APOLLO_AGENT_SESSION_MODE_NOTICE'),
  );
  for (const mode of ['composer_ready', 'raw', 'private_input', 'auth_blocked', 'input_blocked', 'ended']) {
    assert.ok(copy.includes(`${mode}:`), `missing an input surface for ${mode}`);
  }
  // Verbatim from as-input.jsx, with the one adaptation the structured channel forces.
  assert.ok(copy.includes("The composer isn't available for this session, so your keystrokes go to the agent's terminal as you type them — no send button, no editing before it lands."));
  assert.ok(copy.includes("Type it straight into the terminal. Orbit stopped recording before this prompt appeared and won't start again for the rest of this session."));
  assert.ok(copy.includes("The agent's own sign-in went away, so Orbit won't pass your typing to it. Nothing was sent."));
  assert.ok(copy.includes('Recording also stopped, permanently, at the moment sign-in was lost.'));

  const effective = functionSource('_apolloAgentSessionEffectiveInputMode');
  assert.match(effective, /_apolloAgentSessionState\.inputMode/,
    'the renderer must READ the broker mode rather than infer every state');
  const paint = functionSource('_apolloAgentSessionPaintConvState');
  assert.match(paint, /composer\.hidden = degraded/,
    'the composer is hidden in a degraded mode, never shown disabled');
  const setMode = functionSource('_apolloAgentSessionSetInputMode');
  assert.match(setMode, /modeNotices\.push/);
  assert.match(setMode, /padStart\(2, '0'\)/, 'the mode-change notice is timestamped');
});

test('#7211 — every new launch clears the previous Session connection state', () => {
  const reset = functionSource('_apolloAgentSessionResetConnectionState');
  const context = vm.createContext({
    _apolloAgentSessionState: {
      sessionId: 'ended-session', inputMode: 'ended', modeNotices: [{ mode: 'ended' }],
      ended: true, pendingSendText: 'stale message',
    },
  });
  vm.runInContext(reset, context);
  context._apolloAgentSessionResetConnectionState('fresh-session');
  assert.equal(context._apolloAgentSessionState.sessionId, 'fresh-session');
  assert.equal(context._apolloAgentSessionState.inputMode, null);
  assert.equal(context._apolloAgentSessionState.modeNotices.length, 0);
  assert.equal(context._apolloAgentSessionState.ended, false);
  assert.equal(context._apolloAgentSessionState.pendingSendText, null);
  assert.match(functionSource('_apolloAgentSessionLaunchIn'), /_apolloAgentSessionResetConnectionState\(\)/);
  assert.match(functionSource('_apolloAgentSessionOpenExisting'), /_apolloAgentSessionResetConnectionState\(sessionId\)/);
});

test('#7052 — the artifacts rail exists, with its verbatim empty state', () => {
  const rail = functionSource('_apolloAgentSessionArtifactsRailHtml');
  const toggle = functionSource('_apolloAgentSessionToggleArtifacts');
  assert.match(rail, /class="apollo-as-artifacts"/);
  assert.match(rail, /Ctrl\+Shift\+A/);
  const paint = functionSource('_apolloAgentSessionPaintArtifacts');
  assert.ok(paint.includes('Artifacts will appear here as we work.'),
    'the STRINGS.md-designated empty state must be verbatim');
  assert.match(paint, /Changed in /);
  assert.match(paint, /Checks/);
  assert.match(paint, /apollo-as-art-provenance/, 'the provenance card belongs in the rail');
  assert.match(functionSource('_apolloAgentSessionGlobalKeys'), /_apolloAgentSessionToggleArtifacts/);
  assert.match(dashboardCss, /\.apollo-as-artifacts\s*\{[^}]*320px/s);
  assert.doesNotMatch(toggle, /apolloArtifacts(?:TogglePanel|RequestOpen|ClosePanel)|apolloArtifacts\.togglePanel/,
    'the inline agent-session rail must not duplicate the separate Apollo artifacts IPC toggle');
});

test('#7052 — history search and Save as… are wired, not decorative', () => {
  const history = functionSource('_apolloAgentSessionRenderHistory');
  assert.match(history, /_apolloAgentSessionHistorySearch\(this\.value\)/,
    'the search field must call something');
  assert.match(history, /_apolloAgentSessionOpenSaveAs/, 'Save as… must call something');
  const search = functionSource('_apolloAgentSessionHistorySearch');
  assert.match(search, /\/search\?q=/);
  const run = functionSource('_apolloAgentSessionRunSaveAs');
  assert.match(run, /save-as/);
  assert.match(run, /state: 'ambiguous'/,
    'a transport failure is unknown, so it is ambiguous rather than an error');
  const states = dashboardSource.slice(
    dashboardSource.indexOf('const _APOLLO_AGENT_SESSION_SAVE_AS_STATES'),
    dashboardSource.indexOf('function _apolloAgentSessionOpenSaveAs'),
  );
  for (const state of ['published', 'ambiguous', 'error']) {
    assert.ok(states.includes(`${state}: {`), `missing Save As state: ${state}`);
  }
  assert.ok(states.includes('Orbit could not confirm this was written'),
    'ambiguous must never be dressed as success');
  const rename = functionSource('_apolloAgentSessionRenameKey');
  assert.match(rename, /'Enter'/);
  assert.match(rename, /'Escape'/);
});

test('#7052 — the refusal screen names the folder anomaly in plain English', () => {
  const table = dashboardSource.slice(
    dashboardSource.indexOf('const _APOLLO_AGENT_SESSION_IDENTITY_ANOMALIES'),
    dashboardSource.indexOf('function _apolloAgentSessionIdentityAnomaly'),
  );
  for (const key of ['renamed', 'substituted', 'volume_changed', 'link_introduced',
    'missing', 'not_a_directory', 'mapping_changed']) {
    assert.ok(table.includes(`${key}: {`), `missing a translation for ${key}`);
  }
  assert.ok(table.includes('A different folder is sitting at that path now. It is not the folder you agreed to.'));
  const refusal = functionSource('_apolloAgentSessionRenderRefusal');
  assert.ok(refusal.includes("A path on its own is never proof. Orbit checks the folder's identity before it starts, before it accepts your first keystroke, and again whenever you come back."));
  assert.ok(refusal.includes('This is the launch gate working, not an error. Nothing is broken.'));
  assert.match(refusal, /Correct the folder/);
  assert.doesNotMatch(refusal, /Confirm Project Access again/,
    'Project Access is not offered, so its remedy must not be either');
});


test('#7631 — a live Session is merged into the sidebar before the empty copy can render', () => {
  const unified = functionSource('_apolloAgentSessionUnifiedRows');
  const context = vm.createContext({
    Date,
    String,
    Object,
    Array,
    _apolloPendingNewChat: false,
    _apolloConvoId: null,
    _apolloHasConversation: () => false,
    _apolloAgentSessionState: {
      sessions: [{ sessionId: 'live-1', projectId: 'orbit', agentId: 'codex', agentLabel: 'Codex CLI', alive: true }],
      history: [],
      needsYouQueueRowIds: new Set(),
    },
  });
  for (const name of ['_apolloAgentSessionStoredTitles', '_apolloAgentSessionStoredSidebarState', '_apolloAgentSessionDisplayAgentLabel']) {
    vm.runInContext(functionSource(name), context);
  }
  vm.runInContext(unified, context);
  const rows = vm.runInContext('_apolloAgentSessionUnifiedRows()', context);
  assert.equal(rows.filter(row => row.kind === 'agent').map(row => row.id).join(','), 'live-1');

  const repaint = functionSource('_apolloAgentSessionRepaintSidebar');
  assert.match(repaint, /available === true/);
  assert.match(repaint, /sessionsRequested/);
  assert.match(repaint, /_apolloAgentSessionLoadSessions\(\)/);
  const launch = functionSource('_apolloAgentSessionLaunchIn');
  assert.match(launch, /sessions-refresh-after-launch/);
});




test('the raw terminal canvas contains no trusted controls, and no conversation is parsed out of it', () => {
  const launch = functionSource('_apolloAgentSessionLaunchIn');
  assert.match(launch, /<div class="apollo-as-terminal-wrap"><div id="apollo-as-terminal"><\/div><\/div>/,
    'raw canvas must be a dedicated empty terminal host');
  const applyChrome = functionSource('_apolloAgentSessionApplyChrome');
  assert.match(applyChrome, /body\.insertBefore\(chromeHost,\s*body\.firstChild\)/,
    'trusted session chrome must be outside, and before, the terminal canvas');
  assert.doesNotMatch(applyChrome, /querySelector\(['"]#apollo-as-terminal['"]\)[\s\S]*append|appendChild\([^)]*chromeHost/);

  // WHAT THIS TEST USED TO SAY, AND WHY IT CHANGED. Until the structured channel
  // existed, a conversation surface could only have been produced by parsing terminal
  // bytes — so this test banned the whole vocabulary of one (tool cards, "Allow once",
  // agent prose) outright. That ban has done its job and is now wrong: the conversation
  // is built from governed events, and banning the words would ban the feature.
  //
  // What survives is the property the ban was protecting. A conversation must never be
  // derived from terminal output, and it must never be shown for a Session that has no
  // structured channel to build it from.
  // Deliberately excludes MountConversation, which legitimately DISPOSES a terminal —
  // the point is that nothing which BUILDS the conversation ever reads one.
  const conversationFunctions = [
    'PaintConversation', 'ConvItemHtml', 'ToolCardHtml',
    'AskCardHtml', 'PaintConvBand', 'PaintConvState',
  ].map(name => functionSource('_apolloAgentSession' + name)).join(String.fromCharCode(10));

  assert.doesNotMatch(conversationFunctions, /frame[.]data|\bterm[.]|xterm/i,
    'the conversation surface must never read terminal bytes');
  assert.doesNotMatch(conversationFunctions, /\.match\(|\.exec\(|new RegExp/,
    'a conversation assembled by regular expressions is the mis-parse this design forbids');

  // The surface is mounted only where the channel says so, and the channel is READ.
  const connect = functionSource('_apolloAgentSessionConnect');
  assert.match(connect, /chrome\?\.channelMode === 'structured'/,
    'the channel must be read from the chrome, never inferred from what arrives');
  const mount = functionSource('_apolloAgentSessionMountConversation');
  assert.match(mount, /_apolloAgentSessionState\.term = null/,
    'a conversation Session must not keep an addressable terminal');

  // Two rules the approval card cannot opt out of.
  const askCard = functionSource('_apolloAgentSessionAskCardHtml');
  assert.match(askCard, /const ask = item\.ask/,
    'the card must be built from the ask frame Orbit answers from, and nothing else');
  assert.doesNotMatch(askCard, /toolUses|blocks/,
    'a tool_use block must never become an approval card');
  const answer = functionSource('_apolloAgentSessionAnswerAsk');
  assert.match(answer, /\{\s*type:\s*'permission-answer',\s*requestId,\s*decision\s*\}/,
    'an answer carries requestId and decision and nothing else — there is no field for the subject');
  // Orbit holds no permission policy, so the card offers exactly two answers and no
  // way to record one for later. A third button would need a wire decision the broker
  // refuses, which is how the previous version of this feature became a lie.
  assert.doesNotMatch(askCard, /allow_for_session|broaderGrantAvailable|Allow for this chat/,
    'a decision Orbit cannot hold must not be offered');
  assert.match(askCard, /'allow'\)">Allow</,
    'the affirmative answer is a plain one-time allow');
});


// ── #6988: rediscovery, edit, discard, expiry, disclosure in the renderer ──

test('the renderer rediscovers candidates from the server rather than from memory', async () => {
  const loader = functionSource('_apolloAgentSessionLoadCandidates');
  assert.match(loader, /\/candidates`/, 'the list route must be the source of truth');
  assert.doesNotMatch(loader, /candidates\/\$\{/, 'rediscovery must list, not guess an id');

  const requested = [];
  const context = vm.createContext({
    _apolloAgentSessionState: { sessionId: null, candidate: null, candidates: [] },
    fetch: async (url) => {
      requested.push(url);
      return {
        ok: true,
        json: async () => ({
          ok: true,
          candidates: [
            { candidateId: 'c-2', state: 'transfer_error' },
            { candidateId: 'c-1', state: 'draft' },
          ],
          current: { candidateId: 'c-2', state: 'transfer_error' },
        }),
      };
    },
  });
  vm.runInContext(functionSource('_apolloAgentSessionLoadCandidates'), context);
  const current = await context._apolloAgentSessionLoadCandidates('session-9');
  assert.equal(requested[0], '/api/agent-sessions/session-9/candidates');
  // A transfer_error candidate blocks transcript deletion, so it must survive a reload.
  assert.equal(current.state, 'transfer_error');
  assert.equal(context._apolloAgentSessionState.candidate.candidateId, 'c-2');
  assert.equal(context._apolloAgentSessionState.candidates.length, 2);

  assert.match(functionSource('_apolloAgentSessionConnect'), /_apolloAgentSessionLoadCandidates\(/,
    'opening a Session must load its candidates');
  assert.match(functionSource('_apolloAgentSessionOpenPipeline'), /await _apolloAgentSessionLoadCandidates\(/,
    'opening the Pipeline handoff view must load candidates from the server');
});

test('edit and discard are user-operated, and refusals are shown plainly', () => {
  const editSheet = functionSource('_apolloAgentSessionOpenCandidateEditSheet');
  for (const field of ['Exact prompt bytes', 'Goes to', 'Which code it runs against']) {
    assert.match(editSheet, new RegExp(field), 'the edit sheet must reuse the prepare sheet fields');
  }
  assert.match(editSheet, /apollo-as-candidate-content"[^>]*>\$\{_apolloAgentSessionEscape\(content\)\}/,
    'the edit sheet must be prefilled with the current bytes');
  assert.match(editSheet, /Editing cancels any approval/);

  const edit = functionSource('_apolloAgentSessionEditCandidate');
  assert.match(edit, /'edit'/);
  assert.match(edit, /_apolloAgentSessionOpenCandidateApprovalSheet\(\)/,
    'after an edit the approval sheet must reopen against the fresh candidate');

  assert.match(functionSource('_apolloAgentSessionApproveCandidate'), /candidate\?\.previewDigest/,
    'approval must send the current DTO digest, never a remembered one');

  const discard = functionSource('_apolloAgentSessionDiscardCandidate');
  assert.match(discard, /\/discard`/);
  assert.match(discard, /confirm\(/, 'discard must ask once');
  assert.match(discard, /data\?\.message/, 'a refusal must be shown as the words the server sent');

  const state = functionSource('_apolloAgentSessionRenderCandidateState');
  assert.match(state, /_apolloAgentSessionOpenCandidateEditSheet\(\)/);
  assert.match(state, /_apolloAgentSessionDiscardCandidate\(\)/);
  assert.match(state, /editAction = '[^']*>Edit</, 'the edit action must be labelled Edit');
  assert.match(state, /discardAction = '[^']*>Discard</, 'the discard action must be labelled Discard');
  assert.match(state, /draft: `[^`]*\$\{editAction\}\$\{discardAction\}/s, 'a draft must offer edit and discard');
  assert.match(state, /approved: `[^`]*\$\{discardAction\}/s, 'an approved candidate must offer discard');
});

test('the disclosed expiry and the direct-edits disclosure come from the backend', () => {
  const state = functionSource('_apolloAgentSessionRenderCandidateState');
  assert.match(state, /candidate\.expiresAtLabel/,
    'the expiry disclosure must be the backend label, not a date formatted here');
  assert.doesNotMatch(state, /toLocaleDateString/, 'the renderer must not phrase the retention claim itself');

  const approvalSheet = functionSource('_apolloAgentSessionOpenCandidateApprovalSheet');
  assert.match(approvalSheet, /candidate\.directEditsDisclosure/);
  assert.match(approvalSheet, /setup\?\.provenance\?\.directEditsDisclosure/);
  assert.equal(dashboardSource.includes(DIRECT_EDITS_DISCLOSURE), false,
    'the disclosure sentence must be served, never retyped in dashboard.html');
});

test('the renderer never supplies a destination configuration revision', () => {
  for (const name of ['_apolloAgentSessionPrepareCandidate', '_apolloAgentSessionEditCandidate']) {
    assert.doesNotMatch(functionSource(name), /destinationConfigRevision/,
      `${name} must leave the configuration revision to the server`);
  }
});

function installAvailabilityHarness(overrides = {}) {
  const button = { hidden: false };
  const sheets = [];
  const apolloCalls = [];
  const closed = [];
  const timers = [];
  let prefetchCalls = 0;
  const context = vm.createContext({
    document: {
      getElementById: id => id === 'apollo-agent-session-toggle' ? button : (id === 'apollo-as-modal-host' ? { id } : null),
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ surfaces: [] }) }),
    _apolloAgentSessionState: { available: null, setup: null, availabilityRetryTimer: 0, availabilityRetryAttempt: 0 },
    _APOLLO_AGENT_SESSION_AVAILABILITY_BACKOFF_MS: [1000, 3000, 10000],
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      const index = timers.findIndex(timer => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    _apolloAgentSessionPrefetchSetup: async () => {
      prefetchCalls += 1;
      throw new Error('setup prefetch failed');
    },
    _apolloAgentSessionOpenSetup: () => {
      sheets.push({
        available: context._apolloAgentSessionState.available,
        notice: context._apolloAgentSessionStartupNoticeHtml(),
      });
    },
    _apolloAgentSessionCloseSetup: () => { closed.push(true); },
    apolloNewChat: () => { apolloCalls.push(true); },
    ...overrides,
  });
  for (const name of [
    '_apolloAgentSessionClearAvailabilityRetry',
    '_apolloAgentSessionScheduleAvailabilityRetry',
    '_apolloAgentSessionSetEntryVisibility',
    '_apolloAgentSessionStartupNoticeHtml',
    '_apolloAgentSessionRetryAvailability',
    '_apolloAgentSessionProbeAvailability',
    '_apolloAgentSessionNewChat',
  ]) {
    vm.runInContext(functionSource(name), context);
  }
  return { context, button, sheets, apolloCalls, closed, timers, prefetchCalls: () => prefetchCalls };
}

test('#7378 — setup prefetch reject is not cached as unavailable and New chat opens a retry sheet', async () => {
  let prefetchCalls = 0;
  const { context, button, sheets, apolloCalls } = installAvailabilityHarness({
    _apolloAgentSessionPrefetchSetup: async () => {
      prefetchCalls += 1;
      if (prefetchCalls === 1) throw new Error('setup prefetch failed');
      return { setup: { ok: true } };
    },
  });

  await context._apolloAgentSessionNewChat();
  assert.equal(context._apolloAgentSessionState.available, null);
  assert.equal(button.hidden, false);
  assert.equal(apolloCalls.length, 0);
  assert.ok(sheets.some(sheet => /Agent Sessions are still starting up\. Retry\./.test(sheet.notice)));
  assert.ok(sheets.some(sheet => /onclick="_apolloAgentSessionRetryAvailability\(\)"/.test(sheet.notice)));

  await context._apolloAgentSessionNewChat();
  assert.equal(context._apolloAgentSessionState.available, true);
  assert.equal(button.hidden, false);
  assert.equal(apolloCalls.length, 0);
  const last = sheets[sheets.length - 1];
  assert.equal(last.available, true);
  assert.equal(last.notice, '');
  assert.match(dashboardCss, /\.apollo-as-startup-notice\s*\{/);
  assert.match(functionSource('_apolloAgentSessionRenderSetup'), /_apolloAgentSessionStartupNoticeHtml\(\)/);
});


test('#7378 — 5xx and network failures leave available=null, keep the button, and retry 1s/3s/10s', async () => {
  const { context, button, timers } = installAvailabilityHarness({
    fetch: async () => ({ ok: false, status: 503, json: async () => ({ error: 'warming' }) }),
  });

  assert.equal(await context._apolloAgentSessionProbeAvailability({ force: true }), null);
  assert.equal(button.hidden, false);
  assert.equal(context._apolloAgentSessionState.available, null);
  assert.equal(timers[0]?.ms, 1000);

  await timers.shift().fn();
  assert.equal(context._apolloAgentSessionState.available, null);
  assert.equal(button.hidden, false);
  assert.equal(timers[0]?.ms, 3000);

  await timers.shift().fn();
  assert.equal(timers[0]?.ms, 10000);

  const network = installAvailabilityHarness({
    fetch: async () => { throw new Error('network down'); },
  });
  assert.equal(await network.context._apolloAgentSessionProbeAvailability({ force: true }), null);
  assert.equal(network.button.hidden, false);

  const vis = { hidden: true };
  const visContext = vm.createContext({
    document: { getElementById: () => vis },
  });
  vm.runInContext(functionSource('_apolloAgentSessionSetEntryVisibility'), visContext);
  visContext._apolloAgentSessionSetEntryVisibility(null);
  assert.equal(vis.hidden, false);
  visContext._apolloAgentSessionSetEntryVisibility(true);
  assert.equal(vis.hidden, false);
  visContext._apolloAgentSessionSetEntryVisibility(false);
  assert.equal(vis.hidden, true);

  assert.match(functionSource('_apolloAgentSessionNewChat'), /force:\s*true/);
  assert.match(functionSource('_apolloAgentSessionProbeAvailability'), /status === 404/);
  assert.match(dashboardSource, /_APOLLO_AGENT_SESSION_AVAILABILITY_BACKOFF_MS = \[1000, 3000, 10000\]/);
});

// The foundation_mcp step must never name a control it does not render, and every
// chat-surface branch must leave the user a real, visible way to advance.
//
// Live failure: a user who answered "a terminal" got copy telling them to "use
// **Skip MCP setup** below" -- but that button only exists inside the draggable MCP
// guide card (apollo-mcpguide), which _emitMcpGuideCardIf only emitted for
// chatSurface === 'connector'. A terminal user saw text pointing at a control that
// was never on screen, with no way to advance, until they guessed to type "Skip MCP
// setup" as a chat message. The 'apollo' branch had the same exposure (it referenced
// "the MCP card", also never emitted for it).
//
// The fix (#6962) makes copy and card-visibility structurally inseparable: both are
// derived from ONE table (FOUNDATION_MCP_BRANCHES), keyed by chat surface, so a
// future edit that adds/renames a branch cannot desynchronise the two again. It also
// rewrote the terminal/apollo copy for Agent Sessions (context/handoff-agent-sessions.md):
// MCP is only for an external client reaching into Orbit, so a user already in a
// terminal or already talking to Apollo was never missing anything MCP provides.
// Both branches instead get a real always-visible "Skip this step" control
// (dashboard.html's generic onboarding skip button, extended to foundation_mcp for
// non-connector surfaces) and are told where to find the MCP address later.
//
// src/server.js is ~75k lines and boots a server on import, so this file uses source
// assertions rather than importing it directly (same technique as
// tests/apollo-onboarding-keyless-provider.test.mjs). Comments are stripped before
// every source assertion: a naive substring search has twice produced a false result
// in this repo by matching explanatory prose instead of code (see
// tests/qubic-build-terminal-capture.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const serverSource = readFileSync(join(HERE, '..', 'src', 'server.js'), 'utf8');
const serverCode = stripComments(serverSource);
const dashboardSource = readFileSync(join(HERE, '..', 'src', 'dashboard.html'), 'utf8');

function extractBlock(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} not found in src/server.js`);
  const end = serverSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${endMarker} not found after ${startMarker}`);
  return serverSource.slice(start, end);
}

// The frozen object that owns the inline skip control's label. The branch copy
// INTERPOLATES this label rather than retyping it, which is the whole point: a rename
// moves the copy and the button together or not at all.
function skipCardLabel() {
  const m = /const FOUNDATION_MCP_SKIP_CARD = Object\.freeze\(\{\s*label: '([^']+)',\s*sub: '([^']*)',\s*\}\);/.exec(serverCode);
  assert.ok(m, 'FOUNDATION_MCP_SKIP_CARD must be a frozen object literal with a label and a sub');
  return { label: m[1], sub: m[2] };
}

// Parse the branch table into { name, showGuideCard, skipCard, text } records with the
// label interpolation resolved exactly as it resolves at runtime. Comments are stripped
// first so the parser never has to anticipate prose inside the object literal — and can
// never match prose instead of code either.
function parseBranches() {
  const tableBlock = stripComments(extractBlock('const FOUNDATION_MCP_BRANCHES = {', 'function _foundationMcpBranchText(chatSurface) {'));
  const { label } = skipCardLabel();
  const branchRe = /(\w+):\s*\{\s*showGuideCard:\s*(true|false),\s*skipCard:\s*(null|FOUNDATION_MCP_SKIP_CARD),\s*text:\s*`([\s\S]*?)`,\s*\},/g;
  const branches = [];
  let m;
  while ((m = branchRe.exec(tableBlock))) {
    branches.push({
      name: m[1],
      showGuideCard: m[2] === 'true',
      skipCard: m[3] === 'null' ? null : m[3],
      rawText: m[4],
      text: m[4].split('${FOUNDATION_MCP_SKIP_CARD.label}').join(label),
    });
  }
  assert.equal(branches.length, 3, 'expected exactly three chat-surface branches (connector, terminal, apollo)');
  assert.deepEqual(branches.map((b) => b.name).sort(), ['apollo', 'connector', 'terminal']);
  return branches;
}

// The message-stream renderer and the Artifacts-panel progress card are different
// places. #7042 was the copy saying "below" while the only control lived in the panel,
// so several assertions below need to tell the two bodies apart.
function progressCardBody() {
  return stripComments(extractDashBlock('function _apolloRenderOnboardingProgressCard(artifact) {', '\nasync function apolloDismissGuidedOnboarding('));
}

function extractDashBlock(startMarker, endMarker) {
  const start = dashboardSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} not found in src/dashboard.html`);
  const end = dashboardSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${endMarker} not found after ${startMarker}`);
  return dashboardSource.slice(start, end);
}

// ── 1. Copy and card-visibility are ONE decision, not two independent strings ──

test('_foundationMcpBranchText and _emitMcpGuideCardIf both derive from the same FOUNDATION_MCP_BRANCHES table', () => {
  const tableBlock = extractBlock('const FOUNDATION_MCP_BRANCHES = {', 'function _emitMcpGuideCardIf(narratedStep, chatSurface) {');
  assert.match(stripComments(tableBlock), /function _foundationMcpBranchText\(chatSurface\) \{\s*return FOUNDATION_MCP_BRANCHES\[chatSurface\]\?\.text/,
    '_foundationMcpBranchText must read its copy from the table, not a parallel if/else chain');

  const cardFn = extractBlock('function _emitMcpGuideCardIf(narratedStep, chatSurface) {', '\n  }');
  assert.match(stripComments(cardFn), /FOUNDATION_MCP_BRANCHES\[chatSurface\]\?\.showGuideCard/,
    '_emitMcpGuideCardIf must read its visibility from the SAME table, not a separate literal condition');

  // The old desynchronised shape must be gone: a hardcoded 'connector' string
  // comparison duplicated independently of the copy table is exactly the drift that
  // caused the live bug.
  assert.ok(
    !/if \(narratedStep !== 'foundation_mcp' \|\| chatSurface !== 'connector'\) return;/.test(serverCode),
    'the card-visibility check must no longer be an independent literal comparison',
  );
});

// ── 2. No branch's copy names a control absent from its own table entry ──

test('every FOUNDATION_MCP_BRANCHES entry with showGuideCard:false does not reference the MCP guide card or its "Skip MCP setup" button', () => {
  const branches = parseBranches();

  for (const branch of branches) {
    if (branch.showGuideCard) continue;
    assert.ok(
      !/Skip MCP setup/.test(branch.text),
      `branch '${branch.name}' does not render the MCP guide card, so its copy must not name the "Skip MCP setup" button that lives only inside it`,
    );
    assert.ok(
      !/\bMCP card\b/i.test(branch.text),
      `branch '${branch.name}' does not render the MCP guide card, so its copy must not reference "the MCP card"`,
    );
  }
});

// ── 3. Every branch leaves a real, visible way to advance ──────────────────



// ── 4. "Where to find it later" locations named in the copy actually exist ──

test('Settings -> Account renders a real "Your MCP URL" card (the terminal/apollo copy points here)', () => {
  const dashCode = stripComments(dashboardSource);
  assert.match(dashCode, /_st2SectionLabel\('Your MCP URL', true\)/, 'Settings -> Account must render a "Your MCP URL" section');
  assert.match(dashCode, /_settingsSetSubTab\('account'\)/, 'a "Settings -> Account" navigation target must exist');
});

test('a Guide button at the bottom-right taskbar shell opens the Orbit guide (the terminal/apollo copy points here)', () => {
  const dashCode = stripComments(dashboardSource);
  assert.match(
    dashCode,
    /taskbar-right-shell[\s\S]{0,400}onclick="openOrbitGuide\(event\)"/,
    'a Guide button must exist inside the right-aligned (bottom-right) taskbar shell',
  );
  assert.match(dashCode, /function openOrbitGuide\(/, 'openOrbitGuide must be a real, defined function');
});

// ── 5. Regression: the flagged real-user failure text is gone ──────────────

test('no non-connector branch tells the user to use a button named "Skip MCP setup" (the exact live-user-stranding defect)', () => {
  const terminalBranch = serverSource.slice(
    serverSource.indexOf('terminal: {', serverSource.indexOf('const FOUNDATION_MCP_BRANCHES')),
    serverSource.indexOf('apollo: {', serverSource.indexOf('const FOUNDATION_MCP_BRANCHES')),
  );
  assert.ok(!/Skip MCP setup/.test(terminalBranch), 'the terminal branch must not name the connector-only button');
});

// ── 6. #7042 — the control the copy points at is IN THE CHAT, where the copy says ──
//
// The previous fix tied copy and control together on EXISTENCE and they still drifted
// on PLACEMENT: the only control a non-connector branch could name was the generic
// button dashboard.html appends to the Onboarding Progress card, which renders in the
// right-hand Artifacts panel next to "Stop the tour". The copy said "below", the user
// read that as below the message in the chat, could not find it, and was stranded — the
// fifth time in this codebase that copy named a control the user could not act on.

test('the inline skip control and the sentence that names it come from ONE table entry', () => {
  const { label, sub } = skipCardLabel();
  assert.ok(label.trim(), 'the skip control must have a real label');
  assert.ok(sub.trim(), 'the skip control must have a real sub-label');

  for (const branch of parseBranches()) {
    if (branch.showGuideCard) {
      assert.equal(branch.skipCard, null,
        `branch '${branch.name}' renders the MCP guide card, which carries its own skip — it must not also declare an inline skipCard`);
      continue;
    }
    assert.equal(branch.skipCard, 'FOUNDATION_MCP_SKIP_CARD',
      `branch '${branch.name}' has no guide card, so it must declare the shared inline skip card`);
    // The label must be INTERPOLATED, not retyped. A retyped label is exactly how the
    // two halves drifted before, and a substring match on the resolved text cannot tell
    // the two apart — so assert on the raw source.
    assert.ok(
      branch.rawText.includes('${FOUNDATION_MCP_SKIP_CARD.label}'),
      `branch '${branch.name}' must interpolate FOUNDATION_MCP_SKIP_CARD.label rather than retyping the button's name`,
    );
  }
});

test('the server emits the inline skip card from the SAME table entry that produced the copy', () => {
  const emitter = extractBlock('function _emitMcpSkipCardIf(narratedStep, chatSurface) {', '\n  }\n');
  const code = stripComments(emitter);
  assert.match(code, /FOUNDATION_MCP_BRANCHES\[chatSurface\]\?\.skipCard/,
    '_emitMcpSkipCardIf must read visibility from the branch table, not a separate literal condition');
  assert.match(code, /type: 'apollo-onboarding-step-skip'/,
    'the inline skip card must be broadcast to the chat stream');
  assert.match(code, /card: \{ label: skipCard\.label, sub: skipCard\.sub \}/,
    'the broadcast must carry the label from the table, so the rendered button says what the copy said');

  // One call emits both affordances, so no caller can broadcast the copy and forget the
  // control. _emitMcpGuideCardIf must therefore appear exactly twice in the whole file:
  // its own definition, and the single call inside the wrapper.
  const wrapper = extractBlock('function _emitFoundationMcpControls(narratedStep, chatSurface) {', '\n  }\n');
  assert.match(stripComments(wrapper), /_emitMcpGuideCardIf\(narratedStep, chatSurface\);\s*_emitMcpSkipCardIf\(narratedStep, chatSurface\);/,
    '_emitFoundationMcpControls must emit both affordances together');
  const guideMentions = serverCode.split('_emitMcpGuideCardIf').length - 1;
  assert.equal(guideMentions, 2,
    'the guide card must only be emitted through _emitFoundationMcpControls (definition + one call), so no site can emit one affordance without the other');
});



// ── 7. #7042 — the Agent Session description names affordances that actually exist ──
//
// The old terminal copy said an Agent Session runs "right inside Orbit", which is too
// vague to act on. The replacement walks the real route, so every control it names is
// checked against src/dashboard.html here. Bold spans are the copy's way of naming a
// thing in the UI: each one is either declared prose or must have evidence.

const NON_CONTROL_PROSE = new Set([
  'your own AI',
  'drag the setup file right into that chat',
]);

// name in the copy → the shipped markup that proves it exists, and where.
const CONTROL_EVIDENCE = {
  'Skip MCP setup': [/apolloSkipMcpSetup\(\)">Skip MCP setup for now</, 'the MCP guide card renders "Skip MCP setup for now"'],
  'Skip this step': [/if \(m\._stepSkipCard\) \{/, 'the inline chat card renders the skip button'],
  'Agent Session': [/aria-label="Open Agent Session"/, "Apollo's title bar carries the Agent Session entry button"],
  'New chat': [/class="apollo-as-new-chat" onclick="_apolloAgentSessionOpenSetup\(\)">\s*<span>New chat<\/span>/, 'the Agent Sessions sidebar has a "New chat" button that opens the setup sheet'],
  'Chat with Apollo': [/<strong>Chat with Apollo<\/strong>/, 'the setup sheet offers "Chat with Apollo"'],
  'Agent session': [/<strong>Agent session<\/strong>/, 'the setup sheet offers "Agent session"'],
  'Agent': [/<h2>Agent<\/h2>/, 'the setup sheet has an "Agent" section (the harness pick)'],
  'Conversation': [/<strong>Conversation<\/strong>/, 'the setup sheet offers the Conversation surface'],
  'Terminal': [/<strong>Terminal<\/strong>/, 'the setup sheet offers the Terminal surface'],
  'Agree and start': [/>Agree and start</, 'the setup sheet\'s launch button is "Agree and start"'],
  'Settings → Account': [/_settingsSetSubTab\('account'\)/, 'Settings → Account exists'],
  'Guide': [/function openOrbitGuide\(/, 'the Guide button opens the Orbit guide'],
};




test('no branch claims an Agent Session is recorded, which is off by default', () => {
  // The old terminal copy said "governed and recorded". Recording defaults to off and
  // the setup sheet says so out loud; the copy must not contradict it.
  for (const branch of parseBranches()) {
    assert.ok(!/\brecorded\b/.test(branch.text),
      `branch '${branch.name}' must not promise recording — the setup sheet's own default disclosure is "recording is off for this project"`);
  }
  assert.match(dashboardSource, /This Session will not be recorded: recording is off for this project\./,
    'the shipped default disclosure says recording is off');
});

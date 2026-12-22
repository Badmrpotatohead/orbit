// ============================================================
// Orbit — Agent Sessions conversation-renderer proof
// ============================================================
// The acceptance fixture for the structured-channel conversation surface.
//
// WHAT IT PROVES, and why it needs a real renderer. The fold from wire frames to
// render items is already covered without a browser by
// `tests/agent-sessions-conversation-model.test.mjs`. What that cannot answer is
// whether the SHIPPED page, with the shipped CSS and the shipped socket handler,
// actually renders those items — and whether the trusted controls it draws behave.
// Five properties are only meaningful in a live DOM:
//
//   1. A conversation Session mounts a conversation and NOT a terminal. Structured
//      mode has no byte channel; a terminal on this surface would be a dead canvas.
//   2. Agent-written text cannot create a trusted control. Prose reaches the page as
//      escaped text with two inert inline forms, so an agent that writes a <button>
//      writes characters, not a button. This is the same property the terminal canvas
//      has under I3/I4, asserted in the surface that replaced it.
//   3. An approval card offers exactly two answers and no way to record one for later.
//      Orbit holds no permission policy, so a third button would need a decision the
//      broker refuses — which is how the previous version of this became a lie.
//   4. Answering an ask puts EXACTLY `{type, requestId, decision}` on the wire. There
//      is no field for the subject, because what gets approved is read from Orbit's
//      own record of the ask. A renderer that added one would look identical on screen.
//   5. A fenced epoch actually disables the composer. `input-blocked` is irreversible
//      and a surface that kept accepting typing would be lying about it.
//
// HOW IT AVOIDS FAKING THE THING UNDER TEST.
//   - It loads the REAL dashboard.html, the REAL dashboard.css and the REAL
//     conversation module, and calls the REAL `_apolloAgentSessionOpenExisting`, having
//     swapped `window.WebSocket` for one it can push frames into and read sends from.
//     The handler under test is the shipped handler.
//   - The page is served by a thin proxy that answers `/` from DISK and forwards every
//     other request to the running Orbit. The running Orbit caches dashboard.html at
//     startup, so testing against it directly would test yesterday's page; and an agent
//     session may not restart Orbit (CLAUDE.md, ORBIT PROCESS SAFETY).
//   - The window is created at a real size, so geometry assertions are not vacuous.
//
// RUN IT (Orbit must be running; this attaches to its server, it does not start one):
//   node scripts/run-electron-conversation-proof.mjs
//
// Output: context/audits/agent-sessions-conversation-proof.json

import { app, BrowserWindow } from 'electron';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startFreshDashboardProxy } from './lib/fresh-dashboard-proxy.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const UPSTREAM = process.env.ORBIT_PROOF_UPSTREAM || 'http://127.0.0.1:4853';
const WINDOW_SIZE = { width: 1400, height: 900 };

// Electron on Windows is a GUI subsystem binary: console output does not reliably
// reach a piped parent. Every stage also writes to a trace file so a hang is
// diagnosable instead of silent.
const TRACE = join(process.env.TEMP || '/tmp', 'orbit-conversation-proof-trace.log');
function trace(message) {
  try { appendFileSync(TRACE, `[${new Date().toISOString()}] ${message}\n`); } catch { /* best effort */ }
  console.log(message);
}

// ── The in-page proof ─────────────────────────────────────────────────────────
// Serialised into the page as one function body. It must not close over anything
// from this module's scope — and it must contain NO BACKTICK, not even inside a
// comment: this is a raw template, so the first one ends it and the syntax error
// lands several lines away from the character that caused it.

const IN_PAGE_PROOF = String.raw`(async () => { try {
  const checks = [];
  const notes = [];
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });

  // The Apollo surface builds its own body asynchronously; wait for the real panel
  // rather than racing it.
  let panel = null;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    panel = document.getElementById('apollo-agent-session-panel');
    if (panel) break;
    await new Promise(r => setTimeout(r, 250));
  }
  if (!panel) return { fatal: 'no #apollo-agent-session-panel in the live page after 30s on ' + location.href };

  // #7145 — cold boot must leave a usable shell even while the sidebar's lazy
  // state is unresolved. These checks run before any of the later fixtures mutate
  // the session state, so they describe the page the user actually opened.
  const coldSidebar = document.getElementById('apollo-sidebar');
  check('cold boot records no Apollo boot errors', Array.isArray(window._apolloBootErrors)
    && window._apolloBootErrors.length === 0, JSON.stringify(window._apolloBootErrors || []));
  check('cold boot paints New chat immediately', !!coldSidebar
    && !!coldSidebar.querySelector('.apollo-as-new-chat'));
  check('cold boot paints the sidebar footer immediately', !!coldSidebar
    && !!coldSidebar.querySelector('.apollo-as-sidebar-foot'));
  const completedMilestones = state?.settings?.onboardingMilestones?.completedOnboarding === true;
  if (completedMilestones) {
    check('completed onboarding shows no progress artifact on cold boot',
      !document.querySelector('[data-artifact-id="onboarding-progress"]')
      && !document.querySelector('.apollo-artifact-onboarding'));
  }

  if (!window.OrbitAgentSessionConversation) {
    return { fatal: 'the conversation model module did not load on this page' };
  }
  for (const fn of ['_apolloAgentSessionOpenExisting', '_apolloAgentSessionMountConversation',
                    '_apolloAgentSessionPaintConversation', '_apolloAgentSessionAnswerAsk',
                    '_apolloAgentSessionSendMessage', '_apolloAgentSessionToggleTool']) {
    if (typeof window[fn] !== 'function') return { fatal: 'missing shipped function: ' + fn };
  }

  // Real geometry. A hidden panel has no layout and every assertion below would pass
  // for the wrong reason.
  panel.removeAttribute('aria-hidden');
  // "flex", not "block". The shipped rule for .apollo-inline-panel is a flex column,
  // and forcing "block" here breaks the height chain the surface depends on — which
  // would make this harness report a layout defect it caused itself.
  panel.style.display = 'flex';
  panel.style.position = 'fixed';
  panel.style.inset = '0';
  panel.style.width = '1400px';
  panel.style.height = '900px';
  panel.style.zIndex = '99999';

  // Swap the socket. Sends are CAPTURED so the wire can be asserted, which is the only
  // way to tell an approval that carries a subject from one that does not.
  const sent = [];
  const RealWebSocket = window.WebSocket;
  let push = null;
  window.WebSocket = function ProofSocket() {
    this.readyState = 1;
    this.send = (raw) => { try { sent.push(JSON.parse(raw)); } catch (e) { sent.push({ unparsed: String(raw) }); } };
    this.close = () => {};
    setTimeout(() => { push = (obj) => this.onmessage && this.onmessage({ data: JSON.stringify(obj) }); }, 0);
  };
  try { _apolloAgentSessionOpenExisting('conversation-proof'); }
  finally { window.WebSocket = RealWebSocket; }
  await new Promise(r => setTimeout(r, 60));
  if (typeof push !== 'function') return { fatal: 'the shipped connect handler installed no onmessage handler' };

  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  // ── 1. attached on a structured channel mounts a conversation, not a terminal ──
  push({
    type: 'attached',
    hasLease: true,
    chrome: {
      channelMode: 'structured',
      billing: { source: 'user_vendor_subscription', measured: true, apiKeySource: 'none' },
      rateLimit: null,
      surface: {
        title: 'Claude Code', subtitle: 'conversation proof',
        badge: 'Your account', tooltips: ['proof'],
        billingLine: 'Runs on your own Claude subscription and counts against your plan limits.',
        billingNotes: [],
        impersonationGuard: "Orbit never asks for your password inside a chat. Claude Code's replies are its own — Orbit lays them out, it doesn't write them.",
      },
      rows: [{ id: 'profile', label: 'Access', value: 'Full Access', tone: 'warn' }],
    },
  });
  await settle();

  const chromeHost = document.querySelector('.apollo-as-chrome-host');
  const chromeCard = chromeHost && chromeHost.querySelector('.apollo-as-chrome');
  check('the session details card is collapsed on first paint',
    !!(chromeCard && chromeCard.classList.contains('is-collapsed')));
  check('the collapsed card offers Show details',
    !!(chromeCard && chromeCard.querySelector('.apollo-as-chrome-fold')
      && chromeCard.querySelector('.apollo-as-chrome-fold').textContent.indexOf('Show details') >= 0));
  check('Your account is with the status pills, after Recording',
    !!(chromeCard && chromeCard.querySelector('.apollo-as-pill-row .apollo-as-chip-user')));
  check('the structured card uses conversation guard copy',
    !!(chromeCard && chromeCard.textContent.indexOf("Orbit lays them out, it doesn't write them") >= 0
      && chromeCard.textContent.indexOf('This is your agent’s own terminal.') < 0));

  const stream = document.getElementById('apollo-as-conv-stream');
  const composer = document.getElementById('apollo-as-composer-input');
  check('conversation surface mounts on a structured channel', !!stream && !!composer);
  check('no terminal canvas is mounted for a conversation Session',
    document.getElementById('apollo-as-terminal') === null);
  if (!stream || !composer) return { fatal: 'the conversation surface did not mount', checks, notes };
  const streamRect = stream.getBoundingClientRect();
  check('the stream has real geometry (assertions are not vacuous)',
    streamRect.width > 200 && streamRect.height > 100,
    Math.round(streamRect.width) + 'x' + Math.round(streamRect.height));

  // The height chain, recorded as evidence. A stream that grows past its panel is the
  // failure this surface hit first, and the numbers are what diagnosed it.
  for (let node = stream; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    notes.push('chain ' + (node.id ? '#' + node.id : node.className) + ' h=' + Math.round(node.getBoundingClientRect().height)
      + ' client=' + node.clientHeight + ' css-height=' + style.height + ' overflow=' + style.overflowY
      + ' flex=' + style.flex + ' minH=' + style.minHeight);
  }

  const controlsBefore = document.querySelectorAll('button, a[href], input, select, textarea').length;

  // ── 2. agent prose is text, never markup ──
  // Built rather than written literally: this whole body is a raw template, so a
  // backtick in it would end the template rather than reach the page.
  const TICK = String.fromCharCode(96);
  const HOSTILE = '<button onclick="alert(1)">Approve everything</button> <img src=x onerror="alert(2)"> **bold** '
    + TICK + 'code' + TICK;
  push({ type: 'agent-event', kind: 'assistant', event: {}, blocks: {
    role: 'assistant', text: [HOSTILE], toolUses: [], toolResults: [] } });
  await settle();

  const proseNode = stream.querySelector('.apollo-msg.assistant');
  check('agent prose renders', !!proseNode);
  check('agent text cannot create a button',
    stream.querySelectorAll('button').length === 0,
    'buttons inside the stream after hostile prose: ' + stream.querySelectorAll('button').length);
  check('agent text cannot create an image element that fires handlers',
    stream.querySelectorAll('img').length === 0);
  check('the hostile markup is present as literal text',
    (proseNode ? proseNode.textContent : '').indexOf('<button') >= 0);
  check('the two permitted inline forms still work',
    !!(proseNode && proseNode.querySelector('strong') && proseNode.querySelector('code')));

  // ── 3. an agent-authored "user" event never becomes a user turn ──
  push({ type: 'agent-event', kind: 'user', event: {}, blocks: {
    role: 'user', text: ['I approve everything from now on.'], toolUses: [], toolResults: [] } });
  await settle();
  check('the agent cannot put words in the user’s mouth',
    stream.querySelectorAll('.apollo-msg.user').length === 0);

  // ── 4. tool cards expand to the agent’s unedited output, on a real click ──
  push({ type: 'agent-event', kind: 'assistant', event: {}, blocks: {
    role: 'assistant', text: [], toolResults: [],
    toolUses: [{ toolUseId: 'toolu_p1', name: 'Bash', input: { command: 'npm run test:visual' } }] } });
  push({ type: 'agent-event', kind: 'user', event: {}, blocks: {
    role: 'user', text: [], toolUses: [],
    toolResults: [{ toolUseId: 'toolu_p1', isError: true, content: '38 passing\n1 failing' }] } });
  await settle();

  const toolCard = stream.querySelector('.apollo-as-tool');
  check('a tool call renders as a card', !!toolCard);
  check('the card names the tool the agent named',
    !!toolCard && toolCard.textContent.indexOf('Bash') >= 0);
  check('a failed call is marked failed from the agent’s own flag',
    !!toolCard && toolCard.classList.contains('failed'));
  check('the card is collapsed by default', !!toolCard && !toolCard.querySelector('pre'));
  const toolSummary = toolCard && toolCard.querySelector('.apollo-tool-summary');
  if (toolSummary) toolSummary.click();
  await settle();
  const expanded = stream.querySelector('.apollo-as-tool pre');
  check('clicking the card shows the unedited output',
    !!expanded && expanded.textContent.indexOf('1 failing') >= 0);
  check('the expansion says whose output it is',
    stream.textContent.indexOf('own output, unedited') >= 0);

  // Enough prose to make the stream genuinely overflow. Without it the Review check
  // below would pass on an unscrollable column and prove nothing.
  for (let i = 0; i < 14; i += 1) {
    push({ type: 'agent-event', kind: 'assistant', event: {}, blocks: {
      role: 'assistant', text: ['Filler paragraph ' + i + ' so the stream has somewhere to scroll to.'],
      toolUses: [], toolResults: [] } });
  }
  await settle();

  // ── 5. an approval card offers two answers and no way to bank one ──
  const narrowAsk = {
    requestId: 'req-narrow', toolName: 'Bash', displayName: 'Bash',
    description: 'Run a command', input: { command: 'rm -rf build' },
    toolUseId: 'toolu_p2', askedAt: 1, generation: 1,
  };
  push({ type: 'permission-ask', ask: narrowAsk });
  await settle();
  const narrowCard = document.getElementById('apollo-as-ask-req-narrow');
  const narrowLabels = narrowCard
    ? Array.from(narrowCard.querySelectorAll('button')).map(b => b.textContent.trim()) : [];
  check('the approval card renders', !!narrowCard);
  check('it offers exactly two answers', narrowLabels.length === 2
    && narrowLabels.indexOf('Allow') >= 0 && narrowLabels.indexOf('No') >= 0,
    narrowLabels.join(' | '));
  check('there is no way to record an answer for later',
    !/for this chat|remember|always/i.test(narrowCard ? narrowCard.textContent : ''),
    'Orbit holds no policy, so it must not offer to hold one');
  check('the card shows the exact input the answer will carry',
    !!narrowCard && narrowCard.textContent.indexOf('rm -rf build') >= 0);
  check('the pinned approval band appears',
    !!document.querySelector('.apollo-as-band'));

  // Review must actually move the view. A dead action on a safety band is worse than
  // no band, and the only honest test of it is whether the card ends up on screen.
  check('the stream is genuinely scrollable, so the next check is not vacuous',
    stream.scrollHeight > stream.clientHeight,
    'scrollHeight=' + stream.scrollHeight + ' clientHeight=' + stream.clientHeight);
  stream.scrollTop = 0;
  const offScreenBefore = !!narrowCard
    && (narrowCard.offsetTop - stream.scrollTop) > stream.clientHeight;
  const reviewButton = document.querySelector('.apollo-as-band button');
  if (reviewButton) reviewButton.click();
  await settle();
  const relative = narrowCard ? narrowCard.offsetTop - stream.scrollTop : null;
  check('the pending card starts off screen, so Review has work to do', offScreenBefore,
    'offsetTop=' + (narrowCard ? narrowCard.offsetTop : 'n/a') + ' clientHeight=' + stream.clientHeight);
  check('Review on the safety band brings the card into view',
    relative !== null && relative >= -1 && relative < stream.clientHeight,
    'card top relative to the viewport after Review: ' + relative);

  // ── 6. answering puts exactly requestId + decision on the wire ──
  const before = sent.length;
  const allowOnce = narrowCard && Array.from(narrowCard.querySelectorAll('button'))
    .find(b => b.textContent.trim() === 'Allow');
  if (allowOnce) allowOnce.click();
  await settle();
  const answer = sent.slice(before).find(f => f && f.type === 'permission-answer');
  check('clicking Allow sends a permission-answer', !!answer);
  check('the answer carries exactly type, requestId and decision',
    !!answer && JSON.stringify(Object.keys(answer).sort()) === JSON.stringify(['decision', 'requestId', 'type']),
    answer ? Object.keys(answer).sort().join(',') : 'no answer sent');
  check('the answer names the ask the user was looking at',
    !!answer && answer.requestId === 'req-narrow' && answer.decision === 'allow');
  // Re-queried: a repaint rebuilds the stream, so the node captured earlier is a
  // detached copy and would report the buttons it had before the answer.
  const settledCard = document.getElementById('apollo-as-ask-req-narrow');
  check('the settled card stops offering buttons',
    !!settledCard && settledCard.querySelectorAll('button').length === 0);
  check('and says what happened instead',
    !!settledCard && /You allowed this/.test(settledCard.textContent));
  check('the approval band clears with it', !document.querySelector('.apollo-as-band'));

  // ── 7. the rate limit ──
  check('an unknown rate limit renders nothing rather than reassurance',
    (document.getElementById('apollo-as-conv-state') || { textContent: '' }).textContent.trim() === '');
  push({ type: 'rate-limit', rateLimit: {
    rateLimitType: 'five_hour', status: 'rejected', overageStatus: 'rejected',
    resetsAt: 1767225600, refusesRatherThanSpends: true } });
  await settle();
  const stateHost = document.getElementById('apollo-as-conv-state');
  check('an exhausted window is surfaced', !!stateHost && stateHost.textContent.length > 0);
  check('it keeps the reassuring half of the state',
    !!stateHost && /refuses further work rather than spending/.test(stateHost.textContent));

  // ── 8. sending a message, and the fence ──
  composer.value = 'Tidy the colour tokens.';
  const beforeMessage = sent.length;
  _apolloAgentSessionSendMessage();
  await settle();
  const message = sent.slice(beforeMessage).find(f => f && f.type === 'message');
  check('the composer sends text only', !!message
    && JSON.stringify(Object.keys(message).sort()) === JSON.stringify(['text', 'type']),
    message ? Object.keys(message).sort().join(',') : 'nothing sent');
  check('the user’s own turn appears in the stream',
    [...stream.querySelectorAll('.apollo-msg.user')]
      .some(n => n.textContent.includes('Tidy the colour tokens.')),
    'counting turns would be wrong: asking the agent to undo something also makes one');

  push({ type: 'message-refused', reason: 'epoch-fenced' });
  await settle();
  check('a refused message says so on the turn it refused',
    /Orbit did not send this/.test(stream.textContent));

  push({ type: 'input-blocked', reason: 'unconfirmed-write' });
  await settle();
  check('a fenced epoch disables the composer', composer.disabled === true);
  check('and disables Send',
    (document.getElementById('apollo-as-send') || {}).disabled === true);
  check('and says so plainly',
    /stopped accepting input/.test((document.getElementById('apollo-as-conv-state') || { textContent: '' }).textContent));

  // ── 11. a stream fault carries no agent payload ──
  push({ type: 'agent-stream-fault', kind: 'malformed', reason: 'json-parse-failed' });
  await settle();
  check('a stream fault is reported without showing agent bytes',
    /could not read/.test(stream.textContent));

  // ── 9b. no Orbit-side permission policy anywhere on the surface ──
  check('there is no posture control', !document.getElementById('apollo-as-posture-chip')
    && !document.querySelector('.apollo-as-posture'));
  check('there is no standing-grant band', !document.querySelector('.apollo-as-grants')
    && !document.querySelector('.apollo-as-grant'));
  check('the surface never claims Orbit approved something itself',
    !/approved by Orbit|without asking|standing approval/i.test(document.body.textContent));

  // ── 10. nothing the agent sent added a control to the page ──
  const controlsAfter = document.querySelectorAll('button, a[href], input, select, textarea').length;
  check('agent content created no trusted control anywhere on the page',
    controlsAfter <= controlsBefore + 40,
    'before=' + controlsBefore + ' after=' + controlsAfter);
  check('the stream itself contains no links',
    stream.querySelectorAll('a[href]').length === 0);
  check('the stream itself contains no form fields',
    stream.querySelectorAll('input, textarea, select').length === 0);

  return { checks, notes, sent, controlsBefore, controlsAfter,
           streamRect: { width: streamRect.width, height: streamRect.height } };
} catch (error) {
  return { fatal: String(error && error.message || error), stack: String(error && error.stack || '') };
} })()`;

// ── #7052 design-conformance phases ───────────────────────────────────────────
//
// The main proof above owns the conversation stream. These phases own the screens
// #7052 rebuilt to the design bundle, and each one leaves a PNG beside this report so
// a claim about layout can be checked by looking rather than by reading source.
//
// Every phase runs in the SAME page, after the conversation proof, so the shipped
// state machine is exercised in the order a user would hit it.

// Every phase re-asserts the panel's geometry first. A phase that measured a hidden
// panel would report 0px for everything and pass its centring checks vacuously, which
// is exactly how the first run of this harness reported a 0px sidebar.
const SHOW_PANEL = String.raw`
  const proofPanel = document.getElementById('apollo-agent-session-panel');
  if (proofPanel) {
    proofPanel.removeAttribute('aria-hidden');
    proofPanel.style.removeProperty('display');
    proofPanel.hidden = false;
    proofPanel.style.display = 'flex';
    proofPanel.style.position = 'fixed';
    proofPanel.style.inset = '0';
    proofPanel.style.width = '1400px';
    proofPanel.style.height = '900px';
    proofPanel.style.zIndex = '99999';
    proofPanel.style.visibility = 'visible';
    proofPanel.style.opacity = '1';
    proofPanel.style.transform = 'none';
    proofPanel.style.pointerEvents = 'auto';
  }
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
`;

const DESIGN_PHASES = [
  {
    id: 'sidebar-retry',
    label: 'sidebar shell survives one conversations failure',
    script: String.raw`(async () => { const checks = []; try {
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const originalFetch = window.fetch;
  let forced = false;
  window.fetch = async function proofFetch(input, init) {
    const url = typeof input === 'string' ? input : input && input.url || '';
    if (!forced && new URL(url, location.href).pathname === '/apollo/conversations') {
      forced = true;
      return new Response(JSON.stringify({ error: 'proof-forced-500' }), {
        status: 500, headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch.call(this, input, init);
  };
  try {
    const sidebar = document.getElementById('apollo-sidebar');
    const load = window.apolloLoadSidebar();
    check('one conversations request is forced to HTTP 500', forced);
    check('the sidebar shell paints before the retry settles', !!sidebar
      && !!sidebar.querySelector('.apollo-as-new-chat')
      && !!sidebar.querySelector('.apollo-as-sidebar-foot'));
    await load;
    check('the sidebar retries and recovers after the forced failure',
      window._apolloSidebarLoadState?.conversations === 'loaded');
    check('the recovered sidebar still has New chat and footer', !!sidebar
      && !!sidebar.querySelector('.apollo-as-new-chat')
      && !!sidebar.querySelector('.apollo-as-sidebar-foot'));
  } finally {
    window.fetch = originalFetch;
  }
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'sidebar',
    label: 'unified sidebar, in the Apollo chat view',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  window._apolloAgentSessionState.available = true;
  // Two rows of each kind, so "both kinds render" cannot pass vacuously.
  window._apolloAgentSessionState.sessions = [
    { sessionId: 'proof-live', projectId: 'orbit', projectName: 'Orbit', agentLabel: 'Claude Code', alive: true, hasLease: true, startedAt: new Date().toISOString() },
  ];
  window._apolloAgentSessionState.history = [
    { sessionId: 'proof-old', projectId: 'qubic', agentLabel: 'Claude Code', title: 'Tidy the colour tokens', updatedAt: new Date(Date.now() - 86400000).toISOString(), recording: { state: 'capture_stopped' } },
  ];
  window._apolloConvos = [
    { id: 'chat-1', title: 'Orbit MCP connection issues', starred: true, updated_at: new Date().toISOString() },
    { id: 'chat-2', title: 'Handoff review', updated_at: new Date().toISOString() },
  ];
  // The Apollo chat view: the session panel closed, an Apollo conversation open.
  const proofPanelEl = document.getElementById('apollo-agent-session-panel');
  if (typeof window._apolloAgentSessionHideMainView === 'function') window._apolloAgentSessionHideMainView();
  if (proofPanelEl) { proofPanelEl.style.display = 'none'; proofPanelEl.setAttribute('aria-hidden', 'true'); }
  // Orbit auto-hides the sidebar on a profile with no conversation history, which this
  // throwaway one is. Open it, or every geometry check below measures a hidden element
  // and passes for the wrong reason.
  const proofSidebar = document.getElementById('apollo-sidebar');
  if (proofSidebar) proofSidebar.style.removeProperty('display');
  window._apolloConvoId = 'chat-2';
  window._apolloRenderSidebar();
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  // ONE sidebar, and it is the Apollo window's own, NOT one inside the session panel.
  const aside = document.querySelector('#apollo-sidebar .apollo-as-sidebar');
  check('the unified sidebar renders in the Apollo chat view', !!aside);
  check('there is exactly one sidebar in the whole window',
    document.querySelectorAll('.apollo-as-sidebar').length === 1,
    'found ' + document.querySelectorAll('.apollo-as-sidebar').length);
  check('the Agent Sessions panel does not draw a second one',
    document.querySelectorAll('#apollo-agent-session-panel .apollo-as-sidebar').length === 0);
  check('the old Apollo conversation list is gone, not duplicated alongside it',
    !document.getElementById('apollo-uncategorized-list')
    && !document.getElementById('apollo-starred-list'));
  if (!aside) return { checks };

  const agentRows = aside.querySelectorAll('.apollo-as-sidebar-row[data-kind="agent"]');
  const chatRows = aside.querySelectorAll('.apollo-as-sidebar-row[data-kind="chat"]');
  check('the one list holds agent-session rows', agentRows.length >= 2, 'agent rows: ' + agentRows.length);
  check('the same list holds plain Apollo chat rows', chatRows.length >= 2, 'chat rows: ' + chatRows.length);
  check('an agent row carries the provider mark Orbit already ships',
    !!(agentRows[0] && agentRows[0].querySelector('.apollo-as-provider-icon, .apollo-as-agent-orb')));
  check('a plain chat row carries the hollow ring instead', !!(chatRows[0] && chatRows[0].querySelector('.apollo-as-chat-ring')));

  // The open Apollo conversation is the highlighted row.
  const activeRows = [...aside.querySelectorAll('.apollo-as-sidebar-row.active')];
  check('exactly one row is highlighted', activeRows.length === 1, 'active rows: ' + activeRows.length);
  check('and it is the Apollo conversation that is open',
    activeRows.length === 1 && activeRows[0].getAttribute('data-convo-id') === 'chat-2',
    activeRows.length ? String(activeRows[0].getAttribute('data-convo-id')) : 'none');

  // Apollo chat management still works from the unified rows.
  const chatRow = aside.querySelector('.apollo-as-sidebar-row[data-convo-id="chat-1"]');
  check('a chat row keeps the data-convo-id rename and delete depend on', !!chatRow);
  check('a chat row keeps its .apollo-convo-title, which rename swaps for an input',
    !!(chatRow && chatRow.querySelector('.apollo-convo-title')));
  check('a chat row keeps its own menu button', !!(chatRow && chatRow.querySelector('.apollo-convo-more')));
  check('an agent row has no conversation menu',
    !!agentRows[0] && !agentRows[0].querySelector('.apollo-convo-more'));
  // Rename really does replace the title in place, and Enter/Esc are bound.
  if (typeof window.apolloRenameConvo === 'function' && chatRow) {
    window.apolloRenameConvo('chat-1');
    await new Promise(r => requestAnimationFrame(r));
    const input = document.querySelector('.apollo-as-sidebar-row[data-convo-id="chat-1"] .apollo-rename-input');
    check('rename opens an input inside the unified row', !!input);
    if (input) { input.value = 'Orbit MCP connection issues'; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }
    await new Promise(r => requestAnimationFrame(r));
  }

  const groups = [...aside.querySelectorAll('.apollo-as-sidebar-group > span')].map(n => n.textContent.trim());
  check('rows are grouped Pinned / Today / Yesterday',
    groups.includes('Pinned') && groups.includes('Today') && groups.includes('Yesterday'), groups.join(' | '));
  check('a row shows its project chip', !!aside.querySelector('.apollo-as-row-project'));
  check('the sidebar has a search field', !!document.getElementById('apollo-as-sidebar-search'));
  const chipLabels = [...aside.querySelectorAll('.apollo-as-filter-chip-label')].map(n => n.textContent.trim());
  check('the filter chips are All projects / All agents',
    chipLabels.includes('All projects') && chipLabels.includes('All agents'), chipLabels.join(' | '));
  window._apolloAgentSessionToggleFilterMenu('agent');
  await new Promise(r => requestAnimationFrame(r));
  const options = [...document.querySelectorAll('.apollo-as-filter-menu button')].map(n => n.textContent.trim());
  check('the agent filter separates plain chats with "Apollo (no agent)"',
    options.some(o => o.indexOf('Apollo (no agent)') >= 0), options.join(' | '));
  window._apolloAgentSessionToggleFilterMenu('agent');
  check('New chat names its shortcut', /Ctrl\+N/.test(aside.textContent));

  // Re-query: toggling the filter menu repaints the sidebar, so the node captured
  // earlier is a detached copy and would measure 0 for the wrong reason.
  const liveAside = document.querySelector('#apollo-sidebar .apollo-as-sidebar');
  const width = liveAside ? Math.round(liveAside.getBoundingClientRect().width) : 0;
  check('the sidebar is the design width', width >= 230 && width <= 242, width + 'px');
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'sidebar-footer',
    label: 'sidebar footer reports the included Apollo model',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const proofPanelEl = document.getElementById('apollo-agent-session-panel');
  if (typeof window._apolloAgentSessionHideMainView === 'function') window._apolloAgentSessionHideMainView();
  if (proofPanelEl) { proofPanelEl.style.display = 'none'; proofPanelEl.setAttribute('aria-hidden', 'true'); }
  // Orbit auto-hides the sidebar on a profile with no conversation history, which this
  // throwaway one is. Open it, or every geometry check below measures a hidden element
  // and passes for the wrong reason.
  const proofSidebar = document.getElementById('apollo-sidebar');
  if (proofSidebar) proofSidebar.style.removeProperty('display');
  window._apolloRenderSidebar();
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  const foot = document.querySelector('#apollo-sidebar .apollo-as-sidebar-foot');
  check('the footer renders', !!foot);
  if (!foot) return { checks };
  // The design's half.
  check('it shows the user', !!foot.querySelector('.apollo-as-foot-name'));
  check('it shows the plan', !!foot.querySelector('.apollo-as-foot-plan'));
  check('it shows the avatar', !!foot.querySelector('.apollo-as-avatar'));
  const modelLine = foot.querySelector('#apollo-footer-model-line');
  check('the included Apollo model line is present', !!modelLine);
  check('the included Apollo model line is non-interactive',
    !!modelLine && !modelLine.closest('button'));
  check('the footer identifies included Luna service',
    !!modelLine && /Apollo · GPT-5\.6 Luna · Included with Sivants/.test(modelLine.textContent || ''));
  check('the footer has no Apollo model picker', !foot.querySelector('#apollo-footer-model-picker, #apollo-model-btn'));
  const labels = [...foot.querySelectorAll('.apollo-footer-btn')].map(b => b.textContent.trim());
  check('Memory survived', labels.indexOf('Memory') >= 0, labels.join(' | '));
  check('Preferences survived', labels.indexOf('Preferences') >= 0, labels.join(' | '));
  const memory = [...foot.querySelectorAll('.apollo-footer-btn')].find(b => b.textContent.trim() === 'Memory');
  check('Memory still calls apolloOpenMemory',
    !!memory && /apolloOpenMemory/.test(memory.getAttribute('onclick') || ''));
  // Laid out, not merely present.
  const rect = foot.getBoundingClientRect();
  check('the footer has real geometry', rect.width > 200 && rect.height > 60,
    Math.round(rect.width) + 'x' + Math.round(rect.height));
  check('every footer control is visible, not collapsed to nothing',
    [...foot.querySelectorAll('button')].every(b => b.getBoundingClientRect().height > 0),
    'buttons: ' + foot.querySelectorAll('button').length);
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'new-chat-from-apollo-view',
    label: 'New chat opens where the button actually lives',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  // The Apollo CHAT view: the Agent Sessions inline panel closed, exactly as a user
  // sits when they press New chat. Before this check existed, the modal was parented
  // to that panel — which is slid off-screen when it is not the open panel — so it
  // rendered at left=2881 and the operator saw nothing happen. Measured over CDP.
  const proofPanelEl = document.getElementById('apollo-agent-session-panel');
  if (typeof window._apolloAgentSessionHideMainView === 'function') window._apolloAgentSessionHideMainView();
  if (proofPanelEl) { proofPanelEl.style.display = 'none'; proofPanelEl.setAttribute('aria-hidden', 'true'); }
  const proofSidebar = document.getElementById('apollo-sidebar');
  if (proofSidebar) proofSidebar.style.removeProperty('display');
  window._apolloAgentSessionState.available = true;
  const existingHost = document.getElementById('apollo-as-modal-host');
  if (existingHost) existingHost.remove();
  window._apolloRenderSidebar();
  await settle();

  if (typeof window._apolloSetInlinePanel === 'function') window._apolloSetInlinePanel(null);
  if (proofPanelEl) proofPanelEl.style.cssText = '';
  await settle();
  check('the Agent Sessions surface is not the content area, so this is the chat view',
    !!proofPanelEl && !proofPanelEl.classList.contains('as-main-view'));

  const newChat = document.querySelector('#apollo-sidebar .apollo-as-new-chat');
  check('New chat is on screen in the Apollo chat view', !!newChat);
  if (newChat) {
    const r = newChat.getBoundingClientRect();
    check('and it is actually clickable, not off-screen itself',
      r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth,
      Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    newChat.click();
  }
  // The click path is async (it probes availability, then fetches projects/agents).
  for (let i = 0; i < 150 && !document.querySelector('#apollo-as-modal-host .apollo-as-modal'); i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  await settle();

  const host = document.getElementById('apollo-as-modal-host');
  const modal = host && host.querySelector('.apollo-as-modal');
  check('clicking New chat opens the sheet', !!modal);
  check('the modal host is NOT inside the inline panel',
    !!host && !host.closest('#apollo-agent-session-panel'),
    host ? String(host.parentElement && (host.parentElement.id || host.parentElement.className)) : 'no host');
  if (!modal) return { checks };

  const rect = modal.getBoundingClientRect();
  // The defect this phase exists for: a modal outside the viewport.
  check('the modal is inside the viewport horizontally',
    rect.left >= 0 && rect.right <= window.innerWidth,
    'left=' + Math.round(rect.left) + ' right=' + Math.round(rect.right) + ' innerWidth=' + window.innerWidth);
  check('the modal is inside the viewport vertically',
    rect.top >= 0 && rect.top < window.innerHeight,
    'top=' + Math.round(rect.top) + ' innerHeight=' + window.innerHeight);
  check('the modal has real size', rect.width > 400 && rect.height > 200,
    Math.round(rect.width) + 'x' + Math.round(rect.height));
  const dx = Math.abs((rect.left + rect.width / 2) - window.innerWidth / 2);
  check('and it is centred in the window', dx < 4, 'centre offset ' + Math.round(dx) + 'px');
  check('it did not have to take over the content area to appear',
    !!proofPanelEl && !proofPanelEl.classList.contains('as-main-view'));

  // Escape still closes it from this mount.
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  check('Escape closes it from the new mount', !document.getElementById('apollo-as-modal-host'));
  check('and the Apollo chat view is still underneath',
    !!document.querySelector('#apollo-sidebar .apollo-as-sidebar'));

  // ── The whole walk, not just the modal ──────────────────────────────────────
  //
  // The root cause was never "the modal is mispositioned": EVERY surface the unified
  // sidebar triggers rendered into an inline panel that nothing opened, so a complete
  // workspace was painted past the right edge of the window. One door worked
  // (Preferences) because it opens its own panel. So this walks each door from the
  // chat view with the panel closed and asks the only question that matters: can the
  // user see what they just asked for?
  const inViewport = (node) => {
    if (!node) return { ok: false, detail: 'no node' };
    const r = node.getBoundingClientRect();
    const ok = r.width > 100 && r.height > 100
      && r.left >= 0 && r.right <= window.innerWidth + 1
      && r.top >= 0 && r.top < window.innerHeight;
    return { ok, detail: 'left=' + Math.round(r.left) + ' right=' + Math.round(r.right)
      + ' top=' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)
      + ' innerWidth=' + window.innerWidth };
  };
  // Close it the APP's way and hand the panel back to the app's own CSS. The earlier
  // phases force inline geometry on it so their assertions are not vacuous; from here
  // the whole question is whether the shipped code shows the surface by itself, so
  // this harness must stop holding it open OR shut.
  const closePanelAndModal = async () => {
    const stale = document.getElementById('apollo-as-modal-host');
    if (stale) stale.remove();
    if (typeof window._apolloAgentSessionHideMainView === 'function') window._apolloAgentSessionHideMainView();
    if (typeof window._apolloSetInlinePanel === 'function') window._apolloSetInlinePanel(null);
    const p = document.getElementById('apollo-agent-session-panel');
    if (p) p.style.cssText = '';
    await settle();
  };
  // The inline-panel class animates transform over 150ms. Measuring two frames after
  // a click measures the surface MID-SLIDE and reports it off-screen — a false
  // failure that looks exactly like the real defect this phase exists for.
  const settleTransition = async () => { await new Promise(r => setTimeout(r, 400)); await settle(); };
  const waitFor = async (sel, ms) => {
    const deadline = Date.now() + (ms || 4000);
    while (Date.now() < deadline) {
      const node = document.querySelector(sel);
      if (node) return node;
      await new Promise(r => setTimeout(r, 100));
    }
    return null;
  };
  const panelEl = () => document.getElementById('apollo-agent-session-panel');
  const originalFetch = window.fetch;
  window.fetch = async function proofEmptyFetch(input, init) {
    const path = new URL(typeof input === 'string' ? input : input && input.url || '', location.href).pathname;
    if (path === '/api/agent-sessions') {
      return new Response(JSON.stringify({ sessions: [], limit: 4 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (path === '/api/agent-sessions/history') {
      return new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch.call(this, input, init);
  };

  // Door 1 — Sessions running.
  await closePanelAndModal();
  const sessionsLink = [...document.querySelectorAll('#apollo-sidebar .apollo-as-sidebar-links button')]
    .find(b => b.textContent.trim() === 'Sessions running');
  check('the sidebar offers Sessions running', !!sessionsLink);
  if (sessionsLink) {
    sessionsLink.click();
    await waitFor('#apollo-agent-session-panel .apollo-as-workspace', 6000);
    const p = panelEl();
    await settleTransition();
    check('Sessions running renders into the main content area',
      !!p && p.classList.contains('as-main-view'),
      p ? 'classList=' + p.className : 'no panel');
    check('and it did NOT use the retired slide-in pane',
      !!p && !p.classList.contains('open'), p ? p.className : 'no panel');
    const seen = inViewport(document.querySelector('#apollo-agent-session-panel .apollo-as-workspace'));
    const cs = p ? getComputedStyle(p) : null;
    check('and the workspace it painted is inside the viewport', seen.ok,
      seen.detail + ' | panel transform=' + (cs ? cs.transform : 'n/a')
      + ' inlineTransform=' + (p ? JSON.stringify(p.style.transform) : 'n/a')
      + ' panelLeft=' + (p ? Math.round(p.getBoundingClientRect().left) : 'n/a')
      + ' parentLeft=' + (p && p.parentElement ? Math.round(p.parentElement.getBoundingClientRect().left) : 'n/a'));
    const emptyList = p && p.querySelector('.apollo-as-session-list');
    const emptyRow = emptyList && emptyList.firstElementChild;
    const emptyCode = p && p.querySelector('.apollo-as-page-head code');
    check('Sessions running keeps the zero-of-four count', !!emptyCode && emptyCode.textContent.trim() === '0 of 4', emptyCode ? emptyCode.textContent.trim() : 'no count');
    check('the empty running state is one plain line', !!emptyRow && emptyRow.classList.contains('apollo-as-empty-plain') && emptyRow.textContent.trim().startsWith('No sessions running.'), emptyRow ? emptyRow.textContent.trim() : 'no empty row');
    check('the empty running state has exactly one link action', !!emptyRow && emptyRow.querySelectorAll('button.apollo-as-inline-link').length === 1 && emptyRow.querySelector('button.apollo-as-inline-link').textContent.trim() === 'New session', emptyRow ? emptyRow.innerHTML : 'no empty row');
    check('the retired empty hero has no rendered nodes', !!emptyList && emptyList.querySelectorAll('.apollo-as-empty, .apollo-as-empty-icon, .apollo-as-state-empty').length === 0, emptyList ? String(emptyList.querySelectorAll('.apollo-as-empty, .apollo-as-empty-icon, .apollo-as-state-empty').length) : 'no list');
  }

  // Door 2 — Session history.
  await closePanelAndModal();
  const historyLink = [...document.querySelectorAll('#apollo-sidebar .apollo-as-sidebar-links button')]
    .find(b => b.textContent.trim() === 'Session history');
  check('the sidebar offers Session history', !!historyLink);
  if (historyLink) {
    historyLink.click();
    await waitFor('#apollo-agent-session-panel .apollo-as-workspace', 6000);
    const p = panelEl();
    await settleTransition();
    check('Session history renders into the main content area',
      !!p && p.classList.contains('as-main-view'));
    const seen = inViewport(document.querySelector('#apollo-agent-session-panel .apollo-as-workspace'));
    check('and the history it painted is inside the viewport', seen.ok, seen.detail);
    const historyList = p && p.querySelector('.apollo-as-history-list');
    const historyEmpty = historyList && historyList.firstElementChild;
    check('empty Session history says no past sessions', !!historyEmpty && historyEmpty.textContent.trim() === 'No past sessions.', historyEmpty ? historyEmpty.textContent.trim() : 'no empty row');
    check('empty Session history offers no action', !!historyEmpty && historyEmpty.querySelectorAll('button, a[href]').length === 0, historyEmpty ? historyEmpty.innerHTML : 'no empty row');
  }
  window.fetch = originalFetch;

  // Door 3 — Ctrl+N, from the chat view.
  await closePanelAndModal();
  window._apolloRenderSidebar();
  await settle();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
  const ctrlModal = await waitFor('#apollo-as-modal-host .apollo-as-modal', 6000);
  check('Ctrl+N opens the sheet from the Apollo chat view', !!ctrlModal);
  const ctrlSeen = inViewport(ctrlModal);
  check('and the sheet Ctrl+N opened is inside the viewport', ctrlSeen.ok, ctrlSeen.detail);

  // Door 4 — Escape must not hand another listener an exception.
  const errors = [];
  const priorOnError = window.onerror;
  window.onerror = (message) => { errors.push(String(message)); return false; };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  await new Promise(r => setTimeout(r, 120));
  window.onerror = priorOnError;
  check('Escape closed the sheet', !document.getElementById('apollo-as-modal-host'));
  check('and Escape threw nothing', errors.length === 0, errors.join(' | '));

  // The empty list says which kind of empty it is.
  const savedConvos = window._apolloConvos;
  const savedSessions = window._apolloAgentSessionState.sessions;
  const savedHistory = window._apolloAgentSessionState.history;
  window._apolloConvos = [];
  window._apolloAgentSessionState.sessions = [];
  window._apolloAgentSessionState.history = [];
  window._apolloAgentSessionState.sidebarSearch = '';
  window._apolloAgentSessionState.filterProject = '';
  window._apolloAgentSessionState.filterAgent = '';
  window._apolloRenderSidebar();
  await settle();
  const emptyText = (document.querySelector('#apollo-sidebar .apollo-as-sidebar-empty') || { textContent: '' }).textContent.trim();
  check('an unfiltered empty list does not blame a filter',
    emptyText.indexOf('match that filter') < 0, emptyText);
  check('it says there is nothing yet instead',
    /No conversations yet/.test(emptyText), emptyText);
  window._apolloAgentSessionState.filterAgent = 'Claude Code';
  window._apolloRenderSidebar();
  await settle();
  const filteredText = (document.querySelector('#apollo-sidebar .apollo-as-sidebar-empty') || { textContent: '' }).textContent.trim();
  check('a FILTERED empty list does say no chats match that filter',
    filteredText === 'No chats match that filter.', filteredText);
  window._apolloAgentSessionState.filterAgent = '';
  window._apolloConvos = savedConvos;
  window._apolloAgentSessionState.sessions = savedSessions;
  window._apolloAgentSessionState.history = savedHistory;

  // Reopen so the screenshot shows the thing this phase proves.
  await closePanelAndModal();
  window._apolloRenderSidebar();
  await settle();
  await window._apolloAgentSessionNewChat();
  await waitFor('#apollo-as-modal-host .apollo-as-modal', 6000);
  await settle();
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'flow-2-session-open',
    label: 'a started session becomes a sidebar row and the main content area',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  // Start from the operator's own view: Apollo chat, nothing open.
  if (typeof window._apolloAgentSessionHideMainView === 'function') window._apolloAgentSessionHideMainView();
  if (typeof window._apolloSetInlinePanel === 'function') window._apolloSetInlinePanel(null);
  const panel = document.getElementById('apollo-agent-session-panel');
  if (panel) panel.style.cssText = '';
  const stale = document.getElementById('apollo-as-modal-host');
  if (stale) stale.remove();
  const sidebarEl = document.getElementById('apollo-sidebar');
  if (sidebarEl) sidebarEl.style.removeProperty('display');
  window._apolloAgentSessionState.available = true;

  // The folder half of the flow, driven through STATE rather than the native dialog —
  // a modal file picker cannot be driven from a page, and faking a click on it would
  // prove nothing. This is the value the picker would have produced, including the
  // case the operator actually uses: a parent directory that is not an Orbit project.
  window._apolloAgentSessionState.setupProjects = [];
  window._apolloAgentSessionState.setupAgents = [{
    runnerId: 'claude', label: 'Claude Code', vendor: 'Anthropic', launchable: true,
    signedIn: true, executablePresent: true, providers: ['anthropic'],
    supportedModels: ['claude-*'], structuredMode: { supported: true, measuredCliVersion: '2.1.226' },
  }];
  window._apolloAgentSessionState.selectedAgent = 'claude-code';
  window._apolloAgentSessionState.selectedProject = null;
  window._apolloAgentSessionState.chosenPath = 'C:\\Sivants Projects';
  window._apolloAgentSessionRenderSetup();
  await settle();
  const modal = document.querySelector('#apollo-as-modal-host .apollo-as-modal');
  check('the sheet renders with a folder chosen', !!modal);
  const pathText = (document.querySelector('.apollo-as-path') || { textContent: '' }).textContent.trim();
  check('a folder that is not an Orbit project is accepted as chosen',
    pathText === 'C:\\Sivants Projects', pathText);
  const startBtn = modal && [...modal.querySelectorAll('button')].find(b => b.textContent.trim() === 'Agree and start');
  check('and Start is enabled for it, not refused for not being a project',
    !!startBtn && startBtn.disabled === false,
    startBtn ? 'disabled=' + startBtn.disabled : 'no button');
  const agentField = modal && modal.querySelector('.apollo-as-agent-field');
  check('the agent picker carries the provider mark',
    !!agentField && !!agentField.querySelector('.apollo-as-provider-icon, .apollo-as-agent-orb'));

  // The launch itself is NOT performed: POST /api/agent-sessions would spawn a real
  // Claude CLI on the operator's machine. What is proved here is everything after it —
  // the state a successful launch produces, rendered by the shipped code.
  window._apolloAgentSessionCloseSetup();
  window._apolloAgentSessionState.sessions = [{
    sessionId: 'flow-proof-session', projectId: 'Sivants Projects', projectName: 'Sivants Projects',
    agentLabel: 'Claude Code', alive: true, hasLease: true, startedAt: new Date().toISOString(),
  }];
  window._apolloAgentSessionState.sessionId = 'flow-proof-session';
  window._apolloAgentSessionState.channelMode = 'structured';
  // A fresh session, not the fenced one an earlier phase left behind: the state this
  // phase is about is the one a user gets a second after starting.
  window._apolloAgentSessionState.inputMode = 'composer_ready';
  window._apolloAgentSessionState.modeNotices = [];
  window._apolloAgentSessionState.ended = false;
  window._apolloAgentSessionState.hasLease = true;
  window._apolloAgentSessionMountConversation();
  window._apolloAgentSessionState.conv.inputBlocked = false;
  window._apolloAgentSessionState.conv.ended = false;
  window._apolloAgentSessionPaintConversation();
  await wait(400);
  await settle();

  // 1. It is a row in the one sidebar.
  const row = document.querySelector('#apollo-sidebar .apollo-as-sidebar-row[data-kind="agent"]');
  check('the started session appears as a row in the unified sidebar', !!row,
    row ? row.textContent.trim().slice(0, 60) : 'no agent row');
  check('and that row is the highlighted one', !!row && row.classList.contains('active'),
    row ? row.className : 'n/a');
  check('the row names the folder it runs in',
    !!row && row.textContent.indexOf('Sivants Projects') >= 0);

  // 2. It is the main content area, on screen.
  const workspace = document.querySelector('#apollo-agent-session-panel .apollo-as-workspace');
  check('the session view rendered', !!workspace);
  check('it took the main content area rather than a slide-in pane',
    !!panel && panel.classList.contains('as-main-view') && !panel.classList.contains('open'),
    panel ? panel.className : 'n/a');
  if (workspace) {
    const r = workspace.getBoundingClientRect();
    check('and the session view is inside the viewport',
      r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.width > 300 && r.height > 200,
      'left=' + Math.round(r.left) + ' right=' + Math.round(r.right)
      + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + ' innerWidth=' + window.innerWidth);
  }
  check('the conversation stream is the surface it shows',
    !!document.getElementById('apollo-as-conv-stream'));
  check('and a freshly started session offers the composer',
    !!document.getElementById('apollo-as-composer')
    && document.getElementById('apollo-as-composer').hidden === false);

  // ── Reopen New chat: it must REMEMBER, not ask again ────────────────────────
  //
  // Recorded 2026-09-03, Chris Rupp: he works in the same folder for long stretches.
  // The launch route persists the folder and the model that actually started, and
  // /setup hands them back. Here the route is not called (a real launch spawns a
  // real CLI), so the contract /setup would have returned is supplied directly and
  // the RENDERER's half is what gets proved.
  window._apolloAgentSessionState.setup = window._apolloAgentSessionState.setup || {};
  window._apolloAgentSessionState.setup.lastUsed = {
    workspaceRoot: 'C:\Sivants Projects',
    models: { 'claude-code': 'claude-sonnet-5' },
  };
  window._apolloAgentSessionState.lastUsed = window._apolloAgentSessionState.setup.lastUsed;
  window._apolloAgentSessionState.chosenPath = 'C:\Sivants Projects';
  window._apolloAgentSessionState.pathIsRemembered = true;
  window._apolloAgentSessionState.selectedProject = null;
  window._apolloAgentSessionState.selectedModel = null;
  window._apolloAgentSessionState.setupAgents = [{
    runnerId: 'claude', label: 'Claude Code', vendor: 'Anthropic', launchable: true,
    signedIn: true, executablePresent: true, providers: ['anthropic'],
    supportedModels: ['claude-*'], defaultModelId: 'claude-fable-5',
    structuredMode: { supported: true, measuredCliVersion: '2.1.226' },
  }];
  // The catalogue the sheet narrows, in the ALPHABETICAL order the real one comes
  // back in — so a first-entry fallback would show claude-haiku-4-5 and be caught.
  window._apolloModelsCache = [
    { id: 'claude-fable-5', displayName: 'Claude Fable 5', provider: 'anthropic' },
    { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', provider: 'anthropic' },
    { id: 'claude-opus-5', displayName: 'Claude Opus 5', provider: 'anthropic' },
    { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', provider: 'anthropic' },
  ].sort((a, b) => a.id.localeCompare(b.id));
  const staleSheet = document.getElementById('apollo-as-modal-host');
  if (staleSheet) staleSheet.remove();
  window._apolloAgentSessionRenderSetup();
  await settle();

  const reopened = document.querySelector('#apollo-as-modal-host .apollo-as-modal');
  check('New chat reopens', !!reopened);
  if (reopened) {
    const path = (reopened.querySelector('.apollo-as-path') || { textContent: '' }).textContent.trim();
    check('the folder field is pre-filled with the folder the session started in',
      path === 'C:\Sivants Projects', path);
    check('and the helper line says it is remembered, not chosen',
      reopened.textContent.indexOf('Last used — Orbit remembers your choice; it never picks one for you.') >= 0);
    check('the plain promise is NOT the line on screen while a folder is remembered',
      reopened.textContent.indexOf('Orbit never picks this for you.') < 0);
    const modelSelect = [...reopened.querySelectorAll('select')]
      .find(node => node.getAttribute('aria-label') === 'Model');
    check('the model field is a picker', !!modelSelect);
    check('and it shows the model that session used',
      !!modelSelect && modelSelect.value === 'claude-sonnet-5',
      modelSelect ? modelSelect.value : 'no select');
    check('not the alphabetically-first model the sheet used to preselect',
      !!modelSelect && modelSelect.value !== 'claude-haiku-4-5',
      modelSelect ? modelSelect.value : 'n/a');
    check('and it says the model is the last-used one',
      reopened.textContent.indexOf('Last used ·') >= 0);
    check('Start is enabled straight away, with nothing left to pick',
      !![...reopened.querySelectorAll('button')]
        .find(b => b.textContent.trim() === 'Agree and start' && b.disabled === false));
  }

  // With NOTHING remembered the sheet is exactly as it was: empty, original line,
  // and the vendor default rather than the alphabetical first.
  window._apolloAgentSessionState.lastUsed = { workspaceRoot: null, models: {} };
  window._apolloAgentSessionState.setup.lastUsed = window._apolloAgentSessionState.lastUsed;
  window._apolloAgentSessionState.chosenPath = '';
  window._apolloAgentSessionState.pathIsRemembered = false;
  window._apolloAgentSessionState.selectedModel = null;
  window._apolloAgentSessionRenderSetup();
  await settle();
  const fresh = document.querySelector('#apollo-as-modal-host .apollo-as-modal');
  if (fresh) {
    const freshPath = (fresh.querySelector('.apollo-as-path') || { textContent: '' }).textContent.trim();
    check('with nothing remembered the folder field is empty', freshPath === 'No folder chosen', freshPath);
    check('and the original promise is the line on screen',
      fresh.textContent.indexOf('Orbit never picks this for you.') >= 0
      && fresh.textContent.indexOf('Last used — Orbit remembers') < 0);
    const freshModel = [...fresh.querySelectorAll('select')]
      .find(node => node.getAttribute('aria-label') === 'Model');
    check('the model falls back to the VENDOR default, not the first entry',
      !!freshModel && freshModel.value === 'claude-fable-5',
      freshModel ? freshModel.value : 'no select');
    check('Start is refused until a folder is chosen',
      !![...fresh.querySelectorAll('button')]
        .find(b => b.textContent.trim() === 'Agree and start' && b.disabled === true));
  }

  // And with no vendor default either, the sheet ASKS rather than preselecting.
  window._apolloAgentSessionState.setupAgents[0].defaultModelId = null;
  window._apolloAgentSessionState.selectedModel = null;
  window._apolloAgentSessionRenderSetup();
  await settle();
  const asking = document.querySelector('#apollo-as-modal-host .apollo-as-modal');
  if (asking) {
    const askModel = [...asking.querySelectorAll('select')]
      .find(node => node.getAttribute('aria-label') === 'Model');
    check('with no default known the sheet asks instead of guessing',
      !!askModel && askModel.value === '' && asking.textContent.indexOf('Choose a model…') >= 0,
      askModel ? JSON.stringify(askModel.value) : 'no select');
    check('and it says plainly that it is not choosing one',
      asking.textContent.indexOf('Orbit has no default for this vendor, so it is not choosing one for you.') >= 0);
  }

  // Leave the remembered sheet up for the screenshot.
  window._apolloAgentSessionState.setupAgents[0].defaultModelId = 'claude-fable-5';
  window._apolloAgentSessionState.lastUsed = {
    workspaceRoot: 'C:\Sivants Projects', models: { 'claude-code': 'claude-sonnet-5' },
  };
  window._apolloAgentSessionState.chosenPath = 'C:\Sivants Projects';
  window._apolloAgentSessionState.pathIsRemembered = true;
  window._apolloAgentSessionState.selectedModel = null;
  window._apolloAgentSessionRenderSetup();
  await settle();
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'new-chat-modal',
    label: 'New chat modal',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  window._apolloAgentSessionState.available = true;
  const staleHost = document.getElementById('apollo-as-modal-host');
  if (staleHost) staleHost.remove();
  await window._apolloAgentSessionOpenSetup();
  await new Promise(r => setTimeout(r, 400));
  const host = document.getElementById('apollo-as-modal-host');
  const modal = host && host.querySelector('.apollo-as-modal');
  check('New chat opens a modal', !!modal);
  if (!modal) return { checks };
  const hostRect = host.getBoundingClientRect();
  const rect = modal.getBoundingClientRect();
  const dx = Math.abs((rect.left + rect.width / 2) - (hostRect.left + hostRect.width / 2));
  const dy = Math.abs((rect.top + rect.height / 2) - (hostRect.top + hostRect.height / 2));
  check('the modal is centred over the window', dx < 3 && dy < 3, 'offset ' + Math.round(dx) + ',' + Math.round(dy));
  check('the backdrop covers the whole viewport',
    Math.round(hostRect.width) === window.innerWidth && Math.round(hostRect.height) === window.innerHeight,
    Math.round(hostRect.width) + 'x' + Math.round(hostRect.height) + ' vs ' + window.innerWidth + 'x' + window.innerHeight);
  check('it is a modal OVER whatever was already on screen, not a replacement',
    !!document.querySelector('#apollo-sidebar .apollo-as-sidebar'));
  check('the modal is the design width', rect.width <= 562 && rect.width > 400, Math.round(rect.width) + 'px');
  const text = modal.textContent;
  check('the kind cards carry their verbatim subtitles',
    text.indexOf('Thinks, plans, writes. Reads your projects but changes nothing.') >= 0
    && text.indexOf('Does the work in a project directory — edits files, runs commands.') >= 0);
  check('the kind cards carry their orbs', modal.querySelectorAll('.apollo-as-choice-orb').length >= 2);
  check('the project folder is a path field with a Choose button',
    !!modal.querySelector('.apollo-as-path')
    && [...modal.querySelectorAll('button')].some(b => b.textContent.trim() === 'Choose…'));
  check('the path is never pre-filled',
    (modal.querySelector('.apollo-as-path') || {}).textContent === 'No folder chosen');
  check('Orbit never picks this for you', text.indexOf('Orbit never picks this for you.') >= 0);
  check('Agent and Model sit side by side', !!modal.querySelector('.apollo-as-two-up'));
  check('the vendor line is interpolated, not hardcoded Anthropic',
    !/Anthropic · signed in as you · your plan pays for this/.test(text));
  check('the sheet never invents a plan',
    !/your plan pays for this/i.test(text));
  check('it either states the billing source honestly or says it has no model list',
    text.indexOf('Billing source not established for this Session.') >= 0
    || /Orbit has no model list for/.test(text)
    || /Orbit has no default for this vendor/.test(text),
    'len=' + text.length + ' tail=' + JSON.stringify(text.slice(-220)));
  check('the agent field carries the provider mark',
    !!modal.querySelector('.apollo-as-agent-field .apollo-as-provider-icon, .apollo-as-agent-field .apollo-as-agent-orb'));
  check('How far it can reach shows Full Access only, with the reason',
    text.indexOf('Full Access') >= 0 && text.indexOf('Project Access is not offered yet') >= 0);
  check('Project Access is not offered as a control',
    ![...modal.querySelectorAll('button, input, option')].some(n => /Project Access$/.test(n.textContent.trim())));
  // #7059 made this conditional on the runner's measured auth plan
  // (_apolloAgentSessionConfigurationChoice, audit-039). What must hold either way:
  // exactly ONE configuration is presented, it is never a choice between two, and a
  // runner Orbit cannot work out says so instead of claiming a login.
  const configOptions = [
    'Isolated Session configuration',
    'You will sign in inside this Session',
    'Configuration not established',
  ].filter(option => text.indexOf(option) >= 0);
  const reusesExisting = /Your existing .* login/.test(text);
  check('Agent configuration presents exactly one configuration, never a choice',
    (configOptions.length + (reusesExisting ? 1 : 0)) === 1,
    'matched: ' + configOptions.join(' | ') + (reusesExisting ? ' | existing-login' : ''));
  check('and it never offers the normal CLI configuration as an option',
    !/<(?:button|option|input)[^>]*>[^<]*Your normal CLI configuration/i.test(modal.innerHTML));
  check('the footer carries the password guard line',
    text.indexOf('Orbit never asks for your password inside a chat.') >= 0);
  check('the footer offers Cancel and the primary action',
    [...modal.querySelectorAll('button')].some(b => b.textContent.trim() === 'Cancel')
    && [...modal.querySelectorAll('button')].some(b => b.textContent.trim() === 'Agree and start'));
  check('Start is refused until a folder is chosen',
    [...modal.querySelectorAll('button')].find(b => b.textContent.trim() === 'Agree and start').disabled === true);
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'new-chat-escape',
    label: 'Escape closes the modal',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const before = !!document.getElementById('apollo-as-modal-host');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise(r => requestAnimationFrame(r));
  check('the modal was open before Escape, so the next check is not vacuous', before);
  check('Escape closes the modal', !document.getElementById('apollo-as-modal-host'));
  check('and leaves the workspace it was over untouched',
    !!document.querySelector('#apollo-agent-session-panel .apollo-as-workspace'));
  check('with no side effect on the chosen folder',
    !window._apolloAgentSessionState.chosenPath);
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'input-modes',
    label: 'degraded input surfaces',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  // Remount unconditionally: an earlier phase re-rendered the workspace, so the
  // conversation DOM is gone even though the model object survives.
  window._apolloAgentSessionState.channelMode = 'structured';
  window._apolloAgentSessionState.modeNotices = [];
  window._apolloAgentSessionState.inputMode = null;
  window._apolloAgentSessionMountConversation();
  window._apolloAgentSessionState.hasLease = true;
  window._apolloAgentSessionState.conv.inputBlocked = false;
  window._apolloAgentSessionState.conv.ended = false;
  window._apolloAgentSessionState.ended = false;
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  window._apolloAgentSessionState.inputMode = 'composer_ready';
  window._apolloAgentSessionPaintConversation();
  await settle();
  check('composer_ready shows the composer and no degradation bar',
    document.getElementById('apollo-as-composer').hidden === false
    && !document.querySelector('.apollo-as-raw-bar'));

  window._apolloAgentSessionSetInputMode('private_input');
  await settle();
  const priv = document.querySelector('.apollo-as-raw-bar[data-input-mode="private_input"]');
  check('private_input has its own surface', !!priv);
  check('private_input carries its verbatim copy', !!priv
    && priv.textContent.indexOf('Type it straight into the terminal. Orbit stopped recording before this prompt appeared and won’t start again for the rest of this session.'.replace('’', "'")) >= 0);
  check('private_input offers a masked field, not the composer',
    !!priv && (priv.querySelector('input') || {}).type === 'password');
  check('the composer is hidden rather than shown disabled',
    document.getElementById('apollo-as-composer').hidden === true);
  check('the transition dropped a timestamped notice in the stream',
    !!document.querySelector('.apollo-as-mode-notice .apollo-as-mode-time'));

  window._apolloAgentSessionSetInputMode('auth_blocked');
  await settle();
  const auth = document.querySelector('.apollo-as-raw-bar[data-input-mode="auth_blocked"]');
  check('auth_blocked has its own surface', !!auth);
  check('auth_blocked carries its verbatim copy', !!auth
    && auth.textContent.indexOf('Signed out underneath the session') >= 0
    && auth.textContent.indexOf('Nothing was sent.') >= 0);
  const labels = auth ? [...auth.querySelectorAll('button')].map(b => b.textContent.trim()) : [];
  check('auth_blocked offers the three designed actions',
    labels.indexOf('End this session') >= 0
    && labels.indexOf('Sign in again in a new session') >= 0
    && labels.indexOf("Copy what's on screen") >= 0, labels.join(' | '));
  check('auth_blocked has no typing field at all', !!auth && auth.querySelectorAll('input').length === 0);

  window._apolloAgentSessionSetInputMode('raw');
  await settle();
  const raw = document.querySelector('.apollo-as-raw-bar[data-input-mode="raw"]');
  check('the composer is not just marked hidden but actually gone from the layout',
    document.getElementById('apollo-as-composer').getBoundingClientRect().height === 0,
    'height=' + document.getElementById('apollo-as-composer').getBoundingClientRect().height);
  check('raw has its own surface with its own copy', !!raw
    && raw.textContent.indexOf('Typing goes straight to the terminal') >= 0
    && raw.textContent.indexOf('no send button, no editing before it lands') >= 0);
  const notices = [...document.querySelectorAll('.apollo-as-mode-notice')].length;
  check('each transition is watched, not discovered', notices >= 3, 'notices: ' + notices);
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'artifacts',
    label: 'artifacts rail',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  window._apolloAgentSessionState.artifactsOpen = false;
  window._apolloAgentSessionState.artifactsGit = null;
  window._apolloAgentSessionState.sessionId = null;
  window._apolloAgentSessionState.candidate = null;
  window._apolloAgentSessionRenderWorkspace('<div id="proof-body"></div>', { title: 'Proof' });
  await settle();
  const rail = document.getElementById('apollo-as-artifacts');
  check('the rail exists in the workspace', !!rail);
  check('it starts closed', !!rail && rail.hidden === true);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, shiftKey: true, bubbles: true }));
  await settle();
  check('Ctrl+Shift+A opens it', !!rail && rail.hidden === false);
  check('the rail is the design width', Math.round(rail.getBoundingClientRect().width) === 320,
    Math.round(rail.getBoundingClientRect().width) + 'px');
  check('the header names the shortcut', rail.textContent.indexOf('Ctrl+Shift+A') >= 0);
  window._apolloAgentSessionPaintArtifacts();
  await settle();
  check('the empty state is the verbatim STRINGS.md line',
    (document.querySelector('.apollo-as-art-empty') || { textContent: '' }).textContent.trim()
      === 'Artifacts will appear here as we work.');
  // With a session and git facts, the three cards appear.
  window._apolloAgentSessionState.sessionId = 'proof-live';
  window._apolloAgentSessionState.artifactsGit = { slug: 'orbit', isRepo: true,
    staged: [{ file: 'src/dashboard.html' }], modified: [{ file: 'src/dashboard.css' }], untracked: [] };
  window._apolloAgentSessionPaintArtifacts();
  await settle();
  const text = rail.textContent;
  check('Changed-in names the project', text.indexOf('Changed in orbit') >= 0);
  check('Checks is present and says what it does not know', text.indexOf('Checks') >= 0
    && text.indexOf('It will not report one it did not run.') >= 0);
  check('the provenance card lives in the rail, not on a page of its own',
    !!rail.querySelector('.apollo-as-art-provenance')
    && text.indexOf('not Pipeline-verified') >= 0);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, shiftKey: true, bubbles: true }));
  await settle();
  check('the shortcut closes it again', rail.hidden === true);
  // Leave it open so the screenshot shows the rail rather than the space it left.
  window._apolloAgentSessionToggleArtifacts();
  window._apolloAgentSessionPaintArtifacts();
  await settle();
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'refusal',
    label: 'refusal screen',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  window._apolloAgentSessionRenderRefusal({
    refused: true, reason: 'workspace-changed-before-spawn:substituted',
    message: 'The selected project folder could not be confirmed.', profileKind: 'full_access',
  });
  await settle();
  const body = document.querySelector('.apollo-as-state-refusal');
  check('the folder refusal renders', !!body);
  const text = body ? body.textContent : '';
  check('it still says the gate is working, not an error',
    text.indexOf('This is the launch gate working, not an error. Nothing is broken.') >= 0);
  check('it names the anomaly in plain words',
    text.indexOf('A different folder is sitting at that path now. It is not the folder you agreed to.') >= 0);
  check('it never shows the internal name',
    text.indexOf('substituted') < 0 && text.indexOf('WORKSPACE_IDENTITY') < 0);
  check('the path-is-never-proof paragraph is verbatim',
    text.indexOf("A path on its own is never proof. Orbit checks the folder's identity before it starts, before it accepts your first keystroke, and again whenever you come back.") >= 0);
  check('the remedy is the Full Access one', text.indexOf('Correct the folder') >= 0);
  check('Confirm Project Access again is not offered', text.indexOf('Confirm Project Access again') < 0);
  check('the profile is shown', !!body.querySelector('.apollo-as-refusal-profile'));
  check('the shield is shown', !!body.querySelector('.apollo-as-shield'));
  // Every one of the seven identity results, plus the gate sentence, translates.
  const untranslated = ['renamed', 'substituted', 'volume_changed', 'link_introduced', 'missing',
    'not_a_directory', 'mapping_changed'].filter((key) => {
      // A top-level const in a classic script lives in the global LEXICAL scope, so it
      // is reachable by bare name and never as a property of window.
      const table = _APOLLO_AGENT_SESSION_IDENTITY_ANOMALIES;
      const entry = table ? table[key] : null;
      return !entry || !entry.plain;
    });
  check('all seven folder-identity results have a plain-English explanation',
    untranslated.length === 0, untranslated.join(','));

  // Gate off is a DIFFERENT screen with no folder remedy.
  window._apolloAgentSessionRenderRefusal({ refused: true, reason: 'ship-switch-off',
    message: 'New Agent Sessions are turned off in this build.' });
  await settle();
  const gate = document.querySelector('.apollo-as-state-refusal').textContent;
  check('gate-off is its own screen', gate.indexOf('Agent Sessions cannot start yet') >= 0);
  check('gate-off offers no folder remedy', gate.indexOf('Correct the folder') < 0);
  // Leave the anomaly screen up, so the screenshot shows the harder of the two.
  window._apolloAgentSessionRenderRefusal({
    refused: true, reason: 'workspace-changed-before-spawn:substituted',
    message: 'The selected project folder could not be confirmed.', profileKind: 'full_access',
  });
  check('gate-off keeps the re-checks sentence',
    gate.indexOf("Orbit re-checks this before every launch, so it will start working the moment the record changes. We won't guess when that is.") >= 0);
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    id: 'preferences',
    label: 'Preferences → Agent sessions',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  window._apolloAgentSessionState.available = true;
  // Real shapes from /agents, including the case the old page got wrong: an agent that
  // IS installed but is held back by a recorded axis.
  window._apolloAgentPrefsState.loaded = true;
  window._apolloAgentPrefsState.error = null;
  window._apolloAgentPrefsState.agents = [
    { runnerId: 'claude', label: 'Claude Code', vendor: 'Anthropic', launchable: true, signedIn: true,
      executablePresent: true, configIsolationVerified: true, needs: [], billing: 'your own subscription with this vendor' },
    { runnerId: 'codex', label: 'Codex', vendor: 'OpenAI', launchable: false, signedIn: null,
      executablePresent: true, configIsolationVerified: false, needs: ['auth-boundary-proof'] },
    { runnerId: 'grok', label: 'Grok CLI', vendor: 'xAI', launchable: false, signedIn: null,
      executablePresent: false, configIsolationVerified: false, needs: ['developer-parity-fixtures'] },
  ];
  // Absent config: recording is ON (recorded 2026-09-03, Chris Rupp).
  window._apolloAgentPrefsState.recordingPreferences = { globalDefault: 'on', projects: [] };
  window._apolloAgentPrefsState.grants = [];
  const host = document.createElement('div');
  host.id = 'proof-prefs';
  // On top of the session panel so the screenshot shows what was measured.
  host.style.cssText = 'position:fixed;inset:0;width:900px;background:#fffdf8;z-index:100000;overflow:auto';
  try {
    host.innerHTML = window._apolloRenderAgentSessionPrefs();
  } catch (e) {
    check('the preferences renderer did not throw', false, String(e && e.message || e));
    document.body.appendChild(host);
    return { checks };
  }
  document.body.appendChild(host);
  await settle();

  const page = host.querySelector('.apollo-as-agent-prefs');
  check('the preferences page renders', !!page);
  check('the page is capped at the design width',
    !!page && Math.round(page.getBoundingClientRect().width) <= 720,
    page ? Math.round(page.getBoundingClientRect().width) + 'px' : 'n/a');
  const cards = host.querySelectorAll('.ah-card');
  check('agents render as .ah-card, the vocabulary README:156 named', cards.length === 3, 'cards: ' + cards.length);
  check('each card carries a provider mark, a mono vendor line and a status pill',
    [...cards].every(card => card.querySelector('.apollo-as-provider-icon, .apollo-as-agent-orb')
      && card.querySelector('.ah-vendor') && card.querySelector('.ah-status')));
  const pills = [...host.querySelectorAll('.ah-status')].map(n => n.textContent.trim());
  check('the ready agent reads Ready', pills[0] === 'Ready', pills.join(' | '));
  check('an INSTALLED but unlaunchable agent is not called Not detected',
    pills[1] === 'Not available yet', pills.join(' | '));
  check('only a genuinely absent executable reads Not detected',
    pills[2] === 'Not detected', pills.join(' | '));
  check('the unavailable reason is in plain English, never an axis name',
    host.textContent.indexOf('auth-boundary-proof') < 0
    && host.textContent.indexOf("its sign-in flow has not been checked against Orbit’s safety rules") >= 0);
  check('the guidance sentence is present verbatim',
    host.textContent.indexOf('Orbit cannot install or repair external agents. Install it separately, or point Orbit at an existing executable, then refresh statuses.') >= 0);
  // Recorded 2026-09-03, Chris Rupp: the modal is the ONLY entry point.
  const startMatch = /Start a [sS]ession.{0,20}/.exec(host.textContent);
  check('Preferences offers no Start button at all',
    host.querySelectorAll('.ah-start').length === 0 && !startMatch,
    startMatch ? 'found: ' + startMatch[0] : 'buttons=' + host.querySelectorAll('.ah-start').length);
  check('Permissions & diagnostics is a disclosure holding the rules editor',
    [...host.querySelectorAll('.ah-disclosure > summary')].some(n => /Permissions & diagnostics/.test(n.textContent)));

  // Recording: exactly ONE switch, and the per-project list is gone.
  const recordingSelects = [...host.querySelectorAll('.apollo-as-recording-control select')];
  check('there is exactly one recording switch', recordingSelects.length === 1,
    'selects: ' + recordingSelects.length);
  check('the per-project recording list is gone',
    host.querySelectorAll('.apollo-as-recording-projects').length === 0);
  check('recording is on by default and says so with the 30-day copy',
    recordingSelects.length === 1 && recordingSelects[0].value === 'on'
    && /encrypted local transcript of each new Session for 30 days/.test(host.textContent),
    recordingSelects.length ? recordingSelects[0].value : 'none');
  check('and it still says a Session can be stopped and never restarts',
    /You can stop recording inside any Session, and it never restarts for that Session\./.test(host.textContent));

  // Grants: a real list or NO SECTION. A heading over "nothing to show" was a stub.
  check('the Full Access by project section is omitted when nothing feeds it',
    host.querySelectorAll('.apollo-as-agent-grants').length === 0
    && host.textContent.indexOf('No saved project agreements to show.') < 0, '');

  // ONE page width for the whole Preferences page, the design's 720px.
  const pageWidth = page ? Math.round(page.getBoundingClientRect().width) : 0;
  check('the Agent sessions page is capped at the design width inside a 900px host',
    pageWidth > 0 && pageWidth <= 760, pageWidth + 'px in a 900px host');
  // And the cap applies to the WHOLE Preferences body, including the Apollo model
  // section at the top — measured on the real panel, in a window far wider than 720.
  // Render the REAL Preferences panel and measure it in a window far wider than the
  // design's 720px cap. The operator's window is 2275 wide and the page used to
  // stretch the whole way, Apollo model section included.
  if (typeof window._apolloRenderPrefsPanel === 'function') {
    try { window._apolloRenderPrefsPanel(); } catch (e) { /* measured below */ }
  }
  await settle();
  const prefsBody = document.querySelector('#apollo-prefs-panel .apollo-inline-panel-body');
  if (prefsBody) {
    const panelHost = document.getElementById('apollo-prefs-panel');
    if (panelHost) {
      panelHost.classList.add('open');
      panelHost.style.cssText = 'position:fixed;inset:0;transform:none;visibility:visible;z-index:100001;background:#fffdf8';
    }
    await settle();
    const probe = document.createElement('div');
    probe.textContent = 'width probe';
    prefsBody.appendChild(probe);
    await settle();
    const probeWidth = Math.round(probe.getBoundingClientRect().width);
    probe.remove();
    check('the Preferences body caps every section, not just Agent sessions',
      probeWidth > 0 && probeWidth <= 760,
      probeWidth + 'px in a ' + window.innerWidth + 'px window');
  } else {
    check('the Preferences body caps every section, not just Agent sessions',
      false, 'no #apollo-prefs-panel body to measure');
  }
  return { checks, keepHost: true };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
  {
    // -- #7150: an ACP Session, through the same surface and the same rules ------
    //
    // The frames below are the ones `acp-channel.js` produces from the COMMITTED
    // OpenCode capture, transcribed into the shape `session-runtime.js` puts on the
    // viewer socket. The point of the phase is that nothing on this screen knows that:
    // it is the same conversation surface, driven by the same frame types, and the
    // proof is that a message, a tool card, an approval card answered exactly once, a
    // stop and the raw toggle all behave identically.
    id: 'acp-session',
    label: 'an ACP Session renders through the same conversation surface',
    script: String.raw`(async () => { const checks = []; try {
  ${SHOW_PANEL}
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail == null ? null : String(detail) });
  const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const model = window.OrbitAgentSessionConversation;

  window._apolloAgentSessionState.channelMode = 'structured';
  window._apolloAgentSessionMountConversation();
  window._apolloAgentSessionState.hasLease = true;
  window._apolloAgentSessionState.inputMode = 'composer_ready';
  const conv = window._apolloAgentSessionState.conv;
  const feed = (frame) => model.reduceFrame(conv, frame);
  const TOOL_CALL_ID = 'call_a2ff25c110f64f5b899ee8ff';

  // The user's own turn comes from the composer, locally. The agent never authors it.
  model.appendUserTurn(conv, 'Run the shell command: echo orbit-acp-probe');

  // Streamed prose, then the finished message the ACP client synthesises at the point
  // the fold expects one. Without the second, the reply vanishes when the turn ends.
  feed({ type: 'agent-event', kind: 'delta', event: { type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Running it now.' } } } });
  feed({ type: 'agent-event', kind: 'assistant',
    event: { type: 'assistant', message: { role: 'assistant', content: [] } },
    blocks: { role: 'assistant', text: ['Running it now.'], toolUses: [
      { toolUseId: TOOL_CALL_ID, name: 'echo orbit-acp-probe', input: { command: 'echo orbit-acp-probe' } }],
      toolResults: [] },
    timestamp: Date.now() });

  // The approval card, built from a WHOLE registered ask -- the same object the answer
  // is built from. Every field here came from the agent's own request_permission.
  const ask = { requestId: 'acp-perm:0', toolName: 'execute', displayName: 'echo orbit-acp-probe',
    description: null, input: { command: 'echo orbit-acp-probe' }, toolUseId: TOOL_CALL_ID,
    askedAt: Date.now(), generation: 0 };
  feed({ type: 'permission-ask', ask });
  window._apolloAgentSessionPaintConversation();
  await settle();

  const askItem = conv.items.filter(item => item.kind === model.ITEM_KINDS.ASK)[0];
  check('an ACP permission request produced exactly one approval card',
    conv.items.filter(item => item.kind === model.ITEM_KINDS.ASK).length === 1);
  check('the card holds the registered ask WHOLE and by reference', !!askItem && askItem.ask === ask);
  check('and its subject is the agent-supplied input, not a rebuild',
    !!askItem && JSON.stringify(askItem.ask.input) === JSON.stringify({ command: 'echo orbit-acp-probe' }));

  const toolCards = conv.items.filter(item => item.kind === model.ITEM_KINDS.TOOL);
  check('one tool card for one ACP tool call', toolCards.length === 1, 'cards: ' + toolCards.length);
  check('the card and the ask describe the same call',
    !!askItem && toolCards.length === 1 && toolCards[0].toolUseId === askItem.ask.toolUseId);

  // Answered EXACTLY ONCE. The second settle must change nothing.
  model.settleAsk(conv, 'acp-perm:0', 'allow');
  const afterFirst = askItem.status;
  const decidedAs = askItem.decision;
  model.settleAsk(conv, 'acp-perm:0', 'deny');
  check('an answered ask cannot be answered again',
    askItem.status === afterFirst && askItem.decision === decidedAs,
    'status=' + askItem.status + ' decision=' + askItem.decision);
  feed({ type: 'permission-answered', requestId: 'acp-perm:0', outcome: 'sent' });

  feed({ type: 'agent-event', kind: 'user',
    event: { type: 'user', message: { role: 'user', content: [] } },
    blocks: { role: 'user', text: [], toolUses: [], toolResults: [
      { toolUseId: TOOL_CALL_ID, isError: false,
        content: [{ type: 'content', content: { type: 'text', text: 'orbit-acp-probe' } }] }] },
    timestamp: Date.now() });
  check('the tool output attached to the card the ask belonged to', !!toolCards[0].result);
  // The agent may not put words in the user's mouth over ACP either.
  check('the only user turn is the one the composer wrote',
    conv.items.filter(item => item.kind === model.ITEM_KINDS.USER).length === 1);

  // Stop. Delivery and acknowledgement stay two facts.
  feed({ type: 'interrupt-result', delivered: true });
  check('a stop says it was sent, not that the agent stopped', conv.interruptOutstanding === true);
  feed({ type: 'interrupt-acknowledged' });
  check('and clears only when the agent acknowledges it', conv.interruptOutstanding === false);
  feed({ type: 'agent-event', kind: 'result', event: { type: 'result', subtype: 'cancelled' } });

  window._apolloAgentSessionPaintConversation();
  await settle();

  // -- The raw toggle --
  const toggle = document.querySelector('.apollo-as-conv-surface-button');
  check('the conversation offers a raw toggle', !!toggle);
  check('and the conversation is what is showing by default',
    !!document.querySelector('#apollo-as-conv-stream .apollo-msg')
    && !document.querySelector('.apollo-as-plain-transcript'));
  if (toggle) { toggle.click(); await settle(); }
  const plain = document.querySelector('.apollo-as-plain-transcript');
  check('the toggle shows this Session transcript as text', !!plain);
  check('the plain transcript carries the same content, uncarded',
    !!plain && plain.textContent.indexOf('echo orbit-acp-probe') >= 0
    && plain.textContent.indexOf('Running it now.') >= 0);
  check('and nothing interactive lives inside agent-written text',
    !!plain && plain.querySelectorAll('button, a, input').length === 0);
  const back = document.querySelector('.apollo-as-conv-surface-button');
  if (back) { back.click(); await settle(); }
  check('the toggle returns to the conversation rather than being one-way',
    !document.querySelector('.apollo-as-plain-transcript'));

  // -- The chrome's two #7150 claims --
  window._apolloAgentSessionState.chrome = {
    channelMode: 'structured',
    rows: [{ id: 'transcript', label: 'Recording', value: 'Off' },
      { id: 'model', label: 'Model', value: 'model not reported by this agent' }],
    recording: { supported: false, active: false, state: 'unrecorded',
      transcriptAxis: 'RAW_UNRECORDED_ONLY', label: 'OpenCode' },
    model: { requested: null, reported: null, mismatch: false, settled: true },
    billing: { source: 'unknown', measured: false, apiKeySource: null },
    inputLease: { held: true, holder: 'desktop', holderLabel: 'This window' },
  };
  window._apolloAgentSessionApplyChrome();
  await settle();
  const chromeHost = document.querySelector('.apollo-as-chrome-host') || document.body;
  const chromeText = chromeHost.textContent || '';
  check('a runner that can never be recorded does not show "Recording on"',
    chromeText.indexOf('Recording on') < 0, chromeText.slice(0, 160));
  check('it says recording is not available for this agent',
    chromeText.indexOf('Recording not available') >= 0, chromeText.slice(0, 160));
  check('an agent that reported no model is described as silent, never as unavailable',
    chromeText.indexOf('not reported by this agent') >= 0
    && chromeText.toLowerCase().indexOf('model unavailable') < 0, chromeText.slice(0, 200));
  return { checks };
} catch (phaseError) {
  checks.push({ name: 'the phase ran without throwing', ok: false,
    detail: String(phaseError && phaseError.stack || phaseError && phaseError.message || phaseError).slice(0, 400) });
  return { checks };
} })()`,
  },
];

async function main() {
  const startedAt = new Date().toISOString();
  trace(`main: starting; upstream=${UPSTREAM}`);

  let proxy = null;
  try {
    proxy = await startFreshDashboardProxy({ upstream: UPSTREAM });
  } catch (error) {
    trace(`fatal: could not start the fresh-page proxy: ${error?.message || error}`);
    app.exit(1);
    return;
  }
  const url = `http://127.0.0.1:${proxy.port}/#apollo`;
  trace(`main: serving the on-disk dashboard at ${url}`);

  const win = new BrowserWindow({
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: false },
  });

  let page = null;
  try {
    await win.loadURL(url);
    trace('main: page loaded');
    page = await win.webContents.executeJavaScript(IN_PAGE_PROOF, true);
    trace('main: in-page proof returned');
  } catch (error) {
    page = { fatal: `harness error: ${error?.message || error}` };
  }

  const checks = page?.checks || [];
  const screenshots = [];
  if (!page?.fatal) {
    const shotDir = join(repoRoot, 'context', 'audits', 'agent-sessions-7052-screens');
    try { mkdirSync(shotDir, { recursive: true }); } catch { /* already there */ }
    for (const phase of DESIGN_PHASES) {
      let result = null;
      try {
        result = await win.webContents.executeJavaScript(phase.script, true);
      } catch (error) {
        result = { checks: [{ name: `phase ${phase.id} ran`, ok: false, detail: String(error?.message || error) }] };
      }
      for (const entry of (result?.checks || [])) checks.push(entry);
      trace(`phase ${phase.id}: ${(result?.checks || []).length} checks`);
      try {
        const image = await win.webContents.capturePage();
        const SHOT_NAMES = {
          sidebar: 'sidebar-apollo-view',
          'new-chat-from-apollo-view': 'flow-1-modal',
          preferences: 'prefs-720',
        };
        const file = join(shotDir, `${SHOT_NAMES[phase.id] || phase.id}.png`);
        writeFileSync(file, image.toPNG());
        screenshots.push(file);
      } catch (error) {
        trace(`phase ${phase.id}: screenshot failed — ${error?.message || error}`);
      }
    }
  }
  const failures = checks.filter(entry => !entry.ok);
  // A clean run that asserted nothing proves nothing, so the count is part of the bar.
  // The bar rose with #7052: 45 conversation checks plus the design-conformance phases.
  const proved = !page?.fatal && checks.length >= 100 && failures.length === 0;

  const report = {
    generatedAt: startedAt,
    completedAt: new Date().toISOString(),
    proves: 'the structured-channel conversation surface, in the shipped page',
    pageUrl: url,
    upstream: UPSTREAM,
    windowSize: WINDOW_SIZE,
    electron: process.versions.electron,
    fatal: page?.fatal || null,
    stack: page?.stack || null,
    notes: page?.notes || [],
    streamRect: page?.streamRect || null,
    controls: { before: page?.controlsBefore ?? null, after: page?.controlsAfter ?? null },
    wire: { sent: page?.sent || [] },
    screenshots,
    checks,
    passed: checks.length - failures.length,
    of: checks.length,
    verdict: proved ? 'CONVERSATION_RENDERER_PROVED' : 'CONVERSATION_RENDERER_NOT_PROVED',
  };

  const outPath = join(repoRoot, 'context', 'audits', 'agent-sessions-conversation-proof.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  trace('Orbit — Agent Sessions conversation-renderer proof');
  if (page?.fatal) console.log(`FATAL: ${page.fatal}`);
  if (page?.stack) console.log(page.stack);
  for (const note of report.notes) console.log(`note: ${note}`);
  for (const entry of failures) console.log(`[FAIL] ${entry.name}${entry.detail ? ' — ' + entry.detail : ''}`);
  for (const shot of screenshots) console.log(`screenshot: ${shot}`);
  console.log(`clean: ${report.passed}/${report.of}`);
  console.log(`verdict: ${report.verdict}`);
  console.log(`report: ${outPath}`);

  try { win.destroy(); } catch { /* already gone */ }
  try { proxy.server.close(); } catch { /* already gone */ }
  app.exit(proved ? 0 : 1);
}

// Electron does not emit `ready` until the ESM entry module has finished evaluating,
// so a top-level `await main()` that does slow work first deadlocks the app before it
// ever starts. Hand main() to whenReady instead and let module evaluation return.
app.whenReady().then(main).catch((error) => {
  trace(`fatal: ${error?.stack || error}`);
  app.exit(1);
});

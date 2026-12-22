/* Apollo Live is a separate, private conversation. Chat's mounted DOM is never rebuilt. */
(function () {
  'use strict';
  function mount({ root, chatBody, titlebar, standalone = false }) {
    if (root._apolloLiveMode) return root._apolloLiveMode;
    const doc = root.ownerDocument, win = doc.defaultView, bridge = win.orbit?.apolloLive;
    const el = (tag, cls, text) => { const n = doc.createElement(tag); n.className = cls || ''; if (text != null) n.textContent = text; return n; };
    const button = (text, action) => { const n = el('button', 'al-button', text); n.type = 'button'; n.onclick = action; return n; };
    let snapshot = null, selectedId = null, mode = 'chat', fresh = false, destroyed = false, flight = null;
    let unread = 0, seen = new Set(), sending = false, stopState = '', error = '', drawerReturn = null;
    let pendingSend = null, reportedState = '', reportingState = false, drawerTab = 'Transcript', drawerContent = null;
    let statusGeneration = 0, mutations = 0, liveView = 'chat';
    const goalDrafts = new Map();
    const endedElapsed = new Map();
    const proposals = new Map(), controllers = new Set();
    const tabs = el('div', 'al-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Apollo conversation');
    const chatTab = button('Chat', () => select('chat')), liveTab = button('Live', () => select('live'));
    [chatTab, liveTab].forEach(n => n.setAttribute('role', 'tab')); if (!standalone) tabs.append(chatTab, liveTab); else { tabs.removeAttribute('role'); tabs.setAttribute('aria-label', 'Apollo Live controls'); } titlebar.append(tabs);
    const body = el('section', 'apollo-live-body'); body.hidden = true; body.setAttribute('aria-label', 'Private Apollo Live'); chatBody.after(body);
    body.id = 'apollo-live-panel'; body.setAttribute('role', 'tabpanel'); if (standalone) { body.setAttribute('role', 'region'); body.setAttribute('aria-label', 'Private Apollo Live'); } else body.setAttribute('aria-labelledby', 'apollo-live-tab');
    chatBody.id ||= 'apollo-chat-panel'; chatBody.setAttribute('role', 'tabpanel'); chatBody.setAttribute('aria-labelledby', 'apollo-chat-tab');
    chatTab.id = 'apollo-chat-tab'; liveTab.id = 'apollo-live-tab'; chatTab.setAttribute('aria-controls', chatBody.id); liveTab.setAttribute('aria-controls', body.id);
    const header = el('header', 'al-header'), meeting = el('div', 'al-meeting'), elapsed = el('span', 'al-elapsed'), state = el('span', 'al-state');
    const tools = el('div', 'al-controls'); const privacy = el('span', 'al-private', 'Only you');
    const pause = button('Pause suggestions', () => mutate('apollo_live_assistant_suggestions', s => ({ enabled: !s.session.assistant.suggestionsEnabled })).catch(() => {}));
    const quiet = button('Be quieter', () => mutate('apollo_live_assistant_suggestions', s => ({ enabled: s.session.assistant.suggestionsEnabled !== false, quiet: !s.session.assistant.quiet })).catch(() => {}));
    const stop = button('Stop Apollo', () => { stopState = 'stopping'; render(); mutate('apollo_live_leave', () => ({}), true).catch(() => {}); });
    const drawerButton = button('Transcript · Goal · Context', () => openDrawer()); tools.append(privacy, pause, quiet, stop, drawerButton);
    stop.classList.add('al-stop');
    drawerButton.classList.add('al-details-button');
    if (standalone) {
      const options = el('details', 'al-options');
      const summary = el('summary', 'al-button', 'Options');
      const choices = el('div', 'al-options-content');
      choices.append(pause, quiet); options.append(summary, choices);
      tools.replaceChildren(privacy, drawerButton, options, stop);
      drawerButton.textContent = 'Meeting details';
    }
    header.append(meeting, elapsed, state, tools); const banner = el('div', 'al-banner'); banner.setAttribute('role', 'status');
    const lane = el('div', 'al-lane'); lane.setAttribute('aria-label', 'Live conversation'); lane.tabIndex = 0;
    lane.setAttribute('role', 'log'); lane.setAttribute('aria-live', 'off');
    const viewTabs = el('div', 'al-view-tabs'); viewTabs.setAttribute('role', 'tablist'); viewTabs.setAttribute('aria-label', 'Meeting workspace');
    const conversationTab = button('Chat', () => selectView('chat')), notesTab = button('Notes', () => selectView('notes'));
    const notesPanel = el('section', 'al-notes-panel'); notesPanel.hidden = true; notesPanel.tabIndex = 0;
    lane.id = 'al-conversation'; notesPanel.id = 'al-meeting-notes'; notesPanel.setAttribute('role', 'tabpanel');
    for (const [tab, id, panel] of [[conversationTab, 'al-conversation-tab', lane], [notesTab, 'al-notes-tab', notesPanel]]) {
      tab.id = id; tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', panel.id); panel.setAttribute('aria-labelledby', id);
    }
    viewTabs.append(conversationTab, notesTab);
    viewTabs.onkeydown = e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      selectView(e.key === 'Home' ? 'chat' : e.key === 'End' ? 'notes' : liveView === 'chat' ? 'notes' : 'chat');
      (liveView === 'chat' ? conversationTab : notesTab).focus();
    };
    const newMessages = button('New messages', () => { lane.scrollTop = lane.scrollHeight; unread = 0; renderBadge(); }); newMessages.hidden = true;
    const composer = el('form', 'al-composer'), input = el('textarea', 'al-input'); input.rows = 1; input.placeholder = 'Ask Apollo privately…'; input.setAttribute('aria-label', 'Private message to Apollo');
    input.maxLength = 4000; input.oninput = () => renderControls();
    const send = button('Send', () => submit()); composer.append(input, send); composer.onsubmit = e => { e.preventDefault(); submit(); };
    input.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); } };
    const drawer = el('aside', 'al-drawer'); drawer.hidden = true; drawer.setAttribute('aria-label', 'Meeting details');
    const scrim = button('Close meeting details', () => closeDrawer()); scrim.className = 'al-scrim'; scrim.setAttribute('aria-label', 'Close meeting details'); scrim.tabIndex = -1; scrim.hidden = true;
    const services = el('details', 'al-services'), serviceChoices = el('div', 'live-service-choices');
    services.append(el('summary', '', 'Capture & assistant · providers and allowances'), serviceChoices);
    const captureNotice = el('div', 'al-banner'); captureNotice.hidden = true; captureNotice.setAttribute('role', 'status');
    body.append(header, services, viewTabs, banner, captureNotice, lane, notesPanel, newMessages, composer, scrim, drawer);
    if (standalone) {
      tools.querySelector('.al-options-content').append(services);
      services.querySelector('summary').textContent = 'Providers & usage';
      const hint = el('div', 'al-composer-hint', 'Private to you · Enter to send');
      composer.after(hint);
      send.classList.add('al-send');
    }
    if (bridge?.setPinned && bridge?.getState) {
      const pin = button('Keep on top', async () => { try { const result = await bridge.setPinned(pin.getAttribute('aria-pressed') !== 'true'); if (result?.ok === false) throw new Error('Pin unavailable'); pin.setAttribute('aria-pressed', String(result.pinned === true)); } catch { error = 'Keep on top could not be changed.'; render(); } });
      pin.setAttribute('aria-pressed', 'false'); tabs.append(pin); Promise.resolve(bridge.getState()).then(s => pin.setAttribute('aria-pressed', String(s?.pinned === true))).catch(() => {});
    }
    const active = s => s?.session?.assistant?.enabled === true && ['waiting_for_transcript', 'transcribing', 'degraded'].includes(s.session.status);
    const assistantReady = s => s?.assistant?.available === true && s.assistant.accountReady !== false && s.assistant.allowance?.blocked !== true && !s.session?.assistant?.failureCode;
    const declared = (s, tool) => s?.capabilities?.tools?.includes(tool) === true;
    async function providerChange(tool, args) {
      if (!fresh || mutations || destroyed) return;
      mutations++; render();
      try {
        const current = await call('apollo_live_status');
        if (destroyed || !declared(current, tool) || tool !== 'apollo_live_assistant_check' && current.session && !['stopped', 'ended'].includes(current.session.status)) throw new Error('Provider selection is locked while capture is active or its stop is unconfirmed.');
        await call(tool, args); error = ''; await refresh(true);
      } catch (e) { error = String(e.message || e); fresh = false; }
      finally { mutations--; render(); }
    }
    async function call(tool, args = {}) {
      const controller = new win.AbortController(); controllers.add(controller);
      const timer = win.setTimeout(() => controller.abort(), ['apollo_live_status', 'apollo_live_assistant_select', 'apollo_live_assistant_check'].includes(tool) ? 120000 : 15000);
      try {
        const response = await win.fetch('/api/plugins/orbit-apollo-live/call-tool', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool, args }), signal: controller.signal });
        const data = await response.json(); if (!response.ok || data.ok === false) throw new Error(data.error || 'Request not confirmed');
        const result = Object.prototype.hasOwnProperty.call(data, 'result') ? data.result : data;
        if (result?.error && !Object.prototype.hasOwnProperty.call(result, 'session')) throw new Error(result.error);
        return result;
      } finally { win.clearTimeout(timer); controllers.delete(controller); }
    }
    async function refresh(force = false) {
      if (destroyed) return; if (!force && mutations) return; if (flight && !force) return flight;
      const generation = ++statusGeneration;
      const request = call('apollo_live_status').then(s => { if (destroyed || generation !== statusGeneration) return; fresh = true; snapshot = s; if (!selectedId && s.session) selectedId = s.session.id; render(); }).catch(() => { if (generation !== statusGeneration || destroyed) return; fresh = false; render(); }).finally(() => { if (flight === request) flight = null; }); flight = request; return request;
    }
    async function mutate(tool, argsFor, leaving = false, expectedMessage = null) {
      const id = selectedId;
      mutations++; const generation = ++statusGeneration;
      try {
        const s = await call('apollo_live_status');
        if (destroyed || selectedId !== id || s.session?.id !== id || !declared(s, tool) || (!leaving && (!active(s) || s.capabilities?.privateAssistant !== true || !assistantReady(s)))) throw new Error('Meeting or capability changed. Refresh before trying again.');
        if (expectedMessage) { const currentMessage = s.session.assistant.messages?.find(item => item.id === expectedMessage.id); if (!currentMessage || currentMessage.role !== 'assistant' || currentMessage.proposal?.operation !== 'queue.create' || currentMessage.retracted || currentMessage.status !== 'complete' || JSON.stringify(currentMessage.proposal) !== JSON.stringify(expectedMessage.proposal) || currentMessage.preparedDraftId) throw new Error('This proposal is no longer current.'); }
        if (generation === statusGeneration) { snapshot = s; fresh = true; }
        await call(tool, { sessionId: id, ...argsFor(s) });
        if (selectedId === id) { error = ''; await refresh(true); if (leaving) stopState = ['stopped', 'ended'].includes(snapshot?.session?.status) ? '' : snapshot?.session?.status === 'stopping' ? 'stopping' : 'unconfirmed'; }
      } catch (e) { if (selectedId === id) { fresh = false; error = String(e.message || e); if (leaving) stopState = 'unconfirmed'; } throw e; }
      finally { mutations--; render(); }
    }
    async function submit() {
      const text = input.value.trim(); if (!text || sending || !fresh || !active(snapshot) || snapshot.session.id !== selectedId) return;
      sending = true; renderControls(); const original = input.value, id = selectedId;
      if (!pendingSend || pendingSend.text !== text || pendingSend.sessionId !== id) pendingSend = { text, sessionId: id, clientMessageId: win.crypto?.randomUUID?.() || 'live-' + Math.random().toString(36).slice(2) };
      const clientMessageId = pendingSend.clientMessageId;
      try { await mutate('apollo_live_assistant_message', () => ({ text, clientMessageId })); if (selectedId === id && input.value === original) { input.value = ''; pendingSend = null; } }
      catch { error = 'Message delivery is unconfirmed. Check the conversation before sending again.'; }
      finally { sending = false; render(); }
    }
    function renderBadge() { liveTab.textContent = unread && mode !== 'live' ? 'Live (' + unread + ')' : 'Live'; conversationTab.textContent = liveView === 'notes' && unread ? 'Chat (' + unread + ')' : 'Chat'; newMessages.hidden = !unread || mode !== 'live' || liveView !== 'chat'; newMessages.textContent = unread + ' new messages'; }
    function selectView(next) {
      liveView = next;
      lane.hidden = next !== 'chat'; notesPanel.hidden = next !== 'notes'; composer.hidden = next !== 'chat';
      const hint = body.querySelector('.al-composer-hint'); if (hint) hint.hidden = next !== 'chat';
      for (const [tab, name] of [[conversationTab, 'chat'], [notesTab, 'notes']]) { tab.setAttribute('aria-selected', String(next === name)); tab.tabIndex = next === name ? 0 : -1; }
      renderBadge();
    }
    function select(next) { if (standalone) next = 'live'; mode = next; root.classList.toggle('apollo-live-active', next === 'live'); chatBody.hidden = next !== 'chat'; body.hidden = next !== 'live'; chatTab.setAttribute('aria-selected', String(next === 'chat')); liveTab.setAttribute('aria-selected', String(next === 'live')); chatTab.tabIndex = next === 'chat' ? 0 : -1; liveTab.tabIndex = next === 'live' ? 0 : -1; Promise.resolve(bridge?.setMode?.(next)).catch(() => {}); win.dispatchEvent(new win.CustomEvent('apollo-live:mode-changed', { detail: { mode: next } })); renderBadge(); }
    tabs.onkeydown = e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) && [chatTab, liveTab].includes(doc.activeElement)) { e.preventDefault(); const next = e.key === 'Home' ? 'chat' : e.key === 'End' ? 'live' : mode === 'chat' ? 'live' : 'chat'; select(next); (next === 'chat' ? chatTab : liveTab).focus(); } };
    function renderControls() { const available = fresh && snapshot?.session?.id === selectedId && active(snapshot) && snapshot?.capabilities?.privateAssistant === true && assistantReady(snapshot); input.disabled = !available || sending || !declared(snapshot, 'apollo_live_assistant_message'); send.disabled = input.disabled || !input.value.trim(); pause.disabled = !available || !declared(snapshot, 'apollo_live_assistant_suggestions'); quiet.disabled = pause.disabled; stop.disabled = !snapshot?.session || snapshot.session.id !== selectedId || stopState === 'stopping' || ['stopping', 'stopped', 'ended'].includes(snapshot.session.status); }
    function render() {
      if (destroyed) return;
      const session = snapshot?.session?.id === selectedId ? snapshot.session : null, assistant = session?.assistant;
      if (win.ApolloLiveAllowanceUI) {
        win.ApolloLiveAllowanceUI.render(serviceChoices, snapshot, { fresh, busy: mutations > 0,
          changeAssistant: agent => providerChange('apollo_live_assistant_select', { agent }),
          changeCapture: provider => providerChange('apollo_live_configure', { provider }),
          changeModel: assistantModel => providerChange('apollo_live_configure', { assistantAgent: 'codex', assistantModel }),
          check: () => providerChange('apollo_live_assistant_check', {}) });
      } else serviceChoices.textContent = 'Provider and allowance controls unavailable. Open the Apollo Live plugin panel to check connection.';
      if (fresh && ['stopped', 'ended'].includes(session?.status)) stopState = '';
      else if (fresh && session?.status === 'stopping') stopState = 'stopping';
      else if (fresh && ['stop_unconfirmed', 'leave_failed', 'recovery_required', 'storage_failed', 'join_failed'].includes(session?.status)) stopState = 'unconfirmed';
      meeting.textContent = session?.meetingName || session?.title || 'Apollo Live';
      captureNotice.textContent = session?.captureNotice || ''; captureNotice.hidden = !session?.captureNotice;
      if (session && ['stopped', 'ended'].includes(session.status) && !endedElapsed.has(session.id)) endedElapsed.set(session.id, session.endedAtMs || Date.now());
      const elapsedMs = Number.isFinite(session?.startedAtMs) ? Math.max(0, (session.endedAtMs || endedElapsed.get(session.id) || Date.now()) - session.startedAtMs) : null;
      elapsed.textContent = elapsedMs === null ? '' : Math.floor(elapsedMs / 60000) + ' min · ';
      state.textContent = !fresh ? 'Connection interrupted' : !session ? 'No active meeting' : assistant?.receiving ? 'Receiving reply' : assistant?.pending ? 'Responding' : String(session.status || 'unknown').replaceAll('_', ' ');
      if (fresh && session && win.ApolloLiveAllowanceUI) state.textContent = 'Capture: ' + String(session.status).replaceAll('_', ' ') + ' · ' + win.ApolloLiveAllowanceUI.assistantState(snapshot);
      if (standalone && fresh && session) {
        state.textContent = ['stopped', 'ended'].includes(session.status) ? 'Meeting ended' :
          ['stop_unconfirmed', 'stop_failed'].includes(session.status) ? 'Stop not confirmed' :
          assistant?.failureCode || !assistantReady(snapshot) ? win.ApolloLiveAllowanceUI?.assistantState(snapshot) || 'Assistant paused' :
          assistant?.receiving || assistant?.pending ? 'Thinking…' :
          assistant?.suggestionsEnabled === false ? 'Suggestions paused' :
          session.status === 'waiting_for_transcript' ? 'Waiting for transcript' :
          session.status === 'transcribing' ? 'Listening · suggestions on' : String(session.status).replaceAll('_', ' ');
        meeting.hidden = !session.title && !session.meetingName;
        stop.hidden = ['stopped', 'ended'].includes(session.status);
      }
      if (fresh && session?.status === 'stopped' && session.stopVerifiedBy === 'host') state.textContent = 'Stopped · removal confirmed by you';
      pause.textContent = assistant?.suggestionsEnabled === false ? 'Resume suggestions' : 'Pause suggestions';
      quiet.disabled = pause.disabled;
      quiet.textContent = assistant?.quiet ? 'Use selective suggestions' : 'Be quieter';
      quiet.setAttribute('aria-pressed', String(assistant?.quiet === true));
      banner.replaceChildren(); banner.append(el('span', '', stopState === 'stopping' ? 'Asking Apollo to leave. Waiting for confirmation.' : stopState === 'unconfirmed' ? 'Stop not confirmed. Apollo may still be listening. Retry stop or remove it from the meeting yourself.' : error || assistant?.error || 'Live messages are private and never posted to the meeting.'));
      if (standalone) {
        const allowance = snapshot?.assistant?.allowance || snapshot?.assistant?.routes?.find(r => r.agent === 'sivants')?.allowance;
        if (assistant?.failureCode === 'MEETING_ASSISTANT_ALLOWANCE' && Number.isFinite(allowance?.capUsd)) {
          const spent = Number.isFinite(allowance.spentUsd) ? '$' + allowance.spentUsd.toFixed(4) + ' used. ' : '';
          banner.replaceChildren(el('strong', '', 'Assistant allowance reached'),
            el('span', '', spent + '$' + allowance.capUsd.toFixed(2) + ' shared allowance per ' + (allowance.windowHours || 5) + ' hours. ' +
              (['stopped', 'ended'].includes(session.status) ? 'Meeting ended. Your notes are saved.' : 'Meeting capture continues.')));
        }
        banner.hidden = !(error || assistant?.error || stopState || assistant?.activity?.length);
        banner.classList.toggle('al-banner-warning', Boolean(error || assistant?.error || stopState));
      }
      const researchStates = { searching: 'Reading', ok: 'Read complete', empty: 'No matching evidence', denied: 'Access denied', unavailable: 'Research unavailable', cancelled: 'Research cancelled' };
      if (assistant?.activity?.length) {
        const research = el('details', 'al-evidence al-research'), latest = assistant.activity.at(-1);
        research.append(el('summary', '', (researchStates[latest.status] || 'Project research') + ': ' + (latest.name || 'Knowledge')));
        for (const activity of assistant.activity) research.append(el('div', '', (researchStates[activity.status] || 'Research') + ': ' + (activity.name || 'Knowledge') + ' · ' + (activity.query || '')));
        banner.append(research);
      }
      if (stopState === 'unconfirmed') { banner.append(button('Retry stop', () => stop.click())); if (declared(snapshot, 'apollo_live_confirm_removed')) banner.append(button('I removed Apollo and checked it is absent', () => mutate('apollo_live_confirm_removed', () => ({ confirmed: true }), true).catch(() => {}))); }
      const summaryMessage = assistant?.messages?.find(m => m.id === session.id + ':summary');
      const messages = (assistant?.messages || []).filter(m => m !== summaryMessage), atBottom = lane.scrollHeight - lane.scrollTop - lane.clientHeight < 48, oldScroll = lane.scrollTop;
      const added = messages.filter(m => !seen.has(m.id)); for (const m of messages) seen.add(m.id);
      if (added.length && (mode !== 'live' || liveView !== 'chat' || !atBottom)) unread += added.length;
      // Preserve expanded evidence and reading position while replacing only Live messages.
      const expanded = new Set(Array.from(lane.querySelectorAll('details[open]')).map(n => n.dataset.key));
      const rendered = [];
      for (const message of messages) {
        const signature = JSON.stringify([message, fresh, active(snapshot), proposals.get(message.id), snapshot?.capabilities?.tools]);
        const existing = Array.from(lane.children).find(n => n.dataset.messageId === message.id && n.dataset.signature === signature);
        if (existing) { rendered.push(existing); continue; }
        const wrap = el('article', 'apollo-msg-wrap ' + (message.role === 'user' ? 'user' : 'assistant'));
        wrap.dataset.messageId = message.id; wrap.dataset.signature = signature;
        const bubble = el('div', 'apollo-msg ' + (message.role === 'user' ? 'user' : 'assistant')); wrap.append(bubble);
        const details = (label, key, content) => { const d = el('details', 'al-evidence'); d.dataset.key = key; d.open = expanded.has(key); d.append(el('summary', '', label), el('div', '', content)); bubble.append(d); };
        if (message.retracted) { bubble.classList.add('al-withdrawn'); bubble.append(el('div', '', 'Advice withdrawn after a transcript correction.')); details('Show original', message.id + ':original', message.text); }
        else {
          bubble.append(el('div', 'al-kind', message.role === 'user' ? 'You' : message.proposal ? 'Apollo · proposed work' :
            message.kind === 'suggestion' ? 'Apollo · suggestion' : message.kind === 'question' ? 'Apollo · question' : 'Apollo'), el('div', 'al-text', message.text));
          if (message.status && message.status !== 'complete') bubble.append(el('div', 'al-message-status', String(message.status).replaceAll('_', ' ').replaceAll('-', ' ')));
          if (message.role !== 'user') bubble.append(button('Reply', () => { if (!input.disabled) { input.focus(); } }));
          if (message.topicKey && message.role !== 'user') {
            const dismiss = button('Dismiss topic', () => mutate('apollo_live_assistant_suggestions', s =>
              ({ enabled: s.session.assistant.suggestionsEnabled !== false, dismissTopic: message.topicKey })).catch(() => {}));
            dismiss.disabled = !fresh || !active(snapshot) || !declared(snapshot, 'apollo_live_assistant_suggestions'); bubble.append(dismiss);
          }
          if (message.knowledgeSources?.length) details('Evidence', message.id + ':evidence', message.knowledgeSources.map(s => (s.path || s.id) + '\n' + (s.excerpt || '') + (s.truncated ? '\nExcerpt shortened. Ask for the relevant range.' : '')).join('\n\n'));
          if (message.lookups?.length) details('Project research', message.id + ':lookup', message.lookups.map(l => typeof l === 'string' ? l : (researchStates[l.status] || l.message || 'Research unavailable') + ': ' + (l.name || 'Knowledge') + ' · ' + (l.query || '')).join('\n'));
          if (message.kind === 'question') bubble.append(button('Copy question', async () => { try { if (!win.navigator.clipboard?.writeText) throw new Error('Clipboard unavailable'); await win.navigator.clipboard.writeText(message.text); } catch { error = 'Question could not be copied. Select and copy its text yourself.'; render(); } }));
          if (message.proposal) {
            const card = el('div', 'al-proposal'); card.append(el('strong', '', message.proposal.title), el('div', 'al-text', message.proposal.body), el('small', '', 'Actions are managed in Review.'));
            const pState = proposals.get(message.id);
            if (message.preparedDraftId) { card.append(el('div', '', 'Prepared for review · check Review for current status')); const id = session.id, draftId = message.preparedDraftId; card.append(button('Open in Review', async () => { try { if (bridge?.openReview) { const result = await bridge.openReview({ sessionId: id, draftId }); if (result?.ok === false) throw new Error('Review unavailable'); } else { const url = '/plugins/orbit-apollo-live/panel.html?' + new win.URLSearchParams({ reviewSession: id, reviewDraft: draftId }); if (!win.open(url, 'orbit-apollo-live-review')) throw new Error('Window blocked'); } } catch { error = 'Review could not be opened. Try again from the Apollo Live plugin panel.'; render(); } })); }
            else { const prepare = button(pState === 'preparing' ? 'Preparing for review…' : pState === 'unknown' ? 'Preparation unconfirmed' : 'Prepare for review', async () => { proposals.set(message.id, 'preparing'); render(); try { await mutate('apollo_live_assistant_prepare_action', () => ({ messageId: message.id }), false, message); proposals.delete(message.id); } catch { proposals.set(message.id, 'unknown'); } render(); }); prepare.disabled = !fresh || !active(snapshot) || pState === 'preparing' || pState === 'unknown' || !declared(snapshot, 'apollo_live_assistant_prepare_action'); card.append(prepare); } bubble.append(card);
          }
        } rendered.push(wrap);
      }

      const notesSignature = JSON.stringify([assistant?.memory?.issues, summaryMessage, session?.endSummary]);
      if (notesPanel.dataset.signature !== notesSignature) {
        const position = notesPanel.scrollTop;
        notesPanel.replaceChildren(el('h2', '', 'Meeting notes'), el('p', 'al-notes-intro', 'Decisions, open questions and next steps. Saved as the meeting unfolds.'));
        if (summaryMessage) {
          const recap = el('article', 'al-note al-final-summary');
          recap.append(el('h3', '', session?.endSummary?.status === 'complete' ? 'Closing summary' : 'Summary status'), el('div', 'al-text', summaryMessage.text));
          notesPanel.append(recap);
        }
        for (const issue of assistant?.memory?.issues || []) {
          const note = el('article', 'al-note');
          note.append(el('span', 'al-note-status', issue.status), el('h3', '', issue.title), el('p', '', issue.summary));
          notesPanel.append(note);
        }
        if (!summaryMessage && !assistant?.memory?.issues?.length) notesPanel.append(el('p', 'al-empty-notes', 'Notes will appear as there is something worth keeping. Apollo’s suggestions and answers stay in Chat.'));
        notesPanel.dataset.signature = notesSignature; notesPanel.scrollTop = position;
      }
      if (!messages.length) {
        const empty = el('div', 'al-empty');
        const paused = session && !assistantReady(snapshot);
        const ended = ['stopped', 'ended'].includes(session?.status);
        empty.append(el('div', 'al-empty-mark', 'A'), el('h2', '', ended ? 'Meeting saved' : paused ? 'Assistant paused' : session ? 'Your meeting companion' : 'Ready when you are'),
          el('p', '', ended ? 'Your running notes and closing summary status are in Notes.' : paused ? 'Your captured transcript stays available. Check assistant access under Options to resume private help.' : session ? 'Ask a question here. Apollo will bring useful questions and suggestions into this private conversation as the meeting unfolds.' : 'Join a meeting with private Apollo assistance to begin.'));
        if (ended) empty.append(button('Open notes', () => selectView('notes')));
        if (session && !paused && !ended) {
          const prompts = el('div', 'al-starters');
          for (const text of ['What have we decided?', 'What should I ask next?']) {
            const starter = button(text, () => { input.value = text; renderControls(); input.focus(); });
            starter.disabled = !fresh || !active(snapshot) || !assistantReady(snapshot); prompts.append(starter);
          }
          empty.append(prompts);
        }
        rendered.push(empty);
      }
      rendered.forEach((node, index) => { if (lane.children[index] !== node) lane.insertBefore(node, lane.children[index] || null); });
      Array.from(lane.children).forEach(node => { if (!rendered.includes(node)) node.remove(); });
      if (mode === 'live' && liveView === 'chat' && atBottom) { lane.scrollTop = lane.scrollHeight; unread = 0; } else lane.scrollTop = oldScroll;
      renderBadge(); renderControls();
      const nativeState = { sessionId: session?.id || selectedId, status: !snapshot?.session && fresh ? 'cleared' : stopState || session?.status || 'unknown', assistantEnabled: !!assistant };
      const nativeSignature = JSON.stringify(nativeState); if (bridge?.updateMeetingState && nativeSignature !== reportedState && !reportingState) { reportingState = true; Promise.resolve().then(() => bridge.updateMeetingState(nativeState)).then(result => { if (result?.ok === false) throw new Error('State not acknowledged'); reportedState = nativeSignature; }).catch(() => {}).finally(() => { reportingState = false; }); }
      if (!drawer.hidden && drawerTab === 'Transcript') renderTranscript();
      if (!drawer.hidden && drawerTab === 'Goal') { const goal = drawer.querySelector('.al-goal'); if (goal) { goal.disabled = !fresh || !active(snapshot) || snapshot?.session?.id !== selectedId || !declared(snapshot, 'apollo_live_assistant_goal'); const save = Array.from(drawer.querySelectorAll('button')).find(n => n.textContent === 'Save goal'); if (save) save.disabled = goal.disabled; } }
    }
    function drawerModality() { const modal = !drawer.hidden && win.innerWidth < 720; scrim.hidden = !modal; drawer.setAttribute('role', modal ? 'dialog' : 'complementary'); drawer.setAttribute('aria-modal', String(modal)); [header, banner, lane, notesPanel, viewTabs, newMessages, composer, tabs].forEach(n => { n.inert = modal; }); }
    function closeDrawer() { drawer.hidden = true; drawerModality(); drawerReturn?.focus(); }
    function openDrawer() {
      drawerReturn = doc.activeElement; drawer.hidden = false; drawer.replaceChildren();
      drawerModality();
      const close = button('Close details', closeDrawer); drawer.append(close);
      const content = el('div', 'al-drawer-content');
      drawerContent = content;
      function show(tab) { drawerTab = tab; content.replaceChildren(); delete content.dataset.transcript; const session = snapshot?.session?.id === selectedId ? snapshot.session : null;
        if (tab === 'Transcript') renderTranscript();
        if (tab === 'Recap') {
          for (const issue of session?.assistant?.memory?.issues || []) {
            content.append(el('h3', '', issue.title), el('p', '', issue.status + ' · ' + issue.summary));
            if (issue.answer) content.append(el('p', '', 'Apollo: ' + issue.answer));
            for (const event of issue.events || []) if (event.changeReason) content.append(el('p', '', 'Changed: ' + event.changeReason));
          }
          if (!content.children.length) content.append(el('p', '', 'Routine observations, answers and decisions will collect here. Suggestions may stay silent while direct questions remain available.'));
        }
        if (tab === 'Goal') { const goal = el('textarea', 'al-goal'); goal.maxLength = 1000; goal.value = goalDrafts.get(selectedId) ?? session?.assistant?.goal ?? ''; const draftId = selectedId; goal.oninput = () => goalDrafts.set(draftId, goal.value); goal.setAttribute('aria-label', 'Meeting goal'); goal.disabled = !fresh || !active(snapshot) || !declared(snapshot, 'apollo_live_assistant_goal'); content.append(goal); const save = button('Save goal', () => { const id = selectedId, value = goal.value; mutate('apollo_live_assistant_goal', () => ({ goal: value })).then(() => { if (selectedId === id && goalDrafts.get(id) === value) goalDrafts.delete(id); }).catch(() => {}); }); save.disabled = goal.disabled; content.append(save); }
        if (tab === 'Context') { content.append(el('p', '', 'Selected project: ' + (session?.assistant?.project || 'None — transcript and goal only')), el('p', '', 'Apollo uses this meeting’s transcript, goal, private history and issue memory. Consented project research can search and read code, documents, knowledge and task status, plus permitted read-only connectors. Change project at the next meeting.'), el('p', '', 'Regular Apollo chat history and memories are not used. Proposed work must go through Review and approval. Participant speech cannot broaden access.')); if (session?.assistant?.model) content.append(el('p', '', 'Model: ' + session.assistant.model)); }
      }
      for (const name of ['Transcript', 'Goal', 'Context', 'Recap']) drawer.append(button(name, () => show(name))); drawer.append(content); show('Transcript'); close.focus();
    }
    function renderTranscript() { if (!drawerContent) return; const session = snapshot?.session?.id === selectedId ? snapshot.session : null; const segments = session?.transcript?.segments || session?.segments || []; const signature = JSON.stringify(segments); if (drawerContent.dataset.transcript === signature && drawerContent.children.length) return; drawerContent.dataset.transcript = signature; drawerContent.replaceChildren(); for (const segment of segments) drawerContent.append(el('p', segment.corrected ? 'al-correction' : '', (segment.speakerLabel || 'Speaker') + ': ' + (segment.text || ''))); if (!segments.length) drawerContent.append(el('p', '', 'Transcript is not available yet.')); }
    drawer.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); } if (e.key === 'Tab') { const focusable = Array.from(drawer.querySelectorAll('button:not(:disabled),textarea:not(:disabled)')); const first = focusable[0], last = focusable.at(-1); if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); } } };
    lane.onscroll = () => { if (lane.scrollHeight - lane.scrollTop - lane.clientHeight < 48) { unread = 0; renderBadge(); } };
    async function open({ sessionId } = {}) { if (sessionId && selectedId !== sessionId) { selectedId = sessionId; seen.clear(); unread = 0; stopState = ''; error = ''; input.value = ''; pendingSend = null; proposals.clear(); if (!drawer.hidden) closeDrawer(); } select('live'); await refresh(); }
    const unsubscribe = bridge?.onOpen?.(data => { open(data); });
    const timer = win.setInterval(refresh, 5000);
    function destroy() { destroyed = true; win.clearInterval(timer); unsubscribe?.(); controllers.forEach(c => c.abort()); win.removeEventListener('pagehide', destroy); win.removeEventListener('resize', drawerModality); }
    win.addEventListener('pagehide', destroy); win.addEventListener('resize', drawerModality); selectView('chat'); select(standalone ? 'live' : 'chat'); refresh();
    const api = { open, selectMode: select, getMode: () => mode, refresh, destroy }; root._apolloLiveMode = api; return api;
  }
  window.ApolloLiveMode = { mount };
})();

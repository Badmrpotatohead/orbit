(function initWorkBoard() {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const encode = encodeURIComponent;
  function moveAction(card, target) {
    if (card.column === target) return null;
    if (card.column === 'Backlog' && target === 'Ready for approval') return 'queue';
    if (card.column === 'Ready for approval' && card.canApprove !== false && target === 'Approved') return 'approve';
    if (card.column === 'Ready for human review' && target === 'Done') return 'accept';
    if (card.column === 'Ready for human review' && target === 'In development') return 'send-back';
    if (target === 'Backlog' && card.canUnqueue) return 'unqueue';
    return null;
  }
  async function request(path, body) {
    const response = await fetch(path, { cache: 'no-store', ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const data = await response.json();
    if (!response.ok || data.ok === false || data.success === false) throw new Error(data.message || data.error || data.code || 'Action refused.');
    return data;
  }
  async function userAction(path, body) {
    const proof = await request('/boards/work/acceptance', { method: 'POST', path });
    if (!proof.acceptance) throw new Error('Reload Work to confirm this action.');
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Orbit-Board-Acceptance': proof.acceptance }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok || data.ok === false || data.success === false) throw new Error(data.message || data.error || data.code || 'Action refused.');
    return data;
  }
  function mount(root, project, { expanded = false, onBack = () => {}, openCard = null } = {}) {
    let data = { columns: [], cards: [] }, selected = null, hidden = false, wide = null, disposed = false, generation = 0, busy = false;
    let error = '', adding = false, sendBackPrefill = null;
    const reports = new Map();
    const host = () => wide || root;
    const base = `/boards/work/${encode(project)}`;
    const button = (action, label, extra = '') => `<button type="button" class="boards-button" data-work-action="${action}" ${extra}>${label}</button>`;
    const needsUser = card => card.badge || ['Ready for approval', 'Ready for human review'].includes(card.column);
    const badgeClass = badge => ['Problem', 'Review failed', 'Review found problems'].includes(badge) ? ' problem' : '';
    const duration = ms => ms == null ? '' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60000)} min`;
    // #8479 — one expandable history entry per agent review. Plain labels only.
    function reviewsHtml(card) {
      const reviews = card.agentReviews || [];
      if (!reviews.length) return '';
      return `<h4>Agent review</h4><ol class="work-rounds">${reviews.map(review => {
        const report = reports.get(review.id);
        const meta = [review.promptNumber ? `#${esc(review.promptNumber)}` : `q${esc(review.queueRowId)}`, review.reviewer ? esc(review.reviewer) : '', duration(review.durationMs)].filter(Boolean).join(' · ');
        const canSendBack = review.status === 'findings' && card.column === 'Ready for human review' && Number(review.queueRowId) === Number(card.headQueueId);
        return `<li data-work-review="${esc(review.id)}"><details><summary><strong>${esc(review.label)}</strong> <span>${meta}</span></summary>
          ${review.reason ? `<p class="work-hint">${esc(review.reason)}</p>` : ''}
          ${review.findings ? `<pre>${esc(review.findings)}</pre>` : review.status === 'green' ? '<p class="work-hint">No problems found.</p>' : ''}
          ${review.reportUrl && ['green', 'findings', 'failed'].includes(review.status) ? button('review-report', report ? 'Hide full report' : 'Full report', `data-review-id="${esc(review.id)}"`) : ''}
          ${canSendBack ? button('send-back-findings', 'Send back with findings', `data-review-id="${esc(review.id)}"`) : ''}
          ${report ? `<pre class="work-review-report">${esc(report)}</pre>` : ''}</details></li>`;
      }).join('')}</ol>`;
    }
    const cardHtml = card => `<button type="button" class="work-card" draggable="true" data-work-card="${esc(card.key)}" data-work-action="inspect">
      <span class="work-card-number">${card.promptNumber ? `#${esc(card.promptNumber)}` : esc(card.kind || 'Backlog')}</span>
      <strong>${esc(card.title)}</strong>${card.acceptedBeforeBoard ? '<span class="work-card-note">Before Work board</span>' : ''}${card.reviewNote ? `<span class="work-card-note">${esc(card.reviewNote)}</span>` : ''}${card.badge ? `<span class="work-badge${badgeClass(card.badge)}">${esc(card.badge)}</span>` : ''}</button>`;
    // Where a backlog card came from: an agent run, or (#8483) a brainstorm.
    const cardSourceHtml = card => card.source_brainstorm_id
      ? `<p class="work-card-note">From brainstorm: ${esc(card.brainstormTitle || 'Untitled brainstorm')}</p>`
      : card.source_run_id ? `<p class="work-card-note">From run ${esc(card.source_run_id)}</p>` : '';
    function drawer() {
      const card = data.cards.find(card => card.key === selected);
      if (!card) return '';
      const actions = card.column === 'Backlog' ? button('queue', 'Queue as prompt') : ['Ready for approval', 'Agent review'].includes(card.column) && card.canApprove ? button('approve', 'Approve')
        : card.column === 'Ready for approval' && card.canApprove !== false ? button('approve', 'Approve')
        : card.column === 'Ready for human review' ? button('accept', 'Accept') + button('send-back', 'Send back') : '';
      return `<aside class="work-drawer" aria-label="Work card details"><header><h3>${esc(card.title)}</h3>${button('close-card', 'Close')}</header>
        <p>${esc(card.column)}${card.badge ? ` · ${esc(card.badge)}` : ''}${card.reviewNote ? ` · ${esc(card.reviewNote)}` : ''}</p>${cardSourceHtml(card)}<pre>${esc(card.body)}</pre>
        ${card.acceptedBeforeBoard ? '<p class="work-card-note">Before Work board</p>' : ''}
        <div class="work-actions">${actions}${card.canUnqueue ? button('unqueue', 'Unqueue') : ''}</div>
        ${card.column === 'Backlog' ? '<label>Complexity<select class="boards-input" data-work-tier><option value="medium">Medium</option><option value="high">High</option><option value="low">Low</option></select></label>' : ''}
        ${card.column === 'Ready for human review' ? `<label>Send-back reason (required)<textarea class="boards-source" data-work-reason maxlength="2048" rows="${sendBackPrefill ? 8 : 3}" required>${esc(sendBackPrefill?.key === card.key ? sendBackPrefill.text : '')}</textarea></label>` : ''}
        ${reviewsHtml(card)}<h4>Comments</h4><ol>${(card.comments || []).map(c => `<li><strong>${esc(c.author)}</strong><p>${esc(c.body)}</p></li>`).join('') || '<li>No comments yet.</li>'}</ol>
        <label>Add a comment<textarea class="boards-source" data-work-comment rows="3" maxlength="8192"></textarea></label>${button('comment', 'Add comment')}
        <h4>Artifacts</h4>${(card.artifacts || []).map(a => `<details><summary>${esc(a.label)}</summary><pre>${esc(a.text || a.path || a.value)}</pre></details>`).join('') || '<p>No artifacts recorded.</p>'}
        <h4>Prompt history</h4>${(card.history || []).map(row => `<details><summary>#${esc(row.prompt_number || row.id)} · ${esc(row.status)}${row.retry_of_queue_id ? ' · retry' : ''}</summary><pre>${esc(row.content)}</pre><pre>${esc(row.report_summary || '')}</pre></details>`).join('') || '<p>No prompt yet.</p>'}
      </aside>`;
    }
    function render() {
      if (disposed) return;
      const target = host();
      target.classList.add('work-board');
      target.innerHTML = `<header class="boards-toolbar">${button('back', wide ? 'Collapse' : 'All boards')}<strong>Work · ${esc(project)}</strong><span class="boards-toolbar-spacer"></span>${button('add', 'Add card')}${button('refresh', 'Refresh')}${!wide && !expanded ? button('expand', 'Expand') : ''}</header>
        <div class="work-filter"><label><input type="checkbox" data-work-hidden ${hidden ? 'checked' : ''}> Show hidden statuses</label><span>${data.cards.length} cards</span></div>
        <p class="work-message" role="status" aria-live="polite">${esc(error || (busy ? 'Saving…' : ''))}</p>
        ${adding ? `<form class="work-add"><label>Title<input class="boards-input" name="title" maxlength="160" required></label><label>Kind<select class="boards-input" name="kind"><option value="issue">Issue</option><option value="tech_debt">Tech debt</option><option value="deferred">Deferred</option><option value="idea">Idea</option></select></label><label>Body<textarea class="boards-source" name="body" rows="4" required></textarea></label>${button('save-card', 'Save to backlog')}${button('cancel-add', 'Cancel')}</form>` : ''}
        <div class="work-content"><div class="work-columns${wide || expanded ? ' full' : ' compact'}">${data.columns.map(column => {
          const cards = data.cards.filter(card => card.column === column);
          const visible = wide || expanded ? cards : cards.filter(needsUser);
          return `<section class="work-column" data-work-column="${esc(column)}"><h3>${esc(column)} <span>${cards.length}</span></h3><div>${visible.map(cardHtml).join('') || '<p class="work-empty">No cards needing you</p>'}</div></section>`;
        }).join('')}</div>${drawer()}</div>`;
      bind(target);
    }
    async function refresh() {
      if (disposed) return;
      const token = ++generation;
      try {
        const next = await request(`${base}?hidden=${hidden}`);
        if (disposed || token !== generation || !host().isConnected) return;
        data = next;
        render();
      } catch (e) { if (!disposed && token === generation) message(e.message); }
    }
    function message(text) {
      if (disposed) return;
      error = text;
      const status = host().querySelector('.work-message');
      if (status) status.textContent = text;
    }
    async function act(action, key = selected) {
      const card = data.cards.find(card => card.key === key);
      if (!card || busy) return;
      selected = key;
      const route = `/queue/${encode(project)}/${card.headQueueId}`;
      if (action === 'send-back' && !host().querySelector('[data-work-reason]')?.value.trim()) {
        render(); message('Add a send-back reason before sending this card back.');
        host().querySelector('[data-work-reason]')?.focus(); return;
      }
      busy = true;
      try {
        if (action === 'queue') {
          if (card.headQueueId || card.draft?.unqueued_from_row_id) {
            await userAction(`/prompt/${encode(project)}`, { workQueueRowId: card.headQueueId || card.draft.unqueued_from_row_id });
          } else await userAction(`/prompt/${encode(project)}`, { workCardId: card.id, complexity: host().querySelector('[data-work-tier]')?.value || 'medium' });
        } else if (action === 'approve') {
          if (window.orbit?.approval?.requestNative) {
            const result = await window.orbit.approval.requestNative({ action: 'approve', project, rowIds: [Number(card.headQueueId)] });
            if (!result?.approved) throw new Error('Approval was not confirmed. Refresh this card.');
          } else await request(`${route}/approve`, {});
        } else if (action === 'accept') await userAction(`${base}/cards/${encode(card.key)}/accept`, {});
        else if (action === 'send-back') await userAction(`${route}/retry`, { sendBack: true, cardKey: card.key, reason: host().querySelector('[data-work-reason]').value.trim() });
        else if (action === 'unqueue') await userAction(`${route}/unqueue`, { workBoard: true });
        else if (action === 'comment') await userAction(`${base}/cards/${encode(card.key)}/comment`, { body: host().querySelector('[data-work-comment]').value });
        if (action === 'send-back') sendBackPrefill = null;
        error = ''; await refresh();
      } catch (e) { message(e.message); } finally { busy = false; }
    }
    function expand() {
      if (wide) return;
      wide = document.createElement('section');
      wide.className = 'boards-panel work-board work-board-wide';
      wide.setAttribute('aria-label', `Work board for ${project}`);
      const main = document.getElementById('dashboard-main') || document.getElementById('boards-window-layout') || document.body;
      main.appendChild(wide); render();
    }
    function bind(target) {
      // Delegated handlers live on the stable root; setting properties replaces
      // handlers after a repaint instead of accumulating listeners.
      target.onclick = event => {
        const control = event.target.closest('[data-work-action]');
        if (!control) return;
        const action = control.dataset.workAction;
        if (action === 'inspect') {
          selected = control.dataset.workCard; error = ''; render();
          const key = selected;
          const token = generation;
          void request(`${base}/cards/${encode(key)}`).then(detail => {
            if (disposed || selected !== key || generation !== token) return;
            const card = data.cards.find(card => card.key === key);
            if (card && detail.card) Object.assign(card, detail.card);
            render();
          }).catch(e => { if (!disposed && selected === key) message(e.message); });
        }
        else if (action === 'expand') expand();
        else if (action === 'back') {
          if (wide) { wide.remove(); wide = null; render(); } else { close(); onBack(); }
        } else if (action === 'close-card') { selected = null; render(); }
        else if (action === 'refresh') void refresh();
        else if (action === 'add' || action === 'cancel-add') { adding = action === 'add'; render(); }
        else if (action === 'review-report') {
          const id = Number(control.dataset.reviewId);
          if (reports.has(id)) { reports.delete(id); render(); return; }
          void request(`${base}/reviews/${id}/report`).then(detail => { if (disposed) return; reports.set(id, detail.review?.report || '(The reviewer wrote no report.)'); render(); }).catch(e => message(e.message));
        } else if (action === 'send-back-findings') {
          // Starts the existing send-back flow with the findings prefilled; the
          // user edits them and presses Send back. Nothing is queued from here.
          const card = data.cards.find(c => c.key === selected);
          const review = card?.agentReviews?.find(r => Number(r.id) === Number(control.dataset.reviewId));
          if (!card || !review) return;
          sendBackPrefill = { key: card.key, text: `The agent review found problems. Fix these:

${review.findings}`.slice(0, 2048) };
          render();
          const reason = host().querySelector('[data-work-reason]');
          reason?.focus(); reason?.scrollIntoView?.({ block: 'center' });
        }
        else if (action === 'save-card') {
          const form = target.querySelector('.work-add');
          if (!form.reportValidity()) return;
          const fields = new FormData(form);
          void userAction(`${base}/cards`, { cards: [{ title: fields.get('title'), body: fields.get('body'), kind: fields.get('kind') }] })
            .then(() => { adding = false; error = ''; return refresh(); }).catch(e => message(e.message));
        } else void act(action);
      };
      target.onchange = event => { if (event.target.matches('[data-work-hidden]')) { hidden = event.target.checked; void refresh(); } };
      target.ondragstart = event => {
        const card = event.target.closest('[data-work-card]');
        if (!card) return;
        event.dataTransfer.setData('text/orbit-work-card', card.dataset.workCard);
        const source = data.cards.find(c => c.key === card.dataset.workCard);
        for (const column of target.querySelectorAll('[data-work-column]')) column.classList.toggle('work-drop-allowed', Boolean(moveAction(source, column.dataset.workColumn)));
      };
      target.ondragover = event => { if (event.target.closest('[data-work-column]')) event.preventDefault(); };
      target.ondragend = () => { for (const column of target.querySelectorAll('.work-drop-allowed')) column.classList.remove('work-drop-allowed'); };
      target.ondrop = event => {
        const column = event.target.closest('[data-work-column]'); if (!column) return;
        event.preventDefault(); target.ondragend();
        const key = event.dataTransfer.getData('text/orbit-work-card');
        const card = data.cards.find(card => card.key === key); if (!card) return;
        const action = moveAction(card, column.dataset.workColumn);
        if (!action) return message('That move has no queue action. Use an available card action.');
        void act(action, key);
      };
    }
    // Never repaint over a form the user is typing in.
    const timer = setInterval(() => { if (!busy && !selected && !adding && root.isConnected) void refresh(); }, 15000);
    function close() { disposed = true; generation++; clearInterval(timer); wide?.remove(); wide = null; root.classList.remove('work-board'); root.onclick = root.onchange = root.ondragstart = root.ondragover = root.ondragend = root.ondrop = null; }
    function selectCard(key) {
      selected = key || null; render();
      if (!selected) return;
      void request(`${base}/cards/${encode(selected)}`).then(detail => {
        if (disposed || selected !== key) return;
        const card = data.cards.find(card => card.key === key);
        if (card && detail.card) Object.assign(card, detail.card); else if (detail.card) data.cards.push(detail.card);
        render();
      }).catch(e => { if (!disposed) message(e.message); });
    }
    render(); void refresh().then(() => { if (openCard) selectCard(openCard); });
    return { refresh, close, expand, selectCard };
  }
  // #8479 — Needs You opens a reviewed card straight from its item.
  function openCard(project, cardKey) {
    const main = document.getElementById('dashboard-main') || document.getElementById('boards-window-layout') || document.body;
    const holder = document.createElement('section');
    holder.className = 'boards-panel work-board work-board-wide';
    holder.setAttribute('aria-label', `Work board for ${project}`);
    main.appendChild(holder);
    const view = mount(holder, project, { expanded: true, openCard: cardKey, onBack: () => holder.remove() });
    return view;
  }
  window.workBoard = { mount, moveAction, openCard };
})();

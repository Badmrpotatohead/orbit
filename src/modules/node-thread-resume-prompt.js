// Pops up a "Resume thread" dialog when a Node Channel thread between agents
// pauses (exchange budget, no progress, rate limit), so the user can resume it
// in one click instead of finding it in the Bridge panel. When Orbit is not in
// front it also shows a system notification; clicking it brings Orbit forward
// with the dialog open. Resuming here is the same human engagement as the
// Bridge panel's Resume button: it resets the thread's count on every machine.
(function installNodeThreadResumePrompt(global) {
  const POLL_MS = 15_000;
  const STORAGE_KEY = 'orbit.nodeThreadResumePrompt.handled';
  const MAX_REMEMBERED = 50;

  let current = null; // { key, threadId, el }
  let polling = false;

  const pauseKey = (thread) => `${thread.threadId}:${thread.threadState?.pausedAt || ''}`;

  function handledKeys() {
    try { return JSON.parse(global.localStorage?.getItem(STORAGE_KEY) || '[]'); }
    catch { return []; }
  }

  function markHandled(key) {
    const keys = handledKeys().filter((k) => k !== key);
    keys.push(key);
    try { global.localStorage?.setItem(STORAGE_KEY, JSON.stringify(keys.slice(-MAX_REMEMBERED))); }
    catch { /* storage full or blocked */ }
  }

  function reasonText(state) {
    const used = Number(state?.sessionExchangesUsed || 0);
    const budget = Number(state?.sessionBudget || 0);
    switch (state?.pauseReason) {
      case 'no_progress': return 'The agents kept sending the same evidence without progress, so Orbit paused their thread.';
      case 'rate_limit': return 'The agents sent too many notes in one minute, so Orbit paused their thread.';
      default: return `The agents used ${used || budget} of ${budget || used} exchanges without you, so Orbit paused their thread.`;
    }
  }

  function closeDialog() {
    if (!current) return;
    current.el.remove();
    global.document.removeEventListener('keydown', onKeydown, true);
    current = null;
  }

  function onKeydown(event) {
    if (event.key === 'Escape' && current) {
      event.stopPropagation();
      markHandled(current.key);
      closeDialog();
    }
  }

  function el(tag, style, text) {
    const node = global.document.createElement(tag);
    if (style) node.style.cssText = style;
    if (text != null) node.textContent = text;
    return node;
  }

  async function resume(thread, key, button, status) {
    button.disabled = true;
    button.textContent = 'Resuming…';
    try {
      const res = await fetch(`/api/node-channel/threads/${encodeURIComponent(thread.threadId)}/engage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'resume_prompt' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      markHandled(key);
      closeDialog();
      if (typeof global.showToast === 'function') global.showToast('Thread resumed. The agents can continue.', 'success');
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Resume thread';
      status.textContent = `Could not resume: ${error?.message || error}`;
    }
  }

  function showDialog(thread) {
    const key = pauseKey(thread);
    const state = thread.threadState || {};
    const P = (name, fallback) => `var(--parchment-${name},${fallback})`;
    const overlay = el('div', 'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(20,16,10,.38)');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Agent thread paused');
    overlay.dataset.nodeThreadResumePrompt = thread.threadId;
    const card = el('div', `width:min(460px,100%);box-sizing:border-box;padding:20px 20px 16px;border-radius:14px;background:${P('surface', '#fffdf8')};color:${P('text', '#2b2620')};border:1px solid ${P('border-strong', '#d9cfbf')};box-shadow:0 24px 60px -18px rgba(0,0,0,.35);font-size:13.5px;line-height:1.5`);
    const head = el('div', 'display:flex;align-items:center;gap:10px;margin-bottom:10px');
    const icon = el('span', `display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:50%;flex-shrink:0;background:${P('amber-a', 'rgba(214,150,40,.15)')};color:${P('amber-high', '#9a5b00')}`);
    const svg = global.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    for (const x of ['4', '9.5']) {
      const bar = global.document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      bar.setAttribute('x', x);
      bar.setAttribute('y', '3');
      bar.setAttribute('width', '2.5');
      bar.setAttribute('height', '10');
      bar.setAttribute('rx', '1');
      bar.setAttribute('fill', 'currentColor');
      svg.append(bar);
    }
    icon.append(svg);
    icon.setAttribute('aria-hidden', 'true');
    head.append(icon, el('div', `font-weight:700;font-size:16px;color:${P('text-high', '#1a1612')}`, 'Agent thread paused'));
    card.append(head);
    card.append(el('div', 'margin-bottom:12px', reasonText(state)));
    if (thread.lastNote?.preview) {
      const last = el('div', `margin-bottom:12px;padding:10px 12px;border-radius:10px;background:${P('surface-low', '#f6f1e7')};border-left:3px solid ${P('amber', '#d69628')}`);
      last.append(el('div', `font-size:11.5px;font-weight:600;color:${P('text-muted', '#6b6255')};margin-bottom:3px`, `Last note from ${thread.lastNote.fromLabel || 'another machine'}`));
      last.append(el('div', `font-size:13px;color:${P('text', '#2b2620')};overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden`, thread.lastNote.preview));
      card.append(last);
    }
    card.append(el('div', `font-size:12px;color:${P('text-muted', '#6b6255')};margin-bottom:14px`, `Resuming gives the agents another ${state.sessionBudget || 20} exchanges, on every machine.`));
    const status = el('div', `font-size:12px;color:${P('red', '#b3261e')};margin-bottom:6px`);
    const row = el('div', 'display:flex;justify-content:flex-end;gap:8px');
    const later = el('button', `padding:8px 14px;border-radius:8px;border:1px solid ${P('border-strong', '#d9cfbf')};background:transparent;color:${P('text', '#2b2620')};font:inherit;font-weight:600;cursor:pointer`, 'Not now');
    const go = el('button', `padding:8px 16px;border-radius:8px;border:1px solid ${P('amber-high', '#9a5b00')};background:${P('amber', '#d69628')};color:#fff;font:inherit;font-weight:700;cursor:pointer`, 'Resume thread');
    later.type = 'button';
    go.type = 'button';
    later.addEventListener('click', () => { markHandled(key); closeDialog(); });
    go.addEventListener('click', () => { void resume(thread, key, go, status); });
    row.append(later, go);
    card.append(status, row);
    overlay.append(card);
    global.document.body.append(overlay);
    global.document.addEventListener('keydown', onKeydown, true);
    current = { key, threadId: thread.threadId, el: overlay };
    setTimeout(() => { try { go.focus(); } catch { /* ignore */ } }, 0);

    if (!global.document.hasFocus?.()) {
      global.orbit?.send?.('notify:os', {
        title: 'Agent thread paused',
        body: `${reasonText(state)} Click to resume it.`,
      });
    }
  }

  async function poll() {
    if (polling || !global.document?.body) return;
    polling = true;
    try {
      const res = await fetch('/api/node-channel/threads/paused', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const threads = Array.isArray(data?.threads) ? data.threads : [];
      // Resumed elsewhere (another machine, the Bridge panel, an agent reply
      // the user approved): close the stale dialog.
      if (current && !threads.some((t) => pauseKey(t) === current.key)) closeDialog();
      if (current) return;
      const handled = new Set(handledKeys());
      const next = threads.find((t) => t?.threadId && !handled.has(pauseKey(t)));
      if (next) showDialog(next);
    } catch { /* server restarting; try again next tick */ }
    finally { polling = false; }
  }

  global.nodeThreadResumePrompt = { poll, _pauseKey: pauseKey, _reasonText: reasonText };
  if (typeof global.document?.addEventListener === 'function' && typeof global.setInterval === 'function') {
    global.setInterval(poll, POLL_MS);
    global.addEventListener?.('focus', () => { void poll(); });
    setTimeout(poll, 3_000);
  }
})(typeof window !== 'undefined' ? window : globalThis);

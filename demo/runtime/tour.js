// Desktop guided tour. All positions come from live dashboard nodes, never the host page.
(() => {
  const demo = window.__demo;
  const query = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.slice(1));
  if (!demo || demo.frame === 'apollo' || query.get('clean') === '1' || /^\/mobile(?:\/|$)/.test(location.pathname)) return;

  const Q = demo.state.Q;
  const ui = demo.ui;
  let root, card, chip, rings = [], targets = [], resizeObserver, mutationObserver;
  let approvalCore;
  let approvalRow, approvalTimer, approvalHelp, approvalButton, haloTarget;
  const childFrames = new Map();
  let active = false, offered = false, step = 0, generation = 0, frame = 0, projectWindow = null;
  let approvalStarted = false, approvalState = '', nextButton, narrative, changing = false, suspended = false;
  const tour = demo.tour = {
    get active() { return active; },
    get cardOpen() { return !!card && !card.hidden; },
    get holdsTimeline() { return active || !!card; },
    get offered() { return offered; },
    start, skip: () => end(false),
  };
  const row144 = () => approvalRow || Q.items.find((r) => r.project === 'acme-web' && Number(r.promptNumber) === 144);
  const rowCard = () => {
    const row = row144();
    return row && document.querySelector(`.rp-pipeline-card[data-queue-row-id="${row.queueRowId}"]`);
  };
  const stops = [
    { title: 'Pipeline', body: 'Every prompt lands here. Launchpad waits for you, Queued runs in order, History is the ledger.', target: () => document.querySelector('.rp-pipeline-header') },
    { title: 'Approve', body: 'Click the check mark on #144 to approve it.', target: () => {
      const row = row144();
      return row?.section === 'approval' ? document.querySelector(`#rp-pipeline-list #approve-btn-${row.queueRowId}`) : null;
    } },
    { title: 'Project', body: 'Acme Web opens on Status beside the pipeline. Each project has its own window for work, history and context.', target: () => document.querySelector('#sidebar-projects .sb-row[data-slug="acme-web"]') },
    { title: 'Sessions', body: 'Follow a live agent as it works. Read the conversation and inspect the files it changes.', target: () => document.getElementById('coord-mode-btn-sessions') },
    { title: 'Studio', body: 'Create images alongside your projects. Image Studio restores the latest pass so you can pick up where you left off.', target: () => document.getElementById('coord-mode-btn-image-studio') },
  ];
  function post(type, extra = {}) {
    // The host validates both origin and source before collecting analytics or navigating.
    if (window.parent !== window) window.parent.postMessage({ type, ...extra }, '*');
  }
  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function button(text, action) {
    const el = node('button', text);
    el.type = 'button';
    el.addEventListener('click', action);
    return el;
  }
  // Intersect with the viewport and every clipping ancestor. Collapsed/hidden or
  // scrolled-out targets disappear, even when their un-clipped DOM rect still exists.
  function visibleRect(el) {
    if (!el?.isConnected || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    let left = Math.max(0, r.left), top = Math.max(0, r.top);
    let right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
    for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
      const css = getComputedStyle(p);
      if (p.hidden || css.display === 'none' || css.visibility === 'hidden' || Number(css.opacity || 1) === 0) return null;
      if (p === el) continue;
      const pr = p.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(css.overflowX)) { left = Math.max(left, pr.left); right = Math.min(right, pr.right); }
      if (/(auto|scroll|hidden|clip)/.test(css.overflowY)) { top = Math.max(top, pr.top); bottom = Math.min(bottom, pr.bottom); }
    }
    if (right <= left || bottom <= top) return null;
    return { left, right, top, bottom, x: (left + right) / 2, y: (top + bottom) / 2 };
  }
  function position(el, x, y) {
    const left = `${Math.round(x)}px`, top = `${Math.round(y)}px`;
    if (el.style.left !== left) el.style.left = left;
    if (el.style.top !== top) el.style.top = top;
  }
  const box = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height });
  const overlaps = (a, b) => a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const fits = (r) => r.left >= 12 && r.top >= 12 && r.right <= innerWidth - 12 && r.bottom <= innerHeight - 12;
  function syncApprovalButton() {
    const target = active && step === 2 && stops[1].target();
    if (!target) { approvalButton?.remove(); approvalButton = null; return; }
    const row = rowCard();
    if (!row || approvalButton?.isConnected) return;
    approvalButton = button('Approve', () => stops[1].target()?.click());
    approvalButton.className = 'odt-approve';
    target.insertAdjacentElement('afterend', approvalButton);
  }
  function projectLayout() {
    if (!projectWindow) return;
    const rect = ui.freeRect();
    if (rect && rect.width >= 700) ui.layout(projectWindow, rect);
    else {
      ui.closePipeline();
      if (!projectWindow.maximized && typeof toggleMaximize === 'function') toggleMaximize(projectWindow.id);
    }
  }
  function measure() {
    if (!root) return;
    // Every approval control uses the real handler. Observe its result rather
    // than activating a control when the visitor opens this stop.
    if (active && step === 2 && !approvalStarted && approvalRow?.section !== 'approval' && approvalRow) {
      approvalStarted = true;
      clearTimeout(approvalTimer);
      approvalHelp?.remove();
      if (!suspended) demo.scenario.runApproved(approvalRow);
    }
    syncApprovalButton();
    const nextTargets = stops.map((s) => s.target());
    if (nextTargets.some((el, i) => el !== targets[i])) {
      resizeObserver.disconnect();
      resizeObserver.observe(document.documentElement);
      nextTargets.filter(Boolean).forEach((el) => resizeObserver.observe(el));
      if (card) resizeObserver.observe(card);
      targets = nextTargets;
    }
    const target = active ? targets[step - 1] : null;
    if (haloTarget !== target) {
      haloTarget?.removeAttribute('data-demo-tour-target');
      haloTarget = target;
      haloTarget?.setAttribute('data-demo-tour-target', '1');
    }
    let markerRect;
    rings.forEach((ring, i) => {
      const visible = active && step === i + 1 && visibleRect(targets[i]);
      ring.hidden = true;
      if (!visible) return;
      // Use the full target box, not its clipped rectangle: a marker must never
      // cover even the clipped portion of a control. Prefer its top-right corner.
      const r = targets[i].getBoundingClientRect();
      const corner = Math.max(12, Math.min(innerWidth - 44, r.right - 32));
      const candidate = [box(corner, r.top - 40, 32, 32), box(r.right + 8, r.top, 32, 32), box(corner, r.bottom + 8, 32, 32)]
        .find((b) => fits(b) && !overlaps(b, r));
      if (!candidate) return;
      ring.hidden = false;
      ring.style.pointerEvents = !card || card.hidden ? 'auto' : 'none';
      position(ring, candidate.left, candidate.top);
      markerRect = candidate;
    });
    if (!card) return;
    if (step === 6) {
      card.hidden = false;
      const area = visibleRect(document.getElementById('workspace')) || box(0, 0, innerWidth, innerHeight);
      const cr = card.getBoundingClientRect();
      position(card, area.left + (area.right - area.left - cr.width) / 2, area.top + (area.bottom - area.top - cr.height) / 2);
      return;
    }
    if (step === 2 && approvalStarted) {
      const row = row144();
      const status = row?.verdict === 'shipped' ? 'shipped' : row?.section === 'running' ? 'running' : row?.section === 'launchpad' ? 'queued' : 'waiting';
      if (status !== approvalState) {
        approvalState = status;
        narrative.textContent = status === 'shipped' ? '#144 is Shipped. Its completion is now in History.' : status === 'running' ? '#144 is running. The agent is working on Acme Web.' : status === 'queued' ? '#144 is queued. Orbit will launch the agent next.' : '#144 is waiting for approval.';
        nextButton.disabled = status !== 'shipped';
        rowCard()?.scrollIntoView({ block: 'center' });
      }
    }
    const anchor = step === 2 ? rowCard() : targets[step - 1];
    const r = visibleRect(anchor);
    card.hidden = !r;
    if (!r) return;
    card.style.maxHeight = 'calc(100vh - 24px)';
    const cr = card.getBoundingClientRect(), gap = 24, margin = 12;
    const x = Math.max(margin, Math.min(innerWidth - cr.width - margin, r.x - cr.width / 2));
    const y = Math.max(margin, Math.min(innerHeight - cr.height - margin, r.y - cr.height / 2));
    const obstacles = [visibleRect(targets[step - 1]), markerRect, step === 2 && visibleRect(rowCard())].filter(Boolean);
    const candidates = [box(x, r.bottom + gap, cr.width, cr.height), box(x, r.top - gap - cr.height, cr.width, cr.height), box(r.right + gap, y, cr.width, cr.height), box(r.left - gap - cr.width, y, cr.width, cr.height)];
    let placement = candidates.find((b) => fits(b) && obstacles.every((o) => !overlaps(b, o)));
    // A tall card can scroll in the free space below/above a full-width row.
    if (!placement) {
      const below = innerHeight - margin - r.bottom - gap, above = r.top - gap - margin;
      const height = Math.min(cr.height, below >= 120 ? below : above);
      const b = box(x, below >= 120 ? r.bottom + gap : r.top - gap - height, cr.width, height);
      if (height >= 120 && fits(b) && obstacles.every((o) => !overlaps(b, o))) {
        card.style.maxHeight = `${height}px`; placement = b;
      }
    }
    card.hidden = !placement;
    if (placement) position(card, placement.left, placement.top);
    rings.forEach((ring) => { ring.style.pointerEvents = card.hidden ? 'auto' : 'none'; });
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); if (active) schedule(); });
  }
  function highlight() {
    document.querySelectorAll('[data-demo-tour-highlight]').forEach((el) => el.removeAttribute('data-demo-tour-highlight'));
    if (active && step === 1) document.querySelectorAll('[data-rp-reducer-header="approval"], [data-rp-reducer-header="launchpad"], [data-rp-reducer-header="history"]').forEach((el) => el.setAttribute('data-demo-tour-highlight', '1'));
  }
  function mount() {
    if (root || !document.getElementById('rp-btn-pipeline')) return; // phone PWA never mounts
    const style = node('style');
    style.id = 'orbit-demo-tour-style';
    style.textContent = `
      #orbit-demo-tour{position:fixed;inset:0;z-index:2147482500;pointer-events:none;font:14px/1.5 'Inter',system-ui,sans-serif;color:#fff7ea}
      #orbit-demo-tour [hidden]{display:none!important}
      #orbit-demo-tour button{font:inherit;cursor:pointer;border:1px solid #97723c;border-radius:7px;background:#30251a;color:#fff7ea;padding:6px 11px;pointer-events:auto}
      #orbit-demo-tour button:focus-visible{outline:3px solid #f2b26b;outline-offset:4px}
      #orbit-demo-tour button:disabled{opacity:.6;cursor:wait}
      #orbit-demo-tour .odt-ring{position:fixed;box-sizing:border-box;width:32px;height:32px;padding:0;border:2px solid #f2b26b;border-radius:50%;background:#30251a;color:#fff7ea;font-size:13px;font-weight:700;pointer-events:none}
      #orbit-demo-tour .odt-card{position:fixed;box-sizing:border-box;width:310px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);overflow:auto;padding:18px;background:#211b16;border:1px solid #97723c;border-radius:12px;box-shadow:0 12px 36px #0004;pointer-events:auto}
      #orbit-demo-tour .odt-label{font:11px/1.3 'Geist Mono',monospace;letter-spacing:.08em;color:#f2b26b}
      #orbit-demo-tour h2{font-size:19px;line-height:1.2;margin:8px 0}
      #orbit-demo-tour p{margin:10px 0 16px}
      #orbit-demo-tour .odt-actions{display:flex;gap:8px;flex-wrap:wrap}
      #orbit-demo-tour .odt-primary{background:#f2b26b;color:#211b16;border-color:#f2b26b;font-weight:600}
      #orbit-demo-tour .odt-help{display:block;margin:12px 0 0;color:#f2b26b;text-decoration:underline;pointer-events:auto}
      #orbit-demo-tour .odt-chip{position:fixed;left:50%;bottom:12px;transform:translateX(-50%);display:flex;gap:8px;white-space:nowrap;padding:8px;border-radius:12px;background:#211b16;border:1px solid #97723c;pointer-events:auto}
      #orbit-demo-tour .odt-quiet{border:0;background:none;color:#f2b26b;padding:6px 0;font:inherit;text-decoration:underline;cursor:pointer}
      .odt-approve{font:inherit;border:1px solid #97723c;border-radius:6px;background:#30251a;color:#fff7ea;padding:3px 8px;cursor:pointer}
      [data-demo-tour-highlight]{outline:2px solid #d98a1f!important;outline-offset:2px}
      [data-demo-tour-target]{outline:2px solid #f2b26b!important;outline-offset:3px;box-shadow:0 0 0 4px #f2b26b60;animation:odt-pulse 2s ease-out infinite}
      @keyframes odt-pulse{0%{box-shadow:0 0 0 4px #f2b26b60}70%,100%{box-shadow:0 0 0 12px #f2b26b00}}
      @media(prefers-reduced-motion:reduce){[data-demo-tour-target]{animation:none}}
    `;
    document.head.appendChild(style);
    root = node('div'); root.id = 'orbit-demo-tour'; document.body.appendChild(root);
    chip = node('div', '', 'odt-chip');
    chip.append(button('Take the 5-stop tour', start), button('Explore on my own', () => end(false)));
    root.appendChild(chip);
    rings = stops.map((s, i) => {
      const ring = button(String(i + 1), () => { if (active && step === i + 1) targets[i]?.click(); schedule(); });
      ring.className = 'odt-ring'; ring.hidden = true;
      ring.setAttribute('aria-label', `Tour stop ${i + 1}: ${s.title}`);
      root.appendChild(ring); return ring;
    });
    resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(document.documentElement);
    mutationObserver = new MutationObserver((records) => {
      if (!records.some((r) => !root.contains(r.target))) return;
      watchFrames(); highlight(); schedule();
    });
    mutationObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-expanded'] });
    watchFrames();
    addEventListener('resize', onResize);
    addEventListener('message', onVisibility);
    document.addEventListener('scroll', schedule, true);
    document.addEventListener('keydown', onKey, true);
    offered = true;
    installApprovalTransport();
    if (hash.get('tour') === '1') start();
  }
  function installApprovalTransport() {
    approvalCore = window.OrbitApprovalSubmission;
    if (!approvalCore) return;
    // The production client now submits queue approvals through Electron native
    // confirmation. The browser demo has no native bridge. Adapt ONLY its synthetic
    // #144 identity, keeping the real button's in-flight, paint and confirmation logic.
    // Do not define window.orbit: that would change the dashboard's desktop gating.
    window.OrbitApprovalSubmission = Object.freeze({
      ...approvalCore,
      async submitApproval(args) {
        const row = row144();
        if ((!tour.holdsTimeline && !offered) || !row || args.url !== `/queue/acme-web/${row.queueRowId}/approve`) return approvalCore.submitApproval(args);
        try {
          const response = await window.fetch(args.url, args.init || { method: 'POST' });
          const body = await response.json();
          return approvalCore.classifyOutcome({ response, body });
        } catch (fetchError) { return approvalCore.classifyOutcome({ fetchError }); }
      },
      async submitNativeSelection(items) {
        // Approve all now uses desktop-native selection. Adapt only identities
        // present in this synthetic demo; retain normal rejection outside it.
        if ((!tour.holdsTimeline && !offered) || !items.length || items.some((item) => Q.find(item.queueRowId)?.project !== item.project)) return approvalCore.submitNativeSelection(items);
        const results = await Promise.all(items.map(async (item) => {
          try {
            const response = await window.fetch(`/queue/${item.project}/${item.queueRowId}/approve`, { method: 'POST' });
            return approvalCore.classifyOutcome({ response, body: await response.json() });
          } catch (fetchError) { return approvalCore.classifyOutcome({ fetchError }); }
        }));
        const tally = { confirmed: 0, rejected: 0, uncertain: 0 };
        results.forEach((result) => tally[result.outcome]++);
        return { ...(results.find((result) => result.outcome !== 'confirmed') || results[0]), tally };
      },
    });
  }
  function onResize() {
    if (active && step === 3) projectLayout();
    schedule();
  }
  function onKey(e) { if (e.key === 'Escape') end(false); }
  function watchFrames() {
    // Keyboard events do not bubble out of Studio/Apollo iframe documents.
    for (const iframe of document.querySelectorAll('iframe')) {
      if (childFrames.has(iframe)) continue;
      const entry = { doc: null, bind: null };
      entry.bind = () => {
        try {
          entry.doc?.removeEventListener('keydown', onKey, true);
          entry.doc = iframe.contentDocument;
          entry.doc?.addEventListener('keydown', onKey, true);
        } catch { /* unrelated cross-origin frames are never accessed */ }
      };
      childFrames.set(iframe, entry);
      iframe.addEventListener('load', entry.bind);
      entry.bind();
    }
    for (const [iframe, entry] of childFrames) {
      if (iframe.isConnected) continue;
      iframe.removeEventListener('load', entry.bind);
      entry.doc?.removeEventListener('keydown', onKey, true);
      childFrames.delete(iframe);
    }
  }
  function onVisibility(e) {
    if (!active || e.source !== window.parent || e.data?.source !== 'orbit-site') return;
    if (e.data.type === 'orbit-demo:hidden') {
      suspended = true;
      demo.scenario.pause();
    } else if (e.data.type === 'orbit-demo:visible' && suspended) {
      suspended = false;
      if (approvalStarted) demo.scenario.runApproved(row144());
    }
  }
  async function start() {
    if (active || !root) return;
    active = true; offered = false; chip.hidden = true;
    post('demo_tour_started');
    demo.scenario.pause();
    if (typeof applyUiMode === 'function') applyUiMode('basic');
    window.rpSetDensityMode?.('basic');
    // Prepare precisely #144; do not depend on which backlog beat happened before an opt-in.
    let row = row144();
    if (!row) row = demo.scenario.api.land({ project: 'acme-web', promptNumber: 144, description: 'Add keyboard shortcuts to the product grid', complexity: 'medium' });
    const resume = Number(hash.get('tour-stop'));
    await showStep(Number.isInteger(resume) && resume >= 1 && resume <= 6 ? resume : 1);
  }
  function makeCard(title, body, final = false) {
    card?.remove();
    card = node('section', '', 'odt-card'); card.hidden = true;
    card.setAttribute('role', 'dialog'); card.setAttribute('aria-labelledby', 'odt-title');
    card.appendChild(node('div', final ? 'TOUR COMPLETE' : `STOP ${step} / 5`, 'odt-label'));
    const heading = node('h2', title); heading.id = 'odt-title'; card.appendChild(heading);
    narrative = node('p', body); narrative.setAttribute('aria-live', 'polite'); card.appendChild(narrative);
    const actions = node('div', '', 'odt-actions');
    if (final) {
      const download = button('Download Orbit', () => post('orbit-demo:navigate', { href: '/install' })); download.className = 'odt-primary';
      const invite = node('a', 'Get your invite code', 'odt-quiet'); invite.href = '/#join';
      invite.addEventListener('click', (event) => { event.preventDefault(); post('orbit-demo:navigate', { href: '/#join' }); });
      const close = node('a', 'Close', 'odt-quiet'); close.href = '#';
      close.addEventListener('click', (event) => { event.preventDefault(); end(true); });
      actions.append(download, invite, close);
    } else {
      if (step === 2) approvalState = '';
      nextButton = button('Next', () => showStep(step + 1)); nextButton.className = 'odt-primary';
      actions.append(nextButton, button('Skip tour', () => end(false)));
    }
    card.appendChild(actions); root.appendChild(card);
    resizeObserver.observe(card);
    measure();
    card.querySelector('button')?.focus({ preventScroll: true });
  }
  async function showStep(n) {
    if (!active || changing) return;
    const token = ++generation;
    clearTimeout(approvalTimer);
    approvalHelp = null;
    if (n === 2 && !approvalRow) {
      demo.scenario.pause();
      const row = row144();
      approvalRow = row?.section === 'approval' ? row : demo.scenario.api.land({ project: 'acme-web', promptNumber: 144, description: 'Add keyboard shortcuts to the product grid', complexity: 'medium' });
    }
    step = n; highlight();
    approvalButton?.remove(); approvalButton = null;
    if (n === 6) {
      changing = true;
      closePanels();
      ui.closePipeline();
      try { await ui.closeProjectWindows(); } finally { changing = false; }
      if (!active || generation !== token) return;
      post('demo_tour_finished');
      makeCard('That is Orbit on simulated data.', 'Run it on your own projects.', true);
      rings.forEach((ring) => { ring.hidden = true; });
      active = false; // final card remains until dismissed; no hotspots after the tour ends
      return;
    }
    post('demo_tour_step', { n });
    makeCard(stops[n - 1].title, stops[n - 1].body);
    nextButton.disabled = true;
    if (n === 2 && !approvalStarted) {
      approvalTimer = setTimeout(() => {
        if (!active || generation !== token || approvalRow?.section !== 'approval') return;
        approvalHelp = node('a', 'Approve it for me', 'odt-help');
        approvalHelp.href = '#';
        approvalHelp.addEventListener('click', (event) => {
          event.preventDefault();
          // Explicit visitor opt-in, through the same dashboard control.
          stops[1].target()?.click();
          schedule();
        });
        card.appendChild(approvalHelp);
        schedule();
      }, 8000);
    }
    changing = true;
    try {
      if (n <= 3) await ui.openPipeline();
      if (!active || generation !== token) return;
      if (n === 1 && demo.options.scene !== 'landing') await demo.scenes.landing.run();
      if (!active || generation !== token) return;
      if (n === 2) {
        if (approvalRow.section === 'approval') {
          const target = await ui.wait(stops[1].target);
          if (!active || generation !== token) return;
          target?.scrollIntoView({ block: 'center' });
        }
      } else if (n === 3) {
        if (typeof applyUiMode === 'function') applyUiMode('basic');
        window.rpSetDensityMode?.('basic');
        demo.state.landingResize?.disconnect();
        document.body.classList.remove('demo-landing-scene', 'demo-landing-single');
        const rect = ui.freeRect();
        const maximize = !rect || rect.width < 700;
        if (maximize) ui.closePipeline();
        projectWindow = await ui.openProject('acme-web', 'Status', maximize ? { maximize: true } : { rect });
        if (maximize && active && generation === token) narrative.textContent = 'Acme Web opens on Status, maximized to show the whole project. Next brings the pipeline back.';
      } else if (n === 4) { closePanels(); await ui.openPipeline(); await window.__demoAssets.load('sessions'); await demo.scenes['sessions-live'].run(); }
      else if (n === 5) { await window.__demoAssets.load('studio'); await demo.scenes.studio.run(); }
      if (!active || generation !== token) { if (!active) closePanels(); return; }
      if (n !== 2) nextButton.disabled = false;
      measure(); schedule();
    } catch (e) {
      if (!active || generation !== token) return;
      narrative.textContent = e.message || 'This stop is still loading. Try the hotspot again.';
      nextButton.disabled = n === 2;
    } finally {
      changing = false;
    }
  }
  function closePanels() {
    ui.home();
    if (projectWindow && typeof closeWindow === 'function') closeWindow(projectWindow.id);
    projectWindow = null;
  }
  function end(finished) {
    if (!root) return;
    const wasTour = active || step === 6;
    if (!finished && step !== 6) post('demo_tour_skipped');
    active = false; offered = false; generation++;
    approvalButton?.remove(); approvalButton = null;
    haloTarget?.removeAttribute('data-demo-tour-target'); haloTarget = null;
    clearTimeout(approvalTimer);
    demo.scenario.pause();
    cancelAnimationFrame(frame); frame = 0;
    mutationObserver.disconnect(); resizeObserver.disconnect();
    removeEventListener('resize', onResize);
    removeEventListener('message', onVisibility);
    document.removeEventListener('scroll', schedule, true);
    document.removeEventListener('keydown', onKey, true);
    for (const [iframe, entry] of childFrames) {
      iframe.removeEventListener('load', entry.bind);
      entry.doc?.removeEventListener('keydown', onKey, true);
    }
    childFrames.clear();
    highlight();
    root.remove(); root = card = null;
    document.getElementById('orbit-demo-tour-style')?.remove();
    if (approvalCore) window.OrbitApprovalSubmission = approvalCore;
    if (wasTour) closePanels();
    window.dispatchEvent(new Event('orbit-demo:tour-closed'));
  }
  window.addEventListener('orbit-demo:ready', mount, { once: true });
  if (demo.state.ready) mount();
})();

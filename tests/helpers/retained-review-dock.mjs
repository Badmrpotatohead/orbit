// #7585 — the dashboard's right-rail dock, reduced to what the Deep Review panel
// depends on. The real dock lives in dashboard.html's inline script, so headless
// tests install this instead of the whole dashboard: membership in _rightPanels,
// the keep-alive panel cache that renderRightPanels preserves DOM state with, the
// #retained-review-root mount point panelHtml('review') renders, and the
// mount/unmount hooks the dock calls back on the review module.
//
// Shared by tests/retained-review-panel-7585.test.mjs and
// tests/deep-review-complexity-gate.test.js so both drive the same dock contract.
export function installRetainedReviewDock(win) {
  const overlay = win.document.createElement('div');
  overlay.id = 'right-panel-overlay';
  overlay.className = 'open';
  overlay.innerHTML = '<div class="right-panel-grid" id="right-panel-grid"></div>';
  win.document.body.appendChild(overlay);
  win._rightPanels = [];
  win._rpPanelCache = {};

  win.renderRightPanels = () => {
    const grid = win.document.getElementById('right-panel-grid');
    Array.from(grid.querySelectorAll('.right-panel-item[data-panel]')).forEach(element => {
      win._rpPanelCache[element.dataset.panel] = element;
      element.remove();
    });
    win._rightPanels.forEach(name => {
      if (!win._rpPanelCache[name]) {
        const item = win.document.createElement('div');
        item.className = 'right-panel-item';
        item.dataset.panel = name;
        item.innerHTML = name === 'review'
          ? '<div id="retained-review-root" class="rr-panel" aria-label="Deep Review"></div>'
          : `<button type="button" class="card-approve" data-card="${name}">Approve</button>`;
        win._rpPanelCache[name] = item;
      }
      grid.appendChild(win._rpPanelCache[name]);
    });
  };

  win.closeRightPanel = name => {
    const index = win._rightPanels.indexOf(name);
    if (index < 0) return;
    win._rightPanels.splice(index, 1);
    win.renderRightPanels();
    if (name === 'review') win.retainedReviewUnmount?.();
  };

  win.toggleRightPanel = name => {
    if (win._rightPanels.includes(name)) { win.closeRightPanel(name); return; }
    win._rightPanels.push(name);
    win.renderRightPanels();
    // The real dock mounts the panel on the next animation frame.
    if (name === 'review') win.setTimeout(() => win.retainedReviewMount?.(), 0);
  };

  return win;
}

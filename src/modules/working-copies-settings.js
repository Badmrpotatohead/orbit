/* Project Settings handoff: reuse psm SectionHeader, field hints and pill buttons.
 * Colors inherit parchment variables in both themes; no local palette. */
(function () {
  'use strict';
  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function bytes(value) {
    if (!Number.isFinite(value)) return 'unavailable';
    if (value < 1024) return `${value} B`;
    const unit = Math.min(3, Math.floor(Math.log(value) / Math.log(1024)));
    return `${(value / (1024 ** unit)).toFixed(1)} ${['B', 'KB', 'MB', 'GB'][unit]}`;
  }
  function button(label, action) {
    const element = node('button', label, 'psm-pill-btn');
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  }
  async function request(url, options) {
    const response = await fetch(url, options);
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error || 'Working copies are unavailable.');
    return data;
  }
  function mount({ root, slug }) {
    if (!root) return;
    const endpoint = `/api/working-copies/${encodeURIComponent(slug)}`;
    const status = node('p', 'Measuring working copies…', 'psm-toggle-desc');
    status.setAttribute('role', 'status');
    const body = node('div');
    const result = node('div', '', 'psm-toggle-desc');
    result.setAttribute('role', 'status');
    root.replaceChildren(status, body, result);
    let inventory;
    let busy = false;
    async function load() {
      try {
        inventory = await request(endpoint);
        if (!root.isConnected) return;
        render();
      } catch (error) {
        status.textContent = `Working copies could not be checked: ${error.message}`;
        body.replaceChildren(button('Try again', load));
      }
    }
    function render() {
      const copies = inventory.copies;
      status.textContent = `${copies.length} copies: ${inventory.inUse} in use, ${inventory.readyToRemove} ready to remove.`;
      body.replaceChildren();
      body.append(node('p', 'Removing unused copies will not delete your project. Orbit may reinstall their packages when needed again.', 'psm-toggle-desc'));
      body.append(node('p', `Total logical size: ${bytes(inventory.logicalBytes)}. Private disk allocation: ${bytes(inventory.reclaimableBytes)}.`, 'psm-toggle-desc'));
      body.append(node('p', inventory.measurementNote, 'psm-field-hint'));
      const selected = new Set(copies.filter(copy => copy.eligible).map(copy => copy.path));
      const review = node('div');
      const controls = node('div');
      controls.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px';
      for (const copy of copies) {
        const row = node('div', null, 'psm-toggle-row');
        const text = node('div', null, 'psm-toggle-copy');
        text.append(node('div', `${copy.name}${copy.legacy ? ' · older location' : ''}`, 'psm-field-label'));
        const path = node('div', copy.path, 'psm-toggle-desc psm-mono');
        path.style.overflowWrap = 'anywhere';
        text.append(path, node('p', `${copy.message}${copy.detail ? ` ${copy.detail}` : ''}`, 'psm-toggle-desc'));
        text.append(node('p', `Logical size: ${bytes(copy.logicalBytes)}. Private disk allocation: ${bytes(copy.reclaimableBytes)}.`, 'psm-field-hint'));
        if (copy.measurementError) text.append(node('p', `Disk measurement unavailable: ${copy.measurementError}`, 'psm-toggle-desc'));
        if (copy.lastError) text.append(node('p', copy.lastError, 'psm-toggle-desc'));
        row.append(text);
        if (copy.eligible) {
          const toggle = button('Selected', () => {
            if (busy) return;
            if (selected.has(copy.path)) selected.delete(copy.path); else selected.add(copy.path);
            toggle.textContent = selected.has(copy.path) ? 'Selected' : 'Select';
            toggle.setAttribute('aria-pressed', String(selected.has(copy.path)));
            review.replaceChildren();
          });
          toggle.setAttribute('aria-pressed', 'true');
          toggle.setAttribute('aria-label', `Select ${copy.name}`);
          row.append(toggle);
        }
        body.append(row);
      }
      const reviewButton = button('Review space to free', () => {
        if (busy) return;
        const chosen = copies.filter(copy => selected.has(copy.path));
        const excluded = copies.filter(copy => !selected.has(copy.path));
        const amount = chosen.every(copy => Number.isFinite(copy.reclaimableBytes))
          ? chosen.reduce((sum, copy) => sum + copy.reclaimableBytes, 0) : null;
        review.replaceChildren(node('p', `Remove ${chosen.length} unused working copies? Your project and active run will stay unchanged.`, 'psm-toggle-desc'));
        review.append(node('p', `Space you can free: ${bytes(amount)}. Shared hardlinked data is excluded.`, 'psm-toggle-desc'));
        const names = node('ul');
        for (const copy of chosen) names.append(node('li', `${copy.name} — ${copy.path}`));
        names.style.cssText = 'font-size:11.5px;overflow-wrap:anywhere;padding-left:18px';
        review.append(names);
        for (const copy of excluded) review.append(node('p', `${copy.name}: ${copy.eligible ? 'Not selected; will be kept.' : copy.message}`, 'psm-toggle-desc'));
        const confirm = button(`Remove ${chosen.length} copies`, async () => {
          if (busy || !chosen.length) return;
          busy = true;
          confirm.disabled = true;
          reviewButton.disabled = true;
          result.textContent = 'Removing selected copies…';
          try {
            const outcome = await request(`${endpoint}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ confirm: true, paths: chosen.map(copy => copy.path) }) });
            result.replaceChildren(node('p', `${outcome.removed} copies removed. ${outcome.kept + excluded.length} kept.`));
            for (const item of outcome.results.filter(item => !item.removed)) result.append(node('p', `${item.path}: ${item.message}`));
            for (const copy of excluded) result.append(node('p', `${copy.name}: ${copy.eligible ? 'Not selected.' : copy.message}`));
            await load();
          } catch (error) {
            result.textContent = `Removal could not finish: ${error.message} Refresh the list to check each copy.`;
          } finally {
            busy = false;
            confirm.disabled = false;
            reviewButton.disabled = false;
          }
        });
        confirm.disabled = !chosen.length;
        review.append(confirm, button('Cancel', () => { if (!busy) review.replaceChildren(); }));
      });
      reviewButton.disabled = !inventory.readyToRemove;
      controls.append(reviewButton, button('Refresh copies', () => { if (!busy) load(); }));
      body.append(controls, review);
    }
    load();
  }
  window.WorkingCopiesSettings = { mount };
}());

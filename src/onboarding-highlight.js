let activeHighlight = null;

function isElementVisible(el) {
  if (!el || !document.documentElement.contains(el)) return false;
  if (!el.getClientRects().length) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const style = window.getComputedStyle(el);
  if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
  return true;
}

function isRectInViewport(rect) {
  return rect.bottom > 0
    && rect.top < window.innerHeight
    && rect.right > 0
    && rect.left < window.innerWidth;
}

function getStackingContextWarnings(el) {
  const warnings = [];
  let parent = el?.parentElement || null;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    if (style.transform && style.transform !== 'none') warnings.push('transform');
    if (style.filter && style.filter !== 'none') warnings.push('filter');
    if (style.opacity && Number(style.opacity) < 1) warnings.push('opacity');
    const overflow = `${style.overflow} ${style.overflowX} ${style.overflowY}`;
    if (/(hidden|clip)/.test(overflow)) warnings.push('clipping overflow');
    parent = parent.parentElement;
  }
  return Array.from(new Set(warnings));
}

function refreshTooltipPosition(highlight) {
  if (!highlight?.tooltipEl || !highlight.element || !isElementVisible(highlight.element)) return;
  const rect = highlight.element.getBoundingClientRect();
  highlight.tooltipEl.classList.remove(
    'onboarding-highlight-tooltip--above',
    'onboarding-highlight-tooltip--below'
  );
  const above = rect.top > 60;
  if (above) {
    highlight.tooltipEl.classList.add('onboarding-highlight-tooltip--above');
    highlight.tooltipEl.style.top = `${rect.top}px`;
  } else {
    highlight.tooltipEl.classList.add('onboarding-highlight-tooltip--below');
    highlight.tooltipEl.style.top = `${rect.bottom}px`;
  }
  highlight.tooltipEl.style.left = `${rect.left + rect.width / 2}px`;
}

function validateActiveTarget(highlight) {
  if (!highlight?.element || !document.body.contains(highlight.element)) {
    clearActiveHighlight();
    return false;
  }
  if (!isElementVisible(highlight.element)) {
    console.warn(`[highlight] Target "${highlight.target}" became hidden; clearing active highlight.`);
    clearActiveHighlight();
    return false;
  }
  const rect = highlight.element.getBoundingClientRect();
  if (!isRectInViewport(rect)) {
    console.warn(`[highlight] Target "${highlight.target}" moved outside the viewport; clearing active highlight.`);
    clearActiveHighlight();
    return false;
  }
  refreshTooltipPosition(highlight);
  return true;
}

function getSelectors(entry) {
  if (!entry) return [];
  if (Array.isArray(entry.selectors)) return entry.selectors;
  return [entry.selector, ...(entry.fallbackSelectors || [])].filter(Boolean);
}

function resolveElement(target, registry) {
  const entry = registry?.[target];
  if (!entry) return null;
  if (typeof entry.resolver === 'function') {
    try {
      const resolved = entry.resolver();
      if (resolved) return resolved;
    } catch (err) {
      console.warn(`[highlight] Resolver failed for target "${target}":`, err);
    }
  }
  for (const sel of getSelectors(entry)) {
    if (entry.selectLast) {
      const els = document.querySelectorAll(sel);
      if (els.length) return els[els.length - 1];
      continue;
    }
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function showHighlightUnavailableToast(entry) {
  const name = entry?.humanName || 'that item';
  const hint = entry?.locationHint || entry?.window || 'the app';
  if (typeof window.showToast === 'function') {
    window.showToast(`Cannot highlight ${name} right now - find it in ${hint}`, 'info');
  }
}

function logMissingSelector(target, entry) {
  const selectors = getSelectors(entry).join(', ') || '(none)';
  console.warn(`[highlight] No element matched target "${target}" in ${entry?.window || 'window'} using selectors: ${selectors}`);
}

function createTooltip(el, text) {
  const tooltip = document.createElement('div');
  tooltip.className = 'onboarding-highlight-tooltip';
  tooltip.textContent = String(text || '').slice(0, 120);
  tooltip.setAttribute('role', 'tooltip');
  tooltip.setAttribute('aria-live', 'polite');

  document.body.appendChild(tooltip);
  refreshTooltipPosition({ element: el, tooltipEl: tooltip });
  return tooltip;
}

export function clearActiveHighlight(targetName) {
  if (!activeHighlight) return;
  if (targetName && activeHighlight.target !== targetName) return;

  const highlight = activeHighlight;
  activeHighlight = null;

  highlight.observer?.disconnect();
  highlight.resizeObserver?.disconnect();
  if (highlight.onResize) window.removeEventListener('resize', highlight.onResize);
  highlight.element?.classList.remove(
    'onboarding-highlight-pulse',
    'onboarding-highlight-spotlight'
  );
  if (highlight.onElementClick) {
    highlight.element?.removeEventListener('click', highlight.onElementClick);
  }
  highlight.tooltipEl?.remove();
  highlight.overlayEl?.remove();
  if (highlight.timeoutId) clearTimeout(highlight.timeoutId);
  document.getElementById('onboarding-spotlight-overlay')?.remove();
}

export async function applyHighlight(payload, registry) {
  const { target, message, autoClear, timeout } = payload || {};
  clearActiveHighlight();

  const entry = registry?.[target];
  if (!entry) {
    console.warn('[highlight] Unknown target in renderer:', target);
    return;
  }

  if (entry.ensureVisible) {
    try {
      await Promise.race([
        entry.ensureVisible(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
      ]);
    } catch (err) {
      if (target === 'terminal-tab' && /Open a project first/i.test(String(err?.message || '')) && typeof window.showToast === 'function') {
        window.showToast('Open a project first to see the terminal.', 'info');
        return;
      }
      console.warn(`[highlight] ensureVisible failed for "${target}":`, err);
      showHighlightUnavailableToast(entry);
      return;
    }
  }

  let el = resolveElement(target, registry);
  if (!el) {
    logMissingSelector(target, entry);
    showHighlightUnavailableToast(entry);
    return;
  }
  if (!isElementVisible(el)) {
    console.warn(`[highlight] Target "${target}" matched but is not visible.`);
    showHighlightUnavailableToast(entry);
    return;
  }

  const rect = el.getBoundingClientRect();
  const offscreen = !isRectInViewport(rect);
  if (offscreen) {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({
      block: 'center',
      inline: 'center',
      behavior: prefersReduced ? 'auto' : 'smooth',
    });
    await new Promise(resolve => setTimeout(resolve, prefersReduced ? 0 : 400));
    el = resolveElement(target, registry);
    if (!el) {
      logMissingSelector(target, entry);
      return;
    }
    if (!isElementVisible(el) || !isRectInViewport(el.getBoundingClientRect())) {
      console.warn(`[highlight] Target "${target}" is hidden or offscreen after reveal.`);
      showHighlightUnavailableToast(entry);
      return;
    }
  }

  const onElementClick = () => clearActiveHighlight();
  const onResize = () => validateActiveTarget(activeHighlight);
  const highlight = {
    target,
    element: el,
    overlayEl: null,
    tooltipEl: null,
    onElementClick,
    timeoutId: null,
    observer: null,
    resizeObserver: null,
    onResize,
  };

  if (payload?.style === 'spotlight') {
    const spotlightRect = el.getBoundingClientRect();
    if (spotlightRect.width === 0 || spotlightRect.height === 0) {
      throw new Error(`Target "${target}" invisible`);
    }
    const stackingWarnings = getStackingContextWarnings(el);
    if (stackingWarnings.length) {
      console.warn(`[highlight] Target "${target}" has ancestor stacking/clipping contexts: ${stackingWarnings.join(', ')}.`);
    }
    const overlay = document.createElement('div');
    overlay.id = 'onboarding-spotlight-overlay';
    overlay.className = 'onboarding-spotlight-overlay';
    let lastOverlayToast = 0;
    overlay.addEventListener('click', () => {
      if (Date.now() - lastOverlayToast <= 2000) return;
      lastOverlayToast = Date.now();
      if (typeof window.showToast === 'function') window.showToast(`Click the highlighted ${entry.humanName} to continue`, 'info');
    });
    highlight.overlayEl = overlay;
  } else {
    highlight.overlayEl = null;
  }

  highlight.tooltipEl = message ? createTooltip(el, message) : null;
  highlight.observer = new MutationObserver(() => validateActiveTarget(activeHighlight));
  highlight.observer.observe(document.body, { childList: true, subtree: true });
  if (typeof ResizeObserver === 'function') {
    highlight.resizeObserver = new ResizeObserver(() => validateActiveTarget(activeHighlight));
    highlight.resizeObserver.observe(el);
  }
  window.addEventListener('resize', onResize);
  highlight.timeoutId = autoClear !== false
    ? setTimeout(() => clearActiveHighlight(), timeout || 30000)
    : null;

  activeHighlight = highlight;

  el.classList.remove('onboarding-highlight-pulse', 'onboarding-highlight-spotlight');
  if (payload?.style === 'spotlight') {
    document.body.appendChild(highlight.overlayEl);
    el.classList.add('onboarding-highlight-spotlight');
  } else {
    el.classList.add('onboarding-highlight-pulse');
  }
  el.addEventListener('click', onElementClick, { once: true });

  if (!validateActiveTarget(highlight)) return;
  if (payload?.style === 'spotlight') {
    const postRect = el.getBoundingClientRect();
    const centerX = Math.min(Math.max(postRect.left + postRect.width / 2, 0), window.innerWidth - 1);
    const centerY = Math.min(Math.max(postRect.top + postRect.height / 2, 0), window.innerHeight - 1);
    const topEl = document.elementFromPoint(centerX, centerY);
    if (topEl && topEl !== el && !el.contains(topEl)) {
      console.warn(`[highlight] Target "${target}" is obscured after spotlight render; clearing highlight.`);
      clearActiveHighlight(target);
    }
  }
}

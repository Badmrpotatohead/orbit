import { entries as publicEntries } from '../data/public-glossary.json';
import { paths as publicPaths } from '../data/public-atlas-paths.json';
import {
  ATLAS_W, ATLAS_H, atlasDifficulty, computeAtlasLayout, buildAtlasSvg,
  atlasPathHeaderHtml, atlasStepPanelHtml, hexToSoft, atlasFocusCluster,
} from '../../../../src/glossary/atlas-renderer.js';
import { escapeHtml } from '../../../../src/utils/html.js';

// This page has no runtime data source: all nodes and paths come from the
// editorially filtered static exports. In particular, never import the app's
// ATLAS_PATHS or glossary runtime here.
const entries = publicEntries;
const paths = publicPaths.filter((path) => path.steps.length > 0)
  .sort((a, b) => a.sourceOrder - b.sourceOrder);
const BASE = String(import.meta.env.BASE_URL || '/').replace(/\/+$/, '');
const bySlug = new Map(entries.map((entry) => [entry.slug, entry]));
const byTerm = new Map(entries.map((entry) => [entry.term, entry]));
const pathBySlug = new Map(paths.map((path) => [path.slug, path]));
// Same 15-colour category palette as the app's light theme (theme-tokens.css
// --parchment-* and the atlas long-tail tokens), so a category is the same
// colour on the website as it is inside Orbit.
const palette = [
  '#2E5DA8', '#3A8758', '#7C4A8E', '#A65A2C', '#B58A2E', '#B23A3A', '#2A7D8E', '#5A6E3A',
  '#7B4F1E', '#3D6B8E', '#8E3A6B', '#4A7A5A', '#6E4A2A', '#3A5A8E', '#7A3A8E',
];
const categories = [...new Set(entries.map((entry) => entry.category))];
const metaByCategory = new Map(categories.map((category, index) => {
  const color = palette[index % palette.length];
  return [category, { color, soft: hexToSoft(color), label: category, icon: 'category' }];
}));
const catMeta = (category) => metaByCategory.get(category) || { color: '#7C4A8E', soft: hexToSoft('#7C4A8E'), label: category };
const grouped = (list) => categories.map((category) => ({
  category, entries: list.filter((entry) => entry.category === category),
})).filter((group) => group.entries.length);
const related = (entry) => (entry.relatedTerms || [])
  .filter((item) => item.status === 'resolved' && bySlug.has(item.slug))
  .map((item) => item.resolvedTerm || bySlug.get(item.slug).term);
const layout = computeAtlasLayout(entries, {
  groupByCategory: grouped,
  catMeta,
  entryId: (entry) => entry.slug,
  entryRelated: related,
  getEntryByTerm: (term) => byTerm.get(term),
});
const STORAGE = 'orbit-public-atlas-progress-v1';
const SAVED = 'orbit-public-atlas-saved-v1';

function readStorage(key, fallback) {
  try { return JSON.parse(window.localStorage.getItem(key)) || fallback; }
  catch { return fallback; }
}
function writeStorage(key, value) {
  try { window.localStorage.setItem(key, JSON.stringify(value)); }
  catch { /* The map still works when storage is unavailable. */ }
}
const glossaryHref = (slug) => `${BASE}/glossary/${encodeURIComponent(slug)}/`;
const pathHref = (slug) => `${BASE}/atlas/${encodeURIComponent(slug)}/`;

export function mountPublicAtlas(root) {
  const mount = root.querySelector('[data-atlas-mount]');
  if (!mount) return;
  let path = pathBySlug.get(root.dataset.pathSlug) || null;
  let stepIndex = 0;
  let selectedSlug = null;
  let query = '';
  let view = { x: 0, y: 0, w: ATLAS_W, h: ATLAS_H };
  let drag = null;
  let dragMoved = false; // a drag that ended on empty map must not clear the category focus
  const storedProgress = readStorage(STORAGE, {});
  const progress = storedProgress && typeof storedProgress === 'object' && !Array.isArray(storedProgress)
    ? storedProgress : {};
  if (path) stepIndex = Math.min(path.steps.length - 1, Math.max(0, Number(progress[path.slug]?.step || 0)));

  mount.innerHTML = `<div class="gx-atlas">
    <div class="gx-atlas-header">
      <strong class="gx-atlas-title">Learning Atlas</strong>
      <label class="gx-atlas-search"><span class="ga-visually-hidden">Search terms</span>
        <input type="search" data-atlas-search placeholder="Search ${entries.length} terms…" autocomplete="off"></label>
      <a class="gx-atlas-listbtn" href="#atlas-text">List view</a>
    </div>
    <div id="gx-atlas-strip"></div>
    <div class="gx-atlas-body">
      <aside class="gx-lps" aria-label="Learning Paths">
        <div class="gx-lps-header"><strong class="gx-lps-htitle">Learning Paths</strong><span class="gx-lps-hcount">${paths.length}</span></div>
        <label class="gx-lps-search-row"><span class="ga-visually-hidden">Search learning paths</span>
          <input type="search" data-atlas-path-search placeholder="Search paths…" autocomplete="off"></label>
        <div class="gx-lps-list" data-atlas-path-list></div>
      </aside>
      <div class="gx-atlas-mapwrap" id="gx-atlas-mapwrap">
        ${buildAtlasSvg(layout)}
        <div class="gx-atlas-zoom" aria-label="Map zoom">
          <button type="button" data-zoom="in" aria-label="Zoom in">+</button>
          <button type="button" data-zoom="fit" aria-label="Fit to screen">⌂</button>
          <button type="button" data-zoom="out" aria-label="Zoom out">−</button>
        </div>
        <button type="button" class="gx-atlas-rndpill" data-atlas-random>Random</button>
        <div class="gx-atlas-tip" data-atlas-tip></div>
      </div>
      <aside class="gx-atlas-side" id="gx-atlas-side" aria-live="polite"></aside>
    </div>
  </div>`;

  const svg = mount.querySelector('#gx-atlas-svg');
  const side = mount.querySelector('#gx-atlas-side');
  const strip = mount.querySelector('#gx-atlas-strip');
  const pathList = mount.querySelector('[data-atlas-path-list]');
  const search = mount.querySelector('[data-atlas-search]');
  const pathSearch = mount.querySelector('[data-atlas-path-search]');
  const tip = mount.querySelector('[data-atlas-tip]');
  const storedSaved = readStorage(SAVED, []);
  const saved = Array.isArray(storedSaved) ? storedSaved : [];
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', 'Glossary terms grouped by topic');
  svg.querySelectorAll('.gx-atlas-node').forEach((node) => {
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', bySlug.get(node.dataset.slug).term);
  });

  function showView() {
    svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
  }
  function center(node) {
    if (!node) return;
    view.x = Math.max(0, Math.min(ATLAS_W - view.w, node.x - view.w / 2));
    view.y = Math.max(0, Math.min(ATLAS_H - view.h, node.y - view.h / 2));
    showView();
  }
  function zoom(factor) {
    const cx = view.x + view.w / 2;
    const cy = view.y + view.h / 2;
    view.w = Math.max(ATLAS_W / 5, Math.min(ATLAS_W, view.w * factor));
    view.h = view.w * ATLAS_H / ATLAS_W;
    view.x = Math.max(0, Math.min(ATLAS_W - view.w, cx - view.w / 2));
    view.y = Math.max(0, Math.min(ATLAS_H - view.h, cy - view.h / 2));
    showView();
  }
  function renderPaths() {
    const q = pathSearch.value.trim().toLowerCase();
    pathList.innerHTML = paths.filter((item) => !q ||
      [item.title, item.category, ...item.steps.map((step) => step.term)].join(' ').toLowerCase().includes(q))
      .map((item) => {
        const done = progress[item.slug]?.done;
        const current = path?.slug === item.slug;
        const count = Math.min(item.steps.length, Number(progress[item.slug]?.step || 0) + 1);
        const color = item.color || catMeta(item.category).color;
        return `<a class="gx-lps-card${current ? ' gx-lps-card--active' : ''}" href="${pathHref(item.slug)}" data-path-slug="${escapeHtml(item.slug)}" style="--path:${color}">
          <span class="gx-lps-icon-tile" style="background:${hexToSoft(color)};color:${color}">◆</span>
          <span class="gx-lps-card-body"><span class="gx-lps-card-titletext">${escapeHtml(item.title)}</span>
            <span class="gx-lps-card-meta">${item.steps.length} steps${done ? ' · Complete' : progress[item.slug] ? ` · ${count}/${item.steps.length}` : ''}</span>
            ${progress[item.slug] && !done ? `<span class="gx-lps-prog-bar"><span class="gx-lps-prog-fill" style="width:${Math.round(count / item.steps.length * 100)}%"></span></span>` : ''}
          </span></a>`;
      }).join('') || '<p class="ga-atlas-no-paths">No matching paths.</p>';
  }
  function drawPath() {
    const edges = svg.querySelector('#gx-atlas-sel-edges');
    const nums = svg.querySelector('#gx-atlas-path-nums');
    const halo = svg.querySelector('#gx-atlas-halo');
    const slugs = new Set(path?.steps.map((step) => step.resolvedGlossarySlug) || []);
    svg.querySelectorAll('.gx-atlas-node').forEach((node) => {
      const slug = node.dataset.slug;
      node.classList.toggle('gx-path-dim', !!path && !slugs.has(slug));
      node.classList.toggle('gx-path-on', !!path && slugs.has(slug));
      node.classList.toggle('is-faded', !!query && ![bySlug.get(slug)?.term, bySlug.get(slug)?.shortDef, bySlug.get(slug)?.category]
        .join(' ').toLowerCase().includes(query));
      node.setAttribute('r', path && slug === path.steps[stepIndex]?.resolvedGlossarySlug ? '13' : slugs.has(slug) ? '9' : '5.5');
      node.setAttribute('fill', path && slugs.has(slug) ? '#ad7b43' : '#fff');
    });
    edges.innerHTML = path ? path.steps.slice(0, -1).map((step, index) => {
      const a = layout.nodeBySlug[step.resolvedGlossarySlug];
      const b = layout.nodeBySlug[path.steps[index + 1].resolvedGlossarySlug];
      return a && b ? `<line class="gx-atlas-path-edge" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" opacity="${index < stepIndex ? 1 : 0.5}"/>` : '';
    }).join('') : selectedSlug ? related(bySlug.get(selectedSlug)).map((term) => {
      const a = layout.nodeBySlug[selectedSlug];
      const b = layout.nodeBySlug[byTerm.get(term)?.slug];
      return a && b ? `<line class="gx-atlas-sel-edge" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>` : '';
    }).join('') : '';
    nums.innerHTML = path ? path.steps.map((step, index) => {
      const node = layout.nodeBySlug[step.resolvedGlossarySlug];
      return node ? `<text class="gx-atlas-path-num" x="${node.x}" y="${node.y + 3}" text-anchor="middle">${index + 1}</text>` : '';
    }).join('') : '';
    const active = path ? layout.nodeBySlug[path.steps[stepIndex]?.resolvedGlossarySlug] : layout.nodeBySlug[selectedSlug];
    halo.style.display = active ? '' : 'none';
    if (active) {
      halo.setAttribute('cx', active.x);
      halo.setAttribute('cy', active.y);
      halo.setAttribute('fill', path ? '#ad7b43' : catMeta(active.entry.category).color);
    }
    svg.querySelector('#gx-atlas-labels').innerHTML = active && !path
      ? `<text class="gx-atlas-label is-sel" x="${active.x}" y="${active.y - 14}" text-anchor="middle">${escapeHtml(active.entry.term)}</text>` : '';
  }
  function renderSide() {
    if (path) {
      const step = path.steps[stepIndex];
      const entry = bySlug.get(step.resolvedGlossarySlug);
      if (!entry) return;
      const adapted = { ...path, total: path.steps.length, icon: 'route', steps: path.steps.map((item) => ({
        ...item, slug: item.resolvedGlossarySlug, entry: bySlug.get(item.resolvedGlossarySlug),
      })) };
      side.innerHTML = atlasStepPanelHtml(adapted, stepIndex, {
        entryFE: (item) => ({ ...item.fullEntry, whenToUse: item.whenToUse }),
        catMeta,
        getDifficulty: atlasDifficulty,
        DIFFICULTY: {
          foundational: { label: 'Foundational', color: '#6c9b76' },
          intermediate: { label: 'Intermediate', color: '#ab9351' },
          advanced: { label: 'Advanced', color: '#bc7373' },
        },
        isPinned: (slug) => saved.includes(slug),
        atlasDiffBars: (level) => `<span class="gx-atlas-diff-bars">${[1, 2, 3].map((n) =>
          `<span class="gx-atlas-diff-bar b${n}${n <= (level === 'foundational' ? 1 : level === 'advanced' ? 3 : 2) ? ' on' : ''}"></span>`).join('')}</span>`,
        entryName: (item) => item.term,
      });
      return;
    }
    const entry = bySlug.get(selectedSlug);
    if (!entry) {
      side.innerHTML = '<div class="gx-atlas-side-empty">Select a term to explore</div>';
      return;
    }
    const connected = (entry.relatedTerms || []).filter((item) => item.status === 'resolved' && bySlug.has(item.slug));
    const inPath = paths.find((item) => item.steps.some((step) => step.resolvedGlossarySlug === selectedSlug));
    side.innerHTML = `<div class="gx-atlas-side-top"><span class="gx-atlas-chip">${escapeHtml(entry.category)}</span>
      <button type="button" class="gx-atlas-side-bk" aria-label="${saved.includes(entry.slug) ? 'Unpin' : 'Pin'} term">☆</button></div>
      <h2>${escapeHtml(entry.term)}</h2><p class="gx-atlas-side-teaser">${escapeHtml(entry.shortDef || '')}</p>
      <div class="gx-atlas-divider"></div><p class="gx-atlas-side-label">What it is</p>
      <p class="gx-atlas-side-body">${escapeHtml(entry.fullEntry?.whatItIs || '')}</p>
      ${entry.whenToUse ? `<p class="gx-atlas-side-label gx-atlas-step-seclabel">When you’d use it</p><p class="gx-atlas-side-body">${escapeHtml(entry.whenToUse)}</p>` : ''}
      ${connected.length ? `<div class="gx-atlas-divider"></div><p class="gx-atlas-side-label">Connected</p><div class="gx-atlas-conn">${connected.map((item) => `<button type="button" class="gx-atlas-conn-row" data-slug="${escapeHtml(item.slug)}">${escapeHtml(item.resolvedTerm || item.term)} →</button>`).join('')}</div>` : ''}
      ${inPath ? `<div class="gx-atlas-take"><p class="gx-atlas-take-label">In a path · ${escapeHtml(inPath.title)}</p><a class="gx-atlas-take-btn" href="${pathHref(inPath.slug)}" data-path-slug="${escapeHtml(inPath.slug)}">Take the path →</a></div>` : ''}
      <a class="gx-atlas-fulldef-btn" href="${glossaryHref(entry.slug)}">Full definition ↗</a>`;
  }
  function setStep(index, preserveDone = false) {
    if (!path) return;
    stepIndex = Math.min(path.steps.length - 1, Math.max(0, index));
    progress[path.slug] = { step: stepIndex, done: preserveDone && !!progress[path.slug]?.done };
    writeStorage(STORAGE, progress);
    const adapted = { ...path, total: path.steps.length, icon: 'route' };
    strip.innerHTML = atlasPathHeaderHtml(adapted, stepIndex);
    selectedSlug = path.steps[stepIndex].resolvedGlossarySlug;
    drawPath(); renderSide(); renderPaths();
    center(layout.nodeBySlug[selectedSlug]);
  }

  svg.addEventListener('click', (event) => {
    const node = event.target.closest('.gx-atlas-node');
    if (node) {
      const slug = node.dataset.slug;
      if (path) {
        const index = path.steps.findIndex((step) => step.resolvedGlossarySlug === slug);
        if (index >= 0) setStep(index);
      } else {
        selectedSlug = slug; drawPath(); renderSide(); center(layout.nodeBySlug[slug]);
      }
      return;
    }
    if (dragMoved) return;
    // A category circle or title focuses that category's lines; clicking it
    // again, or empty map, shows everything again.
    const cluster = event.target.closest('.gx-atlas-cluster, .gx-atlas-cluster-label');
    atlasFocusCluster(svg, layout, cluster ? Number(cluster.dataset.cluster) : null);
  });
  svg.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('.gx-atlas-node')) {
      event.preventDefault();
      event.target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
  });
  svg.addEventListener('pointermove', (event) => {
    if (drag) {
      if (Math.abs(event.clientX - drag.clientX) > 4 || Math.abs(event.clientY - drag.clientY) > 4) dragMoved = true;
      const rect = svg.getBoundingClientRect();
      const scale = Math.min(rect.width / view.w, rect.height / view.h);
      view.x = Math.max(0, Math.min(ATLAS_W - view.w, drag.x - (event.clientX - drag.clientX) / scale));
      view.y = Math.max(0, Math.min(ATLAS_H - view.h, drag.y - (event.clientY - drag.clientY) / scale));
      showView();
      return;
    }
    const node = event.target.closest('.gx-atlas-node');
    if (!node) { tip.classList.remove('is-shown'); return; }
    const entry = bySlug.get(node.dataset.slug);
    tip.textContent = `${entry.term} · ${entry.category}`;
    tip.classList.add('is-shown');
    const box = mount.querySelector('#gx-atlas-mapwrap').getBoundingClientRect();
    tip.style.left = `${Math.min(box.width - 160, Math.max(10, event.clientX - box.left + 12))}px`;
    tip.style.top = `${Math.min(box.height - 36, Math.max(10, event.clientY - box.top + 12))}px`;
  });
  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('.gx-atlas-node, .gx-atlas-cluster')) return;
    drag = { clientX: event.clientX, clientY: event.clientY, x: view.x, y: view.y };
    dragMoved = false;
    svg.setPointerCapture(event.pointerId);
    tip.classList.remove('is-shown');
  });
  svg.addEventListener('pointerup', () => { drag = null; });
  svg.addEventListener('pointercancel', () => { drag = null; });
  svg.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoom(event.deltaY < 0 ? 0.9 : 1.1);
  }, { passive: false });
  svg.addEventListener('pointerleave', () => tip.classList.remove('is-shown'));
  mount.querySelectorAll('[data-zoom]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.zoom === 'fit') { view = { x: 0, y: 0, w: ATLAS_W, h: ATLAS_H }; showView(); }
    else zoom(button.dataset.zoom === 'in' ? 0.8 : 1.25);
  }));
  // ── In-page navigation ──────────────────────────────────────────────────
  // Every path and the overview are also real, server-rendered pages (for
  // search engines and no-JS readers), but moving between them here never
  // reloads: the map changes state, the URL follows with pushState, and the
  // page's text regions ([data-atlas-swap]) are swapped from the target page.
  const plainClick = (event) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

  async function swapPageContent(url) {
    try {
      const res = await fetch(url, { headers: { Accept: 'text/html' } });
      if (!res.ok) throw new Error(String(res.status));
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      document.querySelectorAll('[data-atlas-swap]').forEach((region) => {
        const next = doc.querySelector(`[data-atlas-swap="${region.dataset.atlasSwap}"]`);
        if (next) region.innerHTML = next.innerHTML;
      });
      document.title = doc.title;
      const h1 = document.querySelector('h1#_top');
      const nextH1 = doc.querySelector('h1#_top');
      if (h1 && nextH1) h1.textContent = nextH1.textContent;
      for (const selector of ['meta[name="description"]', 'link[rel="canonical"]', 'meta[property="og:title"]', 'meta[property="og:url"]', 'meta[property="og:description"]']) {
        const here = document.head.querySelector(selector);
        const there = doc.head.querySelector(selector);
        if (here && there) here.replaceWith(there.cloneNode(true));
      }
    } catch {
      // The map already moved; if the text can't follow, load the real page.
      window.location.href = url;
    }
  }

  function selectPath(slug, { push = true, term = null } = {}) {
    path = pathBySlug.get(slug) || null;
    root.dataset.pathSlug = path ? path.slug : '';
    const url = path ? pathHref(path.slug) : `${BASE}/atlas/${term ? `?term=${encodeURIComponent(term)}` : ''}`;
    if (path) {
      stepIndex = Math.min(path.steps.length - 1, Math.max(0, Number(progress[path.slug]?.step || 0)));
      setStep(stepIndex, true);
    } else {
      strip.innerHTML = '';
      selectedSlug = term && bySlug.has(term) ? term : null;
      drawPath(); renderSide(); renderPaths();
      if (selectedSlug) center(layout.nodeBySlug[selectedSlug]);
      else { view = { x: 0, y: 0, w: ATLAS_W, h: ATLAS_H }; showView(); }
    }
    if (push) history.pushState({ atlasPath: path?.slug || null, term }, '', url);
    swapPageContent(url);
  }

  function selectTerm(slug) {
    if (path) { selectPath(null, { term: slug }); return; }
    selectedSlug = slug; drawPath(); renderSide(); center(layout.nodeBySlug[slug]);
  }

  window.addEventListener('popstate', () => {
    const match = window.location.pathname.match(/\/atlas\/([^/]+)\/?$/);
    const term = new URLSearchParams(window.location.search).get('term');
    selectPath(match ? decodeURIComponent(match[1]) : null, { push: false, term });
  });

  pathList.addEventListener('click', (event) => {
    const card = event.target.closest('[data-path-slug]');
    if (!card || !plainClick(event)) return;
    event.preventDefault();
    if (card.dataset.pathSlug !== path?.slug) selectPath(card.dataset.pathSlug);
  });
  mount.querySelector('[data-atlas-random]').addEventListener('click', () => {
    selectTerm(entries[Math.floor(Math.random() * entries.length)].slug);
  });
  search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); drawPath(); });
  pathSearch.addEventListener('input', renderPaths);
  strip.addEventListener('click', (event) => {
    const step = event.target.closest('[data-step]');
    if (step) setStep(Number(step.dataset.step));
    else if (event.target.closest('.gx-atlas-leave-btn')) selectPath(null);
  });
  side.addEventListener('click', (event) => {
    const takePath = event.target.closest('[data-path-slug]');
    if (takePath && plainClick(event)) { event.preventDefault(); selectPath(takePath.dataset.pathSlug); return; }
    const leave = event.target.closest('[data-atlas-leave]');
    if (leave && plainClick(event)) { event.preventDefault(); selectPath(null); return; }
    const connected = event.target.closest('[data-slug]');
    if (connected) { selectedSlug = connected.dataset.slug; drawPath(); renderSide(); center(layout.nodeBySlug[selectedSlug]); }
    if (event.target.closest('.gx-atlas-next-btn')) setStep(stepIndex + 1);
    if (event.target.closest('.gx-atlas-prev-btn')) setStep(stepIndex - 1);
    if (event.target.closest('.gx-atlas-finish-btn') && path) {
      progress[path.slug] = { step: path.steps.length - 1, done: true };
      writeStorage(STORAGE, progress);
      side.innerHTML = `<div class="gx-atlas-complete"><h2>Path complete!</h2><p>${escapeHtml(path.title)}</p><a href="${BASE}/atlas/" data-atlas-leave>Browse learning paths →</a></div>`;
      renderPaths();
    }
    if (event.target.closest('.gx-atlas-fulldef-btn') && path) window.location.href = glossaryHref(path.steps[stepIndex].resolvedGlossarySlug);
    if (event.target.closest('.gx-atlas-side-bk')) {
      const slug = path ? path.steps[stepIndex].resolvedGlossarySlug : selectedSlug;
      const index = saved.indexOf(slug);
      if (index >= 0) saved.splice(index, 1); else saved.push(slug);
      writeStorage(SAVED, saved);
      renderSide();
    }
  });

  const toggle = root.querySelector('[data-atlas-toggle]');
  toggle.addEventListener('click', (event) => {
    event.preventDefault();
    const open = root.classList.toggle('ga-atlas-mobile-open');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Hide map' : 'View map';
  });
  renderPaths();
  history.replaceState({ atlasPath: path?.slug || null }, '', window.location.href);
  if (path) setStep(stepIndex, true);
  else {
    const requested = new URLSearchParams(window.location.search).get('term');
    if (requested && bySlug.has(requested)) selectedSlug = requested;
    showView(); drawPath(); renderSide();
    if (selectedSlug) center(layout.nodeBySlug[selectedSlug]);
  }
}

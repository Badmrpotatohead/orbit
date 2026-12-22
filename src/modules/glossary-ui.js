import { escapeHtml } from '../utils/html.js';
import { ATLAS_W, ATLAS_H, atlasDifficulty, computeAtlasLayout, buildAtlasSvg, atlasPathHeaderHtml, atlasStepPanelHtml, hexToSoft, atlasFocusCluster } from '../glossary/atlas-renderer.js';

// ============================================================
// Orbit Glossary — UI module (v2 — Reading List, Prompt #2169)
// ============================================================
//
// Consumes window.OrbitGlossary (from glossary-runtime.js) and
// renders:
//
//   1. Hover popover — small floating card on glossary terms
//   2. Full glossary modal — v2 Reading List: a category-grouped
//      term index with an alphabet rail, filter pills, real-time
//      search, and a per-term detail view.
//   3. Top-nav button + Cmd+? / Ctrl+? hotkey
//
// All styling — modal shell, index, detail, popover, titlebar
// button — is injected by injectStyles() in this file. Every
// .gx-* rule is scoped under .glossary-modal to outrank
// dashboard.css global button/element styles. (src/glossary.css
// is a stale standalone copy and is NOT linked anywhere.) Uses
// Material Symbols Rounded (loaded by dashboard.html <head>) and
// the Geist font (#2164).
//
// Public globals (attached to window) — UNCHANGED contract:
//   - openGlossaryModal(termOrSlug?)
//   - closeGlossaryModal()
//   - glossaryWrapElement(el)
//   - glossaryCreateTermSpan(text, entry)
//   - glossaryAwareWrap(rootEl, options)
//
// All functions are no-ops if window.OrbitGlossary is missing.
//
// NOTE ON DATA SCHEMA: the runtime entry shape (verified against
// glossary-runtime.js) is:
//   entry.term       — display name
//   entry.slug       — id slug
//   entry.shortDef   — one-line teaser
//   entry.category   — category label string
//   entry.fullEntry  — { whatItIs, commonOps[], whenToUse,
//                         orbitRelation?, goingDeeper[{label,url}],
//                         relatedTerms[] }
// glossary-runtime.js exposes no GLOSSARY_CATEGORIES table and no
// getDifficulty(); both are derived here at render time from the
// runtime arrays (see deriveCategories / getDifficulty).

(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  const G = window.OrbitGlossary;
  if (!G) {
    console.warn('[glossary-ui] window.OrbitGlossary not loaded; UI disabled.');
    return;
  }

  // ── localStorage keys ────────────────────────────────────────
  const LS_RECENT = 'orbit-glossary-recent';
  const LS_PINNED = 'orbit-glossary-pinned';
  const LS_INDEX_MODE = 'orbit-glossary-index-mode';
  const RECENT_MAX = 10;

  // ── Platform ─────────────────────────────────────────────────
  // Keyboard hint chips render the host modifier key. macOS → ⌘,
  // every other platform (Orbit ships on Windows) → Ctrl.
  const IS_MAC = !!(typeof navigator !== 'undefined' && navigator.platform &&
    navigator.platform.includes('Mac'));
  const MOD_KEY = IS_MAC ? '⌘' : 'Ctrl';

  // ── State ────────────────────────────────────────────────────
  let popoverEl = null;
  let popoverTimer = null;
  let overlayEl = null;          // modal overlay
  let modalEl = null;            // modal box
  let viewMode = 'index';        // 'index' | 'detail'
  let listMapMode = 'list';      // 'list' | 'map'
  let filterBucket = 'all';      // 'all' | 'recent' | 'pinned' | 'review'
  let searchQuery = '';
  let currentSlug = null;        // detail subject
  let histStack = [];            // visited detail slugs
  let histPos = -1;              // -1 == index view
  let renderedCards = [];        // ordered card elements (current render)
  let alphaObserver = null;
  let visibleCards = new Set();
  let recentIds = [];
  let pinnedIds = [];
  let glossaryIndexMode = 'category'; // 'category' | 'alphabet'
  let searchDebounce = null;
  let toastTimer = null;
  let listenersAttached = false;
  let glossaryBootstrapped = false;
  let glossaryEnabledState = null;

  // ── Utilities ────────────────────────────────────────────────
  function entryName(e) { return (e && (e.term || e.name || e.slug)) || ''; }
  function entryId(e) { return (e && (e.slug || e.id)) || ''; }
  function entryFE(e) { return (e && e.fullEntry) || {}; }
  function entryRelated(e) {
    const fe = entryFE(e);
    return fe.relatedTerms || fe.related || [];
  }
  function entryHasDeeper(e) {
    const d = entryFE(e).goingDeeper;
    return Array.isArray(d) && d.length > 0;
  }

  // "Needs review" — derivable, meaningful: an entry with no external
  // reference link to verify it against. (All entries currently carry
  // shortDef/whatItIs/whenToUse, so missing-prose would be a zero set.)
  function needsReview(e) { return !entryHasDeeper(e); }

  function isGlossaryEnabled() {
    return glossaryBootstrapped && glossaryEnabledState !== false;
  }

  function clearGlossaryAnnotations() {
    document.querySelectorAll('.orbit-gloss-term').forEach((node) => {
      if (!node || !node.parentNode) return;
      const text = document.createTextNode(node.textContent || '');
      node.parentNode.replaceChild(text, node);
    });
  }

  function removeTitlebarButton() {
    document.getElementById('orbit-gloss-titlebar-btn')?.remove();
  }

  function attachGlossaryListeners() {
    if (listenersAttached) return;
    document.addEventListener('keydown', handleEscape, true);
    document.addEventListener('keydown', handleHotkey, true);
    document.addEventListener('keydown', handleModalKeys, true);
    document.addEventListener('keydown', handleAtlasKeys, true);
    listenersAttached = true;
  }

  function detachGlossaryListeners() {
    if (!listenersAttached) return;
    document.removeEventListener('keydown', handleEscape, true);
    document.removeEventListener('keydown', handleHotkey, true);
    document.removeEventListener('keydown', handleModalKeys, true);
    document.removeEventListener('keydown', handleAtlasKeys, true);
    listenersAttached = false;
  }

  function refreshApolloSurface() {
    if (typeof window.apolloRenderMessages === 'function') {
      try { window.apolloRenderMessages(); } catch (_e) { /* ignore */ }
    }
  }

  function applyGlossaryEnabledState(enabled) {
    glossaryEnabledState = !!enabled;
    if (!glossaryBootstrapped) return glossaryEnabledState;
    __walker = null;
    if (glossaryEnabledState) {
      try {
        if (location.hash === '#suggest') {
          history.replaceState(null, '', location.pathname + location.search);
        }
      } catch (_e) { /* ignore */ }
      injectStyles();
      ensureTitlebarButton();
      attachGlossaryListeners();
      refreshApolloSurface();
      return true;
    }
    closeGlossaryModal();
    hidePopover();
    clearGlossaryAnnotations();
    removeTitlebarButton();
    detachGlossaryListeners();
    refreshApolloSurface();
    return false;
  }

  function glossarySetEnabled(nextEnabled) {
    glossaryBootstrapped = true;
    return applyGlossaryEnabledState(nextEnabled !== false);
  }

  // ── localStorage (quota / privacy-mode safe) ─────────────────
  function lsRead(key) {
    try {
      const raw = window.localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_e) { return []; }
  }
  function lsWrite(key, arr) {
    try { window.localStorage.setItem(key, JSON.stringify(arr)); }
    catch (_e) { /* quota / disabled — keep in-memory state only */ }
  }
  function loadPersisted() {
    recentIds = lsRead(LS_RECENT).slice(0, RECENT_MAX);
    pinnedIds = lsRead(LS_PINNED);
    try {
      glossaryIndexMode = window.localStorage.getItem(LS_INDEX_MODE) === 'alphabet'
        ? 'alphabet'
        : 'category';
    } catch (_e) {
      glossaryIndexMode = 'category';
    }
  }
  function pushRecent(slug) {
    if (!slug) return;
    recentIds = [slug].concat(recentIds.filter((s) => s !== slug)).slice(0, RECENT_MAX);
    lsWrite(LS_RECENT, recentIds);
  }
  function isPinned(slug) { return pinnedIds.indexOf(slug) !== -1; }
  function togglePinned(slug) {
    if (!slug) return;
    if (isPinned(slug)) pinnedIds = pinnedIds.filter((s) => s !== slug);
    else pinnedIds = pinnedIds.concat([slug]);
    lsWrite(LS_PINNED, pinnedIds);
  }

  function setGlossaryIndexMode(mode) {
    glossaryIndexMode = mode === 'alphabet' ? 'alphabet' : 'category';
    try {
      window.localStorage.setItem(LS_INDEX_MODE, glossaryIndexMode);
    } catch (_e) { /* quota / disabled â€” keep in-memory state only */ }
  }

  // ── Category metadata (derived — runtime has no table) ───────
  // Colors are pulled from the canonical Orbit semantic palette
  // (tokens.js) and assigned to categories by index — no per-category
  // hex literal exists in source. soft = hexToSoft(color), a color-mix tint
  // from the shared Atlas renderer that works on these var() references.
  const CAT_PALETTE = [
    (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'),
    (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), (globalThis.orbitThemeColor?.('--theme-longtail-21d591918a') ?? 'var(--theme-longtail-21d591918a)'), (globalThis.orbitThemeColor?.('--theme-longtail-6a78fe0bdd') ?? 'var(--theme-longtail-6a78fe0bdd)'),
    (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), (globalThis.orbitThemeColor?.('--theme-longtail-bfe98a1051') ?? 'var(--theme-longtail-bfe98a1051)'), (globalThis.orbitThemeColor?.('--theme-longtail-153f2cc1d3') ?? 'var(--theme-longtail-153f2cc1d3)'), (globalThis.orbitThemeColor?.('--theme-longtail-c58a38105f') ?? 'var(--theme-longtail-c58a38105f)'),
    (globalThis.orbitThemeColor?.('--theme-longtail-c4b2165d9c') ?? 'var(--theme-longtail-c4b2165d9c)'), (globalThis.orbitThemeColor?.('--theme-longtail-a65041b3c1') ?? 'var(--theme-longtail-a65041b3c1)'), (globalThis.orbitThemeColor?.('--theme-longtail-aa745437e6') ?? 'var(--theme-longtail-aa745437e6)'),
  ];
  function pickCatIcon(label) {
    const l = String(label || '').toLowerCase();
    if (l.includes('orbit')) return 'orbit';
    if (l.includes('agent')) return 'smart_toy';
    if (l.includes('provider') || l.includes('model')) return 'hub';
    if (l.includes('browser') || l.includes('runtime') || l.includes('framework')) return 'public';
    if (l.includes('build') || l.includes('deploy')) return 'rocket_launch';
    if (l.includes('concept') || l.includes('methodolog')) return 'lightbulb';
    if (l.includes('design') || l.includes('creative')) return 'palette';
    if (l.includes('git')) return 'commit';
    if (l.includes('host') || l.includes('infra') || l.includes('database')) return 'dns';
    if (l.includes('image') || l.includes('video') || l.includes('audio')) return 'image';
    if (l.includes('local') || l.includes('inference')) return 'memory';
    if (l.includes('no-code') || l.includes('low-code')) return 'widgets';
    if (l.includes('notebook')) return 'menu_book';
    if (l.includes('operating') || l.includes('shell')) return 'terminal';
    if (l.includes('version control') || l.includes('collab')) return 'group';
    return 'label';
  }
  let _catMeta = null;
  function deriveCategories() {
    if (_catMeta) return _catMeta;
    _catMeta = {};
    const groups = G.groupByCategory(G.getEntries());
    groups.forEach((grp, i) => {
      const color = CAT_PALETTE[i % CAT_PALETTE.length];
      _catMeta[grp.category] = {
        label: grp.category,
        color: color,
        soft: hexToSoft(color),
        icon: pickCatIcon(grp.category),
      };
    });
    return _catMeta;
  }
  function catMeta(name) {
    const meta = deriveCategories();
    return meta[name] || { label: name || 'Uncategorized', color: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'),
      soft: (globalThis.orbitThemeColor?.('--theme-longtail-93bf826269') ?? 'var(--theme-longtail-93bf826269)'), icon: 'label' };
  }
  function categoryCount() { return Object.keys(deriveCategories()).length; }

  // ── Difficulty (derived — runtime has no getDifficulty) ──────
  // Deterministic per-slug bucketing so every term has a stable
  // pill; weighted toward intermediate. Editorial curation can
  // replace this once a difficulty table exists in the corpus.
  const DIFFICULTY = {
    foundational: { label: 'Foundational', color: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') },
    intermediate: { label: 'Intermediate', color: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)') },
    advanced:     { label: 'Advanced',     color: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)') },
  };
  function getDifficulty(slug) {
    return atlasDifficulty(slug);
  }

  function railLetter(name) {
    const c = String(name || '').charAt(0).toUpperCase();
    return /[A-Z]/.test(c) ? c : '#';
  }

  // ── CSS injection (popover + titlebar button only) ───────────
  function injectStyles() {
    if (document.getElementById('orbit-glossary-styles')) return;
    const css = `
      .orbit-gloss-term {
        cursor: help;
        border-bottom: 1px dotted var(--theme-longtail-52c1b86c3f);
        text-decoration: none;
        color: inherit;
        transition: background 0.12s ease, border-color 0.12s ease;
      }
      .orbit-gloss-term:hover {
        background: var(--theme-longtail-aeccbfd8e5);
        border-bottom-color: var(--theme-longtail-220391ac6f);
      }
      #orbit-gloss-popover {
        position: fixed;
        z-index: 10080;
        max-width: 340px;
        background: var(--parchment-surface-high);
        color: var(--parchment-text-high);
        font-family: 'Geist', ui-sans-serif, system-ui, sans-serif;
        font-size: 12px;
        line-height: 1.45;
        padding: 12px 14px 10px;
        border-radius: 12px;
        border: 1px solid var(--parchment-border);
        box-shadow: 0 10px 32px -8px var(--theme-longtail-835fe03f99), 0 2px 6px var(--theme-longtail-6193baf5cc);
        pointer-events: auto;
        opacity: 0;
        transform: translateY(2px);
        transition: opacity 0.12s ease, transform 0.12s ease;
      }
      #orbit-gloss-popover.is-open { opacity: 1; transform: translateY(0); }
      #orbit-gloss-popover .gp-term {
        font-weight: 700; font-size: 13px; letter-spacing: -0.01em;
        margin-bottom: 4px; color: var(--parchment-text-high);
      }
      #orbit-gloss-popover .gp-cat {
        font-size: 10px; font-weight: 600; letter-spacing: 0.06em;
        text-transform: uppercase; color: var(--parchment-text-muted); margin-bottom: 6px;
      }
      #orbit-gloss-popover .gp-def { color: var(--parchment-text); margin-bottom: 8px; }
      #orbit-gloss-popover .gp-open {
        font-size: 11px; font-weight: 600; color: var(--parchment-amber);
        background: var(--theme-longtail-ca77b873c0);
        border: 1px solid var(--theme-longtail-62e4037bc5);
        border-radius: 8px; padding: 4px 10px; cursor: pointer;
        font-family: inherit;
      }
      #orbit-gloss-popover .gp-open:hover { background: var(--theme-longtail-c62a7b4059); }

      .titlebar-glossary-btn {
        -webkit-app-region: no-drag;
        display: inline-flex; align-items: center; justify-content: center;
        height: 28px; width: 30px;
        font-size: 14px; font-weight: 700;
        padding: 0; border-radius: 10px;
        border: 1px solid var(--theme-longtail-dad1500157);
        background: var(--theme-longtail-7d99fc3e40);
        color: var(--theme-longtail-1856c16f0a);
        cursor: pointer; margin-right: 4px;
        transition: background 0.15s, color 0.15s;
        box-shadow: 0 1px 2px var(--theme-longtail-348c93722b), 0 0 0 1px var(--theme-longtail-1c81862cf3) inset, 0 1px 0 var(--theme-longtail-78f2335da7) inset;
      }
      .titlebar-glossary-btn:hover {
        background: var(--theme-longtail-76671a6b9e);
        color: var(--theme-longtail-2c1202ecef);
      }
      .titlebar-glossary-btn .material-symbols-outlined {
        font-size: 16px; line-height: 16px;
      }

      .glossary-overlay {
        position: fixed;
        inset: 0;
        z-index: 10060;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--theme-longtail-e696d188f6);
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transition: opacity 200ms cubic-bezier(.2,.7,.3,1),
                    visibility 0s linear 200ms;
      }
      .glossary-overlay.is-open {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transition: opacity 200ms cubic-bezier(.2,.7,.3,1),
                    visibility 0s linear 0s;
      }
      /* ── Modal shell ─────────────────────────────────────────
         Every .gx-* rule is prefixed with .glossary-modal to raise
         specificity above dashboard.css global button/element styles
         which would otherwise collapse the card grid, hide the
         category stripes, and reduce the alphabet rail to dots. */
      .glossary-modal {
        --g-bg:        var(--parchment-background);
        --g-bg-raised: var(--parchment-background-raised);
        --g-surface:   var(--parchment-surface);
        --g-surface-hi:var(--parchment-surface-high);
        --g-surface-lo:var(--parchment-surface-low);
        --g-border:    var(--parchment-border);
        --g-border-hi: var(--parchment-border-strong);
        --g-text-hi:   var(--parchment-text-high);
        --g-text:      var(--parchment-text);
        --g-text-muted:var(--parchment-text-muted);
        --g-text-dim:  var(--parchment-text-dim);
        --g-amber:     var(--parchment-amber);
        --g-amber-hi:  var(--parchment-amber-high);
        --g-amber-dim: var(--theme-longtail-93bf826269);
        --g-amber-soft:var(--theme-longtail-0f8c8d39ec);
        --g-amber-line:var(--theme-longtail-62e4037bc5);
        position: relative;
        width: min(920px, calc(100vw - 40px));
        height: min(880px, calc(100vh - 40px));
        max-width: calc(100vw - 40px);
        max-height: calc(100vh - 40px);
        background: var(--g-bg);
        color: var(--g-text);
        font-family: 'Geist', ui-sans-serif, system-ui, sans-serif;
        border-radius: 14px;
        box-shadow: 0 20px 60px var(--theme-longtail-e165aba810);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        opacity: 0;
        transform: scale(0.96);
        transition: opacity 200ms cubic-bezier(.2,.7,.3,1),
                    transform 200ms cubic-bezier(.2,.7,.3,1);
      }
      .glossary-overlay.is-open .glossary-modal { opacity: 1; transform: scale(1); }
      .glossary-modal *,
      .glossary-modal *::before,
      .glossary-modal *::after { box-sizing: border-box; }
      .glossary-modal .material-symbols-rounded {
        font-family: 'Material Symbols Rounded';
        font-weight: normal;
        font-style: normal;
        line-height: 1;
        letter-spacing: normal;
        text-transform: none;
        display: inline-block;
        white-space: nowrap;
        direction: ltr;
        -webkit-font-feature-settings: 'liga';
        -webkit-font-smoothing: antialiased;
      }

      /* ── Header ─────────────────────────────────────────────── */
      .glossary-modal .gx-header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px 14px;
        background: var(--g-bg-raised);
        border-bottom: 1px solid var(--g-border);
        flex-shrink: 0;
      }
      .glossary-modal .gx-iconbtn {
        -webkit-app-region: no-drag;
        background: transparent;
        border: 1px solid transparent;
        border-radius: 8px;
        width: 30px;
        height: 30px;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        color: var(--g-text-muted);
        flex-shrink: 0;
        transition: background 120ms cubic-bezier(.4,0,.2,1),
                    color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-iconbtn:hover:not(:disabled) {
        background: var(--g-surface-lo);
        color: var(--g-text-hi);
      }
      .glossary-modal .gx-iconbtn:disabled {
        opacity: 0.35;
        cursor: default;
      }
      .glossary-modal .gx-iconbtn .material-symbols-rounded { font-size: 19px; }
      .glossary-modal .gx-search-wrap {
        flex: 1;
        position: relative;
        display: flex;
        align-items: center;
      }
      .glossary-modal .gx-search-wrap .gx-search-icon {
        position: absolute;
        left: 10px;
        font-size: 17px;
        color: var(--g-text-dim);
        pointer-events: none;
      }
      .glossary-modal .gx-search {
        width: 100%;
        font-family: 'Geist', ui-sans-serif, system-ui, sans-serif;
        font-size: 13px;
        color: var(--g-text-hi);
        background: var(--g-surface);
        border: 1px solid var(--g-border);
        border-radius: 9px;
        padding: 8px 12px 8px 32px;
        outline: none;
        transition: border-color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-search::placeholder {
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 11.5px;
        color: var(--g-text-dim);
      }
      .glossary-modal .gx-search:focus { border-color: var(--g-amber-line); }
      .glossary-modal .gx-segmented {
        display: flex;
        background: var(--g-surface-lo);
        border: 1px solid var(--g-border);
        border-radius: 9px;
        padding: 2px;
        gap: 2px;
        flex-shrink: 0;
      }
      .glossary-modal .gx-seg {
        background: transparent;
        border: none;
        border-radius: 7px;
        padding: 5px 10px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        color: var(--g-text-muted);
        cursor: pointer;
        transition: background 120ms cubic-bezier(.4,0,.2,1),
                    color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-seg.is-active {
        background: var(--g-surface);
        color: var(--g-text-hi);
        box-shadow: 0 1px 2px var(--theme-longtail-72d82c9ba7);
      }

      /* ── Filter bar ─────────────────────────────────────────── */
      .glossary-modal .gx-filterbar {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 10px 14px;
        background: var(--g-bg);
        border-bottom: 1px solid var(--g-border);
        flex-shrink: 0;
      }
      .glossary-modal .gx-index-toggle {
        margin-right: 4px;
      }
      .glossary-modal .gx-index-toggle .gx-seg {
        padding: 5px 11px;
      }
      .glossary-modal .gx-pill {
        background: transparent;
        border: none;
        border-radius: 999px;
        padding: 5px 11px;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 500;
        color: var(--g-text-muted);
        cursor: pointer;
        display: flex;
        align-items: center;
        gap: 5px;
        transition: background 120ms cubic-bezier(.4,0,.2,1),
                    color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-pill:hover { background: var(--g-amber-soft); }
      .glossary-modal .gx-pill.is-active {
        background: var(--g-amber-dim);
        color: var(--g-amber);
        font-weight: 600;
      }
      .glossary-modal .gx-pill .gx-pill-count {
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 10.5px;
        opacity: 0.85;
      }
      .glossary-modal .gx-suggest {
        margin-left: auto;
        background: var(--g-amber-dim);
        border: 1px solid var(--g-amber-line);
        border-radius: 999px;
        padding: 5px 12px;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 600;
        color: var(--g-amber);
        cursor: pointer;
        display: flex;
        align-items: center;
        gap: 5px;
        transition: background 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-suggest:hover { background: var(--theme-longtail-c62a7b4059); }
      .glossary-modal .gx-suggest .material-symbols-rounded { font-size: 15px; }

      /* ── Body ───────────────────────────────────────────────── */
      .glossary-modal .gx-body {
        flex: 1;
        position: relative;
        overflow: hidden;
        background: var(--g-bg);
      }
      .glossary-modal .gx-scroll {
        position: absolute;
        inset: 0;
        overflow-y: auto;
        overflow-x: hidden;
      }
      /* When the alphabet rail is present, inset the scroll area
         (and therefore its scrollbar) so the rail gets its own
         clear gutter and never overlaps cards or the scrollbar. */
      .glossary-modal .gx-body:has(.gx-rail) .gx-scroll { right: 30px; }
      .glossary-modal .gx-scroll::-webkit-scrollbar { width: 9px; }
      .glossary-modal .gx-scroll::-webkit-scrollbar-track { background: transparent; }
      .glossary-modal .gx-scroll::-webkit-scrollbar-thumb {
        background: var(--g-border-hi);
        border-radius: 5px;
        border: 2px solid var(--g-bg);
      }
      .glossary-modal .gx-fade { animation: gx-fade-in 180ms cubic-bezier(.2,.7,.3,1); }
      @keyframes gx-fade-in {
        from { opacity: 0; }
        to   { opacity: 1; }
      }

      /* ── Index: term grid ───────────────────────────────────── */
      .glossary-modal .gx-grid { padding: 16px 18px 14px 18px; }
      .glossary-modal .gx-grid.is-search { padding: 16px 18px 14px 18px; }
      .glossary-modal .gx-cat-header {
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 18px 0 8px;
      }
      .glossary-modal .gx-cat-header:first-child { margin-top: 2px; }
      .glossary-modal .gx-cat-icon {
        width: 24px;
        height: 24px;
        border-radius: 6px;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .glossary-modal .gx-cat-icon .material-symbols-rounded { font-size: 15px; }
      .glossary-modal .gx-cat-label {
        font-family: 'Geist', ui-sans-serif, system-ui, sans-serif;
        font-size: 10px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.9px;
        color: var(--g-text-muted);
        white-space: nowrap;
      }
      .glossary-modal .gx-cat-count {
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 10px;
        font-weight: 600;
        background: var(--g-amber-dim);
        color: var(--g-amber);
        padding: 1px 7px;
        border-radius: 999px;
        flex-shrink: 0;
      }
      .glossary-modal .gx-cat-rule {
        flex: 1;
        height: 1px;
        background: var(--g-border);
      }
      .glossary-modal .gx-cat-terms {
        display: grid;
        /* minmax(0,1fr) — not 1fr — so the long single-line teaser
           text (white-space:nowrap) cannot inflate a column's
           intrinsic minimum and blow the 2-up grid into 1 column. */
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        gap: 8px;
      }
      .glossary-modal .gx-card {
        position: relative;
        background: var(--g-surface);
        border: 1px solid var(--g-border);
        border-radius: 9px;
        padding: 10px 14px 10px 16px;
        cursor: pointer;
        text-align: left;
        font-family: inherit;
        display: block;
        width: 100%;
        min-width: 0;
        -webkit-appearance: none;
        appearance: none;
        margin: 0;
        transition: background 120ms cubic-bezier(.4,0,.2,1),
                    border-color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-card::before {
        content: '';
        position: absolute;
        left: 6px;
        top: 8px;
        bottom: 8px;
        width: 3px;
        border-radius: 2px;
        background: var(--gx-cat-color, var(--g-amber));
      }
      .glossary-modal .gx-card:hover {
        background: var(--g-surface-hi);
        border-color: var(--g-border-hi);
      }
      .glossary-modal .gx-card-top {
        display: flex;
        align-items: center;
        gap: 5px;
      }
      .glossary-modal .gx-card-name {
        font-size: 13px;
        font-weight: 600;
        color: var(--g-text-hi);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .glossary-modal .gx-card-pin {
        font-size: 13px;
        color: var(--g-amber);
        flex-shrink: 0;
      }
      .glossary-modal .gx-card-deeper {
        margin-left: auto;
        font-size: 11px;
        color: var(--g-text-dim);
        flex-shrink: 0;
        cursor: pointer;
        border: none;
        background: transparent;
        padding: 2px;
        border-radius: 5px;
        display: flex;
        align-items: center;
      }
      .glossary-modal .gx-card-deeper:hover { color: var(--g-amber); background: var(--g-amber-soft); }
      .glossary-modal .gx-card-deeper .material-symbols-rounded { font-size: 13px; }
      .glossary-modal .gx-card-def {
        display: block;
        font-size: 11.5px;
        line-height: 1.45;
        color: var(--g-text-muted);
        margin-top: 3px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .glossary-modal .gx-grid-alpha .gx-cat-terms {
        padding-bottom: 4px;
      }
      .glossary-modal .gx-alpha-header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 18px 8px 18px;
        margin-top: 6px;
      }
      .glossary-modal .gx-alpha-letter {
        min-width: 18px;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.08em;
        color: var(--g-amber);
      }
      .glossary-modal .gx-alpha-header .gx-cat-count {
        margin-left: 0;
      }

      /* ── Alphabet rail ──────────────────────────────────────── */
      .glossary-modal .gx-rail {
        position: absolute;
        top: 0;
        right: 0;
        bottom: 0;
        width: 30px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: space-evenly;
        gap: 1px;
        padding: 14px 0;
        z-index: 4;
      }
      .glossary-modal .gx-rail-letter {
        font-family: 'Geist', ui-sans-serif, system-ui, sans-serif;
        font-size: 11px;
        font-weight: 600;
        color: var(--g-text-dim);
        background: transparent;
        border: none;
        border-radius: 5px;
        width: 22px;
        height: 18px;
        line-height: 18px;
        text-align: center;
        cursor: pointer;
        padding: 0;
        flex-shrink: 0;
        -webkit-appearance: none;
        appearance: none;
        transition: background 120ms cubic-bezier(.4,0,.2,1),
                    color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-rail-letter:hover { color: var(--g-amber); }
      .glossary-modal .gx-rail-letter.is-active {
        background: var(--g-amber-dim);
        color: var(--g-amber);
        font-weight: 700;
      }

      /* ── Empty state ────────────────────────────────────────── */
      .glossary-modal .gx-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        text-align: center;
        padding: 80px 40px;
        color: var(--g-text-dim);
        font-size: 13px;
        line-height: 1.5;
        gap: 8px;
      }
      .glossary-modal .gx-empty .material-symbols-rounded {
        font-size: 36px;
        color: var(--g-border-hi);
      }

      /* ── Footer hint ────────────────────────────────────────── */
      .glossary-modal .gx-footer {
        display: flex;
        align-items: center;
        gap: 14px;
        padding: 9px 16px;
        background: var(--g-bg-raised);
        border-top: 1px solid var(--g-border);
        flex-shrink: 0;
        font-size: 11px;
        color: var(--g-text-muted);
      }
      .glossary-modal .gx-hint { display: flex; align-items: center; gap: 5px; }
      .glossary-modal .gx-kbd {
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 10px;
        font-weight: 500;
        color: var(--g-text);
        background: var(--g-surface);
        border: 1px solid var(--g-border);
        border-radius: 5px;
        padding: 1px 6px;
        min-width: 16px;
        text-align: center;
      }
      .glossary-modal .gx-footer-meta {
        margin-left: auto;
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 10.5px;
        color: var(--g-text-dim);
      }

      /* ── Detail view ────────────────────────────────────────── */
      .glossary-modal .gx-detail-hero {
        padding: 22px 28px;
        border-bottom: 1px solid var(--g-border);
      }
      .glossary-modal .gx-hero-top {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 14px;
      }
      .glossary-modal .gx-hero-icon {
        width: 44px;
        height: 44px;
        border-radius: 10px;
        background: var(--g-surface);
        border: 1px solid var(--g-border);
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .glossary-modal .gx-hero-icon .material-symbols-rounded { font-size: 22px; }
      .glossary-modal .gx-hero-meta {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 1;
        flex-wrap: wrap;
      }
      .glossary-modal .gx-cat-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 10.5px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
      }
      .glossary-modal .gx-cat-chip .gx-chip-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
      }
      .glossary-modal .gx-hero-pos {
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 11px;
        color: var(--g-text-muted);
      }
      .glossary-modal .gx-hero-actions {
        margin-left: auto;
        display: flex;
        gap: 4px;
      }
      .glossary-modal .gx-hero h1 {
        font-size: 28px;
        font-weight: 700;
        letter-spacing: -0.4px;
        color: var(--g-text-hi);
        margin: 0 0 6px;
        line-height: 1.2;
      }
      .glossary-modal .gx-hero-lead {
        font-size: 14.5px;
        font-weight: 400;
        line-height: 1.5;
        color: var(--g-text-muted);
        margin: 0;
      }
      .glossary-modal .gx-detail-body { padding: 20px 28px 32px; }
      .glossary-modal .gx-section { margin-bottom: 22px; }
      .glossary-modal .gx-section:last-child { margin-bottom: 0; }
      .glossary-modal .gx-section-label {
        font-size: 10px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 1.1px;
        color: var(--g-text-muted);
        margin: 0 0 8px;
      }
      .glossary-modal .gx-section p {
        font-size: 13.5px;
        line-height: 1.6;
        color: var(--g-text);
        margin: 0;
      }
      .glossary-modal .gx-ops-list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .glossary-modal .gx-ops-list li {
        position: relative;
        padding-left: 16px;
        font-size: 13.5px;
        line-height: 1.55;
        color: var(--g-text);
      }
      .glossary-modal .gx-ops-list li::before {
        content: '';
        position: absolute;
        left: 2px;
        top: 9px;
        width: 4px;
        height: 4px;
        border-radius: 999px;
        background: var(--g-amber);
      }
      .glossary-modal .gx-difficulty {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 10px;
        font-weight: 600;
        padding: 3px 9px;
        border-radius: 999px;
        text-transform: capitalize;
      }
      .glossary-modal .gx-related-chips { display: flex; flex-wrap: wrap; gap: 7px; }
      .glossary-modal .gx-related-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        background: var(--g-surface);
        border: 1px solid var(--g-border);
        border-radius: 999px;
        padding: 4px 11px;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 600;
        color: var(--g-text-hi);
        cursor: pointer;
        transition: background 120ms cubic-bezier(.4,0,.2,1),
                    border-color 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-related-chip:hover {
        background: var(--g-surface-hi);
        border-color: var(--g-border-hi);
      }
      .glossary-modal .gx-related-chip .gx-chip-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
      }
      .glossary-modal .gx-related-chip .gx-chip-arrow {
        color: var(--g-text-dim);
        font-size: 11px;
        font-weight: 500;
      }
      .glossary-modal .gx-related-chip:hover .gx-chip-arrow { color: var(--g-amber); }
      .glossary-modal .gx-related-chip.is-missing {
        cursor: default;
        color: var(--g-text-dim);
      }
      .glossary-modal .gx-related-chip.is-missing:hover {
        background: var(--g-surface);
        border-color: var(--g-border);
      }
      .glossary-modal .gx-deeper-card {
        background: var(--g-surface);
        border: 1px solid var(--g-border);
        border-radius: 9px;
        padding: 12px 14px;
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 8px;
      }
      .glossary-modal .gx-deeper-card:last-child { margin-bottom: 0; }
      .glossary-modal .gx-deeper-card .material-symbols-rounded {
        font-size: 17px;
        color: var(--g-text-dim);
        flex-shrink: 0;
      }
      .glossary-modal .gx-deeper-label {
        flex: 1;
        font-family: 'Geist Mono', ui-monospace, monospace;
        font-size: 11px;
        color: var(--g-text-dim);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .glossary-modal .gx-deeper-open {
        background: var(--g-amber);
        border: 1px solid var(--g-amber);
        border-radius: 8px;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        color: var(--parchment-surface);
        cursor: pointer;
        flex-shrink: 0;
        padding: 6px 12px;
        -webkit-appearance: none;
        appearance: none;
        transition: background 120ms cubic-bezier(.4,0,.2,1);
      }
      .glossary-modal .gx-deeper-open:hover { background: var(--g-amber-hi); border-color: var(--g-amber-hi); }

      /* ── Toast ──────────────────────────────────────────────── */
      .glossary-modal .gx-toast {
        position: absolute;
        left: 50%;
        bottom: 60px;
        transform: translateX(-50%) translateY(8px);
        background: var(--g-amber);
        color: var(--parchment-surface);
        font-size: 12px;
        font-weight: 600;
        padding: 8px 16px;
        border-radius: 999px;
        box-shadow: 0 6px 16px var(--theme-longtail-8caa321a1b);
        opacity: 0;
        pointer-events: none;
        transition: opacity 160ms cubic-bezier(.2,.7,.3,1),
                    transform 160ms cubic-bezier(.2,.7,.3,1);
        z-index: 20;
      }
      .glossary-modal .gx-toast.is-shown {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }

      /* ════ Learning Atlas — full-screen mode (Glossary Atlas 2a) ════ */
      #atlas-mode-panel {
        --g-bg:var(--parchment-background); --g-bg-raised:var(--parchment-background-raised); --g-surface:var(--parchment-surface);
        --g-surface-hi:var(--parchment-surface-high); --g-surface-lo:var(--parchment-surface-low); --g-border:var(--parchment-border);
        --g-border-hi:var(--parchment-border-strong); --g-text-hi:var(--parchment-text-high); --g-text:var(--parchment-text);
        --g-text-muted:var(--parchment-text-muted); --g-text-dim:var(--parchment-text-dim); --g-amber:var(--parchment-amber);
        --g-amber-hi:var(--parchment-amber-high); --g-amber-dim:var(--theme-longtail-93bf826269);
        --g-amber-soft:var(--theme-longtail-0f8c8d39ec); --g-amber-line:var(--theme-longtail-62e4037bc5);
        display:none;
        margin-left:var(--canvas-margin-left); margin-right:var(--canvas-margin-right);
        flex:1; flex-direction:column; overflow:hidden;
        background:var(--g-bg); position:relative;
        font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
      }
      #atlas-mode-panel.active { display:flex; }
      #atlas-mode-panel::before {
        content:''; position:absolute; top:0; left:0; right:0;
        height:2px; background:var(--parchment-amber); z-index:1;
      }
      #atlas-mode-panel *, #atlas-mode-panel *::before, #atlas-mode-panel *::after { box-sizing:border-box; }
      #atlas-mode-panel .material-symbols-rounded {
        font-family:'Material Symbols Rounded'; font-weight:normal; font-style:normal;
        line-height:1; letter-spacing:normal; text-transform:none;
        display:inline-block; white-space:nowrap; -webkit-font-feature-settings:'liga';
      }
      .atlas-mode-shell { flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
      .gx-atlas { flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; background:var(--g-bg); }

      .gx-atlas-header {
        display:flex; align-items:center; gap:12px; flex-shrink:0;
        height:48px; padding:0 14px; background:var(--g-bg-raised);
        border-bottom:1px solid var(--g-border);
      }
      .gx-atlas-back, .gx-atlas-listbtn, .gx-atlas-guidebtn {
        -webkit-appearance:none; appearance:none; cursor:pointer;
        font-family:inherit; display:inline-flex; align-items:center; gap:6px;
      }
      .gx-atlas-back {
        width:30px; height:30px; justify-content:center; flex-shrink:0;
        border:1px solid transparent; border-radius:8px; background:transparent;
        color:var(--g-text-muted);
      }
      .gx-atlas-back:hover { background:var(--g-surface-lo); color:var(--g-text-hi); }
      .gx-atlas-back .material-symbols-rounded { font-size:19px; }
      .gx-atlas-title {
        font-size:14px; font-weight:600; text-transform:uppercase;
        letter-spacing:0.9px; color:var(--g-text-muted); white-space:nowrap;
      }
      .gx-atlas-search {
        flex:1; max-width:420px; display:flex; align-items:center; gap:7px;
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:9px; padding:0 11px; height:32px;
      }
      .gx-atlas-search .material-symbols-rounded { font-size:17px; color:var(--g-text-dim); }
      .gx-atlas-search input {
        flex:1; width:100%; height:100%; min-width:0; margin:0; padding:0;
        border:none; outline:none; background:transparent; box-shadow:none;
        appearance:none; -webkit-appearance:none;
        font:inherit; line-height:1; color:var(--g-text-hi);
      }
      .gx-atlas-search input::placeholder { color:var(--g-text-dim); opacity:1; }
      .gx-atlas-listbtn {
        margin-left:auto; flex-shrink:0; height:30px; padding:0 12px;
        border:1px solid var(--g-border); border-radius:8px;
        background:var(--g-surface); color:var(--g-text);
        font-size:12px; font-weight:600;
      }
      .gx-atlas-listbtn:hover { background:var(--g-surface-hi); border-color:var(--g-border-hi); }
      .gx-atlas-listbtn .material-symbols-rounded { font-size:16px; }
      .gx-atlas-guidebtn {
        flex-shrink:0; height:30px; padding:0 10px;
        border:1px solid var(--theme-longtail-fb2d10723e); border-radius:8px;
        background:var(--theme-longtail-eb89589be5); color:var(--g-amber-hi);
        font-size:12px; font-weight:600;
      }
      .gx-atlas-guidebtn:hover {
        background:var(--theme-longtail-9fcb6093d1);
        border-color:var(--theme-longtail-5e5cc12dfe);
      }
      .gx-atlas-guidebtn .material-symbols-rounded { font-size:16px; }

      /* ──── Learning Paths sidebar (Atlas) ──── */
      .gx-lps {
        width:300px; flex:none;
        background:var(--g-bg-raised);
        border-right:1px solid var(--g-border);
        display:flex; flex-direction:column; overflow:hidden;
        transition:width 180ms cubic-bezier(.2,.7,.3,1);
      }
      .gx-lps[data-collapsed="true"] { width:56px; }
      .gx-lps[data-collapsed="false"] .gx-lps-rail-wrap { display:none; }
      .gx-lps[data-collapsed="true"]  .gx-lps-expanded  { display:none; }

      .gx-lps-expanded {
        flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden;
      }
      .gx-lps-header {
        display:flex; align-items:center; gap:7px; flex-shrink:0;
        padding:12px 14px 10px; border-bottom:1px solid var(--g-border);
      }
      .gx-lps-hicon { font-size:14px; color:var(--g-amber); }
      .gx-lps-htitle { font-size:13px; font-weight:600; color:var(--g-text-hi); }
      .gx-lps-hcount {
        font-family:'Geist Mono',ui-monospace,monospace;
        font-size:10px; font-weight:600;
        color:var(--g-amber-hi); background:var(--g-amber-dim);
        padding:1px 6px; border-radius:3px;
      }
      .gx-lps-bookmarks, .gx-lps-collapse-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer;
        width:26px; height:26px; border-radius:5px;
        display:grid; place-items:center;
        background:transparent; border:none; color:var(--g-text-muted);
      }
      .gx-lps-bookmarks { margin-left:auto; }
      .gx-lps-bookmarks:hover, .gx-lps-collapse-btn:hover {
        background:var(--g-surface-lo); color:var(--g-text-hi);
      }
      .gx-lps-bookmarks .material-symbols-rounded,
      .gx-lps-collapse-btn .material-symbols-rounded { font-size:14px; }
      .gx-lps-search-row {
        display:flex; align-items:center; gap:7px; flex-shrink:0;
        margin:10px 14px 0; padding:5px 10px;
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:7px;
      }
      .gx-lps-search-row .material-symbols-rounded {
        font-size:13px; color:var(--g-text-muted);
      }
      .gx-lps-search-row input {
        flex:1; min-width:0; border:none; outline:none; background:transparent;
        font-family:inherit; font-size:11.5px; color:var(--g-text-hi);
      }
      .gx-lps-search-row input::placeholder { color:var(--g-text-dim); }

      .gx-lps-list { flex:1; min-height:0; overflow-y:auto; padding:8px 8px 24px; }

      .gx-lps-group { margin-bottom:10px; }
      .gx-lps-group-hdr {
        display:flex; align-items:center; gap:5px; padding:6px 8px;
        width:100%; cursor:pointer; background:transparent; border:none;
        font-family:inherit;
      }
      .gx-lps-group-hdr--inprog { cursor:default; }
      .gx-lps-chevron { font-size:14px; color:var(--g-text-muted); flex-shrink:0; }
      .gx-lps-inprog-ico { font-size:12px; color:var(--g-amber); flex-shrink:0; }
      .gx-lps-group-label {
        font-size:10.5px; font-weight:700; letter-spacing:0.1em;
        text-transform:uppercase; color:var(--g-text);
      }
      .gx-lps-group-count {
        font-family:'Geist Mono',ui-monospace,monospace;
        font-size:9.5px; font-weight:600; color:var(--g-text-dim); margin-left:2px;
      }
      .gx-lps-group-items { display:flex; flex-direction:column; gap:3px; padding-top:2px; }
      .gx-lps-group[data-open="false"] .gx-lps-group-items { display:none; }

      /* Each card carries its path colour (--path): a coloured left edge, a
         tinted icon tile and a coloured progress bar, so the list reads as
         distinct paths instead of one grey stack. */
      .gx-lps-card {
        width:100%; border-radius:8px; border:1px solid var(--g-border);
        border-left:3px solid var(--path, var(--g-border));
        background:var(--g-surface); padding:9px 10px 9px 9px;
        display:flex; gap:10px; align-items:flex-start;
        cursor:pointer; text-align:left; font-family:inherit;
        transition:background 120ms, border-color 120ms, box-shadow 120ms, transform 120ms;
      }
      .gx-lps-card:hover {
        background:color-mix(in srgb, var(--path, var(--g-amber)) 7%, var(--g-surface-hi));
        border-color:color-mix(in srgb, var(--path, var(--g-amber)) 45%, var(--g-border));
        transform:translateX(1px);
      }
      .gx-lps-card--active {
        background:var(--g-amber-dim);
        border-color:var(--g-amber-line);
        box-shadow:0 2px 6px var(--theme-longtail-93bf826269);
      }
      .gx-lps-card--unavail { opacity:0.5; cursor:default; filter:grayscale(0.6); }
      .gx-lps-card--unavail:hover { background:var(--g-surface); }
      .gx-lps-icon-tile {
        width:28px; height:28px; border-radius:8px; flex-shrink:0;
        display:grid; place-items:center; margin-top:1px;
      }
      .gx-lps-card-body { flex:1; min-width:0; display:flex; flex-direction:column; }
      .gx-lps-card-title { display:flex; align-items:center; gap:5px; margin-bottom:3px; }
      .gx-lps-card-titletext {
        font-size:12.5px; font-weight:600; letter-spacing:-0.1px; color:var(--g-text-hi);
        overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0;
      }
      .gx-lps-chip-start {
        flex-shrink:0; background:var(--g-amber); color:var(--parchment-surface);
        font-size:8px; font-weight:700; letter-spacing:0.4px;
        padding:0 4px; border-radius:2px; white-space:nowrap;
      }
      .gx-lps-card-meta { display:flex; align-items:center; gap:7px; font-size:10.5px; }
      .gx-lps-diff { display:inline-block; flex-shrink:0; }
      .gx-lps-card-count {
        font-family:'Geist Mono',ui-monospace,monospace;
        font-size:10.5px; color:var(--g-text-muted);
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
      }
      .gx-lps-chip-prog {
        margin-left:auto; flex-shrink:0;
        font-family:'Geist Mono',ui-monospace,monospace;
        font-size:9.5px; font-weight:600;
        color:var(--g-amber-hi); background:var(--g-amber-dim);
        padding:1px 5px; border-radius:3px;
      }
      .gx-lps-prog-bar {
        height:3px; background:var(--g-surface-lo);
        border-radius:999px; margin-top:6px; overflow:hidden;
      }
      .gx-lps-prog-fill { height:100%; background:var(--path, var(--g-amber)); border-radius:999px; }

      /* collapsed rail */
      .gx-lps-rail-wrap {
        width:56px; flex:none; display:flex; flex-direction:column;
        align-items:center; overflow:hidden;
      }
      .gx-lps-expand-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer;
        width:34px; height:34px; border-radius:8px; margin:10px 0; flex-shrink:0;
        background:var(--g-surface); border:1px solid var(--g-border);
        color:var(--g-amber); display:grid; place-items:center;
      }
      .gx-lps-expand-btn .material-symbols-rounded { font-size:16px; }
      .gx-lps-rail {
        flex:1; min-height:0; width:100%; overflow-y:auto;
        display:flex; flex-direction:column; align-items:center;
        padding:6px 0 24px; gap:2px;
      }
      .gx-lps-rail-icon {
        width:36px; height:36px; border-radius:9px; flex-shrink:0;
        border:1.5px solid transparent;
        display:grid; place-items:center;
        background:transparent; cursor:pointer; position:relative;
        transition:background 120ms, border-color 120ms;
      }
      .gx-lps-rail-icon:hover { background:var(--g-surface-lo); }
      .gx-lps-rail-icon--active {
        background:color-mix(in srgb, var(--path-color) 25%, transparent);
        border-color:var(--path-color);
      }
      .gx-lps-rail-divider {
        width:18px; height:1px; background:var(--g-border);
        margin:6px 0; flex-shrink:0;
      }
      .gx-lps-badge-star {
        position:absolute; top:-2px; right:-2px;
        width:11px; height:11px; border-radius:999px;
        background:var(--g-amber); color:var(--parchment-surface);
        font-size:7px; font-weight:700;
        display:grid; place-items:center;
        border:1.5px solid var(--g-bg-raised);
      }
      .gx-lps-badge-prog {
        position:absolute; bottom:-1px; right:-1px;
        width:12px; height:12px; border-radius:999px;
        background:var(--g-amber); border:2px solid var(--g-bg-raised);
      }
      /* rail tooltip — appended to document.body, outside the token scope */
      .gx-lps-tooltip {
        position:fixed; z-index:9999; background:var(--parchment-text-high); color:var(--parchment-surface);
        border-radius:7px; padding:6px 10px; pointer-events:none;
        box-shadow:0 8px 20px var(--theme-longtail-3065b3ea49); max-width:220px;
        font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
      }
      .gx-lps-tooltip-title { font-size:11.5px; font-weight:600; }
      .gx-lps-tooltip-meta {
        font-size:10px; font-family:'Geist Mono',ui-monospace,monospace;
        opacity:0.7; margin-top:2px;
      }

      .gx-atlas-body { flex:1; min-height:0; display:flex; }
      .gx-atlas-mapwrap { flex:1; min-width:0; position:relative; overflow:hidden; background:var(--g-bg); }
      .gx-atlas-svg { width:100%; height:100%; display:block; cursor:grab; }
      .gx-atlas-svg:active { cursor:grabbing; }

      .gx-atlas-edge { stroke:var(--theme-longtail-88830808f8); stroke-width:1; }
      .gx-atlas-sel-edge { stroke:var(--parchment-amber); stroke-width:1.5; opacity:0.7; }
      .gx-atlas-cluster { stroke-dasharray:4 4; stroke-width:1.5; cursor:pointer; }
      .gx-atlas-cluster-label {
        font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
        font-size:9px; font-weight:700; letter-spacing:0.4px; cursor:pointer;
      }
      /* Category focus (atlasFocusCluster): one category's lines in its colour,
         everything it doesn't connect to faded back. */
      .gx-atlas-edge, .gx-atlas-svg [data-cluster] { transition:opacity 160ms ease; }
      .gx-atlas-svg[data-focus] .gx-atlas-edge { opacity:0.04; }
      .gx-atlas-svg[data-focus] .gx-atlas-edge.is-focus { opacity:0.7; stroke-width:1.3; }
      .gx-atlas-svg[data-focus] [data-cluster]:not(.is-focus-self):not(.is-focus-linked) { opacity:0.28; }
      .gx-atlas-svg[data-focus] .gx-atlas-cluster.is-focus-self { stroke-width:2.5; stroke-dasharray:none; }
      .gx-atlas-node { cursor:pointer; stroke-width:1.5; transition:r 120ms ease; }
      .gx-atlas-node.is-faded { opacity:0.1; }
      .gx-atlas-sel-halo { opacity:0.35; pointer-events:none; }
      .gx-atlas-label {
        font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
        fill:var(--parchment-text-muted); pointer-events:none;
      }
      .gx-atlas-label.is-sel { fill:var(--parchment-text-high); font-weight:600; }
      .gx-atlas-tip {
        position:fixed; z-index:10085; pointer-events:none;
        max-width:248px;
        background:var(--parchment-surface-high); color:var(--parchment-text-high);
        border:1px solid var(--parchment-border); border-radius:10px;
        padding:8px 11px 9px;
        box-shadow:0 10px 28px -8px var(--theme-longtail-83ca9ae3e0), 0 2px 6px var(--theme-longtail-72d82c9ba7);
        font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
        opacity:0; transform:translateY(3px); display:none;
        transition:opacity 110ms ease, transform 110ms ease;
      }
      .gx-atlas-tip.is-shown { opacity:1; transform:translateY(0); }
      .gx-atlas-tip-term {
        font-size:12.5px; font-weight:700; letter-spacing:-0.01em; color:var(--parchment-text-high);
      }
      .gx-atlas-tip-cat {
        font-size:9px; font-weight:700; letter-spacing:0.07em;
        text-transform:uppercase; margin-top:2px;
      }
      .gx-atlas-tip-def {
        font-size:11px; line-height:1.42; color:var(--parchment-text); margin-top:5px;
      }
      .gx-atlas-node.gx-atlas-pulse { animation:gx-atlas-pulse 150ms ease-in-out 2; }
      @keyframes gx-atlas-pulse { 0%,100% { r:11px; } 50% { r:17px; } }

      .gx-atlas-zoom {
        position:absolute; left:14px; bottom:14px; display:flex; flex-direction:column;
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:9px; overflow:hidden; box-shadow:0 2px 8px var(--theme-longtail-6b7c36ed82);
      }
      .gx-atlas-zoom button {
        -webkit-appearance:none; appearance:none; cursor:pointer;
        width:32px; height:32px; border:none; background:transparent;
        display:flex; align-items:center; justify-content:center; color:var(--g-text-muted);
      }
      .gx-atlas-zoom button:hover { background:var(--g-surface-lo); color:var(--g-text-hi); }
      .gx-atlas-zoom button + button { border-top:1px solid var(--g-border); }
      .gx-atlas-zoom .material-symbols-rounded { font-size:18px; }
      .gx-atlas-rndpill {
        position:absolute; right:14px; top:14px; display:flex; align-items:center; gap:5px;
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:999px; padding:5px 11px; font-size:11px; font-weight:600;
        color:var(--g-text-muted); box-shadow:0 2px 8px var(--theme-longtail-72d82c9ba7);
        pointer-events:none;
      }
      .gx-atlas-rndpill .material-symbols-rounded { font-size:14px; }

      .gx-atlas-side {
        width:320px; flex-shrink:0; border-left:1px solid var(--g-border);
        background:var(--g-surface-hi); overflow-y:auto; padding:20px;
      }
      .gx-atlas-side-empty {
        height:100%; display:flex; flex-direction:column; align-items:center;
        justify-content:center; gap:8px; color:var(--g-text-dim); font-size:13px;
        text-align:center;
      }
      .gx-atlas-side-empty .material-symbols-rounded { font-size:34px; color:var(--g-border-hi); }
      .gx-atlas-side-top { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
      .gx-atlas-chip {
        display:inline-flex; align-items:center; gap:5px;
        font-size:10.5px; font-weight:600; padding:3px 9px; border-radius:999px;
      }
      .gx-atlas-chip .gx-atlas-dot { width:6px; height:6px; border-radius:999px; }
      .gx-atlas-diff {
        display:inline-flex; align-items:center; gap:5px;
        font-size:10px; font-weight:600; padding:3px 9px; border-radius:999px;
        text-transform:capitalize;
      }
      .gx-atlas-diff-bars { display:inline-flex; align-items:flex-end; gap:1.5px; }
      .gx-atlas-diff-bar { width:3px; border-radius:1px; background:currentColor; opacity:0.28; }
      .gx-atlas-diff-bar.on { opacity:1; }
      .gx-atlas-diff-bar.b1 { height:5px; }
      .gx-atlas-diff-bar.b2 { height:8px; }
      .gx-atlas-diff-bar.b3 { height:11px; }
      .gx-atlas-side-bk {
        -webkit-appearance:none; appearance:none; cursor:pointer; margin-left:auto;
        width:28px; height:28px; border:1px solid var(--g-border); border-radius:7px;
        background:var(--g-surface); color:var(--g-text-muted);
        display:flex; align-items:center; justify-content:center; flex-shrink:0;
      }
      .gx-atlas-side-bk:hover { color:var(--g-amber); }
      .gx-atlas-side-bk .material-symbols-rounded { font-size:16px; }
      .gx-atlas-side h2 {
        margin:0 0 6px; font-size:19px; font-weight:700; letter-spacing:-0.2px;
        color:var(--g-text-hi);
      }
      .gx-atlas-side-teaser { margin:0; font-size:12.5px; line-height:1.5; color:var(--g-text-muted); }
      .gx-atlas-divider { height:1px; background:var(--g-border); margin:14px 0; }
      .gx-atlas-side-label {
        font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:1px;
        color:var(--g-text-muted); margin:0 0 7px;
      }
      .gx-atlas-side-body { font-size:13px; line-height:1.55; color:var(--g-text); margin:0; }
      .gx-atlas-conn { display:flex; flex-direction:column; gap:2px; }
      .gx-atlas-conn-row {
        -webkit-appearance:none; appearance:none; font-family:inherit; cursor:pointer;
        display:flex; align-items:center; gap:8px; width:100%; text-align:left;
        background:transparent; border:none; border-radius:7px; padding:6px 8px;
        font-size:12.5px; color:var(--g-text-hi);
      }
      .gx-atlas-conn-row:hover { background:var(--g-surface); }
      .gx-atlas-conn-row.is-missing { cursor:default; color:var(--g-text-dim); }
      .gx-atlas-conn-row.is-missing:hover { background:transparent; }
      .gx-atlas-conn-dot { width:7px; height:7px; border-radius:999px; flex-shrink:0; }
      .gx-atlas-conn-row .gx-atlas-conn-arrow { margin-left:auto; color:var(--g-text-dim); font-size:13px; }
      .gx-atlas-take {
        margin-top:16px; padding:12px; border-radius:10px;
        background:var(--g-amber-dim); border:1px solid var(--g-amber-line);
      }
      .gx-atlas-take-label {
        font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.8px;
        color:var(--g-amber); margin:0 0 8px;
      }
      .gx-atlas-take-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        width:100%; padding:8px; border:none; border-radius:8px;
        background:var(--g-amber); color:var(--parchment-surface); font-size:12.5px; font-weight:600;
      }
      .gx-atlas-take-btn:hover { background:var(--g-amber-hi); }

      /* ── Mode B — Learning Paths ── */
      .gx-atlas-pathhdr {
        background:linear-gradient(180deg, var(--theme-longtail-8c05680ceb), var(--theme-longtail-0ad6650825));
        border-bottom:1px solid var(--g-border);
      }
      .gx-atlas-pathhdr-top {
        display:flex; align-items:center; gap:10px; padding:9px 16px 7px;
      }
      .gx-atlas-pathhdr-ico {
        width:24px; height:24px; flex-shrink:0; border-radius:6px;
        display:flex; align-items:center; justify-content:center;
      }
      .gx-atlas-pathhdr-ico .material-symbols-rounded { font-size:15px; }
      .gx-atlas-pathhdr-meta { display:flex; flex-direction:column; gap:1px; flex:1; min-width:0; }
      .gx-atlas-pathhdr-eyebrow {
        font-size:10px; font-weight:600; letter-spacing:0.6px;
        text-transform:uppercase; color:var(--g-text-muted);
      }
      .gx-atlas-pathhdr-title { font-size:13px; font-weight:600; color:var(--g-text-hi); }
      .gx-atlas-leave-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; flex-shrink:0;
        font-family:inherit; font-size:12px; font-weight:600;
        color:var(--g-text-muted); background:transparent;
        border:1px solid var(--g-border); border-radius:7px; padding:5px 11px;
      }
      .gx-atlas-leave-btn:hover { background:var(--g-surface); color:var(--g-text-hi); }

      .gx-atlas-stepper { display:flex; padding:2px 18px 10px; }
      .gx-atlas-step-cell {
        flex:1; min-width:0; position:relative;
        display:flex; flex-direction:column; align-items:center;
      }
      .gx-atlas-step-conn {
        position:absolute; top:10px; left:-50%; width:100%; height:2px;
        background:var(--g-border-hi); z-index:0;
      }
      .gx-atlas-step-conn.is-done { background:var(--g-amber); }
      .gx-atlas-step-btn {
        position:relative; z-index:1; -webkit-appearance:none; appearance:none;
        width:20px; height:20px; border-radius:999px; cursor:pointer;
        font-family:'Geist Mono',ui-monospace,monospace; font-size:10px; font-weight:700;
        display:flex; align-items:center; justify-content:center; padding:0;
        transition:transform 110ms ease;
      }
      .gx-atlas-step-btn:hover { transform:scale(1.1); }
      .gx-atlas-step-btn.is-done { background:var(--g-amber); color:var(--parchment-surface); border:none; }
      .gx-atlas-step-btn.is-active {
        width:22px; height:22px; background:var(--g-amber); color:var(--parchment-surface); border:none;
        box-shadow:0 0 0 4px var(--theme-longtail-c47863542b);
      }
      .gx-atlas-step-btn.is-upcoming {
        background:var(--g-surface); border:1px solid var(--g-border-hi);
        color:var(--g-text-muted);
      }
      .gx-atlas-step-label {
        font-size:9px; color:var(--g-text-muted); margin-top:4px;
        max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
      }

      /* Mode B map state */
      .gx-atlas-node.gx-path-dim { opacity:0.35; stroke-width:1; }
      .gx-atlas-node.gx-path-on { stroke:var(--parchment-amber); stroke-width:1.5; }
      .gx-atlas-path-edge { stroke:var(--parchment-amber); }
      .gx-atlas-path-num {
        fill:var(--parchment-surface); font-family:'Geist Mono',ui-monospace,monospace;
        font-weight:700; pointer-events:none;
      }

      /* Step panel */
      .gx-atlas-step-hero {
        margin:-20px -20px 16px; padding:20px 20px 14px;
        border-bottom:1px solid var(--g-border);
      }
      .gx-atlas-step-head { display:flex; align-items:baseline; gap:9px; margin:14px 0 6px; }
      .gx-atlas-step-bignum {
        font-size:32px; font-weight:800; line-height:1; color:var(--g-amber);
        font-family:'Geist Mono',ui-monospace,monospace;
      }
      .gx-atlas-step-term {
        font-size:22px; font-weight:700; letter-spacing:-0.3px; color:var(--g-text-hi);
      }
      /* --cat is the step's category colour, set by atlasStepPanelHtml. */
      .gx-atlas-why {
        margin:14px 0 4px; padding:11px 13px;
        background:color-mix(in srgb, var(--cat, var(--g-amber)) 13%, transparent);
        border-left:3px solid var(--cat, var(--g-amber));
        border-radius:0 8px 8px 0;
      }
      .gx-atlas-why-top { display:flex; align-items:center; gap:6px; margin-bottom:5px; }
      .gx-atlas-why-top .material-symbols-rounded { font-size:14px; color:var(--cat, var(--g-amber)); }
      .gx-atlas-why-eyebrow {
        font-size:10px; font-weight:600; letter-spacing:0.7px;
        text-transform:uppercase; color:var(--g-text-muted);
      }
      .gx-atlas-why-text {
        margin:0; font-size:13px; font-weight:500; line-height:1.5; color:var(--g-text-hi);
      }
      .gx-atlas-step-seclabel { margin-top:16px; }
      .gx-atlas-step-nav { display:flex; align-items:center; gap:10px; margin-bottom:8px; }
      .gx-atlas-prev-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        font-size:12.5px; font-weight:600; color:var(--g-text-muted);
        background:transparent; border:none; padding:8px 4px; flex-shrink:0;
      }
      .gx-atlas-prev-btn:hover { color:var(--g-text-hi); }
      .gx-atlas-next-btn, .gx-atlas-finish-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        flex:1; padding:9px 12px; border:none; border-radius:8px;
        background:var(--g-amber); color:var(--parchment-surface); font-size:12.5px; font-weight:600;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
      }
      .gx-atlas-next-btn:hover, .gx-atlas-finish-btn:hover { background:var(--g-amber-hi); }
      .gx-atlas-fulldef-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        width:100%; padding:7px; background:transparent; border:1px solid var(--g-border);
        border-radius:8px; font-size:12px; font-weight:600; color:var(--g-text-muted);
      }
      .gx-atlas-fulldef-btn:hover { background:var(--g-surface); color:var(--g-amber); }

      /* Completion state */
      .gx-atlas-complete {
        display:flex; flex-direction:column; align-items:center; text-align:center;
        padding:36px 12px 12px; gap:6px;
      }
      .gx-atlas-complete-ring {
        width:48px; height:48px; border-radius:999px; margin-bottom:6px;
        display:flex; align-items:center; justify-content:center;
        background:var(--theme-longtail-9e2d7c9fc6); color:var(--parchment-green);
      }
      .gx-atlas-complete-ring .material-symbols-rounded { font-size:28px; }
      .gx-atlas-complete-h {
        margin:0; font-size:18px; font-weight:700; color:var(--g-text-hi);
      }
      .gx-atlas-complete-title { margin:0; font-size:13px; font-weight:600; color:var(--g-text); }
      .gx-atlas-complete-sub { margin:0 0 10px; font-size:12px; color:var(--g-text-muted); }
      .gx-atlas-browse-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        width:100%; padding:9px; border:none; border-radius:8px;
        background:var(--g-amber); color:var(--parchment-surface); font-size:12.5px; font-weight:600;
      }
      .gx-atlas-browse-btn:hover { background:var(--g-amber-hi); }
      .gx-atlas-openglos-btn {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        width:100%; padding:8px; background:transparent;
        border:1px solid var(--g-border); border-radius:8px;
        font-size:12px; font-weight:600; color:var(--g-text-muted);
      }
      .gx-atlas-openglos-btn:hover { background:var(--g-surface); color:var(--g-text-hi); }

      /* ════ Contributor flow — "Suggest a term" modal ════ */
      .gx-suggest-overlay {
        position:fixed; inset:0; z-index:10075;
        display:flex; align-items:center; justify-content:center;
        background:var(--theme-longtail-a8dfd956cd);
        opacity:0; visibility:hidden; pointer-events:none;
        transition:opacity 180ms cubic-bezier(.2,.7,.3,1), visibility 0s linear 180ms;
      }
      .gx-suggest-overlay.is-open {
        opacity:1; visibility:visible; pointer-events:auto;
        transition:opacity 180ms cubic-bezier(.2,.7,.3,1), visibility 0s linear 0s;
      }
      .gx-suggest-modal {
        --g-bg:var(--parchment-background); --g-bg-raised:var(--parchment-background-raised); --g-surface:var(--parchment-surface);
        --g-surface-hi:var(--parchment-surface-high); --g-surface-lo:var(--parchment-surface-low); --g-border:var(--parchment-border);
        --g-border-hi:var(--parchment-border-strong); --g-text-hi:var(--parchment-text-high); --g-text:var(--parchment-text);
        --g-text-muted:var(--parchment-text-muted); --g-text-dim:var(--parchment-text-dim); --g-amber:var(--parchment-amber);
        --g-amber-hi:var(--parchment-amber-high); --g-amber-dim:var(--theme-longtail-93bf826269);
        --g-amber-line:var(--theme-longtail-62e4037bc5);
        position:relative;
        width:min(680px, calc(100vw - 40px));
        height:min(780px, calc(100vh - 40px));
        background:var(--g-bg); color:var(--g-text);
        font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
        border-radius:14px; box-shadow:0 20px 60px var(--theme-longtail-e165aba810);
        display:flex; flex-direction:column; overflow:hidden;
        opacity:0; transform:scale(0.96);
        transition:opacity 180ms cubic-bezier(.2,.7,.3,1),
                   transform 180ms cubic-bezier(.2,.7,.3,1);
      }
      .gx-suggest-overlay.is-open .gx-suggest-modal { opacity:1; transform:scale(1); }
      .gx-suggest-modal *, .gx-suggest-modal *::before, .gx-suggest-modal *::after { box-sizing:border-box; }
      .gx-suggest-modal .material-symbols-rounded {
        font-family:'Material Symbols Rounded'; font-weight:normal; font-style:normal;
        line-height:1; letter-spacing:normal; text-transform:none;
        display:inline-block; white-space:nowrap; -webkit-font-feature-settings:'liga';
      }
      .gx-suggest-header {
        display:flex; align-items:center; gap:11px; flex-shrink:0;
        padding:14px 16px; background:var(--g-bg-raised);
        border-bottom:1px solid var(--g-border);
      }
      .gx-suggest-hicon {
        width:28px; height:28px; flex-shrink:0; border-radius:8px;
        display:flex; align-items:center; justify-content:center;
        background:var(--g-amber-dim); color:var(--g-amber);
      }
      .gx-suggest-hicon .material-symbols-rounded {
        font-size:17px; font-variation-settings:'FILL' 1;
      }
      .gx-suggest-htext { display:flex; flex-direction:column; gap:1px; flex:1; min-width:0; }
      .gx-suggest-title { font-size:16px; font-weight:700; color:var(--g-text-hi); }
      .gx-suggest-sub { font-size:12px; color:var(--g-text-muted); }
      .gx-suggest-close {
        -webkit-appearance:none; appearance:none; cursor:pointer; flex-shrink:0;
        width:30px; height:30px; border:1px solid transparent; border-radius:8px;
        background:transparent; color:var(--g-text-muted);
        display:flex; align-items:center; justify-content:center;
      }
      .gx-suggest-close:hover { background:var(--g-surface-lo); color:var(--g-text-hi); }
      .gx-suggest-close .material-symbols-rounded { font-size:19px; }

      .gx-suggest-body { flex:1; min-height:0; display:flex; flex-direction:column; }
      .gx-sg-restoring {
        flex-shrink:0; display:flex; align-items:center; gap:6px;
        padding:7px 16px; font-size:11.5px; font-weight:600; color:var(--g-amber);
        background:var(--g-amber-dim); border-bottom:1px solid var(--g-amber-line);
      }
      .gx-sg-restoring .material-symbols-rounded { font-size:14px; }
      .gx-sg-cols { flex:1; min-height:0; display:flex; }
      .gx-suggest-form { flex:1; min-width:0; overflow-y:auto; padding:18px 20px; }
      .gx-suggest-rail {
        width:240px; flex-shrink:0; background:var(--g-bg-raised);
        border-left:1px solid var(--g-border);
        display:flex; flex-direction:column; padding:18px 16px;
      }

      .gx-sg-field { margin-bottom:16px; }
      .gx-sg-field:last-child { margin-bottom:0; }
      .gx-sg-lbl { display:flex; align-items:baseline; gap:8px; margin-bottom:6px; }
      .gx-sg-lbl-main {
        font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.7px;
        color:var(--g-text-hi); display:flex; align-items:baseline; gap:6px;
      }
      .gx-sg-opt {
        font-size:9.5px; font-weight:600; letter-spacing:0.3px; text-transform:none;
        color:var(--g-text-dim);
      }
      .gx-sg-hint { font-size:11px; color:var(--g-text-muted); margin-left:auto; }
      .gx-sg-count {
        font-size:11px; margin-left:auto; color:var(--g-text-dim);
        font-family:'Geist Mono',ui-monospace,monospace;
      }
      .gx-sg-count.is-warn { color:var(--g-amber); }
      .gx-sg-count.is-over { color:var(--parchment-red); font-weight:700; }
      .gx-sg-input {
        width:100%; font-family:'Geist',ui-sans-serif,system-ui,sans-serif;
        font-size:13px; color:var(--g-text-hi);
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:9px; padding:9px 11px; outline:none;
        transition:border-color 120ms ease;
      }
      .gx-sg-input:focus { border-color:var(--g-amber-line); }
      .gx-sg-input::placeholder { color:var(--g-text-dim); }
      .gx-sg-ta { resize:vertical; line-height:1.45; min-height:38px; }
      .gx-sg-mono { font-family:'Geist Mono',ui-monospace,monospace; font-size:12px; }
      .gx-sg-err { font-size:11px; color:var(--parchment-red); margin-top:4px; min-height:0; }
      .gx-sg-err:empty { display:none; }

      .gx-sg-cats { display:flex; flex-wrap:wrap; gap:6px; }
      .gx-sg-cat {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        display:inline-flex; align-items:center; gap:6px;
        padding:5px 10px; border-radius:999px;
        background:var(--g-surface); border:1px solid var(--g-border);
        font-size:11.5px; font-weight:600; color:var(--g-text);
        transition:background 120ms ease, border-color 120ms ease;
      }
      .gx-sg-cat:hover { background:var(--g-surface-hi); border-color:var(--g-border-hi); }
      .gx-sg-cat.is-on { color:var(--parchment-surface); }
      .gx-sg-cat-dot { width:7px; height:7px; border-radius:999px; flex-shrink:0; }
      .gx-sg-cat-chk { font-size:13px; }

      .gx-sg-rwrap {
        display:flex; flex-wrap:wrap; align-items:center; gap:6px;
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:9px; padding:6px 8px;
      }
      .gx-sg-rwrap #gx-sg-related-chips { display:contents; }
      .gx-sg-rchip {
        display:inline-flex; align-items:center; gap:5px;
        background:var(--g-surface-lo); border:1px solid var(--g-border);
        border-radius:999px; padding:3px 4px 3px 8px;
        font-size:11.5px; font-weight:600; color:var(--g-text-hi);
      }
      .gx-sg-rchip-dot { width:6px; height:6px; border-radius:999px; }
      .gx-sg-rchip-x {
        -webkit-appearance:none; appearance:none; cursor:pointer;
        border:none; background:transparent; color:var(--g-text-muted);
        font-size:14px; line-height:1; padding:0 2px;
      }
      .gx-sg-rchip-x:hover { color:var(--parchment-red); }
      .gx-sg-rinput {
        flex:1; min-width:90px; border:none; outline:none; background:transparent;
        font-family:inherit; font-size:12.5px; color:var(--g-text-hi); padding:3px 2px;
      }
      .gx-sg-rinput::placeholder { color:var(--g-text-dim); }

      .gx-sg-next { flex-shrink:0; }
      .gx-sg-next-label {
        font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.9px;
        color:var(--g-text-muted); margin:0 0 10px;
      }
      .gx-sg-next-row { display:flex; gap:9px; margin-bottom:13px; }
      .gx-sg-next-ico {
        width:22px; height:22px; flex-shrink:0; border-radius:6px;
        display:flex; align-items:center; justify-content:center;
        background:var(--g-amber-dim); color:var(--g-amber);
      }
      .gx-sg-next-ico .material-symbols-rounded { font-size:13px; }
      .gx-sg-next-txt { display:flex; flex-direction:column; gap:2px; }
      .gx-sg-next-head { font-size:12px; font-weight:600; color:var(--g-text-hi); }
      .gx-sg-next-desc { font-size:11px; line-height:1.4; color:var(--g-text-muted); }
      .gx-sg-rail-foot { margin-top:auto; display:flex; flex-direction:column; gap:8px; }
      .gx-sg-submit-err { margin-top:0; }
      .gx-sg-btn-pri {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        width:100%; padding:10px; border:none; border-radius:9px;
        background:var(--g-amber); color:var(--parchment-surface); font-size:13px; font-weight:700;
      }
      .gx-sg-btn-pri:hover:not(:disabled) { background:var(--g-amber-hi); }
      .gx-sg-btn-pri:disabled { opacity:0.5; cursor:default; }
      .gx-sg-btn-sec {
        -webkit-appearance:none; appearance:none; cursor:pointer; font-family:inherit;
        width:100%; padding:9px; border:1px solid var(--g-border); border-radius:9px;
        background:var(--g-surface); color:var(--g-text); font-size:12.5px; font-weight:600;
      }
      .gx-sg-btn-sec:hover { background:var(--g-surface-hi); border-color:var(--g-border-hi); }
      .gx-sg-fineprint {
        margin:2px 0 0; text-align:center; font-size:11px; color:var(--g-text-dim);
      }

      .gx-suggest-toast {
        position:absolute; left:50%; bottom:18px; transform:translateX(-50%) translateY(8px);
        background:var(--g-amber); color:var(--parchment-surface); font-size:11.5px; font-weight:600;
        padding:8px 15px; border-radius:999px;
        box-shadow:0 6px 16px var(--theme-longtail-8caa321a1b);
        opacity:0; pointer-events:none; z-index:5;
        transition:opacity 150ms ease, transform 150ms ease;
      }
      .gx-suggest-toast.is-shown { opacity:1; transform:translateX(-50%) translateY(0); }

      /* Submitted state */
      .gx-sg-done {
        display:flex; flex-direction:column; align-items:center; text-align:center;
        padding:40px 28px; gap:6px; overflow-y:auto;
      }
      .gx-sg-done-ring {
        width:72px; height:72px; border-radius:999px; margin-bottom:8px;
        display:flex; align-items:center; justify-content:center;
        background:var(--g-amber-dim);
      }
      .gx-sg-done-ring .material-symbols-rounded {
        font-size:36px; color:var(--parchment-green); font-variation-settings:'FILL' 1;
      }
      .gx-sg-done-h { margin:0; font-size:20px; font-weight:700; color:var(--g-text-hi); }
      .gx-sg-done-p {
        margin:0 0 6px; max-width:420px; font-size:13px; line-height:1.55;
        color:var(--g-text-muted);
      }
      .gx-sg-receipt {
        width:380px; max-width:100%; margin:8px 0 4px;
        background:var(--g-surface); border:1px solid var(--g-border);
        border-radius:10px; padding:13px 15px; text-align:left;
      }
      .gx-sg-receipt-top {
        display:flex; align-items:center; gap:6px; margin-bottom:10px;
        padding-bottom:9px; border-bottom:1px solid var(--g-border);
      }
      .gx-sg-receipt-top .material-symbols-rounded { font-size:15px; color:var(--g-text-muted); }
      .gx-sg-receipt-lbl {
        font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:1px;
        color:var(--g-text-muted);
      }
      .gx-sg-receipt-id {
        margin-left:auto; font-family:'Geist Mono',ui-monospace,monospace;
        font-size:11.5px; font-weight:600; color:var(--g-amber);
      }
      .gx-sg-receipt-row {
        display:flex; align-items:center; gap:10px; font-size:12.5px;
        padding:5px 0; color:var(--g-text-hi);
      }
      .gx-sg-receipt-row > span:first-child {
        width:74px; flex-shrink:0; font-size:11px; color:var(--g-text-muted);
      }
      .gx-sg-rcat {
        display:inline-flex; align-items:center; gap:5px;
        font-size:11px; font-weight:600; padding:2px 8px; border-radius:999px;
      }
      .gx-sg-rcat-dot { width:6px; height:6px; border-radius:999px; }
      .gx-sg-receipt-ts {
        font-family:'Geist Mono',ui-monospace,monospace; font-size:11px;
        color:var(--g-text-dim);
      }
      .gx-sg-done-btns { display:flex; gap:9px; margin-top:14px; }
      .gx-sg-done-btns .gx-sg-btn-pri,
      .gx-sg-done-btns .gx-sg-btn-sec { width:auto; padding-left:18px; padding-right:18px; }
    `;
    const style = document.createElement('style');
    style.id = 'orbit-glossary-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ── Hover popover ────────────────────────────────────────────
  function ensurePopover() {
    if (popoverEl) return popoverEl;
    popoverEl = document.createElement('div');
    popoverEl.id = 'orbit-gloss-popover';
    popoverEl.style.display = 'none';
    document.body.appendChild(popoverEl);
    popoverEl.addEventListener('mouseenter', () => clearTimeout(popoverTimer));
    popoverEl.addEventListener('mouseleave', schedulePopoverClose);
    return popoverEl;
  }

  function showPopover(targetEl, entry) {
    if (!isGlossaryEnabled()) return;
    if (!entry) return;
    const el = ensurePopover();
    el.innerHTML = `
      <div class="gp-term">${escapeHtml(entryName(entry))}</div>
      ${entry.category ? `<div class="gp-cat">${escapeHtml(entry.category)}</div>` : ''}
      <div class="gp-def">${escapeHtml(entry.shortDef || entryFE(entry).whatItIs || '')}</div>
      <button class="gp-open" data-slug="${escapeHtml(entryId(entry))}">Open in glossary →</button>
    `;
    el.style.display = 'block';
    const rect = targetEl.getBoundingClientRect();
    el.style.left = '0px';
    el.style.top = '0px';
    requestAnimationFrame(() => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let left = rect.left;
      const top = rect.bottom + 6;
      if (left + w > window.innerWidth - 12) left = window.innerWidth - w - 12;
      if (left < 12) left = 12;
      el.style.left = left + 'px';
      el.style.top = (top + h > window.innerHeight - 12)
        ? Math.max(12, rect.top - h - 6) + 'px'
        : top + 'px';
      el.classList.add('is-open');
    });
    const openBtn = el.querySelector('.gp-open');
    if (openBtn) {
      openBtn.onclick = () => {
        hidePopover();
        openGlossaryModal(entryId(entry));
      };
    }
  }

  function schedulePopoverClose() {
    clearTimeout(popoverTimer);
    popoverTimer = setTimeout(hidePopover, 180);
  }

  function hidePopover() {
    clearTimeout(popoverTimer);
    if (popoverEl) {
      popoverEl.classList.remove('is-open');
      popoverEl.style.display = 'none';
    }
  }

  // ── Modal scaffolding ────────────────────────────────────────
  function ensureModal() {
    if (overlayEl) return overlayEl;
    const total = G.getEntries().length;
    overlayEl = document.createElement('div');
    overlayEl.className = 'glossary-overlay';
    overlayEl.innerHTML = `
      <div class="glossary-modal" role="dialog" aria-modal="true" aria-label="Orbit Glossary">
        <div class="gx-header">
          <button class="gx-iconbtn" id="gx-back" aria-label="Back" disabled>
            <span class="material-symbols-rounded">arrow_back</span>
          </button>
          <button class="gx-iconbtn" id="gx-forward" aria-label="Forward" disabled>
            <span class="material-symbols-rounded">arrow_forward</span>
          </button>
          <div class="gx-search-wrap">
            <span class="material-symbols-rounded gx-search-icon">search</span>
            <input type="text" class="gx-search" id="gx-search"
              placeholder="Search ${total} terms… ${IS_MAC ? '⌘K' : 'Ctrl+K'}" autocomplete="off"
              aria-label="Search the glossary" />
          </div>
          <div class="gx-segmented" role="group" aria-label="View mode">
            <button class="gx-seg is-active" id="gx-seg-list">list</button>
            <button class="gx-seg" id="gx-seg-map">map</button>
          </div>
          <button class="gx-iconbtn" id="gx-close" aria-label="Close glossary">
            <span class="material-symbols-rounded">close</span>
          </button>
        </div>
        <div class="gx-filterbar" id="gx-filterbar"></div>
        <div class="gx-body">
          <div class="gx-scroll custom-scrollbar" id="gx-scroll"></div>
          <div class="gx-toast" id="gx-toast"></div>
        </div>
        <div class="gx-footer">
          <span class="gx-hint"><span class="gx-kbd">${MOD_KEY}</span><span class="gx-kbd">F</span> favorite</span>
          <span class="gx-footer-meta" id="gx-footer-meta"></span>
        </div>
      </div>
    `;
    document.body.appendChild(overlayEl);
    modalEl = overlayEl.querySelector('.glossary-modal');

    overlayEl.querySelector('#gx-close').onclick = closeGlossaryModal;
    overlayEl.addEventListener('mousedown', (e) => {
      if (e.target === overlayEl) closeGlossaryModal();
    });
    overlayEl.querySelector('#gx-back').onclick = goBack;
    overlayEl.querySelector('#gx-forward').onclick = goForward;
    overlayEl.querySelector('#gx-seg-list').onclick = () => setListMap('list');
    overlayEl.querySelector('#gx-seg-map').onclick = () => setListMap('map');

    const search = overlayEl.querySelector('#gx-search');
    search.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      const v = search.value;
      searchDebounce = setTimeout(() => {
        searchQuery = v.trim();
        if (viewMode === 'detail') { histPos = -1; }
        renderIndex();
      }, 60);
    });

    return overlayEl;
  }

  function showToast(msg) {
    if (!overlayEl) return;
    const t = overlayEl.querySelector('#gx-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('is-shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('is-shown'), 2000);
  }

  function setNavButtons() {
    if (!overlayEl) return;
    overlayEl.querySelector('#gx-back').disabled = histPos <= -1;
    overlayEl.querySelector('#gx-forward').disabled = histPos >= histStack.length - 1;
  }

  function setListMap(mode) {
    if (mode === 'map') {
      // The Map view is the full-screen Learning Atlas — a top-level
      // Orbit mode, not a modal view. Close the modal and enter it.
      closeGlossaryModal();
      if (typeof window.enterAtlasMode === 'function') window.enterAtlasMode();
      return;
    }
    listMapMode = 'list';
    if (!overlayEl) return;
    overlayEl.querySelector('#gx-seg-list').classList.add('is-active');
    overlayEl.querySelector('#gx-seg-map').classList.remove('is-active');
    renderIndex();
  }

  // ── Filter bar ───────────────────────────────────────────────
  function renderFilterBar() {
    const all = G.getEntries();
    const counts = {
      all: all.length,
      recent: all.filter((e) => recentIds.indexOf(entryId(e)) !== -1).length,
      pinned: all.filter((e) => isPinned(entryId(e))).length,
      review: all.filter((e) => needsReview(e)).length,
    };
    const pill = (key, label) => `
      <button class="gx-pill ${filterBucket === key ? 'is-active' : ''}"
        data-bucket="${key}" ${filterBucket === key ? 'aria-current="true"' : ''}>
        ${label} <span class="gx-pill-count">${counts[key]}</span>
      </button>`;
    const bar = overlayEl.querySelector('#gx-filterbar');
    bar.innerHTML =
      `<div class="gx-segmented gx-index-toggle" role="group" aria-label="Glossary list view">
        <button class="gx-seg ${glossaryIndexMode === 'category' ? 'is-active' : ''}"
          id="gx-index-category" ${glossaryIndexMode === 'category' ? 'aria-current="true"' : ''}>
          By Category
        </button>
        <button class="gx-seg ${glossaryIndexMode === 'alphabet' ? 'is-active' : ''}"
          id="gx-index-alphabet" ${glossaryIndexMode === 'alphabet' ? 'aria-current="true"' : ''}>
          A–Z
        </button>
      </div>` +
      pill('all', 'All') +
      pill('recent', 'Recent') +
      pill('pinned', 'Pinned') +
      pill('review', 'Need review') +
      `<button class="gx-suggest" id="gx-suggest">
        <span class="material-symbols-rounded">lightbulb</span> Suggest a term
      </button>`;
    bar.querySelector('#gx-index-category').onclick = () => {
      setGlossaryIndexMode('category');
      renderIndex();
    };
    bar.querySelector('#gx-index-alphabet').onclick = () => {
      setGlossaryIndexMode('alphabet');
      renderIndex();
    };
    bar.querySelectorAll('.gx-pill').forEach((p) => {
      p.onclick = () => {
        filterBucket = p.getAttribute('data-bucket');
        if (viewMode === 'detail') histPos = -1;
        renderIndex();
      };
    });
    bar.querySelector('#gx-suggest').onclick = () => {
      openSuggestModal();
    };
  }

  // ── Index view ───────────────────────────────────────────────
  function bucketEntries() {
    const all = G.getEntries();
    if (filterBucket === 'recent') {
      return recentIds.map((id) => G.getEntryBySlug(id)).filter(Boolean);
    }
    if (filterBucket === 'pinned') {
      return all.filter((e) => isPinned(entryId(e)));
    }
    if (filterBucket === 'review') {
      return all.filter((e) => needsReview(e));
    }
    return all;
  }

  function emptyStateHtml(icon, msg) {
    return `<div class="gx-empty gx-fade">
      <span class="material-symbols-rounded">${icon}</span>
      <div>${escapeHtml(msg)}</div>
    </div>`;
  }

  function renderIndex() {
    if (!overlayEl) return;
    viewMode = 'index';
    listMapMode = 'list';
    overlayEl.querySelector('#gx-seg-list').classList.add('is-active');
    overlayEl.querySelector('#gx-seg-map').classList.remove('is-active');
    renderedCards = [];
    teardownAlphaObserver();
    renderFilterBar();
    setNavButtons();
    updateHash();

    const scroll = overlayEl.querySelector('#gx-scroll');
    let pool = bucketEntries();

    // Search filter (real-time, case-insensitive) over name + shortDef + whatItIs
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      pool = pool.filter((e) => {
        const hay = (entryName(e) + ' ' + (e.shortDef || '') + ' ' +
          (entryFE(e).whatItIs || '')).toLowerCase();
        return hay.indexOf(q) !== -1;
      });
    }

    // Empty states
    if (pool.length === 0) {
      let msg, icon = 'search_off';
      if (searchQuery) {
        msg = `No terms match "${searchQuery}"`;
      } else if (filterBucket === 'pinned') {
        msg = 'No pinned terms yet — tap ★ on any term to save it here';
        icon = 'star';
      } else if (filterBucket === 'recent') {
        msg = 'No recently viewed terms yet';
        icon = 'history';
      } else if (filterBucket === 'review') {
        msg = 'Nothing flagged for review';
        icon = 'task_alt';
      } else {
        msg = 'No terms available';
      }
      scroll.innerHTML = emptyStateHtml(icon, msg);
      const rail = modalEl.querySelector('.gx-rail');
      if (rail) rail.remove();
      updateFooter(0);
      return;
    }

    let html;
    if (glossaryIndexMode === 'alphabet') {
      const groups = groupEntriesByLetter(pool);
      html = '<div class="gx-grid gx-grid-alpha gx-fade">' + groups.map((grp) => {
        const count = grp.entries.length;
        const sectionId = alphaSectionId(grp.letter);
        return `
          <div class="gx-alpha-section">
            <div class="gx-alpha-header" data-alpha-header data-letter="${grp.letter}"
              id="${sectionId}">
              <span class="gx-alpha-letter">${escapeHtml(grp.letter)}</span>
              <span class="gx-cat-count">${count}</span>
              <span class="gx-cat-rule"></span>
            </div>
            <div class="gx-cat-terms">
              ${grp.entries.map((e) => cardHtml(e)).join('')}
            </div>
          </div>`;
      }).join('') + '</div>';
    } else if (searchQuery) {
      // Flat list, no category grouping
      html = '<div class="gx-grid is-search gx-fade"><div class="gx-cat-terms">' +
        pool.map((e) => cardHtml(e)).join('') + '</div></div>';
    } else {
      const groups = groupEntries(pool);
      html = '<div class="gx-grid gx-fade">' + groups.map((grp) => {
        const meta = catMeta(grp.category);
        return `
          <div class="gx-cat-header" data-cat-header>
            <div class="gx-cat-icon" style="background:${meta.soft};color:${meta.color}">
              <span class="material-symbols-rounded">${meta.icon}</span>
            </div>
            <span class="gx-cat-label">${escapeHtml(grp.category)}</span>
            <span class="gx-cat-count">${grp.entries.length}</span>
            <span class="gx-cat-rule"></span>
          </div>
          <div class="gx-cat-terms">
            ${grp.entries.map((e) => cardHtml(e)).join('')}
          </div>`;
      }).join('') + '</div>';
    }
    scroll.innerHTML = html;
    scroll.scrollTop = 0;
    wireCards(scroll);
    buildAlphabetRail();
    updateFooter(pool.length);
  }

  function groupEntries(entries) {
    // Mirror runtime groupByCategory ordering for an arbitrary subset.
    const map = new Map();
    entries.forEach((e) => {
      const c = e.category || 'Uncategorized';
      if (!map.has(c)) map.set(c, []);
      map.get(c).push(e);
    });
    const out = [];
    for (const [category, list] of map) {
      list.sort((a, b) => entryName(a).localeCompare(entryName(b)));
      out.push({ category, entries: list });
    }
    out.sort((a, b) => a.category.localeCompare(b.category));
    return out;
  }

  function groupEntriesByLetter(entries) {
    const sorted = entries.slice().sort((a, b) => entryName(a).localeCompare(entryName(b)));
    const map = new Map();
    sorted.forEach((e) => {
      const letter = railLetter(entryName(e));
      if (!map.has(letter)) map.set(letter, []);
      map.get(letter).push(e);
    });
    const out = [];
    for (const [letter, list] of map) {
      out.push({ letter, entries: list });
    }
    out.sort((a, b) => (a.letter === '#' ? -1 : b.letter === '#' ? 1 : a.letter.localeCompare(b.letter)));
    return out;
  }

  function alphaSectionId(letter) {
    return `gx-alpha-${letter === '#' ? 'hash' : letter.toLowerCase()}`;
  }

  function cardHtml(e) {
    const slug = entryId(e);
    const meta = catMeta(e.category);
    const pinned = isPinned(slug);
    return `
      <button class="gx-card" data-slug="${escapeHtml(slug)}"
        style="--gx-cat-color:${meta.color}">
        <span class="gx-card-top">
          <span class="gx-card-name">${escapeHtml(entryName(e))}</span>
          ${pinned ? '<span class="gx-card-pin material-symbols-rounded" style="font-variation-settings:\'FILL\' 1">star</span>' : ''}
          ${entryHasDeeper(e)
            ? `<span class="gx-card-deeper" role="button" tabindex="-1"
                 data-deeper aria-label="Open external reference">
                 <span class="material-symbols-rounded">north_east</span></span>`
            : ''}
        </span>
        <span class="gx-card-def">${escapeHtml(e.shortDef || '')}</span>
      </button>`;
  }

  function wireCards(scroll) {
    renderedCards = Array.prototype.slice.call(scroll.querySelectorAll('.gx-card'));
    renderedCards.forEach((card) => {
      const slug = card.getAttribute('data-slug');
      card.addEventListener('click', (ev) => {
        const deeper = ev.target.closest('[data-deeper]');
        if (deeper) {
          ev.stopPropagation();
          const e = G.getEntryBySlug(slug);
          const links = entryFE(e).goingDeeper || [];
          if (links[0] && links[0].url && window.orbit &&
              window.orbit.shell && window.orbit.shell.openExternal) {
            window.orbit.shell.openExternal(links[0].url);
          }
          return;
        }
        openDetail(slug);
      });
      const deeperBtn = card.querySelector('[data-deeper]');
      if (deeperBtn) {
        deeperBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const e = G.getEntryBySlug(slug);
          const links = entryFE(e).goingDeeper || [];
          if (links[0] && links[0].url && window.orbit &&
              window.orbit.shell && window.orbit.shell.openExternal) {
            window.orbit.shell.openExternal(links[0].url);
          }
        });
      }
    });
  }

  // ── Alphabet rail ────────────────────────────────────────────
  function buildAlphabetRail() {
    let rail = modalEl.querySelector('.gx-rail');
    if (rail) rail.remove();
    if (glossaryIndexMode !== 'alphabet' || renderedCards.length === 0) return;

    const letters = [];
    renderedCards.forEach((card) => {
      const e = G.getEntryBySlug(card.getAttribute('data-slug'));
      const l = railLetter(entryName(e));
      if (letters.indexOf(l) === -1) letters.push(l);
    });
    letters.sort((a, b) => (a === '#' ? -1 : b === '#' ? 1 : a.localeCompare(b)));

    rail = document.createElement('div');
    rail.className = 'gx-rail';
    rail.setAttribute('aria-hidden', 'true');
    rail.innerHTML = letters.map((l) =>
      `<button class="gx-rail-letter" data-letter="${l}">${l}</button>`).join('');
    modalEl.querySelector('.gx-body').appendChild(rail);

    rail.querySelectorAll('.gx-rail-letter').forEach((btn) => {
      btn.onclick = () => {
        const letter = btn.getAttribute('data-letter');
        const target = modalEl.querySelector(`#${alphaSectionId(letter)}`);
        if (target) {
          const scroll = overlayEl.querySelector('#gx-scroll');
          scroll.scrollTop += target.getBoundingClientRect().top -
            scroll.getBoundingClientRect().top - 8;
        }
      };
    });

    setupAlphaObserver();
  }

  function teardownAlphaObserver() {
    if (alphaObserver) { alphaObserver.disconnect(); alphaObserver = null; }
    visibleCards.clear();
  }

  function setupAlphaObserver() {
    teardownAlphaObserver();
    if (glossaryIndexMode !== 'alphabet') return;
    const scroll = overlayEl.querySelector('#gx-scroll');
    if (!scroll || renderedCards.length === 0) return;
    alphaObserver = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) visibleCards.add(en.target);
        else visibleCards.delete(en.target);
      });
      updateActiveLetter();
    }, { root: scroll, threshold: 0 });
    renderedCards.forEach((c) => alphaObserver.observe(c));
  }

  function updateActiveLetter() {
    const rail = modalEl && modalEl.querySelector('.gx-rail');
    if (!rail) return;
    let topCard = null;
    let topY = Infinity;
    visibleCards.forEach((c) => {
      const y = c.getBoundingClientRect().top;
      if (y < topY) { topY = y; topCard = c; }
    });
    if (!topCard) return;
    const letter = railLetter(entryName(G.getEntryBySlug(topCard.getAttribute('data-slug'))));
    rail.querySelectorAll('.gx-rail-letter').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-letter') === letter);
    });
  }

  // ── Footer ───────────────────────────────────────────────────
  function updateFooter(shownCount) {
    if (!overlayEl) return;
    const total = G.getEntries().length;
    const cats = categoryCount();
    const meta = overlayEl.querySelector('#gx-footer-meta');
    meta.textContent = (shownCount != null && shownCount !== total)
      ? `${shownCount} of ${total} terms · ${cats} categories`
      : `${total} terms · ${cats} categories`;
  }

  // ── Detail view ──────────────────────────────────────────────
  function openDetail(slug, opts) {
    opts = opts || {};
    const e = G.getEntryBySlug(slug);
    if (!e) return;
    if (!opts.viaHistory) {
      histStack = histStack.slice(0, histPos + 1);
      histStack.push(slug);
      histPos = histStack.length - 1;
    }
    currentSlug = slug;
    pushRecent(slug);
    renderDetail(e);
  }

  function renderDetail(e) {
    if (!overlayEl) return;
    viewMode = 'detail';
    teardownAlphaObserver();
    const rail = modalEl.querySelector('.gx-rail');
    if (rail) rail.remove();
    renderedCards = [];
    setNavButtons();
    updateHash();

    const slug = entryId(e);
    const fe = entryFE(e);
    const meta = catMeta(e.category);
    const diff = DIFFICULTY[getDifficulty(slug)];

    // Position within category
    const group = groupEntries(G.getEntries().filter((x) => x.category === e.category));
    const list = group.length ? group[0].entries : [];
    const posIdx = list.findIndex((x) => entryId(x) === slug);
    const posTotal = list.length;

    const pinned = isPinned(slug);

    const sections = [];
    if (fe.whatItIs) {
      sections.push(`<div class="gx-section">
        <p class="gx-section-label">What it is</p>
        <p>${escapeHtml(fe.whatItIs)}</p></div>`);
    }
    if (Array.isArray(fe.commonOps) && fe.commonOps.length > 0) {
      sections.push(`<div class="gx-section">
        <p class="gx-section-label">Common operations</p>
        <ul class="gx-ops-list">${fe.commonOps.map((o) =>
          `<li>${escapeHtml(o)}</li>`).join('')}</ul></div>`);
    }
    if (fe.whenToUse) {
      sections.push(`<div class="gx-section">
        <p class="gx-section-label">When you'd use it</p>
        <p>${escapeHtml(fe.whenToUse)}</p></div>`);
    }
    if (fe.orbitRelation) {
      sections.push(`<div class="gx-section">
        <p class="gx-section-label">In Orbit</p>
        <p>${escapeHtml(fe.orbitRelation)}</p></div>`);
    }
    sections.push(`<div class="gx-section">
      <p class="gx-section-label">Difficulty</p>
      <span class="gx-difficulty" style="background:${hexToSoft(diff.color)};color:${diff.color}">
        ${escapeHtml(diff.label)}</span></div>`);

    const related = entryRelated(e);
    if (Array.isArray(related) && related.length > 0) {
      const chips = related.map((rel) => {
        const target = G.getEntryByTerm(rel);
        if (target) {
          const tMeta = catMeta(target.category);
          return `<button class="gx-related-chip" data-slug="${escapeHtml(entryId(target))}">
            <span class="gx-chip-dot" style="background:${tMeta.color}"></span>
            ${escapeHtml(rel)}
            <span class="gx-chip-arrow">→</span></button>`;
        }
        return `<span class="gx-related-chip is-missing" title="No entry yet">
          <span class="gx-chip-dot" style="background:var(--g-border-hi)"></span>
          ${escapeHtml(rel)}</span>`;
      }).join('');
      sections.push(`<div class="gx-section">
        <p class="gx-section-label">Related terms</p>
        <div class="gx-related-chips">${chips}</div></div>`);
    }

    if (Array.isArray(fe.goingDeeper) && fe.goingDeeper.length > 0) {
      const cards = fe.goingDeeper.map((link, i) => `
        <div class="gx-deeper-card">
          <span class="material-symbols-rounded">north_east</span>
          <span class="gx-deeper-label">${escapeHtml(link.label || link.url || '')}</span>
          <button class="gx-deeper-open" data-deeper-idx="${i}">Open reference →</button>
        </div>`).join('');
      sections.push(`<div class="gx-section">
        <p class="gx-section-label">Going deeper</p>${cards}</div>`);
    }

    const scroll = overlayEl.querySelector('#gx-scroll');
    scroll.innerHTML = `
      <div class="gx-fade">
        <div class="gx-detail-hero gx-hero"
          style="background:linear-gradient(180deg, ${meta.soft} 0%, transparent 100%)">
          <div class="gx-hero-top">
            <div class="gx-hero-icon" style="color:${meta.color}">
              <span class="material-symbols-rounded">${meta.icon}</span>
            </div>
            <div class="gx-hero-meta">
              <span class="gx-cat-chip" style="background:${meta.soft};color:${meta.color}">
                <span class="gx-chip-dot" style="background:${meta.color}"></span>
                ${escapeHtml(e.category || '')}
              </span>
              ${posTotal > 0 ? `<span class="gx-hero-pos">term ${posIdx + 1}/${posTotal}</span>` : ''}
              <span class="gx-hero-actions">
                <button class="gx-iconbtn" id="gx-pin"
                  aria-label="${pinned ? 'Unpin term' : 'Pin term'}">
                  <span class="material-symbols-rounded"
                    style="${pinned ? "font-variation-settings:'FILL' 1;color:var(--parchment-amber)" : ''}">star</span>
                </button>
                <button class="gx-iconbtn" id="gx-share" aria-label="Copy link to term">
                  <span class="material-symbols-rounded">share</span>
                </button>
              </span>
            </div>
          </div>
          <h1>${escapeHtml(entryName(e))}</h1>
          ${e.shortDef ? `<p class="gx-hero-lead">${escapeHtml(e.shortDef)}</p>` : ''}
        </div>
        <div class="gx-detail-body">${sections.join('')}</div>
      </div>`;
    scroll.scrollTop = 0;

    // Wire actions
    const pinBtn = scroll.querySelector('#gx-pin');
    if (pinBtn) pinBtn.onclick = () => { togglePinned(slug); renderDetail(e); };
    const shareBtn = scroll.querySelector('#gx-share');
    if (shareBtn) shareBtn.onclick = () => {
      const link = '#term:' + slug;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(link);
        }
      } catch (_e) { /* clipboard unavailable */ }
      showToast('Link copied');
    };
    scroll.querySelectorAll('.gx-related-chip[data-slug]').forEach((chip) => {
      chip.onclick = () => openDetail(chip.getAttribute('data-slug'));
    });
    scroll.querySelectorAll('[data-deeper-idx]').forEach((btn) => {
      btn.onclick = () => {
        const link = fe.goingDeeper[parseInt(btn.getAttribute('data-deeper-idx'), 10)];
        if (link && link.url && window.orbit && window.orbit.shell &&
            window.orbit.shell.openExternal) {
          window.orbit.shell.openExternal(link.url);
        }
      };
    });

    updateFooter(null);
  }

  // ── History navigation ───────────────────────────────────────
  function goBack() {
    if (histPos <= -1) return;
    histPos--;
    if (histPos === -1) { currentSlug = null; renderIndex(); }
    else { currentSlug = histStack[histPos]; openDetail(currentSlug, { viaHistory: true }); }
  }
  function goForward() {
    if (histPos >= histStack.length - 1) return;
    histPos++;
    currentSlug = histStack[histPos];
    openDetail(currentSlug, { viaHistory: true });
  }

  // ── URL hash sync ────────────────────────────────────────────
  function updateHash() {
    try {
      if (viewMode === 'detail' && currentSlug) {
        location.hash = '#term:' + currentSlug;
      } else {
        location.hash = '#glossary';
      }
    } catch (_e) { /* ignore */ }
  }
  function clearHash() {
    try {
      if (/^#(term:|glossary)/.test(location.hash)) {
        history.replaceState(null, '', location.pathname + location.search);
      }
    } catch (_e) { /* ignore */ }
  }

  // ── Modal open / close ───────────────────────────────────────
  function openGlossaryModal(termOrSlug) {
    if (!isGlossaryEnabled()) return;
    injectStyles();
    loadPersisted();
    ensureModal();
    // Add .is-open on the next frame so the scale+fade enter transition
    // animates from the base state instead of being collapsed into one
    // style recalc with the initial append.
    requestAnimationFrame(() => {
      if (overlayEl) overlayEl.classList.add('is-open');
    });
    document.body.style.overflow = 'hidden';

    histStack = [];
    histPos = -1;
    searchQuery = '';
    filterBucket = 'all';
    currentSlug = null;
    listMapMode = 'list';
    const searchInput = overlayEl.querySelector('#gx-search');
    if (searchInput) searchInput.value = '';

    // Resolve a deep-link target: explicit arg, then URL hash.
    let entry = null;
    if (termOrSlug) {
      entry = G.getEntryBySlug(termOrSlug) || G.getEntryByTerm(termOrSlug);
    }
    if (!entry) {
      try {
        const m = /^#term:(.+)$/.exec(location.hash || '');
        if (m) entry = G.getEntryBySlug(decodeURIComponent(m[1]));
      } catch (_e) { /* ignore */ }
    }

    if (entry) {
      openDetail(entryId(entry));
    } else {
      renderIndex();
    }

    setTimeout(() => {
      if (!entry && searchInput) searchInput.focus();
    }, 30);
  }

  function closeGlossaryModal() {
    if (!overlayEl) return;
    overlayEl.classList.remove('is-open');
    document.body.style.overflow = '';
    hidePopover();
    teardownAlphaObserver();
    clearHash();
  }

  function isModalOpen() {
    return overlayEl && overlayEl.classList.contains('is-open');
  }

  // ── Keyboard ─────────────────────────────────────────────────
  // Arrow / Enter grid navigation was removed (Reading-List QA):
  // clicking a card already opens it, so the redundant nav only
  // added a footer hint that read as broken. ⌘K focus-search and
  // ⌘F favorite remain.
  function handleModalKeys(e) {
    if (!isModalOpen()) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    const inSearch = tag === 'INPUT';

    // ⌘K / Ctrl+K or "/" — focus search
    if (((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) ||
        (e.key === '/' && !inSearch)) {
      e.preventDefault();
      const s = overlayEl.querySelector('#gx-search');
      if (s) s.focus();
      return;
    }
    // ⌘F / Ctrl+F — favorite the term currently open in the detail view
    if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
      if (viewMode === 'detail' && currentSlug) {
        e.preventDefault();
        togglePinned(currentSlug);
        const ent = G.getEntryBySlug(currentSlug);
        if (ent) renderDetail(ent);
      }
      return;
    }
  }

  function handleEscape(e) {
    if (!isGlossaryEnabled()) return;
    if (e.key !== 'Escape') return;
    // The Suggest modal stacks on top — Escape closes it first.
    if (suggestOverlayEl) {
      e.preventDefault();
      e.stopPropagation();
      closeSuggestModal();
      return;
    }
    if (isModalOpen()) {
      e.stopPropagation();
      if (viewMode === 'detail') {
        // Close detail → index first
        histPos = -1;
        currentSlug = null;
        renderIndex();
      } else {
        closeGlossaryModal();
      }
    } else if (popoverEl && popoverEl.classList.contains('is-open')) {
      hidePopover();
    }
  }

  // ── Cmd+? / Ctrl+? hotkey ────────────────────────────────────
  function handleHotkey(e) {
    if (!isGlossaryEnabled()) return;
    const isQuestion = e.key === '?' || (e.shiftKey && e.key === '/');
    if (!isQuestion) return;
    if (!(e.metaKey || e.ctrlKey)) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (/^(INPUT|TEXTAREA)$/.test(tag) && !isModalOpen()) return;
    e.preventDefault();
    if (isModalOpen()) closeGlossaryModal();
    else openGlossaryModal();
  }

  // ── Term wrap / span helpers (used by Subtask C) ──────────────
  function findEntryByDisplayText(text) { return G.getEntryByTerm(text); }

  function glossaryCreateTermSpan(displayText, entry) {
    if (!isGlossaryEnabled()) return document.createTextNode(displayText);
    const e = entry || findEntryByDisplayText(displayText);
    if (!e) return document.createTextNode(displayText);
    const span = document.createElement('span');
    span.className = 'orbit-gloss-term';
    span.dataset.glossSlug = entryId(e);
    span.textContent = displayText;
    span.addEventListener('mouseenter', () => {
      clearTimeout(popoverTimer);
      popoverTimer = setTimeout(() => showPopover(span, e), 220);
    });
    span.addEventListener('mouseleave', schedulePopoverClose);
    span.addEventListener('click', (ev) => {
      ev.preventDefault();
      hidePopover();
      openGlossaryModal(entryId(e));
    });
    return span;
  }

  function glossaryWrapElement(spanEl, entry) {
    if (!isGlossaryEnabled() || !spanEl || !entry) return;
    spanEl.classList.add('orbit-gloss-term');
    spanEl.dataset.glossSlug = entryId(entry);
    spanEl.addEventListener('mouseenter', () => {
      clearTimeout(popoverTimer);
      popoverTimer = setTimeout(() => showPopover(spanEl, entry), 220);
    });
    spanEl.addEventListener('mouseleave', schedulePopoverClose);
    spanEl.addEventListener('click', (ev) => {
      ev.preventDefault();
      hidePopover();
      openGlossaryModal(entryId(entry));
    });
  }

  // ── GlossaryAware DOM walker (Subtask C) ──────────────────────
  function _wireSpanForEntry(span, entry) {
    if (!isGlossaryEnabled()) return;
    span.addEventListener('mouseenter', () => {
      clearTimeout(popoverTimer);
      popoverTimer = setTimeout(() => showPopover(span, entry), 220);
    });
    span.addEventListener('mouseleave', schedulePopoverClose);
    span.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      hidePopover();
      openGlossaryModal(entryId(entry));
    });
  }

  let __walker = null;
  function _getWalker() {
    if (__walker) return __walker;
    if (!G || typeof G.createGlossaryWalker !== 'function') return null;
    __walker = G.createGlossaryWalker({
      matcher: G.getMatcher(),
      isExcludedElement: G.isExcludedElement,
      endsAtBoundary: G.endsAtBoundary,
      contentHash: G.contentHash,
      wireSpan: _wireSpanForEntry,
    });
    return __walker;
  }

  function glossaryAwareWrap(rootEl, options) {
    if (!isGlossaryEnabled()) return false;
    const walker = _getWalker();
    if (!walker) return false;
    return walker.glossaryAwareWrap(rootEl, options);
  }

  // ── Top-nav button ────────────────────────────────────────────
  function ensureTitlebarButton() {
    if (!isGlossaryEnabled()) return;
    if (document.querySelector('.titlebar-help-group [aria-label="Glossary"]')) return;
    if (document.getElementById('orbit-gloss-titlebar-btn')) return;
    const apolloPill = document.getElementById('apollo-pill-btn');
    const reloadPill = document.getElementById('titlebar-reload-btn');
    const titlebar = document.getElementById('electron-titlebar');
    if (!titlebar) return;

    const btn = document.createElement('button');
    btn.id = 'orbit-gloss-titlebar-btn';
    btn.className = 'titlebar-glossary-btn';
    btn.setAttribute('title', 'Open glossary (Ctrl+?)');
    btn.setAttribute('aria-label', 'Open glossary');
    btn.innerHTML = '<span class="material-symbols-outlined">menu_book</span>';
    btn.addEventListener('click', () => openGlossaryModal());

    const anchor = apolloPill || reloadPill;
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(btn, anchor);
    else titlebar.appendChild(btn);
  }

  // ════════════════════════════════════════════════════════════
  //  LEARNING ATLAS — full-screen map mode (Glossary Atlas 2a)
  // ════════════════════════════════════════════════════════════
  // Rendered into #atlas-mode-panel by dashboard.html's
  // enterAtlasMode(); see that function for the mode-switch wiring.


  // Curated learning paths (Mode B). Each step carries a `why` — the
  // "why this matters here" hook, distinct from the term's own
  // definition. Term names are exact-case; a path with any unresolved
  // term is marked Unavailable rather than entered with missing steps.
  const ATLAS_PATHS = [
    {
      id: 'git-first-sync', title: 'First local-to-remote Git sync', icon: 'sync', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), duration: '18 min',
      steps: [
        { term: 'Repository', why: 'Start here because every later Git action needs a project history to act on. The learner needs to know what is being tracked before deciding what should change.' },
        { term: 'Working directory', why: 'This is where the learner\'s unsaved edits first appear, so it connects the abstract repository to the files they can see and change.' },
        { term: 'Staging area', why: 'After edits exist, staging teaches the learner how to choose which pieces belong in the next saved unit instead of committing everything blindly.' },
        { term: 'Commit', why: 'Once changes are staged, committing turns a loose set of edits into a named checkpoint that other Git operations can move, share, or undo.' },
        { term: 'Remote', why: 'A local checkpoint is not yet collaboration-ready; introducing the remote explains where the shared copy of the work will live.' },
        { term: 'Push', why: 'Push is the handoff from private progress to shared history, making it the natural endpoint for a first successful Git loop.' },
      ],
    },
    {
      id: 'branch-to-review', title: 'Branch work into review', icon: 'account_tree', color: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), duration: '10 min',
      steps: [
        { term: 'Branch', why: 'The journey starts with isolation, because reviewable work needs a separate line of development before it can be compared safely.' },
        { term: 'Merge', why: 'After branch work exists, merge explains the eventual goal: integrating that isolated work back into the main code path.' },
        { term: 'Conflict', why: 'Conflict belongs here because it is the practical obstacle learners hit when two branches cannot be combined automatically.' },
        { term: 'Pull request', why: 'Once the learner understands branch integration, a pull request frames that integration as a visible review and discussion process.' },
        { term: 'GitHub', why: 'GitHub gives the review workflow a concrete home, showing where branches, pull requests, comments, and checks usually meet.' },
      ],
    },
    {
      id: 'ai-provider-model-choice', title: 'Choosing between hosted AI models', icon: 'hub', color: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), duration: '18 min',
      steps: [
        { term: 'OpenAI', why: 'Start with a familiar hosted provider so the learner can anchor the rest of the model vocabulary to a real API ecosystem.' },
        { term: 'GPT (model family)', why: 'After the provider, the model family explains what kind of engine the application is actually selecting.' },
        { term: 'Chat model', why: 'Chat models are the baseline interaction pattern, so they set expectations for ordinary assistant-style request and response work.' },
        { term: 'Reasoning model', why: 'Reasoning models matter after chat models because they change the tradeoff from fast conversation toward deeper multi-step problem solving.' },
        { term: 'DeepSeek-R1', why: 'DeepSeek-R1 makes the reasoning-model idea concrete with an example learners may encounter when comparing cost and capability.' },
        { term: 'DeepSeek', why: 'Ending on the provider helps separate a specific reasoning model from the broader organization and model ecosystem behind it.' },
      ],
    },
    {
      id: 'claude-capability-ladder', title: 'Claude model ladder into coding work', icon: 'stairs', color: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), duration: '20 min',
      steps: [
        { term: 'Anthropic', why: 'Start with the provider because the learner needs to know whose model family and tooling choices are being discussed.' },
        { term: 'Claude (model family)', why: 'The family groups the tiers under one mental model before comparing individual speed and depth profiles.' },
        { term: 'Haiku', why: 'Haiku belongs early because it represents the fast, lightweight end of the ladder and sets a baseline for cheap routine work.' },
        { term: 'Sonnet', why: 'Sonnet is the middle capability point, where learners start seeing why many coding workflows choose balance over minimum latency.' },
        { term: 'Opus', why: 'Opus is introduced after the middle tier so its role as the expensive deep-work option is clear rather than assumed.' },
        { term: 'Claude Code', why: 'Claude Code shows how the model ladder becomes an actual coding harness with file access, tool use, and project context.' },
      ],
    },
    {
      id: 'retrieval-memory-stack', title: 'Retrieval memory for long-context work', icon: 'memory', color: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), duration: '20 min',
      steps: [
        { term: 'Embedding', why: 'Embeddings come first because retrieval systems need a way to turn meaning into searchable vectors before they can recall anything useful.' },
        { term: 'RAG', why: 'RAG uses those vectors to bring outside knowledge into a model session, making it the first complete pattern after embeddings.' },
        { term: 'Pinecone', why: 'Pinecone gives the abstract retrieval pattern an external managed database where those vectors can actually live.' },
        { term: 'Chroma', why: 'Chroma adds a local or developer-friendly alternative, helping learners compare managed retrieval with lighter-weight setups.' },
        { term: 'Context window', why: 'Context window matters after retrieval because it explains the hard limit that retrieved material still has to fit inside.' },
        { term: 'Token', why: 'Tokens are the unit that makes the context limit measurable, so they close the loop from search result to model input budget.' },
      ],
    },
    {
      id: 'orbit-agent-tool-loop', title: 'How Orbit agents use tools', icon: 'orbit', color: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), duration: '22 min',
      steps: [
        { term: 'Apollo', why: 'Apollo starts the path because it is Orbit\'s concrete bridge between user intent, project context, and executable agent work.' },
        { term: 'OrbitService', why: 'OrbitService belongs next because it explains the service layer Apollo uses before external tools enter the flow.' },
        { term: 'MCP (Model Context Protocol)', why: 'MCP shows the protocol boundary where Orbit-connected services become callable tools for an agent.' },
        { term: 'Tool use', why: 'Tool use is the visible behavior MCP enables, turning the agent from a text generator into a system that can inspect and act.' },
        { term: 'Function calling', why: 'Function calling explains the structured request shape behind many tool interactions, so learners can distinguish protocol from invocation.' },
        { term: 'Agentic loop', why: 'After individual calls, the agentic loop shows how observation, decision, action, and revision repeat during real work.' },
        { term: 'Token budget', why: 'Token budget closes the path by showing the resource pressure that can end or distort long-running agent work.' },
      ],
    },
    {
      id: 'coding-harness-landscape', title: 'Coding harness landscape', icon: 'terminal', color: (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'), duration: '22 min',
      steps: [
        { term: 'Codex CLI', why: 'Start with a terminal-native harness because it highlights direct project editing and command execution as the core workflow.' },
        { term: 'Claude Code', why: 'Claude Code provides a nearby comparison point, helping learners separate the coding-agent pattern from one provider\'s model choices.' },
        { term: 'Aider', why: 'Aider belongs next because it shows a Git-centered approach where the harness is tightly connected to patch review and commits.' },
        { term: 'Cline', why: 'Cline moves the same agent pattern into the editor, so learners see how tool access changes when work happens inside an IDE.' },
        { term: 'Cursor', why: 'Cursor broadens the view from one agent extension to an AI-first editor where chat, edits, and codebase search are integrated.' },
        { term: 'Windsurf', why: 'Windsurf is useful here because it sits close to Cursor while emphasizing more autonomous flow and project-level awareness.' },
        { term: 'Devin', why: 'Devin is the endpoint because it represents the more autonomous software-engineer-agent ambition beyond editor assistance.' },
      ],
    },
    {
      id: 'vibe-to-ui-deploy', title: 'From app prompt to hosted UI', icon: 'web_asset', color: (globalThis.orbitThemeColor?.('--theme-longtail-8faaa5432d') ?? 'var(--theme-longtail-8faaa5432d)'), duration: '25 min',
      steps: [
        { term: 'Bolt', why: 'Bolt starts the path as a prompt-to-app surface where learners can see an idea become runnable UI quickly.' },
        { term: 'Lovable', why: 'Lovable follows because it occupies the same generation space while pushing the learner to compare productized app-building workflows.' },
        { term: 'v0', why: 'v0 narrows the journey toward UI generation, making component structure and frontend polish the next focus.' },
        { term: 'shadcn/ui', why: 'shadcn/ui matters after v0 because generated interfaces often rely on reusable component systems rather than one-off markup.' },
        { term: 'Tailwind CSS', why: 'Tailwind explains the styling layer those component systems commonly use, so the learner can reason about generated visual changes.' },
        { term: 'Next.js', why: 'Next.js turns the generated UI into an application framework with routing, rendering, and deployment conventions.' },
        { term: 'Vercel', why: 'Vercel closes the loop by showing where a Next.js-based generated app can be previewed and shipped.' },
      ],
    },
    {
      id: 'running-your-first-local-model', title: 'Running Your First Local Model', icon: 'dns', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), duration: '20 min',
      steps: [
        { term: 'Ollama', why: 'Ollama is the easiest entry point - run it once and you have a local model responding to prompts without understanding the engine beneath.' },
        { term: 'llama.cpp', why: 'llama.cpp explains the engine Ollama is built on, revealing why local inference works on ordinary laptop hardware.' },
        { term: 'GGUF', why: 'GGUF is the file format you\'ll download - knowing it helps you choose the right quantization level for your machine.' },
        { term: 'Quantization', why: 'Quantization explains why a 70B model can fit on a laptop. It\'s the most important concept for anyone choosing between local model variants.' },
        { term: 'vLLM', why: 'vLLM is the production step up - once local testing works, vLLM shows how to serve the same model to multiple users efficiently.' },
        { term: 'Hugging Face', why: 'Hugging Face is where you find model files, compare variants, and read community benchmarks before committing to a local deployment.' },
      ],
    },
    {
      id: 'self-hosted-inference', title: 'Self-hosted inference tradeoffs', icon: 'developer_board', color: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), duration: '20 min',
      steps: [
        { term: 'Self-hosted inference', why: 'Start with the deployment choice, because every later term describes a consequence of owning the model runtime.' },
        { term: 'vLLM', why: 'vLLM is the production-serving answer once the learner moves beyond one local prompt at a time.' },
        { term: 'Memory bandwidth (in inference context)', why: 'Memory bandwidth matters immediately after serving because it often explains throughput limits better than raw compute does.' },
        { term: 'Quantization', why: 'Quantization is the practical lever for reducing bandwidth and memory pressure in a self-hosted setup.' },
        { term: 'Llama (model)', why: 'Llama gives the learner a widely supported open model family to evaluate against the serving stack.' },
        { term: 'Qwen', why: 'Qwen belongs after Llama because it broadens model selection to another strong open-weight family with different strengths.' },
      ],
    },
    {
      id: 'mobile-release-tracks', title: 'Mobile app release tracks', icon: 'phone_iphone', color: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), duration: '25 min',
      steps: [
        { term: 'Capacitor', why: 'Capacitor starts the path because it explains how a web app can become an installable mobile app shell.' },
        { term: 'WKWebView', why: 'WKWebView matters next because it is the iOS runtime surface that hybrid apps ultimately depend on.' },
        { term: 'React Native', why: 'React Native provides the nearby alternative, helping learners compare hybrid web shells with native-rendered app frameworks.' },
        { term: 'Expo', why: 'Expo belongs after React Native because it shows the managed workflow that simplifies builds and device testing.' },
        { term: 'Fastlane', why: 'Fastlane enters once there is a mobile app to ship, automating the signing and store-release chores that otherwise slow teams down.' },
        { term: 'TestFlight', why: 'TestFlight is the iOS beta lane, so it shows how a build reaches real testers before public release.' },
        { term: 'Play Store internal testing', why: 'The Android internal track completes the comparison by showing the parallel fast-feedback path for Google Play.' },
      ],
    },
    {
      id: 'frontend-edge-deploy', title: 'Frontend framework to edge hosting', icon: 'cloud_upload', color: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), duration: '20 min',
      steps: [
        { term: 'React', why: 'React is the component foundation, so the learner starts with the UI model that many modern frontend stacks share.' },
        { term: 'Next.js', why: 'Next.js adds routing, rendering, and production conventions on top of React, turning components into a deployable app.' },
        { term: 'Vercel', why: 'Vercel is introduced after Next.js because it is the most direct deployment target for that framework\'s conventions.' },
        { term: 'Netlify', why: 'Netlify gives the learner a second hosting model to compare, especially around static builds and serverless functions.' },
        { term: 'Cloudflare Pages', why: 'Cloudflare Pages expands the comparison to edge-network deployment and tight integration with Cloudflare\'s platform.' },
        { term: 'DNS', why: 'DNS belongs last because deployment is not truly reachable until a domain points users to the hosted application.' },
      ],
    },
    {
      id: 'container-backend-deploy', title: 'Containers to backend deployment', icon: 'deployed_code', color: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), duration: '25 min',
      steps: [
        { term: 'Linux', why: 'Linux starts the path because most containerized backend workloads ultimately run on Linux-based environments.' },
        { term: 'Docker', why: 'Docker gives the learner the packaging abstraction that makes those Linux workloads portable across machines and hosts.' },
        { term: 'Dockerfile', why: 'The Dockerfile is the recipe for the image, so it appears before multi-service orchestration or cloud deployment.' },
        { term: 'Docker Compose', why: 'Compose matters after a single image because real local backends often need an app plus databases or supporting services.' },
        { term: 'Kubernetes', why: 'Kubernetes shows the scaled orchestration version of the same container idea when one machine is no longer enough.' },
        { term: 'Railway', why: 'Railway brings the path back to a simpler hosted backend option for teams that want deployment without managing Kubernetes directly.' },
        { term: 'Render', why: 'Render closes the comparison with another managed platform that can host backend services and databases with less infrastructure overhead.' },
      ],
    },
    {
      id: 'visual-generation-pipeline', title: 'Image generation concepts and tools', icon: 'image', color: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), duration: '25 min',
      steps: [
        { term: 'DALL-E', why: 'DALL-E starts the path as a recognizable hosted image model, giving learners a concrete product before the underlying technique.' },
        { term: 'FLUX', why: 'FLUX follows because it introduces a strong modern image model outside the OpenAI-centered mental model.' },
        { term: 'Stable Diffusion', why: 'Stable Diffusion matters next because it anchors the open and highly customizable image-generation ecosystem.' },
        { term: 'ComfyUI', why: 'ComfyUI turns Stable Diffusion from a model name into a workflow builder where generation steps can be inspected and rewired.' },
        { term: 'Diffusion model', why: 'After seeing tools, the learner is ready for the shared generative technique that explains why these systems are related.' },
        { term: 'Latent space', why: 'Latent space belongs here because it explains where diffusion tools manipulate compressed visual meaning rather than raw pixels.' },
        { term: 'GAN', why: 'GAN closes the path as a contrast point, helping learners distinguish older adversarial generation from the diffusion approach.' },
      ],
    },
    {
      id: 'video-model-landscape', title: 'Video generation provider landscape', icon: 'movie', color: (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'), duration: '20 min',
      steps: [
        { term: 'Sora', why: 'Sora starts the path because it is a clear reference point for text-to-video expectations and OpenAI\'s media ambitions.' },
        { term: 'Veo', why: 'Veo follows as Google\'s major comparison point, making provider differences visible in the same video-generation category.' },
        { term: 'Imagen', why: 'Imagen appears after Veo because it links Google\'s image-generation lineage to its broader visual model ecosystem.' },
        { term: 'Google (AI)', why: 'Google is introduced here to connect the named models back to the provider platform and its surrounding tooling.' },
        { term: 'Gemini (model family)', why: 'Gemini matters after Google because learners will often see media tools bundled with or marketed alongside Gemini capabilities.' },
        { term: 'Transformer', why: 'Transformer closes the path by connecting video models back to the architecture family that also shaped modern language models.' },
      ],
    },
    {
      id: 'design-to-web-prototype', title: 'Design canvas to web prototype', icon: 'design_services', color: (globalThis.orbitThemeColor?.('--theme-longtail-8faaa5432d') ?? 'var(--theme-longtail-8faaa5432d)'), duration: '20 min',
      steps: [
        { term: 'Figma', why: 'Figma starts the path because most collaborative product design begins with shared screens, components, and visual decisions.' },
        { term: 'Spline', why: 'Spline adds 3D and interactive visual work, expanding the learner\'s idea of what can move from design into a web experience.' },
        { term: 'Framer', why: 'Framer matters after Spline because it turns design assets and interactions into a publishable prototype surface.' },
        { term: 'Webflow', why: 'Webflow shifts the journey from prototype feel toward production-like visual site building without hand coding every page.' },
        { term: 'Bubble', why: 'Bubble comes next because it adds application logic and data workflows beyond Webflow\'s site-first strengths.' },
        { term: 'Retool', why: 'Retool closes the path by showing a more operations-focused low-code endpoint for internal tools rather than public marketing pages.' },
      ],
    },
    {
      id: 'operations-automation-stack', title: 'Automating internal operations', icon: 'automation', color: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), duration: '18 min',
      steps: [
        { term: 'Retool', why: 'Retool starts the path because internal operations often need a usable interface before the workflow automation is refined.' },
        { term: 'Make (Integromat)', why: 'Make belongs next because it connects tools and data sources behind the interface without requiring custom glue code.' },
        { term: 'Zapier', why: 'Zapier gives the learner a simpler automation comparison point, especially for common SaaS-to-SaaS workflows.' },
        { term: 'Airtable', why: 'Airtable matters after automation because many no-code workflows need a flexible database-like source of truth.' },
        { term: 'Notion', why: 'Notion adds the documentation and knowledge-work layer teams often use alongside operational data.' },
        { term: 'Coda', why: 'Coda closes the path as another doc-app hybrid where tables, workflows, and team process can live together.' },
      ],
    },
    {
      id: 'design-tools-old-and-new', title: 'Design Tools Old and New', icon: 'draw', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), duration: '20 min',
      steps: [
        { term: 'Figma', why: 'Figma is the current collaborative design standard - understanding it gives you the baseline that AI-native tools are being compared against.' },
        { term: 'Sketch', why: 'Sketch shows where product design conventions came from before real-time collaboration became essential.' },
        { term: 'Penpot', why: 'Penpot matters as the open-source alternative, especially for teams where vendor lock-in or self-hosting is a concern.' },
        { term: 'v0', why: 'v0 is the first AI-native step - instead of drawing components, you describe them. This is where the design workflow starts to change fundamentally.' },
        { term: 'Claude Design', why: 'Claude Design extends the prompt-to-UI idea with Anthropic\'s model, showing how AI-native design tools are converging from different directions.' },
        { term: 'Stitch', why: 'Stitch represents Google\'s entry into AI-native design, completing the picture of how every major AI lab is approaching the design workflow problem.' },
      ],
    },
    {
      id: 'mobile-nocode-database', title: 'No-code app frontends and hosted data', icon: 'database', color: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), duration: '25 min',
      steps: [
        { term: 'Glide', why: 'Glide starts the path because it makes the spreadsheet-to-app idea easy to see before introducing more custom builders.' },
        { term: 'Adalo', why: 'Adalo follows because it gives a more app-builder-oriented comparison for mobile interfaces.' },
        { term: 'FlutterFlow', why: 'FlutterFlow matters next because it moves the learner closer to generated app code and production mobile patterns.' },
        { term: 'Firebase', why: 'Firebase is the first backend layer because many no-code mobile tools need authentication, realtime data, and storage quickly.' },
        { term: 'Supabase', why: 'Supabase gives the learner a Postgres-centered alternative to Firebase once data modeling and SQL compatibility matter more.' },
        { term: 'Convex', why: 'Convex adds a reactive backend option, helping learners compare database platforms by application behavior rather than branding.' },
        { term: 'PocketBase', why: 'PocketBase closes the path with a small self-contained backend option for simpler apps or prototypes.' },
      ],
    },
    {
      id: 'notebook-to-model-hub', title: 'Notebook experiments to model assets', icon: 'menu_book', color: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), duration: '10 min',
      steps: [
        { term: 'Jupyter', why: 'Jupyter starts the path because notebooks are the common workspace for exploratory code, data checks, and model experiments.' },
        { term: 'Google Colab', why: 'Colab follows because it gives the same notebook pattern hosted compute and easy sharing.' },
        { term: 'Hugging Face', why: 'Hugging Face belongs after hosted notebooks because learners often move from experiments to finding or publishing model assets there.' },
        { term: 'GGUF', why: 'GGUF matters once a model asset is selected, especially if the learner wants a local runnable artifact rather than only a hosted demo.' },
        { term: 'LM Studio', why: 'LM Studio closes the path by giving the downloaded model file a desktop environment for testing and serving locally.' },
      ],
    },
    {
      id: 'notebook-publishing-flow', title: 'Notebook results into shareable docs', icon: 'article', color: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), duration: '20 min',
      steps: [
        { term: 'Jupyter', why: 'Jupyter is the baseline because it combines code, output, and explanation in one artifact.' },
        { term: 'Marimo', why: 'Marimo follows because it reframes notebooks as reactive applications, which changes how results update and can be shared.' },
        { term: 'Observable', why: 'Observable belongs next because it shows a web-native notebook model aimed at interactive visualization and publishing.' },
        { term: 'Markdown', why: 'Markdown matters once results need to leave the notebook and become readable documentation.' },
        { term: 'MDX', why: 'MDX extends Markdown with interactive components, making it the natural bridge from static explanation to live web documentation.' },
        { term: 'React', why: 'React closes the path because MDX interactivity usually lands in a component-based frontend environment.' },
      ],
    },
    {
      id: 'collaboration-planning-lane', title: 'Planning and collaboration tools around code', icon: 'groups', color: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), duration: '25 min',
      steps: [
        { term: 'GitLab', why: 'GitLab starts the path as a repository and DevOps platform where code, review, and delivery can live together.' },
        { term: 'Bitbucket', why: 'Bitbucket follows to show another repository host, especially one learners may encounter in Atlassian-heavy teams.' },
        { term: 'Jira', why: 'Jira belongs after Bitbucket because it is where those teams often track the work connected to code changes.' },
        { term: 'Linear', why: 'Linear gives a modern planning comparison point, helping learners separate issue tracking needs from one vendor ecosystem.' },
        { term: 'Asana', why: 'Asana broadens the path from engineering tickets to cross-functional project coordination.' },
        { term: 'Trello', why: 'Trello closes the planning portion with a lightweight board metaphor that learners can contrast with structured issue trackers.' },
        { term: 'Slack', why: 'Slack is the endpoint because planning and code-review activity usually needs a notification and discussion channel.' },
        { term: 'Discord', why: 'Discord has become the async community layer for many developer teams and open source projects - knowing it alongside Slack completes the collaboration picture.' },
      ],
    },
    {
      id: 'qa-signal-lane', title: 'Automated quality signals before shipping', icon: 'fact_check', color: (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'), duration: '22 min',
      steps: [
        { term: 'QA Intelligence', why: 'QA Intelligence starts the path because Orbit needs to surface quality risk before a shipped prompt becomes a user-facing problem.' },
        { term: 'Universal QA', why: 'Universal QA follows because it turns that risk awareness into reusable checks across projects instead of one-off manual judgment.' },
        { term: 'Static analysis', why: 'Static analysis is the first general technique underneath those checks, catching problems before the code runs.' },
        { term: 'Linting', why: 'Linting is the first concrete static check, focused on style, suspicious patterns, and maintainability issues.' },
        { term: 'Type-checking', why: 'Type-checking belongs after linting because it validates deeper contracts between values, functions, and modules.' },
        { term: 'CI/CD', why: 'CI/CD is where those checks become repeatable gates instead of optional local habits.' },
        { term: 'GitHub Actions', why: 'GitHub Actions makes CI/CD concrete by showing one common place teams automate checks on commits and pull requests.' },
      ],
    },
    {
      id: 'windows-linux-shell-lane', title: 'Moving between Windows and Unix shells', icon: 'terminal', color: '#2E8A8A', duration: '22 min',
      steps: [
        { term: 'Windows', why: 'Windows starts the path because many learners begin with its filesystem, terminal defaults, and path conventions.' },
        { term: 'PowerShell', why: 'PowerShell is the native automation layer the learner meets first when running commands seriously on Windows.' },
        { term: 'Bash', why: 'Bash enters as the contrasting Unix shell, making command syntax and scripting assumptions visible.' },
        { term: 'WSL', why: 'WSL matters after Bash because it explains how Linux shell workflows can run inside a Windows development setup.' },
        { term: 'Linux', why: 'Linux gives WSL its operating-system context and prepares the learner for servers, containers, and common deployment environments.' },
        { term: 'macOS', why: 'macOS broadens the Unix-like development picture and explains why many shell conventions transfer across developer machines.' },
        { term: 'Zsh', why: 'Zsh closes the path because it is the default interactive shell many macOS users encounter after learning the Bash baseline.' },
      ],
    },
    {
      id: 'api-auth-traffic-lane', title: 'API traffic and authentication basics', icon: 'key', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), duration: '22 min',
      steps: [
        { term: 'API', why: 'API starts the path because the learner first needs to identify the boundary where one program asks another for data or action.' },
        { term: 'REST', why: 'REST gives that boundary a common design style, making endpoints, resources, and verbs easier to reason about.' },
        { term: 'HTTP/HTTPS', why: 'HTTP/HTTPS belongs next because REST traffic needs a transport layer with methods, headers, status codes, and security expectations.' },
        { term: 'CORS', why: 'CORS matters once browser-based requests enter the picture, because it explains why a correct API can still be blocked by policy.' },
        { term: 'OAuth', why: 'OAuth is introduced after traffic mechanics because many APIs need delegated access rather than simple anonymous calls.' },
        { term: 'JWT', why: 'JWT follows OAuth because tokens are a common way delegated identity and authorization claims move through API systems.' },
        { term: 'Session', why: 'Session closes the path by contrasting token-based calls with server-tracked login state that shapes real user authentication flows.' },
      ],
    },
    {
      id: 'secret-to-least-privilege', title: 'From secret to least privilege', icon: 'lock', color: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), duration: '25 min',
      steps: [
        { term: 'Secret', why: 'Begin with the broad idea of a secret so the learner can recognize many sensitive values before focusing on one credential format.' },
        { term: 'API key', why: 'An API key makes the abstract risk concrete: it shows how a secret authenticates a machine-to-machine request and can carry real cost or access.' },
        { term: 'Environment variable', why: 'Environment variables introduce a practical way to deliver configuration at runtime without copying credentials into tracked source files.' },
        { term: '.gitignore', why: 'The ignore file establishes a repository boundary before the learner sees the harder lesson that prevention only works before a secret is committed.' },
        { term: 'Git history', why: 'Git history exposes why deletion is not erasure, making the persistence of an accidental commit visible before incident response begins.' },
        { term: 'Revoke', why: 'Revocation comes first in response because an exposed credential must be made unusable before cleanup and replacement can be trusted.' },
        { term: 'Rotation', why: 'Rotation follows revocation by showing how to restore the access that is still needed with a fresh value and a controlled cutover.' },
        { term: 'Vault', why: 'Once the replacement exists, a Vault gives it a deliberate home instead of moving the same secret back into source files or chat.' },
        { term: 'Least privilege', why: 'Least privilege closes the loop by reducing what the next credential can reach, limiting the blast radius when prevention or handling fails.' },
      ],
    },
  ];

  let atlasMissingTermsWarned = false;

  // -- Learning-path persistence (localStorage, parse-safe) ─────
  const LS_ATLAS_ACTIVE = 'orbit-atlas-active-path';
  const LS_ATLAS_DONE = 'orbit-atlas-completed-paths';
  const LS_LPS_GROUPS = 'orbit-atlas-lps-groups';
  const LS_LPS_COLLAPSED = 'orbit-atlas-lps-collapsed';

  // Sidebar group collapse state — a single JSON object keyed by lowercase
  // group slug. Absent key ⇒ open (default). Search-driven collapse is
  // display-only and never written here.
  function lpsGroupSlug(group) {
    return String(group || '').toLowerCase();
  }
  function lpsReadGroupState() {
    try {
      return JSON.parse(window.localStorage.getItem(LS_LPS_GROUPS) || '{}') || {};
    } catch (_e) { return {}; }
  }
  function lpsWriteGroupState(state) {
    try {
      window.localStorage.setItem(LS_LPS_GROUPS, JSON.stringify(state || {}));
    } catch (_e) { /* ignore */ }
  }
  function lpsReadCollapsed() {
    try {
      return window.localStorage.getItem(LS_LPS_COLLAPSED) === 'true';
    } catch (_e) { return false; }
  }
  function lpsWriteCollapsed(collapsed) {
    try {
      window.localStorage.setItem(LS_LPS_COLLAPSED, collapsed ? 'true' : 'false');
    } catch (_e) { /* ignore */ }
  }

  function atlasReadActivePath() {
    try {
      const raw = window.localStorage.getItem(LS_ATLAS_ACTIVE);
      if (!raw) return null;
      const p = JSON.parse(raw);
      if (p && typeof p.pathId === 'string' && typeof p.stepIndex === 'number') return p;
      return null;
    } catch (_e) { return null; }
  }
  function atlasWriteActivePath(pathId, stepIndex) {
    try {
      window.localStorage.setItem(LS_ATLAS_ACTIVE,
        JSON.stringify({ pathId: pathId, stepIndex: stepIndex }));
    } catch (_e) { /* quota / disabled */ }
  }
  function atlasClearActivePath() {
    try { window.localStorage.removeItem(LS_ATLAS_ACTIVE); } catch (_e) { /* ignore */ }
  }
  function atlasReadCompleted() {
    try {
      const raw = window.localStorage.getItem(LS_ATLAS_DONE);
      const a = raw ? JSON.parse(raw) : [];
      return Array.isArray(a) ? a : [];
    } catch (_e) { return []; }
  }
  function atlasAddCompleted(pathId) {
    try {
      const a = atlasReadCompleted();
      if (a.indexOf(pathId) === -1) {
        a.push(pathId);
        window.localStorage.setItem(LS_ATLAS_DONE, JSON.stringify(a));
      }
    } catch (_e) { /* ignore */ }
  }

  let _atlas = null;   // live atlas state, null when not mounted

  function atlasComputeLayout() {
    return computeAtlasLayout(G.getEntries(), {
      groupByCategory: G.groupByCategory,
      catMeta, entryId, entryRelated,
      getEntryByTerm: G.getEntryByTerm,
    });
  }

  // ─── Learning Path classification ────────────────────────────────────────
  // group: 'Foundations' | 'Agents' | 'Hosting' | 'Frontend' |
  //        'Media' | 'Process' | 'Advanced'
  // difficulty: 'f' (foundational) | 'i' (intermediate) | 'a' (advanced)
  //
  // Keys are path IDs from ATLAS_PATHS / atlasResolvePaths(). Edit this table
  // to reclassify a path without touching path definitions or localStorage
  // keys. The sidebar groups, orders, and badges paths entirely from here.
  const LPS_CLASSIFICATION = {
    'git-first-sync':                 { group: 'Foundations', difficulty: 'f', starter: true },
    'branch-to-review':               { group: 'Process',     difficulty: 'i' },
    'ai-provider-model-choice':       { group: 'Foundations', difficulty: 'f' },
    'claude-capability-ladder':       { group: 'Foundations', difficulty: 'i' },
    'retrieval-memory-stack':         { group: 'Advanced',    difficulty: 'a' },
    'orbit-agent-tool-loop':          { group: 'Agents',      difficulty: 'i' },
    'coding-harness-landscape':       { group: 'Agents',      difficulty: 'i' },
    'vibe-to-ui-deploy':              { group: 'Frontend',    difficulty: 'i' },
    'running-your-first-local-model': { group: 'Hosting',     difficulty: 'i' },
    'self-hosted-inference':          { group: 'Advanced',    difficulty: 'a' },
    'mobile-release-tracks':          { group: 'Process',     difficulty: 'i' },
    'frontend-edge-deploy':           { group: 'Hosting',     difficulty: 'i' },
    'container-backend-deploy':       { group: 'Hosting',     difficulty: 'i' },
    'visual-generation-pipeline':     { group: 'Media',       difficulty: 'i' },
    'video-model-landscape':          { group: 'Media',       difficulty: 'i' },
    'design-to-web-prototype':        { group: 'Frontend',    difficulty: 'i' },
    'operations-automation-stack':    { group: 'Process',     difficulty: 'i' },
    'design-tools-old-and-new':       { group: 'Frontend',    difficulty: 'f' },
    'mobile-nocode-database':         { group: 'Frontend',    difficulty: 'i' },
    'notebook-to-model-hub':          { group: 'Process',     difficulty: 'i' },
    'notebook-publishing-flow':       { group: 'Process',     difficulty: 'i' },
    'collaboration-planning-lane':    { group: 'Process',     difficulty: 'f' },
    'qa-signal-lane':                 { group: 'Process',     difficulty: 'i' },
    'windows-linux-shell-lane':       { group: 'Foundations', difficulty: 'f' },
    'api-auth-traffic-lane':          { group: 'Foundations', difficulty: 'i' },
    'secret-to-least-privilege':       { group: 'Foundations', difficulty: 'f' },
  };
  // Fixed render order for the topic groups in the sidebar.
  const LPS_GROUP_ORDER = [
    'Foundations', 'Agents', 'Hosting', 'Frontend', 'Media', 'Process', 'Advanced',
  ];
  let lpsClassWarned = false;
  // ─────────────────────────────────────────────────────────────────────────

  function atlasResolvePaths() {
    const all = G.getEntries();
    const missing = [];
    const exempt = { 'Claude Design': true, Stitch: true };
    const paths = ATLAS_PATHS.map(function (p) {
      const steps = [];
      let available = true;
      p.steps.forEach(function (s) {
        const e = all.find(function (x) { return x.term === s.term; });
        if (e) steps.push({ term: s.term, why: s.why, slug: entryId(e), entry: e });
        else if (!exempt[s.term]) {
          available = false;
          missing.push(p.title + ': ' + s.term);
        }
      });
      return {
        id: p.id, title: p.title, icon: p.icon, color: p.color,
        steps: steps, total: p.steps.length, available: available,
      };
    });
    if (missing.length && !atlasMissingTermsWarned) {
      atlasMissingTermsWarned = true;
      console.warn('[atlas] unresolved learning path terms:', missing.join('; '));
    }
    // Merge centralized group / difficulty classification onto each path.
    const unclassified = [];
    const merged = paths.map(function (p) {
      const cls = LPS_CLASSIFICATION[p.id];
      if (!cls) unclassified.push(p.id);
      return Object.assign({}, p, cls || { group: 'Foundations', difficulty: 'f' });
    });
    if (unclassified.length && !lpsClassWarned) {
      lpsClassWarned = true;
      console.warn('[atlas] paths missing LPS_CLASSIFICATION entry:',
        unclassified.join(', '));
    }
    return merged;
  }
  function atlasPathById(id) {
    return (_atlas && _atlas.paths || []).filter(function (p) { return p.id === id; })[0] || null;
  }

  // ── SVG ──────────────────────────────────────────────────────
  // ════════════════════════════════════════════════════════════
  //  Learning Paths sidebar — persistent collapsible left rail
  // ════════════════════════════════════════════════════════════

  // Removes any rail tooltip currently parented to <body>.
  function lpsRemoveTooltip() {
    const all = document.querySelectorAll('.gx-lps-tooltip');
    for (let i = 0; i < all.length; i++) all[i].remove();
  }

  // Enriches the resolved paths with per-render progress state.
  // inProgress = step number (1-based) when this path is the active,
  // not-yet-completed path; null otherwise.
  function atlasSidebarModel() {
    const paths = (_atlas && _atlas.paths) || [];
    const active = atlasReadActivePath();
    const completed = atlasReadCompleted();
    const enriched = paths.map(function (p) {
      const isDone = completed.indexOf(p.id) !== -1;
      const onActive = !!(active && active.pathId === p.id);
      return {
        path: p,
        done: isDone,
        inProgress: (onActive && !isDone) ? (active.stepIndex + 1) : null,
      };
    });
    return { enriched: enriched };
  }

  // Inline three-bar difficulty widget. Bars are 2.5px wide with a 2px
  // gap; filled bars are 7px tall in the difficulty color, unfilled bars
  // are 4px tall in the border color.
  function atlasDifficultyBarsSvg(diff) {
    const HEIGHTS = { f: [7, 4, 4], i: [7, 7, 4], a: [7, 7, 7] };
    const COLORS = { f: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), i: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), a: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)') };
    const hs = HEIGHTS[diff] || HEIGHTS.f;
    const col = COLORS[diff] || COLORS.f;
    let bars = '';
    hs.forEach(function (h, i) {
      const x = i * 4.5;
      const y = 7 - h;
      const fill = h === 7 ? col : (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)');
      bars += '<rect x="' + x + '" y="' + y + '" width="2.5" height="' + h +
        '" rx="1" fill="' + fill + '"/>';
    });
    return '<svg class="gx-lps-diff" width="11.5" height="7" ' +
      'viewBox="0 0 11.5 7" aria-hidden="true">' + bars + '</svg>';
  }

  // Expanded-view path card.
  function atlasPathCardHtml(x) {
    const p = x.path;
    const color = p.color || (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)');
    const total = p.total;
    const unavail = !p.available;
    let cls = 'gx-lps-card';
    if (unavail) cls += ' gx-lps-card--unavail';
    const startChip = p.starter
      ? '<span class="gx-lps-chip-start">★ START</span>' : '';
    const path = p;
    const durationLabel = path.duration || `${total} minutes`;
    const durationText = path.duration || `~${total} min`;
    const captionHtml = `${total} steps · <span style="white-space: nowrap" aria-label="${durationLabel}">${durationText}</span>`;
    let meta = atlasDifficultyBarsSvg(p.difficulty) +
      `<span class="gx-lps-card-count">${captionHtml}</span>`;
    let progBar = '';
    if (x.inProgress != null) {
      meta += '<span class="gx-lps-chip-prog">' + x.inProgress + '/' + total + '</span>';
      const pct = Math.max(0, Math.min(100, Math.round((x.inProgress / total) * 100)));
      progBar = '<div class="gx-lps-prog-bar">' +
        '<div class="gx-lps-prog-fill" style="width:' + pct + '%"></div></div>';
    }
    return '<button class="' + cls + '" data-path-id="' + escapeHtml(p.id) + '" style="--path:' + color + '"' +
      (unavail ? ' disabled aria-disabled="true"' : '') + '>' +
      '<span class="gx-lps-icon-tile" style="background:' + hexToSoft(color) + '">' +
        '<span class="material-symbols-rounded" style="color:' + color +
        ';font-size:14px">' + escapeHtml(p.icon) + '</span></span>' +
      '<span class="gx-lps-card-body">' +
        '<span class="gx-lps-card-title">' + startChip +
          '<span class="gx-lps-card-titletext">' + escapeHtml(p.title) + '</span>' +
        '</span>' +
        '<span class="gx-lps-card-meta">' + meta + '</span>' +
        progBar +
      '</span></button>';
  }

  // Collapsed-rail icon button.
  function atlasRailIconHtml(x) {
    const p = x.path;
    const color = p.color || (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)');
    const meta = (p.group || '') + ' · ' + p.total + ' steps · ~' + p.total + ' min';
    let badges = '';
    if (p.starter) badges += '<span class="gx-lps-badge-star">★</span>';
    if (x.inProgress != null) badges += '<span class="gx-lps-badge-prog"></span>';
    return '<button class="gx-lps-rail-icon" data-path-id="' + escapeHtml(p.id) + '"' +
      ' data-tip="' + escapeHtml(p.title) + '"' +
      ' data-tip-meta="' + escapeHtml(meta) + '"' +
      ' style="--path-color:' + color + '"' +
      (!p.available ? ' disabled aria-disabled="true"' : '') + '>' +
      '<span class="material-symbols-rounded" style="color:' + color +
      ';font-size:15px">' + escapeHtml(p.icon) + '</span>' + badges + '</button>';
  }

  // Expanded-view header (route lockup + count + search row).
  function atlasSidebarHeaderHtml(total) {
    return '<div class="gx-lps-header">' +
        '<span class="material-symbols-rounded gx-lps-hicon">route</span>' +
        '<span class="gx-lps-htitle">Learning Paths</span>' +
        '<span class="gx-lps-hcount">' + total + '</span>' +
        '<button class="gx-lps-bookmarks" aria-label="Saved paths">' +
          '<span class="material-symbols-rounded">bookmarks</span></button>' +
        '<button class="gx-lps-collapse-btn" id="gx-lps-collapse-btn" ' +
          'aria-label="Collapse sidebar">' +
          '<span class="material-symbols-rounded" style="transform:scaleX(-1)">' +
          'menu_open</span></button>' +
      '</div>' +
      '<div class="gx-lps-search-row">' +
        '<span class="material-symbols-rounded">search</span>' +
        '<input type="text" id="gx-lps-search" placeholder="Search paths…" ' +
        'autocomplete="off" />' +
      '</div>';
  }

  // Expanded-view list: in-progress group (always open) + topic groups.
  function atlasSidebarListHtml() {
    const model = atlasSidebarModel();
    const groupState = lpsReadGroupState();
    let html = '';
    const inProg = model.enriched.filter(function (x) { return x.inProgress != null; });
    if (inProg.length) {
      html += '<div class="gx-lps-group gx-lps-group--inprog" data-open="true">' +
        '<div class="gx-lps-group-hdr gx-lps-group-hdr--inprog">' +
          '<span class="material-symbols-rounded gx-lps-inprog-ico">play_circle</span>' +
          '<span class="gx-lps-group-label">In progress</span>' +
          '<span class="gx-lps-group-count">' + inProg.length + '</span>' +
        '</div>' +
        '<div class="gx-lps-group-items">' +
          inProg.map(atlasPathCardHtml).join('') +
        '</div></div>';
    }
    LPS_GROUP_ORDER.forEach(function (group) {
      const items = model.enriched.filter(function (x) {
        return x.path.group === group && x.inProgress == null;
      });
      if (!items.length) return;
      const slug = lpsGroupSlug(group);
      const open = groupState[slug] !== false;
      html += '<div class="gx-lps-group" data-group="' + escapeHtml(slug) +
        '" data-open="' + (open ? 'true' : 'false') + '">' +
        '<button class="gx-lps-group-hdr" type="button">' +
          '<span class="material-symbols-rounded gx-lps-chevron">' +
          (open ? 'expand_more' : 'chevron_right') + '</span>' +
          '<span class="gx-lps-group-label">' + escapeHtml(group) + '</span>' +
          '<span class="gx-lps-group-count">' + items.length + '</span>' +
        '</button>' +
        '<div class="gx-lps-group-items">' +
          items.map(atlasPathCardHtml).join('') +
        '</div></div>';
    });
    return html;
  }

  // Collapsed-rail content: in-progress icons first, then one divider
  // before each non-empty topic group (no leading divider), then icons.
  // Rail visibility never depends on expanded-view group-collapse state.
  function atlasSidebarRailHtml() {
    const model = atlasSidebarModel();
    let html = '';
    let rendered = false;
    model.enriched.filter(function (x) { return x.inProgress != null; })
      .forEach(function (x) { html += atlasRailIconHtml(x); rendered = true; });
    LPS_GROUP_ORDER.forEach(function (group) {
      const items = model.enriched.filter(function (x) {
        return x.path.group === group && x.inProgress == null;
      });
      if (!items.length) return;
      if (rendered) html += '<div class="gx-lps-rail-divider"></div>';
      items.forEach(function (x) { html += atlasRailIconHtml(x); });
      rendered = true;
    });
    return html;
  }

  // Builds the full sidebar shell once on atlas load. Both the expanded
  // tree and the collapsed rail are mounted simultaneously; the
  // data-collapsed attribute drives which one is visible.
  function atlasRenderPathsSidebar() {
    const host = document.getElementById('gx-atlas-paths-sidebar');
    if (!host || !_atlas) return;
    lpsRemoveTooltip();
    const collapsed = lpsReadCollapsed();
    const total = (_atlas.paths || []).length;
    host.innerHTML =
      '<div class="gx-lps" id="gx-lps" data-collapsed="' +
        (collapsed ? 'true' : 'false') + '">' +
        '<div class="gx-lps-expanded">' +
          atlasSidebarHeaderHtml(total) +
          '<div class="gx-lps-list" id="gx-lps-list">' +
            atlasSidebarListHtml() +
          '</div>' +
        '</div>' +
        '<div class="gx-lps-rail-wrap">' +
          '<button class="gx-lps-expand-btn" id="gx-lps-expand-btn" ' +
            'aria-label="Expand sidebar">' +
            '<span class="material-symbols-rounded">menu_open</span></button>' +
          '<div class="gx-lps-rail" id="gx-lps-rail">' +
            atlasSidebarRailHtml() +
          '</div>' +
        '</div>' +
      '</div>';
    atlasHighlightActivePath();
  }

  // Updates the active-path highlight in both views without re-rendering.
  function atlasHighlightActivePath() {
    const host = document.getElementById('gx-atlas-paths-sidebar');
    if (!host) return;
    const active = atlasReadActivePath();
    const activeId = active ? active.pathId : null;
    host.querySelectorAll('.gx-lps-card').forEach(function (el) {
      el.classList.toggle('gx-lps-card--active',
        el.getAttribute('data-path-id') === activeId);
    });
    host.querySelectorAll('.gx-lps-rail-icon').forEach(function (el) {
      el.classList.toggle('gx-lps-rail-icon--active',
        el.getAttribute('data-path-id') === activeId);
    });
  }

  // Re-renders only the list and rail contents (not the sidebar shell),
  // so collapse / expand / tooltip listeners survive untouched.
  function atlasRefreshPathsSidebar() {
    if (!_atlas) return;
    lpsRemoveTooltip();
    const list = document.getElementById('gx-lps-list');
    const rail = document.getElementById('gx-lps-rail');
    if (list) list.innerHTML = atlasSidebarListHtml();
    if (rail) rail.innerHTML = atlasSidebarRailHtml();
    atlasHighlightActivePath();
    // Re-apply any active search filter to the freshly rendered list.
    const search = document.getElementById('gx-lps-search');
    if (search && search.value.trim()) atlasApplySidebarSearch(search.value);
  }

  function atlasShellHtml(layout, paths) {
    void paths;
    return '<div class="gx-atlas">' +
      '<div class="gx-atlas-header">' +
        '<button class="gx-atlas-back" id="gx-atlas-back" aria-label="Back to Mission Control">' +
        '<span class="material-symbols-rounded">arrow_back</span></button>' +
        '<span class="gx-atlas-title">Learning Atlas</span>' +
        '<div class="gx-atlas-search">' +
        '<span class="material-symbols-rounded">search</span>' +
        '<input type="text" id="gx-atlas-search-input" autocomplete="off" ' +
        'placeholder="Search ' + layout.nodes.length + ' terms…" />' +
        '</div>' +
        '<button class="gx-atlas-listbtn" id="gx-atlas-list">' +
        '<span class="material-symbols-rounded">view_list</span> List view</button>' +
        '<button class="gx-atlas-guidebtn" id="gx-atlas-guide" title="How Orbit Works">' +
        '<span class="material-symbols-rounded">auto_stories</span> How Orbit Works</button>' +
      '</div>' +
      '<div id="gx-atlas-strip"></div>' +
      '<div class="gx-atlas-body">' +
        '<div id="gx-atlas-paths-sidebar"></div>' +
        '<div class="gx-atlas-mapwrap" id="gx-atlas-mapwrap">' +
          buildAtlasSvg(layout) +
          '<div class="gx-atlas-zoom">' +
          '<button id="gx-atlas-zin" aria-label="Zoom in"><span class="material-symbols-rounded">zoom_in</span></button>' +
          '<button id="gx-atlas-zfit" aria-label="Fit to screen"><span class="material-symbols-rounded">fit_screen</span></button>' +
          '<button id="gx-atlas-zout" aria-label="Zoom out"><span class="material-symbols-rounded">zoom_out</span></button>' +
          '</div>' +
          '<div class="gx-atlas-rndpill"><span class="material-symbols-rounded">shuffle</span>Random · R</div>' +
        '</div>' +
        '<div class="gx-atlas-side" id="gx-atlas-side"></div>' +
      '</div></div>';
  }

  function _atlasHasSeenWelcome() {
    try { return localStorage.getItem('orbit-atlas-welcome-seen') === '1'; } catch (_e) { return false; }
  }

  function _atlasMarkWelcomeSeen() {
    try { localStorage.setItem('orbit-atlas-welcome-seen', '1'); } catch (_e) { /* ignore */ }
  }

  function _maybeShowAtlasWelcome() {
    if (_atlasHasSeenWelcome()) return;
    _showAtlasWelcomeModal();
  }

  function _showAtlasWelcomeModal() {
    document.getElementById('atlas-welcome-modal')?.remove();

    const overlay = document.createElement('div');
    overlay.id = 'atlas-welcome-modal';
    overlay.style.cssText = `
      position:fixed;inset:0;z-index:99998;
      background:rgba(42,33,23,0.55);
      display:flex;align-items:center;justify-content:center;
      backdrop-filter:blur(2px);
    `;

    const card = document.createElement('div');
    card.style.cssText = `
      background:var(--parchment-background);border-radius:14px;padding:28px 32px;
      max-width:460px;width:90vw;
      box-shadow:0 20px 60px rgba(0,0,0,0.3);font-family:inherit;
    `;
    card.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px">
        <span class="material-symbols-outlined"
          style="font-size:22px;color:var(--parchment-amber)">travel_explore</span>
        <h2 style="margin:0;font-size:18px;font-weight:800;color:var(--theme-longtail-b34f7487f5)">
          Welcome to the Learning Atlas
        </h2>
      </div>
      <p style="margin:0 0 12px;font-size:13px;color:var(--theme-longtail-f35e93d5dc);line-height:1.6">
        The Atlas is a visual map of every concept Orbit works with -
        organized into clusters by topic. Each bubble is a term you'll
        encounter while building with AI agents.
      </p>
      <p style="margin:0 0 12px;font-size:13px;color:var(--theme-longtail-f35e93d5dc);line-height:1.6">
        <strong style="color:var(--theme-longtail-b34f7487f5)">Click any bubble</strong> to read its definition.
        <strong style="color:var(--theme-longtail-b34f7487f5)">Click a cluster</strong> to zoom in and explore.
        Terms you've visited are tracked in your Reading List.
      </p>
      <p style="margin:0 0 20px;font-size:13px;color:var(--theme-longtail-f35e93d5dc);line-height:1.6">
        Learning Paths on the left guide you through concepts in structured order -
        follow one to build up your understanding step by step.
      </p>
      <button id="atlas-welcome-dismiss"
        style="width:100%;padding:11px 20px;background:var(--parchment-amber);color:var(--theme-longtail-0d3e22a3db);
        border:none;border-radius:8px;font-size:14px;font-weight:700;
        cursor:pointer;font-family:inherit">
        Explore the Atlas &rarr;
      </button>
    `;

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    document.getElementById('atlas-welcome-dismiss').onclick = function () {
      _atlasMarkWelcomeSeen();
      overlay.style.opacity = '0';
      overlay.style.transition = 'opacity 0.2s';
      setTimeout(function () { overlay.remove(); }, 200);
    };
  }

  // ── Render + wiring ──────────────────────────────────────────
  function renderAtlasMode() {
    injectStyles();
    const shell = document.getElementById('atlas-mode-shell');
    if (!shell || !G) return;
    loadPersisted();
    const layout = atlasComputeLayout();
    _atlas = {
      layout: layout,
      paths: atlasResolvePaths(),
      selectedSlug: null,
      hoveredSlug: null,
      vb: { x: 0, y: 0, w: ATLAS_W, h: ATLAS_H },
      initVb: { x: 0, y: 0, w: ATLAS_W, h: ATLAS_H },
      suppressClick: false,
      pulseTimer: null,
      search: '',
      pathMode: null,
    };
    shell.innerHTML = atlasShellHtml(layout, _atlas.paths);
    atlasRenderPathsSidebar();
    atlasWire();
    atlasApplyViewBox();
    _maybeShowAtlasWelcome();

    let initSlug = null;
    try {
      const m = /^#atlas:(.+)$/.exec(location.hash || '');
      if (m) initSlug = decodeURIComponent(m[1]);
    } catch (_e) { /* ignore */ }
    if (initSlug && layout.nodeBySlug[initSlug]) {
      atlasSelect(initSlug, { center: true });
    } else {
      atlasRenderSide();
      atlasUpdateHash();
    }
    // Map-ready hook — resume an in-progress learning path silently
    // once the Atlas container has mounted. rAF, not setTimeout.
    requestAnimationFrame(atlasMaybeResumePath);
  }

  function atlasWire() {
    const svg = document.getElementById('gx-atlas-svg');
    const mapwrap = document.getElementById('gx-atlas-mapwrap');
    const side = document.getElementById('gx-atlas-side');

    document.getElementById('gx-atlas-back').onclick = function () {
      if (typeof window.exitAtlasMode === 'function') window.exitAtlasMode();
    };
    document.getElementById('gx-atlas-list').onclick = function () {
      if (typeof window.exitAtlasMode === 'function') window.exitAtlasMode();
      openGlossaryModal();
    };
    document.getElementById('gx-atlas-guide').onclick = function () {
      if (typeof window._convIntroShow === 'function') window._convIntroShow();
    };
    const searchInput = document.getElementById('gx-atlas-search-input');
    searchInput.addEventListener('input', function () {
      atlasApplySearch(searchInput.value);
    });

    document.getElementById('gx-atlas-zin').onclick = function () {
      atlasZoomTo(_atlas.vb.w * 0.8, _atlas.vb.x + _atlas.vb.w / 2, _atlas.vb.y + _atlas.vb.h / 2);
    };
    document.getElementById('gx-atlas-zout').onclick = function () {
      atlasZoomTo(_atlas.vb.w / 0.8, _atlas.vb.x + _atlas.vb.w / 2, _atlas.vb.y + _atlas.vb.h / 2);
    };
    document.getElementById('gx-atlas-zfit').onclick = atlasFitScreen;

    svg.addEventListener('click', function (ev) {
      if (!_atlas || _atlas.suppressClick) return;
      const c = ev.target.closest && ev.target.closest('.gx-atlas-node');
      if (!c) {
        // A category circle or title focuses that category's lines; clicking
        // it again, or empty map, shows everything again.
        const cat = ev.target.closest && ev.target.closest('.gx-atlas-cluster, .gx-atlas-cluster-label');
        atlasFocusCluster(svg, _atlas.layout, cat ? Number(cat.getAttribute('data-cluster')) : null);
        return;
      }
      const slug = c.getAttribute('data-slug');
      if (_atlas.pathMode) {
        // In a path: clicking a path node jumps to that step.
        const path = atlasPathById(_atlas.pathMode.pathId);
        if (path) {
          for (let i = 0; i < path.steps.length; i++) {
            if (path.steps[i].slug === slug) { enterPathMode(path.id, i); break; }
          }
        }
        return;
      }
      atlasSelect(slug, {});
    });
    svg.addEventListener('mouseover', function (ev) {
      const c = ev.target.closest && ev.target.closest('.gx-atlas-node');
      if (!c || !_atlas) return;
      const slug = c.getAttribute('data-slug');
      _atlas.hoveredSlug = slug;
      // Don't resize on hover in path mode — path nodes carry their
      // own sizing (active 13 / path 9 / dimmed 5.5).
      if (!_atlas.pathMode && slug !== _atlas.selectedSlug) c.setAttribute('r', '8');
      const nd = _atlas.layout.nodeBySlug[slug];
      if (nd) atlasShowTip(c, nd.entry);
    });
    svg.addEventListener('mouseout', function (ev) {
      const c = ev.target.closest && ev.target.closest('.gx-atlas-node');
      if (!c || !_atlas) return;
      const slug = c.getAttribute('data-slug');
      if (!_atlas.pathMode && slug !== _atlas.selectedSlug) c.setAttribute('r', '5.5');
      if (_atlas.hoveredSlug === slug) _atlas.hoveredSlug = null;
      atlasHideTip();
    });

    mapwrap.addEventListener('wheel', function (ev) {
      if (!_atlas) return;
      ev.preventDefault();
      atlasHideTip();
      const a = atlasClientToSvg(ev.clientX, ev.clientY);
      atlasZoomTo(_atlas.vb.w * (ev.deltaY < 0 ? 0.85 : 1 / 0.85), a.x, a.y);
    }, { passive: false });

    mapwrap.addEventListener('mousedown', function (ev) {
      if (ev.button !== 0 || !_atlas) return;
      atlasHideTip();
      const rect = svg.getBoundingClientRect();
      const vb0 = { x: _atlas.vb.x, y: _atlas.vb.y };
      const scale = Math.min(rect.width / _atlas.vb.w, rect.height / _atlas.vb.h) || 1;
      const px0 = ev.clientX, py0 = ev.clientY;
      _atlas.suppressClick = false;
      function mv(e2) {
        const ddx = e2.clientX - px0, ddy = e2.clientY - py0;
        if (Math.abs(ddx) > 4 || Math.abs(ddy) > 4) _atlas.suppressClick = true;
        _atlas.vb.x = vb0.x - ddx / scale;
        _atlas.vb.y = vb0.y - ddy / scale;
        atlasClampViewBox();
        atlasApplyViewBox();
      }
      function up() {
        document.removeEventListener('mousemove', mv);
        document.removeEventListener('mouseup', up);
        setTimeout(function () { if (_atlas) _atlas.suppressClick = false; }, 0);
      }
      document.addEventListener('mousemove', mv);
      document.addEventListener('mouseup', up);
    });

    side.addEventListener('click', atlasSideClick);

    // Strip is the persistent host for the Mode B path header +
    // stepper. One delegated listener survives every innerHTML swap.
    const strip = document.getElementById('gx-atlas-strip');
    if (strip) strip.addEventListener('click', atlasStripClick);

    atlasWirePathsSidebar();
  }

  // ── Selection ────────────────────────────────────────────────
  function atlasNodeEl(slug) {
    const svg = document.getElementById('gx-atlas-svg');
    if (!svg) return null;
    return svg.querySelector('.gx-atlas-node[data-slug="' + (window.CSS && CSS.escape
      ? CSS.escape(slug) : slug) + '"]');
  }

  function atlasSetNodeVisual(slug, selected) {
    const c = atlasNodeEl(slug);
    if (!c || !_atlas) return;
    const node = _atlas.layout.nodeBySlug[slug];
    if (selected) {
      c.setAttribute('r', '11');
      c.style.setProperty('fill', node ? node.cluster.color : (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'));
    } else {
      c.setAttribute('r', slug === _atlas.hoveredSlug ? '8' : '5.5');
      c.style.setProperty('fill', (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'));
    }
  }

  function atlasDrawSelectedEdges() {
    const g = document.getElementById('gx-atlas-sel-edges');
    if (!g || !_atlas) return;
    const node = _atlas.selectedSlug && _atlas.layout.nodeBySlug[_atlas.selectedSlug];
    if (!node) { g.innerHTML = ''; return; }
    const rel = entryRelated(node.entry) || [];
    let html = '';
    rel.forEach(function (name) {
      const t = G.getEntryByTerm(name);
      if (!t) return;
      const tn = _atlas.layout.nodeBySlug[entryId(t)];
      if (!tn) return;
      html += '<line class="gx-atlas-sel-edge" x1="' + node.x.toFixed(1) +
        '" y1="' + node.y.toFixed(1) + '" x2="' + tn.x.toFixed(1) +
        '" y2="' + tn.y.toFixed(1) + '"/>';
    });
    g.innerHTML = html;
  }

  function atlasMoveHalo(node) {
    const halo = document.getElementById('gx-atlas-halo');
    if (!halo) return;
    if (!node) { halo.style.display = 'none'; return; }
    halo.setAttribute('cx', node.x.toFixed(1));
    halo.setAttribute('cy', node.y.toFixed(1));
    halo.style.setProperty('fill', node.cluster.color);
    halo.style.display = '';
  }

  function atlasSelect(slug, opts) {
    opts = opts || {};
    if (!_atlas) return;
    const node = _atlas.layout.nodeBySlug[slug];
    if (!node) return;
    if (_atlas.selectedSlug && _atlas.selectedSlug !== slug) {
      atlasSetNodeVisual(_atlas.selectedSlug, false);
    }
    _atlas.selectedSlug = slug;
    atlasSetNodeVisual(slug, true);
    atlasMoveHalo(node);
    atlasDrawSelectedEdges();
    atlasRefreshLabels();
    atlasRenderSide();
    atlasUpdateHash();
    pushRecent(slug);
    if (opts.center) atlasCenterOn(node);
  }

  function atlasDeselect() {
    if (!_atlas) return;
    if (_atlas.selectedSlug) atlasSetNodeVisual(_atlas.selectedSlug, false);
    _atlas.selectedSlug = null;
    const g = document.getElementById('gx-atlas-sel-edges');
    if (g) g.innerHTML = '';
    atlasMoveHalo(null);
    atlasRefreshLabels();
    atlasRenderSide();
    atlasUpdateHash();
  }

  // ── Labels + hover tooltip ───────────────────────────────────
  // Only the selected node carries a permanent on-map label. Every
  // other node is identified on demand by a hover tooltip — mass
  // labels (the old zoom≥2.5 behaviour) were unreadable with 298
  // nodes, so they were dropped in favour of this per-node popup.
  // No permanent text is drawn on the map. The selected node is shown
  // by its enlarged colour + halo and named in the side panel; every
  // other node is identified by the hover tooltip. This keeps the
  // dense 298-node map readable at every zoom level.
  function atlasRefreshLabels() {
    const g = document.getElementById('gx-atlas-labels');
    if (g) g.innerHTML = '';
  }

  let _atlasTipEl = null;
  function atlasTipEl() {
    if (_atlasTipEl) return _atlasTipEl;
    _atlasTipEl = document.createElement('div');
    _atlasTipEl.className = 'gx-atlas-tip';
    _atlasTipEl.id = 'gx-atlas-tip';
    document.body.appendChild(_atlasTipEl);
    return _atlasTipEl;
  }
  function atlasShowTip(circleEl, entry) {
    if (!entry || !circleEl) return;
    const meta = catMeta(entry.category);
    const tip = atlasTipEl();
    tip.innerHTML =
      '<div class="gx-atlas-tip-term">' + escapeHtml(entryName(entry)) + '</div>' +
      (entry.category ? '<div class="gx-atlas-tip-cat" style="color:' + meta.color +
        '">' + escapeHtml(entry.category) + '</div>' : '') +
      (entry.shortDef ? '<div class="gx-atlas-tip-def">' +
        escapeHtml(entry.shortDef) + '</div>' : '');
    tip.style.display = 'block';
    // Read layout synchronously — offsetWidth forces the reflow.
    const r = circleEl.getBoundingClientRect();
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
    let top = r.top - h - 9;
    if (top < 8) top = r.bottom + 9;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
    tip.classList.add('is-shown');
  }
  function atlasHideTip() {
    if (_atlasTipEl) {
      _atlasTipEl.classList.remove('is-shown');
      _atlasTipEl.style.display = 'none';
    }
  }

  // ── Zoom / pan ───────────────────────────────────────────────
  function atlasApplyViewBox() {
    if (!_atlas) return;
    const svg = document.getElementById('gx-atlas-svg');
    if (!svg) return;
    const vb = _atlas.vb;
    svg.setAttribute('viewBox', vb.x.toFixed(2) + ' ' + vb.y.toFixed(2) + ' ' +
      vb.w.toFixed(2) + ' ' + vb.h.toFixed(2));
    atlasRefreshLabels();
  }

  function atlasClampViewBox() {
    const vb = _atlas.vb;
    vb.x = Math.max(0, Math.min(ATLAS_W - vb.w, vb.x));
    vb.y = Math.max(0, Math.min(ATLAS_H - vb.h, vb.y));
  }

  function atlasZoomTo(newW, anchorX, anchorY) {
    if (!_atlas) return;
    const vb = _atlas.vb;
    newW = Math.max(ATLAS_W / 5, Math.min(ATLAS_W, newW));
    const newH = newW * (ATLAS_H / ATLAS_W);
    const fx = vb.w ? (anchorX - vb.x) / vb.w : 0.5;
    const fy = vb.h ? (anchorY - vb.y) / vb.h : 0.5;
    vb.x = anchorX - fx * newW;
    vb.y = anchorY - fy * newH;
    vb.w = newW; vb.h = newH;
    atlasClampViewBox();
    atlasApplyViewBox();
  }

  function atlasFitScreen() {
    if (!_atlas) return;
    _atlas.vb = { x: _atlas.initVb.x, y: _atlas.initVb.y,
                  w: _atlas.initVb.w, h: _atlas.initVb.h };
    atlasApplyViewBox();
  }

  function atlasCenterOn(node) {
    if (!_atlas) return;
    const vb = _atlas.vb;
    vb.x = node.x - vb.w / 2;
    vb.y = node.y - vb.h / 2;
    atlasClampViewBox();
    atlasApplyViewBox();
  }

  function atlasClientToSvg(clientX, clientY) {
    const svg = document.getElementById('gx-atlas-svg');
    const r = svg.getBoundingClientRect();
    const vb = _atlas.vb;
    const scale = Math.min(r.width / vb.w, r.height / vb.h) || 1;
    const offX = (r.width - vb.w * scale) / 2;
    const offY = (r.height - vb.h * scale) / 2;
    return {
      x: vb.x + (clientX - r.left - offX) / scale,
      y: vb.y + (clientY - r.top - offY) / scale,
    };
  }

  // ── Random walk ──────────────────────────────────────────────
  function atlasRandomWalk() {
    if (!_atlas || !_atlas.layout.nodes.length) return;
    const nodes = _atlas.layout.nodes;
    let pick = nodes[Math.floor(Math.random() * nodes.length)];
    let guard = 0;
    while (pick.slug === _atlas.selectedSlug && nodes.length > 1 && guard++ < 25) {
      pick = nodes[Math.floor(Math.random() * nodes.length)];
    }
    const cur = _atlas.selectedSlug && atlasNodeEl(_atlas.selectedSlug);
    if (cur) {
      cur.classList.add('gx-atlas-pulse');               // 150ms × 2 = 300ms
      if (_atlas.pulseTimer) clearTimeout(_atlas.pulseTimer);
      _atlas.pulseTimer = setTimeout(function () {
        cur.classList.remove('gx-atlas-pulse');
        atlasSelect(pick.slug, { center: true });
      }, 300);
    } else {
      atlasSelect(pick.slug, { center: true });
    }
  }

  // ── Search filter ────────────────────────────────────────────
  function atlasApplySearch(q) {
    if (!_atlas) return;
    _atlas.search = q;
    const ql = String(q || '').trim().toLowerCase();
    const svg = document.getElementById('gx-atlas-svg');
    if (!svg) return;
    svg.querySelectorAll('.gx-atlas-node').forEach(function (c) {
      if (!ql) { c.classList.remove('is-faded'); return; }
      const nd = _atlas.layout.nodeBySlug[c.getAttribute('data-slug')];
      const hay = (entryName(nd.entry) + ' ' + (nd.entry.shortDef || '')).toLowerCase();
      c.classList.toggle('is-faded', hay.indexOf(ql) === -1);
    });
  }

  // ── Side panel ───────────────────────────────────────────────
  function atlasDiffBars(level) {
    const filled = level === 'foundational' ? 1 : level === 'advanced' ? 3 : 2;
    let h = '<span class="gx-atlas-diff-bars">';
    for (let i = 1; i <= 3; i++) {
      h += '<span class="gx-atlas-diff-bar b' + i + (i <= filled ? ' on' : '') + '"></span>';
    }
    return h + '</span>';
  }

  function atlasRenderSide() {
    const side = document.getElementById('gx-atlas-side');
    if (!side || !_atlas) return;
    const slug = _atlas.selectedSlug;
    const e = slug && G.getEntryBySlug(slug);
    if (!e) {
      side.style.background = '';
      side.innerHTML = '<div class="gx-atlas-side-empty">' +
        '<span class="material-symbols-rounded">ads_click</span>' +
        '<div>Click any term to explore</div></div>';
      return;
    }
    const fe = entryFE(e);
    const meta = catMeta(e.category);
    const diffKey = getDifficulty(slug);
    const diff = DIFFICULTY[diffKey] || DIFFICULTY.intermediate;
    const pinned = isPinned(slug);

    const rel = entryRelated(e) || [];
    let conn = '';
    rel.forEach(function (name) {
      const t = G.getEntryByTerm(name);
      if (t && _atlas.layout.nodeBySlug[entryId(t)]) {
        const tMeta = catMeta(t.category);
        conn += '<button class="gx-atlas-conn-row" data-slug="' + escapeHtml(entryId(t)) + '">' +
          '<span class="gx-atlas-conn-dot" style="background:' + tMeta.color + '"></span>' +
          escapeHtml(name) + '<span class="gx-atlas-conn-arrow">→</span></button>';
      } else {
        conn += '<span class="gx-atlas-conn-row is-missing">' +
          '<span class="gx-atlas-conn-dot" style="background:var(--g-border-hi)"></span>' +
          escapeHtml(name) + '</span>';
      }
    });

    const inPath = _atlas.paths.filter(function (p) {
      return p.available && p.steps.some(function (s) { return s.slug === slug; });
    })[0];

    side.innerHTML =
      '<div class="gx-atlas-side-top" style="background:' + meta.soft + '">' +
        '<span class="gx-atlas-chip" style="background:' + meta.soft + ';color:' + meta.color + '">' +
        '<span class="gx-atlas-dot" style="background:' + meta.color + '"></span>' +
        escapeHtml(e.category || '') + '</span>' +
        '<span class="gx-atlas-diff" style="background:' + hexToSoft(diff.color) +
        ';color:' + diff.color + '">' + atlasDiffBars(diffKey) + escapeHtml(diff.label) + '</span>' +
        '<button class="gx-atlas-side-bk" aria-label="' + (pinned ? 'Unpin' : 'Pin') + ' term">' +
        '<span class="material-symbols-rounded"' +
        (pinned ? ' style="font-variation-settings:\'FILL\' 1;color:var(--parchment-amber)"' : '') +
        '>star</span></button>' +
      '</div>' +
      '<h2>' + escapeHtml(entryName(e)) + '</h2>' +
      (e.shortDef ? '<p class="gx-atlas-side-teaser">' + escapeHtml(e.shortDef) + '</p>' : '') +
      '<div class="gx-atlas-divider"></div>' +
      (fe.whatItIs ? '<p class="gx-atlas-side-label">What it is</p>' +
        '<p class="gx-atlas-side-body">' + escapeHtml(fe.whatItIs) + '</p>' : '') +
      (conn ? '<div class="gx-atlas-divider"></div>' +
        '<p class="gx-atlas-side-label">Connected · ' + rel.length + '</p>' +
        '<div class="gx-atlas-conn">' + conn + '</div>' : '') +
      (inPath ? '<div class="gx-atlas-take">' +
        '<p class="gx-atlas-take-label">In a path · ' + escapeHtml(inPath.title) + '</p>' +
        '<button class="gx-atlas-take-btn" data-path-id="' + escapeHtml(inPath.id) +
        '">Take the path →</button></div>' : '');
    side.style.background = 'linear-gradient(180deg, ' +
      meta.soft.replace('0.10)', '0.18)') + ' 0%, ' +
      'rgba(245,240,232,0) 120px)';
  }

  // ════════════════════════════════════════════════════════════
  //  MODE B — Learning Path walkthrough
  // ════════════════════════════════════════════════════════════
  function atlasPathSlugSet(path) {
    const set = Object.create(null);
    path.steps.forEach(function (s) { set[s.slug] = true; });
    return set;
  }

  // ── Path header + stepper ────────────────────────────────────
  // ── Map highlighting for Mode B ──────────────────────────────
  function atlasApplyPathMap(path, stepIndex) {
    const svg = document.getElementById('gx-atlas-svg');
    if (!svg) return;
    const onPath = atlasPathSlugSet(path);
    const activeSlug = path.steps[stepIndex].slug;
    svg.querySelectorAll('.gx-atlas-node').forEach(function (c) {
      const slug = c.getAttribute('data-slug');
      if (onPath[slug]) {
        c.classList.remove('gx-path-dim');
        c.classList.add('gx-path-on');
        c.style.setProperty('fill', (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'));
        c.setAttribute('r', slug === activeSlug ? '13' : '9');
      } else {
        c.classList.add('gx-path-dim');
        c.classList.remove('gx-path-on');
        c.style.setProperty('fill', (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'));
        c.setAttribute('r', '5.5');
      }
    });
    // path edges between consecutive steps
    let edges = '';
    for (let i = 0; i < path.steps.length - 1; i++) {
      const a = _atlas.layout.nodeBySlug[path.steps[i].slug];
      const b = _atlas.layout.nodeBySlug[path.steps[i + 1].slug];
      if (!a || !b) continue;
      const w = (i === stepIndex || i === stepIndex - 1) ? 2.5 : 2;
      edges += '<line class="gx-atlas-path-edge" x1="' + a.x.toFixed(1) + '" y1="' +
        a.y.toFixed(1) + '" x2="' + b.x.toFixed(1) + '" y2="' + b.y.toFixed(1) +
        '" stroke-width="' + w + '" opacity="' + (i < stepIndex ? '1' : '0.5') + '"/>';
    }
    const selG = document.getElementById('gx-atlas-sel-edges');
    if (selG) selG.innerHTML = edges;
    // white step numbers on path nodes
    let nums = '';
    path.steps.forEach(function (s, i) {
      const n = _atlas.layout.nodeBySlug[s.slug];
      if (!n) return;
      const fs = i === stepIndex ? 12 : 8.5;
      nums += '<text class="gx-atlas-path-num" x="' + n.x.toFixed(1) + '" y="' +
        (n.y + fs * 0.35).toFixed(1) + '" text-anchor="middle" font-size="' + fs +
        '">' + (i + 1) + '</text>';
    });
    const numG = document.getElementById('gx-atlas-path-nums');
    if (numG) numG.innerHTML = nums;
    // active-node halo
    const active = _atlas.layout.nodeBySlug[activeSlug];
    const halo = document.getElementById('gx-atlas-halo');
    if (halo && active) {
      halo.setAttribute('cx', active.x.toFixed(1));
      halo.setAttribute('cy', active.y.toFixed(1));
      halo.setAttribute('r', '20');
      halo.style.setProperty('fill', (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'));
      halo.style.display = '';
    }
    atlasRefreshLabels();
  }

  function atlasClearPathMap() {
    const svg = document.getElementById('gx-atlas-svg');
    if (!svg) return;
    svg.querySelectorAll('.gx-atlas-node').forEach(function (c) {
      c.classList.remove('gx-path-dim', 'gx-path-on');
      const slug = c.getAttribute('data-slug');
      c.style.setProperty('fill', (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'));
      c.setAttribute('r', '5.5');
      void slug;
    });
    const selG = document.getElementById('gx-atlas-sel-edges');
    if (selG) selG.innerHTML = '';
    const numG = document.getElementById('gx-atlas-path-nums');
    if (numG) numG.innerHTML = '';
    const halo = document.getElementById('gx-atlas-halo');
    if (halo) { halo.setAttribute('r', '18'); halo.style.display = 'none'; }
  }

  // ── Step panel (340px) ───────────────────────────────────────
  function atlasRenderStepPanel(path, stepIndex) {
    const side = document.getElementById('gx-atlas-side');
    if (side && path) {
      side.innerHTML = atlasStepPanelHtml(path, stepIndex, {
        entryFE, catMeta, getDifficulty, DIFFICULTY, isPinned, atlasDiffBars, entryName,
      });
    }
  }

  function atlasRenderCompletion(path) {
    const side = document.getElementById('gx-atlas-side');
    if (!side || !path) return;
    side.innerHTML = '<div class="gx-atlas-complete">' +
      '<div class="gx-atlas-complete-ring"><span class="material-symbols-rounded">check</span></div>' +
      '<h2 class="gx-atlas-complete-h">Path complete!</h2>' +
      '<p class="gx-atlas-complete-title">' + escapeHtml(path.title) + '</p>' +
      '<p class="gx-atlas-complete-sub">You covered ' + path.steps.length + ' terms</p>' +
      '<button class="gx-atlas-browse-btn">Browse more paths</button>' +
      '<button class="gx-atlas-openglos-btn">Open glossary</button>' +
      '</div>';
  }

  // ── Enter / exit / finish ────────────────────────────────────
  function enterPathMode(pathId, stepIndex) {
    if (!_atlas) return;
    const path = atlasPathById(pathId);
    if (!path || !path.available || !path.steps.length) return;
    stepIndex = Math.max(0, Math.min(path.steps.length - 1, stepIndex | 0));
    atlasHideTip();
    _atlas.pathMode = { pathId: pathId, stepIndex: stepIndex };
    atlasWriteActivePath(pathId, stepIndex);
    atlasRefreshPathsSidebar();
    const strip = document.getElementById('gx-atlas-strip');
    if (strip) strip.innerHTML = atlasPathHeaderHtml(path, stepIndex);
    atlasApplyPathMap(path, stepIndex);
    atlasRenderStepPanel(path, stepIndex);
    const node = _atlas.layout.nodeBySlug[path.steps[stepIndex].slug];
    if (node) atlasCenterOn(node);
  }

  function exitPathMode() {
    if (!_atlas) return;
    _atlas.pathMode = null;
    atlasClearPathMap();
    atlasRefreshPathsSidebar();
    const strip = document.getElementById('gx-atlas-strip');
    if (strip) strip.innerHTML = '';
    // restore free-explore: re-apply the preserved selection, if any
    if (_atlas.selectedSlug && _atlas.layout.nodeBySlug[_atlas.selectedSlug]) {
      atlasSetNodeVisual(_atlas.selectedSlug, true);
      atlasMoveHalo(_atlas.layout.nodeBySlug[_atlas.selectedSlug]);
      atlasDrawSelectedEdges();
    }
    atlasRenderSide();
  }

  // Completion ordering is load-bearing: clear the active path and
  // record completion before the drawer refreshes, so the exited
  // item shows completed instead of active.
  function atlasFinishPath(pathId) {
    atlasClearActivePath();
    atlasAddCompleted(pathId);
    const path = atlasPathById(pathId);
    if (_atlas) _atlas.pathMode = null;
    atlasClearPathMap();
    atlasRefreshPathsSidebar();
    const strip = document.getElementById('gx-atlas-strip');
    if (strip) strip.innerHTML = '';
    atlasRenderCompletion(path);
  }

  // Silent resume — fired on requestAnimationFrame after the Atlas
  // container mounts (see renderAtlasMode).
  function atlasMaybeResumePath() {
    if (!_atlas || _atlas.pathMode) return;
    const active = atlasReadActivePath();
    if (!active) return;
    if (atlasReadCompleted().indexOf(active.pathId) !== -1) return;
    const path = atlasPathById(active.pathId);
    if (!path || !path.available) return;
    enterPathMode(active.pathId, active.stepIndex);
  }

  // ── Sidebar wiring (collapse / groups / cards / rail / search) ──

  // Flips the sidebar between expanded (300px) and collapsed (56px).
  // Only the data-collapsed attribute changes — no re-render.
  function atlasSetSidebarCollapsed(collapsed) {
    const lps = document.getElementById('gx-lps');
    if (!lps) return;
    lps.setAttribute('data-collapsed', collapsed ? 'true' : 'false');
    lpsWriteCollapsed(collapsed);
    lpsRemoveTooltip();
  }

  // Toggles one expanded-view topic group and persists its open state.
  function atlasToggleGroup(groupEl) {
    if (!groupEl) return;
    const slug = groupEl.getAttribute('data-group');
    const open = groupEl.getAttribute('data-open') !== 'true';
    groupEl.setAttribute('data-open', open ? 'true' : 'false');
    const chev = groupEl.querySelector('.gx-lps-chevron');
    if (chev) chev.textContent = open ? 'expand_more' : 'chevron_right';
    if (slug) {
      const state = lpsReadGroupState();
      state[slug] = open;
      lpsWriteGroupState(state);
    }
  }

  // Path selection — the single entry point for both card and rail
  // clicks. Resumes the active path's step if re-selecting it.
  function atlasSelectPathFromSidebar(id) {
    if (!id || !_atlas) return;
    const active = atlasReadActivePath();
    const start = (active && active.pathId === id) ? active.stepIndex : 0;
    enterPathMode(id, start);
    atlasHighlightActivePath();
  }

  // Builds and positions the rail hover tooltip on <body>.
  function atlasShowRailTip(icon) {
    lpsRemoveTooltip();
    if (!icon) return;
    const tip = document.createElement('div');
    tip.className = 'gx-lps-tooltip';
    tip.innerHTML =
      '<div class="gx-lps-tooltip-title">' +
        escapeHtml(icon.getAttribute('data-tip') || '') + '</div>' +
      '<div class="gx-lps-tooltip-meta">' +
        escapeHtml(icon.getAttribute('data-tip-meta') || '') + '</div>';
    document.body.appendChild(tip);
    const r = icon.getBoundingClientRect();
    tip.style.left = (r.right + 8) + 'px';
    tip.style.top = Math.max(4, r.top + r.height / 2 - tip.offsetHeight / 2) + 'px';
  }

  // Search filter — display-only, never writes group state to storage.
  function atlasApplySidebarSearch(q) {
    const list = document.getElementById('gx-lps-list');
    if (!list) return;
    const ql = String(q || '').trim().toLowerCase();
    const groups = list.querySelectorAll('.gx-lps-group');
    if (!ql) {
      // Restore: all cards/groups visible, counts reset, open/closed
      // state restored from the persisted value (not from the DOM).
      const groupState = lpsReadGroupState();
      groups.forEach(function (g) {
        g.style.display = '';
        g.querySelectorAll('.gx-lps-card').forEach(function (c) { c.style.display = ''; });
        const cnt = g.querySelector('.gx-lps-group-count');
        if (cnt) cnt.textContent = String(g.querySelectorAll('.gx-lps-card').length);
        if (g.classList.contains('gx-lps-group--inprog')) return;
        const slug = g.getAttribute('data-group');
        const open = groupState[slug] !== false;
        g.setAttribute('data-open', open ? 'true' : 'false');
        const chev = g.querySelector('.gx-lps-chevron');
        if (chev) chev.textContent = open ? 'expand_more' : 'chevron_right';
      });
      return;
    }
    groups.forEach(function (g) {
      let matches = 0;
      g.querySelectorAll('.gx-lps-card').forEach(function (c) {
        const t = c.querySelector('.gx-lps-card-titletext');
        const hay = (t ? t.textContent : '').toLowerCase();
        const hit = hay.indexOf(ql) !== -1;
        c.style.display = hit ? '' : 'none';
        if (hit) matches++;
      });
      const cnt = g.querySelector('.gx-lps-group-count');
      if (cnt) cnt.textContent = '(' + matches + ' match' +
        (matches === 1 ? '' : 'es') + ')';
      g.style.display = matches ? '' : 'none';
      // Force matching groups open so results stay visible (display-only).
      if (!g.classList.contains('gx-lps-group--inprog')) {
        g.setAttribute('data-open', 'true');
        const chev = g.querySelector('.gx-lps-chevron');
        if (chev) chev.textContent = 'expand_more';
      }
    });
  }

  // Wires the sidebar once, after atlasRenderPathsSidebar(). Uses event
  // delegation on the stable #gx-lps-list / #gx-lps-rail containers so
  // listeners survive every list/rail innerHTML refresh.
  function atlasWirePathsSidebar() {
    const host = document.getElementById('gx-atlas-paths-sidebar');
    if (!host) return;

    const collapseBtn = document.getElementById('gx-lps-collapse-btn');
    if (collapseBtn) collapseBtn.addEventListener('click', function () {
      atlasSetSidebarCollapsed(true);
    });
    const expandBtn = document.getElementById('gx-lps-expand-btn');
    if (expandBtn) expandBtn.addEventListener('click', function () {
      atlasSetSidebarCollapsed(false);
    });
    // Bookmarks / saved paths — out of scope; stubbed click.
    const bookmarks = host.querySelector('.gx-lps-bookmarks');
    if (bookmarks) bookmarks.addEventListener('click', function () { /* stub */ });

    const list = document.getElementById('gx-lps-list');
    if (list) list.addEventListener('click', function (ev) {
      const hdr = ev.target.closest('.gx-lps-group-hdr');
      if (hdr && !hdr.classList.contains('gx-lps-group-hdr--inprog')) {
        atlasToggleGroup(hdr.closest('.gx-lps-group'));
        return;
      }
      const card = ev.target.closest('.gx-lps-card');
      if (card && !card.disabled) {
        atlasSelectPathFromSidebar(card.getAttribute('data-path-id'));
      }
    });

    const rail = document.getElementById('gx-lps-rail');
    if (rail) {
      rail.addEventListener('click', function (ev) {
        const icon = ev.target.closest('.gx-lps-rail-icon');
        if (icon && !icon.disabled) {
          atlasSelectPathFromSidebar(icon.getAttribute('data-path-id'));
        }
      });
      // mouseenter / mouseleave don't bubble — capture-phase delegation
      // lets one listener serve every rail icon. Match only when the
      // event target is the icon button itself (not an inner span), so
      // moving across the icon's children never flickers the tooltip.
      rail.addEventListener('mouseenter', function (ev) {
        const t = ev.target;
        if (t && t.classList && t.classList.contains('gx-lps-rail-icon')) {
          atlasShowRailTip(t);
        }
      }, true);
      rail.addEventListener('mouseleave', function (ev) {
        const t = ev.target;
        if (t && t.classList && t.classList.contains('gx-lps-rail-icon')) {
          lpsRemoveTooltip();
        }
      }, true);
    }

    const search = document.getElementById('gx-lps-search');
    if (search) {
      let debounce = null;
      search.addEventListener('input', function () {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(function () {
          atlasApplySidebarSearch(search.value);
        }, 120);
      });
    }
  }

  function atlasStripClick(ev) {
    if (!_atlas) return;
    if (ev.target.closest('.gx-atlas-leave-btn')) { exitPathMode(); return; }
    const stepBtn = ev.target.closest('.gx-atlas-step-btn');
    if (stepBtn && _atlas.pathMode) {
      enterPathMode(_atlas.pathMode.pathId, parseInt(stepBtn.getAttribute('data-step'), 10));
      return;
    }
  }

  function atlasSideClick(ev) {
    if (!_atlas) return;
    const pm = _atlas.pathMode;
    if (ev.target.closest('.gx-atlas-side-bk')) {
      let slug = null;
      if (pm) {
        const p = atlasPathById(pm.pathId);
        if (p) slug = p.steps[pm.stepIndex].slug;
      } else { slug = _atlas.selectedSlug; }
      if (slug) {
        togglePinned(slug);
        if (pm) atlasRenderStepPanel(atlasPathById(pm.pathId), pm.stepIndex);
        else atlasRenderSide();
      }
      return;
    }
    const row = ev.target.closest('.gx-atlas-conn-row[data-slug]');
    if (row) { atlasSelect(row.getAttribute('data-slug'), { center: true }); return; }
    const take = ev.target.closest('.gx-atlas-take-btn');
    if (take) {
      const id = take.getAttribute('data-path-id');
      if (id) enterPathMode(id, 0);
      return;
    }
    if (pm) {
      const path = atlasPathById(pm.pathId);
      if (!path) return;
      if (ev.target.closest('.gx-atlas-prev-btn')) {
        enterPathMode(pm.pathId, pm.stepIndex - 1); return;
      }
      if (ev.target.closest('.gx-atlas-next-btn')) {
        enterPathMode(pm.pathId, pm.stepIndex + 1); return;
      }
      if (ev.target.closest('.gx-atlas-finish-btn')) {
        atlasFinishPath(pm.pathId); return;
      }
      if (ev.target.closest('.gx-atlas-fulldef-btn')) {
        const slug = path.steps[pm.stepIndex].slug;
        exitPathMode();
        openGlossaryModal(slug);
        return;
      }
    }
    if (ev.target.closest('.gx-atlas-browse-btn')) {
      exitPathMode();
      // Surface the path list — expand the sidebar if it is collapsed.
      atlasSetSidebarCollapsed(false);
      return;
    }
    if (ev.target.closest('.gx-atlas-openglos-btn')) {
      if (typeof window.exitAtlasMode === 'function') window.exitAtlasMode();
      openGlossaryModal();
    }
  }

  // ── Hash + teardown + keys ───────────────────────────────────
  function atlasUpdateHash() {
    try {
      location.hash = (_atlas && _atlas.selectedSlug)
        ? '#atlas:' + _atlas.selectedSlug : '#atlas';
    } catch (_e) { /* ignore */ }
  }

  function atlasIsActive() {
    const p = document.getElementById('atlas-mode-panel');
    return !!(p && p.classList.contains('active'));
  }

  function teardownAtlasMode() {
    if (_atlas && _atlas.pulseTimer) clearTimeout(_atlas.pulseTimer);
    atlasHideTip();
    _atlas = null;
    try {
      if (/^#atlas(:|$)/.test(location.hash)) {
        history.replaceState(null, '', location.pathname + location.search);
      }
    } catch (_e) { /* ignore */ }
  }

  function handleAtlasKeys(e) {
    if (!atlasIsActive() || !_atlas) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (e.key === 'Escape') {
      if (_atlas.pathMode) {
        e.preventDefault();
        e.stopPropagation();
        exitPathMode();
      } else if (_atlas.selectedSlug) {
        e.preventDefault();
        e.stopPropagation();
        atlasDeselect();
      } else if (typeof window.exitAtlasMode === 'function') {
        window.exitAtlasMode();
      }
      return;
    }
    // Ctrl/Cmd+B toggles the Learning Paths sidebar (VS Code parity).
    // handleAtlasKeys has no shared input guard, so guard explicitly here.
    if ((e.key === 'b' || e.key === 'B') && (e.metaKey || e.ctrlKey) &&
        !e.altKey && !e.shiftKey) {
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' ||
          ae.isContentEditable)) return;
      const lps = document.getElementById('gx-lps');
      if (!lps) return;
      e.preventDefault();
      atlasSetSidebarCollapsed(lps.getAttribute('data-collapsed') !== 'true');
      return;
    }
    if ((e.key === 'r' || e.key === 'R') && !_atlas.pathMode &&
        !e.metaKey && !e.ctrlKey && !e.altKey &&
        tag !== 'INPUT' && tag !== 'TEXTAREA') {
      e.preventDefault();
      atlasRandomWalk();
    }
  }

  // ── Init ─────────────────────────────────────────────────────
  function init() {
    if (!glossaryBootstrapped) return;
    return applyGlossaryEnabledState(glossaryEnabledState !== false);
    injectStyles();
    ensureTitlebarButton();
    // A page loaded with #suggest has no glossary behind it — strip the
    // hash so the Suggest modal is never deep-linked into a broken state.
    try {
      if (location.hash === '#suggest') {
        history.replaceState(null, '', location.pathname + location.search);
      }
    } catch (_e) { /* ignore */ }
    document.addEventListener('keydown', handleEscape, true);
    document.addEventListener('keydown', handleHotkey, true);
    document.addEventListener('keydown', handleModalKeys, true);
    document.addEventListener('keydown', handleAtlasKeys, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // ════════════════════════════════════════════════════════════
  //  CONTRIBUTOR FLOW — "Suggest a term" modal
  // ════════════════════════════════════════════════════════════
  // Stacks on top of the glossary modal. POSTs to /api/glossary/suggest
  // (that endpoint is a separate prompt — until it ships, submission
  // lands in the graceful server-error state).
  const SUGGEST_CATEGORIES = [
    'Git fundamentals', 'AI providers and models', 'AI agents and harnesses',
    'Local models and inference', 'Build/deploy tooling', 'Image, video, audio AI',
    'Design and creative tools', 'No-code / low-code platforms',
    'Notebook environments', 'Hosting, infrastructure, databases',
    'Version control and collaboration', 'Browsers, runtimes, frameworks',
    'Concepts and methodology', 'Operating systems and shells',
    'Misc tech terms', 'Orbit-internal concepts',
  ];
  const LS_SUGGEST_DRAFT = 'orbit-glossary-suggest-draft';
  let suggestOverlayEl = null;
  let _suggest = null;
  let _suggestToastT = null;

  function suggestReadDraft() {
    try {
      const raw = window.localStorage.getItem(LS_SUGGEST_DRAFT);
      if (!raw) return null;
      const d = JSON.parse(raw);
      return (d && typeof d === 'object') ? d : null;
    } catch (_e) { return null; }
  }
  function suggestClearDraft() {
    try { window.localStorage.removeItem(LS_SUGGEST_DRAFT); } catch (_e) { /* ignore */ }
  }
  function suggestRelatedDot(name) {
    const q = String(name || '').toLowerCase().trim();
    const e = G.getEntries().find(function (x) {
      return String(x.term || '').toLowerCase().trim() === q;
    });
    return e ? catMeta(e.category).color : (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? 'var(--parchment-text-dim)');
  }

  function suggestToast(msg) {
    const t = document.getElementById('gx-sg-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('is-shown');
    clearTimeout(_suggestToastT);
    _suggestToastT = setTimeout(function () { t.classList.remove('is-shown'); }, 2600);
  }

  // ── HTML builders ────────────────────────────────────────────
  function suggestCatChipsHtml(selected) {
    let h = '';
    SUGGEST_CATEGORIES.forEach(function (cat) {
      const meta = catMeta(cat);
      const on = cat === selected;
      h += '<button type="button" class="gx-sg-cat' + (on ? ' is-on' : '') +
        '" data-cat="' + escapeHtml(cat) + '"' +
        (on ? ' style="background:' + meta.color + ';border-color:' + meta.color + '"' : '') +
        '><span class="gx-sg-cat-dot" style="background:' + (on ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : meta.color) +
        '"></span>' + escapeHtml(cat) +
        (on ? '<span class="material-symbols-rounded gx-sg-cat-chk">check</span>' : '') +
        '</button>';
    });
    return h;
  }

  function suggestFormHtml() {
    return '' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Term name</span>' +
        '<span class="gx-sg-hint">As you’d write it in a heading</span></div>' +
        '<input type="text" class="gx-sg-input" id="gx-sg-term" autocomplete="off" ' +
        'placeholder="As you’d write it in a heading" />' +
        '<div class="gx-sg-err" id="gx-sg-err-term"></div></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Category</span></div>' +
        '<div class="gx-sg-cats" id="gx-sg-cats">' + suggestCatChipsHtml('') + '</div>' +
        '<div class="gx-sg-err" id="gx-sg-err-cat"></div></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">One-line definition</span>' +
        '<span class="gx-sg-count" id="gx-sg-count">0 / 140</span></div>' +
        '<textarea class="gx-sg-input gx-sg-ta" id="gx-sg-def" rows="2" ' +
        'placeholder="The hook in one sentence"></textarea>' +
        '<div class="gx-sg-err" id="gx-sg-err-def"></div></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Why it matters' +
        '<span class="gx-sg-opt">optional</span></span>' +
        '<span class="gx-sg-hint">What makes this worth knowing</span></div>' +
        '<textarea class="gx-sg-input gx-sg-ta" id="gx-sg-why" rows="3" ' +
        'placeholder="What makes this worth knowing"></textarea></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Related terms' +
        '<span class="gx-sg-opt">optional</span></span></div>' +
        '<div class="gx-sg-rwrap"><span id="gx-sg-related-chips"></span>' +
        '<input type="text" class="gx-sg-rinput" id="gx-sg-related-input" ' +
        'autocomplete="off" placeholder="Type a term, press Enter" /></div></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Reference URL' +
        '<span class="gx-sg-opt">optional</span></span></div>' +
        '<input type="text" class="gx-sg-input gx-sg-mono" id="gx-sg-url" ' +
        'autocomplete="off" placeholder="https://..." />' +
        '<div class="gx-sg-err" id="gx-sg-err-url"></div></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Your name' +
        '<span class="gx-sg-opt">optional</span></span></div>' +
        '<input type="text" class="gx-sg-input" id="gx-sg-name" autocomplete="off" ' +
        'placeholder="Optional — for attribution" /></div>' +
      '<div class="gx-sg-field">' +
        '<div class="gx-sg-lbl"><span class="gx-sg-lbl-main">Your email' +
        '<span class="gx-sg-opt">optional</span></span></div>' +
        '<input type="email" class="gx-sg-input" id="gx-sg-email" autocomplete="off" ' +
        'placeholder="Optional — for follow-up" /></div>';
  }

  function suggestRailHtml() {
    const row = function (icon, head, desc) {
      return '<div class="gx-sg-next-row">' +
        '<span class="gx-sg-next-ico"><span class="material-symbols-rounded">' + icon +
        '</span></span><span class="gx-sg-next-txt">' +
        '<span class="gx-sg-next-head">' + escapeHtml(head) + '</span>' +
        '<span class="gx-sg-next-desc">' + escapeHtml(desc) + '</span></span></div>';
    };
    return '<div class="gx-sg-next">' +
      '<p class="gx-sg-next-label">What happens next</p>' +
      row('edit', 'We review weekly', 'Every submission is read before it goes live.') +
      row('how_to_reg', 'You’ll be credited', 'Your name shown in the attribution line.') +
      row('bolt', 'Curated with care', 'We add context and going-deeper links before publishing.') +
      '</div>' +
      '<div class="gx-sg-rail-foot">' +
        '<div class="gx-sg-err gx-sg-submit-err" id="gx-sg-submit-err"></div>' +
        '<button type="button" class="gx-sg-btn-pri" id="gx-sg-submit">Submit suggestion ▸</button>' +
        '<button type="button" class="gx-sg-btn-sec" id="gx-sg-draft">Save as draft</button>' +
        '<p class="gx-sg-fineprint">Or email glossary@sivants.com</p>' +
      '</div>';
  }

  function suggestBodyHtml() {
    return '<div class="gx-sg-restoring" id="gx-sg-restoring" style="display:none">' +
      '<span class="material-symbols-rounded">history</span> Restoring your draft…</div>' +
      '<div class="gx-sg-cols">' +
        '<div class="gx-suggest-form custom-scrollbar">' + suggestFormHtml() + '</div>' +
        '<div class="gx-suggest-rail">' + suggestRailHtml() + '</div>' +
      '</div>';
  }

  // ── Form state ───────────────────────────────────────────────
  function suggestRenderRelated() {
    const wrap = document.getElementById('gx-sg-related-chips');
    if (!wrap || !_suggest) return;
    wrap.innerHTML = _suggest.related.map(function (name) {
      return '<span class="gx-sg-rchip"><span class="gx-sg-rchip-dot" style="background:' +
        suggestRelatedDot(name) + '"></span>' + escapeHtml(name) +
        '<button type="button" class="gx-sg-rchip-x" data-rterm="' + escapeHtml(name) +
        '" aria-label="Remove ' + escapeHtml(name) + '">×</button></span>';
    }).join('');
  }
  function suggestAddRelated(name) {
    if (!_suggest || !name) return;
    if (_suggest.related.indexOf(name) === -1) _suggest.related.push(name);
    suggestRenderRelated();
  }
  function suggestRemoveRelated(name) {
    if (!_suggest) return;
    _suggest.related = _suggest.related.filter(function (n) { return n !== name; });
    suggestRenderRelated();
  }
  function suggestSelectCategory(cat) {
    if (!_suggest) return;
    _suggest.category = cat;
    const cw = document.getElementById('gx-sg-cats');
    if (cw) cw.innerHTML = suggestCatChipsHtml(cat);
    const err = document.getElementById('gx-sg-err-cat');
    if (err) err.textContent = '';
  }
  function suggestUpdateCounter() {
    const ta = document.getElementById('gx-sg-def');
    const c = document.getElementById('gx-sg-count');
    const submit = document.getElementById('gx-sg-submit');
    if (!ta || !c) return;
    const n = ta.value.length;
    c.textContent = n + ' / 140';
    c.className = 'gx-sg-count' + (n >= 140 ? ' is-over' : (n >= 120 ? ' is-warn' : ''));
    if (submit) submit.disabled = n > 140;
  }
  function suggestCollectForm() {
    function v(id) { const el = document.getElementById(id); return el ? el.value : ''; }
    return {
      term: v('gx-sg-term').trim(),
      category: (_suggest && _suggest.category) || '',
      definition: v('gx-sg-def'),
      why: v('gx-sg-why').trim(),
      relatedTerms: (_suggest ? _suggest.related.slice() : []),
      referenceUrl: v('gx-sg-url').trim(),
      name: v('gx-sg-name').trim(),
      email: v('gx-sg-email').trim(),
    };
  }
  function suggestApplyDraft(d) {
    function s(id, val) { const el = document.getElementById(id); if (el) el.value = val || ''; }
    s('gx-sg-term', d.term); s('gx-sg-def', d.definition); s('gx-sg-why', d.why);
    s('gx-sg-url', d.referenceUrl); s('gx-sg-name', d.name); s('gx-sg-email', d.email);
    if (d.category && SUGGEST_CATEGORIES.indexOf(d.category) !== -1) {
      suggestSelectCategory(d.category);
    }
    if (Array.isArray(d.relatedTerms)) {
      _suggest.related = d.relatedTerms.slice();
      suggestRenderRelated();
    }
    suggestUpdateCounter();
  }

  // ── Validation + submit ──────────────────────────────────────
  const SUGGEST_ERR_IDS = {
    term: 'gx-sg-err-term', category: 'gx-sg-err-cat',
    definition: 'gx-sg-err-def', url: 'gx-sg-err-url',
  };
  function suggestValidate() {
    const f = suggestCollectForm();
    const errs = {};
    if (!f.term) errs.term = 'Enter a term name.';
    if (!f.category) errs.category = 'Pick a category.';
    if (!f.definition.trim()) errs.definition = 'Add a one-line definition.';
    else if (f.definition.length > 140) errs.definition = 'Keep the definition to 140 characters.';
    if (f.referenceUrl && f.referenceUrl.indexOf('https://') !== 0) {
      errs.url = 'Reference URL must start with https://';
    }
    return errs;
  }
  function suggestApplyErrors(errs) {
    Object.keys(SUGGEST_ERR_IDS).forEach(function (k) {
      const el = document.getElementById(SUGGEST_ERR_IDS[k]);
      if (el) el.textContent = errs[k] || '';
    });
  }
  function suggestSubmit() {
    if (!_suggest) return;
    const errs = suggestValidate();
    suggestApplyErrors(errs);
    const first = ['term', 'category', 'definition', 'url'].filter(function (k) {
      return errs[k];
    })[0];
    if (first) {
      const el = document.getElementById(SUGGEST_ERR_IDS[first]);
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    const submitErr = document.getElementById('gx-sg-submit-err');
    if (submitErr) submitErr.textContent = '';
    const f = suggestCollectForm();
    const body = {
      term: f.term, category: f.category, definition: f.definition.trim(),
      why: f.why, relatedTerms: f.relatedTerms, referenceUrl: f.referenceUrl,
      name: f.name, email: f.email,
      submittedAt: new Date().toISOString(),
      orbitVersion: window.ORBIT_VERSION || 'unknown',
    };
    const submit = document.getElementById('gx-sg-submit');
    if (submit) { submit.disabled = true; submit.textContent = 'Submitting…'; }
    fetch('/api/glossary/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (res) {
      if (!res.ok) throw { kind: 'server' };
      return res.json().catch(function () { return {}; });
    }).then(function (data) {
      suggestShowSubmitted(f, (data && (data.id || data.submissionId)) || '—');
    }).catch(function (err) {
      if (submit) { submit.disabled = false; submit.textContent = 'Submit suggestion ▸'; }
      if (submitErr) {
        submitErr.textContent = (err && err.kind === 'server')
          ? 'Something went wrong on our end — try again or email glossary@sivants.com'
          : 'Couldn’t send — check your connection and try again.';
      }
    });
  }

  function suggestShowSubmitted(f, id) {
    const body = document.getElementById('gx-sg-body');
    if (!body) return;
    const meta = catMeta(f.category);
    body.innerHTML = '<div class="gx-sg-done">' +
      '<div class="gx-sg-done-ring"><span class="material-symbols-rounded">check</span></div>' +
      '<h2 class="gx-sg-done-h">Suggestion received — thanks!</h2>' +
      '<p class="gx-sg-done-p">We’ll review “' + escapeHtml(f.term) +
      '” in our next curation pass. If it’s a good fit, it’ll appear in the ' +
      'glossary within a week or two.</p>' +
      '<div class="gx-sg-receipt">' +
        '<div class="gx-sg-receipt-top">' +
        '<span class="material-symbols-rounded">receipt_long</span>' +
        '<span class="gx-sg-receipt-lbl">Receipt</span>' +
        '<span class="gx-sg-receipt-id">' + escapeHtml(String(id)) + '</span></div>' +
        '<div class="gx-sg-receipt-row"><span>Term</span>' +
        '<b>' + escapeHtml(f.term) + '</b></div>' +
        '<div class="gx-sg-receipt-row"><span>Category</span>' +
        '<span class="gx-sg-rcat" style="background:' + meta.soft + ';color:' + meta.color +
        '"><span class="gx-sg-rcat-dot" style="background:' + meta.color + '"></span>' +
        escapeHtml(f.category) + '</span></div>' +
        '<div class="gx-sg-receipt-row"><span>Submitted</span>' +
        '<span class="gx-sg-receipt-ts">' + escapeHtml(new Date().toLocaleString()) +
        '</span></div>' +
      '</div>' +
      '<div class="gx-sg-done-btns">' +
        '<button type="button" class="gx-sg-btn-sec" id="gx-sg-another">+ Suggest another</button>' +
        '<button type="button" class="gx-sg-btn-pri" id="gx-sg-back">Back to glossary →</button>' +
      '</div></div>';
  }

  function suggestAnother() {
    suggestClearDraft();
    if (_suggest) { _suggest.category = ''; _suggest.related = []; }
    const body = document.getElementById('gx-sg-body');
    if (body) body.innerHTML = suggestBodyHtml();
    suggestUpdateCounter();
  }

  function suggestDoSaveDraft() {
    try {
      window.localStorage.setItem(LS_SUGGEST_DRAFT, JSON.stringify(suggestCollectForm()));
      suggestToast('Draft saved — your suggestion is waiting when you come back');
    } catch (_e) {
      suggestToast('Couldn’t save draft');
    }
  }

  // ── Open / close / wire ──────────────────────────────────────
  function suggestWire() {
    const modal = suggestOverlayEl.querySelector('.gx-suggest-modal');
    modal.addEventListener('click', function (ev) {
      if (ev.target.closest('#gx-sg-close')) { closeSuggestModal(); return; }
      if (ev.target.closest('#gx-sg-back')) { closeSuggestModal(); return; }
      if (ev.target.closest('#gx-sg-another')) { suggestAnother(); return; }
      if (ev.target.closest('#gx-sg-submit')) { suggestSubmit(); return; }
      if (ev.target.closest('#gx-sg-draft')) { suggestDoSaveDraft(); return; }
      const cat = ev.target.closest('.gx-sg-cat');
      if (cat) { suggestSelectCategory(cat.getAttribute('data-cat')); return; }
      const rx = ev.target.closest('.gx-sg-rchip-x');
      if (rx) { suggestRemoveRelated(rx.getAttribute('data-rterm')); return; }
    });
    modal.addEventListener('input', function (ev) {
      if (ev.target && ev.target.id === 'gx-sg-def') suggestUpdateCounter();
    });
    modal.addEventListener('keydown', function (ev) {
      if (ev.target && ev.target.id === 'gx-sg-related-input' &&
          (ev.key === 'Enter' || ev.key === ',')) {
        ev.preventDefault();
        const val = ev.target.value.replace(/,/g, '').trim();
        if (val) { suggestAddRelated(val); ev.target.value = ''; }
      }
    });
  }

  function openSuggestModal() {
    if (suggestOverlayEl) return;
    injectStyles();
    _suggest = { prevHash: location.hash, category: '', related: [], hashListener: null };
    try { location.hash = '#suggest'; } catch (_e) { /* ignore */ }

    suggestOverlayEl = document.createElement('div');
    suggestOverlayEl.className = 'gx-suggest-overlay';
    suggestOverlayEl.innerHTML =
      '<div class="gx-suggest-modal" role="dialog" aria-modal="true" aria-label="Suggest a term">' +
        '<div class="gx-suggest-header">' +
          '<span class="gx-suggest-hicon"><span class="material-symbols-rounded">lightbulb</span></span>' +
          '<span class="gx-suggest-htext">' +
            '<span class="gx-suggest-title">Suggest a term</span>' +
            '<span class="gx-suggest-sub">Help expand the glossary — curated weekly</span>' +
          '</span>' +
          '<button class="gx-suggest-close" id="gx-sg-close" aria-label="Close">' +
          '<span class="material-symbols-rounded">close</span></button>' +
        '</div>' +
        '<div class="gx-suggest-body" id="gx-sg-body">' + suggestBodyHtml() + '</div>' +
        '<div class="gx-suggest-toast" id="gx-sg-toast"></div>' +
      '</div>';
    document.body.appendChild(suggestOverlayEl);
    requestAnimationFrame(function () {
      if (suggestOverlayEl) suggestOverlayEl.classList.add('is-open');
    });
    suggestWire();

    const draft = suggestReadDraft();
    if (draft) {
      suggestApplyDraft(draft);
      const ind = document.getElementById('gx-sg-restoring');
      if (ind) {
        ind.style.display = '';
        setTimeout(function () {
          const i2 = document.getElementById('gx-sg-restoring');
          if (i2) i2.style.display = 'none';
        }, 500);
      }
    }

    // Back-button / external hash change closes the modal cleanly.
    _suggest.hashListener = function () {
      if (location.hash !== '#suggest') closeSuggestModal();
    };
    window.addEventListener('hashchange', _suggest.hashListener);
  }

  function closeSuggestModal() {
    if (!suggestOverlayEl) return;
    const prev = _suggest ? _suggest.prevHash : '';
    if (_suggest && _suggest.hashListener) {
      window.removeEventListener('hashchange', _suggest.hashListener);
    }
    const el = suggestOverlayEl;
    suggestOverlayEl = null;
    _suggest = null;
    el.classList.remove('is-open');
    setTimeout(function () { if (el && el.parentNode) el.parentNode.removeChild(el); }, 180);
    try {
      if (prev) location.hash = prev;
      else history.replaceState(null, '', location.pathname + location.search);
    } catch (_e) { /* ignore */ }
  }

  // Expose public API
  window.openGlossaryModal = openGlossaryModal;
  window.closeGlossaryModal = closeGlossaryModal;
  window.glossaryCreateTermSpan = glossaryCreateTermSpan;
  window.glossaryWrapElement = glossaryWrapElement;
  window.glossaryAwareWrap = glossaryAwareWrap;
  window.glossarySetEnabled = glossarySetEnabled;
  // Atlas — called by dashboard.html's enterAtlasMode() / exitAtlasMode().
  window.renderAtlasMode = renderAtlasMode;
  window.teardownAtlasMode = teardownAtlasMode;
})();

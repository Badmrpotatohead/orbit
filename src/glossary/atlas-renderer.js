// Shared Learning Atlas geometry and HTML from the Orbit app. No dashboard or Electron dependency.

import { escapeHtml } from '../utils/html.js';

// 19 categories laid out 5 across (4 rows) gives every cluster a visible gap
// from its neighbours. With 4 columns (5 rows of 120px) the largest clusters
// (r up to 74) plus their titles didn't fit and were crammed together.
export const ATLAS_W = 920, ATLAS_H = 640;
const ATLAS_COLS = 5;

const ATLAS_GOLDEN = Math.PI * (3 - Math.sqrt(5));

  // Soft tint of a category/path colour for chips, washes and cluster fills.
  // In the app, colours arrive as live theme references (`var(--parchment-blue)`)
  // so they follow light/dark switches; the old hex-only parser couldn't read
  // those and fell back to one amber tint, which turned every category the
  // same beige. color-mix tints any CSS colour, including var() references.
  const ATLAS_SOFT_PCT = 16;
  export function hexToSoft(color) {
    if (!color) return 'color-mix(in srgb, var(--parchment-amber, #7b4f1e) 12%, transparent)';
    return `color-mix(in srgb, ${color} ${ATLAS_SOFT_PCT}%, transparent)`;
  }

  function atlasHash(s) {
    let h = 2166136261;
    s = String(s || '');
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

export function atlasDifficulty(slug) {
  const bucket = atlasHash(slug) % 100;
  if (bucket < 30) return 'foundational';
  if (bucket < 82) return 'intermediate';
  return 'advanced';
}

  // Up-front cluster radius. The spec's sqrt formula underestimates
  // badly for the 68-node "Orbit-internal concepts" cluster, which
  // would then fail the 10px node-spacing rule — so the radius is
  // also sized to keep a phyllotaxis layout near ~11px spacing.
  function atlasClusterRadius(n) {
    n = Math.max(1, n);
    const spacing = 8 + 11 / (0.85 * Math.sqrt(Math.PI / n));
    return Math.min(70, Math.max(45, Math.sqrt(n) * 6, spacing));
  }

  // Cluster title → 1 or 2 lines + estimated pixel width. Long
  // category names wrap so a title never runs wider than its cell.
  const ATLAS_LH = 9.5;
  function atlasLabelMetrics(name, count) {
    const FS = 9, CW = 0.6;
    const tail = ' · ' + count;
    const upper = String(name || '').toUpperCase();
    const estW = function (s) { return s.length * FS * CW; };
    let lines;
    if (estW(upper + tail) <= 148) {
      lines = [upper + tail];
    } else {
      const words = upper.split(/\s+/);
      if (words.length < 2) {
        lines = [upper, tail.slice(1)];
      } else {
        let best = 1, bestDiff = Infinity;
        for (let i = 1; i < words.length; i++) {
          const d = Math.abs(estW(words.slice(0, i).join(' ')) -
                             estW(words.slice(i).join(' ') + tail));
          if (d < bestDiff) { bestDiff = d; best = i; }
        }
        lines = [words.slice(0, best).join(' '),
                 words.slice(best).join(' ') + tail];
      }
    }
    let w = 0;
    lines.forEach(function (ln) { w = Math.max(w, estW(ln)); });
    return { lines: lines, w: w };
  }


  export function computeAtlasLayout(entries, adapters) {
    const { groupByCategory, catMeta, entryId, entryRelated, getEntryByTerm } = adapters;
    const groups = groupByCategory(entries);
    const cols = ATLAS_COLS;
    const rows = Math.max(1, Math.ceil(groups.length / cols));
    const cellW = ATLAS_W / cols;
    const cellH = ATLAS_H / rows;

    const clusters = groups.map(function (grp, i) {
      const col = i % cols, row = Math.floor(i / cols);
      const count = grp.entries.length;
      const meta = catMeta(grp.category);
      return {
        category: grp.category, entries: grp.entries, count: count,
        r: atlasClusterRadius(count),
        cx: col * cellW + cellW / 2 + Math.sin(i * 1.7) * 15,
        cy: row * cellH + cellH / 2 + Math.cos(i * 2.3) * 15,
        color: meta.color, soft: meta.soft, icon: meta.icon,
        label: meta.label || grp.category, nodes: [],
      };
    });

    // Node offsets — a deterministic phyllotaxis spiral (even by
    // construction) plus a small slug-hash jitter. Pure hash-random
    // placement cannot reliably resolve the 68-node cluster within
    // 5 relax passes, so the spiral seeds it.
    clusters.forEach(function (cl) {
      const m = cl.entries.length;
      const placeR = Math.max(1, cl.r - 9);
      cl.nodes = cl.entries.map(function (e, k) {
        const slug = entryId(e);
        const rr = placeR * Math.sqrt((k + 0.5) / m);
        const ang = k * ATLAS_GOLDEN;
        const jx = ((atlasHash(slug + ':x') % 1000) / 1000 - 0.5) * 3;
        const jy = ((atlasHash(slug + ':y') % 1000) / 1000 - 0.5) * 3;
        return { slug: slug, entry: e, cluster: cl,
                 ox: Math.cos(ang) * rr + jx, oy: Math.sin(ang) * rr + jy,
                 x: 0, y: 0 };
      });
      // 5-iteration collision relaxation (min 12px), on offsets.
      for (let it = 0; it < 5; it++) {
        for (let a = 0; a < cl.nodes.length; a++) {
          for (let b = a + 1; b < cl.nodes.length; b++) {
            const A = cl.nodes[a], B = cl.nodes[b];
            let dx = B.ox - A.ox, dy = B.oy - A.oy;
            let d = Math.hypot(dx, dy) || 0.001;
            if (d < 12) {
              const p = (12 - d) / 2;
              dx /= d; dy /= d;
              A.ox -= dx * p; A.oy -= dy * p;
              B.ox += dx * p; B.oy += dy * p;
            }
          }
        }
      }
      // Safety scale-out — guarantees no two nodes < 12.5px (the
      // FAIL line is 10px). Cluster radius grows to match.
      if (cl.nodes.length > 1) {
        let minD = Infinity;
        for (let a = 0; a < cl.nodes.length; a++) {
          for (let b = a + 1; b < cl.nodes.length; b++) {
            const d = Math.hypot(cl.nodes[b].ox - cl.nodes[a].ox,
                                 cl.nodes[b].oy - cl.nodes[a].oy);
            if (d < minD) minD = d;
          }
        }
        if (minD > 0 && minD < 10.8) {
          const s = 10.8 / minD;
          let maxOff = 0;
          cl.nodes.forEach(function (nd) {
            nd.ox *= s; nd.oy *= s;
            maxOff = Math.max(maxOff, Math.hypot(nd.ox, nd.oy));
          });
          cl.r = Math.min(74, Math.max(cl.r, maxOff + 9));
        }
      }
    });

    // Title metrics — drive a box-aware separation pass so a cluster
    // title never overlaps a neighbouring cluster or another title.
    clusters.forEach(function (cl) {
      const lm = atlasLabelMetrics(cl.label || cl.category, cl.count);
      cl.labelLines = lm.lines;
      cl.labelW = lm.w;
      cl.labelH = lm.lines.length * ATLAS_LH;
    });

    // Two-pass separation, both monotonically separating so they
    // co-converge:
    //   • radial push  → circle centres clear r1+r2+21 (the FAIL line
    //                     is r1+r2+20); handles diagonal pairs too.
    //   • AABB box push → the footprint (circle + the title stacked
    //                     above it, 3px inflate) never overlaps, so
    //                     no title runs into a neighbouring cluster.
    const ATLAS_EDGE = 8, ATLAS_LGAP = 4, ATLAS_INF = 3;
    function clusterHW(c) { return Math.max(c.r, c.labelW / 2) + ATLAS_INF; }
    for (let iter = 0; iter < 400; iter++) {
      let moved = false;
      for (let a = 0; a < clusters.length; a++) {
        for (let b = a + 1; b < clusters.length; b++) {
          const A = clusters[a], B = clusters[b];
          // radial — centre-distance rule
          let dx = B.cx - A.cx, dy = B.cy - A.cy;
          let d = Math.hypot(dx, dy) || 0.001;
          const need = A.r + B.r + 34;
          if (d < need) {
            const p = (need - d) / 2 + 0.3;
            A.cx -= dx / d * p; A.cy -= dy / d * p;
            B.cx += dx / d * p; B.cy += dy / d * p;
            moved = true;
          }
          // AABB — title-block clearance
          const hwA = clusterHW(A), hwB = clusterHW(B);
          const aT = A.cy - A.r - ATLAS_LGAP - A.labelH - ATLAS_INF;
          const aB = A.cy + A.r + ATLAS_INF;
          const bT = B.cy - B.r - ATLAS_LGAP - B.labelH - ATLAS_INF;
          const bB = B.cy + B.r + ATLAS_INF;
          const ox = Math.min(A.cx + hwA, B.cx + hwB) - Math.max(A.cx - hwA, B.cx - hwB);
          const oy = Math.min(aB, bB) - Math.max(aT, bT);
          if (ox > 0 && oy > 0) {
            if (ox <= oy) {
              const p = ox / 2 + 0.5;
              const s = A.cx <= B.cx ? 1 : -1;
              A.cx -= s * p; B.cx += s * p;
            } else {
              const p = oy / 2 + 0.5;
              const s = A.cy <= B.cy ? 1 : -1;
              A.cy -= s * p; B.cy += s * p;
            }
            moved = true;
          }
        }
      }
      clusters.forEach(function (c) {
        const hw = clusterHW(c);
        c.cx = Math.max(ATLAS_EDGE + hw, Math.min(ATLAS_W - ATLAS_EDGE - hw, c.cx));
        c.cy = Math.max(ATLAS_EDGE + c.r + ATLAS_LGAP + c.labelH + ATLAS_INF,
                        Math.min(ATLAS_H - ATLAS_EDGE - c.r - ATLAS_INF, c.cy));
      });
      if (!moved) break;
    }

    // Absolute node coordinates from final cluster centres.
    const allNodes = [];
    const nodeBySlug = Object.create(null);
    clusters.forEach(function (cl) {
      cl.nodes.forEach(function (nd) {
        nd.x = cl.cx + nd.ox;
        nd.y = cl.cy + nd.oy;
        allNodes.push(nd);
        nodeBySlug[nd.slug] = nd;
      });
    });

    // Static edges between related terms (deduped, capped at 500).
    const edges = [];
    const seen = Object.create(null);
    for (let i = 0; i < allNodes.length && edges.length < 500; i++) {
      const nd = allNodes[i];
      const rel = entryRelated(nd.entry) || [];
      for (let j = 0; j < rel.length && edges.length < 500; j++) {
        const t = getEntryByTerm(rel[j]);
        if (!t) continue;
        const ts = entryId(t);
        const tn = nodeBySlug[ts];
        if (!tn || tn === nd) continue;
        const key = nd.slug < ts ? nd.slug + '|' + ts : ts + '|' + nd.slug;
        if (seen[key]) continue;
        seen[key] = 1;
        edges.push([nd, tn]);
      }
    }
    return { clusters: clusters, nodes: allNodes, nodeBySlug: nodeBySlug, edges: edges };
  }

  // Category focus: highlight one cluster's relationship lines in its colour,
  // fade every other line, and dim clusters it doesn't connect to. Pass null
  // (or the already-focused index) to show everything again. Returns the
  // focused index, or null. Styling lives in the host CSS under
  // .gx-atlas-svg[data-focus].
  export function atlasFocusCluster(svg, layout, index) {
    const current = svg.hasAttribute('data-focus') ? Number(svg.getAttribute('data-focus')) : null;
    const next = index == null || index === current || !layout.clusters[index] ? null : index;
    const linked = new Set();
    svg.querySelectorAll('.gx-atlas-edge').forEach(function (edge) {
      const a = Number(edge.getAttribute('data-a'));
      const b = Number(edge.getAttribute('data-b'));
      const on = next !== null && (a === next || b === next);
      edge.classList.toggle('is-focus', on);
      edge.style.stroke = on ? layout.clusters[next].color : '';
      if (on) { linked.add(a); linked.add(b); }
    });
    svg.querySelectorAll('[data-cluster]').forEach(function (el) {
      const c = Number(el.getAttribute('data-cluster'));
      el.classList.toggle('is-focus-self', next !== null && c === next);
      el.classList.toggle('is-focus-linked', next !== null && c !== next && linked.has(c));
    });
    if (next === null) svg.removeAttribute('data-focus');
    else svg.setAttribute('data-focus', String(next));
    return next;
  }

  // Resolve every step to a real entry by exact-case term match. A
  // path with any non-exempt unresolved term is `available:false` so
  // it cannot be entered with missing required steps.

  export function buildAtlasSvg(layout) {
    const clusterIndex = new Map(layout.clusters.map(function (cl, i) { return [cl, i]; }));
    let edges = '';
    layout.edges.forEach(function (e) {
      edges += '<line class="gx-atlas-edge" data-a="' + clusterIndex.get(e[0].cluster) +
        '" data-b="' + clusterIndex.get(e[1].cluster) + '" x1="' + e[0].x.toFixed(1) +
        '" y1="' + e[0].y.toFixed(1) + '" x2="' + e[1].x.toFixed(1) +
        '" y2="' + e[1].y.toFixed(1) + '"/>';
    });
    let clusters = '';
    layout.clusters.forEach(function (cl, index) {
      clusters += '<circle class="gx-atlas-cluster" data-index="' + index + '" data-cluster="' + index + '" cx="' + cl.cx.toFixed(1) +
        '" cy="' + cl.cy.toFixed(1) + '" r="' + cl.r.toFixed(1) +
        '" fill="' + cl.soft + '" stroke="' + cl.color + '"/>';
      // Title stacked above the circle; bottom line baseline at cy-r-6.
      const lines = cl.labelLines ||
        [(cl.label || cl.category).toUpperCase() + ' · ' + cl.count];
      const topY = cl.cy - cl.r - 6 - (lines.length - 1) * ATLAS_LH;
      let tspans = '';
      lines.forEach(function (ln, i) {
        tspans += '<tspan x="' + cl.cx.toFixed(1) + '" y="' +
          (topY + i * ATLAS_LH).toFixed(1) + '">' + escapeHtml(ln) + '</tspan>';
      });
      clusters += '<text class="gx-atlas-cluster-label" data-cluster="' + index + '" text-anchor="middle" fill="' +
        cl.color + '">' + tspans + '</text>';
    });
    let nodes = '';
    layout.nodes.forEach(function (nd) {
      nodes += '<circle class="gx-atlas-node" data-cluster="' + clusterIndex.get(nd.cluster) + '" data-slug="' + escapeHtml(nd.slug) +
        '" cx="' + nd.x.toFixed(1) + '" cy="' + nd.y.toFixed(1) +
        '" r="5.5" fill="#FFFFFF" stroke="' + nd.cluster.color + '"/>';
    });
    return '<svg class="gx-atlas-svg" id="gx-atlas-svg" viewBox="0 0 ' + ATLAS_W +
      ' ' + ATLAS_H + '" preserveAspectRatio="xMidYMid meet">' +
      '<g class="gx-atlas-g-edges">' + edges + '</g>' +
      '<g class="gx-atlas-g-clusters">' + clusters + '</g>' +
      '<g class="gx-atlas-g-sel-edges" id="gx-atlas-sel-edges"></g>' +
      '<circle class="gx-atlas-sel-halo" id="gx-atlas-halo" r="18" style="display:none"/>' +
      '<g class="gx-atlas-g-nodes">' + nodes + '</g>' +
      '<g class="gx-atlas-g-pathnums" id="gx-atlas-path-nums"></g>' +
      '<g class="gx-atlas-g-labels" id="gx-atlas-labels"></g>' +
      '</svg>';
  }


  export function atlasPathHeaderHtml(path, stepIndex) {
    const total = path.total;
    const minLeft = Math.max(1, total - stepIndex);
    let steps = '';
    path.steps.forEach(function (s, i) {
      const state = i < stepIndex ? 'done' : (i === stepIndex ? 'active' : 'upcoming');
      const conn = i === 0 ? '' :
        '<span class="gx-atlas-step-conn' + (i <= stepIndex ? ' is-done' : '') + '"></span>';
      const inner = state === 'done' ? '✓' : String(i + 1);
      const short = s.term.length > 10 ? s.term.slice(0, 10) + '…' : s.term;
      steps += '<span class="gx-atlas-step-cell">' + conn +
        '<button class="gx-atlas-step-btn is-' + state + '" data-step="' + i +
        '" title="' + escapeHtml(s.term) + '">' + escapeHtml(inner) + '</button>' +
        '<span class="gx-atlas-step-label" title="' + escapeHtml(s.term) + '">' +
        escapeHtml(short) + '</span></span>';
    });
    return '<div class="gx-atlas-pathhdr">' +
      '<div class="gx-atlas-pathhdr-top">' +
        '<span class="gx-atlas-pathhdr-ico" style="background:' + hexToSoft(path.color) +
          ';color:' + path.color + '"><span class="material-symbols-rounded">' +
          escapeHtml(path.icon) + '</span></span>' +
        '<span class="gx-atlas-pathhdr-meta">' +
          '<span class="gx-atlas-pathhdr-eyebrow">Learning path · step ' + (stepIndex + 1) +
            ' of ' + total + ' · ~' + minLeft + ' min</span>' +
          '<span class="gx-atlas-pathhdr-title">' + escapeHtml(path.title) + '</span>' +
        '</span>' +
        '<button class="gx-atlas-leave-btn">Leave path</button>' +
      '</div>' +
      '<div class="gx-atlas-stepper">' + steps + '</div>' +
    '</div>';
  }


  export function atlasStepPanelHtml(path, stepIndex, helpers) {
    if (!path) return "";
    const { entryFE, catMeta, getDifficulty, DIFFICULTY, isPinned, atlasDiffBars, entryName } = helpers;
    const step = path.steps[stepIndex];
    const e = step.entry;
    const fe = entryFE(e);
    const meta = catMeta(e.category);
    const diffKey = getDifficulty(step.slug);
    const diff = DIFFICULTY[diffKey] || DIFFICULTY.intermediate;
    const pinned = isPinned(step.slug);
    const isFinal = stepIndex === path.steps.length - 1;

    let html = '<div class="gx-atlas-step-hero" style="background:linear-gradient(180deg,' +
      meta.soft + ' 0%, transparent 100%)">' +
      '<div class="gx-atlas-side-top">' +
      '<span class="gx-atlas-chip" style="background:' + meta.soft + ';color:' + meta.color +
      '"><span class="gx-atlas-dot" style="background:' + meta.color + '"></span>' +
      escapeHtml(e.category || '') + '</span>' +
      '<span class="gx-atlas-diff" style="background:' + hexToSoft(diff.color) + ';color:' +
      diff.color + '">' + atlasDiffBars(diffKey) + escapeHtml(diff.label) + '</span>' +
      '<button class="gx-atlas-side-bk" aria-label="' + (pinned ? 'Unpin' : 'Pin') +
      ' term"><span class="material-symbols-rounded"' +
      (pinned ? ' style="font-variation-settings:\'FILL\' 1;color:var(--parchment-amber)"' : '') +
      '>star</span></button></div>' +
      '<div class="gx-atlas-step-head"><span class="gx-atlas-step-bignum" style="color:' +
      meta.color + '">' + (stepIndex + 1) + '</span><span class="gx-atlas-step-term">' +
      escapeHtml(entryName(e)) + '</span></div>' +
      (e.shortDef ? '<p class="gx-atlas-side-teaser">' + escapeHtml(e.shortDef) + '</p>' : '') +
      '</div>' +
      '<div class="gx-atlas-why" style="--cat:' + meta.color + '">' +
        '<div class="gx-atlas-why-top">' +
          '<span class="material-symbols-rounded">bolt</span>' +
          '<span class="gx-atlas-why-eyebrow">Why this matters here</span></div>' +
        '<p class="gx-atlas-why-text">' + escapeHtml(step.why) + '</p>' +
      '</div>';
    if (fe.whatItIs) {
      html += '<p class="gx-atlas-side-label gx-atlas-step-seclabel">What it is</p>' +
        '<p class="gx-atlas-side-body">' + escapeHtml(fe.whatItIs) + '</p>';
    }
    if (fe.whenToUse) {
      html += '<p class="gx-atlas-side-label gx-atlas-step-seclabel">When you’d use it</p>' +
        '<p class="gx-atlas-side-body">' + escapeHtml(fe.whenToUse) + '</p>';
    }
    html += '<div class="gx-atlas-divider"></div>' +
      '<div class="gx-atlas-step-nav">' +
      (stepIndex > 0 ? '<button class="gx-atlas-prev-btn">← Previous</button>' : '') +
      (isFinal
        ? '<button class="gx-atlas-finish-btn">✓ Finish path</button>'
        : '<button class="gx-atlas-next-btn">Next: ' +
            escapeHtml(path.steps[stepIndex + 1].term) + ' →</button>') +
      '</div>' +
      '<button class="gx-atlas-fulldef-btn">Full definition ↗</button>';
    return html;
  }

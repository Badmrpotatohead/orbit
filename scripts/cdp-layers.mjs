#!/usr/bin/env node
// scripts/cdp-layers.mjs
//
// Audits Orbit's renderer for compositor-layer-promoting CSS. This is the
// diagnostic for "Layerize is 24% of the trace" — it walks the live DOM,
// reads computed styles, and reports every element whose CSS forces (or
// strongly hints) a dedicated GPU compositor layer, plus the property that
// caused it.
//
// Excessive composited layers blow the GPU layer-memory budget, causing
// texture eviction/thrash — felt as hover/drag stutter, seen as "lost
// colors" when the GPU process drops fidelity under pressure.
//
// Unlike the raw CDP LayerTree domain (flaky through Electron), this maps
// findings straight onto fixable CSS properties.
//
// Usage:
//   node scripts/cdp-layers.mjs                 # full report
//   node scripts/cdp-layers.mjs --top=N         # only N biggest offenders
//   node scripts/cdp-layers.mjs --json          # raw JSON
//
// Requires: orbit config devtools.remoteDebugging = true, Orbit running.
//
// Exit codes: 0 ok | 1 usage | 2 CDP unreachable | 3 no target | 4 error

import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
let topN = 40;
let jsonMode = false;
for (const a of args) {
  if (a === '--json') jsonMode = true;
  else if (a.startsWith('--top=')) topN = Number(a.slice('--top='.length)) || 40;
}

let port = 9222;
try {
  const cfg = JSON.parse(readFileSync(join(homedir(), '.orbit', 'config.json'), 'utf8'));
  port = cfg.devtools?.remoteDebuggingPortActive ?? cfg.devtools?.remoteDebuggingPort ?? 9222;
} catch { /* default port */ }

let targets;
try {
  targets = await CDP.List({ host: 'localhost', port });
} catch (err) {
  console.error(`Failed to reach CDP on port ${port}: ${err?.message || err}`);
  console.error('Is Orbit running with devtools.remoteDebugging = true?');
  process.exit(2);
}
const pageTargets = targets.filter(t => t.type === 'page' && !t.url.startsWith('devtools://'));
const target =
  pageTargets.find(t => { try { return !new URL(t.url).hash; } catch { return false; } }) ||
  pageTargets[0];
if (!target) {
  console.error('No suitable page target found.');
  process.exit(3);
}

// This expression runs INSIDE the renderer. It walks every element, reads
// getComputedStyle, and flags layer-promoting / paint-heavy properties.
const AUDIT_EXPR = `(() => {
  const all = document.querySelectorAll('*');
  const tally = {};
  const offenders = [];
  for (const el of all) {
    if (!(el instanceof Element)) continue;
    const cs = getComputedStyle(el);
    const reasons = [];
    if (cs.willChange && cs.willChange !== 'auto')
      reasons.push('will-change:' + cs.willChange);
    if (cs.transform && cs.transform !== 'none')
      reasons.push('transform');
    if (cs.filter && cs.filter !== 'none')
      reasons.push('filter');
    if (cs.backdropFilter && cs.backdropFilter !== 'none' && cs.backdropFilter !== '')
      reasons.push('backdrop-filter');
    if (cs.position === 'fixed') reasons.push('position:fixed');
    if (cs.position === 'sticky') reasons.push('position:sticky');
    if (cs.mixBlendMode && cs.mixBlendMode !== 'normal')
      reasons.push('mix-blend-mode');
    if (cs.contain && cs.contain !== 'none')
      reasons.push('contain:' + cs.contain);
    if (cs.animationName && cs.animationName !== 'none')
      reasons.push('animation:' + cs.animationName);
    if (cs.perspective && cs.perspective !== 'none')
      reasons.push('perspective');
    const tag = el.tagName;
    if (tag === 'CANVAS' || tag === 'VIDEO' || tag === 'IFRAME')
      reasons.push('media-element');
    if (!reasons.length) continue;

    for (const r of reasons) {
      const key = r.split(':')[0];
      tally[key] = (tally[key] || 0) + 1;
    }
    const rect = el.getBoundingClientRect();
    const cls = (typeof el.className === 'string' && el.className) ? el.className : '';
    offenders.push({
      tag: tag.toLowerCase(),
      id: el.id || '',
      cls: cls.trim().split(/\\s+/).filter(Boolean).slice(0, 4).join('.'),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      area: Math.round(rect.width * rect.height),
      visible: rect.width > 0 && rect.height > 0,
      reasons,
    });
  }
  offenders.sort((a, b) => b.area - a.area);
  return {
    totalElements: all.length,
    promotingElements: offenders.length,
    tally,
    offenders,
  };
})()`;

const client = await CDP({ target, host: 'localhost', port });
try {
  const { result, exceptionDetails } = await client.send('Runtime.evaluate', {
    expression: AUDIT_EXPR,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) {
    console.error('Audit expression threw:');
    console.error(JSON.stringify(exceptionDetails, null, 2));
    process.exit(4);
  }
  const data = result.value;

  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
    process.exit(0);
  }

  console.log(`\n=== Orbit compositor-layer CSS audit ===`);
  console.log(`Target: ${target.url}`);
  console.log(`Total elements in DOM: ${data.totalElements}`);
  console.log(`Elements with layer-promoting / paint-heavy CSS: ${data.promotingElements}`);
  const visibleOffenders = data.offenders.filter(o => o.visible);
  console.log(`  ...of which currently visible (non-zero box): ${visibleOffenders.length}\n`);

  console.log(`--- Promoting property tally (element count per property) ---`);
  Object.entries(data.tally)
    .sort((a, b) => b[1] - a[1])
    .forEach(([prop, count]) => console.log(`  ${String(count).padStart(4)}  ${prop}`));

  console.log(`\n--- Biggest offenders by rendered area (top ${topN}) ---`);
  data.offenders.slice(0, topN).forEach((o, i) => {
    const sel = `<${o.tag}${o.id ? '#' + o.id : ''}${o.cls ? '.' + o.cls : ''}>`;
    const vis = o.visible ? '' : ' [hidden]';
    console.log(
      `${String(i + 1).padStart(3)}. ${String(o.w).padStart(5)}x${String(o.h).padEnd(5)} ` +
      `${sel}${vis}`,
    );
    console.log(`      ${o.reasons.join(', ')}`);
  });
  console.log('');
} catch (err) {
  console.error('Layer audit failed:', err?.message || err);
  process.exit(4);
} finally {
  await client.close();
}

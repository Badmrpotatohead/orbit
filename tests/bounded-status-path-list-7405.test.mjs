import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';

import {
  STATUS_INLINE_PATH_LIMIT,
  formatBoundedPathList,
  formatBoundedPathPreview,
} from '../src/bounded-status-path-list.js';
import {
  buildAutoPushRecoveryRecord,
  describeAutoPushRecoveryCondition,
} from '../src/auto-push-divergence-recovery.js';

const require = createRequire(import.meta.url);
const actionPolicy = require('../src/modules/pipeline-action-policy.cjs');
const helperCjs = require('../src/modules/bounded-status-path-list.cjs');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
const recoverySource = readFileSync(join(root, 'src', 'auto-push-divergence-recovery.js'), 'utf8');

function manyPaths(count, prefix = 'tools/worldgen-pipeline/scripts/file-') {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index + 1).padStart(3, '0')}.mjs`);
}

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `${name} must exist in the desktop pipeline source`);
  const open = pipelineSource.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < pipelineSource.length && depth > 0) {
    const char = pipelineSource[index++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return pipelineSource.slice(match.index, index);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

const guidanceContext = vm.createContext({
  OrbitPipelineActionPolicy: actionPolicy,
  OrbitBoundedStatusPathList: helperCjs,
  _rpCoordinatorMetadataFromItem: (item) => item?.metadata || null,
  esc,
});
vm.runInContext(
  [
    extractFunction('_rpStatusPathList'),
    extractFunction('_rpGuidanceModel'),
    extractFunction('_rpAutoPushRecoveryPaths'),
    extractFunction('rpTerminalGuidanceModel'),
    extractFunction('rpTerminalGuidance'),
    extractFunction('rpRenderTerminalGuidanceInnerHtml'),
    'this.rpTerminalGuidance = rpTerminalGuidance;',
    'this.rpTerminalGuidanceModel = rpTerminalGuidanceModel;',
    'this.rpRenderTerminalGuidanceInnerHtml = rpRenderTerminalGuidanceInnerHtml;',
  ].join('\n'),
  guidanceContext,
);

test('#7405 STATUS_INLINE_PATH_LIMIT is the named inline cap of 3', () => {
  assert.equal(STATUS_INLINE_PATH_LIMIT, 3);
  assert.equal(helperCjs.STATUS_INLINE_PATH_LIMIT, 3);
});

test('#7405 two or three paths stay fully inline', () => {
  assert.equal(formatBoundedPathPreview(['a.js', 'b.js']), 'a.js, b.js');
  assert.equal(formatBoundedPathPreview(['a.js', 'b.js', 'c.js']), 'a.js, b.js, c.js');
  const three = formatBoundedPathList(['a.js', 'b.js', 'c.js']);
  assert.equal(three.truncated, false);
  assert.equal(three.remainder, 0);
  assert.deepEqual(three.paths, ['a.js', 'b.js', 'c.js']);
});

test('#7405 a long list previews the cap and keeps the remainder', () => {
  const paths = manyPaths(315);
  const bounded = formatBoundedPathList(paths);
  assert.equal(bounded.shown.length, 3);
  assert.equal(bounded.remainder, 312);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.preview, `${paths.slice(0, 3).join(', ')}, and 312 more`);
  assert.equal(bounded.paths.length, 315);
  assert.equal(bounded.paths[314], paths[314]);
});

test('#7405 dirty-checkout recovery summary leads with the action and does not dump the list', () => {
  const paths = manyPaths(315);
  const record = buildAutoPushRecoveryRecord({
    ok: true,
    attempts: 1,
    publishedAt: '2026-09-11T05:27:37.602Z',
    localRefAdvance: {
      advanced: false,
      reason: "This project's checkout is dirty and cannot advance. Attached worktree: C:\\Sivants Projects\\Image Studio.",
      attachedWorktreePath: 'C:\\Sivants Projects\\Image Studio',
      blockingDirtyPaths: paths,
    },
  });
  assert.match(record.summary, /^This project's checkout is dirty and cannot advance\./);
  assert.match(record.summary, /Commit, discard, or gitignore/);
  assert.match(record.summary, /and 312 more/);
  assert.doesNotMatch(record.summary, new RegExp(paths[20].replace(/[\\.^$+?()[\]{}|]/g, '\\$&')));
  assert.deepEqual(record.localRefAdvance.blockingDirtyPaths, paths);
});

test('#7405 recovery action labels cap dirty and conflicting path lists', () => {
  const dirty = describeAutoPushRecoveryCondition({
    localRefAdvance: { blockingDirtyPaths: manyPaths(20, 'assets/images/pano-') },
  });
  assert.match(dirty.actionLabel, /this project's checkout is dirty and cannot advance/i);
  assert.match(dirty.actionLabel, /and 17 more/);
  assert.doesNotMatch(dirty.actionLabel, /pano-020/);

  const conflict = describeAutoPushRecoveryCondition({
    ahead: 1,
    behind: 1,
    conflictingPaths: manyPaths(12, 'src/conflict-'),
  });
  assert.match(conflict.actionLabel, /and 9 more/);
  assert.match(conflict.actionLabel, /src\/conflict-001\.mjs/);
  assert.doesNotMatch(conflict.actionLabel, /conflict-012/);
});

test('#7405 pipeline guidance caps a legacy unbounded summary using stored paths', () => {
  const paths = manyPaths(200);
  const sentence = guidanceContext.rpTerminalGuidance({
    status: 'integrated_not_published',
    metadata: {
      autoPushRecovery: {
        status: 'published',
        publishedAt: '2026-09-11T05:27:37.602Z',
        attempts: 1,
        summary: `Published at 2026-09-11T05:27:37.602Z after 1-attempt recovery; local branch ref was not advanced: attached worktree C:\\Sivants Projects\\Image Studio is dirty and cannot advance: ${paths.join(', ')}`,
        localRefAdvance: {
          advanced: false,
          attachedWorktreePath: 'C:\\Sivants Projects\\Image Studio',
          blockingDirtyPaths: paths,
        },
      },
    },
  });
  assert.match(sentence, /^This project's checkout is dirty and cannot advance\./);
  assert.match(sentence, /and 197 more/);
  assert.doesNotMatch(sentence, new RegExp(paths[50].replace(/[\\.^$+?()[\]{}|]/g, '\\$&')));
});

test('#7405 a small dirty list stays inline without an expander', () => {
  const model = guidanceContext.rpTerminalGuidanceModel({
    status: 'integrated_not_published',
    metadata: {
      autoPushRecovery: {
        status: 'published',
        publishedAt: '2026-09-11T05:27:37.602Z',
        attempts: 1,
        localRefAdvance: {
          advanced: false,
          attachedWorktreePath: 'C:\\Sivants Projects\\Image Studio',
          blockingDirtyPaths: ['notes.txt', 'scratch.js'],
        },
      },
    },
  });
  assert.equal(model.truncated, false);
  assert.match(model.sentence, /notes\.txt, scratch\.js/);
  const html = guidanceContext.rpRenderTerminalGuidanceInnerHtml(model);
  assert.doesNotMatch(html, /<details/);
  assert.doesNotMatch(html, /Copy paths/);
  assert.match(html, /notes\.txt, scratch\.js/);
});

test('#7405 a long dirty list keeps the full paths in an expander and copy control', () => {
  const paths = manyPaths(315);
  const model = guidanceContext.rpTerminalGuidanceModel({
    status: 'integrated_not_published',
    metadata: {
      autoPushRecovery: {
        status: 'published',
        publishedAt: '2026-09-11T05:27:37.602Z',
        attempts: 1,
        localRefAdvance: {
          advanced: false,
          attachedWorktreePath: 'C:\\Sivants Projects\\Image Studio',
          blockingDirtyPaths: paths,
        },
      },
    },
  });
  assert.equal(model.truncated, true);
  assert.equal(model.paths.length, 315);
  const html = guidanceContext.rpRenderTerminalGuidanceInnerHtml(model);
  assert.match(html, /rp-terminal-guidance__lead/);
  assert.match(html, /Show all 315 paths/);
  assert.match(html, /rp-terminal-guidance__copy/);
  assert.match(html, /Copy paths/);
  assert.match(html, new RegExp(paths[314].replace(/[\\.^$+?()[\]{}|]/g, '\\$&')));
  const preview = html.split('<details')[0];
  assert.doesNotMatch(preview, new RegExp(paths[20].replace(/[\\.^$+?()[\]{}|]/g, '\\$&')));
});

test('#7405 pending-integration conflicts use the same cap', () => {
  const conflicts = manyPaths(8, 'src/merge-');
  const sentence = guidanceContext.rpTerminalGuidance({
    status: 'pending_integration',
    terminalReason: { state: 'PENDING_INTEGRATION', evidence: { runBranch: 'run/q1', conflictingPaths: conflicts } },
  });
  assert.match(sentence, /and 5 more/);
  assert.doesNotMatch(sentence, /merge-008/);
});

test('#7405 the dirty recovery reason no longer interpolates the unbounded path array', () => {
  assert.doesNotMatch(recoverySource, /dirtyPaths\.join\(/);
  assert.match(recoverySource, /STATUS_INLINE_PATH_LIMIT|formatBoundedPathPreview|formatBoundedPathList/);
});

test('#7405 dashboard loads the shared helper before the pipeline card renderer', () => {
  const dashboard = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');
  const helperAt = dashboard.indexOf('src="modules/bounded-status-path-list.cjs"');
  const pipelineAt = dashboard.indexOf('src="modules/pipeline.js"');
  assert.ok(helperAt >= 0, 'dashboard must load bounded-status-path-list.cjs');
  assert.ok(pipelineAt > helperAt, 'the helper must load before pipeline.js');
  const css = readFileSync(join(root, 'src', 'dashboard.css'), 'utf8');
  assert.match(css, /\.rp-terminal-guidance\s*\{[^}]*var\(--rp-ink-soft\)/s);
  assert.match(css, /\.rp-terminal-guidance__lead\s*\{[^}]*var\(--rp-ink\)/s);
  assert.match(pipelineSource, /var\(--rp-state-needs-you\)/);
  assert.doesNotMatch(pipelineSource, /rp-terminal-guidance__copy[^;]*background:#[0-9a-fA-F]{3,8}/);
});

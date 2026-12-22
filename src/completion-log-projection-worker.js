import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { basename, dirname } from 'node:path';
import { withCompletionParseContext } from './completion-parse-telemetry.js';

import {
  appendMainEntry,
  completionBlocksWithIdentity,
  hasCompactSentinelAtTop,
  readCompletionLog,
  updateCompletionLogEntry,
} from './completion-log.js';
import { completionLogPromptNumbers } from './completion-log-accounting.js';

function digest(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}

function prepare(args = {}) {
  return withCompletionParseContext({ caller: 'publication-prepare',
    project: args.authority?.row?.project || basename(dirname(args.logPath)) }, () => prepareInWorker(args));
}

function prepareInWorker({ logPath, entry, promptLabel = null, authority = {} } = {}) {
  const before = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
  const activeBefore = before.sources[0]?.active.content || '';
  const leakedBlocks = activeBefore.includes('Orbit Compact Log')
    ? completionBlocksWithIdentity(activeBefore)
    : [];
  if (promptLabel && completionLogPromptNumbers(activeBefore).has(String(promptLabel))) {
    const field = name => entry.match(new RegExp(`^\\*\\*${name}:\\*\\*\\s*(.*)$`, 'mi'))?.[1]?.trim() || '';
    const files = field('Files changed');
    const correction = updateCompletionLogEntry(logPath, promptLabel, {
      status: field('Status'),
      commit: field('Commit'),
      filesChanged: files && files !== 'none' ? files.split(',').map(path => path.trim()).filter(Boolean) : [],
    });
    const corrected = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
    return {
      alreadyPresent: !correction.changed,
      activeHash: digest(corrected.sources[0]?.active.content || ''),
      archiveHash: digest(corrected.sources[0]?.archive.content || ''),
      leakedBlockIds: leakedBlocks.map(block => block.id).sort(),
      healTelemetry: null,
      inspectedBlocks: leakedBlocks.length,
    };
  }
  const append = appendMainEntry(logPath, entry, authority) || {};
  const after = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
  const activeAfter = after.sources[0]?.active.content || '';
  const archiveAfter = after.sources[0]?.archive.content || '';
  return {
    activeHash: digest(activeAfter),
    archiveHash: digest(archiveAfter),
    leakedBlockIds: leakedBlocks.map(block => block.id).sort(),
    healTelemetry: append.healTelemetry || null,
    inspectedBlocks: leakedBlocks.length,
  };
}

function replay(args = {}) {
  const family = readCompletionLog(args.logPath, { scope: 'family', includeRotated: false });
  const active = family.sources[0]?.active.content || '';
  const hybrid = active.includes('Orbit Compact Log')
    && (!hasCompactSentinelAtTop(active) || /^\*\*Notes:\*\*/m.test(active.replace(/^\uFEFF/, '')));
  if (hybrid) {
    return {
      incompatibleHybrid: true,
      inspectedBlocks: completionBlocksWithIdentity(active).length,
      healTelemetry: null,
    };
  }
  return { ...prepare(args), semanticReplay: true };
}

parentPort.on('message', message => {
  const started = performance.now();
  try {
    const result = message?.op === 'prepare-batch'
      ? { entries: (message.args?.entries || []).map(entry => prepare({ ...entry, logPath: message.args.logPath })) }
      : message?.op === 'replay'
      ? replay(message?.args || {})
      : prepare(message?.args || {});
    parentPort.postMessage({
      result,
      workerMs: Math.max(1, Math.round(performance.now() - started)),
    });
  } catch (error) {
    parentPort.postMessage({
      error: {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: error?.code || null,
      },
    });
  }
});

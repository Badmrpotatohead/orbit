import { createHash } from 'node:crypto';

export const POLICY_VERSION = 1;
export const POLICY_START_MARKER = `[ORBIT_SHARED_WORKTREE_POLICY v${POLICY_VERSION}]`;
export const POLICY_END_MARKER = '[/ORBIT_SHARED_WORKTREE_POLICY]';
export const POLICY_SOURCE_ID = 'src/shared-worktree-policy.js';
export const ISOLATED_POLICY_VERSION = 1;
export const ISOLATED_POLICY_START_MARKER = `[ORBIT_ISOLATED_WORKTREE_POLICY v${ISOLATED_POLICY_VERSION}]`;
export const ISOLATED_POLICY_END_MARKER = '[/ORBIT_ISOLATED_WORKTREE_POLICY]';
export const PERSISTENT_POLICY_VERSION = 1;
export const PERSISTENT_POLICY_START_MARKER = `[ORBIT_PERSISTENT_WORKTREE_POLICY v${PERSISTENT_POLICY_VERSION}]`;
export const PERSISTENT_POLICY_END_MARKER = '[/ORBIT_PERSISTENT_WORKTREE_POLICY]';

const POLICY_BODY = `Mechanical safeguards prevail unless valid structured clean-tree metadata stops the run before editing.
- Unrelated tracked/untracked changes are expected. Continue when starting-state and ownership evidence confirms this.
- Follow Orbit snapshots/ownership evidence. Never modify, stage, revert, overwrite, delete, stash, or commit another task's work.
- Target-file dirtiness alone is not fatal. Preserve compatible non-overlapping changes; stop for same-line conflicts or unverifiable ownership.
- Generated/build/indexer/pipeline output is non-blocking only when snapshot/overlap evidence says it is unrelated.
- Stage only task-owned changes through Orbit safe staging. Never bypass the commit guard. Report blocked/quarantined commits truthfully; do not rewrite history.
Reporting: "Continued safely. Existing unrelated changes were left untouched." / "Stopped because another task changed the same lines in <path>." / "Orbit could not verify ownership of changes in <path>, so the task stopped without modifying them." / "This task requires a clean repository because <reason>. Orbit did not alter any existing changes."`;

const ISOLATED_POLICY_BODY = `This run uses an isolated worktree.
- Edit and stage only task-owned files in this run worktree.
- Do not mutate the canonical checkout except through the explicit integration step.
- Preserve other contributors' work when merging; stop for same-line conflicts you cannot resolve safely.
- Never bypass Orbit's commit guard, rewrite canonical history, or report an uncommitted change as shipped.`;

const PERSISTENT_POLICY_BODY = `This run is a member of a persistent chain worktree.
- Edit, stage, and commit only this member's task-owned files in the chain worktree.
- Preserve earlier chain-member work and do not perform per-member canonical integration.
- Never mutate canonical history or bypass Orbit's commit guard; Orbit integrates once when the chain closes.`;

export function renderSharedWorktreePolicy() {
  const rendered = `${POLICY_START_MARKER}\n${POLICY_BODY}\n${POLICY_END_MARKER}`;
  if (Buffer.byteLength(rendered, 'utf8') > 1200) {
    throw new Error('Canonical shared-worktree policy exceeds 1,200 UTF-8 bytes.');
  }
  return rendered;
}

export function renderIsolatedWorktreePolicy() {
  const rendered = `${ISOLATED_POLICY_START_MARKER}\n${ISOLATED_POLICY_BODY}\n${ISOLATED_POLICY_END_MARKER}`;
  if (Buffer.byteLength(rendered, 'utf8') > 800) {
    throw new Error('Canonical isolated-worktree policy exceeds 800 UTF-8 bytes.');
  }
  return rendered;
}

export function renderPersistentWorktreePolicy() {
  return `${PERSISTENT_POLICY_START_MARKER}\n${PERSISTENT_POLICY_BODY}\n${PERSISTENT_POLICY_END_MARKER}`;
}

const START_RE = /\[ORBIT_SHARED_WORKTREE_POLICY v(\d+)\]/g;
const BLOCK_RE = /\[ORBIT_SHARED_WORKTREE_POLICY v(\d+)\][\s\S]*?\[\/ORBIT_SHARED_WORKTREE_POLICY\]/g;

function inspectSource(source, index) {
  const entry = typeof source === 'string' ? { content: source } : (source || {});
  const content = String(entry.content || '');
  const starts = [...content.matchAll(START_RE)];
  const ends = content.match(/\[\/ORBIT_SHARED_WORKTREE_POLICY\]/g) || [];
  const blocks = [...content.matchAll(BLOCK_RE)];
  if (starts.length !== ends.length || blocks.length !== starts.length) {
    throw new Error(`Malformed Orbit shared-worktree policy markers in ${entry.name || `source ${index + 1}`}.`);
  }
  return blocks.map(match => ({
    version: Number(match[1]),
    raw: match[0],
    source: entry,
  }));
}

export function injectSharedWorktreePolicy(payload, options = {}) {
  const original = String(payload || '');
  const userText = typeof options.userText === 'string' ? options.userText : null;
  const generatedPayload = userText && original.includes(userText)
    ? original.replace(userText, '')
    : original;
  const sources = [
    ...(userText == null ? [] : [{ name: 'user-text', content: userText, orbitOwned: false, includedInPayload: true }]),
    { name: 'final-payload', content: generatedPayload, orbitOwned: true, includedInPayload: true },
    ...(options.effectiveInstructionSources || []),
  ];
  const blocks = sources.flatMap(inspectSource);
  if (blocks.length > 1) throw new Error('Duplicate Orbit shared-worktree policy blocks are not allowed.');

  let finalPayload = original;
  let deduplicationResult = 'inserted';
  let insertedBytes = 0;
  if (blocks.length === 1) {
    const block = blocks[0];
    if (block.version === POLICY_VERSION) {
      deduplicationResult = 'current-version-present';
    } else if (block.source.orbitOwned === true && block.source.includedInPayload === true && finalPayload.includes(block.raw)) {
      finalPayload = finalPayload.replace(block.raw, renderSharedWorktreePolicy());
      deduplicationResult = `upgraded-v${block.version}`;
    } else {
      throw new Error(`Unsupported Orbit shared-worktree policy v${block.version} cannot be rewritten safely.`);
    }
  } else {
    const separator = finalPayload ? '\n\n' : '';
    const rendered = renderSharedWorktreePolicy();
    finalPayload = `${finalPayload}${separator}${rendered}`;
    insertedBytes = Buffer.byteLength(`${separator}${rendered}`, 'utf8');
  }

  if (insertedBytes > 1536) throw new Error('Shared-worktree policy increased the payload by more than 1.5 KB.');
  return {
    payload: finalPayload,
    evidence: {
      policyVersion: POLICY_VERSION,
      canonicalSource: POLICY_SOURCE_ID,
      insertionCount: blocks.length === 0 ? 1 : 0,
      effectivePolicyBlockCount: 1,
      deduplicationResult,
      insertedBytes,
      finalPayloadBytes: Buffer.byteLength(finalPayload, 'utf8'),
      finalPayloadHash: createHash('sha256').update(finalPayload, 'utf8').digest('hex'),
      runnerId: options.runnerId || null,
      lifecycleMode: options.lifecycleMode || 'root-attempt',
    },
  };
}

const ISOLATED_START_RE = /\[ORBIT_ISOLATED_WORKTREE_POLICY v(\d+)\]/g;
const ISOLATED_BLOCK_RE = /\[ORBIT_ISOLATED_WORKTREE_POLICY v(\d+)\][\s\S]*?\[\/ORBIT_ISOLATED_WORKTREE_POLICY\]/g;

function inspectIsolatedSource(source, index) {
  const entry = typeof source === 'string' ? { content: source } : (source || {});
  const content = String(entry.content || '');
  const starts = [...content.matchAll(ISOLATED_START_RE)];
  const ends = content.match(/\[\/ORBIT_ISOLATED_WORKTREE_POLICY\]/g) || [];
  const blocks = [...content.matchAll(ISOLATED_BLOCK_RE)];
  if (starts.length !== ends.length || blocks.length !== starts.length) {
    throw new Error(`Malformed Orbit isolated-worktree policy markers in ${entry.name || `source ${index + 1}`}.`);
  }
  return blocks.map(match => ({ version: Number(match[1]), raw: match[0], source: entry }));
}

export function injectIsolatedWorktreePolicy(payload, options = {}) {
  const original = String(payload || '');
  const userText = typeof options.userText === 'string' ? options.userText : null;
  const generatedPayload = userText && original.includes(userText) ? original.replace(userText, '') : original;
  const sources = [
    ...(userText == null ? [] : [{ name: 'user-text', content: userText, orbitOwned: false, includedInPayload: true }]),
    { name: 'final-payload', content: generatedPayload, orbitOwned: true, includedInPayload: true },
    ...(options.effectiveInstructionSources || []),
  ];
  const blocks = sources.flatMap(inspectIsolatedSource);
  if (blocks.length > 1) throw new Error('Duplicate Orbit isolated-worktree policy blocks are not allowed.');

  let finalPayload = original;
  let deduplicationResult = 'inserted';
  let insertedBytes = 0;
  if (blocks.length === 1) {
    const block = blocks[0];
    if (block.version === ISOLATED_POLICY_VERSION) {
      deduplicationResult = 'current-version-present';
    } else if (block.source.orbitOwned === true && block.source.includedInPayload === true && finalPayload.includes(block.raw)) {
      finalPayload = finalPayload.replace(block.raw, renderIsolatedWorktreePolicy());
      deduplicationResult = `upgraded-v${block.version}`;
    } else {
      throw new Error(`Unsupported Orbit isolated-worktree policy v${block.version} cannot be rewritten safely.`);
    }
  } else {
    const separator = finalPayload ? '\n\n' : '';
    const rendered = renderIsolatedWorktreePolicy();
    finalPayload = `${finalPayload}${separator}${rendered}`;
    insertedBytes = Buffer.byteLength(`${separator}${rendered}`, 'utf8');
  }

  return {
    payload: finalPayload,
    evidence: {
      policyMode: 'isolated',
      policyVersion: ISOLATED_POLICY_VERSION,
      canonicalSource: POLICY_SOURCE_ID,
      insertionCount: blocks.length === 0 ? 1 : 0,
      effectivePolicyBlockCount: 1,
      deduplicationResult,
      insertedBytes,
      finalPayloadBytes: Buffer.byteLength(finalPayload, 'utf8'),
      finalPayloadHash: createHash('sha256').update(finalPayload, 'utf8').digest('hex'),
      runnerId: options.runnerId || null,
      lifecycleMode: options.lifecycleMode || 'root-attempt',
    },
  };
}

const PERSISTENT_START_RE = /\[ORBIT_PERSISTENT_WORKTREE_POLICY v(\d+)\]/g;
const PERSISTENT_BLOCK_RE = /\[ORBIT_PERSISTENT_WORKTREE_POLICY v(\d+)\][\s\S]*?\[\/ORBIT_PERSISTENT_WORKTREE_POLICY\]/g;

export function injectPersistentWorktreePolicy(payload, options = {}) {
  const original = String(payload || '');
  const userText = typeof options.userText === 'string' ? options.userText : null;
  const generatedPayload = userText && original.includes(userText) ? original.replace(userText, '') : original;
  const sources = [
    ...(userText == null ? [] : [{ name: 'user-text', content: userText, orbitOwned: false, includedInPayload: true }]),
    { name: 'final-payload', content: generatedPayload, orbitOwned: true, includedInPayload: true },
    ...(options.effectiveInstructionSources || []),
  ];
  const blocks = sources.flatMap((source, index) => {
    const entry = typeof source === 'string' ? { content: source } : (source || {});
    const content = String(entry.content || '');
    const starts = [...content.matchAll(PERSISTENT_START_RE)];
    const ends = content.match(/\[\/ORBIT_PERSISTENT_WORKTREE_POLICY\]/g) || [];
    const matches = [...content.matchAll(PERSISTENT_BLOCK_RE)];
    if (starts.length !== ends.length || matches.length !== starts.length) {
      throw new Error(`Malformed Orbit persistent-worktree policy markers in ${entry.name || `source ${index + 1}`}.`);
    }
    return matches.map(match => ({ version: Number(match[1]), raw: match[0], source: entry }));
  });
  if (blocks.length > 1) throw new Error('Duplicate Orbit persistent-worktree policy blocks are not allowed.');
  let finalPayload = original;
  let deduplicationResult = 'inserted';
  let insertedBytes = 0;
  if (blocks.length === 1) {
    const block = blocks[0];
    if (block.version === PERSISTENT_POLICY_VERSION) deduplicationResult = 'current-version-present';
    else if (block.source.orbitOwned === true && block.source.includedInPayload === true && finalPayload.includes(block.raw)) {
      finalPayload = finalPayload.replace(block.raw, renderPersistentWorktreePolicy());
      deduplicationResult = `upgraded-v${block.version}`;
    } else {
      throw new Error(`Unsupported Orbit persistent-worktree policy v${block.version} cannot be rewritten safely.`);
    }
  } else {
    const separator = finalPayload ? '\n\n' : '';
    const rendered = renderPersistentWorktreePolicy();
    finalPayload = `${finalPayload}${separator}${rendered}`;
    insertedBytes = Buffer.byteLength(`${separator}${rendered}`, 'utf8');
  }
  return {
    payload: finalPayload,
    evidence: {
      policyMode: 'persistent', policyVersion: PERSISTENT_POLICY_VERSION, canonicalSource: POLICY_SOURCE_ID,
      insertionCount: blocks.length === 0 ? 1 : 0, effectivePolicyBlockCount: 1,
      deduplicationResult, insertedBytes, finalPayloadBytes: Buffer.byteLength(finalPayload, 'utf8'),
      finalPayloadHash: createHash('sha256').update(finalPayload, 'utf8').digest('hex'),
      runnerId: options.runnerId || null, lifecycleMode: options.lifecycleMode || 'root-attempt',
    },
  };
}

export function injectWorktreeSafetyPolicy(payload, options = {}) {
  if (options.worktreeMode === 'isolated') return injectIsolatedWorktreePolicy(payload, options);
  if (options.worktreeMode === 'persistent') return injectPersistentWorktreePolicy(payload, options);
  const result = injectSharedWorktreePolicy(payload, options);
  result.evidence.policyMode = 'shared';
  return result;
}

export function validateCleanWorktreeMetadata(metadata = {}) {
  const value = metadata?.requiresCleanWorktree;
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error('requiresCleanWorktree must be a boolean.');
  }
  const requiresCleanWorktree = value === true;
  const cleanWorktreeReason = typeof metadata?.cleanWorktreeReason === 'string'
    ? metadata.cleanWorktreeReason.trim()
    : null;
  if (requiresCleanWorktree && !cleanWorktreeReason) {
    throw new Error('requiresCleanWorktree=true requires a non-empty cleanWorktreeReason.');
  }
  return { requiresCleanWorktree, cleanWorktreeReason: cleanWorktreeReason || null };
}

export function evaluateCleanWorktreePrecondition(metadata, snapshot) {
  const structured = validateCleanWorktreeMetadata(metadata);
  const dirtyPaths = [
    ...Object.keys(snapshot?.tracked || {}),
    ...Object.keys(snapshot?.untracked || {}),
  ];
  return {
    ...structured,
    dirtyPaths,
    shouldStop: structured.requiresCleanWorktree && dirtyPaths.length > 0,
  };
}

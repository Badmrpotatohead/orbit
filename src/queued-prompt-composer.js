import { createHash } from 'node:crypto';

export const QUEUED_MEMTRACE_COVERAGE = `## Memtrace coverage for this run
Direct Memtrace MCP is unavailable in queued worktrees; worktree-local indexing is disabled.
Use Orbit's project-scoped code search when its shared canonical index is available.
Shared canonical index; your branch changes come from local files. Search results retain
their indexed repository/revision identity and do not describe this worktree's revision.
If the shared service is unavailable, inspect local files. Do not start, index, reindex,
or relocate a Memtrace store from this run. Do not connect a direct client to a broader workspace.`;

export function composeQueuedAgentPrompt({
  applyAgentPreamble,
  projectConfig,
  executionRoot,
  promptContent,
  projectSlug,
  options = {},
  runAnchor = null,
} = {}) {
  if (typeof applyAgentPreamble !== 'function') throw new Error('applyAgentPreamble is required');
  const compositionMetadata = options.compositionMetadata && typeof options.compositionMetadata === 'object'
    ? options.compositionMetadata
    : {};
  const boardDigest = typeof options.boardDigest === 'string' && options.boardDigest.trim()
    ? options.boardDigest.trim()
    : '';
  // #8590 — the agent's own scorecard lines (agent-scorecard/surfaces.js).
  const scorecardContext = typeof options.scorecardContext === 'string' && options.scorecardContext.trim()
    ? options.scorecardContext.trim()
    : '';
  const findingsBriefing = typeof options.findingsBriefing === 'string' && options.findingsBriefing.trim()
    ? options.findingsBriefing.trim()
    : '';
  const promptWithDispatchContext = [promptContent, QUEUED_MEMTRACE_COVERAGE, boardDigest, scorecardContext, findingsBriefing].filter(Boolean).join('\n\n');
  const basePayload = applyAgentPreamble(projectConfig, executionRoot, promptWithDispatchContext, projectSlug, {
    ...options,
    compositionMetadata,
  });
  compositionMetadata.boardDigestBytes = Buffer.byteLength(boardDigest, 'utf8');
  compositionMetadata.scorecardContextBytes = Buffer.byteLength(scorecardContext, 'utf8');
  compositionMetadata.findingsBriefingBytes = Buffer.byteLength(findingsBriefing, 'utf8');
  const anchorSuffix = runAnchor ? `\n\n<!-- ${runAnchor} -->` : '';
  const payload = `${basePayload}${anchorSuffix}`;
  compositionMetadata.runAnchorBytes = Buffer.byteLength(anchorSuffix, 'utf8');
  compositionMetadata.finalPayloadBytes = Buffer.byteLength(payload, 'utf8');
  compositionMetadata.finalPayloadHash = createHash('sha256').update(payload, 'utf8').digest('hex');
  return { payload, basePayload, compositionMetadata };
}

// The Board digest is supplemental context. Keep the approved task and run
// contracts intact when that digest alone would push a launch over its limit.
export function composeQueuedAgentPromptWithinBudget(args, { payloadSuffix = '', byteCeiling } = {}) {
  let composed = composeQueuedAgentPrompt(args);
  const originalBytes = Buffer.byteLength(composed.payload + payloadSuffix, 'utf8');
  const scorecardContext = args?.options?.scorecardContext;
  if (originalBytes > byteCeiling && typeof scorecardContext === 'string' && scorecardContext.trim()) {
    // Two short lines: the first thing to go when a launch is over its limit.
    args = { ...args, options: { ...args.options, scorecardContext: null } };
    composed = composeQueuedAgentPrompt(args);
    composed.compositionMetadata.scorecardContextOmittedForBudget = true;
  }
  const boardDigest = args?.options?.boardDigest;
  const currentBytes = Buffer.byteLength(composed.payload + payloadSuffix, 'utf8');
  if (currentBytes > byteCeiling && typeof boardDigest === 'string' && boardDigest.trim()) {
    composed = composeQueuedAgentPrompt({
      ...args,
      options: { ...args.options, boardDigest: null },
    });
    composed.compositionMetadata.boardDigestOmittedForBudget = true;
    composed.compositionMetadata.boardDigestOmittedBytes = Buffer.byteLength(boardDigest.trim(), 'utf8');
    composed.compositionMetadata.payloadBytesBeforeBoardOmission = currentBytes;
  }
  return composed;
}

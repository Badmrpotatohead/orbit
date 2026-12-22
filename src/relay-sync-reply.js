// #7942 — executing-node reply plan for prompt:sync:request.
//
// The origin addresses the request with sourceNodeId (stable id) or, for an
// older sender, sourceNode (display label). The reply goes only to that
// origin. A request with neither is a protocol error: this plan sends nothing,
// so a sync response is never broadcast.

function replyTarget(sourceNodeId, sourceNode) {
  const id = typeof sourceNodeId === 'string' ? sourceNodeId.trim() : '';
  const label = typeof sourceNode === 'string' ? sourceNode.trim() : '';
  return id || label || null;
}

/**
 * Decide the frames an executing node sends for one prompt:sync:request.
 * `buffer` is the ring entry `{ chunks, exitCode }` or null when it is gone.
 * `currentSeq` is the executing node's seq counter when it has one.
 *
 * @returns {{ ok: true, target: string, kind: 'miss'|'replay', messages: object[], replayed: number, seqStart: number, gapDetected: boolean, complete: boolean }
 *   | { ok: false, protocolError: string }}
 */
export function planRelayPromptSyncReply({
  promptId,
  seqStart = 0,
  sourceNodeId = null,
  sourceNode = null,
  buffer = null,
  currentSeq = null,
  nodeLabel = null,
  timestamp = null,
  durableResult = null,
  durableStatus = null,
} = {}) {
  const id = promptId ? String(promptId) : '';
  const target = replyTarget(sourceNodeId, sourceNode);
  if (!id || !target) {
    return {
      ok: false,
      protocolError: `prompt:sync:request for ${id || '(missing promptId)'} has no origin reply identity (sourceNodeId or sourceNode). Not sending prompt:sync:complete or prompt:sync:miss.`,
    };
  }
  const start = Math.max(0, Number.isFinite(seqStart) ? seqStart : 0);
  if (durableResult?.final === true && durableResult.promptId === id) {
    const replay = buffer ? planRelayPromptSyncReply({ promptId, seqStart, sourceNodeId, sourceNode, buffer, currentSeq, nodeLabel, timestamp }) : null;
    return {
      ok: true, target, kind: 'result', replayed: replay?.replayed || 0,
      seqStart: start, gapDetected: !buffer || replay?.gapDetected === true, complete: true,
      // The accepted result is delivered first, independent of retained bytes.
      messages: [{ ...durableResult, target }, ...(replay?.messages.filter(frame => frame.type !== 'prompt:complete') || [])],
    };
  }
  if (!buffer && durableStatus) {
    return {
      ok: true, target, kind: 'status', replayed: 0, seqStart: start, gapDetected: true, complete: false,
      messages: [
        { type: 'prompt:sync:complete', promptId: id, target, replayed: 0, gap_detected: true },
        { type: 'prompt:status', promptId: id, target, status: durableStatus, nodeLabel },
      ],
    };
  }
  if (!buffer) {
    return {
      ok: true,
      target,
      kind: 'miss',
      messages: [{
        type: 'prompt:sync:miss',
        promptId: id,
        target,
        sourceNode: sourceNode || null,
        reason: 'buffer_expired',
      }],
      replayed: 0,
      seqStart: start,
      gapDetected: false,
      complete: false,
    };
  }
  const chunks = Array.isArray(buffer.chunks) ? buffer.chunks : [];
  const toReplay = chunks.filter(chunk => typeof chunk?.seq === 'number' && chunk.seq >= start);
  const messages = toReplay.map(chunk => ({
    type: 'output:chunk',
    promptId: id,
    target,
    sourceNode: target,
    seq: chunk.seq,
    chunk: chunk.chunk,
    nodeLabel: nodeLabel || null,
    timestamp: chunk.timestamp,
    replay: true,
  }));
  const lastBufSeq = chunks.length > 0 ? chunks[chunks.length - 1].seq : (start - 1);
  const resolvedSeq = typeof currentSeq === 'number' ? currentSeq : lastBufSeq;
  const gapDetected = start > 0 && chunks.length > 0 && chunks[0].seq > start;
  messages.push({
    type: 'prompt:sync:complete',
    promptId: id,
    target,
    sourceNode: target,
    replayed: toReplay.length,
    current_seq: resolvedSeq,
    gap_detected: gapDetected,
  });
  const complete = buffer.exitCode !== null && buffer.exitCode !== undefined;
  if (complete) {
    messages.push({
      type: 'prompt:complete',
      promptId: id,
      target,
      sourceNode: target,
      exitCode: buffer.exitCode,
      seq: resolvedSeq,
      nodeLabel: nodeLabel || null,
      timestamp: timestamp || new Date().toISOString(),
    });
  }
  return {
    ok: true,
    target,
    kind: 'replay',
    messages,
    replayed: toReplay.length,
    seqStart: start,
    gapDetected,
    complete,
  };
}

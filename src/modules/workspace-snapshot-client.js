// #7876 — bounded remote workspace snapshots on the dashboard's existing refresh cadence.
(function installWorkspaceSnapshotClient(global) {
  'use strict';

  function createWorkspaceSnapshotClient({
    selection = global.OrbitSelectedWorkspace,
    fetchImpl = (...args) => global.fetch(...args),
    onSnapshot = (detail) => global.dispatchEvent?.(new global.CustomEvent('orbit:workspace-snapshot', { detail })),
    onReconcile = (detail) => global.dispatchEvent?.(new global.CustomEvent('orbit:workspace-reconcile', { detail })),
  } = {}) {
    const cursors = new Map();
    const inFlight = new Map();
    let selectedNodeId = selection?.snapshot?.().nodeId || null;
    selection?.subscribe?.((current) => {
      if (current.nodeId === selectedNodeId) return;
      selectedNodeId = current.nodeId;
      cursors.clear();
      inFlight.clear();
    });

    function cursorFor(key) {
      if (!cursors.has(key)) cursors.set(key, {});
      return cursors.get(key);
    }

    async function poll({ project, queueRowId = null, diaryRunId = null, includeDiaries = false } = {}) {
      const captured = selection?.capture?.();
      const slug = String(project || '').trim();
      if (!captured?.nodeId || captured.isLocal || !slug || !captured.online) return null;
      const key = selection.key(slug);
      const signature = JSON.stringify([queueRowId, diaryRunId, includeDiaries]);
      const prior = inFlight.get(key);
      if (prior) {
        if (prior.signature === signature) return prior.promise;
        try { await prior.promise; } catch { /* the next capture may still succeed */ }
        if (!selection.isCurrent(captured)) return null;
        return poll({ project: slug, queueRowId, diaryRunId, includeDiaries });
      }
      const request = (async () => {
        const cursor = cursorFor(key);
        const logKey = queueRowId == null ? null : selection.key(slug, `q${queueRowId}`);
        const diaryKey = diaryRunId == null ? null : selection.key(slug, `diary:${diaryRunId}`);
        const logCursor = logKey ? cursorFor(logKey) : null;
        const diaryCursor = diaryKey ? cursorFor(diaryKey) : null;
        const query = new URLSearchParams({ project: slug });
        if (includeDiaries) query.set('includeDiaries', '1');
        if (cursor.seq != null) query.set('afterSeq', String(cursor.seq));
        if (cursor.instanceId) query.set('instanceId', cursor.instanceId);
        if (queueRowId != null) {
          query.set('queueRowId', String(queueRowId));
          if (logCursor.offset != null) query.set('logOffset', String(logCursor.offset));
          if (logCursor.fileId) query.set('logId', logCursor.fileId);
        }
        if (diaryRunId != null) {
          query.set('diaryRunId', String(diaryRunId));
          if (diaryCursor.offset != null) query.set('diaryOffset', String(diaryCursor.offset));
          if (diaryCursor.fileId) query.set('diaryId', diaryCursor.fileId);
          if (diaryCursor.revision != null) query.set('diaryRevision', String(diaryCursor.revision));
        }
        const response = await fetchImpl(`/api/workspace/snapshot?${query}`, { cache: 'no-store' });
        if (!selection.isCurrent(captured) || !selection.snapshot().online) return null;
        const body = await response.json();
        if (!selection.isCurrent(captured) || !selection.snapshot().online) return null;
        if (!response.ok || body?.ok === false) {
          throw new Error(body?.error || `Workspace snapshot failed (${response.status})`);
        }
        const sequence = body.sequence || {};
        if (sequence.gap || sequence.reconcile === 'reconcile:full') {
          cursors.delete(key);
          cursors.set(key, { seq: sequence.seq, instanceId: sequence.instanceId || null });
          onReconcile({ nodeId: captured.nodeId, nodeLabel: captured.nodeLabel, project: slug, reason: sequence.reason || 'cursor_lost' });
        } else if (Number.isSafeInteger(Number(sequence.seq))) {
          cursor.seq = Number(sequence.seq);
          cursor.instanceId = sequence.instanceId || null;
        }
        if (logCursor && body.log && !body.log.error) {
          logCursor.offset = body.log.nextOffset;
          logCursor.fileId = body.log.fileId;
        }
        if (diaryCursor && body.diary && !body.diary.error) {
          diaryCursor.offset = body.diary.nextOffset;
          diaryCursor.fileId = body.diary.fileId;
          diaryCursor.revision = body.diary.revision;
        }
        const detail = { ...body, nodeId: captured.nodeId, nodeLabel: captured.nodeLabel, project: slug,
          queueIdentity: queueRowId == null ? null : selection.key(slug, `q${queueRowId}`),
          diaryIdentity: diaryRunId == null ? null : selection.key(slug, `diary:${diaryRunId}`),
        };
        onSnapshot(detail);
        return detail;
      })();
      inFlight.set(key, { signature, promise: request });
      try { return await request; }
      finally { if (inFlight.get(key)?.promise === request) inFlight.delete(key); }
    }

    return Object.freeze({ poll, reset: () => { cursors.clear(); inFlight.clear(); } });
  }

  global.OrbitWorkspaceSnapshotClient = createWorkspaceSnapshotClient({});
  global.createWorkspaceSnapshotClient = createWorkspaceSnapshotClient;
}(typeof window !== 'undefined' ? window : globalThis));

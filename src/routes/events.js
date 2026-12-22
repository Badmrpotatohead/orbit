// ── SSE event-stream route (Phase 2c modular split) ────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §39.
//
// Mounts a single route on the passed Express app:
//   GET /events/stream — Server-Sent Events stream for real-time deploy +
//                        crash-report + queue events. The dashboard's live
//                        feed and the MCP `orbit_status` push channel both
//                        consume this stream.
//
// IMPORTANT: this route is NOT gated by requireLocalhost. It must be reachable
// via tunnel so MCP clients (claude.ai etc.) can subscribe to push events.
// Auth is still enforced upstream by the multi-token middleware in
// request-pipeline.js (the global `_publicExact`/`_publicPrefix` lists do NOT
// include /events/stream, so token auth applies if multi-token is on).
//
// What deliberately stays in server.js (NOT extracted in this phase):
//   • broadcastDeployEvent — the writer side of the stream. It iterates over
//     deployEventClients and pushes events. Defined in createApp because it
//     closes over deployEvents, deployEventClients, mobileWssClients,
//     _apolloContextCache, _timelineCache, and the onboarding-milestone
//     side-effects. The audit calls it the #1 coupling hotspot for a reason.
//   • The sibling routes /deploys, /crash-reports, /crash-reports/dismiss,
//     and /timeline. They share state (deployEvents, _pendingCrashReports)
//     with /events/stream but the Phase 2c brief asked for /events/stream only.
//
// Dependencies:
//   • `app`                       — Express app instance.
//   • `deployEvents`              — array reference (const-bound in server.js,
//                                   safe to capture). Read-only here.
//   • `deployEventClients`        — Set reference (const-bound in server.js).
//                                   We mutate it: add new SSE responses, delete
//                                   on close. broadcastDeployEvent (in server.js)
//                                   reads from this same Set.
//   • `getPendingCrashReports`    — getter, NOT a direct array reference.
//                                   _pendingCrashReports is module-level `let`
//                                   in server.js and gets REASSIGNED on dismiss
//                                   (server.js:17141). A captured reference would
//                                   go stale; the getter re-reads each time a new
//                                   SSE client connects.

export function mountEventRoutes({
  app,
  deployEvents,
  deployEventClients,
  getPendingCrashReports,
  sseHub,
}) {
  // GET /events/stream — SSE stream for real-time deploy events
  app.get('/events/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();

    // Determine project scope filter for this connection
    const tokenScope = req.tokenEntry?.scope || 'full';
    const scopeProject = tokenScope.startsWith('project:') ? tokenScope.split(':')[1] : null;

    const attachResult = sseHub?.attachClient(req, res, { scopeProject }) || { needsInitialSnapshot: true };

    // Legacy first-connect snapshot is only for fresh connections. Last-Event-ID
    // gap recovery is owned by the sequenced replay buffer.
    if (attachResult.needsInitialSnapshot) {
      for (const evt of deployEvents.slice(0, 5)) {
        if (scopeProject && evt.slug !== scopeProject) continue;
        res.write(`data: ${JSON.stringify({ type: 'deploy', ...evt })}\n\n`);
      }
    }
    // Drain any pending crash reports to this new client (full-scope connections only).
    // Read via getter — _pendingCrashReports gets reassigned on dismiss, so a captured
    // reference would go stale.
    const pending = getPendingCrashReports();
    if (!scopeProject && pending && pending.length > 0) {
      res.write(`data: ${JSON.stringify({ type: 'crash-report-found', reports: pending })}\n\n`);
    }
    // Store scope info on the response for broadcast filtering.
    // broadcastDeployEvent (in server.js) reads res._scopeProject when iterating.
    res._scopeProject = scopeProject;
    if (!sseHub) deployEventClients.add(res);
    // The heartbeat must be a REAL event, not an SSE comment. EventSource never
    // surfaces comment lines (`: text`) to JavaScript — they keep the socket warm
    // and nothing more. The dashboard's liveness clock (_lastSseEventAt) is only
    // advanced by the `message` handler, and its staleness detector fires at
    // age > 90s. With a comment heartbeat, an idle Orbit broadcasting nothing for
    // 90 seconds declared its own connection stale while that connection was
    // perfectly healthy and heartbeats were arriving on schedule (verified: the
    // server holds a client open past 95s and emits every 30s).
    //
    // Sent as a typed event with no `seq`, so the router's replay-dedup check
    // passes it through, it refreshes the liveness clock and the reconnect pill,
    // and then dispatches to zero registered handlers — inert by construction.
    const ping = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(ping);
        deployEventClients.delete(attachResult.client || res);
        return;
      }
      res.write(`data: ${JSON.stringify({ type: 'heartbeat', ts: Date.now() })}\n\n`);
    }, 30_000);
    const cleanup = () => { clearInterval(ping); deployEventClients.delete(attachResult.client || res); };
    res.on('close', cleanup);
    res.on('finish', cleanup);
    req.on('close', cleanup);
  });
}

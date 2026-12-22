# Orbit relaunch runbook

## Sidecar supervision semantics

Orbit's desktop GUI and its local server are separate processes. Closing or
killing the GUI does **not** make a new GUI appear. An unexpected server
sidecar exit, however, is supervised: the still-running GUI retries it with
bounded exponential backoff.

The supervisor does not start a sidecar from a visibly incomplete dependency
tree. It records the evidence in the server log and leaves the server down
until an operator fixes the install.

## Planned dependency maintenance

Before changing `node_modules`, disarm automatic sidecar recovery. The disarm
is a durable lease, so it remains effective if the sidecar exits while work is
in progress. It defaults to 15 minutes and is capped at 30 minutes: that is
enough for a focused repair while ensuring a forgotten flag cannot leave Orbit
unsupervised indefinitely.

```powershell
npm run server-supervisor:disarm -- --minutes 30
npm run server-supervisor:status
```

Complete the maintenance, then explicitly re-arm recovery:

```powershell
npm run server-supervisor:rearm
```

If re-arm is missed after a sidecar exit was suppressed, the supervisor keeps
an expiry wake scheduled. At lease expiry it removes the lease and resumes the
normal bounded recovery attempts, so a forgotten maintenance flag cannot leave
the server down indefinitely. The server log records the suppressed restart,
the scheduled wake, and the expired lease.

## Full relaunch sequence

1. Disarm the supervisor before dependency maintenance.
2. Close Orbit's GUI; this does not auto-relaunch it.
3. Complete the dependency change and confirm the direct runtime packages are
   present under `node_modules`.
4. Re-arm the supervisor with `npm run server-supervisor:rearm`.
5. Start Orbit normally. If the sidecar later exits unexpectedly, the GUI will
   resume its normal bounded recovery attempts.

Do not perform the dependency-maintenance step from an Orbit run worktree: its
linked `node_modules` belongs to the canonical checkout.

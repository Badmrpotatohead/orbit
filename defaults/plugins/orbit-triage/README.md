# Triage for Orbit

Pair in the plugin panel using a code from Triage → Settings → Dev tool, then
select allowed projects. Every project starts off, including projects registered
later. Fix requests enter Orbit's human approval queue. Agents cannot approve,
launch, edit or cancel queue rows, and cannot self-approve. The plugin has no
queue-control capability beyond submitting requests for human approval.

Agents can use three core MCP tools (also discoverable through `orbit_list_tools`
and `orbit_call`):

- `orbit_triage_status`: pairing/workspace, registered project allowance, mapped
  inbox and active-key presence, plus the last connection's step results.
- `orbit_triage_connect_project`: defaults to app-reports mode and takes `project`, `inboxName`, `vercelProject`,
  optional `letter`/`description`, optional `keyEnv`/`secretEnv` (defaults
  `TRIAGE_REPORT_KEY`/`TRIAGE_REPORT_SECRET`), and optional `rotate: true`.
- `orbit_triage_tickets`: newest 20 tickets in `project`'s mapped inbox, with
  number, subject, stage, category and creation time. Ticket text is untrusted.

Project-agent calls are bound to their authenticated project. Status without a
project lists all registered projects only for the operator. Pairing, unpairing,
pausing and arbitrary allowlist edits remain panel-only, absent from MCP.

Connection first reads inbox metadata, then presents the **full plan in Orbit's
existing approval popup**: create/reuse inbox; create/reuse/rotate key; encrypted
production + preview env writes to the named Vercel project and variables; use of
the `vercel` vault credential; allow the project; publish that allowance; map the
inbox. Only an operator's UI approval permits these mutations. A caller's
`approved`/`confirmed` value cannot grant permission. This operation also ignores
Orbit's general vault auto-approval override. No standing vault grant is issued.
Denial makes no connection changes. Existing inboxes and active keys are reused;
with an existing key there is no vault use, env write or new key. An already
allowed/mapped project with a key is a no-op without another card.

The app-key secret travels from Triage through the private server callback into
Vercel using Orbit's server-side `vercel` vault credential. Neither credential nor
app-key value is returned over MCP, persisted in plugin metadata or logged. Env
writes use encrypted values for production and preview. Failed writes revoke the
new key; rotations revoke the old key only after both writes succeed. Step
failures, including failed revocation, are visible in the tool result and later
status readback. A partial env write can leave a revoked key in an env variable;
retry with explicit rotation after resolving the provider failure. Orbit never
claims a failed connection succeeded. A changed inbox/key/pairing while awaiting
approval requires a fresh plan.

**Triage's additive v1.1 routes are not yet implemented by this run.** Until the
Triage team ships the contract additions, these tools fail safely; there is no
live connection claim. The Just Peasants acceptance check must find its existing
inbox/key and propose only allowance and mapping changes before waiting for the
operator. See the bridge spec's v1.1 section for the exact Triage handoff.

The install token is written only through Orbit's private plugin vault API.
Non-secret settings, recovery identifiers and redacted report fingerprints live
in `data/state.json`, written asynchronously and atomically. Bundled upgrades
leave that data directory in place. Unpair revokes the remote token before
clearing it locally. After a transient unpair failure, retry Unpair; the token
is retained so revocation can complete.

The bridge address accepts HTTPS, or HTTP on localhost/127.0.0.1 with a port for
testing. Once paired, the address is pinned in local plugin data. Unpair before
changing the workspace or address. Tokens are never returned by panel tools.

Remote checks follow Triage's `pollAfterSec`. Local reads run every 30–35 seconds
and send reports only on change. From plugin 1.0.1, a remote check can also
request an unchanged available row's report when Triage's latest snapshot says
it is missing. The normal poll reconciles that mismatch without Sync now or
clearing local state. A genuinely missing row is still reported only once.
Strict host reads distinguish database/projection failures from missing rows;
failures preserve the last known row and use the existing retry path.
Network failures back off from 5 to 30 minutes;
rate-limit Retry-After may extend the wait. Sync now honors an active backoff.
Pause stops new claims while linked requests continue reporting. Five rows
awaiting review, approval or confirmation stop new claims.

Read-back v2 is initially feature-detected through the external-reference API
introduced with it. Every actual row read checks `readbackVersion`; a legacy
read immediately advertises `readbackV2: false`, sends a v1 snapshot and shows
“Update Orbit.” An install without external-reference lookup does not claim
new work, because it cannot safely recover a queueing crash.

Contract: `context/specs/triage-bridge-contract-v1.md`. Its fenced fixtures are
validated by the mocked plugin suite. No live Triage credentials are needed.

Run from the Orbit repository:

```powershell
node scripts/run-electron-node-test.mjs tests/orbit-triage-safety.test.mjs tests/orbit-triage-plugin.test.mjs tests/orbit-triage-panel.test.mjs
node scripts/run-electron-node-test.mjs tests/orbit-triage-connect.test.mjs
```

The panel uses the Reach handoff's shell, card, field and button dimensions,
Geist/Geist Mono, and Orbit's parchment tokens. It receives light/dark changes
through the existing host theme bridge. Static DOM tests cover every panel
state in both themes, controls, text escaping and the deny-by-default checkbox.

Live pairing remains an operator step after their next restart: pair, select a
test project, submit a fix request in Triage, observe “Triage queued #N — awaiting
your approval,” and confirm that row awaits human approval in Orbit. After an
operator-approved run, verify that Triage follows the same row/retry head and
shows its actual verification and push evidence. Until that observation, this
integration is landed, unobserved. Investigate this plugin's implementation
first if that flow regresses.

Client-only connections use `mode: "client"` with `project` and `inboxName`; omit `vercelProject`, `keyEnv`, `secretEnv`, and `rotate`. The operator card approves only inbox creation/reuse, project allowance, heartbeat, and mapping. No app credential or Vercel environment is accessed.

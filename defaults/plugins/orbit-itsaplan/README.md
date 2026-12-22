# itsaplan for Orbit

[itsaplan](https://github.com/croffasia/itsaplan) is a self-hosted, Linear-style
tracker where AI agents are project members. This plugin makes Orbit one of those
agents:

- A card assigned (delegated or mentioned) to the paired itsaplan agent becomes an
  Orbit prompt that **waits for your approval**.
- Every Orbit lifecycle change of that prompt is written back to the card: a
  comment with the Orbit prompt number and verdict summary, and a state move you
  choose per project.
- When a reviewer moves the card to the state you mapped as "sent back", Orbit
  queues one new prompt that references the original prompt number and the
  reviewer's latest comment. It also waits for your approval.

Orbit integrates with itsaplan over HTTP only. No itsaplan (AGPL-3.0) code is
included. Orbit polls itsaplan; there is no webhook receiver and no public URL.

## Setup

1. **Create an agent in itsaplan.** Create an *external* agent and add it as a
   member of each project whose cards Orbit should take. It needs permission to
   read and edit work items. Copy its API key; itsaplan shows it once.
   Leave the agent's **Connection → Endpoint URL empty**. With a URL set,
   itsaplan sends runs to that URL and answers Orbit's claim with 409; the panel
   then shows "endpoint URL configured".
2. **Pair in the panel.** Open the itsaplan panel in Orbit. Enter the instance
   address (for example `http://localhost:3000`) and paste the key. Use HTTPS, or
   HTTP only on `localhost`/`127.0.0.1` with a port. Pairing checks the key with a
   read-only project list; it never claims a run. You can pair up to five agents
   on one instance. The address is pinned while any agent is paired.
3. **Map projects and states.** Click *Refresh projects*. For each itsaplan project
   choose the Orbit project its cards go to, and for each Orbit lifecycle
   (awaiting approval, running, completed, partial, failed, cancelled) the
   itsaplan state the card should move to. The states are read from the project
   itself; nothing is hard-coded. A lifecycle left on *Comment only* posts a
   comment without moving the card. Choose a *Sent back* state to enable
   re-queueing; it must differ from every state Orbit moves cards into.
4. Assign a card to the agent in itsaplan. Within about a minute Orbit shows
   "itsaplan queued #N — awaiting your approval".

The key is stored only in Orbit's private plugin vault scope (service
`orbit-itsaplan.AGENT_KEY_a<N>`, scope `orbit-itsaplan`). It never appears in
`data/state.json`, logs, panel output, MCP output, prompts or comments. It is sent
only to the paired address, in the `x-api-key` header. Unpair clears it.

## How intake works

Every 60 seconds (plus jitter) Orbit calls `POST /agent-runs/claim` for each
paired agent. For each claimed run it reads the card, finds the Orbit project
mapped to the card's itsaplan project, and submits a prompt through Orbit's
plugin queue, which always lands awaiting human approval. It then **immediately**
posts the run result `success` with "Accepted into Orbit as #N", so the itsaplan
lease (300 seconds by default) never expires while the prompt waits for you. If
the card's project is not mapped, or Orbit refuses the prompt, the run is
resulted `failed` with the reason. If the result post fails, Orbit sends
heartbeats and retries it.

A re-delivered run id never creates a second prompt: the run id is recorded
locally, and the prompt carries an external reference
(`isp:<instance>:run:<runId>`) that Orbit's queue deduplicates even if local data
is lost.

Card and comment text is untrusted. It goes into the prompt as quoted data under
an explicit notice, every line prefixed with `> `, below Orbit's fixed prompt
header. Orbit tool names, routing tags (`model:`, `depends_on:`, `coordinator:`
and similar), skip tags, approval or auto-fire claims, the needs-input sentinel,
local Orbit addresses and invisible characters are neutralized first.

## Write-back

Orbit reads each linked prompt's safe status projection every 15 seconds. Each
change of lifecycle queues one write-back: a comment
(`**Orbit #N · Completed**` plus phase, verdict, delivery and verification
facts, and for finished prompts a redacted verdict summary) and the mapped state
move. Paths, secret-looking strings and `@mentions` are neutralized so a comment
cannot leak local data or trigger another itsaplan agent. Failed write-backs are
kept in order per card and retried with backoff from 30 seconds up to 30 minutes.
They are never dropped: the panel and `orbit_itsaplan_status` list each one with
its last error. If the comment posted but the move failed, only the move retries.

## Send-back re-queue

Each poll also reads the cards Orbit is linked to. When a card enters the
mapped *Sent back* state, Orbit queues one new prompt referencing the original
prompt number and the newest comment that Orbit did not write. Staying in that
state does not queue again; leaving it and coming back is a new send-back. The
intent is persisted before queueing, and the external reference
(`isp:<instance>:sb:<issueId>:<n>`) keeps a crash retry from duplicating it.

## Auto-fire

Not available. Orbit's plugin queue capability always holds a plugin's prompt for
a person and marks it so no auto-dispatch policy can approve it. Orbit gives
plugins no sanctioned way to skip approval, so this plugin does not offer one.

## Agents and MCP

Orbit agents get one read-only tool, `orbit_itsaplan_status`: paired agents (no
keys), mapped projects and states, linked cards, and the last poll and
write-back results. A project agent sees only its own project's mappings.
Pairing, mapping and sync are panel-only.

Agents **file cards through itsaplan's own MCP server**, not through Orbit. Give
the agent its own itsaplan agent key (not the key paired here) and add the
server to its MCP configuration, for example for Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "itsaplan": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer ${ITSAPLAN_API_KEY}" }
    }
  }
}
```

Keep `ITSAPLAN_API_KEY` in the agent's environment (for example a project
`vaultEnv` entry), never in a committed file. itsaplan's `docs/runner.md` lists
the equivalent configuration for other coding agents. A card the agent files
and assigns to the paired Orbit agent comes back through the normal intake and
approval path.

## itsaplan routes used

Confirmed from itsaplan's source (main @ 4b482bc96b25); each is cited in
`itsaplan-client.js`:

| Purpose | Route | Source |
| --- | --- | --- |
| Claim a run | `POST /agent-runs/claim` | `apps/api/src/modules/agents/runner/index.ts` |
| Extend a lease | `POST /agent-runs/:runId/heartbeat` | same |
| Report a result | `POST /agent-runs/:runId/result` | same |
| List projects | `GET /projects` | `apps/api/src/modules/projects/index.ts` |
| List a project's states | `GET /projects/:projectKey` (`columns`) | same |
| Read a card | `GET /issues/:issueId` | `apps/api/src/modules/issues/index.ts` |
| Change a card's state | `PATCH /issues/:issueId` `{ columnId }` | same |
| Comment | `POST /issues/:issueId/comments` `{ body }` | same |
| Latest comment | `GET /issues/:issueId/feed?filter=comments` | same |

## Tests

Docker and Bun are not needed. The suite runs against a local `127.0.0.1` stub
that implements only these routes. The stub is not a real itsaplan instance.

```powershell
node scripts/run-electron-node-test.mjs tests/orbit-itsaplan-safety.test.mjs tests/orbit-itsaplan-plugin.test.mjs tests/orbit-itsaplan-e2e.test.mjs tests/orbit-itsaplan-panel.test.mjs
```

Live verification against a real itsaplan instance remains an operator step:
pair, map a test project, assign a card, approve the prompt in Orbit, and watch
the card's comments and state follow it.

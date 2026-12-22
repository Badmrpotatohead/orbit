# Browser access to the local Orbit server

The browser boundary checks Host and Origin before every route, including
workspace and controller routes registered before the token pipeline. It replaces
the former wildcard CORS/blanket-preflight layer. Terminal WebSocket upgrades
also use this policy before their socket-local auth exemptions. Socket locality and existing
token, scope, MCP and vault guards still decide route authorization afterward.

## Approved callers

| Caller | Source evidence | Browser policy |
| --- | --- | --- |
| Dashboard | `electron/main.js` uses `canonicalLocalOrigin(port)` | Exact same-origin HTTP requests on loopback; no CORS headers needed |
| Apollo and Apollo Live | `electron/apollo-window.js` loads the local base URL and constructs `http://127.0.0.1:<port>` origins | Exact same-origin HTTP requests on loopback |
| Mobile PWA | `orbit-mobile/src/services/api.ts` sets `BASE_URL = window.location.origin`; its service worker also uses relative URLs; `context/core/orbit-reference-v7.md` describes deployment at the node's tunnel URL | This node's exact configured tunnel origin; no independent hosted PWA origin was found |
| Relay/tunnel | `src/relay-client.js` forwards browser headers to loopback and stamps `X-Orbit-Tunneled: 1` | Exact configured public Host and Origin, with route authentication retained |
| Claude Code/Codex MCP, CLI curl and Electron main | Local HTTP clients use loopback URLs; `src/mcp-server.js` owns MCP bearer authorization | No Origin is required; loopback Host passes without adding token requirements |

The approved public origins come from `tunnel.url`, `publicUrl`, and the assigned
`https://<tunnel.subdomain>.orbit.sivants.com`. Settings are read when public or
cross-origin traffic arrives, so tunnel configuration changes take effect without
recreating middleware. The origin's scheme and port are significant. Only those
public authorities and loopback (`localhost`, `127.0.0.1`, `[::1]`) are valid Host
values. Forwarded Host/Proto headers cannot widen this boundary.

An independently hosted browser integration can explicitly configure
`browserAccess.allowedOrigins` as an array of exact HTTP(S) origins. The default
is empty. Entries containing wildcards, paths, credentials, or opaque `null`
origins are ignored. This setting does not add valid server Hosts or bypass
route authentication. No whole-domain/subdomain wildcard is trusted.

Foreign or malformed Origin values receive 403 even for GET, simple form/text
POSTs, and OPTIONS. Unapproved Host values receive 403 even without an Origin.
Approved cross-origin responses echo only the exact origin, vary on Origin, and
permit the existing Authorization, JSON, MCP and Board request headers/methods.
Same-origin and no-Origin responses do not emit Access-Control-Allow-Origin.
The MCP schema header is retained on accepted MCP responses and preflights.

## Write-path evidence and regression checks (#8430)

Before implementation, at baseline `ab8713494`, the command
`node scripts/run-electron-node-test.mjs .orbit/tmp/browser-write-baseline.test.mjs`
passed a controlled reproduction against an isolated Express app. It used the
production request pipeline, real localhost/token auth, and the actual
`POST /vault/:service` registration extracted from `src/server.js`; the vault
writer and ancillary services were in-memory stubs. With a configured legacy
token but no supplied credentials, `Origin: https://attacker.example` received
204 plus `Access-Control-Allow-Origin: *` for JSON preflight, followed by POST
200 plus the same wildcard. The handler invoked its writer with the submitted
service/key. The local-only vault guard accepts this loopback request. This
confirms the state-changing path, beyond a read-only CORS disclosure. No live
vault, queue, agent, or production server was used.

`tests/browser-request-policy-8430.test.mjs` now verifies refusal before the
actual vault POST and early controller handlers, using the production vault
locality guard as well. It checks foreign vault/alias reads, preflight and JSON
writes, simple POSTs, rebinding Hosts, same-origin dashboard/Apollo requests,
token-free no-Origin GET/POST and MCP-shaped traffic, reference-curation curl
request shape, exact tunnel CORS, authenticated tunneled reads/writes, vault
tunnel denial, configuration changes, and malformed/opaque origins. Real
WebSocket upgrade tests cover rejection on all five socket paths before
authentication, and successful no-Origin, same-origin and approved-tunnel
handshakes without starting a PTY or Orbit.

Compatibility checks use isolated HTTP fixtures plus source review; their MCP
and reference-curation final handlers are fixtures. Existing auth, MCP access,
tunnel policy and relay suites provide additional component coverage. The
dashboard and Apollo UI code/styles are unchanged. Static verification is used
because the project setting `skipLiveVisualVerification` is active. Orbit was
not started, restarted, or run as a second instance. Actual desktop, phone over
tunnel, Claude Code and reference-curation operation remain live observations
for a separate operator/session after the normal restart.

Live acceptance evidence: a foreign Origin must return 403 with
`ORIGIN_NOT_ALLOWED` on `/vault` and write requests, and `Host: attacker.example`
must return 403 with `HOST_NOT_ALLOWED`. Dashboard/Apollo requests, authenticated
PWA requests through the configured tunnel, a normal Claude Code `/mcp-v2`
session, and the no-Origin reference-curation curl from `context/rules.md`
must retain their usual responses. This change is landed, unobserved until those
checks are recorded.

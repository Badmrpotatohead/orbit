# Desktop journey measurements

Orbit appends one JSON record per successful, painted journey to
`~/.orbit/perf/journeys.jsonl`. Each record has a timestamp, the Electron build
version, `journey`, `totalMs`, `clientMs`, and `serverIpcMs`. A `cold_start`
record also includes `launchCause`: `user`, `auto-restart`, `update`, or
`crash-recovery`. Failed or abandoned actions do not produce a successful
journey sample. The dashboard logs `[journey-perf] dropped <journey>: <reason>`
when an in-flight journey is abandoned or a record is rejected. No prompt text
or project name is written.

| Journey | Start | End | Server/IPC portion |
| --- | --- | --- | --- |
| `cold_start` | Electron process launch | Dashboard `ready` signal after hydration and two paint frames | Main-process server adoption/startup wait plus renderer network resources. `mainProcessMs`, `rendererMs`, and `launchCause` are also recorded. |
| `open_project` | Project-opening click | Active project content painted (the completions list for the default tab) | Project view HTTP requests. |
| `queue_prompt` | Queue button click | Assigned local queue row painted, or outbound remote Pipeline card painted | Submit/relay request and local queue refresh requests. |
| `load_completions` | Completions tab click | Completion list painted after its first data fetch | Completion and queue reconciliation requests. |

Client time is total time minus the union of observed request intervals; parallel
requests are counted once. These are client-observed request durations, so they
include transport and response parsing as well as server work. Cold-start
renderer resource intervals include the dashboard's static assets. The startup
sample is emitted only for the primary dashboard navigation that reaches full
readiness; reloads and failed initialization do not count as cold starts.

A `cold_start` record also stores `phases`, a map of main-process phase name to
milliseconds. Named phases plus `unaccounted` equal `mainProcessMs`, which stops
at the first dashboard `loadURL`. `phaseKinds` marks a phase whose mechanism is
a fixed `sleep`, a `timeout`, or a polling `wait`. `module_loading` includes
Electron runtime before the first main-process statement. Dashboard-load retries
after that cutoff stay in `rendererMs`.

Run `npm run perf:journeys` to print p50 and p75 for each journey and component.
Cold-start percentiles use user launches. Records tagged `auto-restart`, `update`, or
`crash-recovery` are counted separately and excluded from that baseline.
Untagged rows written before launch causes existed stay in the baseline.
Cold-start phases print p50 and p75 as well, slowest p50 first, with the sleep,
timeout, or poll flag when the phase has one. Pass a JSONL path after `--` to
summarize a copied sample file.

# Ledger accounting foundation

`openLedger()` opens the independent `ledgerDb` path from `src/paths.js`.
The Ledger top-row mode, project Costs tab and MCP readers share `service.js`
and the statement DTOs in `views.js`. Tests use temporary databases; opening
Ledger never opens or migrates the queue.

## Read and refresh execution

`createPrimaryLedgerService` is the common HTTP, Costs, MCP, renewals and
Daily Summary boundary. Only primary calls reach the local worker service;
secondary statements use the authenticated MCP relay. Cache keys include the
primary, credential/authority fingerprint, project, month and range. Successful
statement relay time supplies `node.asOf`, including internal-only/project
views. Cache is session-only DTO memory; cold offline reads return unavailable.
Management and owning store mutations enforce injected primary ownership.

The primary tick also invokes existing raw pruning and leased read-only Image
Studio, PixelLab and Credits readers. They reject unproven windows before
replacement; no balance or credit quantity is inferred to be money. **Real F8
publication remains incomplete** because the available upstream recent-list
contracts lack complete monetary/account evidence. See
`context/qa/8286-ledger-primary-observation.md` for exact source limitations,
conditional fixture coverage and required separate operator observations.

The default service and runtime execute database work in `worker.js` through
`worker-client.js`. HTTP Ledger/Costs, both MCP readers, renewals and all Daily
Summary response paths await those calls. Reads never import usage, seed
mappings or materialise subscriptions. They read the last committed Ledger
snapshot in one read-only transaction and return `coverage` (`status`,
`refreshing`, `last_success`). No successful period means `not_imported`, not
zero spending. Scheduled refresh enumerates canonical months intersecting the trailing 35 days.
Older backfill requires an explicit request through the same runtime.

The existing runtime tick owns mapping seeding, subscription catch-up and the
`internal:api_usage` refresh source. Scheduled, manual and backfill imports use
the existing `ledger_sources` lease. The internal refresh groups provider/account
windows and commits them together; missing monetary evidence rejects the whole
window. Expired leases cannot publish. No additional scheduler, timer, refresh
queue or governor was added. Credential resolution remains on the owning process
and uses correlated worker messages; its Vault redaction corpus follows the job.
Injected `open` factories retain the local execution seam for isolated unit tests.

`store.js`'s rule put/delete, allocation replacement, overlap/supersession and
rollup loops, `service.js`'s confirmed-map rebuild, and `metrics.js`'s mapping
seed rebuild all run in that worker boundary in production. Read workers also
keep full-table statement/redaction work off the request thread. Ledger uses WAL
so readers can continue using the last committed snapshot during a publication
transaction. Reads skip migration and do not acquire a writer lock. `queue.db`
is opened read-only only by the usage importer; its schema is unchanged.

### Responsiveness verification and separate operator observation

Prompt #8284 measured **582,750** real `api_usage` rows with the read-only query
`SELECT COUNT(*) AS api_usage_rows FROM api_usage`. The regression fixture retains
that floor and runs Spend, HTTP Costs, MCP summary and real Daily Summary reads
while an import owns its lease. Each read must keep its longest event-loop
interval below the task's **250 ms** limit. The fixture includes a final unpriced
row and verifies that none of the pending subset replaces the prior complete
snapshot. Separate worker tests exercise successful corrections, WAL read
isolation, rule/map rebuilds and redaction. Existing conservation and vendor
snapshot-completeness suites remain required.

Operator check after the operator's normal restart/update: open Ledger with real
data, trigger Refresh for Recorded AI usage, and read project Costs, Spend/Daily
Summary and MCP summaries while the import runs. Record coverage and last-success
before/during/after; only a committed complete refresh may change the amounts.
Observe health responses throughout and inspect the new section of
`~/.orbit/logs/server.log`: there must be no health misses and no
`[restart-supervisor] forced-respawn` with `server-unresponsive`. Retain the log
range and observation with the run record. Fixture results do not verify this
live check; this change is landed, unobserved until a separate operator or later
session records it. No Orbit restart or production import was performed by the
implementing session. If this path regresses, this session's worker/refresh
changes are the first suspects.

`importWindow({ sourceId, period, entries, complete: true, runId })` publishes a
complete source snapshot. Entry identity is `(source_id, external_id, basis, kind)`;
corrections replace the amount, evidence and allocations and rebuild rollups in
one transaction. Missing rows in that source window are removed. A partial or
invalid snapshot cannot alter the last complete window. Callers must use stable,
nonoverlapping window keys, and bind a source to one immutable vendor/account.
API usage readers split their snapshots by provider/account before importing.

Amounts are safe integers in minor units, with an explicit supported currency.
The adapter boundary converts existing decimal dollar fields using decimal
strings and BigInt with half-away-from-zero rounding. Credit quantities,
balances, grants and reservations are never inferred to be money. Purchasing
prepaid funds is billed spend; using them contributes only to the effective
basis. `sumMoney` rejects mixed currencies and mixed bases.

`INTERNAL_SOURCE_POLICY` is the executable overlap contract. Shared event ids
select one representation regardless of import order: PixelLab's funded-job
record wins for PixelLab jobs; otherwise a provider charge wins over covered
usage, then Image Studio, API usage and credit usage in that order. Explicit
`event_id`, generation-log ids and credit-transaction ids carry correlation;
unrelated source-local numeric ids do not. Currency and account remain separate.
Image Studio and Credits share a transaction id for the same covered debit.
Adapters consume read-only snapshots and expose no payment or mutation calls.
The API usage reader uses Orbit's retained-history connection, where hot rows
win over archived copies, and never adds the lossy daily usage rollup.

Allocations replace the previous distribution. Direct project evidence carries
`vendor` fidelity; assign/even/metric/overhead rules carry `rule` fidelity.
Metric allocation requires a named version, complete coverage and nonzero
denominator. Projects sort lexically before integer division; the last receives
the residual. Exact 60/40 of 10000 has no rounding remainder. The contract
fixture therefore uses near-60/40 metric weights 6001:4000 to exercise a one-unit
residual on that invoice. A wholly unassigned entry supplies one virtual
Unallocated distribution. Partial allocations fail reconciliation; they cannot
hide their error in a computed balancing remainder.

`reconcile()` returns and records conservation per vendor, account, currency,
period start/end and amount basis, and also rejects cancelling entry-level
errors inside a scope. `statement()` directly recomputes distributions;
`statement()` defaults to actual financial evidence; pass `{projection:'source'}`
for full source distributions. `rollups()` retains the transactionally rebuilt
source projection, as does reconciliation. Both projections expose separate
estimated-amount and estimated-attribution sums. Confirmed amounts require
invoice fidelity and final evidence. Net uses revenue as inflow and charge/fee
as outflow; negative credit/refund records explicitly declare `against_kind`.

`setSubscription` changes future, unmaterialised occurrences. Recorded rows
are immutable, and their vendor/account/currency/cadence anchor cannot change.
`materialise(id, asOf)` catches up through a supplied accounting date, preserving
month-end anchors and cancellation dates. An imported invoice, metered charge or vendor estimate supersedes an expectation
only through an explicit subscription and billing-period match, within its
account, currency and billed basis. Daily charges can declare that billing
period without changing their entry dates or amount fidelity.
The expectation remains evidence, has unknown finality, and contributes no
confirmed amount. A removed imported bill reactivates the expectation.

Sources accept only credential references with vault key and scope identifiers;
they never accept credentials or arbitrary error fields. Raw evidence is an
allowlist of normalized accounting fields, with a 13-month expiry. `pruneRaw`
removes expired evidence while preserving money. Schema v2 adds source runtime
state, per-source/version metric coverage, one-off subscriptions and an isolated
fixture rollup namespace. Existing recorded subscription periods survive migration.

## Statements and access

`await createLedgerService().summary({month, project?, range?})` reads the
selected month, prior month and requested project history from published
`ledger.db` evidence. It never opens `api_usage`. The leased usage importer uses
A1's normalizer and integer allocation/reconciliation contract. Provider/account
windows stay separate. Missing monetary values reject the entire pending window
and mark refresh coverage partial while retaining the prior complete figures;
they are never inferred as zero.
Recorded-cost normalization uses the explicit `api-usage-recorded-cost-v1`
version; it does not recalculate historical usage at today's prices.

Figures carry currency, precision, amount evidence, allocation fidelity and
both estimated sub-totals. The Fleet statement sorts net ascending within each
currency and basis. Allocation lines retain the original bill, project share,
rule, metric, version and finality. Vendor coverage never treats an unimported
period as a zero bill; superseded expectations remain beside their bills.
Vendor text passes through exact Vault redaction and pattern redaction before
DTO delivery, and every renderer text sink is HTML escaped.

`GET /api/ledger/summary?month=YYYY-MM&project=slug&from=YYYY-MM&to=YYYY-MM`
uses the existing server transport guard plus explicit Ledger scope checks.
The optional project restricts all allocations and history. Global connections,
rules, reconciliation scopes and vendor splits are excluded from project DTOs.
MCP tools `orbit_ledger_summary(month, project?)` and
`orbit_ledger_project(project, range)` call that same service. Operators may
read fleet statements; project agents must explicitly select their registered
project. Anonymous and cooperative read-only callers are refused.

Daily Summary reads yesterday's billed spending in UTC, per currency, excluding
revenue and effective-only consumption. Its cache never retains spend: each
operator response refreshes it, and scoped tokens receive no fleet spend.
Connection setup is declared next to the canonical Service Registry in
`mcp-registry.js`. Add key opens the existing Vault form without reading an
existing secret. Vendor cards without installed pollers keep the unavailable
copy; GitHub's bound source enables Test. Credentials alone never enable imports.

## Operating contract

Subscriptions supports monthly, yearly and once, amounts in the selected
currency, a first renewal date, and a project or Overhead. Editing affects future
unmaterialised periods; deleting cancels future renewals and retains recorded
evidence. The register lists the next 90 days; renewals in the next 14 days also
enter the existing Notifications bell. Expectations keep the payment-unconfirmed
label; explicit imported-bill matches supersede only the named occurrence.

Unallocated & rules supports assign, even, overhead and metric rules. Approved
metric names and `metricVersion` come from the vendor manifest in
`mcp-registry.js`. Metric evidence is scoped to source, project, version and exact
period. Every project must have complete coverage, with a positive denominator;
otherwise the whole entry remains Not assigned with a reason. Settings seed
project mappings with `confidence=setting`. Discovered name matches are chips
that require explicit confirmation; they never apply themselves.

`railwayGql(query, variables, operationName, {credential})` and
`stripeFetch(path, project, {credential})` inject a credential into that request.
Omitting the option retains the original Vault lookup. No global credential is
changed. Connections binds `{vault_key,scope,account_id}` to a source; rebinding
preserves its identity, disables polling and requires another billing test.

Each `pollers/<vendor>.js` exports `discover(credential)`, `test(credential)`,
`poll(credential, {start,end})` and `fixture()`, plus `rawFields` (normalized
accounting evidence it permits persistence to retain). `test` returns
`{connection:{valid}, resources:{discovered:[{id,name}]},
billing:{available,amount_field,finality_marker}}`. Credentials are resolved
again at call time, separately for every source. Billing must pass before a
source can be enabled. Production vendor billing adapters extend this contract;
Every installed vendor receives the same immutable envelope described below,
alongside the permanently offline fixture example.

`poll` must drain every page and check its responses before returning
`{complete:true,entries,metrics?}`. A page/check failure must throw or return
`complete:false`; it cannot return a truncated complete snapshot. Runtime
publication atomically replaces entries, metric coverage, allocations, rollups
and success metadata. Failure retains the prior snapshot and marks the requested
period partial. Undeclared vendor fields are discarded and credential/error text
is redacted before storage. User backfill is bounded to 13 inclusive months and
uses that same poll path.

The scheduler admits enabled, billing-tested sources at 03:00 local on the
configured primary, with catch-up on startup. Each due source refreshes every canonical month
intersecting the trailing 35 days, oldest first; the day is marked complete
only after all those windows succeed. A failed/skipped window remains due.
Scheduled and manual refresh share the SQLite source lease. A lease holder may
finish across a primary change; a competing runtime must wait for release or
expiry. The owner token, credential binding and expiry fence publication; late
results cannot overwrite a newer snapshot. Failed vendors receive persistent
exponential backoff while independent vendors continue. Runtime options expose
the lease and backoff durations for deterministic testing. The default lease is
five minutes, and the retry delay starts at one minute and caps at 64 minutes.

Secondary HTTP reads use the existing authenticated MCP relay to the primary.
Only scoped DTOs are cached in memory for outage display, with a showing-data-as-of
banner. Secondary writes are refused. Neither Ledger nor this scheduler replicates
the database. Real multi-node handoff and scheduler operation remain live
observation work for a separate operator; this stage verifies the ownership and
relay paths with isolated fixtures.

The fixture vendor is permanently disabled, requires `fixture:` ids and explicit
test-only runtime entry points, and is excluded from live entries, subscriptions,
coverage views and rollups. Offline QA opts into fixture views in its temporary
database. Its rollups and reconciliation use separate fixture tables. Guide
dialogs use the same vendor-manifest text as Connections.

Run the contract using:

```sh
node scripts/run-electron-node-test.mjs tests/ledger-contract-8243.test.mjs
node scripts/run-electron-node-test.mjs tests/ledger-views-8244.test.mjs
node scripts/run-electron-node-test.mjs tests/ledger-runtime-8245.test.mjs scripts/qa/ledger.test.mjs
```

## Stripe balance imports

Stripe is registered as a live adapter against REST API `2025-03-31.basil`.
The module uses the injected `stripeFetch` transport with account and API-version
headers. Existing `orbit_stripe_*` helpers retain their original token lookup
and charge-summary behavior. Stripe Ledger uses balance transactions instead.

Connections and Guide share the Registry's restricted-key permissions and
Dashboard link. Create a restricted key with read access to account, balance,
balance transactions, charges/refunds, invoices (including invoice payments and
lines), Checkout Sessions, products and prices; no write access is needed. Bind
its Vault reference to the actual `acct_` id and explicitly select live or test.
The key prefix, returned account, and balance `livemode` must agree. Test reports
connection, discovered products, and balance-transaction access separately;
an empty complete billing list is valid, a refused endpoint is unavailable.

All Ledger pollers receive the shared credential envelope `{token, source_id,
vendor, account_id, scope, mode, account_kind?, team_id?, org_id?,
metadataOptIn, registeredProjects, projectMap}`.
The runtime resolves the secret at call time; neither the envelope nor
the secret is stored. Account and mode are immutable; reconnecting the same
account/mode rebinds the existing source and requires a new Test. Subscription
expectations remain separate from credential-bound account sources.

The poll drains every balance/product/line-item page or publishes nothing. A
charge/payment creates a gross revenue row plus a fee row. Refunds are negative
against revenue; fee reversals are negative against fees. Disputes, reversals,
transfers, payouts and adjustments have separate kinds and retain the vendor's
signed balance direction. Standalone Stripe fee transactions are fees/credits.
Unknown transaction types fail the import. For each transaction, row net equals
`amount - fee`; currency is its settlement currency, never converted or combined.
Rows use UTC creation day, invoice amount fidelity and the actual amount/fee field;
available amounts carry final evidence, pending amounts provisional evidence.

Schema v3 preserves existing entry IDs and foreign keys while allowing gross
and fee to retain the same `external_id` (the Stripe balance transaction id).
The kind distinguishes those components in corrections and snapshot replacement.
Source mode and metadata opt-in are added without modifying queue.db.

Confirm product or price mappings with the selected source in Unallocated &
rules, then Refresh. Stripe map resource keys encode `[account, mode, resource]`
in `ledger_project_map`; unscoped legacy maps cannot attribute Stripe payments.
Price mappings take precedence over product mappings. Multi-line invoice or
Checkout payments use complete line amounts with vendor allocation fidelity and
integer residuals. Trimmed line IDs, resource IDs and amounts remain in raw
evidence. Ambiguous/missing mappings, currency changes, mismatched totals and
unsupported attribution remain wholly Unallocated, without an even fallback.
A partial refund of a payment wholly mapped to one project can retain that
project; an unresolved partial refund spanning projects stays Unallocated.

Product `metadata.orbit_project` is ignored by default. The explicit source
control enables it only for that account/mode and only for a registered project.
Changing the policy fences an in-flight import; Refresh reapplies the policy to
the window. Invalid metadata never becomes a map or a project suggestion.

`tests/fixtures/ledger-stripe/README.md` records fixture provenance and the limit
between published responses and constructed replays. Run the Stripe suite with
`node scripts/run-electron-node-test.mjs tests/ledger-stripe-8257.test.mjs`.
The audit's unrelated runtime, scheduler, internal-source and secondary-read
divergences remain outside this adapter's scope.

Separate operator observation after restart is required: connect one live
account with the documented read-only restricted key, Test, enable and Refresh
a month, then compare gross, fees (including fee credits) and refunds per currency
with Stripe's balance report using the same UTC creation-date window. Record
the account/mode, month/currencies, totals and complete/partial coverage. Check
that transfer/payout/dispute/reversal/adjustment rows never enter revenue, an
unmapped product stays Unallocated, re-Refresh preserves totals, and a failed
page retains the previous complete snapshot. This implementation is landed,
unobserved until that separate check is recorded; fixtures are not live proof.
## GitHub billing usage

GitHub is registered as a live adapter. Connections and its generated Guide
require a classic PAT, personal `user` scope or organization `read:org` plus
billing access/SSO as applicable. Choose personal or organization when binding
the source, then Test, enable polling, and Refresh. The adapter deliberately
retains the commissioned classic-token policy although the current GitHub docs
now also describe fine-grained-token support.

Every poller receives the same deeply frozen credential envelope from that
source's validated reference and resolved secret. There is no optional string
credential contract for Ledger pollers. GitHub never looks up credentials
or account identifiers itself. Rebind requires the account kind again and another
Test; it cannot change the source account.

Test verifies the selected account kind and authenticated token, discovers
repositories, and probes the exact personal or organization usage report.
401/403 throws an authorization failure. A 404/410 permits direct legacy probes;
it establishes neither billing platform nor a zero bill. Successful empty reports
must still declare currency. Each usage item becomes one daily invoice-fidelity
entry from `netAmount`, with unknown finality (the report has no payment/finality
marker). Gross/discount/net, SKU, rate, date, quantity, unit and repository are
allowlisted raw evidence. Money is converted at the integer boundary. Repository
names are owner-qualified and case-normalized, matching mappings seeded from
project repo settings. Missing/ambiguous mappings remain Unallocated.

No report currency is guessed. The recorded public GitHub example does not carry
currency, so that exact shape is rejected until the provider supplies currency;
the contract fixtures explicitly add currency to exercise successful imports.
Fixtures in `tests/fixtures/ledger/github.json` identify the recorded public docs
response separately from offline personal/org/legacy/unauthorized variants.
They are not a captured customer's report and are never returned by live poll.

Legacy endpoints were retired by GitHub. If still available for a compatible
account, all three product endpoints must succeed; quantities are metered in USD
using `github-legacy-2024-01-01`: $0.008 per weighted paid Actions minute,
$0.50 per paid Packages transfer GB, $0.25 per estimated paid shared-storage
GB-month. These are historical rates, not a current price lookup. Legacy rows
remain Unallocated without explicit rules, and cannot backfill historical months
because the old endpoints expose current-month counters only. No enhanced-report
page failure or malformed response falls back to legacy or replaces a snapshot.

References: [usage report](https://docs.github.com/en/rest/billing/usage),
[legacy retirement](https://github.blog/changelog/2025-09-26-product-specific-billing-apis-are-closing-down/),
[legacy pricing](https://github.com/pricing/calculator).

Offline checks:
`node scripts/run-electron-node-test.mjs tests/ledger-github-8256.test.mjs`

Separate operator observation after restart: bind a real personal or organization
account, Test and inspect the report status, enable polling, Refresh a month,
and compare summed `netAmount` per account/currency with GitHub's billing page.
Confirm repository project shares and zero reconciliation drift. If currency is
absent, expect a failed refresh with the previous snapshot retained. This work
does not repair the audit's other scheduler, secondary-read, metric or subscription
gaps and does not claim live verification.

## Neon metered consumption

The installed Neon poller uses the same context-aware credential envelope. Bind
the organization id as `account_id`/source account, with an organization API key
reference. It never reads a key or org from environment variables, project
settings or a global client. Each organization is a separate source. Test reads
organization details and discovers every project before probing consumption.
Free plans return a valid connection and discovered resources with billing
unavailable. A successful Test clears stale connection errors. Only billing
capability permits enabling imports.

`GET /api/v2/consumption_history/v2/projects` requests all eight metrics,
`org_id`, `from`, `to`, daily granularity and cursor pagination. A first-page
403 permits a direct legacy `/consumption_history/projects` probe; authorization,
malformed data, repeated cursors and subsequent-page errors discard the entire
window. A failed refresh keeps the previous entries, allocations, raw evidence
and rollups; coverage becomes partial. Fixture responses are only read through
the explicit offline `fixture()` export, never through live polling.

Quantities and units survive runtime publication. Every amount is `metered`
with unknown finality, USD, a versioned rate, effective date, response plan,
endpoint version, billable quantity and pricing note. Rates in `rates/neon.json`
are selected by the response's period plan and consumption date, rather than
assuming today's plan applies to historical usage. Integer BigInt ratios price
each row with half-up minor-unit rounding. v2 storage is byte-months divided
by decimal 10^9; compute divides by 3600. The calculation guide explicitly
corrects the conflicting byte-hours label in the consumption guide. Extra
branches subtract the child allowance per bucket, then divide by 744. Public
transfer subtracts 500 GB per project per calendar-month window, in time order.
Launch private-network consumption greater than zero is refused as unsupported.

The initial rate table covers Launch, Scale and Agent list pricing from
2026-10-17 onwards. This date is the table's conservative coverage start, not a
claim that those prices first took effect then. Earlier usage is refused until
historical rates are supplied with evidence. Custom Enterprise/Business plans
are unavailable until their own dated rates exist. Legacy Scale exposes CPU
seconds and logical-storage byte-hours; these two quantities are priced with
current Scale list rates as a deliberately named proxy. Every legacy row says
that its metrics do not match invoices and excludes legacy fees/allowances and
other charges. No legacy result claims to be a complete vendor bill.

Project attribution uses `ledger_project_map` with organization-qualified
`org-id/project-id` resource ids and `vendor` allocation fidelity. A unique
resource name matching the project's `neonProjectName` setting seeds that map.
Optional `neonOrgId` limits this setting to one organization. Ambiguous or missing
names stay Unallocated; explicit mappings can use the qualified resource id.
Stable identity includes resource, vendor period id, timeframe and metric, never
quantity or amount, so corrections and unchanged re-polls replace the same rows.

Recorded public OpenAPI examples and explicit offline v2 two-page, legacy and
free-plan variants are in `tests/fixtures/ledger/neon.json`. They are not customer
captures. Offline verification:
`node scripts/run-electron-node-test.mjs tests/ledger-neon-8255.test.mjs`.
Manifest copy generates both Connections and Guide, with no Neon renderer branch.

Separate operator check after restart: connect one org, Test, enable and Refresh
a supported month, inspect both fidelity marks and zero drift per account/USD/
period/billed scope, compare its priced total with Neon's billing page and record
the difference. Daily branch allowances, per-row rounding, taxes, discounts,
credits, plan transitions and differing billing-period boundaries can explain
differences; those are not invoice-confirmed amounts. Full-month imports crossing
the initial rate coverage start fail safely. This change is landed, unobserved
until that separate check is recorded; no restart is performed by the worker.

Sources: [API schema](https://neon.com/api_spec/release/v2.json),
[consumption](https://neon.com/docs/guides/consumption-metrics),
[calculations](https://neon.com/docs/introduction/usage-calculations),
[list rates](https://neon.com/pricing).

## Shared core contract (Prompt #8285)

A source's imported account identity is vendor + account + live/test mode +
fixture namespace + team/org/account kind. Vault key names and permission scope
are credential bindings, so rotating either cannot create another bill. The
context delivered to discover/test/poll is a deeply frozen snapshot for that
invocation. Poller test invokes its discovery with that same envelope. The
resolved token is redacted recursively and never stored. Transports receive
`credential: context.token`; non-Ledger Railway and Stripe callers retain their
original optional injection and Vault fallback behavior. Fixture-only options
live in `context.fixture` and cannot enter the live namespace.

Schema v4 selects the most recently successful bound source (id breaks ties)
as canonical. Duplicate source rows remain disabled aliases; their raw evidence,
conflicting entries and allocations remain recorded. Nonconflicting entry
history moves to the canonical source with its existing IDs and references.
Reconnect and alias Test/Refresh resolve to that source, share its lease, reset
capabilities on rebind and require Test again. Internal feeds and subscriptions
remain separate authorities. Live statements and coverage exclude archived
aliases. The SQL account-identity index also refuses duplicate direct inserts.
Migration and rollup publication share one transaction. Legacy inferred
expectation links are archived in `ledger_supersession_evidence_v3` and withdrawn
until explicitly matched. Legacy metrics and their
withdrawn allocation evidence are retained in `ledger_metrics_v3` and
`ledger_allocation_evidence_v3`; unscoped legacy metric evidence cannot allocate
until a complete service-scoped refresh. No ledger.db history is discarded.

Metric DTO: `{service,name,version,project,period_start,period_end,value,status}`.
Dates are explicit half-open accounting dates inside the requested canonical
month. Coverage matches the entry's exact dates, source, service and version;
there is no inferred daily/monthly resampling. Every complete import replaces
all metric evidence for that source/month, including absent daily rows. Metric
rules require a persisted rule id; importer-supplied `complete` flags or weights
never substitute for persisted evidence. Approval uses only that service's
manifest names and the manifest version. The rule form encodes vendor, service
and metric together. Missing, failed, partial or zero coverage stays Unallocated.

Quantity is retained as a validated nonnegative decimal string, with a bounded
unit name; monetary amounts remain integer minor units. Raw persistence is the
intersection of the poller's `rawFields` and the normalized evidence allowlist.
For multiple vendor-attributed lines, declare `line_evidence` and supply
`[{id,project,price?,product?,amount_minor,currency}]` with unique line IDs.
The project weights in `allocation:{basis:'vendor',projects:[{project,weight}]}`
must equal the complete line amounts by project. Charge/revenue line sums must
equal the entry amount. A related fee or refund may distribute proportionally
using the complete original payment lines; the adapter must establish that
relationship and refuse ambiguous/partial attribution, as Stripe does. Runtime
requires registered projects and retains only these line fields. Unsupported
lines remain wholly Unallocated; no equal split is inferred.

Bill matching is explicit: an imported charge may supply
`bill_match:{subscription_id,period_start,period_end}`, where dates identify
the expectation's billing period and contain the imported entry dates. An
operator can set/remove that link through the existing authorized management
route using `action:'match-bill', input:{entry_id,match}` (`match:null` unlinks).
Only the named occurrence in the same vendor/account/currency/billed basis and
live/fixture namespace leaves totals. Other subscriptions remain visible. A
correction retains its explicit link unless removed; removing the bill
reactivates the expectation. Estimated and metered imports keep their original
fidelity and never acquire invoice or payment-confirmed status.

Separate operator observation: see
`context/qa/8285-ledger-core-observation.md`. Tests are isolated evidence; this
implementation is landed, unobserved until that separate check is recorded.

## Railway workspace usage

Railway is an installed adapter using only the immutable source credential
envelope. Bind a workspace id as Account id with an account API token scoped
to that workspace and permission to read projects and billing usage. Project
tokens cannot read workspace billing. Each workspace is a separate source,
including when workspaces share a token. Connections and the generated Guide
share the Registry setup text; Railway approves no allocation metrics.

Test drains project discovery, runs one schema introspection and probes usage.
The existing runtime capability allowlist already persists `path` and
`rate_version`; Vendor cards now display them with amount field, finality and
probe status. Authorization failure clears capability and differs from a
successful empty usage window. A schema must expose a complete list with
workspace, measurement, grouping and explicit start/end arguments. Unsupported
connection shapes are refused. Discovery drains cursor pages and rejects
missing or repeated cursors; failure discards the entire import.

The published CLI uses `usage.measurement`, `usage.value` and project/service
tags, and prices these locally. Its `estimatedUsage.estimatedValue` is not
proof of dollars. Only an explicitly described USD estimate field with a
bounded reporting window selects `estimated-dollar`, without applying a rate.
Otherwise `usage.value` selects `metered-measurement`. Both retain unknown
finality unless a schema-described Boolean finalized marker is supplied.
Neither produces invoice fidelity. Project tags use `ledger_project_map`,
seeded by `railwayProjectId`; missing tags stay Unallocated.

`rates/railway.json` follows the CLI's CPU, RAM, egress, disk and backup list
rates with exact rational minor-unit pricing and half-up rounding. Every rate
has a version, unit and effective date. Coverage starts 2026-10-18, the source
verification date, not an asserted historical price change. Earlier windows
fail safely. A full October window therefore requires historical rate evidence
before it can be imported; November is the first full supported month. These
are container CLI rates and exclude subscription fees, included usage, credits,
discounts, taxes and VM pricing. They are usage estimates of cost, not a bill.
Metered quantity, unit, rate version, effective date and pricing note survive
publication. Unknown measurements or duplicate identities fail the window.

`tests/fixtures/ledger/railway.jsonc` starts with:
"shape verified against Railway's published query, not a recorded response".
This is also the capability copy. The metered/project shape follows the
[published CLI query](https://github.com/railwayapp/cli/blob/master/src/commands/usage.rs).
The USD estimate schema is explicitly hypothetical [UNVERIFIED], exercising
selection logic only; live schema introspection is required to enable imports.
No fixture is a customer capture. Live polling never reads fixtures.

Offline checks:
`node scripts/run-electron-node-test.mjs tests/ledger-railway-8293.test.mjs`.

Separate operator observation after restart: bind one real workspace, Test and
record the chosen path, amount field and rate version on Vendor view. Refresh
a supported month and compare one project's figure with Railway's usage page
for the same window. Record both numbers and any difference; confirm unchanged
re-Refresh, untagged Unallocated usage and snapshot retention after failure.
A later prompt may replace shape evidence with a scrubbed workspace capture
under its own provenance header. This implementation is landed, unobserved;
no live workspace or restart was used by the worker.


## Actual expenses (#8313)

`actual.js::classifyActual` owns financial eligibility. `monetary_evidence`
records explicit invoice/provider-charge/prepaid-purchase/manual-expense evidence;
usage values and recurring schedules are non-actual. Legacy fields are not
silently promoted: only documented GitHub netAmount and Stripe balance
transaction monetary import contracts remain actual without the new field.
Attribution rules never turn an invoice amount into an estimated expense.

`groups` and trends are actual-only. `source_groups` and stored source rollups
retain the complete source projection; `non_actual` explains excluded values
by currency/reason. Bounded detail pages retain the original amounts and their
classification. `financial_coverage` describes whether recorded-source billing
can support a zero, independently of usage import coverage. Financial exports
include actual rows only and label their projection. Expected renewals remain
available in Subscriptions and reminders.

The optional `day` on the summary HTTP/MCP request returns a compact `spend`
DTO computed on the primary worker. Secondary spend uses that DTO, never a
local database or a main-thread monthly aggregation. Old read-only v4 databases
are supported before the next ordinary write adds the nullable v5 field. No
source rollup rebuild is needed for this classification-only migration.

## Cloudflare billing (#8561)

Cloudflare is an installed poller (`pollers/cloudflare.js`) using the shared
credential envelope, Vault entry selection, account binding, worker runtime,
source lease, backoff and snapshot publication. Bind one 32-character account
ID per source; `putSource` refuses anything else and the account is immutable.
Requests go only to `https://api.cloudflare.com/client/v4` with
`redirect:'error'`; credentials and unfiltered bodies never leave `request()`.

Endpoints (official reference, retrieved 2026-11-23):

| Use | Endpoint | Permission |
| --- | --- | --- |
| Token check | `GET /user/tokens/verify`, then `GET /accounts/{id}/tokens/verify` | none |
| Account identity (optional) | `GET /accounts/{id}` must return the bound id | Account Settings Read |
| Resource discovery (optional) | `GET /zones?account.id={id}` (paged) | Zone Read |
| **Monetary feed** | `GET /accounts/{id}/billing/history?page&per_page` | Billing Read |
| Anchors for usage detail | `GET /accounts/{id}/billable-usage/info` (v1, alpha) | Billing Read |
| Supplementary detail | `GET /accounts/{id}/billable-usage?from&to` (v1, alpha) | Billing Read |

Restricted v2 (`GET /accounts/{id}/billable/usage`) documents usage without
monetary fields and is never used or substituted. There is no fallback.

Test reports separate outcomes: authentication failure (both verify endpoints
refuse; reported as an authorization failure), account mismatch (refused),
`billing_unauthorized` (403 on history: connected, no billing permission),
`history_unavailable` (404), and readable history (`history` or
`history_unclassified`, below). Usage detail is reported separately as
`billing.detail` (`available`, `unauthorized`, `unavailable`, `not_covered`,
`no_subscriptions`, `failed`). Account readability and zone discovery are
recorded as `connection.account` and `resources.status`. Test never enables
imports; daily import stays an explicit user action.

**Financial event mapping.** `poll` drains every history page (50 per page)
before classifying. `result_info.total_count` must stay constant, every item
needs a stable string `id` and a valid `occurred_at`, ids may not repeat across
pages, a page may not exceed `per_page`, the drained count must equal the
declared total, and a history larger than 5,000 events fails closed. Any page
error (including 429 rate limits and late-page failures), malformed body, schema
drift or account mismatch discards the whole window, so the last complete
snapshot and `last_success` remain. Events are classified by an explicit
`(type, action, status)` contract whose treatments are `invoice`,
`provider_charge`, `settlement`, `refund`, `credit` or `excluded`:

- An invoice or provider charge counts once. Several counted events sharing an
  `invoice_id` must agree on currency and amount; the invoice representation
  wins and the others are `duplicate_representation`. Disagreement withholds
  all of them as `ambiguous_invoice`.
- A settlement (payment/receipt) for a counted invoice is excluded
  (`settles_counted_invoice`); one without a counted invoice is a limitation.
- Refunds/credits must name a counted invoice in the same currency, may not
  exceed it cumulatively, and are stored negative against `charge`; the rule
  declares the provider's sign and a mismatch is `ambiguous_amount`.
- Draft, void, failed (any `excluded` rule) never become expenses.
- An unpaid issued invoice is incurred; `amount_to_pay` is recorded only as
  `settlement` evidence (`balance_due`, `no_amount_remaining`, `unreported`).
- Amounts are JSON numbers in major units. Only exact minor units are accepted
  (`exactMinor`); sub-minor fractions, unsupported currencies, zero and
  wrong-sign amounts are limitations, never rounded into money.
- Unknown combinations are `unsupported_event` limitations.

Counted events keep `history:<id>` as their identity, so corrections replace
the amount. They carry `financial_evidence` (contract version, history id,
account, currency and exponent, monetary field `amount`, event date, endpoint,
type/action, status, invoice or refund relationship, settlement).

**Coverage limit.** The published contract (operation
`account-billing-history-get-billing-history`) enumerates no type, action or
status values: its only example is type `charge`, action `subscription` and the
placeholder status `"status"`. No sanitized recorded response exists, so
`DOCUMENTED_CONTRACT` has no rules. Every history event is retained as an
explicit limitation, Test reports `history_unclassified`, and nothing Cloudflare
reports counts as actual spending. `actual.js::CLOUDFLARE_FINANCIAL_CONTRACTS`
is empty, so `hasMonetaryCoverage` cannot become true for Cloudflare; a readable
or empty history is never a complete zero. Adding a rule requires recorded
provider evidence named in the rule and a reviewed addition to that allowlist.

The per-period note (stored in `ledger_marketing_coverage`, reused as the
existing per-source/period coverage table) records counted, excluded and limited
events (counts and exact per-currency sums) plus usage-detail status.
`financialCoverage` keeps a Cloudflare window unconfirmed while any limitation
exists. Summaries expose at most two period notes per source; no line items.

**Usage detail.** `/billable-usage/info` supplies subscription anchors. For
every subscription active in the canonical month, each billing cycle that
intersects it is queried from its anchor day (clamped to month end, so 31 maps
to 28 February) to the next anchor day; equal anchors share queries and ended
or future subscriptions are skipped. Whether `to` is inclusive is undocumented,
so adjacent ranges overlap on the anchor day and repeated records must agree
exactly. Only records whose charge period lies inside the canonical month are
kept; boundary-crossing records, corrections (`ChargeClass`), unsupported
currencies and inexact `BilledCost` are counted limitations, never split or
rounded. Identity uses dimensions only (subscription, zone, service family,
service, description, pricing unit, charge period and billing period start);
duplicates within one response fail the detail import. Rows are `metered`
(`cloudflare-billable-usage-v1`), `monetary_evidence:'usage_value'`, field
`BilledCost`, with zone identity, quantity/unit and source amount. Cumulative,
list, effective and contracted costs are never used. Usage detail never adds
to actual totals and never attributes an invoice: history events carry no
subscription or billing period, so invoices remain Unallocated unless an
approved rule applies. Zone rows attribute (vendor fidelity) only after the
user explicitly confirms that zone's mapping.

Usage detail is optional. If it is unauthorized, unavailable, not covered, has
no active subscription or fails (including another account's records), the
financial snapshot still publishes, the failure is recorded separately, and the
previous usage rows are retained through the runtime's `retain_amount_fields`
(allowed only for a poller's declared `retainableFields`, here `BilledCost`).

Fixtures: `tests/fixtures/ledger/cloudflare.json` separates verbatim
documentation examples from synthetic variants and a synthetic test-only
contract (`synthetic_` statuses). Neither proves a real account reconciliation.
Offline checks:
`node scripts/run-electron-node-test.mjs tests/ledger-cloudflare-8561.test.mjs`.

Separate operator observation after a normal restart/update: see
`context/qa/8561-ledger-cloudflare-observation.md`. This implementation is
landed, unobserved until that check is recorded.

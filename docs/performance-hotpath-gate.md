# Performance hot-path gate

`scripts/performance-hotpath-gate.mjs` is a static, boot-independent safety gate.
It discovers HTTP registrations from `app`/`router` call sites, recurring timer
callbacks, and the function containing the server `listen()` call. It then walks
the JavaScript call graph transitively and rejects these shapes:

- a row-materializing `SELECT` with neither `WHERE` nor `LIMIT`, plus the known
  filtered canonical-evidence candidate-set shape when it has no `LIMIT` (the
  latter closes the #7110 blind spot without flagging point-like filtered reads
  reached through the conservative call graph);
- a subprocess reached from a loop derived from projects, refs, or rows;
- synchronous filesystem work inside such a loop, or unmemoized key derivation;
- a direct writer call from a read-shaped function reached by a GET/HEAD route.

It also guards two truth-surface rules:

- `direct-git-invocation`: a direct `git` subprocess from an HTTP handler,
  recurring timer, or `listen()` startup path. Calls through `runGitInWorker`
  and `execGitInWorker` are sanctioned and are not reported; neither are
  `git-executor.js` internals.
- `completion-log-runtime-read`: `readFile`, `readFileSync`, `readdir`,
  `readdirSync`, or `createReadStream` against a completion-log path from those
  same roots.

Their fingerprints retain the inventory keys (`direct-git` and
`completion-log-read`) so `--seed-from-inventory` can generate the initial
allowlist directly from `truth-surface-inventory.json`.

GET/HEAD/OPTIONS handlers are treated as hot request paths because they are the
repeatable polling/read surface. Recurring callbacks and startup remain hot
regardless of HTTP method. Mutation routes are still discovered and counted,
but deliberately expensive operator mutations are not classified as polling
work solely because they are HTTP handlers. No route-name inventory is used.

The versioned `performance-hotpath-allowlist.json` contains reviewed deliberate
exceptions. Every entry requires an exact rule/root-kind/file/function
fingerprint, a reason, a reviewer, and a `kind`:

- `pre_existing` requires `removalPhase`; inventory-seeded direct-Git entries
  default to `P1`, completion-log reads to `P3`.
- `migration_temporary` requires an `owner` and an `expires` value (an ISO date
  or prompt/phase number). An expired ISO-date exception is a hard failure.
- `approved_permanent_exception` requires the standing `reason` and
  `reviewedBy` fields.

Missing taxonomy fields are hard errors. An expired temporary exception never
suppresses its finding; it is reported with the expiry evidence.

## Gate posture

The `direct-git-invocation` and `completion-log-runtime-read` rules **proceed
and record**. A new finding is still detected, fingerprinted, compared with the
baseline, and, for an Orbit-managed queue run, stamped onto that queue row's
operator-visible concern metadata with its root, sink, path, and allowlist-expiry
evidence. The run exits successfully for those rules so the concern is attributed
to the run that introduced it and can be judged at integration or by the operator.
They do not block because a hot-path violation is serious but does not itself
cause imminent, irreversible loss.

The established `unbounded-query`, `sync-work-proportional-to-count`, and
`subprocess-in-proportional-loop` rules retain their current blocking posture in
this release. Seed with:

```sh
node scripts/performance-hotpath-gate.mjs --seed-from-inventory
```

The pre-commit hook retains `--warn-truth-surface` compatibility for these two
rules; the established rules remain blocking. CI/pre-push runs `--all` and
records truth-surface findings while continuing; it still blocks on the three
established rules.

## What it cannot see

This is a conservative JavaScript call-graph heuristic, not whole-program cost
proof. It cannot reliably resolve computed/dynamic dispatch, SQL assembled from
runtime fragments, callbacks hidden inside unknown third-party APIs, native
addon cost, remote service latency, or the cardinality of a bounded query. It
currently scans JavaScript under `src/` and `electron/`; TypeScript and other
surfaces need their own gate. A finding says a dangerous structural shape is
reachable, not how many milliseconds it will take in production.

The truth-surface checks only recognize statically identifiable Git commands,
completion-log paths, and the listed filesystem reader APIs. Dynamic commands,
paths, wrappers, and third-party callbacks still need code review or dedicated
tests.

The CLI repeats these limitations on failure and with `--explain`, so a passing
run cannot silently imply coverage beyond those boundaries.

## Running it

The pre-commit hook analyzes the complete call graph but blocks only findings
whose path intersects staged `src/`/`electron/` JavaScript. CI runs the complete
tree:

```sh
node scripts/performance-hotpath-gate.mjs --all --explain
```

The summary reports total discovered route handlers, candidate/allowlisted and
blocking route counts, and the post-allowlist false-positive rate. When a
blocking finding exists, CI also scans the pull request merge base (or the
pre-push commit for push events) and labels every finding `NEW` or
`PRE-EXISTING`. Both categories remain blocking; the labels make ownership
clear without hiding debt. If the baseline cannot be read, the gate stays
fail-closed and conservatively reports findings as new.

## Pushed-commit mode: introduced, not inherited

`--refs-file` mode judges each pushed commit against its own parents rather than
against its snapshot alone. A finding that already stands in a parent is
`~ INHERITED`: reported, never blocking. A finding standing in none of the
parents was introduced by that commit and blocks exactly as before. A merge
inherits from EVERY parent, so a defect that either side already carried — or
that one side has already fixed — is not the merge's to answer for. This is what
keeps a merge of a stale feature branch from being rejected over a defect that is
neither new nor present in the merged result.

The comparison is between finding SETS, not changed file names. The analysis is
call-graph based, so editing file A can make an existing pattern in an untouched
file B newly reachable from a hot path; that is introduced and it blocks.

Analyses are cached by commit sha, and in a chain each commit's parent is the
commit analyzed just before it, so a push of N commits costs about N+1 analyses.
The summary line reports `introduced_findings`, `inherited_findings`, and
`commit_analyses`. If a parent cannot be read or analyzed, the gate fails closed
and reports every finding as introduced.

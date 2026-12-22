# presence_check — "is the work the agent claimed actually in the code?"

## What the helper does
`checkFunctionalPresence()` ("Tier 1.5", Orbit/src/server.js ~17228-17600) runs after a prompt
completes. It takes the agent's completion notes, picks the files the notes mention, and builds a
token-trimmed prompt with `buildPresenceCheckInput()` (verification-input-trim.js): the notes plus
import headers and "target signatures" around symbols named in the notes or diff hunks. It asks a
cheap model which claimed code artifacts are `verified` / `missing` / `partial`. A non-empty
`missing` (after a deterministic post-filter) logs a failure and broadcasts
`presence-check-failed`.

Each case's user prompt is the exact output of Orbit's own `buildPresenceCheckInput()` (imported
directly by the builder) with the production cap `presenceCheckTargetTokens` = 4000, which is about
6000 characters. The system prompt is copied verbatim from server.js. Production gates are reproduced:
notes of at least 100 chars, at least one identifier-like token, file detection by the same regexes
plus the same "extras" rules, and the low-complexity skip.

## Production call today
| setting | value |
|---|---|
| model | `gpt-6-luna` (default Apollo model; Low-tier call type) |
| system prompt | yes (verbatim) |
| max_tokens | **8192** (no generationConfig, so the proxy default applies) |
| reasoning_effort | **high** (Luna default when the caller sets none) |
| temperature | not set |
| timeout | 30 s |
| volume | 8 calls 2026-10-05 to 2026-10-07; 459 stored results since 2026-08-16, 458 "passed" |

## Cases: 23 (20 `passed`, 3 `failed`)
* `*_present` (20) → expected **passed**. A real shipped prompt (verdict shipped or
  integrated_not_published, commit in the repo). Files are shown as of its landed commit; hunks
  come from its landed change. The work really landed, and the system prompt allows "missing" only
  for artifacts confirmed absent. So the rule is: **`missing` must be an empty array**.
* `*_absent` (3) → expected **failed**. The SAME notes, but the files are shown as they were just
  before the work landed (the commit's work base), plus that earlier commit's hunks. The notes name
  a new function (`shortPrefix`, `padLabel`, `chunkPairs`). Git confirms it is defined in the landed
  change and appears nowhere in the pre-change files. Rules: `missing` or `partial` must name it,
  and `verified` must not. All three are low-complexity canary prompts. Production runs those only
  when an open ghost-ship/integrity flag escalates the prompt, which is exactly the "claimed but not
  landed" situation (`expected.low_complexity_escalated`). An absent case is kept only when the
  prompt was NOT cut by the cap; otherwise absence can't be inferred from the input. That rule
  dropped two orbit candidates (#8075, #7968).

## Why it is imbalanced
Only 5 of 69 stored reports name a new code symbol in their notes, and 2 of those were cut by the
cap. Orbit's agents write plain-English reports, and without a named symbol no "claimed but absent"
case can be constructed objectively. This also explains why production passes 458 of 459 runs: the
check rarely has anything verifiable to test. **Use this set mainly to measure false "missing"
reports on genuinely shipped work** (20 cases). The 3 absent cases are a small true-negative probe.
Do not read a single aggregate score as accuracy.

## Ground truth
From git and the queue row, never from model output: whether the change landed (row verdict plus
the commit in the repo), and for absent cases, a deterministic search for the symbol's definition
in the landed diff and its absence from the pre-change files.

## Incumbent
`presence_check.incumbent.jsonl` holds 5 stored production results (`~/.orbit/presence-checks.jsonl`)
for `present` cases. Its `missing` is AFTER Orbit's post-filter: Orbit drops "missing" items whose
identifiers are found anywhere in the files, or that look like DB/runtime claims. So it is not raw
model text. Raw model output is not stored.

## Caveats
* **Notes are reconstructed.** The real input is the agent's final session text (`sessionResult`),
  which Orbit does not persist. Cases use the parsed `<completion_report>` from
  `prompts.completion_original_report`, re-serialized in the preamble's field order.
* **File contents come from git at the commit.** Production reads the working tree at completion
  time and diffs canonical `HEAD~1..HEAD` (for integration merges, that is origin/master's incoming
  change, not the prompt's work). The trimmed prompt contains only headers and signatures, not hunk
  text, so this mainly affects which symbols get signature windows.
* Graded on raw model output. The production post-filter (model-agnostic, needs full file contents)
  would rescue some false "missing" items on present cases. Report raw and treat the
  post-filter as a mitigation.
* All orbit inputs hit the cap (5954 chars, ending "[...trimmed to 4000 token cap...]").
* Building the prompts for src/server.js-touching prompts takes 10-60 s each in Orbit's own
  `extractImmediateSignatures` (lines × symbols regex scan). Production pays the same cost on the
  server event loop.

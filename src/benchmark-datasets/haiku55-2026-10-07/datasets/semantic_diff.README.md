# semantic_diff — "does this landed diff match what the prompt claimed?"

## What the helper does
After a prompt completes, `checkSemanticDiff()` (Orbit/src/server.js ~17676-17990, "Tier 3")
diffs the commit, strips completion-log sections, skips tiny (<20 changed lines) and low-complexity
prompts. It then asks a cheap model whether the diff matches the prompt's description and the
agent's completion notes. It writes `match` to `~/.orbit/semantic-diffs.jsonl` and
`semantic_diff_results`, where "mismatch" broadcasts a `semantic-diff-failed` event.

The user prompt comes from Orbit's own `buildSemanticDiffInput()` (verification-input-trim.js,
imported directly by the builder). That is trimmed mode, the production default, with dependency
headers taken from `git show <commit>:<file>` (256 KB read cap, as in production). The system
prompt is copied verbatim from server.js.

## Production call today
| setting | value |
|---|---|
| model | `gpt-6-luna` (default Apollo model; `semantic_diff` is a Low-tier call type) |
| system prompt | yes (verbatim in each case) |
| max_tokens | **8192** (no generationConfig, so the proxy default applies) |
| reasoning_effort | **high** (default for gpt-6-luna when the caller sets none) |
| temperature | not set / not forwarded |
| input cap | `semanticDiffTargetTokens` = 3000 "tokens" = 4500 characters (1.5 chars/token), applied to the whole prompt |
| volume | 25 calls in api_usage, 2026-10-05 to 2026-10-07 |

## Cases
32 cases from 16 real shipped prompts (paired design):
* `*_own` → expected `consistent`. The prompt's own description and notes plus its own landed
  change. The prompt is shipped, integrated, and the commit is on canonical.
* `*_swapped` → expected `mismatch`. The same description and notes, but the diff is another
  shipped prompt's landed change. 10 pairs use a different project; 6 use the same project with zero
  file overlap. This is a misattributed commit, the failure this check exists to catch.

Grading: `label_match` on `match`, with `full` and `partial` mapped to `consistent`. `unreadable`
counts as wrong on both labels, because every case has readable text hunks.

Selection (from 55 eligible rows: shipped, report stored, not low complexity, at least 20 changed
lines): a case is kept only if at least 500 characters of real diff, including at least one
`diff --git` header and one changed line, survive the production 4500-char cap. **39 of 55 (71%)
eligible prompts failed this**: after the notes and dependency headers, the cap left no diff at all.
Without visible diff a case can't be labeled, so those were dropped.

## Ground truth
By construction from what actually landed. `own` = the prompt's real landed diff (verdict
`shipped`/`integrated_not_published`, commit present in the repo). `swapped` = a different prompt's
real landed diff. Never derived from the stored model output.

## Incumbent
`semantic_diff.incumbent.jsonl` holds 10 stored production results for `own` cases (from
`~/.orbit/semantic-diffs.jsonl`). Production's input differed (see caveats), so agreement is only
indicative. Across all 554 stored production results: 426 `mismatch`, 104 `unreadable`, 21
`match`, 2 `partial`. Since 2026-10-04 it is 14 mismatch / 17 unreadable / 1 match, on prompts that
mostly shipped fine. The production signal is close to noise today.

## Caveats (several are production bugs worth knowing about)
* **Notes are reconstructed.** The real input is the agent's final session text (`sessionResult`),
  which Orbit does not persist. Cases use the parsed `<completion_report>` stored in
  `prompts.completion_original_report`, re-serialized in the preamble's field order. The real text
  is likely as long or longer, so production truncation is at least this bad.
* **The prompt description is empty in 32 of 32 cases, and this is production behavior.**
  server.js `PROMPT_NUM_RE` has a mojibake separator class (`[-â€”:]`) that does not contain a
  real em dash. So titles like "[Orbit] Prompt #8083 — ..." never yield a description.
* **Production diffs the wrong change for merge integrations.** It diffs canonical
  `HEAD~1..HEAD`. For "Merge origin/master into run/qN" commits (36 of 69 pooled rows), that is
  what origin/master brought in, not the prompt's work. Cases use the prompt's own change
  (parent2..merge, or C~1..C for plain commits).
* Production reads dependency headers from the same commit. The swapped cases read headers from
  the donor commit, as production would if HEAD were that commit.
* The cap cuts own diffs mid-file. A strict model could call the first visible slice `partial`
  (accepted) or, rarely, `mismatch` (scored wrong).
* Donor diffs are concentrated, because few prompts leave visible diff under the cap. A handful of
  donors (sivants-api #274, orbit #7954, blc #1359) serve several pairs.
* Every input hits the cap and ends with "[...trimmed to 3000 token cap...]".

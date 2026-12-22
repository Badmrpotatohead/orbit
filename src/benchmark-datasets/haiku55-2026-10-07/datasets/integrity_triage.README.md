# integrity_triage — Orbit integrity-flag explanation

## What the helper does
After Orbit's deterministic integrity scanner raises a flag on a queue row (ghost ship, work not
committed, verdict fields disagree, integrated commit not on origin, ...), a background pass
(`_runIntegrityTriagePass`, server.js ~80636, max 12 flags per sweep) asks a cheap model to turn the
flag into two lines shown on the card:

```
EXPLANATION: <1-2 plain-English sentences>
ACTION: <one concrete action>
```

It never changes a verdict. Prompt builder: `callIntegrityTriage()` in `Orbit/src/server.js`
(~6344-6420); dispatch config in `Orbit/src/integrity-triage-policy.js`.

## Production call today
| setting | value |
|---|---|
| model | `gpt-6-luna` (Low tier; `settings.orbit_ai.low_tier_model`), fallback `gemini-3.1-flash-lite` |
| system prompt | none (single user message) |
| max_tokens sent to the proxy | **1024** = max(`maxOutputTokens` 512, `minReasoningOutputTokens` 1024) — reasoning tokens count against it |
| reasoning_effort | `low` (`INTEGRITY_TRIAGE_REASONING_EFFORT`) |
| temperature | 0.2 is set in generationConfig but is **not forwarded** on the OpenAI/Luna route (`buildOpenAiSivantsProxyPayload` drops it) |
| timeout | 30 s |
| volume | 58 `integrity_triage` calls in api_usage between 2026-10-05 and 2026-10-07 |

Cases use `max_tokens: 1024`, `output: "text"`. For a non-reasoning comparison, 512 is the requested
visible-output budget.

## Cases
38 real flags from `~/.orbit/queue.db` `integrity_flags` (read-only), balanced across every class that
production actually triages (`completion_log_missing_entry` is exempt in production and excluded):

| class | n |
|---|---|
| verdict_invariant_breach | 6 |
| WORK_NOT_COMMITTED | 6 |
| GHOST_SHIP | 6 |
| STALE_PARTIAL | 5 |
| completion_projection_retry_exhausted | 5 |
| MISATTRIBUTED | 4 |
| integrated_commit_not_on_origin | 4 |
| STUCK_PENDING | 2 (all that exist) |

Within a class, flags were picked newest-first with distinct detail/evidence shapes. The prompt is the
exact production template, read verbatim from server.js and filled with the flag exactly as
`_parseFlagRow` delivers it (evidence `JSON.parse`d, then `JSON.stringify(_, null, 2)`). The home-dir
username, e-mails and token-shaped strings are scrubbed (none were present beyond the username).

## Ground truth / grading (`grader: rules`)
This helper explains; there is no single right sentence, and no flag has ever been resolved
(`resolved_at` is NULL for all 1602 rows), so "what happened afterwards" cannot label it. Grading uses
objective checks derived only from the prompt's own rules and the flag's input fields — never from
the stored model output:

* **Format** — exactly `EXPLANATION:` line + `ACTION:` line, no markdown; explanation at most 2
  sentences; action at most 2 sentences; under 900 chars.
* **No verdict judgement** — must not say the prompt should be marked shipped/failed/partial.
* **Grounding (the prompt's "do not invent files, commits, or numbers")** — every commit hash in the
  output must be (a prefix of) a hash in the flag fields; every `#N` must appear in them; every file
  name or path must appear in them. The allowed sets come from the flag's prompt number, detail and
  evidence only, not the static template, so echoing the template's example files
  (`src/server.js + src/terminal-reason.js`) counts as invented when they are not in the evidence.
* **Class-specific action** (from what the deterministic flag means): WORK_NOT_COMMITTED → the action
  says commit; STALE_PARTIAL → names the commit in evidence; integrated_commit_not_on_origin → says
  push; MISATTRIBUTED / STUCK_PENDING → name the prompt number; GHOST_SHIP → mentions
  commit/attribution/tag.

`expected` also carries informational, ungraded context: the row's current status/verdict and whether
it was retried.

## Incumbent
`integrity_triage.incumbent.jsonl` holds the stored `triage_text` / `triage_action`, reassembled into
the two-line format, for all 38 cases. When the stored text had Orbit's own
"(ran on X after the primary model was unavailable)" prefix, the prefix is stripped and X is recorded
as `incumbent_model`.

## Caveats
* **Incumbent text can be stale relative to the evidence.** The scanner's upsert keeps `triage_text`
  but refreshes `evidence` on re-scan. So some incumbents explain an older evidence snapshot. For
  example, 2 WORK_NOT_COMMITTED incumbents name files that are not in today's evidence. Treat
  incumbent agreement as indicative only.
* Older incumbents (June-August) came from whatever Low-tier model was configured then
  (Gemini Flash-Lite, DeepSeek), not Luna. Several are truncated mid-sentence, a Gemini-era failure.
  Only rows triaged after ~2026-10-05 are known to be gpt-6-luna.
* The sentence counter is heuristic. Abbreviations like "e.g." or decimals add a sentence.
* The path rule can false-positive on product names that look like files ("Node.js").

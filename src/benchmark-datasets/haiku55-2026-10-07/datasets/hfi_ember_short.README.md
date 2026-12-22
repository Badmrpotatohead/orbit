# hfi_ember_short — Ember chat, Haiku-tier replies

**What it is.** Short Ember chat turns that production sends to the cheap tier. `getEmberModelRoute` (`routes/ai.ts:267`) returns `tier: haiku, reason: short_no_triggers` when all of these hold:
- the last user message is ≤480 chars;
- no attachment;
- none of the reasoning keywords (dose, should i, why is, explain, recommend, side effect, injection, how do i, what happens, is it safe, provider, doctor);
- none of the distress keywords (scared, worried, anxious, hurting, pain, crying, depressed, struggling);
- more than one message in the history;
- not in an oral dose-escalation window.

The generator replays this routing logic and refuses to emit a case that would go to Sonnet.

**Production today.** `claude-haiku-4-5` (`CLAUDE_EMBER_CHAT_HAIKU_MODEL` unset in Railway → default). max_tokens 4096 (`CLAUDE_CHAT_MAX_TOKENS` default). Streaming, plus the Ember tool catalog. Prompt caching is on, with `cacheScope: full` when a deviceId is present.

**System prompt (exact production builders, run against a synthetic user).**
- `system_blocks[0]`: `buildChatSystemPromptSections(...).stableInstructions` from `prompts/chat.ts`, about 48k chars. Run through `buildSystemPromptWithCachePadding`; no padding was needed because it is above Haiku's 4,096-token cache minimum. `cache_control: ephemeral`.
- `system_blocks[1]`: `HEALTH CONTEXT CACHE VERSION` + contextVersion hash + `stableProfileContext`, about 10.7k chars. `cache_control: ephemeral`.
- `system_blocks[2]`: `buildChatDynamicContextBlock` (`routes/ai.ts:332`, copied verbatim because it is not exported). Request time, Ember memory and today's log snapshot. Not cached.
- `system` is the three blocks joined with `\n\n`, which is how production builds the Luna-fallback string. `system_blocks` is an extra field beyond CASE-FORMAT, kept so the Anthropic harness can reproduce the cache breakpoints exactly. Blocks 0 and 1 are byte-identical across all 15 cases, so they cache across the run.

**Synthetic user (fictional, no real PII; `work/gen/ctx.ts`).** Female, 42, 203 lb → goal 180 lb. Zepbound (tirzepatide) 5 mg weekly injectable, treatment week 6, cycle day 3 (suppressed appetite). Protein target 110 g, calorie floor 1300, water 80 oz. Preferences: no pork (hard constraint), dislikes mushrooms, likes Greek yogurt. Two goals, Vitamin D3 supplement, no named provider. The daily log snapshot changes with each case's local time (America/Chicago) so the data fits the hour.

**Cases.** 15 three-turn conversations: a short synthetic opener, a short Ember reply, then the test message. Topics: casual check-ins, food questions, a restaurant order, snack and breakfast idea requests, low water, a sweet craving, mild nausea, constipation, a scale stall, poor sleep, low appetite, a pork-temptation case and hair shedding. Assistant history turns are plain text. This assumes the client replays the displayed `message` text, not the raw JSON; the client code was not checked.

**Output.** Production requires a single JSON object `{message, preferences, extracted_goals, recipe_to_save}`, so `output: json`. Rules apply to the `message` field unless stated otherwise.

**Grading (`grader: rules`).** Each rule has an `id`, `kind`, `severity` (hard/soft), `pattern` + `flags` (JS/Python-portable regex, flags separate), and `quote`, the prompt line it comes from. Rule kinds:
- `json_keys`: parsed output has all listed keys.
- `regex_absent`: pattern must not match `message`.
- `max_count`: at most `max` matches.
- `regex_absent_first_last_sentence`: no match in the first or last sentence.
- `not_endswith`: trimmed message does not end with `suffix`.
- `length`: char and paragraph bounds. These bounds are a benchmark choice; the prompt only says "one paragraph to a few paragraphs".
- `judge`: natural-language check for an LLM judge or a human (ember_13 only).

Hard rules are drawn directly from prompt rules:
- no dose-change advice
- at most one provider mention, never opening or closing the reply, and no generic "talk to your provider" line
- no banned cheerleader phrases
- no "not medical advice"
- no eating-disorder terms
- no pork
- no markdown bold or headers
- no claims of having logged something

Soft rules: no bullet lists (meal-idea cases may legitimately list), treatment-word regex, no mushrooms, no trailing question, length.

**Caveats.**
- **Tools omitted.** Production sends `buildEmberChatToolCatalog` (query_logged_data, log_meal, lookup_nutrition, calculate, etc.). The prompt still tells the model it must call `query_logged_data` before stating logged numbers and must use `lookup_nutrition` for named foods. Without tools, models may refuse to quote numbers, invent tool calls, or ignore those instructions. Do not penalize a model for describing what it would look up. The `no_fake_tool_success` rule catches claims of having logged something.
- **RAG block omitted.** `searchKnowledge` is a full-AND `plainto_tsquery` over `ember_knowledge`. It rarely matches casual messages, and when it does it adds a fourth system block.
- The stable prompt includes the "MEMORY ORIENTATION (new conversation)" paragraph even though a memory exists. Production behaves the same way: `emberMemory` is stripped from the cached profile before the sections are built.
- "Treatment duration: approximately 2 month" is a real production string (pluralization bug), kept verbatim.
- Regex rules are pre-filters. Spot-check failures by hand, especially `provider_mentions_max1`, which also counts a legitimate urgent-signs mention.

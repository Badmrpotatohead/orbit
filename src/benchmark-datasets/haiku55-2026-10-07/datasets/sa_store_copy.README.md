# sa_store_copy — StudioAnchor Store onboarding copy

**What it is.** During Store onboarding the owner enters a business name, a business type (dropdown, 9 values), a "What do you sell?" description and picks one of three templates. `POST /api/onboarding/generate-copy` asks an LLM for an accent colour plus hero headline, hero subheadline and about copy, then validates the result with a zod `ResultSchema`.

**Production call today** (`C:\Sivants Projects\StudioAnchor\Store\src\app\api\onboarding\generate-copy\route.ts`)
- Model `gpt-5.6-luna`, OpenAI Responses API (`https://api.openai.com/v1/responses`).
- `instructions` = SYSTEM_PROMPT (L21-22), `input` = user prompt (L142-149), `max_output_tokens: 1000`.
- Forced strict function tool: `tools:[generate_store_copy]`, `tool_choice:{type:'function',name:'generate_store_copy'}`, `parallel_tool_calls:false`, `strict:true`, `additionalProperties:false` (L35-66, L86-94).
- No temperature / reasoning settings are sent (provider defaults). 15 s abort timeout per attempt, 2 attempts on transient status/throw (L26-27, L72-111). No streaming.
- Output is `JSON.parse(function_call.arguments)` then `ResultSchema.safeParse` (L14-19): `accentColor` regex `^#[0-9a-fA-F]{6}$`, other three `min(1)`.

**Cases: 12** in `sa_store_copy.jsonl`. Synthetic, invented studios (no real businesses or users). Spread: hip hop, classical ballet, Latin social dance, tap, competition team (large, multi-location), adult beginner (businessType=Fitness), Kathak/Bharatanatyam; templates minimal x4 / warm x4 / bold x4. Edge cases: 2-word description with 1-word name (`edge_very_short`), 1,847-character description (`edge_very_long`), French, Spanish and Japanese names + descriptions, and `tap_banned_words_in_input` whose description itself contains "passion", "empowered" and "journey" (tests that the model does not echo banned words back).

**System prompt and user message are verbatim** from the route (the builder was reproduced line for line: Business name / Business type / Description / template sentence / blank line / "Generate the storefront copy and accent color using the generate_store_copy tool.").

**Ground truth / grading.** There is no single right answer, so `grader: schema_only`; `json_schema` is the tool's `parameters` object (without regex, which providers' structured-output modes may reject) and every hard rule is a harness `grader_args.rules` entry, each with a `source` quoting where it comes from:
- `accentColor` is `^#[0-9a-fA-F]{6}$` (route L15; tool description L44-45)
- three text fields non-empty (L16-18)
- headline: max 8 words, no punctuation at the end (tool description L49-50)
- subheadline: one sentence, max 15 words (L54)
- aboutCopy: 2-3 sentences, first person (L58)
- banned words `journey|passion|empower|elevate|unleash` (system prompt L22), checked on the whole output as a stem match so inflections also fail
- `no_vendor_names` (OpenAI/GPT/Claude/Anthropic): NOT in the route, taken from the Store CLAUDE.md "AI Assistant Branding" rule; a sanity guard only. Drop it if you want strictly route-enforced rules.

**Caveats**
- Only `accentColor` format and non-empty are enforced by production code. Every other rule is an instruction to the model that production never checks, so a model can fail rules and still "work" in prod. Expect some real-world Luna failures too; compare rule-fail rate between models, not against zero.
- Sentence-count and one-sentence rules are regex heuristics (abbreviations like "St." can false-positive); word counts split on whitespace so they are meaningless for the Japanese case (it passes trivially); the first-person check is a pronoun list per language and is marked `human` (skipped) for Japanese. French "passion" is a real French word and will count as a banned-word fail.
- The prompt does not say what language to answer in. Non-English cases are therefore as much a behavior probe as a quality test; no rule asserts the output language.
- Tone, colour fit ("fits the business type and chosen template") and whether copy is "warm, direct, human" are NOT machine-graded. Spot-check by eye.
- The harness asks both providers for structured JSON instead of a forced function call, and the user message still ends with "...using the generate_store_copy tool". That is faithful to production text but the tool does not exist in the benchmark call. Production's strict function-calling guarantee of key presence is approximated by structured output.
- Latency matters here: prod aborts at 15 s per attempt, so check p90 ms against 15,000.

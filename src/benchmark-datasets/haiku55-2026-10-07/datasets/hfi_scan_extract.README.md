# hfi_scan_extract — step 2 of the two-step meal scan (text-only JSON extraction)

**What it is.** The main production scan path, step 2. Step 1's prose description of the photo is turned into the itemized nutrition JSON, with no image (`routes/ai.ts:1216-1229`, `prompts/photoAnalysis.ts:118 buildJsonExtractionPrompt`).

**Production today.** Model `claude-sonnet-4-6` (`CLAUDE_SCAN_EXTRACT_MODEL` unset in Railway → default), max_tokens 1024 (`CLAUDE_PHOTO_MAX_TOKENS` default). **The step-1 description goes in the SYSTEM prompt**, under `## Meal description`. The user turn is the fixed string `Convert the description above to JSON.`. The cases copy that layout exactly. The task brief asked for the placeholder in the user text; it went in the system prompt instead because that is where production puts the description.

**Placeholder.** Each case's `system` contains `{{STEP1:<dish_id>}}`. The harness must:
1. Run the matching case in `datasets/hfi_scan_step1.jsonl` (same `id`) on `gemini-3-flash-preview`. That file has the production step-1 system prompt, the image and the user text, with max_tokens 2048.
2. Replace `{{STEP1:<dish_id>}}` in `system` with the raw step-1 text. Production passes the description through unchanged; markdown is stripped only for the separate Ember intro.
3. Run each candidate model on the filled case.

`grader_args.placeholder` and `placeholder_location: "system"` say this in machine-readable form. Use the same step-1 text for every candidate so only step 2 varies.

**Cases.** The same 13 Nutrition5k dishes as `hfi_scan_photo`.

**Ground truth.** Nutrition5k lab totals (see `hfi_scan_photo.README.md`).

**Grading.** `grader: nutrition` on `total_calories`, `total_protein_g`, `total_fat_g` and `total_carbs_g`. Step-1 description errors carry into step 2. To isolate the extraction model, also compare candidates against each other on the same step-1 text.

**Caveats.**
- The "Personal Correction History" block is omitted. In production it is injected only when the user's `meal_scan_memory` rows keyword-match the description.
- No scanContext (user-typed portions), and single-photo mode only.
- `hfi_scan_step1.jsonl` uses grader `human`. It is only an input generator and is not scored.

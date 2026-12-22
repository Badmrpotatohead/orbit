# hfi_scan_step1 — step 1 of the two-step meal scan (vision description)

**What it is.** The production step-1 vision call: photo in, clinical prose description out (`routes/ai.ts:1122-1157`, `prompts/photoAnalysis.ts:58 buildVisionDescriptionPrompt(undefined)`). It exists to produce the inputs for `hfi_scan_extract`. It is not a scored task.

**Production today.** `callGeminiFlashFirst` with systemInstruction = step-1 prompt and maxOutputTokens 2048 (`CLAUDE_PHOTO_DESCRIPTION_MAX_TOKENS` default), model `gemini-3-flash-preview`. The user turn is `[image, "What's your calorie and protein estimation for this meal?"]`. The Claude fallback (`claude-sonnet-4-6`) is sent the same messages but **without** the system prompt (`routes/ai.ts:1146-1150`). These cases always include the system prompt, matching the Gemini primary path.

**Cases.** 13, one per dish. The `id`s match `hfi_scan_extract`.

**Ground truth / grading.** `grader: human`. `expected` holds the lab totals for reference only.

**How to use.** Run every case on `gemini-3-flash-preview` once, cache the text, and substitute it into `{{STEP1:<id>}}` in `hfi_scan_extract`.

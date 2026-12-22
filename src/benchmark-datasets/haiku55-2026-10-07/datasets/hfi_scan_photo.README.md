# hfi_scan_photo — meal photo to nutrition totals (single call)

**What it is.** HereForIt's "Snap Meal" scan: one plated-meal photo in, itemized nutrition JSON out. This task uses the production single-call prompt (`buildPhotoAnalysisSystemPrompt`, `backend/src/prompts/photoAnalysis.ts:18`). It is the scan fallback path in `routes/ai.ts:1314-1330`, used when the two-step flow fails. It is the only production scan prompt that returns final totals from a single call.

**Production today.**
- Primary scan path is two steps. Step 1 is a prose description from `gemini-3-flash-preview` (`GEMINI_PHOTO_VISION_MODEL` unset in Railway → default), maxOutputTokens 2048. Step 2 is JSON extraction by `claude-sonnet-4-6` (`CLAUDE_SCAN_EXTRACT_MODEL` unset → default), max_tokens 1024. See `hfi_scan_step1` and `hfi_scan_extract`.
- Single-call fallback (this task) runs `callGeminiFlashFirst` with the system prompt above, `responseMimeType: application/json` and maxOutputTokens 1024 (`CLAUDE_PHOTO_MAX_TOKENS` unset → 1024). On Gemini failure it falls back to `claude-sonnet-4-6` (`CLAUDE_SCAN_MODEL` default).
- User turn is `[image, "What's your calorie and protein estimation for this meal?"]` (`routes/ai.ts:1105`). No scanContext, no second photo.

**Cases.** 13 Nutrition5k cafe1 dishes, 162–849 kcal (lab values):
- Single foods: almonds, hash browns, scrambled eggs.
- Simple plates: eggs + berries + sausage, eggs + potatoes, waffle + egg whites + watermelon, pizza + spinach salad.
- Complex multi-item plates: chicken/caesar/green beans, salmon/cheese/rice, steak salad, salmon/broccoli/lentils, tofu/millet plate, pasta/cauliflower/fruit.

Images are `assets/hfi/<dish_id>.png`, the RealSense overhead RGB (640×480, no resize needed).

**Ground truth.** `expected` = Nutrition5k lab totals from `metadata/dish_metadata_cafe1.csv`: total_calories, total_protein, total_fat, total_carb and total_mass. These are ingredient-weighed totals, not model output.

**Grading.** `grader: nutrition`. `grader_args.paths` maps expected fields to the model JSON: `total_calories`, `total_protein_g`, `total_fat_g`, `total_carbs_g`. `mass_g` has no path because the production schema has no mass field. Mass is there for reference, or for a portion-sanity check if the harness wants one. Suggested metrics: absolute and percent error per field, plus MAE across cases. `json_schema` checks the required production keys.

**Caveats.**
- The production client sends phone JPEGs. These are PNGs from a fixed overhead rig with a white plate on a glass/metal scale, so they are less varied than real user photos.
- Nutrition5k has known label noise on some dishes, e.g. large condiment masses. The 13 dishes were checked visually but not audited ingredient by ingredient. Each case's `source` lists the main lab ingredients.
- In production this prompt is the fallback, not the main path. Use `hfi_scan_extract` to benchmark the main path.
- Personal correction memory (`meal_scan_memory`) and the user context are not used by this prompt (`_ctx` is ignored in the builder).

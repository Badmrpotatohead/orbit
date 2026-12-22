# hfi_small_tasks — production GPT-4o-mini jobs with objective answers

Three sub-tasks share one file. `grader_args.subtask` tells them apart. All three run through `callGPT4oMini` (`services/openai.ts:29`): model `gpt-4o-mini` hard-coded, one system and one user message, `max_completion_tokens` as listed below. Production call volume over the last 30 days is in `reports/hfi-cost-baseline.md`.

| subtask | route | max tokens | cases | 30-day prod calls |
|---|---|---|---|---|
| identify_medication | `routes/ai.ts:4570-4620` POST /ai/identify-medication | 128 | 10 | 12 |
| map_import_columns | `routes/ai.ts:4126-4165` POST /map-import-columns | 300 | 6 | 0 |
| estimate_recipe_macros | `routes/ai.ts:979-1023` POST /ai/estimate-recipe-macros | 256 | 6 | 0 |

Prompts are lifted programmatically from `routes/ai.ts`; the generator asserts the strings still match the source. The two user-prompt templates are filled the way the route does it: `sampleText` construction for import mapping and `ingredientText` for recipes.

## identify_medication (10)
Inputs are typed medication names: GLP-1 brand and generic names (Mounjaro, Zepbound, semaglutide, Rybelsus, Saxenda, retatrutide), three misspellings (ozmpic, trizepatide, metforman) and one piece of gibberish.

Ground truth comes from FDA labeling plus the prompt's own drug-class taxonomy (e.g. tirzepatide = "GLP-1/GIP dual receptor agonist"). Each case lists `grader_args.fields`, checked against the parsed JSON:
- `equals`: exact string.
- `one_of_ci`: case-insensitive membership; brand or generic both accepted.
- `contains_all_ci` / `contains_none_ci`: substring checks on drugClass.
- `is_null` / `not_null`.

## map_import_columns (6)
Synthetic exports laid out like MyFitnessPal (Nutrition Summary), Cronometer (servings), Lose It!, a MacroFactor-style food log, a hand-made sheet with informal headers, and a German-language export. Ground truth is fixed by how each sample was built. Traps: Cronometer's `Net Carbs (g)` next to `Carbs (g)`, MFP having no food-name column, the informal sheet having no fiber column, and German headers.

Field ops:
- `one_of_or_null_string`: the column name must be in the list. A `null` entry means JSON null or the string "null" is correct, because the prompt's template says `column_name_or_null`.
- `one_of_normalized`: for `date_format`; uppercase and strip quotes and spaces before comparing.
- `contains_any_ci` / `is_null_or_null_string`: for `detected_app`.

App attribution is not graded for the MacroFactor-style and German cases. Real exports from those apps were not checked against these headers, so a "correct" app name can't be claimed.

## estimate_recipe_macros (6)
Gram-specified recipes (chicken-rice bowl, PB-banana oats, spinach-cheddar scramble, beef and black-bean chili, salmon + sweet potato, tuna sandwich).

`expected` is per-serving calories, protein, fat and carbs, computed as the sum over ingredients of USDA SR Legacy per-100 g values × grams ÷ servings, on a raw-weight basis. `grader_args.usda_basis` lists the foods used. The values were entered from the USDA tables from memory, not downloaded. They match the commonly published SR Legacy figures, but spot-check against FoodData Central before treating the numbers as authoritative.

Tolerance:
- calories: ±12%
- protein, fat and carbs: ±max(20%, 4 g)
- A case passes when all four fields pass.

## Caveats
- map-import-columns and estimate-recipe-macros had zero production calls in the 30-day window. They are cheap and rare, and matter for correctness more than cost.
- The production max-token caps (128 / 256 / 300) are kept. A reasoning model such as GPT Luna may spend hidden reasoning tokens and truncate under these caps. Record that as a real production failure mode rather than raising the cap; `/llm-validate` already sets a 500-token floor for Luna for this reason (`routes/ai.ts:4194`).

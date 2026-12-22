---
name: orbit-benchmark
description: Plan and run a cross-model coding benchmark in Orbit (Benchmark Mode, agentic subscription-CLI runs), from the questions to ask the user through tasks, checks, runs, grading, token cost and the results page. Use whenever the user wants to compare models, decide which model to route a kind of prompt to, rerun a benchmark, or add benchmark tasks.
---

# Orbit benchmark

Orbit can run one coding task on many models in parallel. Each run gets its own worktree, a hidden check runs at the end, and an Opus judge can grade the code. Running a benchmark costs real subscription quota and several hours, so settle the questions below with the user before spending anything.

## 1. Ask these first

Ask with your harness's question tool if it has one, otherwise in plain words, and record the answers in the task folder.

1. **Which decision should the results settle?** For example: which model for which prompt type, best value per subscription, or whether a cheap model is good enough. The answer decides the tasks, the metrics and the page. A pass/fail table alone was judged "largely useless" (2026-12-04): give a routing guide that weighs quality, speed and priced tokens per prompt type.
2. **Which prompt types matter, and in which projects?** Use real current code, not toy repos.
3. **Fresh tasks or replays?** Default to fresh tasks with checks written beforehand. Use a replay of a past prompt only when that fix is known to be good and its test accepts any working solution, not just names the prompt never mentioned.
4. **Which models, at what effort, and how many runs?** Then estimate quota per provider (runs × typical tokens) and check `orbit_usage_quota` before starting. The Gemini/agy weekly pool went from 43% to 82% in one day of benchmarking.
5. **What counts as quality for each type?** List the rubric dimensions, with an objective check wherever one is possible.
6. **Who judges?** At least two judges from different vendors, judging blind (for example Opus plus Astra). State the risk that a judge favours its own vendor. Do not use Fable as a judge, because of its price.
7. **How is cost compared?** Per-model token prices, with cached reads priced separately. Subscription runs are shown at what the same tokens would cost on the API.
8. **Which side effects are forbidden?** Usually deploys, real credentials, production databases and network calls to real services.
9. **What is the output?** Normally a routing guide page (see section 6).

## 2. Build each task as an Orbit replay

A task is an entry in `~/.orbit/benchmark-replays/coding/tasks.json` with these fields:
- `id`, `project`, `repo_path`;
- `base_commit`, the start the model sees;
- `fix_commit`, which holds the reference solution plus the hidden test files;
- `prompt_text`;
- `tests_added_by_fix` / `hidden_tests`;
- `verify_command`, `verify_cwd`, `verify_env`;
- `notes`.

Orbit copies the hidden tests from `fix_commit` into the run's worktree only after the model finishes, then runs `verify_command`. See `src/benchmark-replay.js` for the rules. The worked example is `C:\Sivants Projects\benchmark-v2\` (BUILD-BRIEF.md, task-draft.md, tasks\*.json).

**Rules that make a task fair:**
- The check must fail on the base commit and pass on the reference solution. Prove both. Then run Orbit's replay self-check (`orbit_benchmark_replay_check`) before using the task.
- The check tests the behaviour the prompt asks for, never names or file layouts the prompt doesn't state. When a check needs an entry point, pin it in the prompt in one sentence.
- Debugging tasks: plant one realistic bug, give only a user-style symptom, and add a regression test that a timing hack or symptom patch can't pass.
- Test-writing tasks: score with planted breaks (mutants) run against the model's tests, and print `BENCH_SCORE {...}`.
- UI tasks: render the built app headless with Edge (puppeteer-core is in HereForIt/backend/node_modules), save screenshots for the judges, and fail on console errors.
- Keep `bench-*` branches local. Never push them.

## 3. Run it

- Create jobs with `POST http://127.0.0.1:4853/api/benchmark/jobs`:
  - body fields: project, prompt, replay_id, mode `agentic`, type `code`, runsPerModel, maxParallel, reviewMode `manual`, idempotencyKey;
  - `rows`: [{label, agent, model, effort, tier}].
  The MCP `orbit_benchmark_create` schema can be stale; the REST route is the reliable one.
- Agent and model ids:
  - agy: gemini-4-neon, gemini-4-carbon;
  - codex: gpt-6.2-sol, gpt-6.2-astra;
  - claude: claude-sonnet-5-5, claude-opus-5-5, claude-fable-5-2;
  - grok: grok-4.7;
  - opencode: opencode-go/deepseek-v4.1-flash.
- Use batches of 3–4 rows per job. A 9-row job froze Orbit on 2026-12-03, and preflight now runs 3 rows at a time.
- **Setup check failures:**
  - Claude's "trust this folder" race still occurs on Claude rows. If a job stops at the setup check, start it again with a new idempotency key, or pass `runPassingRows: true`.
  - A row at its usage limit ends as `quota_exhausted` with the reset time. Rerun it after the reset.
- Never restart Orbit yourself. Ask the user.

## 4. Grade

- **Code:** each run's diff is kept in `benchmark_run_diffs` (since #8677). Read it with `orbit_query_queue_db_readonly`.
- **Opus judge:** run `orbit_benchmark_review` with jobId, provider `claude` and model `claude-opus-5-5`. The scorecards land in `benchmark_reviews`. The response is often too large to return, so read the table.
- **Second judge:** run Astra blind, with model names removed, and compare the two. To rank across models, give each judge all runs of one task together, not one at a time.

## 5. Cost and speed

- `det.timeS` gives minutes per run.
- `det.tokIn`, `det.tokOut` and `det.imputedUSD` come from `api_usage` rows tagged `benchmark_run_id` (since #8678):
  - Claude and Codex: attributed.
  - Grok and OpenCode: attributed only after #8686. Until then, join them by session id or by the worktree name in their logs (`~/.grok/sessions/<encoded D:\ path>`, the `directory` column of opencode.db).
  - agy (Gemini): not attributed; read `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl`.
- Price every model at its own per-token rates (`src/data/model-prices.json`), with cached input priced separately. A million DeepSeek tokens cost very differently from a million Fable tokens, so never compare raw token counts.

## 6. The results page

Publish an artifact for each benchmark. Lead with a routing guide: for each prompt type, the best model, the best value, and what you give up with each. Show quality (check result + judge scores + where the judges disagree), median minutes and priced cost per run. Link to each run's diff summary. State what wasn't measured.

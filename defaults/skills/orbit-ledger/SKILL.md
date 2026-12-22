---
name: orbit-ledger
description: Read Orbit Ledger to explain app revenue, MRR, spend, profitability, and month-over-month changes with evidence.
---

# Orbit Ledger

Establish the portfolio or app and the reporting months. For “this month,” identify whether the period is still open and compare the same elapsed period where the available data supports it. A project-scoped agent must explicitly name its own project.

## Read the statements

- Use `orbit_ledger_summary` with `month` for monthly portfolio totals or add `project` for one app. Fetch the comparison month as well.
- Use `orbit_ledger_project` with `project` and `range` containing the first and last months (inclusive, YYYY-MM) for one app's statements and allocation evidence.
- Use `orbit_ledger_lines` to explain major changes, trace shared charges, or recover fidelity details. Filter by `month`, `project`, and `currency` as applicable. Select one `basis` (billed or effective) and the relevant `projection` (actual, expense, income, or non_actual). Pass the returned cursor as `after` to continue.

## Report the numbers

- Keep actual revenue, actual spend, and actual net together within each currency. Show non-actual usage and estimated values separately. Never add non-actual values to actual spend or combine currencies. Use matching basis and scope in both months and keep MRR separate from realized revenue. If MRR is unavailable, report that gap without deriving it from collections.
- Give every monetary figure, including totals and month-over-month changes, its currency and evidence fidelity. Use the underlying amount and allocation fidelity marks, with all contributing marks for a mixed total or calculation. Drill into lines when a rollup omits the marks. If evidence is still missing, state the gap without quoting an unmarked amount. Missing billing coverage leaves the result unknown.
- When a cost is shared, say how it was split using the allocation evidence, such as vendor attribution, an even split, a named metric, or an overhead rule. Call out unallocated costs that affect the interpretation.

Lead with the answer to the user's question, then show comparable current and prior amounts by currency and the lines that explain the change.

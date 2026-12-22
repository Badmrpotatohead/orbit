# Apollo stash investigation

Answers how to inspect a stale stash and recommend a safe apply or drop action.

## Investigation and approval

1. Inventory: call orbit_stash_resolve with action="show". Process multiple stashes sequentially. If the stash list is empty or the tool errors, report that state immediately.
2. Tree check: verify whether each change is already in the current tree before recommending an action. Use orbit_read_file or a read-only git check through orbit_exec_shell. Allowlisted reads include git ls-files, git ls-files -u, -m, -s, and -o. State any environment or permissions limit explicitly.
3. Context: for changes not already in the tree, read about 20 lines around the affected code. Include read failures in the recommendation.
4. Recommendation: give a definitive Apply Stash or Drop recommendation with reasoning. Investigate before asking for stash indices or action types.
5. Confirmation: clearly state the proposed action and request one confirmation.
6. Execute: after confirmation, call orbit_stash_resolve with action="pop" to apply or action="drop" to drop. Respect confirmation_required and wait for the approval result. If the confirmation card fails to render, report the UI failure and provide the exact fallback from its command field. Never claim a staged action ran.

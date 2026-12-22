# Working-copy space reporting and reclamation

The project Settings General tab now offers **Orbit's working copies**. It lists
managed Git registrations and pool records, including retained in-project copies.
The review names each selected copy and all exclusions. Failed removals remain in
the list with their reason; package reinstall cost is explained before removal.

Logical bytes and private disk allocation are separate measurements. The existing
scan executor hosts the filesystem walk. Windows reads file allocation and link
counts from native handles, including compressed/sparse allocation metadata;
other platforms use allocated blocks. Shared hardlinked files and link
destinations contribute no reclaimable bytes. Unavailable measurements stay
unavailable. Only allocation for selected, eligible copies is labeled as space
the user can free. Directory metadata and shared allocation are excluded.

Only registered, idle pool copies can be selected here. Original run/session
cleanup remains responsible for run recovery, resumable sessions and integration
copies; those copies are shown with a reason and kept. Existing session cleanup
and re-admission semantics are unchanged.

## Automatic idle cleanup — #8321

The existing startup/hourly `worktree-reap-sweep` now also invokes the same pool
reclamation authority. This replaces the manual-only entry point for idle pool
cleanup, not the removal or admission mechanism. There is no new timer, storage
threshold, retention window, scheduler task, or slot state. The existing general
worktree reaper still owns run/session cleanup and its retention policy.

The measured gap was 60 idle pool copies removed in the operator's disk cleanup,
while the older automatic reaper explicitly excluded pool copies. #8279
(`4bdd3e4c9`, followed by `6e7dac3fb`) provided guarded manual reclamation but did
not attach it to maintenance. This is an extension of that implementation, not a
new deletion path. The existing cadence is unchanged; no new timing number is
introduced by this change.

Automatic selection uses `inspectWorkingCopies`, skips allocation measurement,
and passes only eligible pool paths to `reclaimWorkingCopies`. That function
re-inspects the paths, reserves the existing repair generation/token against
admission, and checks again under the reservation. Active owners, repairs,
resumable runs, pending lifecycle or launch claims, dirty source, unmerged
commits, saved ignored files, rooted processes, uncertain probes, linked roots,
and nested registrations remain refusals. Automatic cleanup does not archive
saved output, end a session, clear a recovery claim, or delete a branch. A copy
that becomes active after selection is kept. `reclaimed` copies remain absent
until a concrete run needs capacity, as before.

Explicit operator selections do not trigger this automatic phase, and dry runs
remove nothing. Pool-phase failures are logged without failing the existing
run/session cleanup. Each completed project phase records:
`[worktree-reaper] <slug>: <label> pool_removed=<count> pool_kept=<count>`.

Verification uses real temporary Git worktrees and the existing admission hook:
mixed idle/owned/dirty/saved copies, unmerged commits, repair/resume/launch
claims, live processes, dry runs, repeated passes, and acquisition during
selection. The original removal safety and on-demand provisioning tests remain
in the same focused suite.

This pipeline change is landed, unobserved until a separate operator or later
session observes the line above after the normal deployment, verifies removed
slots are `reclaimed` with no owner or repair token, confirms their directories
stay absent without demand, and confirms active/protected copies survive. Do
not restart Orbit from an agent to force this observation. No live batch was
released by this implementation. #8321 and the earlier disk cleanup in this
session lineage are the first suspects in any subsequent cleanup regression.

Reclamation reserves the existing pool repair generation/token inside the same
SQLite mutation authority used by admission. It then rechecks Git registration,
ownership/lifecycle recovery, material paths, ignored artifacts, integration and
rooted processes under that reservation. Deletion uses `removeOwnedWorktree` with
private install dependencies; no alternate recursive delete was introduced. The
authority checks the managed parent and refuses to stage contents through a
substituted root or parent link. Failed
removals retain the existing row and a readable error.

Successful removal uses `reclaimed` in the existing slot state column. This
replaces the old interpretation of an intentionally deleted cache as an
unavailable slot requiring repair. Idle provisioning and ownership reconciliation
leave it absent; a concrete queued run can provision that capacity again. No
new timer, retention policy, lock table or background worker pool is added.

## Verification and limits

Focused tests cover both admission race directions, preservation of dirty and
unintegrated work, ignored artifacts, active repairs, resumable lifecycles,
eligibility changes after selection, external junction sentinels, root-link
substitution, a real Windows file lock, shared hardlinks, legacy locations and
reprovisioning only on demand. Static UI tests exercise selection, cancellation,
confirmation, exclusions and locked-result feedback. They check the dashboard's
classic script syntax and the shared parchment variables for light/dark themes.

UI reference: `context/design-references/design_handoff_project_settings/README.md`,
`project-settings-views.jsx`, and `tokens.js`. Existing `_psmSectionHeader`,
`psm-toggle-row`, `psm-toggle-copy`, `psm-field-label`, `psm-field-hint` and
`psm-pill-btn` primitives provide the styling. The project setting
`skipLiveVisualVerification` is active; no browser or screenshot was used.

## Separate operator observation

This change is landed, unobserved until a separate operator or later session
records these checks after the normal deployment. Do not restart Orbit merely
to perform this handoff.

1. Open a project's Settings in both themes. Confirm active copies remain kept,
   older locations are listed, the review names selected/excluded copies, and
   logical size differs from private allocation when packages are hardlinked.
2. Compare `GET /api/working-copies/:slug` with filesystem allocation evidence
   for the same copies. Check hardlink counts and confirm shared package bytes
   are absent from the free-space figure. Record the before/after free-volume
   change separately; filesystem metadata and concurrent writes can affect it.
3. Remove a clean idle copy while another run is active. Observe the existing
   `[worktree-removal] removed:` line naming that exact path and the
   `install-mode-run-local-dependencies` reason. Confirm the selected slot is
   `reclaimed` with no owner or repair token, the directory is absent, and the
   active slot retains its owner token and project files.
4. Let ordinary idle reconciliation run. Confirm the reclaimed directory stays
   absent and no ownerless/full-pool alarm appears for that slot. Submit a real
   run and confirm it provisions only the capacity it needs.
5. Lock a file and retry removal. Confirm the copy and its reason remain visible,
   then release the lock and retry. Check ignored saved work and unintegrated
   commits are kept, and external junction sentinels remain unchanged.
6. The operator owns batch release and the monitor summary. Record settlement
   and clean-rate measurements for the observed runs, distinguishing live
   observations from tests. No live batch or production measurement was performed
   by this implementation session. This session's #8279 code is the first
   suspect if a subsequent space/admission regression appears.

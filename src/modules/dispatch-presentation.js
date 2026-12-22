// Browser/VM shared presentation only. Never put server diagnostics into this table.
// Keep the inventory test tied to the producing routes, not a second hand-kept list.
(function () {
  const messages = Object.create(null);
  function define(codes, sentence, action = null) {
    for (const code of codes.split(' ')) messages[code] = Object.freeze({ sentence, action });
  }
  define('release_checkout_dirty', '{computer} has unsaved edits in the release version files. Save or set them aside on that computer, then check again.');
  define('release_checkout_edits', '{computer} has unsaved edits in {files}. They do not change what gets built.');
  define('source_not_current sync_failed release_tag_fetch_failed', '{computer} needs the latest code. Sync code, then check again.', 'sync');
  define('release_source_ahead', '{computer} has code changes that have not been shared. Share or set them aside on that computer, then check again.');
  define('release_branch_mismatch', '{computer} has a different code branch open. Open the release branch on that computer, then check again.');
  define('release_tests_failed', 'Release tests failed on {computer}. The build will run them again; you can also run them now.', 'tests');
  define('release_tests_stale', '{computer} has not tested the latest code. The build will run the tests; you can also run them now.', 'tests');
  define('version_rebuild', 'This version is tagged but not published yet, so {computer} rebuilds it from the same code.');
  define('invalid_version version_record_failed version_already_published release_already_published release_version_reserved release_tag_collision', '{computer} cannot use this version. Choose a new version, then check again.', 'version');
  define('readiness_failed remote_readiness_failed missing_node node_offline roster_unavailable sync_unknown relay_send_failed node_timeout remote_timeout remote_unavailable dispatch_node_degraded', '{computer} could not be checked. Make sure Orbit is open and connected on that computer, then check again.');
  define('release_config_invalid required_command_missing command_validation_failed command_approval_required command_platform_incompatible isolated_version_workspace_required', '{computer} cannot use these release settings. Review release settings, then check again.', 'settings');
  define('project_sync_in_progress', '{computer} is updating the code. Wait for it to finish, then check again.');
  define('release_version_reclaimed', '{computer} freed an unused version. Check again before building.');
  define('release_version_cleanup_failed', '{computer} kept temporary build files. Free disk space after the release finishes.', 'reclaim');
  define('default_branch_moved pending_ref_moved source_commit_unavailable source_identity_mismatch', '{computer} no longer has the code used for this release. Sync code and build a new version.', 'sync');
  define('release_push_rejected release_push_failed release_version_publication_failed publication_verification_failed', '{computer} could not share the release code. Check its connection and sync code before trying again.', 'sync');
  define('project_unavailable provenance_stage_failed release_group_stage_failed release_group_preflight_failed release_group_unavailable atomic_acceptance_failed build_start_failed member_start_failed intent_claimed release_tag_required release_version_failed remote_start_failed local_build_start_failed build_preflight_failed', '{computer} could not start this release. Open the full build log, fix the reported problem on that computer, then check again.', 'log');
  define('build-not-found build_not_found build-terminal no-live-process already-cancelled cancelled', 'The build on {computer} has stopped. Check again before starting another release.');
  define('cancel-failed remote-cancel-failed termination-unconfirmed process-identity-mismatch cancellation-unconfirmed', '{computer} has not confirmed that the build stopped. Check the build on that computer before trying again.', 'log');
  define('orbit_self_build_output_locked', '{computer} is still using files from a previous build. Close that build on that computer, then check again.');
  define('failed error nonzero_exit failed_to_spawn spawn_error failed-to-spawn unknown', 'The build stopped on {computer}. Open the full build log, fix the reported problem on that computer, then check again.', 'log');
  define('timeout timed_out timed-out', 'The build on {computer} took too long and stopped. Open the full build log on this screen before trying again.', 'log');
  define('failed-verify verification_failed', 'The build files on {computer} did not pass their checks. Open the full build log, then build again.', 'log');
  define('test_failure', 'The build on {computer} stopped because a test failed. Open the full build log, fix the test, then build again.', 'log');
  define('dependency_failure', '{computer} could not prepare the software needed for this build. Open the full build log, fix the installation, then build again.', 'log');
  define('awaiting-notes upload-refused upload-failed awaiting_notes', '{computer} built the app but could not upload it. Review the release notes and the full build log, then try the upload again.', 'log');
  define('check_version-record', '{computer} has no saved release version for this build. Build a new version.');
  define('check_verification', 'The build files on {computer} have not passed their checks. Build again before publishing.');
  define('check_release', '{computer} cannot create this release. Review release settings and existing releases before trying again.', 'settings');
  define('check_artifacts', '{computer} is missing verified build files. Build again before publishing.');
  define('check_node', '{computer} needs the build files from the other computer. Fetch the build files, then check again.', 'fetch');
  define('check_linux-helper', '{computer} could not prepare the Linux download. Open the full build log before publishing.', 'log');
  define('check_release-notes', '{computer} needs approved release notes. Review the release notes before publishing.');
  define('completed killed_after_grace', 'The build on {computer} has finished. Check the release before continuing.');
  define('node_unavailable node_lost command_protocol_unsupported', '{computer} is unavailable or needs an Orbit update. Open and update Orbit on that computer, then check again.');
  define('executable_missing unsafe_executable unsafe_cwd secret_unavailable command_mode_unsupported edit_required invalid_disabled disabled shell_approval_digest_mismatch nul_forbidden secret_literal_forbidden legacy_write_forbidden_on_wsl explicit_shell_approval_required windows_npm_native_executable_required legacy_command_unclassified shell_syntax_requires_explicit_approval', '{computer} cannot run the saved build settings. Review release settings on that computer, then check again.', 'settings');
  define('verified already_cached', '{computer} has the checked build files. Review the release before publishing.');
  define('not_fetched unauthorized_transfer source_offline partial_source_response artifact_missing_on_source build_identity_mismatch size_mismatch checksum_mismatch incomplete_set transfer_failed promotion_failed', '{computer} could not receive checked build files. Check the connection and the full build log, then fetch the files again.', 'log');
  define('release_version_event', '{computer} is saving the release version. Wait for it to finish before building.');
  define('artifact_path_missing', '{computer} cannot find a build file. Review release settings, then build again.', 'settings');
  define('process-identity-changed', '{computer} could not safely confirm that the build stopped. Check the build on that computer before trying again.', 'log');
  define('release_notes_required', '{computer} needs approved release notes. Review the release notes before publishing.');
  define('ambiguous_legacy_command optional_command_absent', '{computer} needs updated release settings. Review release settings on that computer, then check again.', 'settings');

  function describe(code, computer = 'This computer') {
    const entry = messages[code] || messages.unknown;
    const text = entry.sentence.replaceAll('{computer}', computer).replace(/\b(on|from) The /g, '$1 the ').replace(/\b(on|from) This /g, '$1 this ');
    return { text, action: entry.action };
  }
  const live = row => row && !row.finished_at && ['running', 'preparing', 'starting', 'settling'].includes(row.status);
  const completed = row => row && ['succeeded', 'success', 'completed', 'awaiting-notes', 'upload-refused'].includes(row.status) && ['passed', 'pass'].includes(row.verify_result);
  const computer = lane => lane?.platform === 'mac' || lane?.platform === 'ios' ? 'The Mac' : lane?.platform === 'win' ? 'The Windows computer' : 'This computer';
  function failureCode(row) {
    if (row.release_group_failure_code || row.failure_code || row.failure_class) return row.release_group_failure_code || row.failure_code || row.failure_class;
    const diagnostic = String(row.failure_reason || row.terminal_failure_reason || row.verify_output || '');
    if (/UNBASELINED FAILURE|test.*fail|fail.*test/i.test(diagnostic)) return 'test_failure';
    if (/dependenc|lockfile|install.*fail/i.test(diagnostic)) return 'dependency_failure';
    if (row.verify_result === 'failed' || ['succeeded', 'completed'].includes(row.status)) return 'failed-verify';
    return row.status || 'unknown';
  }
  function currentRows(st, version) {
    // Target routing plus selected version form the authority. Starting markers
    // explicitly mask the previous row, including when the version is reused.
    return (st.lanes || []).map(lane => {
      const target = String(lane.targetId || lane.platform);
      const starting = st.buildAllStarting?.has(target) || String(st.buildingPlatform || '') === target;
      const attempt = (st.buildStartFailures || []).find(failure => failure.target === target && (!failure.nodeId || failure.nodeId === lane.node?.nodeId));
      const row = starting ? null : (st.builds || []).find(build => !build._legacyMobile
        && String(build.version || '').replace(/^v/, '') === version
        && String(build.target || build.platform) === target
        && !(attempt?.failedAt && build.started_at && Date.parse(attempt.failedAt) > Date.parse(build.started_at.replace(' ', 'T')))
        && (lane.source === 'remote' ? String(build.sourceNodeId || build.targetNodeId || build.target_node_id || build.node_id || build.node) === String(lane.node?.nodeId)
          : build.source !== 'remote' && (!build.sourceNodeId || build.sourceNodeId === 'local')));
      return { lane, row, starting };
    });
  }
  function state(st, version) {
    const rows = currentRows(st, version);
    const result = { kind: 'ready', step: 0, text: 'Everything is ready. Release when you are ready.', rows, tone: 'normal' };
    if (!st.currentVersion) {
      if (st.versionLoading) return { ...result, kind: 'starting', text: 'Orbit is starting…' };
      if (st.versionRetrying) return { ...result, kind: 'checking', text: 'Retrying the current release version…' };
      return {
        ...result,
        kind: 'version_error',
        tone: 'danger',
        text: st.versionLoadError || 'The current release version could not be loaded. Retry to check again.',
      };
    }
    if (!version) return { ...result, kind: 'version_error', tone: 'danger', text: 'Choose a release version, then check again.' };
    if (st.publishing || st.goingLive || rows.some(({ row }) => ['publishing', 'staging', 'accepted', 'collecting'].includes(row?.release_group_state))) return { ...result, kind: 'publishing', step: 2, text: 'Publishing this release. You can close this screen.' };
    const recorded = new Set(rows.map(({ row }) => row?.version_commit).filter(Boolean));
    const pin = st.pinnedCommit || (recorded.size === 1 ? [...recorded][0] : '');
    const platforms = new Set(rows.map(({ lane }) => lane.platform));
    const pinned = pin && platforms.has('win') && platforms.has('mac') ? ` Windows and Mac both build this exact commit: ${String(pin).slice(0, 7)}.` : '';
    if (st.buildAllPending || rows.some(item => item.starting || live(item.row))) return { ...result, kind: 'building', step: 1, text: `Building on the selected computers.${pinned} This takes about 15 minutes. You can close this screen.` };
    const failed = rows.find(({ row }) => row && (row.release_group_failure_code || (!completed(row) && !['cancelled'].includes(row.status))));
    if (failed) {
      const detail = describe(failureCode(failed.row), computer(failed.lane));
      const peer = rows.find(item => item !== failed && completed(item.row));
      return { ...result, kind: 'failed', step: 1, tone: 'danger', ...detail, text: detail.text + (peer ? ` ${computer(peer.lane)} finished fine.` : ''), failed };
    }
    const stopped = rows.some(({ row }) => row?.status === 'cancelled');
    if (rows.length && rows.every(({ row }) => completed(row))) return { ...result, kind: 'built', step: 2, text: `${rows.length === 2 ? 'Both builds' : 'The selected builds'} finished. Review the release notes, then publish.` };
    if (st.readinessPending || st.syncMasterPending || st.releaseTestsPending) return { ...result, kind: 'checking', text: st.syncMasterPending ? 'Updating the code on this computer…' : st.releaseTestsPending ? 'Running release tests on the selected computer…' : 'Checking the selected computers…' };
    const local = st.readiness?.blockers?.[0];
    const remoteLane = rows.find(({ lane }) => lane.source === 'remote' && !(st.readiness?.remote || []).some(node => node.nodeId === lane.node?.nodeId && node.state === 'ready' && !node.blockers?.length))?.lane;
    const remote = remoteLane ? (st.readiness?.remote || []).find(node => node.nodeId === remoteLane.node?.nodeId) || { nodeId: remoteLane.node?.nodeId, state: 'unknown' } : null;
    const inactive = rows.find(({ lane }) => lane.state !== 'active');
    const refusal = st.buildStartFailures?.[0];
    const issue = local || (remote?.blockers?.[0]?.code ? remote.blockers[0] : null) || (remote ? { code: 'remote_readiness_failed' } : null)
      || (inactive ? { code: 'node_offline' } : null) || refusal || (st.error ? { code: st.dispatchVersionErrorCode || 'unknown' } : null);
    if (issue) {
      const lane = local ? rows.find(item => item.lane.source === 'local')?.lane
        : rows.find(item => item.lane.node?.nodeId === (remote?.nodeId || refusal?.nodeId))?.lane || inactive?.lane;
      return { ...result, kind: 'blocked', tone: 'warning', ...describe(issue.code, computer(lane)), issue, computer: computer(lane), nodeId: remote?.nodeId || refusal?.nodeId || 'local' };
    }
    if (!st.readiness || st.readiness.version !== version || !st.readiness.ready) return { ...result, kind: 'blocked', tone: 'warning', text: 'The selected computers need a check before building. Check again.' };
    if (stopped) return { ...result, kind: 'stopped', step: 1, tone: 'warning', text: 'The release was stopped. Release again when you are ready.' };
    const warning = st.readiness.warnings?.[0] || st.readiness.remote?.flatMap(node => (node.warnings || []).map(w => ({ ...w, nodeId: node.nodeId })))?.[0];
    if (warning) {
      const lane = rows.find(item => warning.nodeId ? item.lane.node?.nodeId === warning.nodeId : item.lane.source === 'local')?.lane;
      const detail = describe(warning.code, computer(lane));
      return { ...result, ...detail, text: detail.text.replace('{files}', (warning.files || []).join(', ')), tone: 'warning', computer: computer(lane), nodeId: warning.nodeId || 'local' };
    }
    return result;
  }
  globalThis.OrbitDispatchPresentation = Object.freeze({ messages: Object.freeze(messages), describe, currentRows, state, failureCode, live, completed, computer });
})();

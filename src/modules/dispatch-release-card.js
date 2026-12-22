// Dispatch extensions of the PW Card, Pill and 26/30px icon-tile primitives.
/* global esc, escJsAttr, OrbitDispatchPresentation, _pbIcon, _pbBtn, _pbBuildKey,
  _pbPublishState, _pbIsRemoteBuild, _pbCanPruneArtifacts, _pbSigningOutcomeLines,
  _pbSectionLabel, _pbNextVersion, _pbDispatchCardHeader, _pbPlatformName,
  _pbRenderReleaseTestsControl, _pbStoreMobileTargetIds, _pbGitHubReleasesUrl,
  _pbRenderHistoryRow, _pbRenderLiveLogs, _PB_HISTORY_GRID_CSS, _PB_HISTORY_COLUMNS,
  _pbRenderLane, _pbState, _pbPanelEl, _pbRenderBuilds, _pbSelectedVersion,
  _pbRefreshReadiness, _pbRelativeTime, _pbBuildSourceNodeId, pdBuildsSelectBuild, pdBuildsBuildAll,
  pdBuildsRunReleaseTests, pdBuildsShowGoLiveConfirmation, pdBuildsPublishSelected,
  rnState, rnRenderReleaseNotesPanel, _pbVisibleVersionRecordNotices */
function _pbCard(content, attrs = '') {
  return `<section ${attrs} style="padding:14px;border:1px solid var(--parchment-border);border-radius:9px;background:var(--parchment-surface);color:var(--parchment-text-high);box-shadow:0 1px 0 color-mix(in srgb,var(--parchment-surface) 60%,transparent),0 8px 24px color-mix(in srgb,var(--parchment-text-high) 10%,transparent)">${content}</section>`;
}

function _pbStatusPill(label, tone = 'muted') {
  const palette = { green: ['green', 'green-a13', 'green-a30'], red: ['red', 'red-a10', 'red-a25'], amber: ['amber-high', 'amber-a10', 'amber-a25'], muted: ['text-muted-accessible', 'surface-low', 'border'] };
  const [ink, dim, line] = palette[tone] || palette.muted;
  return `<span style="display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--parchment-${line});background:var(--parchment-${dim});color:var(--parchment-${ink});font:600 10px 'Geist Mono',ui-monospace,monospace"><span style="width:5px;height:5px;border-radius:999px;background:var(--parchment-${ink})"></span>${esc(label)}</span>`;
}

function _pbDisclosure(label, content, cKey, key, open = false) {
  return `<details data-pb-${key} ${open ? 'open' : ''} ontoggle="if(event.target===this)_pbState('${escJsAttr(cKey)}').${key}Open=this.open" style="margin-top:14px;border-top:1px solid color-mix(in srgb,var(--parchment-border) 50%,transparent);padding-top:12px"><summary style="cursor:pointer;color:var(--parchment-text);font-size:12px;font-weight:600;padding:4px 0">${label}</summary><div style="margin-top:12px">${content}</div></details>`;
}

// Prompt 8455: one release-health line above the Build button. Warning only: it never
// reads or changes whether Build is enabled, because the build re-runs the tests.
function _pbRenderReleaseHealth(st) {
  const health = st.releaseHealth;
  if (!health?.text) return '';
  const ink = { passing: 'green', failing: 'red', couldnt_run: 'amber-high' }[health.kind] || 'text-muted-accessible';
  const age = health.at ? ` · ${_pbRelativeTime(health.at)}` : '';
  return `<p data-pb-release-health="${esc(health.kind)}" role="status" style="margin:14px 0 10px;display:flex;gap:7px;align-items:flex-start;font-size:12px;line-height:1.5;color:var(--parchment-${ink})"><span aria-hidden="true" style="flex:none;margin-top:5px;width:6px;height:6px;border-radius:999px;background:var(--parchment-${ink})"></span><span>${esc(health.text + age)}</span></p>`;
}

function _pbRenderReleaseSteps(view, color) {
  return `<div data-pb-release-steps style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:16px">${['Check', 'Build', 'Publish'].map((label, step) => {
    const current = step === view.step;
    const status = step < view.step ? 'Done' : step > view.step ? 'Later'
      : ['building', 'publishing', 'checking', 'starting'].includes(view.kind) ? 'In progress'
        : ['blocked', 'failed', 'version_error'].includes(view.kind) ? 'Needs attention' : view.kind === 'stopped' ? 'Stopped' : 'Up next';
    const tone = status === 'Done' ? 'green' : status === 'Needs attention' ? 'red' : current ? 'amber' : 'muted';
    return `<div ${current ? 'aria-current="step"' : ''} style="padding:11px 12px;border:${current ? '2px' : '1px'} solid ${current ? esc(color) : 'var(--parchment-border)'};border-radius:9px;background:var(--parchment-surface-high);min-width:0"><div style="display:flex;align-items:center;gap:8px;margin-bottom:9px"><span style="display:grid;place-items:center;width:26px;height:26px;border-radius:6px;background:var(--parchment-surface-low);color:${esc(color)}">${_pbIcon(['fact_check', 'build', 'cloud_upload'][step], 16)}</span><div><div style="font:10px 'Geist Mono',ui-monospace,monospace;color:var(--parchment-text-muted-accessible)">Step ${step + 1}</div><div style="font-size:12.5px;font-weight:600">${label}</div></div></div>${_pbStatusPill(status, tone)}</div>`;
  }).join('')}</div>`;
}

function _pbReleaseFix(view, cKey, slug, color) {
  const args = `'${escJsAttr(cKey)}','${escJsAttr(slug)}'`;
  const actions = {
    sync: ['Sync code', `pdBuildsSyncMaster(${args})`, 'sync'],
    tests: [view.computer === 'The Mac' ? 'Run tests on the Mac' : view.computer === 'The Windows computer' ? 'Run tests on Windows' : 'Run tests on this computer', `pdBuildsReleaseTestsOn(${args},'${escJsAttr(view.nodeId || 'local')}')`, 'science'],
    version: ['Change version', `pdBuildsFocusVersion(${args})`, 'edit'],
    settings: ['Release settings', `pdBuildsOpenSettings(${args})`, 'settings'],
    reclaim: ['Free disk space', `pdBuildsPruneArtifacts(${args})`, 'delete_sweep'],
    log: ['Open full build log', `pdBuildsShowFailure(${args})`, 'terminal'],
  };
  const action = actions[view.action];
  return action ? _pbBtn(action[0], action[2], action[1], color, false, '', true) : '';
}

function _pbRenderPublishControls(cKey, slug, st, color, build = st.selectedBuild) {
  if (!build || !OrbitDispatchPresentation.completed(build)) return '';
  const args = `'${escJsAttr(cKey)}','${escJsAttr(slug)}'`;
  const selected = st.selectedBuildKey === _pbBuildKey(build);
  const checks = selected ? st.preflight?.checks || [] : [];
  const names = { 'version-record': 'Version saved', verification: 'Build files checked', release: 'Release destination checked', artifacts: 'Build files available', node: 'Build files on this computer', 'linux-helper': 'Linux download checked', 'release-notes': 'Release notes approved' };
  const computer = OrbitDispatchPresentation.computer({ platform: build.platform });
  const rows = checks.map(check => `<div style="display:flex;gap:7px;align-items:center;margin-top:7px;color:var(--parchment-${check.pass ? 'green' : 'amber-high'});font-size:12px">${_pbIcon(check.pass ? 'check_circle' : 'info', 14)}${esc(check.pass ? names[check.key] || 'Release check passed' : OrbitDispatchPresentation.describe('check_' + check.key, computer).text)}</div>`).join('');
  const fetchable = checks.some(check => check.key === 'node' && !check.pass && check.fetchable);
  const fetch = fetchable ? _pbBtn('Fetch build files', 'download', `pdBuildsFetchArtifacts(${args})`, color, st.fetchingArtifacts, '', true) : '';
  const key = escJsAttr(_pbBuildKey(build));
  const review = _pbBtn('Check publishing', 'fact_check', `pdBuildsSelectBuild(${args},'${key}')`, color, st.publishing, '', true);
  const draft = _pbPublishState(build) === 'draft';
  const action = draft ? _pbBtn('Review draft for publishing', 'rocket_launch', `pdBuildsShowGoLiveConfirmation(${args},'${key}')`, color, st.goingLive, '', true)
    : _pbBtn('Create draft release', 'cloud_upload', `pdBuildsPublishSelected(${args})`, color, !selected || !st.preflight?.ok || _pbIsRemoteBuild(build) || st.publishing || !!build.release_group_id, '', true);
  const open = build.publish_url ? _pbBtn('Open release', 'open_in_new', `_pbOpenExternal('${escJsAttr(build.publish_url)}')`, color, false, '', true) : '';
  const prune = _pbCanPruneArtifacts(build) ? _pbBtn('Remove local build files', 'delete_sweep', `pdBuildsPruneBuild(${args},'${escJsAttr(build.id)}')`, color, false, '', true) : '';
  const confirm = st.goLiveConfirmBuildKey === _pbBuildKey(build) ? `<p style="font-size:12px">Publishing this draft makes the update available to installed apps.</p>${_pbBtn('Cancel publishing', 'close', `pdBuildsCancelGoLive(${args})`, color, st.goingLive, '', true)}${_pbBtn('Confirm publish', 'rocket_launch', `pdBuildsGoLiveConfirmed(${args})`, color, st.goingLive, '', true)}` : '';
  return `<div data-pb-publish-review style="margin-top:14px;padding-top:12px;border-top:1px solid var(--parchment-border)">${_pbSectionLabel('Review publishing')}<p style="font-size:12px">${esc(computer)} · ${esc(build.version)}</p>${_pbSigningOutcomeLines(build)}${rows}${selected && (st.preflightError || st.artifactFetchError || st.goLiveError) ? `<p role="alert">${esc(OrbitDispatchPresentation.describe('check_release', computer).text)}</p>` : ''}<div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:10px">${review}${fetch}${action}${open}${prune}</div>${confirm}</div>`;
}

function _pbRenderReleaseNotesReview(cKey, slug, color) {
  if (typeof rnState !== 'function') return '';
  const notes = rnState(cKey);
  const note = notes.review?.note;
  const args = `'${escJsAttr(cKey)}','${escJsAttr(slug)}'`;
  const body = notes.editing
    ? `<textarea aria-label="Release notes" oninput="rnReleaseNotesSetBody('${escJsAttr(cKey)}',this.value)" style="box-sizing:border-box;width:100%;min-height:120px;padding:10px;border:1px solid var(--parchment-border-strong);border-radius:8px;background:var(--parchment-surface);color:var(--parchment-text);font:12px/1.5 'Geist',ui-sans-serif,sans-serif">${esc(notes.draftBody || '')}</textarea>`
    : `<p style="white-space:pre-wrap;font-size:12px;line-height:1.5">${esc(note?.body || notes.dispatchDraft || 'Review the notes for this release before publishing.')}</p>`;
  const edit = note ? _pbBtn('Edit release notes', 'edit_note', `rnReleaseNotesEdit(${args})`, color, notes.busy, '', true)
    : _pbBtn('Write release notes', 'edit_note', `rnDispatchNotesOpenModal(${args})`, color, notes.busy, '', true);
  const save = notes.editing ? _pbBtn('Save release notes', 'save', `rnReleaseNotesSaveEdit(${args})`, color, notes.busy, '', true) : '';
  const approve = note ? _pbBtn('Approve release notes', 'check_circle', `rnReleaseNotesApprove(${args})`, color, notes.busy || notes.editing || note.approvalState === 'approved', '', true) : '';
  return `<div data-pb-release-notes style="margin-top:14px;padding-top:12px;border-top:1px solid var(--parchment-border)">${_pbSectionLabel('Release notes')}${_pbStatusPill(note?.approvalState === 'approved' ? 'Approved' : 'Needs review', note?.approvalState === 'approved' ? 'green' : 'amber')}${body}${notes.error ? '<p role="alert" style="font-size:12px;color:var(--parchment-amber-high)">Release notes could not be updated on this computer. Review the notes, then try again.</p>' : ''}<div style="display:flex;gap:7px;flex-wrap:wrap">${edit}${save}${approve}${_pbBtn('Review saved notes', 'description', `pdBuildsReviewReleaseNotes(${args})`, color, notes.busy, '', true)}</div></div>`;
}

function _pbReleasePlatformName(lane) {
  return lane?.platform === 'mac' ? 'Mac' : _pbPlatformName(lane?.platform);
}

function _pbRenderReleaseCard(cKey, slug, st, config, color) {
  const version = st.selectedVersion || '';
  const view = OrbitDispatchPresentation.state(st, version);
  const args = `'${escJsAttr(cKey)}','${escJsAttr(slug)}'`;
  const published = (st.builds || []).filter(build => build.publish_state === 'published').sort((a, b) => String(a.version).localeCompare(String(b.version), undefined, { numeric: true })).at(-1);
  const platformNames = [];
  for (const lane of st.lanes || []) {
    const name = _pbReleasePlatformName(lane);
    if (name && !platformNames.includes(name)) platformNames.push(name);
  }
  const platformLabel = platformNames.length > 1 ? platformNames.join(' + ') : (platformNames[0] || 'all');
  const bumps = ['patch', 'minor', 'major'].map(part => _pbBtn(part[0].toUpperCase() + part.slice(1), 'edit', `pdBuildsSetVersion('${escJsAttr(cKey)}','${escJsAttr(_pbNextVersion(st.currentVersion, part))}')`, color, false, '', true)).join('');
  const versionRow = `<div data-pb-version-row style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px"><span style="font-size:12.5px;font-weight:600;color:var(--parchment-text-high)">Version</span><input class="mt-input mt-mono" id="pb-version-${esc(cKey)}" aria-label="Release version" value="${esc(version)}" oninput="pdBuildsSetVersion('${escJsAttr(cKey)}',this.value)" style="width:8.6em;padding:6px 10px;border:1px solid var(--parchment-border-strong);border-radius:6px;background:var(--parchment-surface);color:var(--parchment-text-high);font:700 18px/1 'Geist Mono',ui-monospace,monospace">${bumps}<span style="font:12px 'Geist Mono',ui-monospace,monospace;color:var(--parchment-text-muted-accessible)">Live now: ${esc(published?.version || 'Not available yet')}</span></div>`;
  const header = `<header style="display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap"><div style="flex:1;min-width:0">${_pbDispatchCardHeader('win', 'Release ' + (slug === 'orbit' ? 'Orbit' : config.displayName || slug), '', 'This computer', 'online', 'package_2')}${versionRow}</div></header>`;
  const showBuildAll = ['ready', 'stopped', 'checking', 'blocked'].includes(view.kind);
  const buildAllEnabled = ['ready', 'stopped'].includes(view.kind);
  const buildAllLabel = view.kind === 'checking' ? 'Checking computers…' : `Build ${platformLabel}${version ? ` ${version}` : ''}`;
  const buildAll = showBuildAll ? _pbBtn(buildAllLabel, view.kind === 'checking' ? 'progress_activity' : 'bolt', `pdBuildsRelease(${args})`, color, !buildAllEnabled, '', false, 'padding:10px 16px;font-size:15px;font-weight:700;').replace('<button ', '<button data-pb-build-all ') : '';
  let primary = '';
  if (['blocked', 'checking'].includes(view.kind)) primary = _pbBtn('Check again', 'refresh', `pdBuildsCheckAgain(${args})`, color, view.kind === 'checking');
  if (view.kind === 'version_error') primary = _pbBtn('Retry', 'refresh', `pdBuildsRetryVersion(${args})`, color, false, 'Retry loading the current release version');
  if (view.kind === 'failed') primary = _pbBtn('See what failed', 'error', `pdBuildsShowFailure(${args})`, color, false);
  if (view.kind === 'built') primary = _pbBtn('Publish ' + version, 'cloud_upload', `pdBuildsPublishRelease(${args})`, color, false);
  const cancel = view.kind === 'building' ? _pbBtn('Cancel release', 'stop_circle', `pdBuildsCancelAll(${args})`, color, st.cancelAllPending, '', true) : '';
  const ink = view.tone === 'danger' ? 'red' : view.tone === 'warning' ? 'amber-high' : 'text';
  const background = view.tone === 'danger' ? 'red-a10' : view.tone === 'warning' ? 'amber-a10' : 'surface-high';
  const beside = view.kind === 'blocked';
  const sentence = `<p role="${view.tone === 'danger' ? 'alert' : 'status'}" data-pb-release-sentence style="margin:${beside ? '0' : '14px 0'};padding:11px 12px;border-radius:7px;background:var(--parchment-${background});color:var(--parchment-${ink});font-size:12.5px;line-height:1.5${beside ? ';flex:1 1 240px' : ''}">${esc(view.text)}</p>`;
  const summary = view.rows.map(({ lane, row, starting }) => `${_pbReleasePlatformName(lane)}: ${starting || OrbitDispatchPresentation.live(row) ? 'Building' : !row ? 'Waiting' : row.status === 'cancelled' ? 'Stopped' : OrbitDispatchPresentation.completed(row) ? 'Done' : 'Needs attention'}`).join(' · ');
  const builtReview = view.kind === 'built' ? `${_pbRenderReleaseNotesReview(cKey, slug, color)}${_pbRenderPublishControls(cKey, slug, st, color, view.rows.find(item => item.row === st.selectedBuild)?.row || view.rows.find(item => !_pbIsRemoteBuild(item.row))?.row)}` : '';
  const fix = view.kind === 'failed' ? '' : _pbReleaseFix(view, cKey, slug, color);
  const actions = `<div data-pb-release-actions style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">${buildAll}${primary}${cancel}${fix}${beside ? sentence : ''}</div>`;
  const main = `${header}${_pbRenderReleaseSteps(view, color)}${beside ? '' : sentence}${_pbRenderReleaseHealth(st)}${actions}<p style="font:10px 'Geist Mono',ui-monospace,monospace;color:var(--parchment-text-muted-accessible);margin:12px 0 0">${esc(summary || 'Windows: Waiting · Mac: Waiting')}</p>${builtReview}`;
  const controls = `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${_pbRenderReleaseTestsControl(cKey, slug, st, color, view.kind === 'building')}${_pbBtn('Sync code', 'sync', `pdBuildsSyncMaster(${args})`, color, st.syncMasterPending, '', true)}${_pbBtn('Free disk space', 'delete_sweep', `pdBuildsPruneArtifacts(${args})`, color, st.reclaimingArtifacts, '', true)}${_pbBtn('Release settings', 'settings', `pdBuildsOpenSettings(${args})`, color, false, '', true)}${_pbBtn('Build private installers', 'lock', `pdBuildsPrivateInstallers(${args})`, color, view.kind === 'building', '', true)}${_pbStoreMobileTargetIds(config).length ? _pbBtn('Build store apps', 'rocket_launch', `pdBuildsBuildAllRelease(${args})`, color, view.kind === 'building', '', true) : ''}${_pbGitHubReleasesUrl(config) ? _pbBtn('Open releases', 'open_in_new', `_pbOpenExternal('${escJsAttr(_pbGitHubReleasesUrl(config))}')`, color, false, '', true) : ''}${_pbBtn('Retry failed targets', 'refresh', `pdBuildsRetryFailed(${args})`, color, view.kind === 'building', '', true)}${_pbBtn('Refresh build status', 'refresh', `pdBuildsRetryBuildStatus(${args})`, color, false, '', true)}</div>`;
  const historyRows = (st.builds || []).map(build => _pbRenderHistoryRow(cKey, slug, build, color, st.selectedBuildKey === _pbBuildKey(build))).join('');
  const savedWarnings = _pbVisibleVersionRecordNotices(st.builds, slug).map(notice => `<div data-dispatch-provenance-notice="${esc(notice.key)}" style="margin-top:8px;padding:10px;background:var(--parchment-amber-a10);border:1px solid var(--parchment-amber-a25);border-radius:7px;font-size:12px">${esc(notice.message)} ${_pbBtn('Dismiss version warning', 'close', `pdBuildsDismissProvenanceNotice(${args},'${escJsAttr(notice.key)}')`, color, false, '', true)}</div>`).join('');
  const diagnostics = `<details data-pb-raw-diagnostics><summary style="cursor:pointer;color:var(--parchment-text-muted-accessible);font-size:11px">Raw diagnostics</summary><pre style="white-space:pre-wrap;font:11px/1.65 'Geist Mono',ui-monospace,monospace;color:var(--parchment-text);max-height:240px;overflow:auto">${esc(JSON.stringify({ error: st.error, sync: st.syncMasterResult, readiness: st.readiness, failures: st.buildStartFailures, checks: st.preflight, publishError: st.preflightError, uploadError: st.goLiveError, artifactError: st.artifactFetchError, releaseNotes: st.releaseNotes, notices: [...(st.laneNotices || []), ...(st.historyNotices || [])], builds: st.builds }, null, 2))}</pre></details>`;
  const log = _pbDisclosure('Full build log', `${st.failureExcerpt ? `<pre data-pb-first-failure style="white-space:pre-wrap;color:var(--parchment-red);font:11px/1.65 'Geist Mono',ui-monospace,monospace">${esc(st.failureExcerpt)}</pre>` : ''}${st.failureLogBuildKey ? `<pre data-pb-failure-log style="white-space:pre-wrap;max-height:260px;overflow:auto;padding:12px;background:var(--parchment-background-raised);color:var(--parchment-text);font:11px/1.65 'Geist Mono',ui-monospace,monospace">${esc(st.nodeLogs?.[st.failureLogBuildKey] || 'Loading the selected build log…')}</pre>` : ''}${_pbRenderLiveLogs(cKey, st)}${savedWarnings}${diagnostics}${_PB_HISTORY_GRID_CSS}<section data-pb-history-shell><div data-pb-history-grid><div data-pb-history-header>${_PB_HISTORY_COLUMNS.map(([key, label]) => `<span data-pb-col="${key}">${label}</span>`).join('')}</div><div data-pb-history-body>${historyRows}</div></div></section>${typeof rnRenderReleaseNotesPanel === 'function' ? rnRenderReleaseNotesPanel(cKey, slug, Object.entries(config.targets || {})) : ''}`, cKey, 'fullLog', st.fullLogOpen);
  const advanced = `${_pbSectionLabel('Build one platform only')}<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin:10px 0 14px">${st.lanes.map(lane => _pbRenderLane(lane, color, cKey, slug)).join('')}</div>${controls}${_pbRenderPublishControls(cKey, slug, st, color)}${view.kind !== 'built' ? _pbRenderReleaseNotesReview(cKey, slug, color) : ''}${log}`;
  return `<style>[data-pb-release-card] input,[data-pb-release-card] select,[data-pb-release-card] textarea{box-sizing:border-box;padding:6px 8px;border:1px solid var(--parchment-border-strong);border-radius:6px;background:var(--parchment-surface);color:var(--parchment-text-high);font:11px 'Geist Mono',ui-monospace,monospace}[data-pb-release-card] [data-pb-version-row] input{width:8.6em;padding:6px 10px;font:700 18px/1 'Geist Mono',ui-monospace,monospace}[data-pb-release-card] :focus-visible{outline:2px solid var(--parchment-amber-high);outline-offset:3px}</style><div data-pb-release-screen style="height:100%;overflow:auto;padding:16px;box-sizing:border-box;background:var(--parchment-background);font-family:'Geist',ui-sans-serif,system-ui,sans-serif">${_pbCard(`<div data-pb-release-main>${main}</div>${_pbDisclosure('Advanced', advanced, cKey, 'advanced', st.advancedOpen)}`, 'data-pb-release-card')}</div>`;
}

async function pdBuildsReviewReleaseNotes(cKey, slug) {
  const st = _pbState(cKey);
  const row = OrbitDispatchPresentation.currentRows(st, _pbSelectedVersion(cKey)).find(item => item.row && !_pbIsRemoteBuild(item.row))?.row;
  if (row) await pdBuildsSelectBuild(cKey, slug, _pbBuildKey(row));
}

function pdBuildsFocusVersion(cKey) {
  const input = document.getElementById(`pb-version-${cKey}`);
  input?.focus();
  if (typeof input?.select === 'function') input.select();
}

async function pdBuildsCheckAgain(cKey, slug) {
  const st = _pbState(cKey);
  st.error = null;
  st.dispatchVersionErrorCode = null;
  st.buildStartFailures = [];
  await _pbRefreshReadiness(cKey, slug);
}

async function pdBuildsRelease(cKey, slug) {
  await pdBuildsCheckAgain(cKey, slug);
  const st = _pbState(cKey);
  const view = OrbitDispatchPresentation.state(st, _pbSelectedVersion(cKey));
  if (['ready', 'stopped'].includes(view.kind)) await pdBuildsBuildAll(cKey, slug);
}

async function pdBuildsReleaseTestsOn(cKey, slug, nodeId) {
  const select = document.getElementById(`pb-tests-node-${cKey}`);
  if (select) select.value = nodeId;
  _pbState(cKey).releaseTestsNode = nodeId;
  await pdBuildsRunReleaseTests(cKey, slug);
}

async function pdBuildsShowFailure(cKey, slug) {
  const st = _pbState(cKey);
  const view = OrbitDispatchPresentation.state(st, _pbSelectedVersion(cKey));
  const row = view.failed?.row;
  st.failureExcerpt = String(row?.failure_reason || row?.terminal_failure_reason || row?.verify_output || st.buildStartFailures?.[0]?.message || st.error || '')
    .split(/\r?\n/).filter(line => /fail|error|fatal|exception/i.test(line)).slice(0, 8).join('\n');
  st.advancedOpen = true;
  st.fullLogOpen = true;
  st.failureLogBuildKey = row ? _pbBuildKey(row) : null;
  _pbRenderBuilds(cKey, slug, _pbPanelEl(cKey));
  _pbPanelEl(cKey)?.querySelector('[data-pb-fullLog]')?.scrollIntoView({ block: 'nearest' });
  if (!row?.id) return;
  const key = _pbBuildKey(row);
  const panel = _pbPanelEl(cKey);
  try {
    // One explicit read of the existing tail endpoint, including finished rows.
    // The normal log poller intentionally reads live rows only.
    const url = _pbIsRemoteBuild(row)
      ? '/release/remote-build/' + encodeURIComponent(_pbBuildSourceNodeId(row)) + '/' + encodeURIComponent(row.id) + '/tail?lines=200'
      : '/release/build/' + encodeURIComponent(row.id) + '/log?lines=200';
    const response = await fetch(url, { cache: 'no-store' });
    const output = await response.text();
    st.nodeLogs = st.nodeLogs || {};
    st.nodeLogs[key] = output;
    if (response.ok && !st.failureExcerpt) st.failureExcerpt = output.split(/\r?\n/).filter(line => /fail|error|fatal|exception/i.test(line)).slice(0, 8).join('\n');
  } catch (error) {
    st.nodeLogs = st.nodeLogs || {};
    st.nodeLogs[key] = error?.message || 'The build log could not be loaded. Check again.';
  }
  if (panel && _pbPanelEl(cKey) === panel) _pbRenderBuilds(cKey, slug, panel);
}

async function pdBuildsPublishRelease(cKey, slug) {
  const st = _pbState(cKey);
  if (st.publishing || st.goingLive) return;
  const version = _pbSelectedVersion(cKey);
  const rows = OrbitDispatchPresentation.currentRows(st, version);
  if (!rows.length || rows.some(({ row }) => !OrbitDispatchPresentation.completed(row))) return;
  const build = rows.find(({ row }) => !_pbIsRemoteBuild(row) && _pbPublishState(row) !== 'published')?.row;
  if (!build) { st.advancedOpen = true; _pbRenderBuilds(cKey, slug, _pbPanelEl(cKey)); return; }
  st.publishing = true;
  try {
    await pdBuildsSelectBuild(cKey, slug, _pbBuildKey(build));
    if (_pbSelectedVersion(cKey) !== version) return;
    if (_pbPublishState(build) === 'draft') { pdBuildsShowGoLiveConfirmation(cKey, slug, _pbBuildKey(build)); return; }
    if (st.preflight?.ok) await pdBuildsPublishSelected(cKey, slug);
  } finally {
    st.publishing = false;
    _pbRenderBuilds(cKey, slug, _pbPanelEl(cKey));
  }
}

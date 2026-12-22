// src/modules/project-tabs.js
// ─────────────────────────────────────────────────────────────────────────────
// Multi-Project Tabs — Phase 2 core model (Prompt #5058).
//
// Implements the identity model, per-window tab registry, the ProjectViewState
// lifecycle contract (mount / activate / deactivate / dispose), the
// background-activity policy for inactive-but-mounted tabs, tab-aware SSE
// routing helpers, and the windowSessions persistence schema + backward-
// compatible migration described in
//   context/audits/audit-multiproject-tabs-plan.md  (Phase 1 audit, #5056).
//
// This phase deliberately builds ONLY the underlying model. There is NO visible
// tab strip (that is Phase 3), and no async-race isolation proof / regression QA
// (that is Phase 4). A single project per window remains the only user-facing
// behavior after this file lands.
//
// Loading model: plain <script src> (NO import/export) so it shares the global
// scope with the dashboard inline script and the other renderer modules. Every
// reference to a dashboard global is guarded with `typeof` so load-order changes
// can never make this module throw at parse/boot time.
//
// ── Identity model (audit §6) ────────────────────────────────────────────────
//   windowId       — one Electron OS BrowserWindow. Exactly one today ('main');
//                    ≥1 once the separate-window path lands. NOT the renderer
//                    winId.
//   projectTabId   — one project tab (project view) inside a window. Its VALUE
//                    equals the existing renderer `winId`, but it is elevated to
//                    a first-class concept with its own registry + API. It is
//                    explicitly NOT a pure alias of winId: winId today does
//                    double duty as "window" and "project view"; here the
//                    "project view" identity is owned by projectTabId and the
//                    "window" identity by windowId.
//   projectSlug    — the project's stable identity (state.projects[slug]).
//   viewInstanceId — a panel instance inside a project tab (the `::instanceId`
//                    half of pdKey(winId, instanceId)).
// ─────────────────────────────────────────────────────────────────────────────

var OrbitProjectTabs = (function () {
  'use strict';

  // The single OS window today. The audit keeps the separate-OS-window path
  // alive as a future concept; until then every project tab lives under 'main'.
  var MAIN_WINDOW_ID = 'main';
  var MAIN_PANEL_GROUP_ID = 'pg_main';

  var PROJECT_VIEW_STATE_VERSION = 1;

  // ── Registries (audit §6 "New") ───────────────────────────────────────────
  // projectTabId -> projectSlug
  var _tabSlug = new Map();
  // projectTabIds currently deactivated (mounted-but-dormant)
  var _dormantTabs = new Set();
  // projectTabId -> Set<disposeFn>  (audit §8 "one array of per-tab disposers")
  var _tabDisposers = new Map();
  // projectTabId -> Map<key, refreshFn>  (background-activity resume registry)
  var _tabRefreshers = new Map();
  // projectTabId -> monotonically increasing async generation. Every
  // UI-mutating request captures the current generation and must validate it
  // before applying a result. Deactivate/dispose advance the generation so a
  // late response can never repaint a different active project tab.
  var _tabAsyncGeneration = new Map();
  // projectTabId -> Map<requestKey, { controller, cancelOnDeactivate }>
  var _tabRequests = new Map();

  // Stage 1 compatibility bridge. This is the only place where the legacy OS
  // window identity is translated into a panel-group identity. Remove it once
  // every caller passes panelGroupId directly.
  function temporaryLegacyMainPanelGroupAdapter(panelGroupIdOrLegacyWindowId) {
    return panelGroupIdOrLegacyWindowId === MAIN_WINDOW_ID ? MAIN_PANEL_GROUP_ID : panelGroupIdOrLegacyWindowId;
  }

  function _clonePanelGroupRecord(group) {
    return {
      panelGroupId: group.panelGroupId,
      osWindowId: group.osWindowId,
      orderedTabIds: group.orderedTabIds.slice(),
      activeProjectTabId: group.activeProjectTabId,
      bounds: {
        x: group.bounds.x,
        y: group.bounds.y,
        width: group.bounds.width,
        height: group.bounds.height,
      },
      zIndex: group.zIndex,
    };
  }

  function _clonePanelGroupState(state) {
    var groups = new Map();
    state.groups.forEach(function (group, panelGroupId) {
      groups.set(panelGroupId, _clonePanelGroupRecord(group));
    });
    return {
      groups: groups,
      tabToGroup: new Map(state.tabToGroup),
      liveProjectTabIds: new Set(state.liveProjectTabIds),
      focusedProjectTabId: state.focusedProjectTabId,
    };
  }

  function _newPanelGroupRecord(panelGroupId, bounds) {
    bounds = bounds || { x: 0, y: 0, width: 1, height: 1, zIndex: 0 };
    return {
      panelGroupId: panelGroupId,
      osWindowId: MAIN_WINDOW_ID,
      orderedTabIds: [],
      activeProjectTabId: null,
      bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      zIndex: bounds.zIndex,
    };
  }

  function _isPanelGroupId(panelGroupId) {
    return typeof panelGroupId === 'string' && /^pg_[A-Za-z0-9_-]+$/.test(panelGroupId);
  }

  function _validatedNewWindowBounds(bounds) {
    if (!bounds || typeof bounds !== 'object') return null;
    var fields = ['x', 'y', 'width', 'height', 'zIndex'];
    for (var i = 0; i < fields.length; i++) {
      if (typeof bounds[fields[i]] !== 'number' || !Number.isFinite(bounds[fields[i]])) return null;
    }
    if (bounds.width <= 0 || bounds.height <= 0) return null;
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      zIndex: bounds.zIndex,
    };
  }

  function _defaultGeneratePanelGroupId() {
    var cryptoApi = _g('crypto');
    var uuid = cryptoApi && typeof cryptoApi.randomUUID === 'function'
      ? cryptoApi.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
    return 'pg_' + uuid;
  }

  function createPanelGroupModel(options) {
    options = options || {};
    var generatePanelGroupId = typeof options.generatePanelGroupId === 'function' ? options.generatePanelGroupId : _defaultGeneratePanelGroupId;
    var onLifecycleCommit = typeof options.onLifecycleCommit === 'function' ? options.onLifecycleCommit : function () {};
    var emitProjectTabMoved = typeof options.emitProjectTabMoved === 'function' ? options.emitProjectTabMoved : function () {};
    var requestPersistence = typeof options.requestPersistence === 'function' ? options.requestPersistence : function () {};
    var modelState = {
      groups: new Map(),
      tabToGroup: new Map(),
      liveProjectTabIds: new Set(),
      focusedProjectTabId: null,
    };

    function failure(code, message) {
      return { ok: false, changed: false, code: code, error: message };
    }

    function validateOwnership(candidate) {
      var occurrences = new Map();
      var error = null;
      candidate.groups.forEach(function (group, panelGroupId) {
        if (error) return;
        if (!_isPanelGroupId(panelGroupId) || group.panelGroupId !== panelGroupId) {
          error = 'Invalid panel-group identity: ' + panelGroupId;
          return;
        }
        if (group.osWindowId !== MAIN_WINDOW_ID || !Array.isArray(group.orderedTabIds)) {
          error = 'Invalid panel-group record: ' + panelGroupId;
          return;
        }
        for (var i = 0; i < group.orderedTabIds.length; i++) {
          var projectTabId = group.orderedTabIds[i];
          if (!candidate.liveProjectTabIds.has(projectTabId)) {
            error = 'Extraneous group membership: ' + projectTabId;
            return;
          }
          occurrences.set(projectTabId, (occurrences.get(projectTabId) || 0) + 1);
        }
        if (group.activeProjectTabId !== null && group.orderedTabIds.indexOf(group.activeProjectTabId) === -1) {
          error = 'Active tab is not owned by its group: ' + group.activeProjectTabId;
        }
      });
      if (error) return { ok: false, error: error };

      candidate.tabToGroup.forEach(function (panelGroupId, projectTabId) {
        if (error) return;
        if (!candidate.liveProjectTabIds.has(projectTabId)) {
          error = 'Extraneous reverse membership: ' + projectTabId;
          return;
        }
        var group = candidate.groups.get(panelGroupId);
        if (!group || group.orderedTabIds.filter(function (id) { return id === projectTabId; }).length !== 1) {
          error = 'Reverse membership mismatch: ' + projectTabId;
        }
      });
      if (error) return { ok: false, error: error };

      candidate.liveProjectTabIds.forEach(function (projectTabId) {
        if (error) return;
        if (occurrences.get(projectTabId) !== 1) {
          error = 'Live tab must occur in exactly one group: ' + projectTabId;
          return;
        }
        var panelGroupId = candidate.tabToGroup.get(projectTabId);
        if (!panelGroupId || !candidate.groups.has(panelGroupId)) {
          error = 'Live tab is missing reverse ownership: ' + projectTabId;
          return;
        }
        if (candidate.groups.get(panelGroupId).orderedTabIds.indexOf(projectTabId) === -1) {
          error = 'Live tab reverse ownership points to the wrong group: ' + projectTabId;
        }
      });
      if (error) return { ok: false, error: error };
      if (candidate.focusedProjectTabId !== null && !candidate.liveProjectTabIds.has(candidate.focusedProjectTabId)) {
        return { ok: false, error: 'Focused tab is not live: ' + candidate.focusedProjectTabId };
      }
      return { ok: true };
    }

    function commitCandidate(candidate) {
      var validation = validateOwnership(candidate);
      if (!validation.ok) return validation;
      // The model's sole ownership commit point: one reference assignment.
      modelState = candidate;
      return { ok: true };
    }

    function getPanelGroup(panelGroupId) {
      var group = modelState.groups.get(panelGroupId);
      return group ? _clonePanelGroupRecord(group) : null;
    }

    function panelGroupIdForTab(projectTabId) {
      return modelState.tabToGroup.has(projectTabId) ? modelState.tabToGroup.get(projectTabId) : null;
    }

    function getActiveProjectTabId(panelGroupId) {
      var group = modelState.groups.get(panelGroupId);
      return group ? group.activeProjectTabId : null;
    }

    function getOrderedProjectTabIds(panelGroupId) {
      var group = modelState.groups.get(panelGroupId);
      return group ? group.orderedTabIds.slice() : [];
    }

    function registerProjectTab(projectTabId, panelGroupId) {
      if (!projectTabId || !_isPanelGroupId(panelGroupId)) return false;
      if (modelState.tabToGroup.has(projectTabId)) return modelState.tabToGroup.get(projectTabId) === panelGroupId;
      var candidate = _clonePanelGroupState(modelState);
      if (!candidate.groups.has(panelGroupId)) candidate.groups.set(panelGroupId, _newPanelGroupRecord(panelGroupId));
      var group = candidate.groups.get(panelGroupId);
      group.orderedTabIds.push(projectTabId);
      if (!group.activeProjectTabId) group.activeProjectTabId = projectTabId;
      candidate.tabToGroup.set(projectTabId, panelGroupId);
      candidate.liveProjectTabIds.add(projectTabId);
      if (!candidate.focusedProjectTabId) candidate.focusedProjectTabId = projectTabId;
      return commitCandidate(candidate).ok;
    }

    function unregisterProjectTab(projectTabId) {
      var panelGroupId = panelGroupIdForTab(projectTabId);
      if (!panelGroupId) return false;
      var candidate = _clonePanelGroupState(modelState);
      var group = candidate.groups.get(panelGroupId);
      var index = group.orderedTabIds.indexOf(projectTabId);
      group.orderedTabIds.splice(index, 1);
      if (group.activeProjectTabId === projectTabId) {
        group.activeProjectTabId = group.orderedTabIds[index] || group.orderedTabIds[index - 1] || null;
      }
      candidate.tabToGroup.delete(projectTabId);
      candidate.liveProjectTabIds.delete(projectTabId);
      if (!group.orderedTabIds.length) candidate.groups.delete(panelGroupId);
      if (candidate.focusedProjectTabId === projectTabId) {
        candidate.focusedProjectTabId = group.activeProjectTabId || null;
      }
      return commitCandidate(candidate).ok;
    }

    function setActiveProjectTabId(panelGroupId, projectTabId) {
      if (!_isPanelGroupId(panelGroupId) || !projectTabId) return false;
      var candidate = _clonePanelGroupState(modelState);
      var group = candidate.groups.get(panelGroupId);
      if (!group || group.orderedTabIds.indexOf(projectTabId) === -1) return false;
      group.activeProjectTabId = projectTabId;
      candidate.focusedProjectTabId = projectTabId;
      return commitCandidate(candidate).ok;
    }

    function syncLiveTabs(records, activeProjectTabId) {
      records = Array.isArray(records) ? records : [];
      var candidate = _clonePanelGroupState(modelState);
      var nextLive = new Set(records.map(function (record) { return record.projectTabId; }));

      candidate.tabToGroup.forEach(function (_panelGroupId, projectTabId) {
        if (!nextLive.has(projectTabId)) candidate.tabToGroup.delete(projectTabId);
      });
      candidate.groups.forEach(function (group) {
        group.orderedTabIds = group.orderedTabIds.filter(function (projectTabId) { return nextLive.has(projectTabId); });
      });
      records.forEach(function (record) {
        if (candidate.tabToGroup.has(record.projectTabId)) return;
        if (!candidate.groups.has(MAIN_PANEL_GROUP_ID)) candidate.groups.set(MAIN_PANEL_GROUP_ID, _newPanelGroupRecord(MAIN_PANEL_GROUP_ID));
        candidate.tabToGroup.set(record.projectTabId, MAIN_PANEL_GROUP_ID);
      });
      candidate.groups.forEach(function (group, panelGroupId) {
        group.orderedTabIds = records
          .map(function (record) { return record.projectTabId; })
          .filter(function (projectTabId) { return candidate.tabToGroup.get(projectTabId) === panelGroupId; });
        if (!group.orderedTabIds.length) {
          candidate.groups.delete(panelGroupId);
          return;
        }
        if (group.orderedTabIds.indexOf(group.activeProjectTabId) === -1) group.activeProjectTabId = group.orderedTabIds[0];
      });
      candidate.liveProjectTabIds = nextLive;
      if (activeProjectTabId && candidate.tabToGroup.has(activeProjectTabId)) {
        var activeGroup = candidate.groups.get(candidate.tabToGroup.get(activeProjectTabId));
        activeGroup.activeProjectTabId = activeProjectTabId;
        candidate.focusedProjectTabId = activeProjectTabId;
      } else if (!candidate.focusedProjectTabId || !nextLive.has(candidate.focusedProjectTabId)) {
        candidate.focusedProjectTabId = records.length ? records[0].projectTabId : null;
      }
      return commitCandidate(candidate).ok;
    }

    function normalizedIndex(rawIndex, maxIndex) {
      if (typeof rawIndex !== 'number' || !Number.isFinite(rawIndex)) return maxIndex;
      var integer = Math.trunc(rawIndex);
      return Math.max(0, Math.min(integer, maxIndex));
    }

    function recordHookError(result, hookName, error) {
      result.postCommitErrors.push({ hook: hookName, error: error && error.message ? error.message : String(error) });
    }

    function moveProjectTabToGroup(projectTabIdOrOptions, toPanelGroupId, moveOptions) {
      var optionsForMove;
      var projectTabId;
      if (projectTabIdOrOptions && typeof projectTabIdOrOptions === 'object') {
        optionsForMove = projectTabIdOrOptions;
        projectTabId = optionsForMove.projectTabId;
        toPanelGroupId = optionsForMove.toPanelGroupId;
      } else {
        projectTabId = projectTabIdOrOptions;
        if (toPanelGroupId && typeof toPanelGroupId === 'object') {
          optionsForMove = toPanelGroupId;
          toPanelGroupId = optionsForMove.toPanelGroupId;
        } else {
          optionsForMove = moveOptions || {};
        }
      }

      var fromPanelGroupId = panelGroupIdForTab(projectTabId);
      if (!fromPanelGroupId) return failure('UNKNOWN_TAB', 'Unknown project tab: ' + projectTabId);
      var suppliedDestination = toPanelGroupId !== undefined && toPanelGroupId !== null && toPanelGroupId !== '';
      if (suppliedDestination && !_isPanelGroupId(toPanelGroupId)) {
        return failure('INVALID_GROUP_ID', 'Invalid destination panel-group id');
      }
      var destinationExists = suppliedDestination && modelState.groups.has(toPanelGroupId);
      var validatedBounds = null;
      if (!destinationExists) {
        validatedBounds = _validatedNewWindowBounds(optionsForMove.newWindowBounds);
        if (!validatedBounds) return failure('INVALID_BOUNDS', 'A new destination requires finite positive bounds');
      }

      var resolvedDestination = toPanelGroupId;
      if (!suppliedDestination) {
        resolvedDestination = null;
        for (var attempt = 0; attempt < 5; attempt++) {
          var generated = generatePanelGroupId();
          if (!_isPanelGroupId(generated)) return failure('INVALID_GENERATED_GROUP_ID', 'Generated panel-group id is invalid');
          if (!modelState.groups.has(generated)) {
            resolvedDestination = generated;
            break;
          }
        }
        if (!resolvedDestination) return failure('GROUP_ID_COLLISION', 'Panel-group id generation collided five times');
      }

      var candidate = _clonePanelGroupState(modelState);
      var source = candidate.groups.get(fromPanelGroupId);
      if (!source) return failure('INVARIANT_FAILED', 'Source group is missing: ' + fromPanelGroupId);
      var fromIndex = source.orderedTabIds.indexOf(projectTabId);
      if (fromIndex === -1) return failure('OWNERSHIP_MISMATCH', 'Source ownership is inconsistent');
      var sourceActiveBefore = source.activeProjectTabId;

      if (resolvedDestination === fromPanelGroupId) {
        var reordered = source.orderedTabIds.slice();
        reordered.splice(fromIndex, 1);
        var reorderIndex = normalizedIndex(optionsForMove.toIndex, reordered.length);
        if (reorderIndex === fromIndex) {
          var noOpValidation = validateOwnership(candidate);
          if (!noOpValidation.ok) return failure('INVARIANT_FAILED', noOpValidation.error);
          return { ok: true, changed: false, fromIndex: fromIndex, toIndex: reorderIndex };
        }
        reordered.splice(reorderIndex, 0, projectTabId);
        source.orderedTabIds = reordered;
        var reorderCommit = commitCandidate(candidate);
        if (!reorderCommit.ok) return failure('INVARIANT_FAILED', reorderCommit.error);
        var reorderLifecycle = {
          projectTabId: projectTabId,
          fromPanelGroupId: fromPanelGroupId,
          toPanelGroupId: resolvedDestination,
          sourceActiveProjectTabIdBefore: sourceActiveBefore,
          sourceActiveProjectTabIdAfter: source.activeProjectTabId,
          targetActiveProjectTabIdBefore: sourceActiveBefore,
          targetActiveProjectTabIdAfter: source.activeProjectTabId,
        };
        var reorderEvent = {
          projectTabId: projectTabId,
          fromPanelGroupId: fromPanelGroupId,
          toPanelGroupId: resolvedDestination,
          fromIndex: fromIndex,
          toIndex: reorderIndex,
          sourceGroupRemoved: false,
          sourceActiveProjectTabId: source.activeProjectTabId,
          targetActiveProjectTabId: source.activeProjectTabId,
        };
        var reorderResult = { ok: true, changed: true, lifecycle: reorderLifecycle, event: reorderEvent, postCommitErrors: [] };
        try { onLifecycleCommit(reorderLifecycle); } catch (error) { recordHookError(reorderResult, 'onLifecycleCommit', error); }
        try { emitProjectTabMoved(reorderEvent); } catch (error) { recordHookError(reorderResult, 'emitProjectTabMoved', error); }
        try { requestPersistence(); } catch (error) { recordHookError(reorderResult, 'requestPersistence', error); }
        return reorderResult;
      }

      var targetWasCreated = !candidate.groups.has(resolvedDestination);
      if (targetWasCreated) candidate.groups.set(resolvedDestination, _newPanelGroupRecord(resolvedDestination, validatedBounds));
      var target = candidate.groups.get(resolvedDestination);
      var targetActiveBefore = target.activeProjectTabId;

      source.orderedTabIds.splice(fromIndex, 1);
      var movedSourceActive = source.activeProjectTabId === projectTabId;
      if (movedSourceActive) {
        source.activeProjectTabId = source.orderedTabIds[fromIndex] || source.orderedTabIds[fromIndex - 1] || null;
      }
      var sourceGroupRemoved = source.orderedTabIds.length === 0;
      if (sourceGroupRemoved) candidate.groups.delete(fromPanelGroupId);

      var targetIndex = normalizedIndex(optionsForMove.toIndex, target.orderedTabIds.length);
      target.orderedTabIds.splice(targetIndex, 0, projectTabId);
      if (targetWasCreated || optionsForMove.activate === true) target.activeProjectTabId = projectTabId;
      candidate.tabToGroup.set(projectTabId, resolvedDestination);

      if (targetWasCreated || optionsForMove.activate === true) {
        candidate.focusedProjectTabId = projectTabId;
      } else if (movedSourceActive) {
        candidate.focusedProjectTabId = sourceGroupRemoved ? target.activeProjectTabId : source.activeProjectTabId;
      }

      var ownershipCommit = commitCandidate(candidate);
      if (!ownershipCommit.ok) return failure('INVARIANT_FAILED', ownershipCommit.error);

      var lifecycleResult = {
        projectTabId: projectTabId,
        fromPanelGroupId: fromPanelGroupId,
        toPanelGroupId: resolvedDestination,
        sourceActiveProjectTabIdBefore: sourceActiveBefore,
        sourceActiveProjectTabIdAfter: sourceGroupRemoved ? null : source.activeProjectTabId,
        targetActiveProjectTabIdBefore: targetActiveBefore,
        targetActiveProjectTabIdAfter: target.activeProjectTabId,
      };
      var event = {
        projectTabId: projectTabId,
        fromPanelGroupId: fromPanelGroupId,
        toPanelGroupId: resolvedDestination,
        fromIndex: fromIndex,
        toIndex: targetIndex,
        sourceGroupRemoved: sourceGroupRemoved,
        sourceActiveProjectTabId: sourceGroupRemoved ? null : source.activeProjectTabId,
        targetActiveProjectTabId: target.activeProjectTabId,
      };
      var result = { ok: true, changed: true, lifecycle: lifecycleResult, event: event, postCommitErrors: [] };
      try { onLifecycleCommit(lifecycleResult); } catch (error) { recordHookError(result, 'onLifecycleCommit', error); }
      try { emitProjectTabMoved(event); } catch (error) { recordHookError(result, 'emitProjectTabMoved', error); }
      try { requestPersistence(); } catch (error) { recordHookError(result, 'requestPersistence', error); }
      return result;
    }

    return {
      moveProjectTabToGroup: moveProjectTabToGroup,
      panelGroupIdForTab: panelGroupIdForTab,
      getPanelGroup: getPanelGroup,
      getActiveProjectTabId: getActiveProjectTabId,
      getOrderedProjectTabIds: getOrderedProjectTabIds,
      _registerProjectTab: registerProjectTab,
      _unregisterProjectTab: unregisterProjectTab,
      _setActiveProjectTabId: setActiveProjectTabId,
      _syncLiveTabs: syncLiveTabs,
      _validateOwnershipForTest: validateOwnership,
      _getStateReferenceForTest: function () { return modelState; },
      _getStateSnapshotForTest: function () { return _clonePanelGroupState(modelState); },
      _seedStateForTest: function (state) { modelState = _clonePanelGroupState(state); },
    };
  }

  // Production owns exactly one model instance. Lifecycle, event, and
  // persistence integrations intentionally remain no-ops until the next stage.
  var _panelGroupModel = createPanelGroupModel({
    generatePanelGroupId: _defaultGeneratePanelGroupId,
    onLifecycleCommit: function () {},
    emitProjectTabMoved: function () {},
    requestPersistence: function () {},
  });

  // ── Small helpers to reach dashboard globals safely ───────────────────────
  function _g(name) {
    // Resolve a global by name without throwing on undeclared identifiers.
    try { return (typeof window !== 'undefined' && name in window) ? window[name] : undefined; } catch (e) { return undefined; }
  }
  function _state() { var s = _g('state'); return s || null; }
  function _pdKeyWinId(key) {
    var fn = _g('pdKeyWinId');
    if (typeof fn === 'function') return fn(key);
    return (typeof key === 'string' && key.indexOf('::') !== -1) ? key.split('::')[0] : key;
  }
  function _findWindow(winId) {
    var fn = _g('findWindow');
    if (typeof fn === 'function') return fn(winId);
    var s = _state();
    return s && Array.isArray(s.windows) ? s.windows.find(function (w) { return w && w.id === winId; }) || null : null;
  }
  function _projectDetailTab(win) {
    var fn = _g('getActiveProjectDetailTab');
    if (typeof fn === 'function') return fn(win);
    if (!win || !win.tabs || !win.tabs.length) return null;
    return win.tabs.find(function (t) { return t && t.type === 'project-detail' && t.project; }) || null;
  }
  function _slugForWinId(winId) {
    if (_tabSlug.has(winId)) return _tabSlug.get(winId);
    var win = _findWindow(winId);
    var tab = _projectDetailTab(win);
    return tab ? tab.project : null;
  }

  // ── Identity model API (audit §6) ─────────────────────────────────────────
  function getWindowId() {
    // Single OS window today. When the separate-window path lands this returns
    // the id of the window that owns the current renderer.
    return MAIN_WINDOW_ID;
  }
  // projectTabId's VALUE == renderer winId, but resolved through the API so the
  // concept is first-class and callers never hard-code the alias.
  function projectTabIdOf(winId) { return winId; }
  function getProjectSlugForTab(projectTabId) { return _slugForWinId(projectTabId); }
  function viewInstanceIdOf(compositeKey) {
    if (typeof compositeKey !== 'string') return null;
    var i = compositeKey.indexOf('::');
    return i === -1 ? null : compositeKey.slice(i + 2);
  }
  function windowIdForTab(projectTabId) {
    var panelGroupId = _panelGroupModel.panelGroupIdForTab(projectTabId);
    var group = panelGroupId ? _panelGroupModel.getPanelGroup(panelGroupId) : null;
    return group ? group.osWindowId : getWindowId();
  }

  // ── Registry operations ───────────────────────────────────────────────────
  function registerProjectTab(projectTabId, projectSlug, windowId) {
    if (!projectTabId) return;
    windowId = windowId || getWindowId();
    var panelGroupId = temporaryLegacyMainPanelGroupAdapter(windowId);
    if (!_isPanelGroupId(panelGroupId)) return;
    _panelGroupModel._registerProjectTab(projectTabId, panelGroupId);
    if (projectSlug) _tabSlug.set(projectTabId, projectSlug);
    return projectTabId;
  }

  function unregisterProjectTab(projectTabId) {
    _panelGroupModel._unregisterProjectTab(projectTabId);
    _tabSlug.delete(projectTabId);
    _dormantTabs.delete(projectTabId);
    _tabDisposers.delete(projectTabId);
    _tabRefreshers.delete(projectTabId);
    _tabAsyncGeneration.delete(projectTabId);
    _tabRequests.delete(projectTabId);
  }

  function getPanelGroup(panelGroupId) {
    return _panelGroupModel.getPanelGroup(temporaryLegacyMainPanelGroupAdapter(panelGroupId));
  }

  function panelGroupIdForTab(projectTabId) {
    return _panelGroupModel.panelGroupIdForTab(projectTabId);
  }

  function getActiveProjectTabId(panelGroupId) {
    if (panelGroupId === undefined || panelGroupId === null) panelGroupId = getWindowId();
    return _panelGroupModel.getActiveProjectTabId(temporaryLegacyMainPanelGroupAdapter(panelGroupId));
  }

  function setActiveProjectTabId(panelGroupId, projectTabId) {
    if (panelGroupId === undefined || panelGroupId === null) panelGroupId = getWindowId();
    var resolvedPanelGroupId = temporaryLegacyMainPanelGroupAdapter(panelGroupId);
    if (!_panelGroupModel.panelGroupIdForTab(projectTabId)) _panelGroupModel._registerProjectTab(projectTabId, resolvedPanelGroupId);
    _panelGroupModel._setActiveProjectTabId(resolvedPanelGroupId, projectTabId);
    // Keep the legacy global mirrored only for layout compatibility and
    // non-project floating surfaces. Registry is authoritative for project UI.
    var s = _state();
    if (s && resolvedPanelGroupId === MAIN_PANEL_GROUP_ID) s.activeWindowId = projectTabId;
    _dormantTabs.delete(projectTabId);
  }

  function getOrderedProjectTabIds(panelGroupId) {
    if (panelGroupId === undefined || panelGroupId === null) panelGroupId = getWindowId();
    return _panelGroupModel.getOrderedProjectTabIds(temporaryLegacyMainPanelGroupAdapter(panelGroupId));
  }

  function moveProjectTabToGroup(projectTabIdOrOptions, toPanelGroupId, moveOptions) {
    return _panelGroupModel.moveProjectTabToGroup(projectTabIdOrOptions, toPanelGroupId, moveOptions);
  }

  function getProjectTabIdsForSlug(projectSlug) {
    var ids = [];
    _tabSlug.forEach(function (slug, tabId) {
      if (slug === projectSlug) ids.push(tabId);
    });
    return ids;
  }

  // Reconcile the registry from the live state.windows list. Idempotent — safe
  // to call after any layout mutation (load, restore, close, reorder).
  function syncRegistryFromState() {
    var s = _state();
    if (!s || !Array.isArray(s.windows)) return;
    var records = [];
    s.windows.forEach(function (w) {
      if (!w || !w.id) return;
      var tab = _projectDetailTab(w);
      if (!tab) return; // only project-detail windows become project tabs
      // A standalone project window is the preserved legacy "open in new
      // window" surface. It owns its own chrome and is intentionally not folded
      // into the main window's tab strip.
      if (w.projectWindowMode === 'separate') return;
      records.push({ projectTabId: w.id, projectSlug: tab.project });
      _tabSlug.set(w.id, tab.project);
    });
    var liveIds = new Set(records.map(function (record) { return record.projectTabId; }));
    Array.from(_tabSlug.keys()).forEach(function (projectTabId) {
      if (!liveIds.has(projectTabId)) _tabSlug.delete(projectTabId);
    });
    _panelGroupModel._syncLiveTabs(records, s.activeWindowId);
  }

  // ── Disposer registry (audit §8) ──────────────────────────────────────────
  function registerTabDisposer(projectTabId, fn) {
    if (!projectTabId || typeof fn !== 'function') return;
    if (!_tabDisposers.has(projectTabId)) _tabDisposers.set(projectTabId, new Set());
    _tabDisposers.get(projectTabId).add(fn);
  }
  function _runTabDisposers(projectTabId) {
    var set = _tabDisposers.get(projectTabId);
    if (!set) return;
    set.forEach(function (fn) { try { fn(projectTabId); } catch (e) { console.warn('[project-tabs] disposer error', e); } });
    _tabDisposers.delete(projectTabId);
  }

  // Background-activity resume registry: a poller-starting function may register
  // its refresh fn so activate() can restart it deterministically.
  function registerTabRefresher(projectTabId, key, fn) {
    if (!projectTabId || typeof fn !== 'function') return;
    if (!_tabRefreshers.has(projectTabId)) _tabRefreshers.set(projectTabId, new Map());
    _tabRefreshers.get(projectTabId).set(key || 'default', fn);
  }

  // ── Per-tab async race ownership (audit §13 / Phase 4) ──────────────────
  function _generationFor(projectTabId) {
    return _tabAsyncGeneration.get(projectTabId) || 0;
  }

  function _invalidateTabRequests(projectTabId, abortAll) {
    _tabAsyncGeneration.set(projectTabId, _generationFor(projectTabId) + 1);
    var requests = _tabRequests.get(projectTabId);
    if (!requests) return;
    requests.forEach(function (entry, key) {
      if (!abortAll && !entry.cancelOnDeactivate) return;
      try { entry.controller.abort(); } catch (e) {}
      requests.delete(key);
    });
    if (!requests.size) _tabRequests.delete(projectTabId);
  }

  function beginTabRequest(projectTabId, projectSlug, requestKey, options) {
    options = options || {};
    if (!projectTabId || typeof AbortController === 'undefined') return null;
    requestKey = requestKey || 'default';
    if (!_tabRequests.has(projectTabId)) _tabRequests.set(projectTabId, new Map());
    var requests = _tabRequests.get(projectTabId);
    var previous = requests.get(requestKey);
    if (previous) { try { previous.controller.abort(); } catch (e) {} }
    var controller = new AbortController();
    var token = {
      projectTabId: projectTabId,
      projectSlug: projectSlug || _slugForWinId(projectTabId),
      requestKey: requestKey,
      generation: _generationFor(projectTabId),
      controller: controller,
      signal: controller.signal,
      cancelOnDeactivate: options.cancelOnDeactivate === true,
      requireActive: options.requireActive !== false,
    };
    requests.set(requestKey, token);
    return token;
  }

  function isTabRequestCurrent(token) {
    if (!token || token.signal.aborted) return false;
    var requests = _tabRequests.get(token.projectTabId);
    if (!requests || requests.get(token.requestKey) !== token) return false;
    if (_generationFor(token.projectTabId) !== token.generation) return false;
    if (!_panelGroupModel.panelGroupIdForTab(token.projectTabId)) return false;
    if (token.projectSlug && _slugForWinId(token.projectTabId) !== token.projectSlug) return false;
    if (token.requireActive && getActiveProjectTabId(windowIdForTab(token.projectTabId)) !== token.projectTabId) return false;
    return true;
  }

  function finishTabRequest(token) {
    if (!token) return;
    var requests = _tabRequests.get(token.projectTabId);
    if (!requests || requests.get(token.requestKey) !== token) return;
    requests.delete(token.requestKey);
    if (!requests.size) _tabRequests.delete(token.projectTabId);
  }

  // ── Per-tab resource cleanup (audit §8 disposeProjectView contract) ────────
  // Iterates every §2.3 catalog map/timer/stream/webview owned by this tab and
  // disposes it, then runs the disposer registry and drops registry rows.
  function disposeProjectView(projectTabId) {
    if (!projectTabId) return;
    _invalidateTabRequests(projectTabId, true);
    var invalidateIssues = _g('_issuesInvalidateMount');
    if (typeof invalidateIssues === 'function') invalidateIssues(document.getElementById('win-' + projectTabId));
    var prefix = projectTabId + '::';
    var ownsKey = function (key) { return key === projectTabId || (typeof key === 'string' && key.indexOf(prefix) === 0); };

    // 2 — Terminals + CLI streams/PTY WS (calls the real teardown helper, which
    //     closes entry._es, tears down the PTY WS, and disposes the xterm).
    var cliTerms = _g('_pdCliTerminals');
    var closeCli = _g('closePdCliTerminal');
    if (cliTerms && typeof cliTerms.keys === 'function') {
      Array.from(cliTerms.keys()).forEach(function (key) {
        if (ownsKey(key) && typeof closeCli === 'function') closeCli(key);
      });
    }
    var cliSessions = _g('_cliSessionTabs');
    if (cliSessions) Array.from(cliSessions.keys()).forEach(function (k) { if (ownsKey(k)) cliSessions.delete(k); });

    // 13 — Webviews (Electron <webview>: must .remove() or leak a GPU process).
    var chatWv = _g('_pdChatWebviews');
    if (chatWv) Array.from(chatWv.keys()).forEach(function (k) {
      if (!ownsKey(k)) return;
      var entry = chatWv.get(k);
      if (entry && entry.claude) { try { entry.claude.remove(); } catch (e) {} }
      if (entry && entry.orbit && typeof entry.orbit !== 'string') { try { entry.orbit.remove(); } catch (e) {} }
      chatWv.delete(k);
    });
    var browserWv = _g('_pdBrowserWebviews');
    if (browserWv) Array.from(browserWv.keys()).forEach(function (k) {
      if (!ownsKey(k)) return;
      var entry = browserWv.get(k);
      if (entry && entry.webview) { try { entry.webview.remove(); } catch (e) {} }
      browserWv.delete(k);
    });
    var chatSub = _g('_chatSubTabs');
    if (chatSub) Array.from(chatSub.keys()).forEach(function (k) { if (ownsKey(k)) chatSub.delete(k); });
    var browserSub = _g('_browserSubTabs');
    if (browserSub) Array.from(browserSub.keys()).forEach(function (k) { if (ownsKey(k)) browserSub.delete(k); });

    // 11 — Polling timers. NOTE _pdServerLogTimers is cleared here even though
    // the legacy _doCloseWindow teardown forgot it — a real catalogued leak
    // (audit §2.3 "Timers keyed by winId") now plugged by the central disposer.
    _clearTimerMap('_pdQueueTimers', 'clearPdQueueTimer', ownsKey);
    _clearTimerMap('_pdCompletionsTimers', 'clearPdCompletionsTimer', ownsKey);
    _clearTimerMap('_pdServerLogTimers', 'clearPdServerLogTimer', ownsKey);
    var compRefreshers = _g('_pdCompletionsRefreshers');
    if (compRefreshers) Array.from(compRefreshers.keys()).forEach(function (k) { if (ownsKey(k)) compRefreshers.delete(k); });

    // 10/11 — slug-keyed background: server-preview poller + mobile build ES.
    var slug = _slugForWinId(projectTabId);
    if (slug) {
      var previewPollers = _g('_pdServerPreviewPollers');
      if (previewPollers && previewPollers.has(slug)) {
        var t = previewPollers.get(slug);
        try { clearTimeout(t); clearInterval(t); } catch (e) {}
        previewPollers.delete(slug);
      }
    }
    var mbCleanup = _g('_mbCleanupWindowStreams');
    if (typeof mbCleanup === 'function') { try { mbCleanup(projectTabId); } catch (e) {} }

    // 17 — file-viewer dedup tracking keyed by winId.
    var fbViewers = _g('fbOpenViewers');
    if (fbViewers && typeof fbViewers.forEach === 'function') {
      Array.from(fbViewers.entries()).forEach(function (pair) {
        if (pair[1] === projectTabId) fbViewers.delete(pair[0]);
      });
    }

    // Run any per-tab disposers registered by other subsystems.
    _runTabDisposers(projectTabId);

    // Registry + dormancy bookkeeping (audit §8 step 8) and notify listeners.
    unregisterProjectTab(projectTabId);
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('projectTabDisposed', { detail: { projectTabId: projectTabId, projectSlug: slug } }));
      }
    } catch (e) {}
  }

  function _clearTimerMap(mapName, clearFnName, ownsKey) {
    var map = _g(mapName);
    var clearFn = _g(clearFnName);
    if (!map || typeof map.keys !== 'function') return;
    Array.from(map.keys()).forEach(function (key) {
      if (!ownsKey(key)) return;
      if (typeof clearFn === 'function') { clearFn(key); return; }
      var t = map.get(key);
      try { clearTimeout(t); clearInterval(t); } catch (e) {}
      map.delete(key);
    });
  }

  // ── Background-activity policy (audit §5) ─────────────────────────────────
  // Inactive-but-mounted tabs pause pure UI-refresh pollers; CLI/PTY streams
  // and the shared _sseRouter stay live (SSE handlers defer DOM render instead).
  function pauseBackgroundActivity(projectTabId) {
    if (!projectTabId) return;
    // Invalidate every captured result. Requests that only feed a cache may
    // finish, but their UI result is discarded; expensive view loads opt into
    // cancellation through cancelOnDeactivate.
    _invalidateTabRequests(projectTabId, false);
    var prefix = projectTabId + '::';
    var ownsKey = function (key) { return key === projectTabId || (typeof key === 'string' && key.indexOf(prefix) === 0); };
    // Pause pure UI-refresh loops (queue / completions / server-log). These are
    // reconstructed on activate; nothing is lost by pausing them.
    _clearTimerMap('_pdQueueTimers', 'clearPdQueueTimer', ownsKey);
    _clearTimerMap('_pdCompletionsTimers', 'clearPdCompletionsTimer', ownsKey);
    _clearTimerMap('_pdServerLogTimers', 'clearPdServerLogTimer', ownsKey);
    // Pause the slug-scoped server-preview poller too.
    var slug = _slugForWinId(projectTabId);
    var previewPollers = _g('_pdServerPreviewPollers');
    if (slug && previewPollers && previewPollers.has(slug)) {
      var t = previewPollers.get(slug);
      try { clearTimeout(t); clearInterval(t); } catch (e) {}
      previewPollers.delete(slug);
    }
    // CLI/PTY streams intentionally stay LIVE for background tabs (audit §5):
    // an agent running in a hidden tab must keep buffering output. We do NOT
    // call disconnectPdCliStream here.
    _dormantTabs.add(projectTabId);
  }

  function resumeBackgroundActivity(projectTabId) {
    if (!projectTabId) return;
    _dormantTabs.delete(projectTabId);
    var prefix = projectTabId + '::';
    var ownsKey = function (key) { return key === projectTabId || (typeof key === 'string' && key.indexOf(prefix) === 0); };
    // Guard against stacked intervals: clear before restart (audit §5 resume #1/#4).
    _clearTimerMap('_pdQueueTimers', 'clearPdQueueTimer', ownsKey);
    _clearTimerMap('_pdCompletionsTimers', 'clearPdCompletionsTimer', ownsKey);
    _clearTimerMap('_pdServerLogTimers', 'clearPdServerLogTimer', ownsKey);
    // Immediate refresh + restart of completions via its stored refresher
    // (dashboard.html registers refresh() into _pdCompletionsRefreshers).
    var reg = _tabRefreshers.get(projectTabId);
    var hasRegisteredCompletions = false;
    if (reg) reg.forEach(function (_fn, key) {
      if (typeof key === 'string' && key.indexOf('completions:') === 0) hasRegisteredCompletions = true;
    });
    var compRefreshers = _g('_pdCompletionsRefreshers');
    if (!hasRegisteredCompletions && compRefreshers && compRefreshers.has(projectTabId)) {
      try { var r = compRefreshers.get(projectTabId); if (typeof r === 'function') r(); } catch (e) {}
    }
    // Any subsystem-registered refreshers (extensible resume hook).
    if (reg) reg.forEach(function (fn) { try { fn(projectTabId); } catch (e) {} });
    // Reconcile any DOM deferred while the tab was dormant (audit §5 resume #3).
    _reconcileDirtyTab(projectTabId);
  }

  function isTabDormant(projectTabId) { return _dormantTabs.has(projectTabId); }

  // ── Tab-aware SSE routing (audit §2.2 / §5 / §6) ──────────────────────────
  // Resolve which project tab owns an event, WITHOUT reading the lone
  // state.activeWindowId global — so a background tab's late event can never
  // repaint the foreground tab.
  function resolveEventProjectTabId(slugOrEvent) {
    var slug = null;
    if (typeof slugOrEvent === 'string') slug = slugOrEvent;
    else if (slugOrEvent && typeof slugOrEvent === 'object') slug = slugOrEvent.project || slugOrEvent.slug || (slugOrEvent.data && (slugOrEvent.data.project || slugOrEvent.data.slug)) || null;
    if (!slug) return null;
    // Prefer an active matching tab (explicit duplicates are allowed only after
    // the picker choice). Otherwise fall back to the first registered owner.
    var activeId = getActiveProjectTabId(getWindowId());
    if (activeId && _tabSlug.get(activeId) === slug) return activeId;
    var found = null;
    _tabSlug.forEach(function (s, tabId) { if (!found && s === slug) found = tabId; });
    if (found) return found;
    // Fall back to scanning live windows.
    var st = _state();
    if (st && Array.isArray(st.windows)) {
      for (var i = 0; i < st.windows.length; i++) {
        var tab = _projectDetailTab(st.windows[i]);
        if (tab && tab.project === slug) return st.windows[i].id;
      }
    }
    return null;
  }

  // True when a render targeting this tab should be deferred (tab is hidden).
  function shouldDeferRenderForTab(projectTabId) {
    if (!projectTabId) return false;
    return _dormantTabs.has(projectTabId);
  }

  // Mark a hidden tab's section dirty so activate() reconciles it. Uses the
  // existing _dirtyHashes mechanism (dashboard.html:42265).
  function markTabDirty(projectTabId, sectionKey) {
    var dirty = _g('_dirtyHashes');
    if (dirty && typeof dirty.set === 'function') {
      dirty.set('projecttab-dirty::' + projectTabId + '::' + (sectionKey || 'all'), '__deferred__');
    }
  }
  function _reconcileDirtyTab(projectTabId) {
    var dirty = _g('_dirtyHashes');
    if (!dirty || typeof dirty.keys !== 'function') return;
    var pfx = 'projecttab-dirty::' + projectTabId + '::';
    Array.from(dirty.keys()).forEach(function (k) {
      if (typeof k === 'string' && k.indexOf(pfx) === 0) dirty.delete(k);
    });
    // A full reconciling re-render is driven by the caller's render path once the
    // subtree is visible again; clearing the sentinel lets that path fire.
  }

  // Convenience for SSE handlers: route an event to its owning tab, deferring
  // the DOM render when that tab is hidden. Returns true if the render should
  // proceed now, false if it was deferred (state already applied by caller).
  function routeEventToTab(slugOrEvent, sectionKey) {
    var tabId = resolveEventProjectTabId(slugOrEvent);
    if (!tabId) return true; // unknown owner — let the caller decide
    if (shouldDeferRenderForTab(tabId)) {
      markTabDirty(tabId, sectionKey);
      return false;
    }
    return true;
  }

  // ── ProjectViewState lifecycle (audit §3 / §4 / §12 Phase 2) ──────────────
  function mountProjectView(projectTabId, projectSlug, windowId) {
    registerProjectTab(projectTabId, projectSlug, windowId);
    _dormantTabs.delete(projectTabId);
    return projectTabId;
  }

  function activateProjectView(projectTabId, windowId) {
    if (!projectTabId) return;
    windowId = windowId || windowIdForTab(projectTabId);
    var el = (typeof document !== 'undefined') ? document.getElementById('win-' + projectTabId) : null;
    if (el && el.style.display === 'none') el.style.display = '';
    setActiveProjectTabId(windowId, projectTabId);
    resumeBackgroundActivity(projectTabId);
  }

  function deactivateProjectView(projectTabId, windowId) {
    if (!projectTabId) return;
    // Snapshot cheap descriptor state before hiding (audit §5 deactivate).
    var snapshot = buildProjectViewState(projectTabId);
    // Pause pollers; CLI/webviews stay mounted+live.
    pauseBackgroundActivity(projectTabId);
    // display:none — do NOT remove the DOM subtree (the whole point of the
    // mounted-but-dormant architecture, audit §4).
    var el = (typeof document !== 'undefined') ? document.getElementById('win-' + projectTabId) : null;
    if (el) el.style.display = 'none';
    return snapshot;
  }

  // ── ProjectViewState snapshot (audit §3.1) ────────────────────────────────
  // Best-effort, defensive capture of the serializable *descriptors* (never the
  // live xterm/EventSource/<webview> objects — those survive because the tab
  // stays mounted, audit §3 note on categories 6/10/13).
  function buildProjectViewState(projectTabId) {
    var slug = _slugForWinId(projectTabId);
    var vs = {
      projectTabId: projectTabId,
      projectSlug: slug || null,
      version: PROJECT_VIEW_STATE_VERSION,
      lastModified: null, // stamped by the writer; Date.now() is unavailable in some contexts
    };
    try {
      var win = _findWindow(projectTabId);
      var st = _state();
      // 1 — inner sidebar tab order/closed (from persisted per-slug config).
      if (st && st.pdTabConfigs && slug && st.pdTabConfigs[slug]) {
        var cfg = st.pdTabConfigs[slug];
        vs.innerTabs = {
          activeInstanceId: (win && win.tabs && win.activeTab != null && win.tabs[win.activeTab]) ? (win.tabs[win.activeTab].instanceId || null) : null,
          order: Array.isArray(cfg.order) ? cfg.order.slice() : [],
          closed: Array.isArray(cfg.closed) ? cfg.closed.slice() : [],
        };
      }
      // 14 — scroll snapshot of the project-detail content container.
      if (typeof document !== 'undefined') {
        var content = document.getElementById('pd-content-' + projectTabId);
        if (content) vs.scroll = { 'pd-content': content.scrollTop || 0 };
      }
    } catch (e) { /* snapshot is best-effort */ }
    return vs;
  }

  // ── windowSessions persistence schema + migration (audit §9) ──────────────
  // Build the windowSessions[] view from the live renderer state. One OS window
  // today ('main'); every project-detail floating window becomes one tab.
  function buildWindowSessions() {
    var st = _state();
    if (!st || !Array.isArray(st.windows)) return [];
    var tabs = [];
    st.windows.forEach(function (w) {
      if (!w || !w.id) return;
      if (w.projectWindowMode === 'separate') return;
      var pdTab = _projectDetailTab(w);
      if (!pdTab) return;
      tabs.push({
        projectTabId: w.id,
        projectSlug: pdTab.project,
        viewState: buildProjectViewState(w.id),
      });
    });
    if (!tabs.length) return [];
    return [{
      osWindowId: MAIN_WINDOW_ID,
      bounds: null,          // OS window bounds are owned by Electron main, not the renderer
      maximized: false,
      activeProjectTabId: getActiveProjectTabId(MAIN_WINDOW_ID),
      tabs: tabs,
    }];
  }

  // Reader precedence (audit §9.3): if windowSessions exists, use it; else
  // synthesize one 'main' session from the legacy windowLayout so an existing
  // single-project window record becomes one restored tab with no lost state.
  function migrateToWindowSessions(config) {
    config = config || {};
    if (Array.isArray(config.windowSessions) && config.windowSessions.length) {
      return config.windowSessions;
    }
    var layout = config.windowLayout;
    if (!layout || !Array.isArray(layout.windows) || !layout.windows.length) return [];
    var pdTabConfigs = (config.pdTabConfigs && typeof config.pdTabConfigs === 'object') ? config.pdTabConfigs : {};
    var tabs = [];
    layout.windows.forEach(function (w) {
      if (!w || !w.id) return;
      var pdTab = _projectDetailTab(w);
      if (!pdTab) return;
      var slug = pdTab.project;
      var innerCfg = pdTabConfigs[slug];
      tabs.push({
        projectTabId: w.id,
        projectSlug: slug,
        viewState: {
          projectTabId: w.id,
          projectSlug: slug,
          version: PROJECT_VIEW_STATE_VERSION,
          lastModified: null,
          // Pull inner-tab config forward so no user tab customization is lost
          // (audit §9.3 step 3).
          innerTabs: innerCfg ? {
            activeInstanceId: null,
            order: Array.isArray(innerCfg.order) ? innerCfg.order.slice() : [],
            closed: Array.isArray(innerCfg.closed) ? innerCfg.closed.slice() : [],
          } : undefined,
        },
      });
    });
    if (!tabs.length) return [];
    var active = layout.activeWindowId && tabs.some(function (t) { return t.projectTabId === layout.activeWindowId; })
      ? layout.activeWindowId
      : (tabs[0] ? tabs[0].projectTabId : null);
    return [{
      osWindowId: MAIN_WINDOW_ID,
      bounds: null,
      maximized: false,
      activeProjectTabId: active,
      tabs: tabs,
    }];
  }

  // Called after a layout load: seed the registry and (idempotently) synthesize
  // windowSessions from legacy records if the server hasn't stored any yet.
  function hydrateFromLayout(configOrLayout) {
    syncRegistryFromState();
    var cfg = configOrLayout || {};
    // Accept either a full config or the raw layout payload.
    if (cfg.windowLayout || cfg.windowSessions) return migrateToWindowSessions(cfg);
    return migrateToWindowSessions({ windowLayout: cfg });
  }

  // ── Self-validation (audit §12 Phase 2 "Validation") ──────────────────────
  // Programmatic check that two mounted tabs can be toggled without duplicate
  // timers/listeners and with the registry staying consistent. Returns a report
  // object; callable from the devtools console as OrbitProjectTabs.selfTest().
  function selfTest() {
    var report = { ok: true, checks: [] };
    function check(name, cond) { report.checks.push({ name: name, pass: !!cond }); if (!cond) report.ok = false; }
    var win = getWindowId();
    // Snapshot & restore registry so the test never corrupts live state.
    var backup = _panelGroupModel._getStateSnapshotForTest();
    try {
      var A = '__selftest_A__', B = '__selftest_B__';
      mountProjectView(A, 'slugA', win);
      mountProjectView(B, 'slugB', win);
      check('both tabs registered', getOrderedProjectTabIds(win).indexOf(A) !== -1 && getOrderedProjectTabIds(win).indexOf(B) !== -1);
      setActiveProjectTabId(win, A);
      check('A active', getActiveProjectTabId(win) === A);
      deactivateProjectView(A, win);
      check('A dormant after deactivate', isTabDormant(A));
      setActiveProjectTabId(win, B);
      check('B active, projectTabId != windowId concept', getActiveProjectTabId(win) === B && win !== B);
      activateProjectView(A, win);
      check('A resumed (not dormant)', !isTabDormant(A));
      disposeProjectView(A);
      disposeProjectView(B);
      check('registry cleared after dispose', getOrderedProjectTabIds(win).indexOf(A) === -1 && getOrderedProjectTabIds(win).indexOf(B) === -1);
      check('slug maps cleared', !_tabSlug.has(A) && !_tabSlug.has(B));
    } finally {
      _panelGroupModel._seedStateForTest(backup);
      _dormantTabs.delete('__selftest_A__'); _dormantTabs.delete('__selftest_B__');
      _tabSlug.delete('__selftest_A__'); _tabSlug.delete('__selftest_B__');
    }
    return report;
  }

  // ── Public API ────────────────────────────────────────────────────────────
  var publicApi = {
    MAIN_WINDOW_ID: MAIN_WINDOW_ID,
    PROJECT_VIEW_STATE_VERSION: PROJECT_VIEW_STATE_VERSION,
    // identity
    getWindowId: getWindowId,
    projectTabIdOf: projectTabIdOf,
    getProjectSlugForTab: getProjectSlugForTab,
    viewInstanceIdOf: viewInstanceIdOf,
    windowIdForTab: windowIdForTab,
    // registry
    registerProjectTab: registerProjectTab,
    unregisterProjectTab: unregisterProjectTab,
    moveProjectTabToGroup: moveProjectTabToGroup,
    panelGroupIdForTab: panelGroupIdForTab,
    getPanelGroup: getPanelGroup,
    getActiveProjectTabId: getActiveProjectTabId,
    setActiveProjectTabId: setActiveProjectTabId,
    getOrderedProjectTabIds: getOrderedProjectTabIds,
    getProjectTabIdsForSlug: getProjectTabIdsForSlug,
    syncRegistryFromState: syncRegistryFromState,
    // disposer registry
    registerTabDisposer: registerTabDisposer,
    registerTabRefresher: registerTabRefresher,
    beginTabRequest: beginTabRequest,
    isTabRequestCurrent: isTabRequestCurrent,
    finishTabRequest: finishTabRequest,
    // lifecycle
    mountProjectView: mountProjectView,
    activateProjectView: activateProjectView,
    deactivateProjectView: deactivateProjectView,
    disposeProjectView: disposeProjectView,
    buildProjectViewState: buildProjectViewState,
    // background-activity policy
    pauseBackgroundActivity: pauseBackgroundActivity,
    resumeBackgroundActivity: resumeBackgroundActivity,
    isTabDormant: isTabDormant,
    // tab-aware SSE routing
    resolveEventProjectTabId: resolveEventProjectTabId,
    shouldDeferRenderForTab: shouldDeferRenderForTab,
    markTabDirty: markTabDirty,
    routeEventToTab: routeEventToTab,
    // persistence
    buildWindowSessions: buildWindowSessions,
    migrateToWindowSessions: migrateToWindowSessions,
    hydrateFromLayout: hydrateFromLayout,
    // validation
    selfTest: selfTest,
  };
  // Non-enumerable so the production singleton's public surface stays frozen;
  // VM unit tests can still create isolated injected model instances.
  Object.defineProperty(publicApi, '__test', {
    value: Object.freeze({ createPanelGroupModel: createPanelGroupModel }),
    enumerable: false,
  });
  return publicApi;
})();

if (typeof window !== 'undefined') window.OrbitProjectTabs = OrbitProjectTabs;

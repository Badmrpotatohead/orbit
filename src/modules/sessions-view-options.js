(function installOrbitSessionsView(root) {
  'use strict';

  // ════════════════════════════════════════════════════════════════════════════
  // Sessions list — View options (#7927b)
  //
  // ONE set of options for both places a Sessions list is drawn: the Sessions
  // workspace rail in the main window and the Sessions tab in the Apollo window. They
  // are persisted once per user under one localStorage key. Both windows load the
  // same origin, so the `storage` event carries a change made in one to the other —
  // the two surfaces cannot disagree about how the list is arranged.
  //
  // Defaults (first value of each): Group by Project — so the rail matches the Apollo
  // Sessions tab and #7825's project partition — Color Project, Rows Cards, Density
  // Regular. The design handoff defaulted to State grouping; the prompt settled it.
  //
  // DOM-free: the options, the row state and the grouping are testable without a
  // browser. The markup lives with the rest of the workspace in sessions-workspace.js.
  // ════════════════════════════════════════════════════════════════════════════

  const STORAGE_KEY = 'orbit-sessions-view';
  const OPTIONS = Object.freeze({
    groupBy: Object.freeze(['project', 'state']),
    color: Object.freeze(['project', 'state']),
    rows: Object.freeze(['cards', 'list']),
    density: Object.freeze(['regular', 'compact']),
  });
  const OPTION_LABELS = Object.freeze({ groupBy: 'Group by', color: 'Color', rows: 'Rows', density: 'Density' });
  const VALUE_LABELS = Object.freeze({
    project: 'Project', state: 'State', cards: 'Cards', list: 'List', regular: 'Regular', compact: 'Compact',
  });
  const DEFAULTS = Object.freeze(Object.fromEntries(Object.entries(OPTIONS).map(([key, values]) => [key, values[0]])));

  const STATE_ORDER = Object.freeze(['needs', 'working', 'idle', 'ended']);
  const STATE_LABELS = Object.freeze({ needs: 'Needs you', working: 'Working', idle: 'Idle', ended: 'Ended' });

  function normalize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const result = {};
    for (const [key, values] of Object.entries(OPTIONS)) {
      result[key] = values.includes(source[key]) ? source[key] : DEFAULTS[key];
    }
    return result;
  }

  function load(storage) {
    try { return normalize(JSON.parse(storage?.getItem?.(STORAGE_KEY) || 'null')); } catch { return normalize(null); }
  }

  function save(storage, value) {
    const options = normalize(value);
    try { storage?.setItem?.(STORAGE_KEY, JSON.stringify(options)); } catch { /* memory-only fallback */ }
    return options;
  }

  function setOption(value, key, next) {
    const options = normalize(value);
    if (!Object.prototype.hasOwnProperty.call(OPTIONS, key) || !OPTIONS[key].includes(next)) return options;
    return { ...options, [key]: next };
  }

  function isDefault(value) {
    const options = normalize(value);
    return Object.keys(OPTIONS).every(key => options[key] === DEFAULTS[key]);
  }

  /** Same running rule as the Apollo sidebar's `_apolloAgentSessionRowIsRunning`. */
  function isRunning(row) {
    if (!row) return false;
    const processState = String(row.processState || row.process_state || row.process?.state || '').toLowerCase();
    if (['ended', 'failed', 'stopped', 'not_started'].includes(processState)
      || row.endedAt || row.ended_at || row.alive === false || row.grade === 'ended') return false;
    if (['running', 'starting', 'launching', 'ending'].includes(processState)) return true;
    return row.alive === true || row.grade === 'live' || row.grade === 'needs-you';
  }

  /**
   * needs → a permission ask is waiting, or the Needs You inventory names this Session.
   * working → a structured Session between a delivered message and the agent's RESULT.
   * idle → running and waiting for the user. ended → not running.
   */
  function rowState(row) {
    if (!isRunning(row)) return 'ended';
    if (row.grade === 'needs-you' || Number(row.pendingAsks?.count) > 0) return 'needs';
    if (row.turnState === 'working') return 'working';
    return 'idle';
  }

  /** The card's single status line, from live facts only. */
  function statusLine(row) {
    const state = rowState(row);
    if (state === 'needs') {
      const count = Number(row.pendingAsks?.count) || 0;
      const first = row.pendingAsks?.first;
      if (count > 0) {
        const what = first ? `Permission: ${first}` : 'Permission requested';
        return { tone: 'needs', text: count > 1 ? `${what} (+${count - 1} more)` : what };
      }
      return { tone: 'needs', text: 'Needs you in the Pipeline' };
    }
    if (state === 'working') return { tone: 'working', text: 'Working…' };
    if (row.lastAgentText) return { tone: state, text: String(row.lastAgentText) };
    if (row.channelMode === 'pty') return { tone: state, text: state === 'ended' ? 'Terminal session ended' : 'Terminal session' };
    return { tone: state, text: state === 'ended' ? 'Ended' : 'Waiting for you' };
  }

  /** "now", "4m", "3h", "2d" from an ISO string or epoch ms. Null when unknown. */
  function formatAge(at, now = Date.now()) {
    const when = typeof at === 'number' ? at : Date.parse(String(at || ''));
    if (!Number.isFinite(when)) return null;
    const seconds = Math.max(0, Math.floor((now - when) / 1000));
    if (seconds < 60) return 'now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  }

  /**
   * Arrange rows into sections. `project` keeps the Sessions tab's partition (one
   * section per project, sorted by label); `state` gives NEEDS YOU → WORKING → IDLE →
   * ENDED and omits an empty section rather than drawing a heading over nothing.
   */
  function groupRows(rows, groupBy, { projectLabel } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    if (groupBy === 'state') {
      return STATE_ORDER.map(state => ({
        key: `state:${state}`, kind: 'state', state, label: STATE_LABELS[state],
        rows: list.filter(row => rowState(row) === state),
      })).filter(section => section.rows.length);
    }
    const sections = new Map();
    for (const row of list) {
      const key = row.projectKey || row.workspacePath || `session:${row.id}`;
      if (!sections.has(key)) {
        const label = row.project || row.workspacePath || key;
        sections.set(key, {
          key: `project:${encodeURIComponent(key)}`, kind: 'project', projectKey: key,
          label: typeof projectLabel === 'function' ? projectLabel(label) : label, fullLabel: label, rows: [],
        });
      }
      sections.get(key).rows.push(row);
    }
    return [...sections.values()].sort((left, right) => String(left.label).localeCompare(String(right.label)));
  }

  root.OrbitSessionsView = Object.freeze({
    STORAGE_KEY,
    OPTIONS,
    OPTION_LABELS,
    VALUE_LABELS,
    DEFAULTS,
    STATE_ORDER,
    STATE_LABELS,
    normalize,
    load,
    save,
    setOption,
    isDefault,
    isRunning,
    rowState,
    statusLine,
    formatAge,
    groupRows,
  });
}(typeof globalThis !== 'undefined' ? globalThis : window));

// #7927b — the shared Sessions View options: defaults, persistence once per user,
// reset, and the grouping both the workspace rail and the Apollo Sessions tab draw.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/sessions-view-options.js', import.meta.url), 'utf8');
const workspace = readFileSync(new URL('../src/modules/sessions-workspace.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function loadView() {
  const sandbox = {};
  vm.runInNewContext(source, sandbox);
  return sandbox.OrbitSessionsView;
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

const V = loadView();

describe('options', () => {
  it('defaults: Group by Project, Color Project, Rows Cards, Density Regular', () => {
    assert.deepEqual({ ...V.DEFAULTS }, { groupBy: 'project', color: 'project', rows: 'cards', density: 'regular' });
    assert.deepEqual([...V.OPTIONS.groupBy], ['project', 'state']);
    assert.deepEqual([...V.OPTIONS.color], ['project', 'state']);
    assert.deepEqual([...V.OPTIONS.rows], ['cards', 'list']);
    assert.deepEqual([...V.OPTIONS.density], ['regular', 'compact']);
    assert.equal(V.isDefault(V.load(memoryStorage())), true);
  });

  it('each toggle persists across a reload and Reset restores all four', () => {
    const storage = memoryStorage();
    let options = V.load(storage);
    for (const [key, value] of [['groupBy', 'state'], ['color', 'state'], ['rows', 'list'], ['density', 'compact']]) {
      options = V.save(storage, V.setOption(options, key, value));
      // A "reload" is a fresh read of the same per-user key.
      assert.equal(V.load(storage)[key], value);
      assert.equal(V.isDefault(V.load(storage)), false);
    }
    assert.deepEqual({ ...V.load(storage) }, { groupBy: 'state', color: 'state', rows: 'list', density: 'compact' });
    V.save(storage, V.DEFAULTS);
    assert.equal(V.isDefault(V.load(storage)), true);
  });

  it('refuses values outside the closed set and survives corrupt storage', () => {
    assert.equal(V.setOption(V.DEFAULTS, 'groupBy', 'agent').groupBy, 'project');
    assert.equal(V.setOption(V.DEFAULTS, 'nope', 'x').nope, undefined);
    assert.deepEqual({ ...V.load(memoryStorage({ 'orbit-sessions-view': '{oops' })) }, { ...V.DEFAULTS });
    assert.deepEqual({ ...V.load(memoryStorage({ 'orbit-sessions-view': '{"rows":"grid"}' })) }, { ...V.DEFAULTS });
  });
});

const rows = [
  { id: 'w', kind: 'agent', project: 'Orbit', projectKey: 'orbit', processState: 'running', alive: true, grade: 'live', turnState: 'working', channelMode: 'structured' },
  { id: 'n', kind: 'agent', project: 'Orbit', projectKey: 'orbit', processState: 'running', alive: true, grade: 'live', pendingAsks: { count: 2, first: 'Bash' } },
  { id: 'i', kind: 'agent', project: 'Image Studio', projectKey: 'image-studio', processState: 'running', alive: true, grade: 'live', turnState: 'idle', lastAgentText: 'Done — tests pass.' },
  { id: 'e', kind: 'agent', project: 'Image Studio', projectKey: 'image-studio', processState: 'ended', alive: false, grade: 'ended' },
];

describe('row state and the card status line', () => {
  it('needs → working → idle → ended from live facts only', () => {
    assert.deepEqual(rows.map(row => V.rowState(row)), ['working', 'needs', 'idle', 'ended']);
    assert.equal(V.rowState({ processState: 'running', alive: true, grade: 'needs-you' }), 'needs');
  });

  it('status line: Working…, the pending permission, the last agent message', () => {
    assert.deepEqual({ ...V.statusLine(rows[0]) }, { tone: 'working', text: 'Working…' });
    assert.deepEqual({ ...V.statusLine(rows[1]) }, { tone: 'needs', text: 'Permission: Bash (+1 more)' });
    assert.deepEqual({ ...V.statusLine(rows[2]) }, { tone: 'idle', text: 'Done — tests pass.' });
    assert.equal(V.statusLine({ processState: 'running', alive: true, channelMode: 'pty' }).text, 'Terminal session');
  });

  it('ages come from the timestamp, never a constant', () => {
    const now = Date.parse('2026-10-01T12:00:00Z');
    assert.equal(V.formatAge(now - 10_000, now), 'now');
    assert.equal(V.formatAge(now - 4 * 60_000, now), '4m');
    assert.equal(V.formatAge('2026-10-01T09:00:00Z', now), '3h');
    assert.equal(V.formatAge('2026-09-28T12:00:00Z', now), '3d');
    assert.equal(V.formatAge(null, now), null);
  });
});

// groupRows runs inside the vm context, so its arrays carry that realm's prototype;
// spread them into host arrays before a strict deep comparison.
describe('grouping', () => {
  it('Group by Project keeps the Sessions-tab partition, sorted by project label', () => {
    const sections = V.groupRows(rows, 'project', { projectLabel: label => label.toUpperCase() });
    assert.deepEqual([...sections.map(section => section.label)], ['IMAGE STUDIO', 'ORBIT']);
    assert.deepEqual([...sections.map(section => section.key)], ['project:image-studio', 'project:orbit']);
    assert.deepEqual([...sections[1].rows.map(row => row.id)], ['w', 'n']);
  });

  it('Group by State is NEEDS YOU → WORKING → IDLE → ENDED and skips empty sections', () => {
    const sections = V.groupRows(rows, 'state');
    assert.deepEqual([...sections.map(section => section.state)], ['needs', 'working', 'idle', 'ended']);
    assert.deepEqual([...sections.map(section => section.label)], ['Needs you', 'Working', 'Idle', 'Ended']);
    assert.deepEqual([...V.groupRows(rows.slice(2, 3), 'state').map(section => section.state)], ['idle']);
  });
});

describe('one component, two surfaces', () => {
  it('the workspace rail and the Apollo Sessions tab draw through the same renderer and button', () => {
    assert.match(workspace, /function _sessionsListHtml\(rows, \{ scope = 'workspace' \} = \{\}\)/);
    assert.match(workspace, /_sessionsListHtml\(rows, \{ scope: 'workspace' \}\)/);
    assert.match(workspace, /_sessionsViewButtonHtml\('workspace'\)/);
    assert.match(dashboard, /_sessionsListHtml\(sessionRows, \{ scope: 'apollo' \}\)/);
    assert.match(dashboard, /_sessionsViewButtonHtml\('apollo'\)/);
  });

  it('one per-user key, and a change in either window repaints the other', () => {
    assert.equal(V.STORAGE_KEY, 'orbit-sessions-view');
    assert.match(workspace, /OrbitSessionsView\.load\(window\.localStorage\)/);
    assert.match(workspace, /window\.addEventListener\('storage'[\s\S]*?event\.key === OrbitSessionsView\.STORAGE_KEY\) _sessionsViewRepaintAll\(\)/);
  });

  it('the popover offers the four toggles and Reset to default, with an amber dot when changed', () => {
    assert.match(workspace, /Reset to default/);
    assert.match(workspace, /sessions-view-dot/);
    assert.match(workspace, /OrbitSessionsView\.isDefault\(options\)/);
  });
});

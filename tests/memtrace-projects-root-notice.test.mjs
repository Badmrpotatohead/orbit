import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');

test('Memtrace projects-root notice has durable per-set dismissal wiring', () => {
  assert.match(serverSource, /function _memtraceProjectsRootNoticeFingerprint\(projectsRoot, outsideProjects\)/);
  assert.match(serverSource, /memtrace_projects_root_notice_dismissed:\$\{String\(noticeId \|\| ''\)\.trim\(\)\}/);
  assert.match(serverSource, /const projectsRootNotice = _buildMemtraceProjectsRootNotice\(workspaceSettings, outsideProjects\);/);
  assert.match(serverSource, /app\.post\('\/api\/memtrace\/projects-root-notice\/dismiss'/);
});

test('Memtrace projects-root notice dismiss endpoint is not nested in recovery route', () => {
  const dismissIndex = serverSource.indexOf("app.post('/api/memtrace/projects-root-notice/dismiss'");
  const recoveryIndex = serverSource.indexOf("app.get('/api/memtrace/recovery-diagnostics'");

  assert.ok(dismissIndex > 0, 'dismiss endpoint is registered');
  assert.ok(recoveryIndex > 0, 'recovery diagnostics endpoint is registered');
  assert.ok(dismissIndex < recoveryIndex, 'dismiss endpoint is mounted before recovery diagnostics route');
});

test('Memtrace projects-root notice renders a close button that persists dismissal', () => {
  assert.match(panelSource, /async function memtraceDismissProjectsRootNotice\(event, noticeId\)/);
  assert.match(panelSource, /fetch\('\/api\/memtrace\/projects-root-notice\/dismiss'/);
  assert.match(panelSource, /onclick="memtraceDismissProjectsRootNotice\(event, '\$\{esc\(projectsRootNotice\.id \|\| ''\)\}'\)"/);
  assert.match(panelSource, /aria-label="Dismiss"/);
  assert.match(panelSource, /_mtIcon\('close', 14, MT\.amberHi, 1\)/);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isOrbitServerSidecar,
  isStaleOrbitProcess,
  parsePosixProcessList,
  selectPrelaunchKillCandidates,
} from '../scripts/kill-stale-orbit.mjs';

const root = 'C:\\Sivants Projects\\Orbit';

function candidate(overrides) {
  return {
    Pid: 5000,
    Name: 'node.exe',
    Exe: 'C:\\Program Files\\nodejs\\node.exe',
    Cmd: '',
    ...overrides,
  };
}

test('prestart stale sweep ignores unrelated node process that only mentions the Orbit path', () => {
  const proc = candidate({
    Cmd: `"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\orbit-user\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js --cwd "${root}"`,
  });

  assert.equal(isStaleOrbitProcess(proc, { projectRoot: root, myPid: 1, myParent: 2 }), false);
});

test('prestart stale sweep matches known Orbit node entrypoints', () => {
  const server = candidate({
    Cmd: `"C:\\Program Files\\nodejs\\node.exe" "${root}\\src\\index.js" start --foreground`,
  });
  const direct = candidate({
    Cmd: `"C:\\Program Files\\nodejs\\node.exe" "${root}\\src\\server.js"`,
  });
  const electronMain = candidate({
    Cmd: `"C:\\Program Files\\nodejs\\node.exe" "${root}\\electron\\main.js"`,
  });

  assert.equal(isStaleOrbitProcess(server, { projectRoot: root, myPid: 1, myParent: 2 }), true);
  assert.equal(isStaleOrbitProcess(direct, { projectRoot: root, myPid: 1, myParent: 2 }), true);
  assert.equal(isStaleOrbitProcess(electronMain, { projectRoot: root, myPid: 1, myParent: 2 }), true);
});

test('prestart sweep never auto-kills the session-owning server sidecar', () => {
  const sidecar = candidate({
    Name: 'electron.exe',
    Exe: `${root}\\node_modules\\electron\\dist\\electron.exe`,
    Cmd: `"${root}\\node_modules\\electron\\dist\\electron.exe" "${root}\\src\\index.js" start --foreground --port 4853`,
  });
  const renderer = candidate({
    Pid: 5001,
    Name: 'electron.exe',
    Exe: `${root}\\node_modules\\electron\\dist\\electron.exe`,
    Cmd: `"${root}\\node_modules\\electron\\dist\\electron.exe" --type=renderer --app-path="${root}"`,
  });

  assert.equal(isOrbitServerSidecar(sidecar, root), true);
  assert.deepEqual(
    selectPrelaunchKillCandidates([sidecar, renderer], { projectRoot: root, myPid: 1, myParent: 2 }),
    [renderer],
  );
});

test('prestart stale sweep ignores Codex Desktop even when its prompt mentions Orbit', () => {
  const proc = candidate({
    Name: 'electron.exe',
    Exe: 'C:\\Users\\orbit-user\\AppData\\Local\\Programs\\Codex\\Codex.exe',
    Cmd: `"C:\\Users\\orbit-user\\AppData\\Local\\Programs\\Codex\\Codex.exe" --user-prompt "work in ${root}"`,
  });

  assert.equal(isStaleOrbitProcess(proc, { projectRoot: root, myPid: 1, myParent: 2 }), false);
});

test('prestart stale sweep matches Electron processes owned by this Orbit checkout', () => {
  const proc = candidate({
    Name: 'electron.exe',
    Exe: `${root}\\node_modules\\electron\\dist\\electron.exe`,
    Cmd: `"${root}\\node_modules\\electron\\dist\\electron.exe" "${root}"`,
  });

  assert.equal(isStaleOrbitProcess(proc, { projectRoot: root, myPid: 1, myParent: 2 }), true);
});

test('prestart stale sweep never kills itself or its launcher', () => {
  const proc = candidate({
    Pid: 42,
    Cmd: `"C:\\Program Files\\nodejs\\node.exe" "${root}\\src\\index.js" start --foreground`,
  });

  assert.equal(isStaleOrbitProcess(proc, { projectRoot: root, myPid: 42, myParent: 2 }), false);
  assert.equal(isStaleOrbitProcess(proc, { projectRoot: root, myPid: 1, myParent: 42 }), false);
});

test('macOS process parsing identifies only this checkout Electron tree', () => {
  const candidates = parsePosixProcessList(`
  101  50 node /Users/test/code-orbit/node_modules/.bin/electron .
  102 101 /Users/test/code-orbit/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .
  103 101 /Applications/Slack.app/Contents/MacOS/Slack
  `);
  const selected = selectPrelaunchKillCandidates(candidates, {
    projectRoot: '/Users/test/code-orbit',
    myPid: 999,
    myParent: 998,
    includeServerSidecar: true,
  });
  assert.deepEqual(selected.map(candidate => candidate.Pid), [101, 102]);
});

test('source relaunch includes its sidecar so replacement code actually loads', () => {
  const sidecar = {
    Pid: 104,
    Cmd: '/Users/test/code-orbit/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /Users/test/code-orbit/src/index.js start --foreground --port 4853',
  };
  assert.equal(selectPrelaunchKillCandidates([sidecar], {
    projectRoot: '/Users/test/code-orbit',
    includeServerSidecar: false,
  }).length, 0);
  assert.equal(selectPrelaunchKillCandidates([sidecar], {
    projectRoot: '/Users/test/code-orbit',
    includeServerSidecar: true,
  }).length, 1);
});

// #7961: Windows PowerShell writes redirected stdout in the console code page,
// whose best-fit mapping turned a smart quote in one process's command line
// into a bare '"' and made the whole table unparseable, so the release gate
// refused with "unreadable process table". The table must stay readable and
// carry the exact command line.
test('the Windows process table survives smart quotes and other non-ASCII command lines', {
  skip: process.platform !== 'win32' && 'Windows CIM process table only',
}, async () => {
  const { spawn } = await import('../src/managed-child-process.js');
  const { listSystemProcessCandidates } = await import('../scripts/kill-stale-orbit.mjs');
  const marker = `orbit-7961 “quoted” — café \u{1F680} ${process.pid}`;
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', marker], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    const snapshot = listSystemProcessCandidates();
    assert.equal(snapshot.enumerated, true, snapshot.error);
    const listed = snapshot.candidates.find(candidate => candidate.Pid === child.pid);
    assert.ok(listed, 'the probe process must appear in the table');
    assert.ok(listed.Cmd.includes(marker.toLowerCase()), listed.Cmd);
  } finally {
    child.kill();
  }
});

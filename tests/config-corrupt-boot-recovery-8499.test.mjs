// #8499 — a corrupt ~/.orbit/config.json must not crash-loop the server.
//
// Tester report (2.163.77, Windows): config.json held a complete JSON document
// followed by ~19 lines left over from an older, longer version of the file.
// recoverConfigIfNeeded() noticed it could not parse the file but only restored
// a backup that had projects; a tester still in onboarding has none, so the
// corrupt file stayed live. The next saveConfig() threw SyntaxError from
// _loadConfigForMutation(), from a boot timer, so the server child exited with
// code 1 before it came online — on every restart.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
const configUrl = new URL('../src/config.js', import.meta.url).href;

const VALID = { port: 4853, projects: {}, settings: { theme: 'parchment' } };
// A complete document immediately followed by the tail of a longer, older one.
const STALE_TAIL = `${JSON.stringify(VALID, null, 2)}\\\\ms-playwright",\n    "foo": true\n  }\n}\n`;

async function withConfigDir(files, probeBody) {
  await mkdir(scratchRoot, { recursive: true });
  const dir = await mkdtemp(join(scratchRoot, 'config-corrupt-8499-'));
  try {
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content, 'utf8');
    const source = `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(dir)};
      const config = await import(${JSON.stringify(configUrl)});
      const out = {};
      ${probeBody}
      process.stdout.write('\\n__RESULT__' + JSON.stringify(out));
      process.exit(0);
    `;
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', source], {
      cwd: process.cwd(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.slice(stdout.lastIndexOf('__RESULT__') + '__RESULT__'.length));
    const names = await readdir(dir);
    const quarantined = names.filter(name => /^config\.corrupt-\d+\.json$/.test(name));
    const live = names.includes('config.json') ? await readFile(join(dir, 'config.json'), 'utf8') : null;
    const quarantinedText = quarantined.length ? await readFile(join(dir, quarantined[0]), 'utf8') : null;
    return { result, quarantined, quarantinedText, live };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const SAVE_AFTER_RECOVERY = `
  out.recovered = config.recoverConfigIfNeeded();
  try {
    config.mutateConfig(cfg => { cfg.settings = { ...(cfg.settings || {}), probe: 'saved' }; });
    out.saveError = null;
  } catch (error) {
    out.saveError = error?.name + ': ' + error?.message;
  }
`;

test('stale-tail config with a project-less backup is set aside and the server can save again', async () => {
  const backup = { port: 4853, projects: {}, settings: { theme: 'from-backup' } };
  const { result, quarantined, quarantinedText, live } = await withConfigDir(
    { 'config.json': STALE_TAIL, 'config.backup.json': JSON.stringify(backup) },
    SAVE_AFTER_RECOVERY,
  );
  assert.equal(result.recovered, true);
  assert.equal(result.saveError, null, 'saveConfig must no longer throw after recovery');
  assert.equal(quarantined.length, 1, 'corrupt file is preserved, not deleted');
  assert.equal(quarantinedText, STALE_TAIL, 'quarantine keeps the exact original bytes');
  const restored = JSON.parse(live);
  assert.equal(restored.settings.theme, 'from-backup');
  assert.equal(restored.settings.probe, 'saved');
});

test('corrupt config with no backup falls back to a fresh config instead of crashing', async () => {
  const { result, quarantined, live } = await withConfigDir({ 'config.json': STALE_TAIL }, SAVE_AFTER_RECOVERY);
  assert.equal(result.recovered, true);
  assert.equal(result.saveError, null);
  assert.equal(quarantined.length, 1);
  assert.equal(JSON.parse(live).settings.probe, 'saved');
});

test('corrupt config with an unparseable backup still boots fresh', async () => {
  const { result, quarantined, live } = await withConfigDir(
    { 'config.json': STALE_TAIL, 'config.backup.json': '{"projects": {' },
    SAVE_AFTER_RECOVERY,
  );
  assert.equal(result.recovered, true);
  assert.equal(result.saveError, null);
  assert.equal(quarantined.length, 1);
  assert.equal(JSON.parse(live).settings.probe, 'saved');
});

test('corrupt config restores a backup with projects and never restores dispatch auto-approval', async () => {
  const backup = {
    port: 4853,
    projects: { demo: { path: 'C:/demo', settings: { dispatchWithoutHumanApproval: true } } },
    nativeApprovalOperations: { op1: { action: 'enable-policy' } },
  };
  const { result, live } = await withConfigDir(
    { 'config.json': STALE_TAIL, 'config.backup.json': JSON.stringify(backup) },
    'out.recovered = config.recoverConfigIfNeeded();',
  );
  assert.equal(result.recovered, true);
  const restored = JSON.parse(live);
  assert.equal(restored.projects.demo.settings.dispatchWithoutHumanApproval, false);
  assert.equal(restored.nativeApprovalOperations, undefined);
});

test('a healthy config with projects is left alone', async () => {
  const healthy = JSON.stringify({ port: 4853, projects: { demo: { path: 'C:/demo' } } }, null, 2);
  const { result, quarantined, live } = await withConfigDir(
    { 'config.json': healthy, 'config.backup.json': JSON.stringify({ projects: { other: {} } }) },
    'out.recovered = config.recoverConfigIfNeeded();',
  );
  assert.equal(result.recovered, false);
  assert.equal(quarantined.length, 0);
  assert.equal(live, healthy);
});

test('a valid but empty config is not replaced by a backup without projects', async () => {
  const empty = JSON.stringify({ port: 4853, projects: {} });
  const { result, quarantined, live } = await withConfigDir(
    { 'config.json': empty, 'config.backup.json': JSON.stringify({ projects: {}, settings: { x: 1 } }) },
    'out.recovered = config.recoverConfigIfNeeded();',
  );
  assert.equal(result.recovered, false);
  assert.equal(quarantined.length, 0);
  assert.equal(live, empty);
});

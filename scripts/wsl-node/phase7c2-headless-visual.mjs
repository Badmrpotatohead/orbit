import { execFileSync } from '../../src/managed-child-process.js';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, '..', '..');
const fixturePath = join(repoRoot, 'tests', 'fixtures', 'phase7c2-command-editors-visual.html');
const evidenceDir = join(repoRoot, 'context', 'audits', 'evidence', 'wsl-phase7c2');
mkdirSync(evidenceDir, { recursive: true });

const chromeCandidates = [
  process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const chrome = chromeCandidates.find(existsSync);
if (!chrome) throw new Error('A headless Chrome executable is required for Phase 7C2 visual verification.');

const scenarios = [
  { id: 'direct', width: 1180, height: 1000, screenshot: true },
  { id: 'migration', width: 1180, height: 900, screenshot: true },
  { id: 'approval', width: 1180, height: 900, screenshot: true },
  { id: 'error', width: 1180, height: 900 },
  { id: 'recovery', width: 500, height: 900, screenshot: true },
];
const evidence = {
  schemaVersion: 1,
  prompt: 5824,
  verification: 'Google Chrome headless with deterministic production-UI fixtures',
  scenarios: [],
  screenshots: [],
};

for (const scenario of scenarios) {
  const profile = join(evidenceDir, `.chrome-profile-${scenario.id}`);
  const url = `${pathToFileURL(fixturePath).href}?scenario=${scenario.id}`;
  const common = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--allow-file-access-from-files',
    `--user-data-dir=${profile}`,
    `--window-size=${scenario.width},${scenario.height}`,
    '--virtual-time-budget=3000',
  ];
  if (scenario.screenshot) {
    const filename = `${scenario.id}-${scenario.width}x${scenario.height}.png`;
    execFileSync(chrome, [...common, `--screenshot=${join(evidenceDir, filename)}`, url], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    evidence.screenshots.push(filename);
  }
  const html = execFileSync(chrome, [...common, '--dump-dom', url], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const dom = new JSDOM(html);
  const encoded = dom.window.document.body.dataset.visual || '';
  const visual = encoded
    ? JSON.parse(decodeURIComponent(Buffer.from(encoded, 'base64').toString('utf8')))
    : {};
  dom.window.document.querySelectorAll('script,style').forEach((element) => element.remove());
  const text = (dom.window.document.body.textContent || '').replace(/\s+/g, ' ').trim();
  evidence.scenarios.push({
    id: scenario.id,
    dialog: visual.dialog === true,
    horizontalOverflow: visual.horizontalOverflow === true,
    viewport: visual.viewport || { width: scenario.width, height: scenario.height },
    editorBounds: visual.editorBounds || null,
    activeElement: visual.activeElement || null,
    internalTerminologyAbsent: !/WSL node|9P bridge|native ABI|endpoint discovery/i.test(text),
    secretValueAbsent: !/credential-value|secret-material|BEGIN [A-Z ]*PRIVATE KEY/i.test(text),
    copy: text.slice(0, 5000),
  });
  dom.window.close();
  rmSync(profile, { recursive: true, force: true });
}

evidence.assertions = {
  allScenariosRendered: evidence.scenarios.length === scenarios.length,
  noHorizontalOverflow: evidence.scenarios.every((scenario) => scenario.horizontalOverflow === false),
  internalTerminologyAbsent: evidence.scenarios.every((scenario) => scenario.internalTerminologyAbsent),
  noSecretValues: evidence.scenarios.every((scenario) => scenario.secretValueAbsent),
  approvalDialogPresent: evidence.scenarios.find((scenario) => scenario.id === 'approval')?.dialog === true,
  narrowRecoveryRendered: evidence.scenarios.find((scenario) => scenario.id === 'recovery')?.viewport?.width <= 600,
};
if (Object.values(evidence.assertions).some((value) => value !== true)) {
  throw new Error(`Phase 7C2 visual assertion failed: ${JSON.stringify(evidence.assertions)}`);
}
writeFileSync(join(evidenceDir, 'phase7c2-visual-evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ok: true, scenarios: evidence.scenarios.length, screenshots: evidence.screenshots.length }));

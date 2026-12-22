import { execFileSync } from '../../src/managed-child-process.js';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, '..', '..');
const fixturePath = join(repoRoot, 'tests', 'fixtures', 'wsl-linux-setup-guide-5868.html');
const evidenceDir = join(repoRoot, 'context', 'audits', 'evidence', 'wsl-linux-setup-guide');
mkdirSync(evidenceDir, { recursive: true });

const chromeCandidates = [
  process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const chrome = chromeCandidates.find(existsSync);
if (!chrome) throw new Error('Headless Chrome is required for the Linux setup guide visual verification.');

const scenarios = [
  { id: 'first-time', width: 1180, height: 840 },
  { id: 'missing-ubuntu', width: 1180, height: 840 },
  { id: 'helper-update', width: 1180, height: 840 },
  { id: 'project-path', width: 1180, height: 900 },
  { id: 'cli-sign-in', width: 1180, height: 840 },
  { id: 'ready', width: 1180, height: 900 },
  { id: 'troubleshooting', width: 1180, height: 900 },
  { id: 'narrow', width: 480, height: 860 },
];

const evidence = {
  schemaVersion: 1,
  prompt: 5868,
  verification: 'Headless Chrome with authenticated production-shaped fixtures',
  browser: 'Google Chrome headless',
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
    '--virtual-time-budget=2500',
  ];
  const screenshot = `${scenario.id}-${scenario.width}x${scenario.height}.png`;
  execFileSync(chrome, [...common, `--screenshot=${join(evidenceDir, screenshot)}`, url], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  evidence.screenshots.push(screenshot);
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
  const text = String(dom.window.document.body.textContent || '').replace(/\s+/g, ' ').trim();
  evidence.scenarios.push({
    id: scenario.id,
    panel: visual.panel || null,
    dialog: visual.dialog === true,
    activeElement: visual.activeElement || null,
    viewport: visual.viewport || { width: scenario.width, height: scenario.height },
    horizontalOverflow: visual.horizontalOverflow === true,
    dialogBounds: visual.dialogBounds || null,
    projectRuleVisible: visual.projectRuleVisible === true,
    governUnavailable: visual.governUnavailable === true,
    internalTerminologyAbsent: !/\b(?:ABI|relay|projection|generation|9P|UNC|vault)\b/i.test(text),
    secretMarkersAbsent: !/(?:access[_ -]?token|refresh[_ -]?token|private[_ -]?key|bearer\s+[a-z0-9])/i.test(text),
    copy: text.slice(0, 6000),
  });
  dom.window.close();
  rmSync(profile, { recursive: true, force: true });
}

evidence.assertions = {
  allScenariosRendered: evidence.scenarios.length === scenarios.length
    && evidence.scenarios.every((scenario) => scenario.dialog),
  noHorizontalOverflow: evidence.scenarios.every((scenario) => scenario.horizontalOverflow === false),
  projectRulePrecedesRouting: evidence.scenarios.find((scenario) => scenario.id === 'project-path')?.projectRuleVisible === true,
  narrowLayoutRendered: evidence.scenarios.find((scenario) => scenario.id === 'narrow')?.viewport?.width <= 650,
  readyCopyPresent: /Linux connection ready/.test(evidence.scenarios.find((scenario) => scenario.id === 'ready')?.copy || ''),
  troubleshootingVisible: /Routing recovery required/.test(evidence.scenarios.find((scenario) => scenario.id === 'troubleshooting')?.copy || ''),
  governUnavailable: evidence.scenarios.find((scenario) => scenario.id === 'ready')?.governUnavailable === true,
  internalTerminologyAbsent: evidence.scenarios.every((scenario) => scenario.internalTerminologyAbsent),
  secretMarkersAbsent: evidence.scenarios.every((scenario) => scenario.secretMarkersAbsent),
};
if (Object.values(evidence.assertions).some((value) => value !== true)) {
  throw new Error(`Linux setup guide visual assertion failed: ${JSON.stringify(evidence.assertions)}`);
}
writeFileSync(join(evidenceDir, 'visual-evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ ok: true, scenarios: evidence.scenarios.length, screenshots: evidence.screenshots.length }));

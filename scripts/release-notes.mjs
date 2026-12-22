#!/usr/bin/env node
// Curated release notes between the previous build and HEAD.
//
// "Between builds" is anchored on git tags: each successful build tags HEAD as
// v<version> (see build-installer.cmd). This script finds the most recent v* tag
// reachable from HEAD (that isn't already on HEAD) and summarizes the commits
// since then — filtering the noise (completion-log chores, [vercel skip], version
// bumps, audits) and grouping the real changes into Fixes / Improvements.
//
// Output: dist/RELEASE-NOTES-<version>.md (also printed to stdout). Paste it into
// the GitHub release body. Optional: --since=<ref> to override the range.
import { execSync } from '../src/managed-child-process.js';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = pkg.version;

function git(args) {
  try { return execSync(`git ${args}`, { cwd: root, encoding: 'utf8' }).trim(); }
  catch { return ''; }
}

// --- determine the range -------------------------------------------------
const argSince = process.argv.find(a => a.startsWith('--since='))?.split('=')[1];
let since = argSince || '';
if (!since) {
  const headTags = new Set(git('tag --points-at HEAD').split('\n').filter(Boolean));
  const tags = git('tag --list v* --sort=-v:refname --merged HEAD').split('\n').filter(Boolean);
  since = tags.find(t => !headTags.has(t)) || '';
}
// Bounded fallback for the very first build (no prior tag): last 60 commits.
const range = since ? `${since}..HEAD` : 'HEAD~60..HEAD';
const baseline = !since;

// --- collect commits -----------------------------------------------------
const raw = git(`log ${range} --no-merges --pretty=format:%H%x1f%s`);
const commits = raw
  ? raw.split('\n').map(l => { const [hash, subject] = l.split('\x1f'); return { hash, subject }; })
  : [];

// --- drop the noise ------------------------------------------------------
const NOISE = [
  /completion[- ]log/i,
  /\[vercel skip\]/i,
  /^chore\b/i,
  /\baudit\b/i,                                   // internal diagnostics, not user-facing
  /\b(smoke|fixtures?|invariants?|golden|harness|scaffold)\b/i, // test scaffolding
  /\btests?\b/i,
  /orbit-reference-delta/i,
  /commit untracked/i,
  /bump version/i,
  /^merge /i,
  /^record\b/i,
  /^archive entry/i,
  /^catchup$/i,
  /^gitignore$/i,
  /^log .*(completion|fix)/i,
  /^mcp: orbit_write_context/i,
  /^rebuild .*dist/i,
  /^wip\b/i,
  /^completion (archive|entry|record)/i,
  /^update completion record/i,
  /\bcompletion archive\b/i,
  /\brecord(?:\s+[\w-]+){0,3}\s+completion\b/i,
];
const isNoise = (s) => !s || NOISE.some(re => re.test(s)) || /^v?\d+\.\d+\.\d+$/.test(s.trim());

// --- normalize the subject into a human-readable line --------------------
const PLATFORM_TAG = /^(android|ios|linux|mac(?:os)?|mobile|pwa|web|windows)$/i;
const MOJIBAKE = new Map([
  ['â€”', '—'], ['â€"', '—'], ['â€“', '–'], ['â€‘', '‑'],
  ['â€™', '’'], ['â€˜', '‘'], ['â€œ', '“'], ['â€', '”'],
  ['â€¦', '…'], ['Ã©', 'é'], ['Ã¨', 'è'], ['Ã¶', 'ö'], ['Ã¼', 'ü'],
]);

function repairMojibake(s) {
  let repaired = s;
  for (const [broken, fixed] of MOJIBAKE) repaired = repaired.replaceAll(broken, fixed);
  return repaired;
}

function clean(s) {
  let t = repairMojibake(s)
    .replace(/^\[[^\]]+\]\s*Prompt\s*#\d+[a-z]?\s*[—:-]\s*/i, '')
    .replace(/^Orbit\s*Prompt\s*#\d+[a-z]?\s*[—:-]\s*/i, '')
    .replace(/^Prompt\s*#\d+[a-z]?\s*[—:-]\s*/i, '')
    .replace(/\[prompt\s*#\d+[a-z]?\]/ig, '')
    .replace(/\bprompt\s*#[\w-]+\s*[—:-]\s*/ig, '')
    .replace(/\bprompt\s*#[\w-]+\s*/ig, '')
    .replace(/\(queue\s*#\d+[a-z]?\)/ig, '')
    .replace(/\[orbit\]\s*#\d+[a-z]?/ig, '')
    .replace(/#\d{3,5}[a-z]?\s*[-—]\s*/ig, '')
    .replace(/#\d{3,5}[a-z]?/ig, '')
    .replace(/\bq\d{3,5}\b/ig, '')
    .replace(/^Orbit\s*[—-]\s*/i, '')
    .replace(/^(feat|fix|refactor|perf|build|ci)(\([^)]*\))?:\s*/i, '')
    .replace(/\s*\[vercel skip\]\s*/ig, '')
    .replace(/\s*\(#[A-Za-z0-9._-]+\)\s*$/, '')
    .trim();
  // Bracketed prefixes are queue/team labels, not release-note content. Keep
  // actual platform labels because they help users identify affected surfaces.
  while (/^\[[^\]]+\]\s*/.test(t)) {
    const match = t.match(/^\[([^\]]+)\]\s*/);
    if (!match || PLATFORM_TAG.test(match[1].trim())) break;
    t = t.slice(match[0].length).trim();
  }
  t = t.replace(/^[—:-]\s*/, '').replace(/\s{2,}/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

const isFix = (s) =>
  /\b(fix(e[sd])?|bug|crash(e[sd])?|regression|repair|resolve[sd]?|hotfix|guard|harden(ed)?|prevent|correct)\b/i.test(s);

// --- dedupe + group ------------------------------------------------------
const seen = new Set();
const groups = { Improvements: [], Fixes: [] };
for (const c of commits) {
  const title = clean(c.subject);
  if (isNoise(c.subject) || isNoise(title)) continue;
  if (!title || title.length < 4) continue;
  const key = title.toLowerCase();
  if (seen.has(key)) continue;
  seen.add(key);
  (isFix(title) ? groups.Fixes : groups.Improvements).push({ title, hash: c.hash.slice(0, 7) });
}

const all = [
  ...groups.Improvements.map(i => ({ ...i, bucket: 'Improvements' })),
  ...groups.Fixes.map(i => ({ ...i, bucket: 'Fixes' })),
];

// --- curate user-facing themes instead of promoting individual commits -------
// Internal architecture is still available in the collapsed list, but should
// never become a release headline just because its commit starts with "Add".
const INTERNAL = /\b(projections?|verdict|relay|vault|wiring|lookup index|expression index|migration internals?|schema plumbing|daemon|telemetry|instrumentation|report ingestion|finaliz(?:e|ation)|evidence (?:proof|rubric))\b/i;
const THEMES = [
  { name: 'Mobile', match: /\b(mobile|pwa|phone|android|ios|touch|fold)\b/i, visible: /\b(ui|screen|picker|indicator|completion|diff|input|button|panel|view|layout|mobile|pwa|phone|android|ios|touch)\b/i },
  { name: 'Builds & Releases', match: /\b(build|release|installer|updat(?:e|er)|deploy|version|packag)\b/i, visible: /\b(build|release|installer|updat(?:e|er)|deploy|version|packag)\b/i },
  { name: 'Pipeline & Queue', match: /\b(pipeline|queue|prompt|run)\b/i, visible: /\b(pipeline|queue|prompt|run|status|progress|approval)\b/i },
  { name: 'Apollo', match: /\bapollo\b/i, visible: /\b(chat|response|fallback|conversation|message|review results?)\b/i },
  { name: 'Onboarding', match: /\b(onboarding|sign[ -]?in|login|account|setup|first run)\b/i, visible: /\b(onboarding|sign[ -]?in|login|account|setup|first run)\b/i },
  { name: 'Performance', match: /\b(perf(?:ormance)?|faster|speed|latency|responsive|load time)\b/i, visible: /\b(perf(?:ormance)?|faster|speed|latency|responsive|load time)\b/i },
  { name: 'Fixes', match: /\b(fix(e[sd])?|bug|crash(e[sd])?|regression|repair|resolve[sd]?|hotfix|prevent|correct)\b/i, visible: /\b(fix(e[sd])?|bug|crash(e[sd])?|regression|repair|resolve[sd]?|hotfix|prevent|correct|user|ui|screen|mobile|pwa)\b/i },
];

function phrase(title) {
  return title
    .replace(/^(add|new|implement|introduce|support|enable|make|bring|ship|create|build|redesign|revamp|fix|repair|resolve|improve|update)\s+/i, '')
    .replace(/[.;:]+$/, '')
    .replace(/^./, c => c.toLowerCase())
    .slice(0, 88);
}

const highlights = THEMES.flatMap(theme => {
  const titles = all
    .filter(item => theme.match.test(item.title) && !INTERNAL.test(item.title) && theme.visible.test(item.title))
    .map(item => phrase(item.title));
  const unique = [...new Set(titles.map(t => t.toLowerCase()))]
    .map(key => titles.find(t => t.toLowerCase() === key))
    .slice(0, 3);
  return unique.length ? [`${theme.name}: ${unique.join(', ')}`] : [];
}).slice(0, 7);

// --- render --------------------------------------------------------------
const dateStr = git('log -1 --pretty=%cs') || '';
const total = groups.Improvements.length + groups.Fixes.length;
const sinceLabel = since ? since.replace(/^v/, '') : 'prior history';

const lines = [`## Orbit ${version}`, ''];
lines.push(`_${total} change${total === 1 ? '' : 's'} since ${sinceLabel}${dateStr ? ` · ${dateStr}` : ''}_`);
if (baseline) lines.push('', '> First tagged build — no previous build tag found; showing recent history.');

if (total) {
  lines.push('', '### Highlights');
  for (const highlight of highlights) lines.push(`- ${highlight}`);
  const moreCount = total - highlights.length;
  if (moreCount > 0) lines.push(`- _…and ${moreCount} more — see full list below._`);

  // Full detail, collapsed so it doesn't overwhelm the release page.
  lines.push('', `<details><summary>All ${total} changes</summary>`, '');
  for (const g of ['Improvements', 'Fixes']) {
    if (!groups[g].length) continue;
    lines.push(`#### ${g}`);
    for (const item of groups[g]) lines.push(`- ${item.title} (${item.hash})`);
    lines.push('');
  }
  lines.push('</details>');
} else {
  lines.push('', '_No user-facing changes detected in this range._');
}
const md = lines.join('\n') + '\n';

mkdirSync(join(root, 'dist'), { recursive: true });
const out = join(root, 'dist', `RELEASE-NOTES-${version}.md`);
writeFileSync(out, md);
process.stdout.write(md);
console.error(`[release-notes] wrote ${out}`);

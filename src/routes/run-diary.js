import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync, watch as fsWatch, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sendMobilePushNotification } from '../mobile-push-send.js';
import { escapeHtml } from '../utils/html.js';

export const RUN_DIARY_FEEDBACK_MAX_CHARS = 4000;

export function buildDiaryUpdatePushPayload({ project = null, runId = null, kind = 'observation' } = {}) {
  const safeProject = project == null ? null : String(project).trim().slice(0, 128) || null;
  const safeRunId = runId == null ? null : String(runId).trim().slice(0, 64) || null;
  const feedbackKind = kind === 'directive' ? 'directive' : 'observation';
  const projectLabel = safeProject ? ` for ${safeProject}` : '';
  return {
    version: 1,
    category: 'diary_update',
    title: 'Run diary updated',
    body: `A ${feedbackKind} was added to the run diary${projectLabel}.`,
    url: '/mobile/#diary',
    tag: `orbit-diary-${safeProject || 'project'}-${safeRunId || 'run'}`.slice(0, 128),
    data: { project: safeProject, promptId: safeRunId },
  };
}

// ── Diary livestream tunables ──────────────────────────────────────────────
// A run is considered "live" (as opposed to merely connected+idle) when its
// file changed within this window. Kept in sync with the client status pill.
export const RUN_DIARY_LIVE_THRESHOLD_MS = 90 * 1000;
// A writer that has stopped appending cannot be presented as live indefinitely.
// This deliberately exceeds the live-update UI threshold: agents may spend a few
// minutes on a tool call, but half an hour without a diary append is no longer an
// honest "Running" indicator.
export const RUN_DIARY_STALE_THRESHOLD_MS = 30 * 60 * 1000;
// One debounced OS watcher per canonical run directory. Coalesces the burst of
// duplicate/rename events Windows fs.watch fires for a single write.
const RUN_DIARY_WATCH_DEBOUNCE_MS = 250;
// SSE heartbeat comment cadence — keeps proxies from idling the connection out.
const RUN_DIARY_STREAM_HEARTBEAT_MS = 25 * 1000;
// Per-IP concurrent stream cap. Diary is read-only, so this only needs to stop
// a single client fanning out unbounded EventSource connections.
const RUN_DIARY_STREAM_MAX_PER_IP = 12;

// ── Shared watcher registry ────────────────────────────────────────────────
// Module-scoped so a directory is watched exactly once process-wide regardless
// of how many subscribers (tabs) or how many mount calls exist. Keyed by the
// canonical (resolved) run directory. Refcounted; the OS watcher is destroyed
// when the last subscriber leaves. Each subscriber tracks its own file's
// revision so multiple runs sharing one directory notify independently.
const runDiaryWatchers = new Map(); // dir -> { fsWatcher, debounceTimer, subscribers:Set<sub> }

function runDiaryWatcherRunDebounce(dir, entry) {
  entry.debounceTimer = null;
  for (const sub of entry.subscribers) {
    let revision = 0;
    try { revision = statSync(sub.filePath).mtimeMs; } catch { continue; } // file mid-replacement — wait for next event
    if (revision > sub.revision) {
      sub.revision = revision;
      try { sub.notify(revision); } catch { /* subscriber cleanup handles a dead socket */ }
    }
  }
}

function runDiaryScheduleWatcherDebounce(dir, entry) {
  if (entry.debounceTimer) return; // already coalescing this burst
  entry.debounceTimer = setTimeout(() => runDiaryWatcherRunDebounce(dir, entry), RUN_DIARY_WATCH_DEBOUNCE_MS);
  entry.debounceTimer.unref?.();
}

function runDiaryArmWatcher(dir, entry) {
  let watcher;
  try {
    // Non-recursive: run files live directly in the directory. persistent:false
    // so a lingering watcher can never keep the process alive on its own.
    watcher = fsWatch(dir, { persistent: false }, () => runDiaryScheduleWatcherDebounce(dir, entry));
  } catch {
    return null;
  }
  // Windows replaces directories wholesale (atomic rename of the parent), which
  // surfaces as an 'error'/EPERM and silently dead watcher. Re-arm while anyone
  // is still listening; a debounce pass then re-stats and catches up.
  watcher.on('error', () => {
    try { watcher.close(); } catch { /* already closed */ }
    if (entry.fsWatcher !== watcher) return; // superseded by a newer arm
    entry.fsWatcher = entry.subscribers.size > 0 ? runDiaryArmWatcher(dir, entry) : null;
    if (entry.fsWatcher && entry.subscribers.size > 0) runDiaryScheduleWatcherDebounce(dir, entry);
  });
  return watcher;
}

function subscribeRunDiaryWatch(dir, subscriber) {
  let entry = runDiaryWatchers.get(dir);
  if (!entry) {
    entry = { fsWatcher: null, debounceTimer: null, subscribers: new Set() };
    entry.fsWatcher = runDiaryArmWatcher(dir, entry);
    runDiaryWatchers.set(dir, entry);
  }
  entry.subscribers.add(subscriber);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.subscribers.delete(subscriber);
    if (entry.subscribers.size === 0) {
      if (entry.debounceTimer) { clearTimeout(entry.debounceTimer); entry.debounceTimer = null; }
      try { entry.fsWatcher?.close(); } catch { /* already closed */ }
      entry.fsWatcher = null;
      runDiaryWatchers.delete(dir);
    }
  };
}

// Test/introspection hook: how many distinct OS watchers and subscribers are live.
export function runDiaryWatcherStats() {
  let subscribers = 0;
  for (const entry of runDiaryWatchers.values()) subscribers += entry.subscribers.size;
  return { watchers: runDiaryWatchers.size, subscribers, dirs: Array.from(runDiaryWatchers.keys()) };
}

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveInside(root, requestedPath) {
  const candidate = resolve(root, requestedPath || '.');
  return isInside(root, candidate) ? candidate : null;
}

function configuredDiaryPath(project) {
  const settings = project?.settings || {};
  const value = settings['diary.path']
    ?? settings.diary?.path
    ?? project?.diaryPath
    ?? settings.diaryPath;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function configuredLegacyPaths(project) {
  const value = project?.diaryLegacyPaths ?? project?.settings?.diaryLegacyPaths;
  return Array.isArray(value) ? value.filter(path => typeof path === 'string' && path.trim()) : [];
}

function configuredLegacyImagePrefixes(project) {
  const value = project?.diaryLegacyImagePrefixes ?? project?.settings?.diaryLegacyImagePrefixes;
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      const prefix = typeof entry?.prefix === 'string' ? entry.prefix.trim() : '';
      const base = typeof entry?.base === 'string' ? entry.base.trim() : '';
      return prefix && base ? { prefix, base } : null;
    })
    .filter(Boolean);
}

function isoTimestampFromMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const date = new Date(numeric);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function diaryMetaPath(diary) {
  if (!diary?.filePath || !diary?.projectRoot) return null;
  const candidate = join(dirname(diary.filePath), 'meta.json');
  return isInside(diary.projectRoot, candidate) ? candidate : null;
}

function registeredRunMetadataPath(diary) {
  if (!diary?.filePath || !diary?.projectRoot) return null;
  const candidate = join(dirname(diary.filePath), `${diaryRunId(diary)}.meta.json`);
  return isInside(diary.projectRoot, candidate) ? candidate : null;
}

function registeredFeedbackPath(diary) {
  const metadataPath = registeredRunMetadataPath(diary);
  if (!metadataPath || !existsSync(metadataPath)) return null;
  try {
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    if (!metadata || metadata.runId !== diaryRunId(diary) || typeof metadata.feedbackFile !== 'string') return null;
    if (isAbsolute(metadata.feedbackFile)) return null;
    const candidate = resolveInside(diary.projectRoot, metadata.feedbackFile);
    return candidate && isInside(diary.directory, candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function withRegisteredDiaryPaths(diary) {
  if (!diary?.filePath || !diary?.directory) return diary;
  // Old registrations predate run-specific feedback metadata. Keeping the
  // directory fallback makes their feedback visible without migrating or
  // rewriting historical files.
  return { ...diary, feedbackFilePath: registeredFeedbackPath(diary) || join(diary.directory, 'feedback.md') };
}

/** Resolve server-owned diary timestamps and backfill an existing meta.json.
 * #8515 — `readOnly` skips the meta.json backfill (orbit_run_diary_read). */
export function refreshRunDiaryMetadata(diary, { readOnly = false } = {}) {
  if (!diary?.filePath) return diary;
  let fileStat;
  try {
    fileStat = statSync(diary.filePath);
    if (!fileStat.isFile()) return diary;
  } catch {
    return diary;
  }

  const createdMs = Number.isFinite(fileStat.birthtimeMs) && fileStat.birthtimeMs > 0
    ? fileStat.birthtimeMs
    : Number.isFinite(fileStat.ctimeMs) && fileStat.ctimeMs > 0
      ? fileStat.ctimeMs
      : fileStat.mtimeMs;
  const metadata = {
    createdAt: isoTimestampFromMs(createdMs),
    updatedAt: isoTimestampFromMs(fileStat.mtimeMs),
    birthtimeMs: createdMs,
    mtimeMs: fileStat.mtimeMs,
  };

  const metaPath = readOnly ? null : diaryMetaPath(diary);
  if (metaPath && existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !parsed.timestamp && metadata.createdAt) {
        writeFileSync(metaPath, `${JSON.stringify({ ...parsed, timestamp: metadata.createdAt }, null, 2)}\n`, 'utf8');
      }
    } catch {
      // A malformed metadata file does not hide the server-derived timestamps.
    }
  }

  return { ...diary, ...metadata };
}

export function resolveRunDiary(project, { readOnly = false } = {}) {
  const diaryPath = configuredDiaryPath(project);
  const projectRoot = typeof project?.path === 'string' && project.path.trim()
    ? resolve(project.path)
    : null;
  const legacyImagePrefixes = configuredLegacyImagePrefixes(project);
  if (!projectRoot || !diaryPath || isAbsolute(diaryPath)) return null;

  const filePath = resolveInside(projectRoot, diaryPath);
  if (!filePath || !existsSync(filePath)) return { configured: true, exists: false, projectRoot, filePath };
  try {
    if (statSync(filePath).isDirectory()) return { configured: true, exists: true, projectRoot, directory: filePath, isIndex: true, legacyImagePrefixes };
    if (!statSync(filePath).isFile()) return { configured: true, exists: false, projectRoot, filePath };
  } catch {
    return { configured: true, exists: false, projectRoot, filePath };
  }
  return withRegisteredDiaryPaths(refreshRunDiaryMetadata({
    configured: true,
    exists: true,
    projectRoot,
    filePath,
    directory: dirname(filePath),
    legacyImagePrefixes,
  }, { readOnly }));
}

export function resolveDiaryFile(project, requestedFile, { readOnly = false } = {}) {
  const diary = resolveRunDiary(project, { readOnly });
  if (!diary?.exists) return diary;
  if (!diary.isIndex) return diary;
  if (typeof requestedFile !== 'string' || !requestedFile.trim()) return null;
  const candidates = [resolveInside(diary.directory, requestedFile), resolveInside(diary.projectRoot, requestedFile)].filter(Boolean);
  const legacyPaths = configuredLegacyPaths(project)
    .map(path => isAbsolute(path) ? null : resolveInside(diary.projectRoot, path))
    .filter(Boolean);
  const filePath = candidates.find(candidate => existsSync(candidate) && (isInside(diary.directory, candidate) || legacyPaths.includes(candidate)));
  if (!filePath) return null;
  try {
    if (!statSync(filePath).isFile() || !filePath.toLowerCase().endsWith('.html')) return null;
  } catch { return null; }
  return withRegisteredDiaryPaths(refreshRunDiaryMetadata({ ...diary, filePath, selectedFile: relative(diary.projectRoot, filePath).split(sep).join('/'), directory: dirname(filePath) }, { readOnly }));
}

export function resolveRunDiaryEntryStatus({ mtimeMs, legacy = false, ownerStatus = null, ownerSessionLive = false, now = Date.now() } = {}) {
  if (legacy) return 'completed';
  const status = String(ownerStatus || '').trim().toLowerCase();
  if (['completed', 'failed', 'partial', 'cancelled', 'superseded', 'merged'].includes(status)) return 'completed';
  if (!Number.isFinite(mtimeMs) || now - mtimeMs >= RUN_DIARY_STALE_THRESHOLD_MS) return 'stale';
  return ownerSessionLive ? 'running' : 'stale';
}

export function listRunDiaries(project, getRunStatus = () => ({}), { readOnly = false } = {}) {
  const diary = resolveRunDiary(project, { readOnly });
  if (!diary?.exists || !diary.isIndex) return [];
  const now = Date.now();
  const entries = [];
  try {
    for (const entry of readdirSync(diary.directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.html')) continue;
      const filePath = join(diary.directory, entry.name);
      const mtimeMs = statSync(filePath).mtimeMs;
      const queryFile = relative(diary.projectRoot, filePath).split(sep).join('/');
      const owner = getRunStatus({ filePath, queryFile, runId: diaryRunId({ selectedFile: queryFile }) }) || {};
      const metadata = withRegisteredDiaryPaths(refreshRunDiaryMetadata({ ...diary, filePath, selectedFile: queryFile }, { readOnly }));
      entries.push({ filePath, file: entry.name, queryFile, label: basename(filePath), mtimeMs, createdAt: metadata.createdAt, updatedAt: metadata.updatedAt, status: resolveRunDiaryEntryStatus({ mtimeMs, ownerStatus: owner.status, ownerSessionLive: owner.live, now }) });
    }
  } catch { return []; }
  for (const legacyPath of configuredLegacyPaths(project)) {
    if (isAbsolute(legacyPath)) continue;
    const filePath = resolveInside(diary.projectRoot, legacyPath);
    if (!filePath || !existsSync(filePath) || entries.some(entry => entry.filePath === filePath)) continue;
    try {
      if (statSync(filePath).isFile()) {
        const mtimeMs = statSync(filePath).mtimeMs;
        const queryFile = relative(diary.projectRoot, filePath).split(sep).join('/');
        const metadata = withRegisteredDiaryPaths(refreshRunDiaryMetadata({ ...diary, filePath, selectedFile: queryFile }, { readOnly }));
        entries.push({ filePath, file: relative(diary.directory, filePath).split(sep).join('/'), queryFile, label: 'Run #1 history', mtimeMs, createdAt: metadata.createdAt, updatedAt: metadata.updatedAt, legacy: true, status: 'completed' });
      }
    } catch { /* ignore inaccessible legacy diary */ }
  }
  return entries.sort((a, b) => (a.legacy === b.legacy ? b.mtimeMs - a.mtimeMs : a.legacy ? 1 : -1));
}

function requestAssetPath(value) {
  if (Array.isArray(value)) return value.join('/');
  return typeof value === 'string' ? value : '';
}

function resolveLegacyPrefixedDiaryAsset(diary, rawPath) {
  const prefixes = Array.isArray(diary?.legacyImagePrefixes) ? diary.legacyImagePrefixes : [];
  for (const entry of prefixes) {
    if (!rawPath.startsWith(entry.prefix)) continue;
    const basePath = resolveInside(diary.projectRoot, entry.base);
    if (!basePath) continue;
    const remainder = rawPath.slice(entry.prefix.length).replace(/^[\\/]+/, '');
    if (!remainder) continue;
    const candidate = resolveInside(basePath, remainder);
    if (!candidate) return null;
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch { /* try the next configured prefix */ }
  }
  return null;
}

export function resolveRunDiaryAsset(diary, requestedPath) {
  if (!diary?.exists || !diary.directory) return null;
  let raw = requestAssetPath(requestedPath).split(/[?#]/, 1)[0];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const legacyPrefixedAsset = resolveLegacyPrefixedDiaryAsset(diary, raw);
  if (legacyPrefixedAsset) return legacyPrefixedAsset;
  raw = raw.replace(/^[\\/]+/, '');
  if (!raw) return null;

  const diaryRelative = relative(diary.projectRoot, diary.directory).split(sep).join('/');
  const directoryName = diaryRelative.split('/').filter(Boolean).at(-1) || '';
  const fallbacks = [
    resolve(diary.directory, raw),
    resolveInside(diary.projectRoot, raw),
  ];
  if (directoryName && raw.startsWith(`${directoryName}/`)) {
    fallbacks.push(resolve(diary.directory, raw.slice(directoryName.length + 1)));
  }
  if (diaryRelative && raw.startsWith(`${diaryRelative}/`)) {
    fallbacks.push(resolveInside(diary.projectRoot, raw));
  }

  for (const candidate of fallbacks) {
    if (!candidate || !isInside(diary.projectRoot, candidate)) continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch { /* try the next legacy resolution */ }
  }
  return null;
}

function diaryAssetUrl(slug, projectRoot, assetPath, selectedFile = '') {
  const relativePath = relative(projectRoot, assetPath).split(sep).join('/');
  const encodedPath = relativePath.split('/').map(segment => encodeURIComponent(segment)).join('/');
  return `/projects/${encodeURIComponent(slug)}/diary-files/${encodedPath}${selectedFile ? `?file=${encodeURIComponent(selectedFile)}` : ''}`;
}

function brokenImagePlaceholder(source, alt = '') {
  const label = alt.trim() || source;
  return `<span class="orbit-diary-broken-image" role="img" aria-label="Image unavailable: ${escapeHtml(label)}">Image unavailable: ${escapeHtml(label)}</span>`;
}

const RUN_DIARY_TIMESTAMP_SCRIPT = String.raw`<script>
(() => {
  const timestampPattern = /\b\d{4}-\d{2}-\d{2}(?:T|\s+)\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|UTC)|[+-]\d{2}:?\d{2})\b/gi;
  const displayFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  function formatTimestamp(raw) {
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return null;
    return { display: displayFormat.format(date), title: 'UTC: ' + raw };
  }

  function decorateTimestampElement(element) {
    const raw = element.getAttribute('datetime') || element.getAttribute('data-timestamp');
    const formatted = raw ? formatTimestamp(raw) : null;
    if (!formatted) return;
    element.textContent = formatted.display;
    element.title = formatted.title;
    element.setAttribute('data-orbit-utc', raw);
  }

  function decorateTextNode(node) {
    if (!node.nodeValue || node.parentElement?.closest('script,style,pre,code,[data-orbit-utc]')) return;
    timestampPattern.lastIndex = 0;
    if (!timestampPattern.test(node.nodeValue)) return;
    timestampPattern.lastIndex = 0;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    node.nodeValue.replace(timestampPattern, (raw, offset) => {
      fragment.append(node.ownerDocument.createTextNode(node.nodeValue.slice(cursor, offset)));
      const formatted = formatTimestamp(raw);
      if (!formatted) {
        fragment.append(node.ownerDocument.createTextNode(raw));
      } else {
        const span = node.ownerDocument.createElement('span');
        span.textContent = formatted.display;
        span.title = formatted.title;
        span.setAttribute('data-orbit-utc', raw);
        fragment.append(span);
      }
      cursor = offset + raw.length;
      return raw;
    });
    fragment.append(node.ownerDocument.createTextNode(node.nodeValue.slice(cursor)));
    node.replaceWith(fragment);
  }

  function applyDiaryTimestamps(doc = document) {
    doc.querySelectorAll('time,[datetime],[data-timestamp]').forEach(decorateTimestampElement);
    const walker = doc.createTreeWalker(doc.body || doc, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
    nodes.forEach(decorateTextNode);
  }

  window.__orbitDiaryTimestamp = formatTimestamp;
  window.__orbitApplyDiaryTimestamps = applyDiaryTimestamps;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => applyDiaryTimestamps());
  else applyDiaryTimestamps();
})();
</script>`;

const RUN_DIARY_MOBILE_STYLE = '<style id="orbit-diary-mobile-style">html{max-width:100%;overflow-x:hidden}body{max-width:100%;overflow-x:hidden;padding-inline:clamp(12px,3vw,28px)}img,video,canvas,svg{max-width:100%!important;height:auto!important}pre,code{max-width:100%;overflow-wrap:anywhere;white-space:pre-wrap}@media(max-width:620px){body{font-size:16px;line-height:1.5}table{display:block;max-width:100%;overflow-x:auto}h1{font-size:clamp(1.45rem,7vw,2rem)}h2{font-size:clamp(1.2rem,6vw,1.6rem)}}</style>';

// This toolbar renders inside the agent-diary document, which is usually framed.
// "Back to diaries" must be an explicit TOP-LEVEL navigation: a same-frame href
// would replace the agent frame with another wrapper and start the recursive
// wrapper/composer/frame nesting this module prevents. Save PDF is a document,
// not a workspace swap, so it opens its own context and never touches the frame.
function runDiaryStandaloneToolbar(slug, selectedFile) {
  const encodedSlug = encodeURIComponent(slug);
  const query = selectedFile ? `?file=${encodeURIComponent(selectedFile)}` : '';
  return `<nav id="orbit-diary-standalone-toolbar" aria-label="Diary controls"><a href="/projects/${encodedSlug}/diary" target="_top">Back to diaries</a><button type="button" onclick="window.location.reload()">Refresh</button><a href="/projects/${encodedSlug}/diary/export${query}" target="_blank" rel="noopener">Save PDF</a></nav><style id="orbit-diary-standalone-toolbar-style">#orbit-diary-standalone-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 18px;padding:10px 0;border-bottom:1px solid color-mix(in srgb,currentColor 22%,transparent);font:600 13px/1.2 Inter,system-ui,sans-serif}#orbit-diary-standalone-toolbar a,#orbit-diary-standalone-toolbar button{appearance:none;border:1px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:999px;background:transparent;color:inherit;padding:7px 10px;font:inherit;text-decoration:none;cursor:pointer}#orbit-diary-standalone-toolbar a:hover,#orbit-diary-standalone-toolbar button:hover{background:color-mix(in srgb,currentColor 12%,transparent)}@media print{#orbit-diary-standalone-toolbar,#orbit-diary-standalone-toolbar-style{display:none!important}}</style>`;
}

// True for hrefs that lead back into a project diary route (index, a specific
// run, its export, or its stream). Used to force diary navigation out of any
// framed agent document and onto the top-level browsing context.
function runDiaryNavigationHref(href) {
  const value = String(href || '').trim();
  if (!value || value.startsWith('#')) return false;
  if (/^(?:javascript|mailto|tel|data|blob):/i.test(value)) return false;
  let pathname = value;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value) || value.startsWith('//')) {
    try {
      pathname = new URL(value, 'http://localhost').pathname;
    } catch {
      return false;
    }
  } else {
    pathname = value.split(/[?#]/, 1)[0];
  }
  return /^\/projects\/[^/]+\/diary(?:\/|$)/.test(pathname);
}

// Content rendered inside the agent-diary frame may carry its own diary links.
// They get target="_top" so the frame can never navigate itself into a second
// wrapper; the matching client guard below covers dynamically inserted links.
const RUN_DIARY_FRAMED_NAVIGATION_GUARD = String.raw`<script>
(() => {
  function isDiaryHref(pathname) {
    return /^\/projects\/[^/]+\/diary(?:\/|$)/.test(pathname);
  }
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    let url;
    try { url = new URL(anchor.getAttribute('href'), document.baseURI); } catch (_) { return; }
    if (url.origin !== window.location.origin || !isDiaryHref(url.pathname)) return;
    // This document is (or may be) the framed agent diary. Replacing it with a
    // diary page would nest a second wrapper, composer and frame; diary
    // navigation always belongs to the top-level workspace.
    event.preventDefault();
    try { (window.top || window).location.href = url.href; }
    catch (_) { try { window.open(url.href, '_top'); } catch (_) { /* navigation unavailable */ } }
  }, true);
})();
</script>`;

export function rewriteRunDiaryHtml(html, diary, slug) {
  const baseUrl = `/projects/${encodeURIComponent(slug)}/diary-files/`;
  const baseTag = `<base href="${baseUrl}">`;
  let output = /<base\b/i.test(html)
    ? html.replace(/<base\b[^>]*>/i, baseTag)
    : (/<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, match => `${match}${baseTag}`) : `${baseTag}${html}`);
  output = /<head\b[^>]*>/i.test(output)
    ? output.replace(/<head\b[^>]*>/i, match => `${match}${RUN_DIARY_MOBILE_STYLE}`)
    : `${RUN_DIARY_MOBILE_STYLE}${output}`;
  const toolbar = runDiaryStandaloneToolbar(slug, diary.selectedFile);
  output = /<body\b[^>]*>/i.test(output)
    ? output.replace(/<body\b[^>]*>/i, match => `${match}${toolbar}`)
    : `${toolbar}${output}`;

  output = output.replace(/(<img\b[^>]*\bsrc\s*=\s*)(["'])([^"']+)\2([^>]*)>/gi, (match, prefix, quote, source, suffix) => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(source) || source.startsWith(baseUrl)) return match;
    const assetPath = resolveRunDiaryAsset(diary, source);
    if (!assetPath) {
      const altMatch = match.match(/\balt\s*=\s*(["'])(.*?)\1/i);
      return brokenImagePlaceholder(source, altMatch?.[2] || '');
    }
    const rewritten = diaryAssetUrl(slug, diary.projectRoot, assetPath, diary.selectedFile);
    return `${prefix}${quote}${rewritten}${quote}${suffix}>`;
  });
  output = output.replace(/<a\b[^>]*>/gi, (tag) => {
    const hrefMatch = tag.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch || !runDiaryNavigationHref(hrefMatch[2])) return tag;
    if (/\btarget\s*=/i.test(tag)) return tag;
    return tag.replace(/^<a\b/i, '<a target="_top"');
  });
  const streamQuery = diary.selectedFile ? `?file=${encodeURIComponent(diary.selectedFile)}` : '';
  const injectedScripts = `${RUN_DIARY_TIMESTAMP_SCRIPT}${runDiaryRunSelectedScript({
    runId: diaryRunId(diary),
    queryFile: diary.selectedFile || null,
  })}${runDiaryLivestreamScript({
    streamUrl: `/projects/${encodeURIComponent(slug)}/diary/stream${streamQuery}`,
    runId: diaryRunId(diary),
  })}${RUN_DIARY_FRAMED_NAVIGATION_GUARD}`;
  return /<\/body>/i.test(output)
    ? output.replace(/<\/body>/i, `${injectedScripts}</body>`)
    : `${output}${injectedScripts}`;
}

function noDiaryResponse(res, slug, configured) {
  const safeSlug = escapeHtml(slug);
  return res.status(404).set('Cache-Control', 'no-store').type('html').send(`<!doctype html><title>No diary yet</title><main><h1>No diary yet for this project</h1><p>${configured ? `The configured diary for ${safeSlug} does not exist yet.` : `No diary is configured for ${safeSlug}.`}</p></main>`);
}

function inlineJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function diaryRunId(diary) {
  const source = diary?.selectedFile || diary?.filePath || 'run-diary.html';
  const name = basename(source);
  return name.replace(/\.html?$/i, '') || 'run-diary';
}

// Posts the currently-showing run identity up to the parent frame so the dashboard
// toolbar can target the right run. runId is always the diary resolver's canonical id
// (diaryRunId), never a raw filename. queryFile is the ?file= value used to reach it.
function runDiaryRunSelectedScript({ runId = null, queryFile = null } = {}) {
  const payload = inlineJson({
    runId: typeof runId === 'string' && runId.trim() ? runId.trim() : null,
    queryFile: typeof queryFile === 'string' && queryFile.trim() ? queryFile.trim() : null,
  });
  return `<script>
(() => {
  const detail = ${payload};
  function postRunSelected() {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'orbit-diary:run-selected', payload: detail }, window.location.origin);
      }
    } catch (_) { /* cross-origin parent — ignore */ }
  }
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', postRunSelected, { once: true });
  else postRunSelected();
  window.addEventListener('load', postRunSelected, { once: true });
})();
</script>`;
}

// Injected into the agent diary document. Opens a reconnecting EventSource against
// the shared-watcher stream. On a revision NEWER than what is applied, it refetches
// just this document's BODY and swaps it in place — it never reloads the document,
// because a reload would tear down the stream and can loop. Duplicate/older
// revisions are ignored. Status ('connected' | 'changed' | 'idle' | 'disconnected')
// is posted upward so the wrapper/dashboard toolbar pill can reflect real liveness.
function runDiaryLivestreamScript({ streamUrl, runId = null }) {
  const config = inlineJson({
    streamUrl,
    runId: typeof runId === 'string' && runId.trim() ? runId.trim() : null,
    liveThresholdMs: RUN_DIARY_LIVE_THRESHOLD_MS,
  });
  return `<script>
(() => {
  const cfg = ${config};
  if (!cfg.streamUrl || typeof EventSource === 'undefined') return;
  let source = null;
  let lastAppliedRevision = 0;   // highest revision whose body we have rendered
  let lastRunning = false;       // authoritative process-active flag from the server
  let lastChangeAt = 0;          // wall-clock of the last applied change
  let idleTimer = null;
  let reconnectTimer = null;
  let refetchInFlight = false;
  let pendingRevision = 0;
  let destroyed = false;
  let hasConnectedOnce = false;   // first connect renders no body (DOM already current)

  function postStatus(status) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'orbit-diary:status', payload: { status, running: lastRunning, run: cfg.runId || null } }, window.location.origin);
      }
    } catch (_) { /* cross-origin parent — ignore */ }
  }

  function scheduleIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (destroyed) return;
      // Connected but no recent change and no active process -> idle.
      if (!lastRunning) postStatus('idle');
    }, cfg.liveThresholdMs);
  }

  async function refetchBody(revision) {
    if (destroyed) return;
    if (refetchInFlight) { pendingRevision = Math.max(pendingRevision, revision); return; }
    refetchInFlight = true;
    try {
      const res = await fetch(window.location.href, { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) return;
      const html = await res.text();
      const parsed = new DOMParser().parseFromString(html, 'text/html');
      if (!parsed.body) return;
      // Strip scripts from the incoming body: the already-running closures (this
      // stream, the timestamp decorator) persist across the swap, so re-injecting
      // them would open a second EventSource and loop.
      parsed.body.querySelectorAll('script').forEach(node => node.remove());
      const frag = document.createDocumentFragment();
      for (const node of Array.from(parsed.body.childNodes)) frag.appendChild(document.importNode(node, true));
      document.body.replaceChildren(frag);
      lastAppliedRevision = Math.max(lastAppliedRevision, revision);
      lastChangeAt = Date.now();
      if (typeof window.__orbitApplyDiaryTimestamps === 'function') {
        try { window.__orbitApplyDiaryTimestamps(document); } catch (_) { /* decoration best-effort */ }
      }
      postStatus('changed');
      scheduleIdle();
    } catch (_) {
      /* transient fetch failure — a later revision event will retry */
    } finally {
      refetchInFlight = false;
      if (!destroyed && pendingRevision > lastAppliedRevision) {
        const next = pendingRevision; pendingRevision = 0;
        refetchBody(next);
      }
    }
  }

  function handleEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.running === 'boolean') lastRunning = payload.running;
    const revision = Number(payload.revision) || 0;
    if (payload.type === 'connected') {
      postStatus('connected');
      if (!hasConnectedOnce) {
        // First connect: the DOM already reflects this revision — seed, don't refetch.
        hasConnectedOnce = true;
        if (revision > lastAppliedRevision) lastAppliedRevision = revision;
        scheduleIdle();
        return;
      }
      // Reconnect: only swap the body if the run advanced while we were away.
      if (revision > lastAppliedRevision) refetchBody(revision);
      else scheduleIdle();
      return;
    }
    if (payload.type === 'change') {
      if (revision <= lastAppliedRevision) return; // duplicate / older — ignore
      refetchBody(revision);
    }
  }

  function connect() {
    if (destroyed) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    try { source = new EventSource(cfg.streamUrl); } catch (_) { scheduleReconnect(); return; }
    source.onopen = () => { if (!destroyed) postStatus('connected'); };
    source.onmessage = (event) => {
      let payload = null;
      try { payload = JSON.parse(event.data); } catch (_) { return; }
      handleEvent(payload);
    };
    source.onerror = () => {
      // EventSource retries on its own, but we surface 'disconnected' and
      // hard-reconnect so a permanently-closed stream (readyState CLOSED) recovers.
      postStatus('disconnected');
      if (source && source.readyState === EventSource.CLOSED) {
        try { source.close(); } catch (_) { /* already closed */ }
        source = null;
        scheduleReconnect();
      }
    };
  }

  function scheduleReconnect() {
    if (destroyed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 2000);
  }

  window.addEventListener('pagehide', () => {
    destroyed = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try { source?.close(); } catch (_) { /* already closed */ }
  }, { once: true });

  connect();
})();
</script>`;
}

function diaryIndexHtml(slug, entries) {
  const encodedSlug = encodeURIComponent(slug);
  const rows = entries.map(entry => {
    const queryFile = entry.queryFile;
    const label = entry.label || (entry.legacy ? 'Run #1 history' : basename(entry.filePath));
    // A terminal owner is immutable. A running owner is rechecked in the client
    // against the 30-minute append backstop so an open index cannot lie forever.
    const badge = `<span class="diary-status ${escapeHtml(entry.status)}" data-diary-status data-status="${escapeHtml(entry.status)}" data-mtime="${Number(entry.mtimeMs) || 0}"></span>`;
    const updatedAt = entry.updatedAt || isoTimestampFromMs(entry.mtimeMs);
    return `<li><a href="/projects/${encodedSlug}/diary?file=${encodeURIComponent(queryFile)}"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(entry.legacy ? 'Grandfathered legacy diary' : basename(entry.filePath))}</span><span class="diary-updated">Last updated <time datetime="${escapeHtml(updatedAt || '')}">${escapeHtml(updatedAt || 'Unknown')}</time></span>${badge}</li>`;
  }).join('');
  const staleThresholdMs = RUN_DIARY_STALE_THRESHOLD_MS;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Run diaries</title><style>:root{color-scheme:light dark;font-family:Inter,system-ui,sans-serif}body{margin:0;background:#11100f;color:#f8f3ec;padding:20px;max-width:760px;margin:auto}h1{margin:0 0 6px}p{color:#c6bcb3}ul{padding:0;list-style:none}li{margin:10px 0}a{display:grid;grid-template-columns:1fr auto;gap:5px 14px;padding:15px;border:1px solid #443b34;border-radius:10px;color:inherit;text-decoration:none;background:#1e1b19}a:hover{border-color:#b56c2c}span,time{font-size:13px;color:#c6bcb3}.diary-status{font-weight:700}.diary-status:before{content:'● ';font-size:10px}.diary-status.running{color:#8ee6a6}.diary-status.running:before{animation:orbitDiaryPulse 1.6s ease-in-out infinite}.diary-status.completed{color:#c6bcb3}.diary-status.stale{color:#e6c28e}@keyframes orbitDiaryPulse{0%,100%{opacity:1}50%{opacity:.25}}time{grid-column:1} @media(max-width:620px){body{padding:16px}a{min-height:76px}}</style></head><body><h1>Run diaries</h1><p>Newest runs first. Status reflects each run's writer, not project-wide activity.</p><ul>${rows || '<li>No run diaries yet.</li>'}</ul><script>const f=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});document.querySelectorAll('time[datetime]').forEach(t=>{const d=new Date(t.dateTime);if(!Number.isNaN(d))t.textContent=f.format(d)});const STALE_THRESHOLD=${staleThresholdMs};function refreshDiaryStatuses(){const now=Date.now();document.querySelectorAll('[data-diary-status]').forEach(b=>{let status=b.getAttribute('data-status')||'stale';const mtime=Number(b.getAttribute('data-mtime'))||0;if(status==='running'&&(!mtime||now-mtime>=STALE_THRESHOLD))status='stale';b.textContent=status==='running'?'Running':status==='completed'?'Completed':'Stale';b.className='diary-status '+status;});}refreshDiaryStatuses();setInterval(refreshDiaryStatuses,20000);try{if(window.parent&&window.parent!==window)window.parent.postMessage({type:'orbit-diary:run-selected',payload:{runId:null,queryFile:null}},window.location.origin);}catch(e){}</script></body></html>`;
}

export function parseRunDiaryFeedback(markdown, diaryRunId = null) {
  const source = String(markdown || '').replace(/\r\n/g, '\n');
  const runSections = Array.from(source.matchAll(/^# Feedback channel\s*[—-]\s*run\s+(.+?)\s*$/gmi));
  const header = /^---\n\[([^\]\n]+)\] \[([^\]\n]+)\] \[(directive|observation)\]\n/gm;
  const matches = Array.from(source.matchAll(header));
  return matches.map((match, index) => {
    const chunkEnd = index + 1 < matches.length ? matches[index + 1].index : source.length;
    const chunk = source.slice(match.index + match[0].length, chunkEnd);
    const closing = chunk.lastIndexOf('\n---');
    const text = (closing >= 0 ? chunk.slice(0, closing) : chunk).replace(/\n+$/, '');
    const section = runSections.findLast(heading => heading.index <= match.index);
    return {
      timestamp: match[1],
      author: match[2],
      kind: match[3],
      text,
      runId: section?.[1].trim() || null,
    };
  }).filter(entry => !Number.isNaN(Date.parse(entry.timestamp)) && (!diaryRunId || entry.runId === diaryRunId));
}

export function formatRunDiaryFeedback({ text, kind, author, timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }) {
  const rawText = String(text || '').trim();
  const normalizedKind = kind === 'directive' || rawText.startsWith('!') ? 'directive' : 'observation';
  const safeAuthor = String(author || 'chris').replace(/[\[\]\r\n]/g, '').trim().slice(0, 80) || 'chris';
  return `---\n[${timestamp}] [${safeAuthor}] [${normalizedKind}]\n${rawText}\n---\n`;
}

function runDiaryZoneLocalParts(timestampMs, timeZone) {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(timestampMs));
    const map = {};
    for (const part of parts) {
      if (part.type === 'literal') continue;
      map[part.type] = Number(part.value);
    }
    if (!Number.isFinite(map.year) || !Number.isFinite(map.month) || !Number.isFinite(map.day)) return null;
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: map.hour || 0,
      minute: map.minute || 0,
      second: map.second || 0,
    };
  } catch {
    return null;
  }
}

function runDiaryTimestampFromZone(year, month, day, hour, minute, second, timeZone) {
  const desired = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = desired;
  for (let index = 0; index < 4; index += 1) {
    const local = runDiaryZoneLocalParts(guess, timeZone);
    if (!local) return NaN;
    const projected = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    const diff = desired - projected;
    if (diff === 0) return guess;
    guess += diff;
  }
  const resolved = runDiaryZoneLocalParts(guess, timeZone);
  return resolved
    && resolved.year === year
    && resolved.month === month
    && resolved.day === day
    && resolved.hour === hour
    && resolved.minute === minute
    && resolved.second === second
    ? guess
    : NaN;
}

function runDiaryOffsetMinutes(token) {
  const normalized = String(token || '').trim().toUpperCase();
  if (!normalized) return null;
  if (normalized === 'Z' || normalized === 'UTC' || normalized === 'GMT') return 0;
  if (/^[+-]\d{2}:?\d{2}$/.test(normalized)) {
    const sign = normalized.startsWith('-') ? -1 : 1;
    const digits = normalized.slice(1).replace(':', '');
    const hours = Number(digits.slice(0, 2));
    const minutes = Number(digits.slice(2, 4));
    return sign * ((hours * 60) + minutes);
  }
  const fixedOffsets = {
    EST: -5 * 60,
    EDT: -4 * 60,
    CST: -6 * 60,
    CDT: -5 * 60,
    MST: -7 * 60,
    MDT: -6 * 60,
    PST: -8 * 60,
    PDT: -7 * 60,
  };
  if (Object.prototype.hasOwnProperty.call(fixedOffsets, normalized)) return fixedOffsets[normalized];
  return null;
}

export function parseRunDiaryTimestamp(value) {
  const text = String(value || '').trim();
  if (!text) return NaN;

  const isoMatch = text.match(/\b\d{4}-\d{2}-\d{2}(?:T|\s+)\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|UTC|GMT)|[+-]\d{2}:?\d{2})\b/i);
  if (isoMatch) {
    const normalized = isoMatch[0]
      .replace(/\s+(UTC|GMT)\b/i, 'Z')
      .replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }

  const localMatch = text.match(/\b(\d{4})-(\d{2})-(\d{2})\s*(?:~\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(Z|UTC|GMT|[A-Z]{2,5}|[+-]\d{2}:?\d{2})\b/i);
  if (!localMatch) return NaN;

  const year = Number(localMatch[1]);
  const month = Number(localMatch[2]);
  const day = Number(localMatch[3]);
  let hour = Number(localMatch[4]);
  const minute = Number(localMatch[5]);
  const second = Number(localMatch[6] || 0);
  const meridiem = (localMatch[7] || '').toUpperCase();
  const zoneToken = String(localMatch[8] || '').toUpperCase();
  if (meridiem === 'PM' && hour < 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;

  const offsetMinutes = runDiaryOffsetMinutes(zoneToken);
  if (offsetMinutes != null) return Date.UTC(year, month - 1, day, hour, minute, second) - (offsetMinutes * 60 * 1000);

  const zoneMap = {
    ET: 'America/New_York',
    CT: 'America/Chicago',
    MT: 'America/Denver',
    PT: 'America/Los_Angeles',
  };
  return zoneMap[zoneToken]
    ? runDiaryTimestampFromZone(year, month, day, hour, minute, second, zoneMap[zoneToken])
    : NaN;
}

function runDiaryMeaningfulChildren(root) {
  return Array.from(root?.children || []).filter((element) => {
    const tag = String(element?.tagName || '').toUpperCase();
    return tag && tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'TEMPLATE' && !element.hasAttribute('data-orbit-human-feedback');
  });
}

function runDiaryIsHeading(element) {
  return /^H[1-6]$/.test(String(element?.tagName || '').toUpperCase());
}

function runDiaryIsEntryContainer(element) {
  return /^(ARTICLE|SECTION|LI)$/.test(String(element?.tagName || '').toUpperCase());
}

function runDiaryEntryScope(root) {
  let scope = root;
  for (let depth = 0; depth < 4; depth += 1) {
    const children = runDiaryMeaningfulChildren(scope);
    if (children.length !== 1) return scope;
    const nested = runDiaryMeaningfulChildren(children[0]);
    const containerCount = nested.filter(runDiaryIsEntryContainer).length;
    const headingCount = nested.filter(runDiaryIsHeading).length;
    if (containerCount >= 2 || headingCount >= 2) {
      scope = children[0];
      continue;
    }
    return scope;
  }
  return scope;
}

function runDiaryElementTimestampMs(element) {
  if (!element) return NaN;
  const candidates = [];
  const raw = element.getAttribute?.('datetime')
    || element.getAttribute?.('data-timestamp')
    || element.getAttribute?.('data-orbit-utc')
    || element.dataset?.timestamp
    || element.dataset?.orbitUtc;
  if (raw) candidates.push(raw);
  if (runDiaryIsHeading(element) && element.textContent) candidates.push(element.textContent);
  const directHeading = runDiaryMeaningfulChildren(element).find(runDiaryIsHeading);
  if (directHeading?.textContent) candidates.push(directHeading.textContent);
  const timedDescendant = element.querySelector?.('time[datetime],[datetime],[data-timestamp],[data-orbit-utc]');
  if (timedDescendant) {
    const descendantRaw = timedDescendant.getAttribute('datetime')
      || timedDescendant.getAttribute('data-timestamp')
      || timedDescendant.getAttribute('data-orbit-utc')
      || timedDescendant.dataset?.timestamp
      || timedDescendant.dataset?.orbitUtc;
    if (descendantRaw) candidates.push(descendantRaw);
    if (timedDescendant.textContent) candidates.push(timedDescendant.textContent);
  }
  if (element.textContent) candidates.push(element.textContent.slice(0, 300));
  for (const candidate of candidates) {
    const parsed = parseRunDiaryTimestamp(candidate);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function runDiaryEntryAnchors(root) {
  const scope = runDiaryEntryScope(root);
  const children = runDiaryMeaningfulChildren(scope);
  const containers = children.filter(runDiaryIsEntryContainer);
  if (containers.length >= 2) {
    return { scope, anchors: containers.map(anchor => ({ anchor, time: runDiaryElementTimestampMs(anchor) })) };
  }
  const headings = children.filter(runDiaryIsHeading);
  if (headings.length >= 2) {
    return { scope, anchors: headings.map(anchor => ({ anchor, time: runDiaryElementTimestampMs(anchor) })) };
  }
  if (children.length > 0) {
    return { scope, anchors: [{ anchor: children[0], time: runDiaryElementTimestampMs(scope) }] };
  }
  return { scope, anchors: [] };
}

export function interleaveRunDiaryFeedbackDocument(rootOrDocument, feedbackEntries, createCard) {
  const root = rootOrDocument?.body || rootOrDocument;
  if (!root || typeof createCard !== 'function') return [];
  const { scope, anchors } = runDiaryEntryAnchors(root);
  const entries = Array.isArray(feedbackEntries)
    ? [...feedbackEntries]
      .filter(entry => entry && Number.isFinite(parseRunDiaryTimestamp(entry.timestamp)))
      .sort((a, b) => parseRunDiaryTimestamp(a.timestamp) - parseRunDiaryTimestamp(b.timestamp))
    : [];
  const inserted = [];
  for (const entry of entries) {
    const card = createCard(entry);
    inserted.push(card);
    const entryTime = parseRunDiaryTimestamp(entry.timestamp);
    const nextAnchor = anchors.find(item => Number.isFinite(item.time) && entryTime < item.time);
    if (nextAnchor?.anchor?.parentNode) nextAnchor.anchor.parentNode.insertBefore(card, nextAnchor.anchor);
    else scope.appendChild(card);
  }
  return inserted;
}

const RUN_DIARY_FEEDBACK_BROWSER_HELPERS = [
  runDiaryZoneLocalParts,
  runDiaryTimestampFromZone,
  runDiaryOffsetMinutes,
  parseRunDiaryTimestamp,
  runDiaryMeaningfulChildren,
  runDiaryIsHeading,
  runDiaryIsEntryContainer,
  runDiaryEntryScope,
  runDiaryElementTimestampMs,
  runDiaryEntryAnchors,
  interleaveRunDiaryFeedbackDocument,
].map(fn => fn.toString()).join('\n');

function feedbackPath(diary) {
  return diary.feedbackFilePath || join(diary.directory, 'feedback.md');
}

function diaryAuthor(req) {
  return req.orbitAuthenticatedUser?.author || req.tokenEntry?.label || req.sivantsJwt?.email || 'chris';
}

function diaryScopeAllowed(req, slug, write) {
  const scope = req.tokenEntry?.scope || 'full';
  if (write && scope === 'readonly') return false;
  return !scope.startsWith('project:') || scope.slice('project:'.length) === slug;
}

// Verbatim disclosure shown to read-only share viewers (and in the manage panel).
export const RUN_DIARY_SHARE_DISCLOSURE = 'Anyone with this link can view this diary run until you revoke it. They cannot edit or send feedback.';

function diaryWrapperHtml({ slug, selectedFile = '', diaryFileBase = 'run-diary', readOnly = false, diary = null, entries = [] }) {
  const encodedSlug = encodeURIComponent(slug);
  const selectedQuery = selectedFile ? `?file=${encodeURIComponent(selectedFile)}` : '';
  const metadata = refreshRunDiaryMetadata(diary);
  // A share session must never learn the names of runs outside its token scope,
  // so the run-tab strip only exists for fully authenticated viewers.
  const runEntries = readOnly || !Array.isArray(entries) ? [] : entries;
  const tabEntries = runEntries.map(entry => ({
    queryFile: entry.queryFile || '',
    runId: diaryRunId({ selectedFile: entry.queryFile || entry.filePath || '' }),
    label: entry.label || (entry.legacy ? 'Run #1 history' : basename(entry.filePath || entry.queryFile || '')),
    status: entry.status || 'completed',
    createdAt: entry.createdAt || null,
    updatedAt: entry.updatedAt || null,
    mtimeMs: Number(entry.mtimeMs) || 0,
  }));
  const payload = inlineJson({
    slug,
    selectedFile,
    diaryFileBase,
    readOnly: !!readOnly,
    createdAt: metadata?.createdAt || null,
    updatedAt: metadata?.updatedAt || null,
    mtimeMs: Number(metadata?.mtimeMs) || 0,
    entries: tabEntries,
  });
  const entryHeader = `<header class="diary-entry-header" aria-label="Diary entry timestamps"><strong id="diary-run-label">${escapeHtml(diaryFileBase)}</strong><span>Created <time id="diary-run-created" datetime="${escapeHtml(metadata?.createdAt || '')}" data-diary-file-timestamp>${escapeHtml(metadata?.createdAt || 'Unknown')}</time></span><span>Last updated <time id="diary-run-updated" datetime="${escapeHtml(metadata?.updatedAt || '')}" data-diary-file-timestamp>${escapeHtml(metadata?.updatedAt || 'Unknown')}</time></span></header>`;
  // Read-only share sessions get a disclosure banner instead of the feedback
  // composer — the server rejects their writes anyway, so we never show controls
  // that would 403. Existing feedback still renders (read is allowed).
  const barHtml = readOnly
    ? `<div class="bar" data-readonly="1"><div class="share-note" style="grid-column:1/-1;font-size:12px;font-weight:600;color:#d7b38d">${escapeHtml(RUN_DIARY_SHARE_DISCLOSURE)}</div><div id="status" role="status"></div></div>`
    : `<form class="bar" id="feedback-form"><textarea id="feedback-text" maxlength="${RUN_DIARY_FEEDBACK_MAX_CHARS}" required placeholder="Leave an observation or directive for the next iteration…"></textarea><select id="feedback-kind" aria-label="Feedback kind"><option value="observation">Observation</option><option value="directive">Directive</option></select><button id="feedback-send" type="submit">Send</button><button id="export-pdf" type="button" hidden>Export PDF</button><div id="status" role="status"></div></form>`;
  const matchedIndex = tabEntries.findIndex(entry => entry.queryFile === selectedFile);
  const activeIndex = tabEntries.length === 0 ? -1 : (matchedIndex === -1 ? 0 : matchedIndex);
  const tabsHtml = activeIndex === -1
    ? ''
    : `<div id="orbit-diary-tabs" role="tablist" aria-label="Run diaries">${tabEntries.map((entry, index) => {
      const active = index === activeIndex;
      const statusLabel = entry.status === 'running' ? 'Running' : entry.status === 'stale' ? 'Stale' : 'Completed';
      return `<button type="button" class="diary-tab" id="orbit-diary-tab-${index}" role="tab" data-query-file="${escapeHtml(entry.queryFile)}" data-run-id="${escapeHtml(entry.runId)}" data-status="${escapeHtml(entry.status)}" data-mtime="${entry.mtimeMs}" aria-selected="${active ? 'true' : 'false'}" aria-controls="orbit-diary-panel" tabindex="${active ? '0' : '-1'}"><span class="diary-tab-label">${escapeHtml(entry.label)}</span><span class="diary-tab-status">${statusLabel}</span></button>`;
    }).join('')}</div>`;
  const panelLabel = activeIndex === -1 ? ' aria-label="Run diary"' : ` aria-labelledby="orbit-diary-tab-${activeIndex}"`;
  const bodyClass = tabsHtml ? ' class="has-diary-tabs"' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>Run diary</title><style>
:root{color-scheme:light dark;font-family:Inter,system-ui,sans-serif}*{box-sizing:border-box}body{margin:0;background:#11100f;color:#f8f3ec}.diary-entry-header{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 16px;padding:12px 14px;border-bottom:1px solid #443b34;background:#181614;font:600 13px/1.35 Inter,system-ui,sans-serif}.diary-entry-header strong{margin-right:auto;color:#f8f3ec}.diary-entry-header span{color:#c6bcb3}.bar{position:sticky;top:0;z-index:10;display:grid;grid-template-columns:minmax(180px,1fr) auto auto auto;gap:8px;padding:10px;background:rgba(24,22,20,.97);border-bottom:1px solid #443b34}textarea{min-height:38px;max-height:120px;resize:vertical;border:1px solid #5c5047;border-radius:8px;padding:9px 10px;background:#1e1b19;color:inherit;font:inherit}select,button{border:1px solid #66584d;border-radius:8px;padding:0 12px;background:#2b2521;color:inherit;font-weight:700}button{background:#9a5b24;border-color:#b56c2c;cursor:pointer}button:disabled{opacity:.55;cursor:wait}#export-pdf{background:#2b2521;border-color:#66584d}#export-pdf[hidden]{display:none!important}#status{grid-column:1/-1;font-size:12px;color:#d7b38d}#orbit-diary-tabs{display:flex;gap:6px;align-items:stretch;overflow-x:auto;padding:8px 10px;background:#181614;border-bottom:1px solid #443b34;white-space:nowrap;scrollbar-width:thin}.diary-tab{flex:0 0 auto;display:inline-flex;flex-direction:column;align-items:flex-start;gap:2px;max-width:min(280px,72vw);padding:6px 10px;border:1px solid #443b34;border-radius:8px;background:#1e1b19;color:#c6bcb3;font:600 12px/1.2 Inter,system-ui,sans-serif;cursor:pointer}.diary-tab:hover{border-color:#66584d;color:#f8f3ec}.diary-tab[aria-selected="true"]{background:#2b2521;border-color:#b56c2c;color:#f8f3ec}.diary-tab:focus-visible{outline:2px solid #b56c2c;outline-offset:2px}.diary-tab-label{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.diary-tab-status{font-size:10px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:#8a7f75}.diary-tab[aria-selected="true"] .diary-tab-status{color:#d7b38d}.diary-tab[data-status="running"] .diary-tab-status{color:#8ee6a6}.diary-tab[data-status="stale"] .diary-tab-status{color:#e6c28e}iframe{display:block;width:100%;height:calc(100vh - 122px);border:0;background:#fff}body.has-diary-tabs iframe{height:calc(100vh - 172px)}@media(max-width:620px){body{padding-bottom:132px}.diary-entry-header{padding:10px 12px}.diary-entry-header strong{flex-basis:100%}.bar{position:fixed;inset:auto 0 0;grid-template-columns:1fr auto auto;gap:7px;padding:8px calc(10px + env(safe-area-inset-right,0px)) calc(8px + env(safe-area-inset-bottom,0px)) calc(10px + env(safe-area-inset-left,0px));border-top:1px solid #443b34;border-bottom:0}.bar textarea{grid-column:1/-1;grid-row:1;min-height:44px;max-height:92px;font-size:16px}.bar select,.bar button{height:44px;font-size:14px}#export-pdf{display:none!important}#status{min-height:16px;line-height:16px}iframe{height:calc(100vh - 216px)}iframe img{max-width:100%;height:auto}body.has-diary-tabs iframe{height:calc(100vh - 268px)}}@media print{#orbit-diary-tabs{display:none!important}}
 </style></head><body${bodyClass}>${barHtml}${tabsHtml}<section id="orbit-diary-panel" role="tabpanel" tabindex="0" data-diary-workspace="1"${panelLabel}>${entryHeader}<iframe id="agent-diary" title="Agent run diary" src="/projects/${encodedSlug}/diary/agent${selectedQuery}"></iframe></section>
<script>
const diaryMeta=${payload};
const slug=diaryMeta.slug;
const staleThresholdMs=${RUN_DIARY_STALE_THRESHOLD_MS};
const runEntries=Array.isArray(diaryMeta.entries)?diaryMeta.entries:[];
const frame=document.getElementById('agent-diary');
const exportButton=document.getElementById('export-pdf');
const tabsRoot=document.getElementById('orbit-diary-tabs');
const tabs=tabsRoot?Array.from(tabsRoot.querySelectorAll('[role="tab"]')):[];
const workspace=document.getElementById('orbit-diary-panel');
const runLabel=document.getElementById('diary-run-label');
const createdTime=document.getElementById('diary-run-created');
const updatedTime=document.getElementById('diary-run-updated');
const statusLine=document.getElementById('status');
let feedback=[];
let selectedQuery=diaryMeta.selectedFile?('?file='+encodeURIComponent(diaryMeta.selectedFile)):'';
const displayFormat=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
function formatTimestamp(raw){const date=new Date(raw);if(Number.isNaN(date.getTime()))return null;return{display:displayFormat.format(date),title:'UTC: '+raw};}document.querySelectorAll('[data-diary-file-timestamp]').forEach(element=>{const formatted=formatTimestamp(element.getAttribute('datetime'));if(formatted){element.textContent=formatted.display;element.title=formatted.title;}});
function entryFor(queryFile){for(const entry of runEntries){if((entry.queryFile||'')===(queryFile||''))return entry;}return null;}
function fallbackEntry(tab){const queryFile=tab?tab.getAttribute('data-query-file'):'';const labelNode=tab?tab.querySelector('.diary-tab-label'):null;return{queryFile:queryFile||'',runId:tab?tab.getAttribute('data-run-id'):null,label:labelNode?labelNode.textContent:(tab?tab.getAttribute('data-run-id'):null),status:tab?tab.getAttribute('data-status'):'',createdAt:null,updatedAt:null,mtimeMs:Number(tab&&tab.getAttribute('data-mtime'))||0};}
let activeEntry=entryFor(diaryMeta.selectedFile)||{queryFile:diaryMeta.selectedFile||'',runId:diaryMeta.diaryFileBase||null,label:diaryMeta.diaryFileBase||null,status:'',createdAt:diaryMeta.createdAt||null,updatedAt:diaryMeta.updatedAt||null,mtimeMs:Number(diaryMeta.mtimeMs)||0};
function agentSrc(queryFile){return '/projects/'+encodeURIComponent(slug)+'/diary/agent'+(queryFile?('?file='+encodeURIComponent(queryFile)):'');}
function queryFor(queryFile){return queryFile?('?file='+encodeURIComponent(queryFile)):'';}
function setStatusText(text){if(statusLine)statusLine.textContent=text;}
function setTimestampElement(element,iso){if(!element)return;element.setAttribute('datetime',iso||'');if(iso){const formatted=formatTimestamp(iso);element.textContent=formatted?formatted.display:iso;element.title=formatted?formatted.title:'';}else{element.textContent='Unknown';element.title='';}}
function applyHeader(entry){if(runLabel)runLabel.textContent=entry.label||entry.runId||'run-diary';setTimestampElement(createdTime,entry.createdAt||'');setTimestampElement(updatedTime,entry.updatedAt||(entry.mtimeMs?new Date(entry.mtimeMs).toISOString():''));}
function applyActiveTab(entry){for(const tab of tabs){const on=(tab.getAttribute('data-query-file')||'')===(entry.queryFile||'');tab.setAttribute('aria-selected',on?'true':'false');tab.tabIndex=on?0:-1;if(!on)continue;if(workspace&&tab.id)workspace.setAttribute('aria-labelledby',tab.id);if(typeof tab.scrollIntoView==='function'){try{tab.scrollIntoView({block:'nearest',inline:'nearest'});}catch(_){/* best effort */}}}}
function postToDashboard(detail){try{if(window.parent&&window.parent!==window)window.parent.postMessage({type:'orbit-diary:run-selected',payload:detail},window.location.origin);}catch(_){/* cross-origin parent */}}
function postStatusToDashboard(payload){try{if(window.parent&&window.parent!==window)window.parent.postMessage({type:'orbit-diary:status',payload:payload},window.location.origin);}catch(_){/* cross-origin parent */}}
function applyActiveEntry(entry,options){const opts=options||{};if(!entry)return;activeEntry=entry;diaryMeta.selectedFile=entry.queryFile||'';diaryMeta.diaryFileBase=entry.runId||diaryMeta.diaryFileBase||'run-diary';selectedQuery=queryFor(diaryMeta.selectedFile);applyHeader(entry);applyActiveTab(entry);const nextSrc=agentSrc(entry.queryFile);if(frame&&frame.getAttribute('src')!==nextSrc)frame.setAttribute('src',nextSrc);if(opts.updateUrl!==false&&window.history&&typeof window.history.replaceState==='function'){try{window.history.replaceState(null,'',window.location.pathname+selectedQuery);}catch(_){/* history unavailable */}}postToDashboard({runId:entry.runId||null,queryFile:entry.queryFile||null});feedback=[];setStatusText('');refresh();}
function selectTab(tab,options){if(!tab)return;applyActiveEntry(entryFor(tab.getAttribute('data-query-file')||'')||fallbackEntry(tab));if(options&&options.focus){try{tab.focus();}catch(_){/* not focusable */}}}
if(tabsRoot){tabsRoot.addEventListener('click',event=>{const target=event.target&&event.target.closest?event.target.closest('[role="tab"]'):null;if(!target||tabs.indexOf(target)<0)return;event.preventDefault();selectTab(target);});tabsRoot.addEventListener('keydown',event=>{const focused=tabs.indexOf(document.activeElement);const selected=tabs.findIndex(tab=>tab.getAttribute('aria-selected')==='true');const index=focused>=0?focused:selected;if(index<0)return;let next=null;if(event.key==='ArrowRight'||event.key==='Right')next=(index+1)%tabs.length;else if(event.key==='ArrowLeft'||event.key==='Left')next=(index-1+tabs.length)%tabs.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=tabs.length-1;else if(event.key==='Enter'||event.key===' '||event.key==='Spacebar')next=index;else return;event.preventDefault();selectTab(tabs[next],{focus:true});});}
function refreshTabStatuses(){const now=Date.now();for(const tab of tabs){let status=tab.getAttribute('data-status')||'completed';const mtime=Number(tab.getAttribute('data-mtime'))||0;if(status==='running'&&(!mtime||now-mtime>=staleThresholdMs))status='stale';tab.setAttribute('data-status',status);const badge=tab.querySelector('.diary-tab-status');if(badge)badge.textContent=status==='running'?'Running':status==='stale'?'Stale':'Completed';}}
refreshTabStatuses();
if(tabs.length)setInterval(refreshTabStatuses,20000);
function humanCard(doc,entry){const card=doc.createElement('aside');card.dataset.orbitHumanFeedback='1';card.dataset.timestamp=entry.timestamp;card.style.cssText='margin:14px 0;padding:12px 14px;border:1px solid '+(entry.kind==='directive'?'#d97706':'#2563eb')+';border-left-width:5px;border-radius:8px;background:'+(entry.kind==='directive'?'#fff7ed':'#eff6ff')+';color:#1f2937;font-family:Inter,system-ui,sans-serif';const meta=doc.createElement('div');meta.style.cssText='font-size:11px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;margin-bottom:6px;color:'+(entry.kind==='directive'?'#9a3412':'#1d4ed8');meta.append(doc.createTextNode(entry.author+' · '+entry.kind+' · '));const time=doc.createElement('time');const formatted=formatTimestamp(entry.timestamp);time.textContent=formatted?.display||entry.timestamp;time.title=formatted?.title||entry.timestamp;time.dateTime=entry.timestamp;meta.append(time);const body=doc.createElement('div');body.style.whiteSpace='pre-wrap';body.textContent=entry.text;card.append(meta,body);return card}
${RUN_DIARY_FEEDBACK_BROWSER_HELPERS}
function merge(){let doc;try{doc=frame.contentDocument}catch{return}if(!doc?.body)return;doc.querySelectorAll('[data-orbit-human-feedback]').forEach(el=>el.remove());interleaveRunDiaryFeedbackDocument(doc,feedback,entry=>humanCard(doc,entry))}
async function refresh(){try{const res=await fetch('/projects/'+encodeURIComponent(slug)+'/diary/feedback'+selectedQuery,{cache:'no-store'});if(!res.ok)return;feedback=(await res.json()).entries||[];merge();}catch(_){/* transient failure keeps the last successful entries */}}
function syncExportAvailability(){if(exportButton)exportButton.hidden=!(window.orbit&&window.orbit.diary&&typeof window.orbit.diary.exportPdf==='function');}
frame.addEventListener('load',refresh);
const feedbackForm=document.getElementById('feedback-form');
if(feedbackForm)feedbackForm.addEventListener('submit',async event=>{event.preventDefault();const text=document.getElementById('feedback-text');const kind=document.getElementById('feedback-kind');const send=document.getElementById('feedback-send');const status=document.getElementById('status');send.disabled=true;status.textContent='Sending…';try{const res=await fetch('/projects/'+encodeURIComponent(slug)+'/diary/feedback'+selectedQuery,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:text.value,kind:kind.value})});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||'Feedback could not be sent.');text.value='';status.textContent='Sent for the next iteration.';await refresh()}catch(error){status.textContent=error.message}finally{send.disabled=false}});
if(exportButton)exportButton.addEventListener('click',async()=>{const status=document.getElementById('status');const previousStatus=status.textContent;exportButton.disabled=true;status.textContent='Preparing PDF…';try{const result=await window.orbit.diary.exportPdf({slug,selectedFile:diaryMeta.selectedFile,diaryFileBase:diaryMeta.diaryFileBase});status.textContent=result?.canceled?'':(result?.filePath?'PDF saved.':'');}catch(error){status.textContent=error?.message||'PDF export failed.'}finally{exportButton.disabled=false;if(!status.textContent&&previousStatus)status.textContent=previousStatus}});
syncExportAvailability();
(function(){
  // A wrapper rendered inside its own agent-diary frame is the recursive
  // wrapper/composer/frame state this workspace exists to prevent; escape to the
  // top-level document instead of rendering a second composer and frame.
  try{
    const container=window.frameElement;
    if(container&&container.id==='agent-diary'){
      try{window.top.location.replace(window.location.href);}
      catch(_){try{window.open(window.location.href,'_top');}catch(_){/* navigation unavailable */}}
    }
  }catch(_){/* cross-origin frame access */}
  const selfDetail=()=>({runId:activeEntry.runId||null,queryFile:activeEntry.queryFile||null});
  // This wrapper is showing a specific run; announce it to the dashboard toolbar on load.
  postToDashboard(selfDetail());
  window.addEventListener('load',()=>postToDashboard(selfDetail()),{once:true});
  // Forward the inner agent doc's run identity + livestream status up to the dashboard, validating the source.
  window.addEventListener('message',event=>{
    if(event.origin!==window.location.origin)return;
    if(event.source!==frame.contentWindow)return;
    const data=event.data;
    if(!data)return;
    if(data.type==='orbit-diary:run-selected'){postToDashboard(data.payload||selfDetail());return;}
    if(data.type==='orbit-diary:status'){
      const payload=data.payload||{};
      // A replaced frame can emit one last status; a run that is not the selected
      // run must never drive the selected run's liveness pill.
      if(payload.run&&activeEntry&&activeEntry.runId&&payload.run!==activeEntry.runId)return;
      postStatusToDashboard(payload);
      // The inner doc swapped its body in place, wiping our interleaved feedback
      // cards. Re-fetch + re-merge them so human notes survive a live update.
      if(payload.status==='changed')refresh();
    }
  });
})();
</script></body></html>`;
}

function diaryPrintHtml({ slug, projectLabel, diary, agentHtml, feedback, exportTimestamp }) {
  const payload = inlineJson({
    slug,
    projectLabel,
    runId: diaryRunId(diary),
    exportTimestamp,
    agentHtml,
    feedback,
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(projectLabel)} · ${escapeHtml(diaryRunId(diary))} · PDF export</title><style>
*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;color:#111827;font-family:Inter,system-ui,sans-serif}body{padding:18mm 16mm 20mm}.orbit-diary-export-header{display:flex;justify-content:space-between;gap:16px;align-items:flex-end;padding-bottom:12px;margin-bottom:18px;border-bottom:1px solid #d1d5db}.orbit-diary-export-header strong{display:block;font-size:18px;line-height:1.2}.orbit-diary-export-meta{font-size:12px;color:#4b5563;text-align:right}.orbit-diary-export-meta span{display:block}.orbit-diary-export-root img,.orbit-diary-export-root video,.orbit-diary-export-root canvas,.orbit-diary-export-root svg{max-width:100%!important;height:auto!important}.orbit-diary-export-root pre,.orbit-diary-export-root code{max-width:100%;overflow-wrap:anywhere;white-space:pre-wrap}.orbit-diary-export-root article,.orbit-diary-export-root section,.orbit-diary-export-root aside,.orbit-diary-export-root figure,.orbit-diary-export-root table,.orbit-diary-export-root pre,.orbit-diary-export-root blockquote,.orbit-diary-export-root img{break-inside:avoid-page;page-break-inside:avoid}.orbit-diary-export-root h1,.orbit-diary-export-root h2,.orbit-diary-export-root h3,.orbit-diary-export-root h4{break-after:avoid-page;page-break-after:avoid}.orbit-diary-broken-image{display:inline-block;padding:10px 12px;border:1px dashed #d97706;border-radius:8px;background:#fff7ed;color:#9a3412;font-size:12px}.orbit-diary-export-ready .orbit-diary-export-pending{display:none}@page{margin:14mm}@media print{body{padding:0}.orbit-diary-export-header{margin-top:0}}
</style></head><body><header class="orbit-diary-export-header"><div><strong>${escapeHtml(projectLabel)}</strong><div>Run: ${escapeHtml(diaryRunId(diary))}</div></div><div class="orbit-diary-export-meta"><span>Project: ${escapeHtml(slug)}</span><span>Exported: ${escapeHtml(exportTimestamp)}</span></div></header><main id="diary-export-root" class="orbit-diary-export-root" aria-label="Exported run diary"><p class="orbit-diary-export-pending">Preparing diary export…</p></main><script>
const exportPayload=${payload};
const exportRoot=document.getElementById('diary-export-root');
const exportDisplayFormat=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
function exportFormatTimestamp(raw){const date=new Date(raw);if(Number.isNaN(date.getTime()))return null;return{display:exportDisplayFormat.format(date),title:'UTC: '+raw};}
function exportApplyDiaryTimestamps(scope){const timestampPattern=/\\b\\d{4}-\\d{2}-\\d{2}(?:T|\\s+)\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:\\s*(?:Z|UTC)|[+-]\\d{2}:?\\d{2})\\b/gi;scope.querySelectorAll('time,[datetime],[data-timestamp]').forEach(element=>{const raw=element.getAttribute('datetime')||element.getAttribute('data-timestamp');const formatted=raw?exportFormatTimestamp(raw):null;if(!formatted)return;element.textContent=formatted.display;element.title=formatted.title;element.setAttribute('data-orbit-utc',raw);});const walker=document.createTreeWalker(scope,NodeFilter.SHOW_TEXT);const nodes=[];for(let node=walker.nextNode();node;node=walker.nextNode())nodes.push(node);for(const node of nodes){if(!node.nodeValue||node.parentElement?.closest('script,style,pre,code,[data-orbit-utc]'))continue;timestampPattern.lastIndex=0;if(!timestampPattern.test(node.nodeValue))continue;timestampPattern.lastIndex=0;const fragment=document.createDocumentFragment();let cursor=0;node.nodeValue.replace(timestampPattern,(raw,offset)=>{fragment.append(document.createTextNode(node.nodeValue.slice(cursor,offset)));const formatted=exportFormatTimestamp(raw);if(!formatted){fragment.append(document.createTextNode(raw));}else{const span=document.createElement('span');span.textContent=formatted.display;span.title=formatted.title;span.setAttribute('data-orbit-utc',raw);fragment.append(span);}cursor=offset+raw.length;return raw;});fragment.append(document.createTextNode(node.nodeValue.slice(cursor)));node.replaceWith(fragment);}}
function exportHumanCard(entry){const card=document.createElement('aside');card.dataset.orbitHumanFeedback='1';card.dataset.timestamp=entry.timestamp;card.style.cssText='margin:14px 0;padding:12px 14px;border:1px solid '+(entry.kind==='directive'?'#d97706':'#2563eb')+';border-left-width:5px;border-radius:8px;background:'+(entry.kind==='directive'?'#fff7ed':'#eff6ff')+';color:#1f2937;font-family:Inter,system-ui,sans-serif';const meta=document.createElement('div');meta.style.cssText='font-size:11px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;margin-bottom:6px;color:'+(entry.kind==='directive'?'#9a3412':'#1d4ed8');meta.append(document.createTextNode(entry.author+' · '+entry.kind+' · '));const time=document.createElement('time');const formatted=exportFormatTimestamp(entry.timestamp);time.textContent=formatted?.display||entry.timestamp;time.title=formatted?.title||entry.timestamp;time.dateTime=entry.timestamp;meta.append(time);const body=document.createElement('div');body.style.whiteSpace='pre-wrap';body.textContent=entry.text;card.append(meta,body);return card}
${RUN_DIARY_FEEDBACK_BROWSER_HELPERS}
function exportMergeFeedback(entries){exportRoot.querySelectorAll('[data-orbit-human-feedback]').forEach(el=>el.remove());interleaveRunDiaryFeedbackDocument(exportRoot,entries,exportHumanCard)}
async function exportWaitForImages(){const images=Array.from(exportRoot.querySelectorAll('img'));await Promise.race([Promise.all(images.map(image=>image.complete?Promise.resolve():new Promise(resolve=>{image.addEventListener('load',resolve,{once:true});image.addEventListener('error',resolve,{once:true});}))),new Promise(resolve=>setTimeout(resolve,10000))]);if(document.fonts?.ready){try{await Promise.race([document.fonts.ready,new Promise(resolve=>setTimeout(resolve,2000))]);}catch{}}}
async function bootstrapDiaryExport(){const parser=new DOMParser();const parsed=parser.parseFromString(exportPayload.agentHtml,'text/html');for(const styleNode of parsed.head.querySelectorAll('style,link[rel="stylesheet"]')){document.head.appendChild(document.importNode(styleNode,true));}document.body.className=[document.body.className,parsed.body.className].filter(Boolean).join(' ');const bodyStyle=parsed.body.getAttribute('style');if(bodyStyle)document.body.style.cssText+=';'+bodyStyle;const fragment=document.createDocumentFragment();for(const node of Array.from(parsed.body.childNodes)){if(node.nodeType===Node.ELEMENT_NODE&&node.tagName==='SCRIPT')continue;fragment.appendChild(document.importNode(node,true));}exportRoot.replaceChildren(fragment);exportApplyDiaryTimestamps(exportRoot);exportMergeFeedback(exportPayload.feedback||[]);await exportWaitForImages();document.body.classList.add('orbit-diary-export-ready');document.body.dataset.orbitDiaryPdfReady='1';window.__orbitDiaryPdfReady=true;}
bootstrapDiaryExport().catch(error=>{exportRoot.innerHTML='<p>PDF export failed.</p>';document.body.dataset.orbitDiaryPdfReady='error';window.__orbitDiaryPdfReady='error';console.error(error);});
</script></body></html>`;
}

export function mountRunDiaryRoutes({
  app,
  getProjects,
  getRunStatus = () => ({}),
  requireReadAccess = (_req, _res, next) => next(),
  shareStore = null,
  shareBaseUrl = () => '',
  sendPush = sendMobilePushNotification,
}) {
  // ── Share-session helpers (#5054) ─────────────────────────────────────────
  // A request is either fully authenticated (dashboard login / localhost) or
  // carries one or more read-only share sessions attached upstream by
  // _requireDiaryReadAccess. Share sessions are scoped to specific run ids.
  const shareSessions = (req) => (Array.isArray(req.diaryShareSessions) ? req.diaryShareSessions : []);
  const shareRunIds = (req) => shareSessions(req).map((s) => s.runId);
  const shareAllowsRun = (req, runId) => shareRunIds(req).includes(runId);
  // A request is share-restricted only when it is NOT a full dashboard login AND
  // actually carries share session(s). When neither flag is set (the passthrough
  // default, e.g. localhost/tests) access is unrestricted, matching prior behavior.
  const isShareRestricted = (req) => !req.diaryFullAuth && shareSessions(req).length > 0;

  // Headers for any response served to a share session: never cache across
  // tokens (global Cache-Control is already no-store; Vary:Cookie is belt-and-
  // suspenders per #4951) and never leak the URL via Referer on shared pages.
  function applyShareHeaders(req, res) {
    if (!isShareRestricted(req)) return;
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.vary('Cookie');
  }

  // The queryFile that reaches a given canonical run id (or null). Used to force
  // share sessions onto exactly their token's run, ignoring any ?file they pass.
  function queryFileForRun(project, runId) {
    for (const entry of listRunDiaries(project)) {
      if (diaryRunId({ selectedFile: entry.queryFile }) === runId) return entry.queryFile;
    }
    return null;
  }

  function shareBase() {
    try { return String(shareBaseUrl() || '').replace(/\/+$/, ''); } catch { return ''; }
  }
  function buildShareUrl(slug, tokenId) {
    return `${shareBase()}/projects/${encodeURIComponent(slug)}/diary/s/${encodeURIComponent(tokenId)}`;
  }

  function projectDiary(req, res, write = false, fileOverride) {
    const projects = typeof getProjects === 'function' ? getProjects() : {};
    const project = projects?.[req.params.slug];
    if (!project) {
      res.status(404).json({ error: `Project '${req.params.slug}' not found.` });
      return null;
    }
    if (!diaryScopeAllowed(req, req.params.slug, write)) {
      res.status(403).json({ error: 'Unauthorized' });
      return null;
    }
    const requestedFile = fileOverride !== undefined ? fileOverride : req.query?.file;
    const diary = resolveDiaryFile(project, requestedFile);
    if (!diary?.exists) {
      noDiaryResponse(res, req.params.slug, !!diary?.configured);
      return null;
    }
    // Share sessions can only ever reach their own token's run — never another
    // run of the same (or any) project, regardless of the ?file they supply.
    if (isShareRestricted(req)) {
      applyShareHeaders(req, res);
      if (!shareAllowsRun(req, diaryRunId(diary))) {
        res.status(403).json({ error: 'This share link is scoped to a different run.' });
        return null;
      }
    }
    return diary;
  }

  app.get('/projects/:slug/diary', requireReadAccess, (req, res) => {
    const projects = typeof getProjects === 'function' ? getProjects() : {};
    const project = projects?.[req.params.slug];
    if (!project) return res.status(404).json({ error: `Project '${req.params.slug}' not found.` });
    if (!diaryScopeAllowed(req, req.params.slug, false)) return res.status(403).json({ error: 'Unauthorized' });

    const readOnly = isShareRestricted(req);
    applyShareHeaders(req, res);

    const diary = resolveRunDiary(project);
    if (req.query.check === '1') {
      res.set('Cache-Control', 'no-store');
      return diary?.exists
        ? res.json({ available: true, configured: true, isIndex: !!diary.isIndex })
        : res.status(404).json({ available: false, configured: !!diary?.configured });
    }
    if (!diary?.exists) return noDiaryResponse(res, req.params.slug, !!diary?.configured);
    if (diary.isIndex) {
      // A share session must never see the run index (which lists every run).
      // Force it onto exactly its token's run; ignore any ?file it supplies.
      if (readOnly) {
        const forcedFile = shareRunIds(req).map((runId) => queryFileForRun(project, runId)).find(Boolean);
        if (!forcedFile) return noDiaryResponse(res, req.params.slug, true);
        const selected = resolveDiaryFile(project, forcedFile);
        if (!selected?.exists) return noDiaryResponse(res, req.params.slug, true);
        return res.set('Cache-Control', 'no-store').type('html').send(diaryWrapperHtml({
          slug: req.params.slug,
          selectedFile: forcedFile,
          diaryFileBase: diaryRunId(selected),
          readOnly: true,
          diary: selected,
        }));
      }
      const entries = listRunDiaries(project, (run) => getRunStatus(req.params.slug, run));
      if (typeof req.query.file === 'string') {
        const selected = resolveDiaryFile(project, req.query.file);
        if (!selected?.exists) return noDiaryResponse(res, req.params.slug, true);
        return res.set('Cache-Control', 'no-store').type('html').send(diaryWrapperHtml({
          slug: req.params.slug,
          selectedFile: selected.selectedFile || req.query.file,
          diaryFileBase: diaryRunId(selected),
          diary: selected,
          entries,
        }));
      }
      if (req.query.active === '1') {
        const live = entries.filter(entry => entry.status === 'running');
        if (live.length === 1) return res.redirect(302, `/projects/${encodeURIComponent(req.params.slug)}/diary?file=${encodeURIComponent(live[0].queryFile)}`);
      }
      return res.set('Cache-Control', 'no-store').type('html').send(diaryIndexHtml(req.params.slug, entries));
    }

    // Single-file diary (no index). A share session may only view it when its
    // token is scoped to this run.
    if (readOnly && !shareAllowsRun(req, diaryRunId(diary))) {
      return res.status(403).json({ error: 'This share link is scoped to a different run.' });
    }
    return res.set('Cache-Control', 'no-store').type('html').send(diaryWrapperHtml({
      slug: req.params.slug,
      diaryFileBase: diaryRunId(diary),
      readOnly,
      diary,
    }));
  });

  app.get('/projects/:slug/diary/agent', requireReadAccess, (req, res) => {
    const diary = projectDiary(req, res);
    if (!diary) return;
    try {
      return res.set('Cache-Control', 'no-store').type('html').send(rewriteRunDiaryHtml(readFileSync(diary.filePath, 'utf8'), diary, req.params.slug));
    } catch { return noDiaryResponse(res, req.params.slug, true); }
  });

  // ── Live diary stream (shared-watcher SSE) ──────────────────────────────
  // Resolves the run through the SAME diary resolver as the render route, so a
  // raw fs name can never be watched — only a file the resolver vouches for.
  const diaryStreamIpCounts = new Map();
  function releaseDiaryStreamIp(ip) {
    const count = diaryStreamIpCounts.get(ip) || 0;
    if (count <= 1) diaryStreamIpCounts.delete(ip);
    else diaryStreamIpCounts.set(ip, count - 1);
  }

  app.get('/projects/:slug/diary/stream', requireReadAccess, (req, res) => {
    // Accept ?run=<canonical id> as an alias for ?file=. The run is matched
    // ONLY against the enumerated diary set (never trusted as a raw fs name),
    // then handed to the same resolver the render route uses.
    let fileOverride;
    if (!req.query.file && typeof req.query.run === 'string' && req.query.run.trim()) {
      const projects = typeof getProjects === 'function' ? getProjects() : {};
      const project = projects?.[req.params.slug];
      const target = req.query.run.trim();
      const match = project ? listRunDiaries(project).find(entry => diaryRunId({ selectedFile: entry.queryFile }) === target) : null;
      if (match) fileOverride = match.queryFile;
    }
    const diary = projectDiary(req, res, false, fileOverride);
    if (!diary) return;
    if (!diary.filePath || !diary.directory) {
      return noDiaryResponse(res, req.params.slug, true);
    }

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const ipCount = diaryStreamIpCounts.get(ip) || 0;
    if (ipCount >= RUN_DIARY_STREAM_MAX_PER_IP) {
      return res.status(429).type('text').send('Too many diary streams from this client.');
    }
    diaryStreamIpCounts.set(ip, ipCount + 1);

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const running = () => {
      try {
        const owner = getRunStatus(req.params.slug, { filePath: diary.filePath, queryFile: diary.selectedFile, runId: diaryRunId(diary) }) || {};
        return resolveRunDiaryEntryStatus({ mtimeMs: statSync(diary.filePath).mtimeMs, ownerStatus: owner.status, ownerSessionLive: owner.live }) === 'running';
      } catch { return false; }
    };
    let initialRevision = 0;
    try { initialRevision = statSync(diary.filePath).mtimeMs; } catch { /* file vanished between resolve and stat */ }

    const send = (obj) => { if (!res.writableEnded) { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* socket gone */ } } };
    send({ type: 'connected', revision: initialRevision, running: running(), run: diaryRunId(diary) });

    const subscriber = {
      filePath: diary.filePath,
      revision: initialRevision,
      notify: (revision) => send({ type: 'change', revision, running: running() }),
    };
    const unsubscribe = subscribeRunDiaryWatch(diary.directory, subscriber);

    // Heartbeat COMMENTS only — kept distinct from change events so a keepalive
    // never looks like a revision bump to the client.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) { try { res.write(': keepalive\n\n'); } catch { /* socket gone */ } }
    }, RUN_DIARY_STREAM_HEARTBEAT_MS);
    heartbeat.unref?.();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribe();
      releaseDiaryStreamIp(ip);
    };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('finish', cleanup);
  });

  app.get('/projects/:slug/diary/export', requireReadAccess, (req, res) => {
    const projects = typeof getProjects === 'function' ? getProjects() : {};
    const project = projects?.[req.params.slug];
    if (!project) return res.status(404).json({ error: `Project '${req.params.slug}' not found.` });
    const diary = projectDiary(req, res);
    if (!diary) return;
    try {
      const agentHtml = rewriteRunDiaryHtml(readFileSync(diary.filePath, 'utf8'), diary, req.params.slug);
      const markdown = existsSync(feedbackPath(diary)) ? readFileSync(feedbackPath(diary), 'utf8') : '';
      const feedback = parseRunDiaryFeedback(markdown, diaryRunId(diary));
      const exportTimestamp = new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date());
      return res
        .set('Cache-Control', 'no-store')
        .type('html')
        .send(diaryPrintHtml({
          slug: req.params.slug,
          projectLabel: project.display_name || req.params.slug,
          diary,
          agentHtml,
          feedback,
          exportTimestamp,
        }));
    } catch {
      return noDiaryResponse(res, req.params.slug, true);
    }
  });

  app.get('/projects/:slug/diary/feedback', requireReadAccess, (req, res) => {
    const diary = projectDiary(req, res);
    if (!diary) return;
    const path = feedbackPath(diary);
    const markdown = existsSync(path) ? readFileSync(path, 'utf8') : '';
    return res.json({ entries: parseRunDiaryFeedback(markdown, diaryRunId(diary)) });
  });

  app.post('/projects/:slug/diary/feedback', requireReadAccess, (req, res) => {
    // Write route — login only. Share sessions are read-only by contract.
    if (isShareRestricted(req)) return res.status(403).json({ error: 'Share links are read-only. Sign in to send feedback.' });
    const diary = projectDiary(req, res, true);
    if (!diary) return;
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const kind = req.body?.kind;
    if (!text) return res.status(400).json({ error: '"text" is required.' });
    if (text.length > RUN_DIARY_FEEDBACK_MAX_CHARS) return res.status(413).json({ error: `Feedback must be ${RUN_DIARY_FEEDBACK_MAX_CHARS} characters or fewer.` });
    if (kind !== 'directive' && kind !== 'observation') return res.status(400).json({ error: '"kind" must be "directive" or "observation".' });
    if (/\0/.test(text)) return res.status(400).json({ error: 'Feedback contains invalid characters.' });
    const entry = formatRunDiaryFeedback({ text, kind, author: diaryAuthor(req) });
    const path = feedbackPath(diary);
    const prefix = existsSync(path) && statSync(path).size > 0 ? '\n' : '';
    appendFileSync(path, prefix + entry, 'utf8');
    const parsedEntry = parseRunDiaryFeedback(entry)[0];
    void Promise.resolve(sendPush('diary_update', buildDiaryUpdatePushPayload({
      project: req.params.slug,
      runId: diaryRunId(diary),
      kind,
    }))).catch(() => console.warn('[mobile-push] diary_update delivery failed.'));
    return res.status(201).json({ ok: true, entry: parsedEntry, file: basename(path) });
  });

  app.get('/projects/:slug/diary-files/*filepath', requireReadAccess, (req, res) => {
    const projects = typeof getProjects === 'function' ? getProjects() : {};
    const project = projects?.[req.params.slug];
    if (!project) return res.status(404).json({ error: `Project '${req.params.slug}' not found.` });
    if (!diaryScopeAllowed(req, req.params.slug, false)) return res.status(403).json({ error: 'Unauthorized' });
    const diary = resolveDiaryFile(project, req.query?.file);
    if (!diary?.exists) return noDiaryResponse(res, req.params.slug, !!diary?.configured);

    // Share sessions may only pull assets belonging to their own token's run.
    if (isShareRestricted(req)) {
      applyShareHeaders(req, res);
      if (!shareAllowsRun(req, diaryRunId(diary))) {
        return res.status(403).json({ error: 'This share link is scoped to a different run.' });
      }
    }

    const assetPath = resolveRunDiaryAsset(diary, req.params.filepath);
    if (!assetPath) return res.status(404).type('text').send('Diary file not found.');
    // Defense in depth for share sessions: enforce containment AFTER symlink
    // resolution so a symlinked asset can never escape the run's directory tree.
    if (isShareRestricted(req) && !diaryAssetContainedAfterRealpath(diary, assetPath)) {
      return res.status(404).type('text').send('Diary file not found.');
    }
    return res.set('Cache-Control', 'no-store').sendFile(relative(diary.projectRoot, assetPath), { root: diary.projectRoot });
  });

  // ── Diary share links (#5054): issue / list / revoke / consume ────────────
  if (shareStore) {
    // Issue a durable, revocable share link for a run. Login only — a share
    // session must NEVER be able to mint another token.
    app.post('/projects/:slug/diary/share', requireReadAccess, (req, res) => {
      if (isShareRestricted(req)) return res.status(403).json({ error: 'Sign in to create share links.' });
      const projects = typeof getProjects === 'function' ? getProjects() : {};
      const project = projects?.[req.params.slug];
      if (!project) return res.status(404).json({ error: `Project '${req.params.slug}' not found.` });

      const runId = typeof req.body?.runId === 'string' ? req.body.runId.trim() : '';
      if (!runId) return res.status(400).json({ error: '"runId" is required.' });
      // Validate the run through the resolver — never trust a raw fs name.
      if (!queryFileForRun(project, runId) && diaryRunId(resolveRunDiary(project) || {}) !== runId) {
        return res.status(400).json({ error: 'Unknown run for this project.' });
      }

      let expiresInSeconds = null;
      const rawExpires = req.body?.expiresIn;
      if (rawExpires != null && rawExpires !== '') {
        const seconds = Number(rawExpires);
        if (!Number.isFinite(seconds) || seconds < 0) {
          return res.status(400).json({ error: '"expiresIn" must be a non-negative number of seconds, or null.' });
        }
        if (seconds > 0) expiresInSeconds = seconds;
      }

      const rec = shareStore.create({ slug: req.params.slug, runId, createdBy: diaryAuthor(req), expiresInSeconds });
      return res.status(201).json({
        ok: true,
        tokenId: rec.tokenId,
        url: buildShareUrl(req.params.slug, rec.tokenId),
        runId: rec.runId,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
      });
    });

    // List active links for a run (drives the manage panel). Login only.
    app.get('/projects/:slug/diary/shares', requireReadAccess, (req, res) => {
      if (isShareRestricted(req)) return res.status(403).json({ error: 'Sign in to manage share links.' });
      const projects = typeof getProjects === 'function' ? getProjects() : {};
      const project = projects?.[req.params.slug];
      if (!project) return res.status(404).json({ error: `Project '${req.params.slug}' not found.` });
      const runId = typeof req.query.runId === 'string' && req.query.runId.trim() ? req.query.runId.trim() : undefined;
      const shares = shareStore.listActive({ slug: req.params.slug, runId }).map((rec) => ({
        tokenId: rec.tokenId,
        runId: rec.runId,
        createdAt: rec.createdAt,
        createdBy: rec.createdBy,
        expiresAt: rec.expiresAt,
        url: buildShareUrl(req.params.slug, rec.tokenId),
      }));
      return res.set('Cache-Control', 'no-store').json({ shares });
    });

    // Revoke a link. Takes effect on the next request (every shared request
    // re-checks the store). Login only.
    app.post('/projects/:slug/diary/shares/:tokenId/revoke', requireReadAccess, (req, res) => {
      if (isShareRestricted(req)) return res.status(403).json({ error: 'Sign in to revoke share links.' });
      const rec = shareStore.revoke({ slug: req.params.slug, tokenId: req.params.tokenId });
      if (!rec) return res.status(404).json({ error: 'Share link not found.' });
      return res.json({ ok: true, tokenId: rec.tokenId, revokedAt: rec.revokedAt });
    });

    // Consume a share link (no login). The token appears ONCE, here, in the
    // path — we exchange it for an HttpOnly, Secure, SameSite=Lax session cookie
    // and redirect to the clean diary URL, so the raw token never rides on the
    // asset/SSE/PDF query strings (no history/log/Referer leakage).
    app.get('/projects/:slug/diary/s/:tokenId', (req, res) => {
      const rec = shareStore.get(req.params.tokenId);
      if (!rec || rec.slug !== req.params.slug || !shareStore.isValid(rec)) {
        return res.status(401).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(shareLinkUnavailableHtml());
      }
      const projects = typeof getProjects === 'function' ? getProjects() : {};
      const project = projects?.[req.params.slug];
      if (!project) {
        return res.status(404).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(shareLinkUnavailableHtml());
      }
      const diary = resolveRunDiary(project);
      if (!diary?.exists) {
        return res.status(404).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(shareLinkUnavailableHtml());
      }
      let target = `/projects/${encodeURIComponent(req.params.slug)}/diary`;
      if (diary.isIndex) {
        const queryFile = queryFileForRun(project, rec.runId);
        if (!queryFile) {
          return res.status(404).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(shareLinkUnavailableHtml());
        }
        target += `?file=${encodeURIComponent(queryFile)}`;
      } else if (diaryRunId(diary) !== rec.runId) {
        return res.status(404).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(shareLinkUnavailableHtml());
      }

      res.cookie(shareStore.cookieName(req.params.slug, rec.runId), rec.tokenId, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: `/projects/${req.params.slug}/`,
        // No maxAge → a session cookie, cleared when the browser closes.
      });
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      return res.redirect(302, target);
    });
  }
}

function shareLinkUnavailableHtml() {
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link unavailable</title><main style="font-family:Inter,system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:0 20px;color:#1f2937"><h1 style="font-size:1.35rem;margin:0 0 8px">This share link is no longer active</h1><p style="color:#4b5563">It may have been revoked, expired, or the run is no longer available. Ask whoever shared it for a new link.</p></main>';
}

// True when the fully-resolved (symlinks followed) asset still lives inside the
// run's directory tree. Used to harden share-session asset access.
function diaryAssetContainedAfterRealpath(diary, assetPath) {
  try {
    const realAsset = realpathSync(assetPath);
    const roots = [diary.directory, diary.projectRoot].filter(Boolean).map((root) => {
      try { return realpathSync(root); } catch { return resolve(root); }
    });
    return roots.some((root) => isInside(root, realAsset));
  } catch {
    // If the asset can't be realpath'd (vanished/broken symlink), deny.
    return false;
  }
}

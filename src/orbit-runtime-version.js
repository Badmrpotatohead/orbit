import { sourceCurrencyGit } from './dev-workspace-sync.js';

const SOURCE_RUNTIME_PROMPT_COMMIT_LIMIT = 500;

export function sourceRuntimeGitState(cwd, git = sourceCurrencyGit(cwd)) {
  const head = git(['rev-parse', '--short', 'HEAD']);
  const hash = head.ok ? String(head.stdout || '').trim() : '';
  if (!hash) return { available: false, hash: null, ahead: null, behind: null };

  const counts = git(['rev-list', '--left-right', '--count', 'HEAD...refs/remotes/origin/master']);
  const [ahead, behind] = String(counts.stdout || '').trim().split(/\s+/).map(Number);
  if (!counts.ok || !Number.isInteger(ahead) || !Number.isInteger(behind)) {
    return { available: false, hash, ahead: null, behind: null };
  }
  return { available: true, hash, ahead, behind };
}

export function sourceRuntimeVersion(cwd, git = sourceCurrencyGit(cwd), fallbackVersion = '0.0.0', gitState) {
  if (!gitState) gitState = sourceRuntimeGitState(cwd, git);
  const fallback = canonicalOrbitRuntimeVersion(fallbackVersion) || '0.0.0';
  if (!gitState.available) {
    console.warn(`[runtime-version] Git state unavailable; using package version ${fallback}`);
    return fallback;
  }
  const history = git([
    'log', '-E', '--grep=Prompt #[0-9]', '-n', String(SOURCE_RUNTIME_PROMPT_COMMIT_LIMIT), '--format=%s', 'HEAD',
  ]);
  if (history.ok) {
    let highest = 0;
    for (const subject of String(history.stdout || '').split(/\r?\n/)) {
      const match = subject.match(/\bPrompt\s+#(\d+)[a-z]*\b/i);
      if (!match) continue;
      const number = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(number) && number > highest) highest = number;
    }
    if (highest > 0) return `2.${highest}`;
    console.warn(`[runtime-version] No prompt commits found in the latest ${SOURCE_RUNTIME_PROMPT_COMMIT_LIMIT} matching commits; using package version ${fallback}`);
  } else {
    const reason = String(history.stderr || '').trim() || 'git log failed without an error message';
    console.warn(`[runtime-version] Could not scan prompt commits (${reason}); using package version ${fallback}`);
  }
  return fallback;
}

function versionParts(value) {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  return [
    Number(match[1]),
    Number(match[2]),
    match[3] !== undefined ? Number(match[3]) : 0,
    match[3] !== undefined ? 3 : 2,
  ];
}

export function canonicalOrbitRuntimeVersion(value) {
  const match = String(value || '').trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return '';
  return `${match[1]}.${match[2]}.${match[3]}`;
}

export function maxOrbitRuntimeVersion(...versions) {
  let selected = '';
  let selectedParts = null;
  for (const value of versions) {
    const parts = versionParts(value);
    if (!parts) continue;
    const isNewer = !selectedParts
      || parts[0] > selectedParts[0]
      || (parts[0] === selectedParts[0] && (parts[1] > selectedParts[1]
        || (parts[1] === selectedParts[1] && parts[2] > selectedParts[2])));
    if (isNewer) {
      selected = parts[3] === 3 ? `${parts[0]}.${parts[1]}.${parts[2]}` : `${parts[0]}.${parts[1]}`;
      selectedParts = parts;
    }
  }
  return selected;
}

// A prompt label only ever RAISES the version: maxOrbitRuntimeVersion keeps the
// packaged value when it is already higher, so a packaged build still reports
// what it shipped as.
export function runtimeVersionFromPromptLabels({
  currentVersion,
  promptLabels = [],
  isSuppressed = () => false,
} = {}) {
  let highest = 0;
  for (const label of promptLabels || []) {
    const match = String(label || '').trim().match(/^(\d+)/);
    if (!match || isSuppressed(label)) continue;
    const number = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(number) && number > highest) highest = number;
  }
  if (highest <= 0) return canonicalOrbitRuntimeVersion(currentVersion) || String(currentVersion || '');
  const derived = `2.${highest}.0`;
  const best = maxOrbitRuntimeVersion(currentVersion, derived);
  return best === derived ? `2.${highest}` : (best || String(currentVersion || ''));
}

export function promptLabelsFromCompletionLog(content) {
  const source = String(content || '');
  const labels = new Set();
  const patterns = [
    /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)/gim,
    /^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/gim,
    /\bORBIT_RECONCILED_COMPLETION_BLOCK\b[^\r\n]*\bprompt=#(\d+(?:[a-z]+)?(?:~\d+)?)/gi,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) labels.add(match[1].toLowerCase());
  }
  return [...labels];
}

export function runtimeVersionFromCompletionLog({
  currentVersion,
  content,
  isSuppressed = () => false,
} = {}) {
  return runtimeVersionFromPromptLabels({
    currentVersion,
    promptLabels: promptLabelsFromCompletionLog(content),
    isSuppressed,
  });
}

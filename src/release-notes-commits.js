// ============================================================
// Orbit — commit reader for Dispatch release-note drafting
// ============================================================
// Reads the commit records a draft is built from. Kept separate from the
// drafting rules so the rules stay pure and testable, and so a node without the
// checkout can still render an existing draft.

import { runGitInWorker } from './git-executor.js';

const RECORD_SEPARATOR = '\u001e';
const FIELD_SEPARATOR = '\u001f';
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

function text(value) {
  return String(value == null ? '' : value).trim();
}

export function parseReleaseNoteCommitLog(raw) {
  const commits = [];
  for (const chunk of String(raw || '').split(RECORD_SEPARATOR)) {
    const record = chunk.replace(/^[\r\n]+/, '');
    if (!record.trim()) continue;
    // The format ends with an explicit field separator after %b, so the file
    // list --name-only appends is always the final field. That keeps an empty
    // commit body from swallowing the paths.
    const [head, ...rest] = record.split(FIELD_SEPARATOR);
    if (rest.length < 4) continue;
    const parents = rest[0];
    const subject = rest[1];
    const body = rest.slice(2, rest.length - 1).join(FIELD_SEPARATOR);
    const files = rest[rest.length - 1].split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    commits.push({
      sha: text(head),
      parents: text(parents).split(/\s+/).filter(Boolean),
      subject: text(subject),
      body: body.trim(),
      files,
    });
  }
  return commits;
}

/**
 * Read commits in `fromCommit..toCommit`. A missing `fromCommit` reads the
 * history up to `toCommit`; callers only do that after the review model has
 * already confirmed a trustworthy range or an explicitly supplied one.
 */
export async function readReleaseNoteCommits({
  projectRoot, fromCommit = null, toCommit, limit = 400, run = null,
} = {}) {
  const root = text(projectRoot);
  const head = text(toCommit);
  if (!root) throw new Error('Reading release-note commits requires a project root.');
  if (!COMMIT_PATTERN.test(head)) throw new Error('Reading release-note commits requires a real head commit.');
  const from = text(fromCommit);
  if (from && !COMMIT_PATTERN.test(from)) throw new Error('The source range start must be a real commit.');
  const range = from ? `${from}..${head}` : head;
  const args = [
    'log',
    `--max-count=${Math.max(1, Math.min(Number(limit) || 400, 2000))}`,
    `--format=${RECORD_SEPARATOR}%H${FIELD_SEPARATOR}%P${FIELD_SEPARATOR}%s${FIELD_SEPARATOR}%b${FIELD_SEPARATOR}`,
    '--name-only',
    range,
  ];
  // Routed through the Git executor: drafting runs on a request path, and a
  // synchronous `git log` over a long range would hold the event loop.
  const exec = typeof run === 'function'
    ? run
    : (cwd, commandArgs) => runGitInWorker(cwd, commandArgs, { label: 'release-notes-log', timeoutMs: 30_000 });
  let result;
  try {
    result = await exec(root, args);
  } catch (error) {
    throw new Error(`Orbit could not read commits for ${range}: ${error?.message || error}`);
  }
  if (result?.status !== 0) {
    const detail = String(result?.stderr || '').trim() || `git exited with status ${result?.status}`;
    throw new Error(`Orbit could not read commits for ${range}: ${detail}`);
  }
  return parseReleaseNoteCommitLog(result.stdout);
}

export function createReleaseNoteCommitReader({ projectRoot, run = null, limit = 400 } = {}) {
  return ({ fromCommit, toCommit }) => readReleaseNoteCommits({ projectRoot, fromCommit, toCommit, limit, run });
}

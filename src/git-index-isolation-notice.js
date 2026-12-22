export const NOTICE_VERSION = 1;
export const NOTICE_START_MARKER = `[ORBIT_GIT_INDEX_ISOLATION_NOTICE v${NOTICE_VERSION}]`;
export const NOTICE_END_MARKER = '[/ORBIT_GIT_INDEX_ISOLATION_NOTICE]';
export const NOTICE_SOURCE_ID = 'src/git-index-isolation-notice.js';
export const NOTICE_BYTE_CAP = 900;

const NOTICE_BODY = `This run's git index is ISOLATED (GIT_INDEX_FILE points to a private index for this run only). \`git ls-files\` and \`git status\` show only what THIS run has staged — a small or empty result is expected, not damage.
Other processes may legitimately fetch/merge in this clone while you run, so FETCH_HEAD, ORIG_HEAD, and AUTO_MERGE changing is normal, not corruption.
To check the repository itself, not this run's view, use \`git ls-tree -r HEAD\` and \`git fsck\` — both are index-independent.
Never attempt repair (no reset, checkout, gc, prune, re-clone, or index rebuild) based on index-driven suspicion. If git still looks wrong after those two checks, STOP and report exactly what they printed instead of working around it.`;

export function assertNoticeByteCap(rendered) {
  if (Buffer.byteLength(rendered, 'utf8') > NOTICE_BYTE_CAP) {
    throw new Error(`Canonical git-index isolation notice exceeds ${NOTICE_BYTE_CAP} UTF-8 bytes.`);
  }
  return rendered;
}

export function renderGitIndexIsolationNotice() {
  return assertNoticeByteCap(`${NOTICE_START_MARKER}\n${NOTICE_BODY}\n${NOTICE_END_MARKER}`);
}

const START_RE = /\[ORBIT_GIT_INDEX_ISOLATION_NOTICE v(\d+)\]/g;
const BLOCK_RE = /\[ORBIT_GIT_INDEX_ISOLATION_NOTICE v(\d+)\][\s\S]*?\[\/ORBIT_GIT_INDEX_ISOLATION_NOTICE\]/g;

function inspect(content) {
  const starts = [...content.matchAll(START_RE)];
  const ends = content.match(/\[\/ORBIT_GIT_INDEX_ISOLATION_NOTICE\]/g) || [];
  const blocks = [...content.matchAll(BLOCK_RE)];
  if (starts.length !== ends.length || blocks.length !== starts.length) {
    throw new Error('Malformed Orbit git-index isolation notice markers.');
  }
  return blocks;
}

export function injectGitIndexIsolationNotice(payload) {
  const original = String(payload || '');
  const blocks = inspect(original);
  if (blocks.length > 1) throw new Error('Duplicate Orbit git-index isolation notice blocks are not allowed.');
  if (blocks.length === 1) {
    const version = Number(blocks[0][1]);
    if (version !== NOTICE_VERSION) {
      throw new Error(`Unsupported Orbit git-index isolation notice v${version} cannot be rewritten safely.`);
    }
    return {
      payload: original,
      evidence: { noticeVersion: NOTICE_VERSION, insertionCount: 0, deduplicationResult: 'current-version-present' },
    };
  }
  const separator = original ? '\n\n' : '';
  const rendered = renderGitIndexIsolationNotice();
  const finalPayload = `${original}${separator}${rendered}`;
  return {
    payload: finalPayload,
    evidence: {
      noticeVersion: NOTICE_VERSION,
      insertionCount: 1,
      deduplicationResult: 'inserted',
      insertedBytes: Buffer.byteLength(`${separator}${rendered}`, 'utf8'),
    },
  };
}

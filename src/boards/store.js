import { createHash, randomBytes } from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { runGitInWorker } from '../git-executor.js';
import {
  boardCsp,
  boardIframeSandbox,
  escapeHtml,
  extractBoardItemSlugs,
  sanitizeBoardHtml,
} from './sanitizer.js';
import { authorMarkerSplit, buildBoardOutline, scanBoardItems, sectionHeadingCloses, splitItemHeading } from './outline.js';

const ITEM_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/i;
// One fetch per project per minute. On 4 Nov 2026 the just-peasants board
// recorded 39 claims as missing because that clone had never been fetched;
// a burst has to share one fetch. The minute bound is the one the task set.
const EVIDENCE_FETCH_MIN_INTERVAL_MS = 60 * 1000;
const BOARD_ASSET_RE = /^[0-9a-f]{64}\.(?:png|jpg|webp|gif)$/;
const MIME_TYPES = Object.freeze({
  'image/png': { extension: 'png', signatures: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]] },
  'image/jpeg': { extension: 'jpg', signatures: [[0xff, 0xd8, 0xff]] },
  'image/webp': { extension: 'webp', signatures: [[0x52, 0x49, 0x46, 0x46]] },
  'image/gif': { extension: 'gif', signatures: [[0x47, 0x49, 0x46, 0x38, 0x37, 0x61], [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]] },
});

const SYSTEM_ACTOR = Object.freeze({
  role: 'author',
  identity: Object.freeze({ kind: 'system', id: 'orbit:boards', label: 'Orbit Boards' }),
  classification_basis: 'system-maintenance',
});

export class BoardStoreError extends Error {
  constructor(message, { code = 'board_store_error', status = 400, details = null } = {}) {
    super(message);
    this.name = 'BoardStoreError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function cleanTitle(value) {
  const title = String(value || '').trim();
  if (!title) throw new BoardStoreError('title is required', { code: 'board_title_required' });
  if (title.length > 200) throw new BoardStoreError('title must be 200 characters or fewer', { code: 'board_title_too_long' });
  return title;
}

function boardIdBase(title) {
  return String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '') || 'board';
}

function normalizeActor(actor) {
  const role = ['human', 'author', 'worker'].includes(actor?.role) ? actor.role : 'worker';
  const identity = {
    kind: String(actor?.identity?.kind || role),
    id: String(actor?.identity?.id || '').trim(),
    label: String(actor?.identity?.label || role).trim(),
  };
  if (!identity.id) throw new BoardStoreError('A stable session identity is required', { code: 'board_identity_required', status: 401 });
  return {
    role,
    identity,
    classification_basis: String(actor?.classification_basis || actor?.classificationBasis || 'unclassified'),
  };
}

function receipt(actor, action, at, details = null) {
  const normalized = normalizeActor(actor);
  return {
    action,
    at,
    identity: normalized.identity,
    classification_basis: normalized.role === 'human' ? normalized.classification_basis : null,
    details,
  };
}

function scopeKey(meta) {
  return meta?.project ? `project:${meta.project_id || meta.project}` : 'global';
}

function evidenceFingerprint(evidence) {
  if (!evidence) return 'none';
  return `${evidence.type}:${String(evidence.value || '').toLowerCase()}`;
}

function ensureItemSlug(slug) {
  const value = String(slug || '').trim();
  if (!ITEM_SLUG_RE.test(value)) {
    throw new BoardStoreError(`Invalid board item slug: ${value || '(empty)'}`, { code: 'invalid_board_item_slug' });
  }
  return value;
}

function itemStatusLabel(status, evidenceStatus) {
  if (status === 'shipped') return 'Verified';
  if (status === 'claimed' && evidenceStatus === 'unresolved') return "Couldn't verify yet";
  if (status === 'claimed') return 'Needs verification';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function itemStatePresentation(item) {
  const status = String(item?.status || 'open');
  const label = itemStatusLabel(status, item?.evidence_status);
  if (status === 'claimed' && item?.evidence_status === 'unresolved') {
    const commit = item?.evidence?.type === 'commit' ? String(item.evidence.value || '').trim() : '';
    return {
      label,
      className: 'orbit-board-item-needs-verification orbit-board-item-unresolved',
      title: commit
        ? `Commit ${commit} was provided, but Orbit couldn't find it on the project's main branch.`
        : "Evidence was provided, but Orbit couldn't confirm it on the project's main branch.",
      verifier: 'none',
      glyph: '⚠',
    };
  }
  if (status === 'claimed') {
    return {
      label,
      className: 'orbit-board-item-needs-verification',
      title: 'An agent reported this as finished. Nobody has confirmed it yet.',
      verifier: 'none',
      glyph: '⚠',
    };
  }
  if (status === 'shipped') {
    const human = item?.verification?.identity?.kind === 'human';
    const verifierLabel = item?.verification?.identity?.label || (human ? 'Human operator' : 'Independent agent session');
    return {
      label,
      className: human ? 'orbit-board-item-verified-human' : 'orbit-board-item-verified-agent',
      title: human ? `Verified by person: ${verifierLabel}` : `Verified by another agent session: ${verifierLabel}`,
      verifier: human ? 'person' : 'agent',
      glyph: '☑',
    };
  }
  return {
    label,
    className: '',
    title: label,
    verifier: 'none',
    glyph: ({ open: '☐', active: '●', blocked: '✕', dropped: '—' })[status] || '☐',
  };
}

function boardItemEvidence(item) {
  const evidence = item?.evidence;
  let source = '';
  if (evidence?.type === 'commit') source = `Commit ${String(evidence.value || '').trim()}`;
  else if (evidence?.type === 'prompt') source = `Prompt ${String(evidence.value || '').trim()}`;
  else if (evidence?.type === 'human') source = `Human: ${String(evidence.value || 'direct review').trim()}`;
  else if (item?.verification?.identity?.label) source = `Verified by ${String(item.verification.identity.label).trim()}`;
  const assertion = String(item?.verification?.assertion || '').trim();
  if (!source && !assertion) return '';
  return [source, assertion].filter(Boolean).join(' — ');
}

// Inline controls printed into each card header. The board document is a
// scriptless iframe, so these are plain elements: the hosting surface (the
// Boards window, the side panel, an item page) binds one delegated click
// handler on the frame document and routes `data-board-act` to the same
// status and verify routes every other surface uses. Nothing here posts.
function cardActionsMarkup(slug, title, item, confirmLabel) {
  const status = String(item?.status || 'open');
  const done = status === 'shipped';
  const safeSlug = escapeHtml(slug);
  const label = escapeHtml(confirmLabel);
  const check = `<input type="checkbox" class="orbit-board-check" data-board-act="check" data-slug="${safeSlug}" data-verify-label="${label}" aria-label="${done ? 'Verified' : label}: ${escapeHtml(title)}" title="${done ? 'Verified. Untick to reopen.' : label}"${done ? ' checked' : ''}>`;
  const verifyButton = status === 'claimed'
    ? `<button type="button" class="orbit-board-verify" data-board-act="verify" data-slug="${safeSlug}">${label}</button>`
    : '';
  const states = [['open', 'Open'], ['active', 'In progress'], ['blocked', 'Blocked…'], ['dropped', 'Dropped…']]
    .filter(([value]) => value !== status)
    .map(([value, text]) => `<button type="button" role="menuitem" data-board-act="status" data-status="${value}" data-slug="${safeSlug}">${text}</button>`)
    .join('');
  const menu = `<details class="orbit-board-menu"><summary aria-label="More actions for ${escapeHtml(title)}" title="More actions">&#8943;</summary><div class="orbit-board-menu-list" role="menu">${done ? '' : `<button type="button" role="menuitem" data-board-act="verify" data-slug="${safeSlug}">${label}</button>`}${states}<button type="button" role="menuitem" data-board-act="open-window" data-slug="${safeSlug}">Open in its own window</button></div></details>`;
  return `<span class="orbit-board-card-actions">${verifyButton}${check}${menu}</span>`;
}

// Cards waiting for the author's OK, and blocked cards, start open. Everything
// else starts collapsed. The parent surface overrides this with the author's
// own choices, which it keeps per board.
function cardStartsOpen(status) {
  return status === 'claimed' || status === 'blocked';
}

function paintBoardItems(html, ledger, outline = buildBoardOutline(html, ledger)) {
  const source = String(html || '');
  let output = '';
  let cursor = 0;
  // Section headings in the document print what is left in their section. They
  // sit outside every item, so they interleave with the cards by position.
  const headings = sectionHeadingCloses(source)
    .map(heading => ({ ...heading, section: outline.sections?.find(section => section.key === heading.key) }))
    .filter(heading => heading.section?.count_copy);
  const printHeadings = before => {
    while (headings.length && headings[0].at <= before) {
      const heading = headings.shift();
      if (heading.at < cursor) continue;
      output += `${source.slice(cursor, heading.at)}<span class="orbit-board-section-count" data-board-section-count="${escapeHtml(heading.key)}">${escapeHtml(heading.section.count_copy)}</span>`;
      cursor = heading.at;
    }
  };
  for (const anchored of scanBoardItems(source)) {
    const { slug } = anchored;
    const item = ledger.items?.[slug];
    if (!item || anchored.start < cursor) continue;
    printHeadings(anchored.start);
    const opening = /<([a-z][a-z0-9:-]*)\b[^>]*>/i.exec(source.slice(anchored.start));
    const tagName = opening[1].toLowerCase();
    const split = splitItemHeading(anchored.body, slug);
    const status = String(item.status || 'open');
    const presentation = itemStatePresentation(item);
    const entry = outline.items?.[slug];
    const number = entry?.number || '';
    const evidence = boardItemEvidence(item);
    const stateClasses = `orbit-board-item orbit-board-item-${escapeHtml(status)} ${presentation.className}`.trim();
    const footer = evidence ? `<footer class="orbit-board-card-footer"><span class="orbit-board-card-footer-label">Evidence</span>${escapeHtml(evidence)}</footer>` : '';
    const marker = authorMarkerSplit(split.title);
    const startsOpen = cardStartsOpen(status);
    output += source.slice(cursor, anchored.start);
    // The card is a details element so it collapses and expands without a
    // script. The summary is the header; the body and footer are what folds.
    output += `<${tagName} data-board-item="${escapeHtml(slug)}" id="orbit-board-item-${escapeHtml(slug)}" class="${stateClasses}" data-board-status="${escapeHtml(status)}" data-board-verifier="${presentation.verifier}"${number ? ` data-board-number="${escapeHtml(number)}"` : ''}>`
      + `<details class="orbit-board-card" data-board-default-open="${startsOpen}"${startsOpen ? ' open' : ''}><summary class="orbit-board-card-header" title="${escapeHtml(slug)}"><span class="orbit-board-caret" aria-hidden="true"></span>${number ? `<span class="orbit-board-card-number">${escapeHtml(number)}</span>` : ''}<div class="orbit-board-card-title">${escapeHtml(marker.title)}${marker.mine ? '<span class="orbit-board-you">You</span>' : ''}</div><span class="orbit-board-state-chip" role="status" title="${escapeHtml(presentation.title)}" aria-label="${escapeHtml(presentation.label)}"><span class="orbit-board-state-glyph" aria-hidden="true">${presentation.glyph}</span><span class="orbit-board-state-label">${escapeHtml(presentation.label)}</span></span>${cardActionsMarkup(slug, marker.title, item, entry?.confirm_label || 'Verify')}</summary><div class="orbit-board-card-body">${split.body}</div>${footer}</details></${tagName}>`;
    cursor = anchored.end;
  }
  printHeadings(Infinity);
  return output ? `${output}${source.slice(cursor)}` : source;
}

async function atomicWriteFile(filePath, data) {
  const targetDir = dirname(filePath);
  const tmpPath = join(targetDir, `${basename(filePath)}.orbit-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  await fsp.mkdir(targetDir, { recursive: true });
  if (existsSync(filePath)) await fsp.access(filePath, fsConstants.R_OK | fsConstants.W_OK);
  try {
    await fsp.writeFile(tmpPath, data, { flag: 'wx' });
    let renameError = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await fsp.rename(tmpPath, filePath);
        renameError = null;
        break;
      } catch (error) {
        renameError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === 7) throw error;
        await new Promise(resolve => setTimeout(resolve, 4 * (attempt + 1)));
      }
    }
    if (renameError) throw renameError;
  } catch (error) {
    try { await fsp.unlink(tmpPath); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

async function atomicWriteJson(filePath, value) {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(filePath) {
  return JSON.parse(await fsp.readFile(filePath, 'utf8'));
}

// Recursive delete with a bounded retry, mirroring atomicWriteFile's loop for
// the same reason: Windows returns EPERM/EBUSY/EACCES while an indexer,
// antivirus, or viewer still holds a handle, and that handle normally clears in
// milliseconds.
async function removeTree(target, attempts = 8) {
  let error = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fsp.rm(target, { recursive: true, force: true });
      return { removed: true, error: null };
    } catch (retryError) {
      error = retryError;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(retryError?.code) || attempt === attempts - 1) break;
      await new Promise(resolve => setTimeout(resolve, 4 * (attempt + 1)));
    }
  }
  return { removed: false, error };
}

function defaultLedger(boardId, at) {
  return {
    version: 1,
    board_id: boardId,
    items: {},
    history: [],
    updated_at: at,
  };
}

function defaultItem(slug, order, actor, at) {
  return {
    slug,
    status: 'open',
    evidence: null,
    evidence_status: 'none',
    evidence_reason: null,
    verification: null,
    reason: null,
    note: null,
    orphaned: false,
    document_order: order,
    claim_history: [],
    history: [receipt(actor, 'item-discovered', at)],
  };
}

function sniffMimeType(buffer) {
  for (const [mime, definition] of Object.entries(MIME_TYPES)) {
    for (const signature of definition.signatures) {
      if (signature.every((byte, index) => buffer[index] === byte)) {
        if (mime !== 'image/webp' || buffer.subarray(8, 12).toString('ascii') === 'WEBP') return mime;
      }
    }
  }
  return null;
}

async function defaultRunGit(root, args) {
  return runGitInWorker(root, args, { label: 'boards-evidence' });
}

function gitOk(result) {
  return result?.status === 0 || result?.ok === true;
}

function commitCheckFailureReason(supplied, detail) {
  const extra = String(detail || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  return extra
    ? `Commit ${supplied} could not be checked because fetching origin failed: ${extra}`
    : `Commit ${supplied} could not be checked because fetching origin failed.`;
}

function retainedClaimNote(current, input) {
  if (!input || !Object.prototype.hasOwnProperty.call(input, 'note') || input.note == null) {
    return current == null ? null : String(current).slice(0, 4000);
  }
  return String(input.note).slice(0, 4000);
}

export class BoardStore {
  constructor({
    boardsDir,
    resolveProject = () => null,
    resolveProjectId = null,
    resolvePrompt = () => null,
    runGit = defaultRunGit,
    now = () => Date.now(),
    randomSuffix = () => randomBytes(4).toString('hex'),
    log = () => {},
    maxAssetBytes = 5 * 1024 * 1024,
    maxBoardAssetBytes = 50 * 1024 * 1024,
  } = {}) {
    if (!boardsDir) throw new TypeError('boardsDir is required');
    this.boardsDir = boardsDir;
    this.trashDir = join(boardsDir, '_trash');
    this.indexPath = join(boardsDir, 'index.json');
    this.resolveProject = resolveProject;
    this.resolveProjectId = typeof resolveProjectId === 'function'
      ? resolveProjectId
      : async project => (await this.resolveProject(project))?.id || null;
    this.resolvePrompt = resolvePrompt;
    this.runGit = runGit;
    this.now = now;
    this.randomSuffix = randomSuffix;
    this.log = log;
    this.maxAssetBytes = maxAssetBytes;
    this.maxBoardAssetBytes = maxBoardAssetBytes;
    this.writeTail = Promise.resolve();
    this._evidenceFetchAt = new Map();
  }

  _at() {
    return new Date(this.now()).toISOString();
  }

  async _locked(operation) {
    const previous = this.writeTail;
    let release;
    this.writeTail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  _boardDir(boardId) {
    const id = String(boardId || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,95}$/.test(id)) {
      throw new BoardStoreError(`Invalid board id: ${id || '(empty)'}`, { code: 'invalid_board_id' });
    }
    return join(this.boardsDir, id);
  }

  async _ensureLayout() {
    await fsp.mkdir(this.boardsDir, { recursive: true });
    await fsp.mkdir(this.trashDir, { recursive: true });
  }

  async _readLedger(boardId) {
    const filePath = join(this._boardDir(boardId), 'ledger.json');
    try {
      const ledger = await readJson(filePath);
      if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) throw new Error('ledger is not an object');
      ledger.items ||= {};
      ledger.history ||= [];
      return ledger;
    } catch (error) {
      throw new BoardStoreError(`Board ${boardId} has no readable ledger.json: ${error.message}`, {
        code: 'board_ledger_unreadable', status: 500,
      });
    }
  }

  async _readMeta(boardId, ledger = null) {
    const filePath = join(this._boardDir(boardId), 'meta.json');
    try {
      return await readJson(filePath);
    } catch (error) {
      const backingLedger = ledger || await this._readLedger(boardId);
      return {
        version: 1,
        id: boardId,
        title: `Recovered board ${boardId}`,
        project: null,
        project_id: null,
        scope: 'global',
        active: false,
        activated_at: null,
        created_at: backingLedger.updated_at || null,
        updated_at: backingLedger.updated_at || null,
        source: 'recovered',
        recovered: true,
        recovery_reason: `meta.json is missing or unreadable: ${error.message}`,
        assets: {},
        write_receipts: [],
      };
    }
  }

  async _boardIds() {
    await this._ensureLayout();
    const entries = await fsp.readdir(this.boardsDir, { withFileTypes: true });
    return entries
      .filter(entry => entry.isDirectory() && entry.name !== '_trash' && /^[a-z0-9][a-z0-9-]{0,95}$/.test(entry.name))
      .map(entry => entry.name);
  }

  _indexEntry(meta, ledger = null, { archived = false } = {}) {
    const itemCounts = { open: 0, active: 0, blocked: 0, dropped: 0, claimed: 0, shipped: 0 };
    for (const item of Object.values(ledger?.items || {})) {
      if (item?.orphaned || !Object.prototype.hasOwnProperty.call(itemCounts, item?.status)) continue;
      itemCounts[item.status] += 1;
    }
    const updatedAt = [meta.updated_at, ledger?.updated_at]
      .filter(Boolean)
      .sort((left, right) => String(right).localeCompare(String(left)))[0] || null;
    return {
      id: meta.id,
      title: meta.title,
      project: meta.project || null,
      project_id: meta.project_id || null,
      scope: meta.project ? 'project' : 'global',
      active: archived ? false : meta.active === true,
      activated_at: meta.activated_at || null,
      created_at: meta.created_at || null,
      updated_at: updatedAt,
      item_counts: itemCounts,
      archived,
      deleted_at: archived ? (meta.deleted_at || null) : null,
      recovered: meta.recovered === true,
    };
  }

  async _writeIndex(metas) {
    const boards = metas.map(meta => this._indexEntry(meta));
    boards.sort((left, right) => String(right.updated_at || '').localeCompare(String(left.updated_at || '')));
    await atomicWriteJson(this.indexPath, { version: 1, boards });
    return boards;
  }

  async _scanAndRepair() {
    const ids = await this._boardIds();
    const metas = [];
    for (const id of ids) {
      try {
        const ledger = await this._readLedger(id);
        const meta = await this._readMeta(id, ledger);
        if (meta.project && !meta.project_id) {
          const projectId = await this.resolveProjectId(meta.project);
          if (projectId) {
            meta.project_id = String(projectId);
            if (!meta.recovered) await atomicWriteJson(join(this._boardDir(id), 'meta.json'), meta);
          }
        }
        metas.push(meta);
      } catch (error) {
        this.log(`[boards] surfaced unreadable board id=${id} error=${error.message}`);
        metas.push({
          id,
          title: `Unreadable board ${id}`,
          project: null,
          project_id: null,
          scope: 'global',
          active: false,
          activated_at: null,
          created_at: null,
          updated_at: null,
          recovered: true,
          recovery_reason: error.message,
        });
      }
    }
    const activeByScope = new Map();
    for (const meta of metas.filter(meta => meta.active === true)) {
      const key = scopeKey(meta);
      const group = activeByScope.get(key) || [];
      group.push(meta);
      activeByScope.set(key, group);
    }
    for (const [key, group] of activeByScope) {
      if (group.length < 2) continue;
      group.sort((left, right) => String(right.activated_at || '').localeCompare(String(left.activated_at || '')));
      const winner = group[0];
      for (const loser of group.slice(1)) {
        if (loser.recovered) continue;
        const at = this._at();
        loser.active = false;
        loser.updated_at = at;
        loser.write_receipts ||= [];
        loser.write_receipts.push(receipt(SYSTEM_ACTOR, 'activation-invariant-repair', at, { scope: key, winner: winner.id }));
        await atomicWriteJson(join(this._boardDir(loser.id), 'meta.json'), loser);
        this.log(`[boards] repaired duplicate active scope=${key} winner=${winner.id} cleared=${loser.id}`);
      }
    }
    await this._writeIndex(metas);
    return metas;
  }

  async list({ project, scope } = {}) {
    return this._locked(async () => {
      const metas = await this._scanAndRepair();
      const projectId = project ? await this.resolveProjectId(project) : null;
      const entries = await Promise.all(metas
        .filter(meta => project === undefined
          || (meta.project_id && projectId ? meta.project_id === String(projectId) : (meta.project || null) === (project || null)))
        .filter(meta => scope === undefined || scopeKey(meta) === (scope === 'global' ? 'global' : `project:${projectId || project || scope}`))
        .map(async meta => {
          try { return this._indexEntry(meta, await this._readLedger(meta.id)); }
          catch { return this._indexEntry(meta); }
        }));
      return entries.sort((left, right) => Number(right.active) - Number(left.active)
        || String(right.updated_at || '').localeCompare(String(left.updated_at || '')));
    });
  }

  async listArchived() {
    return this._locked(async () => {
      await this._ensureLayout();
      const entries = await fsp.readdir(this.trashDir, { withFileTypes: true });
      const boards = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(entry.name)) continue;
        const directory = join(this.trashDir, entry.name);
        try {
          const [meta, ledger] = await Promise.all([
            readJson(join(directory, 'meta.json')),
            readJson(join(directory, 'ledger.json')),
          ]);
          boards.push(this._indexEntry(meta, ledger, { archived: true }));
        } catch (error) {
          this.log(`[boards] skipped unreadable archived board id=${entry.name} error=${error.message}`);
        }
      }
      const sorted = boards.sort((left, right) => String(right.deleted_at || right.updated_at || '')
        .localeCompare(String(left.deleted_at || left.updated_at || '')));
      await this._reclaimStalePurgeDirs();
      return sorted;
    });
  }

  async reindex() {
    return this._locked(async () => this._scanAndRepair());
  }

  async _getRaw(boardId) {
    const directory = this._boardDir(boardId);
    if (!existsSync(directory)) throw new BoardStoreError(`Board not found: ${boardId}`, { code: 'board_not_found', status: 404 });
    const ledger = await this._readLedger(boardId);
    const meta = await this._readMeta(boardId, ledger);
    let html;
    try {
      html = await fsp.readFile(join(directory, 'board.html'), 'utf8');
    } catch (error) {
      html = `<section class="orbit-board-parse-error" role="alert"><h2>Board document is missing</h2><pre>${escapeHtml(error.message)}</pre></section>`;
    }
    return { meta, ledger, html };
  }

  async get(boardId) {
    return this._locked(async () => {
      await this._scanAndRepair();
      const board = await this._getRaw(boardId);
      await this._refreshUnresolvedEvidence(boardId, board.meta, board.ledger);
      return board;
    });
  }

  async create({ title, project = null, projectId = null, html = '', source = null } = {}, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') {
      throw new BoardStoreError('Workers cannot create or rewrite board documents.', { code: 'board_document_worker_forbidden', status: 403 });
    }
    return this._locked(async () => {
      await this._ensureLayout();
      const clean = cleanTitle(title);
      let boardId;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        boardId = `${boardIdBase(clean)}-${String(this.randomSuffix()).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
        if (!existsSync(join(this.boardsDir, boardId)) && !existsSync(join(this.trashDir, boardId))) break;
      }
      if (!boardId || existsSync(join(this.boardsDir, boardId)) || existsSync(join(this.trashDir, boardId))) {
        throw new BoardStoreError('Could not allocate a unique board id', { code: 'board_id_collision', status: 500 });
      }
      const slugs = extractBoardItemSlugs(html);
      const sanitized = sanitizeBoardHtml(html, { boardId });
      const at = this._at();
      const ledger = defaultLedger(boardId, at);
      if (sanitized.ok) {
        slugs.forEach((slug, order) => { ledger.items[slug] = defaultItem(slug, order, normalizedActor, at); });
      }
      ledger.history.push(receipt(normalizedActor, 'board-created', at, { parse_error: sanitized.error }));
      const meta = {
        version: 1,
        id: boardId,
        title: clean,
        project: project ? String(project).trim() : null,
        project_id: project ? String(projectId || await this.resolveProjectId(project) || project).trim() : null,
        scope: project ? 'project' : 'global',
        active: false,
        activated_at: null,
        created_at: at,
        updated_at: at,
        source: source || normalizedActor.identity.label,
        parse_error: sanitized.error,
        assets: {},
        write_receipts: [receipt(normalizedActor, 'board-created', at)],
      };
      const directory = this._boardDir(boardId);
      await fsp.mkdir(join(directory, 'assets'), { recursive: true });
      await atomicWriteFile(join(directory, 'board.html'), sanitized.html);
      await atomicWriteJson(join(directory, 'ledger.json'), ledger);
      await atomicWriteJson(join(directory, 'meta.json'), meta);
      await this._scanAndRepair();
      return { meta, ledger, html: sanitized.html, sanitization: sanitized };
    });
  }

  async replaceDocument(boardId, html, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') {
      throw new BoardStoreError('Workers cannot create or rewrite board documents.', { code: 'board_document_worker_forbidden', status: 403 });
    }
    return this._locked(async () => {
      const { meta, ledger } = await this._getRaw(boardId);
      if (meta.recovered) throw new BoardStoreError('Recover meta.json before rewriting this board.', { code: 'board_meta_recovery_required', status: 409 });
      const slugs = extractBoardItemSlugs(html);
      const sanitized = sanitizeBoardHtml(html, { boardId });
      const at = this._at();
      if (sanitized.ok) {
        const present = new Set(slugs);
        for (const [slug, item] of Object.entries(ledger.items)) {
          const orphaned = !present.has(slug);
          if (item.orphaned !== orphaned) item.history.push(receipt(normalizedActor, orphaned ? 'item-orphaned' : 'item-restored', at));
          item.orphaned = orphaned;
          if (!orphaned) item.document_order = slugs.indexOf(slug);
        }
        slugs.forEach((slug, order) => {
          if (!ledger.items[slug]) ledger.items[slug] = defaultItem(slug, order, normalizedActor, at);
        });
      }
      ledger.updated_at = at;
      ledger.history.push(receipt(normalizedActor, 'document-replaced', at, { parse_error: sanitized.error }));
      meta.updated_at = at;
      meta.parse_error = sanitized.error;
      meta.write_receipts ||= [];
      meta.write_receipts.push(receipt(normalizedActor, 'document-replaced', at));
      const directory = this._boardDir(boardId);
      await atomicWriteFile(join(directory, 'board.html'), sanitized.html);
      await atomicWriteJson(join(directory, 'ledger.json'), ledger);
      await atomicWriteJson(join(directory, 'meta.json'), meta);
      await this._scanAndRepair();
      return { meta, ledger, html: sanitized.html, sanitization: sanitized };
    });
  }

  async _lookupCommitObject(root, supplied) {
    const resolvedResult = await this.runGit(root, ['rev-parse', '--verify', `${supplied}^{commit}`]);
    const resolved = String(resolvedResult?.stdout || '').trim().toLowerCase();
    if (!gitOk(resolvedResult) || !FULL_COMMIT_RE.test(resolved)) return null;
    return resolved;
  }

  async _fetchOriginForEvidence(projectKey, root) {
    const key = String(projectKey || root);
    const now = Number(this.now());
    const previous = this._evidenceFetchAt.get(key);
    if (previous && Number.isFinite(previous.at) && now - previous.at < EVIDENCE_FETCH_MIN_INTERVAL_MS) {
      return previous.ok
        ? { ok: true, skipped: true }
        : { ok: false, skipped: true, detail: 'origin was fetched unsuccessfully within the last minute' };
    }
    let result;
    try {
      // Fetch only. This updates remote-tracking refs and does not checkout,
      // merge, or move the clone's current branch.
      result = await this.runGit(root, ['fetch', 'origin']);
    } catch (error) {
      this._evidenceFetchAt.set(key, { at: now, ok: false });
      return { ok: false, detail: error?.message || 'fetch failed' };
    }
    const ok = gitOk(result);
    this._evidenceFetchAt.set(key, { at: now, ok });
    if (!ok) {
      const detail = String(result?.stderr || result?.error?.message || result?.stdout || 'fetch failed');
      return { ok: false, detail };
    }
    return { ok: true, skipped: false };
  }

  async _refreshUnresolvedEvidence(boardId, meta, ledger) {
    const pending = Object.values(ledger?.items || {}).filter(item => (
      item?.status === 'claimed'
      && item?.evidence_status === 'unresolved'
      && (item?.evidence?.type === 'commit' || item?.evidence?.type === 'prompt')
    ));
    if (!pending.length) return false;
    const at = this._at();
    let changed = false;
    for (const item of pending) {
      const input = item.evidence.type === 'commit'
        ? { commit: item.evidence.value }
        : { prompt: item.evidence.value };
      let resolution;
      try {
        resolution = await this.resolveEvidence(meta, input);
      } catch (error) {
        this.log(`[boards] unresolved evidence recheck skipped board=${boardId} slug=${item.slug} error=${error.message}`);
        continue;
      }
      if (resolution?.status !== 'resolved') continue;
      item.evidence = resolution.evidence;
      item.evidence_status = 'resolved';
      item.evidence_reason = null;
      item.history ||= [];
      item.history.push(receipt(SYSTEM_ACTOR, 'evidence-re-resolved', at, {
        message: 'Evidence re-resolved on a later board read.',
        evidence_status: 'resolved',
      }));
      ledger.history ||= [];
      ledger.history.push(receipt(SYSTEM_ACTOR, 'evidence-re-resolved', at, {
        slug: item.slug,
        message: 'Evidence re-resolved on a later board read.',
        evidence_status: 'resolved',
      }));
      changed = true;
      this.log(`[boards] evidence re-resolved board=${boardId} slug=${item.slug} hash=${resolution.evidence?.resolved_hash || ''}`);
    }
    if (!changed) return false;
    ledger.updated_at = at;
    await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
    return true;
  }

  async _resolveCommit(meta, commit) {
    const supplied = String(commit || '').trim();
    const evidence = { type: 'commit', value: supplied };
    if (!COMMIT_RE.test(supplied)) {
      return { evidence, status: 'unresolved', reason: `Commit ${supplied || '(empty)'} is not a valid Git hash.` };
    }
    if (!meta.project) return { evidence, status: 'unresolved', reason: 'Commit evidence requires a project-scoped board.' };
    const project = await this.resolveProject(meta.project);
    const root = String(project?.path || '').trim();
    if (!root) return { evidence, status: 'unresolved', reason: `Project ${meta.project} has no configured repository path.` };
    try {
      let resolved = await this._lookupCommitObject(root, supplied);
      if (!resolved) {
        const fetched = await this._fetchOriginForEvidence(meta.project || root, root);
        if (!fetched.ok) {
          return { evidence, status: 'unresolved', reason: commitCheckFailureReason(supplied, fetched.detail) };
        }
        resolved = await this._lookupCommitObject(root, supplied);
        if (!resolved) {
          return { evidence, status: 'unresolved', reason: `Commit ${supplied} does not exist in the project repository.` };
        }
      }
      let branch = String(
        project?.settings?.worktree?.canonicalBranch
        || project?.canonicalBranch
        || project?.defaultBranch
        || project?.default_branch
        || '',
      ).trim();
      if (!branch) {
        const symbolic = await this.runGit(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
        if (gitOk(symbolic)) branch = String(symbolic.stdout || '').trim().replace(/^origin\//, '');
      }
      if (!branch) branch = 'master';
      let canonicalRef = `refs/remotes/origin/${branch}`;
      let tip = await this.runGit(root, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
      if (!gitOk(tip)) {
        canonicalRef = branch;
        tip = await this.runGit(root, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
      }
      const canonicalTip = String(tip?.stdout || '').trim().toLowerCase();
      if (!gitOk(tip) || !FULL_COMMIT_RE.test(canonicalTip)) {
        return { evidence: { ...evidence, resolved_hash: resolved }, status: 'unresolved', reason: `Default branch ${branch} could not be resolved.` };
      }
      const reachable = await this.runGit(root, ['merge-base', '--is-ancestor', resolved, canonicalTip]);
      if (!gitOk(reachable)) {
        return {
          evidence: { ...evidence, resolved_hash: resolved, default_branch: branch },
          status: 'unresolved',
          reason: `Commit ${supplied} exists but is not reachable from the project's default branch ${branch}.`,
        };
      }
      return {
        evidence: { ...evidence, resolved_hash: resolved, default_branch: branch },
        status: 'resolved',
        reason: null,
      };
    } catch (error) {
      return { evidence, status: 'unresolved', reason: `Commit ${supplied} could not be resolved: ${error.message}` };
    }
  }

  async _resolvePrompt(meta, prompt) {
    const raw = String(prompt || '').trim();
    const normalized = raw.startsWith('#') ? raw : `#${raw}`;
    const evidence = { type: 'prompt', value: normalized };
    if (!/^#[0-9]+[a-z]?$/i.test(normalized)) {
      return { evidence, status: 'unresolved', reason: `Prompt ${raw || '(empty)'} is not a valid prompt number.` };
    }
    if (!meta.project) return { evidence, status: 'unresolved', reason: 'Prompt evidence requires a project-scoped board.' };
    try {
      const row = await this.resolvePrompt(meta.project, normalized);
      if (!row) return { evidence, status: 'unresolved', reason: `Prompt ${normalized} was not found for project ${meta.project}.` };
      const status = String(row.status || '').trim().toLowerCase();
      if (status !== 'completed') {
        return { evidence: { ...evidence, queue_row_id: row.id ?? null, queue_status: status }, status: 'unresolved', reason: `Prompt ${normalized} is not terminal and shipped (status: ${status || 'unknown'}).` };
      }
      return { evidence: { ...evidence, queue_row_id: row.id ?? null, queue_status: status }, status: 'resolved', reason: null };
    } catch (error) {
      return { evidence, status: 'unresolved', reason: `Prompt ${normalized} could not be resolved: ${error.message}` };
    }
  }

  async resolveEvidence(meta, input = {}) {
    const supplied = ['commit', 'prompt', 'human'].filter(key => input[key] !== undefined && input[key] !== null && input[key] !== '');
    if (supplied.length > 1) {
      throw new BoardStoreError('Provide exactly one evidence type: commit, prompt, or human.', { code: 'multiple_board_evidence' });
    }
    if (supplied.length === 0) return { evidence: null, status: 'none', reason: null };
    if (supplied[0] === 'commit') return this._resolveCommit(meta, input.commit);
    if (supplied[0] === 'prompt') return this._resolvePrompt(meta, input.prompt);
    return { evidence: { type: 'human', value: String(input.human || 'human review') }, status: 'resolved', reason: null };
  }

  _item(ledger, slug) {
    const normalized = ensureItemSlug(slug);
    const item = ledger.items?.[normalized];
    if (!item) throw new BoardStoreError(`Board item not found: ${normalized}`, { code: 'board_item_not_found', status: 404 });
    return item;
  }

  async claim(boardId, slug, input, actor) {
    const normalizedActor = normalizeActor(actor);
    if (input?.human != null && normalizedActor.role !== 'human') {
      throw new BoardStoreError('Only a human-classified request may record human evidence.', { code: 'board_human_evidence_forbidden', status: 403 });
    }
    return this._locked(async () => {
      const { meta, ledger } = await this._getRaw(boardId);
      const item = this._item(ledger, slug);
      if (item.orphaned) throw new BoardStoreError(`Board item is orphaned: ${slug}`, { code: 'board_item_orphaned', status: 409 });
      const resolution = await this.resolveEvidence(meta, input || {});
      const at = this._at();
      item.status = 'claimed';
      item.evidence = resolution.evidence;
      item.evidence_status = resolution.status;
      item.evidence_reason = resolution.reason;
      item.verification = null;
      item.reason = null;
      item.note = retainedClaimNote(item.note, input);
      const claim = {
        at,
        identity: normalizedActor.identity,
        classification_basis: normalizedActor.role === 'human' ? normalizedActor.classification_basis : null,
        evidence: resolution.evidence,
        evidence_fingerprint: evidenceFingerprint(resolution.evidence),
        note: item.note,
      };
      item.claim_history ||= [];
      item.claim_history.push(claim);
      item.history ||= [];
      item.history.push(receipt(normalizedActor, 'item-claimed', at, { evidence_status: resolution.status }));
      ledger.updated_at = at;
      ledger.history ||= [];
      ledger.history.push(receipt(normalizedActor, 'item-claimed', at, { slug: item.slug, evidence_status: resolution.status }));
      await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
      return item;
    });
  }

  async setStatus(boardId, slug, { status, reason = null } = {}, actor) {
    const normalizedActor = normalizeActor(actor);
    const desired = String(status || '').trim().toLowerCase();
    if (desired === 'shipped') {
      throw new BoardStoreError('Shipped can only be reached through the verify endpoint.', { code: 'board_shipped_requires_verification', status: 403 });
    }
    if (desired === 'claimed') {
      throw new BoardStoreError('Use the claim endpoint to record a completion claim.', { code: 'board_claim_endpoint_required', status: 400 });
    }
    if (!['open', 'active', 'blocked', 'dropped'].includes(desired)) {
      throw new BoardStoreError(`Unsupported board item status: ${desired || '(empty)'}`, { code: 'invalid_board_item_status' });
    }
    if (normalizedActor.role === 'worker' && desired !== 'blocked') {
      throw new BoardStoreError('Workers may only claim an item or mark it blocked.', { code: 'board_worker_status_forbidden', status: 403 });
    }
    if (desired === 'blocked' && !String(reason || '').trim()) {
      throw new BoardStoreError('A reason is required when an item is blocked.', { code: 'board_block_reason_required' });
    }
    return this._locked(async () => {
      const { ledger } = await this._getRaw(boardId);
      const item = this._item(ledger, slug);
      const at = this._at();
      item.status = desired;
      item.reason = reason == null ? null : String(reason).trim().slice(0, 4000);
      if (desired !== 'shipped') item.verification = null;
      item.history ||= [];
      item.history.push(receipt(normalizedActor, 'item-status-changed', at, { status: desired, reason: item.reason }));
      ledger.updated_at = at;
      ledger.history ||= [];
      ledger.history.push(receipt(normalizedActor, 'item-status-changed', at, { slug: item.slug, status: desired }));
      await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
      return item;
    });
  }

  async verify(boardId, slug, { assertion, evidence } = {}, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') {
      throw new BoardStoreError('Workers cannot verify or ship board items. Queued work must call orbit_board_claim instead; another session or Chris must promote it.', {
        code: 'board_worker_verify_forbidden', status: 403,
      });
    }
    const statement = String(assertion || '').trim();
    if (!statement) throw new BoardStoreError('A free-text assertion that the evidence satisfies this item is required.', { code: 'board_verification_assertion_required' });
    if (evidence?.human != null && normalizedActor.role !== 'human') {
      throw new BoardStoreError('Only a human-classified request may record human evidence.', { code: 'board_human_evidence_forbidden', status: 403 });
    }
    return this._locked(async () => {
      const { meta, ledger } = await this._getRaw(boardId);
      const item = this._item(ledger, slug);
      const at = this._at();
      if (evidence && typeof evidence === 'object' && Object.keys(evidence).length) {
        const resolution = await this.resolveEvidence(meta, evidence);
        item.status = 'claimed';
        item.evidence = resolution.evidence;
        item.evidence_status = resolution.status;
        item.evidence_reason = resolution.reason;
        item.verification = null;
        item.claim_history ||= [];
        item.claim_history.push({
          at,
          identity: normalizedActor.identity,
          classification_basis: normalizedActor.role === 'human' ? normalizedActor.classification_basis : null,
          evidence: resolution.evidence,
          evidence_fingerprint: evidenceFingerprint(resolution.evidence),
          note: 'Evidence supplied during verification',
        });
      }
      const fingerprint = evidenceFingerprint(item.evidence);
      const backingClaims = (item.claim_history || []).filter(claim => claim.evidence_fingerprint === fingerprint);
      const selfClaim = backingClaims.some(claim => claim.identity?.id === normalizedActor.identity.id);
      if (normalizedActor.role !== 'human' && selfClaim) {
        item.history ||= [];
        item.history.push(receipt(normalizedActor, 'verification-refused-self-claim', at, { evidence_fingerprint: fingerprint }));
        ledger.updated_at = at;
        ledger.history ||= [];
        ledger.history.push(receipt(normalizedActor, 'verification-refused-self-claim', at, { slug: item.slug }));
        await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
        throw new BoardStoreError('You cannot verify your own claim. Another session or Chris must promote it.', {
          code: 'board_verification_not_independent', status: 409, details: { item },
        });
      }
      if (normalizedActor.role !== 'human' && item.evidence_status !== 'resolved') {
        item.history ||= [];
        item.history.push(receipt(normalizedActor, 'verification-refused-unresolved-evidence', at, { evidence_status: item.evidence_status }));
        ledger.updated_at = at;
        ledger.history ||= [];
        ledger.history.push(receipt(normalizedActor, 'verification-refused-unresolved-evidence', at, { slug: item.slug }));
        await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
        throw new BoardStoreError(`Evidence must resolve before promotion. ${item.evidence_reason || 'No resolved evidence was recorded.'}`, {
          code: 'board_verification_evidence_unresolved', status: 409, details: { item },
        });
      }
      item.status = 'shipped';
      item.verification = {
        assertion: statement.slice(0, 8000),
        at,
        identity: normalizedActor.identity,
        classification_basis: normalizedActor.role === 'human' ? normalizedActor.classification_basis : null,
        evidence_fingerprint: fingerprint,
      };
      item.reason = null;
      item.history ||= [];
      item.history.push(receipt(normalizedActor, 'item-verified', at, { assertion: item.verification.assertion }));
      ledger.updated_at = at;
      ledger.history ||= [];
      ledger.history.push(receipt(normalizedActor, 'item-verified', at, { slug: item.slug }));
      await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
      return item;
    });
  }

  // Display order only. The board's HTML is never touched; the move lives in
  // ledger.layout so an item keeps its status, evidence and history, and the
  // move itself is recorded in that history. Organizing is a person's act, so
  // agents and workers are refused here the same way they are refused a
  // document rewrite.
  async moveItem(boardId, slug, { section, before = null } = {}, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role !== 'human') {
      throw new BoardStoreError('Only a person can reorder board items.', { code: 'board_move_human_only', status: 403 });
    }
    const source = ensureItemSlug(slug);
    return this._locked(async () => {
      const { meta, ledger, html } = await this._getRaw(boardId);
      const item = this._item(ledger, source);
      if (item.orphaned) throw new BoardStoreError(`Board item ${source} is no longer in the document.`, { code: 'board_item_orphaned', status: 409 });
      const outline = buildBoardOutline(html, ledger);
      const current = outline.items[source];
      const target = String(section || current?.section || '');
      const targetSection = outline.sections.find(entry => entry.key === target);
      if (!current || !targetSection) {
        throw new BoardStoreError(`Unknown board section: ${target || '(empty)'}`, { code: 'board_section_unknown', status: 400 });
      }
      const anchor = before == null || before === '' ? null : ensureItemSlug(before);
      if (anchor && (anchor === source || outline.items[anchor]?.section !== target)) {
        throw new BoardStoreError('The item to move before must be a different item in the target section.', { code: 'board_move_anchor_invalid', status: 400 });
      }
      const sourceSection = outline.sections.find(entry => entry.key === current.section);
      const lists = { ...(ledger.layout?.sections || {}) };
      const fromIndex = sourceSection.items.indexOf(source);
      const remaining = sourceSection.items.filter(entry => entry !== source);
      lists[sourceSection.key] = remaining;
      const base = sourceSection.key === targetSection.key ? remaining : targetSection.items.slice();
      const toIndex = anchor ? base.indexOf(anchor) : base.length;
      lists[targetSection.key] = [...base.slice(0, toIndex), source, ...base.slice(toIndex)];
      if (sourceSection.key === targetSection.key && fromIndex === toIndex) return { item, outline };
      const at = this._at();
      ledger.layout = { version: 1, sections: lists };
      item.history ||= [];
      const details = { slug: source, from_section: sourceSection.key, to_section: targetSection.key, from_index: fromIndex, to_index: toIndex };
      item.history.push(receipt(normalizedActor, 'item-moved', at, details));
      ledger.updated_at = at;
      ledger.history ||= [];
      ledger.history.push(receipt(normalizedActor, 'item-moved', at, details));
      meta.updated_at = at;
      const directory = this._boardDir(boardId);
      await atomicWriteJson(join(directory, 'ledger.json'), ledger);
      await atomicWriteJson(join(directory, 'meta.json'), meta);
      return { item, outline: buildBoardOutline(html, ledger) };
    });
  }

  async migrate(boardId, slug, { to } = {}, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot migrate board item history.', { code: 'board_worker_migrate_forbidden', status: 403 });
    const target = ensureItemSlug(to);
    return this._locked(async () => {
      const { ledger } = await this._getRaw(boardId);
      const source = ensureItemSlug(slug);
      const item = this._item(ledger, source);
      if (ledger.items[target]) {
        throw new BoardStoreError(`Cannot migrate ${source} to ${target}: the target already has state.`, { code: 'board_migration_target_has_state', status: 409 });
      }
      const at = this._at();
      delete ledger.items[source];
      item.slug = target;
      item.history ||= [];
      item.history.push(receipt(normalizedActor, 'item-migrated', at, { from: source, to: target }));
      ledger.items[target] = item;
      ledger.updated_at = at;
      ledger.history ||= [];
      ledger.history.push(receipt(normalizedActor, 'item-migrated', at, { from: source, to: target }));
      await atomicWriteJson(join(this._boardDir(boardId), 'ledger.json'), ledger);
      return item;
    });
  }

  async patchMeta(boardId, updates, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot edit board metadata.', { code: 'board_worker_meta_forbidden', status: 403 });
    return this._locked(async () => {
      const { meta } = await this._getRaw(boardId);
      if (meta.recovered) throw new BoardStoreError('Recover meta.json before editing this board.', { code: 'board_meta_recovery_required', status: 409 });
      const at = this._at();
      if (Object.prototype.hasOwnProperty.call(updates || {}, 'title')) meta.title = cleanTitle(updates.title);
      if (Object.prototype.hasOwnProperty.call(updates || {}, 'project')) {
        const nextProject = updates.project ? String(updates.project).trim() : null;
        if ((meta.project || null) !== nextProject) {
          meta.project = nextProject;
          meta.project_id = nextProject ? String(await this.resolveProjectId(nextProject) || nextProject) : null;
          meta.scope = nextProject ? 'project' : 'global';
          meta.active = false;
          meta.activated_at = null;
        }
      }
      if (Object.prototype.hasOwnProperty.call(updates || {}, 'project_id') && meta.project) {
        meta.project_id = String(updates.project_id || await this.resolveProjectId(meta.project) || meta.project).trim();
      }
      meta.updated_at = at;
      meta.write_receipts ||= [];
      meta.write_receipts.push(receipt(normalizedActor, 'meta-patched', at));
      await atomicWriteJson(join(this._boardDir(boardId), 'meta.json'), meta);
      await this._scanAndRepair();
      return meta;
    });
  }

  async activate(boardId, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot activate boards.', { code: 'board_worker_activate_forbidden', status: 403 });
    return this._locked(async () => {
      const target = await this._readMeta(boardId, await this._readLedger(boardId));
      if (target.recovered) throw new BoardStoreError('Recover meta.json before activating this board.', { code: 'board_meta_recovery_required', status: 409 });
      const ids = await this._boardIds();
      const key = scopeKey(target);
      const at = this._at();
      for (const id of ids) {
        if (id === boardId) continue;
        const meta = await this._readMeta(id, await this._readLedger(id));
        if (!meta.recovered && meta.active === true && scopeKey(meta) === key) {
          meta.active = false;
          meta.updated_at = at;
          meta.write_receipts ||= [];
          meta.write_receipts.push(receipt(normalizedActor, 'board-deactivated-by-activation', at, { activated: boardId }));
          await atomicWriteJson(join(this._boardDir(id), 'meta.json'), meta);
        }
      }
      target.active = true;
      target.activated_at = at;
      target.updated_at = at;
      target.write_receipts ||= [];
      target.write_receipts.push(receipt(normalizedActor, 'board-activated', at, { scope: key }));
      await atomicWriteJson(join(this._boardDir(boardId), 'meta.json'), target);
      await this._scanAndRepair();
      return target;
    });
  }

  async attachAsset(boardId, { buffer, label = null } = {}, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot attach board assets.', { code: 'board_worker_asset_forbidden', status: 403 });
    if (!Buffer.isBuffer(buffer)) throw new BoardStoreError('An uploaded file is required.', { code: 'board_asset_required' });
    return this._locked(async () => {
      const { meta } = await this._getRaw(boardId);
      if (buffer.length > this.maxAssetBytes) {
        throw new BoardStoreError(`Asset is ${buffer.length} bytes; the per-file limit is ${this.maxAssetBytes} bytes.`, { code: 'board_asset_file_limit', status: 413 });
      }
      const mime = sniffMimeType(buffer);
      if (!mime) throw new BoardStoreError('Only PNG, JPEG, WebP, and GIF assets are allowed. SVG is not allowed.', { code: 'board_asset_type_forbidden', status: 415 });
      const assetsDir = join(this._boardDir(boardId), 'assets');
      await fsp.mkdir(assetsDir, { recursive: true });
      const entries = await fsp.readdir(assetsDir, { withFileTypes: true });
      let currentUsage = 0;
      for (const entry of entries) {
        if (entry.isFile()) currentUsage += (await fsp.stat(join(assetsDir, entry.name))).size;
      }
      const definition = MIME_TYPES[mime];
      const hash = createHash('sha256').update(buffer).digest('hex');
      const filename = `${hash}.${definition.extension}`;
      const targetPath = join(assetsDir, filename);
      const alreadyStored = existsSync(targetPath);
      const projected = currentUsage + (alreadyStored ? 0 : buffer.length);
      if (projected > this.maxBoardAssetBytes) {
        throw new BoardStoreError(`Board assets currently use ${currentUsage} bytes; this upload would exceed the ${this.maxBoardAssetBytes}-byte board limit.`, {
          code: 'board_asset_total_limit', status: 413,
        });
      }
      if (!alreadyStored) await atomicWriteFile(targetPath, buffer);
      const at = this._at();
      meta.assets ||= {};
      meta.assets[filename] = {
        filename,
        mime,
        bytes: buffer.length,
        label: label == null ? null : String(label).slice(0, 500),
        attached_at: at,
      };
      meta.updated_at = at;
      meta.write_receipts ||= [];
      meta.write_receipts.push(receipt(normalizedActor, 'asset-attached', at, { filename, label: meta.assets[filename].label }));
      await atomicWriteJson(join(this._boardDir(boardId), 'meta.json'), meta);
      await this._scanAndRepair();
      return meta.assets[filename];
    });
  }

  async readAsset(boardId, filename) {
    const clean = String(filename || '').toLowerCase();
    if (!BOARD_ASSET_RE.test(clean)) throw new BoardStoreError('Asset not found', { code: 'board_asset_not_found', status: 404 });
    await this.get(boardId);
    const filePath = join(this._boardDir(boardId), 'assets', clean);
    if (!existsSync(filePath)) throw new BoardStoreError('Asset not found', { code: 'board_asset_not_found', status: 404 });
    const extension = clean.slice(clean.lastIndexOf('.') + 1);
    const mime = extension === 'png' ? 'image/png' : extension === 'jpg' ? 'image/jpeg' : extension === 'webp' ? 'image/webp' : 'image/gif';
    return { buffer: await fsp.readFile(filePath), mime, filename: clean };
  }

  async softDelete(boardId, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot delete boards.', { code: 'board_worker_delete_forbidden', status: 403 });
    return this._locked(async () => {
      const directory = this._boardDir(boardId);
      if (!existsSync(directory)) throw new BoardStoreError(`Board not found: ${boardId}`, { code: 'board_not_found', status: 404 });
      const meta = await this._readMeta(boardId, await this._readLedger(boardId));
      if (!meta.recovered) {
        const at = this._at();
        meta.active = false;
        meta.activated_at = null;
        meta.updated_at = at;
        meta.deleted_at = at;
        meta.write_receipts ||= [];
        meta.write_receipts.push(receipt(normalizedActor, 'board-soft-deleted', at));
        await atomicWriteJson(join(directory, 'meta.json'), meta);
      }
      const trashTarget = join(this.trashDir, boardId);
      if (existsSync(trashTarget)) throw new BoardStoreError(`Trash already contains board ${boardId}`, { code: 'board_trash_collision', status: 409 });
      await fsp.rename(directory, trashTarget);
      await this._scanAndRepair();
      return { ok: true, id: boardId };
    });
  }

  async restore(boardId, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot restore boards.', { code: 'board_worker_restore_forbidden', status: 403 });
    return this._locked(async () => {
      const id = String(boardId || '').trim();
      this._boardDir(id);
      const archivedDirectory = join(this.trashDir, id);
      const targetDirectory = this._boardDir(id);
      if (!existsSync(archivedDirectory)) throw new BoardStoreError(`Archived board not found: ${id}`, { code: 'board_archive_not_found', status: 404 });
      if (existsSync(targetDirectory)) throw new BoardStoreError(`A live board already uses id ${id}`, { code: 'board_restore_collision', status: 409 });
      const meta = await readJson(join(archivedDirectory, 'meta.json'));
      const at = this._at();
      meta.active = false;
      meta.activated_at = null;
      meta.updated_at = at;
      meta.deleted_at = null;
      meta.restored_at = at;
      meta.write_receipts ||= [];
      meta.write_receipts.push(receipt(normalizedActor, 'board-restored', at, { scope: scopeKey(meta) }));
      await fsp.rename(archivedDirectory, targetDirectory);
      await atomicWriteJson(join(targetDirectory, 'meta.json'), meta);
      await this._scanAndRepair();
      return this._indexEntry(meta, await this._readLedger(id));
    });
  }

  /**
   * Permanently destroy an archived board and every child record it owns.
   *
   * A board is a directory tree (meta.json, ledger.json, board.html, assets/),
   * so the cascade *is* the directory move: one same-volume rename into a
   * reserved `_purge-*` name inside `_trash/`. Either the whole board is still
   * listed under its archive id, or it is entirely staged and therefore
   * invisible to every reader (`_boardIds`, `listArchived`, the context
   * digest). There is no state in which some cards, findings, or assets are
   * gone and the rest survive.
   *
   * `_purge-*` cannot collide with a board id: ids must match
   * /^[a-z0-9][a-z0-9-]{0,95}$/ and carry no leading underscore, and every
   * reader filters on that same shape.
   */
  async purge(boardId, actor) {
    const normalizedActor = normalizeActor(actor);
    if (normalizedActor.role === 'worker') throw new BoardStoreError('Workers cannot delete boards permanently.', { code: 'board_worker_purge_forbidden', status: 403 });
    return this._locked(async () => {
      const id = String(boardId || '').trim();
      this._boardDir(id);
      const archivedDirectory = join(this.trashDir, id);
      if (!existsSync(archivedDirectory)) {
        // This must never double as a live-board delete. A live board goes
        // through Archive first, and the caller is told so plainly rather than
        // being handed a 404 it cannot act on.
        if (existsSync(this._boardDir(id))) {
          throw new BoardStoreError(`Board ${id} is not archived. Move it to Archive before deleting it permanently.`, { code: 'board_not_archived', status: 409 });
        }
        throw new BoardStoreError(`Archived board not found: ${id}`, { code: 'board_archive_not_found', status: 404 });
      }
      let title = id;
      try { title = String((await readJson(join(archivedDirectory, 'meta.json')))?.title || id); } catch { /* an unreadable meta.json is still a purgeable archived board */ }
      const at = this._at();
      const staging = join(this.trashDir, `_purge-${id}-${this.randomSuffix()}`);
      // Commit point. A rename inside one directory is the whole cascade, so
      // the operation is atomic by construction rather than by rollback.
      await fsp.rename(archivedDirectory, staging);
      const removal = await removeTree(staging);
      if (removal.removed) {
        this.log(`[boards] purged archived board id=${id} title="${title}" actor=${normalizedActor.identity.id}`);
      } else {
        // The board is already unreachable and gone from every list, so this is
        // not reported as a failure; the staged tree is reclaimed lazily.
        this.log(`[boards] purged archived board id=${id} title="${title}" but left staged tree ${staging}: ${removal.error?.message}`);
      }
      return { ok: true, id, title, purged_at: at };
    });
  }

  /**
   * Delete `_purge-*` trees left behind when a purge's rename committed but the
   * recursive delete lost its retry race. They are already invisible to every
   * reader, so this is disk hygiene, not correctness: a lazy sweep on the
   * archive read path, with no timer and no new state. A failure here is logged
   * and simply retried by the next read.
   */
  async _reclaimStalePurgeDirs() {
    let entries;
    try { entries = await fsp.readdir(this.trashDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('_purge-')) continue;
      const removal = await removeTree(join(this.trashDir, entry.name));
      if (removal.removed) this.log(`[boards] reclaimed staged purge tree ${entry.name}`);
      else this.log(`[boards] could not reclaim staged purge tree ${entry.name}: ${removal.error?.message}`);
    }
  }

  async render(boardId) {
    const { html, ledger } = await this.get(boardId);
    const outline = buildBoardOutline(html, ledger);
    const painted = paintBoardItems(html, ledger, outline);
    const stateCss = '<style id="orbit-board-state-css">.orbit-board-item{display:block;margin:1rem 0;scroll-margin:1rem}.orbit-board-card{display:block;border:1px solid #cbd5e1;border-radius:12px;background:#fff;color:#172033;box-shadow:0 1px 2px rgba(15,23,42,.08);font:400 14px/1.55 system-ui}.orbit-board-card-header{display:flex;align-items:center;gap:.55rem;padding:.7rem .85rem;border-bottom:1px solid #dbe3ee;border-radius:11px 11px 0 0;background:#f8fafc;cursor:pointer;list-style:none;user-select:none}.orbit-board-card-header::-webkit-details-marker{display:none}.orbit-board-card:not([open])>.orbit-board-card-header{border-bottom-color:transparent;border-radius:11px}.orbit-board-caret{flex:0 0 auto;width:.9rem;color:#475569;font:700 12px/1 system-ui;transition:transform .12s}.orbit-board-caret::before{content:"▸"}.orbit-board-card[open]>.orbit-board-card-header .orbit-board-caret{transform:rotate(90deg)}.orbit-board-you{margin-left:.5rem;padding:.08rem .45rem;border-radius:999px;background:#e0e7ff;color:#3730a3;font:700 10px/1.5 system-ui;letter-spacing:.04em;text-transform:uppercase;vertical-align:middle}.orbit-board-section-count{margin-left:.7rem;color:#475569;font:600 12px/1.4 system-ui;white-space:nowrap;vertical-align:middle}.orbit-board-card-number{flex:0 0 auto;min-width:2rem;color:#475569;font:700 12px/1.2 ui-monospace,SFMono-Regular,monospace;font-variant-numeric:tabular-nums}.orbit-board-state-glyph{display:inline-grid;place-items:center;width:1rem;margin-right:.3rem;font-weight:800}.orbit-board-card-title{min-width:0;flex:1;font-weight:750}.orbit-board-state-chip{display:inline-flex;flex:0 0 auto;align-items:center;padding:.22rem .58rem;border:1px solid #94a3b8;border-radius:999px;background:#f1f5f9;color:#334155;font:750 11px/1.35 system-ui;letter-spacing:.01em;white-space:nowrap}.orbit-board-card-actions{position:relative;display:inline-flex;flex:0 0 auto;align-items:center;gap:.45rem}.orbit-board-check{width:1.15rem;height:1.15rem;margin:0;cursor:pointer;accent-color:#16a34a}.orbit-board-verify{padding:.2rem .6rem;border:1px solid #16a34a;border-radius:999px;background:#fff;color:#166534;font:750 11px/1.35 system-ui;cursor:pointer}.orbit-board-verify:hover{background:#dcfce7}.orbit-board-menu{position:relative}.orbit-board-menu>summary{display:grid;place-items:center;width:1.6rem;height:1.6rem;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#334155;font:800 14px/1 system-ui;cursor:pointer;list-style:none}.orbit-board-menu>summary::-webkit-details-marker{display:none}.orbit-board-menu-list{position:absolute;right:0;z-index:3;display:flex;flex-direction:column;min-width:9rem;margin-top:.25rem;padding:.25rem;border:1px solid #cbd5e1;border-radius:8px;background:#fff;box-shadow:0 6px 18px rgba(15,23,42,.18)}.orbit-board-menu-list button{padding:.4rem .6rem;border:0;border-radius:5px;background:transparent;color:#172033;font:600 12px/1.3 system-ui;text-align:left;cursor:pointer}.orbit-board-menu-list button:hover{background:#f1f5f9}.orbit-board-card-body{padding:.85rem}.orbit-board-card-body>:first-child{margin-top:0}.orbit-board-card-body>:last-child{margin-bottom:0}.orbit-board-card-footer{padding:.55rem .85rem;border-top:1px solid #dbe3ee;border-radius:0 0 11px 11px;background:#f8fafc;color:#475569;font-size:11px;overflow-wrap:anywhere}.orbit-board-card-footer-label{margin-right:.45rem;font-weight:750;text-transform:uppercase;font-size:9px;letter-spacing:.08em}.orbit-board-item-needs-verification .orbit-board-state-chip{background:#fff7ed;border-color:#f59e0b;color:#92400e}.orbit-board-item-unresolved .orbit-board-state-chip{background:#fef2f2;border-color:#dc2626;color:#991b1b}.orbit-board-item-verified-human .orbit-board-state-chip{background:#dcfce7;border-color:#16a34a;color:#166534}.orbit-board-item-verified-agent .orbit-board-state-chip{background:#dbeafe;border-color:#2563eb;color:#1d4ed8}.orbit-board-item-blocked .orbit-board-state-chip{background:#fef2f2;border-color:#dc2626;color:#991b1b}.orbit-board-item-active .orbit-board-state-chip{background:#eff6ff;border-color:#2563eb;color:#1d4ed8}.orbit-board-item-dropped .orbit-board-card{opacity:.72}.orbit-board-item-dropped .orbit-board-card-header,.orbit-board-item-dropped .orbit-board-card-title{text-decoration:line-through}.orbit-board-removed-image,.orbit-board-removed-link{display:inline-block;border:1px dashed currentColor;padding:.25rem .4rem}.orbit-board-parse-error pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>';
    const rendered = /<\/head\s*>/i.test(painted) ? painted.replace(/<\/head\s*>/i, `${stateCss}</head>`) : `${stateCss}${painted}`;
    return {
      html: rendered,
      outline,
      csp: boardCsp(boardId),
      iframe_sandbox: boardIframeSandbox(),
      network_isolation: {
        default_src: 'none',
        connect_src: 'none',
        scripts_allowed: false,
      },
    };
  }
}

export const boardStoreInternals = Object.freeze({
  atomicWriteFile,
  evidenceFingerprint,
  normalizeActor,
  scopeKey,
  sniffMimeType,
});

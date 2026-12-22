import { randomUUID } from 'node:crypto';
import multer from 'multer';
import { classifyApprovalSurface } from '../approval-actor-policy.js';
import { BoardStore, BoardStoreError } from '../boards/store.js';
import {
  BOARD_ACCEPTANCE_HEADER,
  BoardHumanAcceptance,
} from '../boards/human-acceptance.js';
import { escapeHtml } from '../boards/sanitizer.js';
import { buildBoardOutline } from '../boards/outline.js';
import { boardsWindowHtml } from './boards-window.js';

const BOARD_FRAME_SANDBOX = 'allow-same-origin';
const BOARD_POPOUT_REFRESH_MS = 15_000;
const BOARD_POPOUT_PAGE_CSP = "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline' 'self'; script-src 'unsafe-inline' 'self'; font-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'";

function tagBoardItemSlug(openingTag) {
  const match = /\bdata-board-item\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s>]+))/i.exec(openingTag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : null;
}

// This works against BoardStore.render() output, which has already followed the
// canonical sanitise-and-paint path. It is deliberately not a second renderer:
// it retains the one rendered card and the document styles it needs.
export function extractRenderedBoardItem(renderedHtml, slug) {
  const source = String(renderedHtml || '');
  const styles = [...source.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi)].map(match => match[0]).join('');
  const tagPattern = /<\/?([a-z][a-z0-9:-]*)\b[^>]*>/gi;
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  let match;
  while ((match = tagPattern.exec(source))) {
    const openingTag = match[0];
    const tagName = match[1].toLowerCase();
    if (openingTag.startsWith('</') || tagBoardItemSlug(openingTag) !== slug) continue;
    if (voidTags.has(tagName) || /\/\s*>$/.test(openingTag)) return `${styles}${openingTag}`;
    const start = match.index;
    let depth = 1;
    let nested;
    while ((nested = tagPattern.exec(source))) {
      const nestedTag = nested[0];
      if (nested[1].toLowerCase() !== tagName || voidTags.has(tagName)) continue;
      if (nestedTag.startsWith('</')) depth -= 1;
      else if (!/\/\s*>$/.test(nestedTag)) depth += 1;
      if (depth === 0) return `${styles}${source.slice(start, tagPattern.lastIndex)}`;
    }
    return null;
  }
  return null;
}

function itemStatusCopy(item) {
  const status = String(item?.status || 'open');
  if (status === 'shipped') return 'Verified';
  if (status === 'claimed' && item?.evidence_status === 'unresolved') return "Couldn't verify yet";
  if (status === 'claimed') return 'Needs verification';
  return ({ active: 'In progress', blocked: 'Blocked', dropped: 'Dropped', open: 'Open' })[status] || 'Open';
}

function itemEvidenceCopy(item) {
  const evidence = item?.evidence;
  if (!evidence) return 'No evidence has been provided.';
  if (item.evidence_status === 'unresolved' && evidence.type === 'commit') return `Commit ${evidence.value} was provided, but Orbit couldn't find it on the project's main branch.`;
  if (evidence.type === 'commit') return `Commit ${evidence.value} is present on the project's main branch.`;
  if (evidence.type === 'prompt') return `Prompt ${evidence.value} was provided as evidence.`;
  if (evidence.type === 'human') return 'A person recorded direct review evidence.';
  return 'Evidence was provided for this item.';
}

function boardHistoryLabel(entry) {
  return ({
    'board-created': 'Board created',
    'board-activated': 'Board activated',
    'board-deactivated-by-activation': 'Board deactivated',
    'document-replaced': 'Board document updated',
    'meta-patched': 'Board details updated',
    'item-discovered': 'Item added to the board',
    'item-claimed': 'Agent report received',
    'item-status-changed': 'Status changed',
    'item-verified': 'Verification recorded',
    'verification-refused-self-claim': 'Self-verification prevented',
    'verification-refused-unresolved-evidence': 'Verification deferred until evidence resolves',
    'item-orphaned': 'Item removed from the document; history retained',
    'item-restored': 'Item restored to the document',
    'item-migrated': 'Item identity migrated',
    'item-moved': 'Item moved',
  })[entry?.action] || 'Board updated';
}

function itemInspectorMarkup(item) {
  const history = (item.history || []).slice().reverse().map(entry => `<li><strong>${escapeHtml(boardHistoryLabel(entry))}</strong><small>${escapeHtml(entry.identity?.label || 'Orbit')}${entry.at ? ` · ${escapeHtml(entry.at)}` : ''}</small></li>`).join('');
  const verification = item.verification
    ? `${escapeHtml(item.verification.identity?.label || 'Independent reviewer')}${item.verification.at ? ` · ${escapeHtml(item.verification.at)}` : ''}${item.verification.assertion ? `<p>${escapeHtml(item.verification.assertion)}</p>` : ''}`
    : (item.status === 'claimed' ? 'An agent reported this as finished. Nobody has confirmed it yet.' : 'Not verified.');
  const reason = item.reason || '';
  return `<section class="board-popout-inspector" aria-label="Board item inspector">
    <h2>${escapeHtml(item.slug)}</h2>
    <dl><div><dt>Status</dt><dd>${escapeHtml(itemStatusCopy(item))}</dd></div><div><dt>Evidence</dt><dd>${escapeHtml(itemEvidenceCopy(item))}</dd></div><div><dt>Verification</dt><dd>${verification}</dd></div></dl>
    <section><h3>Change status</h3><div class="board-popout-actions">${[['open', 'Open'], ['active', 'In progress'], ['blocked', 'Blocked'], ['dropped', 'Dropped']].map(([status, label]) => `<button type="button" data-board-status="${status}"${item.status === status ? ' aria-pressed="true"' : ''}>${label}</button>`).join('')}${item.status !== 'shipped' ? '<button type="button" data-board-verify="true">Verify</button>' : ''}</div>
    <label for="board-popout-reason">Reason for blocked or dropped</label><input id="board-popout-reason" value="${escapeHtml(reason)}" placeholder="Required when blocked or dropped"></section>
    ${(item.status === 'blocked' || item.status === 'dropped') ? `<section><h3>Reason</h3><p>${escapeHtml(reason || 'No reason recorded.')}</p></section>` : ''}
    <section><h3>History</h3><ol class="board-popout-history">${history || '<li>No history yet.</li>'}</ol></section>
  </section>`;
}

function popoutStyle() {
  return `<style>html,body{height:100%}body{margin:0;display:flex;flex-direction:column;background:#101314;color:#edf1ee;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}main{flex:1;display:flex;flex-direction:column;min-height:0;width:100%;max-width:none;box-sizing:border-box;margin:0 auto;padding:22px}.board-popout-head{display:flex;align-items:baseline;gap:12px;margin-bottom:18px}.board-popout-head h1{margin:0;font-size:20px}.board-popout-head p{margin:0;color:#aab5ae}.board-popout-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,380px);gap:18px;flex:1;min-height:0}.board-popout-frame{width:100%;height:100%;min-height:0;box-sizing:border-box;border:1px solid #33413a;border-radius:12px;background:#fff}.board-popout-inspector,.board-popout-rail{height:100%;min-height:0;box-sizing:border-box;overflow:auto;background:#19201c;border:1px solid #33413a;border-radius:12px;padding:16px}[data-board-inspector]{height:100%;min-height:0;overflow:auto}.board-popout-inspector h2,.board-popout-inspector h3{margin:0 0 10px}.board-popout-inspector section{border-top:1px solid #33413a;margin-top:16px;padding-top:16px}.board-popout-inspector dl{margin:0}.board-popout-inspector dl>div{margin:0 0 13px}.board-popout-inspector dt{color:#aab5ae;font-size:12px;font-weight:700;text-transform:uppercase}.board-popout-inspector dd{margin:3px 0 0}.board-popout-actions{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}button{border:1px solid #52635a;border-radius:7px;background:#253229;color:#edf1ee;padding:7px 10px;cursor:pointer}button[aria-pressed=true]{border-color:#86d49c;background:#285336}input{box-sizing:border-box;width:100%;margin-top:5px;border:1px solid #52635a;border-radius:7px;background:#101314;color:#edf1ee;padding:8px}.board-popout-history{margin:0;padding-left:18px}.board-popout-history li{margin:0 0 8px}.board-popout-history small{display:block;color:#aab5ae}.board-popout-rail ul{padding:0;margin:10px 0 0;list-style:none}.board-popout-rail a{display:block;padding:9px;color:#d8f7df;text-decoration:none;border-radius:7px}.board-popout-rail a:hover,.board-popout-rail a:focus{background:#253229}@media(max-width:850px){main{padding:14px;flex:none;min-height:100%}.board-popout-grid{grid-template-columns:1fr;flex:none}.board-popout-frame{height:50vh;min-height:280px}.board-popout-rail,.board-popout-inspector,[data-board-inspector]{height:auto;max-height:none;overflow:visible}}</style>`;
}

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function itemPopoutClientScript(boardId, slug) {
  const config = safeJson({ boardId, slug, refreshMs: BOARD_POPOUT_REFRESH_MS });
  return `<script>const boardPopout=${config};const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const statusCopy=item=>item.status==='shipped'?'Verified':item.status==='claimed'&&item.evidence_status==='unresolved'?"Couldn't verify yet":item.status==='claimed'?'Needs verification':({active:'In progress',blocked:'Blocked',dropped:'Dropped',open:'Open'})[item.status]||'Open';const evidenceCopy=item=>{const e=item.evidence;if(!e)return'No evidence has been provided.';if(item.evidence_status==='unresolved'&&e.type==='commit')return 'Commit '+e.value+" was provided, but Orbit couldn't find it on the project's main branch.";if(e.type==='commit')return'Commit '+e.value+" is present on the project's main branch.";if(e.type==='prompt')return'Prompt '+e.value+' was provided as evidence.';if(e.type==='human')return'A person recorded direct review evidence.';return'Evidence was provided for this item.'};const historyLabel=e=>({'item-claimed':'Agent report received','item-status-changed':'Status changed','item-verified':'Verification recorded','item-discovered':'Item added to the board','item-orphaned':'Item removed from the document; history retained','item-restored':'Item restored to the document','item-migrated':'Item identity migrated','item-moved':'Item moved'})[e.action]||'Board updated';async function acceptedFetch(endpoint,options){const method=String(options?.method||'GET').toUpperCase();const minted=await fetch('/boards/acceptance',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,path:new URL(endpoint,location.origin).pathname})});const proof=await minted.json().catch(()=>({}));if(!minted.ok||!proof.acceptance)throw new Error(proof.error||'Board action could not be accepted. Reload this page and try again.');return fetch(endpoint,{...options,headers:{...(options?.headers||{}),'X-Orbit-Board-Acceptance':proof.acceptance}})}function render(item){const verification=item.verification?esc(item.verification.identity?.label||'Independent reviewer')+(item.verification.at?' · '+esc(item.verification.at):'')+(item.verification.assertion?'<p>'+esc(item.verification.assertion)+'</p>':''):item.status==='claimed'?'An agent reported this as finished. Nobody has confirmed it yet.':'Not verified.';const history=(item.history||[]).slice().reverse().map(e=>'<li><strong>'+esc(historyLabel(e))+'</strong><small>'+esc(e.identity?.label||'Orbit')+(e.at?' · '+esc(e.at):'')+'</small></li>').join('')||'<li>No history yet.</li>';document.querySelector('[data-board-inspector]').innerHTML='<section class="board-popout-inspector" aria-label="Board item inspector"><h2>'+esc(item.slug)+'</h2><dl><div><dt>Status</dt><dd>'+esc(statusCopy(item))+'</dd></div><div><dt>Evidence</dt><dd>'+esc(evidenceCopy(item))+'</dd></div><div><dt>Verification</dt><dd>'+verification+'</dd></div></dl><section><h3>Change status</h3><div class="board-popout-actions">'+[['open','Open'],['active','In progress'],['blocked','Blocked'],['dropped','Dropped']].map(([s,l])=>'<button type="button" data-board-status="'+s+'"'+(item.status===s?' aria-pressed="true"':'')+'>'+l+'</button>').join('')+(item.status!=='shipped'?'<button type="button" data-board-verify="true">Verify</button>':'')+'</div><label for="board-popout-reason">Reason for blocked or dropped</label><input id="board-popout-reason" value="'+esc(item.reason||'')+'" placeholder="Required when blocked or dropped"></section>'+((item.status==='blocked'||item.status==='dropped')?'<section><h3>Reason</h3><p>'+esc(item.reason||'No reason recorded.')+'</p></section>':'')+'<section><h3>History</h3><ol class="board-popout-history">'+history+'</ol></section></section>';const frame=document.querySelector('[data-board-card]');if(frame)frame.src='/boards/'+encodeURIComponent(boardPopout.boardId)+'/items/'+encodeURIComponent(boardPopout.slug)+'/render?revision='+encodeURIComponent(item.updated_at||item.status||'');}async function refresh(){const response=await fetch('/boards/'+encodeURIComponent(boardPopout.boardId),{cache:'no-store'});if(!response.ok)return;const board=await response.json();const item=board.ledger?.items?.[boardPopout.slug];if(!item||item.orphaned)return;render(item)}document.addEventListener('click',async event=>{const status=event.target.closest('[data-board-status]')?.dataset.boardStatus;const verify=event.target.closest('[data-board-verify]');if(!status&&!verify)return;const reason=document.querySelector('#board-popout-reason')?.value.trim()||null;if((status==='blocked'||status==='dropped')&&!reason){document.querySelector('#board-popout-reason')?.focus();return}const endpoint='/boards/'+encodeURIComponent(boardPopout.boardId)+'/items/'+encodeURIComponent(boardPopout.slug)+'/'+(verify?'verify':'status');const body=verify?{assertion:'Verified by a person using the Board item page.',evidence:{human:'Reviewed directly in the Board item page'}}:{status,reason};const response=await acceptedFetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(response.ok)refresh()});document.addEventListener('keydown',event=>{if(event.key==='Escape')window.close()});setInterval(()=>void refresh(),boardPopout.refreshMs);</script>`;
}

// The popout pages host the board document in a scriptless iframe, so the
// card controls printed into each card header need a parent to carry them.
// This binds the shared checklist module's frame handler; the action itself is
// the same acceptance-minted status/verify/move call every other surface uses.
function frameControlsScript(boardId) {
  const config = safeJson({ boardId });
  return `<link rel="stylesheet" href="/theme-tokens.css"><link rel="stylesheet" href="/boards-panel.css"><script src="/modules/boards-checklist.js"></script><script>(function(){const cfg=${config};const frame=document.querySelector('.board-popout-frame');if(!frame||!window.boardsChecklist)return;const checklist=window.boardsChecklist;if(!document.querySelector('[data-board-card]')){const ui=checklist.loadUi(cfg.boardId);const cards=checklist.bindCards(frame,ui,()=>checklist.saveUi(cfg.boardId,ui));document.addEventListener('click',event=>{const link=event.target.closest('[data-rail-slug]');if(!link)return;event.preventDefault();cards.reveal(link.dataset.railSlug)})}checklist.bindFrameControls(frame,async action=>{if(action.type==='open-window'){checklist.openItemWindow(cfg.boardId,action.slug);return}const board=await (await fetch('/boards/'+encodeURIComponent(cfg.boardId),{cache:'no-store'})).json();const result=await window.boardsChecklist.act(action,{boardId:cfg.boardId,board,host:document.body});if(result.ok)location.reload()})})();</script>`;
}

function boardPopoutHtml(board, rendered) {
  const boardId = board.meta.id;
  const title = board.meta.title || 'Board';
  const outline = buildBoardOutline(board.html, board.ledger);
  const items = Object.values(board.ledger?.items || {}).filter(item => !item.orphaned).sort((left, right) => Number(left.document_order || 0) - Number(right.document_order || 0));
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${popoutStyle()}</head><body><main><header class="board-popout-head"><h1>${escapeHtml(title)}</h1><p>Board</p></header><div class="board-popout-grid"><iframe class="board-popout-frame" title="${escapeHtml(title)}" sandbox="${BOARD_FRAME_SANDBOX}" csp="${escapeHtml(rendered.csp)}" referrerpolicy="no-referrer" src="/boards/${encodeURIComponent(boardId)}/render"></iframe><nav class="board-popout-rail" aria-label="Board items"><strong>Items</strong><ul>${items.map(item => `<li><a href="#orbit-board-item-${escapeHtml(item.slug)}" data-rail-slug="${escapeHtml(item.slug)}">${escapeHtml(outline.items[item.slug]?.number || '')} ${escapeHtml(outline.items[item.slug]?.display_title || item.slug)}${outline.items[item.slug]?.mine ? ' (You)' : ''} · ${escapeHtml(itemStatusCopy(item))}</a></li>`).join('') || '<li>No anchored items.</li>'}</ul></nav></div></main><script>document.addEventListener('keydown',event=>{if(event.key==='Escape')window.close()})</script>${frameControlsScript(boardId)}</body></html>`;
}

function itemPopoutHtml(board, rendered, slug) {
  const item = board.ledger?.items?.[slug];
  const title = `${slug}  ${board.meta.title || 'Board'}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${popoutStyle()}</head><body><main><header class="board-popout-head"><h1>${escapeHtml(slug)}</h1><p>${escapeHtml(board.meta.title || 'Board')}</p></header><div class="board-popout-grid"><iframe class="board-popout-frame" data-board-card title="${escapeHtml(slug)}" sandbox="${BOARD_FRAME_SANDBOX}" csp="${escapeHtml(rendered.csp)}" referrerpolicy="no-referrer" src="/boards/${encodeURIComponent(board.meta.id)}/items/${encodeURIComponent(slug)}/render"></iframe><div data-board-inspector>${itemInspectorMarkup(item)}</div></div></main>${itemPopoutClientScript(board.meta.id, slug)}${frameControlsScript(board.meta.id)}</body></html>`;
}

function headerValue(headers, name) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  return Array.isArray(value) ? String(value[0] || '').trim() : String(value || '').trim();
}

function cookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return null;
}

// Kept deliberately small and deterministic: this is a CLI fallback for the
// canonical sanitized HTML, not a second document renderer.
export function boardDocumentToMarkdown({ meta, ledger, html }) {
  const decode = (value) => String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const documentText = decode(String(html || ''))
    .replace(/<h1\b[^>]*>/gi, '\n# ')
    .replace(/<h2\b[^>]*>/gi, '\n## ')
    .replace(/<h3\b[^>]*>/gi, '\n### ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|header|footer|ul|ol|pre|blockquote|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const itemLines = Object.values(ledger?.items || {}).map((item) => (
    `- ${item.slug}: ${item.status}${item.evidence_status ? ` (${item.evidence_status})` : ''}`
  ));
  return [
    `# ${meta?.title || 'Board'}`,
    meta?.project ? `Project: ${meta.project}` : 'Scope: global',
    '',
    '## Document',
    documentText,
    '',
    '## Item ledger',
    itemLines.length ? itemLines.join('\n') : '- No board items',
  ].join('\n').trim();
}

export function classifyBoardActor({ headers = {}, env = {}, remoteAddress = null, humanAcceptance = null } = {}) {
  const classification = classifyApprovalSurface(headers);
  const headerSessionId = headerValue(headers, 'x-orbit-session-id');
  const cookieSessionId = cookieValue(headerValue(headers, 'cookie'), 'orbit_board_session');
  const environmentSessionId = String(env.ORBIT_SESSION_ID || '').trim();
  const queueRowId = headerValue(headers, 'x-orbit-queue-row-id') || String(env.ORBIT_QUEUE_ROW_ID || '').trim();
  const declaredRole = headerValue(headers, 'x-orbit-role').toLowerCase();
  const managed = headerValue(headers, 'x-orbit-managed').toLowerCase() === 'true'
    || String(env.ORBIT_MANAGED || '').toLowerCase() === 'true'
    || Boolean(queueRowId);
  const stableSessionId = headerSessionId || cookieSessionId || environmentSessionId || (queueRowId ? `queue:${queueRowId}` : '');
  const generatedSessionId = stableSessionId || `board-session:${randomUUID()}`;
  const actorLabel = headerValue(headers, 'x-orbit-actor');

  if (humanAcceptance?.valid && classification.basis !== 'declared-automation' && !managed) {
    return {
      role: 'human',
      identity: humanAcceptance.identity,
      classification_basis: humanAcceptance.basis,
      classification,
      human_acceptance: humanAcceptance.status,
    };
  }

  const role = !managed && declaredRole === 'author' && Boolean(stableSessionId) ? 'author' : 'worker';
  const fallbackLabel = role === 'author' ? 'Board author session' : 'Orbit worker session';
  return {
    role,
    identity: {
      kind: role,
      id: generatedSessionId,
      label: actorLabel || fallbackLabel,
    },
    classification_basis: classification.basis,
    classification,
    generated_session: stableSessionId ? null : generatedSessionId,
    human_acceptance: humanAcceptance?.status || 'missing',
    remote_address: remoteAddress || null,
  };
}

function boardActorMiddleware(humanAcceptance) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') humanAcceptance.primeSession(req, res);
    const acceptance = humanAcceptance.verify(req, headerValue(req.headers, BOARD_ACCEPTANCE_HEADER));
    req.boardActor = classifyBoardActor({
      headers: req.headers,
      remoteAddress: req.socket?.remoteAddress || req.connection?.remoteAddress || null,
      humanAcceptance: acceptance,
    });
    res.set('X-Orbit-Board-Actor', req.boardActor.role);
    res.set('X-Orbit-Board-Classification-Basis', req.boardActor.classification_basis);
    res.set('X-Orbit-Board-Acceptance', acceptance.status);
    next();
  };
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function boardErrorHandler(error, _req, res, next) {
  if (!(error instanceof BoardStoreError) && error?.name !== 'MulterError') return next(error);
  const status = error instanceof BoardStoreError ? error.status : 413;
  return res.status(status || 400).json({
    error: error.message,
    code: error.code || 'board_upload_error',
    details: error.details || null,
  });
}

export function registerBoardsRoutes(app, requireLocalhost, {
  boardsDir,
  config = null,
  loadConfig = null,
  getPromptRow = null,
  runGit = undefined,
  log = () => {},
  maxAssetBytes,
  maxBoardAssetBytes,
  humanAcceptance = new BoardHumanAcceptance(),
} = {}) {
  const currentConfig = () => {
    try { return loadConfig?.() || config || {}; } catch { return config || {}; }
  };
  const store = new BoardStore({
    boardsDir,
    resolveProject: project => currentConfig()?.projects?.[project] || null,
    resolvePrompt: (project, promptNumber) => getPromptRow?.(project, promptNumber) || null,
    ...(runGit ? { runGit } : {}),
    log,
    ...(Number.isFinite(maxAssetBytes) ? { maxAssetBytes } : {}),
    ...(Number.isFinite(maxBoardAssetBytes) ? { maxBoardAssetBytes } : {}),
  });
  // The board corpus is file-backed rather than queue.db-backed. Reindex once
  // when routes mount so legacy slug-only metadata receives project_id before
  // the first context injection or cross-node read.
  void store.reindex().catch(error => log(`[boards] project identity backfill deferred: ${error?.message || error}`));
  const protectedRoute = [requireLocalhost, boardActorMiddleware(humanAcceptance)];
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Number.isFinite(maxAssetBytes) ? maxAssetBytes : 5 * 1024 * 1024 },
  });
  async function popoutBoard(req, res, { slug = null } = {}) {
    let board;
    try {
      board = await store.get(req.params.id);
    } catch (error) {
      if (error instanceof BoardStoreError && error.status === 404) {
        res.status(404).type('text').send('Board not found');
        return null;
      }
      throw error;
    }
    const item = slug ? board.ledger?.items?.[slug] : null;
    if (slug && (!item || item.orphaned)) {
      res.status(404).type('text').send('Board item not found');
      return null;
    }
    const rendered = await store.render(req.params.id);
    // A single card is shown on its own, so it is always open.
    const card = slug ? extractRenderedBoardItem(rendered.html, slug)?.replace(/<details\b(?![^>]*\sopen\b)([^>]*\borbit-board-card\b)/, '<details open$1') : null;
    if (slug && !card) {
      res.status(404).type('text').send('Board item not found');
      return null;
    }
    return { board, rendered, card };
  }

  app.post('/boards/acceptance', requireLocalhost, (req, res) => {
    const minted = humanAcceptance.mint(req, req.body || {});
    if (!minted.ok) {
      return res.status(minted.status).json({ error: 'Human Board acceptance could not be issued.', code: minted.code });
    }
    res.set('Cache-Control', 'no-store');
    return res.json(minted);
  });

  app.get('/boards', ...protectedRoute, asyncRoute(async (req, res) => {
    const boards = await store.list({
      ...(Object.prototype.hasOwnProperty.call(req.query || {}, 'project') ? { project: req.query.project || null } : {}),
      ...(Object.prototype.hasOwnProperty.call(req.query || {}, 'scope') ? { scope: req.query.scope } : {}),
    });
    res.json(boards);
  }));

  app.get('/boards/archive', ...protectedRoute, asyncRoute(async (_req, res) => {
    res.json(await store.listArchived());
  }));

  app.post('/boards', ...protectedRoute, asyncRoute(async (req, res) => {
    const board = await store.create(req.body || {}, req.boardActor);
    res.status(201).json(board);
  }));

  app.post('/boards/reindex', ...protectedRoute, asyncRoute(async (req, res) => {
    if (req.boardActor.role === 'worker') {
      throw new BoardStoreError('Workers cannot reindex boards.', { code: 'board_worker_reindex_forbidden', status: 403 });
    }
    const boards = await store.reindex();
    res.json({ ok: true, boards });
  }));

  app.get('/boards/window', ...protectedRoute, asyncRoute(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', BOARD_POPOUT_PAGE_CSP);
    res.type('html').send(boardsWindowHtml(req.query?.open, Object.keys(currentConfig().projects || {})));
  }));

  app.get('/boards/:id', ...protectedRoute, asyncRoute(async (req, res) => {
    const board = await store.get(req.params.id);
    if (String(req.query?.text || '').toLowerCase() === 'true') {
      return res.json({
        meta: board.meta,
        ledger: board.ledger,
        markdown: boardDocumentToMarkdown(board),
      });
    }
    return res.json({ ...board, outline: buildBoardOutline(board.html, board.ledger) });
  }));

  app.get('/boards/:id/render', ...protectedRoute, asyncRoute(async (req, res) => {
    const rendered = await store.render(req.params.id);
    res.set('Content-Security-Policy', rendered.csp);
    res.set('X-Orbit-Board-Iframe-Sandbox', rendered.iframe_sandbox);
    res.type('html').send(rendered.html);
  }));

  app.get('/boards/:id/items/:slug/render', ...protectedRoute, asyncRoute(async (req, res) => {
    const popout = await popoutBoard(req, res, { slug: req.params.slug });
    if (!popout) return;
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', popout.rendered.csp);
    res.set('X-Orbit-Board-Iframe-Sandbox', popout.rendered.iframe_sandbox);
    // `bare=1` is the in-place detail view: the hosting surface already prints
    // the item's number, title and controls, so the card's own header is hidden.
    // The card's own stylesheet comes after this one, hence the !important.
    const bare = String(req.query?.bare || '') === '1';
    res.type('html').send(bare
      ? `<style>.orbit-board-card>.orbit-board-card-header{display:none!important}.orbit-board-card{border:0!important;box-shadow:none!important}</style>${popout.card}`
      : popout.card);
  }));

  app.get('/boards/:id/items/:slug', ...protectedRoute, asyncRoute(async (req, res) => {
    const popout = await popoutBoard(req, res, { slug: req.params.slug });
    if (!popout) return;
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', BOARD_POPOUT_PAGE_CSP);
    res.type('html').send(itemPopoutHtml(popout.board, popout.rendered, req.params.slug));
  }));

  app.get('/boards/:id/page', ...protectedRoute, asyncRoute(async (req, res) => {
    const popout = await popoutBoard(req, res);
    if (!popout) return;
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', BOARD_POPOUT_PAGE_CSP);
    res.type('html').send(boardPopoutHtml(popout.board, popout.rendered));
  }));

  app.get('/boards/:id/assets/:filename', ...protectedRoute, asyncRoute(async (req, res) => {
    const asset = await store.readAsset(req.params.id, req.params.filename);
    res.type(asset.mime).send(asset.buffer);
  }));

  app.put('/boards/:id/document', ...protectedRoute, asyncRoute(async (req, res) => {
    if (typeof req.body?.html !== 'string') throw new BoardStoreError('html is required', { code: 'board_html_required' });
    res.json(await store.replaceDocument(req.params.id, req.body.html, req.boardActor));
  }));

  app.patch('/boards/:id/meta', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.patchMeta(req.params.id, req.body || {}, req.boardActor));
  }));

  app.post('/boards/:id/activate', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.activate(req.params.id, req.boardActor));
  }));

  app.post('/boards/:id/restore', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.restore(req.params.id, req.boardActor));
  }));

  app.post('/boards/:id/items/:slug/claim', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.claim(req.params.id, req.params.slug, req.body || {}, req.boardActor));
  }));

  app.post('/boards/:id/items/:slug/status', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.setStatus(req.params.id, req.params.slug, req.body || {}, req.boardActor));
  }));

  app.post('/boards/:id/items/:slug/verify', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.verify(req.params.id, req.params.slug, req.body || {}, req.boardActor));
  }));

  // Display order only (see BoardStore.moveItem). Human-classified requests
  // only; it can neither verify nor change an item's status.
  app.post('/boards/:id/items/:slug/move', ...protectedRoute, asyncRoute(async (req, res) => {
    const { item, outline } = await store.moveItem(req.params.id, req.params.slug, req.body || {}, req.boardActor);
    res.json({ item, outline });
  }));

  app.post('/boards/:id/items/:slug/migrate', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.migrate(req.params.id, req.params.slug, req.body || {}, req.boardActor));
  }));

  app.post('/boards/:id/assets', ...protectedRoute, upload.single('file'), asyncRoute(async (req, res) => {
    const asset = await store.attachAsset(req.params.id, {
      buffer: req.file?.buffer,
      label: req.body?.label || req.file?.originalname || null,
    }, req.boardActor);
    res.status(201).json(asset);
  }));

  app.delete('/boards/:id', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.softDelete(req.params.id, req.boardActor));
  }));

  // Permanent delete of an archived board. Separate from DELETE /boards/:id
  // ("Move to Archive") so neither contract can change meaning silently: this
  // one destroys the board, its ledger, its document, and its assets.
  app.delete('/boards/:id/purge', ...protectedRoute, asyncRoute(async (req, res) => {
    res.json(await store.purge(req.params.id, req.boardActor));
  }));

  app.use(boardErrorHandler);
  return store;
}

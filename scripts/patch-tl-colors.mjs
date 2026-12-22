// Temporary patch script: add project color support to History tab (tlEventHtml)
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(__dirname, '../src/dashboard.html');
let c = fs.readFileSync(file, 'utf8');
const lines = c.split('\n');

const start = lines.findIndex(l => l.includes('function tlEventHtml(evt)'));
if (start === -1) { console.error('tlEventHtml not found'); process.exit(1); }

let end = start, depth = 0;
for (let i = start; i < lines.length; i++) {
  for (const ch of lines[i]) {
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  if (depth === 0 && i > start) { end = i; break; }
}
console.log(`Found tlEventHtml at lines ${start+1}–${end+1}`);

const crlf = c.includes('\r\n');

const newFn = `function tlProjectColorForText(slug) {
  const proj = (state.statuses || []).find(function(p) { return p.slug === slug; });
  if (!proj || !proj.color) return null;
  const hex = proj.color;
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  // Darken colors too light for the off-white History tab background (~#F5F0E8)
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  if (lum > 0.58) {
    const f = 0.68;
    return '#' + Math.round(r * f).toString(16).padStart(2, '0') +
                 Math.round(g * f).toString(16).padStart(2, '0') +
                 Math.round(b * f).toString(16).padStart(2, '0');
  }
  return hex;
}

function tlEventHtml(evt) {
  const time = tlFormatTime(evt.ts);
  const dot = tlDotClass(evt);
  const badge = tlStatusBadge(evt);
  const safeId = esc(evt.id || '');

  const projColor = tlProjectColorForText(evt.project);
  const colorStyle = projColor ? 'color:' + projColor + ';' : 'color:rgba(85,67,54,0.45);';
  const projExists = !!(state.statuses || []).find(function(p) { return p.slug === evt.project; });
  const deletedAttr = projExists ? '' : ' title="Project no longer exists"';
  const projTagHtml = '<span class="tl-proj-tag" style="' + colorStyle + '"' + deletedAttr + '>' + esc(evt.projectName || evt.project || '') + '</span>';

  let title = '', titleHtml = '', meta = '', expandContent = '';

  if (evt.type === 'prompt') {
    const num = evt.promptNumber ? '#' + evt.promptNumber : '';
    title = [num, evt.description || 'Prompt'].filter(Boolean).join('\\u2002\\u2002');
    const numHtml = num ? '<span style="' + colorStyle + 'font-weight:600">' + esc(num) + '</span>\\u2002\\u2002' : '';
    titleHtml = numHtml + esc(evt.description || 'Prompt');
    const modelBadge = evt.model ? '<span class="tl-badge tl-badge-model">' + esc(tlShortModel(evt.model)) + '</span>' : '';
    meta = badge + modelBadge + projTagHtml;
    if (evt.notes) expandContent = '<div class="tl-event-notes" id="tl-notes-' + safeId + '">' + esc(evt.notes) + '</div>';
  } else if (evt.type === 'deploy') {
    const src = evt.source ? evt.source.charAt(0).toUpperCase() + evt.source.slice(1) : '';
    const urlShort = evt.url ? evt.url.replace(/^https?:\\/\\//, '') : '';
    title = [src, urlShort || evt.projectName || 'Deploy'].filter(Boolean).join(' \\u2014 ');
    titleHtml = esc(title);
    meta = badge + projTagHtml;
    const urlLink = evt.url ? '<a href="' + esc(evt.url) + '" style="color:#3b82f6;text-decoration:none" target="_blank">' + esc(evt.url) + '</a>' : '';
    const cmsg = evt.commitMessage ? '<em>' + esc(evt.commitMessage) + '</em>' : '';
    const details = [urlLink, cmsg].filter(Boolean).join('<br>');
    if (details) expandContent = '<div class="tl-event-notes" id="tl-notes-' + safeId + '">' + details + '</div>';
  } else if (evt.type === 'coordinator') {
    title = evt.title || 'Coordinator';
    titleHtml = esc(title);
    meta = badge + projTagHtml;
    const subPart = evt.subtaskCount ? evt.subtaskCount + ' subtasks' : '';
    const branchPart = evt.integrationBranch ? 'branch: ' + esc(evt.integrationBranch) : '';
    const details = [subPart, branchPart].filter(Boolean).join(' \\u00B7 ');
    if (details) expandContent = '<div class="tl-event-notes" id="tl-notes-' + safeId + '">' + details + '</div>';
  } else if (evt.type === 'qa') {
    const num = evt.promptNumber ? ' #' + evt.promptNumber : '';
    title = 'QA Run' + num;
    titleHtml = esc(title);
    meta = badge + projTagHtml;
  }

  const clickAttr = expandContent ? 'onclick="tlToggleExpand(\\'' + safeId + '\\')"' : '';
  return '<div class="tl-event" id="tl-evt-' + safeId + '" ' + clickAttr + '>' +
    '<div class="tl-event-dot ' + dot + '"></div>' +
    '<div class="tl-event-time">' + esc(time) + '</div>' +
    '<div class="tl-event-body">' +
      '<div class="tl-event-title" title="' + esc(title) + '">' + titleHtml + '</div>' +
      '<div class="tl-event-meta">' + meta + '</div>' +
      expandContent +
    '</div></div>';
}`;

lines.splice(start, end - start + 1, ...newFn.split('\n'));
const out = lines.join(crlf ? '\r\n' : '\n');
fs.writeFileSync(file, out);
console.log('Patch applied. Total lines:', lines.length);

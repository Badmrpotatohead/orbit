const COMPLETION_LOG_VIEW_LIMIT_BYTES = 50 * 1024;
const COMPLETION_LOG_VIEW_SLICE_BYTES = 25 * 1024;

function _isUtf8ContinuationByte(byte) {
  return byte >= 0x80 && byte <= 0xbf;
}

function _clampUtf8SliceEnd(buffer, offset) {
  let end = Math.max(0, Math.min(buffer.length, offset));
  while (end > 0 && end < buffer.length && _isUtf8ContinuationByte(buffer[end])) {
    end--;
  }
  return end;
}

function _clampUtf8SliceStart(buffer, offset) {
  let start = Math.max(0, Math.min(buffer.length, offset));
  while (start < buffer.length && _isUtf8ContinuationByte(buffer[start])) {
    start++;
  }
  return start;
}

function _bytesLabel(byteCount) {
  if (!Number.isFinite(byteCount)) return 'unknown size';
  if (byteCount < 1024) return `${byteCount}B`;
  if (byteCount < 1024 * 1024) return `${Math.round(byteCount / 1024)}KB`;
  return `${(byteCount / (1024 * 1024)).toFixed(1)}MB`;
}

function _prettyKbLabel(byteCount) {
  const kb = byteCount / 1024;
  if (!Number.isFinite(kb)) return 'unknown KB';
  return `${Number.isInteger(kb) ? kb : kb.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} KB`;
}

function _kbLabel(byteCount) {
  const kb = byteCount / 1024;
  if (!Number.isFinite(kb)) return 'unknown';
  return Number.isInteger(kb) ? `${kb}` : kb.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

function _escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const _ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]|\x1B\][^\x07]*\x07|\x1B[PX^_].*?\x1B\\|\x9B[0-9;]*[A-Za-z]|\x1B[A-Za-z]/g;

function _stripAnsi(text) {
  return text.replace(_ANSI_RE, '').replace(/\n{3,}/g, '\n\n');
}

export function formatCompletionAgentLogPreview(buffer) {
  const byteLength = buffer.byteLength ?? buffer.length ?? 0;
  if (byteLength <= COMPLETION_LOG_VIEW_LIMIT_BYTES) {
    return {
      content: _stripAnsi(buffer.toString('utf8')),
      truncated: false,
      byteLength,
      omittedBytes: 0,
    };
  }

  const headEnd = _clampUtf8SliceEnd(buffer, COMPLETION_LOG_VIEW_SLICE_BYTES);
  const tailStart = _clampUtf8SliceStart(buffer, Math.max(0, byteLength - COMPLETION_LOG_VIEW_SLICE_BYTES));
  const head = _stripAnsi(buffer.toString('utf8', 0, headEnd));
  const tail = _stripAnsi(buffer.toString('utf8', tailStart, byteLength));
  const omittedBytes = Math.max(0, tailStart - headEnd);

  return {
    content: [
      `[Orbit] Log truncated. Showing first ${_prettyKbLabel(COMPLETION_LOG_VIEW_SLICE_BYTES)} and last ${_prettyKbLabel(COMPLETION_LOG_VIEW_SLICE_BYTES)}. [Total ${_kbLabel(omittedBytes)} KB omitted from middle]. [Download full log]`,
      '',
      '--- BEGIN LOG (first slice) ---',
      head,
      '--- END LOG (last slice) ---',
      tail,
    ].join('\n'),
    truncated: true,
    byteLength,
    omittedBytes,
    headBytes: headEnd,
    tailBytes: byteLength - tailStart,
  };
}

export function buildCompletionAgentLogDownloadHref({ slug, promptToken, queueRowId, raw = false }) {
  const encodedSlug = encodeURIComponent(String(slug || ''));
  const encodedPrompt = encodeURIComponent(String(promptToken || ''));
  const params = new URLSearchParams({ download: '1' });
  if (queueRowId) params.set('queueRowId', String(queueRowId));
  return `/api/completions/${encodedSlug}/${encodedPrompt}/${raw ? 'raw-log' : 'log'}?${params.toString()}`;
}

export function buildCompletionAgentLogModalHtml({ preview, downloadHref, rawToggleOnclick = '' }) {
  const truncatedNotice = preview?.truncated
    ? `<div class="rounded-xl border border-amber-400/20 bg-amber-400/8 px-3 py-2 text-[11px] text-amber-700/80">
        Log truncated. Showing first 25 KB and last 25 KB. [Total ${_kbLabel(preview.omittedBytes || 0)} KB omitted from middle].
        <a href="${_escHtml(downloadHref)}" download class="ml-2 inline-flex items-center gap-1 rounded-full border border-amber-500/20 bg-amber-500/10 px-2.5 py-1 font-semibold text-amber-800 hover:bg-amber-500/15">Download full log</a>
      </div>`
    : '';

  return `
    <div class="space-y-3">
      ${rawToggleOnclick ? `<div class="flex justify-end"><button type="button" onclick="${_escHtml(rawToggleOnclick)}" class="rounded-full border border-outline-variant/30 px-3 py-1.5 text-[11px] font-semibold text-on-surface-variant hover:bg-surface-container">Raw</button></div>` : ''}
      ${truncatedNotice}
      <div class="rounded-2xl border border-outline-variant/20 bg-surface-container/70 overflow-auto" style="max-height:60vh">
        <pre class="p-4 text-[12px] leading-5 whitespace-pre-wrap font-mono text-on-surface/85 select-text">${preview?.content ? _escHtml(preview.content) : ''}</pre>
      </div>
    </div>`;
}

if (typeof window !== 'undefined') {
  window.formatCompletionAgentLogPreview = formatCompletionAgentLogPreview;
  window.buildCompletionAgentLogDownloadHref = buildCompletionAgentLogDownloadHref;
  window.buildCompletionAgentLogModalHtml = buildCompletionAgentLogModalHtml;
}

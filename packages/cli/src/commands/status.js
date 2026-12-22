import { apiRequest } from '../api.js';
import { printRows } from '../output/table.js';

export async function cmdStatus(opts) {
  const path = opts.project ? `/status/${encodeURIComponent(opts.project)}` : '/status';
  const data = await apiRequest(path, { server: opts.server });
  const rows = (Array.isArray(data) ? data : [data]).map(s => [
    s.slug || s.project || '',
    s.code_status || s.status || '',
    s.last_completed?.number ? `#${s.last_completed.number}` : (s.last_completed || ''),
    s.progress == null ? '' : `${s.progress}%`,
  ]);
  printRows(['project', 'state', 'last', 'progress'], rows, opts);
}

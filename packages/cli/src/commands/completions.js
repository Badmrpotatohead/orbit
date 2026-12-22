import { apiRequest } from '../api.js';
import { printRows } from '../output/table.js';

async function projects(opts) {
  if (opts.project) return [opts.project];
  const statuses = await apiRequest('/status', { server: opts.server });
  return statuses.map(s => s.slug).filter(Boolean);
}

export async function cmdCompletions(opts) {
  const count = Number.parseInt(opts.last || '10', 10) || 10;
  const rows = [];
  for (const project of await projects(opts)) {
    const data = await apiRequest(`/completions/${encodeURIComponent(project)}?count=${count}`, { server: opts.server });
    for (const entry of data.entries || []) {
      rows.push([entry.number || '', project, entry.status || '', entry.description || '', entry.date || '']);
    }
  }
  rows.sort((a, b) => String(b[4]).localeCompare(String(a[4])));
  printRows(['#', 'project', 'status', 'description', 'date'], rows.slice(0, count), opts);
}

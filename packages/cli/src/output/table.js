import Table from 'cli-table3';

export function printRows(head, rows, opts = {}) {
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (opts.quiet) {
    for (const row of rows) console.log(row.join('\t'));
    return;
  }
  const narrow = (process.stdout.columns || 80) < 60;
  if (narrow) {
    for (const row of rows) console.log(row.join(' | '));
    return;
  }
  const table = new Table({ head });
  for (const row of rows) table.push(row);
  console.log(table.toString());
}

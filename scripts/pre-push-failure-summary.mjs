import { pathToFileURL } from 'node:url';

const PROJECT_SLUG = 'orbit';

export function formatPrePushFailureSummary(failed, ledgerPromptNumber = '', ledgerCommitSha = '') {
  const gates = String(failed || '')
    .replace(/\\n/g, '\n')
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*-\s*/, '').trim())
    .filter(Boolean);
  if (gates.length === 0) return '';

  const lines = ['[pre-push] Push blocked. Failing required checks:'];
  for (const gate of gates) {
    lines.push(`  - ${gate}`);
    if (gate === 'Prompt-number ledger gate') {
      if (/^[0-9]+[a-z]?$/.test(ledgerPromptNumber) && /^[0-9a-f]{40,64}$/i.test(ledgerCommitSha)) {
        lines.push(`    Fix: npm run git:claim -- --project ${PROJECT_SLUG} --number ${ledgerPromptNumber} --bind-commit ${ledgerCommitSha}`);
      } else {
        lines.push('    Fix: bind the claimed prompt number to its pushed commit with npm run git:claim -- --project orbit --number N --bind-commit <sha>.');
      }
    } else if (gate === 'Route-auth inventory snapshot') {
      lines.push('    Regenerate and review the inventory: ROUTE_AUTH_INVENTORY_REGEN=1 node scripts/run-electron-node-test.mjs tests/route-auth-inventory-6065.test.mjs');
      lines.push('    Inspect git diff tests/fixtures/route-auth-inventory.json; unexpected route guards are a real finding.');
    } else if (gate === 'Performance hot-path gate') {
      lines.push('    Run node scripts/performance-hotpath-gate.mjs --all --explain and inspect the reported call and file.');
      lines.push('    Prefer moving work off the hot path; add an allowlist entry only when the cost is unavoidable, with a reason.');
    }
  }
  lines.push('Genuine emergency bypass (skips ALL gates, not just the failing gate): git push --no-verify');
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [failed = '', ledgerPromptNumber = '', ledgerCommitSha = ''] = process.argv.slice(2);
  process.stderr.write(formatPrePushFailureSummary(failed, ledgerPromptNumber, ledgerCommitSha));
}

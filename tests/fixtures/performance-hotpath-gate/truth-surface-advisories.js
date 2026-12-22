import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const app = { get() {} };

app.get('/truth-surface-direct-git', () => {
  execSync('git status');
});

setInterval(() => {
  readFileSync('COMPLETION_LOG.md', 'utf8');
}, 30_000);

app.get('/truth-surface-worker-git', () => {
  runGitInWorker(process.cwd(), ['status']);
});

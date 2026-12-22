import { spawn } from './managed-child-process.js';

const PROVIDER_IDS = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  deepseek: 'deepseek',
  xai: 'xai',
  minimax: 'minimax',
  zhipu: 'zhipu',
  custom: 'custom',
});

export function formatOpenCodeModel(provider, model) {
  const rawModel = String(model || '').trim();
  if (!rawModel) throw new Error('OpenCode requires a model.');
  if (rawModel.includes('/')) return rawModel;
  const providerId = PROVIDER_IDS[String(provider || '').trim().toLowerCase()];
  if (!providerId) throw new Error(`OpenCode does not support provider ${provider || 'unknown'}.`);
  return `${providerId}/${rawModel}`;
}

export function buildOpenCodeRunArgs({ provider, model, prompt } = {}) {
  if (prompt === null || prompt === undefined) throw new Error('OpenCode requires a prompt.');
  return ['run', '--model', formatOpenCodeModel(provider, model), String(prompt)];
}

export function spawnOpenCodeProcess({
  executable,
  provider,
  model,
  prompt,
  cwd,
  env = process.env,
  spawnImpl = spawn,
  prefixArgs = [],
} = {}) {
  if (!executable) throw new Error('OpenCode executable is required.');
  if (!cwd) throw new Error('OpenCode cwd is required.');
  const args = [...prefixArgs, ...buildOpenCodeRunArgs({ provider, model, prompt })];
  const child = spawnImpl(executable, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child._usesPipes = true;
  child._openCodeArgs = args;
  child._openCodeModel = formatOpenCodeModel(provider, model);
  return child;
}

export function collectOpenCodeSettlement(child, { maxOutputBytes = 256 * 1024 } = {}) {
  if (!child) throw new Error('OpenCode child is required.');
  let stdout = '';
  let stderr = '';
  let cancelled = false;
  const append = (current, chunk) => (current + String(chunk || '')).slice(-maxOutputBytes);
  child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk); });
  child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk); });
  const completion = new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, cancelled, ...result });
    };
    child.once('error', (error) => done({ status: 'crashed', code: null, signal: null, error: error.message }));
    child.once('exit', (code, signal) => {
      const status = cancelled ? 'cancelled' : code === 0 ? 'completed' : 'failed';
      done({ status, code, signal, error: code === 0 || cancelled ? null : `OpenCode exited with ${code ?? signal ?? 'unknown'}.` });
    });
  });
  return {
    completion,
    cancel(signal = 'SIGTERM') {
      cancelled = true;
      try { return child.kill(signal); } catch { return false; }
    },
  };
}

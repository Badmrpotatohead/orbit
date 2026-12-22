import { loadConfig } from './config.js';
import {
  generateMcpSetupDoc as _generateMcpSetupDoc,
  openOrbitFile as _openOrbitFile,
} from './apollo/bindings/operate.js';

function normalizeEnvelope(result) {
  if (result?.status === 'ok') {
    const data = result.data && typeof result.data === 'object'
      ? { ...result.data, filePath: result.data.filePath || result.data.path }
      : result.data;
    return { status: 'ok', data };
  }
  const error = result?.reason || result?.summary || result?.error || 'Unknown error';
  return { status: 'error', error };
}

export async function generateMcpSetupDoc(params = {}) {
  return normalizeEnvelope(await _generateMcpSetupDoc(loadConfig(), params));
}

export async function openOrbitFile(params = {}) {
  const result = normalizeEnvelope(await _openOrbitFile(loadConfig(), params));
  if (result.status === 'error' && !result.error.includes('Unknown file')) {
    return { status: 'error', error: `Unknown file: ${params.filename || ''}`.trim() };
  }
  return result;
}

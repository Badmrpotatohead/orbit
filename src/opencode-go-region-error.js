// #7626a — OpenCode Go's DeepSeek-family models refuse with a 403 RegionError
// ("only available hosted in China and requires explicit opt-in") until the
// workspace opts in (measured 2026-09-18, direct API probe). Left unmapped, a
// launch that hits this reads to the operator as a generic
// "opencode exited with code 1" — no actionable next step. This module is the
// one place that recognizes the signature and names the setting.
const REGION_ERROR_RE = /RegionError|only available hosted in china/i;

export function detectOpenCodeGoRegionError(stdout = '', stderr = '') {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  return REGION_ERROR_RE.test(combined) ? REGION_ERROR_RE : null;
}

export const OPENCODE_GO_REGION_ERROR_MESSAGE =
  'OpenCode Go refused this model for your workspace region (RegionError). '
  + 'This model is hosted in China and requires the region opt-in before OpenCode Go will use it — '
  + 'enable it for your workspace at https://opencode.ai/auth, then retry.';

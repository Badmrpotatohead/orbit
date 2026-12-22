import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const dashboardPath = path.join(root, 'src', 'dashboard.html');
const pipelinePath = path.join(root, 'src', 'modules', 'pipeline.js');
const dashboard = fs.readFileSync(dashboardPath, 'utf8');
const pipeline = fs.readFileSync(pipelinePath, 'utf8');

function extractFunction(source, name, occurrence = 'first') {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`, 'mg');
  let match = re.exec(source);
  if (occurrence === 'last') {
    let next;
    while ((next = re.exec(source))) match = next;
  }
  if (!match) throw new Error(`Missing function ${name}`);
  let depth = 0;
  for (let i = match.index + match[0].length - 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  throw new Error(`Unterminated function ${name}`);
}

function assertNoBannerRefresh(body, name) {
  const forbidden = [
    'fetchWatchdogs(',
    'fetchCoordinators(',
    '_refreshWatchdogCoordinatorBanners(',
    '_startWatchdogCoordinatorBannerPolling(',
  ];
  for (const token of forbidden) {
    if (body.includes(token)) {
      throw new Error(`${name} must not invoke ${token}`);
    }
  }
}

assertNoBannerRefresh(extractFunction(dashboard, 'refreshPipeline'), 'refreshPipeline');
assertNoBannerRefresh(extractFunction(pipeline, 'rpPipelineRefresh'), 'rpPipelineRefresh');

const fetchAllBody = extractFunction(dashboard, 'fetchAll');
if (fetchAllBody.includes('refreshAllDeploymentHealth(')) {
  throw new Error('fetchAll must not schedule deployment health as a side effect of routine status refresh');
}

const refreshBody = extractFunction(dashboard, 'refresh', 'last');
if (!refreshBody.includes('options?.routine === true')) {
  throw new Error('refresh must distinguish routine status polling from manual refresh');
}
if (!refreshBody.includes('if (!routine) refreshAllDeploymentHealth().catch(() => {});')) {
  throw new Error('manual refresh must still refresh deployment health immediately');
}

const bannerStart = extractFunction(dashboard, '_startWatchdogCoordinatorBannerPolling');
if (!bannerStart.includes('_refreshWatchdogCoordinatorBanners();')) {
  throw new Error('Banner polling must refresh immediately on first load');
}
if (!bannerStart.includes('POLL_OFFSET_BANNERS')) {
  throw new Error('Banner polling must preserve the #1859 deterministic offset');
}
if (!bannerStart.includes('WATCHDOG_COORD_BANNER_POLL_MS')) {
  throw new Error('Banner polling must use the named owned cadence');
}

const initBody = extractFunction(dashboard, 'init');
if (!initBody.includes('_startWatchdogCoordinatorBannerPolling();')) {
  throw new Error('init must start the owned watchdog/coordinator banner poller');
}
if (!initBody.includes('_startDeploymentHealthPolling();')) {
  throw new Error('init must start the owned deployment health poller');
}
if (!initBody.includes('refresh({ routine: true })')) {
  throw new Error('routine main status polling must not use manual refresh behavior');
}

console.log('Phase 3a-3 dashboard decoupling checks passed.');

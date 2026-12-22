// #8526 — GET /api/first-run-setup/status: the dashboard's door onto the same
// read-only setup check as `orbit doctor` and orbit_setup_status (#8509).
//
// Read-only and localhost-only. It reads the Orbit config file as it is on
// disk (never loadConfig(), which may migrate and save), asks the existing
// collectSetupStatus() questions, and returns only display fields. It never
// writes config, mints a token or signs in. The flow's own "skipped/finished"
// flag is saved by the dashboard through the existing PATCH /api/settings.
import { getConfigPath as defaultGetConfigPath } from '../config.js';
import { FIRST_RUN_SETUP_AGENTS, firstRunSetupDecision, firstRunSetupStatusPayload, readFirstRunProjectList } from '../first-run-setup.js';
import { resolveProjectOrbitMcpEndpoint } from '../orbit-session-bootstrap.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { collectSetupStatus, readRawOrbitConfig } from '../setup-status.js';

export function mountFirstRunSetupRoutes({
  app,
  requireLocalhost,
  config = null,
  getConfigPath = defaultGetConfigPath,
  readConfig = readRawOrbitConfig,
  collect = collectSetupStatus,
  port = () => config?._port || resolveOrbitPort({ configuredPort: config?.port }),
  log = () => {},
} = {}) {
  if (!app) throw new Error('mountFirstRunSetupRoutes: app is required');
  if (typeof requireLocalhost !== 'function') {
    throw new Error('mountFirstRunSetupRoutes requires the requireLocalhost middleware');
  }

  app.get('/api/first-run-setup/status', requireLocalhost, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (req?.query?.proofSince !== undefined) {
        const since = req.query.proofSince;
        if (typeof since !== 'string' || !Number.isFinite(Date.parse(since)) || new Date(since).toISOString() !== since) {
          return res.status(400).json({ error: 'Invalid setup start.' });
        }
        const agent = req.query.proofAgent;
        if (!FIRST_RUN_SETUP_AGENTS.some(({ key }) => key === agent)) {
          return res.status(400).json({ error: 'Invalid setup agent.' });
        }
        return res.json({ call: readFirstRunProjectList(agent, Date.parse(since)) });
      }
      const configPath = typeof getConfigPath === 'function' ? getConfigPath() : getConfigPath;
      let diskConfig = null;
      try { diskConfig = readConfig(configPath); } catch { diskConfig = null; }
      const effective = diskConfig || config || null;
      // ?decisionOnly=1 — the cheap question every dashboard load asks
      // ("should the panel open?"), without running the full check.
      if (req?.query?.decisionOnly === '1') {
        return res.json({ decision: firstRunSetupDecision(effective) });
      }
      const serverPort = typeof port === 'function' ? port() : port;
      const expectedEndpoint = effective
        ? resolveProjectOrbitMcpEndpoint({ ...effective, _port: serverPort })
        : null;
      const status = await collect({
        loadConfig: () => effective,
        configPath,
        port: serverPort,
        expectedEndpoint,
        probeMemtrace: effective?.memtrace?.enabled === true,
      });
      res.json(firstRunSetupStatusPayload(status, effective));
    } catch (error) {
      log(`[first-run-setup] status failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The setup check could not be run.' });
    }
  });
}

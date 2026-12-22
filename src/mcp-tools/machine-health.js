import { getMachineHealth } from '../machine-health.js';

export const MACHINE_HEALTH_TOOL_NAMES = Object.freeze(['orbit_machine_health']);
const num = value => Number.isFinite(value) ? value.toFixed(1) : 'n/a';
const pct = value => `${num(value)}%`;
const bytes = value => Number.isFinite(value) ? `${(value / 1073741824).toFixed(1)} GiB` : 'n/a';
const rate = value => Number.isFinite(value) ? `${(value / 1048576).toFixed(1)} MiB/s` : 'n/a';
const list = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
const text = value => typeof value === 'string' ? value.replace(/[\r\n\x00-\x1f]/g, ' ') : '';

const SAMPLER_STATUS_TEXT = Object.freeze({
  disabled: 'Orbit’s machine health sampler is off (Settings → Developer → System monitoring → Machine health).',
  unsupported: 'Orbit’s machine health sampler has no build for this platform.',
  installing: 'Orbit is installing PerfWidget’s sampler; the first sample follows shortly.',
  starting: 'Orbit’s PerfWidget sampler is starting; the first sample follows within a few seconds.',
  running: 'Orbit’s PerfWidget sampler is running but has not written a fresh feed yet.',
  'idle-widget-open': 'The PerfWidget desktop widget owns the feed, but it is not fresh.',
  unavailable: 'Orbit’s machine health sampler is unavailable.',
  failed: 'Orbit’s machine health sampler failed.',
});

// Without a live feed, name the managed sampler's state rather than asking the
// operator to start a separate app.
function samplerMessage(sampler) {
  const base = SAMPLER_STATUS_TEXT[sampler?.status];
  if (!base) return null;
  const reason = text(sampler.reason);
  const retry = ['unavailable', 'failed'].includes(sampler.status) ? ' Use Retry in Settings → Developer → Machine health once it is fixed.' : '';
  return `Machine health feed is not live. ${base}${reason ? ` Reason: ${reason}` : ''}${retry} (sampler ${text(sampler.version) || 'unknown'}, status ${sampler.status})`;
}

export function formatMachineHealth(result, { platform = process.platform } = {}) {
  if (!['live', 'stale'].includes(result?.status) || !result.snapshot) {
    const start = platform === 'darwin' ? 'Open PerfWidget.app' : platform === 'linux' ? 'Run the PerfWidget binary' : 'Start PerfWidget.exe';
    const message = samplerMessage(result?.sampler) || (result?.status === 'unsupported'
      ? 'Machine health not available on this platform or feed version; PerfWidget supports Windows, macOS and Linux with a v1 feed.'
      : `PerfWidget is not running. ${start} to see what is using your machine’s resources.`);
    return [message, result?.history].filter(Boolean).join('\n');
  }
  const { verdict = {}, cpu = {}, memory: m = {}, gpu: g = {} } = result.snapshot;
  const mac = result.snapshot.platform === 'macos';
  const pressure = m.pressure === 2 ? 'critical' : m.pressure === 1 ? 'high' : m.pressure === 0 ? 'normal' : null;
  const thermal = ['normal', 'elevated', 'throttling', 'critical'][cpu.thermalLevel];
  const lines = [
    `${result.status === 'stale' ? `STALE (${num(result.ageSec)}s old): ` : ''}${text(verdict.title)} [severity ${verdict.severity ?? 0}; bottleneck: ${text(verdict.bottleneck)}]${verdict.detail ? ` — ${text(verdict.detail)}` : ''}`,
    ...list(result.snapshot.issues).map(issue => `Issue [${issue.severity}; ${text(issue.resource)}]: ${text(issue.title)}${issue.detail ? ` — ${text(issue.detail)}` : ''}`),
    `CPU: ${pct(cpu.pct)}${cpu.mhz > 0 && cpu.baseMhz > 0 ? `, clock ${num(cpu.mhz)}/${num(cpu.baseMhz)} MHz base` : ''}, temp ${num(cpu.tempC)} C, performance limit ${pct(cpu.perfLimitPct)}${thermal ? `, thermal ${thermal}` : ''}${Number.isFinite(cpu.stallPct) ? `, stall ${pct(cpu.stallPct)}` : ''}`,
    `RAM: ${bytes(m.usedBytes)}/${bytes(m.totalBytes)} (${pct(m.pct)})${pressure ? `; pressure ${pressure}` : ''}${m.commitLimitBytes > 0 ? `; commit ${bytes(m.commitBytes)}/${bytes(m.commitLimitBytes)}` : ''}${Number.isFinite(m.compressedBytes) ? `; compressed ${bytes(m.compressedBytes)}` : ''}${Number.isFinite(m.memStallPct) ? `; memory stall ${pct(m.memStallPct)}` : ''}${Number.isFinite(m.ioStallPct) ? `; IO stall ${pct(m.ioStallPct)}` : ''}`,
    `Swap: ${bytes(m.pagefileUsedBytes)}/${bytes(m.pagefileTotalBytes)}; paging in ${rate(m.pagingInBps)}, out ${rate(m.pagingOutBps)}`,
    `GPU ${text(g?.name)}: ${pct(g?.pct)}, VRAM ${bytes(g?.vramUsedBytes)}/${bytes(g?.vramTotalBytes)}, temp ${num(g?.tempC)} C, power ${num(g?.powerW)}/${num(g?.powerLimitW)} W, throttle ${text(g?.throttle) || (g?.throttle ? JSON.stringify(g.throttle) : 'none')}`,
  ];
  const disk = list(result.snapshot.disks).sort((a, b) => (b.busyPct || 0) - (a.busyPct || 0))[0];
  if (disk) lines.push(`Busiest disk ${text(disk.name)}: ${pct(disk.busyPct)}, ${rate(disk.bps)}`);
  for (const drive of list(result.snapshot.drives)) {
    if (drive.totalBytes > 0 && drive.freeBytes / drive.totalBytes < 0.1) lines.push(`Low space ${text(drive.name)}: ${bytes(drive.freeBytes)} free / ${bytes(drive.totalBytes)}`);
  }
  const resource = String(verdict.bottleneck || '').toLowerCase();
  const key = /cpu|core/.test(resource) ? 'cpuPct' : !mac && /vram/.test(resource) ? 'vramBytes' : !mac && /gpu/.test(resource) ? 'gpuPct' : /disk|io/.test(resource) ? 'ioBps' : m.commitLimitBytes > 0 && /commit|swap/.test(resource) ? 'commitBytes' : 'ramBytes';
  lines.push('Top apps:');
  for (const app of list(result.snapshot.apps).sort((a, b) => (b[key] || 0) - (a[key] || 0)).slice(0, 8)) {
    lines.push(`${text(app.name)}: CPU ${pct(app.cpuPct)}, RAM ${bytes(app.ramBytes)}${mac ? '' : `, GPU ${pct(app.gpuPct)}`}, max-thread ${pct(app.maxThreadPct)}${app.maxThreadPct >= 90 ? ' — maxing one core' : ''}`);
  }
  if (result.history !== undefined) lines.push('History:', String(result.history));
  return lines.join('\n');
}

export function createMachineHealthToolCategory({ readHealth = getMachineHealth } = {}) {
  return {
    category: 'machine-health', toolNames: MACHINE_HEALTH_TOOL_NAMES,
    async execute(name, args = {}) {
      if (name !== 'orbit_machine_health') return undefined;
      return { content: [{ type: 'text', text: formatMachineHealth(await readHealth(args?.history_minutes)) }] };
    },
  };
}

import { createHash } from 'node:crypto';

export const id = 'browser.test';
export const version = 1;
export const templateKey = 'browser.test@1';
export const ownOnly = true;
export const maxRuntimeSec = 900;
export const specInputName = 'spec.json';
export const siteInputName = 'site.zip';
export const maxSpecBytes = 256 * 1024;
export const maxSiteBytes = 256 * 1024 * 1024;
export const maxOutputBytes = 128 * 1024 * 1024;

const LABEL_RX = /^[a-zA-Z0-9][a-zA-Z0-9 ._:/-]{0,95}$/;
const SHA512_RX = /^[a-f0-9]{128}$/;
const RUN_NAME_RX = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/;
const SHOT_NAME_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.png$/;
const ALLOWED_ACTIONS = new Set([
  'goto', 'wait', 'waitForSelector', 'click', 'type',
  'keyDown', 'keyUp', 'keyPress', 'holdKeys', 'scroll',
  'evaluate', 'screenshot', 'domAudit', 'networkSummary',
]);

function invalid(message, code = 'invalid_params') {
  throw Object.assign(new Error(message), { code });
}

export function isAllowedHttpUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    invalid('Browser test settings must be an object.');
  }
  const keys = Object.keys(params).sort().join(',');
  if (keys !== 'hasSiteBundle,label,runCount,specSha512'
    || typeof params.label !== 'string' || !LABEL_RX.test(params.label)
    || typeof params.hasSiteBundle !== 'boolean'
    || !Number.isSafeInteger(params.runCount) || params.runCount < 1 || params.runCount > 24
    || typeof params.specSha512 !== 'string' || !SHA512_RX.test(params.specSha512)
    || Buffer.byteLength(JSON.stringify(params)) > 4096) {
    invalid('Browser test settings require label, hasSiteBundle, runCount (1-24), and specSha512.');
  }
  return params;
}

function validateViewport(vp) {
  if (vp === undefined || vp === null) {
    return { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
  }
  if (typeof vp !== 'object' || Array.isArray(vp)) invalid('viewport must be an object.');
  const width = Number(vp.width ?? 1280);
  const height = Number(vp.height ?? 720);
  const deviceScaleFactor = Number(vp.deviceScaleFactor ?? 1);
  if (!Number.isInteger(width) || width < 240 || width > 3840) invalid('viewport.width must be 240-3840.');
  if (!Number.isInteger(height) || height < 240 || height > 2160) invalid('viewport.height must be 240-2160.');
  if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 1 || deviceScaleFactor > 3) {
    invalid('viewport.deviceScaleFactor must be 1-3.');
  }
  return {
    width,
    height,
    deviceScaleFactor,
    isMobile: vp.isMobile === true,
    hasTouch: vp.hasTouch === true || vp.isMobile === true,
  };
}

function validateStep(step, index, { hasSiteBundle, baseUrl }) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) invalid(`Step ${index} must be an object.`);
  if (!ALLOWED_ACTIONS.has(step.action)) invalid(`Step ${index} has unknown action ${String(step.action)}.`);
  switch (step.action) {
    case 'goto': {
      if (step.url !== undefined && !isAllowedHttpUrl(step.url)) invalid(`Step ${index} goto.url must be http or https.`);
      if (step.path !== undefined && (typeof step.path !== 'string' || !step.path.startsWith('/'))) {
        invalid(`Step ${index} goto.path must start with /.`);
      }
      if (!step.url && !step.path) invalid(`Step ${index} goto requires url or path.`);
      if (step.path && !hasSiteBundle && !baseUrl) invalid(`Step ${index} goto.path requires baseUrl or site.zip.`);
      return {
        action: 'goto',
        ...(step.url ? { url: step.url } : {}),
        ...(step.path ? { path: step.path } : {}),
        waitUntil: ['load', 'domcontentloaded', 'networkidle'].includes(step.waitUntil) ? step.waitUntil : 'load',
        timeoutMs: Math.min(120_000, Math.max(1000, Number(step.timeoutMs) || 30_000)),
      };
    }
    case 'wait': {
      const ms = Number(step.ms);
      if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) invalid(`Step ${index} wait.ms must be 0-60000.`);
      return { action: 'wait', ms: Math.round(ms) };
    }
    case 'waitForSelector': {
      if (typeof step.selector !== 'string' || !step.selector || step.selector.length > 512) {
        invalid(`Step ${index} waitForSelector.selector is required.`);
      }
      return {
        action: 'waitForSelector',
        selector: step.selector,
        visible: step.visible !== false,
        timeoutMs: Math.min(60_000, Math.max(500, Number(step.timeoutMs) || 15_000)),
      };
    }
    case 'click': {
      const hasSelector = typeof step.selector === 'string' && step.selector.length > 0 && step.selector.length <= 512;
      const hasCoords = Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y));
      if (!hasSelector && !hasCoords) invalid(`Step ${index} click requires selector or x/y coordinates.`);
      return {
        action: 'click',
        ...(hasSelector ? { selector: step.selector } : { x: Number(step.x), y: Number(step.y) }),
      };
    }
    case 'type': {
      if (typeof step.text !== 'string' || step.text.length > 4096) invalid(`Step ${index} type.text is required.`);
      return {
        action: 'type',
        ...(typeof step.selector === 'string' && step.selector ? { selector: step.selector } : {}),
        text: step.text,
      };
    }
    case 'keyDown':
    case 'keyUp':
    case 'keyPress': {
      if (typeof step.key !== 'string' || !step.key || step.key.length > 32) invalid(`Step ${index} ${step.action}.key is required.`);
      return {
        action: step.action,
        key: step.key,
        ...(typeof step.code === 'string' && step.code ? { code: step.code } : {}),
        ...(Number.isInteger(step.keyCode) ? { keyCode: step.keyCode } : {}),
      };
    }
    case 'holdKeys': {
      if (!Array.isArray(step.keys) || step.keys.length === 0 || step.keys.length > 8
        || step.keys.some(k => typeof k !== 'string' || !k || k.length > 32)) {
        invalid(`Step ${index} holdKeys.keys must be 1-8 key names.`);
      }
      const ms = Number(step.ms);
      if (!Number.isFinite(ms) || ms < 10 || ms > 30_000) invalid(`Step ${index} holdKeys.ms must be 10-30000.`);
      return { action: 'holdKeys', keys: step.keys, ms: Math.round(ms) };
    }
    case 'scroll': {
      return { action: 'scroll', x: Number(step.x) || 0, y: Number(step.y) || 0 };
    }
    case 'evaluate': {
      if (typeof step.expression !== 'string' || !step.expression || step.expression.length > 32_768) {
        invalid(`Step ${index} evaluate.expression is required (max 32 KB).`);
      }
      return {
        action: 'evaluate',
        expression: step.expression,
        ...(typeof step.name === 'string' && step.name ? { name: step.name.slice(0, 64) } : {}),
      };
    }
    case 'screenshot': {
      if (typeof step.name !== 'string' || !SHOT_NAME_RX.test(step.name)) {
        invalid(`Step ${index} screenshot.name must be a plain .png filename.`);
      }
      return { action: 'screenshot', name: step.name, fullPage: step.fullPage === true };
    }
    case 'domAudit': {
      return { action: 'domAudit', ...(typeof step.name === 'string' && step.name ? { name: step.name.slice(0, 64) } : {}) };
    }
    case 'networkSummary': {
      return {
        action: 'networkSummary',
        ...(typeof step.name === 'string' && step.name ? { name: step.name.slice(0, 64) } : {}),
        topN: Math.min(50, Math.max(1, Number(step.topN) || 15)),
      };
    }
    default:
      invalid(`Unsupported action ${step.action}.`);
  }
}

export function validateSpec(spec, { hasSiteBundle = false } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) invalid('Browser test spec must be a JSON object.');
  if (spec.baseUrl !== undefined && !isAllowedHttpUrl(spec.baseUrl)) {
    invalid('spec.baseUrl must be an http or https URL.');
  }
  const baseUrl = spec.baseUrl || null;
  if (!Array.isArray(spec.runs) || spec.runs.length < 1 || spec.runs.length > 24) {
    invalid('spec.runs must contain 1 to 24 runs.');
  }
  const seenShots = new Set();
  const runs = spec.runs.map((run, idx) => {
    if (!run || typeof run !== 'object' || Array.isArray(run)) invalid(`Run ${idx} must be an object.`);
    const name = typeof run.name === 'string' && RUN_NAME_RX.test(run.name) ? run.name : `run-${idx + 1}`;
    if (run.url !== undefined && !isAllowedHttpUrl(run.url)) invalid(`Run ${name} url must be http or https.`);
    if (run.path !== undefined && (typeof run.path !== 'string' || !run.path.startsWith('/'))) {
      invalid(`Run ${name} path must start with /.`);
    }
    const path = run.path || (hasSiteBundle && !run.url ? '/' : undefined);
    if (!run.url && !path && !baseUrl) invalid(`Run ${name} requires url, baseUrl, or an uploaded site bundle.`);
    const steps = Array.isArray(run.steps) ? run.steps : [];
    if (steps.length > 120) invalid(`Run ${name} exceeds 120 steps.`);
    const normalizedSteps = steps.map((step, sIdx) => {
      const clean = validateStep(step, sIdx, { hasSiteBundle, baseUrl });
      if (clean.action === 'screenshot') {
        const key = clean.name.toLowerCase();
        if (seenShots.has(key)) invalid(`Duplicate screenshot name: ${clean.name}.`);
        seenShots.add(key);
      }
      return clean;
    });
    return {
      name,
      ...(run.url ? { url: run.url } : {}),
      ...(path ? { path } : {}),
      viewport: validateViewport(run.viewport),
      waitUntil: ['load', 'domcontentloaded', 'networkidle'].includes(run.waitUntil) ? run.waitUntil : 'load',
      timeoutMs: Math.min(120_000, Math.max(1000, Number(run.timeoutMs) || 30_000)),
      steps: normalizedSteps,
    };
  });
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(typeof spec.label === 'string' && spec.label ? { label: spec.label.slice(0, 96) } : {}),
    runs,
  };
}

export function buildCanonicalSpec(rawSpec, { hasSiteBundle = false, fallbackLabel = 'Browser test' } = {}) {
  const validated = validateSpec(rawSpec, { hasSiteBundle });
  const bytes = Buffer.from(JSON.stringify(validated), 'utf8');
  if (bytes.length > maxSpecBytes) {
    invalid(`Browser test spec exceeds ${maxSpecBytes} bytes.`, 'unsupported_input');
  }
  const specSha512 = createHash('sha512').update(bytes).digest('hex');
  const derivedLabel = validated.label
    || (validated.baseUrl ? new URL(validated.baseUrl).host : null)
    || (validated.runs[0]?.url ? new URL(validated.runs[0].url).host : null)
    || fallbackLabel;
  const label = String(derivedLabel).replace(/[^a-zA-Z0-9 ._:/-]/g, '').slice(0, 96) || 'Browser test';
  return {
    specBytes: bytes,
    params: {
      label: LABEL_RX.test(label) ? label : 'Browser test',
      hasSiteBundle: Boolean(hasSiteBundle),
      runCount: validated.runs.length,
      specSha512,
    },
  };
}

export function describeForApproval(p) {
  const runs = `${p.runCount} browser run${p.runCount === 1 ? '' : 's'}`;
  return { what: `${p.label} · ${runs}${p.hasSiteBundle ? ' · uploaded build' : ''}` };
}

export function expectedOutputs() {
  return {
    names: ['result.json', 'captures.zip'],
    maxCount: 2,
    maxFileBytes: maxOutputBytes,
    maxTotalBytes: maxOutputBytes,
  };
}

import { log } from './logger.js';

const loggedCorrections = new Set();
let correctionAlertSink = null;

export function configurePromptNumberCorrectionAlertSink(sink) {
  correctionAlertSink = typeof sink === 'function' ? sink : null;
}

/** Log one discarded lower correction per path/project/value tuple per process. */
export function logDiscardedPromptNumberCorrection({ path, project = 'unknown', incoming, kept }) {
  const incomingNumber = Number(incoming);
  const keptNumber = Number(kept);
  if (!Number.isFinite(incomingNumber) || !Number.isFinite(keptNumber) || incomingNumber >= keptNumber) return false;
  const key = `${path}:${project}:${incomingNumber}:${keptNumber}`;
  if (loggedCorrections.has(key)) return false;
  loggedCorrections.add(key);
  log(`[prompt-number] discarded lower correction path=${path} project=${project} incoming=${incomingNumber} kept=${keptNumber}`);
  try {
    correctionAlertSink?.({ path, project, incoming: incomingNumber, kept: keptNumber });
  } catch (error) {
    log(`[prompt-number] could not surface discarded correction project=${project}: ${error?.message || error}`);
  }
  return true;
}

export function resetDiscardedPromptNumberCorrectionLogForTests() {
  loggedCorrections.clear();
}

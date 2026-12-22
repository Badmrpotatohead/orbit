'use strict';

const { createHash } = require('node:crypto');
const { extname } = require('node:path');
const { scoreReplay, analyzeSegment } = require('./core.js');

const MAX_SAMPLES = 100;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_TEXT = 4_000;
const INTENTS = new Set(['none', 'clarify', 'lookup', 'task', 'outward']);

function validMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function sampleLabel(sample) {
  if (!sample || typeof sample.id !== 'string' || !sample.id.trim() || sample.id.length > 200 ||
      typeof sample.path !== 'string' || !sample.path || sample.path.length > 2_000 ||
      !['.wav', '.mp3'].includes(extname(sample.path).toLowerCase()) ||
      typeof sample.speakerId !== 'string' || !sample.speakerId || sample.speakerId.length > 200 ||
      !validMs(sample.startMs) || !validMs(sample.endMs) || sample.endMs <= sample.startMs ||
      typeof sample.expectedAddressed !== 'boolean' ||
      (sample.expectedIntent !== undefined && !INTENTS.has(sample.expectedIntent))) {
    throw new TypeError('Invalid labeled audio sample');
  }
  return sample;
}

async function evaluateAudioReplay(manifest, { readFile, transcribe, decide,
  hostSpeakerId = 'host', wakePhrase = 'Hey Apollo', now = () => Date.now() } = {}) {
  if (!Array.isArray(manifest?.samples) || !manifest.samples.length ||
      manifest.samples.length > MAX_SAMPLES || typeof readFile !== 'function' ||
      typeof transcribe !== 'function' || typeof hostSpeakerId !== 'string' || !hostSpeakerId) {
    throw new TypeError('Audio replay needs bounded labeled samples and injected file/transcription functions');
  }
  const ids = new Set();
  const cases = [];
  const clips = [];
  const sessions = [];
  const observations = [];
  for (const raw of manifest.samples) {
    const sample = sampleLabel(raw);
    if (ids.has(sample.id)) throw new TypeError('Duplicate audio sample ID');
    ids.add(sample.id);
    const bytes = await readFile(sample.path, MAX_AUDIO_BYTES);
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_AUDIO_BYTES) {
      throw new TypeError('Audio sample must be a bounded nonempty buffer');
    }
    const audioSha256 = createHash('sha256').update(bytes).digest('hex');
    const transcriptionStartedAtMs = now();
    const transcription = await transcribe({ id: sample.id, path: sample.path,
      bytes: Buffer.from(bytes), mimeType: extname(sample.path).toLowerCase() === '.wav'
        ? 'audio/wav' : 'audio/mpeg' });
    const transcriptionElapsedMs = now() - transcriptionStartedAtMs;
    if (!validMs(transcriptionElapsedMs) || typeof transcription?.text !== 'string' ||
        !transcription.text.trim() || transcription.text.length > MAX_TEXT) {
      throw new TypeError('Transcription must return bounded text and measurable elapsed time');
    }
    const segment = { id: sample.id, text: transcription.text.trim(), isFinal: true,
      speakerId: sample.speakerId, speakerLabel: sample.speakerLabel || sample.speakerId,
      audioSource: sample.audioSource || 'unknown', startMs: sample.startMs, endMs: sample.endMs };
    cases.push({ segment, expectedAddressed: sample.expectedAddressed,
      expectedIntent: sample.expectedIntent });
    const sessionId = `audio-replay:${sample.id}:${audioSha256.slice(0, 16)}`;
    sessions.push({ id: sessionId, source: 'audio_replay', mode: 'shadow',
      startedAtMs: 0, endedAtMs: sample.endMs - sample.startMs,
      provenance: { audioSha256, annotation: 'speaker and timing labels supplied by manifest',
        transcriptionModel: transcription.model || 'unknown' } });
    clips.push({ id: sample.id, audioSha256, bytes: bytes.length,
      labeledDurationMs: sample.endMs - sample.startMs,
      transcriptionElapsedMs, transcriptionModel: transcription.model || 'unknown',
      transcript: segment.text,
      speakerIdentityVerified: false });
  }
  const replay = scoreReplay(cases, { hostSpeakerId, wakePhrase });
  let modelCases = 0;
  let modelIntentCorrect = 0;
  for (let index = 0; index < cases.length; index++) {
    const item = cases[index];
    const decision = analyzeSegment(item.segment, { entities: [] }, { hostSpeakerId, wakePhrase });
    const clip = clips[index];
    const sessionId = sessions[index].id;
    observations.push({ source: 'audio_replay', sessionId, audioSha256: clip.audioSha256,
      type: 'wake', expected: item.expectedAddressed, detected: decision?.addressed === true });
    if (item.expectedIntent) observations.push({ source: 'audio_replay', sessionId,
      audioSha256: clip.audioSha256,
      type: 'intent', expected: item.expectedIntent, detected: decision?.intent || null });
    if (decide && decision?.addressed && item.segment.speakerId === hostSpeakerId) {
      const command = item.segment.text.replace(new RegExp(`^${wakePhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'), '')
        .replace(/^[\s,.!?;:]+/, '').trim();
      const model = await decide({ command, segments: [item.segment] });
      clip.modelDecision = model?.decision || model || null;
      if (item.expectedIntent) {
        modelCases++;
        if (clip.modelDecision?.intent === item.expectedIntent) modelIntentCorrect++;
      }
    }
  }
  return { ...replay, source: 'audio_replay', audioReplay: true, synthetic: false,
    transcriptReplay: false, acceptancePassed: false,
    speakerLabelsAnnotated: true, speakerIdentityVerified: false,
    timingLabelsAnnotated: true, acknowledgmentMeasured: false,
    quickResponseMeasured: false,
    modelMetrics: { cases: modelCases, intentCorrect: modelIntentCorrect,
      accuracy: modelCases ? modelIntentCorrect / modelCases : null },
    clips, sessions, observations };
}

module.exports = { evaluateAudioReplay, MAX_AUDIO_BYTES, MAX_SAMPLES };

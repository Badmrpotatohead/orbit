#!/usr/bin/env node
'use strict';

// Recorded-audio evaluation only. Speaker and timing labels come from the local manifest.
const { readFile, stat } = require('node:fs/promises');
const { dirname, extname, resolve } = require('node:path');
const { evaluateAudioReplay, MAX_AUDIO_BYTES } = require('./audio-replay.js');
const { createDecisionEngine } = require('./decision-engine-factory.js');

const ENDPOINT = 'https://api.openai.com/v1/audio/transcriptions';
const MAX_MANIFEST_BYTES = 1_000_000;
const MAX_RESPONSE_BYTES = 65_536;

async function transcribeOpenAI({ bytes, path, mimeType }, apiKey) {
  const form = new FormData();
  form.append('model', 'gpt-transcribe');
  form.append('file', new Blob([bytes], { type: mimeType }), `sample${extname(path).toLowerCase()}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(ENDPOINT, { method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: controller.signal });
    if (!response.ok) throw new Error(`Transcription failed with HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new Error('Transcription response too large');
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) throw new Error('Transcription response too large');
        chunks.push(Buffer.from(value));
      }
    } finally {
      if (total > MAX_RESPONSE_BYTES) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const data = JSON.parse(raw);
    return { text: data.text, model: 'gpt-transcribe' };
  } finally {
    clearTimeout(timer);
  }
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) {
    process.stdout.write('Usage: node audio-replay-runner.cjs --manifest <local.json> --consent [--model-decisions --engine openai|jev]\n'
      + 'Manifest: {"hostSpeakerId":"host","samples":[{"id":"clip-1","path":"clip.wav","speakerId":"host","startMs":0,"endMs":1500,"expectedAddressed":true,"expectedIntent":"lookup"}]}\n'
      + 'Speaker and timing fields are human annotations, not verified identity or measured response latency.\n');
    return;
  }
  const manifestFlag = argv.indexOf('--manifest');
  const manifestArg = manifestFlag >= 0 ? argv[manifestFlag + 1] : null;
  if (!manifestArg || argv.includes('--consent') !== true) {
    throw new Error('A local manifest and explicit --consent are required before audio upload');
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is required for transcription');
  const manifestPath = resolve(manifestArg);
  const info = await stat(manifestPath);
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) throw new Error('Manifest must be a bounded local JSON file');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const base = dirname(manifestPath);
  const modelDecisions = argv.includes('--model-decisions');
  const engineFlag = argv.indexOf('--engine');
  const engineName = engineFlag >= 0 ? argv[engineFlag + 1] : 'openai';
  const engine = modelDecisions ? createDecisionEngine({ decisionEngine: engineName,
    apiKey, jevApiKey: process.env.JEV_API_KEY }) : null;
  const result = await evaluateAudioReplay(manifest, {
    hostSpeakerId: manifest.hostSpeakerId || 'host', wakePhrase: manifest.wakePhrase || 'Hey Apollo',
    readFile: async samplePath => {
      if (/^[a-z]+:\/\//i.test(samplePath)) throw new Error('Audio sample must be a local file');
      const file = resolve(base, samplePath);
      const fileInfo = await stat(file);
      if (!fileInfo.isFile() || fileInfo.size > MAX_AUDIO_BYTES) throw new Error('Audio sample exceeds local size limit');
      return readFile(file);
    },
    transcribe: request => transcribeOpenAI(request, apiKey),
    decide: engine ? input => engine.decide(input) : undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main, transcribeOpenAI };

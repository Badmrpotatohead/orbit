#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { execFileSync } from '../src/managed-child-process.js';
import { tokenizer } from 'acorn';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mapPath = path.join(root, '.orbit', 'tmp', 'color-token-map.json');
const dryRun = process.argv.includes('--dry-run');
const fromHead = process.argv.includes('--from-head');
const colorMap = new Map(JSON.parse(fs.readFileSync(mapPath, 'utf8')).map((entry) => [entry.literal.toLowerCase(), entry]));
const skipPath = /(?:^|[\\/])(?:test|tests|fixture|fixtures)(?:[\\/]|$)|(?:^|[\\/])[^/\\]*(?:\.test\.|completion[_ -]?report|generated|theme-tokens)[^/\\]*$/i;
const skipFile = (file) => skipPath.test(path.relative(root, file)) || /(?:terminal|xterm)/i.test(path.basename(file));

function replacement(literal, kind) {
  const entry = colorMap.get(literal.toLowerCase());
  if (!entry || entry.lightSafe === false) return null;
  return kind === 'css' ? `var(${entry.token})` : `(globalThis.orbitThemeColor?.('${entry.token}') ?? 'var(${entry.token})')`;
}

function terminalRanges(source) {
  const ranges = [];
  for (const match of source.matchAll(/(?:terminal|xterm)[\w.-]*(?:theme|colors?)?\s*[:=]\s*\{/gi)) {
    const start = source.indexOf('{', match.index);
    let depth = 0;
    for (let index = start; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1;
      if (source[index] === '}' && --depth === 0) {
        ranges.push([start, index + 1]);
        break;
      }
    }
  }
  return ranges;
}

function inRanges(index, ranges) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

function transformCss(source) {
  let converted = 0;
  const terminalBlocks = /((?:^|})\s*[^{}]*(?:terminal|xterm)[^{}]*\{[^{}]*\})/gi;
  const replaceColors = (chunk) => chunk.replace(/#[0-9a-f]{3,6}\b/gi, (literal) => {
    const next = replacement(literal, 'css');
    if (!next) return literal;
    converted += 1;
    return next;
  });
  const output = source.replace(terminalBlocks, (block) => `\u0000${block}\u0000`).split(/(\u0000[^]*?\u0000)/).map((chunk) => (
    chunk.startsWith('\u0000') ? chunk.slice(1, -1) : replaceColors(chunk)
  )).join('');
  return { output, converted };
}

function transformJs(source) {
  let converted = 0;
  const ranges = terminalRanges(source);
  const replacements = [];
  for (const token of tokenizer(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true })) {
    if (token.type.label !== 'string' || inRanges(token.start, ranges)) continue;
    const next = replacement(token.value, 'js');
    if (!next) continue;
    replacements.push([token.start, token.end, next]);
  }
  let output = source;
  for (const [start, end, next] of replacements.reverse()) output = `${output.slice(0, start)}${next}${output.slice(end)}`;
  converted = replacements.length;
  return { output, converted };
}

function writeIfChanged(file, input, output) {
  if (output === input) return false;
  if (!dryRun) fs.writeFileSync(file, output);
  return true;
}

function fromHeadSource(relativePath) {
  return execFileSync('git', ['show', `HEAD:${relativePath}`], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function moduleFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.join(directory, entry.name))
    .filter((file) => !skipFile(file));
}

const totals = { css: 0, htmlStyleBlocks: 0, js: 0, files: [] };
const dashboardCss = path.join(root, 'src', 'dashboard.css');
if (!skipFile(dashboardCss)) {
  const input = fromHead ? fromHeadSource('src/dashboard.css') : fs.readFileSync(dashboardCss, 'utf8');
  const result = transformCss(input);
  if (writeIfChanged(dashboardCss, fs.readFileSync(dashboardCss, 'utf8'), result.output)) totals.files.push(path.relative(root, dashboardCss));
  totals.css += result.converted;
}

const dashboardHtml = path.join(root, 'src', 'dashboard.html');
const htmlInput = fromHead ? fromHeadSource('src/dashboard.html') : fs.readFileSync(dashboardHtml, 'utf8');
let htmlConverted = 0;
const htmlOutput = htmlInput.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_whole, open, css, close) => {
  const result = transformCss(css);
  htmlConverted += result.converted;
  return `${open}${result.output}${close}`;
});
if (writeIfChanged(dashboardHtml, fs.readFileSync(dashboardHtml, 'utf8'), htmlOutput)) totals.files.push(path.relative(root, dashboardHtml));
totals.htmlStyleBlocks = htmlConverted;

for (const file of moduleFiles(path.join(root, 'src', 'modules'))) {
  const relative = path.relative(root, file).replaceAll('\\', '/');
  const input = fromHead ? fromHeadSource(relative) : fs.readFileSync(file, 'utf8');
  const result = transformJs(input);
  if (writeIfChanged(file, fs.readFileSync(file, 'utf8'), result.output)) totals.files.push(path.relative(root, file));
  totals.js += result.converted;
}

console.log(JSON.stringify({ ...totals, converted: totals.css + totals.htmlStyleBlocks + totals.js, dryRun }, null, 2));

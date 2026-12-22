import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

test('successful Qubic creation emits an explicit main-window pulse', () => {
  const projectCreated = server.match(/case 'project_created':([\s\S]*?)case 'qubic_create_waiting':/)?.[1] || '';
  assert.match(projectCreated, /pulseTarget = 'qubic'/);
  assert.match(server, /type: 'pipeline-pulse', target: pulseTarget/);
});

test('Qubic pulse is routed to a persistent main-window handler', () => {
  const pulseHandler = dashboard.match(/_sseRouter\.on\('pipeline-pulse',[\s\S]*?\n\}\);/)?.[0] || '';
  assert.match(pulseHandler, /evt\.target === 'qubic'/);
  assert.match(pulseHandler, /_orbitStartQubicPulse\(\)/);
});

// Both entries used to pulse. The Projects row opens the project window --
// files and pipeline -- while the instruction is to go play the game, which
// only the Tools entry opens. One instruction, one lit target.
test('only the Tools entry pulses, and it survives sidebar rerenders', () => {
  const elements = dashboard.match(/function _orbitQubicPulseElements\(\)[\s\S]*?\n\}/)?.[0] || '';
  assert.match(elements, /document\.getElementById\('nav-qubic'\)/);
  assert.doesNotMatch(elements, /sb-row\[data-slug="qubic"\]/,
    'the Projects row must not be a pulse target');
  assert.match(dashboard, /setInterval\(_orbitApplyQubicPulse, 250\)/);
  assert.match(dashboard, /classList\.add\('orbit-qubic-attention'\)/);
  assert.match(css, /\.orbit-qubic-attention\s*\{[^}]*animation:[^;}]*infinite/s);
});

test('opening either Qubic entry stops and clears the pulse', () => {
  assert.match(dashboard, /closest\('#nav-qubic, #sidebar-projects \.sb-row\[data-slug="qubic"\]'\)/);
  assert.match(dashboard, /if \(target\) _orbitStopQubicPulse\(\)/);
  assert.match(dashboard, /querySelectorAll\('\.orbit-qubic-attention'\)/);
});

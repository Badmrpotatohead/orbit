import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as simpleIcons from 'simple-icons';

const required = [
  'siAnthropic',
  'siClaude',
  'siDeepseek',
  'siGoogle',
  'siLmstudio',
  'siMinimax',
  'siOllama',
];

const missing = required.filter((key) => !simpleIcons[key]);
if (missing.length > 0) {
  throw new Error(`simple-icons is missing required exports: ${missing.join(', ')}`);
}

const openaiSvg = join(process.cwd(), 'assets', 'icons', 'providers', 'openai.svg');
if (!existsSync(openaiSvg)) {
  throw new Error(`Missing vendored OpenAI asset: ${openaiSvg}`);
}

console.log('Provider icon verification passed.');

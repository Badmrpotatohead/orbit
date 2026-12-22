import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  protectedAppend,
  protectedUpdateSection,
  protectedWrite,
} from '../../src/protected-write.js';

const classifications = [
  'user_edit',
  'context_editor',
  'import_export',
  'handoff_sync',
  'roadmap_maintenance',
  'completion_log',
  'queue_runner',
  'mcp_tool',
  'agent_writeback',
  'raw_fs',
];

const files = {
  roadmap: ['context', 'roadmap.md'],
  claude: ['CLAUDE.md'],
  completionLog: ['COMPLETION_LOG.md'],
  otherContext: ['context', 'notes.md'],
};

const policies = {
  user_edit: { roadmap: 'write+backup', claude: 'write+backup', completionLog: 'denied', otherContext: 'write+backup' },
  context_editor: { roadmap: 'write+backup', claude: 'write+backup', completionLog: 'denied', otherContext: 'write+backup' },
  import_export: { roadmap: 'write+backup', claude: 'denied', completionLog: 'denied', otherContext: 'write+backup' },
  handoff_sync: { roadmap: 'denied', claude: 'denied', completionLog: 'denied', otherContext: 'append only' },
  roadmap_maintenance: { roadmap: 'append only', claude: 'denied', completionLog: 'denied', otherContext: 'denied' },
  completion_log: { roadmap: 'denied', claude: 'denied', completionLog: 'append only', otherContext: 'denied' },
  queue_runner: { roadmap: 'denied', claude: 'denied', completionLog: 'append only', otherContext: 'denied' },
  mcp_tool: { roadmap: 'write+backup', claude: 'write+backup', completionLog: 'append only', otherContext: 'write+backup' },
  agent_writeback: { roadmap: 'denied loud', claude: 'denied loud', completionLog: 'denied loud', otherContext: 'denied loud' },
  raw_fs: { roadmap: 'denied loud', claude: 'denied loud', completionLog: 'denied loud', otherContext: 'denied loud' },
};

function allows(policy, operation) {
  if (policy === 'write+backup') return operation === 'write' || operation === 'update-section';
  if (policy === 'append only') return operation === 'append';
  return false;
}

function run(operation, file, classification) {
  if (operation === 'write') return protectedWrite({ path: file, content: 'new\n', classification });
  if (operation === 'append') return protectedAppend({ path: file, content: 'append\n', classification });
  return protectedUpdateSection({ path: file, anchor: '# Section', content: 'updated', classification });
}

let failures = 0;

for (const classification of classifications) {
  for (const [kind, parts] of Object.entries(files)) {
    for (const operation of ['write', 'append', 'update-section']) {
      const root = join(tmpdir(), `orbit-matrix-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      process.env.ORBIT_HOME = join(root, '.orbit');
      mkdirSync(join(root, 'project', 'context'), { recursive: true });
      const file = join(root, 'project', ...parts);
      writeFileSync(file, '# Section\nold\n', 'utf8');
      const before = readFileSync(file, 'utf8');
      const expected = allows(policies[classification][kind], operation);
      let actual = true;
      try {
        run(operation, file, classification);
      } catch {
        actual = false;
      }
      const ok = expected === actual;
      if (!ok) failures++;
      if (!expected && readFileSync(file, 'utf8') !== before) failures++;
      console.log(`${ok ? 'OK  ' : 'FAIL'} ${classification.padEnd(20)} ${kind.padEnd(14)} ${operation.padEnd(15)} expected=${expected ? 'allow' : 'deny'} actual=${actual ? 'allow' : 'deny'}`);
      rmSync(root, { recursive: true, force: true });
    }
  }
}

if (failures) {
  console.error(`protected write matrix failed: ${failures} mismatches`);
  process.exit(1);
}

console.log('protected write matrix confirmed');

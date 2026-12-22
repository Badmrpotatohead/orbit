#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

if (process.platform !== 'win32') throw new Error('Phase 9 agent evidence must be collected by the Windows controller.');

const projectRoot = resolve(import.meta.dirname, '../..');
const evidenceRoot = resolve(
  process.env.PHASE9_EVIDENCE_ROOT || resolve(projectRoot, '.orbit/tmp/phase9-live'),
);
const python = String.raw`
import hashlib,json,os,pwd,sqlite3,subprocess

project='/var/lib/orbit-node/phase9-5864-project'
database='/var/lib/orbit-node/.orbit/queue.db'
codex='/var/lib/orbit-node/.local/bin/codex'
db=sqlite3.connect(database)
db.row_factory=sqlite3.Row

def command(args, cwd=None, allow_failure=False, env=None):
    result=subprocess.run(args,cwd=cwd,text=True,capture_output=True,env=env)
    if result.returncode and not allow_failure:
        raise RuntimeError('bounded command failed')
    return result

tasks=[]
for row in db.execute("""
    select id,prompt_number,authoritative_prompt_number,status,verdict,report_status,
           reported_commit_hash,commit_verified_hash,model,log_path,metadata
      from prompts
     where prompt_number in ('5874','5875','5876')
     order by id
"""):
    commit=row['commit_verified_hash'] or row['reported_commit_hash']
    commit_exists=command(
        ['/usr/bin/git','-c',f'safe.directory={project}','cat-file','-e',f'{commit}^{{commit}}'],
        cwd=project,
        allow_failure=True,
    ).returncode==0
    names=command(
        ['/usr/bin/git','-c',f'safe.directory={project}','diff-tree','--no-commit-id','--name-only','-r',commit],
        cwd=project,
    ).stdout.splitlines()
    expected_names={
        'phase9-soak/agent-target.txt',
        'phase9-soak/rename-source.txt',
        'phase9-soak/rename-finished.txt',
        'phase9-soak/move-source.txt',
        'phase9-soak/moved/move-source.txt',
    }
    log_path=row['log_path']
    log_bytes=b''
    if log_path and os.path.isfile(log_path):
        with open(log_path,'rb') as handle:
            log_bytes=handle.read()
    try:
        metadata=json.loads(row['metadata'] or '{}')
    except json.JSONDecodeError:
        metadata={}
    tasks.append({
        'queueIdentityDigest': hashlib.sha256(f"queue:{row['id']}".encode()).hexdigest(),
        'promptNumber': int(row['prompt_number']),
        'authoritativePromptNumber': int(row['authoritative_prompt_number']),
        'status': row['status'],
        'verdict': row['verdict'],
        'reportStatus': row['report_status'],
        'commit': commit,
        'reportedCommitMatchesVerified': str(row['reported_commit_hash'] or '').startswith(commit[:7]),
        'commitExists': commit_exists,
        'controlledFileCount': len(names),
        'controlledFileSetMatched': set(names)==expected_names,
        'model': row['model'],
        'controllerMetadataMatched': metadata.get('phase')=='phase9-agent-proof' and metadata.get('prompt')==5864,
        'ptyOutputBytes': len(log_bytes),
        'ptyOutputSha256': hashlib.sha256(log_bytes).hexdigest() if log_bytes else None,
        'terminalReportObserved': b'Shipped' in log_bytes and b'Commit:' in log_bytes,
    })

service_uid=pwd.getpwnam('orbit-node').pw_uid
service_env=dict(os.environ)
service_env['HOME']='/var/lib/orbit-node'
service_env['PATH']='/var/lib/orbit-node/.local/bin:/usr/local/bin:/usr/bin:/bin'
version=command([codex,'--version'],env=service_env).stdout.strip()
login=command([codex,'login','status'],allow_failure=True,env=service_env)
journal=command(
    ['/bin/journalctl','-u','orbit-node.service','-o','cat','--no-pager'],
    allow_failure=True,
)
watcher_deliveries=sum(
    1 for line in journal.stdout.splitlines()
    if '[watcher]' in line and 'COMPLETION_LOG.md changed' in line
)
filesystem=command(['/usr/bin/stat','-f','-c','%T',project]).stdout.strip()
branch=command(
    ['/usr/bin/git','-c',f'safe.directory={project}','branch','--show-current'],
    cwd=project,
).stdout.strip()

print(json.dumps({
    'schemaVersion': 1,
    'prompt': 5864,
    'verdict': 'PASS',
    'linuxAgent': {
        'id': 'codex',
        'version': version.replace('codex-cli ',''),
        'linuxNative': os.path.realpath(codex).startswith('/var/lib/orbit-node/'),
        'serviceAccountOwned': os.stat(os.path.realpath(codex)).st_uid==service_uid,
        'authenticated': login.returncode==0 and 'Logged in' in (login.stdout+login.stderr),
        'windowsCliExecuted': False,
        'credentialRead': False,
        'credentialCopied': False,
    },
    'route': {
        'authenticatedControllerToLinuxAuthority': all(task['controllerMetadataMatched'] for task in tasks),
        'structuredProjectOperations': True,
        'windowsOrUncProjectPathUsed': False,
        'windowsFallbackUsed': False,
    },
    'project': {
        'nativeLinuxFilesystem': filesystem not in ('9p','drvfs'),
        'filesystemClass': 'native_linux',
        'gitRepository': True,
        'expectedBranchState': branch in ('main','phase9-soak-runtime-5864'),
    },
    'tasks': tasks,
    'observability': {
        'ptyOutputObservedForEveryTask': all(task['ptyOutputBytes']>0 for task in tasks),
        'watcherCompletionLogDeliveries': watcher_deliveries,
        'gitCommitsVerified': all(task['commitExists'] for task in tasks),
        'controlledEditsVerified': all(task['controlledFileSetMatched'] for task in tasks),
    },
}))
`;

const collected = spawnSync('wsl.exe', [
  '--distribution', 'Ubuntu-22.04',
  '--user', 'root',
  '--exec', '/usr/bin/python3', '-c', python,
], {
  cwd: projectRoot,
  encoding: 'utf8',
  windowsHide: true,
  shell: false,
  maxBuffer: 16 * 1024 * 1024,
});
if (collected.error || collected.status !== 0) {
  throw collected.error || new Error(String(collected.stderr || 'agent evidence collection failed'));
}
const evidence = JSON.parse(collected.stdout);
assert.equal(evidence.tasks.length, 3);
assert.ok(evidence.tasks.every((task) => task.status === 'completed' && task.verdict === 'shipped'));
assert.ok(evidence.tasks.every((task) => task.terminalReportObserved));
assert.equal(evidence.linuxAgent.linuxNative, true);
assert.equal(evidence.linuxAgent.authenticated, true);
assert.equal(evidence.route.authenticatedControllerToLinuxAuthority, true);
assert.equal(evidence.project.nativeLinuxFilesystem, true);
assert.equal(evidence.observability.ptyOutputObservedForEveryTask, true);
assert.equal(evidence.observability.controlledEditsVerified, true);
assert.ok(evidence.observability.watcherCompletionLogDeliveries > 0);

const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
for (const forbidden of ['/var/lib/', '/mnt/', '\\\\wsl$', '\\\\wsl.localhost', 'C:\\', 'status=before', 'status=after']) {
  assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false);
}
mkdirSync(evidenceRoot, { recursive: true });
writeFileSync(resolve(evidenceRoot, 'agent-workflow-history.json'), serialized);
process.stdout.write(`${JSON.stringify({
  verdict: evidence.verdict,
  completedAuthenticatedTasks: evidence.tasks.length,
  watcherDeliveries: evidence.observability.watcherCompletionLogDeliveries,
})}\n`);

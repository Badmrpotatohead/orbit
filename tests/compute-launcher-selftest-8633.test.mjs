// #8633: on ChrisPC the installed launcher (1.1.1, layer appcontainer) failed its native
// self-test with "probe produced no report". Read live through the owner pipe while the
// self-test job existed: the worker exited with code 1 ~100 ms after start, and its stderr
// was "error: Could not find file '...\in\probe-spec.json'". Boundary.OpenForRun sanitizes
// in/ before the worker starts, and Fs.LinkCount read the link count from the wrong offset
// (BY_HANDLE_FILE_INFORMATION declared its FILETIMEs as `long`, 8-byte aligning them), so
// every regular file looked like a hard link and was deleted, the spec included.
//
// No admin is needed: the harness uses the caller's own restricted Low token and creates
// and deletes the "Orbit.Compute.Worker" AppContainer profile in the developer's account.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from '../src/managed-child-process.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(repo, 'src', 'compute', 'launcher', 'OrbitComputeLauncher.cs');
const csc = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const canCompile = process.platform === 'win32' && existsSync(csc);
const refs = ['-r:System.Web.Extensions.dll', '-r:System.ServiceProcess.dll', '-r:System.Security.dll', '-r:Microsoft.CSharp.dll', '-r:System.Core.dll'];

const HARNESS = String.raw`
using System; using System.IO; using System.Reflection; using System.Runtime.InteropServices; using System.Text;
using System.Collections.Generic; using System.Security.AccessControl; using System.Security.Principal; using System.Web.Script.Serialization;
using Orbit.Compute;
public static class SelftestHarness {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateHardLinkW(string link, string target, IntPtr sa);
  static string J(object o) { return new JavaScriptSerializer().Serialize(o); }
  static IntPtr LowToken() {
    IntPtr own;
    if (!Native.OpenProcessToken(Native.GetCurrentProcess(), Native.TOKEN_DUPLICATE | Native.TOKEN_QUERY | Native.TOKEN_ASSIGN_PRIMARY | Native.TOKEN_ADJUST_DEFAULT, out own)) throw Native.Last("OpenProcessToken");
    IntPtr t = Boundary.Restrict(own, true); Native.CloseHandle(own); return t;
  }
  public static int Main(string[] a) {
    string dir = a.Length > 1 ? a[1] : null;
    switch (a[0]) {
      case "links": {
        var plain = Path.Combine(dir, "plain.txt"); File.WriteAllText(plain, "x");
        var linked = Path.Combine(dir, "linked.txt"); File.WriteAllText(linked, "y");
        if (!CreateHardLinkW(Path.Combine(dir, "linked-2.txt"), linked, IntPtr.Zero)) throw Native.Last("CreateHardLink");
        var counts = new Dictionary<string, object> { { "plain", Fs.LinkCount(plain) }, { "linked", Fs.LinkCount(linked) } };
        var listing = Fs.SanitizeTree(dir, "", false);
        var removed = new List<string>(); foreach (var e in listing) if (e.Removed) removed.Add(e.Name + ":" + e.Reason);
        Console.WriteLine(J(new Dictionary<string, object> { { "counts", counts }, { "removed", removed }, { "plainKept", File.Exists(plain) } }));
        return 0;
      }
      case "diag": {
        File.WriteAllText(Path.Combine(dir, "stdout.log"), "{\"probe\":1}");
        File.WriteAllText(Path.Combine(dir, "stderr.log"), SelftestDiagnostics.ProbeMarker + "\r\n" + new string('e', 6000));
        File.WriteAllText(Path.Combine(dir, "stderr-nomarker.log"), "");
        var ok = SelftestDiagnostics.Worker("exited", 1, Path.Combine(dir, "stdout.log"), Path.Combine(dir, "stderr.log"), new Dictionary<string, object> { { "out", "x" } });
        var loader = SelftestDiagnostics.Worker("exited", 0xC0000135, Path.Combine(dir, "missing.log"), Path.Combine(dir, "stderr-nomarker.log"), null);
        Console.WriteLine(J(new Dictionary<string, object> { { "ok", ok }, { "loader", loader } }));
        return 0;
      }
      case "access": {
        var spec = Path.Combine(dir, "in", "spec.json"); Directory.CreateDirectory(Path.GetDirectoryName(spec)); File.WriteAllText(spec, "{}");
        var low = Path.Combine(dir, "low"); Directory.CreateDirectory(low); Fs.SetLowLabel(low);
        var medium = Path.Combine(dir, "medium"); Directory.CreateDirectory(medium);
        IntPtr t = LowToken();
        var r = WorkerAccess.ProbeToken(t, spec, new Dictionary<string, string> { { "low", low }, { "medium", medium }, { "missing", Path.Combine(dir, "nope") } });
        var gone = WorkerAccess.ProbeToken(t, Path.Combine(dir, "in", "gone.json"), new Dictionary<string, string>());
        Native.CloseHandle(t);
        Console.WriteLine(J(new Dictionary<string, object> { { "r", r }, { "gone", gone } }));
        return 0;
      }
      case "ensure": Native.EnsureAppContainerProfile(); return 0;
      case "delete": Native.DeleteAppContainerProfile(Constants.AppContainerName); return 0;
      case "probe": return Probe(a[1], a[2]);
    }
    return 2;
  }

  // The self-test's order: write in/probe-spec.json, sanitize in/ exactly as OpenForRun
  // does, then start the probe inside the AppContainer + Job Object with redirected
  // stdout/stderr handles, as Boundary.Start does.
  static int Probe(string exe, string dir) {
    var me = WindowsIdentity.GetCurrent().User; var ac = Native.AppContainerSid();
    foreach (var s in new[] { "in", "work", "out", "tmp", "logs" }) Directory.CreateDirectory(Path.Combine(dir, s));
    Fs.SetDirAcl(dir, Fs.Allow(me, FileSystemRights.FullControl), Fs.AllowHere(ac, FileSystemRights.ReadAndExecute));
    Fs.SetDirAcl(Path.Combine(dir, "in"), Fs.Allow(me, FileSystemRights.FullControl), Fs.Allow(ac, FileSystemRights.ReadAndExecute));
    foreach (var s in new[] { "work", "out", "tmp" }) {
      var p = Path.Combine(dir, s);
      Fs.SetDirAcl(p, Fs.Allow(me, FileSystemRights.FullControl), Fs.Allow(ac, FileSystemRights.Modify | FileSystemRights.Synchronize)); Fs.SetLowLabel(p);
    }
    var specPath = Path.Combine(dir, "in", "probe-spec.json");
    var spec = new Dictionary<string, object> { { "reads", new string[0] }, { "secret", "ORBIT-CANARY-8633" }, { "writes", new string[0] },
      { "allowedWrites", new[] { Path.Combine(dir, "out", "ok.txt") } }, { "outDir", Path.Combine(dir, "out") }, { "workDir", Path.Combine(dir, "work") },
      { "inDir", Path.Combine(dir, "in") }, { "ownerProfile", "" }, { "loopbackPort", 1 }, { "tcp", new string[0] }, { "dns", new string[0] }, { "sleeper", exe } };
    File.WriteAllText(specPath, J(spec));
    Fs.SanitizeTree(Path.Combine(dir, "in"), "", false);
    bool specSurvived = File.Exists(specPath);

    var flags = BindingFlags.NonPublic | BindingFlags.Static;
    var openLog = typeof(Boundary).GetMethod("OpenLog", flags); var openNul = typeof(Boundary).GetMethod("OpenNul", flags);
    IntPtr token = LowToken();
    IntPtr job = Boundary.CreateJob(1024L * 1024 * 1024, 8);
    IntPtr hOut = (IntPtr)openLog.Invoke(null, new object[] { Path.Combine(dir, "logs", "stdout.log") });
    IntPtr hErr = (IntPtr)openLog.Invoke(null, new object[] { Path.Combine(dir, "logs", "stderr.log") });
    IntPtr hIn = (IntPtr)openNul.Invoke(null, null);
    var si = new Native.STARTUPINFOEX(); si.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
    si.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES; si.StartupInfo.hStdInput = hIn; si.StartupInfo.hStdOutput = hOut; si.StartupInfo.hStdError = hErr;
    IntPtr size = IntPtr.Zero; Native.InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
    IntPtr list = Marshal.AllocHGlobal(size); if (!Native.InitializeProcThreadAttributeList(list, 3, 0, ref size)) throw Native.Last("attribute list");
    si.lpAttributeList = list;
    var handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
    Marshal.WriteIntPtr(handles, 0, hIn); Marshal.WriteIntPtr(handles, IntPtr.Size, hOut); Marshal.WriteIntPtr(handles, IntPtr.Size * 2, hErr);
    if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) throw Native.Last("handle list");
    var jobs = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs, job);
    if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw Native.Last("job list");
    var caps = new Native.SECURITY_CAPABILITIES { AppContainerSid = Native.SidToNative(ac), Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
    var pcaps = Marshal.AllocHGlobal(Marshal.SizeOf(caps)); Marshal.StructureToPtr(caps, pcaps, false);
    if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, pcaps, (IntPtr)Marshal.SizeOf(caps), IntPtr.Zero, IntPtr.Zero)) throw Native.Last("capabilities");
    var env = Marshal.StringToHGlobalUni(Boundary.BuildEnvironment(dir, Path.GetDirectoryName(exe), null));
    uint f = Native.CREATE_SUSPENDED | Native.CREATE_UNICODE_ENVIRONMENT | Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_NO_WINDOW | Native.BELOW_NORMAL_PRIORITY_CLASS;
    var cmd = new StringBuilder(Boundary.Quote(exe) + " --contained-probe " + Convert.ToBase64String(Encoding.UTF8.GetBytes(specPath)));
    Native.PROCESS_INFORMATION pi;
    if (!Native.CreateProcessAsUserW(token, exe, cmd, IntPtr.Zero, IntPtr.Zero, true, f, env, Path.Combine(dir, "work"), ref si, out pi)) throw Native.Last("CreateProcessAsUser");
    var access = WorkerAccess.Probe(pi.hProcess, specPath, new Dictionary<string, string> { { "out", Path.Combine(dir, "out") }, { "logs", Path.Combine(dir, "logs") } });
    Native.CloseHandle(hOut); Native.CloseHandle(hErr); Native.CloseHandle(hIn);
    Native.ResumeThread(pi.hThread);
    Native.WaitForSingleObject(pi.hProcess, 90000);
    uint code; Native.GetExitCodeProcess(pi.hProcess, out code);
    Native.TerminateJobObject(job, 1);
    System.Threading.Thread.Sleep(300);
    var worker = SelftestDiagnostics.Worker("exited", code, Path.Combine(dir, "logs", "stdout.log"), Path.Combine(dir, "logs", "stderr.log"), access);
    Console.WriteLine(J(new Dictionary<string, object> { { "specSurvived", specSurvived },
      { "report", File.Exists(Path.Combine(dir, "out", "probe-report.json")) }, { "worker", worker } }));
    return 0;
  }
}`;

let built = null;
function build() {
  if (built) return built;
  mkdirSync(join(repo, '.orbit', 'tmp'), { recursive: true });
  const dir = mkdtempSync(join(repo, '.orbit', 'tmp', 'compute-selftest-8633-'));
  writeFileSync(join(dir, 'SelftestHarness.cs'), HARNESS);
  const harness = join(dir, 'SelftestHarness.exe');
  execFileSync(csc, ['-nologo', '-platform:x64', '-main:SelftestHarness', `-out:${harness}`, ...refs, source, join(dir, 'SelftestHarness.cs')],
    { encoding: 'utf8', timeout: 120_000 });
  // The probe binary lives where an AppContainer may read and execute it, as Program Files
  // grants ALL APPLICATION PACKAGES read+execute.
  const binDir = mkdtempSync(join(tmpdir(), 'orbit-selftest-8633-bin-'));
  const launcher = join(binDir, 'OrbitComputeLauncher.exe');
  execFileSync(csc, ['-nologo', '-platform:x64', `-out:${launcher}`, ...refs, source], { encoding: 'utf8', timeout: 120_000 });
  execFileSync('icacls', [binDir, '/grant', '*S-1-15-2-1:(OI)(CI)RX'], { encoding: 'utf8' });
  built = { harness, launcher };
  return built;
}
const run = (...args) => {
  const r = spawnSync(build().harness, args, { encoding: 'utf8', timeout: 150_000, windowsHide: true });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
};
const scratch = name => mkdtempSync(join(tmpdir(), `orbit-selftest-8633-${name}-`));
const opts = { skip: !canCompile && 'needs Windows and the .NET Framework compiler', timeout: 300_000 };

test('LinkCount reads the real link count, so sanitizing keeps regular files and still removes hard links', opts, () => {
  const r = run('links', scratch('links'));
  assert.deepEqual(r.counts, { plain: 1, linked: 2 }, 'before #8633 a plain file reported FileIndexHigh (e.g. 1703936)');
  assert.equal(r.plainKept, true);
  // The first name of the pair seen is removed; the survivor then really has one link.
  assert.equal(r.removed.length, 1, JSON.stringify(r.removed));
  assert.match(r.removed[0], /^linked(-2)?\.txt:hard_link$/);
});

test('the self-test worker diagnostics carry the exit code in hex, the first 4 KB of each log, and the entry marker', opts, () => {
  const { ok, loader } = run('diag', scratch('diag'));
  assert.equal(ok.state, 'exited');
  assert.equal(ok.exitCode, 1);
  assert.equal(ok.exitCodeHex, '0x00000001');
  assert.equal(ok.stdout, '{"probe":1}');
  assert.equal(Buffer.byteLength(ok.stderr), 4096, 'stderr is capped at 4 KB');
  assert.equal(ok.managedEntryReached, true);
  assert.deepEqual(ok.access, { out: 'x' });
  assert.equal(loader.exitCodeHex, '0xC0000135', 'loader/NTSTATUS codes are readable');
  assert.equal(loader.stdout, null, 'a missing log is null, not an error');
  assert.equal(loader.stderr, '');
  assert.equal(loader.managedEntryReached, false, 'no marker: managed code never started');
  assert.equal(loader.access, null);
});

test('worker access is checked from the worker token, not the caller', opts, () => {
  const { r, gone } = run('access', scratch('access'));
  assert.deepEqual(r['in/probe-spec.json'], { exists: true, readable: true, error: 0 });
  assert.deepEqual(r.low, { exists: true, writable: true, error: 0 });
  assert.equal(r.medium.exists, true);
  assert.equal(r.medium.writable, false, 'the Low-integrity token cannot add files to a Medium-labelled directory the caller can write');
  assert.equal(r.medium.error, 5);
  assert.equal(r.missing.exists, false);
  assert.deepEqual(gone['in/probe-spec.json'], { exists: false, readable: false, error: 2 });
});

test('the contained probe runs in the AppContainer after in/ is sanitized, and reports', opts, () => {
  const { launcher } = build();
  spawnSync(build().harness, ['delete'], { windowsHide: true });
  try {
    assert.equal(spawnSync(build().harness, ['ensure'], { windowsHide: true }).status, 0);
    const r = run('probe', launcher, scratch('probe'));
    assert.equal(r.specSurvived, true, 'OpenForRun\'s sanitize no longer deletes in/probe-spec.json');
    assert.equal(r.worker.access['in/probe-spec.json'].readable, true, JSON.stringify(r.worker));
    assert.equal(r.worker.access.out.writable, true);
    assert.equal(r.worker.access.logs.writable, false, 'logs/ is never granted: the worker writes it only through inherited handles');
    assert.equal(r.worker.managedEntryReached, true, r.worker.stderr);
    assert.equal(r.worker.exitCodeHex, '0x00000000', JSON.stringify(r.worker));
    assert.equal(r.report, true, JSON.stringify(r.worker));
    assert.match(r.worker.stdout, /^\{"probe":"orbit-compute-contained"/);
  } finally {
    spawnSync(build().harness, ['delete'], { windowsHide: true });
  }
});

test('RunSelftest always records the worker diagnostics before deleting the job directory', () => {
  const text = readFileSync(source, 'utf8');
  const selftest = text.slice(text.indexOf('Dictionary<string, object> RunSelftest('));
  const fin = selftest.indexOf('finally');
  const worker = selftest.indexOf('result["worker"] = SelftestDiagnostics.Worker(', fin);
  assert.ok(worker > fin && worker < selftest.indexOf('Fs.DeleteTree(jobDir)', fin), 'captured in finally, before the job dir is deleted');
  assert.match(selftest, /WorkerAccess\.Probe\(h, Path\.Combine\(jobDir, "in", "probe-spec\.json"\)/);
  const main = text.slice(text.indexOf('case "--contained-probe":'));
  assert.ok(main.indexOf('SelftestDiagnostics.ProbeMarker') < main.indexOf('Convert.FromBase64String'), 'the marker is written before the spec is decoded');
  assert.match(text, /public const string Version = "1\.1\.([2-9]|\d\d)";/, 'at least 1.1.2');
});

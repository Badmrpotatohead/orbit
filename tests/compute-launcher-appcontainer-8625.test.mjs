// #8625: on ChrisPC the installed launcher's self-test failed with "worker process could not
// start: CreateProcessAsUser" (no code). Reproduced here without admin: CreateProcess with the
// SECURITY_CAPABILITIES attribute fails with ERROR_FILE_NOT_FOUND (2) until the AppContainer
// profile exists, and nothing created it. The service now creates it (as SYSTEM) before each
// AppContainer launch. This harness uses the caller's own restricted Low token instead of the
// worker logon (whose password only SYSTEM can read), with the same Job Object, handle list and
// AppContainer attributes as Boundary.Start. It creates and deletes the "Orbit.Compute.Worker"
// profile in the developer's own account only; the service's profile lives in SYSTEM's.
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

const HARNESS = `
using System; using System.IO; using System.Reflection; using System.Runtime.InteropServices; using System.Text;
using Orbit.Compute;
public static class AppContainerHarness {
  public static int Main(string[] a) {
    if (a[0] == "ensure") { Native.EnsureAppContainerProfile(); Console.WriteLine("ensured"); return 0; }
    if (a[0] == "delete") { Console.WriteLine("deleted 0x" + Native.DeleteAppContainerProfile(Constants.AppContainerName).ToString("x")); return 0; }
    string dir = a[1];
    Directory.CreateDirectory(Path.Combine(dir, "work")); Directory.CreateDirectory(Path.Combine(dir, "logs"));
    var flags = BindingFlags.NonPublic | BindingFlags.Static;
    var openLog = typeof(Boundary).GetMethod("OpenLog", flags); var openNul = typeof(Boundary).GetMethod("OpenNul", flags);
    IntPtr own;
    if (!Native.OpenProcessToken(Native.GetCurrentProcess(), Native.TOKEN_DUPLICATE | Native.TOKEN_QUERY | Native.TOKEN_ASSIGN_PRIMARY | Native.TOKEN_ADJUST_DEFAULT, out own)) throw Native.Last("OpenProcessToken");
    IntPtr token = Boundary.Restrict(own, true);
    IntPtr job = Boundary.CreateJob(1024L * 1024 * 1024, 8);
    IntPtr hOut = (IntPtr)openLog.Invoke(null, new object[] { Path.Combine(dir, "logs", "stdout.log") });
    IntPtr hErr = (IntPtr)openLog.Invoke(null, new object[] { Path.Combine(dir, "logs", "stderr.log") });
    IntPtr hIn = (IntPtr)openNul.Invoke(null, null);
    var si = new Native.STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
    si.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = hIn; si.StartupInfo.hStdOutput = hOut; si.StartupInfo.hStdError = hErr;
    IntPtr size = IntPtr.Zero;
    Native.InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
    IntPtr list = Marshal.AllocHGlobal(size);
    if (!Native.InitializeProcThreadAttributeList(list, 3, 0, ref size)) throw Native.Last("attribute list");
    si.lpAttributeList = list;
    var handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
    Marshal.WriteIntPtr(handles, 0, hIn); Marshal.WriteIntPtr(handles, IntPtr.Size, hOut); Marshal.WriteIntPtr(handles, IntPtr.Size * 2, hErr);
    if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) throw Native.Last("handle list");
    var jobs = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs, job);
    if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw Native.Last("job list");
    var caps = new Native.SECURITY_CAPABILITIES { AppContainerSid = Native.SidToNative(Native.AppContainerSid()), Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
    var pcaps = Marshal.AllocHGlobal(Marshal.SizeOf(caps)); Marshal.StructureToPtr(caps, pcaps, false);
    if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, pcaps, (IntPtr)Marshal.SizeOf(caps), IntPtr.Zero, IntPtr.Zero)) throw Native.Last("capabilities");
    var exe = Path.Combine(Environment.GetEnvironmentVariable("SystemRoot"), "System32", "whoami.exe");
    var env = Marshal.StringToHGlobalUni(Boundary.BuildEnvironment(dir, null, null));
    uint f = Native.CREATE_SUSPENDED | Native.CREATE_UNICODE_ENVIRONMENT | Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_NO_WINDOW | Native.BELOW_NORMAL_PRIORITY_CLASS;
    Native.PROCESS_INFORMATION pi;
    if (!Native.CreateProcessAsUserW(token, exe, new StringBuilder(Boundary.Quote(exe)), IntPtr.Zero, IntPtr.Zero, true, f, env, Path.Combine(dir, "work"), ref si, out pi)) {
      Console.WriteLine("launch-failed " + Native.Last("CreateProcessAsUser").Message); return 2;
    }
    bool inJob = Boundary.ActiveProcesses(job) >= 1;
    Native.ResumeThread(pi.hThread);
    Native.WaitForSingleObject(pi.hProcess, 30000);
    uint code; Native.GetExitCodeProcess(pi.hProcess, out code);
    Native.TerminateJobObject(job, 1);
    Console.WriteLine("launched inJob=" + inJob + " exit=" + code);
    return 0;
  }
}`;

test('the AppContainer launch works once the profile is ensured, and Boundary.Start ensures it',
  { skip: !canCompile && 'needs Windows and the .NET Framework compiler', timeout: 180_000 }, () => {
    mkdirSync(join(repo, '.orbit', 'tmp'), { recursive: true });
    const dir = mkdtempSync(join(repo, '.orbit', 'tmp', 'compute-appcontainer-8625-'));
    writeFileSync(join(dir, 'AppContainerHarness.cs'), HARNESS);
    const exe = join(dir, 'AppContainerHarness.exe');
    execFileSync(csc, ['-nologo', '-platform:x64', '-main:AppContainerHarness', `-out:${exe}`,
      '-r:System.Web.Extensions.dll', '-r:System.ServiceProcess.dll', '-r:System.Security.dll', '-r:Microsoft.CSharp.dll',
      '-r:System.Core.dll', source, join(dir, 'AppContainerHarness.cs')], { encoding: 'utf8', timeout: 120_000 });
    const run = (...args) => spawnSync(exe, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    // Job directories under %TEMP%: integrity labels cannot be set inside run worktrees.
    const jobDir = name => mkdtempSync(join(tmpdir(), `orbit-appcontainer-8625-${name}-`));
    try {
      run('delete');
      const before = run('launch', jobDir('before'));
      assert.match(before.stdout, /launch-failed CreateProcessAsUser failed with error 2 /,
        `control: without a profile the AppContainer launch fails, and the message carries its code: ${before.stdout}${before.stderr}`);
      assert.equal(run('ensure').stdout.trim(), 'ensured');
      assert.equal(run('ensure').stdout.trim(), 'ensured', 'ensuring an existing profile is not an error');
      const after = run('launch', jobDir('after'));
      assert.match(after.stdout, /launched inJob=True exit=0/, `${after.stdout}${after.stderr}`);
    } finally {
      run('delete');
    }

    const launcher = readFileSync(source, 'utf8');
    const start = launcher.slice(launcher.indexOf('public JobRecord Start('));
    const ensure = start.indexOf('Native.EnsureAppContainerProfile();');
    assert.ok(ensure > 0 && ensure < start.indexOf('Native.CreateProcessAsUserW('), 'Boundary.Start ensures the profile before it creates the process');
    assert.match(launcher, /protected override void OnStop\(\)[\s\S]*?DeleteAppContainerProfile\(Constants\.AppContainerName\)/);
  });

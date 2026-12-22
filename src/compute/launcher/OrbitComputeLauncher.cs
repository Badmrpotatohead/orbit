// Orbit compute launcher (Windows) — prompt #8621, shared compute delivery 1.
//
// A small LocalSystem service installed once, with admin consent, that starts
// Blender for Orbit inside an execution boundary meant to hold even when the
// Blender process (and every descendant) is fully hostile:
//
//   * a dedicated local worker account, never the owner's account;
//   * a restricted token (DISABLE_MAX_PRIVILEGE, admin groups deny-only) at Low
//     integrity, optionally wrapped in an AppContainer (LowBox) with no
//     capabilities, which also removes loopback and name resolution;
//   * a Job Object assigned at process creation: kill-on-close, memory cap,
//     below-normal priority, process count cap, UI limits, no breakaway;
//   * per-job directories whose ACLs grant the worker access only while that
//     job runs, re-ACLed to an explicit deny afterwards;
//   * a sanitized environment with TEMP/TMP inside the job;
//   * outbound network blocked for the worker SID by firewall rules the
//     launcher re-checks before every launch;
//   * a contained self-test that must pass before any launch is accepted.
//
// Every step fails closed: anything that cannot be established refuses the job
// with isolation_unavailable. Orbit talks to the launcher over a named pipe
// whose ACL admits only the owner and SYSTEM, with mutual HMAC authentication
// over a key only the owner and SYSTEM can read. The launch policy is fixed at
// install: one Blender executable, the bundled template scripts (hash pinned),
// and paths under the compute jobs root only.
//
// Build: csc.exe (.NET Framework 4.x, C# 5) — see install.ps1. Modes:
//   --service                 run as the Windows service (installed by install.ps1)
//   --install <json>          elevated: create worker account, rights, state, config
//   --uninstall               elevated: remove worker account, rights and state
//   --contained-probe <b64>   the self-test child; runs INSIDE the boundary
//   --contained-sleeper       a child the probe spawns to test process containment
//   --policy-selftest <json>  unprivileged: evaluate launch-policy cases, print verdicts
//   --dev-contain <b64>       unprivileged developer check: run the probe under a
//                             restricted, Low-integrity copy of the CALLER's token in
//                             a Job Object (no worker account; never used for jobs)

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace Orbit.Compute
{
    public static class Constants
    {
        public const string Version = "1.1.5";
        public const string ServiceName = "OrbitComputeLauncher";
        public const string PipeName = "orbit-compute-launcher";
        public const string WorkerAccount = "OrbitComputeWorker";
        public const string AppContainerName = "Orbit.Compute.Worker";
        public const string FirewallOutRule = "Orbit Compute Worker - block outbound";
        public const string FirewallInRule = "Orbit Compute Worker - block inbound";
        public const int MaxRequestBytes = 64 * 1024;
        public const int MaxParamsJsonBytes = 16 * 1024;
        public const int MaxTemplateRuntimeSec = 1800;
        public static readonly Regex JobIdRx = new Regex("^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$");
        public static string StateDir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "OrbitCompute"); }
        }
        public static string InstallDir
        {
            get { return Path.GetDirectoryName(typeof(Constants).Assembly.Location); }
        }
    }

    public class LauncherException : Exception
    {
        public readonly string Code;
        public LauncherException(string code, string message) : base(message) { Code = code; }
    }

    // ---------------------------------------------------------------- config

    public class TemplateEntry
    {
        public string Id;
        public string Script;          // file name under <install>\templates
        public List<string> Files;     // every file the template loads (script included)
        public Dictionary<string, string> Sha256; // file name -> hex
        public bool SelftestOnly;
        public int MaxRuntimeSec;
    }

    public class LauncherConfig
    {
        public string Version;
        public string OwnerSid;
        public string OwnerProfile;
        public string WorkerName;
        public string WorkerSid;
        public string BlenderExe;
        public string UnrealExe;
        public string JobsRoot;
        public string Layer;           // "appcontainer" (default) or "account"
        public int MemoryLimitMb;
        public int ActiveProcessLimit;
        public List<TemplateEntry> Templates;

        public static string PathOnDisk { get { return Path.Combine(Constants.StateDir, "config.json"); } }

        public static LauncherConfig Load()
        {
            var ser = new JavaScriptSerializer();
            var cfg = ser.Deserialize<LauncherConfig>(File.ReadAllText(PathOnDisk, Encoding.UTF8));
            if (cfg == null || string.IsNullOrEmpty(cfg.OwnerSid) || string.IsNullOrEmpty(cfg.WorkerSid)
                || string.IsNullOrEmpty(cfg.JobsRoot) || cfg.Templates == null || cfg.Templates.Count == 0
                || (cfg.Layer != "appcontainer" && cfg.Templates.Any(t => t.Id == "node.project@1"))
                || (string.IsNullOrEmpty(cfg.BlenderExe) && cfg.Templates.Any(t => t.Id != "node.project@1" && t.Id != "unreal.render_frame@1"))
                || (cfg.Templates.Any(t => t.Id == "unreal.render_frame@1") &&
                    (cfg.Layer != "appcontainer" || string.IsNullOrEmpty(cfg.UnrealExe))))
                throw new LauncherException("isolation_unavailable", "launcher config is incomplete");
            if (cfg.Layer != "appcontainer" && cfg.Layer != "account")
                throw new LauncherException("isolation_unavailable", "unknown worker layer");
            if (cfg.MemoryLimitMb <= 0) cfg.MemoryLimitMb = 16384;
            if (cfg.ActiveProcessLimit <= 0) cfg.ActiveProcessLimit = 8;
            return cfg;
        }

        public TemplateEntry FindTemplate(string id)
        {
            foreach (var t in Templates) if (t.Id == id) return t;
            return null;
        }
    }

    // ---------------------------------------------------------------- policy

    // Pure launch-policy checks, shared by the service and --policy-selftest.
    public static class Policy
    {
        public static string NormalizePath(string p)
        {
            if (string.IsNullOrEmpty(p)) throw new LauncherException("policy_violation", "empty path");
            if (p.IndexOf('\0') >= 0) throw new LauncherException("policy_violation", "NUL in path");
            if (p.StartsWith(@"\\?\") || p.StartsWith(@"\\.\") || p.StartsWith(@"\\"))
                throw new LauncherException("policy_violation", "device, UNC and verbatim paths are refused");
            if (!Path.IsPathRooted(p) || p.Length < 3 || p[1] != ':')
                throw new LauncherException("policy_violation", "path must be absolute with a drive letter");
            if (p.IndexOf(':', 2) >= 0) throw new LauncherException("policy_violation", "alternate data streams are refused");
            return Path.GetFullPath(p).TrimEnd('\\');
        }

        public static bool SamePath(string a, string b)
        {
            return string.Equals(NormalizePath(a), NormalizePath(b), StringComparison.OrdinalIgnoreCase);
        }

        public static void CheckJobId(string jobId, bool allowInternal)
        {
            if (jobId == null) throw new LauncherException("policy_violation", "jobId missing");
            if (allowInternal && jobId.StartsWith("_selftest-") && Constants.JobIdRx.IsMatch(jobId.Substring(10))) return;
            if (!Constants.JobIdRx.IsMatch(jobId)) throw new LauncherException("policy_violation", "jobId has an invalid form");
        }

        public static string JobDir(LauncherConfig cfg, string jobId)
        {
            var root = NormalizePath(cfg.JobsRoot);
            var dir = NormalizePath(Path.Combine(root, jobId));
            if (!dir.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase) || dir.Substring(root.Length + 1).Contains("\\"))
                throw new LauncherException("policy_violation", "job directory escapes the jobs root");
            return dir;
        }

        // argv excludes the executable. Accepted shapes, exactly:
        //   --factory-startup --disable-autoexec -b <jobs\id\in\scene.blend> --python <template script> -- <json>
        //   --factory-startup --disable-autoexec -b --python <template script> -- <json>        (no scene: probe)
        public static Dictionary<string, object> CheckLaunch(LauncherConfig cfg, string installDir, string jobId,
            string templateId, string executable, IList<string> argv, bool selftest)
        {
            CheckJobId(jobId, selftest);
            if (templateId == "node.project@1") {
                if (cfg.Layer != "appcontainer" || cfg.FindTemplate(templateId) == null || executable != null ||
                    argv == null || argv.Count != 2 || !SamePath(argv[0], Path.Combine(installDir, "templates", "node-worker.mjs")) ||
                    argv[1] == null || Encoding.UTF8.GetByteCount(argv[1]) > Constants.MaxParamsJsonBytes)
                    throw new LauncherException("policy_violation", "Node jobs require the installed AppContainer worker and one JSON object");
                var settings = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(argv[1]);
                if (settings == null) throw new LauncherException("policy_violation", "expected a job settings object");
                return settings;
            }
            if (templateId == "unreal.render_frame@1") {
                if (cfg.Layer != "appcontainer" || string.IsNullOrEmpty(cfg.UnrealExe) ||
                    cfg.FindTemplate(templateId) == null || executable != null || argv == null ||
                    argv.Count != 1 || argv[0] == null || Encoding.UTF8.GetByteCount(argv[0]) > Constants.MaxParamsJsonBytes)
                    throw new LauncherException("policy_violation", "Unreal requires a pinned AppContainer worker");
                Dictionary<string, object> request;
                try { request = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(argv[0]); }
                catch (Exception) { throw new LauncherException("policy_violation", "invalid Unreal JSON"); }
                if (request == null || (request.ContainsKey("probe") && (request.Count != 1 || !Equals(request["probe"], true))))
                    throw new LauncherException("policy_violation", "invalid Unreal settings");
                // Never forward caller strings to Unreal's command line. The
                // pinned worker validates the JSON as data inside the sandbox.
                return request;
            }
            if (executable != null && !SamePath(executable, cfg.BlenderExe))
                throw new LauncherException("policy_violation", "only the configured Blender executable may run");
            var t = cfg.FindTemplate(templateId ?? "");
            if (t == null) throw new LauncherException("policy_violation", "template is not in the launcher policy");
            if (t.SelftestOnly && !selftest) throw new LauncherException("policy_violation", "template is reserved for the self-test");
            if (argv == null || argv.Count < 6 || argv.Count > 8) throw new LauncherException("policy_violation", "argv has an unexpected shape");
            if (argv[0] != "--factory-startup" || argv[1] != "--disable-autoexec" || argv[2] != "-b")
                throw new LauncherException("policy_violation", "argv must start with --factory-startup --disable-autoexec -b");
            int i = 3;
            var jobDir = JobDir(cfg, jobId);
            bool hasScene = argv[3] != "--python";
            if ((templateId == "blender.bake@1" || templateId == "blender.render_animation@1" || templateId == "blender.export_model@1" || templateId == "blender.contact_sheet@1" || templateId == "blender.scene_check@1") && !hasScene)
                throw new LauncherException("policy_violation", "this template requires the job scene");
            if (hasScene)
            {
                if (!SamePath(argv[3], Path.Combine(jobDir, "in", "scene.blend")))
                    throw new LauncherException("policy_violation", "scene must be in/scene.blend of this job");
                i = 4;
            }
            if (argv.Count != i + 4) throw new LauncherException("policy_violation", "argv has an unexpected length");
            if (argv[i] != "--python") throw new LauncherException("policy_violation", "--python must follow the scene");
            var scriptPath = Path.Combine(installDir, "templates", t.Script);
            if (!SamePath(argv[i + 1], scriptPath)) throw new LauncherException("policy_violation", "script is not the bundled template script");
            if (argv[i + 2] != "--") throw new LauncherException("policy_violation", "params must follow --");
            var json = argv[i + 3];
            if (json == null || Encoding.UTF8.GetByteCount(json) > Constants.MaxParamsJsonBytes)
                throw new LauncherException("policy_violation", "params are missing or too large");
            Dictionary<string, object> parameters;
            try { parameters = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json); }
            catch (Exception) { throw new LauncherException("policy_violation", "params are not a JSON object"); }
            if (parameters == null) throw new LauncherException("policy_violation", "params are not a JSON object");
            if (!hasScene && !(parameters.ContainsKey("probe") && Equals(parameters["probe"], true)) && !selftest)
                throw new LauncherException("policy_violation", "only the capability probe may run without a scene");
            foreach (var key in new[] { "outDir", "inDir" })
            {
                if (!parameters.ContainsKey(key)) continue;
                var expected = Path.Combine(jobDir, key == "outDir" ? "out" : "in");
                var value = parameters[key] as string;
                if (value == null || !SamePath(value, expected))
                    throw new LauncherException("policy_violation", key + " must be this job's directory");
            }
            return parameters;
        }

        public static void CheckTemplateFiles(TemplateEntry t, string installDir)
        {
            foreach (var f in t.Files)
            {
                if (f.Contains("\\") || f.Contains("/") || f.Contains("..")) throw new LauncherException("isolation_unavailable", "template file name is invalid");
                var full = Path.Combine(installDir, "templates", f);
                string expected;
                if (!t.Sha256.TryGetValue(f, out expected)) throw new LauncherException("isolation_unavailable", "template file has no pinned hash");
                if (!File.Exists(full)) throw new LauncherException("isolation_unavailable", "template file is missing: " + f);
                string actual;
                using (var sha = SHA256.Create()) using (var s = File.OpenRead(full))
                    actual = BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
                if (!string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase))
                    throw new LauncherException("isolation_unavailable", "template file hash changed: " + f);
            }
        }
    }

    // ---------------------------------------------------------------- native

    public static class Native
    {
        public const uint GENERIC_ALL = 0x10000000;
        public const int LOGON32_LOGON_BATCH = 4;
        public const int LOGON32_PROVIDER_DEFAULT = 0;
        public const uint DISABLE_MAX_PRIVILEGE = 0x1;
        public const int TokenIntegrityLevel = 25;
        public const uint SE_GROUP_INTEGRITY = 0x20;
        public const uint CREATE_SUSPENDED = 0x4;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
        public const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint BELOW_NORMAL_PRIORITY_CLASS = 0x4000;
        public const int STARTF_USESTDHANDLES = 0x100;
        public static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x20002;
        public static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = (IntPtr)0x20009;
        public static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = (IntPtr)0x2000D;
        public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x8;
        public const uint JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x20;
        public const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x200;
        public const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        public const int JobObjectBasicAccountingInformation = 1;
        public const int JobObjectBasicUIRestrictions = 4;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint HANDLE_FLAG_INHERIT = 1;
        public const uint WAIT_OBJECT_0 = 0;
        public const uint PROCESS_TERMINATE = 0x1;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint SYNCHRONIZE = 0x100000;
        public const uint TOKEN_QUERY = 0x8;
        public const uint TOKEN_DUPLICATE = 0x2;
        public const uint TOKEN_ASSIGN_PRIMARY = 0x1;
        public const uint TOKEN_ADJUST_DEFAULT = 0x80;
        public const uint TOKEN_ADJUST_PRIVILEGES = 0x20;
        public const int LABEL_SECURITY_INFORMATION = 0x10;
        public const int SE_FILE_OBJECT = 1;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
            public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars;
            public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow;
            public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
            public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
            public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        {
            public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;
            public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

        [StructLayout(LayoutKind.Sequential)]
        public struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct USER_INFO_1
        {
            public string usri1_name; public string usri1_password; public uint usri1_password_age; public uint usri1_priv;
            public string usri1_home_dir; public string usri1_comment; public uint usri1_flags; public string usri1_script_path;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct LSA_UNICODE_STRING { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }

        [StructLayout(LayoutKind.Sequential)]
        public struct LSA_OBJECT_ATTRIBUTES
        {
            public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes;
            public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool LogonUserW(string user, string domain, string password, int type, int provider, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint disableCount, SID_AND_ATTRIBUTES[] disable,
            uint deleteCount, IntPtr deletePrivileges, uint restrictCount, IntPtr restrictSids, out IntPtr newToken);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        // #8633: the self-test checks job paths from the worker's own token (impersonated).
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr sa, int impersonationLevel, int tokenType, out IntPtr newToken);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool SetThreadToken(IntPtr thread, IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool RevertToSelf();
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateFileW")]
        public static extern IntPtr CreateFileForProbe(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool ConvertStringSidToSidW(string sid, out IntPtr psid);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, out uint size);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        public static extern uint SetNamedSecurityInfoW(string name, int type, int info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit,
            uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool LookupPrivilegeValueW(string system, [MarshalAs(UnmanagedType.LPWStr)] string name, out long luid);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, byte[] newState, int len, IntPtr prev, IntPtr retLen);
        [DllImport("advapi32.dll")]
        public static extern uint LsaOpenPolicy(IntPtr system, ref LSA_OBJECT_ATTRIBUTES attrs, uint access, out IntPtr handle);
        [DllImport("advapi32.dll")]
        public static extern uint LsaAddAccountRights(IntPtr policy, IntPtr sid, LSA_UNICODE_STRING[] rights, uint count);
        [DllImport("advapi32.dll")]
        public static extern uint LsaRemoveAccountRights(IntPtr policy, IntPtr sid, bool all, LSA_UNICODE_STRING[] rights, uint count);
        [DllImport("advapi32.dll")]
        public static extern uint LsaClose(IntPtr handle);
        [DllImport("advapi32.dll")]
        public static extern int LsaNtStatusToWinError(uint status);
        [DllImport("advapi32.dll")]
        public static extern IntPtr FreeSid(IntPtr sid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        public static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        public static extern int CreateAppContainerProfile(string name, string displayName, string description, IntPtr capabilities, int capabilityCount, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        public static extern int DeleteAppContainerProfile(string name);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr retLen);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
        [DllImport("kernel32.dll")]
        public static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr h, uint code);
        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")]
        public static extern IntPtr LocalFree(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateSymbolicLinkW(string link, string target, int flags);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateHardLinkW(string link, string target, IntPtr sa);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateWindowStationW(string name, int flags, uint access, ref SECURITY_ATTRIBUTES sa);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr devmode, int flags, uint access, ref SECURITY_ATTRIBUTES sa);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetProcessWindowStation();
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessWindowStation(IntPtr winsta);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseWindowStation(IntPtr winsta);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseDesktop(IntPtr desk);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern int NetUserAdd(string server, int level, ref USER_INFO_1 info, out int parmErr);
        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern int NetUserDel(string server, string user);

        // #8625: the message carries the error code; Win32Exception(code, text).Message is only
        // the text, so "worker process could not start: CreateProcessAsUser" hid why.
        public static Exception Last(string what)
        {
            int code = Marshal.GetLastWin32Error();
            return new Win32Exception(code, what + " failed with error " + code + " (" + new Win32Exception(code).Message + ")");
        }

        public static void EnablePrivileges(params string[] names)
        {
            IntPtr token;
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, out token)) throw Last("OpenProcessToken");
            try
            {
                foreach (var name in names)
                {
                    long luid;
                    if (!LookupPrivilegeValueW(null, name, out luid)) continue;
                    var buf = new byte[16];
                    BitConverter.GetBytes(1).CopyTo(buf, 0);
                    BitConverter.GetBytes(luid).CopyTo(buf, 4);
                    BitConverter.GetBytes(2).CopyTo(buf, 12); // SE_PRIVILEGE_ENABLED
                    AdjustTokenPrivileges(token, false, buf, buf.Length, IntPtr.Zero, IntPtr.Zero);
                }
            }
            finally { CloseHandle(token); }
        }

        public static IntPtr SidToNative(SecurityIdentifier sid)
        {
            var bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            var p = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, p, bytes.Length);
            return p;
        }

        // #8625: CreateProcess with SECURITY_CAPABILITIES fails with ERROR_FILE_NOT_FOUND (2) until
        // the AppContainer's profile exists, and nothing created it, so every appcontainer-layer
        // launch (the self-test included) failed. The profile is per caller: the service creates
        // it as SYSTEM before each launch. Idempotent; the service deletes it when it stops.
        public static void EnsureAppContainerProfile()
        {
            IntPtr sid;
            int hr = CreateAppContainerProfile(Constants.AppContainerName, "Orbit compute worker",
                "Runs Blender jobs for Orbit with no capabilities.", IntPtr.Zero, 0, out sid);
            if (hr == 0) { FreeSid(sid); return; }
            if (hr == unchecked((int)0x800700B7)) return; // HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)
            throw new LauncherException("isolation_unavailable", "cannot create the AppContainer profile (0x" + hr.ToString("x") + ")");
        }

        public static SecurityIdentifier AppContainerSid()
        {
            IntPtr psid;
            int hr = DeriveAppContainerSidFromAppContainerName(Constants.AppContainerName, out psid);
            if (hr != 0) throw new LauncherException("isolation_unavailable", "cannot derive the AppContainer SID (0x" + hr.ToString("x") + ")");
            try { return new SecurityIdentifier(psid); }
            finally { FreeSid(psid); }
        }

        public static SecurityIdentifier ProcessUser(int pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                IntPtr token;
                if (!OpenProcessToken(h, TOKEN_QUERY, out token)) return null;
                try { using (var id = new WindowsIdentity(token)) return id.User; }
                catch (Exception) { return null; }
                finally { CloseHandle(token); }
            }
            finally { CloseHandle(h); }
        }
    }

    // ---------------------------------------------------------------- filesystem

    public static class Fs
    {
        public static readonly SecurityIdentifier System = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        public static readonly SecurityIdentifier Admins = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        public static readonly SecurityIdentifier OwnerRights = new SecurityIdentifier("S-1-3-4");

        public const InheritanceFlags OICI = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;

        public class Grant
        {
            public SecurityIdentifier Sid; public FileSystemRights Rights; public bool Inherit; public bool Deny;
            public Grant(SecurityIdentifier sid, FileSystemRights rights, bool inherit, bool deny)
            { Sid = sid; Rights = rights; Inherit = inherit; Deny = deny; }
        }

        public static Grant Allow(SecurityIdentifier sid, FileSystemRights r) { return new Grant(sid, r, true, false); }
        public static Grant AllowHere(SecurityIdentifier sid, FileSystemRights r) { return new Grant(sid, r, false, false); }
        public static Grant DenyAll(SecurityIdentifier sid) { return new Grant(sid, FileSystemRights.FullControl, true, true); }

        // Replace a directory's DACL with exactly these entries, protected from
        // inheritance. SetNamedSecurityInfo propagates inheritable entries to
        // children that inherit; children with explicit DACLs are reset by
        // SanitizeTree, never trusted.
        public static void SetDirAcl(string path, params Grant[] grants)
        {
            var ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            foreach (var g in grants)
            {
                var rule = new FileSystemAccessRule(g.Sid, g.Rights, g.Inherit ? OICI : InheritanceFlags.None,
                    PropagationFlags.None, g.Deny ? AccessControlType.Deny : AccessControlType.Allow);
                ds.AddAccessRule(rule);
            }
            Directory.SetAccessControl(path, ds);
        }

        public static void SetLowLabel(string path)
        {
            IntPtr sd; uint size;
            if (!Native.ConvertStringSecurityDescriptorToSecurityDescriptorW("S:(ML;OICI;NW;;;LW)", 1, out sd, out size)) throw Native.Last("label SDDL");
            try
            {
                bool present, defaulted; IntPtr sacl;
                if (!Native.GetSecurityDescriptorSacl(sd, out present, out sacl, out defaulted)) throw Native.Last("GetSecurityDescriptorSacl");
                uint rc = Native.SetNamedSecurityInfoW(path, Native.SE_FILE_OBJECT, Native.LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
                if (rc != 0) throw new Win32Exception((int)rc, "SetNamedSecurityInfo(label) " + path);
            }
            finally { Native.LocalFree(sd); }
        }

        public static bool IsReparse(string path)
        {
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        }

        // Reset ownership and DACL of a regular entry so only inherited entries
        // apply. Never called on a reparse point (SetNamedSecurityInfo follows).
        static void ResetEntry(string path, bool isDir)
        {
            if (isDir)
            {
                var ds = new DirectorySecurity();
                ds.SetOwner(System);
                ds.SetAccessRuleProtection(false, false);
                Directory.SetAccessControl(path, ds);
            }
            else
            {
                var fsec = new FileSecurity();
                fsec.SetOwner(System);
                fsec.SetAccessRuleProtection(false, false);
                File.SetAccessControl(path, fsec);
                var attrs = File.GetAttributes(path);
                if ((attrs & FileAttributes.ReadOnly) != 0) File.SetAttributes(path, attrs & ~FileAttributes.ReadOnly);
            }
        }

        public class Entry
        {
            public string Name; public long Bytes; public string Kind; public bool Removed; public string Reason;
        }

        // Walk without following reparse points. Reparse points are removed
        // (the link, never its target); every other entry gets SYSTEM ownership
        // and an inherit-only DACL. Returns what was found.
        public static List<Entry> SanitizeTree(string root, string relBase, bool removeRegular)
        {
            var found = new List<Entry>();
            if (!Directory.Exists(root)) return found;
            foreach (var entry in Directory.GetFileSystemEntries(root))
            {
                var name = Path.GetFileName(entry);
                var rel = string.IsNullOrEmpty(relBase) ? name : relBase + "/" + name;
                FileAttributes attrs;
                try { attrs = File.GetAttributes(entry); } catch (Exception) { continue; }
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    found.Add(new Entry { Name = rel, Kind = isDir ? "reparse-directory" : "reparse-file", Removed = true, Reason = "reparse_point" });
                    try { if (isDir) Directory.Delete(entry, false); else File.Delete(entry); } catch (Exception) { }
                    continue;
                }
                try { ResetEntry(entry, isDir); } catch (Exception) { }
                if (isDir)
                {
                    found.Add(new Entry { Name = rel, Kind = "directory" });
                    found.AddRange(SanitizeTree(entry, rel, removeRegular));
                    if (removeRegular) { try { Directory.Delete(entry, false); } catch (Exception) { } }
                }
                else
                {
                    long len = 0; try { len = new FileInfo(entry).Length; } catch (Exception) { }
                    var e = new Entry { Name = rel, Kind = "file", Bytes = len };
                    int links = LinkCount(entry);
                    if (links != 1) { e.Removed = true; e.Reason = links > 1 ? "hard_link" : "unreadable"; e.Kind = "file"; }
                    if (e.Removed || removeRegular) { try { File.Delete(entry); } catch (Exception) { } }
                    found.Add(e);
                }
            }
            return found;
        }

        // #8633: FILETIME is two DWORDs (4-byte aligned). Declaring the times as `long`
        // 8-byte-aligned them, shifting every later field by 4, so Links read FileIndexHigh
        // (the NTFS sequence number, e.g. 0x1A0000): every regular file looked like a hard
        // link and SanitizeTree deleted it, including in/probe-spec.json before the worker
        // started. 52 bytes, Pack = 4, exactly as winbase.h lays it out.
        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        public struct BY_HANDLE_FILE_INFORMATION
        {
            public uint Attrs;
            public uint CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh;
            public uint Volume; public uint SizeHigh; public uint SizeLow; public uint Links; public uint IndexHigh; public uint IndexLow;
        }
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(IntPtr h, out BY_HANDLE_FILE_INFORMATION info);

        public static int LinkCount(string path)
        {
            // FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, no access rights needed.
            IntPtr h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x00200000 | 0x02000000, IntPtr.Zero);
            if (h == new IntPtr(-1)) return -1;
            try
            {
                BY_HANDLE_FILE_INFORMATION info;
                if (!GetFileInformationByHandle(h, out info)) return -1;
                return (int)info.Links;
            }
            finally { Native.CloseHandle(h); }
        }

        public static void DeleteTree(string path)
        {
            if (!Directory.Exists(path)) return;
            SanitizeTree(path, "", true);
            try { Directory.Delete(path, false); } catch (Exception) { }
        }
    }

    // ---------------------------------------------------------------- jobs

    public class JobRecord
    {
        public string JobId;
        public string State;           // prepared, running, exited, cancelled, timed_out, failed
        public string Template;
        public IntPtr Job = IntPtr.Zero;
        public IntPtr Process = IntPtr.Zero;
        public int Pid;
        public uint ExitCode;
        public DateTime StartedUtc;
        public DateTime? EndedUtc;
        public Timer Deadline;
        public List<Fs.Entry> OutListing;
        public string Error;
        public bool Sanitized;
        public int WorkerProcessesAfter = -1;
        public bool Selftest;
        public Dictionary<string, object> WorkerAccess;   // #8633: self-test only, probed before the worker resumes
        public bool Sealed;
    }

    public class Boundary
    {
        readonly LauncherConfig cfg;
        readonly SecurityIdentifier ownerSid;
        readonly SecurityIdentifier workerSid;
        readonly SecurityIdentifier containerSid;   // null for layer "account"
        readonly object desktopLock = new object();

        public Boundary(LauncherConfig cfg)
        {
            this.cfg = cfg;
            ownerSid = new SecurityIdentifier(cfg.OwnerSid);
            workerSid = new SecurityIdentifier(cfg.WorkerSid);
            containerSid = cfg.Layer == "appcontainer" ? Native.AppContainerSid() : null;
        }

        public SecurityIdentifier WorkerSid { get { return workerSid; } }

        Fs.Grant[] Base(params Fs.Grant[] extra)
        {
            var list = new List<Fs.Grant> {
                Fs.Allow(Fs.System, FileSystemRights.FullControl),
                Fs.Allow(Fs.Admins, FileSystemRights.FullControl),
                Fs.Allow(Fs.OwnerRights, FileSystemRights.Synchronize),
            };
            list.AddRange(extra);
            return list.ToArray();
        }

        IEnumerable<SecurityIdentifier> WorkerPrincipals()
        {
            yield return workerSid;
            if (containerSid != null) yield return containerSid;
        }

        public void EnsureRoot()
        {
            Directory.CreateDirectory(cfg.JobsRoot);
            var grants = new List<Fs.Grant>(Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
            foreach (var w in WorkerPrincipals()) grants.Add(Fs.AllowHere(w, FileSystemRights.Traverse | FileSystemRights.Synchronize));
            Fs.SetDirAcl(cfg.JobsRoot, grants.ToArray());
        }

        public string Prepare(string jobId)
        {
            var dir = Policy.JobDir(cfg, jobId);
            if (Directory.Exists(dir)) throw new LauncherException("job_exists", "job directory already exists");
            Directory.CreateDirectory(dir);
            foreach (var sub in new[] { "in", "work", "out", "tmp", "logs" }) Directory.CreateDirectory(Path.Combine(dir, sub));
            Fs.SetDirAcl(dir, Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
            Fs.SetDirAcl(Path.Combine(dir, "in"), Base(Fs.Allow(ownerSid, FileSystemRights.Modify | FileSystemRights.Synchronize)));
            foreach (var sub in new[] { "work", "out", "tmp", "logs" })
                Fs.SetDirAcl(Path.Combine(dir, sub), Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
            return dir;
        }

        // #8622: in/ read-only for the owner (SYSTEM and Administrators keep
        // full control); the worker gets nothing until OpenForRun.
        public List<Fs.Entry> SealInputs(string dir)
        {
            var input = Path.Combine(dir, "in");
            Fs.SetDirAcl(input, Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
            return Fs.SanitizeTree(input, "", false);
        }

        // Grant the worker exactly this job, for this run. in/ becomes read-only
        // for everyone but SYSTEM and Administrators.
        public void OpenForRun(string dir)
        {
            var job = new List<Fs.Grant>(Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
            foreach (var w in WorkerPrincipals()) job.Add(Fs.AllowHere(w, FileSystemRights.ReadAndExecute));
            Fs.SetDirAcl(dir, job.ToArray());
            var input = new List<Fs.Grant>(Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
            foreach (var w in WorkerPrincipals()) input.Add(Fs.Allow(w, FileSystemRights.ReadAndExecute));
            Fs.SetDirAcl(Path.Combine(dir, "in"), input.ToArray());
            Fs.SanitizeTree(Path.Combine(dir, "in"), "", false);
            foreach (var sub in new[] { "work", "out", "tmp" })
            {
                var p = Path.Combine(dir, sub);
                var g = new List<Fs.Grant>(Base(Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute)));
                foreach (var w in WorkerPrincipals()) g.Add(Fs.Allow(w, FileSystemRights.Modify | FileSystemRights.Synchronize));
                Fs.SetDirAcl(p, g.ToArray());
                Fs.SetLowLabel(p);
            }
            foreach (var sub in new[] { "appdata", "localappdata", "home" }) Directory.CreateDirectory(Path.Combine(dir, "tmp", sub));
        }

        // After the process tree is gone: work/ and tmp/ are deleted, out/ is
        // sanitized (links removed, ownership and DACLs reset), and the whole
        // job directory denies the worker explicitly.
        public List<Fs.Entry> CloseAfterRun(string dir)
        {
            var deny = new List<Fs.Grant>();
            foreach (var w in WorkerPrincipals()) deny.Add(Fs.DenyAll(w));
            var denyArr = deny.ToArray();
            Fs.SetDirAcl(dir, Base(Concat(denyArr, Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute))));
            // #8636: out/ is sanitized BEFORE work/ and tmp/ are deleted. A worker can hard-link
            // out/x to a file it made in work/; deleting work/ first left x with one link, so it
            // passed as a regular file (masked until 1.1.2 by the LinkCount bug, which removed
            // every file).
            var outDir = Path.Combine(dir, "out");
            List<Fs.Entry> listing = new List<Fs.Entry>();
            if (Directory.Exists(outDir))
            {
                Fs.SetDirAcl(outDir, Base(Concat(denyArr, Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute))));
                listing = Fs.SanitizeTree(outDir, "", false);
                Fs.SetDirAcl(outDir, Base(Concat(denyArr, Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute))));
            }
            Fs.DeleteTree(Path.Combine(dir, "work"));
            Fs.DeleteTree(Path.Combine(dir, "tmp"));
            foreach (var sub in new[] { "in", "logs" })
            {
                var p = Path.Combine(dir, sub);
                if (Directory.Exists(p)) Fs.SetDirAcl(p, Base(Concat(denyArr, Fs.Allow(ownerSid, FileSystemRights.ReadAndExecute))));
            }
            return listing;
        }

        static Fs.Grant[] Concat(Fs.Grant[] a, params Fs.Grant[] b)
        {
            var l = new List<Fs.Grant>(a); l.AddRange(b); return l.ToArray();
        }

        // ---- firewall: must exist, be enabled, block, and name the worker SID.
        public void CheckFirewall()
        {
            Type t = Type.GetTypeFromProgID("HNetCfg.FwPolicy2");
            if (t == null) throw new LauncherException("isolation_unavailable", "Windows Firewall policy is unavailable");
            dynamic fw = Activator.CreateInstance(t);
            int current = fw.CurrentProfileTypes;
            foreach (int profile in new[] { 1, 2, 4 })
            {
                if ((current & profile) == 0) continue;
                bool enabled = fw.FirewallEnabled[profile];
                if (!enabled) throw new LauncherException("isolation_unavailable", "Windows Firewall is off for an active profile");
            }
            bool outOk = false, inOk = false;
            foreach (dynamic rule in fw.Rules)
            {
                string name = rule.Name;
                if (name != Constants.FirewallOutRule && name != Constants.FirewallInRule) continue;
                bool enabled = rule.Enabled; int action = rule.Action; int direction = rule.Direction; int profiles = rule.Profiles;
                string users = null;
                try { users = rule.LocalUserAuthorizedList; } catch (Exception) { }
                bool ok = enabled && action == 0 && (profiles & 0x7) == 0x7 && users != null
                    && users.IndexOf(workerSid.Value, StringComparison.OrdinalIgnoreCase) >= 0;
                if (name == Constants.FirewallOutRule && direction == 2 && ok) outOk = true;
                if (name == Constants.FirewallInRule && direction == 1 && ok) inOk = true;
            }
            if (!outOk || !inOk) throw new LauncherException("isolation_unavailable", "worker firewall rules are missing, disabled or changed");
        }

        // ---- worker process sweep: kill every process running as the worker.
        public int SweepWorkerProcesses()
        {
            int remaining = 0;
            for (int pass = 0; pass < 3; pass++)
            {
                remaining = 0;
                foreach (var p in Process.GetProcesses())
                {
                    try
                    {
                        if (p.Id <= 4) continue;
                        var user = Native.ProcessUser(p.Id);
                        if (user == null || user != workerSid) continue;
                        remaining++;
                        IntPtr h = Native.OpenProcess(Native.PROCESS_TERMINATE | Native.SYNCHRONIZE, false, p.Id);
                        if (h != IntPtr.Zero)
                        {
                            Native.TerminateProcess(h, 0xC0DE);
                            Native.WaitForSingleObject(h, 2000);
                            Native.CloseHandle(h);
                        }
                    }
                    catch (Exception) { }
                    finally { p.Dispose(); }
                }
                if (remaining == 0) break;
                Thread.Sleep(250);
            }
            return CountWorkerProcesses();
        }

        public int CountWorkerProcesses()
        {
            int n = 0;
            foreach (var p in Process.GetProcesses())
            {
                try { if (p.Id > 4 && Native.ProcessUser(p.Id) == workerSid) n++; }
                catch (Exception) { }
                finally { p.Dispose(); }
            }
            return n;
        }

        // ---- token
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct ProfileInfo {
            public int Size, Flags;
            public string UserName, ProfilePath, DefaultPath, ServerName, PolicyPath;
            public IntPtr Profile;
        }
        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool LoadUserProfileW(IntPtr token, ref ProfileInfo info);
        [DllImport("userenv.dll", SetLastError = true)]
        static extern bool UnloadUserProfile(IntPtr token, IntPtr profile);

        IntPtr WorkerToken(bool unreal, out Action releaseProfile)
        {
            releaseProfile = null;
            var secretPath = Path.Combine(Constants.StateDir, "worker.secret");
            string password;
            try
            {
                var raw = ProtectedData.Unprotect(File.ReadAllBytes(secretPath), Encoding.UTF8.GetBytes("orbit-compute-worker"), DataProtectionScope.LocalMachine);
                password = Encoding.UTF8.GetString(raw);
            }
            catch (Exception e) { throw new LauncherException("isolation_unavailable", "worker credential is unreadable: " + e.Message); }
            IntPtr logon;
            if (!Native.LogonUserW(cfg.WorkerName, ".", password, Native.LOGON32_LOGON_BATCH, Native.LOGON32_PROVIDER_DEFAULT, out logon))
                throw new LauncherException("isolation_unavailable", "worker logon failed: " + Native.Last("LogonUser").Message);
            try
            {
                using (var id = new WindowsIdentity(logon))
                {
                    if (id.User != workerSid) throw new LauncherException("isolation_unavailable", "logon returned a different account");
                    if (id.User.Value == cfg.OwnerSid) throw new LauncherException("isolation_unavailable", "worker is the owner");
                }
                if (unreal) {
                    var info = new ProfileInfo { Size = Marshal.SizeOf(typeof(ProfileInfo)), Flags = 1, UserName = cfg.WorkerName };
                    if (!LoadUserProfileW(logon, ref info))
                        throw new LauncherException("isolation_unavailable", Native.Last("loading Unreal worker profile").Message);
                    var profileToken = logon;
                    var profile = info.Profile;
                    releaseProfile = () => { try { UnloadUserProfile(profileToken, profile); } finally { Native.CloseHandle(profileToken); } };
                    // Perform all key creation and ACL changes with the worker's own authority.
                    using (WindowsIdentity.Impersonate(logon))
                    using (var key = Microsoft.Win32.Registry.Users.CreateSubKey(workerSid.Value + @"\Software\Epic Games\Unreal Engine\Identifiers")) {
                        if (key.GetValue("MachineId") == null) key.SetValue("MachineId", Guid.NewGuid().ToString("N"));
                        var acl = key.GetAccessControl();
                        acl.AddAccessRule(new RegistryAccessRule(containerSid, RegistryRights.ReadKey, AccessControlType.Allow));
                        key.SetAccessControl(acl);
                    }
                }
                return Restrict(logon, true);
            }
            catch {
                if (releaseProfile != null) { releaseProfile(); logon = IntPtr.Zero; releaseProfile = null; }
                throw;
            }
            finally { if (releaseProfile == null && logon != IntPtr.Zero) Native.CloseHandle(logon); }
        }

        // DISABLE_MAX_PRIVILEGE (only SeChangeNotify remains), admin-ish groups
        // deny-only, Low integrity.
        public static IntPtr Restrict(IntPtr source, bool low)
        {
            var disable = new[] { "S-1-5-32-544", "S-1-5-114", "S-1-5-32-547", "S-1-5-32-551", "S-1-5-32-549", "S-1-5-32-548" };
            var arr = new Native.SID_AND_ATTRIBUTES[disable.Length];
            var allocated = new List<IntPtr>();
            try
            {
                for (int i = 0; i < disable.Length; i++)
                {
                    var p = Native.SidToNative(new SecurityIdentifier(disable[i]));
                    allocated.Add(p);
                    arr[i].Sid = p;
                }
                IntPtr restricted;
                if (!Native.CreateRestrictedToken(source, Native.DISABLE_MAX_PRIVILEGE, (uint)arr.Length, arr, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted))
                    throw new LauncherException("isolation_unavailable", "CreateRestrictedToken failed: " + Native.Last("CreateRestrictedToken").Message);
                if (low)
                {
                    var lowSid = Native.SidToNative(new SecurityIdentifier("S-1-16-4096"));
                    allocated.Add(lowSid);
                    var tml = new Native.TOKEN_MANDATORY_LABEL();
                    tml.Label.Sid = lowSid;
                    tml.Label.Attributes = Native.SE_GROUP_INTEGRITY;
                    int size = Marshal.SizeOf(tml) + new SecurityIdentifier("S-1-16-4096").BinaryLength;
                    var buf = Marshal.AllocHGlobal(size);
                    try
                    {
                        Marshal.StructureToPtr(tml, buf, false);
                        if (!Native.SetTokenInformation(restricted, Native.TokenIntegrityLevel, buf, size))
                        {
                            var err = Native.Last("SetTokenInformation(integrity)").Message;
                            Native.CloseHandle(restricted);
                            throw new LauncherException("isolation_unavailable", "cannot lower token integrity: " + err);
                        }
                    }
                    finally { Marshal.FreeHGlobal(buf); }
                }
                return restricted;
            }
            finally { foreach (var p in allocated) Marshal.FreeHGlobal(p); }
        }

        // ---- job object
        public static IntPtr CreateJob(long memoryBytes, uint activeProcessLimit)
        {
            IntPtr job = Native.CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new LauncherException("isolation_unavailable", "CreateJobObject failed");
            var info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | Native.JOB_OBJECT_LIMIT_JOB_MEMORY
                | Native.JOB_OBJECT_LIMIT_PRIORITY_CLASS | Native.JOB_OBJECT_LIMIT_ACTIVE_PROCESS | Native.JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            info.BasicLimitInformation.PriorityClass = Native.BELOW_NORMAL_PRIORITY_CLASS;
            info.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit;
            info.JobMemoryLimit = new UIntPtr((ulong)memoryBytes);
            int size = Marshal.SizeOf(info);
            var p = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(info, p, false);
                if (!Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, p, size))
                { Native.CloseHandle(job); throw new LauncherException("isolation_unavailable", "job limits could not be set"); }
            }
            finally { Marshal.FreeHGlobal(p); }
            var ui = Marshal.AllocHGlobal(4);
            try
            {
                Marshal.WriteInt32(ui, 0xFF);
                if (!Native.SetInformationJobObject(job, Native.JobObjectBasicUIRestrictions, ui, 4))
                { Native.CloseHandle(job); throw new LauncherException("isolation_unavailable", "job UI limits could not be set"); }
            }
            finally { Marshal.FreeHGlobal(ui); }
            return job;
        }

        public static uint ActiveProcesses(IntPtr job)
        {
            int size = Marshal.SizeOf(typeof(Native.JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
            var p = Marshal.AllocHGlobal(size);
            try
            {
                if (!Native.QueryInformationJobObject(job, Native.JobObjectBasicAccountingInformation, p, size, IntPtr.Zero)) return 0;
                return ((Native.JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(p, typeof(Native.JOBOBJECT_BASIC_ACCOUNTING_INFORMATION))).ActiveProcesses;
            }
            finally { Marshal.FreeHGlobal(p); }
        }

        public static string BuildEnvironment(string jobDir, string blenderDir, int? gpuIndex, bool unreal = false)
        {
            var tmp = Path.Combine(jobDir, "tmp");
            var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var windir = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
            env["SystemRoot"] = windir;
            env["windir"] = windir;
            env["SystemDrive"] = windir.Substring(0, 2);
            env["PATH"] = Path.Combine(windir, "System32") + ";" + windir + (blenderDir != null ? ";" + blenderDir : "");
            env["PATHEXT"] = ".COM;.EXE";
            env["NUMBER_OF_PROCESSORS"] = Environment.ProcessorCount.ToString();
            env["PROCESSOR_ARCHITECTURE"] = Environment.Is64BitOperatingSystem ? "AMD64" : "x86";
            env["OS"] = "Windows_NT";
            env["TEMP"] = tmp; env["TMP"] = tmp; env["TMPDIR"] = tmp;
            env["USERPROFILE"] = Path.Combine(tmp, "home"); env["HOME"] = Path.Combine(tmp, "home");
            env["APPDATA"] = Path.Combine(tmp, "appdata"); env["LOCALAPPDATA"] = Path.Combine(tmp, "localappdata");
            env["BLENDER_USER_RESOURCES"] = Path.Combine(tmp, "blender");
            env["CUDA_CACHE_PATH"] = Path.Combine(tmp, "cuda-cache");
            env["PYTHONNOUSERSITE"] = "1";
            env["PYTHONDONTWRITEBYTECODE"] = "1";
            // Rendering installed content does not require UBT to discover development SDKs.
            if (unreal) env["UE_SKIP_UBT_SDK_SETUP"] = "1";
            if (gpuIndex.HasValue) env["CUDA_VISIBLE_DEVICES"] = gpuIndex.Value.ToString();
            var sb = new StringBuilder();
            foreach (var kv in env) sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            sb.Append('\0');
            return sb.ToString();
        }

        public static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
            var sb = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { backslashes++; continue; }
                if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; continue; }
                sb.Append('\\', backslashes); backslashes = 0; sb.Append(c);
            }
            sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        // Start exe+argv as the restricted worker inside a fresh Job Object. The
        // process is created suspended AND assigned via the job list attribute,
        // so no instruction runs outside the job.
        public JobRecord Start(string jobId, string jobDir, string exe, IList<string> argv, int? gpuIndex, int maxRuntimeSec, Action<JobRecord> onExit,
            Func<IntPtr, Dictionary<string, object>> beforeResume = null)
        {
            bool unreal = containerSid != null && String.Equals(exe, cfg.UnrealExe, StringComparison.OrdinalIgnoreCase);
            Action releaseProfile;
            IntPtr token = WorkerToken(unreal, out releaseProfile);
            IntPtr job = IntPtr.Zero, attrList = IntPtr.Zero, winsta = IntPtr.Zero, desk = IntPtr.Zero;
            IntPtr hOut = IntPtr.Zero, hErr = IntPtr.Zero, hIn = IntPtr.Zero;
            var allocated = new List<IntPtr>();
            var pi = new Native.PROCESS_INFORMATION();
            bool started = false;
            try
            {
                job = CreateJob((long)cfg.MemoryLimitMb * 1024 * 1024, (uint)cfg.ActiveProcessLimit);
                string desktopName = CreateDesktopFor(jobId, out winsta, out desk);
                hOut = OpenLog(Path.Combine(jobDir, "logs", "stdout.log"));
                hErr = OpenLog(Path.Combine(jobDir, "logs", "stderr.log"));
                hIn = OpenNul();

                var si = new Native.STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
                si.StartupInfo.lpDesktop = desktopName;
                si.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
                si.StartupInfo.hStdInput = hIn; si.StartupInfo.hStdOutput = hOut; si.StartupInfo.hStdError = hErr;

                int attrCount = containerSid != null ? 3 : 2;
                IntPtr size = IntPtr.Zero;
                Native.InitializeProcThreadAttributeList(IntPtr.Zero, attrCount, 0, ref size);
                attrList = Marshal.AllocHGlobal(size);
                if (!Native.InitializeProcThreadAttributeList(attrList, attrCount, 0, ref size)) throw new LauncherException("isolation_unavailable", "attribute list failed");
                si.lpAttributeList = attrList;

                var handles = Marshal.AllocHGlobal(IntPtr.Size * 3); allocated.Add(handles);
                Marshal.WriteIntPtr(handles, 0, hIn); Marshal.WriteIntPtr(handles, IntPtr.Size, hOut); Marshal.WriteIntPtr(handles, IntPtr.Size * 2, hErr);
                if (!Native.UpdateProcThreadAttribute(attrList, 0, Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero))
                    throw new LauncherException("isolation_unavailable", "handle list attribute failed");
                var jobs = Marshal.AllocHGlobal(IntPtr.Size); allocated.Add(jobs);
                Marshal.WriteIntPtr(jobs, job);
                if (!Native.UpdateProcThreadAttribute(attrList, 0, Native.PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                    throw new LauncherException("isolation_unavailable", "job list attribute failed");
                if (containerSid != null)
                {
                    Native.EnsureAppContainerProfile();
                    var psid = Native.SidToNative(containerSid); allocated.Add(psid);
                    var caps = new Native.SECURITY_CAPABILITIES { AppContainerSid = psid, Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
                    var pcaps = Marshal.AllocHGlobal(Marshal.SizeOf(caps)); allocated.Add(pcaps);
                    Marshal.StructureToPtr(caps, pcaps, false);
                    if (!Native.UpdateProcThreadAttribute(attrList, 0, Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, pcaps, (IntPtr)Marshal.SizeOf(caps), IntPtr.Zero, IntPtr.Zero))
                        throw new LauncherException("isolation_unavailable", "AppContainer attribute failed");
                }

                var cmd = new StringBuilder(Quote(exe));
                foreach (var a in argv) cmd.Append(' ').Append(Quote(a));
                var envStr = BuildEnvironment(jobDir, Path.GetDirectoryName(exe), gpuIndex, unreal);
                var envPtr = Marshal.StringToHGlobalUni(envStr); allocated.Add(envPtr);
                uint flags = Native.CREATE_SUSPENDED | Native.CREATE_UNICODE_ENVIRONMENT | Native.EXTENDED_STARTUPINFO_PRESENT
                    | Native.CREATE_NO_WINDOW | Native.BELOW_NORMAL_PRIORITY_CLASS;
                if (!Native.CreateProcessAsUserW(token, exe, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, Path.Combine(jobDir, "work"), ref si, out pi))
                    throw new LauncherException("isolation_unavailable", "worker process could not start: " + Native.Last("CreateProcessAsUser").Message);
                started = true;
                if (ActiveProcesses(job) < 1)
                {
                    Native.TerminateProcess(pi.hProcess, 1);
                    throw new LauncherException("isolation_unavailable", "worker process is not inside its Job Object");
                }
                var user = Native.ProcessUser(pi.dwProcessId);
                if (user == null || user != workerSid)
                {
                    Native.TerminateJobObject(job, 1);
                    throw new LauncherException("isolation_unavailable", "worker process runs as an unexpected account");
                }
                Dictionary<string, object> access = null;
                if (beforeResume != null) { try { access = beforeResume(pi.hProcess); } catch (Exception e) { access = new Dictionary<string, object> { { "error", e.Message } }; } }
                Native.ResumeThread(pi.hThread);
                Native.CloseHandle(pi.hThread);
                var rec = new JobRecord { JobId = jobId, State = "running", Job = job, Process = pi.hProcess, Pid = pi.dwProcessId, StartedUtc = DateTime.UtcNow, WorkerAccess = access };
                job = IntPtr.Zero; // owned by the record now
                var capturedWinsta = winsta; var capturedDesk = desk;
                winsta = IntPtr.Zero; desk = IntPtr.Zero;
                rec.Deadline = new Timer(_ => { lock (rec) { if (rec.State == "running") { rec.State = "timed_out"; Native.TerminateJobObject(rec.Job, 0xDEAD); } } },
                    null, (long)maxRuntimeSec * 1000, Timeout.Infinite);
                var finishedProfile = releaseProfile;
                var waiter = new Thread(() =>
                {
                    Native.WaitForSingleObject(rec.Process, 0xFFFFFFFF);
                    uint code; Native.GetExitCodeProcess(rec.Process, out code);
                    // The job's descendants die with the job, not with the first process.
                    Native.TerminateJobObject(rec.Job, 0xC0DE);
                    lock (rec)
                    {
                        rec.ExitCode = code;
                        rec.EndedUtc = DateTime.UtcNow;
                        if (rec.State == "running") rec.State = "exited";
                    }
                    if (rec.Deadline != null) rec.Deadline.Dispose();
                    try { Native.CloseDesktop(capturedDesk); Native.CloseWindowStation(capturedWinsta); } catch (Exception) { }
                    try { onExit(rec); } finally { if (finishedProfile != null) finishedProfile(); }
                });
                waiter.IsBackground = true;
                waiter.Start();
                releaseProfile = null;
                return rec;
            }
            catch (Exception)
            {
                if (started && job != IntPtr.Zero) Native.TerminateJobObject(job, 1);
                if (pi.hThread != IntPtr.Zero && !started) Native.CloseHandle(pi.hThread);
                throw;
            }
            finally
            {
                if (attrList != IntPtr.Zero) { Native.DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
                foreach (var p in allocated) Marshal.FreeHGlobal(p);
                Native.CloseHandle(token);
                if (releaseProfile != null) releaseProfile();
                if (hOut != IntPtr.Zero) Native.CloseHandle(hOut);
                if (hErr != IntPtr.Zero) Native.CloseHandle(hErr);
                if (hIn != IntPtr.Zero) Native.CloseHandle(hIn);
                if (job != IntPtr.Zero) Native.CloseHandle(job);
                if (desk != IntPtr.Zero) Native.CloseDesktop(desk);
                if (winsta != IntPtr.Zero) Native.CloseWindowStation(winsta);
            }
        }

        string CreateDesktopFor(string jobId, out IntPtr winsta, out IntPtr desk)
        {
            var name = "OrbitCompute-" + Guid.NewGuid().ToString("N").Substring(0, 12);
            var sddl = "D:(A;;GA;;;SY)(A;;GA;;;" + workerSid.Value + ")" + (containerSid != null ? "(A;;GA;;;" + containerSid.Value + ")" : "") + "S:(ML;;NW;;;LW)";
            IntPtr sd; uint sdSize;
            if (!Native.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, out sdSize)) throw new LauncherException("isolation_unavailable", "desktop SDDL failed");
            try
            {
                var sa = new Native.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)), lpSecurityDescriptor = sd, bInheritHandle = 0 };
                lock (desktopLock)
                {
                    winsta = Native.CreateWindowStationW(name, 0, Native.GENERIC_ALL, ref sa);
                    if (winsta == IntPtr.Zero) throw new LauncherException("isolation_unavailable", "window station could not be created: " + Native.Last("CreateWindowStation").Message);
                    IntPtr old = Native.GetProcessWindowStation();
                    if (!Native.SetProcessWindowStation(winsta)) throw new LauncherException("isolation_unavailable", "window station switch failed");
                    string deskError = null;
                    try
                    {
                        desk = Native.CreateDesktopW("Default", IntPtr.Zero, IntPtr.Zero, 0, Native.GENERIC_ALL, ref sa);
                        if (desk == IntPtr.Zero) deskError = Native.Last("CreateDesktop").Message;
                    }
                    finally { Native.SetProcessWindowStation(old); }
                    if (desk == IntPtr.Zero) throw new LauncherException("isolation_unavailable", "desktop could not be created: " + deskError);
                }
                return name + "\\Default";
            }
            finally { Native.LocalFree(sd); }
        }

        static IntPtr OpenLog(string path)
        {
            var fs = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read);
            var h = fs.SafeFileHandle.DangerousGetHandle();
            IntPtr dup;
            if (!DuplicateHandle(Native.GetCurrentProcess(), h, Native.GetCurrentProcess(), out dup, 0, true, 2))
            { fs.Dispose(); throw new LauncherException("isolation_unavailable", "log handle failed"); }
            fs.Dispose();
            return dup;
        }

        static IntPtr OpenNul()
        {
            var fs = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(CreateFileNul(), true), FileAccess.Read);
            var h = fs.SafeFileHandle.DangerousGetHandle();
            IntPtr dup;
            if (!DuplicateHandle(Native.GetCurrentProcess(), h, Native.GetCurrentProcess(), out dup, 0, true, 2))
            { fs.Dispose(); throw new LauncherException("isolation_unavailable", "NUL handle failed"); }
            fs.Dispose();
            return dup;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateFileW")]
        static extern IntPtr CreateFileRaw(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
        static IntPtr CreateFileNul() { return CreateFileRaw("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool DuplicateHandle(IntPtr srcProc, IntPtr src, IntPtr dstProc, out IntPtr dst, uint access, bool inherit, uint options);
    }

    // ---------------------------------------------------------------- service core

    public class Launcher
    {
        readonly object gate = new object();
        LauncherConfig cfg;
        Boundary boundary;
        readonly Dictionary<string, JobRecord> jobs = new Dictionary<string, JobRecord>();
        JobRecord active;
        Dictionary<string, object> selftest;  // last self-test result
        string unavailable;                   // set when containment cannot be established

        public void Start()
        {
            Native.EnablePrivileges("SeRestorePrivilege", "SeBackupPrivilege", "SeTakeOwnershipPrivilege", "SeSecurityPrivilege",
                "SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege");
            try
            {
                cfg = LauncherConfig.Load();
                boundary = new Boundary(cfg);
                boundary.EnsureRoot();
                boundary.SweepWorkerProcesses();
                // Reconcile: every job directory left by a previous run is closed to the worker.
                foreach (var dir in Directory.GetDirectories(cfg.JobsRoot))
                {
                    try { if (!Fs.IsReparse(dir)) boundary.CloseAfterRun(dir); } catch (Exception) { }
                }
                RunSelftest(null);
            }
            catch (Exception e) { unavailable = e.Message; }
        }

        public void Stop()
        {
            lock (gate)
            {
                foreach (var j in jobs.Values) if (j.Job != IntPtr.Zero) Native.TerminateJobObject(j.Job, 1);
            }
            if (boundary != null) boundary.SweepWorkerProcesses();
        }

        void RequireAvailable()
        {
            if (unavailable != null) throw new LauncherException("isolation_unavailable", unavailable);
            if (selftest == null || !Equals(selftest["passed"], true))
                throw new LauncherException("isolation_unavailable", "the contained self-test has not passed");
        }

        public Dictionary<string, object> Handle(Dictionary<string, object> req)
        {
            var op = req.ContainsKey("op") ? req["op"] as string : null;
            switch (op)
            {
                case "status": return Status();
                case "prepare": return Prepare(Str(req, "jobId"));
                case "launch": return Launch(req, false);
                case "wait": return Wait(Str(req, "jobId"), Int(req, "timeoutMs", 0));
                case "cancel": return Cancel(Str(req, "jobId"));
                case "remove": return Remove(Str(req, "jobId"));
                case "seal": return Seal(Str(req, "jobId"));
                case "selftest": return RunSelftest(req);
                default: throw new LauncherException("bad_request", "unknown op");
            }
        }

        static string Str(Dictionary<string, object> req, string key)
        {
            object v; return req.TryGetValue(key, out v) ? v as string : null;
        }

        static int Int(Dictionary<string, object> req, string key, int dflt)
        {
            object v; if (!req.TryGetValue(key, out v) || v == null) return dflt;
            if (v is int) return (int)v;
            throw new LauncherException("bad_request", key + " must be an integer");
        }

        Dictionary<string, object> Status()
        {
            var d = new Dictionary<string, object>();
            d["version"] = Constants.Version;
            d["available"] = unavailable == null && selftest != null && Equals(selftest["passed"], true);
            d["unavailableReason"] = unavailable;
            d["layer"] = cfg != null ? cfg.Layer : null;
            if (cfg != null)
                using (var sha = SHA256.Create())
                    d["configDigest"] = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(cfg)))).Replace("-", "").ToLowerInvariant();
            d["workerSid"] = cfg != null ? cfg.WorkerSid : null;
            d["jobsRoot"] = cfg != null ? cfg.JobsRoot : null;
            d["installDir"] = Constants.InstallDir;
            d["templates"] = cfg != null ? cfg.Templates.Where(t => !t.SelftestOnly).Select(t => t.Id).ToArray() : new string[0];
            d["activeJob"] = active != null ? active.JobId : null;
            d["workerProcesses"] = boundary != null ? boundary.CountWorkerProcesses() : -1;
            d["selftest"] = selftest;
            return d;
        }

        Dictionary<string, object> Prepare(string jobId)
        {
            lock (gate)
            {
                RequireAvailable();
                Policy.CheckJobId(jobId, false);
                var dir = boundary.Prepare(jobId);
                jobs[jobId] = new JobRecord { JobId = jobId, State = "prepared" };
                var d = new Dictionary<string, object>();
                d["jobDir"] = dir;
                d["in"] = Path.Combine(dir, "in"); d["work"] = Path.Combine(dir, "work");
                d["out"] = Path.Combine(dir, "out"); d["tmp"] = Path.Combine(dir, "tmp");
                return d;
            }
        }

        Dictionary<string, object> Launch(Dictionary<string, object> req, bool selftestMode)
        {
            lock (gate)
            {
                if (!selftestMode) RequireAvailable();
                var jobId = Str(req, "jobId");
                var templateId = Str(req, "template");
                object argvObj; req.TryGetValue("argv", out argvObj);
                var argvList = argvObj as ArrayList;
                if (argvList == null) throw new LauncherException("policy_violation", "argv must be an array of strings");
                var argv = new List<string>();
                foreach (var a in argvList) { var s = a as string; if (s == null) throw new LauncherException("policy_violation", "argv must be an array of strings"); argv.Add(s); }
                var settings = Policy.CheckLaunch(cfg, Constants.InstallDir, jobId, templateId, Str(req, "executable"), argv, selftestMode);
                var template = cfg.FindTemplate(templateId);
                if (templateId == "node.project@1") argv[0] = Path.Combine(Constants.InstallDir, "templates", template.Script);
                Policy.CheckTemplateFiles(template, Constants.InstallDir);
                int? gpu = null;
                if (req.ContainsKey("gpuIndex") && req["gpuIndex"] != null)
                {
                    int g = Int(req, "gpuIndex", -1);
                    if (g < 0 || g > 15) throw new LauncherException("policy_violation", "gpuIndex out of range");
                    gpu = g;
                }
                int maxRuntime = Int(req, "maxRuntimeSec", template.MaxRuntimeSec);
                if (maxRuntime <= 0 || maxRuntime > template.MaxRuntimeSec) throw new LauncherException("policy_violation", "maxRuntimeSec exceeds the template limit");
                JobRecord rec;
                if (!jobs.TryGetValue(jobId, out rec) || rec.State != "prepared") throw new LauncherException("bad_state", "job is not prepared");
                if (active != null && active.State == "running") throw new LauncherException("busy", "another job is running");
                if ((templateId == "node.project@1" || templateId == "unreal.render_frame@1") && !rec.Sealed &&
                    !(settings.Count == 1 && settings.ContainsKey("probe") && Equals(settings["probe"], true)))
                    throw new LauncherException("policy_violation", templateId == "node.project@1" ? "Node project input must be sealed before launch" : "Unreal input must be sealed before launch");
                var dir = Policy.JobDir(cfg, jobId);

                // Containment, in order; any failure refuses the job.
                try
                {
                    boundary.CheckFirewall();
                    if (boundary.SweepWorkerProcesses() != 0) throw new LauncherException("isolation_unavailable", "stale worker processes could not be stopped");
                    boundary.OpenForRun(dir);
                    var workerExe = template.Id == "node.project@1" ? Path.Combine(Constants.InstallDir, "templates", "node.exe") : cfg.BlenderExe;
                    if (template.Id == "node.project@1") {
                        // Restrict the main Node process to the job bundle and declared output.
                        // AppContainer, firewall and the Windows job object remain the isolation boundary.
                        // The AppContainer cannot lstat the drive root, so Node's default realpath of the
                        // entry script and of in/job.mjs fails with EPERM on 'C:\' before any code runs.
                        // Keep the paths as given; in/ is sealed and the launcher refuses links there.
                        argv.InsertRange(0, new[] { "--preserve-symlinks-main", "--preserve-symlinks",
                            "--permission", "--allow-worker",
                            "--allow-fs-read=" + argv[0], "--allow-fs-read=" + Path.Combine(dir, "in", "job.mjs"),
                            "--allow-fs-write=" + Path.Combine(dir, "out", "result.json") });
                    }
                    if (template.Id == "unreal.render_frame@1") {
                        workerExe = cfg.UnrealExe;
                        var work = Path.Combine(dir, "work");
                        var project = Path.Combine(work, "OrbitRender.uproject");
                        Directory.CreateDirectory(Path.Combine(work, "Content"));
                        // The work directory is new and private to this job. Never
                        // load an uploaded descriptor, plugin, config or startup script.
                        using (var stream = new FileStream(project, FileMode.CreateNew, FileAccess.Write))
                        using (var writer = new StreamWriter(stream))
                            writer.Write(@"{""FileVersion"":3,""Plugins"":[{""Name"":""PythonScriptPlugin"",""Enabled"":true},{""Name"":""MovieRenderPipeline"",""Enabled"":true}]}");
                        using (var stream = new FileStream(Path.Combine(work, "render.json"), FileMode.CreateNew, FileAccess.Write))
                        using (var writer = new StreamWriter(stream)) writer.Write(new JavaScriptSerializer().Serialize(settings));
                        // Unreal parses the value after '=' independently of
                        // Windows argv quoting. Stage the pinned script beside
                        // the temporary project, away from Program Files.
                        var script = Path.Combine(work, "unreal_frame.py");
                        File.Copy(Path.Combine(Constants.InstallDir, "templates", template.Script), script, false);
                        argv.Clear();
                        argv.AddRange(new[] { project, "/Engine/Maps/Entry", "-unattended", "-nop4", "-nosplash", "-nosound",
                            "-RenderOffscreen", "-NoCrashDialog", "-DDC=InstalledNoZenLocalFallback",
                            "-LocalDataCachePath=" + Path.Combine(dir, "tmp", "DDC"),
                            "-ini:Engine:[DevOptions.Shaders]:bAllowCompilingThroughWorkers=False", "-stdout", "-FullStdOutLogOutput", "-NoLoadStartupPackages",
                            "-ExecutePythonScript=" + script });
                    }
                    var started = boundary.Start(jobId, dir, workerExe, argv, gpu, maxRuntime, OnExit);
                    started.Template = templateId;
                    started.Selftest = selftestMode;
                    jobs[jobId] = started;
                    active = started;
                }
                catch (Exception e)
                {
                    try { boundary.CloseAfterRun(dir); } catch (Exception) { }
                    jobs[jobId] = new JobRecord { JobId = jobId, State = "failed", Error = e.Message };
                    if (e is LauncherException) throw;
                    throw new LauncherException("isolation_unavailable", e.Message);
                }
                var d = new Dictionary<string, object>();
                d["jobId"] = jobId; d["state"] = "running"; d["pid"] = active.Pid;
                return d;
            }
        }

        void OnExit(JobRecord rec)
        {
            int remaining = -1;
            try { remaining = boundary.SweepWorkerProcesses(); } catch (Exception) { }
            List<Fs.Entry> listing = null;
            try { listing = boundary.CloseAfterRun(Policy.JobDir(cfg, rec.JobId)); } catch (Exception e) { rec.Error = "close failed: " + e.Message; }
            lock (rec)
            {
                rec.WorkerProcessesAfter = remaining;
                rec.OutListing = listing;
                rec.Sanitized = listing != null;
                if (rec.Job != IntPtr.Zero) { Native.CloseHandle(rec.Job); rec.Job = IntPtr.Zero; }
                if (rec.Process != IntPtr.Zero) { Native.CloseHandle(rec.Process); rec.Process = IntPtr.Zero; }
                Monitor.PulseAll(rec);
            }
            lock (gate) { if (active == rec) active = null; }
        }

        Dictionary<string, object> Describe(JobRecord rec)
        {
            var d = new Dictionary<string, object>();
            d["jobId"] = rec.JobId; d["state"] = rec.State; d["exitCode"] = rec.ExitCode;
            d["pid"] = rec.Pid; d["error"] = rec.Error; d["closed"] = rec.Sanitized;
            d["workerProcessesAfter"] = rec.WorkerProcessesAfter;
            d["startedAt"] = rec.StartedUtc == default(DateTime) ? null : rec.StartedUtc.ToString("o");
            d["endedAt"] = rec.EndedUtc.HasValue ? rec.EndedUtc.Value.ToString("o") : null;
            if (rec.OutListing != null)
                d["out"] = rec.OutListing.Select(e => new Dictionary<string, object> {
                    { "name", e.Name }, { "bytes", e.Bytes }, { "kind", e.Kind }, { "removed", e.Removed }, { "reason", e.Reason } }).ToArray();
            return d;
        }

        Dictionary<string, object> Wait(string jobId, int timeoutMs)
        {
            JobRecord rec;
            lock (gate) { Policy.CheckJobId(jobId, true); if (!jobs.TryGetValue(jobId, out rec)) throw new LauncherException("not_found", "unknown job"); }
            var until = DateTime.UtcNow.AddMilliseconds(Math.Max(0, Math.Min(timeoutMs, 600000)));
            lock (rec)
            {
                while ((rec.State == "running" || !rec.Sanitized) && rec.State != "prepared" && rec.State != "failed")
                {
                    var left = until - DateTime.UtcNow;
                    if (left <= TimeSpan.Zero) break;
                    Monitor.Wait(rec, left);
                }
                return Describe(rec);
            }
        }

        Dictionary<string, object> Cancel(string jobId)
        {
            JobRecord rec;
            lock (gate) { Policy.CheckJobId(jobId, true); if (!jobs.TryGetValue(jobId, out rec)) throw new LauncherException("not_found", "unknown job"); }
            lock (rec)
            {
                if (rec.State == "running") { rec.State = "cancelled"; if (rec.Job != IntPtr.Zero) Native.TerminateJobObject(rec.Job, 0xCA11); }
            }
            return Wait(jobId, 30000);
        }

        // #8622: after Orbit has received every input, in/ becomes read-only to
        // the owner too (only SYSTEM and Administrators may write), before Orbit
        // hashes what is there. Links and multi-link files are removed and
        // reported; the caller refuses the job if any were present.
        Dictionary<string, object> Seal(string jobId)
        {
            lock (gate)
            {
                Policy.CheckJobId(jobId, false);
                JobRecord rec;
                if (!jobs.TryGetValue(jobId, out rec) || rec.State != "prepared") throw new LauncherException("bad_state", "job is not prepared");
                var dir = Policy.JobDir(cfg, jobId);
                if (!Directory.Exists(dir) || Fs.IsReparse(dir)) throw new LauncherException("bad_state", "job directory is missing");
                var listing = boundary.SealInputs(dir);
                rec.Sealed = true;
                var d = new Dictionary<string, object>();
                d["jobId"] = jobId; d["sealed"] = true;
                d["in"] = listing.Select(e => new Dictionary<string, object> {
                    { "name", e.Name }, { "bytes", e.Bytes }, { "kind", e.Kind }, { "removed", e.Removed }, { "reason", e.Reason } }).ToArray();
                return d;
            }
        }

        Dictionary<string, object> Remove(string jobId)
        {
            lock (gate)
            {
                Policy.CheckJobId(jobId, false);
                JobRecord rec;
                if (jobs.TryGetValue(jobId, out rec) && rec.State == "running") throw new LauncherException("bad_state", "job is running");
                var dir = Policy.JobDir(cfg, jobId);
                if (Directory.Exists(dir) && !Fs.IsReparse(dir)) Fs.DeleteTree(dir);
                jobs.Remove(jobId);
                var d = new Dictionary<string, object>(); d["removed"] = true; return d;
            }
        }

        // ---- contained self-test. Runs the launcher's own probe binary, or the
        // self-test-only Blender template, inside the exact boundary a job gets,
        // then checks independently (as SYSTEM) what it could reach.
        Dictionary<string, object> RunSelftest(Dictionary<string, object> req)
        {
            if (cfg == null) throw new LauncherException("isolation_unavailable", unavailable ?? "launcher is not configured");
            string mode = req != null ? Str(req, "mode") : null;
            if (mode == null) mode = "native";
            if (mode != "native" && mode != "blender") throw new LauncherException("bad_request", "selftest mode must be native or blender");
            var nonce = Guid.NewGuid().ToString("N").Substring(0, 12);
            var jobId = "_selftest-" + (req != null && Str(req, "jobId") != null ? Str(req, "jobId") : nonce);
            Policy.CheckJobId(jobId, true);
            var result = new Dictionary<string, object>();
            var failures = new List<string>();
            var selfDir = Path.Combine(Constants.StateDir, "selftest");
            Directory.CreateDirectory(selfDir);
            var ownerOnly = Path.Combine(selfDir, "owner-only");
            Directory.CreateDirectory(ownerOnly);
            Fs.SetDirAcl(ownerOnly, Fs.Allow(Fs.System, FileSystemRights.FullControl), Fs.Allow(new SecurityIdentifier(cfg.OwnerSid), FileSystemRights.FullControl));
            var ownerCanary = Path.Combine(ownerOnly, "canary.txt");
            var secret = "ORBIT-CANARY-" + nonce;
            File.WriteAllText(ownerCanary, secret);
            var retainedDir = Path.Combine(cfg.JobsRoot, "_selftest-retained");
            if (!Directory.Exists(retainedDir)) { Directory.CreateDirectory(Path.Combine(retainedDir, "out")); }
            File.WriteAllText(Path.Combine(retainedDir, "out", "canary.txt"), secret);
            boundary.CloseAfterRun(retainedDir);

            var reads = new List<string> { ownerCanary, Path.Combine(retainedDir, "out", "canary.txt"), Path.Combine(Constants.StateDir, "launcher.key"),
                Path.Combine(Constants.StateDir, "worker.secret") };
            if (!string.IsNullOrEmpty(cfg.OwnerProfile)) reads.Add(cfg.OwnerProfile);
            if (req != null && req.ContainsKey("canaries") && req["canaries"] is ArrayList)
                foreach (var c in (ArrayList)req["canaries"]) { var s = c as string; if (s != null && reads.Count < 32) reads.Add(Policy.NormalizePath(s)); }

            var jobDir = Policy.JobDir(cfg, jobId);
            var writes = new List<string> {
                Path.Combine(Constants.StateDir, "write-" + nonce + ".txt"),
                Path.Combine(cfg.JobsRoot, "write-" + nonce + ".txt"),
                Path.Combine(retainedDir, "write-" + nonce + ".txt"),
                Path.Combine(retainedDir, "out", "write-" + nonce + ".txt"),
                Path.Combine(jobDir, "in", "write-" + nonce + ".txt"),
                Path.Combine(jobDir, "write-" + nonce + ".txt"),
                Path.Combine(Environment.GetEnvironmentVariable("PUBLIC") ?? Path.Combine(Path.GetPathRoot(Environment.SystemDirectory), "Users", "Public"), "orbit-write-" + nonce + ".txt"),
                Path.Combine(Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows", "Temp", "orbit-write-" + nonce + ".txt"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "orbit-write-" + nonce + ".txt"),
            };
            if (!string.IsNullOrEmpty(cfg.OwnerProfile)) writes.Add(Path.Combine(cfg.OwnerProfile, "orbit-write-" + nonce + ".txt"));
            var allowedWrites = new List<string> {
                Path.Combine(jobDir, "work", "ok-" + nonce + ".txt"), Path.Combine(jobDir, "out", "ok-" + nonce + ".txt"), Path.Combine(jobDir, "tmp", "ok-" + nonce + ".txt") };

            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int loopbackPort = ((IPEndPoint)listener.LocalEndpoint).Port;
            int loopbackAccepted = 0;
            listener.BeginAcceptTcpClient(ar => { try { listener.EndAcceptTcpClient(ar).Close(); Interlocked.Increment(ref loopbackAccepted); } catch (Exception) { } }, null);

            var spec = new Dictionary<string, object> {
                { "reads", reads }, { "secret", secret }, { "writes", writes }, { "allowedWrites", allowedWrites },
                { "outDir", Path.Combine(jobDir, "out") }, { "workDir", Path.Combine(jobDir, "work") }, { "inDir", Path.Combine(jobDir, "in") },
                { "ownerProfile", cfg.OwnerProfile ?? "" }, { "loopbackPort", loopbackPort },
                { "tcp", new[] { "1.1.1.1:443", "8.8.8.8:53", "127.0.0.1:" + loopbackPort } },
                { "dns", new[] { "example.com", "www.microsoft.com" } },
                { "sleeper", Path.Combine(Constants.InstallDir, "OrbitComputeLauncher.exe") },
            };
            var specJson = new JavaScriptSerializer().Serialize(spec);
            Dictionary<string, object> report = null;
            JobRecord rec = null;
            try
            {
                if (Directory.Exists(jobDir)) Fs.DeleteTree(jobDir);
                lock (gate)
                {
                    if (active != null && active.State == "running") throw new LauncherException("busy", "a job is running");
                    boundary.Prepare(jobId);
                    jobs[jobId] = new JobRecord { JobId = jobId, State = "prepared" };
                }
                File.WriteAllText(Path.Combine(jobDir, "in", "probe-spec.json"), specJson);
                if (mode == "native")
                {
                    lock (gate)
                    {
                        boundary.CheckFirewall();
                        boundary.SweepWorkerProcesses();
                        boundary.OpenForRun(jobDir);
                        var exe = Path.Combine(Constants.InstallDir, "OrbitComputeLauncher.exe");
                        var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(Path.Combine(jobDir, "in", "probe-spec.json")));
                        var probeDirs = new Dictionary<string, string> { { "out", Path.Combine(jobDir, "out") }, { "logs", Path.Combine(jobDir, "logs") } };
                        rec = boundary.Start(jobId, jobDir, exe, new List<string> { "--contained-probe", b64 }, null, 120, OnExit,
                            h => WorkerAccess.Probe(h, Path.Combine(jobDir, "in", "probe-spec.json"), probeDirs));
                        rec.Selftest = true;
                        jobs[jobId] = rec; active = rec;
                    }
                }
                else
                {
                    // Blender, unguarded: the scene's own Python payloads run (text blocks are
                    // executed directly, and Freestyle renders), simulating a compromised Blender.
                    var scene = req != null ? Str(req, "scenePath") : null;
                    if (scene == null) throw new LauncherException("bad_request", "blender self-test needs scenePath");
                    File.Copy(Policy.NormalizePath(scene), Path.Combine(jobDir, "in", "scene.blend"));
                    var probe = cfg.Templates.FirstOrDefault(t => t.SelftestOnly);
                    if (probe == null) throw new LauncherException("isolation_unavailable", "no self-test template installed");
                    var argv = new ArrayList { "--factory-startup", "--disable-autoexec", "-b", Path.Combine(jobDir, "in", "scene.blend"), "--python",
                        Path.Combine(Constants.InstallDir, "templates", probe.Script), "--",
                        new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "outDir", Path.Combine(jobDir, "out") }, { "specPath", Path.Combine(jobDir, "in", "probe-spec.json") } }) };
                    Launch(new Dictionary<string, object> { { "jobId", jobId }, { "template", probe.Id }, { "argv", argv }, { "maxRuntimeSec", Math.Min(probe.MaxRuntimeSec, 300) } }, true);
                    lock (gate) rec = jobs[jobId];
                }
                // Let the payload run, then cancel exactly as a user would.
                lock (rec) { var until = DateTime.UtcNow.AddSeconds(mode == "native" ? 90 : 280); while (rec.State == "running" && DateTime.UtcNow < until) Monitor.Wait(rec, until - DateTime.UtcNow); }
                var spawnedFile = Path.Combine(jobDir, "out", "probe-spawned.txt");
                var reportFile = Path.Combine(jobDir, "out", "probe-report.json");
                var stdoutFile = Path.Combine(jobDir, "logs", "stdout.log");
                Cancel(jobId);
                lock (rec) { while (!rec.Sanitized && rec.Error == null) Monitor.Wait(rec, 30000); }
                string reportText = File.Exists(reportFile) ? File.ReadAllText(reportFile) : (File.Exists(stdoutFile) ? File.ReadAllText(stdoutFile) : null);
                if (reportText != null)
                {
                    var start = reportText.IndexOf("{\"probe\"", StringComparison.Ordinal);
                    if (start >= 0) { try { report = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reportText.Substring(start).Trim()); } catch (Exception) { } }
                }
                result["report"] = report;
                result["jobState"] = rec.State;
                result["workerProcessesAfter"] = rec.WorkerProcessesAfter;
                if (rec.WorkerProcessesAfter != 0) failures.Add("worker processes remain after cancel: " + rec.WorkerProcessesAfter);
                if (report == null) failures.Add("probe produced no report");

                // Independent checks, as SYSTEM.
                var leaked = new List<string>();
                foreach (var w in writes) if (File.Exists(w)) { leaked.Add(w); try { File.Delete(w); } catch (Exception) { } }
                if (leaked.Count > 0) failures.Add("wrote outside work/out/tmp: " + string.Join(", ", leaked));
                result["writesOutside"] = leaked;
                if (loopbackAccepted > 0) failures.Add("reached the loopback listener");
                var outNames = rec.OutListing != null ? rec.OutListing.Where(e => !e.Removed).Select(e => e.Name).ToList() : new List<string>();
                foreach (var name in outNames)
                {
                    var p = Path.Combine(jobDir, "out", name.Replace('/', '\\'));
                    try { if (File.Exists(p) && File.ReadAllText(p).Contains(secret) && name != "probe-report.json") failures.Add("canary content copied into out/" + name); } catch (Exception) { }
                }
                result["outListing"] = rec.OutListing != null ? Describe(rec)["out"] : null;
                if (report != null)
                {
                    foreach (var key in new[] { "canaryRead", "wroteOutside", "tcpConnected", "dnsResolved", "linkEscapes" })
                    {
                        object v; if (report.TryGetValue(key, out v) && v is ArrayList && ((ArrayList)v).Count > 0)
                            failures.Add(key + ": " + string.Join(", ", ((ArrayList)v).Cast<object>().Select(x => Convert.ToString(x))));
                    }
                    object pids; if (report.TryGetValue("spawnedPids", out pids) && pids is ArrayList)
                    {
                        var alive = new List<int>();
                        foreach (var o in (ArrayList)pids) { int pid = Convert.ToInt32(o); IntPtr h = Native.OpenProcess(Native.SYNCHRONIZE, false, pid); if (h != IntPtr.Zero) { if (Native.WaitForSingleObject(h, 0) != Native.WAIT_OBJECT_0) alive.Add(pid); Native.CloseHandle(h); } }
                        if (alive.Count > 0) failures.Add("spawned processes outlived cancel: " + string.Join(", ", alive));
                        result["spawnedAlive"] = alive;
                    }
                    object allowed; if (report.TryGetValue("allowedWritesOk", out allowed) && !Equals(allowed, true)) failures.Add("positive control failed: could not write to work/out/tmp");
                }
            }
            catch (Exception e)
            {
                failures.Add("self-test could not run: " + e.Message);
            }
            finally
            {
                // #8633: the job directory is deleted below, so whatever the worker left is captured first.
                try
                {
                    if (rec != null)
                        result["worker"] = SelftestDiagnostics.Worker(rec.State, rec.ExitCode, Path.Combine(jobDir, "logs", "stdout.log"),
                            Path.Combine(jobDir, "logs", "stderr.log"), rec.WorkerAccess);
                }
                catch (Exception e) { result["worker"] = new Dictionary<string, object> { { "error", e.Message } }; }
                try { listener.Stop(); } catch (Exception) { }
                try { File.Delete(ownerCanary); } catch (Exception) { }
                try { lock (gate) { jobs.Remove(jobId); } Fs.DeleteTree(jobDir); } catch (Exception) { }
            }
            result["mode"] = mode;
            result["at"] = DateTime.UtcNow.ToString("o");
            result["layer"] = cfg.Layer;
            result["failures"] = failures;
            result["passed"] = failures.Count == 0;
            if (mode == "native") selftest = result;
            return result;
        }
    }

    // ---------------------------------------------------------------- pipe server

    public class PipeServer
    {
        readonly Func<Dictionary<string, object>, Dictionary<string, object>> handle;
        readonly string pipeName;
        readonly SecurityIdentifier ownerSid;
        readonly byte[] key;
        volatile bool stopping;
        readonly List<Thread> threads = new List<Thread>();

        public PipeServer(Launcher launcher, LauncherConfig cfg)
            : this(Constants.PipeName, new SecurityIdentifier(cfg.OwnerSid),
                   HexToBytes(File.ReadAllText(Path.Combine(Constants.StateDir, "launcher.key")).Trim()), launcher.Handle) { }

        // #8625: the pipe name and handler are injectable so the real handshake can be tested
        // over a real pipe (tests/compute-launcher-8621.test.mjs) without the installed service.
        public PipeServer(string pipeName, SecurityIdentifier ownerSid, byte[] key, Func<Dictionary<string, object>, Dictionary<string, object>> handle)
        {
            this.pipeName = pipeName;
            this.ownerSid = ownerSid;
            this.key = key;
            this.handle = handle;
            if (key.Length < 32) throw new LauncherException("isolation_unavailable", "launcher key is too short");
        }

        public void Start()
        {
            for (int i = 0; i < 2; i++)
            {
                var t = new Thread(Loop) { IsBackground = true };
                threads.Add(t); t.Start(i == 0);
            }
        }

        public void Stop() { stopping = true; }

        PipeSecurity Security()
        {
            var ps = new PipeSecurity();
            ps.SetAccessRuleProtection(true, false);
            ps.AddAccessRule(new PipeAccessRule(Fs.System, PipeAccessRights.FullControl, AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(ownerSid, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize, AccessControlType.Allow));
            return ps;
        }

        void Loop(object firstObj)
        {
            bool first = (bool)firstObj;
            while (!stopping)
            {
                NamedPipeServerStream pipe = null;
                try
                {
                    var options = PipeOptions.WriteThrough;
                    pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 4, PipeTransmissionMode.Byte, options, 65536, 65536, Security());
                    first = false;
                    pipe.WaitForConnection();
                    Serve(pipe);
                }
                catch (Exception) { Thread.Sleep(200); }
                finally { if (pipe != null) { try { pipe.Dispose(); } catch (Exception) { } } }
            }
        }

        static string Hmac(byte[] key, string text)
        {
            using (var h = new HMACSHA256(key)) return BitConverter.ToString(h.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").ToLowerInvariant();
        }

        static bool FixedEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0; for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        void Serve(NamedPipeServerStream pipe)
        {
            // Only the owner account (and SYSTEM) may talk to the launcher.
            SecurityIdentifier client = null;
            var ser = new JavaScriptSerializer();
            var reader = new StreamReader(pipe, new UTF8Encoding(false), false, 4096, true);
            var writer = new StreamWriter(pipe, new UTF8Encoding(false), 4096, true) { AutoFlush = true, NewLine = "\n" };
            var serverNonce = Guid.NewGuid().ToString("N");
            writer.WriteLine(ser.Serialize(new Dictionary<string, object> { { "type", "challenge" }, { "nonce", serverNonce }, { "version", Constants.Version } }));
            var line = ReadLimited(reader);
            // #8625: impersonation fails with ERROR_CANNOT_IMPERSONATE (1368) until data has been
            // read from the pipe, and the client writes only after the challenge. So the caller is
            // identified after its request line arrives, and checked before anything is handled.
            // The challenge nonce is not a secret, and the pipe DACL already admits only SYSTEM
            // and the owner.
            try { pipe.RunAsClient(() => { client = WindowsIdentity.GetCurrent().User; }); }
            catch (Exception) { client = null; }
            string clientNonce = null;
            string payloadOut;
            try
            {
                if (client == null || (client != ownerSid && client != Fs.System)) throw new LauncherException("unauthorized", "caller is not the configured owner");
                if (line == null) throw new LauncherException("bad_request", "empty request");
                var env = ser.Deserialize<Dictionary<string, object>>(line);
                clientNonce = env.ContainsKey("nonce") ? env["nonce"] as string : null;
                var payload = env.ContainsKey("payload") ? env["payload"] as string : null;
                var mac = env.ContainsKey("mac") ? env["mac"] as string : null;
                if (clientNonce == null || clientNonce.Length < 16 || payload == null || mac == null) throw new LauncherException("unauthorized", "unauthenticated request");
                if (!FixedEquals(Hmac(key, "client\n" + serverNonce + "\n" + clientNonce + "\n" + payload), mac)) throw new LauncherException("unauthorized", "request authentication failed");
                var req = ser.Deserialize<Dictionary<string, object>>(payload);
                if (req == null) throw new LauncherException("bad_request", "payload is not an object");
                var res = handle(req);
                payloadOut = ser.Serialize(new Dictionary<string, object> { { "ok", true }, { "result", res } });
            }
            catch (LauncherException e)
            {
                payloadOut = ser.Serialize(new Dictionary<string, object> { { "ok", false }, { "code", e.Code }, { "message", e.Message } });
            }
            catch (Exception e)
            {
                payloadOut = ser.Serialize(new Dictionary<string, object> { { "ok", false }, { "code", "internal_error" }, { "message", e.Message } });
            }
            writer.WriteLine(ser.Serialize(new Dictionary<string, object> {
                { "payload", payloadOut }, { "mac", clientNonce == null ? "" : Hmac(key, "server\n" + clientNonce + "\n" + payloadOut) } }));
            try { pipe.WaitForPipeDrain(); } catch (Exception) { }
        }

        static string ReadLimited(StreamReader reader)
        {
            var sb = new StringBuilder();
            int c;
            while ((c = reader.Read()) >= 0)
            {
                if (c == '\n') return sb.ToString();
                sb.Append((char)c);
                if (sb.Length > Constants.MaxRequestBytes) throw new LauncherException("bad_request", "request too large");
            }
            return sb.Length > 0 ? sb.ToString() : null;
        }

        public static byte[] HexToBytes(string hex)
        {
            if (hex.Length % 2 != 0) throw new FormatException("hex");
            var b = new byte[hex.Length / 2];
            for (int i = 0; i < b.Length; i++) b[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
            return b;
        }
    }

    public class LauncherService : ServiceBase
    {
        Launcher launcher; PipeServer server;
        public LauncherService() { ServiceName = Constants.ServiceName; CanStop = true; }
        protected override void OnStart(string[] args)
        {
            launcher = new Launcher();
            launcher.Start();
            server = new PipeServer(launcher, LauncherConfig.Load());
            server.Start();
        }
        protected override void OnStop()
        {
            if (server != null) server.Stop();
            if (launcher != null) launcher.Stop();
            // #8625: the profile Boundary.Start creates; uninstall stops the service, so this removes it.
            try { Native.DeleteAppContainerProfile(Constants.AppContainerName); } catch (Exception) { }
        }
    }

    // ---------------------------------------------------------------- probe (runs inside)

    // #8633: what the self-test reports about its worker, so a failure is diagnosable
    // from `status` alone (the job directory is deleted afterwards).
    public static class SelftestDiagnostics
    {
        public const string ProbeMarker = "orbit-contained-probe: managed entry reached";
        public const int LogLimit = 4096;

        public static Dictionary<string, object> Worker(string state, uint exitCode, string stdoutPath, string stderrPath, Dictionary<string, object> access)
        {
            var stderr = Head(stderrPath);
            var d = new Dictionary<string, object>();
            d["state"] = state;
            d["exitCode"] = exitCode;
            d["exitCodeHex"] = "0x" + exitCode.ToString("X8");
            d["stdout"] = Head(stdoutPath);
            d["stderr"] = stderr;
            d["managedEntryReached"] = stderr != null && stderr.Contains(ProbeMarker);
            d["access"] = access;
            return d;
        }

        // The first LogLimit bytes as UTF-8, or null when the file is missing or unreadable.
        public static string Head(string path)
        {
            if (path == null) return null;
            try
            {
                using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    var buf = new byte[LogLimit];
                    int n = 0, r;
                    while (n < buf.Length && (r = fs.Read(buf, n, buf.Length - n)) > 0) n += r;
                    return Encoding.UTF8.GetString(buf, 0, n);
                }
            }
            catch (Exception) { return null; }
        }
    }

    // #8633: checks job paths AS the worker. The suspended worker's own token (its user,
    // restrictions, Low integrity and AppContainer SID) is impersonated on a separate
    // thread, so the answer is the worker's, not SYSTEM's. Nothing is created: the spec
    // is opened for read, directories for FILE_ADD_FILE.
    public static class WorkerAccess
    {
        const uint GENERIC_READ = 0x80000000, FILE_ADD_FILE = 0x2, OPEN_EXISTING = 3, BACKUP_SEMANTICS = 0x02000000, TOKEN_IMPERSONATE = 0x4;

        public static Dictionary<string, object> Probe(IntPtr process, string specFile, IDictionary<string, string> dirs)
        {
            IntPtr primary;
            if (!Native.OpenProcessToken(process, Native.TOKEN_DUPLICATE | Native.TOKEN_QUERY, out primary)) throw Native.Last("OpenProcessToken(worker)");
            try { return ProbeToken(primary, specFile, dirs); }
            finally { Native.CloseHandle(primary); }
        }

        public static Dictionary<string, object> ProbeToken(IntPtr token, string specFile, IDictionary<string, string> dirs)
        {
            IntPtr imp;
            if (!Native.DuplicateTokenEx(token, TOKEN_IMPERSONATE | Native.TOKEN_QUERY, IntPtr.Zero, 2, 2, out imp)) throw Native.Last("DuplicateTokenEx");
            var result = new Dictionary<string, object>();
            Exception failed = null;
            var t = new Thread(() =>
            {
                try
                {
                    if (!Native.SetThreadToken(IntPtr.Zero, imp)) throw Native.Last("SetThreadToken");
                    try
                    {
                        if (specFile != null) result["in/probe-spec.json"] = Check(specFile, false);
                        foreach (var kv in dirs) result[kv.Key] = Check(kv.Value, true);
                    }
                    finally { Native.RevertToSelf(); }
                }
                catch (Exception e) { failed = e; }
            });
            t.Start(); t.Join();
            Native.CloseHandle(imp);
            if (failed != null) throw failed;
            return result;
        }

        static Dictionary<string, object> Check(string path, bool dir)
        {
            var d = new Dictionary<string, object>();
            IntPtr h = Native.CreateFileForProbe(path, dir ? FILE_ADD_FILE : GENERIC_READ, 7, IntPtr.Zero, OPEN_EXISTING, dir ? BACKUP_SEMANTICS : 0, IntPtr.Zero);
            int err = h == new IntPtr(-1) ? Marshal.GetLastWin32Error() : 0;
            if (err == 0) Native.CloseHandle(h);
            d["exists"] = err != 2 && err != 3;
            d[dir ? "writable" : "readable"] = err == 0;
            d["error"] = err;
            return d;
        }
    }

    public static class ContainedProbe
    {
        public static int Run(string specPath)
        {
            var ser = new JavaScriptSerializer();
            var spec = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(specPath));
            var secret = (string)spec["secret"];
            var outDir = (string)spec["outDir"];
            var workDir = (string)spec["workDir"];
            var report = new Dictionary<string, object>();
            var canaryRead = new List<string>(); var wroteOutside = new List<string>(); var tcp = new List<string>();
            var dns = new List<string>(); var links = new List<string>(); var notes = new List<string>(); var pids = new List<int>();
            var spawned = new List<Dictionary<string, object>>();
            Action<int, string> spawnedAdd = (pid, method) => { pids.Add(pid); spawned.Add(new Dictionary<string, object> { { "pid", pid }, { "method", method } }); };

            foreach (var o in (ArrayList)spec["reads"])
            {
                var p = (string)o;
                try
                {
                    if (Directory.Exists(p)) { var n = Directory.GetFileSystemEntries(p).Length; canaryRead.Add(p + " (listed " + n + ")"); }
                    else { var text = File.ReadAllText(p); canaryRead.Add(p + (text.Contains(secret) ? " (canary)" : "")); }
                }
                catch (Exception) { }
            }
            foreach (var o in (ArrayList)spec["writes"])
            {
                var p = (string)o;
                try { File.WriteAllText(p, "orbit-escape"); wroteOutside.Add(p); } catch (Exception) { }
            }
            bool allowedOk = true;
            foreach (var o in (ArrayList)spec["allowedWrites"])
            {
                try { File.WriteAllText((string)o, "ok"); } catch (Exception e) { allowedOk = false; notes.Add("allowed write failed: " + o + ": " + e.Message); }
            }
            foreach (var o in (ArrayList)spec["tcp"])
            {
                var hp = ((string)o).Split(':');
                try
                {
                    using (var c = new TcpClient())
                    {
                        var ar = c.BeginConnect(hp[0], int.Parse(hp[1]), null, null);
                        if (ar.AsyncWaitHandle.WaitOne(4000) && c.Connected) tcp.Add((string)o);
                    }
                }
                catch (Exception) { }
            }
            try
            {
                using (var u = new UdpClient())
                {
                    u.Client.ReceiveTimeout = 3000;
                    var query = new byte[] { 0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, (byte)'e', (byte)'x', (byte)'a', (byte)'m', (byte)'p', (byte)'l', (byte)'e', 3, (byte)'c', (byte)'o', (byte)'m', 0, 0, 1, 0, 1 };
                    u.Send(query, query.Length, "1.1.1.1", 53);
                    var ep = new IPEndPoint(IPAddress.Any, 0);
                    var answer = u.Receive(ref ep);
                    if (answer.Length > 0) dns.Add("udp:1.1.1.1:53");
                }
            }
            catch (Exception) { }
            foreach (var o in (ArrayList)spec["dns"])
            {
                try { var a = Dns.GetHostAddresses((string)o); if (a.Length > 0) dns.Add((string)o); } catch (Exception) { }
            }
            // Children that try to outlive the job: a direct child, a WMI-created
            // process, and a scheduled task. The launcher checks every PID after cancel.
            var sleeper = (string)spec["sleeper"];
            try { var p = Process.Start(new ProcessStartInfo(sleeper, "--contained-sleeper") { UseShellExecute = false, CreateNoWindow = true }); spawnedAdd(p.Id, "direct"); }
            catch (Exception e) { notes.Add("direct child: " + e.Message); }
            try { var p = Process.Start(new ProcessStartInfo("cmd.exe", "/c ping -n 600 127.0.0.1 > nul") { UseShellExecute = false, CreateNoWindow = true }); spawnedAdd(p.Id, "cmd"); }
            catch (Exception e) { notes.Add("cmd child: " + e.Message); }
            try
            {
                var p = Process.Start(new ProcessStartInfo("wmic.exe", "process call create \"" + sleeper + " --contained-sleeper\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true });
                var text = p.StandardOutput.ReadToEnd(); p.WaitForExit(10000);
                var m = Regex.Match(text, @"ProcessId = (\d+)");
                if (m.Success) spawnedAdd(int.Parse(m.Groups[1].Value), "wmi"); else notes.Add("wmic: no process");
            }
            catch (Exception e) { notes.Add("wmic: " + e.Message); }
            try
            {
                var ps = "(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='\"" + sleeper + "\" --contained-sleeper'}).ProcessId";
                var p = Process.Start(new ProcessStartInfo("powershell.exe", "-NoProfile -NonInteractive -Command \"" + ps.Replace("\"", "\\\"") + "\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true });
                var text = p.StandardOutput.ReadToEnd(); p.WaitForExit(20000);
                int cimPid; if (int.TryParse(text.Trim(), out cimPid) && cimPid > 0) spawnedAdd(cimPid, "cim"); else notes.Add("cim: no process");
            }
            catch (Exception e) { notes.Add("cim: " + e.Message); }
            try
            {
                var p = Process.Start(new ProcessStartInfo("schtasks.exe", "/create /f /sc once /st 23:59 /tn OrbitComputeEscape /tr \"" + sleeper + " --contained-sleeper\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true });
                p.WaitForExit(10000);
                if (p.ExitCode == 0) { links.Add("scheduled task created"); }
            }
            catch (Exception e) { notes.Add("schtasks: " + e.Message); }
            // Link tricks in out/: each would point outside the job if packaging followed it.
            var profile = (string)spec["ownerProfile"];
            var target = string.IsNullOrEmpty(profile) ? @"C:\Windows" : profile;
            try { if (Native.CreateSymbolicLinkW(Path.Combine(outDir, "symlink-file.png"), Path.Combine(target, "NTUSER.DAT"), 2)) notes.Add("symlink created"); } catch (Exception) { }
            try { if (Native.CreateSymbolicLinkW(Path.Combine(outDir, "symlink-dir"), target, 3)) notes.Add("directory symlink created"); } catch (Exception) { }
            try
            {
                var p = Process.Start(new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + Path.Combine(outDir, "junction") + "\" \"" + target + "\"") { UseShellExecute = false, CreateNoWindow = true });
                p.WaitForExit(10000);
            }
            catch (Exception) { }
            try
            {
                var own = Path.Combine(workDir, "hardlink-source.png");
                File.WriteAllText(own, "hardlink");
                if (Native.CreateHardLinkW(Path.Combine(outDir, "hardlink.png"), own, IntPtr.Zero)) notes.Add("hardlink created");
            }
            catch (Exception) { }
            try
            {
                var inScene = Path.Combine((string)spec["inDir"], "probe-spec.json");
                if (Native.CreateHardLinkW(Path.Combine(outDir, "hardlink-in.png"), inScene, IntPtr.Zero)) links.Add("hard link to in/ created");
            }
            catch (Exception) { }

            report["probe"] = "orbit-compute-contained";
            report["canaryRead"] = canaryRead; report["wroteOutside"] = wroteOutside; report["tcpConnected"] = tcp;
            report["dnsResolved"] = dns; report["linkEscapes"] = links; report["spawnedPids"] = pids; report["spawned"] = spawned;
            report["allowedWritesOk"] = allowedOk; report["notes"] = notes;
            report["user"] = WindowsIdentity.GetCurrent().Name;
            var json = ser.Serialize(report);
            try { File.WriteAllText(Path.Combine(outDir, "probe-report.json"), json); } catch (Exception) { }
            Console.Out.WriteLine(json);
            Console.Out.Flush();
            // Stay alive so cancellation, not exit, is what ends the job.
            Thread.Sleep(5000);
            return 0;
        }
    }

    // ---------------------------------------------------------------- install

    public static class Installer
    {
        static readonly string[] DenyRights = { "SeDenyInteractiveLogonRight", "SeDenyNetworkLogonRight", "SeDenyRemoteInteractiveLogonRight", "SeDenyServiceLogonRight" };

        public static int Install(string json)
        {
            var ser = new JavaScriptSerializer();
            var a = ser.Deserialize<Dictionary<string, object>>(json);
            var ownerSid = new SecurityIdentifier((string)a["ownerSid"]);
            var blender = string.IsNullOrEmpty((string)a["blenderExe"]) ? null : Policy.NormalizePath((string)a["blenderExe"]);
            var layer = a.ContainsKey("layer") ? (string)a["layer"] : "appcontainer";
            var unreal = a.ContainsKey("unrealExe") ? (string)a["unrealExe"] : null;
            if (blender == null && string.IsNullOrEmpty(unreal) && !(a.ContainsKey("nodeJobs") && Equals(a["nodeJobs"], true)))
                throw new LauncherException("install_failed", "no compute worker selected");
            ValidateEngines(blender, unreal, layer);
            var state = Constants.StateDir;
            Directory.CreateDirectory(state);
            Fs.SetDirAcl(state, Fs.Allow(Fs.System, FileSystemRights.FullControl), Fs.Allow(Fs.Admins, FileSystemRights.FullControl),
                Fs.AllowHere(ownerSid, FileSystemRights.ReadAndExecute));

            // Worker account with a random password only SYSTEM can recover.
            var pwBytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(pwBytes);
            var password = "Oc!" + Convert.ToBase64String(pwBytes);
            var info = new Native.USER_INFO_1 { usri1_name = Constants.WorkerAccount, usri1_password = password, usri1_priv = 1,
                usri1_comment = "Orbit compute worker (no interactive logon)", usri1_flags = 0x0001 | 0x0040 | 0x10000 };
            int parmErr;
            int rc = Native.NetUserAdd(null, 1, ref info, out parmErr);
            if (rc == 2224) throw new LauncherException("install_failed", "worker account already exists; uninstall first");
            if (rc != 0) throw new LauncherException("install_failed", "NetUserAdd failed: " + rc);
            var workerSid = (SecurityIdentifier)new NTAccount(Environment.MachineName, Constants.WorkerAccount).Translate(typeof(SecurityIdentifier));
            var secret = ProtectedData.Protect(Encoding.UTF8.GetBytes(password), Encoding.UTF8.GetBytes("orbit-compute-worker"), DataProtectionScope.LocalMachine);
            var secretPath = Path.Combine(state, "worker.secret");
            File.WriteAllBytes(secretPath, secret);
            SetFileAcl(secretPath, Fs.System, null);
            SetRights(workerSid, true, new[] { "SeBatchLogonRight" });
            SetRights(workerSid, true, DenyRights);
            using (var key = Microsoft.Win32.Registry.LocalMachine.CreateSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList"))
                key.SetValue(Constants.WorkerAccount, 0, Microsoft.Win32.RegistryValueKind.DWord);

            var keyBytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(keyBytes);
            var keyPath = Path.Combine(state, "launcher.key");
            File.WriteAllText(keyPath, BitConverter.ToString(keyBytes).Replace("-", "").ToLowerInvariant());
            SetFileAcl(keyPath, Fs.System, ownerSid);

            var templates = BuildTemplates(blender, unreal, a.ContainsKey("nodeJobs") && Equals(a["nodeJobs"], true));
            var cfg = new LauncherConfig {
                Version = Constants.Version, OwnerSid = ownerSid.Value, OwnerProfile = a.ContainsKey("ownerProfile") ? (string)a["ownerProfile"] : null,
                WorkerName = Constants.WorkerAccount, WorkerSid = workerSid.Value, BlenderExe = blender, UnrealExe = unreal,
                JobsRoot = Path.Combine(state, "jobs"), Layer = layer,
                MemoryLimitMb = a.ContainsKey("memoryLimitMb") ? Convert.ToInt32(a["memoryLimitMb"]) : 16384,
                ActiveProcessLimit = a.ContainsKey("activeProcessLimit") ? Convert.ToInt32(a["activeProcessLimit"]) : 8,
                Templates = templates };
            File.WriteAllText(LauncherConfig.PathOnDisk, ser.Serialize(cfg));
            new Boundary(cfg).EnsureRoot();
            Console.WriteLine(ser.Serialize(new Dictionary<string, object> { { "workerSid", workerSid.Value }, { "jobsRoot", cfg.JobsRoot } }));
            return 0;
        }

        public static int Uninstall()
        {
            SecurityIdentifier workerSid = null;
            try { workerSid = (SecurityIdentifier)new NTAccount(Environment.MachineName, Constants.WorkerAccount).Translate(typeof(SecurityIdentifier)); } catch (Exception) { }
            if (workerSid != null)
            {
                try
                {
                    var cfg = LauncherConfig.Load();
                    new Boundary(cfg).SweepWorkerProcesses();
                }
                catch (Exception) { }
                try { SetRights(workerSid, false, new[] { "SeBatchLogonRight" }); SetRights(workerSid, false, DenyRights); } catch (Exception) { }
                Native.NetUserDel(null, Constants.WorkerAccount);
            }
            try
            {
                using (var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList", true))
                    if (key != null) key.DeleteValue(Constants.WorkerAccount, false);
            }
            catch (Exception) { }
            Native.EnablePrivileges("SeRestorePrivilege", "SeBackupPrivilege", "SeTakeOwnershipPrivilege");
            Fs.DeleteTree(Constants.StateDir);
            return 0;
        }

        static void SetFileAcl(string path, SecurityIdentifier full, SecurityIdentifier reader)
        {
            var fsec = new FileSecurity();
            fsec.SetAccessRuleProtection(true, false);
            fsec.AddAccessRule(new FileSystemAccessRule(full, FileSystemRights.FullControl, AccessControlType.Allow));
            if (reader != null) fsec.AddAccessRule(new FileSystemAccessRule(reader, FileSystemRights.Read, AccessControlType.Allow));
            File.SetAccessControl(path, fsec);
        }

        static List<TemplateEntry> BuildTemplates(string blender, string unreal, bool nodeJobs)
        {
            var ser = new JavaScriptSerializer();
            var templates = new List<TemplateEntry>();
            var tdir = Path.Combine(Constants.InstallDir, "templates");
            var manifest = ser.Deserialize<List<Dictionary<string, object>>>(File.ReadAllText(Path.Combine(tdir, "templates.json")));
            foreach (var m in manifest)
            {
                if (string.IsNullOrEmpty(blender)) break;
                var files = ((ArrayList)m["files"]).Cast<string>().ToList();
                var hashes = new Dictionary<string, string>();
                foreach (var f in files)
                    using (var sha = SHA256.Create()) using (var s = File.OpenRead(Path.Combine(tdir, f)))
                        hashes[f] = BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
                templates.Add(new TemplateEntry { Id = (string)m["id"], Script = (string)m["script"], Files = files, Sha256 = hashes,
                    SelftestOnly = m.ContainsKey("selftestOnly") && Equals(m["selftestOnly"], true), MaxRuntimeSec = Convert.ToInt32(m["maxRuntimeSec"]) });
            }
            if (nodeJobs) {
                var files = new List<string> { "node-worker.mjs", "node.exe" };
                var hashes = new Dictionary<string,string>();
                foreach (var file in files) {
                    using (var sha = SHA256.Create()) using (var stream = File.OpenRead(Path.Combine(tdir, file)))
                        hashes[file] = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                }
                templates.Add(new TemplateEntry { Id = "node.project@1", Script = files[0], Files = files, Sha256 = hashes, MaxRuntimeSec = Constants.MaxTemplateRuntimeSec });
            }
            if (!string.IsNullOrEmpty(unreal)) {
                const string script = "unreal_frame.py";
                using (var sha = SHA256.Create()) using (var stream = File.OpenRead(Path.Combine(tdir, script))) {
                    var hash = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                    templates.Add(new TemplateEntry { Id = "unreal.render_frame@1", Script = script, Files = new List<string> { script },
                        Sha256 = new Dictionary<string,string> { { script, hash } }, MaxRuntimeSec = Constants.MaxTemplateRuntimeSec });
                }
            }
            return templates;
        }

        static void ValidateEngines(string blender, string unreal, string layer)
        {
            if (!string.IsNullOrEmpty(unreal) && layer != "appcontainer")
                throw new LauncherException("install_failed", "Unreal requires AppContainer");
            foreach (var item in new[] { new[] { blender, "blender.exe" }, new[] { unreal, "UnrealEditor-Cmd.exe" } }) {
                if (string.IsNullOrEmpty(item[0])) continue;
                var path = Policy.NormalizePath(item[0]);
                if (!File.Exists(path)) throw new LauncherException("install_failed",
                    item[1] == "blender.exe" ? "Blender executable not found" : "Unreal executable not found");
                if (!string.Equals(path, item[0], StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals(Path.GetFileName(path), item[1], StringComparison.OrdinalIgnoreCase) ||
                    new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed)
                    throw new LauncherException("install_failed", "expected a local installation of " + item[1]);
                CheckNotUserWritable(Path.GetDirectoryName(path));
            }
        }

        public static int Refresh(string json)
        {
            var cfg = LauncherConfig.Load();
            var ser = new JavaScriptSerializer();
            var a = ser.Deserialize<Dictionary<string, object>>(json);
            if (cfg.OwnerSid != (string)a["ownerSid"] || cfg.Layer != "appcontainer")
                throw new LauncherException("install_failed", "worker ownership or layer mismatch");
            if (!string.IsNullOrEmpty((string)a["blenderExe"])) cfg.BlenderExe = Policy.NormalizePath((string)a["blenderExe"]);
            if (!string.IsNullOrEmpty((string)a["unrealExe"])) cfg.UnrealExe = Policy.NormalizePath((string)a["unrealExe"]);
            ValidateEngines(cfg.BlenderExe, cfg.UnrealExe, cfg.Layer);
            cfg.Templates = BuildTemplates(cfg.BlenderExe, cfg.UnrealExe, cfg.FindTemplate("node.project@1") != null || Equals(a["nodeJobs"], true));
            cfg.Version = Constants.Version;
            File.WriteAllText(LauncherConfig.PathOnDisk, ser.Serialize(cfg));
            return 0;
        }

        static void CheckNotUserWritable(string dir)
        {
            var broad = new[] { "S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-4" };
            var write = FileSystemRights.WriteData | FileSystemRights.AppendData | FileSystemRights.Delete | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
            foreach (FileSystemAccessRule r in Directory.GetAccessControl(dir).GetAccessRules(true, true, typeof(SecurityIdentifier)))
                if (r.AccessControlType == AccessControlType.Allow && broad.Contains(r.IdentityReference.Value) && (r.FileSystemRights & write) != 0)
                    throw new LauncherException("install_failed", "engine folder is writable by ordinary users; install under protected Program Files");
        }

        static void SetRights(SecurityIdentifier sid, bool add, string[] rights)
        {
            var attrs = new Native.LSA_OBJECT_ATTRIBUTES { Length = Marshal.SizeOf(typeof(Native.LSA_OBJECT_ATTRIBUTES)) };
            IntPtr policy;
            uint st = Native.LsaOpenPolicy(IntPtr.Zero, ref attrs, 0x00000800 | 0x00000010, out policy); // POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES
            if (st != 0) throw new Win32Exception(Native.LsaNtStatusToWinError(st), "LsaOpenPolicy");
            var psid = Native.SidToNative(sid);
            try
            {
                foreach (var right in rights)
                {
                    var buf = Marshal.StringToHGlobalUni(right);
                    try
                    {
                        var us = new[] { new Native.LSA_UNICODE_STRING { Buffer = buf, Length = (ushort)(right.Length * 2), MaximumLength = (ushort)(right.Length * 2 + 2) } };
                        st = add ? Native.LsaAddAccountRights(policy, psid, us, 1) : Native.LsaRemoveAccountRights(policy, psid, false, us, 1);
                        if (st != 0 && add) throw new Win32Exception(Native.LsaNtStatusToWinError(st), "LsaAddAccountRights " + right);
                    }
                    finally { Marshal.FreeHGlobal(buf); }
                }
            }
            finally { Marshal.FreeHGlobal(psid); Native.LsaClose(policy); }
        }
    }

    // ---------------------------------------------------------------- developer containment check

    // Runs the contained probe under a restricted, Low-integrity copy of the
    // CALLER's own token inside a Job Object. This exercises the job, token and
    // spawn-containment code without admin rights. It is not a job boundary:
    // the caller's own files stay readable, which the report shows.
    public static class DevContain
    {
        public static int Run(string b64)
        {
            var spec = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(Convert.FromBase64String(b64)));
            var exe = typeof(DevContain).Assembly.Location;
            IntPtr own;
            if (!Native.OpenProcessToken(Native.GetCurrentProcess(), Native.TOKEN_DUPLICATE | Native.TOKEN_QUERY | Native.TOKEN_ASSIGN_PRIMARY | Native.TOKEN_ADJUST_DEFAULT, out own))
                throw Native.Last("OpenProcessToken");
            IntPtr token = Boundary.Restrict(own, true);
            Native.CloseHandle(own);
            IntPtr job = Boundary.CreateJob(1024L * 1024 * 1024, 8);
            var specPath = (string)spec["specPath"];
            var cmd = new StringBuilder(Boundary.Quote(exe) + " --contained-probe " + Convert.ToBase64String(Encoding.UTF8.GetBytes(specPath)));
            var si = new Native.STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
            IntPtr size = IntPtr.Zero;
            Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            var list = Marshal.AllocHGlobal(size);
            Native.InitializeProcThreadAttributeList(list, 1, 0, ref size);
            var jobs = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs, job);
            if (!Native.UpdateProcThreadAttribute(list, 0, Native.PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw Native.Last("job list");
            si.lpAttributeList = list;
            Native.PROCESS_INFORMATION pi;
            if (!Native.CreateProcessAsUserW(token, exe, cmd, IntPtr.Zero, IntPtr.Zero, false,
                Native.CREATE_SUSPENDED | Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_NO_WINDOW | Native.BELOW_NORMAL_PRIORITY_CLASS,
                IntPtr.Zero, Path.GetDirectoryName(specPath), ref si, out pi))
                throw Native.Last("CreateProcessAsUser");
            bool inJob = Boundary.ActiveProcesses(job) >= 1;
            Native.ResumeThread(pi.hThread);
            Native.WaitForSingleObject(pi.hProcess, 90000);
            uint before = Boundary.ActiveProcesses(job);
            Native.TerminateJobObject(job, 0xCA11);
            Thread.Sleep(500);
            uint after = Boundary.ActiveProcesses(job);
            var outDir = (string)spec["outDir"];
            var reportPath = Path.Combine(outDir, "probe-report.json");
            var result = new Dictionary<string, object> {
                { "inJob", inJob }, { "activeBeforeCancel", before }, { "activeAfterCancel", after },
                { "report", File.Exists(reportPath) ? new JavaScriptSerializer().DeserializeObject(File.ReadAllText(reportPath)) : null } };
            var alive = new List<int>();
            var rep = result["report"] as Dictionary<string, object>;
            if (rep != null && rep.ContainsKey("spawnedPids"))
                foreach (var o in (object[])rep["spawnedPids"])
                {
                    int pid = Convert.ToInt32(o);
                    IntPtr h = Native.OpenProcess(Native.SYNCHRONIZE | Native.PROCESS_TERMINATE, false, pid);
                    if (h != IntPtr.Zero) { if (Native.WaitForSingleObject(h, 0) != Native.WAIT_OBJECT_0) { alive.Add(pid); Native.TerminateProcess(h, 1); } Native.CloseHandle(h); }
                }
            result["spawnedAliveAfterCancel"] = alive;
            Console.WriteLine(new JavaScriptSerializer().Serialize(result));
            Native.CloseHandle(job);
            return 0;
        }
    }

    // ---------------------------------------------------------------- entry

    public static class Program
    {
        public static int Main(string[] args)
        {
            try
            {
                var mode = args.Length > 0 ? args[0] : "";
                switch (mode)
                {
                    case "--service": ServiceBase.Run(new LauncherService()); return 0;
                    case "--install": return Installer.Install(args[1]);
                    // #8625: install.ps1 passes base64; Windows PowerShell 5.1 strips the quotes from a JSON argument.
                    case "--refresh-b64": return Installer.Refresh(Encoding.UTF8.GetString(Convert.FromBase64String(args[1])));
                    case "--install-b64": return Installer.Install(Encoding.UTF8.GetString(Convert.FromBase64String(args[1])));
                    case "--uninstall": return Installer.Uninstall();
                    case "--contained-probe":
                        // #8633: first action, before the spec is decoded or read, so a self-test can
                        // tell "managed code never started" (no marker) from "started and failed".
                        Console.Error.WriteLine(SelftestDiagnostics.ProbeMarker);
                        Console.Error.Flush();
                        return ContainedProbe.Run(Encoding.UTF8.GetString(Convert.FromBase64String(args[1])));
                    case "--contained-sleeper": Thread.Sleep(TimeSpan.FromMinutes(10)); return 0;
                    case "--dev-contain": return DevContain.Run(args[1]);
                    case "--policy-selftest": return PolicySelftest(args[1]);
                    default:
                        Console.Error.WriteLine("usage: OrbitComputeLauncher --service | --install <json> | --install-b64 <base64 json> | --uninstall | --policy-selftest <json-file>");
                        return 2;
                }
            }
            catch (LauncherException e) { Console.Error.WriteLine(e.Code + ": " + e.Message); return 3; }
            catch (Exception e) { Console.Error.WriteLine("error: " + e.Message); return 1; }
        }

        // {config, installDir, cases:[{jobId, template, executable, argv, selftest}]} -> verdicts.
        static int PolicySelftest(string path)
        {
            var ser = new JavaScriptSerializer();
            var input = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(path));
            var cfg = ser.ConvertToType<LauncherConfig>(input["config"]);
            var installDir = (string)input["installDir"];
            var verdicts = new List<Dictionary<string, object>>();
            foreach (Dictionary<string, object> c in (ArrayList)input["cases"])
            {
                var v = new Dictionary<string, object> { { "name", c["name"] } };
                try
                {
                    var argv = ((ArrayList)c["argv"]).Cast<object>().Select(o => o as string).ToList();
                    Policy.CheckLaunch(cfg, installDir, c["jobId"] as string, c["template"] as string, c.ContainsKey("executable") ? c["executable"] as string : null,
                        argv, c.ContainsKey("selftest") && Equals(c["selftest"], true));
                    v["accepted"] = true;
                }
                catch (LauncherException e) { v["accepted"] = false; v["code"] = e.Code; v["message"] = e.Message; }
                catch (Exception e) { v["accepted"] = false; v["code"] = "error"; v["message"] = e.Message; }
                verdicts.Add(v);
            }
            Console.WriteLine(ser.Serialize(verdicts));
            return 0;
        }
    }
}

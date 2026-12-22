# Orbit process-tree job holder — Prompt #7144
#
# Holds the ONLY handle to one Windows Job Object created with
# JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. Every process assigned to that job, and
# every descendant those processes create, is terminated by the kernel the
# moment the last handle closes.
#
# Lifetime contract (see src/process-tree-authority.js):
#   * This process holds the authoritative handle. Nothing else does.
#   * The job is unnamed and created with default (non-inheritable) security
#     attributes, so no other process can open or duplicate it by name.
#   * This process spawns NO children, so no child can inherit a duplicate.
#   * The handle closes exactly when this process exits.
#   * This process exits when its stdin reaches EOF. The broker closes stdin at the
#     deterministic run-end boundary, and the OS closes the pipe's write end if
#     the broker is force-killed, so both paths reap the tree.
#
# Protocol: newline-delimited JSON on stdin, newline-delimited JSON on stdout.
#   in : {"op":"assign","id":"<req>","pid":<int>}
#   in : {"op":"list","id":"<req>"}
#   in : {"op":"ping","id":"<req>"}
#   out: {"type":"ready","job":"<hex>"}
#   out: {"type":"assign","id":"<req>","pid":<int>,"ok":true|false,"error":"<code>"}
#   out: {"type":"list","id":"<req>","pids":[<int>,...]}
#   out: {"type":"pong","id":"<req>"}
# No command lines, arguments or environment values ever cross this boundary,
# so the holder cannot leak a credential into a log.

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class OrbitJobNative {
    public const uint PROCESS_TERMINATE = 0x0001;
    public const uint PROCESS_SET_QUOTA = 0x0100;
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    public const int JobObjectExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    // Creates the job and arms kill-on-close. Returns IntPtr.Zero on failure.
    public static IntPtr CreateKillOnCloseJob(out int lastError) {
        lastError = 0;
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) { lastError = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(info, buffer, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)size)) {
                lastError = Marshal.GetLastWin32Error();
                CloseHandle(job);
                return IntPtr.Zero;
            }
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
        return job;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cb, IntPtr ret);

    public const int JobObjectBasicProcessIdList = 3;

    // Which pids does the kernel actually consider part of this job? This is the
    // authoritative answer to "did the descendant join?", and it is what the
    // #7144 containment tests assert against instead of inferring from survival.
    public static uint[] ListPids(IntPtr job) {
        int capacity = 512;
        int size = 8 + (IntPtr.Size * capacity);
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            Marshal.WriteInt32(buffer, 0, capacity);
            Marshal.WriteInt32(buffer, 4, 0);
            if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, (uint)size, IntPtr.Zero)) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            int assigned = Marshal.ReadInt32(buffer, 4);
            if (assigned > capacity) assigned = capacity;
            uint[] pids = new uint[assigned];
            for (int i = 0; i < assigned; i++) {
                IntPtr entry = Marshal.ReadIntPtr(buffer, 8 + (i * IntPtr.Size));
                pids[i] = (uint)entry.ToInt64();
            }
            return pids;
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
    }

    // Assigns one existing pid. Returns 0 on success, else the Win32 error code.
    public static int Assign(IntPtr job, uint pid) {
        IntPtr proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid);
        if (proc == IntPtr.Zero) { return Marshal.GetLastWin32Error(); }
        try {
            if (!AssignProcessToJobObject(job, proc)) { return Marshal.GetLastWin32Error(); }
            return 0;
        } finally {
            CloseHandle(proc);
        }
    }
}
"@

function Write-Line([string] $json) {
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

$lastError = 0
$job = [OrbitJobNative]::CreateKillOnCloseJob([ref] $lastError)
if ($job -eq [IntPtr]::Zero) {
    Write-Line ('{"type":"fatal","error":"create-job-failed","win32":' + $lastError + '}')
    exit 1
}

$holderIdentity = [string]$PID + ':' + [Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToString('o')
Write-Line ('{"type":"ready","job":"' + $job.ToString('x') + '","holder":' + $PID + ',"holderIdentity":"' + $holderIdentity + '"}')

while ($true) {
    $line = [Console]::In.ReadLine()
    # EOF. Falling out of this loop closes the last job handle on process exit,
    # which is what terminates the assigned tree.
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }

    $req = $null
    try { $req = ConvertFrom-Json $line } catch { $req = $null }
    if ($null -eq $req) {
        Write-Line '{"type":"error","error":"malformed-request"}'
        continue
    }

    $id = if ($null -ne $req.id) { [string] $req.id } else { '' }
    switch ([string] $req.op) {
        'assign' {
            $pid32 = 0
            $parsed = [uint32]::TryParse([string] $req.pid, [ref] $pid32)
            if (-not $parsed -or $pid32 -eq 0) {
                Write-Line ('{"type":"assign","id":"' + $id + '","pid":0,"ok":false,"error":"invalid-pid"}')
                break
            }
            $code = [OrbitJobNative]::Assign($job, $pid32)
            if ($code -eq 0) {
                Write-Line ('{"type":"assign","id":"' + $id + '","pid":' + $pid32 + ',"ok":true}')
            } else {
                Write-Line ('{"type":"assign","id":"' + $id + '","pid":' + $pid32 + ',"ok":false,"error":"win32","win32":' + $code + '}')
            }
        }
        'list' {
            try {
                $pids = [OrbitJobNative]::ListPids($job)
                Write-Line ('{"type":"list","id":"' + $id + '","pids":[' + ($pids -join ',') + ']}')
            } catch { Write-Line ('{"type":"error","id":"' + $id + '","error":"membership-unavailable"}') }
        }
        'release-empty' {
            try {
                $pids = [OrbitJobNative]::ListPids($job)
                if ($pids.Length -gt 0) {
                    Write-Line ('{"type":"release","id":"' + $id + '","closed":false,"code":"job-still-live","pids":[' + ($pids -join ',') + ']}')
                } elseif ([OrbitJobNative]::CloseHandle($job)) {
                    $job = [IntPtr]::Zero
                    Write-Line ('{"type":"release","id":"' + $id + '","closed":true}')
                    exit 0
                } else { Write-Line ('{"type":"release","id":"' + $id + '","closed":false,"code":"job-close-failed"}') }
            } catch { Write-Line ('{"type":"release","id":"' + $id + '","closed":false,"code":"membership-unavailable"}') }
        }
        'ping' {
            Write-Line ('{"type":"pong","id":"' + $id + '"}')
        }
        'close' {
            Write-Line ('{"type":"closing","id":"' + $id + '"}')
            exit 0
        }
        default {
            Write-Line ('{"type":"error","id":"' + $id + '","error":"unknown-op"}')
        }
    }
}

exit 0
